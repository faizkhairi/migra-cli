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
- **MySQL lint**: `migra lint` flags ALTER TABLE operations that block writes or rebuild the table, and MariaDB-only syntax MySQL rejects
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
| `migra lint [files...]` | Check migrations for MySQL lock hazards (see below) |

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
such a file on the inner semicolons.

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

```bash
migra lint                         # pending migrations (reads the tracking table, read-only)
migra lint --all                   # every file in migrationsDir, no database needed
migra lint migrations/2026*.sql    # specific files (your shell expands the glob)
migra lint --all --mysql-version 8.0.35 --format json
```

`migra lint` reads the SQL only (it does not see your live schema) and
checks it against the MySQL 8.0 and 8.4 reference manual ("Online DDL
Operations", the ALTER TABLE, CREATE INDEX and DROP INDEX grammar, and
"Statements That Cause an Implicit Commit"). Both the `UP` and `DOWN`
sections are checked. The exit code is 1 when any `error` finding remains,
2 when linting could not run (unknown option or bad value, missing file, a directory instead
of a file, files given together with `--all`, no database for the pending
list), and 0 otherwise.

| Rule | Level | Flags |
|---|---|---|
| `missing-up-section` | error | no line that is only `-- UP`: `migra up` refuses the file, and nothing in it is linted |
| `ambiguous-section-marker` | error | a line that looks like a marker but is not one (`-- DOWN: rollback`, `--- DOWN`; see Migration File Format): `migra up` refuses the file rather than guess where UP ends |
| `mysql-unsupported-if-exists` | error | `ADD COLUMN IF NOT EXISTS`, `DROP COLUMN IF EXISTS`, `CREATE INDEX IF NOT EXISTS`, `DROP INDEX IF EXISTS` and similar: MariaDB syntax that MySQL rejects |
| `explicit-blocking-ddl` | error | `ALGORITHM=COPY`, `LOCK=SHARED` or `LOCK=EXCLUSIVE` named on `ALTER TABLE` / `CREATE INDEX`: writes are blocked for the whole statement |
| `blocking-drop-primary-key` | error | `DROP PRIMARY KEY` without `ADD PRIMARY KEY` in the same statement (COPY only) |
| `blocking-add-foreign-key` | error | `ADD FOREIGN KEY` while `foreign_key_checks` is on (COPY only); a preceding `SET foreign_key_checks = 0` clears it |
| `blocking-convert-charset` | error | `CONVERT TO CHARACTER SET` (rebuilds, no concurrent DML) |
| `blocking-fulltext-index` | error | adding a `FULLTEXT` index (no concurrent DML) |
| `blocking-auto-increment-column` | error | adding an `AUTO_INCREMENT` column (no concurrent DML) |
| `column-definition-change` | warning | `MODIFY` / `CHANGE`: a type change copies the table, a NULL/NOT NULL change rebuilds it |
| `table-rebuild` | warning | `ADD PRIMARY KEY`, `ROW_FORMAT`, `FORCE`, `ENGINE=`; `ADD COLUMN` before 8.0.12; `ADD COLUMN ... FIRST/AFTER` and `DROP COLUMN` before 8.0.29; `ADD COLUMN` / `DROP COLUMN` with `ALGORITHM=INPLACE` on any version |
| `non-atomic-ddl` | warning | a section with more than one statement where at least one is DDL: MySQL commits before and after each DDL statement |
| `missing-down-section` | warning | no line that is only `-- DOWN`: `migra down` cannot roll the migration back |
| `empty-section` | warning | an UP or DOWN section with only comments (a new `blank` template): `migra up` or `migra down` refuses it until it has SQL |
| `no-algorithm-lock` | info | `ALTER TABLE` / `CREATE INDEX` without `ALGORITHM=` or `LOCK=` |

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

Not covered (no rule yet): adding a `STORED` generated column (COPY),
`ORDER BY` (rebuild), and anything that depends on the live schema, such as
whether `MODIFY` really changes the type. `non-atomic-ddl` also fires on a
`CREATE TABLE` followed by seed `INSERT`s, which is a real risk (a failed
insert leaves the table behind and the migration unrecorded) but often an
accepted one: `--ignore non-atomic-ddl` if so.

Options:

- `--mysql-version <x.y.z>`: target server version for the version-gated
  rules (default `8.0.0`, the most conservative; set your real version).
- `--format text|json`: JSON output is always
  `{ mysqlVersion, files, findings, summary: { errors, warnings, info } }`,
  each finding with file, line, section, rule, severity and message. The
  MySQL-only notice adds `client`, `mysqlOnly` and `message`. When linting
  cannot run, the output is `{ "error": "..." }` and the exit code is 2
  (an unknown option is reported as plain text on stderr, also with exit 2).
- `--ignore <rule,rule>`: skip rules, e.g. `explicit-blocking-ddl` for an
  intentional `ALGORITHM=COPY` on a small table.
- `--all`: lint every migration file without connecting to the database.

With a `pg` or `better-sqlite3` client in `migra.json`, `migra lint` prints
that its rules cover MySQL only and exits 0.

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
    ├── lint-command.test.ts  # migra lint exit codes and output
    ├── migrator.test.ts      # Full migration lifecycle (SQLite in-memory)
    ├── templates.test.ts     # Every template for every client
    ├── errors.test.ts        # Error messages
    └── cli.test.ts           # The CLI entry: exit codes and error output
```

## License

MIT
