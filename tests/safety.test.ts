import { describe, it, expect } from 'vitest';
import { checkSafety } from '../src/core/safety.js';

describe('checkSafety', () => {
  it('detects DROP TABLE', () => {
    const warnings = checkSafety('DROP TABLE users;');
    expect(warnings).toHaveLength(1);
    expect(warnings[0].label).toBe('DROP TABLE');
    expect(warnings[0].line).toBe(1);
  });

  it('detects TRUNCATE', () => {
    const warnings = checkSafety('TRUNCATE TABLE orders;');
    expect(warnings).toHaveLength(1);
    expect(warnings[0].label).toBe('TRUNCATE');
  });

  it('detects DELETE FROM', () => {
    const warnings = checkSafety('DELETE FROM sessions WHERE expired = true;');
    expect(warnings).toHaveLength(1);
    expect(warnings[0].label).toBe('DELETE FROM');
  });

  it('detects ALTER TABLE DROP', () => {
    const sql = 'ALTER TABLE users DROP COLUMN email;';
    const warnings = checkSafety(sql);
    expect(warnings.some((w) => w.label.includes('DROP'))).toBe(true);
  });

  it('returns no warnings for safe SQL', () => {
    const sql = `CREATE TABLE users (id SERIAL PRIMARY KEY);
ALTER TABLE users ADD COLUMN name VARCHAR(255);
CREATE INDEX idx_name ON users (name);`;
    expect(checkSafety(sql)).toHaveLength(0);
  });

  it('detects multiple warnings', () => {
    const sql = `DROP TABLE old_users;
TRUNCATE TABLE cache;
DELETE FROM logs;`;
    const warnings = checkSafety(sql);
    expect(warnings.length).toBeGreaterThanOrEqual(3);
  });

  it('reports correct line numbers', () => {
    const sql = `CREATE TABLE foo (id INT);
DROP TABLE bar;
SELECT 1;`;
    const warnings = checkSafety(sql);
    expect(warnings[0].line).toBe(2);
  });
});

describe('checkSafety: statement-aware matching', () => {
  it('ignores DROP TABLE inside a double-dash comment', () => {
    const sql = `-- DROP TABLE users; kept for reference
CREATE TABLE users_v2 (id INT);`;
    expect(checkSafety(sql)).toHaveLength(0);
  });

  it('ignores DROP TABLE inside a # comment (MySQL)', () => {
    const sql = `# DROP TABLE users;
CREATE TABLE users_v2 (id INT);`;
    expect(checkSafety(sql, { dialect: 'mysql' })).toHaveLength(0);
  });

  it('ignores DROP TABLE inside a /* */ comment spanning lines', () => {
    const sql = `/* old approach:
DROP TABLE users;
*/
CREATE TABLE users_v2 (id INT);`;
    expect(checkSafety(sql)).toHaveLength(0);
  });

  it('ignores destructive words inside a string literal', () => {
    const sql = `INSERT INTO audit (note) VALUES ('nightly job will DELETE FROM sessions and TRUNCATE cache');`;
    expect(checkSafety(sql)).toHaveLength(0);
  });

  it('detects DROP and TABLE split across lines', () => {
    const sql = `DROP
TABLE users;`;
    const warnings = checkSafety(sql);
    expect(warnings).toHaveLength(1);
    expect(warnings[0].label).toBe('DROP TABLE');
    expect(warnings[0].line).toBe(1);
  });

  it.each([
    ['a quoted name with no space before it', 'ALTER TABLE`users` DROP email;'],
    ['a quoted name with no space after it', 'ALTER TABLE `users`DROP email;'],
    ['a schema-qualified name with spaces', 'ALTER TABLE app . users DROP email;'],
    ['a quoted schema-qualified name', 'ALTER TABLE `app`.`users` DROP email;'],
    ['a SQLite bracket-quoted name', 'ALTER TABLE [users] DROP email;'],
    ['a SQLite single-quoted name', "ALTER TABLE 'users' DROP email;"],
    ['a bracket-quoted schema and table', 'ALTER TABLE [dbo].[users] DROP email;'],
    ['a three-part name', 'ALTER TABLE mydb.public.users DROP email;'],
    ['a quoted three-part name', 'ALTER TABLE "mydb"."public"."users" DROP email;'],
  ])('reports DROP COLUMN without the COLUMN keyword after %s', (_name, sql) => {
    expect(checkSafety(sql)).toEqual([{ label: 'DROP COLUMN', line: 1 }]);
  });

  it('reports ALTER TABLE ... DROP COLUMN once, not twice', () => {
    const warnings = checkSafety('ALTER TABLE users DROP COLUMN email;');
    expect(warnings).toHaveLength(1);
    expect(warnings[0].label).toBe('DROP COLUMN');
  });

  it('reports line numbers relative to the file when given the section offset', () => {
    const sql = `CREATE TABLE a (id INT);
DELETE FROM b;`;
    const warnings = checkSafety(sql, { lineOffset: 10 });
    expect(warnings).toHaveLength(1);
    expect(warnings[0].line).toBe(12);
  });
});

describe('checkSafety: still catches real destructive statements', () => {
  it('detects a DROP TABLE that follows a comment with an apostrophe', () => {
    const sql = `-- don't keep this
DROP TABLE users;`;
    expect(checkSafety(sql)).toEqual([{ label: 'DROP TABLE', line: 2 }]);
  });

  it('detects a DROP in the second clause of an ALTER TABLE', () => {
    const warnings = checkSafety('ALTER TABLE users ADD COLUMN a INT, DROP b;');
    expect(warnings).toEqual([{ label: 'DROP COLUMN', line: 1 }]);
  });

  it('labels ALTER TABLE ... DROP INDEX as ALTER TABLE DROP', () => {
    expect(checkSafety('ALTER TABLE users DROP INDEX idx_a;')[0].label).toBe('ALTER TABLE DROP');
  });

  it('detects DROP TABLE inside a MySQL executable comment', () => {
    const warnings = checkSafety('/*!50001 DROP TABLE old */;', { dialect: 'mysql' });
    expect(warnings).toEqual([{ label: 'DROP TABLE', line: 1 }]);
  });

  it('treats # as code for PostgreSQL, so a DROP after it is still seen', () => {
    const warnings = checkSafety('SELECT 1 # 2; DROP TABLE x;', { dialect: 'postgres' });
    expect(warnings).toEqual([{ label: 'DROP TABLE', line: 1 }]);
  });

  it('detects TRUNCATE PARTITION and a TRUNCATE inside a PostgreSQL DO block', () => {
    expect(checkSafety('ALTER TABLE t TRUNCATE PARTITION p0;')[0].label).toBe('TRUNCATE');
    const sql = 'DO $$ BEGIN TRUNCATE t; END $$;';
    expect(checkSafety(sql, { dialect: 'postgres' })).toEqual([{ label: 'TRUNCATE', line: 1 }]);
  });

  it('does not flag GRANT TRUNCATE', () => {
    expect(checkSafety('GRANT TRUNCATE ON t TO app;', { dialect: 'postgres' })).toHaveLength(0);
  });

  it('does not flag the TRUNCATE() function or ALTER COLUMN ... DROP DEFAULT', () => {
    expect(checkSafety('UPDATE t SET v = TRUNCATE(v, 2);')).toHaveLength(0);
    expect(checkSafety('ALTER TABLE t ALTER COLUMN c DROP DEFAULT;')).toHaveLength(0);
  });

  it('detects a multi-table DELETE', () => {
    expect(checkSafety('DELETE t1 FROM t1 JOIN t2 ON t1.id = t2.id;')[0].label).toBe(
      'DELETE FROM'
    );
  });

  it('gives one warning per statement across several statements', () => {
    const sql = `DROP TABLE a;
ALTER TABLE b DROP COLUMN c, DROP INDEX d;
TRUNCATE e;`;
    expect(checkSafety(sql)).toEqual([
      { label: 'DROP TABLE', line: 1 },
      { label: 'DROP COLUMN', line: 2 },
      { label: 'TRUNCATE', line: 3 },
    ]);
  });
});

describe('checkSafety: text the server may still run', () => {
  const labels = (sql: string, dialect?: 'mysql' | 'postgres' | 'sqlite' | 'generic') =>
    checkSafety(sql, { dialect }).map((w) => w.label);

  it('checks the SQL inside a PREPARE or SET @var string (MySQL dynamic SQL)', () => {
    expect(labels("PREPARE st FROM 'DROP TABLE users'; EXECUTE st;", 'mysql')).toEqual(['DROP TABLE']);
    expect(
      labels("SET @s = 'ALTER TABLE t DROP COLUMN c'; PREPARE st FROM @s; EXECUTE st;", 'mysql')
    ).toEqual(['DROP COLUMN']);
    expect(labels('SET @s = "TRUNCATE logs";', 'mysql')).toEqual(['TRUNCATE']);
  });

  it('checks a single-quoted PostgreSQL function body or DO body', () => {
    expect(
      labels("CREATE FUNCTION f() RETURNS void AS 'BEGIN DROP TABLE x; END' LANGUAGE plpgsql;", 'postgres')
    ).toEqual(['DROP TABLE']);
    expect(labels("DO 'BEGIN DELETE FROM t; END';", 'postgres')).toEqual(['DELETE FROM']);
  });

  it('still ignores the same text in an ordinary data string', () => {
    expect(labels("INSERT INTO audit (note) VALUES ('DROP TABLE users');", 'mysql')).toEqual([]);
    expect(labels("UPDATE t SET note = 'drop column x';", 'mysql')).toEqual([]);
    expect(labels("SET NAMES 'utf8mb4';", 'mysql')).toEqual([]);
  });

  it('finds an ALTER TABLE ... DROP that does not start the statement', () => {
    expect(labels('DO $$ BEGIN ALTER TABLE t DROP c; END $$;', 'postgres')).toEqual(['DROP COLUMN']);
    expect(
      labels('CREATE FUNCTION f() RETURNS void AS $$ ALTER TABLE t DROP CONSTRAINT k $$ LANGUAGE sql;', 'postgres')
    ).toEqual(['ALTER TABLE DROP']);
  });

  it('fails closed when the input ends inside an unclosed quote', () => {
    // A backslash escape the server may not honour (NO_BACKSLASH_ESCAPES)
    // leaves the lexer inside the string; the DROP after it must still count.
    expect(labels("INSERT INTO t VALUES ('C:\\'); DROP TABLE users;", 'mysql')).toEqual(['DROP TABLE']);
    expect(labels("INSERT INTO t VALUES ('C:\\'); DROP TABLE users;", 'generic')).toEqual(['DROP TABLE']);
    // The reverse: PostgreSQL does not honour \' so the lexer closes the
    // string early and the next quote opens one that never closes.
    expect(labels("INSERT INTO t VALUES ('it\\'s'); DROP TABLE users;", 'postgres')).toEqual(['DROP TABLE']);
    expect(labels('SELECT 1; /* DROP TABLE users', 'sqlite')).toEqual(['DROP TABLE']);
  });

  it('does not use the raw-text fallback when every quote closes', () => {
    expect(labels("INSERT INTO t VALUES ('DROP TABLE users'); SELECT 1;", 'mysql')).toEqual([]);
  });

  it('checks a MariaDB executable comment as code', () => {
    expect(labels('/*M!100100 DROP TABLE x */;', 'mysql')).toEqual(['DROP TABLE']);
  });
});

describe('checkSafety: more destructive forms', () => {
  it('flags DROP DATABASE and DROP SCHEMA', () => {
    expect(checkSafety('DROP DATABASE d;').map((w) => w.label)).toEqual(['DROP DATABASE']);
    expect(checkSafety('DROP SCHEMA s CASCADE;').map((w) => w.label)).toEqual(['DROP DATABASE']);
  });

  it('flags a DELETE after a WITH clause', () => {
    expect(checkSafety('WITH c AS (SELECT 1) DELETE t FROM t JOIN c ON t.id = c.id;').map((w) => w.label)).toEqual([
      'DELETE FROM',
    ]);
  });

  it('does not flag ON DELETE CASCADE or a WITH ... SELECT', () => {
    expect(checkSafety('ALTER TABLE o ADD FOREIGN KEY (u) REFERENCES users (id) ON DELETE CASCADE;')).toEqual([]);
    expect(checkSafety('WITH c AS (SELECT 1) SELECT * FROM c;')).toEqual([]);
  });

  it('does not flag GRANT TRUNCATE under ALTER DEFAULT PRIVILEGES', () => {
    expect(checkSafety('ALTER DEFAULT PRIVILEGES IN SCHEMA s GRANT TRUNCATE ON TABLES TO app;')).toEqual([]);
  });
});

describe('checkSafety: backslash escapes switched off on the server', () => {
  // The file text is: INSERT INTO t VALUES ('C:\'); DROP TABLE users; -- don't worry
  const sql = "INSERT INTO t VALUES ('C:\\'); DROP TABLE users; -- don't worry";

  it('flags a DROP that only NO_BACKSLASH_ESCAPES would run, for mysql', () => {
    expect(checkSafety(sql, { dialect: 'mysql' })).toEqual([{ label: 'DROP TABLE', line: 1 }]);
  });

  it('flags it for an unknown client too', () => {
    expect(checkSafety(sql, { dialect: 'generic' })).toEqual([{ label: 'DROP TABLE', line: 1 }]);
  });

  it('reports the statement where each reading places it', () => {
    // Default reading: the string never closes, so the raw text of line 1 is
    // checked. Escapes off: DROP TABLE x is its own statement on line 2.
    expect(checkSafety("SELECT 'a\\';\nDROP TABLE x;", { dialect: 'mysql' })).toEqual([
      { label: 'DROP TABLE', line: 1 },
      { label: 'DROP TABLE', line: 2 },
    ]);
  });

  it('keeps a hidden DROP that shares a line with a flagged DELETE', () => {
    const sql2 = "DELETE FROM t WHERE id = 1; SELECT 'a\\'; DROP TABLE users; -- '";
    expect(checkSafety(sql2, { dialect: 'mysql' })).toEqual([
      { label: 'DELETE FROM', line: 1 },
      { label: 'DROP TABLE', line: 1 },
    ]);
  });

  it('keeps a plain escaped quote quiet when nothing destructive follows', () => {
    expect(checkSafety("INSERT INTO t VALUES ('it\\'s fine');", { dialect: 'mysql' })).toEqual([]);
  });

  it('does not read seed data as code after an escaped quote', () => {
    const seed = "INSERT INTO faq VALUES (1, 'Can\\'t log in', 'Delete from your cache and retry');";
    expect(checkSafety(seed, { dialect: 'mysql' })).toEqual([]);
  });

  it('does not scan comments or later data after an escaped quote', () => {
    const seed =
      "INSERT INTO t VALUES ('it\\'s');\n-- later: do not DROP TABLE users here\n" +
      "INSERT INTO docs VALUES ('Run TRUNCATE logs weekly');\nCREATE TABLE x (id INT);";
    expect(checkSafety(seed, { dialect: 'mysql' })).toEqual([]);
  });

  it('reports a real DROP after an escaped quote once, on its own line', () => {
    expect(checkSafety("INSERT INTO t VALUES ('it\\'s');\nDROP TABLE old;", { dialect: 'mysql' })).toEqual([
      { label: 'DROP TABLE', line: 2 },
    ]);
  });

  it('flags a statement hidden in a string even when it follows a semicolon in the data', () => {
    // Known false alarm: with escapes off this text is a DROP statement.
    expect(checkSafety("INSERT INTO t VALUES ('it\\'s; DROP TABLE x is bad');", { dialect: 'mysql' })).toEqual([
      { label: 'DROP TABLE', line: 1 },
    ]);
  });
});

describe('checkSafety: adjacent string literals', () => {
  it('joins adjacent literals in dynamic SQL, as the server does', () => {
    expect(checkSafety("PREPARE st FROM 'DROP ' 'TABLE users';", { dialect: 'mysql' })).toEqual([
      { label: 'DROP TABLE', line: 1 },
    ]);
  });

  it('joins literals split across lines', () => {
    expect(checkSafety("SET @s = 'TRUNC'\n  'ATE t';", { dialect: 'mysql' })).toEqual([
      { label: 'TRUNCATE', line: 1 },
    ]);
  });

  it('does not join literals separated by code', () => {
    expect(checkSafety("SET @a = 'DROP ', @b = 'TABLE users';", { dialect: 'mysql' })).toEqual([]);
  });
});

describe('checkSafety: ALTER TABLE name forms', () => {
  const drops = (sql: string, dialect?: 'sqlite') => checkSafety(sql, { dialect }).map((w) => w.label);
  const expectDrop = (statements: string[]) => {
    for (const sql of statements) {
      expect(drops(sql), sql).toEqual(['DROP COLUMN']);
      expect(drops(sql, 'sqlite'), `sqlite: ${sql}`).toEqual(['DROP COLUMN']);
    }
  };

  it('reads a bracketed name that holds a space', () => {
    expectDrop(['ALTER TABLE [user accounts] DROP email']);
  });

  it('needs no space around a bracketed or single-quoted name', () => {
    expectDrop([
      'ALTER TABLE [users]DROP email',
      'ALTER TABLE[users] DROP email',
      "ALTER TABLE 'users'DROP email",
      "ALTER TABLE'users' DROP email",
    ]);
  });

  it('reads spaced dots and three-part names', () => {
    expectDrop([
      "ALTER TABLE 'main' . 'users' DROP email",
      'ALTER TABLE main . [users] DROP email',
      'ALTER TABLE [dbo] . [users] DROP email',
      'ALTER TABLE db . s . t DROP email',
    ]);
  });

  it('reads the PostgreSQL descendant marker', () => {
    expectDrop(['ALTER TABLE users * DROP email', 'ALTER TABLE ONLY users * DROP email']);
  });

  it('reads the MariaDB lock-wait and online flags', () => {
    expectDrop([
      'ALTER TABLE t WAIT 10 DROP c',
      'ALTER TABLE t NOWAIT DROP c',
      'ALTER ONLINE IGNORE TABLE t DROP c',
      'ALTER OFFLINE TABLE t DROP c',
      'ALTER IGNORE ONLINE TABLE `t` NOWAIT DROP c',
    ]);
  });
});
