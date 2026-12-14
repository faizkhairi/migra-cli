import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

// Runs the real CLI entry, so the error handling around each command is covered.
const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm')).href;
const entry = join(process.cwd(), 'src', 'index.ts');

let dir: string;

const config = (cfg: object) =>
  writeFileSync(join(dir, 'migra.json'), JSON.stringify({ migrationsDir: './migrations', ...cfg }));

const migra = (...args: string[]) =>
  spawnSync(process.execPath, ['--import', tsx, entry, ...args], {
    cwd: dir,
    encoding: 'utf-8',
    env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
  });

const STACK_LINE = /^\s+at /m;

// Each case spawns the CLI through tsx, which compiles the TypeScript entry on every start: about
// 2 to 4 s a spawn on Windows, so the four-spawn case runs past Vitest's 5 s default there.
const CLI_TIMEOUT = 30_000;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'migra-cli-'));
  mkdirSync(join(dir, 'migrations'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('migra: errors print one clean message', { timeout: CLI_TIMEOUT }, () => {
  it.each([
    ['pg', 'postgres://user:pass@127.0.0.1:1/none'],
    ['mysql2', { host: '127.0.0.1', port: 1, user: 'user', password: 'pass', database: 'none' }],
  ])('%s: a refused connection on status exits 1 with no stack trace', (client, connection) => {
    config({ client, connection });
    const r = migra('status');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Could not connect to the database (connect ECONNREFUSED 127.0.0.1:1).');
    expect(r.stderr).not.toMatch(STACK_LINE);
    expect(r.stdout).not.toMatch(STACK_LINE);
  });

  it('prints the stack trace with --verbose', () => {
    config({ client: 'pg', connection: 'postgres://user:pass@127.0.0.1:1/none' });
    const r = migra('status', '--verbose');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Could not connect to the database');
    expect(r.stderr).toMatch(STACK_LINE);
  });

  it('names a driver that cannot load, without the Knex install hint or require stack', () => {
    config({ client: 'oracledb', connection: {} });
    const r = migra('status');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Database driver 'oracledb' could not be loaded");
    expect(`${r.stdout}${r.stderr}`).not.toContain('Require stack');
    expect(`${r.stdout}${r.stderr}`).not.toContain('npm install');
  });

  it('up: a failing statement exits 1 and names the file line', () => {
    config({ client: 'better-sqlite3', connection: { filename: './t.db' } });
    writeFileSync(
      join(dir, 'migrations', '001_bad.sql'),
      '-- UP\nCREATE TABLE a (id INTEGER);\nCREATE TABLE b (id INTEGER,,);\n-- DOWN\nDROP TABLE b;\n'
    );
    const r = migra('up');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("'001_bad.sql' UP failed at line 3");
    expect(r.stderr).toContain('Statement: CREATE TABLE b (id INTEGER,,)');
    expect(r.stderr).not.toMatch(STACK_LINE);
  });
});

describe('migra up and down: several statements per section on SQLite', { timeout: CLI_TIMEOUT }, () => {
  it('applies, reports and rolls back', () => {
    config({ client: 'better-sqlite3', connection: { filename: './t.db' } });
    writeFileSync(
      join(dir, 'migrations', '001_two.sql'),
      '-- UP\nCREATE TABLE a (id INTEGER PRIMARY KEY);\nCREATE TABLE b (id INTEGER PRIMARY KEY);\n\n-- DOWN\nDROP TABLE b;\nDROP TABLE a;\n'
    );
    const up = migra('up');
    expect(up.status).toBe(0);
    expect(migra('status').stdout).toMatch(/Applied\s+.\s+1\s+.\s+001_two\.sql/);
    const down = migra('down', '--yes', '--force');
    expect(down.status).toBe(0);
    expect(migra('status').stdout).toMatch(/Pending\s+.\s+-\s+.\s+001_two\.sql/);
  });
});

describe('migra generate', { timeout: CLI_TIMEOUT }, () => {
  it('refuses the foreign key template on SQLite and writes no file', () => {
    config({ client: 'better-sqlite3', connection: { filename: './t.db' } });
    const r = migra('generate', 'link orders', '--template', 'add-foreign-key');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('SQLite cannot add a foreign key to an existing table');
    expect(readdirSync(join(dir, 'migrations'))).toEqual([]);
  });

  it('exits 1 for an unknown template', () => {
    config({ client: 'pg', connection: {} });
    const r = migra('generate', 'x', '--template', 'nope');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Unknown template: nope. Available: create-table');
  });

  it('writes the MySQL index template for a mysql2 project', () => {
    config({ client: 'mysql2', connection: {} });
    expect(migra('generate', 'index users', '--template', 'add-index').status).toBe(0);
    const [file] = readdirSync(join(dir, 'migrations'));
    expect(file).toMatch(/_index_users\.sql$/);
    const lint = migra('lint', '--all');
    expect(lint.status).toBe(0);
    expect(lint.stdout).toContain('0 error(s)');
  });
});
