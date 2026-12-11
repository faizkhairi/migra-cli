/**
 * Detect destructive SQL operations that need user confirmation.
 *
 * Matching runs per statement on text with comments and quoted content
 * blanked (see sql.ts), so a DROP in a comment or a string does not count,
 * and a statement split over several lines still does. Each statement
 * yields at most one warning.
 *
 * Two cases look past the blanking, because the server may run the text:
 * - a string literal in a statement that can execute it as SQL (PREPARE,
 *   SET, EXECUTE, DO, CREATE FUNCTION/PROCEDURE), e.g.
 *   `PREPARE s FROM 'DROP TABLE t'`, is checked as SQL itself;
 * - when the input ends inside an unclosed quote or comment (a lexer and
 *   server that disagree about escapes), the last statement's raw text is
 *   checked too.
 */

import { splitStatements, splitTopLevel, squash, type SqlDialect } from './sql.js';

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
const ALTER_TABLE_HEAD = /\bALTER (?:ONLINE |IGNORE )?TABLE (?:IF EXISTS )?(?:ONLY )?\S+ ?/gi;
const DYNAMIC_SQL =
  /^(?:PREPARE|SET|EXECUTE|EXEC|DO|CREATE (?:OR REPLACE )?(?:DEFINER ?= ?\S+ )?(?:FUNCTION|PROCEDURE))\b/i;

/** Label for the DROP clauses of every ALTER TABLE in the statement, or null. */
function alterDropLabel(flat: string): string | null {
  let dropColumn = false;
  let otherDrop = false;
  for (const m of flat.matchAll(ALTER_TABLE_HEAD)) {
    const rest = flat.slice((m.index ?? 0) + m[0].length);
    const semi = rest.indexOf(';');
    for (const clause of splitTopLevel(semi === -1 ? rest : rest.slice(0, semi))) {
      if (!/^DROP\b/i.test(clause)) continue;
      if (NON_COLUMN_DROP.test(clause)) otherDrop = true;
      else dropColumn = true;
    }
  }
  if (dropColumn) return 'DROP COLUMN';
  if (otherDrop) return 'ALTER TABLE DROP';
  return null;
}

/** The single most severe destructive label for one statement, or null. */
export function destructiveLabel(code: string): string | null {
  const flat = squash(code);

  if (/\bDROP (?:DATABASE|SCHEMA)\b/i.test(flat)) return 'DROP DATABASE';
  if (/\bDROP (?:TEMPORARY )?TABLE\b/i.test(flat)) return 'DROP TABLE';
  // TRUNCATE(x, d) is MySQL's numeric function and GRANT/REVOKE TRUNCATE is a
  // privilege; neither deletes rows. Anything else (TRUNCATE t, ALTER TABLE
  // ... TRUNCATE PARTITION, a TRUNCATE inside a PostgreSQL DO block) does.
  if (
    !/^(?:GRANT|REVOKE|ALTER DEFAULT PRIVILEGES)\b/i.test(flat) &&
    /\bTRUNCATE\b(?! ?\()/i.test(flat)
  ) {
    return 'TRUNCATE';
  }
  if (
    /^DELETE\b/i.test(flat) ||
    /\bDELETE FROM\b/i.test(flat) ||
    (/^WITH\b/i.test(flat) && /\) ?DELETE\b/i.test(flat))
  ) {
    return 'DELETE FROM';
  }

  const alter = alterDropLabel(flat);
  if (alter) return alter;

  if (/\bDROP COLUMN\b/i.test(flat)) return 'DROP COLUMN';
  return null;
}

/** Raw contents of the quoted strings in a statement (quotes stripped, unescaped). */
function stringLiterals(text: string, code: string): string[] {
  const out: string[] = [];
  for (const m of code.matchAll(/(['"])[_\r\n]*\1/g)) {
    const start = (m.index ?? 0) + 1;
    const raw = text.slice(start, start + m[0].length - 2);
    out.push(raw.replace(/\\(.)/g, '$1').replace(/''/g, "'").replace(/""/g, '"'));
  }
  return out;
}

function labelOf(sql: string, dialect: SqlDialect): string | null {
  for (const stmt of splitStatements(sql, dialect)) {
    const label = destructiveLabel(stmt.code);
    if (label) return label;
  }
  return null;
}

function statementLabel(text: string, code: string, open: boolean, dialect: SqlDialect): string | null {
  const direct = destructiveLabel(code);
  if (direct) return direct;

  if (DYNAMIC_SQL.test(squash(code))) {
    for (const literal of stringLiterals(text, code)) {
      const label = labelOf(literal, dialect);
      if (label) return label;
    }
  }

  // Unclosed quote or comment: everything after it is hidden in `code`.
  if (open) return destructiveLabel(text);
  return null;
}

export function checkSafety(sql: string, opts: SafetyOptions = {}): SafetyWarning[] {
  const offset = opts.lineOffset ?? 0;
  const dialect = opts.dialect ?? 'generic';
  const warnings: SafetyWarning[] = [];

  for (const stmt of splitStatements(sql, dialect)) {
    const label = statementLabel(stmt.text, stmt.code, stmt.open === true, dialect);
    if (label) warnings.push({ label, line: stmt.line + offset });
  }

  return warnings;
}
