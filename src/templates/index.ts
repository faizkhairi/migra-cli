import type { TemplateType } from '../types.js';
import type { SqlDialect } from '../core/sql.js';

/**
 * Migration templates, written for the configured database. `generic` (an
 * unknown client) gets the PostgreSQL text. A template a database cannot run
 * at all returns an Error with the reason instead of SQL.
 */
const templates: Record<TemplateType, (dialect: SqlDialect) => string | Error> = {
  'create-table': (dialect) => {
    // SQLite makes only `INTEGER PRIMARY KEY` an alias of the rowid, which
    // numbers new rows; with any other type the id of a new row is NULL.
    // MySQL's SERIAL also adds a second, redundant UNIQUE index.
    const id =
      dialect === 'sqlite'
        ? 'id INTEGER PRIMARY KEY'
        : dialect === 'mysql'
          ? 'id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY'
          : 'id SERIAL PRIMARY KEY';
    const updated =
      dialect === 'mysql'
        ? 'updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP'
        : 'updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP';
    const created =
      dialect === 'mysql'
        ? 'created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP'
        : 'created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP';
    return `-- UP
CREATE TABLE table_name (
  ${id},
  name VARCHAR(255) NOT NULL,
  ${created},
  ${updated}
);

-- DOWN
DROP TABLE IF EXISTS table_name;
`;
  },

  'add-column': () => `-- UP
ALTER TABLE table_name
  ADD COLUMN column_name VARCHAR(255);

-- DOWN
ALTER TABLE table_name
  DROP COLUMN column_name;
`,

  // MySQL's DROP INDEX names the table and has no IF EXISTS.
  'add-index': (dialect) => `-- UP
CREATE INDEX idx_table_column ON table_name (column_name);

-- DOWN
${dialect === 'mysql' ? 'DROP INDEX idx_table_column ON table_name;' : 'DROP INDEX IF EXISTS idx_table_column;'}
`,

  'add-foreign-key': (dialect) => {
    if (dialect === 'sqlite') {
      return new Error(
        'SQLite cannot add a foreign key to an existing table: its ALTER TABLE has no ADD CONSTRAINT. ' +
          'Declare the key in CREATE TABLE (--template create-table), or rebuild the table with the key.'
      );
    }
    if (dialect === 'mysql') {
      // With foreign_key_checks on, MySQL adds a foreign key only with
      // ALGORITHM=COPY, which blocks writes (`migra lint` reports it).
      return `-- UP
-- With foreign_key_checks off, MySQL adds the key in place without blocking
-- writes, but it does not check the rows already in child_table. Check them
-- first; this must return 0:
--   SELECT COUNT(*) FROM child_table c
--   LEFT JOIN parent_table p ON p.id = c.parent_id
--   WHERE c.parent_id IS NOT NULL AND p.id IS NULL;
SET foreign_key_checks = 0;

ALTER TABLE child_table
  ADD CONSTRAINT fk_child_parent
  FOREIGN KEY (parent_id) REFERENCES parent_table (id)
  ON DELETE CASCADE;

SET foreign_key_checks = 1;

-- DOWN
ALTER TABLE child_table
  DROP FOREIGN KEY fk_child_parent;
`;
    }
    return `-- UP
ALTER TABLE child_table
  ADD CONSTRAINT fk_child_parent
  FOREIGN KEY (parent_id) REFERENCES parent_table (id)
  ON DELETE CASCADE;

-- DOWN
ALTER TABLE child_table
  DROP CONSTRAINT fk_child_parent;
`;
  },

  blank: () => `-- UP
-- Write the SQL for this migration here. End each statement with a semicolon.

-- DOWN
-- Write the SQL that undoes the UP section here.
`,
};

/** The template text for the database, or an Error when it cannot run there. */
export function getTemplate(type: TemplateType, dialect: SqlDialect = 'generic'): string | Error {
  return templates[type](dialect);
}

export const TEMPLATE_TYPES = Object.keys(templates) as TemplateType[];
