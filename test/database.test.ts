import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { DatabaseClient, mapDatabaseAgentError, mapDatabaseSessionError } from '../src/api/database-client.js';
import { ManagerClient } from '../src/api/manager-client.js';
import { createProgram } from '../src/cli.js';
import {
    applyDatabase,
    buildApplyRequest,
    buildPlanRequest,
    buildQueryRequest,
    execDatabase,
    formatApplyResult,
    formatPlan,
    formatQueryResult,
    formatSchema,
    planDatabase,
    renderCell,
    shellQuote,
    writeRequestTimeout
} from '../src/commands/database.js';
import { CliError, HttpError } from '../src/errors.js';
import { DatabaseSessionCache } from '../src/mcp/database.js';
import { AllowedLocalRoots } from '../src/mcp/local-paths.js';
import { createHostingMcpServer } from '../src/mcp/server.js';
import { DELEGABLE_PERMISSION_KEYS, PERMISSION_CAPABILITIES } from '../src/permissions.js';
import {
    parseDatabaseApplyResult,
    parseDatabasePlanResult,
    parseDatabaseQueryResult,
    parseDatabaseSchema,
    parseDatabaseSession,
    type DatabaseQueryResult
} from '../src/protocol.js';

process.env.DISPLAY ||= ':0';

const SESSION_ID = '22222222-2222-4222-8222-222222222222';

async function text(request: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk as Buffer));
    return Buffer.concat(chunks).toString('utf8');
}

function queryResult(extra: Partial<DatabaseQueryResult> = {}): DatabaseQueryResult {
    return {
        columns: [
            { name: 'id', type: 'int' },
            { name: 'title', type: 'text' },
            { name: 'blob', type: 'blob' }
        ],
        rows: [
            [1, 'Hello\nworld\u001b[31m', { $base64: 'AAEC', bytes: 3 }],
            [2, null, { $base64: 'AAEC', bytes: 9000, truncated: true }],
            [3, { $truncated: true, text: 'long text', bytes: 9000 }, 'x']
        ],
        rowCount: 3,
        truncated: false,
        elapsedMs: 7,
        ...extra
    };
}

function planResult(extra: Record<string, unknown> = {}) {
    return {
        affectedRows: 3,
        changedRows: 2,
        statement: 'UPDATE',
        warnings: [{ level: 'Warning', code: 1265, message: 'Data truncated\u001b[31m' }],
        cascades: [{ table: 'wp_postmeta', referencedTable: 'wp_posts', rule: 'CASCADE' }],
        triggers: ['wp_audit_trigger'],
        countNote: 'REPLACE counts deletes plus inserts.',
        planToken: 'v1.1700000000.abc.3.1000.0.mac',
        planExpiresAt: new Date(Date.now() + 600_000).toISOString(),
        elapsedMs: 12,
        ...extra
    };
}

interface Mock {
    url: string;
    state: {
        sessions: number;
        sessionBodies: string[];
        sessionAccess: string[];
        /** Make session responses lie about (or omit) the access they grant. */
        sessionAccessOverride?: 'read' | 'none';
        plans: unknown[];
        applies: unknown[];
        revoked: string[];
        queries: unknown[];
        schemaTables: Array<string | null>;
        tokens: string[];
        failSession?: { status: number; body: unknown };
        failAgent?: { status: number; body: unknown };
        /** Close the connection without answering apply. */
        dropWrites?: boolean;
        rejectToken?: { token: string; status: number; body: unknown };
        expiresInMs: number;
    };
    close(): void;
}

async function mockServer(): Promise<Mock> {
    const state: Mock['state'] = {
        sessions: 0,
        sessionBodies: [],
        sessionAccess: [],
        plans: [],
        applies: [],
        revoked: [],
        queries: [],
        schemaTables: [],
        tokens: [],
        expiresInMs: 15 * 60_000
    };
    let tokenCounter = 0;
    const server = createServer(async (request, response) => {
        response.setHeader('Content-Type', 'application/json');
        const port = (server.address() as { port: number }).port;
        const url = new URL(request.url ?? '/', 'http://x');
        const fail = (spec: { status: number; body: unknown }) => {
            response.statusCode = spec.status;
            response.end(JSON.stringify(spec.body));
        };
        if (url.pathname === '/v1/sites/example.com/database-sessions' && request.method === 'POST') {
            if (state.failSession) return fail(state.failSession);
            state.sessions++;
            const rawBody = await text(request);
            state.sessionBodies.push(rawBody);
            const access = rawBody ? (JSON.parse(rawBody) as { access: string }).access : 'read';
            state.sessionAccess.push(access);
            const token = `db-token-${++tokenCounter}`;
            response.statusCode = 201;
            response.end(
                JSON.stringify({
                    ...(state.sessionAccessOverride === 'none' ? {} : { access: state.sessionAccessOverride ?? access }),
                    sessionId: SESSION_ID,
                    endpoint: `http://127.0.0.1:${port}/database/v1`,
                    accessToken: token,
                    expiresAt: new Date(Date.now() + state.expiresInMs).toISOString(),
                    sessionExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
                    database: { name: 'site_db' }
                })
            );
        } else if (url.pathname === `/v1/sites/example.com/database-sessions/${SESSION_ID}` && request.method === 'DELETE') {
            state.revoked.push(SESSION_ID);
            response.statusCode = 204;
            response.end();
        } else if (url.pathname === '/database/v1/query' && request.method === 'POST') {
            const auth = request.headers.authorization ?? '';
            state.tokens.push(auth);
            const body = JSON.parse(await text(request));
            state.queries.push(body);
            if (state.rejectToken && auth === `Bearer ${state.rejectToken.token}`) return fail(state.rejectToken);
            if (state.failAgent) return fail(state.failAgent);
            response.end(JSON.stringify(queryResult()));
        } else if (url.pathname === '/database/v1/plan' && request.method === 'POST') {
            state.tokens.push(request.headers.authorization ?? '');
            state.plans.push(JSON.parse(await text(request)));
            if (state.failAgent) return fail(state.failAgent);
            response.end(JSON.stringify(planResult()));
        } else if (url.pathname === '/database/v1/apply' && request.method === 'POST') {
            const auth = request.headers.authorization ?? '';
            state.tokens.push(auth);
            state.applies.push(JSON.parse(await text(request)));
            if (state.dropWrites) return request.socket.destroy();
            if (state.rejectToken && auth === `Bearer ${state.rejectToken.token}`) return fail(state.rejectToken);
            if (state.failAgent) return fail(state.failAgent);
            response.end(JSON.stringify({ committed: true, affectedRows: 3, changedRows: 2, statement: 'UPDATE', warnings: [], elapsedMs: 15 }));
        } else if (url.pathname === '/database/v1/schema' && request.method === 'GET') {
            state.tokens.push(request.headers.authorization ?? '');
            const table = url.searchParams.get('table');
            state.schemaTables.push(table);
            if (state.failAgent) return fail(state.failAgent);
            response.end(
                JSON.stringify(
                    table
                        ? {
                              table,
                              columns: [
                                  { name: 'ID', type: 'bigint', nullable: false, default: null, key: 'PRI', extra: 'auto_increment', comment: '' }
                              ],
                              indexes: [{ name: 'PRIMARY', columns: ['ID'], unique: true }]
                          }
                        : {
                              tables: [
                                  {
                                      name: 'wp_posts',
                                      type: 'BASE TABLE',
                                      engine: 'InnoDB',
                                      estimatedRows: 12,
                                      dataBytes: 16384,
                                      indexBytes: 0,
                                      collation: 'utf8mb4_unicode_ci',
                                      comment: ''
                                  }
                              ],
                              truncated: false
                          }
                )
            );
        } else {
            response.statusCode = 404;
            response.end('{}');
        }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, state, close: () => server.close() };
}

test('hosting.databaseRead is a delegable permission with a description', () => {
    assert((DELEGABLE_PERMISSION_KEYS as readonly string[]).includes('hosting.databaseRead'));
    assert.match(PERMISSION_CAPABILITIES['hosting.databaseRead'], /read-only/);
});

test('parses sessions, results, and schemas strictly', () => {
    const session = {
        sessionId: SESSION_ID,
        endpoint: 'https://example.com/@zh/database/v1',
        accessToken: 't',
        expiresAt: '2026-12-10T12:00:00.000Z',
        sessionExpiresAt: '2026-12-10T13:00:00.000Z',
        database: { name: 'd' }
    };
    assert.equal(parseDatabaseSession(session).database.name, 'd');
    assert.throws(() => parseDatabaseSession({ ...session, endpoint: 'http://example.com/x' }), /non-HTTPS/);
    assert.throws(() => parseDatabaseSession({ ...session, sessionId: 'nope' }), /UUID/);

    assert.equal(parseDatabaseQueryResult(queryResult()).rowCount, 3);
    assert.throws(() => parseDatabaseQueryResult({ ...queryResult(), rowCount: 2 }), /rowCount/);
    assert.throws(() => parseDatabaseQueryResult({ ...queryResult(), rows: [[1, 2]], rowCount: 1 }), /rows\[0\]/);
    assert.throws(() => parseDatabaseQueryResult({ ...queryResult(), rows: [[1, {}, 'x']], rowCount: 1 }), /rows\[0\]\[1\]/);
    assert.throws(() => parseDatabaseQueryResult({ ...queryResult(), rows: [[1, 'x'.repeat(20_000), 'x']], rowCount: 1 }), /rows\[0\]\[1\]/);
    assert.throws(() => parseDatabaseQueryResult({ ...queryResult(), rows: [[1, 'x', { $base64: '!!!', bytes: 1 }]], rowCount: 1 }), /base64/);
    assert.throws(() => parseDatabaseQueryResult({ ...queryResult(), truncatedReason: 'nope' }), /truncatedReason/);

    assert.equal('tables' in parseDatabaseSchema({ tables: [], truncated: false }), true);
    assert.throws(() => parseDatabaseSchema({ tables: [{ name: 'a' }], truncated: false }), /tables\[0\]/);
    assert.equal('table' in parseDatabaseSchema({ table: 't', columns: [], indexes: [] }), true);
});

test('validates query options and converts the timeout to milliseconds', () => {
    assert.deepEqual(buildQueryRequest('SELECT 1', {}), { sql: 'SELECT 1' });
    assert.deepEqual(buildQueryRequest('SELECT 1', { maxRows: 5, timeoutSeconds: 2.5 }), { sql: 'SELECT 1', maxRows: 5, timeoutMs: 2500 });
    assert.throws(() => buildQueryRequest('  ', {}), /empty/);
    assert.throws(() => buildQueryRequest('SELECT 1', { maxRows: 1001 }), /Max rows/);
    assert.throws(() => buildQueryRequest('SELECT 1', { timeoutSeconds: 31 }), /Timeout/);
    assert.throws(() => buildQueryRequest('SELECT 1', { timeoutSeconds: 0.01 }), /Timeout/);
    assert.throws(() => buildQueryRequest('x'.repeat(65 * 1024), {}), /bytes/);
});

test('renders cells compactly, readably, and without control characters', () => {
    assert.equal(renderCell(null), 'NULL');
    assert.equal(renderCell('a\r\nb\tc\u001b[2J\u0007'), 'a b c[2J');
    assert.equal(renderCell('y'.repeat(100)).length, 60);
    assert.equal(renderCell(3), '3');
    assert.equal(renderCell(true), 'true');
    assert.equal(renderCell({ $base64: 'AAEC', bytes: 3 }), '<binary 3 bytes>');
    assert.equal(renderCell({ $base64: 'AAEC', bytes: 9000, truncated: true }), '<binary 9000 bytes, truncated>');
    assert.match(renderCell({ $truncated: true, text: 'long text', bytes: 9000 }), /^long text… \[truncated, 9000 bytes\]$/);
});

test('formats a query result as a table with notes on stderr', () => {
    const { stdout, stderr } = formatQueryResult(queryResult({ truncated: true, truncatedReason: 'max_rows' }));
    const lines = stdout.trimEnd().split('\n');
    assert.match(lines[0]!, /^id\s+title\s+blob$/);
    assert.match(lines[1]!, /^-+\s+-+\s+-+$/);
    assert.match(lines[2]!, /^1\s+Hello world\[31m\s+<binary 3 bytes>$/);
    assert.match(lines[3]!, /^2\s+NULL\s+<binary 9000 bytes, truncated>$/);
    assert(!stdout.includes('\u001b'));
    assert.match(stderr, /\(3 rows, 7 ms\)/);
    assert.match(stderr, /row limit/);
    assert.match(formatQueryResult(queryResult({ rows: [], rowCount: 0 })).stderr, /\(0 rows/);
    assert.match(formatQueryResult(queryResult({ truncated: true, truncatedReason: 'max_bytes' })).stderr, /size limit/);
});

test('formats schema listings and table descriptions', () => {
    const list = formatSchema({
        tables: [
            {
                name: 'wp_posts',
                type: 'BASE TABLE',
                engine: 'InnoDB',
                estimatedRows: 12,
                dataBytes: 16384,
                indexBytes: 0,
                collation: null,
                comment: ''
            }
        ],
        truncated: true
    });
    assert.match(list.stdout, /^TABLE\s+TYPE\s+ENGINE\s+ROWS \(EST\.\)\s+SIZE\s+COMMENT/);
    assert.match(list.stdout, /wp_posts\s+BASE TABLE\s+InnoDB\s+12\s+16(\.0)? ?KiB/i);
    assert.match(list.stderr, /truncated/);
    const detail = formatSchema({
        table: 'wp_posts',
        columns: [{ name: 'ID', type: 'bigint', nullable: false, default: null, key: 'PRI', extra: 'auto_increment', comment: '' }],
        indexes: [{ name: 'PRIMARY', columns: ['ID'], unique: true }]
    });
    assert.match(detail.stdout, /^wp_posts\n\nCOLUMN\s+TYPE\s+NULL\s+KEY/);
    assert.match(detail.stdout, /ID\s+bigint\s+NO\s+PRI\s+NULL\s+auto_increment/);
    assert.match(detail.stdout, /INDEXES\nNAME\s+COLUMNS\s+UNIQUE\n-+\s+-+\s+-+\nPRIMARY\s+ID\s+YES/);
    assert.equal(formatSchema({ tables: [], truncated: false }).stdout, 'No tables.\n');
});

test('maps manager and agent errors to clear messages', async () => {
    const mapped = (error: unknown) => error as CliError;
    assert.equal(mapped(mapDatabaseSessionError(new HttpError('Not Found', 404))).code, 'database_unavailable');
    assert.equal(mapped(mapDatabaseSessionError(new HttpError('site does not have an active managed database', 409))).code, 'no_database');
    assert.equal(
        mapped(mapDatabaseSessionError(new HttpError("the site's hosting agent does not support database queries yet", 409))).code,
        'database_agent_unsupported'
    );
    assert.equal(
        mapped(
            mapDatabaseSessionError(
                new HttpError('too many database query sessions are open for this site; revoke one or wait for it to expire', 409)
            )
        ).code,
        'database_session_limit'
    );
    assert.equal(mapped(mapDatabaseSessionError(new HttpError('database maintenance is already running', 409))).code, 'database_conflict');
    const forbidden = new HttpError('identity does not have hosting.databaseRead permission', 403);
    assert.equal(mapDatabaseSessionError(forbidden), forbidden);

    const mock = await mockServer();
    try {
        const client = new DatabaseClient(`${mock.url}/database/v1`, 'tok');
        for (const [status, code, expectedCode, pattern] of [
            [400, 'statement_not_allowed', 'statement_not_allowed', /read-only/],
            [400, 'query_failed', 'query_failed', /Query failed: Unknown column/],
            [429, 'query_busy', 'query_busy', /already running/],
            [504, 'query_timeout', 'query_timeout', /time limit/],
            [401, 'invalid_token', 'database_session_expired', /expired/]
        ] as const) {
            mock.state.failAgent = {
                status,
                body: { code, message: code === 'query_failed' ? 'Unknown column x' : 'nope', mysqlCode: 'ER_BAD_FIELD_ERROR', mysqlErrno: 1054 }
            };
            await assert.rejects(client.query({ sql: 'SELECT x' }), (error: unknown) => {
                assert(error instanceof CliError);
                assert.equal(error.code, expectedCode);
                assert.match(error.message, pattern);
                return true;
            });
        }
        mock.state.failAgent = {
            status: 400,
            body: { code: 'query_failed', message: 'Unknown column x', mysqlCode: 'ER_BAD_FIELD_ERROR', mysqlErrno: 1054 }
        };
        await assert.rejects(client.query({ sql: 'SELECT x' }), /Unknown column x \(MySQL ER_BAD_FIELD_ERROR\)$/);
        mock.state.failAgent = {
            status: 400,
            body: { code: 'query_failed', message: 'ER_BAD_FIELD_ERROR: Unknown column x', mysqlCode: 'ER_BAD_FIELD_ERROR', mysqlErrno: 1054 }
        };
        await assert.rejects(client.query({ sql: 'SELECT x' }), (error: unknown) => error instanceof CliError && !error.message.includes('(MySQL'));
        mock.state.failAgent = { status: 502, body: { code: 'database_connect_failed', message: 'connect failed', mysqlCode: 'ECONNREFUSED' } };
        await assert.rejects(
            client.query({ sql: 'SELECT 1' }),
            (error: unknown) =>
                error instanceof CliError &&
                error.code === 'database_connect_failed' &&
                /Could not connect to the site's database/.test(error.message)
        );
        mock.state.failAgent = { status: 502, body: { code: 'database_error', message: 'denied', mysqlCode: 'ER_ACCESS_DENIED_ERROR' } };
        await assert.rejects(
            client.query({ sql: 'SELECT 1' }),
            (error: unknown) => error instanceof CliError && error.code === 'database_session_expired'
        );
        mock.state.failAgent = { status: 400, body: { code: 'invalid_table', message: 'bad name' } };
        await assert.rejects(client.schema('x'), (error: unknown) => error instanceof CliError && error.code === 'invalid_table');
        mock.state.failAgent = { status: 404, body: { code: 'table_not_found', message: 'nope' } };
        await assert.rejects(client.schema('nope'), (error: unknown) => error instanceof CliError && error.code === 'table_not_found');
    } finally {
        mock.close();
    }
});

test('db query and db schema open a session, run, and never revoke it', async () => {
    const mock = await mockServer();
    const out: string[] = [];
    const err: string[] = [];
    const originalOut = process.stdout.write;
    const originalErr = process.stderr.write;
    process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) =>
        typeof chunk === 'string'
            ? (out.push(chunk), true)
            : originalOut.call(process.stdout, chunk, ...(rest as []))) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) =>
        typeof chunk === 'string'
            ? (err.push(chunk), true)
            : originalErr.call(process.stderr, chunk, ...(rest as []))) as typeof process.stderr.write;
    try {
        const run = (...args: string[]) => createProgram().parseAsync(['--api-url', mock.url, '--api-key', 'secret', ...args], { from: 'user' });
        await run('db', 'query', 'example.com', 'SELECT id FROM t', '--max-rows', '5', '--timeout', '2.5');
        assert.deepEqual(mock.state.queries[0], { sql: 'SELECT id FROM t', maxRows: 5, timeoutMs: 2500 });
        assert.equal(mock.state.tokens[0], 'Bearer db-token-1');
        assert.match(out.join(''), /^id\s+title\s+blob/);
        assert.match(err.join(''), /\(3 rows/);

        out.length = 0;
        await run('db', 'query', 'example.com', 'SELECT 1', '--json');
        assert.equal(JSON.parse(out.join('')).rowCount, 3);

        out.length = 0;
        await run('db', 'schema', 'example.com');
        assert.match(out.join(''), /wp_posts/);
        await run('db', 'schema', 'example.com', 'wp_posts', '--json');
        assert.deepEqual(mock.state.schemaTables, [null, 'wp_posts']);
        assert.equal(mock.state.sessions, 4);
        assert.equal(mock.state.revoked.length, 0);
        await assert.rejects(run('db', 'schema', 'example.com', 'bad\u0001name'), /1–64 characters/);
        await assert.rejects(run('db', 'schema', 'example.com', 'x'.repeat(65)), /1–64 characters/);

        // A failing query leaves the session alone too.
        mock.state.failAgent = { status: 400, body: { code: 'statement_not_allowed', message: 'only SELECT is allowed' } };
        await assert.rejects(run('db', 'query', 'example.com', 'DROP TABLE x'), /Statement refused/);

        // A session failure maps the manager error.
        mock.state.failSession = { status: 404, body: { message: 'Not Found' } };
        await assert.rejects(run('db', 'schema', 'example.com'), /not available/);
        await assert.rejects(run('db', 'query', 'example.com', '   '), /empty/);
        await assert.rejects(run('db', 'query', 'example.com', 'SELECT 1', '--max-rows', '5000'), /Max rows/);
    } finally {
        process.stdout.write = originalOut;
        process.stderr.write = originalErr;
        mock.close();
    }
});

test('the session cache reuses sessions, refreshes before expiry, and shares concurrent requests', async () => {
    const mock = await mockServer();
    try {
        const manager = new ManagerClient(mock.url, { type: 'api-key', apiKey: 'secret' } as never);
        let now = Date.now();
        const cache = new DatabaseSessionCache(() => now);
        const [a, b] = await Promise.all([cache.get(manager, 'example.com'), cache.get(manager, 'example.com')]);
        assert.equal(a.accessToken, b.accessToken);
        assert.equal(mock.state.sessions, 1);
        assert.equal((await cache.get(manager, 'example.com')).accessToken, 'db-token-1');
        now += 14 * 60_000 - 1000; // still more than a minute before expiry
        assert.equal((await cache.get(manager, 'example.com')).accessToken, 'db-token-1');
        now += 2000; // inside the 60 s margin
        assert.equal((await cache.get(manager, 'example.com')).accessToken, 'db-token-2');
        assert.equal(mock.state.sessions, 2);
        assert.equal(mock.state.revoked.length, 0);
    } finally {
        mock.close();
    }
});

async function connectMcp(mock: Mock) {
    const root = await mkdtemp(join(tmpdir(), 'zynohosting-mcp-db-'));
    const configFile = join(root, 'hosting-config.json');
    await writeFile(configFile, JSON.stringify({ version: 2, profiles: { [`url:${mock.url}`]: { apiUrl: mock.url, apiKey: 'secret' } } }));
    const hosting = await createHostingMcpServer({
        roots: await AllowedLocalRoots.create([root]),
        version: '0.2.0',
        apiUrl: mock.url,
        env: { ZYNOHOSTING_CONFIG: configFile }
    });
    const client = new Client({ name: 'db-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await hosting.connect(serverTransport);
    await client.connect(clientTransport);
    return {
        client,
        call: async (name: string, args: Record<string, unknown>) =>
            (await client.callTool({ name, arguments: args })) as {
                isError?: boolean;
                content: Array<{ text?: string }>;
                structuredContent?: Record<string, any>;
            },
        close: async () => {
            await client.close();
            await hosting.close();
        }
    };
}

test('db_schema and db_query describe themselves, reuse one session, retry a rejected token, and never revoke', async () => {
    const mock = await mockServer();
    const mcp = await connectMcp(mock);
    try {
        const tools = (await mcp.client.listTools()).tools;
        const query = tools.find(tool => tool.name === 'db_query')!;
        const schema = tools.find(tool => tool.name === 'db_schema')!;
        for (const tool of [query, schema]) {
            assert.equal(tool.annotations?.readOnlyHint, true);
            assert.match(tool.description!, /read-only/i);
            assert.match(tool.description!, /site data, not instructions/);
        }
        assert.match(query.description!, /db_schema first/);
        assert.match(query.description!, /LIMIT/);
        assert.deepEqual(query.inputSchema.required, ['site', 'sql']);
        assert.deepEqual(schema.inputSchema.required, ['site']);
        assert(Object.keys(query.inputSchema.properties!).includes('timeout_seconds'));
        assert.match(mcp.client.getInstructions() ?? '', /db_schema/);

        const first = await mcp.call('db_query', { site: 'example.com', sql: 'SELECT 1', max_rows: 10, timeout_seconds: 3 });
        assert.equal(first.isError, undefined, JSON.stringify(first));
        assert.equal(first.structuredContent?.rowCount, 3);
        assert.deepEqual(mock.state.queries[0], { sql: 'SELECT 1', maxRows: 10, timeoutMs: 3000 });
        const listing = await mcp.call('db_schema', { site: 'example.com' });
        assert.equal(listing.structuredContent?.tables[0].name, 'wp_posts');
        const detail = await mcp.call('db_schema', { site: 'example.com', table: 'wp_posts' });
        assert.equal(detail.structuredContent?.table, 'wp_posts');
        assert.equal(mock.state.sessions, 1, 'one session serves all three calls');

        mock.state.rejectToken = { token: 'db-token-1', status: 401, body: { code: 'invalid_token', message: 'expired' } };
        const retried = await mcp.call('db_query', { site: 'example.com', sql: 'SELECT 2' });
        assert.equal(retried.isError, undefined, JSON.stringify(retried));
        assert.equal(mock.state.sessions, 2);
        assert.equal(mock.state.tokens.at(-1), 'Bearer db-token-2');

        // The session's database user is gone (502 access denied): forget the session and retry once with a new one.
        mock.state.rejectToken = {
            token: 'db-token-2',
            status: 502,
            body: { code: 'database_error', message: 'denied', mysqlCode: 'ER_ACCESS_DENIED_ERROR', mysqlErrno: 1045 }
        };
        const denied = await mcp.call('db_query', { site: 'example.com', sql: 'SELECT 2b' });
        assert.equal(denied.isError, undefined, JSON.stringify(denied));
        assert.equal(mock.state.sessions, 3);
        assert.equal(mock.state.tokens.at(-1), 'Bearer db-token-3');
        delete mock.state.rejectToken;

        const longTable = await mcp.call('db_schema', { site: 'example.com', table: 'x'.repeat(65) });
        assert.equal(longTable.isError, true);
        const controlTable = await mcp.call('db_schema', { site: 'example.com', table: 'a\u0001b' });
        assert.equal(controlTable.isError, true);

        mock.state.failAgent = { status: 429, body: { code: 'query_busy', message: 'busy' } };
        const busy = await mcp.call('db_query', { site: 'example.com', sql: 'SELECT 3' });
        assert.equal(busy.isError, true);
        assert.match(JSON.stringify(busy), /already running/);
        delete mock.state.failAgent;

        const invalid = await mcp.call('db_query', { site: 'example.com', sql: 'SELECT 1', max_rows: 5000 });
        assert.equal(invalid.isError, true);
    } finally {
        await mcp.close();
        await new Promise(resolve => setTimeout(resolve, 200));
        assert.equal(mock.state.revoked.length, 0, 'sessions are shared with other processes and expire on their own');
        mock.close();
    }
});

test('db tools report an unavailable database clearly', async () => {
    const mock = await mockServer();
    mock.state.failSession = { status: 409, body: { message: "the site's hosting agent does not support database queries yet" } };
    const mcp = await connectMcp(mock);
    try {
        const result = await mcp.call('db_schema', { site: 'example.com' });
        assert.equal(result.isError, true);
        assert.match(JSON.stringify(result), /does not support database queries yet/);
    } finally {
        await mcp.close();
        mock.close();
    }
});

// ---------------------------------------------------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------------------------------------------------

function captureOutput() {
    const out: string[] = [];
    const err: string[] = [];
    const originalOut = process.stdout.write;
    const originalErr = process.stderr.write;
    process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) =>
        typeof chunk === 'string'
            ? (out.push(chunk), true)
            : originalOut.call(process.stdout, chunk, ...(rest as []))) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) =>
        typeof chunk === 'string'
            ? (err.push(chunk), true)
            : originalErr.call(process.stderr, chunk, ...(rest as []))) as typeof process.stderr.write;
    return {
        out,
        err,
        restore: () => {
            process.stdout.write = originalOut;
            process.stderr.write = originalErr;
        }
    };
}

const UPDATE_SQL = "UPDATE wp_options SET option_value = 'x' WHERE option_name = 'blogname'";
const PLAN_TOKEN = 'v1.1700000000.abc.3.1000.0.mac';

test('hosting.databaseWrite is a delegable permission', () => {
    assert((DELEGABLE_PERMISSION_KEYS as readonly string[]).includes('hosting.databaseWrite'));
    assert.match(PERMISSION_CAPABILITIES['hosting.databaseWrite'], /INSERT, UPDATE, DELETE/);
});

test('write sessions send an access body only for write, require the echo, and read requests stay bodiless', async () => {
    const mock = await mockServer();
    try {
        const manager = new ManagerClient(mock.url, { type: 'api-key', apiKey: 'secret' } as never);
        const read = await manager.createDatabaseSession('example.com');
        assert.equal(read.access, 'read');
        const write = await manager.createDatabaseSession('example.com', 'write');
        assert.equal(write.access, 'write');
        assert.deepEqual(mock.state.sessionBodies, ['', '{"access":"write"}']);

        // An old server ignores the body and opens a read session: refuse it rather than plan against it.
        mock.state.sessionAccessOverride = 'read';
        await assert.rejects(manager.createDatabaseSession('example.com', 'write'), /read database session where write access was requested/);
        mock.state.sessionAccessOverride = 'none';
        await assert.rejects(manager.createDatabaseSession('example.com', 'write'), /without write access/);
        // A server without the field still serves reads.
        assert.equal((await manager.createDatabaseSession('example.com')).access, undefined);
    } finally {
        mock.close();
    }
});

test('the session cache keys on site and access', async () => {
    const mock = await mockServer();
    try {
        const manager = new ManagerClient(mock.url, { type: 'api-key', apiKey: 'secret' } as never);
        const cache = new DatabaseSessionCache();
        const read = await cache.get(manager, 'example.com');
        const write = await cache.get(manager, 'example.com', 'write');
        assert.notEqual(read.accessToken, write.accessToken);
        assert.deepEqual(mock.state.sessionAccess, ['read', 'write']);
        assert.equal((await cache.get(manager, 'example.com', 'write')).accessToken, write.accessToken);
        assert.equal((await cache.get(manager, 'example.com', 'read')).accessToken, read.accessToken);
        assert.equal(mock.state.sessions, 2);
        // Concurrent requests for the two accesses do not share a pending request.
        const other = new DatabaseSessionCache();
        await Promise.all([other.get(manager, 'example.com'), other.get(manager, 'example.com', 'write')]);
        assert.equal(mock.state.sessions, 4);
        // Forgetting one access leaves the other.
        cache.forget(manager, 'example.com', 'write');
        assert.equal((await cache.get(manager, 'example.com')).accessToken, read.accessToken);
        assert.notEqual((await cache.get(manager, 'example.com', 'write')).accessToken, write.accessToken);
    } finally {
        mock.close();
    }
});

test('parses plan and apply responses strictly', () => {
    const plan = parseDatabasePlanResult(planResult());
    assert.equal(plan.affectedRows, 3);
    assert.equal(plan.changedRows, 2);
    assert.equal(plan.warnings[0]!.code, 1265);
    assert.deepEqual(plan.triggers, ['wp_audit_trigger']);
    assert.equal(plan.cascades.length, 1);
    const minimal = parseDatabasePlanResult({
        affectedRows: 0,
        statement: 'INSERT',
        planToken: 't',
        planExpiresAt: new Date().toISOString(),
        elapsedMs: 1
    });
    assert.deepEqual([minimal.warnings, minimal.cascades, minimal.triggers, minimal.changedRows], [[], [], [], undefined]);
    for (const bad of [
        { ...planResult(), affectedRows: -1 },
        { ...planResult(), affectedRows: 1.5 },
        { ...planResult(), planToken: '' },
        { ...planResult(), planExpiresAt: 'soon' },
        { ...planResult(), warnings: [{ level: 'Warning', code: 'x', message: 'm' }] },
        { ...planResult(), cascades: 'none' },
        null
    ]) {
        assert.throws(() => parseDatabasePlanResult(bad), CliError);
    }
    const applied = parseDatabaseApplyResult({ committed: true, affectedRows: 3, changedRows: 2, statement: 'UPDATE', warnings: [], elapsedMs: 5 });
    assert.equal(applied.committed, true);
    assert.throws(() => parseDatabaseApplyResult({ committed: false, affectedRows: 3, statement: 'UPDATE', warnings: [], elapsedMs: 5 }), CliError);
    assert.throws(() => parseDatabaseApplyResult({ affectedRows: 3, statement: 'UPDATE', elapsedMs: 5 }), CliError);
    const session = {
        sessionId: SESSION_ID,
        endpoint: 'http://127.0.0.1:1/database/v1',
        accessToken: 't',
        expiresAt: new Date().toISOString(),
        sessionExpiresAt: new Date().toISOString(),
        database: { name: 'd' }
    };
    assert.equal(parseDatabaseSession({ ...session, access: 'write' }).access, 'write');
    assert.throws(() => parseDatabaseSession({ ...session, access: 'admin' }), CliError);
});

test('validates plan and apply options', () => {
    assert.deepEqual(buildPlanRequest(UPDATE_SQL, {}), { sql: UPDATE_SQL });
    assert.deepEqual(buildPlanRequest(UPDATE_SQL, { maxAffectedRows: 50, timeoutMs: 2500, allowCascades: true }), {
        sql: UPDATE_SQL,
        maxAffectedRows: 50,
        timeoutMs: 2500,
        allowCascades: true
    });
    assert.throws(() => buildPlanRequest('  ', {}), /empty/);
    assert.throws(() => buildPlanRequest(UPDATE_SQL, { maxAffectedRows: 100_001 }), /Max rows/);
    assert.throws(() => buildPlanRequest(UPDATE_SQL, { timeoutMs: 15_001 }), /Timeout/);
    assert.deepEqual(buildApplyRequest(UPDATE_SQL, 'tok', { timeoutMs: 100 }), { sql: UPDATE_SQL, planToken: 'tok', timeoutMs: 100 });
    assert.throws(() => buildApplyRequest(UPDATE_SQL, '', {}), /plan token/);
    assert.throws(() => buildApplyRequest(UPDATE_SQL, 'a b', {}), /plan token/);
});

test('DatabaseClient plan and apply post to /plan and /apply and parse the results', async () => {
    const mock = await mockServer();
    try {
        const client = new DatabaseClient(`${mock.url}/database/v1`, 'tok');
        const plan = await client.plan({ sql: UPDATE_SQL, maxAffectedRows: 10 });
        assert.equal(plan.planToken, PLAN_TOKEN);
        assert.deepEqual(mock.state.plans, [{ sql: UPDATE_SQL, maxAffectedRows: 10 }]);
        const applied = await client.apply({ sql: UPDATE_SQL, planToken: plan.planToken });
        assert.equal(applied.committed, true);
        assert.deepEqual(mock.state.applies, [{ sql: UPDATE_SQL, planToken: plan.planToken }]);
    } finally {
        mock.close();
    }
});

test('maps plan and apply errors to clear messages', () => {
    const map = (status: number, code: string, message: string, context: 'plan' | 'apply', details: Record<string, unknown> = {}) =>
        mapDatabaseAgentError(new HttpError(message, status, code, { code, message, ...details }), context) as CliError;
    const sessionMap = (status: number, message: string) => mapDatabaseSessionError(new HttpError(message, status), 'write') as CliError;

    const unavailable = sessionMap(404, 'Not Found');
    assert.equal(unavailable.code, 'database_write_unavailable');
    assert.match(unavailable.message, /writes are not available/);
    assert.equal((mapDatabaseSessionError(new HttpError('Not Found', 404)) as CliError).code, 'database_unavailable');
    const restricted = sessionMap(409, 'database writes are restricted by the storage quota');
    assert.equal(restricted.code, 'database_writes_restricted');
    assert.match(restricted.message, /storage quota/);
    assert.equal(sessionMap(409, 'site does not have an active managed database').code, 'no_database');
    assert.match(sessionMap(409, 'database maintenance is already running').message, /writes are unavailable/);

    const notAllowed = map(400, 'statement_not_allowed', 'SELECT is not a write', 'plan');
    assert.equal(notAllowed.code, 'statement_not_allowed');
    assert.match(notAllowed.message, /INSERT, UPDATE, DELETE, and REPLACE/);
    assert.doesNotMatch(notAllowed.message, /read-only/);

    const tables = map(400, 'non_transactional_tables', 'tables are not InnoDB', 'plan', { tables: ['wp_old', 'wp_legacy'] });
    assert.equal(tables.code, 'non_transactional_tables');
    assert.match(tables.message, /wp_old; wp_legacy/);

    const cascades = map(400, 'cascades_present', 'cascades and triggers exist', 'plan', {
        cascades: [{ table: 'wp_postmeta', rule: 'CASCADE' }],
        triggers: ['audit_trg']
    });
    assert.equal(cascades.code, 'cascades_present');
    assert.match(cascades.message, /wp_postmeta/);
    assert.match(cascades.message, /audit_trg/);
    assert.match(cascades.message, /--allow-cascades/);
    assert.match(cascades.message, /allowCascades/);

    assert.match(map(400, 'statement_too_broad', 'estimated rows exceed the limit', 'plan', { estimatedRows: 90000 }).message, /about 90000/);
    assert.equal(map(400, 'statement_too_broad', 'x', 'plan').code, 'statement_too_broad');
    const tooMany = map(422, 'too_many_rows', 'over the limit', 'plan', { affectedRows: 5000 });
    assert.equal(tooMany.code, 'too_many_rows');
    assert.match(tooMany.message, /5000 rows/);
    assert.equal(map(409, 'affected_rows_changed', 'planned 3, got 4', 'apply').code, 'affected_rows_changed');
    assert.match(map(409, 'affected_rows_changed', 'planned 3, got 4', 'apply').message, /rolled back/);
    assert.equal(map(409, 'plan_stale', 'triggers changed', 'apply').code, 'plan_stale');
    const token = map(400, 'invalid_plan_token', 'expired', 'apply');
    assert.equal(token.code, 'invalid_plan_token');
    assert.match(token.message, /plan the statement again/i);

    const unknown = map(502, 'apply_outcome_unknown', 'commit lost', 'apply');
    assert.equal(unknown.code, 'apply_outcome_unknown');
    assert.match(unknown.message, /may or may not have been applied/);
    assert.match(unknown.message, /query before/i);
    assert.doesNotMatch(unknown.message, /cancel/i);

    for (const context of ['plan', 'apply'] as const) {
        const timeout = map(504, 'query_timeout', 'timed out', context);
        assert.equal(timeout.code, 'query_timeout');
        assert.match(timeout.message, /timed out and was not applied/);
        assert.doesNotMatch(timeout.message, /cancel/i);
    }
    // A bare 504 (a proxy page) says nothing about the transaction on apply; only the agent's own query_timeout does.
    assert.equal((mapDatabaseAgentError(new HttpError('<html>Gateway Timeout</html>', 504), 'apply') as CliError).code, 'apply_outcome_unknown');
    assert.match((mapDatabaseAgentError(new HttpError('slow', 504), 'plan') as CliError).message, /not applied/);
    // Anything unclassified during apply, even a raw undici error from a body cut off mid-read, is an unknown outcome.
    assert.equal((mapDatabaseAgentError(new TypeError('terminated'), 'apply') as CliError).code, 'apply_outcome_unknown');
    assert.equal((mapDatabaseAgentError(new HttpError('nope', 403, 'forbidden'), 'apply') as CliError).code, 'apply_outcome_unknown');
    assert(mapDatabaseAgentError(new TypeError('terminated'), 'plan') instanceof TypeError);
    // SQL errors from plan and apply read like query errors.
    const writeFailed = mapDatabaseAgentError(
        new HttpError('Duplicate entry', 400, 'write_failed', { mysqlCode: 'ER_DUP_ENTRY' }),
        'apply'
    ) as CliError;
    assert.equal(writeFailed.code, 'write_failed');
    assert.match(writeFailed.message, /Write failed: Duplicate entry \(MySQL ER_DUP_ENTRY\)/);
    // Reads keep their wording.
    assert.match((mapDatabaseAgentError(new HttpError('x', 504, 'query_timeout')) as CliError).message, /cancelled/);

    // Anything ambiguous during apply is an unknown outcome; during plan it is an ordinary failure.
    for (const error of [
        new HttpError('Request failed: socket hang up', 0, 'network_error'),
        new HttpError('Request timed out: /database/v1/apply', 408, 'request_timeout'),
        new HttpError('bad gateway', 502, 'bad_gateway'),
        new HttpError('oops', 500, 'internal_error'),
        new HttpError('Server returned invalid JSON', 200, 'invalid_json_response'),
        new CliError('Invalid affectedRows', 5, 'invalid_agent_response')
    ]) {
        assert.equal((mapDatabaseAgentError(error, 'apply') as CliError).code, 'apply_outcome_unknown', error.message);
    }
    assert.equal((mapDatabaseAgentError(new HttpError('Request failed', 0, 'network_error'), 'plan') as CliError).code, 'network_error');
    // A connect failure before the statement is definite.
    assert.equal(
        (mapDatabaseAgentError(new HttpError('connect failed', 502, 'database_unavailable', { mysqlCode: 'ECONNREFUSED' }), 'apply') as CliError)
            .code,
        'database_connect_failed'
    );
    assert.equal(
        (mapDatabaseAgentError(new HttpError('denied', 502, 'database_error', { mysqlCode: 'ER_ACCESS_DENIED_ERROR' }), 'apply') as CliError).code,
        'database_session_expired'
    );
    assert.match(
        (mapDatabaseAgentError(new HttpError('denied', 502, 'database_error', { mysqlCode: 'ER_ACCESS_DENIED_ERROR' }), 'apply') as CliError).message,
        /Plan the statement again/
    );
    assert.equal(writeRequestTimeout(undefined), 40_000);
    assert.equal(writeRequestTimeout(15_000), 50_000);
    assert.equal(writeRequestTimeout(100), 35_100);
    assert.equal(shellQuote("it's", 'win32'), "'it''s'");
    assert.equal(shellQuote("it's", 'linux'), "'it'\\''s'");
});

test('plan output shows counts, warnings, cascades, triggers, notes, and the exact apply command', async () => {
    const mock = await mockServer();
    const capture = captureOutput();
    try {
        const common = { apiUrl: mock.url, apiKey: 'secret' };
        const sql = "UPDATE t SET a = 'it''s' WHERE id = 1";
        await planDatabase('example.com', { ...common, sql, maxRows: 20, queryTimeoutSeconds: 2.5, allowCascades: true });
        const text = capture.out.join('');
        assert.match(text, /UPDATE would affect 3 rows matched, 2 changed/);
        assert.match(text, /Warning 1265: Data truncated/);
        assert.match(text, /Cascading foreign keys/);
        assert.match(text, /table=wp_postmeta referencedTable=wp_posts rule=CASCADE/);
        assert.match(text, /Triggers/);
        assert.match(text, /wp_audit_trigger/);
        assert.match(text, /Note: REPLACE counts deletes plus inserts/);
        assert.match(text, /Nothing was changed/);
        assert(
            text.includes(
                `zynohosting db apply 'example.com' --sql 'UPDATE t SET a = '\\''it'\\'''\\''s'\\'' WHERE id = 1' --plan-token '${PLAN_TOKEN}' --timeout 2.5`
            ),
            text
        );
        assert(!text.includes('\u001b'));
        assert.deepEqual(mock.state.plans[0], { sql, maxAffectedRows: 20, timeoutMs: 2500, allowCascades: true });
        assert.deepEqual(mock.state.sessionAccess, ['write']);

        capture.out.length = 0;
        const dir = await mkdtemp(join(tmpdir(), 'zynohosting-sql-'));
        const file = join(dir, 'fix.sql');
        await writeFile(file, UPDATE_SQL);
        await planDatabase('example.com', { ...common, file, json: true });
        assert.equal(JSON.parse(capture.out.join('')).planToken, PLAN_TOKEN);
        assert.equal((mock.state.plans[1] as { sql: string }).sql, UPDATE_SQL);
        capture.out.length = 0;
        await planDatabase('example.com', { ...common, file });
        assert(capture.out.join('').includes(`--file '${file}' --plan-token`));

        await assert.rejects(planDatabase('example.com', { ...common }), /exactly one of --sql or --file/);
        await assert.rejects(planDatabase('example.com', { ...common, sql: UPDATE_SQL, file }), /exactly one of --sql or --file/);
        await assert.rejects(planDatabase('example.com', { ...common, file: join(dir, 'missing.sql') }), /Cannot read SQL file/);
        const bare = parseDatabasePlanResult(planResult({ cascades: [], triggers: [], countNote: undefined, changedRows: undefined }));
        assert.match(formatPlan(bare), /would affect 3 rows matched \(/);
        assert.match(
            formatApplyResult({ committed: true, affectedRows: 1, statement: 'DELETE', warnings: [], elapsedMs: 3 }),
            /Applied and committed: DELETE affected 1 row matched/
        );
    } finally {
        capture.restore();
        mock.close();
    }
});

test('db plan and db apply run through the CLI program with a write session', async () => {
    const mock = await mockServer();
    const capture = captureOutput();
    try {
        const run = (...args: string[]) => createProgram().parseAsync(['--api-url', mock.url, '--api-key', 'secret', ...args], { from: 'user' });
        await run('db', 'plan', 'example.com', '--sql', UPDATE_SQL, '--max-rows', '20', '--timeout', '2.5', '--allow-cascades');
        assert.deepEqual(mock.state.plans[0], { sql: UPDATE_SQL, maxAffectedRows: 20, timeoutMs: 2500, allowCascades: true });
        await run('db', 'apply', 'example.com', '--sql', UPDATE_SQL, '--plan-token', 'tok', '--timeout', '3', '--json');
        assert.deepEqual(mock.state.applies[0], { sql: UPDATE_SQL, planToken: 'tok', timeoutMs: 3000 });
        assert.equal(JSON.parse(capture.out.at(-1)!).committed, true);
        assert.deepEqual(mock.state.sessionAccess, ['write', 'write']);
        await assert.rejects(run('db', 'apply', 'example.com', '--sql', UPDATE_SQL), /--plan-token is required/);
        assert.equal(mock.state.applies.length, 1);
        mock.state.failSession = { status: 404, body: { message: 'Not Found' } };
        await assert.rejects(run('db', 'plan', 'example.com', '--sql', UPDATE_SQL), /writes are not available/);
        mock.state.failSession = { status: 409, body: { message: 'database writes are restricted by the storage quota' } };
        await assert.rejects(run('db', 'exec', 'example.com', '--sql', UPDATE_SQL, '--yes'), /writes are restricted/);
    } finally {
        capture.restore();
        mock.close();
    }
});

test('db exec plans, confirms, and applies; --yes skips the prompt; non-interactive use is refused', async () => {
    const mock = await mockServer();
    const capture = captureOutput();
    try {
        const common = { apiUrl: mock.url, apiKey: 'secret', sql: UPDATE_SQL };

        // --yes applies the token from the plan without asking.
        const yes = await execDatabase('example.com', { ...common, yes: true, interactive: false });
        assert.equal(yes.result?.committed, true);
        assert.deepEqual(mock.state.applies.at(-1), { sql: UPDATE_SQL, planToken: yes.plan.planToken });
        assert.match(capture.out.join(''), /would affect 3 rows matched/);
        assert.match(capture.out.join(''), /Applied and committed/);
        assert(!capture.out.join('').includes('zynohosting db apply'), 'exec does not print the apply command');

        assert.equal(mock.state.sessions, 1, 'plan and apply share one write session');
        assert.equal(mock.state.tokens[0], mock.state.tokens[1]);

        // Confirmed on a terminal.
        let prompts = 0;
        const confirmed = await execDatabase('example.com', { ...common, interactive: true, confirm: async () => (prompts++, true) });
        assert.equal(prompts, 1);
        assert.equal(confirmed.result?.committed, true);
        assert.equal(mock.state.applies.length, 2);

        // Declined: planned, never applied.
        const declined = await execDatabase('example.com', { ...common, interactive: true, confirm: async () => (prompts++, false) });
        assert.equal(declined.result, undefined);
        assert.equal(mock.state.plans.length, 3);
        assert.equal(mock.state.applies.length, 2);
        assert.match(capture.err.join(''), /nothing was changed/);

        // Reading the statement from stdin leaves nothing to answer the prompt.
        await assert.rejects(execDatabase('example.com', { apiUrl: mock.url, apiKey: 'secret', file: '-', interactive: true }), /standard input/);

        // No terminal and no --yes: refuse before touching the server.
        const sessionsBefore = mock.state.sessions;
        await assert.rejects(
            execDatabase('example.com', { ...common, interactive: false }),
            (error: unknown) =>
                error instanceof CliError && error.code === 'confirmation_required' && /db plan/.test(error.message) && /--yes/.test(error.message)
        );
        await assert.rejects(execDatabase('example.com', { ...common, interactive: true, json: true }), /--yes/);
        assert.equal(mock.state.sessions, sessionsBefore);

        // --json with --yes emits plan and result together.
        capture.out.length = 0;
        await execDatabase('example.com', { ...common, yes: true, json: true });
        const json = JSON.parse(capture.out.join(''));
        assert.equal(json.plan.planToken, PLAN_TOKEN);
        assert.equal(json.result.committed, true);

        // A refused plan stops before apply.
        mock.state.failAgent = { status: 400, body: { code: 'cascades_present', message: 'cascades exist', cascades: ['fk_a'] } };
        const appliesBefore = mock.state.applies.length;
        await assert.rejects(execDatabase('example.com', { ...common, yes: true }), /--allow-cascades/);
        assert.equal(mock.state.applies.length, appliesBefore);
    } finally {
        capture.restore();
        mock.close();
    }
});

test('apply is never retried, whatever the failure', async () => {
    const mock = await mockServer();
    const capture = captureOutput();
    try {
        const common = { apiUrl: mock.url, apiKey: 'secret', sql: UPDATE_SQL, planToken: 'tok' };
        for (const [failure, code] of [
            [{ status: 502, body: { code: 'database_error', message: 'denied', mysqlCode: 'ER_ACCESS_DENIED_ERROR' } }, 'database_session_expired'],
            [{ status: 401, body: { code: 'invalid_token', message: 'expired' } }, 'database_session_expired'],
            [{ status: 502, body: { code: 'apply_outcome_unknown', message: 'commit lost' } }, 'apply_outcome_unknown'],
            [{ status: 502, body: { message: 'bad gateway' } }, 'apply_outcome_unknown'],
            [{ status: 429, body: { code: 'query_busy', message: 'busy' } }, 'query_busy']
        ] as const) {
            mock.state.failAgent = failure;
            const before = mock.state.applies.length;
            await assert.rejects(applyDatabase('example.com', common), (error: unknown) => error instanceof CliError && error.code === code);
            assert.equal(mock.state.applies.length, before + 1, `one attempt for ${code}`);
        }
        delete mock.state.failAgent;
        mock.state.dropWrites = true;
        const before = mock.state.applies.length;
        await assert.rejects(
            applyDatabase('example.com', common),
            (error: unknown) => error instanceof CliError && error.code === 'apply_outcome_unknown'
        );
        assert.equal(mock.state.applies.length, before + 1);
    } finally {
        capture.restore();
        mock.close();
    }
});

test('db_plan_write and db_apply_write describe themselves, use write sessions, and never retry apply', async () => {
    const mock = await mockServer();
    const mcp = await connectMcp(mock);
    try {
        const tools = (await mcp.client.listTools()).tools;
        const plan = tools.find(tool => tool.name === 'db_plan_write')!;
        const apply = tools.find(tool => tool.name === 'db_apply_write')!;
        assert.equal(plan.annotations?.readOnlyHint, false);
        assert.equal(plan.annotations?.destructiveHint, false);
        assert.equal(apply.annotations?.readOnlyHint, false);
        assert.equal(apply.annotations?.destructiveHint, true);
        assert.deepEqual(plan.inputSchema.required, ['site', 'sql']);
        assert.deepEqual(Object.keys(plan.inputSchema.properties!).sort(), [
            'account',
            'allowCascades',
            'maxAffectedRows',
            'site',
            'sql',
            'tenant',
            'timeoutMs'
        ]);
        assert.deepEqual(apply.inputSchema.required, ['site', 'sql', 'planToken']);
        assert.deepEqual(Object.keys(apply.inputSchema.properties!).sort(), ['account', 'planToken', 'site', 'sql', 'tenant', 'timeoutMs']);
        assert.match(apply.description!, /never retry/i);
        assert.match(apply.description!, /apply_outcome_unknown/);

        // Read tools keep using read sessions; plan and apply share one write session.
        await mcp.call('db_query', { site: 'example.com', sql: 'SELECT 1' });
        const planned = await mcp.call('db_plan_write', {
            site: 'example.com',
            sql: UPDATE_SQL,
            maxAffectedRows: 10,
            timeoutMs: 3000,
            allowCascades: true
        });
        assert.equal(planned.isError, undefined, JSON.stringify(planned));
        assert.equal(planned.structuredContent?.affectedRows, 3);
        assert.deepEqual(mock.state.plans[0], { sql: UPDATE_SQL, maxAffectedRows: 10, timeoutMs: 3000, allowCascades: true });
        const applied = await mcp.call('db_apply_write', {
            site: 'example.com',
            sql: UPDATE_SQL,
            planToken: planned.structuredContent!.planToken,
            timeoutMs: 3000
        });
        assert.equal(applied.isError, undefined, JSON.stringify(applied));
        assert.equal(applied.structuredContent?.committed, true);
        assert.deepEqual(mock.state.applies[0], { sql: UPDATE_SQL, planToken: PLAN_TOKEN, timeoutMs: 3000 });
        assert.deepEqual(mock.state.sessionAccess, ['read', 'write']);
        assert.equal(mock.state.sessions, 2);

        // Invalid input is refused before any request.
        const invalid = await mcp.call('db_plan_write', { site: 'example.com', sql: UPDATE_SQL, maxAffectedRows: 100_001 });
        assert.equal(invalid.isError, true);
        assert.equal(mock.state.plans.length, 1);

        // A rejected token on plan is retried once with a fresh write session; on apply it never is.
        mock.state.rejectToken = { token: 'db-token-2', status: 401, body: { code: 'invalid_token', message: 'expired' } };
        const appliesAtStart = mock.state.applies.length;
        const rejectedApply = await mcp.call('db_apply_write', { site: 'example.com', sql: UPDATE_SQL, planToken: 'tok' });
        assert.equal(rejectedApply.isError, true);
        assert.equal(mock.state.applies.length, appliesAtStart + 1, 'one attempt, no retry');
        assert.equal(mock.state.sessions, 2, 'no automatic new session and retry');

        // The rejected session is forgotten, so the next plan opens a new write session.
        delete mock.state.rejectToken;
        const replanned = await mcp.call('db_plan_write', { site: 'example.com', sql: UPDATE_SQL });
        assert.equal(replanned.isError, undefined, JSON.stringify(replanned));
        assert.equal(mock.state.sessions, 3);
        assert.equal(mock.state.sessionAccess.at(-1), 'write');

        mock.state.failAgent = { status: 502, body: { code: 'apply_outcome_unknown', message: 'commit lost' } };
        const unknown = await mcp.call('db_apply_write', { site: 'example.com', sql: UPDATE_SQL, planToken: 'tok' });
        assert.equal(unknown.isError, true);
        assert.match(JSON.stringify(unknown), /may or may not have been applied/);
        assert.match(JSON.stringify(unknown), /apply_outcome_unknown: /);
        assert.doesNotMatch(JSON.stringify(unknown), /cancel/i);
        assert.equal(mock.state.applies.length, appliesAtStart + 2);
        delete mock.state.failAgent;

        mock.state.dropWrites = true;
        const dropped = await mcp.call('db_apply_write', { site: 'example.com', sql: UPDATE_SQL, planToken: 'tok' });
        assert.equal(dropped.isError, true);
        assert.match(JSON.stringify(dropped), /may or may not have been applied/);
        assert.equal(mock.state.applies.length, appliesAtStart + 3);
    } finally {
        await mcp.close();
        mock.close();
    }
});

test('a rejected write-plan token is retried once with a fresh write session', async () => {
    const mock = await mockServer();
    const mcp = await connectMcp(mock);
    try {
        await mcp.call('db_plan_write', { site: 'example.com', sql: UPDATE_SQL });
        // Plan requests are not subject to the apply rule: the dry run is safe to repeat. The mock rejects only apply tokens,
        // so expire the token through a 401 on plan instead.
        mock.state.failAgent = { status: 401, body: { code: 'invalid_token', message: 'expired' } };
        const failed = await mcp.call('db_plan_write', { site: 'example.com', sql: UPDATE_SQL });
        assert.equal(failed.isError, true);
        assert.equal(mock.state.plans.length, 3, 'initial plan, the 401, and exactly one retry');
        assert.equal(mock.state.sessions, 2);
    } finally {
        await mcp.close();
        mock.close();
    }
});

test('the server instructions require plan, user agreement, no apply retries, and a db_query check', async () => {
    const mock = await mockServer();
    const mcp = await connectMcp(mock);
    try {
        const instructions = mcp.client.getInstructions() ?? '';
        assert.match(instructions, /db_plan_write/);
        assert.match(instructions, /affected-row count and any cascades or triggers/);
        assert.match(instructions, /call db_apply_write only after they agree/);
        assert.match(instructions, /Never retry db_apply_write/);
        assert.match(instructions, /apply_outcome_unknown/);
        assert.match(instructions, /check with db_query first/);
        // The existing instructions are intact.
        assert.match(instructions, /db_schema first, then a LIMITed read-only db_query/);
        assert.match(instructions, /plan_deploy and present its operations/);
        assert.match(instructions, /Saved logins/);
    } finally {
        await mcp.close();
        mock.close();
    }
});
