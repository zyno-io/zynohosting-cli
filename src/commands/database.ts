import { readFile } from 'node:fs/promises';

import { DatabaseClient, mapDatabaseSessionError } from '../api/database-client.js';
import { ManagerClient } from '../api/manager-client.js';
import { ConfigOverrides } from '../config.js';
import { CliError } from '../errors.js';
import { formatBytes, Output, stripControlCharacters } from '../output.js';
import {
    DATABASE_QUERY_LIMITS,
    DATABASE_WRITE_LIMITS,
    DatabaseAccess,
    DatabaseApplyRequest,
    DatabaseApplyResult,
    DatabaseCell,
    DatabasePlanRequest,
    DatabasePlanResult,
    DatabaseSideEffect,
    DatabaseWarning,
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
    use: (client: DatabaseClient, session: DatabaseSession) => Promise<T>,
    access: DatabaseAccess = 'read'
): Promise<T> {
    let session: DatabaseSession;
    try {
        session = await manager.createDatabaseSession(siteRef, access);
    } catch (error) {
        throw mapDatabaseSessionError(error, access);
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

export interface WriteDatabaseOptions extends DatabaseCommandOptions {
    /** SQL text from `--sql`. */
    sql?: string;
    /** Path of a file holding the SQL from `--file` (`-` reads standard input). */
    file?: string;
    /** Most rows the write may match. */
    maxRows?: number;
    /** Time the statement may run, in seconds. */
    queryTimeoutSeconds?: number;
    allowCascades?: boolean;
}

export interface ApplyDatabaseOptions extends WriteDatabaseOptions {
    planToken?: string;
}

export interface ExecDatabaseOptions extends WriteDatabaseOptions {
    yes?: boolean;
    /** Override the terminal check and prompt (for tests and embedders). */
    interactive?: boolean;
    confirm?: () => Promise<boolean>;
}

const invalidWrite = (message: string) => new CliError(message, 2, 'invalid_query');

function validateSql(sql: string): void {
    if (!sql.trim()) throw invalidWrite('SQL must not be empty');
    if (Buffer.byteLength(sql) > DATABASE_QUERY_LIMITS.sqlBytes) throw invalidWrite(`SQL must be at most ${DATABASE_QUERY_LIMITS.sqlBytes} bytes`);
    if (sql.includes('\0')) throw invalidWrite('SQL must not contain NUL');
}

function writeTimeoutMs(timeoutSeconds: number | undefined): number | undefined {
    if (timeoutSeconds === undefined) return undefined;
    const timeoutMs = Math.round(timeoutSeconds * 1000);
    if (!Number.isFinite(timeoutMs) || timeoutMs < DATABASE_WRITE_LIMITS.minTimeoutMs || timeoutMs > DATABASE_WRITE_LIMITS.maxTimeoutMs) {
        throw invalidWrite('Timeout must be between 0.1 and 15 seconds');
    }
    return timeoutMs;
}

/** Validate and convert `db plan` options to the agent request. */
export function buildPlanRequest(
    sql: string,
    options: { maxAffectedRows?: number | undefined; timeoutMs?: number | undefined; allowCascades?: boolean | undefined }
): DatabasePlanRequest {
    validateSql(sql);
    if (
        options.maxAffectedRows !== undefined &&
        (!Number.isInteger(options.maxAffectedRows) || options.maxAffectedRows < 1 || options.maxAffectedRows > DATABASE_WRITE_LIMITS.maxAffectedRows)
    ) {
        throw invalidWrite(`Max rows must be 1–${DATABASE_WRITE_LIMITS.maxAffectedRows}`);
    }
    if (
        options.timeoutMs !== undefined &&
        (!Number.isInteger(options.timeoutMs) ||
            options.timeoutMs < DATABASE_WRITE_LIMITS.minTimeoutMs ||
            options.timeoutMs > DATABASE_WRITE_LIMITS.maxTimeoutMs)
    ) {
        throw invalidWrite(`Timeout must be ${DATABASE_WRITE_LIMITS.minTimeoutMs}–${DATABASE_WRITE_LIMITS.maxTimeoutMs} ms`);
    }
    return {
        sql,
        ...(options.maxAffectedRows !== undefined ? { maxAffectedRows: options.maxAffectedRows } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.allowCascades ? { allowCascades: true } : {})
    };
}

/** Validate and convert `db apply` options to the agent request. */
export function buildApplyRequest(sql: string, planToken: string, options: { timeoutMs?: number | undefined }): DatabaseApplyRequest {
    validateSql(sql);
    if (!planToken.trim() || planToken.length > 4096 || /\s/.test(planToken)) throw invalidWrite('The plan token is missing or malformed');
    if (
        options.timeoutMs !== undefined &&
        (!Number.isInteger(options.timeoutMs) ||
            options.timeoutMs < DATABASE_WRITE_LIMITS.minTimeoutMs ||
            options.timeoutMs > DATABASE_WRITE_LIMITS.maxTimeoutMs)
    ) {
        throw invalidWrite(`Timeout must be ${DATABASE_WRITE_LIMITS.minTimeoutMs}–${DATABASE_WRITE_LIMITS.maxTimeoutMs} ms`);
    }
    return { sql, planToken, ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}) };
}

/** The statement from `--sql` or `--file`; exactly one is required. */
export async function readWriteSql(options: { sql?: string | undefined; file?: string | undefined }): Promise<string> {
    if ((options.sql === undefined) === (options.file === undefined)) throw invalidWrite('Give the statement with exactly one of --sql or --file');
    if (options.sql !== undefined) return options.sql;
    const file = options.file!;
    try {
        if (file === '-') {
            const chunks: Buffer[] = [];
            for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Buffer));
            return Buffer.concat(chunks).toString('utf8');
        }
        return (await readFile(file, 'utf8')).replace(/^\uFEFF/, '');
    } catch (error) {
        throw new CliError(`Cannot read SQL file ${file}: ${error instanceof Error ? error.message : String(error)}`, 2, 'invalid_input');
    }
}

/** The statement limit plus lock-wait, rollback, and commit headroom, capped at 50 seconds. */
export function writeRequestTimeout(timeoutMs: number | undefined): number {
    return Math.min((timeoutMs ?? DATABASE_WRITE_LIMITS.defaultTimeoutMs) + 35_000, 50_000);
}

function planRequestOf(sql: string, options: WriteDatabaseOptions): DatabasePlanRequest {
    return buildPlanRequest(sql, {
        maxAffectedRows: options.maxRows,
        timeoutMs: writeTimeoutMs(options.queryTimeoutSeconds),
        allowCascades: options.allowCascades
    });
}

async function runPlan(siteRef: string, sql: string, options: WriteDatabaseOptions, manager: ManagerClient): Promise<DatabasePlanResult> {
    const request = planRequestOf(sql, options);
    return withDatabaseSession(manager, siteRef, writeRequestTimeout(request.timeoutMs), client => client.plan(request), 'write');
}

async function runApply(siteRef: string, sql: string, planToken: string, timeoutSeconds: number | undefined, manager: ManagerClient) {
    const request = buildApplyRequest(sql, planToken, { timeoutMs: writeTimeoutMs(timeoutSeconds) });
    return withDatabaseSession(manager, siteRef, writeRequestTimeout(request.timeoutMs), client => client.apply(request), 'write');
}

export async function planDatabase(siteRef: string, options: WriteDatabaseOptions): Promise<DatabasePlanResult> {
    const sql = await readWriteSql(options);
    const manager = await managerClient(options, 30_000);
    const plan = await runPlan(siteRef, sql, options, manager);
    if (options.json) process.stdout.write(`${JSON.stringify(plan)}\n`);
    else process.stdout.write(formatPlan(plan, applyCommand(siteRef, options, plan.planToken)));
    return plan;
}

export async function applyDatabase(siteRef: string, options: ApplyDatabaseOptions): Promise<DatabaseApplyResult> {
    const sql = await readWriteSql(options);
    if (!options.planToken) throw invalidWrite('--plan-token is required; run `db plan` first');
    const manager = await managerClient(options, 30_000);
    const result = await runApply(siteRef, sql, options.planToken, options.queryTimeoutSeconds, manager);
    if (options.json) process.stdout.write(`${JSON.stringify(result)}\n`);
    else process.stdout.write(formatApplyResult(result));
    return result;
}

/** Plan, show, confirm, and apply in one go. Interactive unless `--yes`. */
export async function execDatabase(
    siteRef: string,
    options: ExecDatabaseOptions
): Promise<{ plan: DatabasePlanResult; result?: DatabaseApplyResult }> {
    const interactive = options.interactive ?? Boolean(process.stdin.isTTY);
    if (!options.yes && (!interactive || options.json)) {
        throw new CliError(
            'db exec needs a terminal to ask for confirmation. Pass --yes to apply without asking, or run `db plan` and then `db apply --plan-token`.',
            2,
            'confirmation_required'
        );
    }
    if (!options.yes && options.file === '-') {
        // Reading the statement from standard input uses up the terminal, so there is nothing left to answer the prompt.
        throw new CliError(
            'db exec cannot read the statement from standard input and also ask for confirmation. Use --file <path> or --sql, or pass --yes.',
            2,
            'confirmation_required'
        );
    }
    const sql = await readWriteSql(options);
    const manager = await managerClient(options, 30_000);
    const planRequest = planRequestOf(sql, options);
    const applyRequest = (planToken: string) => buildApplyRequest(sql, planToken, { timeoutMs: planRequest.timeoutMs });
    // Plan tokens are bound to the write session, so plan and apply must use the same one.
    return withDatabaseSession(
        manager,
        siteRef,
        writeRequestTimeout(planRequest.timeoutMs),
        async client => {
            const plan = await client.plan(planRequest);
            if (!options.json) process.stdout.write(formatPlan(plan));
            if (!options.yes) {
                const confirmed = await (options.confirm ?? (() => new Output(false).confirm()))();
                if (!confirmed) {
                    process.stderr.write('Cancelled; nothing was changed.\n');
                    return { plan };
                }
            }
            const result = await client.apply(applyRequest(plan.planToken));
            if (options.json) process.stdout.write(`${JSON.stringify({ plan, result })}\n`);
            else process.stdout.write(formatApplyResult(result));
            return { plan, result };
        },
        'write'
    );
}

/** Quote for the shell the command will be pasted into: PowerShell on Windows, POSIX elsewhere. */
export function shellQuote(value: string, platform: string = process.platform): string {
    if (platform === 'win32') return `'${value.replace(/'/g, "''")}'`;
    return `'${value.replace(/'/g, `'\\''`)}'`;
}

function applyCommand(siteRef: string, options: WriteDatabaseOptions, planToken: string): string {
    const source =
        options.file !== undefined
            ? options.file === '-'
                ? '--file -'
                : `--file ${shellQuote(options.file)}`
            : `--sql ${shellQuote(options.sql ?? '')}`;
    const timeout = options.queryTimeoutSeconds !== undefined ? ` --timeout ${options.queryTimeoutSeconds}` : '';
    return `zynohosting db apply ${shellQuote(siteRef)} ${source} --plan-token ${shellQuote(planToken)}${timeout}`;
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

function plural(count: number, noun: string): string {
    return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function describeSideEffect(item: DatabaseSideEffect): string {
    if (typeof item === 'string') return compact(item, 200);
    return compact(
        Object.entries(item)
            .map(([key, value]) => `${key}=${value === null ? 'NULL' : String(value)}`)
            .join(' '),
        200
    );
}

function warningLines(warnings: DatabaseWarning[]): string[] {
    return warnings.length
        ? ['Warnings:', ...warnings.map(warning => `  ${compact(warning.level, 20)} ${warning.code}: ${compact(warning.message, 200)}`)]
        : [];
}

function rowCounts(affectedRows: number, changedRows: number | undefined): string {
    return `${plural(affectedRows, 'row')} matched${changedRows === undefined ? '' : `, ${changedRows} changed`}`;
}

/** The plan as text; with `command`, ends with the exact `db apply` command. */
export function formatPlan(plan: DatabasePlanResult, command?: string): string {
    const lines = [`Plan: ${compact(plan.statement, 20)} would affect ${rowCounts(plan.affectedRows, plan.changedRows)} (${plan.elapsedMs} ms).`];
    if (plan.countNote) lines.push(`Note: ${compact(plan.countNote, 300)}`);
    lines.push(...warningLines(plan.warnings));
    if (plan.cascades.length) {
        lines.push('Cascading foreign keys (rows they change are NOT counted above):', ...plan.cascades.map(item => `  ${describeSideEffect(item)}`));
    }
    if (plan.triggers.length) {
        lines.push('Triggers (rows they change are NOT counted above):', ...plan.triggers.map(item => `  ${describeSideEffect(item)}`));
    }
    lines.push('Nothing was changed: the statement ran in a transaction that was rolled back.');
    if (command) {
        lines.push(`The plan token is single use and expires at ${plan.planExpiresAt}. To apply this exact statement:`, `  ${command}`);
    }
    return `${lines.join('\n')}\n`;
}

export function formatApplyResult(result: DatabaseApplyResult): string {
    const lines = [
        `Applied and committed: ${compact(result.statement, 20)} affected ${rowCounts(result.affectedRows, result.changedRows)} (${result.elapsedMs} ms).`
    ];
    lines.push(...warningLines(result.warnings));
    return `${lines.join('\n')}\n`;
}
