import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Knex } from 'knex';
import { parseMigration } from './parser.js';
import { checkSafety, type SafetyWarning } from './safety.js';
import { dialectForClient, executableStatements, type SqlDialect, type SqlStatement } from './sql.js';
import { ensureMigrationsTable } from './connection.js';
import { errorMessage } from './errors.js';
import type { MigrationRecord } from '../types.js';

export interface MigrationResult {
  name: string;
  direction: 'up' | 'down';
  warnings: string[];
}

/**
 * Thrown when a migration contains destructive statements and was refused
 * (no --force, and no interactive confirmation).
 */
export class DestructiveMigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DestructiveMigrationError';
  }
}

export interface RunOptions {
  /** Skip the destructive-statement confirmation entirely. */
  force?: boolean;
  /**
   * Called to ask for interactive confirmation when a destructive statement
   * is found and `force` is not set. Only pass this when stdin is a TTY;
   * omitting it means "refuse non-interactively".
   */
  confirmFn?: (message: string) => Promise<boolean>;
}

/**
 * Apply the up-front destructive-statement gate shared by up and down.
 * Throws `DestructiveMigrationError` if the migration is refused.
 */
async function guardDestructive(
  file: string,
  warnings: SafetyWarning[],
  opts: RunOptions
): Promise<void> {
  if (warnings.length === 0 || opts.force) return;

  const labels = warnings.map((w) => w.label).join(', ');

  if (opts.confirmFn) {
    const ok = await opts.confirmFn(
      `'${file}' contains destructive statement(s): ${labels}. Continue?`
    );
    if (ok) return;
    throw new DestructiveMigrationError(
      `Refusing to run '${file}': destructive statement(s) not confirmed (${labels}).`
    );
  }

  throw new DestructiveMigrationError(
    `Refusing to run '${file}': contains destructive statement(s) (${labels}). ` +
      'Pass --force to run anyway, or run interactively to confirm.'
  );
}

/**
 * Thrown when a statement of a migration fails on the server. The message
 * names the file, the section, the statement's file line and the statement.
 */
export class MigrationStatementError extends Error {
  readonly file: string;
  readonly line: number;

  constructor(
    file: string,
    section: 'up' | 'down',
    stmt: SqlStatement,
    line: number,
    index: number,
    dialect: SqlDialect,
    cause: unknown
  ) {
    let detail = errorMessage(cause);
    // Knex puts the SQL in front of the driver's message: it is shown below.
    if (detail.startsWith(`${stmt.text} - `)) detail = detail.slice(stmt.text.length + 3);
    const [head, ...rest] = stmt.text.split(/\r?\n/);
    const preview =
      head.length > 100 ? `${head.slice(0, 100)} ...` : rest.length > 0 ? `${head} ...` : head;
    let message =
      `'${file}' ${section.toUpperCase()} failed at line ${line}: ${detail}\n` +
      `  Statement: ${preview}`;
    if (dialect === 'mysql' && index > 0) {
      message +=
        '\n  MySQL commits implicitly before and after each DDL statement, so the statements before ' +
        `line ${line} may be applied. The migration is not recorded: check the schema before running it again.`;
    }
    super(message, { cause });
    this.name = 'MigrationStatementError';
    this.file = file;
    this.line = line;
  }
}

/**
 * The statements of a section, refusing a section with none (only comments):
 * running it would record or remove the migration without changing anything.
 */
function statementsOf(file: string, section: 'up' | 'down', sql: string, dialect: SqlDialect): SqlStatement[] {
  const statements = executableStatements(sql, dialect);
  if (statements.length === 0) {
    throw new Error(
      `Refusing to run '${file}': its ${section.toUpperCase()} section has no SQL statements, only comments.`
    );
  }
  return statements;
}

/** Run the statements one at a time, so no driver needs multi-statement support. */
async function runStatements(
  trx: Knex.Transaction,
  file: string,
  section: 'up' | 'down',
  statements: SqlStatement[],
  lineOffset: number,
  dialect: SqlDialect
): Promise<void> {
  for (const [index, stmt] of statements.entries()) {
    try {
      await trx.raw(stmt.text);
    } catch (err) {
      throw new MigrationStatementError(file, section, stmt, stmt.line + lineOffset, index, dialect, err);
    }
  }
}

/**
 * Refuse a file with a line that looks like a section marker but is not one
 * (see `parseMigration`): guessing could run the rollback SQL as part of UP.
 */
function assertNoAmbiguousMarkers(file: string, markers: { line: number }[]): void {
  if (markers.length === 0) return;
  const where =
    (markers.length > 1 ? 'lines ' : 'line ') + markers.map((m) => m.line).join(', ');
  const verb = markers.length > 1 ? 'look' : 'looks';
  throw new Error(
    `Refusing to run '${file}': ${where} ${verb} like a section marker but ${markers.length > 1 ? 'are' : 'is'} not one. ` +
      'A marker must be alone on its line: `-- UP` or `-- DOWN`. Move any note to its own comment line.'
  );
}

/** The comment and quoting rules for the database this Knex instance talks to. */
export function dialectOf(db: Knex): SqlDialect {
  const config = (db.client as { config?: { client?: unknown } }).config;
  return dialectForClient(config?.client);
}

/**
 * Get all migration files sorted by timestamp.
 */
export function getMigrationFiles(migrationsDir: string): string[] {
  try {
    return readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql'))
      .sort();
  } catch {
    return [];
  }
}

/**
 * Get applied migrations from the tracking table.
 */
async function getApplied(db: Knex): Promise<MigrationRecord[]> {
  await ensureMigrationsTable(db);
  return db<MigrationRecord>('migra_migrations').orderBy('id', 'asc');
}

/**
 * Run all pending migrations (UP).
 */
export async function migrateUp(
  db: Knex,
  migrationsDir: string,
  opts: RunOptions = {}
): Promise<MigrationResult[]> {
  const applied = await getApplied(db);
  const appliedNames = new Set(applied.map((r) => r.name));
  const files = getMigrationFiles(migrationsDir);
  const pending = files.filter((f) => !appliedNames.has(f));

  if (pending.length === 0) return [];

  const batch =
    applied.length > 0 ? Math.max(...applied.map((r) => r.batch)) + 1 : 1;

  const results: MigrationResult[] = [];

  for (const file of pending) {
    const content = readFileSync(join(migrationsDir, file), 'utf-8');
    const { up, upLine, upMarkerLine, ambiguousMarkers } = parseMigration(content);
    assertNoAmbiguousMarkers(file, ambiguousMarkers);

    if (!upMarkerLine) {
      throw new Error(`No UP section found in ${file}`);
    }

    const dialect = dialectOf(db);
    const statements = statementsOf(file, 'up', up, dialect);
    const safetyWarnings = checkSafety(up, {
      dialect,
      lineOffset: upLine - 1,
    });
    await guardDestructive(file, safetyWarnings, opts);

    await db.transaction(async (trx) => {
      await runStatements(trx, file, 'up', statements, upLine - 1, dialect);
      await trx('migra_migrations').insert({ name: file, batch });
    });

    const warnings = safetyWarnings.map((w) => `${w.label} on line ${w.line}`);
    results.push({ name: file, direction: 'up', warnings });
  }

  return results;
}

/**
 * Rollback the last batch of migrations (DOWN).
 */
export async function migrateDown(
  db: Knex,
  migrationsDir: string,
  opts: RunOptions = {}
): Promise<MigrationResult[]> {
  const applied = await getApplied(db);
  if (applied.length === 0) return [];

  const lastBatch = Math.max(...applied.map((r) => r.batch));
  const toRollback = applied
    .filter((r) => r.batch === lastBatch)
    .reverse();

  const results: MigrationResult[] = [];

  for (const record of toRollback) {
    const filePath = join(migrationsDir, record.name);
    const content = readFileSync(filePath, 'utf-8');
    const { down, downLine, downMarkerLine, ambiguousMarkers } = parseMigration(content);
    // Only a marker-like line inside DOWN (or a missing DOWN) changes what
    // rolls back; one in UP must not block rolling back an applied file.
    assertNoAmbiguousMarkers(
      record.name,
      downMarkerLine ? ambiguousMarkers.filter((m) => m.line >= downMarkerLine) : ambiguousMarkers
    );

    if (!downMarkerLine) {
      throw new Error(`No DOWN section found in ${record.name}`);
    }

    const dialect = dialectOf(db);
    const statements = statementsOf(record.name, 'down', down, dialect);
    const safetyWarnings = checkSafety(down, {
      dialect,
      lineOffset: downLine - 1,
    });
    await guardDestructive(record.name, safetyWarnings, opts);

    await db.transaction(async (trx) => {
      await runStatements(trx, record.name, 'down', statements, downLine - 1, dialect);
      await trx('migra_migrations').where('id', record.id).del();
    });

    const warnings = safetyWarnings.map((w) => `${w.label} on line ${w.line}`);
    results.push({ name: record.name, direction: 'down', warnings });
  }

  return results;
}

/**
 * Pending migration files, read-only: unlike getStatus it never creates the
 * tracking table. With no tracking table yet, every file is pending.
 */
export async function getPendingFiles(db: Knex, migrationsDir: string): Promise<string[]> {
  const files = getMigrationFiles(migrationsDir);
  if (!(await db.schema.hasTable('migra_migrations'))) return files;
  const rows = await db<MigrationRecord>('migra_migrations').select('name');
  const applied = new Set(rows.map((r) => r.name));
  return files.filter((f) => !applied.has(f));
}

/**
 * Get migration status (applied vs pending).
 */
export async function getStatus(
  db: Knex,
  migrationsDir: string
): Promise<{ name: string; status: 'applied' | 'pending'; batch?: number }[]> {
  const applied = await getApplied(db);
  const appliedMap = new Map(applied.map((r) => [r.name, r]));
  const files = getMigrationFiles(migrationsDir);

  return files.map((file) => {
    const record = appliedMap.get(file);
    return record
      ? { name: file, status: 'applied' as const, batch: record.batch }
      : { name: file, status: 'pending' as const };
  });
}
