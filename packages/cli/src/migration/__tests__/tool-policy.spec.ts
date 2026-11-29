import { describe, expect, it } from 'vitest';

import { rewriteScripts } from '../../../binding/index.js';
import {
  BUNDLED_TOOL_POLICIES,
  OXFMT_POLICY,
  TSDOWN_POLICY,
  decideTool,
  decideTools,
  filterScriptRules,
  readRulesYaml,
  replacedPackages,
  rewriteScriptMap,
  skippedScriptRules,
  skippedTsconfigTypes,
  workspaceToolDecision,
  type BundledToolPolicy,
  type DependencyBag,
} from '../migrator.ts';
import { REMOVE_PACKAGES } from '../migrator/shared.ts';

const RUNTIME_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies'] as const;

function ruleIds(yaml: string): Array<string> {
  return Array.from(
    yaml.matchAll(/^id:\s*['"]?([^'"\s#]+)['"]?\s*(?:#.*)?$/gm),
    (match) => match[1],
  );
}

function rewrite(scripts: Record<string, string>, yaml: string): Record<string, string> {
  return rewriteScriptMap(scripts, (serialized) => rewriteScripts(serialized, yaml)) ?? scripts;
}

describe.each([OXFMT_POLICY, TSDOWN_POLICY])('decideTool($tool)', (policy) => {
  it('is absent when the package does not declare the tool', () => {
    expect(decideTool(policy, { devDependencies: { vite: '^8.0.0' } })).toBe('absent');
    expect(decideTool(policy, {})).toBe('absent');
  });

  it('replaces a devDependency-only declaration', () => {
    expect(decideTool(policy, { devDependencies: { [policy.tool]: '*' } })).toBe('replace');
  });

  it.each(RUNTIME_FIELDS)('keeps a declaration in %s', (field) => {
    expect(decideTool(policy, { [field]: { [policy.tool]: '*' } })).toBe('keep');
  });

  it('keeps a package that declares the tool in both devDependencies and peerDependencies', () => {
    const pkg: DependencyBag = {
      devDependencies: { [policy.tool]: '*' },
      peerDependencies: { [policy.tool]: '*' },
    };
    expect(decideTool(policy, pkg)).toBe('keep');
  });
});

describe('decideTool shouldKeep without a removable package', () => {
  const policy: BundledToolPolicy = {
    tool: 'example',
    packages: ['example'],
    scriptRules: [],
    tsconfigTypes: [],
    shouldKeep: (pkg) => pkg.peerDependencies?.['example-plugin'] !== undefined,
  };

  it('keeps a package that only declares a related runtime package', () => {
    const pkg: DependencyBag = { peerDependencies: { 'example-plugin': '*' } };
    expect(decideTool(policy, pkg)).toBe('keep');
    expect(replacedPackages(decideTools(pkg, [policy]))).toEqual([]);
  });
});

describe('decisions per layer', () => {
  const pkg: DependencyBag = {
    devDependencies: { oxfmt: '^0.50.0', tsdown: '^0.23.0' },
    peerDependencies: { tsdown: '*' },
  };

  it('removes only the replaced packages', () => {
    expect(replacedPackages(decideTools(pkg))).toEqual(['oxfmt']);
  });

  it('skips the script rules and tsconfig types of kept tools', () => {
    const decisions = decideTools(pkg);
    expect(skippedScriptRules(decisions)).toEqual(new Set(['replace-tsdown']));
    expect(skippedTsconfigTypes(decisions)).toEqual(new Set(['tsdown/client']));
  });

  it('skips nothing for absent tools', () => {
    const decisions = decideTools({ devDependencies: { vite: '^8.0.0' } });
    expect(replacedPackages(decisions)).toEqual([]);
    expect(skippedScriptRules(decisions).size).toBe(0);
    expect(skippedTsconfigTypes(decisions).size).toBe(0);
  });
});

describe('filterScriptRules', () => {
  const scripts = { fmt: 'oxfmt --check', build: 'tsdown', test: 'vitest run' };

  it('returns the rules unchanged when nothing is skipped', () => {
    const yaml = readRulesYaml();
    expect(filterScriptRules(yaml, new Set())).toBe(yaml);
  });

  it('keeps `oxfmt` in scripts of a package that declares oxfmt at runtime', () => {
    const decisions = decideTools({ dependencies: { oxfmt: '^0.50.0' } });
    const yaml = filterScriptRules(readRulesYaml(), skippedScriptRules(decisions));
    expect(rewrite(scripts, yaml)).toEqual({
      fmt: 'oxfmt --check',
      build: 'vp pack',
      test: 'vp test run',
    });
  });

  it('rewrites `oxfmt` in scripts of a package that declares it only as a devDependency', () => {
    const decisions = decideTools({ devDependencies: { oxfmt: '^0.50.0' } });
    const yaml = filterScriptRules(readRulesYaml(), skippedScriptRules(decisions));
    expect(rewrite(scripts, yaml)).toEqual({
      fmt: 'vp fmt --check',
      build: 'vp pack',
      test: 'vp test run',
    });
  });

  it('keeps `tsdown` in scripts of a package that declares tsdown as a peer', () => {
    const decisions = decideTools({ peerDependencies: { tsdown: '*' } });
    const yaml = filterScriptRules(readRulesYaml(), skippedScriptRules(decisions));
    expect(rewrite(scripts, yaml)).toEqual({
      fmt: 'vp fmt --check',
      build: 'tsdown',
      test: 'vp test run',
    });
  });

  it('drops only the rule with the exact id', () => {
    const yaml = readRulesYaml();
    const filtered = filterScriptRules(yaml, new Set(['replace-vite']));
    expect(ruleIds(filtered)).toEqual(ruleIds(yaml).filter((id) => id !== 'replace-vite'));
    expect(ruleIds(filtered)).toContain('replace-vite-version');
    expect(ruleIds(filtered)).toContain('replace-vite-subcommand');
  });

  it('skips a rule whose id is quoted or followed by a comment', () => {
    const yaml = ['---', 'id: "replace-oxfmt" # formatting', '---', 'id: replace-tsdown'].join('\n');
    expect(ruleIds(filterScriptRules(yaml, new Set(['replace-oxfmt'])))).toEqual(['replace-tsdown']);
  });
});

describe('workspaceToolDecision', () => {
  it('lets one package that keeps the tool keep it for the workspace', () => {
    expect(workspaceToolDecision(['replace', 'keep', 'absent'])).toBe('keep');
  });

  it('replaces the tool when no package keeps it', () => {
    expect(workspaceToolDecision(['absent', 'replace'])).toBe('replace');
  });

  it('is absent when no package declares the tool', () => {
    expect(workspaceToolDecision([])).toBe('absent');
    expect(workspaceToolDecision(['absent'])).toBe('absent');
  });
});

describe('policy table', () => {
  it('names script rules that exist in vite-tools.yml', () => {
    const ids = ruleIds(readRulesYaml());
    for (const policy of BUNDLED_TOOL_POLICIES) {
      for (const rule of policy.scriptRules) {
        expect(ids).toContain(rule);
      }
    }
  });

  it('names packages that migration removes today', () => {
    for (const policy of BUNDLED_TOOL_POLICIES) {
      for (const name of policy.packages) {
        expect(REMOVE_PACKAGES).toContain(name);
      }
    }
  });
});
