/**
 * SARIF 2.1.0 output for `migra lint --format sarif`, for GitHub code
 * scanning and other SARIF viewers.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { RULES, type LintFinding, type Severity } from './lint.js';

const REPO_URL = 'https://github.com/faizkhairi/migra-cli';

const LEVEL: Record<Severity, 'error' | 'warning' | 'note'> = {
  error: 'error',
  warning: 'warning',
  info: 'note',
};

function toolVersion(): string {
  // src/core/sarif.ts and dist/core/sarif.js both sit two levels below the package root.
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf-8')) as { version: string };
  return pkg.version;
}

/**
 * The nearest ancestor of `dir` (or `dir` itself) that holds a `.git` entry,
 * so result paths are relative to the repository root. Falls back to `dir`.
 */
export function findRepoRoot(dir: string): string {
  let current = resolve(dir);
  for (;;) {
    if (existsSync(join(current, '.git'))) return current;
    const parent = dirname(current);
    if (parent === current) return resolve(dir);
    current = parent;
  }
}

/**
 * The artifact location of a file: a URI relative to `root` with forward
 * slashes and each segment percent-encoded, or an absolute file URI when the
 * file is outside `root`.
 */
export function artifactLocation(file: string, root: string): { uri: string; uriBaseId?: string } {
  const rel = relative(root, resolve(file));
  if (rel === '' || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
    return { uri: pathToFileURL(resolve(file)).href };
  }
  const uri = rel
    .split(/[\\/]/)
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return { uri, uriBaseId: '%SRCROOT%' };
}

export interface SarifFileFindings {
  file: string;
  findings: LintFinding[];
}

/** Build a SARIF 2.1.0 log. `root` is the directory result paths are relative to. */
export function toSarif(results: SarifFileFindings[], root: string): Record<string, unknown> {
  const ids = Object.keys(RULES);
  const rules = ids.map((id) => {
    const rule = RULES[id];
    const helpUri = `${REPO_URL}#${id}`;
    return {
      id,
      name: id,
      shortDescription: { text: rule.summary },
      fullDescription: { text: rule.summary },
      helpUri,
      help: {
        text: `${rule.hint} See ${helpUri}`,
        markdown: `${rule.hint} See the [migra-cli README](${helpUri}).`,
      },
      defaultConfiguration: { level: LEVEL[rule.severity] },
    };
  });

  const sarifResults = results.flatMap((r) =>
    r.findings.map((f) => ({
      ruleId: f.rule,
      ruleIndex: ids.indexOf(f.rule),
      level: LEVEL[f.severity],
      message: { text: f.message },
      locations: [
        {
          physicalLocation: {
            artifactLocation: artifactLocation(r.file, root),
            region: { startLine: f.line },
          },
        },
      ],
    }))
  );

  const version = toolVersion();
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'migra-lint',
            version,
            semanticVersion: version,
            informationUri: REPO_URL,
            rules,
          },
        },
        results: sarifResults,
      },
    ],
  };
}
