# Database

Database commands run SQL against a site’s MySQL database through the hosting agent. They need no database credentials: each command asks the manager for your query session on the site, runs, and leaves the session alone. The server gives every caller with the same owner the same session, so clients never revoke it; it expires on its own at most an hour after it was created, and a new one is opened when you next need it.

Database commands always act on the site’s one database; preview shares it. `db schema` and `db query` are read-only: the session’s database user can only `SELECT` and `SHOW VIEW`, and the agent accepts only statements that start with `SELECT`, `WITH`, `SHOW`, `DESCRIBE`, `EXPLAIN`, `TABLE`, or `VALUES`. Changing rows is a separate, deliberate flow: `db plan`, `db apply`, and `db exec` (see [Change rows](#change-rows)).

Reads need the `hosting.databaseRead` permission. Writes need `hosting.databaseRead` and `hosting.databaseWrite`. A deploy token cannot use either.

## Inspect the schema

List tables and views with type, engine, estimated rows, and size:

```bash
zynohosting db schema example.com
```

Describe one table, with its columns and indexes:

```bash
zynohosting db schema example.com wp_posts
```

| Option                | Purpose                                |
| --------------------- | -------------------------------------- |
| `--json`              | Emit one JSON document.                |
| `--timeout <seconds>` | Set the request timeout; default `60`. |

## Run a query

```bash
zynohosting db query example.com "SELECT ID, post_title FROM wp_posts WHERE post_status = 'publish' LIMIT 20"
zynohosting db query example.com "SELECT option_name, LENGTH(option_value) FROM wp_options ORDER BY 2 DESC LIMIT 10" --json
```

Quote the statement for your shell. Send one statement of at most 64 KiB.

| Option                | Purpose                                                                      |
| --------------------- | ---------------------------------------------------------------------------- |
| `--max-rows <count>`  | Most rows to return, 1 to 1000; default `200`.                               |
| `--timeout <seconds>` | Time the query may run, 0.1 to 30; default `10`. It is cancelled after that. |
| `--json`              | Emit the agent response (columns, rows, `truncated`) as JSON.                |

The default output is a table. Cells are shown on one line and cut at 60 characters, line breaks and control characters are removed, `NULL` is spelled out, text cells over 4 KiB show `[truncated, N bytes]`, and binary cells show `<binary N bytes>`. Use `--json` for exact values: truncated text is `{"$truncated": true, "text", "bytes"}` and binary is `{"$base64", "bytes", "truncated"}`. The row count goes to standard error, along with a note when the result stopped at the row limit or about 1 MiB.

Use `LIMIT`, `WHERE`, and specific columns. A site runs one database request at a time, and a hosting node limits how many run at once.

## Change rows

Only `INSERT`, `UPDATE`, `DELETE`, and `REPLACE` are accepted, one statement per call. There is no schema change (DDL), no `WITH`, and no optimizer hints or executable comments. Writes use a separate write session (15 minutes; a read session never writes), and a site runs one database request at a time.

The flow is plan, review, apply:

```bash
zynohosting db plan example.com --sql "UPDATE wp_options SET option_value = 'New name' WHERE option_name = 'blogname'"
zynohosting db apply example.com --sql "UPDATE wp_options SET option_value = 'New name' WHERE option_name = 'blogname'" --plan-token <token>
```

`db plan` runs the statement inside a transaction and rolls it back, so nothing changes. It prints how many rows matched (`affectedRows`) and, for an `UPDATE`, how many actually changed (`changedRows`), any MySQL warnings, a note on how `INSERT ... ON DUPLICATE KEY UPDATE` and `REPLACE` count rows, the database’s cascading foreign keys and triggers, and the exact `db apply` command. Rows changed by cascades or triggers are not part of the count.

`db apply` runs the identical statement again and commits only if it affects the same number of rows as the plan; otherwise it rolls back and reports `affected_rows_changed`. A plan token is single use, valid for 10 minutes, and bound to the statement text, so change nothing between plan and apply. Apply is never retried automatically.

`db exec` does both: it plans, shows the plan, asks for confirmation on a terminal, and applies. `--yes` skips the prompt. Without a terminal and without `--yes` it refuses and tells you to use `plan` and `apply` or pass `--yes`. With `--json` it needs `--yes` and prints `{ "plan": …, "result": … }`.

```bash
zynohosting db exec example.com --file fix-urls.sql
zynohosting db exec example.com --sql "DELETE FROM wp_postmeta WHERE meta_key = '_edit_lock' LIMIT 500" --yes
```

Give the statement with `--sql <statement>` or `--file <path>` (`-` reads standard input), never both.

| Option                 | Applies to        | Purpose                                                                                            |
| ---------------------- | ----------------- | -------------------------------------------------------------------------------------------------- |
| `--sql <statement>`    | plan, apply, exec | The statement.                                                                                     |
| `--file <path>`        | plan, apply, exec | Read the statement from a file.                                                                    |
| `--plan-token <token>` | apply             | The token `db plan` printed for this statement.                                                    |
| `--max-rows <count>`   | plan, exec        | Refuse if more rows match, 1 to 10000; default `1000`.                                             |
| `--timeout <seconds>`  | plan, apply, exec | Time the statement may run, 0.1 to 15; default `5`.                                                |
| `--allow-cascades`     | plan, exec        | Plan even though the database has cascading foreign keys or triggers. They are listed in the plan. |
| `-y, --yes`            | exec              | Apply without asking.                                                                              |
| `--json`               | all               | Emit the agent response as JSON.                                                                   |

Limits and rules:

- `UPDATE` and `DELETE` need a key in the `WHERE` clause or a `LIMIT` (safe updates); otherwise MySQL refuses and the error says so.
- The statement’s time limit is 15 seconds at most (default 5). If it times out before commit, nothing was applied.
- A plan is refused when more than `--max-rows` rows match (`too_many_rows`) or when the statement would scan far more rows than that (`statement_too_broad`).
- Every table must be InnoDB so the write can roll back (`non_transactional_tables`).
- When the database has cascading foreign keys (`CASCADE`, `SET NULL`) or any triggers, planning is refused (`cascades_present`) until you have reviewed them and pass `--allow-cascades`.
- Writes are refused while the site is over its storage quota (`database_writes_restricted`); reads still work.

If `db apply` fails with `apply_outcome_unknown` (or the connection drops during apply), the change may or may not have been committed. Check the data with `db query` before trying again.

## Export a dump

```bash
zynohosting db export example.com
zynohosting db export example.com --output backups/example.sql.gz --force --json
```

Downloads a gzip-compressed SQL dump of the whole database (tables, views, triggers, and data). The default file is `./<site>-<UTC timestamp>.sql.gz`. The command refuses to replace an existing file unless you pass `--force`, checking before the export starts. The dump is written to a temporary file in the same directory and moved into place only after it is verified complete; if the download fails, the temporary file is deleted. It prints the path and byte count (`--json` prints `site`, `exportId`, `path`, `bytes`). Needs `hosting.databaseRead`.

Each run creates a temporary read-only database user, and a site allows one export at a time, so the command never retries on its own. If the connection drops, wait until the earlier export's credential expires (about 35 minutes) or finishes, then run it again. The dump holds everything in the database, including personal data and credentials: keep the file private.

## Errors

| Message or code               | Meaning                                                                                                              |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `database_unavailable`        | Database access is not enabled yet, or this login cannot access the site.                                            |
| `database_connect_failed`     | The hosting agent could not connect to the site’s database; retry shortly.                                           |
| `database_session_expired`    | The session was revoked or expired; retrying opens a new one.                                                        |
| `invalid_table`               | The table name is not valid: 1 to 64 characters, no control characters.                                              |
| `no_database`                 | The site has no managed database.                                                                                    |
| `database_agent_unsupported`  | The site’s hosting agent does not support database queries yet.                                                      |
| `database_session_limit`      | Too many query sessions are open for the site; wait for one to expire.                                               |
| `statement_not_allowed`       | The statement is not allowed: not a read for `query`, not INSERT, UPDATE, DELETE, or REPLACE for `plan` and `apply`. |
| `query_failed`                | MySQL rejected the statement; the message includes MySQL’s error.                                                    |
| `query_busy`                  | Another request is running for the site, or the node is busy; retry shortly.                                         |
| `query_timeout`               | The query outlived its time limit and was cancelled (for `plan` and `apply`: timed out and was not applied).         |
| `table_not_found`             | `db schema` was given a table that does not exist.                                                                   |
| `write_failed`                | MySQL rejected the statement during `plan` or `apply`; the message includes MySQL’s error.                           |
| `database_write_unavailable`  | Writes are not enabled yet, or this login lacks `hosting.databaseWrite`.                                             |
| `database_writes_restricted`  | The site is over its storage quota; free space first.                                                                |
| `non_transactional_tables`    | Some tables are not InnoDB, so a write cannot roll back.                                                             |
| `cascades_present`            | The database has cascades or triggers; review them, then use `--allow-cascades`.                                     |
| `statement_too_broad`         | The statement would scan too many rows; narrow it.                                                                   |
| `too_many_rows`               | More rows match than `--max-rows`.                                                                                   |
| `affected_rows_changed`       | The count differed from the plan; rolled back. Plan again.                                                           |
| `plan_stale`                  | The cascades or triggers changed since the plan; rolled back. Plan again.                                            |
| `invalid_plan_token`          | The token is expired, used, or for different SQL. Plan again.                                                        |
| `apply_outcome_unknown`       | The write may or may not have been applied. Check with `db query`.                                                   |
| `database_export_unavailable` | `db export` is not enabled yet, or this login cannot access the site.                                                |
| `database_export_forbidden`   | The manager refused the export: missing `hosting.databaseRead`, or the site is not active.                           |
| `export_in_progress`          | An export is already running for the site; wait for it to finish or expire.                                          |
| `database_maintenance`        | Database maintenance is running; try again later.                                                                    |
| `destination_exists`          | The output file exists; pass `--force`.                                                                              |
| `network_error`               | The download was cut off; the incomplete file was deleted. Run the export again.                                     |
| `export_too_large`            | The dump reached the export size limit (measured before compression) and was cut off.                                |

## Permissions

| Operation               | Permission                                         |
| ----------------------- | -------------------------------------------------- |
| Schema and queries      | `hosting.databaseRead`                             |
| `export`                | `hosting.databaseRead`                             |
| `plan`, `apply`, `exec` | `hosting.databaseRead` and `hosting.databaseWrite` |
