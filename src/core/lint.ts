/**
 * `migra lint`: MySQL lock-hazard and syntax rules for migration files.
 *
 * Every rule is taken from the MySQL 8.0 / 8.4 reference manual ("Online DDL
 * Operations", the ALTER TABLE, CREATE INDEX and DROP INDEX grammar, and
 * "Statements That Cause an Implicit Commit"). The linter reads SQL only; it
 * does not see the live schema, so rules that depend on it (did MODIFY really
 * change the type?) are warnings, not errors.
 *
 * Severity: `error` = the server refuses the statement, or the statement
 * blocks writes to the table for its whole run; `warning` = the table is
 * rebuilt, or the migration is not atomic; `info` = advice.
 */

import { parseMigration } from './parser.js';
import { alterTableClauses, splitStatements, squash, type SqlStatement } from './sql.js';

export type Severity = 'error' | 'warning' | 'info';
export type Section = 'up' | 'down';

export interface LintFinding {
  rule: string;
  severity: Severity;
  section: Section;
  /** 1-based line in the migration file. */
  line: number;
  message: string;
}

export interface LintOptions {
  /** Target server version, `x.y` or `x.y.z`. Default `8.0.0`. */
  mysqlVersion?: string;
  /** Rule ids to drop from the result. */
  ignore?: string[];
}

export const DEFAULT_MYSQL_VERSION = '8.0.0';

export const RULES: Record<string, { severity: Severity; summary: string }> = {
  'mysql-unsupported-if-exists': {
    severity: 'error',
    summary: 'IF [NOT] EXISTS on a column or index clause is MariaDB syntax; MySQL rejects it',
  },
  'blocking-drop-primary-key': {
    severity: 'error',
    summary: 'DROP PRIMARY KEY without ADD PRIMARY KEY needs ALGORITHM=COPY (blocks writes)',
  },
  'blocking-add-foreign-key': {
    severity: 'error',
    summary: 'ADD FOREIGN KEY with foreign_key_checks on needs ALGORITHM=COPY (blocks writes)',
  },
  'blocking-convert-charset': {
    severity: 'error',
    summary: 'CONVERT TO CHARACTER SET rebuilds the table and blocks writes',
  },
  'blocking-fulltext-index': {
    severity: 'error',
    summary: 'Adding a FULLTEXT index blocks writes (the first one also rebuilds the table)',
  },
  'blocking-auto-increment-column': {
    severity: 'error',
    summary: 'Adding an AUTO_INCREMENT column blocks writes and reorganizes the table',
  },
  'column-definition-change': {
    severity: 'warning',
    summary: 'MODIFY/CHANGE: a type change copies the table and blocks writes; NULL/NOT NULL rebuilds it',
  },
  'table-rebuild': {
    severity: 'warning',
    summary: 'The statement rebuilds the table (writes allowed, but slow and I/O heavy)',
  },
  'non-atomic-ddl': {
    severity: 'warning',
    summary: 'MySQL commits at every DDL statement, so a multi-statement migration is not atomic',
  },
  'no-algorithm-lock': {
    severity: 'info',
    summary: 'No ALGORITHM= or LOCK= clause: the server silently falls back to a slower algorithm',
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

/** The server refuses instead of blocking writes (manual: LOCK=NONE errors if unsupported). */
function refusesToBlock(h: Hints): boolean {
  return h.algorithm === 'INSTANT' || h.lock === 'NONE';
}

/** For COPY-only operations, INPLACE also makes the server refuse instead of copying. */
function refusesToCopy(h: Hints): boolean {
  return refusesToBlock(h) || h.algorithm === 'INPLACE';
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
}

type Emit = (rule: string, line: number, message: string) => void;

function lintAlterTable(stmt: SqlStatement, clauses: string[], ctx: Ctx, emit: Emit): void {
  const flat = squash(stmt.code);
  const h = hintsOf(flat);
  const line = stmt.line;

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

  for (const clause of clauses) {
    const ifExists = IF_EXISTS_CLAUSE.exec(clause);
    if (ifExists) unsupported.push(ifExists[0].toUpperCase());

    if (/^ADD (?:CONSTRAINT (?:\S+ )?)?FOREIGN KEY\b/i.test(clause)) fk = true;
    else if (/^ADD (?:CONSTRAINT (?:\S+ )?)?PRIMARY KEY\b/i.test(clause)) addPk = true;
    else if (/^ADD FULLTEXT\b/i.test(clause)) fulltext = true;
    else if (ADD_NON_COLUMN.test(clause)) {
      // secondary index, check constraint, partition: in place, no rebuild
    } else if (/^ADD\b/i.test(clause)) {
      addCol = true;
      if (/\b(?:FIRST|AFTER)\b/i.test(clause)) addColPositioned = true;
      if (/\bAUTO_INCREMENT\b/i.test(clause)) autoInc = true;
    } else if (/^DROP PRIMARY KEY\b/i.test(clause)) dropPk = true;
    else if (DROP_NON_COLUMN.test(clause)) {
      // dropping an index or constraint: in place, metadata only
    } else if (/^DROP\b/i.test(clause)) dropCol = true;
    else if (/^(?:MODIFY|CHANGE)\b/i.test(clause)) modify = true;
    else if (/^CONVERT TO (?:CHARACTER SET|CHARSET)\b/i.test(clause)) convert = true;
    else if (/^FORCE\b/i.test(clause)) rebuild.push('FORCE');
    else if (!CLAUSE_VERB.test(clause)) {
      // Table options, possibly several separated by spaces.
      if (/\bROW_FORMAT\b/i.test(clause)) rebuild.push('ROW_FORMAT');
      if (/\bENGINE\b/i.test(clause)) rebuild.push('ENGINE= (a "null" rebuild when the engine is unchanged)');
    }
  }

  if (unsupported.length > 0) {
    emit(
      'mysql-unsupported-if-exists',
      line,
      `${unsupported.join(', ')}: MySQL's ALTER TABLE grammar has no IF [NOT] EXISTS for columns, indexes or constraints (MariaDB only). MySQL rejects the statement with a syntax error.`
    );
  }

  if (dropPk && !addPk && !refusesToCopy(h)) {
    emit(
      'blocking-drop-primary-key',
      line,
      'DROP PRIMARY KEY without ADD PRIMARY KEY in the same statement is supported only with ALGORITHM=COPY, which blocks writes for the whole copy. Add the new primary key in the same ALTER TABLE.'
    );
  }

  if (fk && !ctx.fkChecksOff && !refusesToCopy(h)) {
    emit(
      'blocking-add-foreign-key',
      line,
      'ADD FOREIGN KEY with foreign_key_checks on is supported only with ALGORITHM=COPY, which blocks writes. Run SET foreign_key_checks = 0 before it (INPLACE is then supported) if the data is known to be consistent.'
    );
  }

  if (convert && !refusesToBlock(h)) {
    emit(
      'blocking-convert-charset',
      line,
      'CONVERT TO CHARACTER SET rebuilds the table when the encoding changes and does not permit concurrent DML.'
    );
  }

  if (fulltext && !refusesToBlock(h)) {
    emit(
      'blocking-fulltext-index',
      line,
      'Adding a FULLTEXT index does not permit concurrent DML; the first one also rebuilds the table unless it has an FTS_DOC_ID column.'
    );
  }

  if (autoInc && !refusesToBlock(h)) {
    emit(
      'blocking-auto-increment-column',
      line,
      'Adding an AUTO_INCREMENT column does not permit concurrent DML and reorganizes the table (at least ALGORITHM=INPLACE, LOCK=SHARED).'
    );
  }

  if (modify && !refusesToCopy(h)) {
    emit(
      'column-definition-change',
      line,
      'MODIFY/CHANGE COLUMN: if the data type changes, MySQL uses ALGORITHM=COPY and blocks writes; NULL <-> NOT NULL rebuilds the table. Add ALGORITHM=INPLACE, LOCK=NONE to make the server refuse a blocking change instead of running it.'
    );
  }

  if (h.algorithm !== 'INSTANT') {
    if (addPk) rebuild.push(dropPk ? 'DROP + ADD PRIMARY KEY' : 'ADD PRIMARY KEY');
    if (addCol && !autoInc) {
      if (below(ctx.version, V8_0_12)) {
        rebuild.push(`ADD COLUMN (INSTANT is the default only from MySQL 8.0.12; target ${ctx.versionText})`);
      } else if (addColPositioned && below(ctx.version, V8_0_29)) {
        rebuild.push(`ADD COLUMN with FIRST/AFTER (INSTANT adds only a last column before MySQL 8.0.29; target ${ctx.versionText})`);
      }
    }
    if (dropCol && below(ctx.version, V8_0_29)) {
      rebuild.push(`DROP COLUMN (INSTANT is the default only from MySQL 8.0.29; target ${ctx.versionText})`);
    }
    if (rebuild.length > 0) {
      emit('table-rebuild', line, `Rebuilds the table: ${rebuild.join('; ')}.`);
    }
  }

  if (!h.algorithm && !h.lock) {
    emit(
      'no-algorithm-lock',
      line,
      'No ALGORITHM= or LOCK= clause: MySQL falls back from INSTANT to INPLACE to COPY without telling you. Naming one (e.g. ALGORITHM=INSTANT or LOCK=NONE) makes it fail fast instead.'
    );
  }
}

function lintCreateIndex(stmt: SqlStatement, flat: string, emit: Emit): void {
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
  if (m[1]?.toUpperCase() === 'FULLTEXT' && h.lock !== 'NONE') {
    emit(
      'blocking-fulltext-index',
      stmt.line,
      'Adding a FULLTEXT index does not permit concurrent DML; the first one also rebuilds the table unless it has an FTS_DOC_ID column.'
    );
  }
  if (!h.algorithm && !h.lock) {
    emit(
      'no-algorithm-lock',
      stmt.line,
      'No ALGORITHM= or LOCK= clause: MySQL picks the algorithm and lock level itself. Naming one (e.g. LOCK=NONE) makes it fail fast instead.'
    );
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
  const ctx: Ctx = { version: parseMysqlVersion(versionText), versionText, fkChecksOff: false };
  const ignore = new Set(opts.ignore ?? []);
  const findings: LintFinding[] = [];

  const emit: Emit = (rule, line, message) => {
    if (ignore.has(rule)) return;
    findings.push({ rule, severity: RULES[rule].severity, section, line: line + lineOffset, message });
  };

  const statements = splitStatements(sql, 'mysql');
  for (const stmt of statements) {
    const flat = squash(stmt.code);

    if (/^SET\b/i.test(flat)) {
      const fkc = /\bforeign_key_checks ?= ?(\w+)/i.exec(flat);
      if (fkc) ctx.fkChecksOff = /^(?:0|OFF|FALSE)$/i.test(fkc[1]);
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

    const clauses = alterTableClauses(stmt.code);
    if (clauses) {
      lintAlterTable(stmt, clauses, ctx, emit);
      continue;
    }

    lintCreateIndex(stmt, flat, emit);
  }

  const work = statements.filter((s) => !SESSION_ONLY.test(squash(s.code)));
  const ddl = work.filter((s) => DDL.test(squash(s.code)));
  if (work.length > 1 && ddl.length > 0) {
    emit(
      'non-atomic-ddl',
      work[0].line,
      `${work.length} statements, ${ddl.length} of them DDL: MySQL commits implicitly at each DDL statement, so if a later statement fails the earlier ones stay applied and the migration is not recorded. Prefer one DDL statement per migration.`
    );
  }

  return findings.sort((a, b) => a.line - b.line);
}

/** Lint both sections of a migration file's content. */
export function lintMigration(content: string, opts: LintOptions = {}): LintFinding[] {
  const parsed = parseMigration(content);
  const findings: LintFinding[] = [];
  if (parsed.up) findings.push(...lintSql(parsed.up, 'up', parsed.upLine - 1, opts));
  if (parsed.down) findings.push(...lintSql(parsed.down, 'down', parsed.downLine - 1, opts));
  return findings;
}
