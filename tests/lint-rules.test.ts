import { describe, it, expect } from 'vitest';
import { lintSql, lintMigration, lintPlainSql, RULES, type LintFinding } from '../src/core/lint.js';

const V = '8.0.35';

/** [rule, line, severity] for every finding, in order. */
const summary = (found: LintFinding[]) => found.map((f) => [f.rule, f.line, f.severity]);

/** Findings of plain SQL, with the always-present advice dropped. */
const plain = (sql: string, opts: { strict?: boolean; mysqlVersion?: string } = {}) =>
  summary(lintPlainSql(sql, { mysqlVersion: V, ...opts }).filter((f) => f.rule !== 'no-algorithm-lock'));

describe('destructive', () => {
  it.each([
    ['DROP TABLE users', 'DROP TABLE'],
    ['DROP TABLE IF EXISTS users, orders', 'DROP TABLE'],
    ['drop   table\n  users', 'DROP TABLE'],
    ['DROP DATABASE app', 'DROP DATABASE'],
    ['DROP SCHEMA IF EXISTS app', 'DROP DATABASE'],
    ['TRUNCATE TABLE sessions', 'TRUNCATE'],
    ['TRUNCATE sessions', 'TRUNCATE'],
  ])('flags %s as a warning', (sql, what) => {
    const found = lintPlainSql(sql, { mysqlVersion: V }).filter((f) => f.rule === 'destructive');
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ rule: 'destructive', severity: 'warning', line: 1, section: 'file' });
    expect(found[0].message).toContain(what);
  });

  it('flags DROP COLUMN, DROP PARTITION and TRUNCATE PARTITION inside ALTER TABLE', () => {
    expect(plain('ALTER TABLE t DROP COLUMN legacy, ALGORITHM=INSTANT')).toEqual([['destructive', 1, 'warning']]);
    expect(plain('ALTER TABLE t DROP legacy, ALGORITHM=INSTANT')).toEqual([['destructive', 1, 'warning']]);
    expect(plain('ALTER TABLE t DROP PARTITION p2020')).toEqual([['destructive', 1, 'warning']]);
    expect(plain('ALTER TABLE t TRUNCATE PARTITION p2020')).toEqual([['destructive', 1, 'warning']]);
  });

  it('is an error under strict', () => {
    expect(plain('DROP TABLE users', { strict: true })).toEqual([['destructive', 1, 'error']]);
  });

  it('does not flag what loses no data', () => {
    expect(plain('DROP TEMPORARY TABLE scratch')).toEqual([]);
    expect(plain('DROP INDEX i ON t')).toEqual([]);
    expect(plain('DROP VIEW v')).toEqual([]);
    expect(plain('ALTER TABLE t DROP INDEX i, LOCK=NONE')).toEqual([]);
    expect(plain('ALTER TABLE t DROP FOREIGN KEY fk, LOCK=NONE')).toEqual([]);
    expect(plain('SELECT TRUNCATE(price, 2) FROM items')).toEqual([]);
  });

  it('ignores the words inside a comment or a string', () => {
    expect(plain('-- DROP TABLE users\nSELECT 1')).toEqual([]);
    expect(plain('/* TRUNCATE sessions; */ SELECT 1')).toEqual([]);
    expect(plain("INSERT INTO notes (body) VALUES ('DROP TABLE users; TRUNCATE x')")).toEqual([]);
  });

  it('is not reported in a DOWN section, where dropping what UP created is the point', () => {
    const f = lintMigration('-- UP\nCREATE TABLE a (id INT);\n-- DOWN\nDROP TABLE a;', { mysqlVersion: V });
    expect(f.filter((x) => x.rule === 'destructive')).toEqual([]);
    const up = lintMigration('-- UP\nDROP TABLE a;\n-- DOWN\nCREATE TABLE a (id INT);', { mysqlVersion: V });
    expect(summary(up.filter((x) => x.rule === 'destructive'))).toEqual([['destructive', 2, 'warning']]);
  });
});

describe('unbounded-dml', () => {
  it.each([
    'UPDATE users SET active = 0',
    'DELETE FROM sessions',
    'DELETE sessions FROM sessions',
    'update users set name = (select max(n) from t where t.id = 1)',
    'DELETE FROM logs ORDER BY id LIMIT 1000',
    'WITH old AS (SELECT id FROM t WHERE x = 1) DELETE FROM sessions',
    'UPDATE users SET note = \'WHERE is it\'',
    // An outer join keeps every row of the left (or right) table.
    'UPDATE a LEFT JOIN b ON a.id = b.a_id SET a.x = 0',
    'DELETE a FROM a LEFT OUTER JOIN b ON a.id = b.a_id',
    'UPDATE a RIGHT JOIN b USING (id) SET b.x = 0',
    // A comma join or a CROSS JOIN with no condition is every pair of rows.
    'UPDATE a, b SET a.x = b.x',
    'UPDATE a CROSS JOIN b SET a.x = b.x',
    // USING here lists the tables to delete from; the JOIN has no condition.
    'DELETE FROM a USING a JOIN b',
    // A condition on one join does not limit a comma join or another join.
    'UPDATE users, a JOIN b ON a.id = b.id SET users.active = 0',
    'UPDATE a JOIN b LEFT JOIN c ON c.id = b.id SET a.x = 0',
  ])('flags %s as an error', (sql) => {
    expect(plain(sql)).toEqual([['unbounded-dml', 1, 'error']]);
  });

  it.each([
    'UPDATE users SET active = 0 WHERE last_login < NOW() - INTERVAL 1 YEAR',
    'DELETE FROM sessions WHERE expires_at < NOW()',
    'UPDATE a JOIN b ON a.id = b.a_id SET a.total = b.total',
    'DELETE a FROM a INNER JOIN b ON a.id = b.a_id',
    'DELETE FROM a USING a JOIN b ON a.id = b.a_id',
    'DELETE FROM a USING a JOIN b USING (id)',
    'DELETE a, b FROM a JOIN b ON a.id = b.id',
    'DELETE FROM a, b USING a JOIN b ON a.id = b.id',
    'UPDATE a STRAIGHT_JOIN b ON a.id = b.a_id SET a.x = 1',
    'UPDATE a NATURAL JOIN b SET a.x = b.x',
    'UPDATE a LEFT JOIN b ON a.id = b.a_id JOIN c ON c.id = a.c_id SET a.x = 0',
    'INSERT INTO t (a) VALUES (1) ON DUPLICATE KEY UPDATE a = 1',
    'SELECT * FROM t FOR UPDATE',
    'WITH c AS (SELECT 1) DELETE FROM t WHERE id IN (SELECT * FROM c)',
  ])('does not flag %s', (sql) => {
    expect(plain(sql)).toEqual([]);
  });

  it('does not flag DML inside a trigger body', () => {
    const sql = `CREATE TRIGGER bump AFTER INSERT ON orders FOR EACH ROW
BEGIN
  SET @n = 1;
  UPDATE counters SET n = n + 1;
END;`;
    expect(plain(sql)).toEqual([]);
  });

  it('does not flag a table created earlier in the same file', () => {
    expect(plain('CREATE TABLE tmp_ids (id INT);\nUPDATE tmp_ids SET id = id + 1;')).toEqual([]);
  });

  it('still flags a multi-table statement that names a new table and an old one', () => {
    expect(plain('CREATE TABLE tmp (id INT);\nUPDATE tmp, users SET users.active = 0;')).toEqual([
      ['unbounded-dml', 2, 'error'],
    ]);
  });
});

describe('non-idempotent', () => {
  it('flags an unguarded CREATE TABLE in a file that guards its other statements', () => {
    const sql = 'CREATE TABLE IF NOT EXISTS a (id INT);\nCREATE TABLE b (id INT);';
    expect(plain(sql)).toEqual([['non-idempotent', 2, 'info']]);
  });

  it('flags CREATE INDEX in such a file (MySQL has no CREATE INDEX IF NOT EXISTS)', () => {
    const sql = 'CREATE TABLE IF NOT EXISTS a (id INT);\nCREATE INDEX i ON a (id) LOCK=NONE;';
    expect(plain(sql)).toEqual([['non-idempotent', 2, 'info']]);
  });

  it('accepts a CREATE TABLE guarded by DROP TABLE IF EXISTS of the same table', () => {
    const sql = 'DROP TABLE IF EXISTS `a`;\nCREATE TABLE a (id INT);\nDROP TABLE IF EXISTS b;\nCREATE TABLE `B` (id INT);';
    expect(plain(sql).filter((f) => f[0] === 'non-idempotent')).toEqual([]);
  });

  it('is silent in a file with no guards at all (a run-once migration)', () => {
    expect(plain('CREATE TABLE a (id INT);\nCREATE INDEX i ON a (id);')).toEqual([]);
  });

  it('does not count a guard inside a comment or a string', () => {
    const sql = "-- CREATE TABLE IF NOT EXISTS x\nINSERT INTO n VALUES ('IF NOT EXISTS');\nCREATE TABLE b (id INT);";
    expect(plain(sql)).toEqual([]);
  });
});

describe('copy-only and no-concurrent-DML operations (MySQL 8.0 manual 17.12.1)', () => {
  it('flags adding a STORED generated column (Table 17.19: COPY only)', () => {
    expect(plain('ALTER TABLE t ADD COLUMN total INT AS (a + b) STORED')).toEqual([
      ['blocking-stored-generated-column', 1, 'error'],
    ]);
    expect(plain('ALTER TABLE t ADD total INT GENERATED ALWAYS AS (a + b) STORED NOT NULL')).toEqual([
      ['blocking-stored-generated-column', 1, 'error'],
    ]);
  });

  it('does not flag a VIRTUAL generated column, or a column named stored', () => {
    expect(plain('ALTER TABLE t ADD COLUMN total INT AS (a + b) VIRTUAL')).toEqual([]);
    expect(plain('ALTER TABLE t ADD COLUMN stored TINYINT')).toEqual([]);
  });

  it('reports a refusal for a STORED column with ALGORITHM=INPLACE', () => {
    const f = lintPlainSql('ALTER TABLE t ADD COLUMN s INT AS (a) STORED, ALGORITHM=INPLACE', { mysqlVersion: V });
    expect(f.map((x) => x.rule)).toEqual(['blocking-stored-generated-column']);
    expect(f[0].message).toMatch(/^MySQL refuses this statement as written \(ALGORITHM=INPLACE\)/);
  });

  it('flags adding a SPATIAL index (Table 17.16: no concurrent DML)', () => {
    expect(plain('ALTER TABLE geom ADD SPATIAL INDEX (g)')).toEqual([['blocking-spatial-index', 1, 'error']]);
    expect(plain('CREATE SPATIAL INDEX g_idx ON geom (g)')).toEqual([['blocking-spatial-index', 1, 'error']]);
    expect(plain('ALTER TABLE geom ADD SPATIAL INDEX (g), ALGORITHM=INPLACE, LOCK=SHARED')).toEqual([
      ['explicit-blocking-ddl', 1, 'error'],
    ]);
  });

  it('flags repartitioning and partition maintenance that block DML (Table 17.23)', () => {
    expect(plain('ALTER TABLE t PARTITION BY HASH(id) PARTITIONS 4')).toEqual([['blocking-partition-change', 1, 'error']]);
    expect(plain('ALTER TABLE t REMOVE PARTITIONING')).toEqual([['blocking-partition-change', 1, 'error']]);
    expect(plain('ALTER TABLE t COALESCE PARTITION 2')).toEqual([['blocking-partition-change', 1, 'error']]);
    expect(plain('ALTER TABLE t REORGANIZE PARTITION p0 INTO (PARTITION a VALUES LESS THAN (5), PARTITION b VALUES LESS THAN (10))')).toEqual([
      ['blocking-partition-change', 1, 'error'],
    ]);
  });

  it('does not flag partition operations that permit DML', () => {
    expect(plain('ALTER TABLE t ADD PARTITION (PARTITION p9 VALUES LESS THAN (2030))')).toEqual([]);
    expect(plain('ALTER TABLE t EXCHANGE PARTITION p0 WITH TABLE t2')).toEqual([]);
  });
});

describe('no-algorithm-lock suggests the clause the manual allows', () => {
  const advice = (sql: string, mysqlVersion = V) =>
    lintPlainSql(sql, { mysqlVersion }).find((f) => f.rule === 'no-algorithm-lock')?.message ?? '';

  it('suggests ALGORITHM=INSTANT for instant-only clauses', () => {
    expect(advice('ALTER TABLE t ADD COLUMN c INT')).toContain('add ALGORITHM=INSTANT');
    expect(advice("ALTER TABLE t ALTER COLUMN c SET DEFAULT 'x'")).toContain('add ALGORITHM=INSTANT');
    expect(advice('ALTER TABLE t RENAME TO t2')).toContain('add ALGORITHM=INSTANT');
  });

  it('suggests ALGORITHM=INPLACE, LOCK=NONE for in-place clauses that permit DML', () => {
    expect(advice('ALTER TABLE t ADD INDEX i (c)')).toContain('add ALGORITHM=INPLACE, LOCK=NONE');
    expect(advice('CREATE INDEX i ON t (c)')).toContain('add ALGORITHM=INPLACE, LOCK=NONE');
    expect(advice('ALTER TABLE t ADD COLUMN c INT', '8.0.11')).toContain('add ALGORITHM=INPLACE, LOCK=NONE');
  });

  it('suggests LOCK=NONE alone when the statement mixes instant and in-place clauses', () => {
    expect(advice('ALTER TABLE t ADD COLUMN c INT, ADD INDEX i (c)')).toContain('add LOCK=NONE');
  });

  it('gives the general advice when a clause blocks writes or is unknown', () => {
    expect(advice("ALTER TABLE t COMMENT = 'x'")).toContain('Naming one');
    expect(advice('ALTER TABLE t DROP PRIMARY KEY')).toContain('Naming one');
  });

  it('gives the general advice for MODIFY/CHANGE, which is COPY only when the type changes', () => {
    // Table 17.18: changing the data type is COPY only, and the linter cannot
    // see whether BIGINT is a change, so it must not claim INPLACE is allowed.
    expect(advice('ALTER TABLE t MODIFY c BIGINT')).toContain('Naming one');
    expect(advice('ALTER TABLE t CHANGE c d BIGINT NOT NULL')).toContain('Naming one');
    expect(advice('ALTER TABLE t MODIFY c BIGINT')).not.toContain('The manual allows');
  });
});

describe('tables created earlier in the same section', () => {
  it('skips lock-hazard rules on a table the file has just created (no traffic yet)', () => {
    const prisma = `CREATE TABLE \`Post\` (
    \`id\` INTEGER NOT NULL AUTO_INCREMENT,
    \`authorId\` INTEGER NOT NULL,
    PRIMARY KEY (\`id\`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE INDEX \`Post_authorId_idx\` ON \`Post\`(\`authorId\`);

ALTER TABLE \`Post\` ADD CONSTRAINT \`Post_authorId_fkey\` FOREIGN KEY (\`authorId\`) REFERENCES \`User\`(\`id\`) ON DELETE RESTRICT ON UPDATE CASCADE;`;
    expect(summary(lintPlainSql(prisma, { mysqlVersion: V }))).toEqual([]);
  });

  it('still lints an existing table in the same file', () => {
    const sql = 'CREATE TABLE a (id INT);\nALTER TABLE `User` ADD CONSTRAINT fk FOREIGN KEY (x) REFERENCES a (id);';
    expect(plain(sql)).toEqual([['blocking-add-foreign-key', 2, 'error']]);
  });

  it('does not treat CREATE TABLE IF NOT EXISTS as new (the table may already hold data)', () => {
    const sql = 'CREATE TABLE IF NOT EXISTS a (id INT);\nALTER TABLE a DROP PRIMARY KEY;';
    expect(plain(sql)).toEqual([['blocking-drop-primary-key', 2, 'error']]);
  });

  it('keeps the syntax rule on a new table', () => {
    const sql = 'CREATE TABLE a (id INT);\nALTER TABLE a ADD COLUMN IF NOT EXISTS c INT;';
    expect(plain(sql)).toEqual([['mysql-unsupported-if-exists', 2, 'error']]);
  });
});

describe('plain SQL files', () => {
  it('reports no section rules and no non-atomic-ddl', () => {
    const sql = 'CREATE TABLE a (id INT);\nCREATE TABLE b (id INT);\nINSERT INTO a VALUES (1);';
    expect(summary(lintPlainSql(sql, { mysqlVersion: V }))).toEqual([]);
  });

  it('honours DELIMITER blocks', () => {
    const sql = `DELIMITER $$
CREATE PROCEDURE purge()
BEGIN
  DELETE FROM sessions;
  DROP TABLE scratch;
END $$
DELIMITER ;
UPDATE users SET active = 1;`;
    expect(plain(sql)).toEqual([['unbounded-dml', 8, 'error']]);
  });

  it('reads the DELIMITER argument the way the mysql client does: quotes stripped, rest of line ignored', () => {
    const sql = `DELIMITER "$$"
CREATE PROCEDURE p() BEGIN SELECT 1; END$$
DELIMITER ; -- back to normal
DROP TABLE users;`;
    expect(plain(sql)).toEqual([['destructive', 4, 'warning']]);
  });

  it('keeps every later line number right when a DELIMITER line holds an astral character', () => {
    const sql = 'DELIMITER $$ \u{1F680}\u{1F680}\nSELECT 1$$\nDROP TABLE users$$\n';
    expect(plain(sql)).toEqual([['destructive', 3, 'warning']]);
  });

  it('keeps the old delimiter when DELIMITER has an empty argument, as the mysql client does', () => {
    expect(plain("DELIMITER ''\nUPDATE t SET a = '' WHERE id = 1;\nDELETE FROM t;")).toEqual([['unbounded-dml', 3, 'error']]);
  });

  it('reads an unterminated quoted DELIMITER argument to the end of the line', () => {
    const sql = "DELIMITER '$$\nSELECT 1$$\nDELIMITER ;\nDROP TABLE users;";
    expect(plain(sql)).toEqual([['destructive', 4, 'warning']]);
  });

  it('ends a routine at the custom delimiter even when its body has a column named begin', () => {
    const sql = `DELIMITER $$
CREATE PROCEDURE p() BEGIN SELECT begin FROM slots; END$$
DELIMITER ;
DROP TABLE users;`;
    expect(plain(sql)).toEqual([['destructive', 4, 'warning']]);
  });
});

describe('inline suppression', () => {
  it('drops the named rule on the next line only', () => {
    const sql = `-- migra-lint-disable-next-line unbounded-dml
UPDATE users SET active = 0;
UPDATE users SET active = 1;`;
    expect(plain(sql)).toEqual([['unbounded-dml', 3, 'error']]);
  });

  it('takes a comma-separated list and a reason after it', () => {
    const sql = `-- migra-lint-disable-next-line destructive, no-algorithm-lock: archived in ticket 12
ALTER TABLE t DROP COLUMN legacy;`;
    expect(summary(lintPlainSql(sql, { mysqlVersion: V }))).toEqual([]);
  });

  it('leaves other rules on that line in place', () => {
    const sql = '-- migra-lint-disable-next-line destructive\nALTER TABLE t DROP COLUMN legacy;';
    expect(summary(lintPlainSql(sql, { mysqlVersion: V })).map((f) => f[0])).toEqual(['no-algorithm-lock']);
  });

  it('is ignored inside a string literal', () => {
    // The directive text sits on line 2, inside a string that opened on line 1.
    const sql = "INSERT INTO n VALUES ('a\n-- migra-lint-disable-next-line unbounded-dml');\nUPDATE users SET a = 1;";
    const sql2 = "SELECT '-- migra-lint-disable-next-line unbounded-dml';\nUPDATE users SET a = 1;";
    expect(plain(sql)).toEqual([['unbounded-dml', 3, 'error']]);
    expect(plain(sql2)).toEqual([['unbounded-dml', 2, 'error']]);
  });

  it('works in migra migration files, with file line numbers', () => {
    const content = `-- UP
-- migra-lint-disable-next-line blocking-drop-primary-key
ALTER TABLE t DROP PRIMARY KEY, LOCK=SHARED;
-- DOWN
SELECT 1;`;
    expect(summary(lintMigration(content, { mysqlVersion: V }))).toEqual([['explicit-blocking-ddl', 3, 'error']]);
  });

  it('does nothing without a rule id', () => {
    const sql = '-- migra-lint-disable-next-line\nUPDATE users SET a = 1;';
    expect(plain(sql)).toEqual([['unbounded-dml', 2, 'error']]);
  });
});

describe('rule metadata', () => {
  it('every rule has a severity, a summary and a fix hint', () => {
    for (const [id, rule] of Object.entries(RULES)) {
      expect(['error', 'warning', 'info'], id).toContain(rule.severity);
      expect(rule.summary.length, id).toBeGreaterThan(10);
      expect(rule.hint.length, id).toBeGreaterThan(10);
    }
  });

  it('findings carry the fix hint of their rule', () => {
    const f = lintSql('DELETE FROM t', 'file', 0);
    expect(f[0].hint).toBe(RULES['unbounded-dml'].hint);
  });
});

describe('new-table exemption', () => {
  const dml = (sql: string) => plain(sql).filter((f) => f[0] === 'unbounded-dml').map((f) => f[1]);

  it('is not granted to an old table whose non-ASCII name starts like a new one', () => {
    expect(dml('CREATE TABLE caf (id INT);\nDELETE FROM café;')).toEqual([2]);
    expect(dml('CREATE TABLE café (id INT);\nDELETE FROM café;')).toEqual([]);
  });

  it.each([
    'DROP TABLE a',
    'DROP TABLE IF EXISTS x, a',
    'RENAME TABLE a TO b',
    'ALTER TABLE a RENAME TO b',
    'ALTER TABLE a RENAME AS `b`',
    'ALTER TABLE a RENAME b',
  ])('ends for the old name after %s', (stmt) => {
    expect(dml(`CREATE TABLE a (id INT);\n${stmt};\nDELETE FROM a;`)).toEqual([3]);
  });

  it('follows a rename only from a new table', () => {
    expect(dml('CREATE TABLE a (id INT);\nRENAME TABLE a TO b;\nDELETE FROM b;')).toEqual([]);
    expect(dml('CREATE TABLE a (id INT);\nALTER TABLE a RENAME TO b;\nDELETE FROM b;')).toEqual([]);
    expect(dml('CREATE TABLE b (id INT);\nRENAME TABLE users TO b;\nDELETE FROM b;')).toEqual([3]);
  });

  it.each([
    'CREATE TABLE a AS SELECT * FROM users',
    'CREATE TABLE a SELECT * FROM users',
    'CREATE TABLE a (id INT) AS (SELECT id FROM users)',
    'CREATE TABLE a AS TABLE users',
  ])('is not granted to %s', (stmt) => {
    expect(dml(`${stmt};\nDELETE FROM a;`)).toEqual([2]);
  });
});

describe('ALTER TABLE target', () => {
  it.each([
    'ALTER TABLE db . users DROP COLUMN c',
    'ALTER TABLE `users`DROP COLUMN c',
    'ALTER TABLE`users` DROP COLUMN c',
    'ALTER TABLE `db`.`users`DROP c',
  ])('finds DROP COLUMN in %s', (sql) => {
    expect(plain(`${sql};`)).toContainEqual(['destructive', 1, 'warning']);
  });
});

describe('rename-table', () => {
  const renames = (sql: string) => plain(sql).filter((f) => f[0] === 'rename-table');

  it('warns for RENAME TABLE and ALTER TABLE ... RENAME', () => {
    expect(renames('RENAME TABLE users TO people;')).toEqual([['rename-table', 1, 'warning']]);
    expect(renames('ALTER TABLE users RENAME TO people;')).toEqual([['rename-table', 1, 'warning']]);
  });

  it('is quiet for a new table, a column or index rename, and a DOWN section', () => {
    expect(renames('CREATE TABLE a (id INT);\nRENAME TABLE a TO b;')).toEqual([]);
    expect(renames('ALTER TABLE t RENAME COLUMN a TO b;\nALTER TABLE t RENAME INDEX i TO j;')).toEqual([]);
    const f = lintMigration('-- UP\nSELECT 1;\n-- DOWN\nRENAME TABLE b TO a;', { mysqlVersion: V });
    expect(f.filter((x) => x.rule === 'rename-table')).toEqual([]);
  });
});

describe('suppression parsing', () => {
  it('ignores a directive inside a block comment', () => {
    expect(plain('/*\n-- migra-lint-disable-next-line unbounded-dml */\nUPDATE users SET a = 1;')).toEqual([
      ['unbounded-dml', 3, 'error'],
    ]);
  });

  it('takes ids separated by spaces as well as commas', () => {
    const sql = '-- migra-lint-disable-next-line destructive no-algorithm-lock\nALTER TABLE t DROP COLUMN c;';
    expect(summary(lintPlainSql(sql, { mysqlVersion: V }))).toEqual([]);
  });

  it('reports an unknown rule id', () => {
    const sql = '-- migra-lint-disable-next-line unbounded-dlm\nUPDATE users SET a = 1;';
    expect(plain(sql)).toEqual([
      ['unknown-suppression', 1, 'warning'],
      ['unbounded-dml', 2, 'error'],
    ]);
  });
});

describe('new-table exemption: rows copied without AS', () => {
  const dml = (sql: string) => plain(sql).filter((f) => f[0] === 'unbounded-dml').map((f) => f[1]);

  it.each([
    'CREATE TABLE a TABLE users',
    'CREATE TABLE a VALUES ROW(1)',
    'CREATE TABLE a (TABLE users)',
    'CREATE TABLE a IGNORE TABLE users',
    'CREATE TABLE a REPLACE TABLE users',
    'CREATE TABLE a (id INT) ENGINE=InnoDB TABLE`users`',
  ])('is not granted to %s', (stmt) => {
    expect(dml(`${stmt};\nDELETE FROM a;`)).toEqual([2]);
  });

  it.each([
    'CREATE TABLE a (id INT)',
    'CREATE TEMPORARY TABLE a (id INT) TABLESPACE ts',
    'CREATE TABLE a (id INT) PARTITION BY RANGE (id) (PARTITION p0 VALUES LESS THAN (10))',
  ])('is still granted to %s', (stmt) => {
    expect(dml(`${stmt};\nDELETE FROM a;`)).toEqual([]);
  });
});

describe('new-table exemption: schema-qualified names', () => {
  const dml = (sql: string) => plain(sql).filter((f) => f[0] === 'unbounded-dml').map((f) => f[1]);

  it('does not carry it from a qualified new table to an old table of the same name', () => {
    expect(dml('CREATE TABLE archive.users (id INT);\nRENAME TABLE users TO old_users;\nDELETE FROM old_users;')).toEqual([3]);
  });

  it('matches a qualified name however it is quoted, but not across case', () => {
    expect(dml('CREATE TABLE Archive.Users (id INT);\nRENAME TABLE `Archive`.`Users` TO old_users;\nDELETE FROM old_users;')).toEqual([]);
    expect(dml('CREATE TABLE Archive.Users (id INT);\nRENAME TABLE `archive`.`users` TO old_users;\nDELETE FROM old_users;')).not.toEqual([]);
  });
});

describe('rename-table: chains', () => {
  const found = (sql: string) => plain(sql).filter((f) => f[0] === 'rename-table');

  it('follows a chain of renames from a new table, pair by pair', () => {
    expect(found('CREATE TABLE a (id INT);\nRENAME TABLE a TO b, b TO c;')).toEqual([]);
    expect(plain('CREATE TABLE a (id INT);\nRENAME TABLE a TO b, b TO c;\nDELETE FROM c;')).toEqual([]);
  });

  it('still warns for an old table, naming only the old one', () => {
    expect(found('RENAME TABLE x TO y;')).toEqual([['rename-table', 1, 'warning']]);
    const f = lintPlainSql('CREATE TABLE a (id INT);\nRENAME TABLE a TO b, x TO y;', { mysqlVersion: V });
    const message = f.find((x) => x.rule === 'rename-table')!.message;
    expect(message).toContain('x to y');
    expect(message).not.toContain('a to b');
  });
});

describe('new-table exemption: tables that are not new and empty', () => {
  const dml = (sql: string) =>
    lintPlainSql(sql)
      .filter((f) => f.rule === 'unbounded-dml')
      .map((f) => f.line);

  it('does not exempt a table created AS VALUES without ROW', () => {
    expect(dml('CREATE TABLE a AS VALUES (1);\nDELETE FROM a;')).toEqual([2]);
    expect(dml('CREATE TABLE a (id INT) AS VALUES (1),(2);\nDELETE FROM a;')).toEqual([2]);
    expect(dml('CREATE TABLE a (id INT) PARTITION BY LIST (id) (PARTITION p VALUES IN (1));\nDELETE FROM a;')).toEqual([]);
  });

  it('keeps the spaces inside a quoted name', () => {
    expect(dml('CREATE TABLE `user s` (id INT);\nDELETE FROM users;')).toEqual([2]);
    expect(dml('CREATE TABLE `user s` (id INT);\nDELETE FROM `user s`;')).toEqual([]);
  });

  it('does not read a dot inside one quoted name as a schema separator', () => {
    expect(dml('CREATE TABLE `archive.users` (id INT);\nDELETE FROM archive.users;')).toEqual([2]);
    expect(dml('CREATE TABLE `archive.users` (id INT);\nDELETE FROM `archive.users`;')).toEqual([]);
    expect(dml('CREATE TABLE `archive` . users (id INT);\nDELETE FROM archive./* x */`users`;')).toEqual([]);
  });

  it('ends the exemption for unqualified names on USE', () => {
    expect(dml('CREATE TABLE users (id INT);\nUSE archive;\nDELETE FROM users;')).toEqual([3]);
    expect(dml('CREATE TABLE db.users (id INT);\nUSE archive;\nDELETE FROM db.users;')).toEqual([]);
  });

  it('does not exempt a table that holds remote rows', () => {
    const remote = "CONNECTION='mysql://u@h/db/t'";
    expect(dml(`CREATE TABLE a (id INT) ENGINE=FEDERATED ${remote};\nDELETE FROM a;`)).toEqual([2]);
    expect(dml("CREATE TABLE a (id INT) ENGINE='federated';\nDELETE FROM a;")).toEqual([2]);
    expect(dml(`CREATE TABLE a (id INT) ${remote};\nDELETE FROM a;`)).toEqual([2]);
    expect(dml(`CREATE TABLE a (id INT);\nALTER TABLE a ENGINE=FEDERATED ${remote};\nDELETE FROM a;`)).toEqual([3]);
    expect(dml('CREATE TABLE a (connection VARCHAR(9)) ENGINE=InnoDB;\nDELETE FROM a;')).toEqual([]);
  });

  it('ends the empty status when rows are written, under every later name', () => {
    expect(
      dml(
        'CREATE TABLE u_new (id INT);\nINSERT INTO u_new SELECT * FROM users;\nRENAME TABLE users TO u_old, u_new TO users;\nDELETE FROM users;'
      )
    ).toEqual([4]);
    for (const write of [
      'INSERT INTO a SELECT * FROM b',
      'INSERT INTO a TABLE b',
      'INSERT IGNORE a VALUES (1)',
      'INSERT INTO`a`(id) VALUES (1)',
      'REPLACE INTO a VALUES (1)',
      "LOAD DATA LOCAL INFILE '/tmp/x' INTO TABLE a",
      'WITH c AS (SELECT 1) INSERT INTO a SELECT * FROM c',
      'INSERT INTO db.a VALUES (1)',
    ]) {
      expect(dml(`CREATE TABLE a (id INT);\n${write};\nUPDATE a SET id = 1;`), write).toEqual([3]);
    }
    expect(dml('CREATE TABLE a (id INT);\nINSERT INTO b VALUES (1);\nDELETE FROM a;')).toEqual([]);
  });

  it('keeps the lock-hazard exemption on a new table that has rows', () => {
    const sql = 'CREATE TABLE a (id INT);\nINSERT INTO a VALUES (1);\nALTER TABLE a MODIFY id BIGINT;';
    expect(lintPlainSql(sql).map((f) => f.rule)).toEqual([]);
  });

  it('ends the exemption for a new table swapped in under a live name', () => {
    const sql =
      'CREATE TABLE u_new (id INT);\nRENAME TABLE users TO u_old, u_new TO users;\nALTER TABLE users MODIFY id BIGINT;\nDELETE FROM users;';
    const rules = lintPlainSql(sql).map((f) => [f.rule, f.line]);
    expect(rules).toContainEqual(['unbounded-dml', 4]);
    expect(rules.some(([rule, line]) => line === 3 && rule !== 'no-algorithm-lock')).toBe(true);
  });

  const tail = (name: string) =>
    `ALTER TABLE ${name} ADD INDEX i(a), ALGORITHM=COPY;\nDELETE FROM ${name};`;
  const exempt = (sql: string) => {
    const found = lintPlainSql(sql).map((f) => f.rule);
    return !found.includes('explicit-blocking-ddl') && !found.includes('unbounded-dml');
  };

  it('ends the exemption on a swap that mixes qualified and unqualified names', () => {
    expect(exempt(`CREATE TABLE u_new (a INT);\nRENAME TABLE app.users TO app.u_old, u_new TO users;\n${tail('users')}`)).toBe(false);
    expect(exempt(`CREATE TABLE u_new (a INT);\nRENAME TABLE users TO u_old, u_new TO app.users;\n${tail('app.users')}`)).toBe(false);
  });

  it('ends the exemption on a swap split over two statements', () => {
    expect(exempt(`CREATE TABLE u_new (a INT);\nRENAME TABLE users TO u_old;\nRENAME TABLE u_new TO users;\n${tail('users')}`)).toBe(false);
    expect(exempt(`CREATE TABLE u_new (a INT);\nALTER TABLE users RENAME TO u_old;\nALTER TABLE u_new RENAME TO users;\n${tail('users')}`)).toBe(false);
    expect(exempt(`CREATE TABLE u_new (a INT);\nDROP TABLE users;\nRENAME TABLE u_new TO users;\n${tail('users')}`)).toBe(false);
  });

  it('keeps the exemption when a new table is renamed onto a name nothing used', () => {
    expect(exempt(`CREATE TABLE u_new (a INT);\nRENAME TABLE u_new TO fresh;\n${tail('fresh')}`)).toBe(true);
  });

  it('ends the exemption when a partition exchange or UNION= brings rows in', () => {
    expect(exempt(`CREATE TABLE users (a INT);\nALTER TABLE live EXCHANGE PARTITION p0 WITH TABLE users;\n${tail('users')}`)).toBe(false);
    expect(exempt(`CREATE TABLE users (a INT) PARTITION BY HASH(a) PARTITIONS 2;\nALTER TABLE users EXCHANGE PARTITION p0 WITH TABLE live;\n${tail('users')}`)).toBe(false);
    expect(exempt(`CREATE TABLE users (a INT) ENGINE=MERGE;\nALTER TABLE users UNION=(live);\n${tail('users')}`)).toBe(false);
  });

  const lockFlagged = (sql: string) =>
    lintPlainSql(`${sql}\nALTER TABLE users ADD INDEX i(a), ALGORITHM=COPY;`).some((f) => f.rule === 'explicit-blocking-ddl');

  it('ends the lock exemption when a table recreated under a live name gets rows', () => {
    expect(lockFlagged('DROP TABLE users;\nCREATE TABLE users (a INT);\nINSERT INTO users SELECT * FROM backup;')).toBe(true);
    expect(lockFlagged('RENAME TABLE users TO u_old;\nCREATE TABLE users (a INT);\nINSERT INTO users SELECT * FROM u_old;')).toBe(true);
  });

  it('keeps the lock exemption on a recreated table while it is empty, and on a filled table nothing used', () => {
    expect(lockFlagged('DROP TABLE users;\nCREATE TABLE users (a INT);')).toBe(false);
    expect(lockFlagged('CREATE TABLE users (a INT);\nINSERT INTO users VALUES (1);')).toBe(false);
  });

  it('grants the exemption by exact case, since table names are case sensitive on Linux', () => {
    expect(lockFlagged('CREATE TABLE Users (a INT);')).toBe(true);
    expect(lockFlagged('CREATE TABLE users (a INT);')).toBe(false);
    // Dropping or renaming ends it whatever the case, which only loses exemptions.
    expect(lockFlagged('CREATE TABLE users (a INT);\nDROP TABLE USERS;')).toBe(true);
  });
});
