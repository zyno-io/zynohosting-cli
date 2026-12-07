import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { ScopedTokenClient } from './api/scoped-token-client.js';
import { attachCredentialRefresh, ensureFreshCredential } from './auth/credential-refresh.js';
import { withRefreshLock } from './auth/file-lock.js';
import {
    API_KEY_LOGIN_ID,
    type LoginEntry,
    type StoredConfig,
    type StoredLogin,
    chooseLogin,
    hasStoredCredential,
    normalizeStoredConfig,
    parseStoredConfig,
    selectEntry
} from './auth/logins.js';
import { createRenewalTokenStore, type RenewalTokenStore } from './auth/renewal-token-store.js';
import { CliError } from './errors.js';

export { hasStoredCredential };
export type { PendingDeviceLogin, PendingKeyRequest, StoredConfig, StoredHandoff, StoredLogin } from './auth/logins.js';

export interface ApiKeyCredential {
    type: 'api-key';
    apiKey: string;
}

export interface BearerCredential {
    type: 'bearer';
    accessToken: string;
    tenantId?: string;
    expiresAt?: number;
    /** The end of the lifetime the approver chose, when known. Renewal stops there. */
    grantExpiresAt?: number;
    /** Requested at sign-in but not granted, so a permission error can say so. */
    deniedPermissionKeys?: string[];
}

/**
 * An API key created from an API key request (`zak_...`) that can only deploy the sites it was granted. Never saved; it comes from
 * ZYNOHOSTING_DEPLOY_TOKEN. It has the same format as any other API key, so what makes it a deploy token is where it came from
 * (that variable), never its prefix.
 */
export interface DeployTokenCredential {
    type: 'deploy-token';
    token: string;
}

export type ManagerCredential = ApiKeyCredential | BearerCredential | DeployTokenCredential;

export const DEPLOY_TOKEN_PATTERN = /^zak_[A-Za-z0-9_-]{43}$/;
export type HostingEnvironment = 'production' | 'alpha' | 'dev';

export interface ConfigOverrides extends Omit<StoredConfig, 'logins' | 'activeLogin' | 'pendingDeviceLogin' | 'pendingKeyRequest'> {
    environment?: HostingEnvironment;
    /** Login id, tenant id, or tenant name of the saved login to use for this call only, instead of the active one. */
    tenant?: string;
    /** Account email or id that narrows `tenant` when several accounts are signed in to the same tenant. */
    account?: string;
    /** Set by the few commands a deploy token may run. Any other command that resolves to a deploy token is refused. */
    deployTokenAllowed?: boolean;
}

/** The saved login a resolved credential came from. */
export interface ResolvedLogin {
    /** The login id: `<accountId>:<tenantId>`, or `api-key`. */
    id: string;
    kind: 'login' | 'api-key';
    accountId?: string;
    tenantId?: string;
    tenantName?: string;
    accountEmail?: string;
    grantExpiresAt?: number;
    permissionKeys?: string[];
    deniedPermissionKeys?: string[];
}

export interface ResolvedConfig {
    apiUrl: string;
    suiteApiUrl?: string;
    authApiUrl?: string;
    credential: ManagerCredential;
    /** Absent when the credential was injected through options or the environment. */
    login?: ResolvedLogin;
}

export interface ResolveConfigDependencies {
    renewalTokenStore?: RenewalTokenStore;
    scopedTokenClient?: (apiUrl: string) => Pick<ScopedTokenClient, 'renew'>;
}

const PROFILES_FILE = 'hosting-cli-profiles.json';
const LEGACY_FILE = 'hosting-cli.json';

function defaultDirectory(env: NodeJS.ProcessEnv): string {
    if (process.platform === 'win32') return join(env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'Zyno');
    return join(env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'zyno');
}

/** The v2 config file. ZYNOHOSTING_CONFIG, when set, is used as is. */
export function configPath(env: NodeJS.ProcessEnv = process.env): string {
    if (env.ZYNOHOSTING_CONFIG) return env.ZYNOHOSTING_CONFIG;
    return join(defaultDirectory(env), PROFILES_FILE);
}

/** The v2 file plus, for the default location only, the flat file written by earlier versions (a read-only migration source). */
export interface ConfigLocation {
    path: string;
    legacyPath?: string;
}

export type ConfigTarget = string | ConfigLocation;

export function configLocation(env: NodeJS.ProcessEnv = process.env): ConfigLocation {
    const path = configPath(env);
    return env.ZYNOHOSTING_CONFIG ? { path } : { path, legacyPath: join(defaultDirectory(env), LEGACY_FILE) };
}

function locate(target: ConfigTarget): ConfigLocation {
    return typeof target === 'string' ? { path: target } : target;
}

export interface ConfigFile {
    version: 3;
    profiles: Record<string, StoredConfig>;
}

class InvalidLegacyUrlError extends CliError {
    constructor(message: string) {
        super(message, 2, 'invalid_config');
    }
}

async function readConfigFile(path: string): Promise<ConfigFile> {
    try {
        const value = JSON.parse(await readFile(path, 'utf8')) as unknown;
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('config must be an object');
        const object = value as Record<string, unknown>;
        if ('version' in object) {
            // Version 2 (one credential per profile) is read and migrated; version 3 is what is written. A build that only
            // knows version 2 refuses a version 3 file instead of treating it as empty and saving over it.
            if (object.version !== 2 && object.version !== 3) throw new Error(`unsupported config version ${String(object.version)}`);
            const profiles = object.profiles;
            if (!profiles || typeof profiles !== 'object' || Array.isArray(profiles)) throw new Error('profiles must be an object');
            return {
                version: 3,
                profiles: foldEnvironmentUrlProfiles(
                    Object.entries(profiles as Record<string, unknown>).map(([key, profile]) => {
                        if (!profile || typeof profile !== 'object' || Array.isArray(profile)) throw new Error(`profile ${key} must be an object`);
                        return [key, parseStoredConfig(profile as Record<string, unknown>)] as [string, StoredConfig];
                    })
                )
            };
        }
        const legacy = parseStoredConfig(object);
        if (Object.keys(legacy).length === 0) return { version: 3, profiles: {} };
        let key: string;
        try {
            key = profileKeyForApiUrl(legacy.apiUrl ?? API_URLS.production);
        } catch (error) {
            throw new InvalidLegacyUrlError(
                `its saved API URL is invalid (${error instanceof Error ? error.message : String(error)}). Run \`zynohosting login\` again or delete the file`
            );
        }
        return { version: 3, profiles: { [key]: migrateLegacyProfile(key, legacy) } };
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw error;
        const message = `Could not read config at ${path}: ${error instanceof Error ? error.message : String(error)}`;
        throw error instanceof InvalidLegacyUrlError ? new InvalidLegacyUrlError(message) : new CliError(message, 2, 'invalid_config');
    }
}

export interface LoadConfigOptions {
    /** Ignore an unreadable legacy file instead of failing, for callers that are about to write the v2 file. */
    lenientLegacy?: boolean;
}

/**
 * Reads the v2 file. If it does not exist yet, the legacy flat file (when the location has one) is read as a single
 * profile keyed from its stored API URL. Once the v2 file exists the legacy file is ignored. A flat object found at the
 * v2 path itself (an explicit ZYNOHOSTING_CONFIG) is migrated in place.
 */
export async function loadConfigFile(target: ConfigTarget = configLocation(), options: LoadConfigOptions = {}): Promise<ConfigFile> {
    const { path, legacyPath } = locate(target);
    try {
        return await readConfigFile(path);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            // A flat file whose only problem is an unusable API URL holds no usable login, so a writer may replace it.
            if (options.lenientLegacy && error instanceof InvalidLegacyUrlError) {
                return { version: 3, profiles: {} };
            }
            throw error;
        }
    }
    if (legacyPath) {
        try {
            return await readConfigFile(legacyPath);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT' || options.lenientLegacy) return { version: 3, profiles: {} };
            throw error;
        }
    }
    return { version: 3, profiles: {} };
}

/** Reads one saved profile; an absent profile is an empty config. */
export async function loadStoredConfig(
    target: ConfigTarget = configLocation(),
    key = 'production',
    options: LoadConfigOptions = {}
): Promise<StoredConfig> {
    return (await loadConfigFile(target, options)).profiles[key] ?? {};
}

/** Profile key: the environment name when the URL is that environment's Hosting API, else `url:<normalized URL>`. */
export function profileKeyForApiUrl(apiUrl: string): string {
    const normalized = normalizeApiUrl(apiUrl);
    return environmentForHostingUrl(normalized) ?? `url:${normalized}`;
}

export interface ProfileSelection {
    key: string;
    apiUrl: string;
}

/**
 * The effective Hosting API URL is --api-url, --environment, ZYNOHOSTING_API_URL, ZYNOHOSTING_ENVIRONMENT, then
 * production (flags before environment variables). The profile key is always derived from that URL. Nothing is sticky.
 */
export function selectProfile(
    overrides: Pick<ConfigOverrides, 'apiUrl' | 'environment'> = {},
    env: NodeJS.ProcessEnv = process.env,
    savedKeys: Iterable<string> = []
): ProfileSelection {
    // Each source is only parsed when the precedence reaches it, so an invalid variable cannot break a flag.
    const explicitUrl = overrides.apiUrl || (!overrides.environment ? env.ZYNOHOSTING_API_URL : '');
    const chosen = normalizeApiUrl(
        overrides.apiUrl ||
            (overrides.environment ? API_URLS[parseEnvironment(overrides.environment)] : '') ||
            env.ZYNOHOSTING_API_URL ||
            (env.ZYNOHOSTING_ENVIRONMENT ? API_URLS[parseEnvironment(env.ZYNOHOSTING_ENVIRONMENT)] : '') ||
            API_URLS.production
    );
    const apiUrl = canonicalHostingUrl(chosen);
    // A saved profile that was kept apart from its environment's (different ZynoAuth or ZynoSuite) is chosen by its own URL.
    if (explicitUrl) {
        const saved = new Set(savedKeys);
        const own = [`url:${chosen}`, `url:${apiUrl}`].find(key => saved.has(key));
        if (own) return { key: own, apiUrl };
    }
    return { key: profileKeyForApiUrl(apiUrl), apiUrl };
}

/** selectProfile that also knows which profiles are saved, for callers that have not loaded the config file. */
export async function selectProfileFor(
    target: ConfigTarget,
    overrides: Pick<ConfigOverrides, 'apiUrl' | 'environment'> = {},
    env: NodeJS.ProcessEnv = process.env
): Promise<ProfileSelection> {
    let keys: string[] = [];
    try {
        keys = Object.keys((await loadConfigFile(target, { lenientLegacy: true })).profiles);
    } catch {
        // An unreadable file is reported by the command's own read; selection falls back to the URL alone.
    }
    return selectProfile(overrides, env, keys);
}

/** True when --api-url or --environment, rather than a variable, chose the Hosting URL. */
export function hostingUrlChosenByFlag(overrides: Pick<ConfigOverrides, 'apiUrl' | 'environment'>): boolean {
    return Boolean(overrides.apiUrl || overrides.environment);
}

export function describeProfileKey(key: string): string {
    return key.startsWith('url:') ? key.slice(4) : key;
}

export function selectionForKey(key: string, stored: StoredConfig = {}): ProfileSelection {
    if (key.startsWith('url:')) return { key, apiUrl: canonicalHostingUrl(key.slice(4)) };
    const apiUrl = API_URLS[key as HostingEnvironment];
    if (!stored.apiUrl) return { key, apiUrl: apiUrl ?? key };
    // A built-in environment's legacy URL is that environment's default; any other stored URL is respected.
    const storedUrl = normalizeApiUrl(stored.apiUrl);
    return { key, apiUrl: isEnvironmentKey(key) && sameUrl(storedUrl, LEGACY_API_URLS[key]) ? API_URLS[key] : storedUrl };
}

/** Under the config lock, re-reads the file and replaces (or, with undefined, removes) only one profile before writing the v2 file. */
export async function updateProfile(key: string, profile: StoredConfig | undefined, target: ConfigTarget = configLocation()): Promise<void> {
    await mutateProfile(key, () => profile, target);
}

/**
 * Under the config lock, re-reads the file, lets `change` turn the current profile (empty when absent) into its
 * replacement (or undefined to remove it), and writes the v2 file. The change sees everything written up to that moment,
 * so two logins to different tenants never overwrite each other.
 */
export async function mutateProfile(
    key: string,
    change: (current: StoredConfig) => StoredConfig | undefined,
    target: ConfigTarget = configLocation()
): Promise<void> {
    const location = locate(target);
    await withRefreshLock(location.path, () => mutateProfileUnlocked(key, change, location), PROFILE_UPDATE_LOCK_WAIT_MS);
}

/** For callers that already hold the config lock; the lock must never be taken twice in one process. */
async function mutateProfileUnlocked(
    key: string,
    change: (current: StoredConfig) => StoredConfig | undefined,
    location: ConfigLocation
): Promise<void> {
    const file = await loadConfigFile(location, { lenientLegacy: true });
    const profiles = { ...file.profiles };
    const next = change(profiles[key] ?? {});
    if (next === undefined) delete profiles[key];
    else profiles[key] = normalizeStoredConfig(next);
    await writeConfigFile({ version: 3, profiles }, location.path);
}

/**
 * Deletes the legacy flat file when it still holds a credential that was just removed or replaced, so an older CLI build
 * cannot keep using it. Does nothing for an explicit ZYNOHOSTING_CONFIG.
 */
export async function removeLegacyConfigIfMatching(target: ConfigTarget, removed: StoredConfig): Promise<void> {
    const { legacyPath } = locate(target);
    if (!legacyPath) return;
    let legacy: StoredConfig;
    try {
        const value = JSON.parse(await readFile(legacyPath, 'utf8')) as unknown;
        if (!value || typeof value !== 'object' || Array.isArray(value) || 'version' in value) return;
        legacy = parseStoredConfig(value as Record<string, unknown>);
    } catch {
        return;
    }
    const gone = Object.values(removed.logins ?? {});
    const matches =
        (removed.apiKey !== undefined && legacy.apiKey === removed.apiKey) ||
        Object.values(legacy.logins ?? {}).some(
            held =>
                gone.some(login => login.accessToken === held.accessToken) ||
                (held.renewalKey !== undefined && gone.some(login => login.renewalKey === held.renewalKey))
        );
    if (matches) await rm(legacyPath, { force: true });
}

/** Environment with every endpoint selector removed, so a saved profile uses its own stored URLs. */
export function isolatedEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    return {
        ...env,
        ZYNOHOSTING_ENVIRONMENT: undefined,
        ZYNOHOSTING_API_URL: undefined,
        ZYNO_SUITE_API_URL: undefined,
        ZYNO_AUTH_API_URL: undefined
    };
}

// Longer than the stale-lock threshold, so a just-completed browser login outlasts a crashed holder instead of failing.
const PROFILE_UPDATE_LOCK_WAIT_MS = 150_000;

const API_URLS: Record<HostingEnvironment, string> = {
    production: 'https://api.zyno.app/hosting',
    alpha: 'https://api-alpha.zyno.dev/hosting',
    dev: 'http://localhost:39840'
};

const SUITE_API_URLS: Record<HostingEnvironment, string> = {
    production: 'https://api.zyno.app',
    alpha: 'https://api-alpha.zyno.dev',
    dev: 'http://localhost:39874'
};

const AUTH_API_URLS: Record<HostingEnvironment, string> = {
    production: 'https://api.zyno.app/auth',
    alpha: 'https://api-alpha.zyno.dev/auth',
    dev: 'http://localhost:39827'
};

/**
 * The per-service hosts the built-in environments used before the API gateway. Saved logins and flags that still name
 * one of these are treated as the environment's default, which now sits behind the gateway.
 */
const LEGACY_API_URLS: Partial<Record<HostingEnvironment, string>> = {
    production: 'https://hosting.api.zyno.app',
    alpha: 'https://hosting.api-alpha.zyno.dev'
};

const LEGACY_SUITE_API_URLS: Partial<Record<HostingEnvironment, string>> = {
    production: 'https://suite.api.zyno.app',
    alpha: 'https://suite.api-alpha.zyno.dev'
};

const LEGACY_AUTH_API_URLS: Partial<Record<HostingEnvironment, string>> = {
    production: 'https://auth.api.zyno.app',
    alpha: 'https://auth.api-alpha.zyno.dev'
};

function isEnvironmentKey(key: string): key is HostingEnvironment {
    return Object.hasOwn(API_URLS, key);
}

/** The environment whose current or legacy Hosting URL this is, if any. */
function environmentForHostingUrl(normalized: string): HostingEnvironment | undefined {
    return (Object.keys(API_URLS) as HostingEnvironment[]).find(
        environment => API_URLS[environment] === normalized || LEGACY_API_URLS[environment] === normalized
    );
}

/** Replaces a built-in environment's legacy Hosting URL with its gateway URL; any other URL is returned as given. */
function canonicalHostingUrl(normalized: string): string {
    const environment = environmentForHostingUrl(normalized);
    return environment ? API_URLS[environment] : normalized;
}

function sameUrl(stored: string | undefined, expected: string | undefined): boolean {
    if (!stored || !expected) return false;
    try {
        return normalizeApiUrl(stored) === expected;
    } catch {
        return false;
    }
}

/**
 * A profile saved under a built-in environment key keeps pointing at that environment after the move to the gateway:
 * any stored URL equal to the environment's legacy default becomes the new default. Other stored URLs are custom and stay.
 */
function migrateLegacyProfile(key: string, profile: StoredConfig): StoredConfig {
    if (!isEnvironmentKey(key)) return profile;
    const migrated: StoredConfig = { ...profile };
    if (sameUrl(profile.apiUrl, LEGACY_API_URLS[key])) migrated.apiUrl = API_URLS[key];
    if (sameUrl(profile.suiteApiUrl, LEGACY_SUITE_API_URLS[key])) migrated.suiteApiUrl = SUITE_API_URLS[key];
    if (sameUrl(profile.authApiUrl, LEGACY_AUTH_API_URLS[key])) migrated.authApiUrl = AUTH_API_URLS[key];
    // A pending sign-in must be resumed or cancelled against the ZynoAuth it started on, which is this environment's.
    if (profile.pendingDeviceLogin && sameUrl(profile.pendingDeviceLogin.authApiUrl, LEGACY_AUTH_API_URLS[key])) {
        migrated.pendingDeviceLogin = { ...profile.pendingDeviceLogin, authApiUrl: AUTH_API_URLS[key] };
    }
    if (profile.pendingKeyRequest && sameUrl(profile.pendingKeyRequest.authApiUrl, LEGACY_AUTH_API_URLS[key])) {
        migrated.pendingKeyRequest = { ...profile.pendingKeyRequest, authApiUrl: AUTH_API_URLS[key] };
    }
    return migrated;
}

/** The environment key a saved `url:<U>` key stands for, when U is a built-in environment's current or legacy Hosting URL. */
function environmentKeyForUrlKey(key: string): HostingEnvironment | undefined {
    if (!key.startsWith('url:')) return undefined;
    try {
        return environmentForHostingUrl(normalizeApiUrl(key.slice(4)));
    } catch {
        return undefined;
    }
}

/**
 * A 0.7 login saved under `url:<gateway URL>` is the environment's own login now that the URL maps to its key. It is
 * renamed to the environment key, or merged into the existing profile of that key, where the environment's entries win
 * (including its selected login). Profiles under custom URLs are left alone. Then each profile is migrated.
 */
function foldEnvironmentUrlProfiles(entries: [string, StoredConfig][]): Record<string, StoredConfig> {
    const result: Record<string, StoredConfig> = {};
    const folded: [string, HostingEnvironment, StoredConfig][] = [];
    for (const [key, profile] of entries) {
        const environment = environmentKeyForUrlKey(key);
        if (environment) folded.push([key, environment, migrateLegacyProfile(environment, profile)]);
        else result[key] = profile;
    }
    for (const [key, environment, profile] of folded) {
        const existing = result[environment];
        if (!existing) result[environment] = profile;
        else if (canMerge(environment, migrateLegacyProfile(environment, existing), profile)) result[environment] = mergeProfiles(existing, profile);
        // Left under its own key so nothing is dropped and no token is sent to another ZynoAuth; `--api-url` still selects it.
        else result[key] = profile;
    }
    return Object.fromEntries(Object.entries(result).map(([key, profile]) => [key, migrateLegacyProfile(key, profile)]));
}

function effectiveUrl(value: string | undefined, fallback: string): string {
    if (!value) return fallback;
    try {
        return normalizeApiUrl(value);
    } catch {
        return value;
    }
}

/**
 * Two profiles for one environment are only one login set when a login saved in either would renew and be revoked at
 * the same ZynoAuth and use the same ZynoSuite, and when merging would not have to choose between two pending records
 * or two different API keys.
 */
function canMerge(environment: HostingEnvironment, first: StoredConfig, second: StoredConfig): boolean {
    if (effectiveUrl(first.authApiUrl, AUTH_API_URLS[environment]) !== effectiveUrl(second.authApiUrl, AUTH_API_URLS[environment])) return false;
    if (effectiveUrl(first.suiteApiUrl, SUITE_API_URLS[environment]) !== effectiveUrl(second.suiteApiUrl, SUITE_API_URLS[environment])) return false;
    if (first.pendingDeviceLogin && second.pendingDeviceLogin) return false;
    if (first.pendingKeyRequest && second.pendingKeyRequest) return false;
    if (first.apiKey && second.apiKey && first.apiKey !== second.apiKey) return false;
    return true;
}

function isNewer(next: StoredLogin, existing: StoredLogin): boolean {
    return (next.createdAt ?? 0) !== (existing.createdAt ?? 0)
        ? (next.createdAt ?? 0) > (existing.createdAt ?? 0)
        : (next.expiresAt ?? 0) > (existing.expiresAt ?? 0);
}

/** `primary` is the environment's own profile. A login id in both keeps the newer, and the other is retired so it is revoked. */
function mergeProfiles(primary: StoredConfig, secondary: StoredConfig): StoredConfig {
    const first = normalizeStoredConfig(primary);
    const second = normalizeStoredConfig(secondary);
    const logins: Record<string, StoredLogin> = { ...first.logins };
    const retired = [...(first.retiredLogins ?? []), ...(second.retiredLogins ?? [])];
    for (const [id, login] of Object.entries(second.logins ?? {})) {
        const existing = logins[id];
        if (!existing) logins[id] = login;
        else if (isNewer(login, existing)) {
            logins[id] = login;
            retired.push(existing);
        } else retired.push(login);
    }
    const active = [first.activeLogin, second.activeLogin].find(id => id !== undefined && (id in logins || id === API_KEY_LOGIN_ID));
    const { activeLogin: _a, logins: _l, retiredLogins: _r, ...rest } = { ...second, ...first };
    return {
        ...rest,
        ...(Object.keys(logins).length > 0 ? { logins } : {}),
        ...(active === undefined ? {} : { activeLogin: active }),
        ...(retired.length > 0 ? { retiredLogins: retired } : {})
    };
}

export async function resolveConfig(
    overrides: ConfigOverrides = {},
    env: NodeJS.ProcessEnv = process.env,
    dependencies: ResolveConfigDependencies = {}
): Promise<ResolvedConfig> {
    return resolveConfigWithSource(overrides, env, dependencies, false);
}

export async function resolveSavedConfig(
    overrides: Pick<ConfigOverrides, 'apiUrl' | 'suiteApiUrl' | 'authApiUrl' | 'environment' | 'tenant'> = {},
    env: NodeJS.ProcessEnv = process.env,
    dependencies: ResolveConfigDependencies = {}
): Promise<ResolvedConfig> {
    return resolveConfigWithSource(overrides, env, dependencies, true);
}

/** Resolves one saved login of one specific profile, ignoring selection overrides and environment URLs. */
export async function resolveSavedProfile(
    key: string,
    loginId: string,
    env: NodeJS.ProcessEnv = process.env,
    dependencies: ResolveConfigDependencies = {}
): Promise<ResolvedConfig> {
    return resolveConfigWithSource({}, env, dependencies, true, { key, loginId });
}

export function missingCredentialError(selectedKey: string, file: ConfigFile, action: 'login' | 'logout' = 'login'): CliError {
    const saved = Object.entries(file.profiles)
        .filter(([key, profile]) => key !== selectedKey && hasStoredCredential(profile))
        .map(([key]) => key);
    if (saved.length === 0) {
        return new CliError('Hosting credentials are not configured. Run `zynohosting login` or set ZYNOHOSTING_API_KEY.', 2, 'missing_config');
    }
    const first = saved[0]!;
    const flag = first.startsWith('url:') ? `--api-url ${describeProfileKey(first)}` : `--environment ${first}`;
    const advice = action === 'logout' ? `Pass ${flag}, or --all to log out of every login.` : `Pass ${flag}, or run \`zynohosting login\`.`;
    return new CliError(
        `Not signed in to ${describeProfileKey(selectedKey)}. Saved logins: ${saved.map(describeProfileKey).join(', ')}. ${advice}`,
        2,
        'missing_config'
    );
}

async function resolveConfigWithSource(
    overrides: ConfigOverrides,
    env: NodeJS.ProcessEnv,
    dependencies: ResolveConfigDependencies,
    savedOnly: boolean,
    forced?: { key: string; loginId: string }
): Promise<ResolvedConfig> {
    const location = configLocation(env);
    const configFile = await loadConfigFile(location);
    const preselected = forced === undefined ? selectProfile(overrides, env, Object.keys(configFile.profiles)) : undefined;
    const stored = configFile.profiles[forced?.key ?? preselected!.key] ?? {};
    const selection = preselected ?? selectionForKey(forced!.key, stored);
    const apiUrl = selection.apiUrl;
    const choice = forced ? { tenant: forced.loginId } : chooseLogin({ tenant: overrides.tenant, account: overrides.account }, env);
    if (forced !== undefined) {
        overrides = {};
        env = isolatedEnvironment(env);
    }
    const suiteApiUrl = resolveSuiteApiUrl(
        overrides.suiteApiUrl,
        stored,
        apiUrl,
        env,
        overrides.environment,
        hostingUrlChosenByFlag(overrides),
        selection.key
    );
    const authApiUrl = resolveAuthApiUrl(
        overrides.authApiUrl,
        stored,
        apiUrl,
        env,
        overrides.environment,
        hostingUrlChosenByFlag(overrides),
        selection.key
    );
    const overrideCredential = savedOnly ? undefined : injectedCredential(overrides, 'command options');
    const environmentCredential = savedOnly
        ? undefined
        : injectedCredential(
              {
                  ...(env.ZYNOHOSTING_API_KEY ? { apiKey: env.ZYNOHOSTING_API_KEY } : {}),
                  ...(env.ZYNOHOSTING_ACCESS_TOKEN ? { accessToken: env.ZYNOHOSTING_ACCESS_TOKEN } : {}),
                  ...(env.ZYNOHOSTING_TENANT_ID ? { tenantId: env.ZYNOHOSTING_TENANT_ID } : {}),
                  ...(env.ZYNOHOSTING_TOKEN_EXPIRES_AT ? { expiresAt: parseExpiration(env.ZYNOHOSTING_TOKEN_EXPIRES_AT) } : {})
              },
              'environment'
          );
    const deployToken = savedOnly ? undefined : deployTokenFromEnvironment(env, overrides);
    const injected = deployToken ?? overrideCredential ?? environmentCredential;
    if (deployToken && overrides.deployTokenAllowed !== true) {
        throw new CliError(
            'ZYNOHOSTING_DEPLOY_TOKEN is set, and a deploy token can only run deploy, promote, whoami, sites set, sites runtime, and deploy-tokens revoke --self. Unset it to run this command with a saved login.',
            3,
            'deploy_token_not_allowed'
        );
    }
    if (
        injected &&
        !forced &&
        (overrides.tenant?.trim() || env.ZYNOHOSTING_TENANT?.trim() || overrides.account?.trim() || env.ZYNOHOSTING_ACCOUNT?.trim())
    ) {
        throw new CliError(
            'A tenant or account was chosen (--tenant, --account, the MCP inputs, or ZYNOHOSTING_TENANT / ZYNOHOSTING_ACCOUNT), but this process uses an API key or access token from its options or environment, which is tied to one tenant and cannot switch. Remove the tenant choice, or remove the injected credential to use a saved login.',
            2,
            'fixed_credential_source'
        );
    }
    // An injected credential makes the saved logins irrelevant, so a missing or ambiguous choice among them cannot matter.
    const entry = injected ? undefined : selectEntry(stored, choice, describeProfileKey(selection.key));
    if (!injected && !entry) throw missingCredentialError(selection.key, configFile);

    let credential: ManagerCredential;
    let login: ResolvedLogin | undefined;
    if (injected) credential = injected;
    else if (entry!.kind === 'api-key') {
        credential = { type: 'api-key', apiKey: stored.apiKey! };
        login = { id: entry!.id, kind: 'api-key' };
    } else {
        const saved = entry!.login!;
        credential = loginCredential(saved);
        login = {
            id: entry!.id,
            kind: 'login',
            ...(saved.accountId ? { accountId: saved.accountId } : {}),
            tenantId: saved.tenantId,
            ...(saved.tenantName ? { tenantName: saved.tenantName } : {}),
            ...(saved.accountEmail ? { accountEmail: saved.accountEmail } : {}),
            ...(saved.grantExpiresAt === undefined ? {} : { grantExpiresAt: saved.grantExpiresAt }),
            ...(saved.permissionKeys ? { permissionKeys: saved.permissionKeys } : {}),
            ...(saved.deniedPermissionKeys ? { deniedPermissionKeys: saved.deniedPermissionKeys } : {})
        };
        if (saved.renewalKey) {
            if (!authApiUrl) {
                throw new CliError(
                    'The ZynoAuth API URL is required to renew this login. Pass --auth-api-url or set ZYNO_AUTH_API_URL.',
                    2,
                    'missing_auth_api_url'
                );
            }
            validateRenewalKey(saved.renewalKey);
            const renewalTokenStore = dependencies.renewalTokenStore ?? createRenewalTokenStore(saved.renewalStore ?? 'system', location.path);
            const scopedTokenClient = dependencies.scopedTokenClient?.(authApiUrl) ?? new ScopedTokenClient(authApiUrl);
            const bearer = credential as BearerCredential;
            attachCredentialRefresh(bearer, async () =>
                refreshStoredCredential({
                    credential: bearer,
                    location,
                    profileKey: selection.key,
                    loginId: entry!.id,
                    renewalKey: saved.renewalKey!,
                    renewalTokenStore,
                    scopedTokenClient
                })
            );
        }
    }
    await ensureFreshCredential(credential);
    return {
        apiUrl,
        ...(suiteApiUrl ? { suiteApiUrl } : {}),
        ...(authApiUrl ? { authApiUrl } : {}),
        credential,
        ...(login ? { login } : {})
    };
}

export function resolveApiUrl(override: string | undefined, env: NodeJS.ProcessEnv = process.env, environmentOverride?: HostingEnvironment): string {
    return selectProfile({ ...(override ? { apiUrl: override } : {}), ...(environmentOverride ? { environment: environmentOverride } : {}) }, env)
        .apiUrl;
}

/**
 * Companion endpoint order: explicit flag, the `--environment` flag's defaults, the ZYNO_*_API_URL variable, the
 * ZYNOHOSTING_ENVIRONMENT variable's defaults, the saved profile URL, then the URL inferred from the Hosting API. An
 * environment's defaults only apply when the effective Hosting API URL belongs to it, so a flag always beats a variable.
 */
function resolveCompanionApiUrl(
    label: string,
    defaults: Record<HostingEnvironment, string>,
    legacyDefaults: Partial<Record<HostingEnvironment, string>>,
    override: string | undefined,
    variable: string | undefined,
    storedUrlInput: string | undefined,
    stored: StoredConfig,
    resolvedHostingApiUrl: string,
    env: NodeJS.ProcessEnv,
    environmentOverride: HostingEnvironment | undefined,
    hostingUrlFromFlag: boolean,
    selectedKey: string | undefined
): string | undefined {
    const forEnvironment = (value: string | undefined, lenient = false): string | undefined => {
        if (!value) return undefined;
        let environment: HostingEnvironment;
        try {
            environment = parseEnvironment(value);
        } catch (error) {
            // An invalid variable only matters when it selects the Hosting URL, which selectProfile reports.
            if (lenient) return undefined;
            throw error;
        }
        return API_URLS[environment] === resolvedHostingApiUrl ? defaults[environment] : undefined;
    };
    const inferred = (Object.keys(API_URLS) as HostingEnvironment[]).find(environment => API_URLS[environment] === resolvedHostingApiUrl);
    let storedUrl = storedUrlInput;
    const legacyDefault = inferred ? legacyDefaults[inferred] : undefined;
    if (inferred && sameUrl(storedUrl, legacyDefault)) storedUrl = defaults[inferred];
    const storedMatchesHosting = stored.apiUrl === undefined || canonicalHostingUrl(stored.apiUrl.replace(/\/+$/, '')) === resolvedHostingApiUrl;
    const fallback = inferred ? defaults[inferred] : undefined;
    // A profile kept under its own url: key (so apart from its environment's) is treated as a custom URL: what it stored
    // is what it uses, and the environment default only fills a URL it never stored.
    const result = selectedKey?.startsWith('url:')
        ? override || (hostingUrlFromFlag ? undefined : variable) || (storedMatchesHosting ? storedUrl : undefined) || fallback
        : // A Hosting URL chosen by a flag is never redirected by a ZYNO_*_API_URL or ZYNOHOSTING_ENVIRONMENT variable.
          hostingUrlFromFlag
          ? override || (inferred ? defaults[inferred] : undefined) || (storedMatchesHosting ? storedUrl : undefined)
          : override ||
            forEnvironment(environmentOverride) ||
            variable ||
            forEnvironment(env.ZYNOHOSTING_ENVIRONMENT, true) ||
            (storedMatchesHosting ? storedUrl : undefined) ||
            (inferred ? defaults[inferred] : undefined);
    return result === undefined ? undefined : normalizeApiUrl(result, label);
}

export function resolveSuiteApiUrl(
    override: string | undefined,
    stored: StoredConfig,
    resolvedHostingApiUrl: string,
    env: NodeJS.ProcessEnv = process.env,
    environmentOverride?: HostingEnvironment,
    hostingUrlFromFlag = false,
    selectedKey?: string
): string | undefined {
    return resolveCompanionApiUrl(
        'Suite API',
        SUITE_API_URLS,
        LEGACY_SUITE_API_URLS,
        override,
        env.ZYNO_SUITE_API_URL,
        stored.suiteApiUrl,
        stored,
        resolvedHostingApiUrl,
        env,
        environmentOverride,
        hostingUrlFromFlag,
        selectedKey
    );
}

export function resolveAuthApiUrl(
    override: string | undefined,
    stored: StoredConfig,
    resolvedHostingApiUrl: string,
    env: NodeJS.ProcessEnv = process.env,
    environmentOverride?: HostingEnvironment,
    hostingUrlFromFlag = false,
    selectedKey?: string
): string | undefined {
    return resolveCompanionApiUrl(
        'Auth API',
        AUTH_API_URLS,
        LEGACY_AUTH_API_URLS,
        override,
        env.ZYNO_AUTH_API_URL,
        stored.authApiUrl,
        stored,
        resolvedHostingApiUrl,
        env,
        environmentOverride,
        hostingUrlFromFlag,
        selectedKey
    );
}

async function writeConfigFile(config: ConfigFile, path: string): Promise<void> {
    const directory = dirname(path);
    const temporary = `${path}.tmp.${process.pid}.${randomUUID()}`;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') await chmod(directory, 0o700);
    try {
        await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
        await rename(temporary, path);
        if (process.platform !== 'win32') await chmod(path, 0o600);
    } catch (error) {
        await rm(temporary, { force: true }).catch(() => {});
        throw error;
    }
}

/** Reads ZYNOHOSTING_DEPLOY_TOKEN. The value is never echoed in an error. */
function deployTokenFromEnvironment(env: NodeJS.ProcessEnv, overrides: ConfigOverrides): DeployTokenCredential | undefined {
    const token = env.ZYNOHOSTING_DEPLOY_TOKEN?.trim();
    if (!token) return undefined;
    if (overrides.apiKey || overrides.accessToken || env.ZYNOHOSTING_API_KEY || env.ZYNOHOSTING_ACCESS_TOKEN) {
        throw new CliError(
            'ZYNOHOSTING_DEPLOY_TOKEN cannot be combined with an API key or access token (ZYNOHOSTING_API_KEY, ZYNOHOSTING_ACCESS_TOKEN, --api-key). Remove all but one.',
            2,
            'conflicting_credentials'
        );
    }
    if (!DEPLOY_TOKEN_PATTERN.test(token)) {
        throw new CliError(
            'ZYNOHOSTING_DEPLOY_TOKEN is not a valid deploy token (expected zak_ followed by 43 characters).',
            2,
            'invalid_deploy_token'
        );
    }
    return { type: 'deploy-token', token };
}

function injectedCredential(
    config: Pick<ConfigOverrides, 'apiKey' | 'accessToken' | 'tenantId' | 'expiresAt'>,
    source: string
): ManagerCredential | undefined {
    if (config.apiKey && config.accessToken) {
        throw new CliError(`${source} contains both an API key and a user access token`, 2, 'invalid_config');
    }
    if (config.apiKey) return { type: 'api-key', apiKey: config.apiKey };
    if (!config.accessToken) return undefined;
    return {
        type: 'bearer',
        accessToken: config.accessToken,
        ...(config.tenantId === undefined ? {} : { tenantId: config.tenantId }),
        ...(config.expiresAt === undefined ? {} : { expiresAt: config.expiresAt })
    };
}

function loginCredential(login: StoredLogin): BearerCredential {
    return {
        type: 'bearer',
        accessToken: login.accessToken,
        tenantId: login.tenantId,
        ...(login.expiresAt === undefined ? {} : { expiresAt: login.expiresAt }),
        ...(login.grantExpiresAt === undefined ? {} : { grantExpiresAt: login.grantExpiresAt }),
        ...(login.deniedPermissionKeys ? { deniedPermissionKeys: login.deniedPermissionKeys } : {})
    };
}

interface RefreshStoredCredentialOptions {
    credential: BearerCredential;
    location: ConfigLocation;
    profileKey: string;
    loginId: string;
    renewalKey: string;
    renewalTokenStore: RenewalTokenStore;
    scopedTokenClient: Pick<ScopedTokenClient, 'renew'>;
}

async function refreshStoredCredential(options: RefreshStoredCredentialOptions): Promise<void> {
    // An older build renews the legacy file's login under that file's own lock but shares the same keychain entry.
    // Always take the legacy lock first, then the v2 lock, so the order never varies. Other writers only take the v2 lock.
    const { legacyPath } = options.location;
    if (legacyPath && (await legacyHoldsRenewalKey(legacyPath, options.renewalKey))) {
        await withRefreshLock(legacyPath, () => refreshUnderLocks(options));
        return;
    }
    await refreshUnderLocks(options);
}

async function legacyHoldsRenewalKey(legacyPath: string, renewalKey: string): Promise<boolean> {
    try {
        const value = JSON.parse(await readFile(legacyPath, 'utf8')) as unknown;
        return Boolean(value && typeof value === 'object' && !('version' in value) && (value as Record<string, unknown>).renewalKey === renewalKey);
    } catch {
        return false;
    }
}

async function refreshUnderLocks(options: RefreshStoredCredentialOptions): Promise<void> {
    // The profiles lock covers the whole profile, so a renewal never loses a login another process saved meanwhile.
    await withRefreshLock(options.location.path, async () => {
        const file = await loadConfigFile(options.location);
        const profile = file.profiles[options.profileKey] ?? {};
        const latest = profile.logins?.[options.loginId];
        if (latest?.renewalKey !== options.renewalKey) {
            throw new CliError('The saved ZynoSuite login changed while it was being renewed. Retry the command.', 3, 'login_changed');
        }
        if (latest.accessToken && latest.expiresAt && latest.expiresAt > Date.now() + 5 * 60 * 1000) {
            options.credential.accessToken = latest.accessToken;
            options.credential.expiresAt = latest.expiresAt;
            if (latest.tenantId) options.credential.tenantId = latest.tenantId;
            if (latest.grantExpiresAt !== undefined) options.credential.grantExpiresAt = latest.grantExpiresAt;
            return;
        }

        const renewalToken = await options.renewalTokenStore.get(options.renewalKey);
        if (!renewalToken) {
            throw new CliError('The saved ZynoSuite CLI renewal credential could not be found. Run `zynohosting login` again.', 3, 'renewal_missing');
        }
        const renewed = await options.scopedTokenClient.renew(renewalToken);
        await options.renewalTokenStore.set(options.renewalKey, renewed.renewalToken);

        options.credential.accessToken = renewed.jwt;
        options.credential.expiresAt = renewed.expiresAt;
        const grantExpiresAt = renewed.grantExpiresAt ?? latest.grantExpiresAt;
        if (grantExpiresAt !== undefined) options.credential.grantExpiresAt = grantExpiresAt;
        const renewedLogin: StoredLogin = {
            ...latest,
            accessToken: renewed.jwt,
            expiresAt: renewed.expiresAt,
            ...(grantExpiresAt === undefined ? {} : { grantExpiresAt }),
            ...(renewed.tenantName ? { tenantName: renewed.tenantName } : {}),
            ...(renewed.accountEmail ? { accountEmail: renewed.accountEmail } : {})
        };
        await mutateProfileUnlocked(
            options.profileKey,
            current => ({ ...current, logins: { ...current.logins, [options.loginId]: renewedLogin } }),
            options.location
        );
    });
}

function validateRenewalKey(value: string): void {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) {
        throw new CliError('The saved renewal credential reference is invalid', 2, 'invalid_config');
    }
}

function parseExpiration(value: string): number {
    const result = Number(value);
    if (!Number.isSafeInteger(result) || result <= 0) {
        throw new CliError('ZYNOHOSTING_TOKEN_EXPIRES_AT must be an epoch-millisecond timestamp', 2, 'invalid_config');
    }
    return result;
}

function parseEnvironment(value: string): HostingEnvironment {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'production' || normalized === 'alpha' || normalized === 'dev') return normalized;
    throw new CliError(`Unknown Hosting environment: ${value}. Expected production, alpha, or dev.`, 2, 'invalid_environment');
}

export function normalizeApiUrl(value: string, service = 'Hosting API'): string {
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        throw new CliError(`Invalid ${service} URL: ${value}`, 2, 'invalid_config');
    }
    if (url.username || url.password || url.search || url.hash) {
        throw new CliError(`${service} URL cannot contain credentials, a query, or a fragment`, 2, 'invalid_config');
    }
    const localHttp = url.protocol === 'http:' && new Set(['localhost', '127.0.0.1', '[::1]']).has(url.hostname);
    if (url.protocol !== 'https:' && !localHttp) {
        throw new CliError(`${service} URL must use HTTPS unless it points to localhost`, 2, 'invalid_config');
    }
    return url.toString().replace(/\/+$/, '');
}
