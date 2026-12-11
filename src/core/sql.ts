/**
 * A small SQL lexer: masks comments and quoted text, and splits a script
 * into statements with the line each one starts on.
 *
 * It is not a parser. It knows enough about comments and quoting to stop
 * keyword checks from matching text inside a comment or a string literal,
 * and to split on the semicolons that really end a statement.
 *
 * Supported per dialect:
 * - all: `--` line comments, block comments, '...', "..." and `...` quoting
 *   (a doubled quote character escapes itself)
 * - mysql: `#` line comments, `--` only when followed by whitespace, backslash
 *   escapes in '...' and "...", and executable comments (the body of a
 *   `/*! ... *\/` comment, and of a MariaDB `/*M! ... *\/` one, is kept as
 *   code, because the server runs it)
 * - postgres: nested block comments, E'...' backslash escapes, dollar quoting
 *   ($$...$$ and $tag$...$tag$). A dollar-quoted body is NOT masked: it is
 *   kept as code (a DO block runs it); only its semicolons do not split.
 *
 * Not supported: the mysql client's `DELIMITER` command. A script that uses
 * it to define procedures or triggers is split on the inner semicolons.
 */

export type SqlDialect = 'mysql' | 'postgres' | 'sqlite' | 'generic';

export interface SqlStatement {
  /** The statement's original text, trimmed, without the closing semicolon. */
  text: string;
  /**
   * The same text with comments blanked to spaces and the content of quoted
   * strings and identifiers replaced by `_`. Same length as `text`, so
   * offsets line up. Keyword checks run on this.
   */
  code: string;
  /** 1-based line, within the input, where the statement starts. */
  line: number;
  /**
   * True on the last statement when the input ends inside a quoted string or
   * a block comment. Its `code` then hides everything after the opening
   * quote, so a caller that must not miss a keyword should also check `text`.
   */
  open?: boolean;
}

interface DialectRules {
  hashComments: boolean;
  dashNeedsSpace: boolean;
  backslashEscapes: boolean;
  executableComments: boolean;
  nestedBlockComments: boolean;
  dollarQuotes: boolean;
  escapeStringPrefix: boolean;
}

const RULES: Record<SqlDialect, DialectRules> = {
  mysql: {
    hashComments: true,
    dashNeedsSpace: true,
    backslashEscapes: true,
    executableComments: true,
    nestedBlockComments: false,
    dollarQuotes: false,
    escapeStringPrefix: false,
  },
  postgres: {
    hashComments: false,
    dashNeedsSpace: false,
    backslashEscapes: false,
    executableComments: false,
    nestedBlockComments: true,
    dollarQuotes: true,
    escapeStringPrefix: true,
  },
  sqlite: {
    hashComments: false,
    dashNeedsSpace: false,
    backslashEscapes: false,
    executableComments: false,
    nestedBlockComments: false,
    dollarQuotes: false,
    escapeStringPrefix: false,
  },
  // Unknown client: `#` stays code (a false alarm is safer than hiding a
  // statement), backslash escapes on (the more common case in migrations).
  generic: {
    hashComments: false,
    dashNeedsSpace: false,
    backslashEscapes: true,
    executableComments: false,
    nestedBlockComments: false,
    dollarQuotes: false,
    escapeStringPrefix: false,
  },
};

/** Map a Knex client name (as used in migra.json) to a dialect. */
export function dialectForClient(client: unknown): SqlDialect {
  const name = typeof client === 'string' ? client.toLowerCase() : '';
  if (name === 'mysql' || name === 'mysql2') return 'mysql';
  if (['pg', 'pg-native', 'postgres', 'postgresql', 'cockroachdb', 'redshift'].includes(name)) {
    return 'postgres';
  }
  if (name === 'better-sqlite3' || name === 'sqlite3' || name === 'sqlite') return 'sqlite';
  return 'generic';
}

const IDENT_CHAR = /[A-Za-z0-9_$]/;
const DOLLAR_TAG = /\$([A-Za-z_][A-Za-z0-9_]*)?\$/y;

interface Scan {
  masked: string;
  /** Offsets of semicolons that end a statement. */
  ends: number[];
  /** The input ended inside a quoted string or a block comment. */
  open: boolean;
  // Offsets where an executable comment's opening marker starts, and offsets
  // just after the marker that closes one.
  execOpens: number[];
  execCloses: number[];
}

export interface ScanOptions {
  /**
   * Override the dialect's backslash-escape rule. MySQL turns escapes off
   * with the NO_BACKSLASH_ESCAPES SQL mode, which a file cannot show.
   */
  backslashEscapes?: boolean;
}

/** Whether the dialect reads a backslash in a string as an escape by default. */
export function usesBackslashEscapes(dialect: SqlDialect): boolean {
  return RULES[dialect].backslashEscapes;
}

function scan(sql: string, dialect: SqlDialect, opts: ScanOptions = {}): Scan {
  const base = RULES[dialect];
  const r =
    opts.backslashEscapes === undefined
      ? base
      : { ...base, backslashEscapes: opts.backslashEscapes };
  const out: string[] = [];
  const ends: number[] = [];
  const n = sql.length;
  let i = 0;
  // Depth of open executable comments (`/*!`): their body is code, and the
  // `*/` that closes one is blanked.
  let execDepth = 0;
  let open = false;
  const execOpens: number[] = [];
  const execCloses: number[] = [];

  const blank = (ch: string) => (ch === '\n' || ch === '\r' ? ch : ' ');
  const fill = (ch: string) => (ch === '\n' || ch === '\r' ? ch : '_');

  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];

    // Close of an executable comment.
    if (execDepth > 0 && ch === '*' && next === '/') {
      out.push('  ');
      execDepth--;
      i += 2;
      execCloses.push(i);
      continue;
    }

    // Line comments.
    const dash =
      ch === '-' &&
      next === '-' &&
      (!r.dashNeedsSpace || i + 2 >= n || /\s/.test(sql[i + 2]));
    if (dash || (ch === '#' && r.hashComments)) {
      while (i < n && sql[i] !== '\n') {
        out.push(blank(sql[i]));
        i++;
      }
      continue;
    }

    // Block comments.
    if (ch === '/' && next === '*') {
      const mariadb = sql[i + 2] === 'M' && sql[i + 3] === '!';
      if (r.executableComments && (sql[i + 2] === '!' || mariadb)) {
        // `/*!` or `/*M!` plus an optional 5 or 6 digit version: blank the
        // marker, keep the body as code.
        const markerEnd = i + (mariadb ? 4 : 3);
        let j = markerEnd;
        while (j < n && j < markerEnd + 6 && /[0-9]/.test(sql[j])) j++;
        for (let k = i; k < j; k++) out.push(' ');
        execOpens.push(i);
        execDepth++;
        i = j;
        continue;
      }
      let depth = 1;
      out.push('  ');
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === '*' && sql[i + 1] === '/') {
          depth--;
          out.push('  ');
          i += 2;
        } else if (r.nestedBlockComments && sql[i] === '/' && sql[i + 1] === '*') {
          depth++;
          out.push('  ');
          i += 2;
        } else {
          out.push(blank(sql[i]));
          i++;
        }
      }
      if (depth > 0) open = true;
      continue;
    }

    // Dollar quoting (PostgreSQL).
    if (r.dollarQuotes && ch === '$' && (i === 0 || !IDENT_CHAR.test(sql[i - 1]))) {
      DOLLAR_TAG.lastIndex = i;
      const m = DOLLAR_TAG.exec(sql);
      if (m) {
        const tag = m[0];
        const close = sql.indexOf(tag, i + tag.length);
        const end = close === -1 ? n : close + tag.length;
        // Body kept verbatim so keyword checks still see it; its semicolons
        // are not statement ends.
        out.push(sql.slice(i, end));
        i = end;
        continue;
      }
    }

    // Quoted strings and identifiers.
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      let escapes = quote !== '`' && r.backslashEscapes;
      if (
        r.escapeStringPrefix &&
        quote === "'" &&
        i > 0 &&
        (sql[i - 1] === 'E' || sql[i - 1] === 'e') &&
        (i < 2 || !IDENT_CHAR.test(sql[i - 2]))
      ) {
        escapes = true;
      }
      out.push(quote);
      i++;
      let closed = false;
      while (i < n) {
        const c = sql[i];
        if (escapes && c === '\\' && i + 1 < n) {
          out.push('_', fill(sql[i + 1]));
          i += 2;
          continue;
        }
        if (c === quote) {
          if (sql[i + 1] === quote) {
            out.push('__');
            i += 2;
            continue;
          }
          out.push(quote);
          i++;
          closed = true;
          break;
        }
        out.push(fill(c));
        i++;
      }
      if (!closed) open = true;
      continue;
    }

    if (ch === ';') ends.push(i);
    out.push(ch);
    i++;
  }

  return { masked: out.join(''), ends, open, execOpens, execCloses };
}

/** Blank comments and quoted content, keeping length and line breaks. */
export function maskSql(sql: string, dialect: SqlDialect = 'generic'): string {
  return scan(sql, dialect).masked;
}

/** Split a script into statements, each with the line it starts on. */
export function splitStatements(
  sql: string,
  dialect: SqlDialect = 'generic',
  opts: ScanOptions = {}
): SqlStatement[] {
  return segments(sql, dialect, opts).parts.map((p) => p.stmt);
}

interface Segment {
  stmt: SqlStatement;
  /** Offsets of the trimmed statement in the input. */
  start: number;
  end: number;
}

function segments(
  sql: string,
  dialect: SqlDialect,
  opts: ScanOptions
): { masked: string; parts: Segment[] } {
  const { masked, ends, open, execOpens, execCloses } = scan(sql, dialect, opts);
  const parts: Segment[] = [];
  const bounds = [...ends, masked.length];
  let start = 0;
  // Incremental line count: newlines before offset `counted` are in `line`.
  let line = 1;
  let counted = 0;

  for (const end of bounds) {
    // The input ended inside a quote or block comment: that last segment is
    // trimmed on the raw text, so it is kept even when its code is all blank.
    const last = open && end === masked.length;
    const ref = last ? sql : masked;
    let s = start;
    let e = end;
    while (s < e && /\s/.test(ref[s])) s++;
    while (e > s && /\s/.test(ref[e - 1])) e--;
    if (e > s) {
      // The line is where the code starts, before a marker is added below.
      for (; counted < s; counted++) if (masked[counted] === '\n') line++;
      // The masked code blanks the `/*!NNNNN` and `*/` of an executable
      // comment: keep them when the comment starts or ends the statement.
      const opener = execOpens.find((o) => o >= start && o < s);
      if (opener !== undefined) s = opener;
      const closer = execCloses.filter((c) => c > e && c <= end).pop();
      if (closer !== undefined) e = closer;
      const stmt: SqlStatement = { text: sql.slice(s, e), code: masked.slice(s, e), line };
      if (last) stmt.open = true;
      parts.push({ stmt, start: s, end: e });
    }
    start = end + 1;
  }

  return { masked, parts };
}

// A statement that can hold a BEGIN ... END body: a MySQL or SQLite trigger,
// a MySQL procedure, function or event, a PostgreSQL BEGIN ATOMIC routine.
// The object type must follow CREATE and its modifiers, so a CREATE TABLE
// with a column named event or trigger is not one.
const COMPOUND_HEADER =
  /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:DEFINER\s*=\s*\S+\s+)?(?:(?:TEMP|TEMPORARY|CONSTRAINT|AGGREGATE)\s+)?(?:TRIGGER|PROCEDURE|FUNCTION|EVENT)\b/i;
// END IF, END LOOP, END WHILE and END REPEAT close blocks that are not
// counted; END CASE closes a CASE statement, a bare END a CASE expression.
const BLOCK_WORD = /\b(?:END(?:\s+(IF|LOOP|WHILE|REPEAT|CASE)\b)?|BEGIN|CASE)\b(?!\$)/gi;
// A word after `@` or `$`, or after a name and a dot (NEW.end, @begin), is a
// name, not a block word. A number before the dot (`THEN 1. END`) is not a name.
const NAME_PREFIX = /(?:[@$]|([A-Za-z0-9_$`"\]]+)\s*\.)\s*$/;

function isName(code: string, at: number): boolean {
  const m = NAME_PREFIX.exec(code.slice(Math.max(0, at - 128), at));
  return m !== null && !(m[1] !== undefined && /^[0-9]+$/.test(m[1]));
}

// A PostgreSQL dollar-quoted body. Its semicolons never end a statement, so
// its words and parentheses (unmasked comments and strings) are not counted.
const DOLLAR_BODY = /(?<![A-Za-z0-9_$])\$([A-Za-z_][A-Za-z0-9_]*)?\$[\s\S]*?(?:\$\1\$|$)/g;

/**
 * Open blocks and parentheses in masked code: BEGIN and CASE openings minus
 * the ENDs that close them, and `(` minus `)`.
 */
function openDepth(code: string, dollarQuotes: boolean): { blocks: number; parens: number } {
  const body = dollarQuotes ? code.replace(DOLLAR_BODY, ' ') : code;
  let blocks = 0;
  for (const m of body.matchAll(BLOCK_WORD)) {
    if (isName(body, m.index)) continue;
    if (m[0].slice(0, 3).toUpperCase() !== 'END') blocks++;
    else if (!m[1] || m[1].toUpperCase() === 'CASE') blocks--;
  }
  let parens = 0;
  for (const c of body) {
    if (c === '(') parens++;
    else if (c === ')') parens--;
  }
  return { blocks, parens };
}

/**
 * The statements to send to the server one at a time, in order: the
 * statements of `splitStatements`, without those that are only comments,
 * and with a trigger or routine body kept whole. Its inner semicolons do not
 * end the statement until the END that closes its BEGIN. A semicolon inside
 * parentheses (a PostgreSQL multi-action rule) does not end one either.
 */
export function executableStatements(
  sql: string,
  dialect: SqlDialect = 'generic'
): SqlStatement[] {
  const { masked, parts } = segments(sql, dialect, {});
  const { dollarQuotes } = RULES[dialect];
  const out: SqlStatement[] = [];
  let i = 0;
  while (i < parts.length) {
    const first = parts[i++];
    let last = first;
    const compound = COMPOUND_HEADER.test(squash(first.stmt.code));
    let { blocks, parens } = openDepth(first.stmt.code, dollarQuotes);
    while (((compound && blocks > 0) || parens > 0) && i < parts.length) {
      last = parts[i++];
      const more = openDepth(last.stmt.code, dollarQuotes);
      blocks += more.blocks;
      parens += more.parens;
    }
    const stmt: SqlStatement =
      last === first
        ? first.stmt
        : {
            text: sql.slice(first.start, last.end),
            code: masked.slice(first.start, last.end),
            line: first.stmt.line,
          };
    if (last.stmt.open) stmt.open = true;
    if (squash(stmt.code) !== '' || stmt.open) out.push(stmt);
  }
  return out;
}

/**
 * Split on commas that are not inside parentheses. Used for the clause list
 * of an ALTER TABLE statement. Expects masked code (no quotes or comments).
 */
export function splitTopLevel(code: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (c === '(') depth++;
    else if (c === ')') depth = Math.max(0, depth - 1);
    else if (c === ',' && depth === 0) {
      parts.push(code.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(code.slice(start));
  return parts.map((p) => p.trim()).filter((p) => p.length > 0);
}

/** Collapse runs of whitespace so multi-line statements match one-line patterns. */
export function squash(code: string): string {
  return code.replace(/\s+/g, ' ').trim();
}

/**
 * Parse an `ALTER TABLE` statement into its clause list. Returns null when
 * the statement is not an ALTER TABLE. Expects masked code.
 */
export function alterTableClauses(code: string): string[] | null {
  const flat = squash(code);
  const m = /^ALTER (?:ONLINE |IGNORE )?TABLE (?:IF EXISTS )?(?:ONLY )?\S+\s*/i.exec(flat);
  if (!m) return null;
  return splitTopLevel(flat.slice(m[0].length));
}
