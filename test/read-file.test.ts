import assert from 'node:assert/strict';
import { test } from 'node:test';

import { READ_FILE_MAX_BYTES, readTextLines } from '../src/mcp/read-file.js';

function stream(chunks: Array<string | Uint8Array>): { body: ReadableStream<Uint8Array>; cancelled: () => boolean; pulled: () => number } {
    let index = 0;
    let cancelled = false;
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
        pull(controller) {
            if (index >= chunks.length) return controller.close();
            const chunk = chunks[index++]!;
            controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
        },
        cancel() {
            cancelled = true;
        }
    });
    return { body, cancelled: () => cancelled, pulled: () => index };
}

test('returns numbered lines for a range and reports the file continues', async () => {
    const text = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
    const result = await readTextLines(stream([text]).body, 3, 5);
    assert.equal(result.text, '3\tline 3\n4\tline 4\n5\tline 5');
    assert.equal(result.startLine, 3);
    assert.equal(result.endLine, 5);
    assert.equal(result.truncated, true);
    assert.equal(result.truncatedReason, 'end_line');
});

test('reports the whole file when the range covers it', async () => {
    const result = await readTextLines(stream(['a\r\nb\n', 'c']).body, 1, 400);
    assert.equal(result.text, '1\ta\n2\tb\n3\tc');
    assert.equal(result.endLine, 3);
    assert.equal(result.linesRead, 3);
    assert.equal(result.truncated, false);
    const exact = await readTextLines(stream(['a\nb\n']).body, 1, 2);
    assert.equal(exact.truncated, false);
    assert.equal(exact.linesRead, 2);
});

test('handles a start beyond the end, empty files, and lines split across chunks and multibyte characters', async () => {
    const beyond = await readTextLines(stream(['a\nb\n']).body, 10, 20);
    assert.equal(beyond.text, '');
    assert.equal(beyond.endLine, 9);
    assert.equal(beyond.linesRead, 2);
    assert.equal((await readTextLines(stream([]).body, 1, 5)).text, '');
    const bytes = new TextEncoder().encode('héllo wörld\nsecond\n');
    const split = await readTextLines(stream([bytes.subarray(0, 2), bytes.subarray(2, 14), bytes.subarray(14)]).body, 1, 2);
    assert.equal(split.text, '1\théllo wörld\n2\tsecond');
});

test('stops reading the stream once the requested lines are in hand', async () => {
    const source = stream(['a\nb\n', 'c\nd\n', 'e\n', 'never read\n']);
    const result = await readTextLines(source.body, 1, 2);
    assert.equal(result.text, '1\ta\n2\tb');
    assert.equal(source.cancelled(), true);
    assert(source.pulled() <= 2);
});

test('refuses binary content in the first 8 KiB', async () => {
    const binary = new Uint8Array(100).fill(65);
    binary[50] = 0;
    await assert.rejects(readTextLines(stream([binary]).body, 1, 10), /binary/);
    // The probe covers only the first 8 KiB: a NUL later is not inspected.
    const late = new Uint8Array(9000).fill(65);
    late[8500] = 0;
    assert.equal((await readTextLines(stream([late]).body, 1, 1)).truncated, false);
});

test('caps output at 256 KiB and says so', async () => {
    const line = 'x'.repeat(1000);
    const text = Array.from({ length: 1000 }, () => line).join('\n') + '\n';
    const result = await readTextLines(stream([text]).body, 1, 1000);
    assert.equal(result.truncated, true);
    assert.equal(result.truncatedReason, 'max_bytes');
    assert(Buffer.byteLength(result.text) <= READ_FILE_MAX_BYTES);
    assert(result.endLine < 1000 && result.endLine > 200);
});

test('truncates one enormous line instead of buffering it', async () => {
    const result = await readTextLines(stream(['y'.repeat(READ_FILE_MAX_BYTES * 2) + '\n']).body, 1, 1);
    assert.equal(result.truncated, true);
    assert.equal(result.truncatedReason, 'max_bytes');
    assert.equal(result.endLine, 1);
    assert.match(result.text, /^1\ty+… \[line truncated at \d+ bytes\]$/);
    assert(Buffer.byteLength(result.text) <= READ_FILE_MAX_BYTES);
    const multibyte = await readTextLines(stream(['é'.repeat(READ_FILE_MAX_BYTES) + '\nnext\n']).body, 1, 2);
    assert.equal(multibyte.endLine, 1);
    assert(Buffer.byteLength(multibyte.text) <= READ_FILE_MAX_BYTES);
    assert.match(multibyte.text, /line truncated at/);
});

test('a long line after earlier lines stops before it, then comes back truncated when requested', async () => {
    const source = 'short\n' + 'z'.repeat(READ_FILE_MAX_BYTES) + '\n';
    const first = await readTextLines(stream([source]).body, 1, 2);
    assert.equal(first.text, '1\tshort');
    assert.equal(first.endLine, 1);
    assert.equal(first.truncatedReason, 'max_bytes');
    const second = await readTextLines(stream([source]).body, 2, 2);
    assert.match(second.text, /^2\tz+… \[line truncated at/);
    assert.equal(second.endLine, 2);
});

test('returns the open line when the scan limit hits inside the requested range', async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(97);
    const result = await readTextLines(stream(Array.from({ length: 36 }, () => chunk)).body, 1, 10);
    assert.equal(result.truncated, true);
    assert.equal(result.endLine, 1);
    assert.match(result.text, /^1\ta+… \[line truncated/);
    assert(Buffer.byteLength(result.text) <= READ_FILE_MAX_BYTES);
    // Lines before the range are only counted, not returned.
    const skipped = await readTextLines(stream(Array.from({ length: 36 }, () => chunk)).body, 5, 10);
    assert.equal(skipped.text, '');
    assert.equal(skipped.truncatedReason, 'scan_limit');
});
