// Preloaded for every test file (see the "test" script). Tests must not depend on the developer's or CI's shell, and
// must never be able to reach a real server through a stray variable, so remove everything that changes how login,
// credentials, or endpoints are chosen, and pretend a display exists so the browser flow is the default.
for (const name of Object.keys(process.env)) {
    if (
        name.startsWith('ZYNOHOSTING_') ||
        name.startsWith('ZYNO_') ||
        ['SSH_CONNECTION', 'SSH_CLIENT', 'SSH_TTY', 'WAYLAND_DISPLAY', 'WSL_DISTRO_NAME'].includes(name)
    ) {
        delete process.env[name];
    }
}
process.env.DISPLAY = ':0';
// Keep any saved configuration of the person running the tests out of reach.
process.env.XDG_CONFIG_HOME = '/nonexistent-zynohosting-test-config';
process.env.APPDATA = '/nonexistent-zynohosting-test-config';

// The suite must never reach a real host. Any attempt to resolve or connect to a non-loopback address is refused, logged,
// and fails the test file, even when the code under test swallows the error (revocation failures are swallowed on purpose).
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const violations: string[] = [];

function refuse(target: string): Error {
    violations.push(target);
    process.stderr.write(`\nBLOCKED NETWORK ACCESS in test: ${target}\n`);
    return new Error(`Tests must not make network calls: ${target}`);
}

function hostOf(value: unknown): string | undefined {
    try {
        if (typeof value === 'string' || value instanceof URL) return new URL(String(value)).hostname;
        if (value && typeof value === 'object') {
            const options = value as { hostname?: string; host?: string };
            return options.hostname ?? options.host;
        }
    } catch {
        return undefined;
    }
    return undefined;
}

const realFetch = globalThis.fetch;
globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const host = hostOf(input instanceof Request ? input.url : input);
    if (host && !LOOPBACK.has(host)) return Promise.reject(refuse(String(input instanceof Request ? input.url : input)));
    return realFetch(input, init);
}) as typeof fetch;

for (const transport of [http, https]) {
    const realRequest = transport.request;
    (transport as { request: unknown }).request = (...args: unknown[]) => {
        const host = hostOf(args[0]) ?? hostOf(args[1]);
        if (host && !LOOPBACK.has(host)) throw refuse(host);
        return (realRequest as (...a: unknown[]) => unknown)(...args);
    };
}

const realLookup = dns.lookup;
(dns as { lookup: unknown }).lookup = (hostname: string, ...rest: unknown[]) => {
    if (!LOOPBACK.has(hostname)) {
        const error = refuse(hostname);
        const callback = rest.at(-1);
        if (typeof callback === 'function') {
            process.nextTick(callback, error);
            return;
        }
        throw error;
    }
    return (realLookup as (...a: unknown[]) => unknown)(hostname, ...rest);
};

process.on('exit', code => {
    if (violations.length > 0 && code === 0) process.exitCode = 1;
});
