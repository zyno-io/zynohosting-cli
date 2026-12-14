import { constants, createWriteStream, rmSync } from 'node:fs';
import { copyFile, link, lstat, mkdir, rename, rm, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';

import { mapDatabaseExportError } from '../api/database-client.js';
import { requestStream, type StreamingResponse } from '../api/http.js';
import { ManagerClient } from '../api/manager-client.js';
import { ConfigOverrides } from '../config.js';
import { CliError, HttpError } from '../errors.js';
import { formatBytes } from '../output.js';
import { DatabaseExportSession } from '../protocol.js';
import { managerClient } from './context.js';

/** Time to wait for the dump to start, and then between chunks. mysqldump itself is cut off after 60 seconds of silence. */
const DOWNLOAD_TIMEOUT_MS = 120_000;
/** mysqldump ends a complete dump with a `-- Dump completed on <date>` comment; its absence means the dump did not finish. */
const COMPLETION_MARKER = /(^|\n)-- Dump completed[^\n]*\s*$/;
const TAIL_BYTES = 4096;
/** Uncompressed bytes can trail the agent's count by what gzip still buffers; within this margin a cut-off dump hit the cap. */
const CAP_MARGIN_BYTES = 2 * 1024 * 1024;

export interface DatabaseExportOptions extends ConfigOverrides {
    json?: boolean;
    /** Where to write the dump; defaults to `./<site>-<UTC timestamp>.sql.gz`. */
    output?: string;
    /** Replace an existing file. */
    force?: boolean;
}

export interface DatabaseExportResult {
    site: string;
    exportId: string;
    path: string;
    /** Size of the written (gzip) file. */
    bytes: number;
}

/** `<site>-<UTC timestamp>.sql.gz`, with anything unsafe in a file name replaced. */
export function defaultExportFileName(siteRef: string, now: Date = new Date()): string {
    const stamp = now
        .toISOString()
        .replace(/\.\d{3}Z$/, 'Z')
        .replace(/[-:]/g, '');
    const site =
        siteRef
            .replace(/[^A-Za-z0-9._-]+/g, '_')
            .replace(/^\.+/, '')
            .slice(0, 100) || 'site';
    return `${site}-${stamp}.sql.gz`;
}

/** Refuse before anything is created on the server: a destination that exists (without `force`) or is a directory. */
export async function checkExportDestination(destination: string, force: boolean): Promise<void> {
    const existing = await lstat(destination).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
    });
    if (!existing) return;
    if (existing.isDirectory()) throw new CliError(`Destination is a directory: ${destination}`, 2, 'invalid_destination');
    if (!force) throw new CliError(`Destination already exists: ${destination} (use --force to replace it)`, 2, 'destination_exists');
}

/**
 * Start an export and download the dump to `destination`. The POST that starts it creates a database user, so it is
 * never retried. The dump is written to a temporary file next to the destination and moved into place only after it
 * is verified complete; on any failure the temporary file is deleted.
 */
export async function downloadDatabaseExport(
    manager: ManagerClient,
    siteRef: string,
    destination: string,
    options: { force?: boolean } = {}
): Promise<DatabaseExportResult> {
    const force = options.force ?? false;
    await checkExportDestination(destination, force);
    // Before the export exists: a folder that cannot be created must not cost an export.
    await mkdir(dirname(destination), { recursive: true });
    let session: DatabaseExportSession;
    try {
        session = await manager.createDatabaseExport(siteRef);
    } catch (error) {
        throw mapDatabaseExportError(error);
    }
    const bytes = await downloadDump(session, destination, force);
    return { site: siteRef, exportId: session.exportId, path: destination, bytes };
}

async function downloadDump(session: DatabaseExportSession, destination: string, force: boolean): Promise<number> {
    let response: StreamingResponse;
    try {
        response = await requestStream(session.endpoint, {
            headers: { Authorization: `Bearer ${session.accessToken}`, Accept: 'application/gzip', Connection: 'TE', TE: 'trailers' },
            timeoutMs: DOWNLOAD_TIMEOUT_MS,
            bodyTimeoutMs: DOWNLOAD_TIMEOUT_MS
        });
    } catch (error) {
        throw mapDumpStartError(error);
    }
    if (
        !String(response.headers['content-type'] ?? '')
            .toLowerCase()
            .startsWith('application/gzip')
    ) {
        response.abort();
        throw new CliError('The hosting node did not return a gzip dump.', 5, 'invalid_agent_response');
    }

    const temporary = join(dirname(destination), `.${basename(destination)}.tmp.${process.pid}.${Date.now()}`);
    const verifier = createGunzip();
    let uncompressed = 0;
    let tail = Buffer.alloc(0);
    let verifierError: Error | undefined;
    verifier.on('data', (chunk: Buffer) => {
        uncompressed += chunk.length;
        tail = Buffer.concat([tail, chunk]).subarray(-TAIL_BYTES);
    });
    const verified = new Promise<void>(resolveVerified => {
        verifier.once('end', resolveVerified);
        verifier.once('error', error => {
            verifierError = error;
            resolveVerified();
        });
    });
    let written = 0;
    // Everything written is also fed through gunzip, so a stream cut short is caught even when the connection closed cleanly.
    const tee = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
            if (verifierError) return callback(verifierError);
            written += chunk.length;
            if (verifier.write(chunk)) return callback(null, chunk);
            const drained = new Promise<void>(resolveDrained => verifier.once('drain', resolveDrained));
            void Promise.race([drained, verified]).then(() => (verifierError ? callback(verifierError) : callback(null, chunk)));
        },
        flush(callback) {
            verifier.end();
            void verified.then(() => callback(verifierError));
        }
    });

    const removeOnSignal = removeTemporaryOnSignal(temporary);
    try {
        try {
            await pipeline(response.body, tee, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
        } catch (error) {
            throw describeFailure(error, session, written, uncompressed);
        }
        const status = await response.trailers.then(
            trailers => {
                const value = trailers['x-zh-export-status'];
                return Array.isArray(value) ? value[0] : value;
            },
            () => undefined
        );
        if (status === 'error') throw failedDump(session, written, uncompressed);
        if (status !== 'complete' && !COMPLETION_MARKER.test(tail.toString('utf8'))) {
            throw new CliError(
                `The dump could not be verified as complete (${formatBytes(written)} received, no completion marker). The incomplete file was deleted; try the export again.`,
                4,
                'network_error'
            );
        }
        if (!written || !uncompressed) throw new CliError('The hosting node returned an empty dump.', 5, 'invalid_agent_response');
        if (force) await rename(temporary, destination);
        else {
            try {
                await link(temporary, destination);
            } catch (error) {
                const code = (error as NodeJS.ErrnoException).code;
                if (code === 'EEXIST') {
                    throw new CliError(`Destination already exists: ${destination} (use --force to replace it)`, 2, 'destination_exists');
                }
                // No hard links here (FAT, some network shares): copy instead, still without replacing anything.
                await copyFile(temporary, destination, constants.COPYFILE_EXCL).catch(copyError => {
                    if ((copyError as NodeJS.ErrnoException).code === 'EEXIST') {
                        throw new CliError(`Destination already exists: ${destination} (use --force to replace it)`, 2, 'destination_exists');
                    }
                    throw copyError;
                });
            }
            await unlink(temporary);
        }
        return written;
    } finally {
        removeOnSignal();
        verifier.destroy();
        await rm(temporary, { force: true }).catch(() => {});
    }
}

/**
 * Deletes the partial dump if Ctrl-C or SIGTERM arrives mid-download. When nothing else listens for the signal, it is
 * raised again so the process still ends the default way. Returns a function that removes the handlers.
 */
function removeTemporaryOnSignal(temporary: string): () => void {
    const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    const handlers = signals.map(signal => {
        const handler = () => {
            removeHandlers();
            rmSync(temporary, { force: true });
            if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
        };
        process.once(signal, handler);
        return [signal, handler] as const;
    });
    const removeHandlers = () => {
        for (const [signal, handler] of handlers) process.removeListener(signal, handler);
    };
    return removeHandlers;
}

/** The dump is dead: say whether it was the size limit or the connection. */
function describeFailure(error: unknown, session: DatabaseExportSession, written: number, uncompressed: number): unknown {
    if (error instanceof CliError && !(error instanceof HttpError && error.code === 'network_error')) {
        if (error instanceof HttpError && error.code === 'request_timeout') {
            return new CliError(
                `The download stalled after ${formatBytes(written)} and was abandoned. The incomplete file was deleted; try the export again.`,
                4,
                'request_timeout'
            );
        }
        return error;
    }
    const errno = error as NodeJS.ErrnoException;
    if (
        errno?.syscall &&
        typeof errno.code === 'string' &&
        !errno.code.startsWith('Z_') &&
        !/^(ECONNRESET|ECONNABORTED|EPIPE|ETIMEDOUT)$/.test(errno.code)
    ) {
        return new CliError(`Could not write the dump locally: ${errno.message}. The incomplete file was deleted.`, 4, 'local_write_failed');
    }
    if ((error as NodeJS.ErrnoException)?.code === 'Z_DATA_ERROR' && !uncompressed) {
        return new CliError('The hosting node did not return a gzip dump.', 5, 'invalid_agent_response');
    }
    return failedDump(session, written, uncompressed);
}

function failedDump(session: DatabaseExportSession, written: number, uncompressed: number): CliError {
    const limit = exportByteLimit(session.accessToken);
    if (limit !== undefined && uncompressed >= limit - CAP_MARGIN_BYTES) {
        return new CliError(
            `The dump reached this export's size limit (${formatBytes(limit)} before compression) and was cut off, so it is incomplete and was deleted. The database is larger than an export may be; ask a ZynoHosting administrator to raise the limit.`,
            4,
            'export_too_large'
        );
    }
    return new CliError(
        `The download was cut off after ${formatBytes(written)}. The dump is incomplete and the file was deleted. Check the connection and try again; if it keeps failing, the database server may be unavailable.`,
        4,
        'network_error'
    );
}

function mapDumpStartError(error: unknown): unknown {
    if (!(error instanceof HttpError)) return error;
    if (error.status === 401) {
        return new CliError(
            "The export token was rejected or has expired. Its temporary credential holds the site's export slot for up to about 35 minutes, so a new export may be refused until then.",
            3,
            'database_export_token_expired'
        );
    }
    if (error.status === 0 || error.status === 408) {
        return new CliError(
            `Could not download the dump: ${error.message}. The export was started and its temporary credential expires on its own; wait for it to expire before trying again.`,
            4,
            error.code
        );
    }
    return new CliError(`The hosting node refused the export: ${error.message}`, 4, error.code, error.details);
}

/** The agent's byte limit, read from the token's claims (informational: the agent enforces it). */
function exportByteLimit(accessToken: string): number | undefined {
    try {
        const payload = JSON.parse(Buffer.from(accessToken.split('.')[1] ?? '', 'base64url').toString('utf8')) as { max_download_bytes?: unknown };
        const limit = payload.max_download_bytes;
        return typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0 ? limit : undefined;
    } catch {
        return undefined;
    }
}

export async function exportDatabase(siteRef: string, options: DatabaseExportOptions): Promise<DatabaseExportResult> {
    const destination = resolve(options.output ?? defaultExportFileName(siteRef));
    const manager = await managerClient(options, 30_000);
    const result = await downloadDatabaseExport(manager, siteRef, destination, { ...(options.force ? { force: true } : {}) });
    if (options.json) process.stdout.write(`${JSON.stringify(result)}\n`);
    else process.stdout.write(`Wrote ${result.path} (${formatBytes(result.bytes)}, ${result.bytes} bytes)\n`);
    return result;
}
