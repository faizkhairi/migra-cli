# Changelog

All notable changes to this project are documented in this file.

## 2.1.0

### Added

- `migra lint [files...]`: MySQL lint for migrations. Flags ALTER TABLE and
  CREATE INDEX operations that block writes for their whole run (COPY-only
  operations, `CONVERT TO CHARACTER SET`, `FULLTEXT` indexes,
  `AUTO_INCREMENT` columns, an explicit `ALGORITHM=COPY` or
  `LOCK=SHARED/EXCLUSIVE`), statements the server is certain to refuse as
  written, operations that rebuild the table (some version-gated by
  `--mysql-version`), MariaDB-only `IF [NOT] EXISTS` clauses that MySQL
  rejects, multi-statement migrations that MySQL cannot run atomically,
  files with no UP or DOWN section, and statements with no `ALGORITHM=` /
  `LOCK=` clause. Rules follow the MySQL 8.0 and 8.4 reference manual.
  Default target is the
  pending migrations; `--all` lints every file without a database;
  `--format json`, `--ignore <rules>`. Exit code 1 on error-level findings,
  2 when linting could not run. Non-MySQL clients get a "MySQL only" notice.
- `src/core/sql.ts`: a comment- and quote-aware statement splitter
  (`--`, `#` on MySQL, block comments, quoted strings and identifiers,
  PostgreSQL dollar quoting, MySQL and MariaDB executable comments), used by
  the safety check and the linter.
- The destructive-statement check now also flags `DROP DATABASE` and
  `DROP SCHEMA`, a `DELETE` after a `WITH` clause, an `ALTER TABLE ... DROP`
  inside a PostgreSQL function or `DO` body, and destructive SQL inside the
  string of a `PREPARE`, `SET`, `EXECUTE`, `DO` or `CREATE FUNCTION` /
  `PROCEDURE` statement (dynamic SQL). If the SQL ends inside an unclosed
  quote, the raw text of the last statement is checked too.
- `engines.node` set to `>=20`, matching the `commander` 14 requirement.

### Fixed

- The destructive-statement check no longer fires on `DROP TABLE` (or any
  other keyword) inside a comment, or inside a string that is data (an
  `INSERT` value, a column comment).
- It now catches a statement split across lines, such as `DROP` and `TABLE`
  on separate lines, and a `DROP` in a later clause of an ALTER TABLE
  (`ALTER TABLE t ADD c INT, DROP d`).
- `ALTER TABLE ... DROP COLUMN` gives one warning instead of two; every
  statement gives at most one.
- Warning line numbers now point into the migration file instead of counting
  from the start of the UP or DOWN section.
- `TRUNCATE(x, d)` (the MySQL numeric function) is no longer reported as a
  `TRUNCATE` statement.

### Changed

- The `-- UP` / `-- DOWN` markers must now sit on their own line (any case,
  surrounding spaces allowed); a UTF-8 byte order mark at the start of the
  file is ignored. Before, a comment such as `-- Downstream jobs read this`
  ended the UP section early, so the statements after it were neither run
  nor checked while the migration was still recorded as applied. A file
  whose marker shares a line with other text now fails with "No UP section
  found" instead of running.

  Upgrading: `migra` does not re-run applied migrations, so statements
  skipped this way stay unapplied. To find affected files, look in each
  applied migration's UP section for a line that starts with `--` followed
  by `down` (any case) and more text. Apply the statements after that line
  in a new migration.

## 2.0.0

### Breaking

- `up` and `down` now refuse to run a migration that contains a destructive
  statement (`DROP TABLE`, `DROP COLUMN`, `TRUNCATE`, `DELETE FROM`,
  `ALTER TABLE ... DROP`) unless you confirm interactively (TTY only) or pass
  `--force`. In a non-interactive context (CI, scripts) without `--force`,
  the command now exits non-zero instead of applying the migration. Automated
  destructive runs (CI pipelines, deploy scripts) need `--force` added to
  their `migra up` / `migra down` invocation.

### Fixed

- Each migration's SQL and its `migra_migrations` tracking row now run
  inside a single database transaction, instead of two unguarded
  sequential statements. Previously, a failure between the SQL statement
  and the tracking insert (or a partially failing multi-statement
  migration) could leave the database and the tracking table out of sync.
  Note this is a strong guarantee on PostgreSQL; MySQL implicitly commits
  DDL, and SQLite implicitly commits some DDL forms, so atomicity there is
  best-effort, see the README "Transactions and DDL" section.
- Destructive-statement warnings were previously computed but only printed
  after a migration had already run; they now gate execution instead.

### Added

- `--force` / `-f` flag on both `migra up` and `migra down` to skip the
  destructive-statement confirmation.
- `DestructiveMigrationError`, exported from `src/core/migrator.ts`, thrown
  when a destructive migration is refused.
- Shared `confirm()` prompt helper at `src/core/prompt.ts` (used by both
  `up` and `down`; previously duplicated in `down.ts` only).

## Migration from 1.x

If you run `migra up` or `migra down` in CI or any non-interactive script and
your migrations contain destructive statements, add `--force` to that
invocation, or switch the migration to a non-destructive equivalent. Without
this change, those runs will now exit non-zero instead of applying the
migration.

## 1.0.2 and earlier

No changelog was kept prior to 2.0.0. See git history for details.
