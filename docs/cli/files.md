# Individual files

File commands operate on regular files relative to a site’s document root. They are useful for targeted inspection and small changes that do not need a full directory synchronization.

File commands always act on **production**. They cannot read or change the [preview slot](../guide/preview); change the project and run `deploy --preview` instead.

## List files

List one directory:

```bash
zynohosting files list example.com
zynohosting files list example.com wp-content/themes
```

List a complete subtree:

```bash
zynohosting files list example.com wp-content/themes --recursive
```

Options:

| Option                | Purpose                                 |
| --------------------- | --------------------------------------- |
| `-r`, `--recursive`   | Include the complete subtree.           |
| `--json`              | Emit one JSON document.                 |
| `--timeout <seconds>` | Set the request timeout; default `600`. |

Listings report regular files, directories, symbolic links, and other entry types as metadata. The agent never follows symbolic links.

## Search file contents

Search runs on the hosting agent with ripgrep, so nothing is downloaded. The pattern is a regular expression (Rust syntax, linear time) unless you pass `--fixed-strings`.

```bash
zynohosting files search example.com 'add_action\(' wp-content/themes/mytheme --glob '*.php'
zynohosting files search example.com 'old-domain.com' -F -i -C 2
zynohosting files search example.com 'TODO' src --files-with-matches
```

Narrow the path and globs first: searches are rate limited per site and results can be truncated.

| Option                       | Purpose                                                                                        |
| ---------------------------- | ---------------------------------------------------------------------------------------------- |
| `-F`, `--fixed-strings`      | Treat the pattern as literal text.                                                             |
| `-i`, `--ignore-case`        | Match case-insensitively.                                                                      |
| `-g`, `--glob <glob>`        | Restrict paths, relative to the search path; prefix with `!` to exclude. Repeatable, up to 32. |
| `--no-default-excludes`      | Also search cache, upload, vendor, VCS, log, archive, minified, and source-map files.          |
| `--include-sensitive`        | Also search `wp-config.php`, `.env` files, keys, `.htpasswd`, `.user.ini`, and `auth.json`.    |
| `-l`, `--files-with-matches` | Print only the paths of matching files.                                                        |
| `-c`, `--count`              | Print the number of matching lines per file. Cannot be combined with `-l`.                     |
| `-C`, `--context <n>`        | Lines of context around each match, 0 to 5.                                                    |
| `--max <n>`                  | Maximum matching lines (or files with `-l`/`-c`), 1 to 1000; default 200.                      |
| `--json`                     | Emit the agent response as one JSON document.                                                  |
| `--timeout <seconds>`        | Set the request timeout; default `600`.                                                        |

Output is `path:line:text`. Context lines use `path-line-text`, with `--` between separate groups. `-l` prints one path per line and `-c` prints `path:count`. A truncation note and any warnings go to standard error. Control characters in file text are removed before printing.

Secrets files are skipped by default because search puts file content straight into an agent's context; pass `--include-sensitive` only when you need them.

Search needs a hosting agent that supports it; otherwise the command fails with `search_unsupported`.

## Download one file

```bash
zynohosting files get example.com index.html --output ./index.html
```

Use `--force` to replace an existing local destination. Use `--output -` to stream bytes to standard output; `--json` cannot be combined with standard-output file bytes.

The download accepts regular files only and is written atomically to the local destination.

## Create or replace a file

```bash
zynohosting files put example.com ./index.html index.html
```

Require a new remote path:

```bash
zynohosting files put example.com ./robots.txt robots.txt --create
```

`--create` maps to a create-only precondition. The command fails instead of replacing an existing file.

## Use ETag preconditions

Every file listing and successful write returns an ETag. Use it to ensure the remote file has not changed since you inspected it:

```bash
zynohosting files put example.com ./index.html index.html \
  --etag '"etag-from-list"'
```

A stale ETag fails with `precondition_failed`; the newer remote file remains untouched.

## Delete a file

Interactive deletion asks for confirmation:

```bash
zynohosting files rm example.com obsolete.html
```

For reviewed automation, use `--yes` and preferably an ETag:

```bash
zynohosting files rm example.com obsolete.html \
  --etag '"etag-from-list"' \
  --yes
```

`files delete` is an alias for `files rm`.

## Cache invalidation

After a successful upload or deletion, the CLI asks the Hosting Manager to invalidate the site cache. A mutation is reported separately if it applied but cache invalidation could not be queued.

## Path rules

Remote paths are UTF-8 and relative to the site document root. The client and node agent reject:

- absolute paths;
- empty path components, `.` and `..`;
- backslashes and control characters;
- symbolic-link traversal;
- non-regular-file reads, writes, and deletes.

See the [Safety model](../reference/safety) for the complete isolation design.

## Permissions

| Operation                  | Permission            |
| -------------------------- | --------------------- |
| List, search, and download | `hosting.filesRead`   |
| Create and replace         | `hosting.filesWrite`  |
| Delete                     | `hosting.filesDelete` |
