import { describe, it, expect } from 'vitest';
import { parseMigration, generateMigrationName } from '../src/core/parser.js';

describe('parseMigration', () => {
  it('parses UP and DOWN sections', () => {
    const content = `-- UP
CREATE TABLE users (id SERIAL PRIMARY KEY);

-- DOWN
DROP TABLE users;`;

    const result = parseMigration(content);
    expect(result.up).toBe('CREATE TABLE users (id SERIAL PRIMARY KEY);');
    expect(result.down).toBe('DROP TABLE users;');
  });

  it('handles multi-line SQL', () => {
    const content = `-- UP
CREATE TABLE users (
  id SERIAL PRIMARY KEY,
  name VARCHAR(255)
);

-- DOWN
DROP TABLE users;`;

    const result = parseMigration(content);
    expect(result.up).toContain('id SERIAL PRIMARY KEY');
    expect(result.up).toContain('name VARCHAR(255)');
  });

  it('returns empty strings for missing sections', () => {
    const result = parseMigration('-- just a comment');
    expect(result.up).toBe('');
    expect(result.down).toBe('');
  });

  it('handles case-insensitive markers', () => {
    const content = `-- up
SELECT 1;
-- down
SELECT 2;`;

    const result = parseMigration(content);
    expect(result.up).toBe('SELECT 1;');
    expect(result.down).toBe('SELECT 2;');
  });
});

describe('generateMigrationName', () => {
  it('generates a timestamped filename', () => {
    const name = generateMigrationName('create users table');
    expect(name).toMatch(/^\d{14}_create_users_table\.sql$/);
  });

  it('slugifies special characters', () => {
    const name = generateMigrationName('add email-index to users!');
    expect(name).toMatch(/^\d{14}_add_email_index_to_users\.sql$/);
  });

  it('handles empty description', () => {
    const name = generateMigrationName('');
    expect(name).toMatch(/^\d{14}_\.sql$/);
  });
});

describe('parseMigration section markers', () => {
  it('does not end the UP section at a comment that starts with "down"', () => {
    const content = `-- UP
CREATE TABLE a (id INT);
-- Downstream services read this table
CREATE TABLE b (id INT);

-- DOWN
DROP TABLE b;
DROP TABLE a;`;
    const result = parseMigration(content);
    expect(result.up).toContain('CREATE TABLE b');
    expect(result.down).toBe('DROP TABLE b;\nDROP TABLE a;');
  });

  it('returns the file line where each section starts', () => {
    const content = `-- UP

CREATE TABLE a (id INT);

-- DOWN
DROP TABLE a;`;
    const result = parseMigration(content);
    expect(result.upLine).toBe(3);
    expect(result.downLine).toBe(6);
  });
});

describe('parseMigration marker edge cases', () => {
  it('accepts CRLF line endings', () => {
    const result = parseMigration('-- UP\r\nSELECT 1;\r\n-- DOWN\r\nSELECT 2;\r\n');
    expect(result.up).toBe('SELECT 1;');
    expect(result.down).toBe('SELECT 2;');
    expect(result.upLine).toBe(2);
    expect(result.downLine).toBe(4);
  });

  it('reports line 0 for a missing section', () => {
    const result = parseMigration('-- UP\nSELECT 1;');
    expect(result.down).toBe('');
    expect(result.downLine).toBe(0);
  });
});

describe('parseMigration: byte order mark', () => {
  it('reads a file that starts with a UTF-8 BOM, with the same line numbers', () => {
    const content = '﻿-- UP\nCREATE TABLE a (id INT);\n-- DOWN\nDROP TABLE a;';
    expect(parseMigration(content)).toEqual({
      up: 'CREATE TABLE a (id INT);',
      down: 'DROP TABLE a;',
      upLine: 2,
      downLine: 4,
      upMarkerLine: 1,
      downMarkerLine: 3,
      ambiguousMarkers: [],
    });
  });
});

describe('parseMigration: marker lines', () => {
  it('reports the marker lines, also when a section holds nothing', () => {
    const result = parseMigration('-- note\n-- UP\n\n-- DOWN\n');
    expect(result.upMarkerLine).toBe(2);
    expect(result.downMarkerLine).toBe(4);
    expect(result.up).toBe('');
    expect(result.upLine).toBe(0);
  });

  it('reports 0 for a marker that is missing', () => {
    const result = parseMigration('-- UP\nSELECT 1;');
    expect(result.upMarkerLine).toBe(1);
    expect(result.downMarkerLine).toBe(0);
  });
});

describe('parseMigration: marker lines with extra text', () => {
  it('reports a DOWN marker followed by punctuation and text', () => {
    const content = '-- UP\nCREATE INDEX i ON t (a);\n-- DOWN: remove the index\nDROP INDEX i ON t;';
    expect(parseMigration(content).ambiguousMarkers).toEqual([{ line: 3, marker: 'down' }]);
  });

  it('reports an UP marker followed by a parenthesis', () => {
    const content = '-- UP (create users)\nCREATE TABLE users (id INT);\n-- DOWN\nDROP TABLE users;';
    expect(parseMigration(content).ambiguousMarkers).toEqual([{ line: 1, marker: 'up' }]);
  });

  it('reports a worded DOWN line when the file has no real DOWN marker', () => {
    const content = '-- UP\nCREATE TABLE a (id INT);\n-- Down the table goes\nDROP TABLE a;';
    expect(parseMigration(content).ambiguousMarkers).toEqual([{ line: 3, marker: 'down' }]);
  });

  it('does not report a worded comment when the real marker is present', () => {
    const content = '-- UP\n-- Down the line we may split this\nCREATE TABLE a (id INT);\n-- DOWN\nDROP TABLE a;';
    const parsed = parseMigration(content);
    expect(parsed.ambiguousMarkers).toEqual([]);
    expect(parsed.up).toBe('-- Down the line we may split this\nCREATE TABLE a (id INT);');
  });

  it('does not report a word that only starts with down', () => {
    const content = '-- UP\n-- Downstream jobs read this\nCREATE TABLE a (id INT);';
    expect(parseMigration(content).ambiguousMarkers).toEqual([]);
  });

  it('reports the right line with CRLF endings', () => {
    const content = '-- UP\r\nCREATE TABLE a (id INT);\r\n-- DOWN - rollback\r\nDROP TABLE a;';
    expect(parseMigration(content).ambiguousMarkers).toEqual([{ line: 3, marker: 'down' }]);
  });

  it.each([
    ['three dashes', '--- DOWN'],
    ['three dashes, no space', '---DOWN'],
    ['a banner', '-- ---- DOWN ----'],
    ['a no-break space', '-- DOWN'],
    ['code before the marker', 'SELECT 1; -- DOWN'],
  ])('reports a DOWN spelled with %s', (_name, spelled) => {
    const content = `-- UP\nCREATE TABLE a (id INT);\n${spelled}\nDROP INDEX i ON t;`;
    expect(parseMigration(content).ambiguousMarkers).toEqual([{ line: 3, marker: 'down' }]);
  });

  it('reports a second bare DOWN marker', () => {
    const content = '-- UP\nCREATE TABLE a (id INT);\n-- DOWN\nDROP TABLE a;\n-- DOWN\nSELECT 1;';
    expect(parseMigration(content).ambiguousMarkers).toEqual([{ line: 5, marker: 'down' }]);
  });

  it('does not report a compound word such as Up-to-date', () => {
    const content = '-- UP\n-- Up-to-date copy of the table\nCREATE TABLE a (id INT);\n-- DOWN\nDROP TABLE a;';
    expect(parseMigration(content).ambiguousMarkers).toEqual([]);
  });

  it('does not report a worded comment after code when the real marker is present', () => {
    const content = '-- UP\nCREATE TABLE a (id INT); -- down the line, split it\n-- DOWN\nDROP TABLE a;';
    expect(parseMigration(content).ambiguousMarkers).toEqual([]);
  });

  it('ignores a header above the first real marker', () => {
    const content = '-- UP: create users table\n-- UP\nCREATE TABLE users (id INT);\n-- DOWN\nDROP TABLE users;';
    expect(parseMigration(content).ambiguousMarkers).toEqual([]);
  });

  it('reports a marker-like line inside a block comment (the check is textual)', () => {
    const content = '-- UP\n/*\n-- DOWN: old note\n*/\nCREATE TABLE a (id INT);\n-- DOWN\nDROP TABLE a;';
    expect(parseMigration(content).ambiguousMarkers).toEqual([{ line: 3, marker: 'down' }]);
  });
});

describe('parseMigration: DOWN written before UP', () => {
  it('ends the DOWN section where UP starts', () => {
    const parsed = parseMigration('-- DOWN\nDROP TABLE a;\n-- UP\nCREATE TABLE a (id INT);');
    expect(parsed.down).toBe('DROP TABLE a;');
    expect(parsed.up).toBe('CREATE TABLE a (id INT);');
    expect(parsed.upLine).toBe(4);
    expect(parsed.downLine).toBe(2);
  });
});
