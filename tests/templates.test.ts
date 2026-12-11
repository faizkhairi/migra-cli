import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import knex, { type Knex } from 'knex';
import { getTemplate, TEMPLATE_TYPES } from '../src/templates/index.js';
import { lint } from '../src/commands/lint.js';
import { lintMigration } from '../src/core/lint.js';
import { parseMigration } from '../src/core/parser.js';
import { migrateUp, migrateDown } from '../src/core/migrator.js';
import { dialectForClient } from '../src/core/sql.js';
import type { MigraConfig } from '../src/types.js';

const CLIENTS: MigraConfig['client'][] = ['pg', 'mysql2', 'better-sqlite3'];

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'migra-tpl-'));
  mkdirSync(join(dir, 'migrations'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const render = (type: (typeof TEMPLATE_TYPES)[number], client: MigraConfig['client']) =>
  getTemplate(type, dialectForClient(client));

const cases = CLIENTS.flatMap((client) => TEMPLATE_TYPES.map((type) => [client, type] as const));

describe('templates: every template for every client', () => {
  it.each(cases)('%s %s: has both markers and nothing that looks like a stray marker', (client, type) => {
    const text = render(type, client);
    if (text instanceof Error) return; // covered below
    const parsed = parseMigration(text);
    expect(parsed.upMarkerLine).toBe(1);
    expect(parsed.downMarkerLine).toBeGreaterThan(1);
    expect(parsed.ambiguousMarkers).toEqual([]);
  });

  // The lint rules are MySQL rules: for pg and better-sqlite3 this only proves
  // `migra lint` does not fail on the file. The rules are checked for mysql2
  // below, and the SQLite templates are executed further down.
  it.each(cases)('%s %s: `migra lint` exits 0', async (client, type) => {
    const text = render(type, client);
    if (text instanceof Error) return;
    const file = join(dir, 'migrations', `001_${type}.sql`);
    writeFileSync(file, text);
    const config: MigraConfig = { client, connection: {}, migrationsDir: join(dir, 'migrations') };
    expect(await lint([file], config, {})).toBe(0);
  });

  it.each(TEMPLATE_TYPES)('mysql2 %s: no error-level finding on any supported MySQL version', (type) => {
    const text = render(type, 'mysql2') as string;
    for (const mysqlVersion of ['5.7.0', '8.0.0', '8.4.0']) {
      expect(lintMigration(text, { mysqlVersion }).filter((f) => f.severity === 'error')).toEqual([]);
    }
  });
});

describe('templates: SQL for the configured client', () => {
  it('uses an id column that numbers new rows on each database', () => {
    expect(render('create-table', 'pg')).toContain('id SERIAL PRIMARY KEY');
    expect(render('create-table', 'mysql2')).toContain('id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY');
    expect(render('create-table', 'better-sqlite3')).toContain('id INTEGER PRIMARY KEY');
    expect(render('create-table', 'mysql2')).not.toContain('SERIAL');
    expect(render('create-table', 'better-sqlite3')).not.toContain('SERIAL');
  });

  it('drops an index with the syntax each database accepts', () => {
    expect(render('add-index', 'mysql2')).toContain('DROP INDEX idx_table_column ON table_name;');
    expect(render('add-index', 'mysql2')).not.toContain('IF EXISTS');
    expect(render('add-index', 'pg')).toContain('DROP INDEX IF EXISTS idx_table_column;');
    expect(render('add-index', 'better-sqlite3')).toContain('DROP INDEX IF EXISTS idx_table_column;');
  });

  it('adds a MySQL foreign key with foreign_key_checks off, and drops it with DROP FOREIGN KEY', () => {
    const text = render('add-foreign-key', 'mysql2') as string;
    const { up, down } = parseMigration(text);
    expect(up).toMatch(/SET foreign_key_checks = 0;[\s\S]*ADD CONSTRAINT fk_child_parent[\s\S]*SET foreign_key_checks = 1;/);
    expect(down).toContain('DROP FOREIGN KEY fk_child_parent');
    expect(render('add-foreign-key', 'pg')).toContain('DROP CONSTRAINT fk_child_parent');
  });

  it('refuses a foreign key template for SQLite, which cannot add one to an existing table', () => {
    const result = render('add-foreign-key', 'better-sqlite3');
    expect(result).toBeInstanceOf(Error);
    expect((result as Error).message).toContain('SQLite cannot add a foreign key to an existing table');
  });

  it('gives an unknown client the PostgreSQL text', () => {
    expect(getTemplate('add-index')).toBe(render('add-index', 'pg'));
  });
});

describe('templates: run on SQLite', () => {
  let db: Knex;
  const migrations = () => join(dir, 'migrations');

  beforeEach(() => {
    db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  });

  afterEach(async () => {
    await db.destroy();
  });

  const write = (type: (typeof TEMPLATE_TYPES)[number]) =>
    writeFileSync(join(migrations(), `001_${type}.sql`), render(type, 'better-sqlite3') as string);

  it('create-table: up numbers new rows, down removes the table', async () => {
    write('create-table');
    await migrateUp(db, migrations());
    await db('table_name').insert({ name: 'a' });
    await db('table_name').insert({ name: 'b' });
    expect((await db('table_name').select('id').orderBy('id')).map((r) => r.id)).toEqual([1, 2]);
    await migrateDown(db, migrations(), { force: true });
    expect(await db.schema.hasTable('table_name')).toBe(false);
  });

  it('add-column: up adds the column, down drops it', async () => {
    await db.raw('CREATE TABLE table_name (id INTEGER PRIMARY KEY)');
    write('add-column');
    await migrateUp(db, migrations());
    expect(await db.schema.hasColumn('table_name', 'column_name')).toBe(true);
    await migrateDown(db, migrations(), { force: true });
    expect(await db.schema.hasColumn('table_name', 'column_name')).toBe(false);
  });

  it('add-index: up creates the index, down drops it', async () => {
    await db.raw('CREATE TABLE table_name (id INTEGER PRIMARY KEY, column_name TEXT)');
    write('add-index');
    const indexes = async () =>
      (await db.raw("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_table_column'")).length;
    await migrateUp(db, migrations());
    expect(await indexes()).toBe(1);
    await migrateDown(db, migrations(), { force: true });
    expect(await indexes()).toBe(0);
  });

  it('blank: up refuses the unfilled file and records nothing', async () => {
    write('blank');
    await expect(migrateUp(db, migrations())).rejects.toThrow(/its UP section has no SQL statements/);
    expect(await db('migra_migrations').count({ n: '*' })).toEqual([{ n: 0 }]);
  });
});
