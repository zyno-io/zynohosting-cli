import type { ManagerCredential } from '../config.js';

import { ensureFreshCredential } from '../auth/credential-refresh.js';
import { rememberDeniedPermissions } from '../auth/denied-permissions.js';
import { CliError } from '../errors.js';
import {
    AccessSession,
    AgentAccessScope,
    AutomationSite,
    PROTOCOL_VERSION,
    DeploymentSession,
    DeploymentTarget,
    NotFoundHandling,
    PromotionAccepted,
    SiteMutationAccepted,
    ReconciliationOperation,
    parsePromotionAccepted,
    parseSiteMutationAccepted,
    parseReconciliation,
    parseAccessSession,
    parseAutomationSite,
    parseAutomationSites,
    DatabaseAccess,
    DatabaseExportSession,
    DatabaseSession,
    parseDatabaseExportSession,
    parseDatabaseSession,
    DeployTokenInfo,
    PhpVersions,
    parseDeployTokenInfo,
    parsePhpVersions
} from '../protocol.js';
import { requestJson } from './http.js';

export interface SiteChanges {
    notFoundHandling?: NotFoundHandling;
    /** A version to turn PHP on at, or null to make the site static. */
    phpVersion?: string | null;
}

export class ManagerClient {
    constructor(
        private readonly apiUrl: string,
        private readonly credential: ManagerCredential,
        private readonly timeoutMs = 30_000
    ) {}

    async listSites(): Promise<AutomationSite[]> {
        return parseAutomationSites(
            await requestJson(`${this.apiUrl}/v1/sites`, {
                timeoutMs: this.timeoutMs,
                headers: {
                    ...(await authorizationHeaders(this.credential)),
                    Accept: 'application/json'
                }
            })
        );
    }

    async getSite(siteRef: string): Promise<AutomationSite> {
        return parseAutomationSite(
            await requestJson(`${this.apiUrl}/v1/sites/${encodeURIComponent(siteRef)}`, {
                timeoutMs: this.timeoutMs,
                headers: {
                    ...(await authorizationHeaders(this.credential)),
                    Accept: 'application/json'
                }
            })
        );
    }

    /**
     * Opens (or re-opens, with a fresh token) the caller's database session for a site: read-only by default, or a
     * separate short-lived write session. Read requests carry no body, so they work against servers without write sessions.
     */
    async createDatabaseSession(siteRef: string, access: DatabaseAccess = 'read'): Promise<DatabaseSession> {
        const session = parseDatabaseSession(
            await requestJson(`${this.apiUrl}/v1/sites/${encodeURIComponent(siteRef)}/database-sessions`, {
                method: 'POST',
                timeoutMs: this.timeoutMs,
                headers: {
                    ...(await authorizationHeaders(this.credential)),
                    Accept: 'application/json',
                    ...(access === 'write' ? { 'Content-Type': 'application/json' } : {})
                },
                ...(access === 'write' ? { body: JSON.stringify({ access }) } : {})
            })
        );
        if (session.access !== undefined && session.access !== access) {
            throw new CliError(
                `Manager returned a ${session.access} database session where ${access} access was requested`,
                5,
                'invalid_manager_response'
            );
        }
        if (access === 'write' && session.access !== 'write') {
            throw new CliError('Manager returned a database session without write access', 5, 'invalid_manager_response');
        }
        return session;
    }

    /**
     * Starts a database export. Every call creates a temporary database user on the server, so this is never retried:
     * not here, and not by callers.
     */
    async createDatabaseExport(siteRef: string): Promise<DatabaseExportSession> {
        return parseDatabaseExportSession(
            await requestJson(`${this.apiUrl}/v1/sites/${encodeURIComponent(siteRef)}/database-export`, {
                method: 'POST',
                timeoutMs: this.timeoutMs,
                headers: { ...(await authorizationHeaders(this.credential)), Accept: 'application/json' }
            })
        );
    }

    async createAccessSession(siteRef: string, scopes: AgentAccessScope[], target: DeploymentTarget = 'production'): Promise<AccessSession> {
        const requestedScopes = [...new Set(scopes)];
        const value = await requestJson(`${this.apiUrl}/v1/sites/${encodeURIComponent(siteRef)}/access-sessions`, {
            method: 'POST',
            timeoutMs: this.timeoutMs,
            headers: {
                ...(await authorizationHeaders(this.credential)),
                'Content-Type': 'application/json',
                Accept: 'application/json'
            },
            body: JSON.stringify({ protocolVersion: PROTOCOL_VERSION, scopes: requestedScopes, ...(target === 'preview' ? { target } : {}) })
        });
        const session = parseAccessSession(value);
        if ((target === 'preview' && session.target !== 'preview') || (session.target !== undefined && session.target !== target)) {
            throw new CliError(
                'Manager did not authorize the requested deployment target; update the manager before using preview',
                5,
                'invalid_manager_response'
            );
        }
        if (session.scopes.length !== requestedScopes.length || requestedScopes.some(scope => !session.scopes.includes(scope))) {
            throw new CliError('Manager returned an access session with unexpected scopes', 5, 'invalid_manager_response');
        }
        return session;
    }

    async createDeploymentSession(siteRef: string, target: DeploymentTarget = 'production'): Promise<DeploymentSession> {
        const session = await this.createAccessSession(siteRef, ['deploy:inventory', 'deploy:hash', 'deploy:apply'], target);
        const url = session.site.deployments?.[target].url;
        return {
            protocolVersion: session.protocolVersion,
            siteId: session.site.id,
            baseUrl: session.endpoints.deploy,
            accessToken: session.accessToken,
            expiresAt: session.expiresAt,
            target,
            ...(url ? { url } : {})
        };
    }

    async promoteSite(siteId: string, expectedProductionDeploymentId: string | null, force = false): Promise<PromotionAccepted> {
        const accepted = parsePromotionAccepted(
            await requestJson(`${this.apiUrl}/v1/sites/${encodeURIComponent(siteId)}/promote`, {
                method: 'POST',
                timeoutMs: this.timeoutMs,
                headers: { ...(await authorizationHeaders(this.credential)), 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify({ expectedProductionDeploymentId, ...(force ? { force: true } : {}) })
            })
        );
        if (accepted.result.id !== siteId) throw new CliError('Manager returned a promotion for another site', 5, 'invalid_manager_response');
        return accepted;
    }

    /** Describes the deploy token making the call: its site, environments, and expiry. */
    async getDeployTokenInfo(): Promise<DeployTokenInfo> {
        return parseDeployTokenInfo(
            await requestJson(`${this.apiUrl}/v1/deploy-token`, {
                timeoutMs: this.timeoutMs,
                headers: { ...(await authorizationHeaders(this.credential)), Accept: 'application/json' }
            })
        );
    }

    async getPhpVersions(): Promise<PhpVersions> {
        return parsePhpVersions(
            await requestJson(`${this.apiUrl}/v1/php-versions`, {
                timeoutMs: this.timeoutMs,
                headers: { ...(await authorizationHeaders(this.credential)), Accept: 'application/json' }
            })
        );
    }

    async updateSite(siteId: string, changes: SiteChanges): Promise<SiteMutationAccepted> {
        if (changes.notFoundHandling === undefined && changes.phpVersion === undefined) {
            throw new CliError('No site change was given', 2, 'invalid_input');
        }
        const accepted = parseSiteMutationAccepted(
            await requestJson(`${this.apiUrl}/v1/sites/${encodeURIComponent(siteId)}`, {
                method: 'PATCH',
                timeoutMs: this.timeoutMs,
                headers: { ...(await authorizationHeaders(this.credential)), 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify({
                    ...(changes.notFoundHandling === undefined ? {} : { notFoundHandling: changes.notFoundHandling }),
                    ...(changes.phpVersion === undefined ? {} : { phpVersion: changes.phpVersion })
                })
            })
        );
        if (
            accepted.result.id !== siteId ||
            (changes.notFoundHandling !== undefined && accepted.result.notFoundHandling !== changes.notFoundHandling) ||
            (changes.phpVersion !== undefined && accepted.result.phpVersion !== changes.phpVersion)
        ) {
            throw new CliError('Manager returned an unexpected site update result', 5, 'invalid_manager_response');
        }
        return accepted;
    }

    async getReconciliation(operationId: string): Promise<ReconciliationOperation> {
        const operation = parseReconciliation(
            await requestJson(`${this.apiUrl}/reconciliations/${encodeURIComponent(operationId)}`, {
                timeoutMs: this.timeoutMs,
                headers: { ...(await authorizationHeaders(this.credential)), Accept: 'application/json' }
            })
        );
        if (operation.id !== operationId) throw new CliError('Manager returned another reconciliation operation', 5, 'invalid_manager_response');
        return operation;
    }

    async purgeSiteCache(siteId: string): Promise<void> {
        await requestJson(`${this.apiUrl}/v1/sites/${encodeURIComponent(siteId)}/cache/purge`, {
            method: 'POST',
            timeoutMs: this.timeoutMs,
            headers: {
                ...(await authorizationHeaders(this.credential)),
                Accept: 'application/json'
            }
        });
    }
}

export async function authorizationHeaders(credential: ManagerCredential): Promise<Record<string, string>> {
    await ensureFreshCredential(credential);
    if (credential.type === 'api-key') {
        return { Authorization: `Basic ${Buffer.from(`api:${credential.apiKey}`, 'utf8').toString('base64')}` };
    }
    if (credential.type === 'deploy-token') return { Authorization: basicAuthorization(credential.token) };
    rememberDeniedPermissions(credential.accessToken, credential.deniedPermissionKeys);
    return { Authorization: `Bearer ${credential.accessToken}` };
}

/** HTTP Basic for a key: user `api`, the key as the password. */
export function basicAuthorization(key: string): string {
    return `Basic ${Buffer.from(`api:${key}`, 'utf8').toString('base64')}`;
}
