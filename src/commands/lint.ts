import chalk from 'chalk';
import { readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { getConnection, closeConnection } from '../core/connection.js';
import { getMigrationFiles, getPendingFiles } from '../core/migrator.js';
import {
  DEFAULT_MYSQL_VERSION,
  RULES,
  lintMigration,
  parseMysqlVersion,
  type LintFinding,
} from '../core/lint.js';
import { dialectForClient } from '../core/sql.js';
import type { MigraConfig } from '../types.js';

export interface LintCommandOptions {
  mysqlVersion?: string;
  format?: string;
  all?: boolean;
  ignore?: string;
}

interface FileFindings {
  file: string;
  findings: LintFinding[];
}

/** Exit codes: 0 clean or warnings only, 1 error-level findings, 2 could not lint. */
export async function lint(
  files: string[],
  config: MigraConfig | null,
  opts: LintCommandOptions
): Promise<number> {
  const format = opts.format ?? 'text';
  const json = format === 'json';
  const mysqlVersion = opts.mysqlVersion ?? DEFAULT_MYSQL_VERSION;
  const ignore = (opts.ignore ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const fail = (message: string): number => {
    if (json) console.log(JSON.stringify({ error: message }));
    else console.error(chalk.red(`  ${message}`));
    return 2;
  };

  if (format !== 'text' && format !== 'json') {
    return fail(`Unknown --format '${format}': use text or json.`);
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
    } else {
      console.log(chalk.dim(`  ${note}`));
    }
    return 0;
  }

  let targets: string[];
  if (files.length > 0) {
    targets = files;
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
      const message = (err as Error).message;
      const driver = /Cannot find module '([^']+)'/.exec(message);
      const detail = driver
        ? `database driver '${driver[1]}' is not installed`
        : message.split('\n')[0];
      return fail(
        `Could not read applied migrations (${detail}). Pass --all to lint every file without a database, or name the files.`
      );
    } finally {
      await closeConnection();
    }
  }

  if (targets.length === 0) {
    if (json) console.log(JSON.stringify({ mysqlVersion, files: [], findings: [], summary: empty }));
    else console.log(chalk.dim('  No migrations to lint'));
    return 0;
  }

  const results: FileFindings[] = [];
  for (const file of targets) {
    let content: string;
    try {
      if (!statSync(file).isFile()) return fail(`Not a file: ${file}`);
      content = readFileSync(file, 'utf-8');
    } catch {
      return fail(`File not found or not readable: ${file}`);
    }
    results.push({ file, findings: lintMigration(content, { mysqlVersion, ignore }) });
  }

  const all = results.flatMap((r) => r.findings);
  const count = (s: string) => all.filter((f) => f.severity === s).length;
  const summary = { errors: count('error'), warnings: count('warning'), info: count('info') };

  if (json) {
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
        console.log(chalk.green(`  ✓ ${basename(r.file)}`));
        continue;
      }
      console.log(`  ${r.file}`);
      for (const f of r.findings) {
        console.log(
          `    ${String(f.line).padStart(4)}  ${paint[f.severity](f.severity.padEnd(7))}  ${f.rule} (${f.section})`
        );
        console.log(chalk.dim(`          ${f.message}`));
      }
    }
    console.log(
      `\n  ${summary.errors} error(s), ${summary.warnings} warning(s), ${summary.info} info. Target MySQL ${mysqlVersion}.`
    );
  }

  return summary.errors > 0 ? 1 : 0;
}
