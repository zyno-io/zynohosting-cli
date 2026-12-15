import { DatabaseClient, mapDatabaseSessionError } from '../api/database-client.js';
import { ManagerClient } from '../api/manager-client.js';
import { ConfigOverrides } from '../config.js';
import { CliError } from '../errors.js';
import { formatBytes, stripControlCharacters } from '../output.js';
import {
    DATABASE_QUERY_LIMITS,
    DatabaseCell,
    DatabaseQueryRequest,
    DatabaseQueryResult,
    DatabaseSchemaTableDetail,
    DatabaseSchemaTables,
    DatabaseSession
} from '../protocol.js';
import { managerClient } from './context.js';

export interface DatabaseCommandOptions extends ConfigOverrides {
    json?: boolean;
    /** Request timeout for `db schema`, in seconds. */
    timeoutSeconds?: number;
}

export interface QueryDatabaseOptions extends DatabaseCommandOptions {
    maxRows?: number;
    /** Time the query may run, in seconds. */
    queryTimeoutSeconds?: number;
}

/** The server's rule: 1 to 64 characters, no control characters. */
export function validateTableName(table: string): string {
    if (!table || [...table].length > 64 || /[\u0000-\u001f\u007f]/.test(table)) {
        throw new CliError('Table name must be 1–64 characters with no control characters', 2, 'invalid_table');
    }
    return table;
}

/** Validate and convert user-facing query options to the agent request. */
export function buildQueryRequest(sql: string, options: { maxRows?: number | undefined; timeoutSeconds?: number | undefined }): DatabaseQueryRequest {
    const invalid = (message: string) => new CliError(message, 2, 'invalid_query');
    if (!sql.trim()) throw invalid('SQL must not be empty');
    if (Buffer.byteLength(sql) > DATABASE_QUERY_LIMITS.sqlBytes) throw invalid(`SQL must be at most ${DATABASE_QUERY_LIMITS.sqlBytes} bytes`);
    if (sql.includes('\0')) throw invalid('SQL must not contain NUL');
    if (
        options.maxRows !== undefined &&
        (!Number.isInteger(options.maxRows) || options.maxRows < 1 || options.maxRows > DATABASE_QUERY_LIMITS.maxRows)
    ) {
        throw invalid(`Max rows must be 1–${DATABASE_QUERY_LIMITS.maxRows}`);
    }
    let timeoutMs: number | undefined;
    if (options.timeoutSeconds !== undefined) {
        timeoutMs = Math.round(options.timeoutSeconds * 1000);
        if (!Number.isFinite(timeoutMs) || timeoutMs < DATABASE_QUERY_LIMITS.minTimeoutMs || timeoutMs > DATABASE_QUERY_LIMITS.maxTimeoutMs) {
            throw invalid('Timeout must be between 0.1 and 30 seconds');
        }
    }
    return {
        sql,
        ...(options.maxRows !== undefined ? { maxRows: options.maxRows } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {})
    };
}

/**
 * Open (or re-open) the caller's database session and run `use` with it. Sessions are never revoked here: the server
 * hands the same session to every caller with the same owner, so revoking would end sessions other processes (such as a
 * running MCP server) are using. They expire on their own, at most an hour after they were created.
 */
export async function withDatabaseSession<T>(
    manager: ManagerClient,
    siteRef: string,
    requestTimeoutMs: number,
    use: (client: DatabaseClient, session: DatabaseSession) => Promise<T>
): Promise<T> {
    let session: DatabaseSession;
    try {
        session = await manager.createDatabaseSession(siteRef);
    } catch (error) {
        throw mapDatabaseSessionError(error);
    }
    return use(new DatabaseClient(session.endpoint, session.accessToken, requestTimeoutMs), session);
}

export async function queryDatabase(siteRef: string, sql: string, options: QueryDatabaseOptions): Promise<DatabaseQueryResult> {
    const request = buildQueryRequest(sql, { maxRows: options.maxRows, timeoutSeconds: options.queryTimeoutSeconds });
    const manager = await managerClient(options, 30_000);
    const result = await withDatabaseSession(manager, siteRef, (request.timeoutMs ?? DATABASE_QUERY_LIMITS.defaultTimeoutMs) + 15_000, client =>
        client.query(request)
    );
    if (options.json) process.stdout.write(`${JSON.stringify(result)}\n`);
    else {
        const output = formatQueryResult(result);
        process.stdout.write(output.stdout);
        process.stderr.write(output.stderr);
    }
    return result;
}

export async function schemaDatabase(
    siteRef: string,
    table: string | undefined,
    options: DatabaseCommandOptions
): Promise<DatabaseSchemaTables | DatabaseSchemaTableDetail> {
    if (table !== undefined) validateTableName(table);
    const manager = await managerClient(options, 30_000);
    const result = await withDatabaseSession(manager, siteRef, Math.max(1, options.timeoutSeconds ?? 60) * 1000, client => client.schema(table));
    if (options.json) process.stdout.write(`${JSON.stringify(result)}\n`);
    else {
        const output = formatSchema(result);
        process.stdout.write(output.stdout);
        process.stderr.write(output.stderr);
    }
    return result;
}

const MAX_CELL_WIDTH = 60;

/** One-line, terminal-safe text: control characters and line breaks become spaces or vanish. */
function compact(value: string, width = MAX_CELL_WIDTH): string {
    const text = stripControlCharacters(value.replace(/[\r\n\t]+/g, ' '));
    const chars = [...text];
    return chars.length > width ? `${chars.slice(0, width - 1).join('')}…` : text;
}

export function renderCell(cell: DatabaseCell): string {
    if (cell === null) return 'NULL';
    if (typeof cell === 'string') return compact(cell);
    if (typeof cell === 'number' || typeof cell === 'boolean') return String(cell);
    if ('$truncated' in cell) return `${compact(cell.text, MAX_CELL_WIDTH - 18)}… [truncated, ${cell.bytes} bytes]`;
    return `<binary ${cell.bytes} bytes${cell.truncated ? ', truncated' : ''}>`;
}

function table(headers: string[], rows: string[][]): string {
    const widths = headers.map((header, index) => Math.max([...header].length, ...rows.map(row => [...(row[index] ?? '')].length)));
    const line = (cells: string[]) =>
        cells
            .map((cell, index) => cell.padEnd(widths[index]!))
            .join('  ')
            .trimEnd();
    return [line(headers), line(widths.map(width => '-'.repeat(width))), ...rows.map(line)].join('\n');
}

/** A table on stdout; row count and truncation notes on stderr. */
export function formatQueryResult(result: DatabaseQueryResult): { stdout: string; stderr: string } {
    const headers = result.columns.map(column => compact(column.name) || '(unnamed)');
    const stdout = result.columns.length
        ? `${table(
              headers,
              result.rows.map(row => row.map(renderCell))
          )}\n`
        : '';
    const notes = [`(${result.rowCount} ${result.rowCount === 1 ? 'row' : 'rows'}, ${result.elapsedMs} ms)`];
    if (result.truncated) {
        notes.push(
            result.truncatedReason === 'max_bytes'
                ? 'Results truncated at the response size limit; select fewer columns or rows.'
                : 'Results truncated at the row limit; add a LIMIT, narrow the query, or raise --max-rows.'
        );
    }
    return { stdout, stderr: `${notes.join('\n')}\n` };
}

export function formatSchema(result: DatabaseSchemaTables | DatabaseSchemaTableDetail): { stdout: string; stderr: string } {
    if ('tables' in result) {
        const rows = result.tables.map(entry => [
            compact(entry.name),
            compact(entry.type),
            compact(entry.engine ?? ''),
            entry.estimatedRows === null ? '' : String(entry.estimatedRows),
            entry.dataBytes === null ? '' : formatBytes(entry.dataBytes + (entry.indexBytes ?? 0)),
            compact(entry.comment, 40)
        ]);
        return {
            stdout: rows.length ? `${table(['TABLE', 'TYPE', 'ENGINE', 'ROWS (EST.)', 'SIZE', 'COMMENT'], rows)}\n` : 'No tables.\n',
            stderr: result.truncated ? 'Table list truncated.\n' : ''
        };
    }
    const columns = table(
        ['COLUMN', 'TYPE', 'NULL', 'KEY', 'DEFAULT', 'EXTRA', 'COMMENT'],
        result.columns.map(column => [
            compact(column.name),
            compact(column.type),
            column.nullable ? 'YES' : 'NO',
            compact(column.key),
            column.default === null ? 'NULL' : compact(column.default, 30),
            compact(column.extra),
            compact(column.comment, 40)
        ])
    );
    const indexes = result.indexes.length
        ? `\n\nINDEXES\n${table(
              ['NAME', 'COLUMNS', 'UNIQUE'],
              result.indexes.map(index => [compact(index.name), index.columns.map(column => compact(column)).join(', '), index.unique ? 'YES' : 'NO'])
          )}`
        : '';
    return { stdout: `${compact(result.table)}\n\n${columns}${indexes}\n`, stderr: '' };
}
