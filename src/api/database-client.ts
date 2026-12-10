import { CliError, HttpError } from '../errors.js';
import {
    DatabaseQueryRequest,
    DatabaseQueryResult,
    DatabaseSchemaTableDetail,
    DatabaseSchemaTables,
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

/** Turn a hosting agent database error into a message an agent or person can act on. */
export function mapDatabaseAgentError(error: unknown): unknown {
    if (!(error instanceof HttpError)) return error;
    const message = error.message;
    switch (error.code) {
        case 'statement_not_allowed':
            return new CliError(`Statement refused: ${message}. Database access is read-only.`, 2, 'statement_not_allowed', error.details);
        case 'query_failed':
            return new CliError(`Query failed: ${message}${detailText(error, message)}`, 2, 'query_failed', error.details);
        case 'query_busy':
            return new CliError(
                'Another database request is already running for this site (or the hosting node is busy). Wait a moment and try again.',
                4,
                'query_busy'
            );
        case 'query_timeout':
            return new CliError(
                'The query ran past its time limit and was cancelled. Add a LIMIT or a WHERE clause, or raise the timeout (up to 30 seconds).',
                4,
                'query_timeout'
            );
        case 'invalid_table':
            return new CliError(`Invalid table name: ${message}`, 2, 'invalid_table');
        case 'table_not_found':
            return new CliError(`Table not found: ${message}`, 2, 'table_not_found');
        default:
    }
    if (error.status === 502) {
        // The session's database user is gone: it was revoked or expired on the server.
        if (mysqlCodeOf(error) === 'ER_ACCESS_DENIED_ERROR') {
            return new CliError('The database session was revoked or has expired. Try again to open a new session.', 3, 'database_session_expired');
        }
        return new CliError("Could not connect to the site's database. Try again shortly.", 4, 'database_connect_failed', error.details);
    }
    if (error.status === 504) return mapDatabaseAgentError(new HttpError(message, 504, 'query_timeout'));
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
export function mapDatabaseSessionError(error: unknown): unknown {
    if (!(error instanceof HttpError)) return error;
    if (error.status === 404) {
        return new CliError(
            'Database access is not available: it is not enabled yet, or this login cannot access the site.',
            4,
            'database_unavailable'
        );
    }
    if (error.status === 409) {
        const message = error.message;
        const code = /active managed database/.test(message)
            ? 'no_database'
            : /does not support database queries/.test(message)
              ? 'database_agent_unsupported'
              : /too many database query sessions/.test(message)
                ? 'database_session_limit'
                : 'database_conflict';
        return new CliError(`Database queries are unavailable: ${message}`, 4, code);
    }
    return error;
}
