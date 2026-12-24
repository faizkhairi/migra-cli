/**
 * Detect destructive SQL operations that need user confirmation.
 *
 * Matching runs per statement on text with comments and quoted content
 * blanked (see sql.ts), so a DROP in a comment or a string does not count,
 * and a statement split over several lines still does. Each statement
 * yields at most one warning.
 *
 * Three cases look past the blanking, because the server may run the text:
 * - a string literal in a statement that can execute it as SQL (PREPARE,
 *   SET, EXECUTE, DO, CREATE FUNCTION/PROCEDURE), e.g.
 *   `PREPARE s FROM 'DROP TABLE t'`, is checked as SQL itself;
 * - when the input ends inside an unclosed quote or comment (a lexer and
 *   server that disagree about escapes), the last statement's raw text is
 *   checked too;
 * - for dialects that read backslash escapes, a statement that only exists
 *   when escapes are off (MySQL's NO_BACKSLASH_ESCAPES) is checked as well.
 */

import {
  maskSql,
  splitStatements,
  splitTopLevel,
  squash,
  usesBackslashEscapes,
  type ScanOptions,
  type SqlDialect,
  type SqlStatement,
} from './sql.js';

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
// Wider than the lint rules' name grammar (sql.ts), because missing a prompt is
// worse here: [bracketed] and 'single-quoted' names, up to three dotted parts
// and PostgreSQL's `name *`. Quoted names need no space around them.
const NAME_PART = String.raw`(?:\x60[^\x60]*\x60|"[^"]*"|'[^']*'|\[(?:[^\]]|\]\])*\]|[\w$\u0080-\uFFFF]+)`;
const TABLE_NAME = String.raw`${NAME_PART}(?:\s*\.\s*${NAME_PART}){0,2}(?:\s*\*)?`;
const GAP = String.raw`(?:\s+|(?=[\x60"'\[]))`;
const ALTER_TABLE_HEAD = new RegExp(
  String.raw`\bALTER (?:(?:ONLINE|OFFLINE|IGNORE) )*TABLE${GAP}(?:IF EXISTS${GAP})?(?:ONLY${GAP})?${TABLE_NAME}\s*`,
  'gi'
);
// The pattern before the shared grammar: any non-space token as the name. It
// also covers names the grammar does not know ([users], 'users', a.b.c), so a
// statement either pattern reads as a DROP still asks for confirmation.
const ALTER_TABLE_HEAD_LOOSE = /\bALTER (?:(?:ONLINE|OFFLINE|IGNORE) )*TABLE (?:IF EXISTS )?(?:ONLY )?\S+ ?/gi;
const DYNAMIC_SQL =
  /^(?:PREPARE|SET|EXECUTE|EXEC|DO|CREATE (?:OR REPLACE )?(?:DEFINER ?= ?\S+ )?(?:FUNCTION|PROCEDURE))\b/i;

/** Label for the DROP clauses of every ALTER TABLE in the statement, or null. */
function alterDropLabel(flat: string): string | null {
  let dropColumn = false;
  let otherDrop = false;
  for (const m of [...flat.matchAll(ALTER_TABLE_HEAD), ...flat.matchAll(ALTER_TABLE_HEAD_LOOSE)]) {
    // MariaDB's lock wait (WAIT n, NOWAIT) sits between the name and the clauses.
    const rest = flat.slice((m.index ?? 0) + m[0].length).replace(/^(?:WAIT \d+|NOWAIT) ?/i, '');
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
  let prevEnd = -1;
  for (const m of code.matchAll(/(['"])[_\r\n]*\1/g)) {
    const at = m.index ?? 0;
    const raw = text.slice(at + 1, at + m[0].length - 1);
    // Unescaping only removes backslashes, so it can reveal a keyword but
    // never hide one: it is safe whichever escape rule the server uses.
    const value = raw.replace(/\\(.)/g, '$1').replace(/''/g, "'").replace(/""/g, '"');
    // Adjacent literals ('DROP ' 'TABLE t') are one string to the server.
    if (prevEnd >= 0 && /^\s*$/.test(code.slice(prevEnd, at))) out[out.length - 1] += value;
    else out.push(value);
    prevEnd = at + m[0].length;
  }
  return out;
}

function labelOf(sql: string, dialect: SqlDialect, scan: ScanOptions): string | null {
  for (const stmt of splitStatements(sql, dialect, scan)) {
    const label = destructiveLabel(stmt.code);
    if (label) return label;
  }
  return null;
}

function statementLabel(
  stmt: SqlStatement,
  dialect: SqlDialect,
  scan: ScanOptions
): string | null {
  const direct = destructiveLabel(stmt.code);
  if (direct) return direct;

  if (DYNAMIC_SQL.test(squash(stmt.code))) {
    for (const literal of stringLiterals(stmt.text, stmt.code)) {
      const label = labelOf(literal, dialect, scan);
      if (label) return label;
    }
  }

  // Unclosed quote or comment: everything after it is hidden in `code`.
  if (stmt.open) return destructiveLabel(stmt.text);
  return null;
}

const ESCAPES_OFF: ScanOptions = { backslashEscapes: false };

export function checkSafety(sql: string, opts: SafetyOptions = {}): SafetyWarning[] {
  const offset = opts.lineOffset ?? 0;
  const dialect = opts.dialect ?? 'generic';
  const warnings: SafetyWarning[] = [];
  for (const stmt of splitStatements(sql, dialect)) {
    const label = statementLabel(stmt, dialect, {});
    if (label) warnings.push({ label, line: stmt.line + offset });
  }
  if (!usesBackslashEscapes(dialect)) return warnings;

  // With NO_BACKSLASH_ESCAPES set, MySQL ends 'C:\' at its second quote, so
  // text the default reading takes as part of a string can be a statement
  // that runs. Read the SQL again with escapes off and check each statement
  // that starts inside a string or comment of the default reading. One that
  // starts in code was already checked; re-reading its data as code would
  // only raise false alarms. Its open-quote fallback is skipped too: under
  // this reading an unclosed quote is a syntax error, so nothing after it runs.
  const masked = maskSql(sql, dialect);
  const seen = new Set(warnings.map((w) => `${w.line}:${w.label}`));
  let cursor = 0;
  for (const stmt of splitStatements(sql, dialect, ESCAPES_OFF)) {
    const start = sql.indexOf(stmt.text, cursor);
    cursor = start + stmt.text.length;
    if (masked[start] === sql[start]) continue;
    const label = statementLabel({ ...stmt, open: false }, dialect, ESCAPES_OFF);
    if (!label) continue;
    const key = `${stmt.line + offset}:${label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    warnings.push({ label, line: stmt.line + offset });
  }
  return warnings.sort((a, b) => a.line - b.line);
}
