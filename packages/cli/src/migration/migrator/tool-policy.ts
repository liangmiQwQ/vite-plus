import type { DependencyBag } from './shared.ts';
import { findDeclaredSpec, splitRuleDocuments } from './shared.ts';

// Exploration spike. No migration phase consults these policies yet; see
// explore-plugin-architecture.md in this directory for the landing path.

export type ToolDecision = 'absent' | 'keep' | 'replace';

export interface BundledToolPolicy {
  tool: string;
  // Declarations that migration removes when it replaces the tool.
  packages: ReadonlyArray<string>;
  // Rule ids in `rules/vite-tools.yml` that turn the tool's command into `vp`.
  scriptRules: ReadonlyArray<string>;
  // `compilerOptions.types` entries that `rewriteTypesInTsconfig` moves to Vite+.
  tsconfigTypes: ReadonlyArray<string>;
  // Called only when the package declares one of `packages`.
  shouldKeep: (pkg: DependencyBag) => boolean;
}

// The rule agreed in the stacked PRs (#3593): a runtime declaration means the
// package publishes or runs the tool, and its consumers may not use Vite+.
// Replace with `declaresRuntimeDependency` from shared.ts once that lands.
function hasRuntimeDeclaration(pkg: DependencyBag, name: string): boolean {
  return (
    pkg.dependencies?.[name] !== undefined ||
    pkg.optionalDependencies?.[name] !== undefined ||
    pkg.peerDependencies?.[name] !== undefined
  );
}

export const OXFMT_POLICY: BundledToolPolicy = {
  tool: 'oxfmt',
  packages: ['oxfmt'],
  scriptRules: ['replace-oxfmt'],
  tsconfigTypes: [],
  shouldKeep: (pkg) => hasRuntimeDeclaration(pkg, 'oxfmt'),
};

export const TSDOWN_POLICY: BundledToolPolicy = {
  tool: 'tsdown',
  packages: ['tsdown'],
  scriptRules: ['replace-tsdown'],
  tsconfigTypes: ['tsdown/client'],
  shouldKeep: (pkg) => hasRuntimeDeclaration(pkg, 'tsdown'),
};

export const BUNDLED_TOOL_POLICIES: ReadonlyArray<BundledToolPolicy> = [
  OXFMT_POLICY,
  TSDOWN_POLICY,
];

export type ToolDecisions = ReadonlyMap<BundledToolPolicy, ToolDecision>;

export function decideTool(policy: BundledToolPolicy, pkg: DependencyBag): ToolDecision {
  // `shouldKeep` can look at related packages that are not in `packages`, e.g.
  // a published oxlint plugin that only declares `@oxlint/plugins`. Check it
  // first; otherwise those manifests would be reported as absent.
  if (policy.shouldKeep(pkg)) {
    return 'keep';
  }
  if (!policy.packages.some((name) => findDeclaredSpec(pkg, name) !== undefined)) {
    return 'absent';
  }
  return 'replace';
}

export function decideTools(
  pkg: DependencyBag,
  policies: ReadonlyArray<BundledToolPolicy> = BUNDLED_TOOL_POLICIES,
): ToolDecisions {
  return new Map(policies.map((policy) => [policy, decideTool(policy, pkg)]));
}

// A shared sink such as a catalog serves every package in the workspace. One
// package that keeps the tool still references the entry, so `keep` wins;
// deleting the entry would dangle that package's `catalog:` reference.
export function workspaceToolDecision(decisions: Iterable<ToolDecision>): ToolDecision {
  let result: ToolDecision = 'absent';
  for (const decision of decisions) {
    if (decision === 'keep') {
      return 'keep';
    }
    if (decision === 'replace') {
      result = 'replace';
    }
  }
  return result;
}

export function replacedPackages(decisions: ToolDecisions): Array<string> {
  return [...decisions]
    .filter(([, decision]) => decision === 'replace')
    .flatMap(([policy]) => policy.packages);
}

// An absent tool keeps its rules: a script can still call a tool that another
// workspace package or the PATH provides, and migration rewrites it today.
export function skippedScriptRules(decisions: ToolDecisions): Set<string> {
  return keptValues(decisions, (policy) => policy.scriptRules);
}

export function skippedTsconfigTypes(decisions: ToolDecisions): Set<string> {
  return keptValues(decisions, (policy) => policy.tsconfigTypes);
}

function keptValues(
  decisions: ToolDecisions,
  values: (policy: BundledToolPolicy) => ReadonlyArray<string>,
): Set<string> {
  return new Set(
    [...decisions]
      .filter(([, decision]) => decision === 'keep')
      .flatMap(([policy]) => values(policy)),
  );
}

// Match the `id:` key, allowing quotes and a trailing comment. A substring
// check would let `replace-vite` also drop `replace-vite-version` and
// `replace-vite-subcommand`.
const RULE_ID_PATTERN = /^id:\s*['"]?([^'"\s#]+)['"]?\s*(?:#.*)?$/m;

export function filterScriptRules(yaml: string, skipped: ReadonlySet<string>): string {
  if (skipped.size === 0) {
    return yaml;
  }
  return splitRuleDocuments(yaml)
    .filter((document) => {
      const id = RULE_ID_PATTERN.exec(document)?.[1];
      return id === undefined || !skipped.has(id);
    })
    .join('\n');
}
