//! Recursive removal of Vite+ state.
//!
//! A recursive delete of a wrong path loses user data. Two earlier bugs did
//! this: a global package name such as `../x` or `/abs/path` was joined onto
//! `<DATA>/packages` and the result was removed, and version cleanup removed
//! every semver-named directory in a data root that other tools can share.
//!
//! [`ManagedDir`] is the only type that removes a directory tree. It is built
//! from a root and one or more names. Each name must be a single normal path
//! component, so the result is always strictly inside the root: it can be
//! neither the root itself, an ancestor, nor a path elsewhere on the disk.
//!
//! `.clippy.toml` disallows `std::fs::remove_dir_all` and
//! `tokio::fs::remove_dir_all`. Several crates allow every disallowed method
//! at the crate root, so the `only_managed_dir_removes_directory_trees` test
//! also scans the workspace sources for the call. `vp implode` is the only
//! exception: it removes whole roots after its own ownership checks.

use std::{io, path::Component};

use vt_path::{AbsolutePath, AbsolutePathBuf};

/// A directory strictly inside a Vite+-owned root that may be removed
/// recursively.
///
/// Pass a root that Vite+ owns outright, such as `<DATA>/packages` or a
/// runtime cache directory. A category root (`<DATA>`, `<CACHE>`, …) can be
/// shared with other tools, so for its direct children check that Vite+
/// created the entry before you build a `ManagedDir` for it.
///
/// Build the value from the managed root and the names that the feature
/// chose. Do not split an existing path into its parent and file name: that
/// accepts any path and skips the check.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManagedDir {
    path: AbsolutePathBuf,
}

impl ManagedDir {
    /// Return `root` joined with `names`.
    ///
    /// # Errors
    ///
    /// Return an [`io::ErrorKind::InvalidInput`] error if `names` is empty or a
    /// name is not a single normal path component on this platform. Empty
    /// names, `.`, `..`, separators, and drive or UNC prefixes are rejected.
    pub fn new<'a>(
        root: &AbsolutePath,
        names: impl IntoIterator<Item = &'a str>,
    ) -> io::Result<Self> {
        let mut path = root.to_absolute_path_buf();
        let mut joined = false;
        for name in names {
            validate_name(root, name)?;
            path = path.join(name);
            joined = true;
        }
        if !joined {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("refusing to remove the managed root {}", root.as_path().display()),
            ));
        }
        Ok(Self { path })
    }

    /// Return the directory of `dir`, which `tempfile` created for this
    /// process with a fresh name.
    #[must_use]
    pub fn temp_dir(dir: &tempfile::TempDir) -> Self {
        let path = AbsolutePathBuf::new(dir.path().to_path_buf())
            .expect("tempfile creates temporary directories at absolute paths");
        Self { path }
    }

    /// Return the child directory `name`.
    ///
    /// # Errors
    ///
    /// Return an [`io::ErrorKind::InvalidInput`] error if `name` is not a
    /// single normal path component.
    pub fn child(&self, name: &str) -> io::Result<Self> {
        Self::new(&self.path, [name])
    }

    /// Remove the directory and its contents. A symlink at this path is
    /// removed without following it.
    ///
    /// Return `Ok(false)` if nothing exists at the path.
    ///
    /// # Errors
    ///
    /// Return the removal error other than [`io::ErrorKind::NotFound`].
    #[expect(clippy::disallowed_methods, reason = "the single checked recursive delete")]
    pub async fn remove(&self) -> io::Result<bool> {
        not_found_as_false(tokio::fs::remove_dir_all(&self.path).await)
    }

    /// Blocking form of [`ManagedDir::remove`].
    ///
    /// # Errors
    ///
    /// Return the removal error other than [`io::ErrorKind::NotFound`].
    #[expect(clippy::disallowed_methods, reason = "the single checked recursive delete")]
    pub fn remove_blocking(&self) -> io::Result<bool> {
        not_found_as_false(std::fs::remove_dir_all(&self.path))
    }
}

impl std::ops::Deref for ManagedDir {
    type Target = AbsolutePath;

    fn deref(&self) -> &AbsolutePath {
        &self.path
    }
}

impl AsRef<AbsolutePath> for ManagedDir {
    fn as_ref(&self) -> &AbsolutePath {
        &self.path
    }
}

impl AsRef<std::path::Path> for ManagedDir {
    fn as_ref(&self) -> &std::path::Path {
        self.path.as_path()
    }
}

fn validate_name(root: &AbsolutePath, name: &str) -> io::Result<()> {
    let mut components = std::path::Path::new(name).components();
    let is_single_normal = matches!(components.next(), Some(Component::Normal(c)) if c == name)
        && components.next().is_none();
    // `Path::components` applies the native rules: Windows reads `\` as a
    // separator and `C:` as a prefix, while both are ordinary characters in a
    // Unix file name, so a directory entry read from disk is always accepted.
    // Win32 path normalization drops a trailing `.` or space, so on Windows
    // `pkg.` and `pkg ` would remove `pkg`.
    let windows_alias = cfg!(windows) && name.ends_with(['.', ' ']);
    if is_single_normal && !windows_alias && !name.contains('\0') {
        return Ok(());
    }
    Err(io::Error::new(
        io::ErrorKind::InvalidInput,
        format!(
            "refusing to remove {name:?} under {}: it is not a single directory name",
            root.as_path().display()
        ),
    ))
}

fn not_found_as_false(result: io::Result<()>) -> io::Result<bool> {
    match result {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};

    use super::*;

    /// Files that may call `remove_dir_all` directly, relative to the
    /// repository root.
    const DIRECT_REMOVAL_ALLOWED: &[&str] = &[
        "crates/vp_shared/src/managed_dir.rs",
        // Removes whole roots that `RemovalPlan` verified.
        "crates/vp_global_cli/src/commands/implode.rs",
    ];

    /// Test harness crates that never touch Vite+ state.
    const SKIPPED_CRATES: &[&str] = &["crates/vp_cli_snapshots", "crates/vp_trampoline"];

    fn rust_sources(dir: &Path, repo: &Path, files: &mut Vec<PathBuf>) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            let relative = path.strip_prefix(repo).unwrap();
            if path.is_dir() {
                let name = path.file_name().unwrap();
                if name != "target"
                    && name != "node_modules"
                    && !SKIPPED_CRATES.iter().any(|skipped| relative == Path::new(skipped))
                {
                    rust_sources(&path, repo, files);
                }
            } else if path.extension().is_some_and(|extension| extension == "rs") {
                files.push(path);
            }
        }
    }

    /// Clippy cannot report `remove_dir_all` in crates that allow every
    /// disallowed method, so this test checks all workspace sources.
    #[test]
    fn only_managed_dir_removes_directory_trees() {
        let repo = Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().nth(2).unwrap();
        let mut files = Vec::new();
        rust_sources(&repo.join("crates"), repo, &mut files);
        rust_sources(&repo.join("packages/cli/binding/src"), repo, &mut files);
        assert!(
            files.len() > 100,
            "found only {} Rust sources under {}",
            files.len(),
            repo.display()
        );

        let mut violations = Vec::new();
        for file in files {
            let relative = file.strip_prefix(repo).unwrap();
            if DIRECT_REMOVAL_ALLOWED.iter().any(|allowed| relative == Path::new(allowed)) {
                continue;
            }
            let source = std::fs::read_to_string(&file).unwrap();
            for (index, line) in source.lines().enumerate() {
                // Match the bare name so an aliased import is caught too.
                if line.contains("remove_dir_all") {
                    violations.push(format!("{}:{}", relative.display(), index + 1));
                }
            }
        }
        assert!(
            violations.is_empty(),
            "Remove directory trees through `vp_shared::ManagedDir` (a managed root plus \
             validated directory names), not `remove_dir_all`. Use `ManagedDir::temp_dir` \
             for a `tempfile::TempDir`. Found:\n{}",
            violations.join("\n")
        );
    }

    fn root() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }

    fn abs(dir: &tempfile::TempDir) -> AbsolutePathBuf {
        AbsolutePathBuf::new(dir.path().to_path_buf()).unwrap()
    }

    #[test]
    fn rejects_names_that_leave_or_equal_the_root() {
        let dir = root();
        let root = abs(&dir);
        // `\` and `:` only separate or prefix paths on Windows.
        let windows_only: &[&str] = if cfg!(windows) {
            &["a\\b", "C:x", "C:\\x", "\\\\server\\share", "pkg.", "pkg "]
        } else {
            &[]
        };
        for &name in ["", ".", "..", "../x", "a/b", "/tmp/x", "a\0b"].iter().chain(windows_only) {
            let error = ManagedDir::new(&root, [name]).unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::InvalidInput, "accepted {name:?}");
        }
        assert!(ManagedDir::new(&root, []).is_err(), "accepted the root itself");
        let packages = ManagedDir::new(&root, ["packages"]).unwrap();
        assert!(packages.child("..").is_err());
        assert!(packages.child("@scope/pkg").is_err());
        if cfg!(unix) {
            assert!(packages.child("a:b\\c").is_ok(), "Unix file names may hold `:` and `\\`");
        }
    }

    #[test]
    fn accepts_version_scope_and_staging_names() {
        let dir = root();
        let root = abs(&dir);
        for name in ["22.0.0", "v22.0.0", "0.1.23+force.abc", "@scope", "pkg.js", ".tmpAbC123"] {
            let managed = ManagedDir::new(&root, [name]).unwrap();
            assert_eq!(managed.as_path(), root.join(name).as_path());
        }
        let scoped = ManagedDir::new(&root, ["@scope", "pkg"]).unwrap();
        assert_eq!(scoped.as_path(), root.join("@scope").join("pkg").as_path());
    }

    #[test]
    fn temp_dir_names_the_temporary_directory() {
        let dir = root();
        assert_eq!(ManagedDir::temp_dir(&dir).as_path(), dir.path());
    }

    #[tokio::test]
    async fn remove_reports_whether_the_directory_existed() {
        let dir = root();
        let root = abs(&dir);
        let managed = ManagedDir::new(&root, ["a"]).unwrap();
        std::fs::create_dir_all(managed.join("nested")).unwrap();
        std::fs::write(managed.join("nested/file"), "x").unwrap();

        assert!(managed.remove().await.unwrap());
        assert!(!managed.as_path().exists());
        assert!(!managed.remove().await.unwrap());
        assert!(!managed.remove_blocking().unwrap());
        assert!(root.as_path().exists(), "the root must survive");
    }
}
