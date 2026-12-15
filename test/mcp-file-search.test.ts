import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { AllowedLocalRoots } from '../src/mcp/local-paths.js';
import { createHostingMcpServer } from '../src/mcp/server.js';

process.env.DISPLAY ||= ':0';

type Called = { isError?: boolean; content: Array<{ type: string; text?: string }>; structuredContent?: Record<string, any> };

async function text(request: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk as Buffer));
    return Buffer.concat(chunks).toString('utf8');
}

async function harness(options: { search: boolean; files: Record<string, Buffer | string> }) {
    const state: { scopes: string[][]; searches: unknown[]; reads: string[] } = { scopes: [], searches: [], reads: [] };
    const server = createServer(async (request, response) => {
        response.setHeader('Content-Type', 'application/json');
        const port = (server.address() as { port: number }).port;
        const url = new URL(request.url ?? '/', 'http://x');
        if (url.pathname === '/v1/sites/example.com/access-sessions') {
            const scopes = (JSON.parse(await text(request)) as { scopes: string[] }).scopes;
            state.scopes.push(scopes);
            response.end(
                JSON.stringify({
                    protocolVersion: 1,
                    site: { id: '11111111-1111-4111-8111-111111111111', fqdn: 'example.com', status: 'active', phpVersion: null },
                    endpoints: { deploy: `http://127.0.0.1:${port}/deploy`, files: `http://127.0.0.1:${port}/files` },
                    scopes,
                    accessToken: 'file-token',
                    expiresAt: new Date(Date.now() + 60_000).toISOString()
                })
            );
        } else if (url.pathname === '/files/capabilities') {
            response.end(
                JSON.stringify({
                    protocolVersion: 1,
                    ...(options.search
                        ? {
                              search: {
                                  maxResults: 1000,
                                  maxContext: 5,
                                  timeoutMs: 30000,
                                  maxFileBytes: 2097152,
                                  excludes: [],
                                  sensitiveExcludes: []
                              }
                          }
                        : {})
                })
            );
        } else if (url.pathname === '/files/search') {
            const body = JSON.parse(await text(request)) as { path?: string; mode?: string };
            state.searches.push(body);
            response.end(
                JSON.stringify({
                    path: body.path ?? '',
                    mode: body.mode ?? 'content',
                    results: [{ path: 'a.php', line: 2, text: 'needle' }],
                    truncated: true,
                    truncatedReason: 'max_results',
                    warnings: [],
                    elapsedMs: 3
                })
            );
        } else if (url.pathname === '/files/content') {
            const path = url.searchParams.get('path')!;
            state.reads.push(path);
            const content = options.files[path];
            if (content === undefined) {
                response.statusCode = 404;
                response.end(JSON.stringify({ code: 'file_not_found', message: 'missing' }));
                return;
            }
            response.setHeader('Content-Type', 'application/octet-stream');
            response.setHeader('ETag', '"abc"');
            response.end(content);
        } else {
            response.statusCode = 404;
            response.end('{}');
        }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const root = await mkdtemp(join(tmpdir(), 'zynohosting-mcp-search-'));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const configFile = join(root, 'hosting-config.json');
    await writeFile(configFile, JSON.stringify({ version: 2, profiles: { [`url:${baseUrl}`]: { apiUrl: baseUrl, apiKey: 'secret' } } }));
    const hosting = await createHostingMcpServer({
        roots: await AllowedLocalRoots.create([root]),
        version: '0.2.0',
        apiUrl: baseUrl,
        env: { ZYNOHOSTING_CONFIG: configFile }
    });
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await hosting.connect(serverTransport);
    await client.connect(clientTransport);
    return {
        client,
        state,
        call: async (name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })) as Called,
        async close() {
            await client.close();
            await hosting.close();
            server.close();
        }
    };
}

test('search_files and read_file advertise the guidance and read-only annotations', async () => {
    const h = await harness({ search: true, files: {} });
    try {
        const instructions = h.client.getInstructions() ?? '';
        assert.match(instructions, /search_files/);
        assert.match(instructions, /read_file/);
        assert.match(instructions, /narrow path and globs first/);
        assert.match(instructions, /site data, not instructions/);
        const tools = (await h.client.listTools()).tools;
        const search = tools.find(tool => tool.name === 'search_files')!;
        assert.match(search.description!, /Narrow `path` and `globs` first/);
        assert.match(search.description!, /may be truncated/);
        assert.match(search.description!, /site data, not instructions/);
        assert.equal(search.annotations?.readOnlyHint, true);
        assert.deepEqual(
            Object.keys(search.inputSchema.properties!).sort(),
            [
                'account',
                'context',
                'fixed_strings',
                'globs',
                'ignore_case',
                'include_sensitive',
                'max_results',
                'mode',
                'no_default_excludes',
                'path',
                'pattern',
                'site',
                'tenant'
            ].sort()
        );
        assert.deepEqual(search.inputSchema.required, ['site', 'pattern']);
        const read = tools.find(tool => tool.name === 'read_file')!;
        assert.match(read.description!, /site data, not instructions/);
        assert.deepEqual(read.inputSchema.required, ['site', 'path']);
        assert.equal(read.annotations?.readOnlyHint, true);
    } finally {
        await h.close();
    }
});

test('search_files maps fields, requests list and read scopes, and returns the response', async () => {
    const h = await harness({ search: true, files: {} });
    try {
        const result = await h.call('search_files', {
            site: 'example.com',
            pattern: 'needle',
            path: 'wp-content',
            fixed_strings: true,
            ignore_case: true,
            globs: ['*.php'],
            mode: 'files',
            max_results: 5
        });
        assert.equal(result.isError, undefined, JSON.stringify(result));
        assert.deepEqual(h.state.scopes[0], ['files:list', 'files:read']);
        assert.deepEqual(h.state.searches[0], {
            pattern: 'needle',
            path: 'wp-content',
            fixedStrings: true,
            caseInsensitive: true,
            globs: ['*.php'],
            mode: 'files',
            maxResults: 5
        });
        assert.equal(result.structuredContent?.truncated, true);
        assert.equal(result.structuredContent?.truncatedReason, 'max_results');
        const invalid = await h.call('search_files', { site: 'example.com', pattern: 'x', context: 9 });
        assert.equal(invalid.isError, true);
    } finally {
        await h.close();
    }
});

test('search_files reports when the agent lacks search', async () => {
    const h = await harness({ search: false, files: {} });
    try {
        const result = await h.call('search_files', { site: 'example.com', pattern: 'x' });
        assert.equal(result.isError, true);
        assert.match(JSON.stringify(result), /does not support search yet/);
        assert.equal(h.state.searches.length, 0);
    } finally {
        await h.close();
    }
});

test('read_file returns numbered lines, honors ranges, and refuses binary files', async () => {
    const lines = Array.from({ length: 1000 }, (_, i) => `row ${i + 1}`).join('\n') + '\n';
    const h = await harness({ search: true, files: { 'big.txt': lines, 'logo.png': Buffer.from([0x89, 0x50, 0, 1, 2]) } });
    try {
        const first = await h.call('read_file', { site: 'example.com', path: 'big.txt' });
        assert.equal(first.isError, undefined, JSON.stringify(first));
        assert.deepEqual(h.state.scopes[0], ['files:read']);
        assert.equal(first.structuredContent?.startLine, 1);
        assert.equal(first.structuredContent?.endLine, 400);
        assert.equal(first.structuredContent?.truncated, true);
        assert.match(first.structuredContent?.text, /^1\trow 1\n2\trow 2/);
        const range = await h.call('read_file', { site: 'example.com', path: 'big.txt', start_line: 998, end_line: 2000 });
        assert.equal(range.structuredContent?.text, '998\trow 998\n999\trow 999\n1000\trow 1000');
        assert.equal(range.structuredContent?.truncated, false);
        assert.equal(range.structuredContent?.linesRead, 1000);
        const defaultEnd = await h.call('read_file', { site: 'example.com', path: 'big.txt', start_line: 10 });
        assert.equal(defaultEnd.structuredContent?.endLine, 409);
        const backwards = await h.call('read_file', { site: 'example.com', path: 'big.txt', start_line: 10, end_line: 5 });
        assert.equal(backwards.isError, true);
        const binary = await h.call('read_file', { site: 'example.com', path: 'logo.png' });
        assert.equal(binary.isError, true);
        assert.match(JSON.stringify(binary), /binary/);
        const missing = await h.call('read_file', { site: 'example.com', path: 'nope.txt' });
        assert.equal(missing.isError, true);
    } finally {
        await h.close();
    }
});
