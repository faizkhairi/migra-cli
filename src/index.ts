#!/usr/bin/env node

import { Command } from 'commander';
import chalk from 'chalk';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { init } from './commands/init.js';
import { generate } from './commands/generate.js';
import { up } from './commands/up.js';
import { down } from './commands/down.js';
import { status } from './commands/status.js';
import { lint } from './commands/lint.js';
import { DEFAULT_MYSQL_VERSION } from './core/lint.js';
import { getConnection, closeConnection } from './core/connection.js';
import { errorMessage, formatError, setVerbose } from './core/errors.js';
import type { MigraConfig } from './types.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(__dirname, '../package.json'), 'utf-8')) as { version: string };

const program = new Command();

function loadConfig(): MigraConfig {
  if (!existsSync('migra.json')) {
    console.error('  migra.json not found. Run `migra init` first.');
    process.exit(1);
  }
  return JSON.parse(readFileSync('migra.json', 'utf-8'));
}

program
  .name('migra')
  .description('Database migration tool with rollback and safety checks')
  .version(pkg.version)
  .option('--verbose', 'Print the stack trace with an error')
  .hook('preAction', () => setVerbose(Boolean(program.opts().verbose)));

/**
 * Run a command, print an expected failure (a refused migration, a failed
 * statement, no connection) as one clean message, and exit 1. The stack
 * trace is printed only with --verbose.
 */
function run<A extends unknown[]>(fn: (...args: A) => Promise<void> | void) {
  return async (...args: A): Promise<void> => {
    try {
      await fn(...args);
    } catch (err) {
      console.error(chalk.red(`  ${formatError(err)}`));
      process.exitCode = 1;
    } finally {
      await closeConnection();
    }
  };
}

program
  .command('init')
  .description('Initialize migra in the current directory')
  .action(() => {
    init();
  });

program
  .command('generate')
  .description('Generate a new migration file')
  .argument('<description>', 'Migration description (e.g. "create users table")')
  .option('-t, --template <type>', 'Template: create-table, add-column, add-index, add-foreign-key, blank', 'blank')
  .action(
    run((description: string, opts: { template: string }) => {
      const config = loadConfig();
      generate(description, config, opts.template);
    })
  );

program
  .command('up')
  .description('Run all pending migrations')
  .option('-f, --force', 'Run destructive migrations without confirmation')
  .action(
    run(async (opts: { force?: boolean }) => {
      const config = loadConfig();
      await up(getConnection(config), config, { force: opts.force });
    })
  );

program
  .command('down')
  .description('Rollback the last batch of migrations')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('-f, --force', 'Run destructive rollbacks without confirmation')
  .action(
    run(async (opts: { yes?: boolean; force?: boolean }) => {
      const config = loadConfig();
      await down(getConnection(config), config, { yes: opts.yes, force: opts.force });
    })
  );

program
  .command('status')
  .description('Show migration status')
  .action(
    run(async () => {
      const config = loadConfig();
      await status(getConnection(config), config);
    })
  );

program
  .command('lint')
  .description('Check migrations and .sql files for MySQL lock hazards, data loss and MySQL-incompatible syntax')
  .argument('[paths...]', 'Migration files, .sql files or directories to walk for .sql files (default: pending migrations)')
  .option('--mysql-version <version>', 'Target MySQL server version, x.y or x.y.z', DEFAULT_MYSQL_VERSION)
  .option('--format <format>', 'Output format: text, json or sarif', 'text')
  .option('-a, --all', 'Lint every migration in migrationsDir (no database connection)')
  .option('--ignore <rules>', 'Comma-separated rule ids to skip')
  .option('--strict', 'Report destructive statements as errors')
  // A usage error (unknown option, missing value) must not exit 1, which
  // means error findings. Commander has already printed the message.
  .exitOverride((err) => process.exit(err.exitCode === 0 ? 0 : 2))
  .action(async (files: string[], opts) => {
    // Exit 1 means error findings, so anything that stops the lint from
    // running at all (an unreadable migra.json, say) must exit 2.
    try {
      const config = existsSync('migra.json')
        ? (JSON.parse(readFileSync('migra.json', 'utf-8')) as MigraConfig)
        : null;
      process.exitCode = await lint(files, config, opts);
    } catch (err) {
      if (opts.format === 'json') console.log(JSON.stringify({ error: `Could not lint: ${errorMessage(err)}` }));
      else console.error(chalk.red(`  Could not lint: ${formatError(err)}`));
      process.exitCode = 2;
    }
  });

await program.parseAsync();
