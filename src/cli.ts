import { Command, CommanderError, Option } from 'commander';
import { readFileSync } from 'node:fs';

import type { HostingEnvironment } from './config.js';

import { configureUserAgent } from './api/user-agent.js';
import { exportDatabase } from './commands/database-export.js';
import { applyDatabase, execDatabase, planDatabase, queryDatabase, schemaDatabase } from './commands/database.js';
import { deploySite, DeploySiteOptions } from './commands/deploy-site.js';
import { createDeployToken, DeployTokenCreateOptions, listDeployTokens, revokeDeployToken } from './commands/deploy-tokens.js';
import { downloadSite, DownloadSiteOptions } from './commands/download-site.js';
import { deleteFile, getFile, listFiles, putFile, searchFiles } from './commands/files.js';
import { runFormCommand, runFormsGuide } from './commands/forms.js';
import { login, LoginOptions } from './commands/login.js';
import { listLogins, useLogin, whoami } from './commands/logins.js';
import { logout, LogoutOptions } from './commands/logout.js';
import { promoteSite, PromoteSiteOptions } from './commands/promote-site.js';
import { setRuntime, SetRuntimeOptions, setSiteSettings, SetSiteSettingsOptions } from './commands/site-settings.js';
import { getSite, listSites } from './commands/sites.js';
import { CliError } from './errors.js';
import { FORM_OPERATIONS } from './mcp/forms.js';
import { installHostingMcp, McpInstallAgent } from './mcp/install.js';
import { startHostingMcp } from './mcp/start.js';
import { forceJsonErrors } from './output.js';
import { permissionCapabilityLines } from './permissions.js';

const PACKAGE_VERSION = readPackageVersion();
configureUserAgent({ surface: 'cli', version: PACKAGE_VERSION });

export function createProgram(): Command {
    const program = new Command();
    program
        .name('zynohosting')
        .description('Manage and deploy ZynoHosting sites')
        .version(PACKAGE_VERSION)
        .option('--api-url <url>', 'Hosting Manager API URL')
        .option('--suite-api-url <url>', 'ZynoSuite API URL')
        .option('--auth-api-url <url>', 'ZynoAuth API URL')
        .addOption(environmentOption())
        .option('--api-key <key>', 'tenant API key (prefer ZYNOHOSTING_API_KEY)')
        .option(
            '--tenant <name|id>',
            'use this saved login (a login id, tenant id, or tenant name) for this command only (or set ZYNOHOSTING_TENANT)'
        )
        .option('--account <email|id>', 'narrow --tenant when several accounts are signed in to one tenant (or set ZYNOHOSTING_ACCOUNT)')
        .option('--json', 'emit machine-readable JSON');

    program.hook('preAction', (_program, action) => warnApiKeyInCi(action));

    program
        .command('login')
        .description('sign in through ZynoSuite (browser, or a link and code) or save a CI API key')
        .option('--api-url <url>', 'Hosting Manager API URL')
        .option('--suite-api-url <url>', 'ZynoSuite API URL')
        .option('--auth-api-url <url>', 'ZynoAuth API URL')
        .addOption(environmentOption())
        .option('--api-key <key>', 'tenant API key instead of browser login')
        .option('--login-url <url>', 'ZynoSuite SPA login page URL')
        .option('--name <description>', 'name shown on the authorization screen')
        .option('--permission <key>', 'permission to request, repeatable (see the list below)', collect, [])
        .option('--renewable', 'keep a renewable credential (system credential store by default; see --credential-store)')
        .option('--lifetime <1h|1d|7d|30d>', 'suggest how long the login lasts; the approver decides. Anything above 1h needs --renewable')
        .option(
            '--credential-store <system|file>',
            'where the renewal token lives with --renewable (default: system; env ZYNOHOSTING_CREDENTIAL_STORE)'
        )
        .option('--device', 'sign in with a link and code you open on any device, even where a browser is available')
        .option('--no-device', 'use the browser even where a link and code would be chosen')
        .option('--no-wait', 'with --device: print the link and code, save the pending sign-in, and exit; finish it with --resume')
        .option('--resume', 'continue the pending sign-in started with --no-wait')
        .option('--no-open', 'print the login URL instead of opening a browser')
        .option('--json', 'emit machine-readable JSON events on stdout')
        .addOption(
            new Option(
                '--timeout <seconds>',
                'how long to wait for approval (browser: 300; device: until the code expires; --resume: 300)'
            ).argParser(positiveInteger)
        )
        .action(async (commandOptions: LoginOptions & { timeout?: number; permission: string[]; wait?: boolean; json?: boolean }) => {
            const global = program.opts<{
                apiUrl?: string;
                suiteApiUrl?: string;
                authApiUrl?: string;
                apiKey?: string;
                environment?: HostingEnvironment;
                json?: boolean;
            }>();
            await login({
                ...((commandOptions.apiUrl ?? global.apiUrl) ? { apiUrl: commandOptions.apiUrl ?? global.apiUrl } : {}),
                ...((commandOptions.suiteApiUrl ?? global.suiteApiUrl) ? { suiteApiUrl: commandOptions.suiteApiUrl ?? global.suiteApiUrl } : {}),
                ...((commandOptions.authApiUrl ?? global.authApiUrl) ? { authApiUrl: commandOptions.authApiUrl ?? global.authApiUrl } : {}),
                ...((commandOptions.environment ?? global.environment) ? { environment: commandOptions.environment ?? global.environment } : {}),
                ...((commandOptions.apiKey ?? global.apiKey) ? { apiKey: commandOptions.apiKey ?? global.apiKey } : {}),
                ...(commandOptions.loginUrl ? { loginUrl: commandOptions.loginUrl } : {}),
                ...(commandOptions.name ? { name: commandOptions.name } : {}),
                ...(commandOptions.permission.length ? { permissionKeys: commandOptions.permission } : {}),
                ...(commandOptions.renewable ? { renewable: true } : {}),
                ...(commandOptions.lifetime ? { lifetime: commandOptions.lifetime } : {}),
                ...(commandOptions.credentialStore ? { credentialStore: commandOptions.credentialStore } : {}),
                ...(commandOptions.device === undefined ? {} : { device: commandOptions.device }),
                ...(commandOptions.wait === false ? { noWait: true } : {}),
                ...(commandOptions.resume ? { resume: true } : {}),
                ...(commandOptions.timeout === undefined ? {} : { timeoutSeconds: commandOptions.timeout }),
                ...(commandOptions.open === undefined ? {} : { open: commandOptions.open }),
                json: commandOptions.json ?? global.json ?? false,
                handleSigint: true
            });
        })
        .addHelpText(
            'after',
            [
                '',
                'Permissions (the complete list; any other key is rejected before anything is started):',
                permissionCapabilityLines()
                    .split('\n')
                    .map(line => `  ${line}`)
                    .join('\n'),
                '',
                'Every hosting permission also needs hosting.sitesRead. Request the narrowest complete set:',
                'a token cannot be widened later, so changing scope means logging out and signing in again.',
                '',
                'Where no browser can open (SSH, no display) login picks the link-and-code flow by itself.',
                'Agents that only show output when a command exits: login --device --no-wait --json, then login --resume --json.'
            ].join('\n')
        );

    program
        .command('logout')
        .description('revoke the active saved login (or the one named by --tenant) and remove its local credentials')
        .option('--all', 'log out of every login in every saved environment')
        .option('--tenant <name|id>', 'log out of this saved login instead of the active one')
        .option('--account <email|id>', 'narrow --tenant to one account')
        .option('--api-url <url>', 'Hosting Manager API URL')
        .option('--suite-api-url <url>', 'ZynoSuite API URL')
        .option('--auth-api-url <url>', 'ZynoAuth API URL')
        .addOption(environmentOption())
        .action(async (commandOptions: LogoutOptions) => {
            const context = commandContext(program, commandOptions);
            await logout({
                ...(commandOptions.all ? { all: true } : {}),
                ...(context.tenant ? { tenant: context.tenant } : {}),
                ...(context.account ? { account: context.account } : {}),
                ...(context.apiUrl ? { apiUrl: context.apiUrl } : {}),
                ...(context.suiteApiUrl ? { suiteApiUrl: context.suiteApiUrl } : {}),
                ...(context.authApiUrl ? { authApiUrl: context.authApiUrl } : {}),
                ...(context.environment ? { environment: context.environment } : {})
            });
        });

    const logins = program
        .command('logins')
        .description('list the saved logins for the selected environment, one per account and tenant')
        .option('--api-url <url>', 'Hosting Manager API URL')
        .addOption(environmentOption())
        .option('--json', 'emit JSON')
        .action(async (commandOptions: { json?: boolean; environment?: HostingEnvironment; apiUrl?: string }) => {
            await listLogins(commandContext(program, commandOptions));
        });
    logins
        .command('use')
        .description('make a saved login the default, without signing in again')
        .argument('<tenant>', 'tenant name or tenant ID, as listed by `zynohosting logins`')
        .option('--api-url <url>', 'Hosting Manager API URL')
        .addOption(environmentOption())
        .option('--json', 'emit JSON')
        .action(async (tenant: string, commandOptions: { json?: boolean; environment?: HostingEnvironment; apiUrl?: string }) => {
            await useLogin(tenant, commandContext(program, commandOptions));
        });
    program
        .command('whoami')
        .description('show which saved login commands use now (with --all, every saved login)')
        .option('--all', 'list every saved login, like `zynohosting logins`')
        .option('--api-url <url>', 'Hosting Manager API URL')
        .addOption(environmentOption())
        .option('--json', 'emit JSON')
        .action(async (commandOptions: { all?: boolean; json?: boolean; environment?: HostingEnvironment; apiUrl?: string }) => {
            await whoami({ ...commandContext(program, commandOptions), ...(commandOptions.all ? { all: true } : {}) });
        });

    const sites = program.command('sites').description('list, inspect, and configure authorized sites');
    sites
        .command('list')
        .description('list authorized hosting sites')
        .option('--json', 'emit JSON')
        .action(async (commandOptions: { json?: boolean }) => {
            await listSites(commandContext(program, commandOptions));
        });
    sites
        .command('get')
        .description('show one authorized hosting site')
        .argument('<site>', 'site ID or hostname')
        .option('--json', 'emit JSON')
        .action(async (siteRef: string, commandOptions: { json?: boolean }) => {
            await getSite(siteRef, commandContext(program, commandOptions));
        });

    sites
        .command('set')
        .description('change a site setting (currently how missing pages are handled)')
        .argument('<site>', 'site ID or hostname')
        .option('--not-found <mode>', 'missing-page handling: 404-page or single-page-application (static sites only)')
        .addOption(environmentOption())
        .option('-y, --yes', 'apply without prompting after displaying the change')
        .option('--dry-run', 'show the change without applying it')
        .option('--json', 'emit newline-delimited JSON output')
        .addOption(new Option('--timeout <seconds>', 'update and reconciliation timeout').argParser(positiveInteger).default(300))
        .action(async (siteRef: string, commandOptions: SetSiteSettingsOptions & { timeout: number }) => {
            await setSiteSettings(siteRef, { ...commandContext(program, commandOptions), ...commandOptions, timeoutSeconds: commandOptions.timeout });
        });

    sites
        .command('runtime')
        .description('turn PHP on (php or php@8.3) or off (static) for a site')
        .argument('<site>', 'site ID or hostname')
        .argument('<runtime>', 'static, php (the default version), or php@<version>')
        .addOption(environmentOption())
        .option('-y, --yes', 'apply without prompting after displaying the change')
        .option('--dry-run', 'show the change without applying it')
        .option('--json', 'emit newline-delimited JSON output')
        .addOption(new Option('--timeout <seconds>', 'update and reconciliation timeout').argParser(positiveInteger).default(300))
        .action(async (siteRef: string, runtime: string, commandOptions: SetRuntimeOptions & { timeout: number }) => {
            await setRuntime(siteRef, runtime, {
                ...commandContext(program, commandOptions),
                ...commandOptions,
                timeoutSeconds: commandOptions.timeout
            });
        });

    const deployTokens = program
        .command('deploy-tokens')
        .description('create, list, and revoke deploy tokens: keys for CI that can deploy one site and do nothing else');
    deployTokens
        .command('create')
        .description('request a deploy token for one site, approve it in ZynoSuite, and save it where CI can read it')
        .argument('[site]', 'site ID or hostname')
        .option('--production', 'allow deploying to production')
        .option('--preview', 'allow deploying to preview')
        .option('--both', 'allow production and preview (needed to promote)')
        .option('--permission <key>', 'also grant this permission key, such as hosting.sitesRead (repeatable)', collect, [])
        .option('--lifetime <30d|90d|180d|365d>', 'suggest how long the token lasts; the approver decides (default 90d)')
        .option('--github <owner/repo>', 'save it as a GitHub Actions secret with `gh`')
        .option('--github-environment <name>', 'with --github: save it as an environment secret')
        .option('--gitlab <group/project>', 'save it as a masked GitLab CI/CD variable with `glab`')
        .option('--file <path>', 'save it to a new file (mode 0600); an existing file is never overwritten')
        .option('--name <name>', 'secret or variable name with --github or --gitlab (default ZYNOHOSTING_DEPLOY_TOKEN)')
        .option('--no-wait', 'with the approval page only: print the link and code, save the request, and exit; finish it with --resume')
        .option('--resume', 'continue the request saved with --no-wait')
        .option('--no-open', 'print the approval link instead of opening a browser')
        .addOption(environmentOption())
        .option('--json', 'emit machine-readable JSON events on stdout')
        .addOption(new Option('--timeout <seconds>', 'how long to wait for approval (default: until the code expires)').argParser(positiveInteger))
        .addHelpText(
            'after',
            [
                '',
                'With --github, --gitlab, or --file the token goes straight to that place and is never printed.',
                'With none of them, you copy it once from the approval page.',
                'Environments are required: --production, --preview, or --both.'
            ].join('\n')
        )
        .action(async (siteRef: string | undefined, commandOptions: DeployTokenCreateOptions & { wait?: boolean; timeout?: number }) => {
            const context = commandContext(program, commandOptions);
            const { wait, timeout, ...rest } = commandOptions;
            await createDeployToken(siteRef, {
                ...rest,
                ...context,
                ...(wait === false ? { noWait: true } : {}),
                ...(timeout === undefined ? {} : { timeoutSeconds: timeout }),
                handleSigint: true
            });
        });
    deployTokens
        .command('list')
        .description('list deploy tokens, for one site or for all of them (needs a login, not an API key)')
        .argument('[site]', 'site ID or hostname')
        .addOption(environmentOption())
        .option('--json', 'emit JSON')
        .action(async (siteRef: string | undefined, commandOptions: { json?: boolean; environment?: HostingEnvironment }) => {
            await listDeployTokens(siteRef, commandContext(program, commandOptions));
        });
    deployTokens
        .command('revoke')
        .description('revoke a deploy token by id (needs a login, not an API key), or the one in ZYNOHOSTING_DEPLOY_TOKEN with --self')
        .argument('[keyId]', 'key id from `deploy-tokens list`')
        .option('--self', 'revoke the deploy token in ZYNOHOSTING_DEPLOY_TOKEN (the only form that token may run)')
        .addOption(environmentOption())
        .option('--json', 'emit JSON')
        .action(async (keyId: string | undefined, commandOptions: { self?: boolean; json?: boolean; environment?: HostingEnvironment }) => {
            await revokeDeployToken(keyId, { ...commandContext(program, commandOptions), ...(commandOptions.self ? { self: true } : {}) });
        });

    const database = program.command('db').description('inspect, query, and change rows in a hosted site\u2019s database');
    database
        .command('schema')
        .description('list a site\u2019s tables, or describe one table')
        .argument('<site>', 'site ID or hostname')
        .argument('[table]', 'table to describe; omit to list all tables')
        .option('--json', 'emit JSON')
        .addOption(new Option('--timeout <seconds>', 'request timeout').argParser(positiveInteger).default(60))
        .action(async (siteRef: string, tableName: string | undefined, commandOptions: { json?: boolean; timeout: number }) => {
            await schemaDatabase(siteRef, tableName, { ...commandContext(program, commandOptions), timeoutSeconds: commandOptions.timeout });
        });
    database
        .command('query')
        .description('run one read-only SQL statement (SELECT, WITH, SHOW, DESCRIBE, EXPLAIN, TABLE, VALUES)')
        .argument('<site>', 'site ID or hostname')
        .argument('<sql>', 'the SQL statement')
        .addOption(new Option('--max-rows <count>', 'most rows to return (1-1000)').argParser(positiveInteger))
        .addOption(new Option('--timeout <seconds>', 'time the query may run (0.1-30)').argParser(positiveNumber))
        .option('--json', 'emit JSON')
        .action(async (siteRef: string, sql: string, commandOptions: { maxRows?: number; timeout?: number; json?: boolean }) => {
            await queryDatabase(siteRef, sql, {
                ...commandContext(program, commandOptions),
                ...(commandOptions.maxRows !== undefined ? { maxRows: commandOptions.maxRows } : {}),
                ...(commandOptions.timeout !== undefined ? { queryTimeoutSeconds: commandOptions.timeout } : {})
            });
        });

    database
        .command('export')
        .description('download a gzip-compressed SQL dump of a site\u2019s database')
        .argument('<site>', 'site ID or hostname')
        .option('--output <path>', 'file to write (default: ./<site>-<UTC timestamp>.sql.gz)')
        .option('--force', 'replace the file if it exists')
        .option('--json', 'emit JSON')
        .action(async (siteRef: string, commandOptions: { output?: string; force?: boolean; json?: boolean }) => {
            await exportDatabase(siteRef, {
                ...commandContext(program, commandOptions),
                ...(commandOptions.output !== undefined ? { output: commandOptions.output } : {}),
                ...(commandOptions.force ? { force: true } : {})
            });
        });

    const writeOptions = {
        sql: () => new Option('--sql <statement>', 'one INSERT, UPDATE, DELETE, or REPLACE statement'),
        file: () => new Option('--file <path>', 'read the statement from a file (- for standard input)'),
        maxRows: () => new Option('--max-rows <count>', 'refuse if more rows match (1-10000; default 1000)').argParser(positiveInteger),
        timeout: () => new Option('--timeout <seconds>', 'time the statement may run (0.1-15; default 5)').argParser(positiveNumber),
        allowCascades: () => new Option('--allow-cascades', 'plan even though the database has cascading foreign keys or triggers')
    };
    type WriteCommandOptions = {
        sql?: string;
        file?: string;
        maxRows?: number;
        timeout?: number;
        allowCascades?: boolean;
        planToken?: string;
        yes?: boolean;
        json?: boolean;
    };
    const writeContext = (commandOptions: WriteCommandOptions) => ({
        ...commandContext(program, commandOptions),
        ...(commandOptions.sql !== undefined ? { sql: commandOptions.sql } : {}),
        ...(commandOptions.file !== undefined ? { file: commandOptions.file } : {}),
        ...(commandOptions.maxRows !== undefined ? { maxRows: commandOptions.maxRows } : {}),
        ...(commandOptions.timeout !== undefined ? { queryTimeoutSeconds: commandOptions.timeout } : {}),
        ...(commandOptions.allowCascades ? { allowCascades: true } : {})
    });
    database
        .command('plan')
        .description('dry-run one INSERT, UPDATE, DELETE, or REPLACE: show the row counts and get a plan token (nothing is changed)')
        .argument('<site>', 'site ID or hostname')
        .addOption(writeOptions.sql())
        .addOption(writeOptions.file())
        .addOption(writeOptions.maxRows())
        .addOption(writeOptions.timeout())
        .addOption(writeOptions.allowCascades())
        .option('--json', 'emit JSON')
        .action(async (siteRef: string, commandOptions: WriteCommandOptions) => {
            await planDatabase(siteRef, writeContext(commandOptions));
        });
    database
        .command('apply')
        .description('run and commit a statement that `db plan` planned, using its single-use plan token')
        .argument('<site>', 'site ID or hostname')
        .addOption(writeOptions.sql())
        .addOption(writeOptions.file())
        .addOption(new Option('--plan-token <token>', 'token printed by `db plan` for this exact statement'))
        .addOption(writeOptions.timeout())
        .option('--json', 'emit JSON')
        .action(async (siteRef: string, commandOptions: WriteCommandOptions) => {
            await applyDatabase(siteRef, {
                ...writeContext(commandOptions),
                ...(commandOptions.planToken !== undefined ? { planToken: commandOptions.planToken } : {})
            });
        });
    database
        .command('exec')
        .description('plan one INSERT, UPDATE, DELETE, or REPLACE, show it, confirm, and apply it')
        .argument('<site>', 'site ID or hostname')
        .addOption(writeOptions.sql())
        .addOption(writeOptions.file())
        .addOption(writeOptions.maxRows())
        .addOption(writeOptions.timeout())
        .addOption(writeOptions.allowCascades())
        .option('-y, --yes', 'apply without prompting after displaying the plan')
        .option('--json', 'emit JSON (requires --yes)')
        .action(async (siteRef: string, commandOptions: WriteCommandOptions) => {
            await execDatabase(siteRef, { ...writeContext(commandOptions), ...(commandOptions.yes ? { yes: true } : {}) });
        });

    const files = program.command('files').description('list, search, download, upload, and delete individual files');
    files
        .command('list')
        .description('list files in a hosted site directory')
        .argument('<site>', 'site ID or hostname')
        .argument('[path]', 'remote directory path', '')
        .option('-r, --recursive', 'list the complete subtree')
        .option('--json', 'emit JSON')
        .addOption(new Option('--timeout <seconds>', 'request timeout').argParser(positiveInteger).default(600))
        .action(async (siteRef: string, path: string, commandOptions: { recursive?: boolean; json?: boolean; timeout: number }) => {
            await listFiles(siteRef, path, {
                ...commandContext(program, commandOptions),
                recursive: commandOptions.recursive ?? false,
                timeoutSeconds: commandOptions.timeout
            });
        });
    files
        .command('search')
        .description('search file contents in a hosted site (regular expression by default)')
        .argument('<site>', 'site ID or hostname')
        .argument('<pattern>', 'regular expression, or literal text with --fixed-strings')
        .argument('[path]', 'remote directory or file to search', '')
        .option('-F, --fixed-strings', 'treat the pattern as literal text')
        .option('-i, --ignore-case', 'match case-insensitively')
        .option('-g, --glob <glob>', 'only search matching paths; prefix with ! to exclude (repeatable)', collect, [])
        .option('--no-default-excludes', 'also search cache, vendor, log, archive and minified files')
        .option('--include-sensitive', 'also search wp-config.php, .env files, keys and similar')
        .option('-l, --files-with-matches', 'print only the paths of files that match')
        .option('-c, --count', 'print the number of matching lines per file')
        .addOption(new Option('-C, --context <lines>', 'lines of context around each match (0-5)').argParser(nonNegativeInteger))
        .addOption(new Option('--max <count>', 'maximum matching lines, or files with -l/-c (1-1000)').argParser(positiveInteger))
        .option('--json', 'emit JSON')
        .addOption(new Option('--timeout <seconds>', 'request timeout').argParser(positiveInteger).default(600))
        .action(
            async (
                siteRef: string,
                pattern: string,
                path: string,
                commandOptions: {
                    fixedStrings?: boolean;
                    ignoreCase?: boolean;
                    glob: string[];
                    defaultExcludes: boolean;
                    includeSensitive?: boolean;
                    filesWithMatches?: boolean;
                    count?: boolean;
                    context?: number;
                    max?: number;
                    json?: boolean;
                    timeout: number;
                }
            ) => {
                await searchFiles(siteRef, pattern, path, {
                    ...commandContext(program, commandOptions),
                    fixedStrings: commandOptions.fixedStrings ?? false,
                    ignoreCase: commandOptions.ignoreCase ?? false,
                    glob: commandOptions.glob,
                    defaultExcludes: commandOptions.defaultExcludes,
                    includeSensitive: commandOptions.includeSensitive ?? false,
                    filesWithMatches: commandOptions.filesWithMatches ?? false,
                    count: commandOptions.count ?? false,
                    ...(commandOptions.context !== undefined ? { context: commandOptions.context } : {}),
                    ...(commandOptions.max !== undefined ? { max: commandOptions.max } : {}),
                    timeoutSeconds: commandOptions.timeout
                });
            }
        );
    files
        .command('get')
        .description('download one hosted file')
        .argument('<site>', 'site ID or hostname')
        .argument('<remote-path>', 'remote file path')
        .option('-o, --output <path>', 'local destination, or - for stdout')
        .option('-f, --force', 'replace an existing local destination')
        .option('--json', 'emit JSON')
        .addOption(new Option('--timeout <seconds>', 'request timeout').argParser(positiveInteger).default(600))
        .action(
            async (siteRef: string, remotePath: string, commandOptions: { output?: string; force?: boolean; json?: boolean; timeout: number }) => {
                await getFile(siteRef, remotePath, {
                    ...commandContext(program, commandOptions),
                    ...(commandOptions.output ? { output: commandOptions.output } : {}),
                    force: commandOptions.force ?? false,
                    timeoutSeconds: commandOptions.timeout
                });
            }
        );
    files
        .command('put')
        .description('create or replace one hosted file')
        .argument('<site>', 'site ID or hostname')
        .argument('<local-path>', 'local source file')
        .argument('<remote-path>', 'remote destination path')
        .option('--etag <etag>', 'replace only if the current ETag matches')
        .option('--create', 'fail if the remote path already exists')
        .option('--json', 'emit JSON')
        .addOption(new Option('--timeout <seconds>', 'request timeout').argParser(positiveInteger).default(600))
        .action(
            async (
                siteRef: string,
                localPath: string,
                remotePath: string,
                commandOptions: { etag?: string; create?: boolean; json?: boolean; timeout: number }
            ) => {
                await putFile(siteRef, localPath, remotePath, {
                    ...commandContext(program, commandOptions),
                    ...(commandOptions.etag ? { etag: commandOptions.etag } : {}),
                    create: commandOptions.create ?? false,
                    timeoutSeconds: commandOptions.timeout
                });
            }
        );
    files
        .command('rm')
        .alias('delete')
        .description('delete one hosted file')
        .argument('<site>', 'site ID or hostname')
        .argument('<remote-path>', 'remote file path')
        .option('--etag <etag>', 'delete only if the current ETag matches')
        .option('-y, --yes', 'delete without prompting')
        .option('--json', 'emit JSON')
        .addOption(new Option('--timeout <seconds>', 'request timeout').argParser(positiveInteger).default(600))
        .action(async (siteRef: string, remotePath: string, commandOptions: { etag?: string; yes?: boolean; json?: boolean; timeout: number }) => {
            await deleteFile(siteRef, remotePath, {
                ...commandContext(program, commandOptions),
                ...(commandOptions.etag ? { etag: commandOptions.etag } : {}),
                yes: commandOptions.yes ?? false,
                timeoutSeconds: commandOptions.timeout
            });
        });

    program
        .command('deploy')
        .alias('deploy-site')
        .description('plan and synchronize a local directory to production or preview')
        .argument('[site]', 'site ID or hostname (optional with a deploy token, which knows its site)')
        .argument('[directory]', 'local directory (default: the current directory)')
        .addOption(environmentOption())
        .option('-y, --yes', 'apply without prompting after displaying the plan')
        .option('--dry-run', 'display the exact plan without applying it')
        .option('--preview', 'deploy to the isolated preview slot')
        .option('--json', 'emit newline-delimited JSON output')
        .option('--allow-empty', 'allow an empty local sync scope to delete remote content')
        .option('--ignore <pattern>', 'add a gitignore-style exclusion', collect, [])
        .option('--ignore-file <path>', 'use an alternate ignore file instead of .zynohostingignore')
        .addOption(new Option('--timeout <seconds>', 'inventory/hash request timeout').argParser(positiveInteger).default(600))
        .addOption(new Option('--hash-concurrency <count>', 'number of local files hashed concurrently').argParser(positiveInteger).default(8))
        .action(
            async (
                siteRef: string | undefined,
                directory: string | undefined,
                commandOptions: DeploySiteOptions & { timeout: number },
                command: Command
            ) => {
                // Only a deploy token knows its site. Without one the site is required, exactly as before it became optional.
                if (siteRef === undefined && !process.env.ZYNOHOSTING_DEPLOY_TOKEN?.trim()) command.error("missing required argument 'site'");
                await deploySite(siteRef, directory, {
                    ...commandOptions,
                    ...commandContext(program, commandOptions),
                    timeoutSeconds: commandOptions.timeout
                });
            }
        );

    program
        .command('promote')
        .description('publish the current preview deployment to production')
        .argument('<site>', 'site ID or hostname')
        .option('--force', 'allow promotion when production has wp-config.php and preview does not')
        .addOption(environmentOption())
        .option('-y, --yes', 'promote without prompting after displaying the plan')
        .option('--dry-run', 'show the promotion target without changing production')
        .option('--json', 'emit newline-delimited JSON output')
        .addOption(new Option('--timeout <seconds>', 'promotion and reconciliation timeout').argParser(positiveInteger).default(900))
        .action(async (siteRef: string, commandOptions: PromoteSiteOptions & { timeout: number }) => {
            await promoteSite(siteRef, { ...commandContext(program, commandOptions), ...commandOptions, timeoutSeconds: commandOptions.timeout });
        });

    program
        .command('download')
        .description('download a complete hosted-site snapshot')
        .argument('<site>', 'site ID or hostname')
        .argument('[directory]', 'new or empty local destination', '.')
        .option('--sensitive', 'include protected configuration and user-generated content')
        .option('-y, --yes', 'download without prompting')
        .option('--json', 'emit JSON')
        .addOption(new Option('--timeout <seconds>', 'request timeout').argParser(positiveInteger).default(600))
        .action(async (siteRef: string, directory: string, commandOptions: DownloadSiteOptions & { timeout: number }) => {
            await downloadSite(siteRef, directory, {
                ...commandContext(program, commandOptions),
                sensitive: commandOptions.sensitive ?? false,
                yes: commandOptions.yes ?? false,
                timeoutSeconds: commandOptions.timeout
            });
        });

    const mcp = program
        .command('mcp')
        .description('run the local ZynoHosting and ZynoForms MCP server')
        .option('--root <path>', 'restrict local-file MCP tools to this root (repeatable)', collect, [])
        .argument('[roots...]', 'additional local roots, equivalent to repeating --root')
        .action(async (positionalRoots: string[], commandOptions: { root: string[] }) => {
            // This process is an MCP server, not the CLI, even though it was
            // reached through the CLI binary. `npx ... mcp` is the documented
            // invocation, so without this every npm-installed MCP server would
            // identify itself as a CLI to the API.
            configureUserAgent({ surface: 'mcp', version: PACKAGE_VERSION });
            const context = commandContext(program, {});
            await startHostingMcp({
                roots: [...commandOptions.root, ...positionalRoots],
                version: PACKAGE_VERSION,
                ...(context.apiUrl ? { apiUrl: context.apiUrl } : {}),
                ...(context.suiteApiUrl ? { suiteApiUrl: context.suiteApiUrl } : {}),
                ...(context.authApiUrl ? { authApiUrl: context.authApiUrl } : {}),
                ...(context.apiKey ? { apiKey: context.apiKey } : {}),
                ...(context.environment ? { environment: context.environment } : {})
            });
        });

    mcp.command('install')
        .description('configure the local ZynoHosting MCP for one agent in this project')
        .option('--project <path>', 'project root to configure', '.')
        .option('--agent <agent>', 'target agent: codex or claude')
        .action(async (commandOptions: { project: string; agent?: McpInstallAgent }) => {
            const installed = await installHostingMcp({
                project: commandOptions.project,
                ...(commandOptions.agent ? { agent: commandOptions.agent } : {})
            });
            for (const path of installed.configured) process.stdout.write(`Configured ${path}\n`);
            for (const path of installed.alreadyConfigured) process.stdout.write(`Already configured ${path}\n`);
            process.stdout.write(`Restart ${installAgentName(installed.agent)} before using the ZynoHosting MCP tools.\n`);
        });

    const forms = jsonParseErrors(
        program
            .command('forms')
            .description('discover, create, inspect, edit, and connect ZynoForms (JSON in, JSON out)')
            .hook('preAction', () => forceJsonErrors())
    );
    const formsDocs = 'https://cli.zyno.host/cli/forms';
    for (const operation of FORM_OPERATIONS) {
        const command = jsonParseErrors(forms.command(operation.command).description(operation.title));
        // `list` takes no arguments but still accepts `--input '{}'`, as its MCP tool accepts an empty object.
        command.option('--input <json|@file|->', 'JSON object of arguments, @file to read a file, or - for stdin');
        command
            .addOption(environmentOption())
            .addHelpText('after', `\n${operation.description}\n\nMirrors the MCP tool ${operation.tool}. Output is always JSON.\nSee ${formsDocs}\n`)
            .action(async (commandOptions: { input?: string; environment?: HostingEnvironment }) => {
                const { json: _json, ...context } = commandContext(program, commandOptions);
                await runFormCommand(operation.command, {
                    ...context,
                    ...(commandOptions.input === undefined ? {} : { input: commandOptions.input })
                });
            });
    }
    forms
        .command('guide')
        .description('print the ZynoForms embedding guide (no authentication needed)')
        .addHelpText('after', `\nMirrors the MCP resource zynoforms://guides/embedding. Output is always JSON.\nSee ${formsDocs}\n`)
        .action(() => runFormsGuide());

    return program;
}

const API_KEY_IN_CI_EXEMPT = new Set(['login', 'logout', 'logins', 'use', 'mcp', 'install', 'guide']);

/** CI should hold a deploy token, which can deploy one site and nothing else, not a tenant API key. */
function warnApiKeyInCi(action: Command): void {
    const env = process.env;
    if (!env.ZYNOHOSTING_API_KEY || env.ZYNOHOSTING_DEPLOY_TOKEN || !['true', '1'].includes((env.CI ?? '').toLowerCase())) return;
    let command: Command | null = action;
    while (command) {
        if (API_KEY_IN_CI_EXEMPT.has(command.name()) || command.name() === 'forms') return;
        command = command.parent;
    }
    const message =
        'A tenant API key is being used in CI. A leaked API key can reach the whole tenant. Use a deploy token instead (zynohosting deploy-tokens create <site> --production --github owner/repo).';
    // Always stderr, like errors, so a command whose stdout is one JSON document stays parseable.
    if (action.optsWithGlobals<{ json?: boolean }>().json)
        process.stderr.write(`${JSON.stringify({ type: 'warning', code: 'api_key_in_ci', message })}\n`);
    else process.stderr.write(`Warning: ${message}\n`);
}

function installAgentName(agent: McpInstallAgent): string {
    return agent === 'claude' ? 'Claude Code' : 'Codex';
}

/**
 * Forms commands promise JSON errors, but commander rejects bad options before any action hook runs and
 * prints plain text. Route those parse errors through the JSON error path as invalid input instead.
 */
function jsonParseErrors(command: Command): Command {
    return command.configureOutput({ outputError: () => {} }).exitOverride((error: CommanderError) => {
        // Help and version output exit normally; let commander finish them.
        if (error.code === 'commander.helpDisplayed' || error.code === 'commander.help' || error.code === 'commander.version') return;
        forceJsonErrors();
        throw new CliError(error.message.replace(/^error: /, ''), 2, 'invalid_input');
    });
}

function commandContext(
    program: Command,
    commandOptions: {
        apiUrl?: string;
        suiteApiUrl?: string;
        authApiUrl?: string;
        apiKey?: string;
        environment?: HostingEnvironment;
        tenant?: string;
        account?: string;
        json?: boolean;
    }
): {
    apiUrl?: string;
    suiteApiUrl?: string;
    authApiUrl?: string;
    apiKey?: string;
    environment?: HostingEnvironment;
    tenant?: string;
    account?: string;
    json: boolean;
} {
    const global = program.opts<{
        apiUrl?: string;
        suiteApiUrl?: string;
        authApiUrl?: string;
        apiKey?: string;
        environment?: HostingEnvironment;
        tenant?: string;
        account?: string;
        json?: boolean;
    }>();
    return {
        ...((commandOptions.apiUrl ?? global.apiUrl) ? { apiUrl: commandOptions.apiUrl ?? global.apiUrl } : {}),
        ...((commandOptions.suiteApiUrl ?? global.suiteApiUrl) ? { suiteApiUrl: commandOptions.suiteApiUrl ?? global.suiteApiUrl } : {}),
        ...((commandOptions.authApiUrl ?? global.authApiUrl) ? { authApiUrl: commandOptions.authApiUrl ?? global.authApiUrl } : {}),
        ...((commandOptions.apiKey ?? global.apiKey) ? { apiKey: commandOptions.apiKey ?? global.apiKey } : {}),
        ...((commandOptions.environment ?? global.environment) ? { environment: commandOptions.environment ?? global.environment } : {}),
        ...((commandOptions.tenant ?? global.tenant) ? { tenant: commandOptions.tenant ?? global.tenant } : {}),
        ...((commandOptions.account ?? global.account) ? { account: commandOptions.account ?? global.account } : {}),
        json: commandOptions.json ?? global.json ?? false
    };
}

function environmentOption(): Option {
    return new Option('--environment <name>', 'Hosting environment').choices(['production', 'alpha', 'dev']);
}

function readPackageVersion(): string {
    const value = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value) || typeof (value as Record<string, unknown>).version !== 'string') {
        throw new Error('Package version is missing from package.json');
    }
    return (value as Record<string, string>).version!;
}

function collect(value: string, previous: string[]): string[] {
    return [...previous, value];
}

function nonNegativeInteger(value: string): number {
    const result = Number(value);
    if (!Number.isSafeInteger(result) || result < 0) throw new Error(`Expected a non-negative integer, received ${value}`);
    return result;
}

function positiveNumber(value: string): number {
    const result = Number(value);
    if (!Number.isFinite(result) || result <= 0) throw new Error(`Expected a positive number, received ${value}`);
    return result;
}

function positiveInteger(value: string): number {
    const result = Number(value);
    if (!Number.isSafeInteger(result) || result <= 0) throw new Error(`Expected a positive integer, received ${value}`);
    return result;
}
