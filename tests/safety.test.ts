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
