import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { test } from 'node:test';

import { FileClient } from '../src/api/file-client.js';
import { createProgram } from '../src/cli.js';
import { buildSearchRequest, formatSearchResponse, runFileSearch, SEARCH_UNSUPPORTED_MESSAGE } from '../src/commands/files.js';
import { CliError, HttpError } from '../src/errors.js';
import { stripControlCharacters } from '../src/output.js';
import { parseFileCapabilities, parseFileSearchResponse, type FileSearchResponse } from '../src/protocol.js';

const SEARCH_CAPABILITY = {
    maxResults: 1000,
    maxContext: 5,
    timeoutMs: 30000,
    maxFileBytes: 2097152,
    excludes: ['node_modules/'],
    sensitiveExcludes: ['.env']
};

function contentResponse(extra: Partial<FileSearchResponse> = {}): FileSearchResponse {
    return {
        path: '',
        mode: 'content',
        results: [
            { path: 'a.php', line: 3, text: 'needle one', before: [{ line: 2, text: 'before' }], after: [{ line: 4, text: 'after' }] },
            { path: 'a.php', line: 5, text: 'needle two', before: [{ line: 4, text: 'after' }] },
            { path: 'b.php', line: 40, text: 'needle three' }
        ],
        truncated: false,
        warnings: [],
        elapsedMs: 5,
        ...extra
    };
}

async function body(request: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk as Buffer));
    return Buffer.concat(chunks).toString('utf8');
}

async function listen(server: Server): Promise<string> {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert(address && typeof address === 'object');
    return `http://127.0.0.1:${address.port}`;
}

test('FileClient.search posts the request and parses the response', async () => {
    const seen: Array<{ method: string | undefined; url: string | undefined; auth: string | undefined; body: string }> = [];
    const server = createServer(async (request, response) => {
        seen.push({ method: request.method, url: request.url, auth: request.headers.authorization, body: await body(request) });
        response.setHeader('Content-Type', 'application/json');
        if (request.url === '/capabilities') response.end(JSON.stringify({ protocolVersion: 1, search: SEARCH_CAPABILITY }));
        else response.end(JSON.stringify({ ...contentResponse(), path: 'wp-content' }));
    });
    const url = await listen(server);
    try {
        const client = new FileClient(url, 'tok');
        assert.deepEqual((await client.capabilities()).search, SEARCH_CAPABILITY);
        const result = await client.search({ pattern: 'needle', path: 'wp-content', globs: ['*.php'], maxResults: 10 });
        assert.equal(result.results.length, 3);
        assert.deepEqual(JSON.parse(seen[1]!.body), { pattern: 'needle', path: 'wp-content', globs: ['*.php'], maxResults: 10 });
        assert.equal(seen[1]!.method, 'POST');
        assert.equal(seen[1]!.url, '/search');
        assert.equal(seen[1]!.auth, 'Bearer tok');
        await assert.rejects(client.search({ pattern: 'needle', path: 'other' }), /mismatched search response/);
    } finally {
        server.close();
    }
});

test('parses capabilities with and without search', () => {
    assert.equal(parseFileCapabilities({ protocolVersion: 1, limits: {} }).search, undefined);
    assert.equal(parseFileCapabilities({ protocolVersion: 1, search: SEARCH_CAPABILITY }).search?.maxContext, 5);
    assert.throws(() => parseFileCapabilities({ protocolVersion: 1, search: { ...SEARCH_CAPABILITY, excludes: 'x' } }), /search\.excludes/);
});

test('rejects malformed or oversized search responses', () => {
    const valid = contentResponse();
    assert.deepEqual(parseFileSearchResponse(valid).results.length, 3);
    assert.throws(() => parseFileSearchResponse({ ...valid, mode: 'other' }), /Invalid mode/);
    assert.throws(() => parseFileSearchResponse({ ...valid, truncated: 'no' }), /truncated/);
    assert.throws(() => parseFileSearchResponse({ ...valid, truncatedReason: 'nope' }), /truncatedReason/);
    assert.throws(() => parseFileSearchResponse({ ...valid, results: [{ path: 'a', line: 0, text: 'x' }] }), /line/);
    assert.throws(() => parseFileSearchResponse({ ...valid, results: [{ path: 'a', line: 1, text: 'x'.repeat(70_000) }] }), /text/);
    assert.throws(() => parseFileSearchResponse({ ...valid, results: [{ path: 'a\0b', line: 1, text: 'x' }] }), /path/);
    assert.throws(() => parseFileSearchResponse({ ...valid, warnings: Array.from({ length: 51 }, () => 'w') }), /warnings/);
    assert.throws(
        () =>
            parseFileSearchResponse({
                ...valid,
                results: [{ path: 'a', line: 1, text: 'x', before: Array.from({ length: 11 }, (_, i) => ({ line: i + 1, text: 'c' })) }]
            }),
        /before/
    );
    assert.throws(() => parseFileSearchResponse({ ...valid, mode: 'count', results: [{ path: 'a' }] }), /count/);
    assert.deepEqual(parseFileSearchResponse({ ...valid, mode: 'files', results: [{ path: 'a' }] }).results, [{ path: 'a' }]);
});

test('maps command options to the search request', () => {
    assert.deepEqual(buildSearchRequest('x', '', {}), { pattern: 'x' });
    assert.deepEqual(
        buildSearchRequest('x', 'wp-content', {
            fixedStrings: true,
            ignoreCase: true,
            glob: ['*.php', '!vendor/**'],
            defaultExcludes: false,
            includeSensitive: true,
            context: 2,
            max: 50
        }),
        {
            pattern: 'x',
            path: 'wp-content',
            fixedStrings: true,
            caseInsensitive: true,
            globs: ['*.php', '!vendor/**'],
            noDefaultExcludes: true,
            includeSensitive: true,
            context: 2,
            maxResults: 50
        }
    );
    assert.equal(buildSearchRequest('x', '', { filesWithMatches: true }).mode, 'files');
    assert.equal(buildSearchRequest('x', '', { count: true }).mode, 'count');
    assert.equal(buildSearchRequest('x', '', { defaultExcludes: true }).noDefaultExcludes, undefined);
    assert.throws(() => buildSearchRequest('x', '', { filesWithMatches: true, count: true }), /cannot be combined/);
    assert.throws(() => buildSearchRequest('x', '', { count: true, context: 1 }), /--context/);
    assert.throws(() => buildSearchRequest('x', '', { context: 6 }), /Context/);
    assert.throws(() => buildSearchRequest('x', '', { max: 1001 }), /Max results/);
    assert.throws(() => buildSearchRequest('', '', {}), /Pattern/);
    assert.throws(() => buildSearchRequest('x'.repeat(1025), '', {}), /Pattern/);
    assert.throws(() => buildSearchRequest('x', '../up', {}), CliError);
    assert.throws(() => buildSearchRequest('x', '', { glob: Array.from({ length: 33 }, () => '*') }), /globs/);
});

test('formats content output like ripgrep with context groups', () => {
    const { stdout, stderr } = formatSearchResponse(contentResponse(), 1);
    assert.equal(
        stdout,
        ['a.php-2-before', 'a.php:3:needle one', 'a.php-4-after', 'a.php:5:needle two', '--', 'b.php:40:needle three', ''].join('\n')
    );
    assert.equal(stderr, '');
    const plain = formatSearchResponse(
        {
            ...contentResponse(),
            results: [
                { path: 'a', line: 1, text: 'x' },
                { path: 'a', line: 9, text: 'y' }
            ]
        },
        0
    );
    assert.equal(plain.stdout, 'a:1:x\na:9:y\n');
});

test('formats files and count modes, truncation notes, and warnings', () => {
    assert.equal(
        formatSearchResponse(contentResponse({ mode: 'files', results: [{ path: 'a.php' }, { path: 'b.php' }] }), 0).stdout,
        'a.php\nb.php\n'
    );
    assert.equal(formatSearchResponse(contentResponse({ mode: 'count', results: [{ path: 'a.php', count: 3 }] }), 0).stdout, 'a.php:3\n');
    const note = formatSearchResponse(
        contentResponse({ results: [], truncated: true, truncatedReason: 'max_results', warnings: ['some files could not be read'] }),
        0
    );
    assert.equal(note.stdout, '');
    assert.match(note.stderr, /Results truncated \(max results\)/);
    assert.match(note.stderr, /warning: some files could not be read/);
});

test('strips terminal control characters from server text', () => {
    assert.equal(stripControlCharacters('a\u001b[31mred\u001b[0m\tb\u0007\u009bc\r'), 'a[31mred[0m\tbc');
    const { stdout, stderr } = formatSearchResponse(
        contentResponse({ results: [{ path: 'x\u001b]0;pwn\u0007', line: 1, text: 'hi\u001b[2J' }], warnings: ['w\u001b[1m'] }),
        0
    );
    assert.equal(stdout, 'x]0;pwn:1:hi[2J\n');
    assert.equal(stderr, 'warning: w[1m\n');
});

test('fails clearly when the agent does not advertise search', async () => {
    let searched = false;
    const server = createServer((request, response) => {
        if (request.url === '/search') searched = true;
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ protocolVersion: 1 }));
    });
    const url = await listen(server);
    try {
        await assert.rejects(runFileSearch(new FileClient(url, 'tok'), { pattern: 'x' }), (error: unknown) => {
            assert(error instanceof CliError);
            assert.match(error.message, /does not support search yet/);
            assert.equal(error.message.startsWith(SEARCH_UNSUPPORTED_MESSAGE), true);
            return true;
        });
        assert.equal(searched, false);
    } finally {
        server.close();
    }
});

test('files search runs end to end with the access scopes and prints rg-style output', async () => {
    const calls: { scopes?: string[]; search?: unknown } = {};
    const server = createServer(async (request, response) => {
        response.setHeader('Content-Type', 'application/json');
        const port = (server.address() as { port: number }).port;
        if (request.url === '/v1/sites/example.com/access-sessions') {
            calls.scopes = (JSON.parse(await body(request)) as { scopes: string[] }).scopes;
            response.end(
                JSON.stringify({
                    protocolVersion: 1,
                    site: { id: '11111111-1111-4111-8111-111111111111', fqdn: 'example.com', status: 'active', phpVersion: null },
                    endpoints: { deploy: `http://127.0.0.1:${port}/deploy`, files: `http://127.0.0.1:${port}/files` },
                    scopes: calls.scopes,
                    accessToken: 'file-token',
                    expiresAt: new Date(Date.now() + 60_000).toISOString()
                })
            );
        } else if (request.url === '/files/capabilities') {
            response.end(JSON.stringify({ protocolVersion: 1, search: SEARCH_CAPABILITY }));
        } else if (request.url === '/files/search') {
            calls.search = JSON.parse(await body(request));
            response.end(
                JSON.stringify(contentResponse({ path: 'wp-content', truncated: true, truncatedReason: 'max_bytes', warnings: ['partial'] }))
            );
        } else {
            response.statusCode = 404;
            response.end('{}');
        }
    });
    const url = await listen(server);
    const stdout: string[] = [];
    const stderr: string[] = [];
    const originalOut = process.stdout.write;
    const originalErr = process.stderr.write;
    process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) =>
        typeof chunk === 'string'
            ? (stdout.push(chunk), true)
            : originalOut.call(process.stdout, chunk, ...(rest as []))) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) =>
        typeof chunk === 'string'
            ? (stderr.push(chunk), true)
            : originalErr.call(process.stderr, chunk, ...(rest as []))) as typeof process.stderr.write;
    try {
        await createProgram().parseAsync(
            [
                '--api-url',
                url,
                '--api-key',
                'secret',
                'files',
                'search',
                'example.com',
                'needle',
                'wp-content',
                '-F',
                '-i',
                '-g',
                '*.php',
                '-g',
                '!x/**',
                '-C',
                '1',
                '--max',
                '20'
            ],
            { from: 'user' }
        );
    } finally {
        process.stdout.write = originalOut;
        process.stderr.write = originalErr;
        server.close();
    }
    assert.deepEqual(calls.scopes, ['files:list', 'files:read']);
    assert.deepEqual(calls.search, {
        pattern: 'needle',
        path: 'wp-content',
        fixedStrings: true,
        caseInsensitive: true,
        globs: ['*.php', '!x/**'],
        context: 1,
        maxResults: 20
    });
    assert.equal(
        stdout.join(''),
        ['a.php-2-before', 'a.php:3:needle one', 'a.php-4-after', 'a.php:5:needle two', '--', 'b.php:40:needle three', ''].join('\n')
    );
    assert.match(stderr.join(''), /Results truncated \(max bytes\)/);
    assert.match(stderr.join(''), /warning: partial/);
});

test('a stalled response body aborts with a timeout when an idle limit is set', async () => {
    const server = createServer((request, response) => {
        response.setHeader('Content-Type', 'application/octet-stream');
        response.write('first line\n');
        request.on('close', () => response.destroy());
        // never ends
    });
    const url = await listen(server);
    try {
        const client = new FileClient(url, 'tok');
        const started = Date.now();
        const response = await client.get('x', { bodyIdleTimeoutMs: 150 });
        await assert.rejects(response.arrayBuffer(), (error: unknown) => error instanceof HttpError && error.status === 408);
        assert(Date.now() - started < 5000);
    } finally {
        server.closeAllConnections();
        server.close();
    }
});

test('a body that keeps flowing is not cut off by the idle limit, and the default get has no limit', async () => {
    const server = createServer(async (_request, response) => {
        response.setHeader('Content-Type', 'application/octet-stream');
        for (let i = 0; i < 5; i++) {
            response.write(`chunk ${i}\n`);
            await new Promise(resolve => setTimeout(resolve, 60));
        }
        response.end();
    });
    const url = await listen(server);
    try {
        const client = new FileClient(url, 'tok');
        assert.match(await (await client.get('x', { bodyIdleTimeoutMs: 200 })).text(), /chunk 4/);
        assert.match(await (await client.get('x')).text(), /chunk 4/);
    } finally {
        server.close();
    }
});

test('search aborts when the JSON body stalls', async () => {
    const server = createServer((request, response) => {
        response.setHeader('Content-Type', 'application/json');
        response.write('{"path":"');
        request.on('close', () => response.destroy());
    });
    const url = await listen(server);
    try {
        const client = new FileClient(url, 'tok', 600_000, 150);
        await assert.rejects(client.search({ pattern: 'x' }), (error: unknown) => error instanceof HttpError && error.status === 408);
    } finally {
        server.closeAllConnections();
        server.close();
    }
});
