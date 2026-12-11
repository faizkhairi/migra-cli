import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { lint } from '../src/commands/lint.js';
import type { MigraConfig } from '../src/types.js';

let dir: string;
let out: string[];
let err: string[];

const mysql = (): MigraConfig => ({
  client: 'mysql2',
  connection: 'mysql://user:pass@127.0.0.1:1/none',
  migrationsDir: join(dir, 'migrations'),
});

const file = (name: string, body: string): string => {
  const path = join(dir, 'migrations', name);
  writeFileSync(path, body);
  return path;
};

const json = () => JSON.parse(out.join('\n'));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'migra-lint-'));
  mkdirSync(join(dir, 'migrations'));
  out = [];
  err = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void out.push(a.join(' ')));
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void err.push(a.join(' ')));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const ERROR_FILE = '-- UP\nALTER TABLE t DROP PRIMARY KEY;\n-- DOWN\nSELECT 1;';
const WARN_FILE = '-- UP\nALTER TABLE t ADD PRIMARY KEY (id), LOCK=NONE;\n-- DOWN\nSELECT 1;';
const CLEAN_FILE = '-- UP\nALTER TABLE t ADD INDEX i (c), LOCK=NONE;\n-- DOWN\nALTER TABLE t DROP INDEX i, LOCK=NONE;';

describe('lint command: exit codes', () => {
  it('returns 1 when an error-level finding remains', async () => {
    expect(await lint([file('001_a.sql', ERROR_FILE)], null, {})).toBe(1);
  });

  it('returns 0 for a clean file and prints a check mark', async () => {
    expect(await lint([file('001_a.sql', CLEAN_FILE)], null, {})).toBe(0);
    expect(out.join('\n')).toContain('001_a.sql');
    expect(out.join('\n')).toContain('0 error(s), 0 warning(s), 0 info');
  });

  it('returns 0 when only warnings remain, and 1 again when the error is not ignored', async () => {
    const f = file('001_a.sql', '-- UP\nALTER TABLE t MODIFY c BIGINT;\n-- DOWN\nSELECT 1;');
    expect(await lint([f], null, { ignore: 'no-algorithm-lock' })).toBe(0);
    expect(await lint([file('002_b.sql', ERROR_FILE)], null, {})).toBe(1);
    expect(await lint([file('003_c.sql', ERROR_FILE)], null, { ignore: 'blocking-drop-primary-key' })).toBe(0);
  });

  it('returns 1 for a file with no UP marker', async () => {
    expect(await lint([file('001_a.sql', 'ALTER TABLE t DROP PRIMARY KEY;')], null, {})).toBe(1);
  });

  it('returns 2 for a bad --format, --mysql-version or --ignore', async () => {
    const f = file('001_a.sql', CLEAN_FILE);
    expect(await lint([f], null, { format: 'xml' })).toBe(2);
    expect(await lint([f], null, { mysqlVersion: 'eight' })).toBe(2);
    expect(await lint([f], null, { ignore: 'no-such-rule' })).toBe(2);
    expect(await lint([f], null, { ignore: 'toString' })).toBe(2);
    expect(err.join('\n')).toContain('Unknown rule(s) in --ignore: toString');
  });

  it('returns 2 for a missing file and for a directory', async () => {
    expect(await lint([join(dir, 'nope.sql')], null, {})).toBe(2);
    expect(await lint([join(dir, 'migrations')], null, {})).toBe(2);
    expect(err.join('\n')).toContain('Not a file');
  });

  it('returns 2 when files and --all are both given', async () => {
    expect(await lint([file('001_a.sql', CLEAN_FILE)], mysql(), { all: true })).toBe(2);
  });

  it('returns 2 with no files and no migra.json', async () => {
    expect(await lint([], null, {})).toBe(2);
  });

  it('returns 2 when the pending list cannot be read from the database', async () => {
    file('001_a.sql', ERROR_FILE);
    expect(await lint([], mysql(), {})).toBe(2);
    expect(err.join('\n')).toMatch(/Could not read applied migrations .*Pass --all/);
  });
});

describe('lint command: targets', () => {
  it('--all lints every .sql file in migrationsDir without a database', async () => {
    file('001_a.sql', CLEAN_FILE);
    file('002_b.sql', ERROR_FILE);
    writeFileSync(join(dir, 'migrations', 'notes.txt'), 'ALTER TABLE t DROP PRIMARY KEY');
    expect(await lint([], mysql(), { all: true, format: 'json' })).toBe(1);
    const r = json();
    expect(r.files.map((f: string) => f.replace(/\\/g, '/').split('/').pop())).toEqual(['001_a.sql', '002_b.sql']);
    expect(r.summary).toEqual({ errors: 1, warnings: 0, info: 1 });
  });

  it('--all on an empty migrationsDir returns 0 with the full JSON shape', async () => {
    expect(await lint([], mysql(), { all: true, format: 'json' })).toBe(0);
    expect(json()).toEqual({
      mysqlVersion: '8.0.0',
      files: [],
      findings: [],
      summary: { errors: 0, warnings: 0, info: 0 },
    });
  });

  it.each(['pg', 'better-sqlite3'] as const)('prints the MySQL-only notice for %s and returns 0', async (client) => {
    const f = file('001_a.sql', ERROR_FILE);
    expect(await lint([f], { ...mysql(), client }, { format: 'json' })).toBe(0);
    expect(json()).toMatchObject({
      mysqlVersion: '8.0.0',
      files: [],
      findings: [],
      summary: { errors: 0, warnings: 0, info: 0 },
      client,
      mysqlOnly: true,
    });
  });
});

describe('lint command: JSON output', () => {
  it('lists each finding with file, rule, severity, section, line and message', async () => {
    const f = file('001_a.sql', ERROR_FILE);
    expect(await lint([f], null, { format: 'json', mysqlVersion: '8.0.35' })).toBe(1);
    const r = json();
    expect(r.mysqlVersion).toBe('8.0.35');
    expect(r.findings[0]).toMatchObject({
      file: f,
      rule: 'blocking-drop-primary-key',
      severity: 'error',
      section: 'up',
      line: 2,
    });
    expect(typeof r.findings[0].message).toBe('string');
  });

  it('prints {error} on stdout when linting cannot run', async () => {
    expect(await lint([join(dir, 'nope.sql')], null, { format: 'json' })).toBe(2);
    expect(json()).toEqual({ error: expect.stringContaining('nope.sql') });
  });

  it('keeps warnings in the summary', async () => {
    const f = file('001_a.sql', WARN_FILE);
    expect(await lint([f], null, { format: 'json' })).toBe(0);
    expect(json().summary).toEqual({ errors: 0, warnings: 1, info: 0 });
  });
});

describe('migra lint: command-line usage errors', () => {
  // Runs the real CLI entry so commander's own parsing is covered.
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm')).href;
  const entry = join(process.cwd(), 'src', 'index.ts');
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ['--import', tsx, entry, 'lint', ...args], {
      cwd: dir,
      encoding: 'utf-8',
    });

  it('exits 0 for a clean file', () => {
    expect(run(file('001_ok.sql', CLEAN_FILE)).status).toBe(0);
  });

  it('exits 2, not 1, for an unknown option', () => {
    const r = run(file('001_ok.sql', CLEAN_FILE), '--bogus');
    expect(r.stderr).toContain("unknown option '--bogus'");
    expect(r.status).toBe(2);
  });

  it('exits 2 for an option missing its value', () => {
    expect(run('--format').status).toBe(2);
  });

  it('exits 0 for --help', () => {
    expect(run('--help').status).toBe(0);
  });
});
