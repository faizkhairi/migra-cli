# Linting MySQL migrations before they lock a table

A schema change that takes milliseconds on a laptop can stop every write to a table in production. The SQL is identical; the rows and the waiting traffic are not.

I wrote `migra lint`, part of [migra-cli](../README.md), to read a migration and say which statements are likely to hurt. It reads SQL only and never needs the live schema. This page covers its checks, one exemption that was harder than the rules, and its limits.

## Three ways to run one ALTER

MySQL can carry out an `ALTER TABLE` with one of three algorithms:

- **INSTANT** does not rebuild the table.
- **INPLACE** works on the existing table. Many operations allow reads and writes while it runs, some rebuild the table anyway, and some, such as adding a `FULLTEXT` or `SPATIAL` index, block writes.
- **COPY** builds a new copy of the table row by row and blocks writes for the whole statement.

If you do not name an algorithm, the server picks one and can fall back from INSTANT to INPLACE to COPY without telling you. Naming it changes the failure mode. With `ALGORITHM=INSTANT` or `LOCK=NONE`, the server refuses an operation it cannot run that way, so the migration fails instead of stalling your writes.

The server version matters too. `ADD COLUMN` is instant by default from 8.0.12. Before 8.0.29, instant only adds a column at the end, so `ADD COLUMN ... AFTER` rebuilds, and so does `DROP COLUMN`. The linter takes the target through `--mysql-version` and assumes 8.0.0 if you give none, which is the most cautious choice. The operation by operation tables are in the MySQL 8.0 manual, section 17.12.1, [Online DDL Operations](https://dev.mysql.com/doc/refman/8.0/en/innodb-online-ddl-operations.html).

The other trap is syntax. If you learned on PostgreSQL or MariaDB, `ADD COLUMN IF NOT EXISTS` feels like the responsible way to write a migration. MySQL rejects it, along with `IF [NOT] EXISTS` on other column and index clauses:

```sql
ALTER TABLE users ADD COLUMN IF NOT EXISTS nickname VARCHAR(50);
```

```text
guard.sql
     1  error    mysql-unsupported-if-exists
        ADD COLUMN IF NOT EXISTS: MySQL's ALTER TABLE grammar has no IF [NOT] EXISTS for columns, indexes or constraints (MariaDB only). MySQL rejects the statement with a syntax error.
     1  warning  table-rebuild
        Rebuilds the table: ADD COLUMN (INSTANT is the default only from MySQL 8.0.12; target 8.0.0).
     1  info     no-algorithm-lock
        No ALGORITHM= or LOCK= clause. [...]
```

I trimmed the `fix:` lines and some other text from the findings.

## What it checks

The rules are one table, `RULES`, in [`lint.ts`](../src/core/lint.ts). There are three levels. An `error` makes the command exit 1; warnings and info do not.

Errors:

- `missing-up-section`: a migra migration with no `-- UP` line.
- `ambiguous-section-marker`: a line that looks like a section marker and is not one.
- `mysql-unsupported-if-exists`: MariaDB `IF [NOT] EXISTS` on a column or index.
- `explicit-blocking-ddl`: `ALGORITHM=COPY`, `LOCK=SHARED` or `LOCK=EXCLUSIVE`.
- `blocking-drop-primary-key`: dropping the primary key without adding one in the same statement.
- `blocking-add-foreign-key`: adding a foreign key while `foreign_key_checks` is on.
- `blocking-convert-charset`: `CONVERT TO CHARACTER SET`.
- `blocking-fulltext-index`: adding a `FULLTEXT` index.
- `blocking-spatial-index`: adding a `SPATIAL` index.
- `blocking-auto-increment-column`: adding an `AUTO_INCREMENT` column.
- `blocking-stored-generated-column`: adding a `STORED` generated column.
- `blocking-partition-change`: repartitioning, or coalescing, reorganizing, rebuilding or optimizing a partition.
- `unbounded-dml`: `UPDATE` or `DELETE` with no `WHERE` clause and no join that filters the rows.

Warnings:

- `column-definition-change`: `MODIFY` or `CHANGE`, which may copy or rebuild depending on the current column.
- `table-rebuild`: statements that rebuild the table while still allowing writes.
- `destructive`: dropped databases, tables, columns and partitions, and truncates, outside DOWN sections (an error with `--strict`).
- `rename-table`: renaming a table that running code may still use.
- `non-atomic-ddl`: several statements including DDL, which MySQL commits one by one.
- `missing-down-section`: nothing to roll back with.
- `empty-section`: a section holding only comments.
- `unknown-suppression`: a disable comment that names no real rule.

Info:

- `non-idempotent`: an unguarded create among statements written to be safe to run again.
- `no-algorithm-lock`: no algorithm or lock level named; where it can, the message says which to add.

`MODIFY` is only a warning because the SQL alone does not say whether you changed the type (a copy) or the nullability (a rebuild).

To accept one, put `-- migra-lint-disable-next-line <rule>: reason` on the line above the statement.

## The new-table exemption

A table created earlier in the same file (or the same UP or DOWN section) is empty and unused. Locking it blocks no one, so the lock and rebuild rules should stay quiet. Without this, the first migration of a project would be a wall of findings about tables that do not exist yet.

```sql
CREATE TABLE users_new (id INT PRIMARY KEY, email VARCHAR(255));
ALTER TABLE users_new ADD FULLTEXT INDEX ft_email (email);
```

```text
✓ new_table.sql

0 error(s), 0 warning(s), 0 info. Target MySQL 8.0.0.
```

"Created in this file" sounds like a set of names, but a name can stop meaning the empty table. The common case is a swap:

```sql
CREATE TABLE users_new (id INT PRIMARY KEY, email VARCHAR(255));
INSERT INTO users_new SELECT id, email FROM users;
ALTER TABLE users_new ADD FULLTEXT INDEX ft_email (email);
RENAME TABLE users TO users_old, users_new TO users;
ALTER TABLE users ADD FULLTEXT INDEX ft_email2 (email);
```

```text
swap.sql
     4  warning  rename-table
        Renaming users to users_old: application code that still uses the old name fails as soon as this runs.
     5  error    blocking-fulltext-index
        Adding a FULLTEXT index does not permit concurrent DML; the first one also rebuilds the table unless it has an FTS_DOC_ID column.
     5  info     no-algorithm-lock
        No ALGORITHM= or LOCK= clause: MySQL falls back from INSTANT to INPLACE to COPY without telling you. [...]
```

Line 3 is quiet: `users_new` has rows by then, but nothing reads it yet. Line 5 is not, because `users_new` was renamed onto a name that a live table had just given up. From that point it is the table your application uses. The rename on line 4 is reported for `users` only, since renaming the new table affects no running code.

So the linter tracks more than creation:

- **Which statement counts.** Only a plain `CREATE TABLE`. `IF NOT EXISTS` may find a table already in use. A create that copies rows in (`SELECT`, `TABLE t`, `VALUES`), one with `UNION=(...)`, and a `FEDERATED` or `CONNECTION=` table do not start empty.
- **Rows written later.** `INSERT`, `REPLACE`, `LOAD DATA` and `LOAD XML` end the empty state. After that an `UPDATE` with no `WHERE` is reported again, while the lock rules still skip the table, because it still has no traffic.
- **Drops and renames.** They end the exemption for the old name. A rename carries it to the new name, pair by pair in order, unless a table in use gave that name up.
- **`EXCHANGE PARTITION`** moves rows between two tables, so both lose it.
- **`USE`** changes what every unqualified name refers to, so all of those lose it.
- **Schema-qualified names** keep their schema: creating `archive.users` says nothing about `users`. In the other direction, when a drop or rename is in doubt, a name with no schema matches any schema and the exemption is removed.

Most doubtful cases are meant to go one way, because a lost exemption costs a finding you can suppress and a wrongly granted one hides a lock on a live table. `destructive` and `mysql-unsupported-if-exists` ignore the exemption entirely.

Writing this up turned up two cases that went the wrong way, both fixed in 2.2.1. A table created under a name a live table had just given up (`DROP TABLE users; CREATE TABLE users ...`) kept the lock exemption even after rows were copied into it; now it keeps it only while empty, because once it holds the data it also takes the traffic. And names were compared ignoring case, so on a case-sensitive server creating `Users` also exempted `users`. A grant now needs the exact name, case included, while a drop, rename or row write still matches any case, since those only take an exemption away.

## What review found

`migra up` has a separate safety check that asks for confirmation before destructive SQL, including `ALTER TABLE ... DROP <column>`. Its pattern for the table name was crude: any run of non-space characters. That missed some forms, such as a backticked name with no space after `TABLE`.

The fix was to reuse the linter's name grammar, which understands quoting and `schema.table`. A review then found that the stricter grammar had stopped SQLite's `[users]` from prompting at all. The old pattern had never known what brackets meant. It matched them by accident, and the accident was protecting people.

The fix, caught before release, is in [`safety.ts`](../src/core/safety.ts): run both patterns and prompt if either one reads a `DROP`. A later differential fuzz of 124,416 `ALTER TABLE ... DROP` inputs found no statement that used to prompt and no longer does ([recorded on the pull request](https://github.com/faizkhairi/migra-cli/pull/7#issuecomment-8018388724)).

The lesson I took: when a safety check gets a stricter parser, keep the old permissive pattern as a fallback. A better grammar adds matches you designed and silently removes matches you never knew you had. For a prompt that guards data, one extra question is cheaper than one missing one.

## Running it in CI

This is the workflow from the [README](../README.md#sarif-and-github-code-scanning). `--format sarif` needs migra-cli 2.2.0 or later.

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

A Prisma migrations folder works with no `migra.json`. Set `--mysql-version` to what you run. Without code scanning, drop the upload step, `--format sarif` and the redirect, and the exit code still fails the job on errors.

## Limits

This is a heuristic linter built on a small lexer ([`sql.ts`](../src/core/sql.ts)), not a SQL parser, and a clean run is not proof that a migration is safe.

- It does not see your schema or your data. It cannot tell a ten row table from a very large one.
- Rows written by a trigger, a routine call or a prepared statement are not seen, so a new table can look emptier than it is.
- SQL built at run time is invisible to the lint rules. `SET @s = 'ALTER TABLE users ADD FULLTEXT INDEX ft (email)'` followed by `PREPARE` and `EXECUTE` lints clean.
- Some operations have no rule yet, including `ORDER BY`, `ADD PARTITION` and `DISCARD` or `IMPORT PARTITION`.
- The rules cover MySQL only. With a PostgreSQL or SQLite client in `migra.json`, the command says so and checks nothing.

For a large or busy table, rehearse the statement on a copy of realistic size.
