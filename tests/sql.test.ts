import { describe, it, expect } from 'vitest';
import {
  splitStatements,
  maskSql,
  dialectForClient,
  splitTopLevel,
  alterTableClauses,
  executableStatements,
} from '../src/core/sql.js';

describe('splitStatements', () => {
  it('splits on semicolons and reports the start line of each statement', () => {
    const sql = `CREATE TABLE a (id INT);

-- second one
CREATE TABLE b (
  id INT
);
SELECT 1`;
    const stmts = splitStatements(sql);
    expect(stmts.map((s) => s.line)).toEqual([1, 4, 7]);
    expect(stmts[1].text).toBe('CREATE TABLE b (\n  id INT\n)');
    expect(stmts[2].text).toBe('SELECT 1');
  });

  it('does not split on a semicolon inside a string, identifier or comment', () => {
    const sql = `INSERT INTO t (a) VALUES ('x;y');
SELECT \`odd;name\` FROM t; -- trailing; comment
/* block; comment */ SELECT 2;`;
    const stmts = splitStatements(sql, 'mysql');
    expect(stmts).toHaveLength(3);
    expect(stmts[2].line).toBe(3);
    expect(stmts[2].text).toBe('SELECT 2');
  });

  it('skips statements that are only comments', () => {
    expect(splitStatements('-- nothing here\n/* or here */;\n;')).toHaveLength(0);
  });

  it('keeps an apostrophe in a comment from opening a string', () => {
    const sql = `-- don't forget
DROP TABLE users;`;
    const stmts = splitStatements(sql);
    expect(stmts).toHaveLength(1);
    expect(stmts[0].code).toBe('DROP TABLE users');
    expect(stmts[0].line).toBe(2);
  });

  it('treats a doubled quote as an escaped quote', () => {
    const stmts = splitStatements(`SELECT 'it''s; fine'; SELECT 2;`);
    expect(stmts).toHaveLength(2);
  });

  it('handles CRLF line endings', () => {
    const stmts = splitStatements('SELECT 1;\r\n\r\nSELECT 2;');
    expect(stmts.map((s) => s.line)).toEqual([1, 3]);
  });

  it('masks an unterminated string to the end of the input', () => {
    const stmts = splitStatements(`SELECT 'open; DROP TABLE x;`);
    expect(stmts).toHaveLength(1);
    expect(stmts[0].code).not.toMatch(/DROP/);
  });
});

describe('maskSql dialect rules', () => {
  it('MySQL: # starts a comment', () => {
    expect(maskSql('# DROP TABLE x', 'mysql').trim()).toBe('');
  });

  it('PostgreSQL: # is code, not a comment', () => {
    expect(maskSql('SELECT 1 # 2; DROP TABLE x', 'postgres')).toContain('DROP TABLE x');
  });

  it('MySQL: a double dash needs a following space to start a comment', () => {
    expect(maskSql('SELECT 1--1', 'mysql')).toBe('SELECT 1--1');
    expect(maskSql('SELECT 1 -- c', 'mysql')).toBe('SELECT 1     ');
  });

  it('MySQL: backslash escapes a quote inside a string', () => {
    const stmts = splitStatements(`SELECT 'a\\'; b'; DROP TABLE x;`, 'mysql');
    expect(stmts).toHaveLength(2);
    expect(stmts[1].code).toBe('DROP TABLE x');
  });

  it('PostgreSQL: backslash is literal in a plain string', () => {
    const stmts = splitStatements(`SELECT 'C:\\'; DROP TABLE x;`, 'postgres');
    expect(stmts).toHaveLength(2);
    expect(stmts[1].code).toBe('DROP TABLE x');
  });

  it("PostgreSQL: E'...' strings honour backslash escapes", () => {
    const stmts = splitStatements(`SELECT E'a\\'; b'; SELECT 2;`, 'postgres');
    expect(stmts).toHaveLength(2);
  });

  it('MySQL: keeps the body of an executable comment as code', () => {
    const masked = maskSql('/*!40014 SET FOREIGN_KEY_CHECKS=0 */;', 'mysql');
    expect(masked).toContain('SET FOREIGN_KEY_CHECKS=0');
    expect(masked).not.toContain('/*!');
    expect(masked).not.toContain('*/');
  });

  it('PostgreSQL: does not split inside a dollar-quoted body, but keeps it as code', () => {
    const sql = `DO $body$
BEGIN DELETE FROM t; END;
$body$;
SELECT 2;`;
    const stmts = splitStatements(sql, 'postgres');
    expect(stmts).toHaveLength(2);
    expect(stmts[0].code).toMatch(/DELETE FROM t;/);
    expect(stmts[1].line).toBe(4);
  });

  it('MySQL: a dollar sign is not a quote', () => {
    expect(splitStatements('SELECT $$; SELECT 2;', 'mysql')).toHaveLength(2);
  });

  it('PostgreSQL nests block comments, MySQL does not', () => {
    expect(maskSql('/* a /* b */ DROP TABLE x */', 'postgres').trim()).toBe('');
    expect(maskSql('/* a /* b */ DROP TABLE x */', 'mysql')).toContain('DROP TABLE x');
  });

  it('keeps masked text the same length as the input', () => {
    const sql = `SELECT 'a' -- c\n/* d */ "e" \`f\` # g`;
    for (const d of ['mysql', 'postgres', 'sqlite', 'generic'] as const) {
      expect(maskSql(sql, d)).toHaveLength(sql.length);
    }
  });
});

describe('dialectForClient', () => {
  it('maps Knex client names', () => {
    expect(dialectForClient('mysql2')).toBe('mysql');
    expect(dialectForClient('mysql')).toBe('mysql');
    expect(dialectForClient('pg')).toBe('postgres');
    expect(dialectForClient('better-sqlite3')).toBe('sqlite');
    expect(dialectForClient('oracledb')).toBe('generic');
    expect(dialectForClient(undefined)).toBe('generic');
  });
});

describe('splitTopLevel and alterTableClauses', () => {
  it('splits on commas outside parentheses only', () => {
    expect(splitTopLevel('ADD c DECIMAL(10,2), DROP d')).toEqual([
      'ADD c DECIMAL(10,2)',
      'DROP d',
    ]);
  });

  it('returns the clause list of an ALTER TABLE', () => {
    expect(alterTableClauses('ALTER TABLE `t` ADD a INT,\n  ALGORITHM=INSTANT')).toEqual([
      'ADD a INT',
      'ALGORITHM=INSTANT',
    ]);
    expect(alterTableClauses('CREATE TABLE t (id INT)')).toBeNull();
  });
});

describe('splitStatements: open input and MariaDB comments', () => {
  it('marks only the last statement open when the input ends inside a quote', () => {
    const s = splitStatements("SELECT 1; INSERT INTO t VALUES ('x", 'mysql');
    expect(s.map((x) => x.open === true)).toEqual([false, true]);
  });

  it('keeps an unclosed block comment as an open statement', () => {
    const s = splitStatements('SELECT 1;\n/* never closed', 'sqlite');
    expect(s).toHaveLength(2);
    expect(s[1]).toMatchObject({ text: '/* never closed', open: true, line: 2 });
  });

  it('marks nothing open when every quote and comment closes', () => {
    const s = splitStatements("SELECT 'a'; /* c */ SELECT 2;", 'mysql');
    expect(s.some((x) => x.open)).toBe(false);
  });

  it('keeps the body of a MariaDB /*M! comment as code on mysql only', () => {
    expect(maskSql('/*M!100100 DROP TABLE x */', 'mysql')).toContain('DROP TABLE x');
    expect(maskSql('/*M!100100 DROP TABLE x */', 'generic')).not.toContain('DROP');
  });

  it('still reads a dollar-quoted tag after the first $', () => {
    const s = splitStatements('SELECT 1; DO $body$ BEGIN DROP TABLE a; END $body$; SELECT 2;', 'postgres');
    expect(s.map((x) => x.text)).toEqual(['SELECT 1', 'DO $body$ BEGIN DROP TABLE a; END $body$', 'SELECT 2']);
  });
});

describe('dialectForClient: PostgreSQL family', () => {
  it('maps pg-native, cockroachdb and redshift to postgres', () => {
    expect(dialectForClient('pg-native')).toBe('postgres');
    expect(dialectForClient('cockroachdb')).toBe('postgres');
    expect(dialectForClient('redshift')).toBe('postgres');
    expect(dialectForClient('mssql')).toBe('generic');
  });
});

describe('splitStatements: backslash escape override', () => {
  // The file text is: SELECT 'a\'; SELECT 2;
  const sql = String.raw`SELECT 'a\'; SELECT 2;`;

  it('reads a backslash as an escape for mysql by default', () => {
    expect(splitStatements(sql, 'mysql').map((s) => s.text)).toEqual([sql]);
  });

  it('reads it as a plain character when escapes are switched off', () => {
    expect(
      splitStatements(sql, 'mysql', { backslashEscapes: false }).map((s) => s.text)
    ).toEqual([String.raw`SELECT 'a\'`, 'SELECT 2']);
  });
});

describe('executableStatements', () => {
  const texts = (sql: string, dialect: Parameters<typeof executableStatements>[1]) =>
    executableStatements(sql, dialect).map((s) => [s.line, s.text]);

  it('returns each statement with its line, and drops the ones that are only comments', () => {
    const sql = '-- note\nCREATE TABLE a (id INT);\n\n/* gone; */\nCREATE TABLE b (id INT);\n-- trailing;';
    expect(texts(sql, 'sqlite')).toEqual([
      [2, 'CREATE TABLE a (id INT)'],
      [5, 'CREATE TABLE b (id INT)'],
    ]);
  });

  it('returns nothing for a section of comments', () => {
    expect(executableStatements('-- Write the SQL here.\n/* and here; */', 'mysql')).toEqual([]);
  });

  it('keeps a SQLite trigger body whole, then splits the next statement', () => {
    const trigger =
      "CREATE TRIGGER t_ai AFTER INSERT ON t\nBEGIN\n  UPDATE c SET n = n + 1;\n  INSERT INTO log (msg) VALUES ('end;');\nEND";
    expect(texts(`${trigger};\nCREATE INDEX i ON t (id);`, 'sqlite')).toEqual([
      [1, trigger],
      [6, 'CREATE INDEX i ON t (id)'],
    ]);
  });

  it('keeps a MySQL procedure whole across IF, CASE, labels and nested blocks', () => {
    const proc = [
      'CREATE DEFINER=`app`@`%` PROCEDURE p(IN x INT)',
      'BEGIN',
      '  DECLARE y INT DEFAULT 0;',
      '  IF x > 0 THEN SET y = 1; END IF;',
      '  CASE x WHEN 1 THEN SET y = 2; ELSE SET y = 3; END CASE;',
      '  SET y = CASE WHEN x > 5 THEN 9 ELSE y END;',
      '  inner_block: BEGIN SELECT y; END inner_block;',
      '  WHILE y > 0 DO SET y = y - 1; END WHILE;',
      'END',
    ].join('\n');
    expect(texts(`${proc};\nSELECT 1;`, 'mysql')).toEqual([
      [1, proc],
      [10, 'SELECT 1'],
    ]);
  });

  it('keeps a PostgreSQL BEGIN ATOMIC routine whole', () => {
    const fn = 'CREATE FUNCTION f() RETURNS int LANGUAGE sql\nBEGIN ATOMIC\n  SELECT 1;\n  SELECT 2;\nEND';
    expect(texts(`${fn};\nSELECT 3;`, 'postgres')).toEqual([
      [1, fn],
      [6, 'SELECT 3'],
    ]);
  });

  it('does not join the statements after a table with a column named event', () => {
    const sql = 'CREATE TABLE e (event INT, trigger_id INT);\nCREATE TABLE f (id INT);';
    expect(texts(sql, 'mysql')).toEqual([
      [1, 'CREATE TABLE e (event INT, trigger_id INT)'],
      [2, 'CREATE TABLE f (id INT)'],
    ]);
  });

  it('does not join the next statement to a table with columns named event and begin', () => {
    const sql = 'CREATE TABLE sched (event VARCHAR(20), begin DATETIME);\nINSERT INTO sched VALUES (1, NOW());';
    expect(texts(sql, 'mysql')).toEqual([
      [1, 'CREATE TABLE sched (event VARCHAR(20), begin DATETIME)'],
      [2, 'INSERT INTO sched VALUES (1, NOW())'],
    ]);
  });

  it.each(['NEW.end', 'NEW.begin', 'OLD.case', 'NEW. `end`', '@end'])(
    'does not count %s in a trigger body as a block word',
    (ref) => {
      const trigger = `CREATE TRIGGER t BEFORE UPDATE ON a FOR EACH ROW\nBEGIN\n  SET x = ${ref};\nEND`;
      expect(texts(`${trigger};\nSELECT 4;`, 'mysql')).toEqual([
        [1, trigger],
        [5, 'SELECT 4'],
      ]);
    }
  );

  it('counts the END after a number written with a trailing dot', () => {
    const trigger =
      'CREATE TRIGGER t BEFORE INSERT ON a FOR EACH ROW\nBEGIN\n  SET NEW.c = CASE WHEN NEW.b THEN 1. END;\nEND';
    expect(texts(`${trigger};\nSELECT 2;`, 'mysql')).toEqual([
      [1, trigger],
      [5, 'SELECT 2'],
    ]);
  });

  it('keeps the markers of a MySQL executable comment that starts or ends a statement', () => {
    const create =
      'CREATE TABLE t (d DATE) ENGINE=InnoDB\n/*!50100 PARTITION BY RANGE (YEAR(d)) (PARTITION p0 VALUES LESS THAN (2020)) */';
    const set = '/*!40101 SET character_set_client = utf8 */';
    const mid = 'CREATE TABLE u (id INT) /*!80016 ENGINE=InnoDB */ DEFAULT CHARSET=utf8mb4';
    expect(texts(`${create};\n${set};\n${mid};`, 'mysql')).toEqual([
      [1, create],
      [3, set],
      [4, mid],
    ]);
  });

  it('gives the line of the code, not of an executable comment marker on the line above', () => {
    const sql = 'SELECT 1;\n/*!40101\n  SET a = 1 */;';
    expect(texts(sql, 'mysql')).toEqual([
      [1, 'SELECT 1'],
      [3, '/*!40101\n  SET a = 1 */'],
    ]);
  });

  it('keeps a trigger whose header names a definer, OR REPLACE or TEMP', () => {
    for (const [header, dialect] of [
      ['CREATE OR REPLACE DEFINER = CURRENT_USER TRIGGER t BEFORE INSERT ON a FOR EACH ROW', 'mysql'],
      ['CREATE TEMP TRIGGER IF NOT EXISTS t AFTER INSERT ON a', 'sqlite'],
    ] as const) {
      const trigger = `${header}\nBEGIN\n  SELECT 1;\nEND`;
      expect(texts(`${trigger};\nSELECT 2;`, dialect)).toEqual([
        [1, trigger],
        [5, 'SELECT 2'],
      ]);
    }
  });

  it('ignores BEGIN, CASE and END in the comments and strings of a dollar-quoted body', () => {
    const fn = [
      'CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $body$',
      'BEGIN',
      '  -- begin cleanup',
      "  RAISE NOTICE 'Begin case';",
      'END',
      '$body$',
    ].join('\n');
    expect(texts(`${fn};\nCREATE TABLE a (id int);`, 'postgres')).toEqual([
      [1, fn],
      [7, 'CREATE TABLE a (id int)'],
    ]);
  });

  it('keeps a semicolon inside parentheses in the statement (a PostgreSQL multi-action rule)', () => {
    const rule = 'CREATE RULE r AS ON INSERT TO a DO ALSO (\n  INSERT INTO b VALUES (1);\n  INSERT INTO c VALUES (2)\n)';
    expect(texts(`${rule};\nSELECT 5;`, 'postgres')).toEqual([
      [1, rule],
      [5, 'SELECT 5'],
    ]);
  });

  it('ignores BEGIN and END inside the strings and comments of a trigger', () => {
    const trigger = "CREATE TRIGGER t BEFORE DELETE ON a\nBEGIN\n  SELECT 'begin'; -- end\nEND";
    expect(texts(`${trigger};\nSELECT 2;`, 'sqlite')).toEqual([
      [1, trigger],
      [5, 'SELECT 2'],
    ]);
  });
});
