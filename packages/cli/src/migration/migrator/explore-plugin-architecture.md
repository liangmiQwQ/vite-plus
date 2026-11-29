# Exploration: per-tool structure for `vp migrate`

Status: design exploration on `explore/migrate-plugin-architecture`. This is not
product documentation. The spike in `tool-policy.ts` does not change what
`vp migrate` does.

## Problem

The stacked PRs (#3593, #3594, #3607) agreed on one keep rule for replaced
tools: keep the tool when a package declares it in `dependencies`,
`optionalDependencies`, or `peerDependencies`. Replace it when it is only a
devDependency. The rule landed in dependency removal and some import paths.
Review then found more call sites that never asked the question. The rule was
right. The problem is that no single place answers "does this package keep this
tool?", so each layer answers it on its own, or not at all.

`vp migrate` gains tools with most releases. Each new tool repeats the same
spread across layers. That is the coupling this note looks at.

## 1. What the code does today

`executeMigrationPlan` in `bin.ts` runs in this order:

1. Preflight: `resolveImportRuleConfig`, version checks, Rolldown compatibility,
   `fixBaseUrlForWorkspace`.
2. Later-run tool migrations, each gated by a plan flag from
   `collectMigrationPlan`: `migrateEslintToOxlint`, `migratePrettierToOxfmt`,
   `migrateTsupToTsdown`, `migrateTsxToVpx`, `migrateOxnodeToVpx`,
   `migrateTsNodeToVpx`. They run first because they write files that the main
   rewrite reads: `.oxlintrc.json`, `.oxfmtrc.json`, `tsdown.config.*`, and
   rewritten lint-staged tasks.
3. The main rewrite: `rewriteStandaloneProject` or `rewriteMonorepo` in
   `orchestrators.ts`.
4. `installGitHooks`, agent and editor files, install.

The existing-Vite+ path runs a different set:
`finalizeCoreMigrationForExistingVitePlus` (`core-finalization.ts`) and
`ensureVitePlusBootstrap` / `reconcileVitePlusBootstrapPackage`
(`vite-plus-bootstrap.ts`). `hasExistingVitePlusMigrationCandidates` in
`bin.ts` decides whether later-run tools still have work.

Inside the main rewrite, the code is split by layer, not by tool. This is where
each bundled replacement is decided on `main`:

| Layer                   | Call site                                                                                                                                                                                | How it decides                                                                                                                                        |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dependencies            | `rewritePackageJson` (`package-json.ts`), loop over `bundledPackagesToRemove`                                                                                                            | Removes from every field. Exception: `packageOwnsOxlintApi` keeps `oxlint` / `@oxlint/plugins` in `dependencies` and `peerDependencies`.              |
| Dependencies, again     | `reconcileVitePlusBootstrapPackage` (`vite-plus-bootstrap.ts`)                                                                                                                           | A second copy of the same loop for existing Vite+ projects.                                                                                           |
| Package scripts         | `getScriptRulesYaml` (`core-finalization.ts`) → native `rewriteScripts`                                                                                                                  | All of `rules/vite-tools.yml`. Only `replace-lint-staged` can be dropped, and only run-wide (`skipStagedMigration`).                                  |
| lint-staged             | `rewritePackageJson` extraction, `rewriteLintStagedConfigFile` (`vite-config.ts`), staged config in `installGitHooks` (`git-hooks.ts`), `rewriteToolLintStagedConfigFiles` (`eslint.ts`) | `readRulesYaml()`: every rule, no package check.                                                                                                      |
| Later-run detection     | `hasCorePackageScriptRewrites` / `detectPendingCoreMigration` (`core-finalization.ts`)                                                                                                   | Same YAML. A package that keeps `oxfmt` in scripts looks pending on every run.                                                                        |
| Imports                 | `get_package_rewrite_context` (`crates/vp_migration/src/import_rewriter.rs`)                                                                                                             | Rust reads each nearest `package.json` again, after the manifests were edited. `skip_tsdown` / `skip_oxlint` use `dependencies` + `peerDependencies`. |
| Imports, captured early | `collectOxlintOwnerDirs` (`shared.ts`) → `RewriteImportsOptions.oxlint_owner_dirs`                                                                                                       | TS computes owners before manifest edits and passes them to Rust. The only TS → Rust decision today.                                                  |
| Pack config upgrade     | `pack_config::rewrite_pack_config`, called from `rewrite_import`                                                                                                                         | Gated by `!skip_tsdown`, so it follows the import rule.                                                                                               |
| tsconfig `types`        | `rewriteTsconfigTypes` → `TSCONFIG_TYPE_REPLACEMENTS` (`utils/tsconfig.ts`)                                                                                                              | Always rewrites `tsdown/client`.                                                                                                                      |
| Tool config files       | `mergeViteConfigFiles` (`.oxfmtrc.json`, `.oxlintrc.json`), `mergeTsdownConfigFile`, `injectFmtDefaults` (`vite-config.ts`)                                                              | Always merges, and deletes JSON configs. A package that keeps running `oxfmt` loses `.oxfmtrc.json`.                                                  |
| Catalogs                | `rewriteCatalogObject` and the pnpm YAML catalog writer (`catalog.ts`)                                                                                                                   | Deletes `bundledPackagesToRemove(catalogAdditions)`. Workspace-wide, not per package.                                                                 |
| Overrides               | `dropRemovePackageOverrideKeys` with `PROVIDER_OVERRIDE_DROP_NAMES` (`vitest-ecosystem.ts`)                                                                                              | A different list: `REMOVE_PACKAGES` plus opt-in browser providers.                                                                                    |
| lint-staged package     | `removeReplacedStagedPackage` (`git-hooks.ts`)                                                                                                                                           | Its own field loop.                                                                                                                                   |

Thirteen rows. Each one reads `package.json`, a hard-coded list, or nothing.
The stack added `declaresRuntimeDependency` and `removeReplacedDevDependency`
in `shared.ts` and used them in some rows. PR #3607 added
`scriptRulesYamlForPackage` for oxfmt scripts. The rows it did not reach are
the leftover call sites.

## 2. The plugin / hook / layer idea

The idea: each tool is a module with hooks for each layer (dependencies,
imports, CI, scripts and other uses). A main loop walks the layers and calls
every tool's hook. Each tool holds a status. A new tool is a new module.

What it would fix:

- A tool's whole migration is in one file.
- A status that every hook reads would have stopped the leftover call sites.

Where it fights the real code:

**Two shapes of tool.** Bundled replacements (oxlint, oxfmt, tsdown, vitest,
lint-staged, `@vitest/browser*`) are mostly data: package names, a script rule
id, import specifiers, a tsconfig type, a config key. Shared engines do the
work: `rewritePackageJson`, the Rust import rewriter, `rewriteScripts`. The
later-run migrators (eslint, prettier, tsup, tsx, ts-node, oxnode) are
programs. They detect, prompt, run an external tool (`@oxlint/migrate`,
`tsdown-migrate`), write config, and rewrite scripts with their own native
rewriters (`rewriteEslint`, `rewritePrettier`, `rewriteScriptRunnerCommand`).
They already have a detect / confirm / migrate shape in `collectMigrationPlan`
and `executeMigrationPlan`, and they must run before the main rewrite. One hook
interface for both gives bundled tools mostly empty hooks and gives later-run
tools hooks with hidden ordering rules.

**Cross-cutting layers.** Catalogs, overrides, `pnpm-workspace.yaml`,
`.yarnrc.yml`, bun catalogs, pnpm peer rules, build allowances, the vite-plus
bootstrap, and Vitest ecosystem alignment belong to the package manager and the
workspace, not to a tool. `rewritePnpmWorkspaceYaml` takes nine arguments that
come from several tools at once (`usesVitest`, `browserCatalogAdditions`,
`usesWebdriverio`, the pnpm version). A per-tool catalog hook would need every
tool to know the pnpm / yarn / bun sink differences, `pnpmOverrideKey`, and the
dangling `catalog:` problem described next to `PROVIDER_OVERRIDE_DROP_NAMES`.
These layers should stay owned by their modules. Tools should hand them data.

**Status is per package.** In a monorepo, `packages/plugin` can declare
`tsdown` as a peer while `packages/app` has it as a devDependency. One
project-wide status is wrong. The status is a value per (package directory,
tool). Shared sinks need a rule to combine them: a catalog entry stays if any
package keeps the tool. The code already does this in pieces:
`RetainedImportDependencies.browser` is keyed by directory, `oxlintOwnerDirs`
is a list of directories, and `collectBrowserCatalogAdditions` (renamed
`collectCatalogAdditions` in #3593) combines them for catalogs.

**The Rust / TS boundary.** Script rules (`vite-tools.yml` through
`rewriteScripts`), import rewriting, and the pack config upgrade run in Rust.
Rust reads `package.json` on its own. A TS plugin registry does not reach any of
this. It does not have to: the rules YAML is a string that TS can filter, and
`oxlint_owner_dirs` already shows how to pass a TS decision into
`RewriteImportsOptions`. Rust needs data, not plugins.

**Inversion fights the batching.** The orchestrators read each `package.json`
once inside one `editJsonFile` callback and do all dependency work there.
`rewriteAllImports` walks the source tree once, in parallel, for all tools.
`mergeViteConfigFiles` writes every tool's config into one `vite.config.ts`.
Order matters: `collectOxlintOwnerDirs` runs before manifest edits,
`rewriteAllImports` runs after config merging and before
`wrapLazyPluginsInViteConfig`, and `dropDeadOxlintPluginsDependency` runs after
imports. A main loop that calls `tool.imports()` per tool either walks the tree
once per tool or has each hook return data that the layer then batches. The
second option is a policy table with extra steps. Reordering every phase at
once would also move the whole snapshot suite in one change, which cannot be
reviewed in pieces.

**Exceptions differ per tool and per layer.**

- `vite` is never removed. It is aliased. Its imports are skipped by the
  plugin naming rule (`package_name_is_plugin`) as well as by declarations.
- `vitest` is a managed override with its own removal (`removeManagedVitestEntry`),
  peer handling, and direct-usage signals. It is not a keep-or-replace tool.
- `oxlint` keeps when `@oxlint/plugins` is declared at runtime too
  (`packageOwnsOxlintApi`). `@oxlint/plugins` itself is removed later by
  `dropDeadOxlintPluginsDependency`, after the source scan.
- `lint-staged` is dropped run-wide by `skipStagedMigration`, not per package.
- Catalogs use the combined workspace decision, never a single package's.

A hook system does not remove these. It moves them into hooks, where they are
harder to compare side by side.

What adding a tool would look like with hooks: a new module with five or six
hooks, most of them empty, a registry entry, and still a Rust change for
imports.

## 3. Other approaches

**A. Full hook inversion.** Described above. High cost, all-at-once change, and
it still needs a data path into Rust.

**B. A per-tool policy table that the existing layers consult.** One plain
object per bundled tool: the packages it removes, its script rule ids, its
tsconfig types, later its import specifiers and config keys, and a `shouldKeep`
function. Compute one decision per (package, tool) before any manifest edit.
Each layer keeps its structure and asks the decision table instead of
`REMOVE_PACKAGES` or a raw YAML file.

There is a working precedent: `ScriptRunnerMigration` in `script-runner.ts`.
tsx, oxnode, and ts-node are three data objects (`TSX_RUNNER`, `OXNODE_RUNNER`,
`TS_NODE_RUNNER`) that drive one engine, and `ownsRunnerAtRuntime` is already
the agreed keep rule. It is also a warning. That interface has grown to about
30 fields, many of them callbacks. The bundled-tool policy should hold what
layers need to read, not a callback per layer.

**C. Narrow extraction of the keep rule.** What the stack does:
`declaresRuntimeDependency`, `removeReplacedDevDependency`,
`scriptRulesYamlForPackage`. Smallest change. But nothing links a tool to its
script rule, tsconfig type, or config file. The next layer can still forget to
ask, and the next tool still has to be added in every layer by hand.

|                           | A. Hooks                               | B. Policy table                                             | C. Helpers only                     |
| ------------------------- | -------------------------------------- | ----------------------------------------------------------- | ----------------------------------- |
| New bundled tool          | New module, several hooks, Rust change | New policy object; Rust change only for a new import flag   | Edit every layer                    |
| Stops leftover call sites | If every hook reads the status         | Yes, if layers read decisions and tests loop over the table | No                                  |
| Change size               | Rewrite of orchestrators               | Additive, one layer per PR                                  | Smallest                            |
| Rust                      | Still needs a data path                | Same data path as `oxlint_owner_dirs`                       | Rust keeps its own copy of the rule |
| Later-run tools           | Forced into the same hooks             | Unchanged                                                   | Unchanged                           |

## 4. Recommendation

Use B. Keep the layer split. Add a policy table for bundled replacements. Make
every layer that handles a bundled tool read one decision per (package, tool).
Leave the later-run migrators as they are.

Two things make B prevent the leftover class of bug rather than just tidy it:

1. Decisions are computed once, before manifests change (like
   `collectOxlintOwnerDirs`), and passed down. No layer re-reads `package.json`
   to decide.
2. Tests loop over `BUNDLED_TOOL_POLICIES`. For each policy, a package that
   declares the tool at runtime must come out unchanged in every layer: scripts,
   lint-staged, tsconfig types, config files, imports, catalog. A new layer that
   ignores decisions fails these tests for every tool at once.

### Landing path

Each phase is one small PR. None of them depends on a later one.

**Phase 0 (this branch).** `tool-policy.ts` with oxfmt and tsdown policies and
the decision helpers, plus unit tests. `splitRuleDocuments` moves from
`core-finalization.ts` to `shared.ts` because a second module needs it. No
behavior change.

**Phase 1 (after #3593, #3594, #3607 land).**

- Replace the spike's `hasRuntimeDeclaration` with `declaresRuntimeDependency`.
- Add policies for oxlint (with `packageOwnsOxlintApi`), `@vitest/browser`, and
  `@vitest/browser-preview`. Derive `REMOVE_PACKAGES` from the table. Since
  `shared.ts` constants such as `PROVIDER_OVERRIDE_DROP_NAMES` are built from it
  at load time, either the table moves into `shared.ts` or `tool-policy.ts`
  becomes a second pure leaf that siblings import directly. The README rules
  need one line for the second option.
- Route package scripts, lint-staged extraction, `rewriteCorePackageScripts`,
  and `hasCorePackageScriptRewrites` through
  `filterScriptRules(yaml, skippedScriptRules(decisions))`. This replaces
  `scriptRulesYamlForPackage`. `getScriptRulesYaml(true)` becomes
  `filterScriptRules(yaml, new Set(['replace-lint-staged']))`.
- Route dependency removal through `replacedPackages(decisions)`. Decisions need
  more than the manifest. `bundledPackagesToRemove` already takes
  `retainedBrowserPackages` from `collectRetainedImportDependencies().browser`.
  Two packages with the same `@vitest/browser` devDependency keep or replace it
  depending on a preserved import. Pass that scan (or an equivalent context)
  into `decideTools`. Do not drop that exclusion when moving removal onto the
  table.
- Snapshots should not change, because the stack already defines the behavior.

**Phase 2.** Compute `Map<packageDir, ToolDecisions>` once in
`rewriteStandaloneProject` / `rewriteMonorepo`, next to
`collectOxlintOwnerDirs`. Pass it to:

- `rewriteLintStagedConfigFile` and the staged config in `installGitHooks`
- `rewriteTsconfigTypes` (skip `skippedTsconfigTypes`)
- `mergeViteConfigFiles` and `mergeTsdownConfigFile` (add a config key field to
  the policy; do not merge and delete `.oxfmtrc.json` for a package that keeps
  oxfmt)
- catalog writers, using `workspaceToolDecision`; this can absorb the tool part
  of `collectCatalogAdditions`
- the existing-Vite+ path: `reconcileVitePlusBootstrapPackage` and
  `detectPendingCoreMigration`, so a later run uses the same answer

Open question for this phase: should `injectFmtDefaults` add a `fmt` block for
a package that keeps oxfmt? Nothing reads it there, so it is harmless but
noisy.

**Phase 3. Rust.** Generalize `oxlint_owner_dirs` into kept tools per
directory, for example `kept_tools: HashMap<PathBuf, Vec<String>>` in
`RewriteImportsOptions`. OR it with Rust's own `package.json` check at first,
so nothing loosens. Once the TS decision covers every case, delete the
duplicate rule in `get_package_rewrite_context`. The pack config upgrade already
follows `skip_tsdown` and needs no separate change.

**Phase 4, only if a new later-run tool needs it.** Formalize the existing
detect / confirm / migrate steps in `collectMigrationPlan` and
`executeMigrationPlan` as a small interface. This is the part of the hook idea
that fits. Do not do it until a fourth or fifth similar block makes the
repetition real.

The stacked PRs should keep landing their behavior fixes on their own. This
work is additive. Once they are in, phase 1 moves their rules into the policy
table without changing behavior.

One overlap to know about: #3607 calls `splitRuleDocuments` inside
`core-finalization.ts`. After the phase 0 move, that file imports it from
`./shared.ts`. Whichever lands second needs a one-line import fix.

## The spike

Files:

- `packages/cli/src/migration/migrator/tool-policy.ts`
- `packages/cli/src/migration/__tests__/tool-policy.spec.ts`
- `splitRuleDocuments` moved to `shared.ts`, and a barrel line plus README row
  for the new module

What it has:

- `BundledToolPolicy`: `tool`, `packages`, `scriptRules`, `tsconfigTypes`,
  `shouldKeep`.
- `OXFMT_POLICY` and `TSDOWN_POLICY`, using the agreed runtime-declaration rule.
- `decideTool(policy, pkg)` → `'absent' | 'keep' | 'replace'`, and
  `decideTools(pkg)` for the whole table. `shouldKeep` is checked first, so a
  related runtime declaration that is not in `packages` can still yield `keep`.
- Helpers that turn decisions into layer inputs: `replacedPackages`,
  `skippedScriptRules`, `skippedTsconfigTypes`, `filterScriptRules`.
- `workspaceToolDecision` for shared sinks: `keep` wins over `replace`, which
  wins over `absent`.

`absent` keeps the script rule. A script can call a tool that another workspace
package or the PATH provides, and migration rewrites it today.

`filterScriptRules` matches the whole `id:` line. The current
`getScriptRulesYaml` uses `document.includes('id: ...')`, which is safe for
`replace-lint-staged` but would also drop `replace-vite-version` and
`replace-vite-subcommand` if anyone filtered `replace-vite` that way.

The tests cover absent / keep / replace for both tools in every dependency
field, and run the real native `rewriteScripts` on the filtered
`vite-tools.yml`: `oxfmt --check` stays for a package that declares oxfmt at
runtime, and becomes `vp fmt --check` for a devDependency-only package. Two
drift tests check that every policy's rule ids exist in `vite-tools.yml` and
every policy package is in `REMOVE_PACKAGES`.

Left out on purpose:

- Wiring into any live layer.
- Policies for oxlint, `@vitest/browser*`, and lint-staged. `vite` and `vitest`
  do not fit this table (see section 2).
- Import specifiers, config keys, and the Rust data path.
- Per-layer overrides of `shouldKeep`. Add one only when a real layer needs a
  different answer.
- "Keep" means "leave every declaration of the tool alone", as in #3593. `main`
  is different for oxlint: it keeps the `dependencies` / `peerDependencies`
  entries and still removes the devDependency.

### Adding a third tool

With the table in place, oxlint is a new policy object. Do not put every
related package behind one `shouldKeep`. `packageOwnsOxlintApi` is the keep
rule for `oxlint` (and it also has to fire when the package only declares
`@oxlint/plugins`, which is why `decideTool` consults `shouldKeep` before the
presence check). `oxlint-tsgolint` is a leftover backend with the ordinary
runtime-declaration rule. Sharing the API-ownership predicate across both names
would mark a runtime `oxlint-tsgolint` dependency for deletion. Give the
backend its own policy, or decide each name in `packages` on its own and let
tool-level keep signals apply only to the names they belong to.
`@oxlint/plugins` itself is not a removal candidate here;
`dropDeadOxlintPluginsDependency` still handles it after the source scan.

```ts
export const OXLINT_POLICY: BundledToolPolicy = {
  tool: 'oxlint',
  packages: ['oxlint'],
  scriptRules: ['replace-oxlint'],
  tsconfigTypes: [],
  // A published plugin may declare only `@oxlint/plugins`.
  shouldKeep: packageOwnsOxlintApi,
};

export const OXLINT_TSGOLINT_POLICY: BundledToolPolicy = {
  tool: 'oxlint-tsgolint',
  packages: ['oxlint-tsgolint'],
  scriptRules: [],
  tsconfigTypes: [],
  shouldKeep: (pkg) => hasRuntimeDeclaration(pkg, 'oxlint-tsgolint'),
};

export const BUNDLED_TOOL_POLICIES = [
  OXFMT_POLICY,
  TSDOWN_POLICY,
  OXLINT_POLICY,
  OXLINT_TSGOLINT_POLICY,
];
```

The drift tests then check `replace-oxlint` and both package names. The
table-driven layer tests from phase 1 and 2 check every layer for the new tool
without new test code. A new import specifier for Rust is the one change that
still crosses the boundary.

## Validating

```bash
pnpm -F vite-plus exec vitest run src/migration/__tests__/tool-policy.spec.ts
```

The spike changes no migration behavior, so the migration snapshot suite is not
needed for it.
