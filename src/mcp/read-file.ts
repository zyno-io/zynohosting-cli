import { CliError } from '../errors.js';

export const READ_FILE_DEFAULT_LINES = 400;
export const READ_FILE_MAX_BYTES = 256 * 1024;
/** A stalled download is abandoned after this long without a byte. */
export const READ_FILE_IDLE_TIMEOUT_MS = 30_000;
export const READ_FILE_BINARY_PROBE_BYTES = 8 * 1024;
/** Bytes scanned while looking for start_line; past this the read stops instead of walking a huge file. */
export const READ_FILE_MAX_SCAN_BYTES = 32 * 1024 * 1024;

export interface ReadLinesResult {
    startLine: number;
    /** Last line included in `text`; `startLine - 1` when nothing was returned. */
    endLine: number;
    /** Lines scanned from the start of the file, including lines before `startLine`. */
    linesRead: number;
    truncated: boolean;
    truncatedReason?: 'end_line' | 'max_bytes' | 'scan_limit';
    /** Numbered lines: `<n>\t<text>`. */
    text: string;
}

/**
 * Read a line range of a UTF-8 text file from a response body, stopping as soon as the range or the
 * output cap is reached. Refuses binary content (a NUL byte in the first 8 KiB).
 */
export async function readTextLines(body: ReadableStream<Uint8Array> | null, startLine: number, endLine: number): Promise<ReadLinesResult> {
    if (!body) throw new CliError('Server returned an empty response stream', 5, 'invalid_agent_response');
    const reader = body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: false });
    const output: string[] = [];
    let outputBytes = 0;
    let lineNumber = 1; // number of the line currently being assembled
    let current = '';
    let currentOpen = false; // current line has any content or its terminator is pending
    let lastReturned = startLine - 1;
    let scanned = 0;
    let probed = 0;
    let truncated = false;
    let reason: ReadLinesResult['truncatedReason'];
    let stop = false;

    const emit = (line: string): void => {
        if (lineNumber >= startLine && lineNumber <= endLine) {
            const prefix = `${lineNumber}\t`;
            const text = line.endsWith('\r') ? line.slice(0, -1) : line;
            const size = Buffer.byteLength(prefix) + Buffer.byteLength(text) + 1;
            if (outputBytes + size > READ_FILE_MAX_BYTES) {
                if (outputBytes === 0) {
                    // Nothing else fits in the cap, so a line that is too long alone is returned cut short,
                    // never dropped; otherwise the agent could not see it at all.
                    const budget = READ_FILE_MAX_BYTES - Buffer.byteLength(prefix) - 128;
                    const kept = truncateToBytes(text, budget);
                    output.push(`${prefix}${kept}… [line truncated at ${Buffer.byteLength(kept)} bytes]`);
                    outputBytes = READ_FILE_MAX_BYTES;
                    lastReturned = lineNumber;
                }
                truncated = true;
                reason = 'max_bytes';
                stop = true;
                return;
            }
            output.push(`${prefix}${text}`);
            outputBytes += size;
            lastReturned = lineNumber;
        }
    };

    try {
        while (!stop) {
            const { done, value } = await reader.read();
            if (done) break;
            if (probed < READ_FILE_BINARY_PROBE_BYTES) {
                const probe = value.subarray(0, READ_FILE_BINARY_PROBE_BYTES - probed);
                if (probe.includes(0)) throw new CliError('Refusing to read a binary file as text', 2, 'binary_file');
                probed += probe.length;
            }
            scanned += value.length;
            const chunk = decoder.decode(value, { stream: true });
            let offset = 0;
            while (offset < chunk.length && !stop) {
                if (lineNumber > endLine) {
                    // Everything requested was returned; any further content means the file continues.
                    truncated = true;
                    reason = 'end_line';
                    stop = true;
                    break;
                }
                const newline = chunk.indexOf('\n', offset);
                const piece = chunk.slice(offset, newline === -1 ? undefined : newline);
                offset = newline === -1 ? chunk.length : newline + 1;
                if (lineNumber >= startLine && lineNumber <= endLine) {
                    // Cap a runaway line instead of buffering it whole.
                    if (current.length < READ_FILE_MAX_BYTES) current += piece.slice(0, READ_FILE_MAX_BYTES - current.length);
                }
                currentOpen = true;
                if (newline !== -1) {
                    emit(current);
                    current = '';
                    currentOpen = false;
                    lineNumber++;
                }
            }
            if (!stop && scanned > READ_FILE_MAX_SCAN_BYTES) {
                // A line of the requested range may still be open; return what was read of it rather than dropping it.
                if (currentOpen && lineNumber >= startLine && lineNumber <= endLine) emit(`${current}… [line truncated at the scan limit]`);
                truncated = true;
                reason ??= 'scan_limit';
                stop = true;
            }
        }
        if (!stop) {
            const rest = decoder.decode();
            if (rest && lineNumber <= endLine) {
                if (lineNumber >= startLine) current += rest;
                currentOpen = true;
            }
            if (currentOpen && lineNumber <= endLine) {
                emit(current);
                lineNumber++;
            } else if (currentOpen) {
                truncated = true;
                reason = 'end_line';
            }
        }
    } finally {
        await reader.cancel().catch(() => {});
    }
    return {
        startLine,
        endLine: lastReturned,
        linesRead: Math.max(0, lineNumber - 1),
        truncated,
        ...(reason ? { truncatedReason: reason } : {}),
        text: output.join('\n')
    };
}

function truncateToBytes(value: string, maxBytes: number): string {
    let result = value;
    while (Buffer.byteLength(result) > maxBytes) result = result.slice(0, Math.max(0, Math.floor(result.length * 0.9) - 1));
    return result;
}
