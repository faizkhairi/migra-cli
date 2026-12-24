import { describe, it, expect } from 'vitest';
import { lintSql, lintPlainSql, lintMigration, parseMysqlVersion, RULES } from '../src/core/lint.js';

const rules = (sql: string, mysqlVersion = '8.0.35', ignore?: string[]) =>
  lintSql(sql, 'up', 0, { mysqlVersion, ignore }).map((f) => f.rule);

/**
 * Lock-hazard rules only, for one-statement checks: drops the always-present
 * advice and `destructive` (which has its own tests in lint-rules.test.ts).
 */
const hazards = (sql: string, mysqlVersion = '8.0.35') =>
  rules(sql, mysqlVersion).filter((r) => r !== 'no-algorithm-lock' && r !== 'destructive');

describe('mysql-unsupported-if-exists', () => {
  it.each([
    'ALTER TABLE t ADD COLUMN IF NOT EXISTS c INT',
    'ALTER TABLE t ADD IF NOT EXISTS c INT',
    'ALTER TABLE t DROP COLUMN IF EXISTS c',
    'ALTER TABLE t ADD INDEX IF NOT EXISTS i (c)',
    'ALTER TABLE t DROP INDEX IF EXISTS i',
    'ALTER TABLE t DROP FOREIGN KEY IF EXISTS fk',
    'ALTER TABLE t MODIFY COLUMN IF EXISTS c INT',
    'CREATE INDEX IF NOT EXISTS i ON t (c)',
    'DROP INDEX IF EXISTS i ON t',
  ])('flags %s', (sql) => {
    const found = lintSql(sql, 'up', 0, { mysqlVersion: '8.4.0' });
    const hit = found.find((f) => f.rule === 'mysql-unsupported-if-exists');
    expect(hit?.severity).toBe('error');
  });

  it('accepts the IF [NOT] EXISTS forms MySQL does support', () => {
    expect(rules('CREATE TABLE IF NOT EXISTS t (id INT)')).toEqual([]);
    expect(hazards('DROP TABLE IF EXISTS t')).toEqual([]);
  });

  it('ignores the phrase inside a comment or a string', () => {
    expect(hazards("ALTER TABLE t COMMENT = 'ADD COLUMN IF NOT EXISTS', ALGORITHM=INSTANT")).toEqual([]);
    expect(rules('-- ALTER TABLE t DROP COLUMN IF EXISTS c\nSELECT 1')).toEqual([]);
  });
});

describe('blocking-drop-primary-key', () => {
  it('flags DROP PRIMARY KEY on its own as an error', () => {
    const f = lintSql('ALTER TABLE t DROP PRIMARY KEY', 'up', 0);
    expect(f.find((x) => x.rule === 'blocking-drop-primary-key')?.severity).toBe('error');
  });

  it('reports DROP + ADD PRIMARY KEY as a rebuild, not a copy', () => {
    expect(hazards('ALTER TABLE t DROP PRIMARY KEY, ADD PRIMARY KEY (a, b)')).toEqual(['table-rebuild']);
  });

  it('reports a refusal when ALGORITHM=INPLACE makes the server reject the statement', () => {
    const f = lintSql('ALTER TABLE t DROP PRIMARY KEY, ALGORITHM=INPLACE', 'up', 0);
    expect(f.map((x) => x.rule)).toEqual(['blocking-drop-primary-key']);
    expect(f[0].message).toMatch(/^MySQL refuses this statement as written \(ALGORITHM=INPLACE\)/);
  });

  it('leaves an explicit ALGORITHM=COPY to explicit-blocking-ddl', () => {
    expect(hazards('ALTER TABLE t DROP PRIMARY KEY, ALGORITHM=COPY')).toEqual(['explicit-blocking-ddl']);
  });
});

describe('blocking-add-foreign-key', () => {
  const add = 'ALTER TABLE o ADD CONSTRAINT fk_u FOREIGN KEY (user_id) REFERENCES users (id)';

  it('flags ADD FOREIGN KEY while foreign_key_checks is on', () => {
    expect(hazards(add)).toEqual(['blocking-add-foreign-key']);
    expect(hazards('ALTER TABLE o ADD FOREIGN KEY (u) REFERENCES users (id)')).toEqual([
      'blocking-add-foreign-key',
    ]);
  });

  it('is silent after SET foreign_key_checks = 0, and fires again after it is turned back on', () => {
    const sql = `SET foreign_key_checks = 0;
${add};
SET foreign_key_checks = 1;
${add};`;
    const found = lintSql(sql, 'up', 0, { mysqlVersion: '8.0.35' }).filter(
      (f) => f.rule === 'blocking-add-foreign-key'
    );
    expect(found.map((f) => f.line)).toEqual([4]);
  });

  it('honours SET inside a MySQL executable comment', () => {
    const sql = `/*!40014 SET FOREIGN_KEY_CHECKS=0 */;\n${add};`;
    expect(rules(sql).includes('blocking-add-foreign-key')).toBe(false);
  });

  it('ignores a SET in a comment', () => {
    const sql = `-- SET foreign_key_checks = 0;\n${add};`;
    expect(rules(sql).includes('blocking-add-foreign-key')).toBe(true);
  });
});

describe('blocking-convert-charset', () => {
  it('flags CONVERT TO CHARACTER SET and CONVERT TO CHARSET', () => {
    expect(hazards('ALTER TABLE t CONVERT TO CHARACTER SET utf8mb4')).toEqual(['blocking-convert-charset']);
    expect(hazards('ALTER TABLE t CONVERT TO CHARSET utf8mb4')).toEqual(['blocking-convert-charset']);
  });

  it('does not flag a default charset change (metadata only)', () => {
    expect(hazards('ALTER TABLE t DEFAULT CHARACTER SET utf8mb4')).toEqual([]);
  });

  it('reports a refusal with LOCK=NONE (the server rejects the statement)', () => {
    const f = lintSql('ALTER TABLE t CONVERT TO CHARACTER SET utf8mb4, LOCK=NONE', 'up', 0);
    expect(f.map((x) => x.rule)).toEqual(['blocking-convert-charset']);
    expect(f[0].message).toMatch(/refuses this statement as written \(LOCK=NONE\)/);
  });
});

describe('blocking-fulltext-index', () => {
  it('flags ALTER TABLE ADD FULLTEXT and CREATE FULLTEXT INDEX', () => {
    expect(hazards('ALTER TABLE t ADD FULLTEXT INDEX ft (body)')).toEqual(['blocking-fulltext-index']);
    expect(hazards('CREATE FULLTEXT INDEX ft ON t (body)')).toEqual(['blocking-fulltext-index']);
  });

  it('does not flag an ordinary secondary index', () => {
    expect(hazards('ALTER TABLE t ADD INDEX i (c)')).toEqual([]);
    expect(hazards('CREATE UNIQUE INDEX i ON t (c)')).toEqual([]);
  });

  it('ignores FULLTEXT inside a string', () => {
    expect(hazards("INSERT INTO notes VALUES ('CREATE FULLTEXT INDEX ft ON t (b)')")).toEqual([]);
  });
});

describe('blocking-auto-increment-column', () => {
  it('flags adding an AUTO_INCREMENT column', () => {
    expect(hazards('ALTER TABLE t ADD COLUMN id2 BIGINT NOT NULL AUTO_INCREMENT UNIQUE')).toEqual([
      'blocking-auto-increment-column',
    ]);
  });

  it('does not flag an AUTO_INCREMENT table option', () => {
    expect(hazards('ALTER TABLE t AUTO_INCREMENT = 1000')).toEqual([]);
  });
});

describe('column-definition-change', () => {
  it('warns on MODIFY and CHANGE', () => {
    expect(hazards('ALTER TABLE t MODIFY c BIGINT')).toEqual(['column-definition-change']);
    expect(hazards('ALTER TABLE t CHANGE COLUMN c c2 BIGINT NOT NULL')).toEqual(['column-definition-change']);
    const f = lintSql('ALTER TABLE t MODIFY c BIGINT', 'up', 0);
    expect(f.find((x) => x.rule === 'column-definition-change')?.severity).toBe('warning');
  });

  it('is silent when ALGORITHM=INPLACE or INSTANT is named', () => {
    expect(hazards('ALTER TABLE t MODIFY c BIGINT, ALGORITHM=INPLACE, LOCK=NONE')).toEqual([]);
    expect(hazards('ALTER TABLE t CHANGE c c2 INT, ALGORITHM=INSTANT')).toEqual([]);
  });

  it('does not treat RENAME COLUMN or ALTER COLUMN ... SET DEFAULT as a definition change', () => {
    expect(hazards('ALTER TABLE t RENAME COLUMN a TO b')).toEqual([]);
    expect(hazards("ALTER TABLE t ALTER COLUMN a SET DEFAULT 'x'")).toEqual([]);
  });
});

describe('table-rebuild', () => {
  it.each([
    ['ALTER TABLE t ADD PRIMARY KEY (id)', 'ADD PRIMARY KEY'],
    ['ALTER TABLE t ROW_FORMAT=DYNAMIC', 'ROW_FORMAT'],
    ['ALTER TABLE t FORCE', 'FORCE'],
    ['ALTER TABLE t ENGINE=InnoDB', 'ENGINE='],
  ])('warns on %s', (sql, reason) => {
    const f = lintSql(sql, 'up', 0, { mysqlVersion: '8.4.0' }).find((x) => x.rule === 'table-rebuild');
    expect(f?.severity).toBe('warning');
    expect(f?.message).toContain(reason);
  });

  it('does not mistake a column named row_format for the table option', () => {
    expect(hazards('ALTER TABLE t ADD COLUMN row_format VARCHAR(20)', '8.4.0')).toEqual([]);
  });

  it('ADD COLUMN: rebuilds before 8.0.12, not from 8.0.12', () => {
    expect(hazards('ALTER TABLE t ADD COLUMN c INT', '8.0.11')).toEqual(['table-rebuild']);
    expect(hazards('ALTER TABLE t ADD COLUMN c INT', '8.0.12')).toEqual([]);
  });

  it('ADD COLUMN with AFTER/FIRST: rebuilds on 8.0.28, not on 8.0.29', () => {
    expect(hazards('ALTER TABLE t ADD COLUMN c INT AFTER b', '8.0.28')).toEqual(['table-rebuild']);
    expect(hazards('ALTER TABLE t ADD COLUMN c INT FIRST', '8.0.28')).toEqual(['table-rebuild']);
    expect(hazards('ALTER TABLE t ADD COLUMN c INT AFTER b', '8.0.29')).toEqual([]);
    expect(hazards('ALTER TABLE t ADD COLUMN c INT AFTER b', '8.4')).toEqual([]);
  });

  it("does not read AFTER inside a column comment as a position", () => {
    expect(hazards("ALTER TABLE t ADD COLUMN c INT COMMENT 'set after login'", '8.0.28')).toEqual([]);
  });

  it('DROP COLUMN: rebuilds on 8.0.28, not on 8.0.29', () => {
    expect(hazards('ALTER TABLE t DROP COLUMN c', '8.0.28')).toEqual(['table-rebuild']);
    expect(hazards('ALTER TABLE t DROP c', '8.0.28')).toEqual(['table-rebuild']);
    expect(hazards('ALTER TABLE t DROP COLUMN c', '8.0.29')).toEqual([]);
  });

  it('dropping an index is not a column drop', () => {
    expect(hazards('ALTER TABLE t DROP INDEX i', '8.0.28')).toEqual([]);
  });

  it('is silent when ALGORITHM=INSTANT is given', () => {
    expect(hazards('ALTER TABLE t ADD COLUMN c INT AFTER b, ALGORITHM=INSTANT', '8.0.28')).toEqual([]);
    expect(hazards('ALTER TABLE t DROP COLUMN c, ALGORITHM=INSTANT', '8.0.28')).toEqual([]);
  });

  it('still warns with ALGORITHM=INPLACE (INPLACE is the rebuild)', () => {
    expect(hazards('ALTER TABLE t DROP COLUMN c, ALGORITHM=INPLACE', '8.0.28')).toEqual(['table-rebuild']);
  });

  it('uses 8.0.0 when no version is given', () => {
    const f = lintSql('ALTER TABLE t ADD COLUMN c INT', 'up', 0);
    expect(f.find((x) => x.rule === 'table-rebuild')?.message).toContain('8.0.0');
  });
});

describe('no-algorithm-lock', () => {
  it('reports info when neither clause is present', () => {
    const f = lintSql('ALTER TABLE t ADD INDEX i (c)', 'up', 0);
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ rule: 'no-algorithm-lock', severity: 'info' });
  });

  it('is satisfied by either ALGORITHM= or LOCK=', () => {
    expect(rules('ALTER TABLE t ADD INDEX i (c), ALGORITHM=INPLACE')).toEqual([]);
    expect(rules('CREATE INDEX i ON t (c) LOCK=NONE')).toEqual([]);
    expect(rules('ALTER TABLE t ADD INDEX i (c), LOCK NONE')).toEqual([]);
  });

  it('is not satisfied by the words inside a comment', () => {
    expect(rules('ALTER TABLE t ADD INDEX i (c) /* ALGORITHM=INPLACE */')).toEqual(['no-algorithm-lock']);
  });
});

describe('non-atomic-ddl', () => {
  it('warns once when a section holds several statements including DDL', () => {
    const sql = `CREATE TABLE a (id INT);
INSERT INTO a VALUES (1);`;
    const f = lintSql(sql, 'up', 0).filter((x) => x.rule === 'non-atomic-ddl');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ severity: 'warning', line: 1 });
  });

  it('does not count SET statements or a single DDL statement', () => {
    expect(rules('SET foreign_key_checks = 0;\nCREATE TABLE a (id INT);')).toEqual([]);
    expect(rules('INSERT INTO a VALUES (1);\nINSERT INTO a VALUES (2);')).toEqual([]);
  });
});

describe('lintSql options', () => {
  it('drops ignored rules', () => {
    expect(rules('ALTER TABLE t DROP PRIMARY KEY', '8.0.35', ['blocking-drop-primary-key', 'no-algorithm-lock'])).toEqual([]);
  });

  it('adds the line offset to every finding', () => {
    const f = lintSql('SELECT 1;\nALTER TABLE t DROP PRIMARY KEY', 'down', 7);
    expect(f.map((x) => [x.rule, x.line, x.section])).toEqual([
      ['non-atomic-ddl', 8, 'down'],
      ['blocking-drop-primary-key', 9, 'down'],
      ['no-algorithm-lock', 9, 'down'],
    ]);
  });

  it('parses versions and rejects bad ones', () => {
    expect(parseMysqlVersion('8.0.29')).toEqual([8, 0, 29]);
    expect(parseMysqlVersion('8.4')).toEqual([8, 4, 0]);
    expect(() => parseMysqlVersion('eight')).toThrow(/Invalid MySQL version/);
    expect(() => parseMysqlVersion('8.0.29-log')).toThrow();
  });

  it('every emitted rule id is declared in RULES', () => {
    const sql = `ALTER TABLE t ADD COLUMN IF NOT EXISTS c INT AUTO_INCREMENT AFTER b, DROP PRIMARY KEY,
  ADD FOREIGN KEY (x) REFERENCES y (id), CONVERT TO CHARSET utf8mb4, ADD FULLTEXT (b),
  MODIFY d INT, ROW_FORMAT=DYNAMIC;
CREATE TABLE z (id INT);`;
    const ids = new Set([
      ...lintSql(sql, 'up', 0).map((f) => f.rule),
      ...lintSql('ALTER TABLE t ADD INDEX i (c), ALGORITHM=COPY', 'up', 0).map((f) => f.rule),
      ...lintMigration('SELECT 1;').map((f) => f.rule),
      ...lintMigration('-- UP\nSELECT 1;\n-- DOWN: note\nSELECT 1;').map((f) => f.rule),
      ...lintMigration('-- UP\n-- not written yet\n-- DOWN\nSELECT 1;').map((f) => f.rule),
      ...lintSql('DROP TABLE a;\nDELETE FROM b;\nALTER TABLE c ADD SPATIAL INDEX (g), ADD s INT AS (1) STORED, PARTITION BY HASH(id)', 'up', 0).map((f) => f.rule),
      ...lintSql('CREATE TABLE IF NOT EXISTS a (id INT);\nCREATE TABLE b (id INT);', 'up', 0).map((f) => f.rule),
      ...lintSql('RENAME TABLE a TO b', 'up', 0).map((f) => f.rule),
      ...lintPlainSql('-- migra-lint-disable-next-line no-such-rule\nSELECT 1;').map((f) => f.rule),
    ]);
    expect([...ids].sort()).toEqual(Object.keys(RULES).sort());
  });
});

describe('lintMigration', () => {
  it('lints UP and DOWN with file line numbers', () => {
    const content = `-- UP

ALTER TABLE t DROP PRIMARY KEY;

-- DOWN
ALTER TABLE t ADD PRIMARY KEY (id), ALGORITHM=INPLACE;`;
    const f = lintMigration(content, { mysqlVersion: '8.0.35' });
    expect(f.map((x) => [x.section, x.line, x.rule])).toEqual([
      ['up', 3, 'blocking-drop-primary-key'],
      ['up', 3, 'no-algorithm-lock'],
      ['down', 6, 'table-rebuild'],
    ]);
  });
});

describe('explicit-blocking-ddl', () => {
  it('flags ALGORITHM=COPY, LOCK=SHARED and LOCK=EXCLUSIVE as errors', () => {
    expect(hazards('ALTER TABLE t ADD INDEX i (c), ALGORITHM=COPY')).toEqual(['explicit-blocking-ddl']);
    expect(hazards('ALTER TABLE t ADD COLUMN c INT, ALGORITHM=COPY')).toEqual(['explicit-blocking-ddl']);
    expect(hazards('ALTER TABLE t ADD INDEX i (c), LOCK=SHARED')).toEqual(['explicit-blocking-ddl']);
    expect(hazards('CREATE INDEX i ON t (c) LOCK=EXCLUSIVE')).toEqual(['explicit-blocking-ddl']);
    const f = lintSql('ALTER TABLE t FORCE, ALGORITHM=COPY', 'up', 0);
    expect(f.map((x) => [x.rule, x.severity])).toEqual([['explicit-blocking-ddl', 'error']]);
  });

  it('is not triggered by DEFAULT, NONE, INPLACE or INSTANT', () => {
    for (const hint of ['ALGORITHM=DEFAULT', 'LOCK=DEFAULT', 'LOCK=NONE', 'ALGORITHM=INPLACE', 'ALGORITHM=INSTANT']) {
      expect(rules(`ALTER TABLE t ADD INDEX i (c), ${hint}`)).not.toContain('explicit-blocking-ddl');
    }
  });

  it('reports the operation once: no second per-operation error under COPY', () => {
    expect(hazards('ALTER TABLE t CONVERT TO CHARSET utf8mb4, ALGORITHM=COPY')).toEqual(['explicit-blocking-ddl']);
    expect(hazards('ALTER TABLE t MODIFY c BIGINT, ALGORITHM=COPY')).toEqual(['explicit-blocking-ddl']);
  });

  it('ignores the words inside a comment or a string', () => {
    expect(rules("ALTER TABLE t ADD INDEX i (c) /* ALGORITHM=COPY */, LOCK=NONE")).toEqual([]);
    expect(rules("ALTER TABLE t COMMENT = 'LOCK=SHARED', LOCK=NONE")).toEqual([]);
  });
});

describe('refusals: the server rejects the statement as written', () => {
  const refusal = (sql: string, rule: string) => {
    const f = lintSql(sql, 'up', 0, { mysqlVersion: '8.0.35' }).filter((x) => x.rule === rule);
    expect(f).toHaveLength(1);
    expect(f[0].severity).toBe('error');
    expect(f[0].message).toMatch(/^MySQL refuses this statement as written/);
  };

  it('ADD FOREIGN KEY with checks on and ALGORITHM=INPLACE', () => {
    refusal('ALTER TABLE o ADD FOREIGN KEY (u) REFERENCES users (id), ALGORITHM=INPLACE', 'blocking-add-foreign-key');
  });
  it('DROP PRIMARY KEY alone with ALGORITHM=INSTANT', () => {
    refusal('ALTER TABLE t DROP PRIMARY KEY, ALGORITHM=INSTANT', 'blocking-drop-primary-key');
  });
  it('FULLTEXT with LOCK=NONE, on ALTER TABLE and CREATE INDEX', () => {
    refusal('ALTER TABLE t ADD FULLTEXT INDEX f (b), LOCK=NONE', 'blocking-fulltext-index');
    refusal('CREATE FULLTEXT INDEX f ON t (b) LOCK=NONE', 'blocking-fulltext-index');
  });
  it('AUTO_INCREMENT column with ALGORITHM=INSTANT', () => {
    refusal('ALTER TABLE t ADD COLUMN id2 INT AUTO_INCREMENT UNIQUE, ALGORITHM=INSTANT', 'blocking-auto-increment-column');
  });
  it('INPLACE does not make CONVERT, FULLTEXT or AUTO_INCREMENT refuse (they run in place, blocking)', () => {
    const f = lintSql('ALTER TABLE t CONVERT TO CHARSET utf8mb4, ALGORITHM=INPLACE', 'up', 0);
    expect(f.find((x) => x.rule === 'blocking-convert-charset')?.message).not.toMatch(/refuses/);
  });
});

describe('table-rebuild with an explicit algorithm', () => {
  it('ADD COLUMN and DROP COLUMN rebuild under ALGORITHM=INPLACE on any version', () => {
    expect(hazards('ALTER TABLE t ADD COLUMN c INT, ALGORITHM=INPLACE', '8.0.35')).toEqual(['table-rebuild']);
    expect(hazards('ALTER TABLE t DROP COLUMN c, ALGORITHM=INPLACE', '8.4.0')).toEqual(['table-rebuild']);
    expect(hazards('ALTER TABLE t ADD COLUMN c INT, ALGORITHM=INSTANT', '8.4.0')).toEqual([]);
  });

  it('does not read a column named first or after as a position', () => {
    expect(hazards('ALTER TABLE t ADD COLUMN first INT', '8.0.28')).toEqual([]);
    expect(hazards('ALTER TABLE t ADD COLUMN after VARCHAR(10)', '8.0.28')).toEqual([]);
    expect(hazards('ALTER TABLE t ADD COLUMN c INT FIRST', '8.0.28')).toEqual(['table-rebuild']);
    expect(hazards('ALTER TABLE t ADD COLUMN first INT AFTER b', '8.0.28')).toEqual(['table-rebuild']);
  });
});

describe('no-algorithm-lock with DEFAULT', () => {
  it('treats ALGORITHM=DEFAULT and LOCK=DEFAULT as not naming one', () => {
    expect(rules('ALTER TABLE t ADD INDEX i (c), ALGORITHM=DEFAULT')).toEqual(['no-algorithm-lock']);
    expect(rules('CREATE INDEX i ON t (c) LOCK=DEFAULT')).toEqual(['no-algorithm-lock']);
  });
});

describe('foreign_key_checks scope', () => {
  const add = 'ALTER TABLE o ADD FOREIGN KEY (u) REFERENCES users (id)';
  const fires = (set: string) => rules(`${set};\n${add};`).includes('blocking-add-foreign-key');

  it('only a session assignment turns the checks off for the migration', () => {
    expect(fires('SET foreign_key_checks = 0')).toBe(false);
    expect(fires('SET SESSION foreign_key_checks = OFF')).toBe(false);
    expect(fires('SET @@session.foreign_key_checks = 0')).toBe(false);
    expect(fires('SET @@foreign_key_checks = 0')).toBe(false);
    expect(fires('SET GLOBAL foreign_key_checks = 0')).toBe(true);
    expect(fires('SET @@global.foreign_key_checks = 0')).toBe(true);
    expect(fires('SET PERSIST foreign_key_checks = 0')).toBe(true);
  });

  it('applies a scope keyword to the later assignments that name none', () => {
    expect(fires('SET GLOBAL max_connections = 500, foreign_key_checks = 0')).toBe(true);
    expect(fires('SET GLOBAL max_connections = 500, SESSION foreign_key_checks = 0')).toBe(false);
    expect(fires('SET unique_checks = 0, foreign_key_checks = 0')).toBe(false);
  });
});

describe('adversarial: rule text that MySQL does not run', () => {
  const fixtures: Array<[string, string]> = [
    ['blocking-drop-primary-key', 'ALTER TABLE t DROP PRIMARY KEY'],
    ['blocking-add-foreign-key', 'ALTER TABLE o ADD FOREIGN KEY (u) REFERENCES users (id)'],
    ['blocking-convert-charset', 'ALTER TABLE t CONVERT TO CHARACTER SET utf8mb4'],
    ['blocking-fulltext-index', 'ALTER TABLE t ADD FULLTEXT INDEX f (b)'],
    ['blocking-auto-increment-column', 'ALTER TABLE t ADD COLUMN id2 INT AUTO_INCREMENT UNIQUE'],
    ['column-definition-change', 'ALTER TABLE t MODIFY c BIGINT'],
    ['explicit-blocking-ddl', 'ALTER TABLE t ADD INDEX i (c), ALGORITHM=COPY'],
    ['mysql-unsupported-if-exists', 'ALTER TABLE t DROP COLUMN IF EXISTS c'],
  ];

  it.each(fixtures)('%s fires on the statement itself', (rule, sql) => {
    expect(rules(sql)).toContain(rule);
  });

  it.each(fixtures)('%s is silent inside a line comment', (rule, sql) => {
    expect(rules(`-- ${sql}\nSELECT 1`)).not.toContain(rule);
  });

  it.each(fixtures)('%s is silent inside a block comment', (rule, sql) => {
    expect(rules(`/* ${sql} */ SELECT 1`)).not.toContain(rule);
  });

  it.each(fixtures)('%s is silent inside a string', (rule, sql) => {
    expect(rules(`INSERT INTO notes (body) VALUES ('${sql}')`)).not.toContain(rule);
  });

  it('non-atomic-ddl is silent when the second statement is only in a comment', () => {
    expect(rules('CREATE TABLE a (id INT);\n-- CREATE TABLE b (id INT);')).not.toContain('non-atomic-ddl');
    expect(rules('CREATE TABLE a (id INT);\n/* CREATE TABLE b (id INT);')).not.toContain('non-atomic-ddl');
  });
});

describe('lintMigration: missing sections and BOM', () => {
  it('reports a file with no UP marker as an error and no DOWN marker as a warning', () => {
    const f = lintMigration('ALTER TABLE t DROP PRIMARY KEY;');
    expect(f.map((x) => [x.rule, x.severity, x.line])).toEqual([
      ['missing-up-section', 'error', 1],
      ['missing-down-section', 'warning', 1],
    ]);
  });

  it('reports only the missing DOWN when UP is present', () => {
    const f = lintMigration('-- UP\nCREATE TABLE a (id INT);');
    expect(f.map((x) => x.rule)).toEqual(['missing-down-section']);
  });

  it('warns about a section that has only comments or nothing, on its marker line', () => {
    const f = lintMigration('-- header\n-- UP\n-- Write the SQL here.\n\n-- DOWN\n');
    expect(f.map((x) => [x.rule, x.severity, x.section, x.line])).toEqual([
      ['empty-section', 'warning', 'up', 2],
      ['empty-section', 'warning', 'down', 5],
    ]);
    expect(f[0].message).toContain('`migra up` refuses to run it');
    expect(lintMigration('-- UP\n-- todo\n-- DOWN\nSELECT 1;', { ignore: ['empty-section'] })).toEqual([]);
  });

  it('honours --ignore for the section rules', () => {
    expect(lintMigration('SELECT 1;', { ignore: ['missing-up-section', 'missing-down-section'] })).toEqual([]);
  });

  it('lints a file that starts with a BOM', () => {
    const f = lintMigration('﻿-- UP\nALTER TABLE t DROP PRIMARY KEY;\n-- DOWN\nSELECT 1;', { mysqlVersion: '8.0.35' });
    expect(f.map((x) => [x.rule, x.line])).toEqual([
      ['blocking-drop-primary-key', 2],
      ['no-algorithm-lock', 2],
    ]);
  });
});

describe('lintMigration: marker lines with extra text', () => {
  it('reports a DOWN marker with a note as an error on its line', () => {
    const f = lintMigration('-- UP\nCREATE TABLE a (id INT);\n-- DOWN: remove it\nDROP TABLE a;');
    const hit = f.filter((x) => x.rule === 'ambiguous-section-marker');
    expect(hit.map((x) => [x.severity, x.section, x.line])).toEqual([['error', 'down', 3]]);
  });

  it('honours --ignore for the marker rule', () => {
    const f = lintMigration('-- UP\nCREATE TABLE a (id INT);\n-- DOWN: remove it\nDROP TABLE a;', {
      ignore: ['ambiguous-section-marker'],
    });
    expect(f.map((x) => x.rule)).not.toContain('ambiguous-section-marker');
  });
});

describe('explicit-blocking-ddl message', () => {
  const msg = (sql: string) =>
    lintSql(sql, 'up', 0).find((f) => f.rule === 'explicit-blocking-ddl')?.message ?? '';

  it('mentions the row copy only for ALGORITHM=COPY', () => {
    expect(msg('ALTER TABLE t ADD INDEX i (c), ALGORITHM=COPY')).toContain('row by row');
    expect(msg('ALTER TABLE t ADD INDEX i (c), LOCK=SHARED')).not.toContain('row by row');
    expect(msg('CREATE INDEX i ON t (c) LOCK=SHARED')).not.toContain('row by row');
  });

  it('says LOCK=EXCLUSIVE blocks reads too', () => {
    expect(msg('ALTER TABLE t ADD INDEX i (c), LOCK=EXCLUSIVE')).toContain('blocks reads too');
    expect(msg('ALTER TABLE t ADD INDEX i (c), LOCK=SHARED')).not.toContain('reads');
  });
});
