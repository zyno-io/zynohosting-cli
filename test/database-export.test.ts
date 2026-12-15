import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';

import { mapDatabaseExportError } from '../src/api/database-client.js';
import { createProgram } from '../src/cli.js';
import { defaultExportFileName, exportDatabase } from '../src/commands/database-export.js';
import { CliError, HttpError } from '../src/errors.js';
import { AllowedLocalRoots } from '../src/mcp/local-paths.js';
import { createHostingMcpServer } from '../src/mcp/server.js';
import { parseDatabaseExportSession } from '../src/protocol.js';

process.env.DISPLAY ||= ':0';

const EXPORT_ID = '33333333-3333-4333-8333-333333333333';
const DUMP = '-- MariaDB dump\nCREATE TABLE t (id int);\nINSERT INTO t VALUES (1);\n-- Dump completed on 2026-12-14 10:00:00\n';

type DumpMode = 'trailer-complete' | 'marker-only' | 'trailer-error' | 'truncated' | 'stall' | 'no-marker' | 'unauthorized' | 'not-gzip';

interface Mock {
    url: string;
    close(): void;
    state: {
        posts: number;
        downloads: number;
        mode: DumpMode;
        failPost?: { status: number; body: unknown } | undefined;
        maxDownloadBytes?: number;
        authorization: string[];
        stalled?: () => void;
    };
}

function jwt(claims: Record<string, unknown>): string {
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    return `${part({ alg: 'EdDSA' })}.${part(claims)}.sig`;
}

async function mockServer(): Promise<Mock> {
    const state: Mock['state'] = { posts: 0, downloads: 0, mode: 'trailer-complete', authorization: [] };
    const server: Server = createServer((request, response) => {
        const url = new URL(request.url ?? '/', 'http://x');
        const port = (server.address() as { port: number }).port;
        if (url.pathname === '/v1/sites/example.com/database-export' && request.method === 'POST') {
            state.posts++;
            response.setHeader('Content-Type', 'application/json');
            if (state.failPost) {
                response.statusCode = state.failPost.status;
                response.end(JSON.stringify(state.failPost.body));
                return;
            }
            response.statusCode = 201;
            response.end(
                JSON.stringify({
                    exportId: EXPORT_ID,
                    endpoint: `http://127.0.0.1:${port}/@zh/database-export/v1/dump`,
                    accessToken: jwt({ max_download_bytes: state.maxDownloadBytes ?? 20 * 1024 ** 3 }),
                    expiresAt: new Date(Date.now() + 1_200_000).toISOString()
                })
            );
        } else if (url.pathname === '/@zh/database-export/v1/dump' && request.method === 'GET') {
            state.downloads++;
            state.authorization.push(request.headers.authorization ?? '');
            if (state.mode === 'unauthorized') {
                response.statusCode = 401;
                response.setHeader('Content-Type', 'application/json');
                response.end(JSON.stringify({ code: 'token_expired', message: 'deployment token is expired or not active' }));
                return;
            }
            if (state.mode === 'not-gzip') {
                response.setHeader('Content-Type', 'application/gzip');
                response.end('this is not gzip');
                return;
            }
            const body = gzipSync(state.mode === 'no-marker' ? DUMP.replace('-- Dump completed', '-- Something else') : DUMP);
            response.setHeader('Content-Type', 'application/gzip');
            if (state.mode === 'stall') {
                response.write(body.subarray(0, Math.floor(body.length / 2)));
                state.stalled = () => request.socket.destroy();
                return;
            }
            if (state.mode === 'truncated') {
                response.write(body.subarray(0, Math.floor(body.length / 2)));
                setTimeout(() => request.socket.destroy(), 20);
                return;
            }
            if (state.mode === 'trailer-complete' || state.mode === 'trailer-error') {
                response.setHeader('Trailer', 'X-ZH-Export-Status');
                response.write(body);
                response.addTrailers({ 'X-ZH-Export-Status': state.mode === 'trailer-complete' ? 'complete' : 'error' });
                response.end();
                return;
            }
            response.end(body);
        } else {
            response.statusCode = 404;
            response.end();
        }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    return { url: `http://127.0.0.1:${port}`, close: () => server.close(), state };
}

function captureOutput() {
    const out: string[] = [];
    const original = process.stdout.write;
    process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) =>
        typeof chunk === 'string' ? (out.push(chunk), true) : original.call(process.stdout, chunk, ...(rest as []))) as typeof process.stdout.write;
    return {
        out,
        restore: () => {
            process.stdout.write = original;
        }
    };
}

async function tempDir() {
    return mkdtemp(join(tmpdir(), 'zynohosting-export-'));
}

const common = (mock: Mock) => ({ apiUrl: mock.url, apiKey: 'secret' });

test('db export writes the verified dump, prints path and bytes, and leaves no temporary file', async () => {
    const mock = await mockServer();
    const capture = captureOutput();
    try {
        const dir = await tempDir();
        const output = join(dir, 'site.sql.gz');
        const result = await exportDatabase('example.com', { ...common(mock), output });
        assert.equal(result.path, output);
        assert.equal(result.exportId, EXPORT_ID);
        assert.equal(result.bytes, (await stat(output)).size);
        assert.deepEqual(await readdir(dir), ['site.sql.gz']);
        assert.match(capture.out.join(''), new RegExp(`Wrote ${output.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(.+, ${result.bytes} bytes\\)`));
        assert.equal(mock.state.posts, 1);
        assert.match(mock.state.authorization[0]!, /^Bearer /);

        capture.out.length = 0;
        const json = join(dir, 'nested', 'again.sql.gz');
        await exportDatabase('example.com', { ...common(mock), output: json, json: true });
        assert.deepEqual(Object.keys(JSON.parse(capture.out.join(''))).sort(), ['bytes', 'exportId', 'path', 'site']);
    } finally {
        capture.restore();
        mock.close();
    }
});

test('db export accepts a complete dump whose trailer was stripped, using the completion marker', async () => {
    const mock = await mockServer();
    const capture = captureOutput();
    try {
        mock.state.mode = 'marker-only';
        const dir = await tempDir();
        await exportDatabase('example.com', { ...common(mock), output: join(dir, 'a.sql.gz') });
        mock.state.mode = 'no-marker';
        await assert.rejects(
            exportDatabase('example.com', { ...common(mock), output: join(dir, 'b.sql.gz') }),
            (error: unknown) => error instanceof CliError && error.code === 'network_error' && /could not be verified/.test(error.message)
        );
        assert.deepEqual(await readdir(dir), ['a.sql.gz']);
    } finally {
        capture.restore();
        mock.close();
    }
});

test('db export refuses to overwrite before starting an export, and --force replaces the file', async () => {
    const mock = await mockServer();
    const capture = captureOutput();
    try {
        const dir = await tempDir();
        const output = join(dir, 'site.sql.gz');
        await writeFile(output, 'precious');
        await assert.rejects(
            exportDatabase('example.com', { ...common(mock), output }),
            (error: unknown) => error instanceof CliError && error.code === 'destination_exists'
        );
        assert.equal(mock.state.posts, 0, 'no export is started for a destination that is refused');
        assert.equal(await readFile(output, 'utf8'), 'precious');
        await assert.rejects(
            exportDatabase('example.com', { ...common(mock), output: dir }),
            (error: unknown) => error instanceof CliError && error.code === 'invalid_destination'
        );

        await exportDatabase('example.com', { ...common(mock), output, force: true });
        assert.notEqual(await readFile(output, 'utf8'), 'precious');
        assert.deepEqual(await readdir(dir), ['site.sql.gz']);
    } finally {
        capture.restore();
        mock.close();
    }
});

test('db export deletes the temporary file on a truncated stream, never retries, and keeps an existing file', async () => {
    const mock = await mockServer();
    try {
        const dir = await tempDir();
        const output = join(dir, 'site.sql.gz');
        await writeFile(output, 'old');
        mock.state.mode = 'truncated';
        await assert.rejects(
            exportDatabase('example.com', { ...common(mock), output, force: true }),
            (error: unknown) => error instanceof CliError && error.code === 'network_error' && /cut off/.test(error.message)
        );
        assert.equal(mock.state.posts, 1);
        assert.equal(mock.state.downloads, 1);
        assert.deepEqual(await readdir(dir), ['site.sql.gz']);
        assert.equal(await readFile(output, 'utf8'), 'old');
    } finally {
        mock.close();
    }
});

test('db export deletes the temporary file when interrupted and removes its signal handlers afterward', async () => {
    const mock = await mockServer();
    const baseline = process.listenerCount('SIGINT');
    // Stands in for another SIGINT listener, so the handler does not re-raise the signal and end the test run.
    const keepAlive = () => {};
    process.on('SIGINT', keepAlive);
    try {
        const dir = await tempDir();
        const output = join(dir, 'site.sql.gz');
        mock.state.mode = 'stall';
        const running = exportDatabase('example.com', { ...common(mock), output });
        const outcome = running.then(
            () => 'resolved',
            () => 'rejected'
        );
        for (let i = 0; i < 200 && (await readdir(dir)).length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10));
        assert.equal((await readdir(dir)).length, 1);
        process.emit('SIGINT');
        assert.deepEqual(await readdir(dir), []);
        mock.state.stalled?.();
        assert.equal(await outcome, 'rejected');
        assert.deepEqual(await readdir(dir), []);
        assert.equal(process.listenerCount('SIGINT'), baseline + 1);
    } finally {
        process.removeListener('SIGINT', keepAlive);
        mock.close();
    }
});

test('db export reports a trailer error as cut off, and as export_too_large when the dump reached the byte limit', async () => {
    const mock = await mockServer();
    try {
        const dir = await tempDir();
        mock.state.mode = 'trailer-error';
        await assert.rejects(
            exportDatabase('example.com', { ...common(mock), output: join(dir, 'a.sql.gz') }),
            (error: unknown) => error instanceof CliError && error.code === 'network_error'
        );
        mock.state.maxDownloadBytes = 100;
        await assert.rejects(
            exportDatabase('example.com', { ...common(mock), output: join(dir, 'b.sql.gz') }),
            (error: unknown) => error instanceof CliError && error.code === 'export_too_large' && /size limit/.test(error.message)
        );
        assert.deepEqual(await readdir(dir), []);
        assert.equal(mock.state.posts, 2, 'each failure is one POST, never retried');
    } finally {
        mock.close();
    }
});

test('db export maps agent failures: rejected token, non-gzip body', async () => {
    const mock = await mockServer();
    try {
        const dir = await tempDir();
        mock.state.mode = 'unauthorized';
        await assert.rejects(
            exportDatabase('example.com', { ...common(mock), output: join(dir, 'a.sql.gz') }),
            (error: unknown) => error instanceof CliError && error.code === 'database_export_token_expired'
        );
        mock.state.mode = 'not-gzip';
        await assert.rejects(
            exportDatabase('example.com', { ...common(mock), output: join(dir, 'b.sql.gz') }),
            (error: unknown) => error instanceof CliError && error.code === 'invalid_agent_response'
        );
        assert.deepEqual(await readdir(dir), []);
    } finally {
        mock.close();
    }
});

test('db export maps manager errors and never retries the POST', async () => {
    const mock = await mockServer();
    try {
        const dir = await tempDir();
        const cases: Array<[number, string, string, RegExp]> = [
            [404, 'Not Found', 'database_export_unavailable', /not available/],
            [403, 'identity does not have hosting.databaseRead permission', 'database_export_forbidden', /hosting\.databaseRead/],
            [409, 'a database export is already in progress for this site', 'export_in_progress', /already running/],
            [409, 'database maintenance is already running', 'database_maintenance', /maintenance/],
            [409, 'site does not have an active managed database', 'no_database', /unavailable/]
        ];
        for (const [index, [status, message, code, pattern]] of cases.entries()) {
            mock.state.failPost = { status, body: { message } };
            await assert.rejects(
                exportDatabase('example.com', { ...common(mock), output: join(dir, `${index}.sql.gz`) }),
                (error: unknown) => error instanceof CliError && error.code === code && pattern.test(error.message),
                code
            );
            assert.equal(mock.state.posts, index + 1);
        }
        assert.equal(mock.state.downloads, 0);
        assert.deepEqual(await readdir(dir), []);
        assert(mapDatabaseExportError(new HttpError('x', 500)) instanceof HttpError, 'other errors pass through');
    } finally {
        mock.close();
    }
});

test('db export runs through the CLI program with --output and --force', async () => {
    const mock = await mockServer();
    const capture = captureOutput();
    try {
        const dir = await tempDir();
        const output = join(dir, 'cli.sql.gz');
        const run = (...args: string[]) => createProgram().parseAsync(['--api-url', mock.url, '--api-key', 'secret', ...args], { from: 'user' });
        await run('db', 'export', 'example.com', '--output', output, '--json');
        assert.equal(JSON.parse(capture.out.join('')).path, output);
        await assert.rejects(run('db', 'export', 'example.com', '--output', output), /Destination already exists/);
        await run('db', 'export', 'example.com', '--output', output, '--force');
        assert.equal(mock.state.posts, 2);
    } finally {
        capture.restore();
        mock.close();
    }
});

test('the default file name is the site and a UTC timestamp, with unsafe characters replaced', () => {
    assert.equal(defaultExportFileName('example.com', new Date('2026-12-14T09:08:07.123Z')), 'example.com-20261214T090807Z.sql.gz');
    assert.equal(defaultExportFileName('../a b/c', new Date('2026-12-14T09:08:07Z')), '_a_b_c-20261214T090807Z.sql.gz');
});

test('parseDatabaseExportSession validates the manager response', () => {
    const good = {
        exportId: EXPORT_ID,
        endpoint: 'https://x.example.com/@zh/database-export/v1/dump',
        accessToken: 't',
        expiresAt: '2026-12-14T00:00:00Z'
    };
    assert.equal(parseDatabaseExportSession(good).exportId, EXPORT_ID);
    assert.throws(() => parseDatabaseExportSession({ ...good, endpoint: 'http://evil.example.com/x' }), /non-HTTPS/);
    assert.throws(() => parseDatabaseExportSession({ ...good, exportId: 'nope' }), /UUID/);
    assert.throws(() => parseDatabaseExportSession({ ...good, accessToken: '' }), /accessToken/);
});

async function connectMcp(mock: Mock, root: string) {
    const configFile = join(root, 'hosting-config.json');
    await writeFile(configFile, JSON.stringify({ version: 2, profiles: { [`url:${mock.url}`]: { apiUrl: mock.url, apiKey: 'secret' } } }));
    const hosting = await createHostingMcpServer({
        roots: await AllowedLocalRoots.create([root]),
        version: '0.2.0',
        apiUrl: mock.url,
        env: { ZYNOHOSTING_CONFIG: configFile }
    });
    const client = new Client({ name: 'export-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await hosting.connect(serverTransport);
    await client.connect(clientTransport);
    return {
        client,
        call: async (args: Record<string, unknown>) =>
            (await client.callTool({ name: 'db_export', arguments: args })) as {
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

test('db_export describes itself, writes inside the roots, returns metadata only, and never retries', async () => {
    const mock = await mockServer();
    const root = await tempDir();
    const mcp = await connectMcp(mock, root);
    try {
        const tool = (await mcp.client.listTools()).tools.find(entry => entry.name === 'db_export')!;
        assert(tool);
        assert.equal(tool.annotations?.readOnlyHint, false);
        assert.deepEqual((tool.inputSchema as { required?: string[] }).required?.sort(), ['path', 'site']);
        assert.match(tool.description!, /hosting\.databaseRead/);
        assert.match(tool.description!, /NEVER retry/);

        const path = join(root, 'out.sql.gz');
        const ok = await mcp.call({ site: 'example.com', path });
        assert(!ok.isError, JSON.stringify(ok));
        assert.deepEqual(Object.keys(ok.structuredContent!).sort(), ['bytes', 'exportId', 'path', 'site']);
        assert.equal(ok.structuredContent!.exportId, EXPORT_ID);
        assert.equal(ok.structuredContent!.bytes, (await stat(path)).size);
        assert(!ok.content[0]!.text!.includes('CREATE TABLE'));

        const exists = await mcp.call({ site: 'example.com', path });
        assert.equal(exists.isError, true);
        assert.match(exists.content[0]!.text!, /destination_exists/);
        assert.equal(mock.state.posts, 1);

        const outside = await mcp.call({ site: 'example.com', path: join(tmpdir(), 'zynohosting-outside-export.sql.gz') });
        assert.equal(outside.isError, true);
        assert.match(outside.content[0]!.text!, /outside the configured MCP roots/);
        const relative = await mcp.call({ site: 'example.com', path: 'out.sql.gz' });
        assert.equal(relative.isError, true);
        assert.match(relative.content[0]!.text!, /absolute/);

        mock.state.failPost = { status: 409, body: { message: 'a database export is already in progress for this site' } };
        const busy = await mcp.call({ site: 'example.com', path: join(root, 'busy.sql.gz') });
        assert.equal(busy.isError, true);
        assert.match(busy.content[0]!.text!, /export_in_progress/);
        mock.state.failPost = undefined;

        mock.state.mode = 'truncated';
        const cut = await mcp.call({ site: 'example.com', path: join(root, 'cut.sql.gz'), overwrite: true });
        assert.equal(cut.isError, true);
        assert.match(cut.content[0]!.text!, /network_error/);
        assert.deepEqual(
            (await readdir(root)).filter(name => name !== 'hosting-config.json'),
            ['out.sql.gz']
        );
        await mkdir(join(root, 'unused'), { recursive: true });
    } finally {
        await mcp.close();
        mock.close();
    }
});

test('the server instructions tell agents to never retry db_export and to keep the dump out of the conversation', async () => {
    const mock = await mockServer();
    const root = await tempDir();
    const mcp = await connectMcp(mock, root);
    try {
        const instructions = mcp.client.getInstructions() ?? '';
        assert.match(instructions, /db_export saves a SQL dump locally; never retry it or read it back/);
        assert(instructions.length <= 4096, `instructions are ${instructions.length} chars`);
    } finally {
        await mcp.close();
        mock.close();
    }
});
