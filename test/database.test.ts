import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { DatabaseClient, mapDatabaseSessionError } from '../src/api/database-client.js';
import { ManagerClient } from '../src/api/manager-client.js';
import { createProgram } from '../src/cli.js';
import { buildQueryRequest, formatQueryResult, formatSchema, renderCell } from '../src/commands/database.js';
import { CliError, HttpError } from '../src/errors.js';
import { DatabaseSessionCache } from '../src/mcp/database.js';
import { AllowedLocalRoots } from '../src/mcp/local-paths.js';
import { createHostingMcpServer } from '../src/mcp/server.js';
import { DELEGABLE_PERMISSION_KEYS, PERMISSION_CAPABILITIES } from '../src/permissions.js';
import { parseDatabaseQueryResult, parseDatabaseSchema, parseDatabaseSession, type DatabaseQueryResult } from '../src/protocol.js';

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

interface Mock {
    url: string;
    state: {
        sessions: number;
        revoked: string[];
        queries: unknown[];
        schemaTables: Array<string | null>;
        tokens: string[];
        failSession?: { status: number; body: unknown };
        failAgent?: { status: number; body: unknown };
        rejectToken?: { token: string; status: number; body: unknown };
        expiresInMs: number;
    };
    close(): void;
}

async function mockServer(): Promise<Mock> {
    const state: Mock['state'] = { sessions: 0, revoked: [], queries: [], schemaTables: [], tokens: [], expiresInMs: 15 * 60_000 };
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
            const token = `db-token-${++tokenCounter}`;
            response.statusCode = 201;
            response.end(
                JSON.stringify({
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
