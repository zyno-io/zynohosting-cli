# Database

Database commands run read-only SQL against a site’s MySQL database through the hosting agent. They need no database credentials: each command asks the manager for your query session on the site, runs, and leaves the session alone. The server gives every caller with the same owner the same session, so clients never revoke it; it expires on its own at most an hour after it was created, and a new one is opened when you next need it.

Database commands always act on the site’s one database; preview shares it. Access is read-only: the session’s database user can only `SELECT` and `SHOW VIEW`, and the agent accepts only statements that start with `SELECT`, `WITH`, `SHOW`, `DESCRIBE`, `EXPLAIN`, `TABLE`, or `VALUES`.

Database commands need the `hosting.databaseRead` permission. A deploy token cannot use them.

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

## Errors

| Message or code              | Meaning                                                                      |
| ---------------------------- | ---------------------------------------------------------------------------- |
| `database_unavailable`       | Database access is not enabled yet, or this login cannot access the site.    |
| `database_connect_failed`    | The hosting agent could not connect to the site’s database; retry shortly.   |
| `database_session_expired`   | The session was revoked or expired; retrying opens a new one.                |
| `invalid_table`              | The table name is not valid: 1 to 64 characters, no control characters.      |
| `no_database`                | The site has no managed database.                                            |
| `database_agent_unsupported` | The site’s hosting agent does not support database queries yet.              |
| `database_session_limit`     | Too many query sessions are open for the site; wait for one to expire.       |
| `statement_not_allowed`      | The statement does not start like a read.                                    |
| `query_failed`               | MySQL rejected the statement; the message includes MySQL’s error.            |
| `query_busy`                 | Another request is running for the site, or the node is busy; retry shortly. |
| `query_timeout`              | The query outlived its time limit and was cancelled.                         |
| `table_not_found`            | `db schema` was given a table that does not exist.                           |

## Permissions

| Operation          | Permission             |
| ------------------ | ---------------------- |
| Schema and queries | `hosting.databaseRead` |
