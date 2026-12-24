/**
 * `migra lint`: MySQL lock-hazard, data-safety and syntax rules for migration
 * files and plain .sql files (such as a Prisma `migration.sql`).
 *
 * The lock-hazard rules are taken from the MySQL 8.0 / 8.4 reference manual
 * ("Online DDL Operations", section 17.12.1 of the 8.0 manual, cited per rule
 * below; the ALTER TABLE, CREATE INDEX and DROP INDEX grammar; and
 * "Statements That Cause an Implicit Commit"). The linter reads SQL only; it
 * does not see the live schema, so rules that depend on it (did MODIFY really
 * change the type?) are warnings, not errors.
 *
 * Severity: `error` = the server refuses the statement, the statement blocks
 * writes to the table for its whole run, or it changes every row; `warning` =
 * the table is rebuilt, data is dropped, or the migration is not atomic;
 * `info` = advice.
 */

import { parseMigration } from './parser.js';
import {
  BEFORE_NAME,
  IDENTIFIER,
  QUALIFIED_NAME,
  alterTableClauses,
  executableStatements,
  lineCommentStarts,
  splitTopLevel,
  squash,
  type ScanOptions,
  type SqlStatement,
} from './sql.js';

export type Severity = 'error' | 'warning' | 'info';
/** `file` is a plain .sql file with no UP/DOWN sections. */
export type Section = 'up' | 'down' | 'file';

export interface LintFinding {
  rule: string;
  severity: Severity;
  section: Section;
  /** 1-based line in the file. */
  line: number;
  message: string;
  /** How to fix it: the rule's fix hint. */
  hint: string;
}

export interface LintOptions {
  /** Target server version, `x.y` or `x.y.z`. Default `8.0.0`. */
  mysqlVersion?: string;
  /** Rule ids to drop from the result. */
  ignore?: string[];
  /** Report `destructive` as an error instead of a warning. */
  strict?: boolean;
}

/**
 * Scanner settings per kind of file. A plain .sql file is run by the mysql
 * client or a tool like it, which honours DELIMITER. `migra up` sends a
 * migration's statements to the server as they are, so a migra migration is
 * split the way `migra up` splits it.
 */
const scanFor = (section: Section): ScanOptions => (section === 'file' ? { delimiterCommand: true } : {});

export const DEFAULT_MYSQL_VERSION = '8.0.0';

// Citations: "8.0 manual" is the MySQL 8.0 Reference Manual. Online DDL
// rows are from section 17.12.1 "Online DDL Operations"; the LOCK levels from
// 17.12.2 "Online DDL Performance and Concurrency".
export const RULES: Record<string, { severity: Severity; summary: string; hint: string }> = {
  // 8.0 manual 15.1.9 "ALTER TABLE Statement": the alter_option grammar has no
  // IF [NOT] EXISTS for ADD/DROP COLUMN, INDEX or KEY; nor do the CREATE INDEX
  // and DROP INDEX grammars.
  'mysql-unsupported-if-exists': {
    severity: 'error',
    summary: 'IF [NOT] EXISTS on a column or index clause is MariaDB syntax; MySQL rejects it',
    hint: 'Remove the IF [NOT] EXISTS clause. To make the change safe to re-run, check information_schema first (in a stored procedure or in your deploy script).',
  },
  'missing-up-section': {
    severity: 'error',
    summary: 'No `-- UP` section: `migra up` refuses the file',
    hint: 'Add a line that is only `-- UP` above the forward SQL.',
  },
  'ambiguous-section-marker': {
    severity: 'error',
    summary: 'A line such as `-- DOWN: note` or `--- DOWN` looks like a marker but is not one: `migra up` refuses the file (`migra down` only when the line is in DOWN)',
    hint: 'Put the marker alone on its line (`-- DOWN`) and any note on a comment line of its own.',
  },
  // 17.12.2: LOCK=SHARED "blocks DML", LOCK=EXCLUSIVE "Blocks concurrent
  // queries and DML". ALGORITHM=COPY copies the table row by row.
  'explicit-blocking-ddl': {
    severity: 'error',
    summary: 'ALGORITHM=COPY, LOCK=SHARED or LOCK=EXCLUSIVE asks MySQL to block writes for the whole statement',
    hint: 'Use ALGORITHM=INPLACE, LOCK=NONE or ALGORITHM=INSTANT where the operation allows it; keep the blocking clause only for a table small enough to lock.',
  },
  // 17.12.1 Table 17.17 "Dropping a primary key": In Place No, Concurrent DML
  // No. "Only ALGORITHM=COPY supports dropping a primary key without adding a
  // new one in the same ALTER TABLE statement."
  'blocking-drop-primary-key': {
    severity: 'error',
    summary: 'DROP PRIMARY KEY without ADD PRIMARY KEY needs ALGORITHM=COPY (blocks writes)',
    hint: 'Drop and add the primary key in the same ALTER TABLE statement (runs in place with concurrent DML).',
  },
  // 17.12.1 Table 17.20 "Adding a foreign key constraint": "The INPLACE
  // algorithm is supported when foreign_key_checks is disabled. Otherwise,
  // only the COPY algorithm is supported."
  'blocking-add-foreign-key': {
    severity: 'error',
    summary: 'ADD FOREIGN KEY with foreign_key_checks on needs ALGORITHM=COPY (blocks writes)',
    hint: 'Run SET foreign_key_checks = 0 before the ALTER TABLE (and back to 1 after it) once the existing rows are known to be consistent.',
  },
  // 17.12.1 Table 17.21 "Converting a character set": Rebuilds Table Yes*,
  // Permits Concurrent DML No.
  'blocking-convert-charset': {
    severity: 'error',
    summary: 'CONVERT TO CHARACTER SET rebuilds the table and blocks writes',
    hint: 'Convert in a maintenance window, or with an online schema change tool (a shadow table copied in the background).',
  },
  // 17.12.1 Table 17.16 "Adding a FULLTEXT index": Permits Concurrent DML No.
  // "Adding the first FULLTEXT index rebuilds the table if there is no
  // user-defined FTS_DOC_ID column."
  'blocking-fulltext-index': {
    severity: 'error',
    summary: 'Adding a FULLTEXT index blocks writes (the first one also rebuilds the table)',
    hint: 'Add it in a maintenance window, or with an online schema change tool.',
  },
  // 17.12.1 Table 17.16 "Adding a SPATIAL index": In Place Yes, Permits
  // Concurrent DML No (the manual's example uses LOCK=SHARED).
  'blocking-spatial-index': {
    severity: 'error',
    summary: 'Adding a SPATIAL index blocks writes for the whole statement',
    hint: 'Add it in a maintenance window, or with an online schema change tool.',
  },
  // 17.12.1 Table 17.18 "Adding a column", for an auto-increment column:
  // "Concurrent DML is not permitted ... At a minimum, ALGORITHM=INPLACE,
  // LOCK=SHARED is required."
  'blocking-auto-increment-column': {
    severity: 'error',
    summary: 'Adding an AUTO_INCREMENT column blocks writes and reorganizes the table',
    hint: 'Add it in a maintenance window, or with an online schema change tool.',
  },
  // 17.12.1 Table 17.19 "Adding a STORED column": Instant No, In Place No,
  // Permits Concurrent DML No ("ADD COLUMN is not an in-place operation for
  // stored columns ... because the expression must be evaluated by the server").
  'blocking-stored-generated-column': {
    severity: 'error',
    summary: 'Adding a STORED generated column copies the table (ALGORITHM=COPY) and blocks writes',
    hint: 'Add it as a VIRTUAL column (instant, Table 17.19), with an index on it if you need one, or run the change in a maintenance window.',
  },
  // 17.12.1 Table 17.23: PARTITION BY and REMOVE PARTITIONING are In Place No,
  // Permits DML No; COALESCE, REORGANIZE and REBUILD PARTITION are In Place
  // Yes*, Permits DML No; OPTIMIZE PARTITION is Permits DML No ("Rebuilds the
  // entire table"; ALGORITHM and LOCK are ignored).
  'blocking-partition-change': {
    severity: 'error',
    summary: 'Repartitioning (PARTITION BY, REMOVE PARTITIONING) or COALESCE/REORGANIZE/REBUILD/OPTIMIZE PARTITION blocks writes',
    hint: 'Run it in a maintenance window, or with an online schema change tool.',
  },
  // 17.12.1 Table 17.18 "Changing the column data type": In Place No, Permits
  // Concurrent DML No ("only supported with ALGORITHM=COPY"); "Making a column
  // NULL" / "NOT NULL": In Place Yes, Rebuilds Table Yes, Concurrent DML Yes.
  'column-definition-change': {
    severity: 'warning',
    summary: 'MODIFY/CHANGE: a type change copies the table and blocks writes; NULL/NOT NULL rebuilds it',
    hint: 'Add ALGORITHM=INPLACE, LOCK=NONE: MySQL then refuses a change that would copy the table instead of blocking writes.',
  },
  // 17.12.1: Table 17.17 "Adding a primary key" (Rebuilds Yes*), Table 17.18
  // "Adding a column" / "Dropping a column" (INSTANT versions; "The table is
  // rebuilt if ALGORITHM=INPLACE is used to add a column"), Table 17.21
  // ROW_FORMAT, FORCE and "Performing a null rebuild" (Rebuilds Yes).
  'table-rebuild': {
    severity: 'warning',
    summary: 'The statement rebuilds the table (writes allowed, but slow and I/O heavy)',
    hint: 'Run it when the table is quiet, or use ALGORITHM=INSTANT where the operation and server version allow it.',
  },
  // 8.0 manual 15.3.3 "Statements That Cause an Implicit Commit".
  'non-atomic-ddl': {
    severity: 'warning',
    summary: 'MySQL commits before and after every DDL statement, so a multi-statement migration is not atomic',
    hint: 'Put one DDL statement in each migration, or write SQL that is safe to run again.',
  },
  'empty-section': {
    severity: 'warning',
    summary: 'An UP or DOWN section with only comments, as in a new blank template: `migra up` or `migra down` refuses it until it has SQL',
    hint: 'Write the SQL for the section, or delete the file.',
  },
  'missing-down-section': {
    severity: 'warning',
    summary: 'No `-- DOWN` section: `migra down` cannot roll the migration back',
    hint: 'Add a line that is only `-- DOWN`, followed by the SQL that undoes UP.',
  },
  'destructive': {
    severity: 'warning',
    summary: 'DROP TABLE, DROP DATABASE, TRUNCATE, or DROP COLUMN / PARTITION in ALTER TABLE: the data is gone and a rollback cannot bring it back',
    hint: 'Back the data up or rename instead of dropping; once the drop is intended, add `-- migra-lint-disable-next-line destructive` above the statement.',
  },
  'rename-table': {
    severity: 'warning',
    summary: 'RENAME TABLE or ALTER TABLE ... RENAME: running application code that uses the old name fails',
    hint: 'Deploy code that works with both names first, or leave a view under the old name; once intended, add `-- migra-lint-disable-next-line rename-table` above the statement.',
  },
  'unbounded-dml': {
    severity: 'error',
    summary: 'UPDATE or DELETE with no WHERE clause changes every row of the table',
    hint: 'Add a WHERE clause. To change every row on purpose, add `-- migra-lint-disable-next-line unbounded-dml` above the statement.',
  },
  'non-idempotent': {
    severity: 'info',
    summary: 'CREATE TABLE without IF NOT EXISTS, or CREATE INDEX, in a file whose other statements are guarded to run again',
    hint: 'Use CREATE TABLE IF NOT EXISTS (or a DROP TABLE IF EXISTS before it). MySQL has no CREATE INDEX IF NOT EXISTS: check information_schema.statistics first, or keep the index in a run-once migration.',
  },
  // 17.12.1 tables 17.16 to 17.21 (which operations allow INSTANT, or INPLACE
  // with concurrent DML) and 17.12.2 ("If the LOCK clause specifies a less
  // restrictive level of locking than is permitted ... the statement fails").
  'no-algorithm-lock': {
    severity: 'info',
    summary: 'No ALGORITHM= or LOCK= clause: the server silently falls back to a slower algorithm',
    hint: 'Add the clause the message names (ALGORITHM=INSTANT, or ALGORITHM=INPLACE, LOCK=NONE), so MySQL fails instead of blocking writes.',
  },
  'unknown-suppression': {
    severity: 'warning',
    summary: 'A `migra-lint-disable-next-line` comment names a rule that does not exist',
    hint: 'Use rule ids from the README, separated by commas or spaces, and put a reason after a colon.',
  },
};

type Version = [number, number, number];

export function parseMysqlVersion(input: string): Version {
  const m = /^(\d+)\.(\d+)(?:\.(\d+))?$/.exec(input.trim());
  if (!m) {
    throw new Error(`Invalid MySQL version '${input}': expected x.y or x.y.z, e.g. 8.0.35`);
  }
  return [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
}

function below(v: Version, target: Version): boolean {
  for (let i = 0; i < 3; i++) {
    if (v[i] !== target[i]) return v[i] < target[i];
  }
  return false;
}

const V8_0_12: Version = [8, 0, 12];
const V8_0_29: Version = [8, 0, 29];

interface Hints {
  algorithm: string | null;
  lock: string | null;
}

function hintsOf(flat: string): Hints {
  const a = /\bALGORITHM ?=? ?(DEFAULT|INSTANT|INPLACE|COPY)\b/i.exec(flat);
  const l = /\bLOCK ?=? ?(DEFAULT|NONE|SHARED|EXCLUSIVE)\b/i.exec(flat);
  return {
    algorithm: a ? a[1].toUpperCase() : null,
    lock: l ? l[1].toUpperCase() : null,
  };
}

/** ALGORITHM=DEFAULT and LOCK=DEFAULT are the same as leaving the clause out. */
function named(h: Hints): boolean {
  return (h.algorithm !== null && h.algorithm !== 'DEFAULT') || (h.lock !== null && h.lock !== 'DEFAULT');
}

/** The statement itself asks for writes to be blocked. */
function explicitBlock(h: Hints): boolean {
  return h.algorithm === 'COPY' || h.lock === 'SHARED' || h.lock === 'EXCLUSIVE';
}

/** The server refuses instead of blocking writes (manual: LOCK=NONE errors if unsupported). */
function refusesToBlock(h: Hints): boolean {
  return h.algorithm === 'INSTANT' || h.lock === 'NONE';
}

/** For COPY-only operations, INPLACE also makes the server refuse instead of copying. */
function refusesToCopy(h: Hints): boolean {
  return refusesToBlock(h) || h.algorithm === 'INPLACE';
}

/** Message for explicit-blocking-ddl, naming only what the hints ask for. */
function blockingMessage(h: Hints): string {
  const copy = h.algorithm === 'COPY' ? ' (COPY copies it row by row)' : '';
  const reads = h.lock === 'EXCLUSIVE' ? '; LOCK=EXCLUSIVE blocks reads too' : '';
  return `${hintText(h)} blocks writes to the table for the whole statement${copy}${reads}. Use --ignore explicit-blocking-ddl only for a table small enough to lock.`;
}

function hintText(h: Hints): string {
  const parts: string[] = [];
  if (h.algorithm) parts.push(`ALGORITHM=${h.algorithm}`);
  if (h.lock) parts.push(`LOCK=${h.lock}`);
  return parts.join(', ');
}

const ADD_NON_COLUMN =
  /^ADD (?:CONSTRAINT (?:\S+ )?)?(?:UNIQUE|INDEX|KEY|SPATIAL|FULLTEXT|PRIMARY|FOREIGN|CHECK|PARTITION)\b/i;
const DROP_NON_COLUMN = /^DROP (?:INDEX|KEY|PRIMARY|FOREIGN|CONSTRAINT|CHECK|PARTITION)\b/i;
const CLAUSE_VERB = /^(?:ADD|DROP|MODIFY|CHANGE|ALTER|RENAME|CONVERT|ALGORITHM|LOCK|ORDER|DISABLE|ENABLE|DISCARD|IMPORT|FORCE|WITH|WITHOUT|UPGRADE|COALESCE|REORGANIZE|EXCHANGE|ANALYZE|CHECK|OPTIMIZE|REBUILD|REPAIR|TRUNCATE|REMOVE)\b/i;

const IF_EXISTS_CLAUSE =
  /^(?:ADD (?:COLUMN |INDEX |KEY |UNIQUE (?:INDEX |KEY )?|FULLTEXT (?:INDEX |KEY )?|SPATIAL (?:INDEX |KEY )?|CONSTRAINT (?:\S+ )?FOREIGN KEY )?IF NOT EXISTS|DROP (?:COLUMN |INDEX |KEY |FOREIGN KEY |CONSTRAINT |CHECK |PARTITION )?IF EXISTS|(?:MODIFY|CHANGE) (?:COLUMN )?IF EXISTS)\b/i;

interface Ctx {
  version: Version;
  versionText: string;
  fkChecksOff: boolean;
  section: Section;
  /**
   * Tables created by a plain CREATE TABLE earlier in this section, by name
   * key. Nothing else uses them yet, so a lock on them blocks no one. The
   * value is true while no statement has written rows into the table.
   */
  created: Map<string, boolean>;
  /**
   * Names a table in use gave up earlier in this section (renamed away or
   * dropped). A new table renamed onto one of them takes over a live name.
   */
  vacated: Set<string>;
}

// A captured table or index name. The raw name is sliced from the statement's
// text at the same offsets as in the masked code.
const NAME = `(${QUALIFIED_NAME})`;
const ALTER_NAME = new RegExp(
  String.raw`^\s*ALTER\s+(?:ONLINE\s+|IGNORE\s+)?TABLE${BEFORE_NAME}(?:IF\s+EXISTS${BEFORE_NAME})?` + NAME,
  'id'
);
const CREATE_TABLE_NAME = new RegExp(
  String.raw`^\s*CREATE\s+(TEMPORARY\s+)?TABLE\s+(IF\s+NOT\s+EXISTS\s+)?` + NAME,
  'id'
);
const CREATE_INDEX_NAME = new RegExp(
  String.raw`^\s*CREATE\s+(?:(?:UNIQUE|FULLTEXT|SPATIAL)\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?` +
    NAME +
    String.raw`\s+(?:USING\s+\w+\s+)?ON\s+` +
    NAME,
  'id'
);
const UPDATE_NAME = new RegExp(String.raw`^\s*UPDATE\s+(?:LOW_PRIORITY\s+)?(?:IGNORE\s+)?` + NAME, 'id');
const DELETE_NAME = new RegExp(
  String.raw`^\s*DELETE\s+(?:LOW_PRIORITY\s+)?(?:QUICK\s+)?(?:IGNORE\s+)?FROM\s+` + NAME,
  'id'
);
const DROP_TABLE = /^\s*DROP\s+(?:TEMPORARY\s+)?TABLES?(?![\w$])\s*(IF\s+EXISTS(?![\w$])\s*)?/i;
const RENAME_TABLE = /^\s*RENAME\s+TABLES?(?![\w$])/i;
const RENAME_PAIR = new RegExp(String.raw`${NAME}(?:\s+|(?<=[\x60"]))TO${BEFORE_NAME}${NAME}`, 'gid');
// The table rename clause of ALTER TABLE, not RENAME COLUMN, INDEX or KEY.
const ALTER_RENAME = new RegExp(
  String.raw`\bRENAME(?!\s+(?:COLUMN|INDEX|KEY)\b)(?:\s*=\s*|\s+(?:TO|AS)${BEFORE_NAME}|${BEFORE_NAME})` + NAME,
  'id'
);
// A CREATE TABLE that copies rows in has a query expression after its name,
// with or without AS: SELECT, TABLE t or VALUES ROW(...). UNION covers the
// UNION=(...) option of a MERGE table, which holds its tables' rows. Partition
// definitions use VALUES LESS THAN and VALUES IN, which do not match. Run on
// the code after the table name, past the statement's own TABLE keyword.
const CREATE_WITH_ROWS = /\b(?:SELECT|TABLE|UNION)\b|\bVALUES\b(?!\s*(?:LESS|IN)\b)/i;

// Statements that write rows, up to the table name they write to.
// The other table of ALTER TABLE ... EXCHANGE PARTITION p WITH TABLE t.
const EXCHANGE_WITH = new RegExp(
  String.raw`\bEXCHANGE\s+PARTITION\s+\S+\s+WITH\s+TABLE${BEFORE_NAME}` + NAME,
  'id'
);
const ROW_WRITE = new RegExp(
  String.raw`^\s*(?:(?:WITH\b[\s\S]*?\)\s*)?(?:INSERT|REPLACE)(?:\s+(?:LOW_PRIORITY|DELAYED|HIGH_PRIORITY|IGNORE))*(?:\s+INTO${BEFORE_NAME}|${BEFORE_NAME})` +
    String.raw`|LOAD\s+(?:DATA|XML)\b[\s\S]*?\bINTO\s+TABLE${BEFORE_NAME})(${QUALIFIED_NAME})`,
  'id'
);

/** Whether a table definition keeps its rows on another server (FEDERATED, CONNECTION=). */
function holdsRemoteRows(stmt: SqlStatement): boolean {
  if (/\bCONNECTION\b\s*=?\s*['"]/i.test(stmt.code)) return true;
  // The engine name may be quoted, so it is read from the statement's text.
  return [...stmt.code.matchAll(/\bENGINE\b\s*=?\s*/gi)].some((m) =>
    /^['"\x60]?FEDERATED\b/i.test(stmt.text.slice(m.index + m[0].length))
  );
}

/**
 * The key a table name is compared by: its dotted parts without quotes, case
 * kept (table names are case sensitive on Linux; see mayBeSame). A part that holds a
 * space, a dot or other punctuation stays in backticks, so `a.b` as one name
 * is not the table b in schema a. `at` is the name's place in the statement.
 */
function nameKey(stmt: SqlStatement, [start, end]: [number, number]): string {
  const parts = [...stmt.code.slice(start, end).matchAll(new RegExp(IDENTIFIER, 'g'))].map((m) => {
    const raw = stmt.text.slice(start + m.index, start + m.index + m[0].length);
    const quote = raw[0] === '`' || raw[0] === '"' ? raw[0] : '';
    const value = (quote ? raw.slice(1, -1).split(quote + quote).join(quote) : raw);
    return /^[\w$\u0080-\uFFFF]+$/.test(value) ? value : `\`${value.replace(/`/g, '``')}\``;
  });
  return parts.join('.');
}

/** The name captured by `group` of `re`, run on the masked code. */
function nameIn(stmt: SqlStatement, re: RegExp, group: number): string | null {
  const m = re.exec(stmt.code);
  const at = m?.indices?.[group];
  return at ? nameKey(stmt, at) : null;
}

// The last dotted part of a name key, and so whether it names a schema.
const LAST_PART = /(?:`(?:[^`]|``)*`|[^.`]+)$/;
const tableOf = (key: string) => LAST_PART.exec(key)?.[0] ?? key;
const qualified = (key: string) => tableOf(key) !== key;

/**
 * Whether two names may be one table: a name with no schema matches any
 * schema, and case is ignored (MySQL on Windows and macOS folds it). Used
 * where a match only takes an exemption away.
 */
function mayBeSame(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x === y || ((!qualified(x) || !qualified(y)) && tableOf(x) === tableOf(y));
}

/** The table list of a DROP TABLE statement (matched by DROP_TABLE), normalized. */
function droppedTables(stmt: SqlStatement, m: RegExpExecArray | null): string[] {
  if (!m) return [];
  const names: string[] = [];
  let start = m[0].length;
  for (let i = start; i <= stmt.code.length; i++) {
    if (i === stmt.code.length || stmt.code[i] === ',') {
      const code = stmt.code.slice(start, i).replace(/\s+(?:RESTRICT|CASCADE)\s*$/i, '');
      const name = nameKey(stmt, [start, start + code.length]);
      if (name) names.push(name);
      start = i + 1;
    }
  }
  return names;
}

/** The [old, new] name pairs a RENAME TABLE or ALTER TABLE ... RENAME statement renames. */
function renames(stmt: SqlStatement): [string, string][] {
  const name = (at: [number, number]) => nameKey(stmt, at);
  const header = RENAME_TABLE.exec(stmt.code);
  if (header) {
    // Blank `RENAME TABLE` so it cannot read as part of the first pair.
    const rest = ' '.repeat(header[0].length) + stmt.code.slice(header[0].length);
    return [...rest.matchAll(RENAME_PAIR)].map((m) => [name(m.indices![1]), name(m.indices![2])]);
  }
  const from = nameIn(stmt, ALTER_NAME, 1);
  const to = nameIn(stmt, ALTER_RENAME, 1);
  return from !== null && to !== null ? [[from, to]] : [];
}

/**
 * Remove a dropped or renamed table from the new ones. A name with no schema
 * matches any schema here, so a doubtful case loses the exemption. Granting or
 * carrying the exemption takes the exact name instead.
 */
function forget(created: Map<string, boolean>, name: string): void {
  for (const other of created.keys()) {
    if (mayBeSame(other, name)) created.delete(other);
  }
}

/** Masked code with everything inside parentheses blanked, squashed. */
function topLevel(code: string): string {
  let depth = 0;
  let out = '';
  for (const c of code) {
    if (c === '(') {
      depth++;
      out += c;
    } else if (c === ')') {
      depth = Math.max(0, depth - 1);
      out += c;
    } else {
      out += depth > 0 ? ' ' : c;
    }
  }
  return squash(out);
}

type Emit = (rule: string, line: number, message: string) => void;

/**
 * Emit a lock-hazard rule in the state the statement's hints put it in:
 * refused by the server (it fails, so the migration fails), explicitly
 * blocking (reported once by explicit-blocking-ddl), or silently blocking.
 */
function hazard(
  emit: Emit,
  rule: string,
  line: number,
  h: Hints,
  refused: boolean,
  blocking: string,
  refusal: string
): void {
  if (refused) {
    emit(rule, line, `MySQL refuses this statement as written (${hintText(h)}): ${refusal}`);
  } else if (!explicitBlock(h)) {
    emit(rule, line, blocking);
  }
}

/** What naming an algorithm can do for a clause (17.12.1 tables 17.16 to 17.21). */
type Fit = 'instant' | 'inplace' | 'other';

/** The no-algorithm-lock message, with the clause the manual allows for every operation. */
function adviceMessage(fits: Fit[], generic: string): string {
  let clause: string;
  if (fits.length === 0 || fits.includes('other')) return generic;
  if (fits.every((f) => f === 'instant')) clause = 'ALGORITHM=INSTANT';
  else if (fits.every((f) => f === 'inplace')) clause = 'ALGORITHM=INPLACE, LOCK=NONE';
  else clause = 'LOCK=NONE';
  const split =
    clause === 'LOCK=NONE'
      ? ' (it mixes INSTANT and in-place operations; a statement of its own for the INSTANT ones avoids a rebuild)'
      : '';
  return `No ALGORITHM= or LOCK= clause. The manual allows every operation here with ${clause}${split}: add ${clause}, so MySQL fails instead of silently falling back to a slower algorithm.`;
}

const GENERIC_ALTER_ADVICE =
  'No ALGORITHM= or LOCK= clause: MySQL falls back from INSTANT to INPLACE to COPY without telling you. Naming one (e.g. ALGORITHM=INSTANT or LOCK=NONE) makes it fail fast instead.';

function lintAlterTable(stmt: SqlStatement, clauses: string[], ctx: Ctx, emit: Emit): void {
  const flat = squash(stmt.code);
  const h = hintsOf(flat);
  const line = stmt.line;
  const table = nameIn(stmt, ALTER_NAME, 1);
  const fresh = table !== null && ctx.created.has(table);
  const top = topLevel(stmt.code);

  let addPk = false;
  let dropPk = false;
  let fk = false;
  let convert = false;
  let fulltext = false;
  let autoInc = false;
  let modify = false;
  const rebuild: string[] = [];
  const unsupported: string[] = [];
  let addCol = false;
  let addColPositioned = false;
  let dropCol = false;
  let stored = false;
  let spatial = false;
  const drops: string[] = [];
  // What naming an algorithm would do for each clause, for the advice.
  const fits: Fit[] = [];
  const instantAdd = (positioned: boolean): Fit =>
    !below(ctx.version, V8_0_12) && (!positioned || !below(ctx.version, V8_0_29)) ? 'instant' : 'inplace';

  for (const clause of clauses) {
    const ifExists = IF_EXISTS_CLAUSE.exec(clause);
    if (ifExists) unsupported.push(ifExists[0].toUpperCase());

    if (/^ADD (?:CONSTRAINT (?:\S+ )?)?FOREIGN KEY\b/i.test(clause)) {
      fk = true;
      fits.push(ctx.fkChecksOff ? 'inplace' : 'other');
    } else if (/^ADD (?:CONSTRAINT (?:\S+ )?)?PRIMARY KEY\b/i.test(clause)) {
      addPk = true;
      fits.push('inplace');
    } else if (/^ADD FULLTEXT\b/i.test(clause)) {
      fulltext = true;
      fits.push('other');
    } else if (/^ADD SPATIAL\b/i.test(clause)) {
      spatial = true;
      fits.push('other');
    } else if (ADD_NON_COLUMN.test(clause)) {
      // secondary index, check constraint, partition: in place, no rebuild
      fits.push(/^ADD (?:CONSTRAINT (?:\S+ )?)?(?:UNIQUE|INDEX|KEY)\b/i.test(clause) ? 'inplace' : 'other');
    } else if (/^ADD\b/i.test(clause)) {
      // The position comes last, after the column name and definition; a
      // column named `first` or `after` is not a position.
      const definition = clause.replace(/^ADD (?:COLUMN )?\S+ ?/i, '');
      const positioned = /\b(?:FIRST|AFTER \S+)$/i.test(definition);
      if (/\bAS ?\(/i.test(definition) && /\bSTORED\b/i.test(definition)) {
        // A STORED generated column is COPY only: no INSTANT path, no rebuild note.
        stored = true;
        fits.push('other');
        continue;
      }
      addCol = true;
      if (positioned) addColPositioned = true;
      if (/\bAUTO_INCREMENT\b/i.test(clause)) {
        autoInc = true;
        fits.push('other');
      } else {
        fits.push(instantAdd(positioned));
      }
    } else if (/^DROP PRIMARY KEY\b/i.test(clause)) {
      dropPk = true;
      fits.push('inplace'); // only together with ADD PRIMARY KEY; checked below
    } else if (/^DROP (?:PARTITION)\b/i.test(clause)) {
      drops.push('DROP PARTITION');
      fits.push('other');
    } else if (DROP_NON_COLUMN.test(clause)) {
      // dropping an index or constraint: in place, metadata only
      fits.push(/^DROP (?:INDEX|KEY|FOREIGN)\b/i.test(clause) ? 'inplace' : 'other');
    } else if (/^DROP\b/i.test(clause)) {
      dropCol = true;
      drops.push('DROP COLUMN');
      fits.push(below(ctx.version, V8_0_29) ? 'inplace' : 'instant');
    } else if (/^TRUNCATE PARTITION\b/i.test(clause)) {
      drops.push('TRUNCATE PARTITION');
      fits.push('other');
    } else if (/^(?:MODIFY|CHANGE)\b/i.test(clause)) {
      modify = true;
      // Table 17.18: a data type change is COPY only, NULL/NOT NULL is in
      // place. Only the live schema tells which, so no clause is promised.
      fits.push('other');
    } else if (/^CONVERT TO (?:CHARACTER SET|CHARSET)\b/i.test(clause)) {
      convert = true;
      fits.push('other');
    } else if (/^FORCE\b/i.test(clause)) {
      rebuild.push('FORCE');
      fits.push('inplace');
    } else if (/^RENAME (?:COLUMN|INDEX|KEY)\b/i.test(clause)) {
      fits.push('inplace');
    } else if (/^RENAME\b/i.test(clause)) {
      fits.push('instant'); // Table 17.21 "Renaming a table": Instant Yes
    } else if (/^ALTER (?:COLUMN )?\S+ (?:SET|DROP) DEFAULT\b/i.test(clause)) {
      fits.push('instant'); // Table 17.18 "Setting / Dropping the column default value"
    } else if (/^(?:ALGORITHM|LOCK)\b/i.test(clause)) {
      // the hints themselves
    } else if (!CLAUSE_VERB.test(clause)) {
      // Table options, possibly several separated by spaces.
      if (/\bROW_FORMAT\b/i.test(clause)) rebuild.push('ROW_FORMAT');
      if (/\bENGINE\b/i.test(clause)) rebuild.push('ENGINE= (a "null" rebuild when the engine is unchanged)');
      // Table 17.21 ROW_FORMAT / KEY_BLOCK_SIZE / null rebuild, Table 17.18
      // "Changing the auto-increment value": in place, concurrent DML.
      const known = /^(?:(?:ROW_FORMAT|KEY_BLOCK_SIZE|ENGINE|AUTO_INCREMENT) ?=? ?\w+ ?)+$/i.test(clause);
      fits.push(known && !/\bPARTITION BY\b/i.test(clause) ? 'inplace' : 'other');
    } else {
      fits.push('other');
    }
  }
  if (dropPk && !addPk) fits.push('other');

  // Partition operations (Table 17.23), read from the whole statement: the
  // partition options follow the clause list without a comma.
  const partition: { op: string; refused: boolean }[] = [];
  if (/\bPARTITION BY\b/i.test(top)) partition.push({ op: 'PARTITION BY', refused: refusesToCopy(h) });
  if (/\bREMOVE PARTITIONING\b/i.test(top)) partition.push({ op: 'REMOVE PARTITIONING', refused: refusesToCopy(h) });
  for (const m of top.matchAll(/\b(COALESCE|REORGANIZE|REBUILD|OPTIMIZE) PARTITION\b/gi)) {
    const op = m[1].toUpperCase();
    // OPTIMIZE PARTITION ignores ALGORITHM and LOCK, so it is never refused.
    partition.push({ op: `${op} PARTITION`, refused: op !== 'OPTIMIZE' && refusesToBlock(h) });
  }
  if (partition.length > 0) fits.push('other');

  if (unsupported.length > 0) {
    emit(
      'mysql-unsupported-if-exists',
      line,
      `${unsupported.join(', ')}: MySQL's ALTER TABLE grammar has no IF [NOT] EXISTS for columns, indexes or constraints (MariaDB only). MySQL rejects the statement with a syntax error.`
    );
  }

  if (drops.length > 0 && ctx.section !== 'down') {
    emit(
      'destructive',
      line,
      `${drops.join(', ')} deletes data${table ? ` from ${table}` : ''} that rolling the migration back cannot restore.`
    );
  }

  // A table created earlier in this section has no traffic yet: locking or
  // rebuilding it blocks no one, so the lock-hazard rules do not apply.
  if (fresh) return;

  if (explicitBlock(h)) {
    emit(
      'explicit-blocking-ddl',
      line,
      blockingMessage(h)
    );
  }

  if (dropPk && !addPk) {
    hazard(
      emit,
      'blocking-drop-primary-key',
      line,
      h,
      refusesToCopy(h),
      'DROP PRIMARY KEY without ADD PRIMARY KEY in the same statement is supported only with ALGORITHM=COPY, which blocks writes for the whole copy. Add the new primary key in the same ALTER TABLE.',
      'DROP PRIMARY KEY without ADD PRIMARY KEY runs only with ALGORITHM=COPY. Add the new primary key in the same ALTER TABLE.'
    );
  }

  if (fk && !ctx.fkChecksOff) {
    hazard(
      emit,
      'blocking-add-foreign-key',
      line,
      h,
      refusesToCopy(h),
      'ADD FOREIGN KEY with foreign_key_checks on is supported only with ALGORITHM=COPY, which blocks writes. Run SET foreign_key_checks = 0 before it (INPLACE is then supported) if the data is known to be consistent.',
      'ADD FOREIGN KEY with foreign_key_checks on runs only with ALGORITHM=COPY. Run SET foreign_key_checks = 0 before it if the data is known to be consistent.'
    );
  }

  if (convert) {
    hazard(
      emit,
      'blocking-convert-charset',
      line,
      h,
      refusesToBlock(h),
      'CONVERT TO CHARACTER SET rebuilds the table when the encoding changes and does not permit concurrent DML.',
      'CONVERT TO CHARACTER SET does not permit concurrent DML and has no INSTANT algorithm.'
    );
  }

  if (fulltext) {
    hazard(
      emit,
      'blocking-fulltext-index',
      line,
      h,
      refusesToBlock(h),
      'Adding a FULLTEXT index does not permit concurrent DML; the first one also rebuilds the table unless it has an FTS_DOC_ID column.',
      'adding a FULLTEXT index does not permit concurrent DML and has no INSTANT algorithm.'
    );
  }

  if (autoInc) {
    hazard(
      emit,
      'blocking-auto-increment-column',
      line,
      h,
      refusesToBlock(h),
      'Adding an AUTO_INCREMENT column does not permit concurrent DML and reorganizes the table (at least ALGORITHM=INPLACE, LOCK=SHARED).',
      'adding an AUTO_INCREMENT column does not permit concurrent DML and needs at least ALGORITHM=INPLACE, LOCK=SHARED.'
    );
  }

  if (stored) {
    hazard(
      emit,
      'blocking-stored-generated-column',
      line,
      h,
      refusesToCopy(h),
      'Adding a STORED generated column runs only with ALGORITHM=COPY: the server evaluates the expression for every row while writes are blocked.',
      'adding a STORED generated column runs only with ALGORITHM=COPY.'
    );
  }

  if (spatial) {
    hazard(
      emit,
      'blocking-spatial-index',
      line,
      h,
      refusesToBlock(h),
      'Adding a SPATIAL index does not permit concurrent DML.',
      'adding a SPATIAL index does not permit concurrent DML and has no INSTANT algorithm.'
    );
  }

  if (partition.length > 0) {
    const ops = partition.map((p) => p.op).join(', ');
    hazard(
      emit,
      'blocking-partition-change',
      line,
      h,
      partition.some((p) => p.refused),
      `${ops} does not permit concurrent DML${partition.some((p) => /^(?:PARTITION BY|REMOVE)/.test(p.op)) ? ' (repartitioning copies the table)' : ''}.`,
      `${ops} does not permit concurrent DML.`
    );
  }

  if (modify && !refusesToCopy(h) && !explicitBlock(h)) {
    emit(
      'column-definition-change',
      line,
      'MODIFY/CHANGE COLUMN: if the data type changes, MySQL uses ALGORITHM=COPY and blocks writes; NULL <-> NOT NULL rebuilds the table. Add ALGORITHM=INPLACE, LOCK=NONE to make the server refuse a blocking change instead of running it.'
    );
  }

  // An explicit COPY is already reported, and INSTANT never rebuilds.
  if (h.algorithm !== 'INSTANT' && h.algorithm !== 'COPY') {
    const inplace = h.algorithm === 'INPLACE';
    if (addPk) rebuild.push(dropPk ? 'DROP + ADD PRIMARY KEY' : 'ADD PRIMARY KEY');
    if (addCol && !autoInc) {
      if (inplace) {
        rebuild.push('ADD COLUMN with ALGORITHM=INPLACE (only INSTANT adds a column without a rebuild)');
      } else if (below(ctx.version, V8_0_12)) {
        rebuild.push(`ADD COLUMN (INSTANT is the default only from MySQL 8.0.12; target ${ctx.versionText})`);
      } else if (addColPositioned && below(ctx.version, V8_0_29)) {
        rebuild.push(`ADD COLUMN with FIRST/AFTER (INSTANT adds only a last column before MySQL 8.0.29; target ${ctx.versionText})`);
      }
    }
    if (dropCol) {
      if (inplace) {
        rebuild.push('DROP COLUMN with ALGORITHM=INPLACE (only INSTANT drops a column without a rebuild)');
      } else if (below(ctx.version, V8_0_29)) {
        rebuild.push(`DROP COLUMN (INSTANT is the default only from MySQL 8.0.29; target ${ctx.versionText})`);
      }
    }
    if (rebuild.length > 0) {
      emit('table-rebuild', line, `Rebuilds the table: ${rebuild.join('; ')}.`);
    }
  }

  if (!named(h)) {
    emit('no-algorithm-lock', line, adviceMessage(fits, GENERIC_ALTER_ADVICE));
  }
}

function lintCreateIndex(stmt: SqlStatement, flat: string, ctx: Ctx, emit: Emit): void {
  const m = /^CREATE (?:(UNIQUE|FULLTEXT|SPATIAL) )?INDEX (IF NOT EXISTS\b)?/i.exec(flat);
  if (!m) return;
  const h = hintsOf(flat);
  if (m[2]) {
    emit(
      'mysql-unsupported-if-exists',
      stmt.line,
      "CREATE INDEX IF NOT EXISTS: MySQL's CREATE INDEX grammar has no IF NOT EXISTS (MariaDB only). MySQL rejects the statement with a syntax error."
    );
  }
  const table = nameIn(stmt, CREATE_INDEX_NAME, 2);
  if (table !== null && ctx.created.has(table)) return;
  const kind = m[1]?.toUpperCase();
  if (explicitBlock(h)) {
    emit(
      'explicit-blocking-ddl',
      stmt.line,
      blockingMessage(h)
    );
  }
  if (kind === 'FULLTEXT') {
    hazard(
      emit,
      'blocking-fulltext-index',
      stmt.line,
      h,
      h.lock === 'NONE',
      'Adding a FULLTEXT index does not permit concurrent DML; the first one also rebuilds the table unless it has an FTS_DOC_ID column.',
      'adding a FULLTEXT index does not permit concurrent DML.'
    );
  }
  if (kind === 'SPATIAL') {
    hazard(
      emit,
      'blocking-spatial-index',
      stmt.line,
      h,
      h.lock === 'NONE',
      'Adding a SPATIAL index does not permit concurrent DML.',
      'adding a SPATIAL index does not permit concurrent DML.'
    );
  }
  if (!named(h)) {
    emit(
      'no-algorithm-lock',
      stmt.line,
      adviceMessage(
        [kind === 'FULLTEXT' || kind === 'SPATIAL' ? 'other' : 'inplace'],
        'No ALGORITHM= or LOCK= clause: MySQL picks the algorithm and lock level itself. Naming one (e.g. LOCK=NONE) makes it fail fast instead.'
      )
    );
  }
}

/** DROP TABLE / DATABASE and TRUNCATE (UP sections and plain files only). */
function lintDestructive(stmt: SqlStatement, flat: string, ctx: Ctx, emit: Emit): void {
  if (ctx.section === 'down') return;
  let what: string | null = null;
  if (/^DROP (?:DATABASE|SCHEMA)\b/i.test(flat)) what = 'DROP DATABASE';
  else if (/^DROP TABLES?\b/i.test(flat)) what = 'DROP TABLE'; // DROP TEMPORARY TABLE does not match
  else if (/^TRUNCATE (?:TABLE )?[^\s(]/i.test(flat)) what = 'TRUNCATE';
  if (what) {
    emit('destructive', stmt.line, `${what} deletes data that rolling the migration back cannot restore.`);
  }
}

/**
 * The table references of a DELETE: after FROM, or after the USING of
 * `DELETE FROM t1, t2 USING ...` (a USING before any join), up to ORDER BY
 * or LIMIT, whose list may hold commas. The delete targets before FROM, as
 * in `DELETE a, b FROM ...`, are left out.
 */
function deleteRefs(top: string): string {
  const from = /\bFROM\b/i.exec(top);
  let refs = from ? top.slice(from.index + from[0].length) : top;
  const using = /\bUSING\b/i.exec(refs);
  const join = JOIN_KEYWORD.exec(refs);
  if (using && (!join || using.index < join.index)) refs = refs.slice(using.index + using[0].length);
  return upTo(refs, /\b(?:ORDER|LIMIT)\b/i);
}

/** The text before the first match of `stop`, or all of it. */
function upTo(text: string, stop: RegExp): string {
  const at = text.search(stop);
  return at < 0 ? text : text.slice(0, at);
}

const JOIN_KEYWORD =
  /\b((?:NATURAL\s+)?(?:(?:LEFT|RIGHT)\s+(?:OUTER\s+)?|INNER\s+|CROSS\s+)?JOIN|STRAIGHT_JOIN)\b/i;

/**
 * Whether the joins in a table reference list (parentheses blanked) limit
 * the rows the way a WHERE does. An inner join does when it has its own
 * ON or USING, and a NATURAL inner join always does. A LEFT or RIGHT join
 * keeps every row of one side, so it limits nothing. A comma join, or an
 * inner join with no condition, pairs every row: then nothing is limited.
 */
function joinsFilter(refs: string): boolean {
  // [before, keyword, after, keyword, after, ...]
  const parts = refs.split(new RegExp(JOIN_KEYWORD.source, 'gi'));
  if (parts.length === 1) return false;
  if (parts.some((p, k) => k % 2 === 0 && p.includes(','))) return false;
  let filtered = false;
  for (let k = 1; k < parts.length; k += 2) {
    const keyword = parts[k].toUpperCase();
    if (/\b(?:LEFT|RIGHT)\b/.test(keyword)) continue;
    if (keyword.startsWith('NATURAL') || /\b(?:ON|USING)\b/i.test(parts[k + 1])) filtered = true;
    else return false;
  }
  return filtered;
}

/** UPDATE or DELETE with no WHERE at the top level (not only in a subquery). */
function lintUnboundedDml(stmt: SqlStatement, ctx: Ctx, emit: Emit): void {
  const top = topLevel(stmt.code);
  // A WITH clause may come first; its CTE bodies are blanked by topLevel.
  const m = /^(?:WITH\b.*\) )?(UPDATE|DELETE)\b/i.exec(top);
  if (!m) return;
  if (/\bWHERE\b/i.test(top)) return;
  const verb = m[1].toUpperCase();
  const refs = verb === 'UPDATE' ? upTo(top, /\bSET\b/i) : deleteRefs(top);
  if (joinsFilter(refs)) return;
  const table = nameIn(stmt, verb === 'UPDATE' ? UPDATE_NAME : DELETE_NAME, 1);
  // A new table is empty, but only a single-table statement touches it alone.
  const single = !refs.includes(',') && !JOIN_KEYWORD.test(refs);
  if (table !== null && single && ctx.created.get(table)) return;
  emit(
    'unbounded-dml',
    stmt.line,
    `${verb} with no WHERE clause ${verb === 'UPDATE' ? 'changes' : 'deletes'} every row${table ? ` of ${table}` : ''}.`
  );
}

// Statements that show the author means the section to be safe to run again.
const GUARD =
  /^(?:CREATE\b[^(]*?\bIF NOT EXISTS\b|CREATE OR REPLACE\b|DROP\b[^(]*?\bIF EXISTS\b|INSERT IGNORE\b)|\bON DUPLICATE KEY UPDATE\b/i;


/**
 * Track `foreign_key_checks` through a SET statement. Only the session value
 * matters to the migration's own connection: a GLOBAL or PERSIST assignment
 * does not change it. A scope keyword applies to the assignments after it
 * that name none (MySQL's rule for SET with several assignments).
 */
function trackForeignKeyChecks(flat: string, ctx: Ctx): void {
  let scope = 'SESSION';
  for (const part of splitTopLevel(flat.replace(/^SET /i, ''))) {
    const m =
      /^(?:(GLOBAL|SESSION|LOCAL|PERSIST|PERSIST_ONLY) )?(?:@@(GLOBAL|SESSION|LOCAL|PERSIST|PERSIST_ONLY)\.|(@@))?(\w+) ?:?= ?(\w+)/i.exec(
        part
      );
    if (!m) continue;
    if (m[1]) scope = m[1].toUpperCase();
    // `@@name` with no scope is the session value.
    const own = (m[2] ?? (m[3] ? 'SESSION' : scope)).toUpperCase();
    if (m[4].toLowerCase() !== 'foreign_key_checks') continue;
    if (own === 'SESSION' || own === 'LOCAL') {
      ctx.fkChecksOff = /^(?:0|OFF|FALSE)$/i.test(m[5]);
    }
  }
}

const DDL = /^(?:CREATE|ALTER|DROP|RENAME|TRUNCATE)\b/i;
const SESSION_ONLY = /^(?:SET|USE)\b/i;

/** Lint one section's SQL. `lineOffset` is the number of file lines before it. */
export function lintSql(
  sql: string,
  section: Section,
  lineOffset: number,
  opts: LintOptions = {}
): LintFinding[] {
  const versionText = opts.mysqlVersion ?? DEFAULT_MYSQL_VERSION;
  const ctx: Ctx = {
    version: parseMysqlVersion(versionText),
    versionText,
    fkChecksOff: false,
    section,
    created: new Map(),
    vacated: new Set(),
  };
  const ignore = new Set(opts.ignore ?? []);
  const findings: LintFinding[] = [];

  const emit: Emit = (rule, line, message) => {
    if (ignore.has(rule)) return;
    const severity = rule === 'destructive' && opts.strict ? 'error' : RULES[rule].severity;
    findings.push({ rule, severity, section, line: line + lineOffset, message, hint: RULES[rule].hint });
  };

  // A trigger or routine body stays one statement (its inner statements run
  // when it is called, not now). A statement left open by an unclosed
  // comment can have no code at all.
  const statements = executableStatements(sql, 'mysql', scanFor(section)).filter((s) => squash(s.code) !== '');
  const rerunnable = statements.some((s) => GUARD.test(squash(s.code)));
  const guarded = new Set<string>();

  for (const stmt of statements) {
    const flat = squash(stmt.code);

    if (/^SET\b/i.test(flat)) {
      trackForeignKeyChecks(flat, ctx);
      continue;
    }

    // After USE, an unqualified name means a table in another database.
    if (/^USE\b/i.test(flat)) {
      for (const name of ctx.created.keys()) if (!qualified(name)) ctx.created.delete(name);
      continue;
    }

    if (/^DROP INDEX IF EXISTS\b/i.test(flat)) {
      emit(
        'mysql-unsupported-if-exists',
        stmt.line,
        "DROP INDEX IF EXISTS: MySQL's DROP INDEX grammar has no IF EXISTS (MariaDB only). MySQL rejects the statement with a syntax error."
      );
      continue;
    }

    lintDestructive(stmt, flat, ctx, emit);
    lintUnboundedDml(stmt, ctx, emit);

    const drop = DROP_TABLE.exec(stmt.code);
    const dropped = droppedTables(stmt, drop);
    if (drop?.[1]) for (const name of dropped) guarded.add(name.toLowerCase());
    const create = CREATE_TABLE_NAME.exec(stmt.code);
    const createdName = create ? nameIn(stmt, CREATE_TABLE_NAME, 3) : null;
    if (rerunnable) {
      if (create && !create[1] && !create[2] && createdName !== null && !guarded.has(createdName.toLowerCase())) {
        emit(
          'non-idempotent',
          stmt.line,
          `CREATE TABLE ${createdName} has no IF NOT EXISTS, while other statements here are guarded to run again: a second run fails with "table already exists".`
        );
      } else if (/^CREATE (?:(?:UNIQUE|FULLTEXT|SPATIAL) )?INDEX (?!IF NOT EXISTS\b)/i.test(flat)) {
        emit(
          'non-idempotent',
          stmt.line,
          'CREATE INDEX cannot be guarded in MySQL (no IF NOT EXISTS), while other statements here are guarded to run again: a second run fails with "duplicate key name".'
        );
      }
    }

    const clauses = alterTableClauses(stmt.code);
    if (clauses) {
      lintAlterTable(stmt, clauses, ctx, emit);
    } else {
      lintCreateIndex(stmt, flat, ctx, emit);
    }

    // RENAME TABLE runs its pairs in order, so each one sees the names the
    // earlier ones left.
    // A new table renamed onto a name that a table in use gave up, in this
    // statement or an earlier one (the swap pattern), is live from then on, so
    // it loses the exemption. A name with no schema matches any schema here.
    const inUse: [string, string][] = [];
    for (const [from, to] of renames(stmt)) {
      const empty = ctx.created.get(from);
      if (empty === undefined) {
        inUse.push([from, to]);
        ctx.vacated.add(from);
      }
      forget(ctx.created, from);
      forget(ctx.created, to);
      const swappedIn = [...ctx.vacated].some((name) => mayBeSame(name, to));
      if (empty !== undefined && !swappedIn) ctx.created.set(to, empty);
    }
    if (inUse.length > 0 && section !== 'down') {
      emit(
        'rename-table',
        stmt.line,
        `Renaming ${inUse.map(([from, to]) => `${from} to ${to}`).join(', ')}: application code that still uses the old name fails as soon as this runs.`
      );
    }

    // Recorded after the statement is linted. IF NOT EXISTS may find an
    // existing table that is in use, CREATE TABLE ... SELECT is not empty and
    // a FEDERATED table has another server's rows: only a plain one counts.
    if (
      create &&
      !create[2] &&
      createdName !== null &&
      !CREATE_WITH_ROWS.test(stmt.code.slice(create[0].length)) &&
      !holdsRemoteRows(stmt)
    ) {
      ctx.created.set(createdName, true);
    }
    const altered = clauses ? nameIn(stmt, ALTER_NAME, 1) : null;
    if (altered !== null && holdsRemoteRows(stmt)) forget(ctx.created, altered);
    // EXCHANGE PARTITION swaps rows between the two tables, and UNION= points
    // a MERGE table at other tables' rows: neither table is empty afterwards.
    if (altered !== null && clauses!.some((c) => /^(?:EXCHANGE|UNION)\b/i.test(squash(c)))) {
      forget(ctx.created, altered);
      const exchanged = nameIn(stmt, EXCHANGE_WITH, 1);
      if (exchanged !== null) forget(ctx.created, exchanged);
    }
    const written = nameIn(stmt, ROW_WRITE, 1);
    if (written !== null) {
      // A table under a name a live table gave up takes traffic: once it holds
      // rows it is live. Any other new table only stops being empty.
      for (const name of [...ctx.created.keys()]) {
        if (!mayBeSame(name, written)) continue;
        if ([...ctx.vacated].some((gone) => mayBeSame(gone, name))) ctx.created.delete(name);
        else ctx.created.set(name, false);
      }
    }
    for (const name of dropped) {
      if (!ctx.created.has(name)) ctx.vacated.add(name);
      forget(ctx.created, name);
    }
  }

  // migra runs a migration file in one transaction; a plain .sql file is run
  // by some other tool, whose transaction model this rule does not describe.
  const work = statements.filter((s) => !SESSION_ONLY.test(squash(s.code)));
  const ddl = work.filter((s) => DDL.test(squash(s.code)));
  if (section !== 'file' && work.length > 1 && ddl.length > 0) {
    emit(
      'non-atomic-ddl',
      work[0].line,
      `${work.length} statements, ${ddl.length} of them DDL: MySQL commits implicitly before and after each DDL statement, so if a later statement fails, the statements up to the last DDL one stay applied and the migration is not recorded. Prefer one DDL statement per migration.`
    );
  }

  return findings.sort((a, b) => a.line - b.line);
}

const DIRECTIVE = /--[ \t]*migra-lint-disable-next-line(?![\w-])([^\r\n:]*)/gi;

/**
 * Apply `-- migra-lint-disable-next-line rule[, rule][: reason]` comments:
 * each turns the named rules off on the line after it, and a word that is no
 * rule id is reported. Only a real line comment counts, not the same text in
 * a string or a block comment, or `--` with no space after it.
 */
function suppress(
  content: string,
  section: Section,
  findings: LintFinding[],
  ignore: string[] = [],
  sectionAt: (line: number) => Section = () => section
): LintFinding[] {
  const comments = lineCommentStarts(content, 'mysql', scanFor(section));
  const byLine = new Map<number, Set<string>>();
  const all = [...findings];
  for (const m of content.matchAll(DIRECTIVE)) {
    if (!comments.has(m.index)) continue;
    let line = 1;
    for (let i = 0; i < m.index; i++) if (content[i] === '\n') line++;
    const set = byLine.get(line + 1) ?? new Set<string>();
    const unknown: string[] = [];
    for (const word of m[1].split(/[\s,]+/).filter(Boolean)) {
      const rule = word.toLowerCase();
      if (Object.prototype.hasOwnProperty.call(RULES, rule)) set.add(rule);
      else unknown.push(word);
    }
    byLine.set(line + 1, set);
    if (unknown.length > 0 && !ignore.includes('unknown-suppression')) {
      all.push({
        rule: 'unknown-suppression',
        severity: RULES['unknown-suppression'].severity,
        section: sectionAt(line),
        line,
        message: `No such rule: ${unknown.join(', ')}. Nothing is turned off for it.`,
        hint: RULES['unknown-suppression'].hint,
      });
    }
  }
  return all.filter((f) => !byLine.get(f.line)?.has(f.rule)).sort((a, b) => a.line - b.line);
}

/**
 * Lint a plain .sql file (no UP/DOWN sections), such as a Prisma
 * `migration.sql`: the whole file is one section, `file`.
 */
export function lintPlainSql(content: string, opts: LintOptions = {}): LintFinding[] {
  const sql = content.replace(/^\uFEFF/, '');
  return suppress(sql, 'file', lintSql(sql, 'file', 0, opts), opts.ignore);
}

/** Lint both sections of a migration file's content. */
export function lintMigration(content: string, opts: LintOptions = {}): LintFinding[] {
  const parsed = parseMigration(content);
  const findings: LintFinding[] = [];
  const ignore = new Set(opts.ignore ?? []);
  if (!ignore.has('ambiguous-section-marker')) {
    for (const m of parsed.ambiguousMarkers) {
      findings.push({
        rule: 'ambiguous-section-marker',
        severity: RULES['ambiguous-section-marker'].severity,
        section: m.marker,
        line: m.line,
        message: `This line looks like a \`-- ${m.marker.toUpperCase()}\` marker but is not one, so \`migra\` refuses the file rather than guess where the section ends. Put the marker alone on its line and any note on a comment line of its own.`,
        hint: RULES['ambiguous-section-marker'].hint,
      });
    }
  }
  const sections = [
    { section: 'up' as const, sql: parsed.up, line: parsed.upLine, marker: parsed.upMarkerLine },
    { section: 'down' as const, sql: parsed.down, line: parsed.downLine, marker: parsed.downMarkerLine },
  ];
  for (const s of sections) {
    const word = s.section.toUpperCase();
    if (!s.marker) {
      const rule = s.section === 'up' ? 'missing-up-section' : 'missing-down-section';
      if (ignore.has(rule)) continue;
      findings.push({
        rule,
        severity: RULES[rule].severity,
        section: s.section,
        line: 1,
        message:
          s.section === 'up'
            ? 'No UP section: the file needs a line that is only `-- UP`, followed by SQL. `migra up` refuses it, and nothing in it was linted.'
            : 'No DOWN section: `migra down` refuses to roll this migration back.',
        hint: RULES[rule].hint,
      });
    } else if (executableStatements(s.sql, 'mysql').length === 0) {
      if (ignore.has('empty-section')) continue;
      findings.push({
        rule: 'empty-section',
        severity: RULES['empty-section'].severity,
        section: s.section,
        line: s.marker,
        message: `The ${word} section has no SQL statements, only comments or blank lines: \`migra ${s.section}\` refuses to run it until it has some.`,
        hint: RULES['empty-section'].hint,
      });
    } else {
      findings.push(...lintSql(s.sql, s.section, s.line - 1, opts));
    }
  }
  const { upMarkerLine, downMarkerLine } = parsed;
  return suppress(content, 'up', findings, opts.ignore, (line) =>
    downMarkerLine > upMarkerLine && line >= downMarkerLine ? 'down' : 'up'
  );
}
