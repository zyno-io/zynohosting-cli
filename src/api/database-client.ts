import { CliError, HttpError } from '../errors.js';
import { stripControlCharacters } from '../output.js';
import {
    DATABASE_WRITE_LIMITS,
    DatabaseAccess,
    DatabaseApplyRequest,
    DatabaseApplyResult,
    DatabasePlanRequest,
    DatabasePlanResult,
    DatabaseQueryRequest,
    DatabaseQueryResult,
    DatabaseSchemaTableDetail,
    DatabaseSchemaTables,
    parseDatabaseApplyResult,
    parseDatabasePlanResult,
    parseDatabaseQueryResult,
    parseDatabaseSchema
} from '../protocol.js';
import { requestJson } from './http.js';

const BODY_IDLE_TIMEOUT_MS = 60_000;

export class DatabaseClient {
    private readonly baseUrl: string;

    constructor(
        baseUrl: string,
        private readonly token: string,
        private readonly timeoutMs = 60_000
    ) {
        this.baseUrl = baseUrl.replace(/\/+$/, '');
    }

    async query(query: DatabaseQueryRequest): Promise<DatabaseQueryResult> {
        const body = JSON.stringify(query);
        try {
            return parseDatabaseQueryResult(
                await requestJson(`${this.baseUrl}/query`, {
                    method: 'POST',
                    headers: this.headers({ 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) }),
                    body,
                    timeoutMs: this.timeoutMs,
                    bodyIdleTimeoutMs: BODY_IDLE_TIMEOUT_MS
                })
            );
        } catch (error) {
            throw mapDatabaseAgentError(error);
        }
    }

    /** Dry-run a write: the agent runs it in a transaction, reports the counts, rolls back, and returns a single-use plan token. */
    async plan(request: DatabasePlanRequest): Promise<DatabasePlanResult> {
        const body = JSON.stringify(request);
        try {
            return parseDatabasePlanResult(await this.post('plan', body));
        } catch (error) {
            throw mapDatabaseAgentError(error, 'plan');
        }
    }

    /**
     * Run a planned write and commit it. Never retried, here or by callers: after any failure the change may or may not
     * have been applied, and a retry could apply it twice.
     */
    async apply(request: DatabaseApplyRequest): Promise<DatabaseApplyResult> {
        const body = JSON.stringify(request);
        try {
            return parseDatabaseApplyResult(await this.post('apply', body));
        } catch (error) {
            throw mapDatabaseAgentError(error, 'apply');
        }
    }

    private post(action: 'plan' | 'apply', body: string): Promise<unknown> {
        return requestJson(`${this.baseUrl}/${action}`, {
            method: 'POST',
            headers: this.headers({ 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) }),
            body,
            timeoutMs: this.timeoutMs,
            bodyIdleTimeoutMs: BODY_IDLE_TIMEOUT_MS
        });
    }

    async schema(table?: string): Promise<DatabaseSchemaTables | DatabaseSchemaTableDetail> {
        const url = new URL(`${this.baseUrl}/schema`);
        if (table) url.searchParams.set('table', table);
        try {
            const result = parseDatabaseSchema(
                await requestJson(url.toString(), { headers: this.headers(), timeoutMs: this.timeoutMs, bodyIdleTimeoutMs: BODY_IDLE_TIMEOUT_MS })
            );
            if (table && !('table' in result)) throw new CliError('Agent returned a mismatched schema response', 5, 'invalid_agent_response');
            if (!table && !('tables' in result)) throw new CliError('Agent returned a mismatched schema response', 5, 'invalid_agent_response');
            return result;
        } catch (error) {
            throw mapDatabaseAgentError(error);
        }
    }

    private headers(additional: Record<string, string> = {}): Record<string, string> {
        return { Authorization: `Bearer ${this.token}`, Accept: 'application/json', ...additional };
    }
}

function detailText(error: HttpError, message: string): string {
    const details = error.details;
    if (details && typeof details === 'object' && !Array.isArray(details)) {
        const object = details as Record<string, unknown>;
        if (typeof object.mysqlCode === 'string' && object.mysqlCode && !message.startsWith(object.mysqlCode)) return ` (MySQL ${object.mysqlCode})`;
    }
    return '';
}

function mysqlCodeOf(error: HttpError): string | undefined {
    const details = error.details;
    if (details && typeof details === 'object' && !Array.isArray(details)) {
        const code = (details as Record<string, unknown>).mysqlCode;
        if (typeof code === 'string') return code;
    }
    return undefined;
}

export type DatabaseErrorContext = 'read' | 'plan' | 'apply';

const OUTCOME_UNKNOWN_MESSAGE =
    'The change may or may not have been applied. Check the data with a query before trying again; do not repeat the write until you know.';

function sideEffectNames(error: HttpError, key: 'cascades' | 'triggers' | 'tables'): string {
    const details = error.details;
    const body = details && typeof details === 'object' && !Array.isArray(details) ? (details as Record<string, unknown>) : {};
    const list = body[key];
    if (!Array.isArray(list) || !list.length) return '';
    const text = list
        .slice(0, 20)
        .map(item => (typeof item === 'string' ? item : JSON.stringify(item)))
        .join('; ');
    return `\n${key}: ${stripControlCharacters(text)}`;
}

function detailNumber(error: HttpError, ...keys: string[]): number | undefined {
    const details = error.details;
    if (!details || typeof details !== 'object' || Array.isArray(details)) return undefined;
    for (const key of keys) {
        const value = (details as Record<string, unknown>)[key];
        if (typeof value === 'number') return value;
    }
    return undefined;
}

/** Turn a hosting agent database error into a message an agent or person can act on. */
export function mapDatabaseAgentError(error: unknown, context: DatabaseErrorContext = 'read'): unknown {
    const write = context !== 'read';
    if (!(error instanceof HttpError)) {
        // Whatever went wrong after the request was sent (an unparsable response, a body cut off mid-read), the outcome is unknown.
        if (context === 'apply' && !(error instanceof CliError && error.code === 'apply_outcome_unknown')) {
            return new CliError(`The agent's response could not be read. ${OUTCOME_UNKNOWN_MESSAGE}`, 4, 'apply_outcome_unknown');
        }
        return error;
    }
    const message = error.message;
    switch (error.code) {
        case 'statement_not_allowed':
            return new CliError(
                write
                    ? `Statement refused: ${message}. Only INSERT, UPDATE, DELETE, and REPLACE statements are accepted.`
                    : `Statement refused: ${message}. Database access is read-only.`,
                2,
                'statement_not_allowed',
                error.details
            );
        case 'query_failed':
        case 'write_failed':
            return new CliError(
                `${error.code === 'write_failed' ? 'Write failed' : 'Query failed'}: ${message}${detailText(error, message)}`,
                2,
                error.code,
                error.details
            );
        case 'query_busy':
            return new CliError(
                'Another database request is already running for this site (or the hosting node is busy). Wait a moment and try again.',
                4,
                'query_busy'
            );
        case 'query_timeout':
            return new CliError(
                write
                    ? 'The statement timed out and was not applied. Narrow it with a WHERE clause or LIMIT, or raise the timeout (up to 15 seconds).'
                    : 'The query ran past its time limit and was cancelled. Add a LIMIT or a WHERE clause, or raise the timeout (up to 30 seconds).',
                4,
                'query_timeout'
            );
        case 'invalid_table':
            return new CliError(`Invalid table name: ${message}`, 2, 'invalid_table');
        case 'table_not_found':
            return new CliError(`Table not found: ${message}`, 2, 'table_not_found');
        case 'non_transactional_tables':
            return new CliError(
                `Writes are refused because the database has tables that cannot roll back (not InnoDB): ${message}${sideEffectNames(error, 'tables')}\nConvert them to InnoDB first.`,
                2,
                'non_transactional_tables',
                error.details
            );
        case 'cascades_present':
            return new CliError(
                `The database has cascading foreign keys or triggers, so a write can change rows beyond the affected-row count: ${message}${sideEffectNames(error, 'cascades')}${sideEffectNames(error, 'triggers')}\nReview them, and if the write is still wanted, plan it again with --allow-cascades (allowCascades in MCP).`,
                2,
                'cascades_present',
                error.details
            );
        case 'statement_too_broad': {
            const estimate = detailNumber(error, 'estimatedRows', 'estimate');
            return new CliError(
                `The statement would scan too many rows${estimate === undefined ? '' : ` (about ${estimate})`}: ${message}. Add a selective WHERE clause or split it into smaller writes.`,
                2,
                'statement_too_broad',
                error.details
            );
        }
        case 'too_many_rows': {
            const rows = detailNumber(error, 'affectedRows');
            return new CliError(
                `The statement affects ${rows === undefined ? 'more rows than the limit' : `${rows} rows, more than the limit`}: ${message}. Narrow it, or raise --max-rows (up to ${DATABASE_WRITE_LIMITS.maxAffectedRows}).`,
                2,
                'too_many_rows',
                error.details
            );
        }
        case 'affected_rows_changed':
            return new CliError(
                `Not applied: the statement now affects a different number of rows than planned (${message}). The change was rolled back. Plan it again and review the new count.`,
                4,
                'affected_rows_changed',
                error.details
            );
        case 'plan_stale':
            return new CliError(
                `Not applied: the database's cascades or triggers changed since the plan (${message}). The change was rolled back. Plan it again and review them.`,
                4,
                'plan_stale',
                error.details
            );
        case 'invalid_plan_token':
            return new CliError(
                `The plan token is invalid, expired, already used, or does not match this statement (${message}). Plan the statement again to get a new token.`,
                2,
                'invalid_plan_token',
                error.details
            );
        case 'apply_outcome_unknown':
            return new CliError(`The result of the write is unknown. ${OUTCOME_UNKNOWN_MESSAGE}`, 4, 'apply_outcome_unknown', error.details);
        default:
    }
    if (context === 'apply') {
        // Only these are definite: the write never started. Anything else may have reached COMMIT.
        if (error.status === 502 && mysqlCodeOf(error) === 'ER_ACCESS_DENIED_ERROR') {
            return new CliError(
                'The database session was revoked or has expired, so the plan token no longer works. Plan the statement again.',
                3,
                'database_session_expired'
            );
        }
        if (error.status === 502 && (error.code === 'database_unavailable' || error.code === 'database_connect_failed')) {
            return new CliError(
                "Could not connect to the site's database; the write was not applied. Try again shortly.",
                4,
                'database_connect_failed',
                error.details
            );
        }
        if (error.status === 401) {
            return new CliError(
                'The database session token was rejected or has expired, so the plan token no longer works. Plan the statement again.',
                3,
                'database_session_expired'
            );
        }
        return new CliError(`The agent did not confirm the write. ${OUTCOME_UNKNOWN_MESSAGE}`, 4, 'apply_outcome_unknown', error.details);
    }
    if (error.status === 502) {
        // The session's database user is gone: it was revoked or expired on the server.
        if (mysqlCodeOf(error) === 'ER_ACCESS_DENIED_ERROR') {
            return new CliError('The database session was revoked or has expired. Try again to open a new session.', 3, 'database_session_expired');
        }
        return new CliError("Could not connect to the site's database. Try again shortly.", 4, 'database_connect_failed', error.details);
    }
    if (error.status === 504) return mapDatabaseAgentError(new HttpError(message, 504, 'query_timeout'), context);
    if (error.status === 401) {
        return new CliError(
            'The database session token was rejected or has expired. Try again to open a new session.',
            3,
            'database_session_expired'
        );
    }
    return error;
}

/** Turn a manager error from opening a database session into a message that names the likely cause. */
export function mapDatabaseSessionError(error: unknown, access: DatabaseAccess = 'read'): unknown {
    if (!(error instanceof HttpError)) return error;
    if (error.status === 404) {
        if (access === 'write') {
            return new CliError(
                'Database writes are not available: they are not enabled yet, or this login cannot write to the site (needs hosting.databaseRead and hosting.databaseWrite).',
                4,
                'database_write_unavailable'
            );
        }
        return new CliError(
            'Database access is not available: it is not enabled yet, or this login cannot access the site.',
            4,
            'database_unavailable'
        );
    }
    if (error.status === 409) {
        const message = error.message;
        if (/writes are restricted|storage quota/i.test(message)) {
            return new CliError(
                `Database writes are restricted: ${message}. The site is over its storage quota; free space (reads still work), then try again.`,
                4,
                'database_writes_restricted'
            );
        }
        const code = /active managed database/.test(message)
            ? 'no_database'
            : /does not support database queries/.test(message)
              ? 'database_agent_unsupported'
              : /too many database query sessions/.test(message)
                ? 'database_session_limit'
                : 'database_conflict';
        return new CliError(`Database ${access === 'write' ? 'writes' : 'queries'} are unavailable: ${message}`, 4, code);
    }
    return error;
}

/** Turn a manager error from starting a database export into a message that names the likely cause. */
export function mapDatabaseExportError(error: unknown): unknown {
    if (!(error instanceof HttpError)) return error;
    if (error.status === 404) {
        return new CliError(
            'Database export is not available: it is not enabled yet, or this login cannot access the site (needs hosting.databaseRead).',
            4,
            'database_export_unavailable'
        );
    }
    if (error.status === 403) {
        return new CliError(`Database export is not allowed: ${error.message}`, 3, 'database_export_forbidden');
    }
    if (error.status === 409) {
        const message = error.message;
        if (/export is already in progress/i.test(message)) {
            return new CliError(
                'A database export is already running for this site. Wait for it to finish (its temporary credential expires within about 35 minutes), then try again.',
                4,
                'export_in_progress'
            );
        }
        if (/maintenance/i.test(message)) {
            return new CliError(
                `Database export is unavailable while database maintenance runs: ${message}. Try again later.`,
                4,
                'database_maintenance'
            );
        }
        const code = /active managed database/.test(message) ? 'no_database' : 'database_conflict';
        return new CliError(`Database export is unavailable: ${message}`, 4, code);
    }
    return error;
}
