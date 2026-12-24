import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { lint } from '../src/commands/lint.js';
import { RULES } from '../src/core/lint.js';
import { artifactLocation } from '../src/core/sarif.js';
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

  it('returns 1 for a file in migrationsDir with no UP marker', async () => {
    const f = file('001_a.sql', 'CREATE TABLE t (id INT);');
    expect(await lint([f], mysql(), { format: 'json' })).toBe(1);
    expect(json().findings.map((x: { rule: string }) => x.rule)).toEqual(['missing-up-section', 'missing-down-section']);
  });

  it('returns 2 for a bad --format, --mysql-version or --ignore', async () => {
    const f = file('001_a.sql', CLEAN_FILE);
    expect(await lint([f], null, { format: 'xml' })).toBe(2);
    expect(await lint([f], null, { mysqlVersion: 'eight' })).toBe(2);
    expect(await lint([f], null, { ignore: 'no-such-rule' })).toBe(2);
    expect(await lint([f], null, { ignore: 'toString' })).toBe(2);
    expect(err.join('\n')).toContain('Unknown rule(s) in --ignore: toString');
  });

  it('returns 2 for a missing file and for a directory with no .sql file', async () => {
    expect(await lint([join(dir, 'nope.sql')], null, {})).toBe(2);
    expect(err.join('\n')).toContain('File not found or not readable');
    expect(await lint([join(dir, 'migrations')], null, {})).toBe(2);
    expect(err.join('\n')).toContain('No .sql files in directory');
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

describe('migra lint: command-line usage errors', { timeout: 30_000 }, () => {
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

// A Prisma migrations folder: one directory per migration, each with a
// migration.sql and no UP/DOWN markers, next to a migration_lock.toml.
const prisma = (name: string, sql: string): string => {
  const folder = join(dir, 'prisma', 'migrations', name);
  mkdirSync(folder, { recursive: true });
  const path = join(folder, 'migration.sql');
  writeFileSync(path, sql);
  return path;
};

const PRISMA_INIT = `-- CreateTable
CREATE TABLE \`User\` (
    \`id\` INTEGER NOT NULL AUTO_INCREMENT,
    \`email\` VARCHAR(191) NOT NULL,
    UNIQUE INDEX \`User_email_key\`(\`email\`),
    PRIMARY KEY (\`id\`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE \`Post\` (
    \`id\` INTEGER NOT NULL AUTO_INCREMENT,
    \`authorId\` INTEGER NOT NULL,
    PRIMARY KEY (\`id\`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE \`Post\` ADD CONSTRAINT \`Post_authorId_fkey\` FOREIGN KEY (\`authorId\`) REFERENCES \`User\`(\`id\`) ON DELETE RESTRICT ON UPDATE CASCADE;
`;

const PRISMA_CHANGE = `-- AlterTable
ALTER TABLE \`User\` DROP COLUMN \`legacy\`,
    MODIFY \`email\` VARCHAR(320) NOT NULL;

-- AlterTable
UPDATE \`User\` SET \`email\` = LOWER(\`email\`);
`;

describe('lint command: directories and plain .sql files', () => {
  it('walks a Prisma migrations folder, reads migration.sql as plain SQL and skips other files', async () => {
    prisma('20260101000000_init', PRISMA_INIT);
    const change = prisma('20260201000000_change', PRISMA_CHANGE);
    writeFileSync(join(dir, 'prisma', 'migrations', 'migration_lock.toml'), 'provider = "mysql"');
    expect(await lint([join(dir, 'prisma', 'migrations')], null, { format: 'json', mysqlVersion: '8.0.35' })).toBe(1);
    const r = json();
    expect(r.files.map((f: string) => f.replace(/\\/g, '/').split('/').slice(-2).join('/'))).toEqual([
      '20260101000000_init/migration.sql',
      '20260201000000_change/migration.sql',
    ]);
    expect(r.findings.map((f: { file: string; rule: string; line: number; severity: string; section: string }) => [
      f.file === change ? 'change' : 'init',
      f.rule,
      f.line,
      f.severity,
      f.section,
    ])).toEqual([
      ['change', 'destructive', 2, 'warning', 'file'],
      ['change', 'column-definition-change', 2, 'warning', 'file'],
      ['change', 'no-algorithm-lock', 2, 'info', 'file'],
      ['change', 'unbounded-dml', 6, 'error', 'file'],
    ]);
    expect(r.summary).toEqual({ errors: 1, warnings: 2, info: 1 });
  });

  it('reads a marker-less file outside migrationsDir as plain SQL', async () => {
    const path = join(dir, 'seed.sql');
    writeFileSync(path, 'DELETE FROM sessions;');
    expect(await lint([path], mysql(), { format: 'json' })).toBe(1);
    expect(json().findings.map((f: { rule: string }) => f.rule)).toEqual(['unbounded-dml']);
  });

  it('reads a file with a real UP marker line as a migration wherever it is', async () => {
    const path = join(dir, 'loose.sql');
    writeFileSync(path, '-- UP\nCREATE TABLE a (id INT);');
    expect(await lint([path], null, { format: 'json' })).toBe(0);
    expect(json().findings.map((f: { rule: string }) => f.rule)).toEqual(['missing-down-section']);
  });

  it('reads a Prisma migration.sql as plain SQL even when a line looks like a migra marker', async () => {
    // Read as a migra file, the DROP above the marker would never be linted.
    const path = prisma('20260301000000_odd', 'DROP TABLE users;\n-- up\nSELECT 1;');
    expect(await lint([path], null, { format: 'json' })).toBe(0);
    expect(json().findings.map((f: { rule: string; line: number }) => [f.rule, f.line])).toEqual([['destructive', 1]]);
  });

  it('follows a symlinked or junction directory once, even when it loops back', async () => {
    const real = join(dir, 'real');
    mkdirSync(real);
    writeFileSync(join(real, 'a.sql'), 'DELETE FROM sessions;');
    const walk = join(dir, 'walk');
    mkdirSync(walk);
    symlinkSync(real, join(walk, 'linked'), 'junction');
    symlinkSync(walk, join(walk, 'loop'), 'junction');
    expect(await lint([walk], null, { format: 'json' })).toBe(1);
    const r = json();
    expect(r.files.map((f: string) => f.replace(/\\/g, '/').split('/').slice(-2).join('/'))).toEqual(['linked/a.sql']);
    expect(r.findings.map((f: { rule: string }) => f.rule)).toEqual(['unbounded-dml']);
  });

  it('treats a file reached through a link to migrationsDir as a migration', async () => {
    file('001_noup.sql', 'SELECT 1;');
    const walk = join(dir, 'walk');
    mkdirSync(walk);
    symlinkSync(join(dir, 'migrations'), join(walk, 'alias'), 'junction');
    expect(await lint([walk], mysql(), { format: 'json' })).toBe(1);
    expect(json().findings.map((f: { rule: string }) => f.rule)).toEqual(['missing-up-section', 'missing-down-section']);
  });

  it.runIf(process.platform === 'win32')('matches migrationsDir without regard to case on Windows', async () => {
    const path = file('001_noup.sql', 'SELECT 1;');
    const config = { ...mysql(), migrationsDir: join(dir, 'MIGRATIONS') };
    expect(await lint([path], config, { format: 'json' })).toBe(1);
    expect(json().findings.map((f: { rule: string }) => f.rule)).toEqual(['missing-up-section', 'missing-down-section']);
  });

  it('names a clean file by its path, so two migration.sql files can be told apart', async () => {
    const a = prisma('20260101000000_a', 'CREATE TABLE a (id INT);');
    const b = prisma('20260102000000_b', 'CREATE TABLE b (id INT);');
    expect(await lint([join(dir, 'prisma', 'migrations')], null, {})).toBe(0);
    expect(out.filter((l) => l.includes('✓'))).toEqual([`  ✓ ${a}`, `  ✓ ${b}`]);
  });

  it('--strict makes destructive an error and the exit code 1', async () => {
    const path = join(dir, 'drop.sql');
    writeFileSync(path, 'DROP TABLE old_audit;');
    expect(await lint([path], null, {})).toBe(0);
    expect(await lint([path], null, { strict: true })).toBe(1);
  });

  it('prints the fix hint in text output, without a section label for plain files', async () => {
    const path = join(dir, 'seed.sql');
    writeFileSync(path, 'DELETE FROM sessions;');
    expect(await lint([path], null, {})).toBe(1);
    const text = out.join('\n');
    expect(text).toMatch(/ {4}1 {2}error {4}unbounded-dml\n/);
    expect(text).toContain('fix: Add a WHERE clause.');
  });
});

describe('lint command: SARIF output', () => {
  it('writes a SARIF 2.1.0 log with rules, ruleIndex, a forward-slash uri and a 1-based startLine', async () => {
    mkdirSync(join(dir, '.git'));
    const change = prisma('20260201000000_change', PRISMA_CHANGE);
    const cwd = process.cwd();
    process.chdir(join(dir, 'prisma'));
    try {
      expect(await lint([change], null, { format: 'sarif', mysqlVersion: '8.0.35' })).toBe(1);
    } finally {
      process.chdir(cwd);
    }
    const log = json();
    expect(log.version).toBe('2.1.0');
    expect(log.$schema).toBe('https://json.schemastore.org/sarif-2.1.0.json');
    const driver = log.runs[0].tool.driver;
    expect(driver.name).toBe('migra-lint');
    expect(driver.version).toBe(createRequire(import.meta.url)('../package.json').version);
    const ids = driver.rules.map((r: { id: string }) => r.id);
    expect(ids).toEqual(Object.keys(RULES));
    const unbounded = driver.rules[ids.indexOf('unbounded-dml')];
    expect(unbounded).toMatchObject({
      defaultConfiguration: { level: 'error' },
      helpUri: 'https://github.com/faizkhairi/migra-cli#unbounded-dml',
    });
    expect(driver.rules[ids.indexOf('no-algorithm-lock')].defaultConfiguration.level).toBe('note');
    const results = log.runs[0].results.map((r: any) => [
      r.ruleId,
      r.ruleIndex === ids.indexOf(r.ruleId),
      r.level,
      r.locations[0].physicalLocation.artifactLocation.uri,
      r.locations[0].physicalLocation.artifactLocation.uriBaseId,
      r.locations[0].physicalLocation.region.startLine,
    ]);
    const uri = 'prisma/migrations/20260201000000_change/migration.sql';
    expect(results).toEqual([
      ['destructive', true, 'warning', uri, '%SRCROOT%', 2],
      ['column-definition-change', true, 'warning', uri, '%SRCROOT%', 2],
      ['no-algorithm-lock', true, 'note', uri, '%SRCROOT%', 2],
      ['unbounded-dml', true, 'error', uri, '%SRCROOT%', 6],
    ]);
  });

  it('reports a failure on stderr only, so stdout never holds a broken log', async () => {
    expect(await lint([join(dir, 'nope.sql')], null, { format: 'sarif' })).toBe(2);
    expect(out).toEqual([]);
    expect(err.join('\n')).toContain('nope.sql');
  });

  it('percent-encodes path segments', async () => {
    mkdirSync(join(dir, '.git'));
    const folder = join(dir, 'db scripts');
    mkdirSync(folder);
    writeFileSync(join(folder, 'a#1.sql'), 'DELETE FROM t;');
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      expect(await lint([folder], null, { format: 'sarif' })).toBe(1);
    } finally {
      process.chdir(cwd);
    }
    expect(json().runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri).toBe('db%20scripts/a%231.sql');
  });
});

describe('migra lint: end to end through the CLI entry', { timeout: 30_000 }, () => {
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm')).href;
  const entry = join(process.cwd(), 'src', 'index.ts');
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ['--import', tsx, entry, 'lint', ...args], {
      cwd: dir,
      encoding: 'utf-8',
      env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
    });

  it('lints a directory as SARIF and exits 1 on an error-level finding', () => {
    mkdirSync(join(dir, '.git'));
    prisma('20260201000000_change', PRISMA_CHANGE);
    const r = run('prisma/migrations', '--format', 'sarif', '--mysql-version', '8.0.35');
    expect(r.status).toBe(1);
    const log = JSON.parse(r.stdout);
    expect(log.runs[0].results.map((x: any) => [x.ruleId, x.locations[0].physicalLocation.region.startLine])).toEqual([
      ['destructive', 2],
      ['column-definition-change', 2],
      ['no-algorithm-lock', 2],
      ['unbounded-dml', 6],
    ]);
  });

  it('exits 0 for warnings only, 1 with --strict, and 2 for a bad --format', () => {
    writeFileSync(join(dir, 'drop.sql'), 'DROP TABLE old_audit;');
    expect(run('drop.sql').status).toBe(0);
    const strict = run('drop.sql', '--strict');
    expect(strict.status).toBe(1);
    expect(strict.stdout).toContain('error    destructive');
    expect(run('drop.sql', '--format', 'xml').status).toBe(2);
  });

  it('honours a suppression comment', () => {
    writeFileSync(join(dir, 'backfill.sql'), '-- migra-lint-disable-next-line unbounded-dml\nUPDATE users SET active = 1;\n');
    const r = run('backfill.sql');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('0 error(s), 0 warning(s), 0 info');
  });
});

const rules = () => json().findings.map((f: { rule: string }) => f.rule);

describe('lint command: telling a migra migration from plain SQL', () => {
  const sql = async (body: string) => {
    const path = join(dir, 'x.sql');
    writeFileSync(path, body);
    const code = await lint([path], mysql(), { format: 'json' });
    return { code, rules: rules() };
  };

  it('lints every statement when a marker-like comment follows SQL', async () => {
    const r = await sql('DROP TABLE users;\nDELETE FROM accounts;\n-- Up\nSELECT 1;\n');
    expect(r).toEqual({ code: 1, rules: ['destructive', 'unbounded-dml'] });
  });

  it('does not read a marker inside a string literal or a block comment', async () => {
    expect((await sql("INSERT INTO n VALUES ('a\n-- UP\n');\nDELETE FROM t;")).rules).toEqual(['unbounded-dml']);
    out = [];
    expect((await sql('/*\n-- UP\n*/\nDELETE FROM t;')).rules).toEqual(['unbounded-dml']);
  });

  it('reads a file with comments above its UP marker as a migration', async () => {
    const r = await sql('-- add a table\n/* ticket 1 */\n-- UP\nCREATE TABLE a (id INT);');
    expect(r.rules).toEqual(['missing-down-section']);
  });
});

describe('lint command: file encodings', () => {
  const le = Buffer.from('\uFEFFDELETE FROM sessions;\r\n', 'utf16le');
  it.each([
    ['UTF-16 LE', le],
    ['UTF-16 BE', Buffer.from(le).swap16()],
    ['UTF-8 with BOM', Buffer.from('\uFEFFDELETE FROM sessions;\r\n', 'utf-8')],
  ])('decodes %s', async (_name, bytes) => {
    const path = join(dir, 'enc.sql');
    writeFileSync(path, bytes);
    expect(await lint([path], null, { format: 'json' })).toBe(1);
    expect(rules()).toEqual(['unbounded-dml']);
  });
});

describe('SARIF artifact location', () => {
  it('keeps a file whose name starts with two dots relative to the root', () => {
    expect(artifactLocation(join(dir, '..x.sql'), dir)).toEqual({ uri: '..x.sql', uriBaseId: '%SRCROOT%' });
    expect(artifactLocation(join(dir, '..d', 'a.sql'), dir).uri).toBe('..d/a.sql');
    expect(artifactLocation(join(dir, '..', 'a.sql'), dir).uriBaseId).toBeUndefined();
  });
});
