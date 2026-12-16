import axios, {
  AxiosError,
  type AxiosInstance,
  type AxiosRequestConfig,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from "axios";
import crypto from "crypto";
import http from "http";
import https from "https";
import type { Readable } from "stream";
import loadConfig from "./config.ts";

// ---------------------------------------------------------------------------
// Configuration & Types
// ---------------------------------------------------------------------------

export interface SkyportConfig {
  domain: string;
  applicationKey: string;
  clientKey: string;
  timeoutMs: number;
  maxRetries: number;
}

interface RawSettingsShape {
  skyport?: {
    domain?: string;
    application_key?: string;
    key?: string;
    client_key?: string;
    timeout_ms?: number;
    max_retries?: number;
  };
  pterodactyl?: {
    domain?: string;
    key?: string;
    client_key?: string;
  };
}

export interface SkyportErrorItem {
  code: string;
  status: string;
  detail: string;
  source?: {
    field?: string;
  };
}

export interface SkyportErrorBody {
  message?: string;
  errors?: SkyportErrorItem[];
}

export interface SkyportResourceEnvelope<T, M = Record<string, unknown>> {
  object: string;
  attributes: T;
  meta?: M;
}

export interface SkyportOffsetPagination {
  mode: "offset";
  total: number;
  count: number;
  per_page: number;
  current_page: number;
  total_pages: number;
  links: { next: string | null; previous: string | null };
}

export interface SkyportCursorPagination {
  mode: "cursor";
  count: number;
  per_page: number;
  next_cursor: string | null;
  previous_cursor: string | null;
  has_more_pages: boolean;
  links: { next: string | null; previous: string | null };
}

export interface SkyportCollectionPagination {
  mode: "collection";
  total: number;
  count: number;
}

export type SkyportPaginationMeta =
  | SkyportOffsetPagination
  | SkyportCursorPagination
  | SkyportCollectionPagination;

export interface SkyportListEnvelope<T, M = Record<string, unknown>> {
  object: "list";
  data: Array<SkyportResourceEnvelope<T>>;
  meta: M & {
    pagination?: SkyportPaginationMeta;
  };
}

export interface SkyportHealthAttributes {
  status?: string;
  api_version?: string;
  panel_version?: string;
  protocol_version?: number;
}

export interface SkyportOverviewAttributes {
  version: string;
  protocol_version: number;
  commit: string | null;
  counts: {
    users: number;
    admins: number;
    nodes: number;
    nodes_online: number;
    locations: number;
    cargos: number;
    servers: number;
    api_keys: number;
  };
  allocated_resources: {
    memory_mib: number;
    disk_mib: number;
  };
  nodes: Array<{
    id: number;
    name: string;
    fqdn: string;
    status: string;
    online: boolean;
    last_seen_at: string | null;
  }>;
}

export interface SkyportUserAttributes {
  id: number;
  name: string;
  email: string;
  is_admin: boolean;
  is_suspended: boolean;
  suspended_at: string | null;
  email_verified_at: string | null;
  two_factor_enabled: boolean;
  created_at: string | null;
  updated_at: string | null;
  servers_count?: number;
  api_keys_count?: number;
}

export interface SkyportLocationAttributes {
  id: number;
  name: string;
  country: string;
  created_at: string | null;
  updated_at: string | null;
  nodes_count?: number;
}

export interface SkyportAllocationAttributes {
  id: number;
  node_id: number;
  server_id: number | null;
  bind_ip: string;
  port: number;
  ip_alias: string | null;
  is_assigned: boolean;
  is_primary?: boolean;
  created_at: string | null;
  updated_at: string | null;
}

export interface SkyportNodeAttributes {
  id: number;
  location_id: number;
  name: string;
  fqdn: string;
  daemon_port: number;
  sftp_port: number;
  use_ssl: boolean;
  status: string;
  connection_status: string;
  online: boolean;
  daemon_uuid: string | null;
  daemon_version: string | null;
  enrolled_at: string | null;
  last_seen_at: string | null;
  created_at: string | null;
  updated_at: string | null;
  servers_count?: number;
  allocations_count?: number;
  location?: SkyportLocationAttributes;
  allocations?: SkyportAllocationAttributes[];
}

export interface SkyportNodeConfigTokenAttributes {
  node_id: number;
  status: string;
  token: string;
  expires_at: string;
}

export interface SkyportCargoVariable {
  name: string;
  description?: string;
  env_variable: string;
  default_value?: string;
  user_viewable?: boolean;
  user_editable?: boolean;
  rules?: string;
  field_type?: string;
}

export interface SkyportCargoAttributes {
  id: number;
  name: string;
  slug: string;
  author: string;
  description: string | null;
  source_type: string;
  docker_images: Record<string, string>;
  docker_images_count: number;
  variables: SkyportCargoVariable[];
  variables_count: number;
  startup_command: string;
  requires_privileged: boolean;
  created_at: string | null;
  updated_at: string | null;
  definition?: Record<string, unknown>;
  cargofile?: string;
  servers_count?: number;
}

export interface SkyportDepotCatalogAttributes {
  source_url: string;
  categories: Array<{ key: string; label: string; description: string }>;
  items: Array<{
    key: string;
    category: string;
    icon: string;
    name: string;
    author: string;
    description: string;
    slug: string;
    docker_image_count: number;
    variable_count: number;
  }>;
  installed: Record<string, number>;
}

export interface SkyportApplicationServerAttributes {
  id: number;
  name: string;
  status: string;
  user_id: number;
  node_id: number;
  cargo_id: number;
  allocation_id: number | null;
  memory_mib: number;
  cpu_limit: number;
  disk_mib: number;
  backup_limit: number;
  allocation_limit: number | null;
  database_limit: number;
  docker_image: string | null;
  docker_image_override: string | null;
  startup_command_override: string | null;
  variables: Record<string, string>;
  last_error: string | null;
  created_at: string | null;
  updated_at: string | null;
  databases_count?: number;
  allocation?: SkyportAllocationAttributes | null;
  user?: { id: number; name: string; email: string } | null;
  node?: { id: number; name: string; fqdn: string; sftp_port?: number; online: boolean } | null;
  cargo?: { id: number; name: string; slug: string; startup_command: string } | null;
  active_transfer?: {
    id: number;
    status: string;
    progress: number;
    source_node_id: number;
    target_node_id: number;
    target_allocation_id: number;
  } | null;
}

export interface SkyportServerTransferAttributes {
  id: number;
  server_id?: number;
  source_node_id?: number;
  target_node_id?: number;
  target_allocation_id?: number;
  status: string;
  progress?: number;
  error?: string | null;
}

export interface SkyportClientTransferStatus {
  transferring: boolean;
  transfer: {
    id: number;
    status: string;
    progress: number;
    source_node_id: number;
    target_node_id: number;
    target_allocation_id: number;
    error?: string | null;
  } | null;
}

export interface SkyportClientServerAttributes {
  id: number;
  name: string;
  status: string;
  is_owner: boolean;
  limits: {
    memory_mib: number;
    cpu_limit: number;
    disk_mib: number;
  };
  feature_limits: {
    backup_limit: number;
    allocation_limit: number | null;
    database_limit: number;
  };
  allowed_power_actions: {
    start: boolean;
    stop: boolean;
    restart: boolean;
    kill: boolean;
    reinstall: boolean;
  };
  docker_image: string | null;
  last_error: string | null;
  created_at: string | null;
  updated_at: string | null;
  permissions?: string[];
  allocation?: SkyportAllocationAttributes | null;
  node?: {
    id: number;
    name: string;
    fqdn: string;
    sftp_port: number;
    online: boolean;
  } | null;
  cargo?: {
    id: number;
    name: string;
    slug: string;
    effective_docker_image: string | null;
  } | null;
  allocations?: SkyportAllocationAttributes[];
}

export interface SkyportWebsocketCredentials {
  expires_at: string;
  socket: string;
  token: string;
}

export interface SkyportPowerActionAttributes {
  ok: boolean;
  server: {
    id: number;
    status: string;
    allowed_actions: {
      start: boolean;
      stop: boolean;
      restart: boolean;
      kill: boolean;
      reinstall: boolean;
    };
  };
}

export interface SkyportFileEntry {
  kind: "directory" | "file";
  last_modified_at: number | null;
  name: string;
  path: string;
  permissions: string | null;
  size_bytes: number | null;
}

export interface SkyportDirectoryListing {
  path: string;
  parent_path: string | null;
  entries: SkyportFileEntry[];
}

export interface SkyportFileContents {
  contents: string;
  last_modified_at: number | null;
  path: string;
  permissions: string | null;
  size_bytes: number;
}

export interface SkyportFileMutationResult {
  message: string;
  ok: boolean;
}

export interface SkyportBackupAttributes {
  id: number;
  server_id: number;
  name: string;
  uuid: string;
  size_bytes: number | null;
  checksum: string | null;
  status: "creating" | "completed" | "restoring" | "failed" | string;
  error: string | null;
  completed_at: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface SkyportDatabaseAttributes {
  id: number;
  server_id: number;
  database_host_id: number;
  name: string;
  database: string;
  username: string;
  remote: string;
  password: string | null;
  host: { id: number; name: string; host: string; port: number } | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface SkyportDatabaseHostAttributes {
  id: number;
  name: string;
  host: string;
  port: number;
  max_databases: number | null;
  node_id: number | null;
  username?: string;
  databases_count?: number;
  has_capacity?: boolean;
  created_at?: string | null;
  updated_at?: string | null;
}

export interface SkyportFirewallRuleAttributes {
  id: number;
  server_id: number;
  direction: "inbound" | "outbound";
  action: "allow" | "deny";
  protocol: "tcp" | "udp" | "icmp";
  source: string;
  port_start: number | null;
  port_end: number | null;
  notes: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface SkyportSubuserAttributes {
  id: number;
  email: string;
  permissions: string[];
  created_at: string | null;
  updated_at: string | null;
}

export interface SkyportServerSettingsAttributes {
  id: number;
  name: string;
  status: string;
  docker_image: string | null;
  effective_docker_image: string | null;
  effective_docker_image_label: string | null;
  startup_command: string;
  startup_command_override: string | null;
  docker_image_override: string | null;
  cargo: {
    id: number;
    name: string;
    docker_images: Array<{ image: string; label: string }>;
  };
  sftp: {
    host: string;
    port: number;
  };
}

export interface CreateServerPayload {
  name: string;
  user_id: number;
  node_id: number;
  cargo_id: number;
  allocation_id: number;
  memory_mib: number;
  cpu_limit: number;
  disk_mib: number;
  backup_limit?: number;
  allocation_limit?: number | null;
  database_limit?: number;
  docker_image?: string | null;
  variables?: Record<string, string>;
}

export interface UpdateServerPayload {
  name: string;
  user_id: number;
  node_id: number;
  cargo_id: number;
  allocation_id: number;
  memory_mib: number;
  cpu_limit: number;
  disk_mib: number;
  backup_limit?: number;
  allocation_limit?: number | null;
  database_limit?: number;
}

export interface UpdateServerResourcePatch {
  name?: string;
  memory_mib?: number;
  cpu_limit?: number;
  disk_mib?: number;
  backup_limit?: number;
  allocation_limit?: number | null;
  database_limit?: number;
  allocation_id?: number;
}

export interface UpdateServerStartupPayload {
  startup_command_override?: string | null;
  docker_image_override?: string | null;
  variables?: Record<string, string>;
}

export interface CreateUserPayload {
  name: string;
  email: string;
  password: string;
  is_admin?: boolean;
}

export interface UpdateUserPayload {
  name?: string;
  email?: string;
  password?: string;
  is_admin?: boolean;
}

export type SkyportPowerSignal = "start" | "stop" | "restart" | "kill" | "reinstall";

// ---------------------------------------------------------------------------
// Canonical Skyport Subuser Permissions (31 granular permissions)
// ---------------------------------------------------------------------------

export const SKYPORT_SUBUSER_PERMISSIONS: readonly string[] = [
  "control.console",
  "control.start",
  "control.stop",
  "control.restart",
  "control.kill",
  "file.read",
  "file.create",
  "file.update",
  "file.delete",
  "file.sftp",
  "backup.read",
  "backup.create",
  "backup.download",
  "backup.restore",
  "backup.delete",
  "database.read",
  "database.create",
  "database.update",
  "database.delete",
  "database.view_password",
  "allocation.read",
  "allocation.create",
  "allocation.update",
  "allocation.delete",
  "firewall.read",
  "firewall.create",
  "firewall.delete",
  "settings.read",
  "settings.rename",
  "settings.startup",
  "user.read",
] as const;

const SKYPORT_SUBUSER_PERMISSION_SET = new Set<string>(SKYPORT_SUBUSER_PERMISSIONS);

const LEGACY_PERMISSION_ALIASES: Record<string, readonly string[]> = {
  "websocket.connect": ["control.console"],
  "file.archive": ["file.create"],
  "file.read-content": ["file.read"],
  "startup.read": ["settings.read"],
  "startup.update": ["settings.startup"],
  "startup.docker-image": ["settings.startup"],
  "settings.reinstall": ["settings.read"],
  console: ["control.console"],
  power: ["control.start", "control.stop", "control.restart", "control.kill"],
  files: ["file.read", "file.create", "file.update", "file.delete", "file.sftp"],
  allocations: ["allocation.read", "allocation.create", "allocation.update", "allocation.delete"],
  firewall: ["firewall.read", "firewall.create", "firewall.delete"],
  settings: ["settings.read", "settings.rename", "settings.startup"],
  users: ["user.read"],
};

export function normalizeSkyportSubuserPermissions(permissions?: readonly string[]): string[] {
  if (permissions === undefined) {
    return [...SKYPORT_SUBUSER_PERMISSIONS];
  }

  if (permissions.length === 0) {
    throw new SkyportApiError({
      status: 400,
      code: "InvalidPermissions",
      message: "At least one subuser permission is required.",
    });
  }

  const normalized = new Set<string>();
  for (const perm of permissions) {
    if (SKYPORT_SUBUSER_PERMISSION_SET.has(perm)) {
      normalized.add(perm);
      continue;
    }
    const mapped = LEGACY_PERMISSION_ALIASES[perm];
    if (mapped) {
      for (const target of mapped) {
        normalized.add(target);
      }
    }
  }

  if (normalized.size === 0) {
    throw new SkyportApiError({
      status: 400,
      code: "InvalidPermissions",
      message: "No valid Skyport subuser permissions provided.",
    });
  }

  return Array.from(normalized);
}

// ---------------------------------------------------------------------------
// Strong Password Generator (Satisfies Skyport Password::default())
// ---------------------------------------------------------------------------

const UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const LOWER = "abcdefghijkmnopqrstuvwxyz";
const DIGITS = "23456789";
const SYMBOLS = "!@#$%^&*-_+=";
const ALL_CHARS = UPPER + LOWER + DIGITS + SYMBOLS;

export function generateStrongPassword(requestedLength = 24): string {
  const length = Math.max(16, Math.min(128, Math.floor(requestedLength) || 24));
  const chars: string[] = [
    UPPER[crypto.randomInt(UPPER.length)],
    UPPER[crypto.randomInt(UPPER.length)],
    LOWER[crypto.randomInt(LOWER.length)],
    LOWER[crypto.randomInt(LOWER.length)],
    DIGITS[crypto.randomInt(DIGITS.length)],
    DIGITS[crypto.randomInt(DIGITS.length)],
    SYMBOLS[crypto.randomInt(SYMBOLS.length)],
    SYMBOLS[crypto.randomInt(SYMBOLS.length)],
  ];

  while (chars.length < length) {
    chars.push(ALL_CHARS[crypto.randomInt(ALL_CHARS.length)]);
  }

  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }

  return chars.join("");
}

// ---------------------------------------------------------------------------
// Typed API Error
// ---------------------------------------------------------------------------

export class SkyportApiError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly detail: string;
  public readonly field: string | null;
  public readonly retryAfter: number | null;
  public readonly errors: SkyportErrorItem[];
  public readonly response: {
    status: number;
    data: SkyportErrorBody;
    headers: Record<string, string | undefined>;
  };

  constructor(params: {
    status: number;
    code: string;
    message: string;
    detail?: string;
    field?: string | null;
    retryAfter?: number | null;
    errors?: SkyportErrorItem[];
    headers?: Record<string, string | undefined>;
  }) {
    super(params.detail || params.message);
    this.name = "SkyportApiError";
    this.status = params.status;
    this.code = params.code;
    this.detail = params.detail || params.message;
    this.field = params.field ?? null;
    this.retryAfter = params.retryAfter ?? null;
    this.errors = params.errors ?? [];
    this.response = {
      status: params.status,
      data: {
        message: this.detail,
        errors: this.errors,
      },
      headers: params.headers ?? {},
    };
  }
}

export function isSkyportApiError(err: unknown): err is SkyportApiError {
  return err instanceof SkyportApiError;
}

export function extractSkyportError(err: unknown): {
  status: number;
  code: string;
  message: string;
  field: string | null;
  retryAfter: number | null;
} {
  if (err instanceof SkyportApiError) {
    return {
      status: err.status,
      code: err.code,
      message: err.detail,
      field: err.field,
      retryAfter: err.retryAfter,
    };
  }

  if (axios.isAxiosError(err)) {
    const status = err.response?.status ?? 502;
    const body = err.response?.data as SkyportErrorBody | undefined;
    const first = Array.isArray(body?.errors) ? body.errors[0] : undefined;
    const rawRetry = err.response?.headers?.["retry-after"];
    const retryAfter = rawRetry !== undefined ? Number.parseInt(String(rawRetry), 10) : NaN;
    return {
      status,
      code: first?.code || err.code || "UpstreamError",
      message: first?.detail || body?.message || err.message || "Skyport API request failed",
      field: first?.source?.field ?? null,
      retryAfter: Number.isFinite(retryAfter) ? retryAfter : null,
    };
  }

  if (err instanceof Error) {
    return {
      status: 500,
      code: "InternalError",
      message: err.message,
      field: null,
      retryAfter: null,
    };
  }

  return {
    status: 500,
    code: "InternalError",
    message: "Unknown Skyport error",
    field: null,
    retryAfter: null,
  };
}

// ---------------------------------------------------------------------------
// Dynamic Configuration Loader (Supports [skyport] + [pterodactyl] fallback)
// ---------------------------------------------------------------------------

let configOverride: Partial<SkyportConfig> | null = null;

export function setSkyportConfigOverride(override: Partial<SkyportConfig> | null): void {
  configOverride = override;
}

function readRawSettings(): RawSettingsShape {
  try {
    return (loadConfig("./config.toml") as RawSettingsShape) || {};
  } catch {
    return {};
  }
}

export function getSkyportConfig(): SkyportConfig {
  const settings = readRawSettings();
  const sky = settings.skyport;
  const legacy = settings.pterodactyl;

  const rawDomain =
    configOverride?.domain ??
    process.env.SKYPORT_DOMAIN ??
    sky?.domain ??
    legacy?.domain ??
    "";

  const applicationKey =
    configOverride?.applicationKey ??
    process.env.SKYPORT_APPLICATION_KEY ??
    sky?.application_key ??
    sky?.key ??
    legacy?.key ??
    "";

  const clientKey =
    configOverride?.clientKey ??
    process.env.SKYPORT_CLIENT_KEY ??
    sky?.client_key ??
    legacy?.client_key ??
    "";

  const timeoutMs =
    configOverride?.timeoutMs ??
    (typeof sky?.timeout_ms === "number" && sky.timeout_ms > 0 ? sky.timeout_ms : 15_000);

  const maxRetries =
    configOverride?.maxRetries ??
    (typeof sky?.max_retries === "number" && sky.max_retries >= 0 ? sky.max_retries : 2);

  return {
    domain: String(rawDomain).trim().replace(/\/+$/, ""),
    applicationKey: String(applicationKey).trim(),
    clientKey: String(clientKey).trim(),
    timeoutMs,
    maxRetries,
  };
}

// ---------------------------------------------------------------------------
// Keep-Alive Agents & Retryable Axios Factory
// ---------------------------------------------------------------------------

const httpAgent = new http.Agent({
  keepAlive: true,
  maxSockets: 128,
  maxFreeSockets: 32,
  timeout: 60_000,
});

const httpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 128,
  maxFreeSockets: 32,
  timeout: 60_000,
});

interface RetryMetadataConfig extends InternalAxiosRequestConfig {
  __retryCount?: number;
}

const RETRYABLE_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "ECONNABORTED",
  "EPIPE",
  "EAI_AGAIN",
]);

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isReadableStream(value: unknown): value is Readable {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { destroy?: unknown }).destroy === "function" &&
    typeof (value as { pipe?: unknown }).pipe === "function"
  );
}

async function readStreamErrorBody(stream: Readable, maxBytes = 16384): Promise<SkyportErrorBody | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const finish = (result: SkyportErrorBody | null) => {
      if (settled) return;
      settled = true;
      stream.destroy();
      resolve(result);
    };

    stream.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (total + buf.length <= maxBytes) {
        chunks.push(buf);
        total += buf.length;
      } else {
        finish(null);
      }
    });
    stream.on("end", () => {
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (typeof parsed === "object" && parsed !== null) {
          finish(parsed as SkyportErrorBody);
          return;
        }
      } catch {
        // Non-JSON upstream stream error body
      }
      finish(null);
    });
    stream.on("error", () => finish(null));
  });
}

function toSkyportApiError(error: AxiosError<SkyportErrorBody>): SkyportApiError {
  const status = error.response?.status ?? 502;
  const rawData = error.response?.data as unknown;
  if (isReadableStream(rawData)) {
    rawData.destroy();
  }
  const body = !isReadableStream(rawData) ? (rawData as SkyportErrorBody | undefined) : undefined;
  const errors = Array.isArray(body?.errors) ? body.errors : [];
  const first = errors[0];
  const rawRetry = error.response?.headers?.["retry-after"];
  const parsedRetry = rawRetry !== undefined ? Number.parseInt(String(rawRetry), 10) : NaN;
  const headers: Record<string, string | undefined> = {};
  if (rawRetry !== undefined) {
    headers["retry-after"] = String(rawRetry);
  }
  const reqId = error.response?.headers?.["x-request-id"];
  if (reqId !== undefined) {
    headers["x-request-id"] = String(reqId);
  }

  return new SkyportApiError({
    status,
    code: first?.code || error.code || "SkyportRequestError",
    message: body?.message || error.message || "Skyport API request failed",
    detail: first?.detail || body?.message || error.message || "Skyport API request failed",
    field: first?.source?.field ?? null,
    retryAfter: Number.isFinite(parsedRetry) ? parsedRetry : null,
    errors,
    headers,
  });
}

function createScopedAxios(scope: "application" | "client" | "public"): AxiosInstance {
  const instance = axios.create({
    httpAgent,
    httpsAgent,
    headers: {
      Accept: "application/json",
    },
  });

  instance.interceptors.request.use((config: InternalAxiosRequestConfig) => {
    const cfg = getSkyportConfig();
    if (!cfg.domain) {
      throw new SkyportApiError({
        status: 503,
        code: "SkyportNotConfigured",
        message: "Skyport panel domain is not configured.",
      });
    }

    const prefix =
      scope === "application"
        ? "/api/v1/application"
        : scope === "client"
          ? "/api/v1/client"
          : "/api/v1";

    config.baseURL = `${cfg.domain}${prefix}`;
    if (config.timeout === undefined || config.timeout === 0) {
      config.timeout = cfg.timeoutMs;
    }

    if (scope !== "public") {
      const token = scope === "application" ? cfg.applicationKey : cfg.clientKey;
      if (!token) {
        throw new SkyportApiError({
          status: 503,
          code: "SkyportKeyMissing",
          message: `Skyport ${scope} API key is not configured.`,
        });
      }
      config.headers.set("Authorization", `Bearer ${token}`);
    }

    if (!config.headers.get("X-Request-Id")) {
      config.headers.set("X-Request-Id", crypto.randomUUID());
    }

    return config;
  });

  instance.interceptors.response.use(
    (response: AxiosResponse) => response,
    async (error: unknown) => {
      if (!axios.isAxiosError<SkyportErrorBody>(error)) {
        throw error;
      }

      const reqConfig = error.config as RetryMetadataConfig | undefined;
      const method = (reqConfig?.method || "get").toLowerCase();
      const status = error.response?.status;
      const cfg = getSkyportConfig();

      const isSafeMethod = method === "get" || method === "head";
      const isRetryableStatus = status === 429 || status === 502 || status === 503 || status === 504;
      const isRetryableNetwork = !status && Boolean(error.code && RETRYABLE_NETWORK_CODES.has(error.code));
      const retryCount = reqConfig?.__retryCount ?? 0;

      if (reqConfig && isSafeMethod && (isRetryableStatus || isRetryableNetwork) && retryCount < cfg.maxRetries) {
        if (isReadableStream(error.response?.data)) {
          error.response.data.destroy();
        }
        reqConfig.__retryCount = retryCount + 1;
        const retryHeader = error.response?.headers?.["retry-after"];
        const retrySec = retryHeader !== undefined ? Number.parseInt(String(retryHeader), 10) : NaN;
        const waitMs = Number.isFinite(retrySec) && retrySec > 0
          ? Math.min(retrySec * 1000, 5000)
          : Math.min(250 * 2 ** retryCount + Math.floor(Math.random() * 100), 4000);

        await delay(waitMs);
        return instance.request(reqConfig);
      }

      if (isReadableStream(error.response?.data)) {
        const parsed = await readStreamErrorBody(error.response.data);
        if (parsed && error.response) {
          error.response.data = parsed;
        }
      }

      throw toSkyportApiError(error);
    },
  );

  return instance;
}

const publicHttp = createScopedAxios("public");
const appHttp = createScopedAxios("application");
const clientHttp = createScopedAxios("client");

// ---------------------------------------------------------------------------
// O(1) Cursor Pagination Helper
// ---------------------------------------------------------------------------

export interface CursorPaginateOptions {
  params?: Record<string, string | number | boolean | undefined>;
  perPage?: number;
  maxPages?: number;
}

export async function paginateCursor<T>(
  httpClient: AxiosInstance,
  endpoint: string,
  options: CursorPaginateOptions = {},
): Promise<Array<SkyportResourceEnvelope<T>>> {
  const perPage = Math.max(1, Math.min(100, options.perPage ?? 100));
  const maxPages = Math.max(1, options.maxPages ?? 500);
  const results: Array<SkyportResourceEnvelope<T>> = [];

  let cursor: string | null = null;
  let pageCount = 0;

  while (pageCount < maxPages) {
    const queryParams: Record<string, string | number | boolean> = {
      pagination: "cursor",
      per_page: perPage,
    };

    if (options.params) {
      for (const [key, val] of Object.entries(options.params)) {
        if (val !== undefined && val !== "") {
          queryParams[key] = val;
        }
      }
    }

    if (cursor) {
      queryParams.cursor = cursor;
    }

    const res = await httpClient.get<SkyportListEnvelope<T>>(endpoint, { params: queryParams });
    const items = Array.isArray(res.data?.data) ? res.data.data : [];
    results.push(...items);

    const pagination = res.data?.meta?.pagination;
    pageCount += 1;

    if (
      pagination &&
      pagination.mode === "cursor" &&
      pagination.has_more_pages !== false &&
      pagination.next_cursor &&
      pagination.next_cursor !== cursor
    ) {
      cursor = pagination.next_cursor;
    } else {
      break;
    }
  }

  return results;
}

// ---------------------------------------------------------------------------
// Path Normalization Utilities for Skyport Filesystem API
// ---------------------------------------------------------------------------

export function normalizeSkyportPath(rawPath: string | undefined | null): string {
  if (!rawPath) {
    return "";
  }
  const raw = String(rawPath);
  if (raw.includes("\0")) {
    throw new SkyportApiError({
      status: 400,
      code: "InvalidPath",
      message: "Invalid path: null bytes are not allowed.",
    });
  }
  const normalized = raw.replace(/\\/g, "/").replace(/\/+/g, "/").trim();
  const stripped = normalized.replace(/^\/+/, "").replace(/\/+$/, "");
  if (stripped === "." || stripped === "/") {
    return "";
  }
  const segments = stripped.split("/").filter(Boolean);
  if (segments.some((seg) => seg === "..")) {
    throw new SkyportApiError({
      status: 400,
      code: "InvalidPath",
      message: "Path traversal segments are not allowed.",
    });
  }
  return segments.filter((seg) => seg !== ".").join("/");
}

export function joinSkyportPath(root: string | undefined | null, entry: string): string {
  const cleanRoot = normalizeSkyportPath(root);
  const cleanEntry = normalizeSkyportPath(entry);
  if (!cleanRoot) {
    return cleanEntry;
  }
  if (!cleanEntry) {
    return cleanRoot;
  }
  return `${cleanRoot}/${cleanEntry}`;
}

export function splitSkyportParentAndName(filePath: string): { parent: string; name: string } {
  const normalized = normalizeSkyportPath(filePath);
  const idx = normalized.lastIndexOf("/");
  if (idx === -1) {
    return { parent: "", name: normalized };
  }
  return {
    parent: normalized.slice(0, idx),
    name: normalized.slice(idx + 1),
  };
}

// ---------------------------------------------------------------------------
// Public / Application / Client API Namespaces
// ---------------------------------------------------------------------------

export function destroySkyportAgents(): void {
  httpAgent.destroy();
  httpsAgent.destroy();
}

export const skyport = {
  getConfig: getSkyportConfig,
  destroyAgents: destroySkyportAgents,

  async health(): Promise<SkyportHealthAttributes> {
    const res = await publicHttp.get<SkyportHealthAttributes>("/health");
    return res.data;
  },

  application: {
    http: appHttp,

    async overview(): Promise<SkyportResourceEnvelope<SkyportOverviewAttributes>> {
      const res = await appHttp.get<SkyportResourceEnvelope<SkyportOverviewAttributes>>("/overview");
      return res.data;
    },

    users: {
      async list(params?: Record<string, string | number | boolean | undefined>): Promise<SkyportListEnvelope<SkyportUserAttributes>> {
        const res = await appHttp.get<SkyportListEnvelope<SkyportUserAttributes>>("/users", { params });
        return res.data;
      },

      async listAll(params?: Record<string, string | number | boolean | undefined>): Promise<Array<SkyportResourceEnvelope<SkyportUserAttributes>>> {
        return paginateCursor<SkyportUserAttributes>(appHttp, "/users", { params });
      },

      async get(userId: number | string): Promise<SkyportResourceEnvelope<SkyportUserAttributes>> {
        const res = await appHttp.get<SkyportResourceEnvelope<SkyportUserAttributes>>(`/users/${encodeURIComponent(String(userId))}`);
        return res.data;
      },

      async findByEmail(email: string): Promise<SkyportResourceEnvelope<SkyportUserAttributes> | null> {
        const target = email.trim().toLowerCase();
        if (!target) {
          return null;
        }
        const candidates = await paginateCursor<SkyportUserAttributes>(appHttp, "/users", {
          params: { search: target },
          perPage: 100,
          maxPages: 10,
        });
        return candidates.find((u) => u.attributes.email.trim().toLowerCase() === target) ?? null;
      },

      async create(payload: CreateUserPayload): Promise<SkyportResourceEnvelope<SkyportUserAttributes>> {
        const res = await appHttp.post<SkyportResourceEnvelope<SkyportUserAttributes>>("/users", payload);
        return res.data;
      },

      async update(userId: number | string, payload: UpdateUserPayload): Promise<SkyportResourceEnvelope<SkyportUserAttributes>> {
        const res = await appHttp.patch<SkyportResourceEnvelope<SkyportUserAttributes>>(
          `/users/${encodeURIComponent(String(userId))}`,
          payload,
        );
        return res.data;
      },

      async suspend(userId: number | string): Promise<SkyportResourceEnvelope<SkyportUserAttributes>> {
        const res = await appHttp.post<SkyportResourceEnvelope<SkyportUserAttributes>>(
          `/users/${encodeURIComponent(String(userId))}/suspend`,
        );
        return res.data;
      },

      async unsuspend(userId: number | string): Promise<SkyportResourceEnvelope<SkyportUserAttributes>> {
        const res = await appHttp.post<SkyportResourceEnvelope<SkyportUserAttributes>>(
          `/users/${encodeURIComponent(String(userId))}/unsuspend`,
        );
        return res.data;
      },

      async delete(userId: number | string): Promise<void> {
        await appHttp.delete(`/users/${encodeURIComponent(String(userId))}`);
      },

      async bulkDelete(ids: number[]): Promise<void> {
        await appHttp.delete("/users/bulk", { data: { ids } });
      },
    },

    locations: {
      async list(params?: Record<string, string | number | boolean | undefined>): Promise<SkyportListEnvelope<SkyportLocationAttributes>> {
        const res = await appHttp.get<SkyportListEnvelope<SkyportLocationAttributes>>("/locations", { params });
        return res.data;
      },

      async listAll(params?: Record<string, string | number | boolean | undefined>): Promise<Array<SkyportResourceEnvelope<SkyportLocationAttributes>>> {
        return paginateCursor<SkyportLocationAttributes>(appHttp, "/locations", { params });
      },

      async get(locationId: number | string): Promise<SkyportResourceEnvelope<SkyportLocationAttributes>> {
        const res = await appHttp.get<SkyportResourceEnvelope<SkyportLocationAttributes>>(
          `/locations/${encodeURIComponent(String(locationId))}`,
        );
        return res.data;
      },
    },

    nodes: {
      async list(params?: Record<string, string | number | boolean | undefined>): Promise<SkyportListEnvelope<SkyportNodeAttributes>> {
        const res = await appHttp.get<SkyportListEnvelope<SkyportNodeAttributes>>("/nodes", { params });
        return res.data;
      },

      async listAll(params?: Record<string, string | number | boolean | undefined>): Promise<Array<SkyportResourceEnvelope<SkyportNodeAttributes>>> {
        return paginateCursor<SkyportNodeAttributes>(appHttp, "/nodes", { params });
      },

      async get(nodeId: number | string, include?: string): Promise<SkyportResourceEnvelope<SkyportNodeAttributes>> {
        const res = await appHttp.get<SkyportResourceEnvelope<SkyportNodeAttributes>>(
          `/nodes/${encodeURIComponent(String(nodeId))}`,
          { params: include ? { include } : undefined },
        );
        return res.data;
      },

      async configurationToken(nodeId: number | string): Promise<SkyportResourceEnvelope<SkyportNodeConfigTokenAttributes>> {
        const res = await appHttp.post<SkyportResourceEnvelope<SkyportNodeConfigTokenAttributes>>(
          `/nodes/${encodeURIComponent(String(nodeId))}/configuration-token`,
        );
        return res.data;
      },

      async listAllocations(
        nodeId: number | string,
        params?: Record<string, string | number | boolean | undefined>,
      ): Promise<SkyportListEnvelope<SkyportAllocationAttributes>> {
        const res = await appHttp.get<SkyportListEnvelope<SkyportAllocationAttributes>>(
          `/nodes/${encodeURIComponent(String(nodeId))}/allocations`,
          { params },
        );
        return res.data;
      },

      async listFreeAllocations(nodeId: number | string, limit = 100): Promise<Array<SkyportResourceEnvelope<SkyportAllocationAttributes>>> {
        const res = await appHttp.get<SkyportListEnvelope<SkyportAllocationAttributes>>(
          `/nodes/${encodeURIComponent(String(nodeId))}/allocations`,
          { params: { status: "free", per_page: Math.max(1, Math.min(100, limit)) } },
        );
        return Array.isArray(res.data?.data) ? res.data.data : [];
      },
    },

    cargo: {
      async list(params?: Record<string, string | number | boolean | undefined>): Promise<SkyportListEnvelope<SkyportCargoAttributes>> {
        const res = await appHttp.get<SkyportListEnvelope<SkyportCargoAttributes>>("/cargo", { params });
        return res.data;
      },

      async listAll(params?: Record<string, string | number | boolean | undefined>): Promise<Array<SkyportResourceEnvelope<SkyportCargoAttributes>>> {
        return paginateCursor<SkyportCargoAttributes>(appHttp, "/cargo", { params });
      },

      async get(cargoId: number | string): Promise<SkyportResourceEnvelope<SkyportCargoAttributes>> {
        const res = await appHttp.get<SkyportResourceEnvelope<SkyportCargoAttributes>>(
          `/cargo/${encodeURIComponent(String(cargoId))}`,
        );
        return res.data;
      },

      async import(content: string): Promise<SkyportResourceEnvelope<SkyportCargoAttributes>> {
        const res = await appHttp.post<SkyportResourceEnvelope<SkyportCargoAttributes>>("/cargo/import", { content });
        return res.data;
      },
    },

    depot: {
      async list(): Promise<SkyportResourceEnvelope<SkyportDepotCatalogAttributes>> {
        const res = await appHttp.get<SkyportResourceEnvelope<SkyportDepotCatalogAttributes>>("/depot");
        return res.data;
      },

      async install(key: string): Promise<SkyportResourceEnvelope<SkyportCargoAttributes, { already_installed?: boolean }>> {
        const res = await appHttp.post<SkyportResourceEnvelope<SkyportCargoAttributes, { already_installed?: boolean }>>(
          `/depot/${encodeURIComponent(key)}/install`,
        );
        return res.data;
      },

      async delete(key: string): Promise<void> {
        await appHttp.delete(`/depot/${encodeURIComponent(key)}`);
      },
    },

    servers: {
      async list(params?: Record<string, string | number | boolean | undefined>): Promise<SkyportListEnvelope<SkyportApplicationServerAttributes>> {
        const res = await appHttp.get<SkyportListEnvelope<SkyportApplicationServerAttributes>>("/servers", { params });
        return res.data;
      },

      async listAll(params?: Record<string, string | number | boolean | undefined>): Promise<Array<SkyportResourceEnvelope<SkyportApplicationServerAttributes>>> {
        return paginateCursor<SkyportApplicationServerAttributes>(appHttp, "/servers", { params });
      },

      async listByUser(
        userId: number | string,
        include = "node,cargo,allocation",
      ): Promise<Array<SkyportResourceEnvelope<SkyportApplicationServerAttributes>>> {
        const numericId = Number(userId);
        if (!Number.isInteger(numericId) || numericId <= 0) {
          throw new SkyportApiError({
            status: 400,
            code: "InvalidUserId",
            message: "Valid positive numeric Skyport user ID is required.",
          });
        }
        return paginateCursor<SkyportApplicationServerAttributes>(appHttp, "/servers", {
          params: { user_id: numericId, include },
        });
      },

      async get(serverId: number | string): Promise<SkyportResourceEnvelope<SkyportApplicationServerAttributes>> {
        const res = await appHttp.get<SkyportResourceEnvelope<SkyportApplicationServerAttributes>>(
          `/servers/${encodeURIComponent(String(serverId))}`,
        );
        return res.data;
      },

      async create(payload: CreateServerPayload): Promise<SkyportResourceEnvelope<SkyportApplicationServerAttributes, { daemon_synced?: boolean }>> {
        const res = await appHttp.post<SkyportResourceEnvelope<SkyportApplicationServerAttributes, { daemon_synced?: boolean }>>(
          "/servers",
          payload,
        );
        return res.data;
      },

      async update(
        serverId: number | string,
        payload: UpdateServerPayload,
      ): Promise<SkyportResourceEnvelope<SkyportApplicationServerAttributes, { daemon_synced?: boolean }>> {
        const res = await appHttp.patch<SkyportResourceEnvelope<SkyportApplicationServerAttributes, { daemon_synced?: boolean }>>(
          `/servers/${encodeURIComponent(String(serverId))}`,
          payload,
        );
        return res.data;
      },

      async updateResources(
        serverId: number | string,
        patch: UpdateServerResourcePatch,
      ): Promise<SkyportResourceEnvelope<SkyportApplicationServerAttributes, { daemon_synced?: boolean }>> {
        const current = (await skyport.application.servers.get(serverId)).attributes;
        const allocationId = patch.allocation_id ?? current.allocation_id ?? current.allocation?.id;
        if (!allocationId) {
          throw new SkyportApiError({
            status: 422,
            code: "MissingPrimaryAllocation",
            message: "Server does not have a primary allocation assigned.",
          });
        }

        const payload: UpdateServerPayload = {
          name: patch.name ?? current.name,
          user_id: current.user_id,
          node_id: current.node_id,
          cargo_id: current.cargo_id,
          allocation_id: allocationId,
          memory_mib: patch.memory_mib ?? current.memory_mib,
          cpu_limit: patch.cpu_limit ?? current.cpu_limit,
          disk_mib: patch.disk_mib ?? current.disk_mib,
          backup_limit: patch.backup_limit ?? current.backup_limit,
          allocation_limit: patch.allocation_limit !== undefined ? patch.allocation_limit : current.allocation_limit,
          database_limit: patch.database_limit ?? current.database_limit,
        };

        return skyport.application.servers.update(serverId, payload);
      },

      async updateStartup(
        serverId: number | string,
        patch: UpdateServerStartupPayload,
      ): Promise<SkyportResourceEnvelope<SkyportApplicationServerAttributes, { daemon_synced?: boolean }>> {
        const current = (await skyport.application.servers.get(serverId)).attributes;
        const body: UpdateServerStartupPayload = {
          startup_command_override:
            patch.startup_command_override !== undefined
              ? patch.startup_command_override
              : current.startup_command_override,
          docker_image_override:
            patch.docker_image_override !== undefined
              ? patch.docker_image_override
              : current.docker_image_override,
        };
        if (patch.variables !== undefined) {
          body.variables = patch.variables;
        }

        const res = await appHttp.patch<SkyportResourceEnvelope<SkyportApplicationServerAttributes, { daemon_synced?: boolean }>>(
          `/servers/${encodeURIComponent(String(serverId))}/startup`,
          body,
        );
        return res.data;
      },

      async reinstall(serverId: number | string): Promise<SkyportResourceEnvelope<SkyportApplicationServerAttributes>> {
        const res = await appHttp.post<SkyportResourceEnvelope<SkyportApplicationServerAttributes>>(
          `/servers/${encodeURIComponent(String(serverId))}/reinstall`,
        );
        return res.data;
      },

      async delete(serverId: number | string): Promise<void> {
        await appHttp.delete(`/servers/${encodeURIComponent(String(serverId))}`);
      },

      async bulkDelete(ids: number[]): Promise<void> {
        await appHttp.delete("/servers/bulk", { data: { ids } });
      },

      async transfer(
        serverId: number | string,
        payload: { target_node_id: number; target_allocation_id: number },
      ): Promise<SkyportResourceEnvelope<SkyportServerTransferAttributes>> {
        const res = await appHttp.post<SkyportResourceEnvelope<SkyportServerTransferAttributes>>(
          `/servers/${encodeURIComponent(String(serverId))}/transfer`,
          payload,
        );
        return res.data;
      },

      async cancelTransfer(
        serverId: number | string,
      ): Promise<SkyportResourceEnvelope<SkyportServerTransferAttributes>> {
        const res = await appHttp.post<SkyportResourceEnvelope<SkyportServerTransferAttributes>>(
          `/servers/${encodeURIComponent(String(serverId))}/transfer/cancel`,
        );
        return res.data;
      },
    },

    databaseHosts: {
      async list(params?: Record<string, string | number | boolean | undefined>): Promise<SkyportListEnvelope<SkyportDatabaseHostAttributes>> {
        const res = await appHttp.get<SkyportListEnvelope<SkyportDatabaseHostAttributes>>("/database-hosts", { params });
        return res.data;
      },

      async listAll(params?: Record<string, string | number | boolean | undefined>): Promise<Array<SkyportResourceEnvelope<SkyportDatabaseHostAttributes>>> {
        return paginateCursor<SkyportDatabaseHostAttributes>(appHttp, "/database-hosts", { params });
      },
    },
  },

  client: {
    http: clientHttp,

    servers: {
      async list(params?: Record<string, string | number | boolean | undefined>): Promise<SkyportListEnvelope<SkyportClientServerAttributes>> {
        const res = await clientHttp.get<SkyportListEnvelope<SkyportClientServerAttributes>>("/servers", { params });
        return res.data;
      },

      async listAll(params?: Record<string, string | number | boolean | undefined>): Promise<Array<SkyportResourceEnvelope<SkyportClientServerAttributes>>> {
        return paginateCursor<SkyportClientServerAttributes>(clientHttp, "/servers", { params });
      },

      async get(
        serverId: number | string,
        include = "node,cargo,allocation,allocations",
      ): Promise<SkyportResourceEnvelope<SkyportClientServerAttributes>> {
        const res = await clientHttp.get<SkyportResourceEnvelope<SkyportClientServerAttributes>>(
          `/servers/${encodeURIComponent(String(serverId))}`,
          { params: include ? { include } : undefined },
        );
        return res.data;
      },

      async websocket(serverId: number | string): Promise<SkyportResourceEnvelope<SkyportWebsocketCredentials>> {
        const res = await clientHttp.get<SkyportResourceEnvelope<SkyportWebsocketCredentials>>(
          `/servers/${encodeURIComponent(String(serverId))}/websocket`,
        );
        return res.data;
      },

      async power(
        serverId: number | string,
        signal: SkyportPowerSignal,
      ): Promise<SkyportResourceEnvelope<SkyportPowerActionAttributes>> {
        const res = await clientHttp.post<SkyportResourceEnvelope<SkyportPowerActionAttributes>>(
          `/servers/${encodeURIComponent(String(serverId))}/power`,
          { signal },
        );
        return res.data;
      },

      async transferStatus(serverId: number | string): Promise<SkyportClientTransferStatus> {
        const res = await clientHttp.get<SkyportClientTransferStatus>(
          `/servers/${encodeURIComponent(String(serverId))}/transfer`,
        );
        return res.data;
      },
    },

    files: {
      async list(serverId: number | string, dirPath = ""): Promise<SkyportResourceEnvelope<SkyportDirectoryListing>> {
        const res = await clientHttp.get<SkyportResourceEnvelope<SkyportDirectoryListing>>(
          `/servers/${encodeURIComponent(String(serverId))}/files/list`,
          { params: { path: normalizeSkyportPath(dirPath) } },
        );
        return res.data;
      },

      async contents(serverId: number | string, filePath: string): Promise<SkyportResourceEnvelope<SkyportFileContents>> {
        const res = await clientHttp.get<SkyportResourceEnvelope<SkyportFileContents>>(
          `/servers/${encodeURIComponent(String(serverId))}/files/contents`,
          { params: { path: normalizeSkyportPath(filePath) } },
        );
        return res.data;
      },

      async downloadStream(
        serverId: number | string,
        filePath: string,
      ): Promise<AxiosResponse<Readable>> {
        return clientHttp.get<Readable>(
          `/servers/${encodeURIComponent(String(serverId))}/files/download`,
          {
            params: { path: normalizeSkyportPath(filePath) },
            responseType: "stream",
            timeout: 300_000,
          },
        );
      },

      async writeContents(
        serverId: number | string,
        filePath: string,
        contents: string,
      ): Promise<SkyportResourceEnvelope<SkyportFileMutationResult>> {
        const normalizedPath = normalizeSkyportPath(filePath);
        if (contents.length === 0) {
          // Skyport Panel rejects empty string on PUT /files/contents because of ConvertEmptyStringsToNull.
          // Handle empty creation/truncation cleanly using create-file or 0-byte upload.
          const { parent, name } = splitSkyportParentAndName(normalizedPath);
          try {
            return await skyport.client.files.createFile(serverId, parent, name);
          } catch {
            return await skyport.client.files.upload(
              serverId,
              parent,
              Buffer.alloc(0),
              name,
              "text/plain",
            );
          }
        }

        const res = await clientHttp.put<SkyportResourceEnvelope<SkyportFileMutationResult>>(
          `/servers/${encodeURIComponent(String(serverId))}/files/contents`,
          { path: normalizedPath, contents },
        );
        return res.data;
      },

      async createFile(
        serverId: number | string,
        dirPath: string,
        name: string,
      ): Promise<SkyportResourceEnvelope<SkyportFileMutationResult>> {
        const res = await clientHttp.post<SkyportResourceEnvelope<SkyportFileMutationResult>>(
          `/servers/${encodeURIComponent(String(serverId))}/files/create-file`,
          { path: normalizeSkyportPath(dirPath), name },
        );
        return res.data;
      },

      async createFolder(
        serverId: number | string,
        dirPath: string,
        name: string,
      ): Promise<SkyportResourceEnvelope<SkyportFileMutationResult>> {
        const res = await clientHttp.post<SkyportResourceEnvelope<SkyportFileMutationResult>>(
          `/servers/${encodeURIComponent(String(serverId))}/files/create-folder`,
          { path: normalizeSkyportPath(dirPath), name },
        );
        return res.data;
      },

      async delete(
        serverId: number | string,
        paths: string[],
      ): Promise<SkyportResourceEnvelope<SkyportFileMutationResult>> {
        const normalizedPaths = paths.map((p) => normalizeSkyportPath(p)).filter(Boolean);
        const res = await clientHttp.delete<SkyportResourceEnvelope<SkyportFileMutationResult>>(
          `/servers/${encodeURIComponent(String(serverId))}/files/delete`,
          { data: { paths: normalizedPaths } },
        );
        return res.data;
      },

      async rename(
        serverId: number | string,
        filePath: string,
        name: string,
      ): Promise<SkyportResourceEnvelope<SkyportFileMutationResult>> {
        const res = await clientHttp.patch<SkyportResourceEnvelope<SkyportFileMutationResult>>(
          `/servers/${encodeURIComponent(String(serverId))}/files/rename`,
          { path: normalizeSkyportPath(filePath), name },
        );
        return res.data;
      },

      async move(
        serverId: number | string,
        paths: string[],
        destination: string,
      ): Promise<SkyportResourceEnvelope<SkyportFileMutationResult>> {
        const normalizedPaths = paths.map((p) => normalizeSkyportPath(p)).filter(Boolean);
        const dest = normalizeSkyportPath(destination) || ".";
        const res = await clientHttp.post<SkyportResourceEnvelope<SkyportFileMutationResult>>(
          `/servers/${encodeURIComponent(String(serverId))}/files/move`,
          { paths: normalizedPaths, destination: dest },
        );
        return res.data;
      },

      async copy(
        serverId: number | string,
        paths: string[],
        destination: string,
      ): Promise<SkyportResourceEnvelope<SkyportFileMutationResult>> {
        const normalizedPaths = paths.map((p) => normalizeSkyportPath(p)).filter(Boolean);
        const dest = normalizeSkyportPath(destination) || ".";
        const res = await clientHttp.post<SkyportResourceEnvelope<SkyportFileMutationResult>>(
          `/servers/${encodeURIComponent(String(serverId))}/files/copy`,
          { paths: normalizedPaths, destination: dest },
        );
        return res.data;
      },

      async permissions(
        serverId: number | string,
        paths: string[],
        permissions: string,
      ): Promise<SkyportResourceEnvelope<SkyportFileMutationResult>> {
        const normalizedPaths = paths.map((p) => normalizeSkyportPath(p)).filter(Boolean);
        const res = await clientHttp.patch<SkyportResourceEnvelope<SkyportFileMutationResult>>(
          `/servers/${encodeURIComponent(String(serverId))}/files/permissions`,
          { paths: normalizedPaths, permissions },
        );
        return res.data;
      },

      async archive(
        serverId: number | string,
        paths: string[],
        destDir: string,
        name: string,
      ): Promise<SkyportResourceEnvelope<SkyportFileMutationResult>> {
        const normalizedPaths = paths.map((p) => normalizeSkyportPath(p)).filter(Boolean);
        const res = await clientHttp.post<SkyportResourceEnvelope<SkyportFileMutationResult>>(
          `/servers/${encodeURIComponent(String(serverId))}/files/archive`,
          {
            paths: normalizedPaths,
            path: normalizeSkyportPath(destDir),
            name,
          },
          { timeout: 120_000 },
        );
        return res.data;
      },

      async extract(
        serverId: number | string,
        archivePath: string,
        destination = "",
      ): Promise<SkyportResourceEnvelope<SkyportFileMutationResult>> {
        const res = await clientHttp.post<SkyportResourceEnvelope<SkyportFileMutationResult>>(
          `/servers/${encodeURIComponent(String(serverId))}/files/extract`,
          {
            path: normalizeSkyportPath(archivePath),
            destination: normalizeSkyportPath(destination),
          },
          { timeout: 120_000 },
        );
        return res.data;
      },

      async upload(
        serverId: number | string,
        dirPath: string,
        fileData: Buffer | Readable,
        filename: string,
        contentType = "application/octet-stream",
      ): Promise<SkyportResourceEnvelope<SkyportFileMutationResult>> {
        const form = new FormData();
        const normalizedDir = normalizeSkyportPath(dirPath);
        if (normalizedDir) {
          form.append("path", normalizedDir);
        }
        let buffer: Buffer;
        if (Buffer.isBuffer(fileData)) {
          buffer = fileData;
        } else {
          const chunks: Buffer[] = [];
          for await (const chunk of fileData) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array | string));
          }
          buffer = Buffer.concat(chunks);
        }
        form.append("file", new Blob([new Uint8Array(buffer)], { type: contentType }), filename);

        const config: AxiosRequestConfig = {
          maxBodyLength: 105 * 1024 * 1024,
          maxContentLength: 105 * 1024 * 1024,
          timeout: 300_000,
        };

        const res = await clientHttp.post<SkyportResourceEnvelope<SkyportFileMutationResult>>(
          `/servers/${encodeURIComponent(String(serverId))}/files/upload`,
          form,
          config,
        );
        return res.data;
      },
    },

    backups: {
      async list(
        serverId: number | string,
        params?: Record<string, string | number | boolean | undefined>,
      ): Promise<SkyportListEnvelope<SkyportBackupAttributes, { backup_limit?: number }>> {
        const res = await clientHttp.get<SkyportListEnvelope<SkyportBackupAttributes, { backup_limit?: number }>>(
          `/servers/${encodeURIComponent(String(serverId))}/backups`,
          { params },
        );
        return res.data;
      },

      async listAll(serverId: number | string): Promise<Array<SkyportResourceEnvelope<SkyportBackupAttributes>>> {
        return paginateCursor<SkyportBackupAttributes>(
          clientHttp,
          `/servers/${encodeURIComponent(String(serverId))}/backups`,
        );
      },

      async create(
        serverId: number | string,
        name: string,
      ): Promise<SkyportResourceEnvelope<SkyportBackupAttributes>> {
        const res = await clientHttp.post<SkyportResourceEnvelope<SkyportBackupAttributes>>(
          `/servers/${encodeURIComponent(String(serverId))}/backups`,
          { name },
        );
        return res.data;
      },

      async get(
        serverId: number | string,
        backupId: number | string,
      ): Promise<SkyportResourceEnvelope<SkyportBackupAttributes>> {
        const res = await clientHttp.get<SkyportResourceEnvelope<SkyportBackupAttributes>>(
          `/servers/${encodeURIComponent(String(serverId))}/backups/${encodeURIComponent(String(backupId))}`,
        );
        return res.data;
      },

      async downloadStream(
        serverId: number | string,
        backupId: number | string,
      ): Promise<AxiosResponse<Readable>> {
        return clientHttp.get<Readable>(
          `/servers/${encodeURIComponent(String(serverId))}/backups/${encodeURIComponent(String(backupId))}/download`,
          {
            responseType: "stream",
            timeout: 300_000,
          },
        );
      },

      async restore(
        serverId: number | string,
        backupId: number | string,
      ): Promise<SkyportResourceEnvelope<SkyportBackupAttributes>> {
        const res = await clientHttp.post<SkyportResourceEnvelope<SkyportBackupAttributes>>(
          `/servers/${encodeURIComponent(String(serverId))}/backups/${encodeURIComponent(String(backupId))}/restore`,
        );
        return res.data;
      },

      async delete(serverId: number | string, backupId: number | string): Promise<void> {
        await clientHttp.delete(
          `/servers/${encodeURIComponent(String(serverId))}/backups/${encodeURIComponent(String(backupId))}`,
        );
      },
    },

    databases: {
      async list(
        serverId: number | string,
        params?: Record<string, string | number | boolean | undefined>,
      ): Promise<SkyportListEnvelope<SkyportDatabaseAttributes, { database_limit?: number; can_view_password?: boolean }>> {
        const res = await clientHttp.get<
          SkyportListEnvelope<SkyportDatabaseAttributes, { database_limit?: number; can_view_password?: boolean }>
        >(`/servers/${encodeURIComponent(String(serverId))}/databases`, { params });
        return res.data;
      },

      async hosts(serverId: number | string): Promise<SkyportListEnvelope<SkyportDatabaseHostAttributes>> {
        const res = await clientHttp.get<SkyportListEnvelope<SkyportDatabaseHostAttributes>>(
          `/servers/${encodeURIComponent(String(serverId))}/databases/hosts`,
        );
        return res.data;
      },

      async create(
        serverId: number | string,
        payload: { database: string; remote?: string; database_host_id: number },
      ): Promise<SkyportResourceEnvelope<SkyportDatabaseAttributes>> {
        const res = await clientHttp.post<SkyportResourceEnvelope<SkyportDatabaseAttributes>>(
          `/servers/${encodeURIComponent(String(serverId))}/databases`,
          payload,
        );
        return res.data;
      },

      async rotatePassword(
        serverId: number | string,
        databaseId: number | string,
      ): Promise<SkyportResourceEnvelope<SkyportDatabaseAttributes>> {
        const res = await clientHttp.post<SkyportResourceEnvelope<SkyportDatabaseAttributes>>(
          `/servers/${encodeURIComponent(String(serverId))}/databases/${encodeURIComponent(String(databaseId))}/rotate-password`,
        );
        return res.data;
      },

      async delete(serverId: number | string, databaseId: number | string): Promise<void> {
        await clientHttp.delete(
          `/servers/${encodeURIComponent(String(serverId))}/databases/${encodeURIComponent(String(databaseId))}`,
        );
      },
    },

    allocations: {
      async list(
        serverId: number | string,
      ): Promise<SkyportListEnvelope<SkyportAllocationAttributes, { allocations_enabled?: boolean; allocation_limit?: number }>> {
        const res = await clientHttp.get<
          SkyportListEnvelope<SkyportAllocationAttributes, { allocations_enabled?: boolean; allocation_limit?: number }>
        >(`/servers/${encodeURIComponent(String(serverId))}/networking/allocations`);
        return res.data;
      },

      async create(serverId: number | string): Promise<SkyportResourceEnvelope<SkyportAllocationAttributes>> {
        const res = await clientHttp.post<SkyportResourceEnvelope<SkyportAllocationAttributes>>(
          `/servers/${encodeURIComponent(String(serverId))}/networking/allocations`,
        );
        return res.data;
      },

      async setPrimary(
        serverId: number | string,
        allocationId: number,
      ): Promise<SkyportResourceEnvelope<SkyportAllocationAttributes>> {
        const res = await clientHttp.patch<SkyportResourceEnvelope<SkyportAllocationAttributes>>(
          `/servers/${encodeURIComponent(String(serverId))}/networking/allocations/primary`,
          { allocation_id: allocationId },
        );
        return res.data;
      },

      async delete(serverId: number | string, allocationId: number | string): Promise<void> {
        await clientHttp.delete(
          `/servers/${encodeURIComponent(String(serverId))}/networking/allocations/${encodeURIComponent(String(allocationId))}`,
        );
      },
    },

    firewall: {
      async list(
        serverId: number | string,
        params?: Record<string, string | number | boolean | undefined>,
      ): Promise<SkyportListEnvelope<SkyportFirewallRuleAttributes>> {
        const res = await clientHttp.get<SkyportListEnvelope<SkyportFirewallRuleAttributes>>(
          `/servers/${encodeURIComponent(String(serverId))}/networking/firewall`,
          { params },
        );
        return res.data;
      },

      async create(
        serverId: number | string,
        payload: {
          direction: "inbound" | "outbound";
          action: "allow" | "deny";
          protocol: "tcp" | "udp" | "icmp";
          source: string;
          port_start?: number | null;
          port_end?: number | null;
          notes?: string | null;
        },
      ): Promise<SkyportResourceEnvelope<SkyportFirewallRuleAttributes>> {
        const res = await clientHttp.post<SkyportResourceEnvelope<SkyportFirewallRuleAttributes>>(
          `/servers/${encodeURIComponent(String(serverId))}/networking/firewall`,
          payload,
        );
        return res.data;
      },

      async delete(serverId: number | string, ruleId: number | string): Promise<void> {
        await clientHttp.delete(
          `/servers/${encodeURIComponent(String(serverId))}/networking/firewall/${encodeURIComponent(String(ruleId))}`,
        );
      },
    },

    subusers: {
      async list(
        serverId: number | string,
        params?: Record<string, string | number | boolean | undefined>,
      ): Promise<SkyportListEnvelope<SkyportSubuserAttributes>> {
        const res = await clientHttp.get<SkyportListEnvelope<SkyportSubuserAttributes>>(
          `/servers/${encodeURIComponent(String(serverId))}/users`,
          { params },
        );
        return res.data;
      },

      async listAll(serverId: number | string): Promise<Array<SkyportResourceEnvelope<SkyportSubuserAttributes>>> {
        return paginateCursor<SkyportSubuserAttributes>(
          clientHttp,
          `/servers/${encodeURIComponent(String(serverId))}/users`,
        );
      },

      async create(
        serverId: number | string,
        email: string,
        permissions?: readonly string[],
      ): Promise<SkyportResourceEnvelope<SkyportSubuserAttributes>> {
        const res = await clientHttp.post<SkyportResourceEnvelope<SkyportSubuserAttributes>>(
          `/servers/${encodeURIComponent(String(serverId))}/users`,
          {
            email: email.trim().toLowerCase(),
            permissions: normalizeSkyportSubuserPermissions(permissions),
          },
        );
        return res.data;
      },

      async update(
        serverId: number | string,
        subuserId: number | string,
        permissions: readonly string[],
      ): Promise<SkyportResourceEnvelope<SkyportSubuserAttributes>> {
        const res = await clientHttp.patch<SkyportResourceEnvelope<SkyportSubuserAttributes>>(
          `/servers/${encodeURIComponent(String(serverId))}/users/${encodeURIComponent(String(subuserId))}`,
          {
            permissions: normalizeSkyportSubuserPermissions(permissions),
          },
        );
        return res.data;
      },

      async delete(serverId: number | string, subuserId: number | string): Promise<void> {
        await clientHttp.delete(
          `/servers/${encodeURIComponent(String(serverId))}/users/${encodeURIComponent(String(subuserId))}`,
        );
      },
    },

    settings: {
      async get(serverId: number | string): Promise<SkyportResourceEnvelope<SkyportServerSettingsAttributes>> {
        const res = await clientHttp.get<SkyportResourceEnvelope<SkyportServerSettingsAttributes>>(
          `/servers/${encodeURIComponent(String(serverId))}/settings`,
        );
        return res.data;
      },

      async updateGeneral(
        serverId: number | string,
        name: string,
      ): Promise<SkyportResourceEnvelope<{ id: number; name: string }, { daemon_synced?: boolean }>> {
        const res = await clientHttp.patch<SkyportResourceEnvelope<{ id: number; name: string }, { daemon_synced?: boolean }>>(
          `/servers/${encodeURIComponent(String(serverId))}/settings/general`,
          { name },
        );
        return res.data;
      },

      async updateStartup(
        serverId: number | string,
        dockerImage: string,
      ): Promise<SkyportResourceEnvelope<{ id: number; docker_image: string; effective_docker_image: string }, { daemon_synced?: boolean }>> {
        const res = await clientHttp.patch<
          SkyportResourceEnvelope<{ id: number; docker_image: string; effective_docker_image: string }, { daemon_synced?: boolean }>
        >(`/servers/${encodeURIComponent(String(serverId))}/settings/startup`, {
          docker_image: dockerImage,
        });
        return res.data;
      },
    },
  },
};
