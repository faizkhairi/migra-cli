import chalk from 'chalk';
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { getConnection, closeConnection } from '../core/connection.js';
import { getMigrationFiles, getPendingFiles } from '../core/migrator.js';
import {
  DEFAULT_MYSQL_VERSION,
  RULES,
  lintMigration,
  lintPlainSql,
  parseMysqlVersion,
  type LintFinding,
} from '../core/lint.js';
import { startsWithUpMarker } from '../core/parser.js';
import { findRepoRoot, toSarif } from '../core/sarif.js';
import { dialectForClient } from '../core/sql.js';
import { errorMessage } from '../core/errors.js';
import type { MigraConfig } from '../types.js';

export interface LintCommandOptions {
  mysqlVersion?: string;
  format?: string;
  all?: boolean;
  ignore?: string;
  strict?: boolean;
}

interface FileFindings {
  file: string;
  findings: LintFinding[];
}

const FORMATS = ['text', 'json', 'sarif'];

/**
 * Every .sql file under `dir`, sorted, skipping node_modules and dot
 * directories. Symbolic links (and Windows junctions) are followed; each
 * real directory is walked once, so a link back to a parent cannot loop.
 */
function sqlFilesIn(dir: string, seen = new Set<string>()): string[] {
  const real = realpathSync(dir);
  if (seen.has(real)) return [];
  seen.add(real);
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    let isDir = entry.isDirectory();
    let isFile = entry.isFile();
    if (entry.isSymbolicLink()) {
      try {
        const target = statSync(path);
        isDir = target.isDirectory();
        isFile = target.isFile();
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue; // a dangling link
        throw err; // unreadable: the command reports it and exits 2
      }
    }
    if (isDir) {
      if (entry.name !== 'node_modules' && !entry.name.startsWith('.')) found.push(...sqlFilesIn(path, seen));
    } else if (isFile && entry.name.toLowerCase().endsWith('.sql')) {
      found.push(path);
    }
  }
  return found.sort();
}

/**
 * Same directory, after following links (a file reached through a link to
 * `migrationsDir` is still in it), ignoring case on Windows, whose file
 * system does.
 */
function sameDir(a: string, b: string): boolean {
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p); // not there: compare the plain paths
    }
  };
  const [x, y] = [real(a), real(b)];
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/**
 * Whether a file is a migra migration (UP/DOWN sections) or plain SQL. A
 * Prisma `migration.sql` is always plain SQL. A file directly in
 * `migrationsDir` is a migration (so a missing marker is reported). Any
 * other file is a migration only when a `-- UP` marker line comes before
 * every statement; otherwise it is plain SQL and all of it is linted.
 */
function isMigraMigration(file: string, content: string, migrationsDir: string | null): boolean {
  if (basename(file).toLowerCase() === 'migration.sql') return false;
  if (migrationsDir !== null && sameDir(dirname(file), migrationsDir)) return true;
  return startsWithUpMarker(content);
}

/**
 * The text of a SQL file: UTF-16 with a byte order mark (what Windows
 * PowerShell 5.1 writes for `>`), otherwise UTF-8. The mark is dropped.
 */
function decodeSql(bytes: Buffer): string {
  const le = bytes[0] === 0xff && bytes[1] === 0xfe;
  const be = bytes[0] === 0xfe && bytes[1] === 0xff;
  if (!le && !be) return new TextDecoder('utf-8').decode(bytes);
  // A copy of whole code units, so swapping leaves the input alone.
  const units = Buffer.from(bytes.subarray(0, bytes.length - (bytes.length % 2)));
  return new TextDecoder('utf-16le').decode(be ? units.swap16() : units);
}

/** Exit codes: 0 clean or warnings only, 1 error-level findings, 2 could not lint. */
export async function lint(
  files: string[],
  config: MigraConfig | null,
  opts: LintCommandOptions
): Promise<number> {
  const format = opts.format ?? 'text';
  const json = format === 'json';
  const sarif = format === 'sarif';
  const mysqlVersion = opts.mysqlVersion ?? DEFAULT_MYSQL_VERSION;
  const ignore = (opts.ignore ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  // A SARIF log on stdout would be read as a scan result, so a failure to
  // lint goes to stderr only.
  const fail = (message: string): number => {
    if (json) console.log(JSON.stringify({ error: message }));
    else console.error(chalk.red(`  ${message}`));
    return 2;
  };

  if (!FORMATS.includes(format)) {
    return fail(`Unknown --format '${format}': use text, json or sarif.`);
  }
  try {
    parseMysqlVersion(mysqlVersion);
  } catch (err) {
    return fail((err as Error).message);
  }
  const unknown = ignore.filter((r) => !Object.prototype.hasOwnProperty.call(RULES, r));
  if (unknown.length > 0) {
    return fail(`Unknown rule(s) in --ignore: ${unknown.join(', ')}. Rules: ${Object.keys(RULES).join(', ')}.`);
  }

  if (files.length > 0 && opts.all) {
    return fail('Pass either --all or file names, not both.');
  }

  const empty = { errors: 0, warnings: 0, info: 0 };

  if (config && dialectForClient(config.client) !== 'mysql') {
    const note = `migra lint rules cover MySQL only; client '${config.client}' has no lint rules. Nothing was checked.`;
    if (json) {
      console.log(
        JSON.stringify({ mysqlVersion, files: [], findings: [], summary: empty, client: config.client, mysqlOnly: true, message: note })
      );
    } else if (sarif) {
      console.error(chalk.dim(`  ${note}`));
      console.log(JSON.stringify(toSarif([], findRepoRoot(process.cwd())), null, 2));
    } else {
      console.log(chalk.dim(`  ${note}`));
    }
    return 0;
  }

  let targets: string[];
  if (files.length > 0) {
    targets = [];
    for (const path of files) {
      let isDir: boolean;
      try {
        isDir = statSync(path).isDirectory();
      } catch {
        return fail(`File not found or not readable: ${path}`);
      }
      if (!isDir) {
        targets.push(path);
        continue;
      }
      const found = sqlFilesIn(path);
      if (found.length === 0) return fail(`No .sql files in directory: ${path}`);
      targets.push(...found);
    }
  } else if (!config) {
    return fail('migra.json not found. Run `migra init`, or pass the files to lint.');
  } else if (opts.all) {
    targets = getMigrationFiles(config.migrationsDir).map((f) => join(config.migrationsDir, f));
  } else {
    try {
      const db = getConnection(config);
      const pending = await getPendingFiles(db, config.migrationsDir);
      targets = pending.map((f) => join(config.migrationsDir, f));
    } catch (err) {
      const detail = errorMessage(err).split('\n')[0].replace(/\.$/, '');
      return fail(
        `Could not read applied migrations (${detail}). Pass --all to lint every file without a database, or name the files.`
      );
    } finally {
      await closeConnection();
    }
  }

  if (targets.length === 0) {
    if (json) console.log(JSON.stringify({ mysqlVersion, files: [], findings: [], summary: empty }));
    else if (sarif) console.log(JSON.stringify(toSarif([], findRepoRoot(process.cwd())), null, 2));
    else console.log(chalk.dim('  No migrations to lint'));
    return 0;
  }

  const migrationsDir = config?.migrationsDir ?? null;
  const lintOpts = { mysqlVersion, ignore, strict: Boolean(opts.strict) };

  const results: FileFindings[] = [];
  for (const file of targets) {
    let content: string;
    try {
      if (!statSync(file).isFile()) return fail(`Not a file: ${file}`);
      content = decodeSql(readFileSync(file));
    } catch {
      return fail(`File not found or not readable: ${file}`);
    }
    const findings = isMigraMigration(file, content, migrationsDir)
      ? lintMigration(content, lintOpts)
      : lintPlainSql(content, lintOpts);
    results.push({ file, findings });
  }

  const all = results.flatMap((r) => r.findings);
  const count = (s: string) => all.filter((f) => f.severity === s).length;
  const summary = { errors: count('error'), warnings: count('warning'), info: count('info') };

  if (sarif) {
    console.log(JSON.stringify(toSarif(results, findRepoRoot(process.cwd())), null, 2));
  } else if (json) {
    console.log(
      JSON.stringify(
        {
          mysqlVersion,
          files: results.map((r) => r.file),
          findings: results.flatMap((r) => r.findings.map((f) => ({ file: r.file, ...f }))),
          summary,
        },
        null,
        2
      )
    );
  } else {
    const paint = { error: chalk.red, warning: chalk.yellow, info: chalk.cyan };
    for (const r of results) {
      if (r.findings.length === 0) {
        console.log(chalk.green(`  ✓ ${r.file}`));
        continue;
      }
      console.log(`  ${r.file}`);
      for (const f of r.findings) {
        const section = f.section === 'file' ? '' : ` (${f.section})`;
        console.log(`    ${String(f.line).padStart(4)}  ${paint[f.severity](f.severity.padEnd(7))}  ${f.rule}${section}`);
        console.log(chalk.dim(`          ${f.message}`));
        console.log(chalk.dim(`          fix: ${f.hint}`));
      }
    }
    console.log(
      `\n  ${summary.errors} error(s), ${summary.warnings} warning(s), ${summary.info} info. Target MySQL ${mysqlVersion}.`
    );
  }

  return summary.errors > 0 ? 1 : 0;
}
