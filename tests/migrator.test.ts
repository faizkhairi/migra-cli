import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import knex, { type Knex } from 'knex';
import {
  migrateUp,
  migrateDown,
  getStatus,
  getPendingFiles,
  dialectOf,
  DestructiveMigrationError,
  MigrationStatementError,
} from '../src/core/migrator.js';

const TEST_DIR = join(process.cwd(), '.test-migrations');
let db: Knex;

beforeEach(async () => {
  db = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
  });

  mkdirSync(TEST_DIR, { recursive: true });
});

afterEach(async () => {
  await db.destroy();
  rmSync(TEST_DIR, { recursive: true, force: true });
});

function writeMigration(name: string, up: string, down: string) {
  writeFileSync(
    join(TEST_DIR, name),
    `-- UP\n${up}\n\n-- DOWN\n${down}\n`,
    'utf-8'
  );
}

describe('migrateUp', () => {
  it('applies pending migrations', async () => {
    writeMigration(
      '001_create_users.sql',
      'CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);',
      'DROP TABLE users;'
    );

    const results = await migrateUp(db, TEST_DIR);
    expect(results).toHaveLength(1);
    expect(results[0].name).toBe('001_create_users.sql');
    expect(results[0].direction).toBe('up');

    // Verify table exists
    const hasTable = await db.schema.hasTable('users');
    expect(hasTable).toBe(true);
  });

  it('skips already applied migrations', async () => {
    writeMigration(
      '001_create_users.sql',
      'CREATE TABLE users (id INTEGER PRIMARY KEY);',
      'DROP TABLE users;'
    );

    await migrateUp(db, TEST_DIR);
    const second = await migrateUp(db, TEST_DIR);
    expect(second).toHaveLength(0);
  });

  it('applies migrations in order', async () => {
    writeMigration('001_first.sql', 'CREATE TABLE first (id INTEGER);', 'DROP TABLE first;');
    writeMigration('002_second.sql', 'CREATE TABLE second (id INTEGER);', 'DROP TABLE second;');

    const results = await migrateUp(db, TEST_DIR);
    expect(results).toHaveLength(2);
    expect(results[0].name).toBe('001_first.sql');
    expect(results[1].name).toBe('002_second.sql');
  });
});

describe('migrateDown', () => {
  it('rolls back the last batch', async () => {
    writeMigration('001_create_users.sql', 'CREATE TABLE users (id INTEGER);', 'DROP TABLE users;');
    await migrateUp(db, TEST_DIR);

    // DROP TABLE is destructive, so this rollback needs --force (or confirmation).
    const results = await migrateDown(db, TEST_DIR, { force: true });
    expect(results).toHaveLength(1);
    expect(results[0].direction).toBe('down');

    const hasTable = await db.schema.hasTable('users');
    expect(hasTable).toBe(false);
  });

  it('returns empty for no migrations', async () => {
    const results = await migrateDown(db, TEST_DIR);
    expect(results).toHaveLength(0);
  });

  it('refuses a destructive rollback without force or confirmation', async () => {
    writeMigration('001_create_users.sql', 'CREATE TABLE users (id INTEGER);', 'DROP TABLE users;');
    await migrateUp(db, TEST_DIR);

    await expect(migrateDown(db, TEST_DIR)).rejects.toThrow(DestructiveMigrationError);

    // Nothing was rolled back: the table is still there and the tracking row remains.
    const hasTable = await db.schema.hasTable('users');
    expect(hasTable).toBe(true);
    const applied = await db('migra_migrations').select();
    expect(applied).toHaveLength(1);
  });
});

describe('destructive migration safety gate', () => {
  it('refuses a destructive up migration without --force or confirmation', async () => {
    writeMigration('001_seed.sql', 'CREATE TABLE seed (id INTEGER);', 'DROP TABLE seed;');
    await migrateUp(db, TEST_DIR);

    writeMigration('002_wipe.sql', 'DELETE FROM seed;', 'SELECT 1;');

    await expect(migrateUp(db, TEST_DIR)).rejects.toThrow(DestructiveMigrationError);

    const statuses = await getStatus(db, TEST_DIR);
    const wipe = statuses.find((s) => s.name === '002_wipe.sql');
    expect(wipe?.status).toBe('pending');
  });

  it('runs a destructive up migration when --force is passed', async () => {
    writeMigration('001_seed.sql', 'CREATE TABLE seed (id INTEGER);', 'DROP TABLE seed;');
    await migrateUp(db, TEST_DIR);

    writeMigration('002_wipe.sql', 'DELETE FROM seed;', 'SELECT 1;');

    const results = await migrateUp(db, TEST_DIR, { force: true });
    expect(results).toHaveLength(1);
    expect(results[0].warnings.length).toBeGreaterThan(0);

    const statuses = await getStatus(db, TEST_DIR);
    const wipe = statuses.find((s) => s.name === '002_wipe.sql');
    expect(wipe?.status).toBe('applied');
  });

  it('runs a destructive up migration when confirmFn resolves true', async () => {
    writeMigration('001_seed.sql', 'CREATE TABLE seed (id INTEGER);', 'DROP TABLE seed;');
    await migrateUp(db, TEST_DIR);

    writeMigration('002_wipe.sql', 'DELETE FROM seed;', 'SELECT 1;');
    const confirmFn = vi.fn().mockResolvedValue(true);

    const results = await migrateUp(db, TEST_DIR, { confirmFn });
    expect(confirmFn).toHaveBeenCalledOnce();
    expect(results).toHaveLength(1);
  });

  it('refuses a destructive up migration when confirmFn resolves false', async () => {
    writeMigration('001_seed.sql', 'CREATE TABLE seed (id INTEGER);', 'DROP TABLE seed;');
    await migrateUp(db, TEST_DIR);

    writeMigration('002_wipe.sql', 'DELETE FROM seed;', 'SELECT 1;');
    const confirmFn = vi.fn().mockResolvedValue(false);

    await expect(migrateUp(db, TEST_DIR, { confirmFn })).rejects.toThrow(
      DestructiveMigrationError
    );
  });
});

describe('transactional atomicity', () => {
  it('rolls back the DDL/DML side effect when the tracking insert fails', async () => {
    // Pre-create migra_migrations with an incompatible schema (a NOT NULL
    // column with no default) so the insert step fails after the migration
    // SQL has already run. Since ensureMigrationsTable only creates the
    // table when it's missing, this custom schema is preserved.
    await db.schema.createTable('migra_migrations', (table) => {
      table.increments('id').primary();
      table.string('name').notNullable().unique();
      table.integer('batch').notNullable();
      table.string('extra').notNullable();
      table.timestamp('applied_at').defaultTo(db.fn.now());
    });

    writeMigration(
      '001_create_widgets.sql',
      'CREATE TABLE widgets (id INTEGER PRIMARY KEY);',
      'DROP TABLE widgets;'
    );

    await expect(migrateUp(db, TEST_DIR)).rejects.toThrow();

    // The CREATE TABLE from the failed migration must be rolled back too,
    // not left dangling with no tracking row.
    const hasTable = await db.schema.hasTable('widgets');
    expect(hasTable).toBe(false);

    const rows = await db('migra_migrations').select();
    expect(rows).toHaveLength(0);
  });
});

describe('getStatus', () => {
  it('shows applied and pending migrations', async () => {
    writeMigration('001_applied.sql', 'CREATE TABLE applied (id INTEGER);', 'DROP TABLE applied;');
    writeMigration('002_pending.sql', 'CREATE TABLE pending (id INTEGER);', 'DROP TABLE pending;');

    await migrateUp(db, TEST_DIR);

    // Add another pending migration
    writeMigration('003_new.sql', 'CREATE TABLE new_table (id INTEGER);', 'DROP TABLE new_table;');

    const statuses = await getStatus(db, TEST_DIR);
    expect(statuses).toHaveLength(3);
    expect(statuses[0].status).toBe('applied');
    expect(statuses[1].status).toBe('applied');
    expect(statuses[2].status).toBe('pending');
  });
});

describe('safety warning line numbers', () => {
  it('reports the line in the migration file, not in the UP section', async () => {
    writeMigration('001_t.sql', 'CREATE TABLE t (id INTEGER);', 'SELECT 1;');
    await migrateUp(db, TEST_DIR);
    // better-sqlite3 runs one statement per raw() call, so the offset comes
    // from the blank line and the comment above the single statement.
    writeFileSync(
      join(TEST_DIR, '002_wipe.sql'),
      '-- UP\n\n-- clear the table\nDELETE FROM t;\n\n-- DOWN\nSELECT 1;\n',
      'utf-8'
    );
    const results = await migrateUp(db, TEST_DIR, { force: true });
    expect(results[0].warnings).toEqual(['DELETE FROM on line 4']);
  });

  it('reports DOWN warnings with their file line', async () => {
    writeFileSync(
      join(TEST_DIR, '001_t.sql'),
      '-- UP\nCREATE TABLE t (id INTEGER);\n\n-- DOWN\nDROP TABLE t;\n',
      'utf-8'
    );
    await migrateUp(db, TEST_DIR);
    const results = await migrateDown(db, TEST_DIR, { force: true });
    expect(results[0].warnings).toEqual(['DROP TABLE on line 5']);
  });
});

describe('getPendingFiles', () => {
  it('lists every file and creates no tracking table when none exists', async () => {
    writeMigration('001_a.sql', 'CREATE TABLE a (id INTEGER);', 'DROP TABLE a;');
    writeMigration('002_b.sql', 'CREATE TABLE b (id INTEGER);', 'DROP TABLE b;');
    expect(await getPendingFiles(db, TEST_DIR)).toEqual(['001_a.sql', '002_b.sql']);
    expect(await db.schema.hasTable('migra_migrations')).toBe(false);
  });

  it('leaves out applied migrations', async () => {
    writeMigration('001_a.sql', 'CREATE TABLE a (id INTEGER);', 'DROP TABLE a;');
    await migrateUp(db, TEST_DIR);
    writeMigration('002_b.sql', 'CREATE TABLE b (id INTEGER);', 'DROP TABLE b;');
    expect(await getPendingFiles(db, TEST_DIR)).toEqual(['002_b.sql']);
  });
});

describe('dialectOf', () => {
  it('reads the dialect from the Knex client', () => {
    expect(dialectOf(db)).toBe('sqlite');
  });
});

describe('marker lines with extra text', () => {
  it('refuses to apply a file whose DOWN marker carries a note, and runs none of its SQL', async () => {
    writeFileSync(
      join(TEST_DIR, '001_index.sql'),
      '-- UP\nCREATE TABLE a (id INTEGER);\n-- DOWN: remove the table\nDROP TABLE a;\n',
      'utf-8'
    );
    await expect(migrateUp(db, TEST_DIR, { force: true })).rejects.toThrow(
      /line 3 looks like a section marker/
    );
    expect(await db.schema.hasTable('a')).toBe(false);
  });

  it('still rolls back an applied file whose stray marker-like line sits in UP', async () => {
    writeMigration('001_a.sql', 'CREATE TABLE a (id INTEGER);', 'DROP TABLE a;');
    await migrateUp(db, TEST_DIR);
    writeFileSync(
      join(TEST_DIR, '001_a.sql'),
      '-- UP\n-- UP: note added later\nCREATE TABLE a (id INTEGER);\n-- DOWN\nDROP TABLE a;\n',
      'utf-8'
    );
    await migrateDown(db, TEST_DIR, { force: true });
    expect(await db.schema.hasTable('a')).toBe(false);
  });

  it('refuses to roll back when the marker-like line sits in DOWN', async () => {
    writeMigration('001_a.sql', 'CREATE TABLE a (id INTEGER);', 'DROP TABLE a;');
    await migrateUp(db, TEST_DIR);
    writeFileSync(
      join(TEST_DIR, '001_a.sql'),
      '-- UP\nCREATE TABLE a (id INTEGER);\n-- DOWN\n-- UP: re-create later\nDROP TABLE a;\n',
      'utf-8'
    );
    await expect(migrateDown(db, TEST_DIR, { force: true })).rejects.toThrow(/line 4 looks like/);
    expect(await db.schema.hasTable('a')).toBe(true);
  });

  it('refuses a three-dash DOWN whose rollback the destructive guard would not catch', async () => {
    writeFileSync(
      join(TEST_DIR, '001_index.sql'),
      '-- UP\nCREATE TABLE a (id INTEGER);\nCREATE INDEX i ON a (id);\n--- DOWN\nDROP INDEX i;\n',
      'utf-8'
    );
    await expect(migrateUp(db, TEST_DIR)).rejects.toThrow(/line 4 looks like a section marker/);
    expect(await db.schema.hasTable('a')).toBe(false);
  });
});

describe('a file written DOWN first', () => {
  it('rolls back only the DOWN statements', async () => {
    writeFileSync(
      join(TEST_DIR, '001_a.sql'),
      '-- DOWN\nDROP TABLE a;\n-- UP\nCREATE TABLE a (id INTEGER);\n',
      'utf-8'
    );
    await migrateUp(db, TEST_DIR);
    await migrateDown(db, TEST_DIR, { force: true });
    expect(await db.schema.hasTable('a')).toBe(false);
  });
});

describe('statement by statement', () => {
  const tables = async () =>
    (await db.raw("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite%' ORDER BY name"))
      .map((r: { name: string }) => r.name);
  const recorded = async () => (await db('migra_migrations').select('name')).map((r) => r.name);

  it('applies and rolls back sections with several statements', async () => {
    writeMigration(
      '001_two.sql',
      'CREATE TABLE a (id INTEGER PRIMARY KEY);\nCREATE TABLE b (id INTEGER PRIMARY KEY);',
      'DROP TABLE b;\nDROP TABLE a;'
    );
    await migrateUp(db, TEST_DIR);
    expect(await tables()).toEqual(['a', 'b', 'migra_migrations']);
    expect(await recorded()).toEqual(['001_two.sql']);

    await migrateDown(db, TEST_DIR, { force: true });
    expect(await tables()).toEqual(['migra_migrations']);
    expect(await recorded()).toEqual([]);
  });

  it('names the failing statement and its file line, and applies nothing of the file', async () => {
    writeMigration(
      '001_bad.sql',
      'CREATE TABLE ok_one (id INTEGER PRIMARY KEY);\n\nCREATE TABLE bad (id INTEGER PRIMARY KEY,,);',
      'DROP TABLE ok_one;'
    );
    const err = await migrateUp(db, TEST_DIR).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MigrationStatementError);
    const message = (err as Error).message;
    expect(message).toMatch(/^'001_bad\.sql' UP failed at line 4: .*syntax error/);
    expect(message).toContain('Statement: CREATE TABLE bad (id INTEGER PRIMARY KEY,,)');
    // Knex's copy of the SQL in front of the driver message is dropped.
    expect(message.split('CREATE TABLE bad')).toHaveLength(2);
    expect(message).not.toContain('MySQL commits');
    expect(await tables()).toEqual(['migra_migrations']);
    expect(await recorded()).toEqual([]);
  });

  it('names the DOWN line when a rollback statement fails, and keeps the record', async () => {
    writeMigration('001_a.sql', 'CREATE TABLE a (id INTEGER);', 'DROP TABLE a;\nDROP TABLE missing;');
    await migrateUp(db, TEST_DIR);
    await expect(migrateDown(db, TEST_DIR, { force: true })).rejects.toThrow(
      /^'001_a\.sql' DOWN failed at line 6: no such table: missing/
    );
    expect(await tables()).toEqual(['a', 'migra_migrations']);
    expect(await recorded()).toEqual(['001_a.sql']);
  });

  it('runs a SQLite trigger whose body holds semicolons', async () => {
    writeMigration(
      '001_trigger.sql',
      [
        'CREATE TABLE t (id INTEGER PRIMARY KEY);',
        'CREATE TABLE n (c INTEGER);',
        'INSERT INTO n (c) VALUES (0);',
        'CREATE TRIGGER t_ai AFTER INSERT ON t',
        'BEGIN',
        '  UPDATE n SET c = c + 1;',
        '  UPDATE n SET c = c + 10;',
        'END;',
      ].join('\n'),
      'DROP TRIGGER t_ai;\nDROP TABLE n;\nDROP TABLE t;'
    );
    await migrateUp(db, TEST_DIR);
    await db('t').insert({ id: 1 });
    expect((await db('n').first()).c).toBe(11);
  });

  it('refuses an UP section that has only comments, and records nothing', async () => {
    writeMigration('001_blank.sql', '-- Write the SQL here.', 'DROP TABLE a;');
    await expect(migrateUp(db, TEST_DIR)).rejects.toThrow(
      "Refusing to run '001_blank.sql': its UP section has no SQL statements, only comments."
    );
    expect(await recorded()).toEqual([]);
  });

  it('refuses a DOWN section that has only comments, and keeps the record', async () => {
    writeMigration('001_a.sql', 'CREATE TABLE a (id INTEGER);', '-- cannot be undone');
    await migrateUp(db, TEST_DIR);
    await expect(migrateDown(db, TEST_DIR, { force: true })).rejects.toThrow(
      /its DOWN section has no SQL statements/
    );
    expect(await recorded()).toEqual(['001_a.sql']);
    expect(await tables()).toEqual(['a', 'migra_migrations']);
  });
});

describe('MigrationStatementError', () => {
  const stmt = { text: 'ALTER TABLE t ADD c INT', code: 'ALTER TABLE t ADD c INT', line: 2 };

  it('warns that MySQL may have committed the statements before a failing one', () => {
    const e = new MigrationStatementError('001_a.sql', 'up', stmt, 9, 1, 'mysql', new Error('boom'));
    expect(e.message).toContain("'001_a.sql' UP failed at line 9: boom");
    expect(e.message).toContain('statements before line 9 may be applied');
  });

  it('gives no such warning for the first statement, or on another database', () => {
    expect(new MigrationStatementError('a', 'up', stmt, 2, 0, 'mysql', new Error('x')).message).not.toContain('MySQL');
    expect(new MigrationStatementError('a', 'up', stmt, 2, 1, 'postgres', new Error('x')).message).not.toContain('MySQL');
  });

  it('shows the first line of a long statement, and keeps the driver error as the cause', () => {
    const cause = new Error('bad');
    const long = { ...stmt, text: `CREATE TABLE t (\n  ${'c INT, '.repeat(3)}d INT\n)` };
    const e = new MigrationStatementError('a', 'down', long, 3, 0, 'sqlite', cause);
    expect(e.message).toContain('Statement: CREATE TABLE t ( ...');
    expect(e.cause).toBe(cause);
  });
});
