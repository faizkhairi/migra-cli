# migra-cli

![CI](https://github.com/faizkhairi/migra-cli/actions/workflows/ci.yml/badge.svg)
![npm](https://img.shields.io/npm/v/@faizkhairi/migra-cli)

A database migration tool CLI with rollback support, destructive operation safety checks, and SQL template generation.

## Features

- **Generate migrations**: Timestamped SQL files with UP/DOWN sections
- **Run pending**: Apply all pending migrations with batch tracking
- **Rollback**: Undo the last batch of migrations
- **Status table**: See applied vs pending migrations at a glance
- **Safety checks**: Refuses to run DROP TABLE, TRUNCATE, DELETE FROM, DROP COLUMN, or ALTER TABLE ... DROP unless confirmed or run with `--force`
- **Transactional**: Each migration runs one statement at a time inside a single database transaction, together with its tracking row
- **MySQL lint**: `migra lint` checks migrations, plain `.sql` files and Prisma `migration.sql` for DDL that blocks writes or rebuilds the table, data loss, unbounded UPDATE/DELETE and MariaDB-only syntax MySQL rejects, with text, JSON or SARIF output
- **Templates**: create-table, add-column, add-index, add-foreign-key, written for the configured database
- **Multi-database**: PostgreSQL, MySQL, SQLite via Knex.js

## Install

```bash
npm install -g @faizkhairi/migra-cli
```

Requires Node.js 20 or later. The drivers for PostgreSQL (`pg`), MySQL
(`mysql2`) and SQLite (`better-sqlite3`) are included, so a global install
needs no driver of its own.

## Quick Start

```bash
# Initialize in your project
migra init

# Generate a migration
migra generate "create users table" --template create-table

# Edit the generated SQL file, then run it
migra up

# Check status
migra status

# Rollback
migra down
```

## Commands

| Command | Description |
|---|---|
| `migra init` | Create `migra.json` config and `migrations/` directory |
| `migra generate <desc>` | Generate a timestamped migration file |
| `migra up [--force]` | Run all pending migrations |
| `migra down [--yes] [--force]` | Rollback the last batch |
| `migra status` | Show applied vs pending migrations |
| `migra lint [paths...]` | Check migrations, `.sql` files or directories for risky MySQL DDL and DML (see below) |

A failure (no connection, a failing statement, a refused migration) prints
one message and exits 1. Add `--verbose` to any command to print the stack
trace as well; `DEBUG=knex:*` prints the queries Knex runs.

### Destructive migration safety

Before running a migration, `migra` scans its SQL for destructive statements
(`DROP DATABASE`/`DROP SCHEMA`, `DROP TABLE`, `DROP COLUMN`, `TRUNCATE`,
`DELETE FROM`, `ALTER TABLE ... DROP`). If any are found:

- In a TTY, you'll be asked to confirm before it runs.
- Outside a TTY (CI, scripts) it is refused and the process exits non-zero.
- Pass `--force` (or `-f`) to `up`/`down` to skip the prompt and run anyway.

This applies to both `up` and `down`: a `DOWN` section that drops what its
`UP` created is destructive too, and needs `--force` (or confirmation) the
same as any other destructive statement.

The scan works per statement and ignores comments (`--`, `/* */`, and `#` on
MySQL) and the content of quoted strings, so `-- DROP TABLE users` in a note
does not trigger it, while a `DROP` and `TABLE` split over two lines does.
Each statement gives at most one warning, and line numbers point into the
migration file. MySQL executable comments (`/*!50001 ... */`) and MariaDB
ones (`/*M!100100 ... */`) are scanned as code, because the server runs them.

Two cases look inside strings, because the server may run that text too:

- A string in a statement that can execute it as SQL (`PREPARE`, `SET`,
  `EXECUTE`, `DO`, `CREATE FUNCTION`/`PROCEDURE`) is scanned as SQL, so
  `SET @s = 'DROP TABLE t'; PREPARE st FROM @s;` is caught. Adjacent
  literals (`'DROP ' 'TABLE t'`) are joined first, as the server joins them.
  A string in an `INSERT` or `UPDATE` is data and is not.
- If the SQL ends inside an unclosed quote or comment (for example a
  backslash escape that the server does not honour), the raw text of that
  last statement is scanned as well, so a `DROP` after it is not hidden.
- On MySQL and unknown clients the file is also read with backslash escapes
  off, because a server in `NO_BACKSLASH_ESCAPES` mode ends `'C:\'` at its
  second quote and runs what follows. A statement that only exists in that
  reading (it starts inside a string of the default reading) is checked
  too. Ordinary data such as `'Can\'t log in'` does not trigger it; a false
  alarm needs a semicolon inside such a string followed by a destructive
  statement, as in `'it\'s; DROP TABLE x is bad'`.

The scan cannot see SQL built at run time any other way (string
concatenation in a stored procedure, a `CALL` to a routine that drops
something). The `DELIMITER` command is not supported: it
belongs to the mysql command-line client, not to the server, so a file that
needs it does not run through `migra` in any case, and the scanner splits
such a file on the inner semicolons. (`migra lint` honours it in plain
`.sql` files, which it reads but does not run.)

### Transactions and DDL

Each migration's statements run one at a time inside a single database
transaction, followed by its `migra_migrations` tracking row. The SQL is
split with the same comment- and quote-aware rules as the safety check, so
no driver needs a multi-statement option (such as `multipleStatements` for
`mysql2`). A trigger or routine body (`BEGIN ... END`) is sent as one
statement, so `DELIMITER` is not needed. A PostgreSQL dollar-quoted body, or
a semicolon inside parentheses (a multi-action `CREATE RULE`), never splits a
statement. Inside a trigger or routine body, write a column named `begin`,
`end` or `case` qualified (`NEW.end`) or quoted, so it is not read as a block
keyword. When a statement fails, the error names the file, the
section, the statement's line in the file and the statement itself.

On **PostgreSQL** and **SQLite**, DDL is transactional: a failure partway
through (a bad statement, or the tracking insert itself) leaves nothing of
the migration applied. A PostgreSQL statement that cannot run inside a
transaction, such as `CREATE INDEX CONCURRENTLY`, fails.

On **MySQL**, each DDL statement (`CREATE`, `ALTER`, `DROP`, `RENAME`,
`TRUNCATE` and others) commits implicitly before and after it runs. It
cannot be rolled back, and it also commits the statements that ran before
it. So when a statement fails after a DDL statement has run, everything up
to that DDL statement stays applied and the migration is not recorded; the
error says so. `migra lint` warns about such files (`non-atomic-ddl`).
Prefer one DDL statement per MySQL migration, or write SQL that can safely
run again (`CREATE TABLE IF NOT EXISTS`).

### MySQL lint

Background and worked examples: [Linting MySQL migrations before they lock a table](docs/mysql-migration-lint.md).

```bash
migra lint                         # pending migrations (reads the tracking table, read-only)
migra lint --all                   # every file in migrationsDir, no database needed
migra lint migrations/2026*.sql    # specific files (your shell expands the glob)
migra lint prisma/migrations       # a directory: every .sql file under it
migra lint db/cleanup.sql --strict # plain SQL, destructive statements as errors
migra lint --all --mysql-version 8.0.35 --format json
```

`migra lint` reads the SQL only (it does not see your live schema) and
checks it against the MySQL 8.0 and 8.4 reference manual ("Online DDL
Operations", "Online DDL Performance and Concurrency", the ALTER TABLE,
CREATE INDEX and DROP INDEX grammar, and "Statements That Cause an Implicit
Commit"). With paths it needs no `migra.json`. The exit code is 1 when any
`error` finding remains, 2 when linting could not run (unknown option or
bad value, missing file, a directory with no `.sql` file in it, files given
together with `--all`, no database for the pending list), and 0 otherwise.

#### What it reads

- A Prisma `migration.sql` is always plain SQL, checked as one script with
  no section rules.
- A file directly in `migrationsDir` is a migra migration: both sections are
  checked, the section rules apply, and a missing `-- UP` is reported.
- Any other file is a migra migration only when a `-- UP` marker line comes
  before every statement (comments and blank lines may precede it). A marker
  inside a string or a block comment does not count.
- Every other file is plain SQL, and every statement in it is linted, even
  below a line that looks like a marker.
- A file is read as UTF-8, or as UTF-16 when it starts with a byte order mark
  (what Windows PowerShell 5.1 writes for `>`). `migra up` reads UTF-8 only,
  so save a migra migration as UTF-8.
- A directory is walked for `.sql` files, in sorted order, skipping
  `node_modules` and directories whose name starts with a dot. Symbolic
  links are followed, and each real directory is walked once.

Statements are split with the same comment- and quote-aware tokenizer as
`migra up`, so a semicolon in a string or a quoted identifier never splits a
statement, and `DROP TABLE` in a comment or a string never triggers a rule.
Plain SQL also honours the mysql client's `DELIMITER` command at the start
of a line and of a statement, read as the client reads it (the first
argument, without quotes; the rest of the line is ignored; an empty
argument keeps the old delimiter), so a routine
written for the mysql client is read as one statement, ending at the custom
delimiter. Migra migrations do not, because `migra up`
does not (see Destructive migration safety).

#### Rules

| Rule | Level | Flags |
|---|---|---|
| [`missing-up-section`](#missing-up-section) | error | no line that is only `-- UP`: `migra up` refuses the file, and nothing in it is linted |
| [`ambiguous-section-marker`](#ambiguous-section-marker) | error | a line that looks like a marker but is not one (`-- DOWN: rollback`, `--- DOWN`; see Migration File Format): `migra up` refuses the file rather than guess where UP ends |
| [`mysql-unsupported-if-exists`](#mysql-unsupported-if-exists) | error | `ADD COLUMN IF NOT EXISTS`, `DROP COLUMN IF EXISTS`, `CREATE INDEX IF NOT EXISTS`, `DROP INDEX IF EXISTS` and similar: MariaDB syntax that MySQL rejects |
| [`unbounded-dml`](#unbounded-dml) | error | `UPDATE` or `DELETE` with no `WHERE` clause, even with a `LIMIT` |
| [`explicit-blocking-ddl`](#explicit-blocking-ddl) | error | `ALGORITHM=COPY`, `LOCK=SHARED` or `LOCK=EXCLUSIVE` named on `ALTER TABLE` / `CREATE INDEX`: writes are blocked for the whole statement |
| [`blocking-drop-primary-key`](#blocking-drop-primary-key) | error | `DROP PRIMARY KEY` without `ADD PRIMARY KEY` in the same statement (COPY only) |
| [`blocking-add-foreign-key`](#blocking-add-foreign-key) | error | `ADD FOREIGN KEY` while `foreign_key_checks` is on (COPY only); a preceding `SET foreign_key_checks = 0` clears it |
| [`blocking-convert-charset`](#blocking-convert-charset) | error | `CONVERT TO CHARACTER SET` (rebuilds, no concurrent DML) |
| [`blocking-fulltext-index`](#blocking-fulltext-index) | error | adding a `FULLTEXT` index (no concurrent DML) |
| [`blocking-spatial-index`](#blocking-spatial-index) | error | adding a `SPATIAL` index (no concurrent DML) |
| [`blocking-auto-increment-column`](#blocking-auto-increment-column) | error | adding an `AUTO_INCREMENT` column (no concurrent DML) |
| [`blocking-stored-generated-column`](#blocking-stored-generated-column) | error | adding a `STORED` generated column (COPY only) |
| [`blocking-partition-change`](#blocking-partition-change) | error | `PARTITION BY`, `REMOVE PARTITIONING`, `COALESCE`, `REORGANIZE`, `REBUILD` or `OPTIMIZE PARTITION` (no concurrent DML) |
| [`destructive`](#destructive) | warning | `DROP TABLE`, `DROP DATABASE` / `SCHEMA`, `TRUNCATE`, and `DROP COLUMN` / `DROP PARTITION` / `TRUNCATE PARTITION` in `ALTER TABLE`; an error with `--strict` |
| [`rename-table`](#rename-table) | warning | `RENAME TABLE` and `ALTER TABLE ... RENAME` of a table the file did not create: code that uses the old name fails |
| [`column-definition-change`](#column-definition-change) | warning | `MODIFY` / `CHANGE`: a type change copies the table, a NULL/NOT NULL change rebuilds it |
| [`table-rebuild`](#table-rebuild) | warning | `ADD PRIMARY KEY`, `ROW_FORMAT`, `FORCE`, `ENGINE=`; `ADD COLUMN` before 8.0.12; `ADD COLUMN ... FIRST/AFTER` and `DROP COLUMN` before 8.0.29; `ADD COLUMN` / `DROP COLUMN` with `ALGORITHM=INPLACE` on any version |
| [`non-atomic-ddl`](#non-atomic-ddl) | warning | a section with more than one statement where at least one is DDL: MySQL commits before and after each DDL statement |
| [`missing-down-section`](#missing-down-section) | warning | no line that is only `-- DOWN`: `migra down` cannot roll the migration back |
| [`empty-section`](#empty-section) | warning | an UP or DOWN section with only comments (a new `blank` template): `migra up` or `migra down` refuses it until it has SQL |
| [`non-idempotent`](#non-idempotent) | info | `CREATE TABLE` without `IF NOT EXISTS`, or `CREATE INDEX`, in a file or section whose other statements are written to run again |
| [`no-algorithm-lock`](#no-algorithm-lock) | info | `ALTER TABLE` / `CREATE INDEX` without `ALGORITHM=` or `LOCK=`; the message names the clause to add |
| [`unknown-suppression`](#unknown-suppression) | warning | a suppression comment that names something that is not a rule id |

Section rules (`missing-up-section`, `ambiguous-section-marker`,
`missing-down-section`, `empty-section`) and `non-atomic-ddl` apply to migra
migrations only. `destructive` and `rename-table` are not reported in a DOWN
section, where undoing UP is the point.

A table created earlier in the same file or section with a plain
`CREATE TABLE` is new and empty, so the rules about locking or rewriting a
live table (`unbounded-dml`, `explicit-blocking-ddl`, the `blocking-*` rules,
`column-definition-change`, `table-rebuild`, `no-algorithm-lock`) skip a statement that touches only
that table, and a Prisma init migration lints clean. `CREATE TABLE IF NOT EXISTS` does not count, because the table
may already exist, and neither does a `CREATE TABLE` that copies rows in
(`SELECT`, `TABLE t` or `VALUES`, with or without `AS`), has a `UNION=(...)`
option, or keeps its rows elsewhere (`ENGINE=FEDERATED` or `CONNECTION=`,
also when set by a later `ALTER TABLE`).

An `INSERT`, `REPLACE`, `LOAD DATA` or `LOAD XML` into a new table, including
`INSERT ... VALUES` with literal rows, ends its empty status: an `UPDATE` or
`DELETE` with no `WHERE` on it is reported again, while the lock and rebuild
rules still skip it. Rows written by a trigger, a routine call or a prepared
statement are not seen.

A later `DROP TABLE` or rename ends the exemption for the old name; renaming
a new table carries it, empty or not, to the new name, pair by pair, except
onto a name that a table in use gave up earlier in the file (a swap). A
table created under such a name keeps it only until rows are written into it.
The exemption is granted by exact name, case included.
`EXCHANGE PARTITION` and `UNION=` end it for the tables involved. `USE`
ends it for every unqualified name. A schema-qualified table is matched by its
qualified name: `archive.users` is not `users`, and neither is the single
quoted name `` `archive.users` ``. `mysql-unsupported-if-exists` and
`destructive` still apply to new tables.

Naming the algorithm turns a silent fallback into an error at run time:
with `ALGORITHM=INSTANT` or `LOCK=NONE` the server refuses an operation it
cannot run that way instead of blocking writes (`ALGORITHM=INPLACE` does the
same for the COPY-only operations). When the operation is one the server is
certain to refuse that way (for example `DROP PRIMARY KEY, ALGORITHM=INPLACE`
or `CONVERT TO CHARACTER SET ..., LOCK=NONE`), its rule still fires as an
error whose message starts with "MySQL refuses this statement as written",
because the migration would fail. For `MODIFY`/`CHANGE`, where only the live
schema tells whether the server would refuse, the warning goes quiet.
`ALGORITHM=DEFAULT` and `LOCK=DEFAULT` count as not naming one.

`no-algorithm-lock` names the clause the manual allows for every operation
in the statement: `ALGORITHM=INSTANT` when all of them are instant on the
target version (`ADD COLUMN` on 8.0.29 or later, `RENAME TO`, setting a
default), `ALGORITHM=INPLACE, LOCK=NONE` when all of them run in place with
concurrent DML (`ADD INDEX`, `DROP INDEX`), and `LOCK=NONE` when they mix.
When an operation allows neither, or depends on the live schema
(`MODIFY` / `CHANGE`), the message stays generic.

Not covered (no rule yet): `ORDER BY` (rebuild), `ADD PARTITION` (its cost
depends on the partitioning type), `DISCARD` / `IMPORT PARTITION`, and
anything that depends on the live schema, such as whether `MODIFY` really
changes the type, or how many rows a table holds. `non-atomic-ddl` also
fires on a `CREATE TABLE` followed by seed `INSERT`s, which is a real risk
(a failed insert leaves the table behind and the migration unrecorded) but
often an accepted one: `--ignore non-atomic-ddl` if so.

#### Suppressing a finding

A comment line naming one or more rules turns them off for the statement
that starts on the next line:

```sql
-- migra-lint-disable-next-line destructive
DROP TABLE legacy_sessions;

-- migra-lint-disable-next-line unbounded-dml: settings holds one row
UPDATE settings SET theme = 'light';
```

The rule ids are required, separated by commas or spaces; a reason goes after
a colon. A word before the colon that is not a rule id is reported as
`unknown-suppression`. The directive must be a real line comment: inside a
string or a `/* */` block comment, or written `--` with no space after it
(which MySQL does not read as a comment), it does nothing.
`--ignore` turns a rule off for every file instead.

#### Options

- `--mysql-version <x.y.z>`: target server version for the version-gated
  rules (default `8.0.0`, the most conservative; set your real version).
- `--format text|json|sarif`: text prints each finding with its fix. JSON
  output is always
  `{ mysqlVersion, files, findings, summary: { errors, warnings, info } }`,
  each finding with file, line, section (`up`, `down`, or `file` for plain
  SQL), rule, severity, message and hint. The MySQL-only notice adds
  `client`, `mysqlOnly` and `message`. When linting cannot run, the output
  is `{ "error": "..." }` and the exit code is 2 (an unknown option is
  reported as plain text on stderr, also with exit 2). SARIF is described
  below.
- `--strict`: report `destructive` as an error, so a drop fails the run.
- `--ignore <rule,rule>`: skip rules, e.g. `explicit-blocking-ddl` for an
  intentional `ALGORITHM=COPY` on a small table.
- `--all`: lint every migration file without connecting to the database.

With a `pg` or `better-sqlite3` client in `migra.json`, `migra lint` prints
that its rules cover MySQL only and exits 0.

#### SARIF and GitHub code scanning

`--format sarif` writes a SARIF 2.1.0 log to stdout: one rule per lint rule
(with its level, summary, fix and a link to its section below) and one
result per finding, with a forward-slash path relative to the repository
root and a 1-based line. When linting cannot run, the error goes to stderr
only and the exit code is 2, so stdout never holds a half-written log.

The workflow below uses the published package. `--format sarif` needs 2.2.0
or later.

```yaml
name: migration lint

on:
  pull_request:

permissions:
  contents: read

jobs:
  migra-lint:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      security-events: write # upload-sarif needs this
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: 22

      - name: Lint migrations
        run: npx --yes @faizkhairi/migra-cli lint prisma/migrations --mysql-version 8.0.35 --format sarif > migra-lint.sarif

      - name: Upload SARIF to code scanning
        if: ${{ !cancelled() }} # upload even when error findings fail the lint step
        uses: github/codeql-action/upload-sarif@536ab0cf61cdc964bbc218ac93b5274e7c297b2c # v4.39.7
        with:
          sarif_file: migra-lint.sarif
          category: migra-lint
```

Findings then show up under **Security > Code scanning** and as annotations
on the pull request. Without code scanning, drop the upload step and the
SARIF flag: the text output and exit code 1 fail the job on any error.

#### Rule reference

Section numbers are from the MySQL 8.0 Reference Manual; the 8.4 manual has
the same sections under other numbers.

#### `missing-up-section`

No line that is only `-- UP`, so `migra up` refuses the file and nothing in
it is linted. Fix: add a line that is only `-- UP` above the forward SQL.

#### `ambiguous-section-marker`

A line such as `-- DOWN: note` or `--- DOWN` looks like a marker but is not
one. Fix: put the marker alone on its line and any note on a comment line
of its own.

#### `mysql-unsupported-if-exists`

Source: 15.1.9 "ALTER TABLE Statement" (no `IF [NOT] EXISTS` for column or
index clauses) and the CREATE INDEX and DROP INDEX grammar. Fix: remove the
clause; to make the change safe to run again, check `information_schema`
first.

#### `unbounded-dml`

An `UPDATE` or `DELETE` with no top-level `WHERE` changes every row. A
`WHERE` inside a subquery does not count. Inner joins count as a filter
when each has its own `ON` or `USING` (or is a `NATURAL JOIN`). A `LEFT` or
`RIGHT` join filters nothing, and a comma join or an inner join with no
condition pairs every row, so the statement is still flagged. A join
written in parentheses (`UPDATE (a JOIN b ON ...)`) is not recognised and
is flagged too. Fix: add a `WHERE` clause, or suppress the line when every
row is meant.

#### `explicit-blocking-ddl`

Source: 17.12.2 "Online DDL Performance and Concurrency" (`LOCK=SHARED`
blocks DML, `LOCK=EXCLUSIVE` blocks queries and DML). Fix: use
`ALGORITHM=INPLACE, LOCK=NONE` or `ALGORITHM=INSTANT` where the operation
allows it; keep the blocking clause only for a table small enough to lock.

#### `blocking-drop-primary-key`

Source: 17.12.1 "Online DDL Operations", primary key operations (dropping a
primary key is COPY only). Fix: drop and add the primary key in the same
`ALTER TABLE`, which runs in place with concurrent DML.

#### `blocking-add-foreign-key`

Source: 17.12.1, foreign key operations (INPLACE only with
`foreign_key_checks` disabled). Fix: `SET foreign_key_checks = 0` before
the `ALTER TABLE` and back to 1 after it, once the existing rows are known
to be consistent.

#### `blocking-convert-charset`

Source: 17.12.1, table operations ("Converting a character set": rebuilds,
no concurrent DML). Fix: a maintenance window or an online schema change
tool.

#### `blocking-fulltext-index`

Source: 17.12.1, index operations ("Adding a FULLTEXT index": no concurrent
DML; the first one rebuilds the table). Fix: a maintenance window or an
online schema change tool.

#### `blocking-spatial-index`

Source: 17.12.1, index operations ("Adding a SPATIAL index": no concurrent
DML). Fix: a maintenance window or an online schema change tool.

#### `blocking-auto-increment-column`

Source: 17.12.1, column operations (an auto-increment column needs at least
`ALGORITHM=INPLACE, LOCK=SHARED`). Fix: a maintenance window or an online
schema change tool.

#### `blocking-stored-generated-column`

Source: 17.12.1, generated column operations ("Adding a STORED column": not
instant, not in place, no concurrent DML). Fix: add it as a `VIRTUAL`
column (instant), with an index on it if you need one.

#### `blocking-partition-change`

Source: 17.12.1, partitioning operations (`PARTITION BY` and
`REMOVE PARTITIONING` are COPY only; `COALESCE`, `REORGANIZE`, `REBUILD`
and `OPTIMIZE PARTITION` permit no concurrent DML). Fix: a maintenance
window or an online schema change tool.

#### `destructive`

Dropped tables, databases, columns and partitions, and truncated data, are
gone: a rollback cannot bring them back. Fix: back the data up or rename
instead of dropping; once the drop is intended, suppress the line.

#### `rename-table`

A renamed table is gone under its old name as soon as the statement runs,
while application code already deployed may still use it. Fix: ship code that
works with both names first, or leave a view under the old name; once the
rename is intended, suppress the line.

#### `column-definition-change`

Source: 17.12.1, column operations (changing the data type is COPY only;
NULL / NOT NULL rebuilds in place with concurrent DML). Fix: add
`ALGORITHM=INPLACE, LOCK=NONE`, so MySQL refuses a change that would copy
the table.

#### `table-rebuild`

Source: 17.12.1, primary key, column and table operations (adding a primary
key, `ROW_FORMAT`, `FORCE`, a null rebuild; `ADD COLUMN` and `DROP COLUMN`
on versions or algorithms without INSTANT). Fix: run it when the table is
quiet, or use `ALGORITHM=INSTANT` where the operation and version allow it.

#### `non-atomic-ddl`

Source: 15.3.3 "Statements That Cause an Implicit Commit". Fix: one DDL
statement per migration, or SQL that is safe to run again.

#### `missing-down-section`

No line that is only `-- DOWN`, so `migra down` cannot roll back. Fix: add
`-- DOWN` followed by the SQL that undoes UP.

#### `empty-section`

An UP or DOWN section with only comments. Fix: write the SQL, or delete the
file.

#### `non-idempotent`

Fires only where the file or section already shows it is meant to run again
(`CREATE ... IF NOT EXISTS`, `CREATE OR REPLACE`, `DROP ... IF EXISTS`,
`INSERT IGNORE`, `ON DUPLICATE KEY UPDATE`), and skips a `CREATE TABLE`
whose table an earlier `DROP TABLE IF EXISTS` in the same place drops. Fix: `CREATE TABLE
IF NOT EXISTS`; for an index, check `information_schema.statistics` first
(MySQL has no `CREATE INDEX IF NOT EXISTS`) or keep it in a run-once
migration.

#### `no-algorithm-lock`

Source: 17.12.1 (which operations allow INSTANT, or INPLACE with concurrent
DML) and 17.12.2 (a `LOCK` clause less restrictive than the operation
permits makes the statement fail). Fix: add the clause the message names.

#### `unknown-suppression`

A `migra-lint-disable-next-line` comment names a word that is not a rule id,
usually a typo or a reason written without a colon. Fix: correct the id, or
put the reason after a colon.

### Generate Options

```bash
migra generate "add email index" --template add-index
```

Templates: `create-table`, `add-column`, `add-index`, `add-foreign-key`, `blank`

The SQL is written for the `client` in `migra.json`:

- `create-table`: the id column is `SERIAL` on PostgreSQL,
  `BIGINT UNSIGNED NOT NULL AUTO_INCREMENT` on MySQL (whose `SERIAL` adds a
  second, redundant unique index) and `INTEGER PRIMARY KEY` on SQLite (the
  only form that numbers new rows there).
- `add-index`: the rollback is `DROP INDEX name ON table` on MySQL, which has
  no `DROP INDEX IF EXISTS`.
- `add-foreign-key`: on MySQL it turns `foreign_key_checks` off around the
  `ALTER TABLE`, so the key is added without blocking writes, with a comment
  showing how to check the existing rows first (MySQL does not, with the
  checks off). SQLite cannot add a foreign key to an existing table, so
  `migra generate` refuses this template there and says why.
- `blank`: comments only. `migra up` refuses the file until it has SQL, and
  `migra lint` warns about it (`empty-section`).

## Configuration

`migra.json`:

```json
{
  "client": "better-sqlite3",
  "connection": "./dev.db",
  "migrationsDir": "./migrations"
}
```

### PostgreSQL

```json
{
  "client": "pg",
  "connection": "postgresql://user:pass@localhost:5432/mydb",
  "migrationsDir": "./migrations"
}
```

### MySQL

```json
{
  "client": "mysql2",
  "connection": "mysql://user:pass@localhost:3306/mydb",
  "migrationsDir": "./migrations"
}
```

## Migration File Format

Each marker must be a line of its own (`-- UP`, `-- DOWN`, any case,
surrounding spaces allowed), so a comment such as `-- Downstream jobs read
this` is just a comment.

A line that looks like a marker but is not one is refused rather than
guessed at, because reading it as a comment could run the rollback SQL as
part of UP. That covers punctuation after the word (`-- DOWN: rollback`,
`-- UP (create users)`), other spellings (`--- DOWN`, `-- ---- DOWN ----`,
`CREATE TABLE t (id INT); -- DOWN`), a second marker of the same kind, and
any `-- down ...` text when the file has no real `-- DOWN` (the same for UP).
A worded comment such as `-- Down the line we may split this` is fine when
the real marker is there, and so is anything above the first marker. The
check reads lines as text, so a marker-like line inside a block comment or
a string counts too. `migra up` refuses such a file and names the line;
`migra down` refuses only when the line sits in the DOWN section. Put the
marker alone on its line and any note on a comment line of its own.

A UTF-8 byte order mark at the start of the file is ignored. A file may put
DOWN before UP; each section ends where the other begins. End each statement
with a semicolon. A section with only comments is refused: running it would
record (or remove) the migration without changing anything.

```sql
-- UP
CREATE TABLE users (
  id SERIAL PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- DOWN
DROP TABLE IF EXISTS users;
```

## Project Structure

```
migra-cli/
├── src/
│   ├── index.ts              # CLI entry (Commander.js)
│   ├── types.ts              # TypeScript interfaces
│   ├── commands/
│   │   ├── init.ts           # Initialize project
│   │   ├── generate.ts       # Generate migration files
│   │   ├── up.ts             # Run pending migrations
│   │   ├── down.ts           # Rollback last batch
│   │   ├── status.ts         # Show migration status
│   │   └── lint.ts           # MySQL lint command
│   ├── core/
│   │   ├── migrator.ts       # Migration execution engine
│   │   ├── parser.ts         # SQL UP/DOWN parser
│   │   ├── safety.ts         # Destructive operation detector
│   │   ├── sql.ts            # Comment/quote-aware statement splitter
│   │   ├── lint.ts           # MySQL lint rules
│   │   ├── sarif.ts          # SARIF 2.1.0 output for migra lint
│   │   ├── prompt.ts         # Confirmation prompt
│   │   ├── errors.ts         # Error messages and --verbose
│   │   └── connection.ts     # Knex connection manager
│   └── templates/
│       └── index.ts          # SQL migration templates
└── tests/
    ├── parser.test.ts        # SQL parser tests
    ├── safety.test.ts        # Safety check tests
    ├── sql.test.ts           # Statement splitter tests
    ├── lint.test.ts          # MySQL lint rule tests
    ├── lint-rules.test.ts    # Data-loss, DML, idempotency rules and suppression
    ├── lint-command.test.ts  # migra lint exit codes and output
    ├── migrator.test.ts      # Full migration lifecycle (SQLite in-memory)
    ├── templates.test.ts     # Every template for every client
    ├── errors.test.ts        # Error messages
    └── cli.test.ts           # The CLI entry: exit codes and error output
```

## License

MIT
