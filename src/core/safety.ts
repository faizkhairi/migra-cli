/**
 * Detect destructive SQL operations that need user confirmation.
 *
 * Matching runs per statement on text with comments and quoted content
 * blanked (see sql.ts), so a DROP in a comment or a string does not count,
 * and a statement split over several lines still does. Each statement
 * yields at most one warning.
 */

import { alterTableClauses, splitStatements, squash, type SqlDialect } from './sql.js';

export interface SafetyWarning {
  label: string;
  line: number;
}

export interface SafetyOptions {
  /** Comment and quoting rules to apply. Default: 'generic'. */
  dialect?: SqlDialect;
  /**
   * Lines before `sql` in its file. Added to every reported line so it
   * points into the migration file rather than into the UP/DOWN section.
   */
  lineOffset?: number;
}

const NON_COLUMN_DROP = /^DROP (?:INDEX|KEY|PRIMARY|FOREIGN|CONSTRAINT|CHECK|PARTITION|DEFAULT)\b/i;

/** The single most severe destructive label for one statement, or null. */
export function destructiveLabel(code: string): string | null {
  const flat = squash(code);

  if (/\bDROP (?:TEMPORARY )?TABLE\b/i.test(flat)) return 'DROP TABLE';
  // TRUNCATE(x, d) is MySQL's numeric function and GRANT/REVOKE TRUNCATE is a
  // privilege; neither deletes rows. Anything else (TRUNCATE t, ALTER TABLE
  // ... TRUNCATE PARTITION, a TRUNCATE inside a PostgreSQL DO block) does.
  if (!/^(?:GRANT|REVOKE)\b/i.test(flat) && /\bTRUNCATE\b(?! ?\()/i.test(flat)) {
    return 'TRUNCATE';
  }
  if (/^DELETE\b/i.test(flat) || /\bDELETE FROM\b/i.test(flat)) return 'DELETE FROM';

  const clauses = alterTableClauses(code);
  if (clauses) {
    let dropColumn = false;
    let otherDrop = false;
    for (const clause of clauses) {
      if (!/^DROP\b/i.test(clause)) continue;
      if (NON_COLUMN_DROP.test(clause)) otherDrop = true;
      else dropColumn = true;
    }
    if (dropColumn) return 'DROP COLUMN';
    if (otherDrop) return 'ALTER TABLE DROP';
  }

  if (/\bDROP COLUMN\b/i.test(flat)) return 'DROP COLUMN';
  return null;
}

export function checkSafety(sql: string, opts: SafetyOptions = {}): SafetyWarning[] {
  const offset = opts.lineOffset ?? 0;
  const warnings: SafetyWarning[] = [];

  for (const stmt of splitStatements(sql, opts.dialect ?? 'generic')) {
    const label = destructiveLabel(stmt.code);
    if (label) warnings.push({ label, line: stmt.line + offset });
  }

  return warnings;
}
