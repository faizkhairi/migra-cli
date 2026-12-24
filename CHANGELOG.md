# Changelog

All notable changes to this project are documented in this file.

## 2.2.1

### Added

- A write-up of the MySQL lint rules, the new-table exemption and their
  limits: `docs/mysql-migration-lint.md`.

### Fixed

- `migra lint` grants and carries the new-table exemption only for a name in
  the same case (`CREATE TABLE Users` no longer exempts `users`, which is a
  different table on Linux). A drop, rename or row write still matches any
  case, so it can only take an exemption away.
- A table created under a name that a table in use gave up (`DROP TABLE
  users; CREATE TABLE users ...`) keeps the exemption while it is empty, and
  loses it once rows are written into it, because it then takes the live
  table's traffic with the live table's data.

## 2.2.0

### Added

- `migra lint` reads plain `.sql` files and Prisma `migration.sql` as well
  as migra migrations, and walks a directory argument for `.sql` files
  (sorted, following symbolic links, skipping `node_modules` and dot
  directories). A Prisma `migration.sql` is always plain SQL; otherwise a
  file directly in `migrationsDir`, or one whose `-- UP` marker line comes
  before every statement, is a migra migration, and any other file is plain
  SQL, checked as one script without the section rules or `non-atomic-ddl`.
  Paths need no `migra.json`.
- `migra lint` reads UTF-8 and, with a byte order mark, UTF-16 files.
- New rules: `rename-table` (warning: `RENAME TABLE` or
  `ALTER TABLE ... RENAME` of a table the file did not create) and
  `unknown-suppression` (warning: a suppression comment naming no real rule).
- Plain SQL honours the mysql client's `DELIMITER` command, read as the
  client reads it, so a routine written for the mysql client is linted as
  one statement.
- New rules: `destructive` (warning: `DROP TABLE`, `DROP DATABASE` /
  `SCHEMA`, `TRUNCATE`, `ALTER TABLE ... DROP COLUMN / DROP PARTITION /
  TRUNCATE PARTITION`; not reported in DOWN sections), `unbounded-dml`
  (error: `UPDATE` or `DELETE` with no top-level `WHERE` and no inner
  join with a condition),
  `non-idempotent` (info: an unguarded `CREATE TABLE` or a `CREATE INDEX`
  in a file whose other statements are written to run again),
  `blocking-stored-generated-column`, `blocking-spatial-index` and
  `blocking-partition-change` (errors, from the MySQL 8.0 "Online DDL
  Operations" tables).
- `--strict` reports `destructive` as an error.
- `--format sarif`: a SARIF 2.1.0 log for GitHub code scanning, with one
  rule per lint rule (level, summary, fix, link to its README section) and
  repository-relative, forward-slash paths with 1-based lines.
- Inline suppression: `-- migra-lint-disable-next-line <rule>[, <rule>][: reason]`
  turns the named rules off for the statement on the next line. Only a real
  line comment counts.
- Every finding carries a fix hint (`hint` in JSON, a `fix:` line in text
  output).

### Changed

- A directory argument to `migra lint` is now walked for `.sql` files
  instead of exiting 2 with "Not a file"; exit 2 remains for a directory
  with no `.sql` file in it.
- Text output names a clean file by its path, as it already did for a file
  with findings, so files of the same name can be told apart.
- `migrationsDir` is matched without regard to case on Windows.
- Tables created earlier in the same section with a plain `CREATE TABLE`
  are new and empty, so the lock, rebuild, `no-algorithm-lock` and
  `unbounded-dml` rules skip a statement that touches only such a table (a
  Prisma init migration lints clean). A `CREATE TABLE` that copies rows in
  (`SELECT`, `TABLE t` or `VALUES`, with or without `AS`), a `UNION=(...)`
  table and a FEDERATED or `CONNECTION=` table do not count. Writing rows
  into a new table (`INSERT`, `REPLACE`, `LOAD DATA`, `LOAD XML`) ends the
  `unbounded-dml` exemption only. A schema-qualified name is not the same
  table as an unqualified one, `USE` ends the exemption for unqualified
  names, and a drop or rename ends it for the old name. A new table renamed
  onto a name that a table in use gave up, in the same statement or an
  earlier one (`RENAME TABLE users TO u_old, u_new TO users`, or a drop and
  then a rename), loses the exemption, because it is the live table from then
  on. `EXCHANGE PARTITION` and `UNION=` end it for the tables involved.
- The linter splits statements the way `migra up` sends them, so a trigger
  or routine body (`BEGIN ... END`) is one statement instead of being linted
  piece by piece.
- `no-algorithm-lock` names the clause the manual allows for every
  operation in the statement (`ALGORITHM=INSTANT`, or
  `ALGORITHM=INPLACE, LOCK=NONE`, or `LOCK=NONE` when they mix) instead of
  a generic suggestion.

### Fixed

- `migra up` now asks for confirmation on `ALTER TABLE ... DROP <column>` (no `COLUMN` keyword) when the table name is quoted with no space around it (``ALTER TABLE`users` DROP email``) or schema-qualified with spaces around the dot (`app . users`). Before, those forms skipped the prompt. Every name form the earlier pattern caught (SQLite `[users]` and `'users'`, three-part names) still asks. It also asks after a bracketed name that holds a space (`[user accounts]`), a bracketed or single-quoted name with no space around it, spaced dots in bracketed, single-quoted or three-part names, PostgreSQL's `ALTER TABLE users * DROP email`, and MariaDB's `WAIT n`, `NOWAIT`, `OFFLINE` and combined `ONLINE IGNORE` flags.

## 2.1.1

### Changed

- Publish from CI with npm provenance; add repository metadata.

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
  files with no UP or DOWN section, marker lines that carry extra text, and
  statements with no `ALGORITHM=` / `LOCK=` clause. Rules follow the MySQL
  8.0 and 8.4 reference manual. Default target is the pending migrations;
  `--all` lints every file without a database;
  `--format json`, `--ignore <rules>`. Exit code 1 on error-level findings,
  2 when linting could not run (including an unknown option). Non-MySQL
  clients get a "MySQL only" notice.
- `src/core/sql.ts`: a comment- and quote-aware statement splitter
  (`--`, `#` on MySQL, block comments, quoted strings and identifiers,
  PostgreSQL dollar quoting, MySQL and MariaDB executable comments), used by
  the safety check and the linter.
- The destructive-statement check now also flags `DROP DATABASE` and
  `DROP SCHEMA`, a `DELETE` after a `WITH` clause, an `ALTER TABLE ... DROP`
  inside a PostgreSQL function or `DO` body, and destructive SQL inside the
  string of a `PREPARE`, `SET`, `EXECUTE`, `DO` or `CREATE FUNCTION` /
  `PROCEDURE` statement (dynamic SQL, with adjacent literals joined). If the
  SQL ends inside an unclosed quote, the raw text of the last statement is
  checked too. On MySQL and unknown clients the SQL is also read with
  backslash escapes off, as a server in `NO_BACKSLASH_ESCAPES` mode reads it.
- `engines.node` set to `>=20`, matching the `commander` 14 requirement.
- The `pg` and `mysql2` drivers are now dependencies, like `better-sqlite3`.
  A global install could not load a driver installed in the project, so
  `migra` failed on PostgreSQL and MySQL with "Cannot find module".
- `knex` minimum raised to 3.3.0, the version a fresh install resolves to.
- `--verbose` on every command prints the stack trace with an error.
- `migra lint` rule `empty-section` (warning): an UP or DOWN section with
  only comments, which `migra up` / `migra down` refuse.

### Fixed

- A migration with more than one statement in a section failed on SQLite
  ("The supplied SQL string contains more than one statement") and on MySQL
  unless `multipleStatements` was set. Each section now runs one statement
  at a time, inside the same transaction; a trigger or routine body
  (`BEGIN ... END`) stays one statement. When a statement fails, the error
  names the file, the section, the statement's file line and the statement,
  and on MySQL says that earlier statements may already be committed.
- `migra generate` writes SQL for the configured client. `create-table` used
  `SERIAL`, which gives a SQLite table a NULL id on every new row and a
  MySQL table a redundant unique index. The `add-index` rollback used
  `DROP INDEX IF EXISTS`, which MySQL rejects. The MySQL `add-foreign-key`
  template now turns `foreign_key_checks` off around the `ALTER TABLE`, so
  it does not block writes, and its rollback uses `DROP FOREIGN KEY`. On
  SQLite, which cannot add a foreign key to an existing table, the template
  is refused with the reason. The `blank` template has comments in each
  section instead of nothing. Every MySQL template passes `migra lint` with
  no error-level finding, and the SQLite templates are run up and down in
  the tests.
- Errors print one clean message and exit 1: no Node or Knex stack trace for
  a refused connection, a failing statement or a driver that cannot load
  (`status` used to crash with an unhandled error), and a refused
  connection to `localhost` lists each address tried instead of an empty
  message. `migra generate` with an unknown template now exits 1.
- A section with only comments is refused instead of being recorded as
  applied (or rolled back) without changing anything.
- The README said SQLite commits some `ALTER TABLE` forms implicitly; SQLite
  DDL is transactional. The MySQL note now says DDL commits before and after
  each statement, which also commits the statements before it.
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

- The `-- UP` / `-- DOWN` markers must now sit alone on their own line (any
  case, surrounding spaces allowed); a UTF-8 byte order mark at the start of
  the file is ignored. Before, the UP section ended at the first `--`
  followed by `down` anywhere in the file: a comment such as
  `-- Downstream jobs read this`, or the same text after code or inside a
  string, ended UP early, so the statements after it were neither run nor
  checked while the migration was still recorded as applied.

  Upgrading: `migra` does not re-run applied migrations, so statements
  skipped this way stay unapplied. To find affected files, search each
  applied migration's UP section for `--` followed by optional whitespace
  and `down` (any case) anywhere on a line, including after code or inside a
  string. If that text was a comment, code or data, the statements after it
  (up to the real `-- DOWN` line) never ran: apply them in a new migration.
  If it was meant as the DOWN marker (`-- DOWN: note`, `--- DOWN`), the
  statements after it are rollback SQL: do not apply them, and fix the
  marker line instead (see the next item).
- A line that looks like a marker but is not one is neither a marker nor a
  plain comment, because read as a comment it could run the rollback SQL as
  part of UP. That covers punctuation after the word (`-- DOWN: rollback`,
  `-- UP (create users)`), other spellings (`--- DOWN`, `-- ---- DOWN ----`,
  `SELECT 1; -- DOWN`), a second marker of the same kind, and any `-- down`
  text in a file with no real DOWN marker (the same for UP). Worded comments
  such as `-- Down the line` are fine when the real marker is present, and
  text above the first marker is ignored. `migra up` refuses such a file and
  names the line, `migra lint` reports it as `ambiguous-section-marker`, and
  `migra down` refuses only when the line sits in the DOWN section.
- A file that puts DOWN before UP now ends DOWN where UP starts. Before,
  DOWN ran to the end of the file, so a rollback also re-ran the UP SQL.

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
