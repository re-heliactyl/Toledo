 import path from 'path';
 import { fileURLToPath } from 'url';
 import { extendZodWithOpenApi, OpenAPIRegistry, OpenApiGeneratorV31, type RouteConfig } from '@asteasolutions/zod-to-openapi';
 import { z, type ZodTypeAny } from 'zod';
 import { schemas } from './validate.ts';
 import loadConfig from './config.ts';

 const currentDir = path.dirname(fileURLToPath(import.meta.url));
 
 // Extend Zod with OpenAPI features
 extendZodWithOpenApi(z);
 
 export const registry = new OpenAPIRegistry();
 
 // Register Security Schemes
 registry.registerComponent('securitySchemes', 'sessionAuth', {
   type: 'apiKey',
   in: 'cookie',
   name: 'connect.sid',
   description: 'Session cookie authentication'
 });
 
 registry.registerComponent('securitySchemes', 'apiKeyAuth', {
   type: 'apiKey',
   in: 'header',
   name: 'Authorization',
   description: 'API Bearer Token authentication for API v5'
 });
 
 // Register Component Schemas
 for (const [name, schema] of Object.entries(schemas as Record<string, ZodTypeAny>)) {
   try {
     registry.register(name, schema);
   } catch {
     // Ignore already registered or non-object schemas
   }
 }
 
 export type HttpMethod = 'get' | 'post' | 'put' | 'patch' | 'delete';
 export type SecuritySchemeType = 'sessionAuth' | 'apiKeyAuth';
 
 export type RouteParams = NonNullable<RouteConfig['request']>['params'];
 export type RouteQuery = NonNullable<RouteConfig['request']>['query'];
 export type RequestContentType = 'application/json' | 'application/x-www-form-urlencoded' | 'multipart/form-data' | 'text/plain';
 
 export interface AdditionalResponseDefinition {
   description: string;
   schema?: z.ZodType;
   contentType?: 'application/json' | 'text/plain' | 'text/html' | 'application/octet-stream' | 'text/event-stream';
 }

 export interface EndpointDefinition {
   method: HttpMethod;
   path: string;
   tag: string;
   summary: string;
   params?: RouteParams;
   query?: RouteQuery;
   body?: ZodTypeAny;
   bodyContentType?: RequestContentType | RequestContentType[];
   bodyRequired?: boolean;
   successStatus?: 200 | 201 | 204 | 302;
   successSchema?: z.ZodType;
   successContentType?: 'application/json' | 'text/plain' | 'text/html' | 'application/octet-stream' | 'text/event-stream';
   additionalResponses?: Record<number, AdditionalResponseDefinition>;
   security?: SecuritySchemeType;
 }

 const fileUploadBodySchema = z.object({
   files: z.any().describe('Uploaded file(s) (up to 20 files, 100 MB max)').optional(),
   file: z.any().describe('Single uploaded file field alias').optional(),
   path: z.string().optional().describe('Target directory fallback when query directory is omitted'),
   directory: z.string().optional().describe('Target directory fallback when query directory is omitted'),
 });

 const fileWriteRawBodySchema = z.string().describe('Raw UTF-8 file contents (or JSON payload stringified as body)');

 function buildPathParamsSchema(epPath: string, paramsSchema: RouteParams): RouteParams | undefined {
   if (!paramsSchema || typeof (paramsSchema as { shape?: unknown }).shape !== 'object') {
     return paramsSchema;
   }
   const placeholders = Array.from(epPath.matchAll(/\{([^}]+)\}/g)).map((m) => m[1]);
   if (placeholders.length === 0) {
     return undefined;
   }
   const rawShape = (paramsSchema as z.ZodObject<z.ZodRawShape>).shape;
   const projectedShape: Record<string, z.ZodRawShape[string]> = {};
   for (const key of placeholders) {
     const fieldSchema = rawShape[key];
     if (fieldSchema) {
       projectedShape[key] =
         fieldSchema instanceof z.ZodOptional ? fieldSchema.unwrap() : fieldSchema;
     } else {
       projectedShape[key] = z.string().min(1);
     }
   }
   return z.object(projectedShape);
 }
 
 type RequestConfig = NonNullable<RouteConfig['request']>;
 
 // Endpoints Registry Map
 const endpoints: EndpointDefinition[] = [
   // --- Authentication & 2FA ---
   { method: 'post', path: '/auth/login', tag: 'Auth', summary: 'Authenticate user with credentials', body: schemas.authLogin },
   { method: 'post', path: '/auth/register', tag: 'Auth', summary: 'Register a new user account', body: schemas.authRegister },
   { method: 'get', path: '/auth/verify-email', tag: 'Auth', summary: 'Render the email confirmation page', query: schemas.magicTokenQuery, successContentType: 'text/html' },
   { method: 'post', path: '/auth/verify-email', tag: 'Auth', summary: 'Confirm an email address with the emailed token and the account password', body: schemas.authVerifyEmail },
   { method: 'post', path: '/auth/reset-password-request', tag: 'Auth', summary: 'Request password reset token', body: schemas.authResetRequest },
   { method: 'post', path: '/auth/reset-password', tag: 'Auth', summary: 'Reset password with token', body: schemas.authResetPassword },
   { method: 'post', path: '/auth/magic-link', tag: 'Auth', summary: 'Send a magic login link via email', body: schemas.authResetRequest },
   { method: 'get', path: '/auth/magic-login', tag: 'Auth', summary: 'Render magic link sign-in confirmation page', query: schemas.magicTokenQuery, successContentType: 'text/html' },
   { method: 'post', path: '/auth/magic-login', tag: 'Auth', summary: 'Confirm magic link sign-in and redirect to the dashboard', body: schemas.magicLoginConsent, bodyContentType: ['application/json', 'application/x-www-form-urlencoded'], successStatus: 302 },
  { method: 'get', path: '/auth/desktop/start', tag: 'Auth', summary: 'Start browser-mediated desktop authentication flow', query: schemas.desktopAuthStartQuery, successStatus: 302 },
  { method: 'get', path: '/auth/desktop/passkey', tag: 'Auth', summary: 'Render WebAuthn passkey prompt for desktop authentication', successContentType: 'text/html' },
  { method: 'get', path: '/auth/desktop/complete', tag: 'Auth', summary: 'Render explicit desktop authentication consent page', successContentType: 'text/html' },
  { method: 'post', path: '/auth/desktop/complete', tag: 'Auth', summary: 'Confirm desktop authentication consent and redirect to local callback', body: schemas.desktopAuthConsent, bodyContentType: ['application/json', 'application/x-www-form-urlencoded'], successStatus: 302 },
  { method: 'get', path: '/auth/desktop/error', tag: 'Auth', summary: 'Forward desktop authentication error to local callback', query: schemas.desktopAuthErrorQuery, successStatus: 302 },
  { method: 'post', path: '/api/v5/auth/desktop/exchange', tag: 'Auth', summary: 'Exchange desktop one-time code for an authenticated session', body: schemas.desktopAuthExchange, bodyRequired: true },
   { method: 'post', path: '/api/user/logout', tag: 'Auth', summary: 'Logout and terminate active session', security: 'sessionAuth' },
   { method: 'delete', path: '/api/user/account', tag: 'Auth', summary: 'Delete user account', security: 'sessionAuth' },
   { method: 'get', path: '/api/2fa/status', tag: '2FA', summary: 'Get current 2FA status', security: 'sessionAuth' },
   { method: 'post', path: '/api/2fa/setup', tag: '2FA', summary: 'Initiate TOTP 2FA setup with QR code', body: schemas.stepUpBody, security: 'sessionAuth' },
   { method: 'post', path: '/api/2fa/verify', tag: '2FA', summary: 'Verify TOTP code during setup', body: schemas.twoFactorVerify, security: 'sessionAuth' },
   { method: 'post', path: '/api/2fa/disable', tag: '2FA', summary: 'Disable 2FA authentication', body: schemas.twoFactorDisable, security: 'sessionAuth' },
   { method: 'post', path: '/api/2fa/backup-codes', tag: '2FA', summary: 'Generate backup codes', body: schemas.stepUpBody, security: 'sessionAuth' },
   { method: 'post', path: '/auth/2fa/verify', tag: '2FA', summary: 'Verify 2FA token during login flow', body: schemas.auth2FALoginVerify },
   { method: 'get', path: '/api/passkey/status', tag: 'Passkeys', summary: 'Get passkeys status', security: 'sessionAuth' },
   { method: 'get', path: '/auth/passkey/options', tag: 'Passkeys', summary: 'Get WebAuthn passkey challenge options' },
   { method: 'post', path: '/api/passkey/register', tag: 'Passkeys', summary: 'Complete passkey registration', body: schemas.passkeyRegister, security: 'sessionAuth' },
   { method: 'post', path: '/auth/passkey/verify', tag: 'Passkeys', summary: 'Verify WebAuthn passkey login', body: schemas.passkeyAuthVerify },
   { method: 'delete', path: '/api/passkey/{id}', tag: 'Passkeys', summary: 'Delete registered passkey', params: schemas.stringIdParam, body: schemas.stepUpBody, security: 'sessionAuth' },
   { method: 'post', path: '/api/password/init', tag: 'Auth', summary: 'Initialize SFTP/panel password when unset', security: 'sessionAuth' },
   { method: 'post', path: '/api/password/regen', tag: 'Auth', summary: 'Regenerate SFTP/panel password', body: schemas.stepUpBody, security: 'sessionAuth' },
   { method: 'post', path: '/regen', tag: 'Auth', summary: 'Regenerate SFTP/panel password and redirect', body: schemas.stepUpBody, security: 'sessionAuth', successStatus: 302 },
 
   // --- Servers ---
   { method: 'get', path: '/api/v5/servers', tag: 'Servers', summary: 'List user servers', security: 'sessionAuth' },
   { method: 'post', path: '/api/v5/servers', tag: 'Servers', summary: 'Create a new game server', body: schemas.serverCreate, security: 'sessionAuth' },
   { method: 'get', path: '/api/v5/server/{id}', tag: 'Servers', summary: 'Get server details', params: schemas.serverIdParam, security: 'sessionAuth' },
   { method: 'get', path: '/api/v5/eggs', tag: 'Servers', summary: 'List available server software eggs', security: 'sessionAuth' },
   { method: 'get', path: '/api/v5/locations', tag: 'Servers', summary: 'List available deployment locations', security: 'sessionAuth' },
   { method: 'get', path: '/api/v5/nodes', tag: 'Servers', summary: 'List available deployment nodes', security: 'sessionAuth' },
   { method: 'get', path: '/api/v5/resources', tag: 'Servers', summary: 'Get current user resource balance and usage', security: 'sessionAuth' },
   { method: 'post', path: '/api/server/{id}/power', tag: 'Servers', summary: 'Send power action signal to server', params: schemas.serverIdParam, body: schemas.serverPower, security: 'sessionAuth' },
   { method: 'post', path: '/api/server/{id}/command', tag: 'Servers', summary: 'Send command to server console', params: schemas.serverIdParam, body: schemas.serverCommand, security: 'sessionAuth' },
   { method: 'post', path: '/api/server/{id}/rename', tag: 'Servers', summary: 'Rename server', params: schemas.serverIdParam, body: schemas.serverRename, security: 'sessionAuth' },
   { method: 'patch', path: '/api/server/{id}/docker-image', tag: 'Servers', summary: 'Select a Cargo-approved Docker image', params: schemas.serverIdParam, body: schemas.dockerImageUpdate, security: 'sessionAuth' },
   { method: 'patch', path: '/api/server/{id}/startup-command', tag: 'Servers', summary: 'Update or reset custom server startup command override', params: schemas.serverIdParam, body: schemas.startupCommandUpdate, security: 'sessionAuth' },
   { method: 'post', path: '/api/server/{id}/reinstall', tag: 'Servers', summary: 'Reinstall server via Skyport', params: schemas.serverIdParam, security: 'sessionAuth' },
   { method: 'get', path: '/api/server/{id}/transfer', tag: 'Servers', summary: 'Get server transfer status (owner only)', params: schemas.serverIdParam, security: 'sessionAuth' },
   { method: 'post', path: '/api/server/{id}/transfer', tag: 'Servers', summary: 'Initiate server transfer to another node (owner only)', params: schemas.serverIdParam, body: schemas.userServerTransfer, security: 'sessionAuth' },
   { method: 'post', path: '/api/server/{id}/transfer/cancel', tag: 'Servers', summary: 'Cancel active server transfer (owner only)', params: schemas.serverIdParam, security: 'sessionAuth' },
   { method: 'patch', path: '/api/v5/servers/{idOrIdentifier}', tag: 'Servers', summary: 'Modify allocated server resources', params: schemas.serverIdParam, body: schemas.serverModify, security: 'sessionAuth' },
   { method: 'delete', path: '/api/v5/servers/{idOrIdentifier}', tag: 'Servers', summary: 'Delete game server', params: schemas.serverIdParam, security: 'sessionAuth' },
   { method: 'get', path: '/api/v5/server/{id}/minecraft-status', tag: 'Servers', summary: 'Check live Minecraft server status', params: schemas.serverIdParam, security: 'sessionAuth' },
   { method: 'get', path: '/api/server/{id}/logs', tag: 'Servers', summary: 'Get server activity logs', params: schemas.serverIdParam, query: schemas.serverLogsQuery, security: 'sessionAuth' },
   { method: 'get', path: '/api/server/{id}/websocket', tag: 'Servers', summary: 'Get console relay WebSocket URL and ticket (send the token back in the relay auth event; it is not a daemon token)', params: schemas.serverIdParam, security: 'sessionAuth' },
   { method: 'get', path: '/api/server/{id}/variables', tag: 'Servers', summary: 'List Cargo environment variables and startup metadata', params: schemas.serverIdParam, security: 'sessionAuth' },
   { method: 'put', path: '/api/server/{id}/variables', tag: 'Servers', summary: 'Update an editable Cargo variable', params: schemas.serverIdParam, body: schemas.serverVariable, security: 'sessionAuth' },
   { method: 'put', path: '/api/server/{serverId}/startup', tag: 'Servers', summary: 'Update server startup environment variables', params: schemas.serverIdParam, body: schemas.serverStartup, security: 'sessionAuth' },
   { method: 'get', path: '/api/server/{id}/users', tag: 'Subusers', summary: 'List server subusers', params: schemas.serverIdParam, security: 'sessionAuth' },
   { method: 'post', path: '/api/server/{id}/users', tag: 'Subusers', summary: 'Add subuser to server', params: schemas.serverIdParam, body: schemas.subuserCreate, security: 'sessionAuth' },
   { method: 'patch', path: '/api/server/{id}/users/{userId}', tag: 'Subusers', summary: 'Update subuser permissions', params: schemas.subuserIdParam, body: schemas.subuserUpdate, security: 'sessionAuth' },
   { method: 'delete', path: '/api/server/{id}/users/{userId}', tag: 'Subusers', summary: 'Remove subuser from server', params: schemas.subuserIdParam, security: 'sessionAuth' },
   { method: 'get', path: '/api/server/{id}/renewal/status', tag: 'Renewals', summary: 'Get server renewal countdown status', params: schemas.serverIdParam, security: 'sessionAuth' },
   { method: 'post', path: '/api/server/{id}/renewal/renew', tag: 'Renewals', summary: 'Renew server for another period', params: schemas.serverIdParam, additionalResponses: { 409: { description: 'Server is being updated or deleted; retry the renewal' } }, security: 'sessionAuth' },
 
   // --- Server Files ---
   { method: 'get', path: '/api/server/{id}/files/list', tag: 'Files', summary: 'List files in remote server directory', params: schemas.serverIdParam, query: schemas.directoryQuery, security: 'sessionAuth' },
   { method: 'get', path: '/api/server/{id}/files/folder-size', tag: 'Files', summary: 'Compute recursive folder size', params: schemas.serverIdParam, query: schemas.directoryQuery, security: 'sessionAuth' },
   { method: 'get', path: '/api/server/{id}/files/contents', tag: 'Files', summary: 'Get file content from server', params: schemas.serverIdParam, query: schemas.filePathQuery, successContentType: 'text/plain', security: 'sessionAuth' },
   { method: 'post', path: '/api/server/{id}/files/write', tag: 'Files', summary: 'Write or save content to remote file', params: schemas.serverIdParam, query: schemas.filePathQuery, body: fileWriteRawBodySchema, bodyContentType: 'text/plain', successStatus: 204, security: 'sessionAuth' },
   { method: 'post', path: '/api/server/{id}/files/create-file', tag: 'Files', summary: 'Create an empty file on remote server', params: schemas.serverIdParam, body: schemas.fileCreateFile, successStatus: 204, security: 'sessionAuth' },
   { method: 'post', path: '/api/server/{id}/files/delete', tag: 'Files', summary: 'Delete files on remote server', params: schemas.serverIdParam, body: schemas.fileDelete, successStatus: 204, security: 'sessionAuth' },
   { method: 'post', path: '/api/server/{id}/files/compress', tag: 'Files', summary: 'Compress files into a ZIP archive', params: schemas.serverIdParam, body: schemas.fileCompress, successStatus: 204, security: 'sessionAuth' },
   { method: 'post', path: '/api/server/{id}/files/decompress', tag: 'Files', summary: 'Extract archive file on remote server', params: schemas.serverIdParam, body: schemas.fileDecompress, successStatus: 204, security: 'sessionAuth' },
   { method: 'post', path: '/api/server/{id}/files/create-folder', tag: 'Files', summary: 'Create folder on remote server', params: schemas.serverIdParam, body: schemas.fileCreateFolder, successStatus: 204, security: 'sessionAuth' },
   { method: 'put', path: '/api/server/{id}/files/rename', tag: 'Files', summary: 'Rename or move file on remote server', params: schemas.serverIdParam, body: schemas.fileRename, successStatus: 204, security: 'sessionAuth' },
   { method: 'post', path: '/api/server/{id}/files/move', tag: 'Files', summary: 'Move files or directories to a destination directory', params: schemas.serverIdParam, body: schemas.fileMove, successStatus: 204, security: 'sessionAuth' },
   { method: 'patch', path: '/api/server/{id}/files/permissions', tag: 'Files', summary: 'Change octal file permissions', params: schemas.serverIdParam, body: schemas.filePermissions, successStatus: 204, security: 'sessionAuth' },
   { method: 'post', path: '/api/server/{id}/files/copy', tag: 'Files', summary: 'Copy file on remote server', params: schemas.serverIdParam, body: schemas.filesCopy, successStatus: 204, security: 'sessionAuth' },
   { method: 'get', path: '/api/server/{id}/files/download', tag: 'Files', summary: 'Get authenticated download proxy URL for file', params: schemas.serverIdParam, query: schemas.filePathQuery, security: 'sessionAuth' },
   { method: 'get', path: '/api/server/{id}/files/download/raw', tag: 'Files', summary: 'Stream file contents as download attachment', params: schemas.serverIdParam, query: schemas.filePathQuery, successContentType: 'application/octet-stream', security: 'sessionAuth' },
   { method: 'get', path: '/api/server/{id}/files/upload', tag: 'Files', summary: 'Get direct file upload endpoint URL', params: schemas.serverIdParam, security: 'sessionAuth' },
   { method: 'post', path: '/api/server/{id}/files/upload', tag: 'Files', summary: 'Upload files via multipart/form-data to Skyport (query directory takes precedence over multipart path/directory)', params: schemas.serverIdParam, query: schemas.directoryQuery, body: fileUploadBodySchema, bodyContentType: 'multipart/form-data', security: 'sessionAuth' },
   { method: 'post', path: '/api/server/{id}/sftp/credentials', tag: 'Files', summary: 'Get SFTP credentials for the desktop app (404 when [desktop_app] is disabled; never rotates an existing password)', params: schemas.serverIdParam, body: schemas.emptyPayload, security: 'sessionAuth' },
 
   // --- Network, Allocations & Firewall ---
   { method: 'get', path: '/api/server/{id}/allocations', tag: 'Network', summary: 'Get assigned server allocations', params: schemas.serverIdParam, security: 'sessionAuth' },
   { method: 'post', path: '/api/server/{id}/allocations', tag: 'Network', summary: 'Add allocation to server', params: schemas.serverIdParam, security: 'sessionAuth' },
   { method: 'delete', path: '/api/server/{id}/allocations/{allocationId}', tag: 'Network', summary: 'Remove allocation from server', params: schemas.allocationIdParam, security: 'sessionAuth' },
   { method: 'post', path: '/api/server/{id}/allocations/{allocationId}/set-primary', tag: 'Network', summary: 'Set primary allocation', params: schemas.allocationIdParam, security: 'sessionAuth' },
   { method: 'post', path: '/api/server/{id}/allocations/{allocationId}/alias', tag: 'Network', summary: 'Update allocation alias notes (admin-only in Skyport)', params: schemas.allocationIdParam, body: schemas.allocationAlias, security: 'sessionAuth' },
   { method: 'get', path: '/api/server/{id}/firewall', tag: 'Firewall', summary: 'List server firewall rules', params: schemas.serverIdParam, security: 'sessionAuth' },
   { method: 'post', path: '/api/server/{id}/firewall', tag: 'Firewall', summary: 'Create a server firewall rule', params: schemas.serverIdParam, body: schemas.firewallRuleCreate, security: 'sessionAuth' },
   { method: 'delete', path: '/api/server/{id}/firewall/{ruleId}', tag: 'Firewall', summary: 'Delete a server firewall rule', params: schemas.firewallRuleIdParam, security: 'sessionAuth' },
   { method: 'get', path: '/api/v5/subdomains/domains', tag: 'Subdomains', summary: 'List allowed parent domains for subdomains', security: 'sessionAuth' },
   { method: 'get', path: '/api/v5/server/{id}/subdomains', tag: 'Subdomains', summary: 'List subdomains for server', params: schemas.serverIdParam, security: 'sessionAuth' },
   { method: 'post', path: '/api/v5/server/{id}/subdomains', tag: 'Subdomains', summary: 'Create custom DNS subdomain for server', params: schemas.serverIdParam, body: schemas.subdomainCreate, security: 'sessionAuth' },
   { method: 'delete', path: '/api/v5/server/{id}/subdomains/{subdomainId}', tag: 'Subdomains', summary: 'Delete custom DNS subdomain', params: schemas.subdomainIdParam, security: 'sessionAuth' },

   // --- Databases (Skyport Native) ---
   { method: 'get', path: '/api/server/{id}/databases', tag: 'Databases', summary: 'List server databases', params: schemas.serverIdParam, security: 'sessionAuth' },
   { method: 'get', path: '/api/server/{id}/databases/hosts', tag: 'Databases', summary: 'List eligible database hosts for server', params: schemas.serverIdParam, security: 'sessionAuth' },
   { method: 'post', path: '/api/server/{id}/databases', tag: 'Databases', summary: 'Create a new server database', params: schemas.serverIdParam, body: schemas.databaseCreate, security: 'sessionAuth' },
   { method: 'post', path: '/api/server/{id}/databases/{databaseId}/rotate-password', tag: 'Databases', summary: 'Rotate server database password', params: schemas.databaseIdParam, security: 'sessionAuth' },
   { method: 'delete', path: '/api/server/{id}/databases/{databaseId}', tag: 'Databases', summary: 'Delete a server database', params: schemas.databaseIdParam, security: 'sessionAuth' },
 
   // --- Backups ---
   { method: 'get', path: '/api/server/{id}/backups', tag: 'Backups', summary: 'List server backups', params: schemas.serverIdParam, security: 'sessionAuth' },
   { method: 'post', path: '/api/server/{id}/backups', tag: 'Backups', summary: 'Create a new backup', params: schemas.serverIdParam, body: schemas.backupCreate, bodyRequired: false, successStatus: 201, security: 'sessionAuth' },
   { method: 'get', path: '/api/server/{id}/backups/{backupId}/download', tag: 'Backups', summary: 'Get backup download proxy URL', params: schemas.backupDownloadParam, security: 'sessionAuth' },
   { method: 'get', path: '/api/server/{id}/backups/{backupId}/download/stream', tag: 'Backups', summary: 'Stream backup gzip archive', params: schemas.backupDownloadParam, successContentType: 'application/octet-stream', security: 'sessionAuth' },
   { method: 'post', path: '/api/server/{id}/backups/{backupId}/restore', tag: 'Backups', summary: 'Restore a completed backup onto the server', params: schemas.backupDownloadParam, security: 'sessionAuth' },
   { method: 'delete', path: '/api/server/{id}/backups/{backupId}', tag: 'Backups', summary: 'Delete backup archive', params: schemas.backupDownloadParam, security: 'sessionAuth' },

   // --- Admin Skyport Depot & Cargo ---
   { method: 'get', path: '/api/admin/depot', tag: 'Admin', summary: 'List Skyport Depot Cargo catalog', security: 'sessionAuth' },
   { method: 'post', path: '/api/admin/depot/{id}/install', tag: 'Admin', summary: 'Install a Cargo template from Skyport Depot', params: schemas.stringIdParam, security: 'sessionAuth' },
   { method: 'get', path: '/api/cargo', tag: 'Admin', summary: 'List Skyport Cargo templates from Panel', security: 'sessionAuth' },
   { method: 'post', path: '/api/servers/{id}/suspend', tag: 'Admin', summary: 'Suspend a server', params: schemas.stringIdParam, body: schemas.serverSuspend, security: 'sessionAuth' },
   { method: 'post', path: '/api/servers/{id}/unsuspend', tag: 'Admin', summary: 'Unsuspend a server', params: schemas.stringIdParam, security: 'sessionAuth' },
   { method: 'get', path: '/api/servers/{id}/transfer', tag: 'Admin', summary: 'Get server transfer status', params: schemas.serverIdParam, security: 'sessionAuth' },
   { method: 'post', path: '/api/servers/{id}/transfer', tag: 'Admin', summary: 'Start a server transfer', params: schemas.serverIdParam, body: schemas.serverTransfer, security: 'sessionAuth' },
   { method: 'post', path: '/api/servers/{id}/transfer/cancel', tag: 'Admin', summary: 'Cancel an active server transfer', params: schemas.serverIdParam, security: 'sessionAuth' },
   { method: 'get', path: '/api/v5/skyport/health', tag: 'API v5', summary: 'Check Skyport Panel v1 health and protocol version' },
 
   // --- Plugins ---
   { method: 'get', path: '/api/plugins/platforms', tag: 'Plugins', summary: 'List supported plugin platforms (Spigot, Modrinth, Hangar)', security: 'sessionAuth' },
   { method: 'get', path: '/api/plugins/categories', tag: 'Plugins', summary: 'List plugin categories', query: schemas.pluginPlatformQuery, security: 'sessionAuth' },
   { method: 'get', path: '/api/plugins/list', tag: 'Plugins', summary: 'List popular plugins', query: schemas.pluginSearchQuery, security: 'sessionAuth' },
   { method: 'get', path: '/api/plugins/search', tag: 'Plugins', summary: 'Search plugins with filters', query: schemas.pluginSearchQuery, security: 'sessionAuth' },
   { method: 'get', path: '/api/plugins/details/{pluginId}', tag: 'Plugins', summary: 'Get plugin details and versions', params: schemas.pluginIdParam, query: schemas.pluginPlatformQuery, security: 'sessionAuth' },
   { method: 'get', path: '/api/plugins/installed/{serverId}', tag: 'Plugins', summary: 'List tracked installed plugins on server', params: schemas.serverIdParam, security: 'sessionAuth' },
   { method: 'get', path: '/api/plugins/scan/{serverId}', tag: 'Plugins', summary: 'Scan remote plugins directory on server', params: schemas.serverIdParam, security: 'sessionAuth' },
   { method: 'post', path: '/api/plugins/install/{serverId}', tag: 'Plugins', summary: 'Install plugin on server', params: schemas.serverIdParam, body: schemas.pluginInstall, security: 'sessionAuth' },
   { method: 'delete', path: '/api/plugins/untrack/{serverId}', tag: 'Plugins', summary: 'Untrack plugin from server', params: schemas.serverIdParam, body: schemas.pluginUntrack, security: 'sessionAuth' },
 
   // --- Admin Billing & Discounts ---
   { method: 'get', path: '/api/admin/billing/overview', tag: 'Admin Billing', summary: 'Revenue overview: last payment, active customers, total received, active discounts', security: 'sessionAuth' },
   { method: 'get', path: '/api/admin/billing/invoices', tag: 'Admin Billing', summary: 'List invoices across all customers (paginated, searchable)', query: schemas.adminInvoicesQuery, security: 'sessionAuth' },
   { method: 'get', path: '/api/admin/billing/invoices/{transactionId}/download', tag: 'Admin Billing', summary: 'Download any customer invoice as PDF', params: schemas.transactionIdParam, security: 'sessionAuth' },
   { method: 'get', path: '/api/admin/billing/subscribers', tag: 'Admin Billing', summary: 'List customers with an active subscription pack', security: 'sessionAuth' },
   { method: 'get', path: '/api/admin/billing/discounts', tag: 'Admin Billing', summary: 'List all discounts and promo codes with usage', security: 'sessionAuth' },
   { method: 'post', path: '/api/admin/billing/discounts', tag: 'Admin Billing', summary: 'Create a discount (promo code or automatic promotion)', body: schemas.discountCreate, successStatus: 201, security: 'sessionAuth' },
   { method: 'patch', path: '/api/admin/billing/discounts/{id}', tag: 'Admin Billing', summary: 'Update, enable or disable a discount', params: schemas.discountIdParam, body: schemas.discountUpdate, security: 'sessionAuth' },
   { method: 'delete', path: '/api/admin/billing/discounts/{id}', tag: 'Admin Billing', summary: 'Delete a discount', params: schemas.discountIdParam, security: 'sessionAuth' },
   { method: 'get', path: '/api/v5/advent-calendar', tag: 'Advent Calendar', summary: 'Get the advent calendar boxes and opened rewards for the current user, plus the latest public winners', security: 'sessionAuth' },
   { method: 'post', path: '/api/v5/advent-calendar/open', tag: 'Advent Calendar', summary: "Open today's advent calendar box and receive a random reward", body: schemas.adventOpen, bodyRequired: true, security: 'sessionAuth' },
   { method: 'get', path: '/api/admin/advent-calendar', tag: 'Admin Advent Calendar', summary: 'Advent calendar rewards, weights, webhook and opening statistics', security: 'sessionAuth' },
   { method: 'put', path: '/api/admin/advent-calendar', tag: 'Admin Advent Calendar', summary: 'Update advent calendar rewards, weights and the dedicated Discord webhook', body: schemas.adventConfigUpdate, bodyRequired: true, security: 'sessionAuth' },
   { method: 'post', path: '/api/admin/advent-calendar/webhook-test', tag: 'Admin Advent Calendar', summary: 'Send a test message to the advent calendar Discord webhook', body: schemas.adventWebhookTest, security: 'sessionAuth' },
   { method: 'get', path: '/api/v5/promotions', tag: 'Promotions', summary: 'List public promotions and discounted bundle prices for the current visitor' },
   { method: 'post', path: '/api/v5/discounts/quote', tag: 'Promotions', summary: 'Validate a promo code and preview discounted prices', body: schemas.discountQuote, security: 'sessionAuth' },
   { method: 'post', path: '/api/v5/discounts/list', tag: 'API v5', summary: 'List discounts and promo codes with usage', body: schemas.apiV5DiscountList, security: 'apiKeyAuth' },
   { method: 'post', path: '/api/v5/finance/overview', tag: 'API v5', summary: 'Revenue overview with active discounts', security: 'apiKeyAuth' },

   // --- Store & Billing ---
   { method: 'get', path: '/api/store/config', tag: 'Store', summary: 'Get store resource pricing, limits, and configuration', security: 'sessionAuth' },
   { method: 'get', path: '/api/store/resources', tag: 'Store', summary: 'Get current user resources and costs', security: 'sessionAuth' },
   { method: 'post', path: '/api/store/buy', tag: 'Store', summary: 'Purchase extra server resources with coins', body: schemas.storeBuy, security: 'sessionAuth' },
   { method: 'post', path: '/api/coins/transfer', tag: 'Store', summary: 'Transfer coins to another user', body: schemas.coinTransfer, security: 'sessionAuth' },
   { method: 'get', path: '/api/boosts/types', tag: 'Boosts', summary: 'List available server boost types and durations', security: 'sessionAuth' },
   { method: 'get', path: '/api/boosts/active', tag: 'Boosts', summary: 'List active server boosts for current user', security: 'sessionAuth' },
   { method: 'get', path: '/api/boosts/scheduled', tag: 'Boosts', summary: 'List scheduled server boosts for current user', security: 'sessionAuth' },
   { method: 'post', path: '/api/boosts/apply', tag: 'Boosts', summary: 'Apply an immediate boost to a server', body: schemas.boostApply, security: 'sessionAuth' },
   { method: 'post', path: '/api/boosts/schedule', tag: 'Boosts', summary: 'Schedule a boost for a server at a future time', body: schemas.boostSchedule, security: 'sessionAuth' },
   { method: 'post', path: '/api/boosts/extend', tag: 'Boosts', summary: 'Extend an active server boost', body: schemas.boostExtend, security: 'sessionAuth' },
   { method: 'post', path: '/api/boosts/cancel', tag: 'Boosts', summary: 'Cancel an active server boost', body: schemas.boostCancel, security: 'sessionAuth' },
   { method: 'post', path: '/api/boosts/cancel-scheduled', tag: 'Boosts', summary: 'Cancel a scheduled server boost', body: schemas.boostCancelScheduled, security: 'sessionAuth' },
   { method: 'get', path: '/api/daily-rewards/status', tag: 'Daily Rewards', summary: 'Get current daily reward streak and claim eligibility', security: 'sessionAuth' },
   { method: 'post', path: '/api/daily-rewards/claim', tag: 'Daily Rewards', summary: 'Claim daily coin reward', security: 'sessionAuth' },
   { method: 'post', path: '/api/daily-rewards/protection', tag: 'Daily Rewards', summary: 'Purchase daily streak protection', body: schemas.dailyProtection, security: 'sessionAuth' },
   { method: 'get', path: '/api/daily-rewards/leaderboard', tag: 'Daily Rewards', summary: 'Get daily reward streak leaderboard', query: schemas.dailyLeaderboardQuery, security: 'sessionAuth' },
   { method: 'get', path: '/api/staking/summary', tag: 'Staking', summary: 'Get user staking summary and totals', security: 'sessionAuth' },
   { method: 'get', path: '/api/staking/plans', tag: 'Staking', summary: 'List available coin staking plans', security: 'sessionAuth' },
   { method: 'get', path: '/api/staking/stakes', tag: 'Staking', summary: 'List active and past stakes for current user', security: 'sessionAuth' },
   { method: 'post', path: '/api/staking/stakes', tag: 'Staking', summary: 'Create a new coin stake', body: schemas.stakingCreate, security: 'sessionAuth' },
   { method: 'post', path: '/api/staking/stakes/{stakeId}/claim', tag: 'Staking', summary: 'Claim a matured or active stake', params: schemas.stakeIdParam, security: 'sessionAuth' },
   { method: 'get', path: '/api/admin/staking/config', tag: 'Staking', summary: 'Get Saving/Staking enabled status and active stakes summary', security: 'sessionAuth' },
   { method: 'post', path: '/api/admin/staking/config', tag: 'Staking', summary: 'Enable or disable Saving/Staking (disabling refunds all active stakes without penalty)', body: schemas.stakingConfigUpdate, bodyRequired: true, security: 'sessionAuth' },
   { method: 'get', path: '/api/bundles/status', tag: 'Billing', summary: 'Get bundle prices, active subscription packs, and perks', security: 'sessionAuth' },
   { method: 'get', path: '/api/bundles/portal', tag: 'Billing', summary: 'Create a Stripe Customer Portal session for managing bundle subscriptions', security: 'sessionAuth' },
   { method: 'get', path: '/api/bundles/verify-checkout', tag: 'Billing', summary: 'Verify a completed Stripe Checkout session for a bundle subscription', query: schemas.checkoutSessionQuery, security: 'sessionAuth' },
   { method: 'post', path: '/api/bundles/create-checkout', tag: 'Billing', summary: 'Create Stripe checkout session for bundle or VIP pack', body: schemas.bundleCheckout, security: 'sessionAuth' },
   { method: 'get', path: '/api/v5/billing/info', tag: 'Billing', summary: 'Get billing balances, coin packages, and Stripe configuration', security: 'sessionAuth' },
   { method: 'post', path: '/api/v5/billing/checkout', tag: 'Billing', summary: 'Create a Stripe Checkout session to top up wallet credit', body: schemas.billingCheckout, security: 'sessionAuth' },
   { method: 'get', path: '/api/v5/billing/verify-checkout', tag: 'Billing', summary: 'Verify a completed Stripe Checkout session for wallet credit', query: schemas.checkoutSessionQuery, security: 'sessionAuth' },
   { method: 'post', path: '/api/v5/billing/purchase-coins', tag: 'Billing', summary: 'Buy a coin package with wallet credit (optional promo code)', body: schemas.purchaseCoins, security: 'sessionAuth' },
   { method: 'post', path: '/api/v5/billing/transfer-coins', tag: 'Billing', summary: 'Transfer coins to another user via billing API', body: schemas.coinTransfer, security: 'sessionAuth' },
   { method: 'get', path: '/api/v5/billing/leaderboard', tag: 'Billing', summary: 'Get top coin balance leaderboard and current user rank', security: 'sessionAuth' },
   { method: 'get', path: '/api/v5/billing/transactions', tag: 'Billing', summary: 'Get billing payment history', security: 'sessionAuth' },
   { method: 'get', path: '/api/v5/billing/invoices', tag: 'Billing', summary: 'List generated PDF invoices', security: 'sessionAuth' },
   { method: 'get', path: '/api/v5/billing/invoices/{transactionId}/download', tag: 'Billing', summary: 'Download invoice PDF', params: schemas.transactionIdParam, security: 'sessionAuth' },
 
   // --- Notifications & Sessions ---
   { method: 'get', path: '/api/v5/notifications', tag: 'Notifications', summary: 'Get user notifications with pagination', query: schemas.pagination, security: 'sessionAuth' },
   { method: 'post', path: '/api/v5/notifications/{id}/read', tag: 'Notifications', summary: 'Mark single notification as read', params: schemas.stringIdParam, security: 'sessionAuth' },
   { method: 'post', path: '/api/v5/notifications/read-all', tag: 'Notifications', summary: 'Mark all notifications as read', security: 'sessionAuth' },
   { method: 'delete', path: '/api/v5/notifications/{id}', tag: 'Notifications', summary: 'Delete notification', params: schemas.stringIdParam, security: 'sessionAuth' },
   { method: 'get', path: '/api/v5/pwa/manifest.webmanifest', tag: 'PWA', summary: 'Web app manifest for the installable dashboard' },
   { method: 'get', path: '/api/v5/pwa/icon', tag: 'PWA', summary: 'Redirect to the home screen icon' },
   { method: 'get', path: '/api/v5/push/config', tag: 'Push', summary: 'Web push availability and VAPID public key', security: 'sessionAuth' },
   { method: 'get', path: '/api/v5/push/subscriptions/current', tag: 'Push', summary: 'Preferences of this device push subscription', query: schemas.pushEndpointQuery, security: 'sessionAuth' },
   { method: 'post', path: '/api/v5/push/subscriptions', tag: 'Push', summary: 'Register this device for push notifications', body: schemas.pushSubscriptionCreate, security: 'sessionAuth' },
   { method: 'patch', path: '/api/v5/push/subscriptions', tag: 'Push', summary: 'Update the push categories of this device', body: schemas.pushSubscriptionUpdate, security: 'sessionAuth' },
   { method: 'delete', path: '/api/v5/push/subscriptions', tag: 'Push', summary: 'Unregister this device from push notifications', body: schemas.pushEndpointBody, security: 'sessionAuth' },
   { method: 'post', path: '/api/v5/push/test', tag: 'Push', summary: 'Send a test notification to this device', body: schemas.pushEndpointBody, security: 'sessionAuth' },
   { method: 'get', path: '/api/user/sessions', tag: 'Sessions', summary: 'List active user sessions with IP and location', security: 'sessionAuth' },
   { method: 'delete', path: '/api/user/sessions/{sid}', tag: 'Sessions', summary: 'Revoke and disconnect session by SID', params: schemas.sessionIdParam, security: 'sessionAuth' },
   { method: 'post', path: '/api/user/sessions/revoke-others', tag: 'Sessions', summary: 'Disconnect all other sessions', security: 'sessionAuth' },
 
   // --- Support Tickets ---
   { method: 'get', path: '/api/admin/tickets/config', tag: 'Support', summary: 'Get support tickets enabled status and ticket counts', security: 'sessionAuth', successSchema: schemas.ticketsConfigResponse },
   { method: 'patch', path: '/api/admin/tickets/config', tag: 'Support', summary: 'Enable or disable the support tickets system', body: schemas.ticketsConfigUpdate, bodyRequired: true, security: 'sessionAuth', successSchema: schemas.ticketsConfigUpdateResponse },
   { method: 'get', path: '/api/tickets', tag: 'Support', summary: 'List tickets for current user', query: schemas.ticketListQuery, security: 'sessionAuth' },
   { method: 'post', path: '/api/tickets', tag: 'Support', summary: 'Create new support ticket', body: schemas.ticketCreate, security: 'sessionAuth' },
   { method: 'get', path: '/api/tickets/{id}', tag: 'Support', summary: 'Get ticket thread and messages', params: schemas.stringIdParam, security: 'sessionAuth' },
   { method: 'post', path: '/api/tickets/{id}/messages', tag: 'Support', summary: 'Reply to support ticket', params: schemas.stringIdParam, body: schemas.ticketMessage, security: 'sessionAuth' },
   { method: 'patch', path: '/api/tickets/{id}/status', tag: 'Support', summary: 'Update support ticket status (open or closed)', params: schemas.stringIdParam, body: schemas.ticketStatus, security: 'sessionAuth' },
   { method: 'post', path: '/api/tickets/{id}/archive', tag: 'Support', summary: 'Archive support ticket', params: schemas.stringIdParam, security: 'sessionAuth' },
 
   // --- External API v5 (Desktop App & Remote Clients) ---
   { method: 'post', path: '/api/v5/user/info', tag: 'API v5', summary: 'Get user profile by ID, username or email', body: schemas.apiV5UserInfo, security: 'apiKeyAuth' },
   { method: 'post', path: '/api/v5/user/coins', tag: 'API v5', summary: 'Add, remove or set coins for user', body: schemas.apiV5UserCoins, security: 'apiKeyAuth' },
   { method: 'post', path: '/api/v5/user/resources', tag: 'API v5', summary: 'Add, remove or set resources for user', body: schemas.apiV5UserResources, security: 'apiKeyAuth' },
   { method: 'post', path: '/api/v5/user/ban', tag: 'API v5', summary: 'Ban user account', body: schemas.apiV5UserBan, security: 'apiKeyAuth' },
   { method: 'post', path: '/api/v5/user/unban', tag: 'API v5', summary: 'Unban user account', body: schemas.apiV5UserUnban, security: 'apiKeyAuth' },
   { method: 'post', path: '/api/v5/server/list', tag: 'API v5', summary: 'List servers owned by user', body: schemas.apiV5ServerList, security: 'apiKeyAuth' },
   { method: 'post', path: '/api/v5/server/info', tag: 'API v5', summary: 'Get detailed server status and resources', body: schemas.apiV5ServerInfo, security: 'apiKeyAuth' },
   { method: 'post', path: '/api/v5/server/control', tag: 'API v5', summary: 'Send power command to server', body: schemas.apiV5ServerControl, security: 'apiKeyAuth' },
   { method: 'post', path: '/api/v5/server/allocation/add', tag: 'API v5', summary: 'Allocate additional IP/port to server', body: schemas.apiV5ServerInfo, security: 'apiKeyAuth' },
   { method: 'post', path: '/api/v5/server/delete', tag: 'API v5', summary: 'Delete server through API', body: schemas.apiV5ServerInfo, security: 'apiKeyAuth' },
   { method: 'get', path: '/api/v5/state', tag: 'API v5', summary: 'Get Toledo platform state and health', successSchema: schemas.apiV5StateResponse },
   { method: 'get', path: '/api/v5/init', tag: 'API v5', summary: 'Get initial dashboard bootstrap payload for authenticated user', security: 'sessionAuth' },

   // --- AFK for client apps ---
   { method: 'get', path: '/api/afk/config', tag: 'AFK', summary: 'Get AFK coin reward configuration', security: 'sessionAuth' },
   { method: 'get', path: '/api/v5/afk/app', tag: 'AFK', summary: 'App AFK eligibility and connection details. Eligible clients open the /ws/app/afk WebSocket (session cookie auth, Upgraded Pack or God Pack) and send {"type":"ping"} every heartbeatIntervalSeconds', security: 'sessionAuth' },

   // --- Admin Updater ---
   { method: 'get', path: '/api/admin/updater/config', tag: 'Admin Updater', summary: 'Get updater configuration (webhook secret masked)', security: 'sessionAuth' },
   { method: 'post', path: '/api/admin/updater/config', tag: 'Admin Updater', summary: 'Update updater configuration', body: schemas.updaterConfig, security: 'sessionAuth' },
   { method: 'get', path: '/api/admin/updater/status', tag: 'Admin Updater', summary: 'Get updater status, environment pre-checks, and active run snapshot', security: 'sessionAuth' },
   { method: 'post', path: '/api/admin/updater/check', tag: 'Admin Updater', summary: 'Check for available updates without applying them', security: 'sessionAuth' },
   { method: 'post', path: '/api/admin/updater/apply', tag: 'Admin Updater', summary: 'Start the 6-step update pipeline', security: 'sessionAuth' },
   { method: 'post', path: '/api/admin/updater/trigger', tag: 'Admin Updater', summary: 'Start the update pipeline (alias for /apply)', security: 'sessionAuth' },
   { method: 'get', path: '/api/admin/updater/stream', tag: 'Admin Updater', summary: 'Subscribe to real-time SSE updater step and log events', successContentType: 'text/event-stream', security: 'sessionAuth' },
   { method: 'get', path: '/api/admin/updater/backups', tag: 'Admin Updater', summary: 'List stored updater backup directories', security: 'sessionAuth' },
   { method: 'post', path: '/api/admin/updater/backups/{id}/rollback', tag: 'Admin Updater', summary: 'Roll back application files to a specific backup', params: schemas.updaterBackupIdParam, security: 'sessionAuth' },
   { method: 'delete', path: '/api/admin/updater/backups/{id}', tag: 'Admin Updater', summary: 'Delete a specific backup directory', params: schemas.updaterBackupIdParam, security: 'sessionAuth' },
   { method: 'get', path: '/api/admin/updater/history', tag: 'Admin Updater', summary: 'List last 30 update and rollback runs', security: 'sessionAuth' },
   { method: 'post', path: '/api/admin/updater/webhook/regenerate', tag: 'Admin Updater', summary: 'Generate and persist a new 32-byte hex HMAC webhook secret', security: 'sessionAuth' },

   // --- Themes ---
   { method: 'get', path: '/api/v5/theme', tag: 'Themes', summary: 'Resolve installed themes, operator default and the effective theme for the current visitor' },
   { method: 'put', path: '/api/v5/account/theme', tag: 'Themes', summary: 'Set the personal dashboard theme (requires an active God Pack; null follows the default)', body: schemas.userThemeUpdate, security: 'sessionAuth' },
   { method: 'get', path: '/api/admin/themes', tag: 'Themes', summary: 'Get installed themes and global theme settings', security: 'sessionAuth' },
   { method: 'patch', path: '/api/admin/themes', tag: 'Themes', summary: 'Update the default theme and God Pack theme selection toggle', body: schemas.adminThemeSettingsUpdate, security: 'sessionAuth' },
   { method: 'get', path: '/api/v5/app/latest', tag: 'API v5', summary: 'Get latest desktop app release info' },

   // --- Auth (Discord, Passkeys, Password) ---
  { method: 'get', path: '/auth/discord/login', tag: 'Auth', summary: 'Initiate Discord OAuth2 login redirect (with optional standalone PWA PKCE handoff)', query: schemas.discordLoginQuery, successStatus: 302 },
  { method: 'get', path: '/auth/discord/callback', tag: 'Auth', summary: 'Handle Discord OAuth2 callback and establish session', query: schemas.discordCallbackQuery, successStatus: 302 },
  { method: 'get', path: '/auth/pwa/2fa', tag: 'Auth', summary: 'Render 2FA prompt for standalone PWA Discord handoff', successContentType: 'text/html' },
  { method: 'post', path: '/auth/pwa/2fa/verify', tag: 'Auth', summary: 'Verify the second factor of a pending standalone PWA Discord sign-in without creating a dashboard session', body: schemas.auth2FALoginVerify },
  { method: 'get', path: '/auth/pwa/complete', tag: 'Auth', summary: 'Render explicit standalone PWA Discord sign-in consent page', successContentType: 'text/html' },
  { method: 'post', path: '/auth/pwa/complete', tag: 'Auth', summary: 'Confirm standalone PWA Discord sign-in and authorize PKCE exchange', body: schemas.pwaAuthConsent, bodyContentType: ['application/json', 'application/x-www-form-urlencoded'], successContentType: 'text/html' },
  {
    method: 'post',
    path: '/api/v5/auth/pwa/exchange',
    tag: 'Auth',
    summary: 'Poll and exchange a standalone PWA PKCE verifier for an authenticated session',
    body: schemas.pwaAuthExchange,
    bodyRequired: true,
    successSchema: schemas.pwaAuthExchangeResponse,
    additionalResponses: {
      202: {
        description: 'Authorization pending user approval in browser',
        schema: schemas.pwaAuthExchangePendingResponse,
      },
      410: {
        description: 'Authorization session expired or already consumed',
        schema: schemas.pwaAuthExchangeExpiredResponse,
      },
    },
  },
   { method: 'post', path: '/auth/discord/refresh', tag: 'Auth', summary: 'Refresh Discord OAuth2 tokens and guild roles', security: 'sessionAuth' },
   { method: 'post', path: '/api/passkey/registration-options', tag: 'Passkeys', summary: 'Generate WebAuthn passkey registration options', body: schemas.passkeyRegistration, security: 'sessionAuth' },
   { method: 'get', path: '/api/password', tag: 'Auth', summary: 'Get current SFTP/panel password status', security: 'sessionAuth' },
   { method: 'post', path: '/api/password/change', tag: 'Auth', summary: 'Change SFTP/panel password directly', body: schemas.passwordChangeDirect, security: 'sessionAuth' },

   // --- User, Coins & Legacy Subusers ---
   { method: 'get', path: '/api/v5/settings', tag: 'API v5', summary: 'Get public platform settings', successSchema: schemas.publicSettingsResponse },
   { method: 'get', path: '/api/v5/app/download/{platform}', tag: 'API v5', summary: 'Redirect to desktop app installer download for platform', params: schemas.platformParam, successStatus: 302 },
   { method: 'get', path: '/api/coins', tag: 'Store', summary: 'Get current user coin balance', security: 'sessionAuth' },
   { method: 'get', path: '/api/user', tag: 'Auth', summary: 'Get current authenticated user profile', security: 'sessionAuth' },
   { method: 'get', path: '/api/remote/user', tag: 'Auth', summary: 'Get current panel user profile', security: 'sessionAuth' },
   { method: 'post', path: '/api/v5/node/list', tag: 'API v5', summary: 'List deployment nodes via API v5', security: 'apiKeyAuth' },
   { method: 'post', path: '/api/v5/stats', tag: 'API v5', summary: 'Get platform statistics via API v5', security: 'apiKeyAuth' },
   { method: 'get', path: '/api/subuser-servers', tag: 'Subusers', summary: 'List servers where current user is a subuser', security: 'sessionAuth' },
   { method: 'post', path: '/api/subuser-servers-sync', tag: 'Subusers', summary: 'Sync subuser server access with panel', security: 'sessionAuth' },

   // --- Eggs & Locations (Public / User) ---
   { method: 'get', path: '/api/eggs', tag: 'Servers', summary: 'List enabled server eggs for deployment', security: 'sessionAuth' },
   { method: 'get', path: '/api/eggs/categories', tag: 'Servers', summary: 'List egg categories', security: 'sessionAuth' },
   { method: 'get', path: '/api/locations', tag: 'Servers', summary: 'Get enabled location and node counts' },

   // --- Billing, Bundles, Boosts, Staking, Daily, Store & Referrals ---
   { method: 'post', path: '/api/v5/billing/purchase-bundle', tag: 'Billing', summary: 'Purchase a subscription bundle with wallet credit', body: schemas.bundlePurchase, security: 'sessionAuth' },
   { method: 'post', path: '/api/bundles/stripe-webhook', tag: 'Billing', summary: 'Handle Stripe webhook events for bundle subscriptions' },
   { method: 'get', path: '/api/boosts/server/{serverId}', tag: 'Boosts', summary: 'Get active and scheduled boosts for a server', params: schemas.serverIdParam, security: 'sessionAuth' },
   { method: 'get', path: '/api/boosts/history', tag: 'Boosts', summary: 'Get server boost history for current user', query: schemas.boostHistoryQuery, security: 'sessionAuth' },
   { method: 'get', path: '/api/daily-rewards/history', tag: 'Daily Rewards', summary: 'Get daily reward claim history for current user', security: 'sessionAuth' },
   { method: 'get', path: '/api/staking/history', tag: 'Staking', summary: 'Get coin staking history for current user', security: 'sessionAuth' },
   { method: 'get', path: '/api/staking/calculate', tag: 'Staking', summary: 'Calculate projected staking rewards for a plan and amount', query: schemas.stakingCalcQuery, security: 'sessionAuth' },
   { method: 'get', path: '/api/store/history', tag: 'Store', summary: 'Get resource store purchase history for current user', security: 'sessionAuth' },
   { method: 'get', path: '/api/referrals/status', tag: 'Referrals', summary: 'Get current user referral status and milestone reward progress', security: 'sessionAuth', successSchema: schemas.referralStatusResponse },
   { method: 'post', path: '/generate', tag: 'Referrals', summary: 'Generate a referral code', body: schemas.referralGenerate, security: 'sessionAuth' },
   { method: 'post', path: '/claim', tag: 'Referrals', summary: 'Claim a referral code', body: schemas.referralClaim, security: 'sessionAuth' },

   // --- Notifications, Sessions & Support ---
   { method: 'post', path: '/api/notifications/{id}/read', tag: 'Notifications', summary: 'Mark notification as read (legacy route)', params: schemas.stringIdParam, security: 'sessionAuth' },
   { method: 'delete', path: '/api/user/sessions/revoke-others', tag: 'Sessions', summary: 'Disconnect all other sessions (DELETE alias)', security: 'sessionAuth' },
   { method: 'delete', path: '/api/user/sessions/others', tag: 'Sessions', summary: 'Disconnect all other sessions (legacy alias)', security: 'sessionAuth' },
   { method: 'get', path: '/api/tickets/stats', tag: 'Support', summary: 'Get support ticket statistics', security: 'sessionAuth' },
   { method: 'get', path: '/api/tickets/count', tag: 'Support', summary: 'Get open support ticket count', security: 'sessionAuth' },
   { method: 'get', path: '/api/tickets/activity', tag: 'Support', summary: 'Get recent support ticket activity', security: 'sessionAuth' },
   { method: 'get', path: '/api/tickets/search', tag: 'Support', summary: 'Search support tickets', security: 'sessionAuth' },
   { method: 'get', path: '/api/tickets/export', tag: 'Support', summary: 'Export support tickets', security: 'sessionAuth' },
   { method: 'get', path: '/api/tickets/all', tag: 'Support', summary: 'List all support tickets (admin/staff)', query: schemas.ticketListQuery, security: 'sessionAuth' },
   { method: 'patch', path: '/api/tickets/{id}/priority', tag: 'Support', summary: 'Update support ticket priority', params: schemas.stringIdParam, body: schemas.ticketPriority, security: 'sessionAuth' },

   // --- Admin: Config, Panel, Reboot, Stats & Webhooks ---
   { method: 'get', path: '/api/admin', tag: 'Admin', summary: 'Check admin access status', security: 'sessionAuth' },
   { method: 'patch', path: '/api/config/name', tag: 'Admin', summary: 'Update dashboard website name', body: schemas.configName, security: 'sessionAuth' },
   { method: 'patch', path: '/api/config/logo', tag: 'Admin', summary: 'Update dashboard website logo', body: schemas.configLogo, security: 'sessionAuth' },
   { method: 'post', path: '/api/panel/rebuild', tag: 'Admin', summary: 'Trigger frontend panel rebuild', security: 'sessionAuth' },
   { method: 'get', path: '/api/config/backups', tag: 'Admin', summary: 'List config.toml backup files', security: 'sessionAuth' },
   { method: 'get', path: '/api/config', tag: 'Admin', summary: 'Get sanitized admin configuration', security: 'sessionAuth' },
   { method: 'get', path: '/api/settings/sftp', tag: 'Admin', summary: 'Get SFTP password display mode', security: 'sessionAuth' },
   { method: 'patch', path: '/api/settings/sftp', tag: 'Admin', summary: 'Update SFTP password display mode', body: schemas.configSftpMode, security: 'sessionAuth' },
   { method: 'get', path: '/api/config/backups/{file}', tag: 'Admin', summary: 'Download or inspect a config backup file', params: schemas.fileParam, security: 'sessionAuth' },
   { method: 'post', path: '/api/config/backups/{file}/restore', tag: 'Admin', summary: 'Restore configuration from a backup file', params: schemas.fileParam, security: 'sessionAuth' },
   { method: 'delete', path: '/api/config/backups/{file}', tag: 'Admin', summary: 'Delete a config backup file', params: schemas.fileParam, security: 'sessionAuth' },
   { method: 'get', path: '/api/config/raw', tag: 'Admin', summary: 'Get raw config.toml contents', security: 'sessionAuth' },
   { method: 'post', path: '/api/config/raw', tag: 'Admin', summary: 'Save raw config.toml contents', body: schemas.rawConfigText, bodyContentType: 'text/plain', security: 'sessionAuth' },
   { method: 'get', path: '/api/reboot/status', tag: 'Admin', summary: 'Get server reboot requirement status', security: 'sessionAuth' },
   { method: 'post', path: '/api/reboot', tag: 'Admin', summary: 'Trigger application reboot', security: 'sessionAuth' },
   { method: 'get', path: '/api/stats', tag: 'Admin', summary: 'Get admin platform statistics', security: 'sessionAuth' },
   { method: 'get', path: '/api/admin/afk/config', tag: 'Admin', summary: 'Get AFK reward configuration (admin)', security: 'sessionAuth' },
   { method: 'post', path: '/api/admin/afk/config', tag: 'Admin', summary: 'Update AFK reward configuration', body: schemas.afkConfigUpdate, security: 'sessionAuth' },
   { method: 'get', path: '/api/admin/staking/active-users', tag: 'Admin', summary: 'List users with active coin stakes', security: 'sessionAuth' },
   { method: 'post', path: '/api/webhooks/github', tag: 'Admin Updater', summary: 'Receive GitHub push/release webhook for auto-updater' },

   // --- Admin: Radar ---
   { method: 'get', path: '/api/radar/nodes', tag: 'Admin', summary: 'List configured Radar anti-abuse nodes', security: 'sessionAuth' },
   { method: 'get', path: '/api/radar/nodes/{id}', tag: 'Admin', summary: 'Get Radar node details', params: schemas.stringIdParam, security: 'sessionAuth' },
   { method: 'post', path: '/api/radar/nodes', tag: 'Admin', summary: 'Register a Radar node', body: schemas.nodeCreate, security: 'sessionAuth' },
   { method: 'patch', path: '/api/radar/nodes/{id}', tag: 'Admin', summary: 'Update a Radar node', params: schemas.stringIdParam, body: schemas.nodeUpdate, security: 'sessionAuth' },
   { method: 'delete', path: '/api/radar/nodes/{id}', tag: 'Admin', summary: 'Delete a Radar node', params: schemas.stringIdParam, security: 'sessionAuth' },
   { method: 'get', path: '/api/radar/analytics', tag: 'Admin', summary: 'Get Radar detection analytics', security: 'sessionAuth' },
   { method: 'get', path: '/api/radar/nodes/{id}/detections', tag: 'Admin', summary: 'List Radar detections for a node', params: schemas.stringIdParam, security: 'sessionAuth' },

   // --- Admin: Servers, Nests, Nodes & Users ---
   { method: 'get', path: '/api/servers', tag: 'Admin', summary: 'List all panel servers (admin)', security: 'sessionAuth' },
   { method: 'get', path: '/api/servers/{id}', tag: 'Admin', summary: 'Get panel server details (admin)', params: schemas.serverIdParam, security: 'sessionAuth' },
   { method: 'delete', path: '/api/servers/{id}', tag: 'Admin', summary: 'Delete panel server (admin)', params: schemas.serverIdParam, security: 'sessionAuth' },
   { method: 'get', path: '/api/nests', tag: 'Admin', summary: 'List panel nests', security: 'sessionAuth' },
   { method: 'get', path: '/api/nests/{id}/eggs', tag: 'Admin', summary: 'List eggs in a panel nest', params: schemas.idParam, security: 'sessionAuth' },
   { method: 'get', path: '/api/nodes', tag: 'Admin', summary: 'List panel nodes (admin)', security: 'sessionAuth' },
   { method: 'get', path: '/api/nodes/{id}', tag: 'Admin', summary: 'Get panel node details (admin)', params: schemas.idParam, security: 'sessionAuth' },
   { method: 'get', path: '/api/nodes/{id}/configuration', tag: 'Admin', summary: 'Get panel node daemon configuration', params: schemas.idParam, security: 'sessionAuth' },
   { method: 'get', path: '/api/users', tag: 'Admin', summary: 'List all users (admin)', security: 'sessionAuth' },
   { method: 'get', path: '/api/users/{id}', tag: 'Admin', summary: 'Get user details (admin)', params: schemas.userIdParam, security: 'sessionAuth' },
   { method: 'post', path: '/api/users', tag: 'Admin', summary: 'Create a new user (admin)', body: schemas.adminCreateUser, security: 'sessionAuth' },
   { method: 'patch', path: '/api/users/{id}', tag: 'Admin', summary: 'Update user details (admin)', params: schemas.userIdParam, body: schemas.adminUpdateUser, security: 'sessionAuth' },
   { method: 'delete', path: '/api/users/{id}', tag: 'Admin', summary: 'Delete a user (admin)', params: schemas.userIdParam, security: 'sessionAuth' },
   { method: 'get', path: '/api/users/{id}/anti-vpn-allowlist', tag: 'Admin', summary: 'Get user anti-VPN IP allowlist', params: schemas.userIdParam, security: 'sessionAuth' },
   { method: 'post', path: '/api/users/{id}/anti-vpn-allowlist', tag: 'Admin', summary: 'Add IP to user anti-VPN allowlist', params: schemas.userIdParam, body: schemas.adminAntiVpnAllowlistCreate, security: 'sessionAuth' },
   { method: 'delete', path: '/api/users/{id}/anti-vpn-allowlist/{entryId}', tag: 'Admin', summary: 'Remove IP from user anti-VPN allowlist', params: schemas.userAllowlistParam, security: 'sessionAuth' },
   { method: 'get', path: '/api/users/bulk/coins', tag: 'Admin', summary: 'Bulk fetch user coin balances', query: schemas.bulkUserQuery, security: 'sessionAuth' },
   { method: 'get', path: '/api/users/bulk/resources', tag: 'Admin', summary: 'Bulk fetch user resource allocations', query: schemas.bulkUserQuery, security: 'sessionAuth' },
   { method: 'get', path: '/api/users/bulk/ban-status', tag: 'Admin', summary: 'Bulk fetch user ban statuses', query: schemas.bulkUserQuery, security: 'sessionAuth' },
   { method: 'get', path: '/api/users/bulk/discord-ids', tag: 'Admin', summary: 'Bulk fetch user Discord IDs', security: 'sessionAuth' },
   { method: 'get', path: '/api/users/alt-conflict/inspect', tag: 'Admin', summary: 'Inspect user IP mismatch conflicts and candidate alt accounts', query: schemas.adminAltConflictInspectQuery, successSchema: schemas.adminAltConflictInspectResponse, security: 'sessionAuth' },
   { method: 'post', path: '/api/users/alt-conflict/resolve', tag: 'Admin', summary: 'Atomically unban kept account, ban alt account, and transfer/clear conflicting IP history', body: schemas.adminResolveAltConflict, successSchema: schemas.adminResolveAltConflictResponse, security: 'sessionAuth' },
   { method: 'get', path: '/api/users/{id}/ban', tag: 'Admin', summary: 'Get user ban status', params: schemas.userIdParam, security: 'sessionAuth' },
   { method: 'post', path: '/api/users/{id}/ban', tag: 'Admin', summary: 'Ban a user account', params: schemas.userIdParam, body: schemas.adminBanUser, security: 'sessionAuth' },
   { method: 'delete', path: '/api/users/{id}/ban', tag: 'Admin', summary: 'Unban a user account', params: schemas.userIdParam, security: 'sessionAuth' },
   { method: 'get', path: '/api/users/{id}/coins', tag: 'Admin', summary: 'Get user coin balance (admin)', params: schemas.userIdParam, security: 'sessionAuth' },
   { method: 'get', path: '/api/users/{id}/resources', tag: 'Admin', summary: 'Get user resources (admin)', params: schemas.userIdParam, security: 'sessionAuth' },
   { method: 'post', path: '/api/users/{id}/addcoins/{coins}', tag: 'Admin', summary: 'Add coins to user balance (admin)', params: schemas.userAddCoinsParam, security: 'sessionAuth' },
   { method: 'patch', path: '/api/users/{id}/coins', tag: 'Admin', summary: 'Set user coin balance (admin)', params: schemas.userIdParam, body: schemas.adminSetCoins, security: 'sessionAuth' },
   { method: 'patch', path: '/api/users/{id}/resources', tag: 'Admin', summary: 'Set user resources (admin)', params: schemas.userIdParam, body: schemas.adminSetResources, security: 'sessionAuth' },

   // --- Admin: Eggs & Categories ---
   { method: 'get', path: '/api/admin/eggs', tag: 'Admin', summary: 'List all configured eggs (admin)', security: 'sessionAuth' },
   { method: 'post', path: '/api/admin/eggs/sync', tag: 'Admin', summary: 'Sync eggs from Skyport/Pterodactyl panel', security: 'sessionAuth' },
   { method: 'patch', path: '/api/admin/eggs/{id}', tag: 'Admin', summary: 'Update egg configuration', params: schemas.stringIdParam, body: schemas.eggUpdate, security: 'sessionAuth' },
   { method: 'patch', path: '/api/admin/eggs/{id}/toggle', tag: 'Admin', summary: 'Toggle egg enabled status', params: schemas.stringIdParam, security: 'sessionAuth' },
   { method: 'patch', path: '/api/admin/eggs/{id}/toggle-gold', tag: 'Admin', summary: 'Toggle egg gold-only status', params: schemas.stringIdParam, security: 'sessionAuth' },
   { method: 'post', path: '/api/admin/eggs/batch', tag: 'Admin', summary: 'Batch update eggs', body: schemas.eggBatch, security: 'sessionAuth' },
   { method: 'get', path: '/api/admin/eggs/categories', tag: 'Admin', summary: 'List egg categories (admin)', security: 'sessionAuth' },
   { method: 'post', path: '/api/admin/eggs/categories', tag: 'Admin', summary: 'Create an egg category', body: schemas.eggCategory, security: 'sessionAuth' },
   { method: 'patch', path: '/api/admin/eggs/categories/{id}', tag: 'Admin', summary: 'Update an egg category', params: schemas.stringIdParam, body: schemas.eggCategoryUpdate, security: 'sessionAuth' },
   { method: 'delete', path: '/api/admin/eggs/categories/{id}', tag: 'Admin', summary: 'Delete an egg category', params: schemas.stringIdParam, security: 'sessionAuth' },

   // --- Admin: Locations & Nodes ---
   { method: 'get', path: '/api/admin/locations-nodes', tag: 'Admin', summary: 'List configured locations and nodes (admin)', security: 'sessionAuth' },
   { method: 'post', path: '/api/admin/locations-nodes/sync', tag: 'Admin', summary: 'Sync locations and nodes from panel', security: 'sessionAuth' },
   { method: 'patch', path: '/api/admin/locations/{id}', tag: 'Admin', summary: 'Update location configuration', params: schemas.stringIdParam, body: schemas.locationConfigUpdate, security: 'sessionAuth' },
   { method: 'patch', path: '/api/admin/locations/{id}/toggle', tag: 'Admin', summary: 'Toggle location enabled status', params: schemas.stringIdParam, security: 'sessionAuth' },
   { method: 'patch', path: '/api/admin/nodes/{id}', tag: 'Admin', summary: 'Update node configuration', params: schemas.stringIdParam, body: schemas.nodeConfigUpdate, security: 'sessionAuth' },
   { method: 'patch', path: '/api/admin/nodes/{id}/toggle', tag: 'Admin', summary: 'Toggle node enabled status', params: schemas.stringIdParam, security: 'sessionAuth' },
   { method: 'patch', path: '/api/admin/nodes/{id}/toggle-gold', tag: 'Admin', summary: 'Toggle node gold-only status', params: schemas.stringIdParam, security: 'sessionAuth' },

   // --- Admin: Roles & Permissions ---
   { method: 'get', path: '/api/admin/permissions', tag: 'Admin', summary: 'List available RBAC permissions', security: 'sessionAuth' },
   { method: 'get', path: '/api/admin/roles', tag: 'Admin', summary: 'List RBAC roles', security: 'sessionAuth' },
   { method: 'post', path: '/api/admin/roles', tag: 'Admin', summary: 'Create an RBAC role', body: schemas.roleCreate, security: 'sessionAuth' },
   { method: 'patch', path: '/api/admin/roles/{id}', tag: 'Admin', summary: 'Update an RBAC role', params: schemas.idParam, body: schemas.roleUpdate, security: 'sessionAuth' },
   { method: 'delete', path: '/api/admin/roles/{id}', tag: 'Admin', summary: 'Delete an RBAC role', params: schemas.idParam, security: 'sessionAuth' },
   { method: 'get', path: '/api/admin/users/{id}/roles', tag: 'Admin', summary: 'Get roles assigned to a user', params: schemas.idParam, security: 'sessionAuth' },
   { method: 'post', path: '/api/admin/users/{id}/roles', tag: 'Admin', summary: 'Update roles assigned to a user', params: schemas.idParam, body: schemas.userRolesUpdate, security: 'sessionAuth' },

   // --- Ads, Anti-AdBlock & LootLabs ---
   { method: 'get', path: '/api/ads/config', tag: 'Ads', summary: 'Get public Adsterra, Anti-AdBlock, and LootLabs configuration along with dynamic user ad-free status', successSchema: schemas.adsConfigResponse },
   { method: 'get', path: '/api/ads/lootlabs/status', tag: 'Ads', summary: 'Get authenticated user LootLabs quota, cooldown, and reward configuration', security: 'sessionAuth', successSchema: schemas.lootlabsStatusResponse },
   { method: 'post', path: '/api/ads/lootlabs/start', tag: 'Ads', summary: 'Create a tracked LootLabs session and generate a monetized task link', body: schemas.lootlabsStart, bodyRequired: true, security: 'sessionAuth', successSchema: schemas.lootlabsStartResponse },
   { method: 'get', path: '/api/ads/lootlabs/session/{token}', tag: 'Ads', summary: 'Check completion status of a LootLabs session owned by the current user', params: schemas.lootlabsTokenParam, security: 'sessionAuth', successSchema: schemas.lootlabsSessionStatusResponse },
   { method: 'get', path: '/api/ads/lootlabs/callback', tag: 'Ads', summary: 'Server-verified LootLabs completion callback / postback (GET)', query: schemas.lootlabsCallbackQuery, successSchema: schemas.lootlabsCallbackResponse },
   { method: 'post', path: '/api/ads/lootlabs/callback', tag: 'Ads', summary: 'Server-verified LootLabs completion callback / postback (POST)', query: schemas.lootlabsCallbackQuery, body: schemas.lootlabsCallbackBody, bodyContentType: ['application/json', 'application/x-www-form-urlencoded'], bodyRequired: false, successSchema: schemas.lootlabsCallbackResponse }
 ];
 
 // Register each endpoint with OpenAPI 3.1
 for (const ep of endpoints) {
   const requestDef: RequestConfig = {};
 
   const projectedParams = buildPathParamsSchema(ep.path, ep.params);
   if (projectedParams) {
     requestDef.params = projectedParams;
   }
   if (ep.query) {
     requestDef.query = ep.query;
   }
   if (ep.body) {
     const contentType = ep.bodyContentType || 'application/json';
     const contentTypes = Array.isArray(contentType) ? contentType : [contentType];
     const isRequired = ep.bodyRequired !== undefined ? ep.bodyRequired : !(ep.body instanceof z.ZodDefault);
     requestDef.body = {
       required: isRequired,
       content: Object.fromEntries(contentTypes.map((type) => [type, { schema: ep.body }]))
     };
   }
 
   const securityRequirement = ep.security === 'apiKeyAuth'
     ? [{ apiKeyAuth: [] }]
     : (ep.security === 'sessionAuth' ? [{ sessionAuth: [] }] : undefined);

   const status = ep.successStatus ?? 200;
   const responses: RouteConfig['responses'] = {
     400: {
       description: 'Validation failed or bad request'
     },
     401: {
       description: 'Unauthorized - invalid session or missing API token'
     },
     403: {
       description: 'Forbidden - insufficient permissions'
     },
     404: {
       description: 'Resource not found'
     },
     500: {
       description: 'Internal server error'
     }
   };

   if (status === 204) {
     responses[204] = { description: 'No Content' };
   } else if (status === 302) {
     responses[302] = { description: 'Redirect' };
   } else {
     const mediaType = ep.successContentType || 'application/json';
     const schema = ep.successSchema ?? (mediaType === 'application/json'
       ? z.object({ success: z.boolean().optional() }).passthrough()
       : z.string());
     responses[status] = {
       description: status === 201 ? 'Created' : 'Successful operation',
       content: {
         [mediaType]: { schema }
       }
     };
   }

   if (ep.additionalResponses) {
     for (const [code, def] of Object.entries(ep.additionalResponses)) {
       const statusCode = Number(code);
       const mediaType = def.contentType || 'application/json';
       responses[statusCode] = def.schema
         ? {
             description: def.description,
             content: {
               [mediaType]: { schema: def.schema },
             },
           }
         : { description: def.description };
     }
   }
 
   registry.registerPath({
     method: ep.method,
     path: ep.path,
     summary: ep.summary,
     tags: [ep.tag],
     security: securityRequirement,
     request: Object.keys(requestDef).length > 0 ? requestDef : undefined,
     responses
   });
 }
 
 export interface ToledoConfig {
   version?: string;
   website?: {
     name?: string;
     domain?: string;
   };
 }
 
 export function generateOpenApiSpec(providedConfig?: ToledoConfig) {
   let settings: ToledoConfig = providedConfig || {};
   if (!providedConfig) {
     try {
       const configPath = path.resolve(currentDir, '..', 'config.toml');
       settings = (loadConfig(configPath) as ToledoConfig) || {};
     } catch {
       settings = {};
     }
   }
   const rawName = settings.website?.name?.trim() || 'Toledo';
   const appName = rawName.toLowerCase() === 'heliactyl' ? 'Heliactyl Next' : (rawName.charAt(0).toUpperCase() + rawName.slice(1));
 
   const generator = new OpenApiGeneratorV31(registry.definitions);
   return generator.generateDocument({
     openapi: '3.1.0',
     info: {
       title: appName + ' API',
       version: settings.version || '11.0.0',
       description: 'Official API specification for ' + appName + ' (Toledo on Skyport Panel v1).',
       contact: {
         name: appName,
         url: settings.website?.domain || ''
       }
     },
     servers: [
       { url: '/', description: 'Current Toledo Server' }
     ]
   });
 }
 
 export default {
   registry,
   generateOpenApiSpec
 };
