import type {
  SkyportAllocationAttributes,
  SkyportApplicationServerAttributes,
  SkyportBackupAttributes,
  SkyportCargoAttributes,
  SkyportCargoVariable,
  SkyportClientServerAttributes,
  SkyportFileEntry,
  SkyportNodeAttributes,
  SkyportResourceEnvelope,
  SkyportServerSettingsAttributes,
  SkyportSubuserAttributes,
  SkyportUserAttributes,
} from "./skyport.ts";

// ---------------------------------------------------------------------------
// Unified Contract Types (Skyport-native + backward-compatible keys)
// ---------------------------------------------------------------------------

export interface AdaptedAllocationAttributes {
  id: number;
  node_id: number;
  server_id: number | null;
  ip: string;
  bind_ip: string;
  ip_alias: string | null;
  alias: string | null;
  notes: string | null;
  port: number;
  is_default: boolean;
  is_primary: boolean;
  is_assigned: boolean;
}

export interface AdaptedUserAttributes {
  id: number;
  name: string;
  username: string;
  first_name: string;
  last_name: string;
  email: string;
  is_admin: boolean;
  root_admin: boolean;
  is_suspended: boolean;
  suspended_at: string | null;
  email_verified_at: string | null;
  two_factor_enabled: boolean;
  servers_count?: number;
  created_at: string | null;
  updated_at: string | null;
  relationships?: {
    servers: {
      object: "list";
      data: AdaptedApplicationServer[];
    };
  };
}

export interface AdaptedUser {
  object: "user";
  attributes: AdaptedUserAttributes;
}

export interface AdaptedApplicationServerAttributes {
  id: number;
  identifier: string;
  uuid: string;
  name: string;
  status: string;
  runtimeStatus: string;
  isOnline: boolean;
  suspended: boolean;
  is_suspended: boolean;
  user_id: number;
  user: number;
  node_id: number;
  node: number;
  cargo_id: number;
  egg: number;
  allocation_id: number | null;
  allocation: number | null;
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
  active_transfer: {
    id: number;
    status: string;
    progress: number;
    source_node_id: number;
    target_node_id: number;
    target_allocation_id: number;
  } | null;
  limits: {
    memory: number;
    memory_mib: number;
    swap: number;
    disk: number;
    disk_mib: number;
    io: number;
    cpu: number;
    cpu_limit: number;
    threads: null;
  };
  feature_limits: {
    databases: number;
    database_limit: number;
    allocations: number;
    allocation_limit: number | null;
    backups: number;
    backup_limit: number;
  };
  container: {
    startup_command: string;
    image: string;
    environment: Record<string, string>;
  };
  owner: { id: number; name: string; email: string } | null;
  sftp_details: {
    ip: string;
    host: string;
    port: number;
    mode: string;
  };
  created_at: string | null;
  updated_at: string | null;
  relationships: {
    user?: { object: "user"; attributes: AdaptedUserAttributes };
    node?: {
      object: "node";
      attributes: { id: number; name: string; fqdn: string; sftp_port?: number; online: boolean };
    };
    cargo?: {
      object: "cargo";
      attributes: { id: number; name: string; slug: string; startup_command: string };
    };
    allocations?: {
      object: "list";
      data: Array<{ object: "allocation"; attributes: AdaptedAllocationAttributes }>;
    };
  };
}

export interface AdaptedApplicationServer {
  object: "server";
  attributes: AdaptedApplicationServerAttributes;
}

export interface AdaptedClientServerAttributes {
  id: number;
  identifier: string;
  uuid: string;
  name: string;
  status: string;
  is_owner: boolean;
  is_suspended: boolean;
  suspended: boolean;
  node: string;
  node_details: SkyportClientServerAttributes["node"];
  cargo: SkyportClientServerAttributes["cargo"];
  cargo_id: number | null;
  limits: {
    memory: number;
    memory_mib: number;
    swap: number;
    disk: number;
    disk_mib: number;
    io: number;
    cpu: number;
    cpu_limit: number;
  };
  feature_limits: {
    databases: number;
    database_limit: number;
    allocations: number;
    allocation_limit: number | null;
    backups: number;
    backup_limit: number;
  };
  allowed_power_actions: SkyportClientServerAttributes["allowed_power_actions"];
  docker_image: string;
  invocation: string;
  startup_command_override: string | null;
  last_error: string | null;
  permissions: string[];
  sftp_details: {
    ip: string;
    host: string;
    port: number;
    mode: string;
  };
  relationships: {
    allocations: {
      object: "list";
      data: Array<{ object: "allocation"; attributes: AdaptedAllocationAttributes }>;
    };
  };
  created_at: string | null;
  updated_at: string | null;
}

export interface AdaptedClientServer {
  object: "server";
  attributes: AdaptedClientServerAttributes;
  meta: {
    is_server_owner: boolean;
    isOwner: boolean;
    user_permissions: string[];
  };
}

export interface AdaptedFileObject {
  object: "file_object";
  attributes: {
    name: string;
    kind: "file" | "directory";
    path: string;
    mode: string;
    permissions: string;
    mode_bits: string;
    size: number;
    size_bytes: number;
    is_file: boolean;
    is_symlink: boolean;
    mimetype: string;
    created_at: string | null;
    modified_at: string | null;
  };
}

export interface AdaptedBackup {
  object: "backup";
  attributes: {
    id: number;
    uuid: string;
    backup_uuid: string;
    name: string;
    bytes: number;
    size_bytes: number;
    checksum: string | null;
    status: string;
    error: string | null;
    is_successful: boolean;
    is_locked: boolean;
    completed_at: string | null;
    created_at: string | null;
    updated_at: string | null;
  };
}

export interface AdaptedSubuser {
  object: "server_subuser";
  attributes: {
    id: number;
    uuid: string;
    email: string;
    username: string;
    permissions: string[];
    created_at: string | null;
    updated_at: string | null;
  };
}

export interface AdaptedVariableObject {
  object: "egg_variable";
  attributes: {
    name: string;
    description: string;
    env_variable: string;
    default_value: string;
    server_value: string;
    is_editable: boolean;
    rules: string;
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function splitName(fullName: string): { firstName: string; lastName: string } {
  const trimmed = (fullName || "").trim();
  if (!trimmed) {
    return { firstName: "", lastName: "" };
  }
  const parts = trimmed.split(/\s+/);
  return {
    firstName: parts[0] || trimmed,
    lastName: parts.slice(1).join(" "),
  };
}

const MIME_BY_EXT: Record<string, string> = {
  txt: "text/plain",
  log: "text/plain",
  md: "text/markdown",
  json: "application/json",
  yml: "text/yaml",
  yaml: "text/yaml",
  toml: "text/plain",
  properties: "text/plain",
  cfg: "text/plain",
  conf: "text/plain",
  ini: "text/plain",
  xml: "application/xml",
  html: "text/html",
  css: "text/css",
  js: "application/javascript",
  ts: "text/typescript",
  sh: "application/x-sh",
  py: "text/x-python",
  java: "text/x-java-source",
  jar: "application/java-archive",
  zip: "application/zip",
  gz: "application/gzip",
  tar: "application/x-tar",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  pdf: "application/pdf",
};

const WILDCARD_BIND_IPS = new Set(["0.0.0.0", "::", "::0", "[::]", "*"]);

/**
 * Picks the first non-empty host/IP candidate that is not a wildcard bind address.
 */
function pickConnectableHost(...candidates: Array<string | null | undefined>): string {
  for (const candidate of candidates) {
    if (typeof candidate !== "string") {
      continue;
    }
    const trimmed = candidate.trim();
    if (!trimmed || WILDCARD_BIND_IPS.has(trimmed)) {
      continue;
    }
    return trimmed;
  }
  return "";
}

function resolveSftpDetails(options: {
  sftpMode?: string;
  nodeHost?: string | null;
  sftpPort?: number | null;
  primaryAllocation?: {
    ip_alias?: string | null;
    alias?: string | null;
    bind_ip?: string | null;
    ip?: string | null;
  } | null;
}): { ip: string; host: string; port: number; mode: string } {
  const mode = options.sftpMode === "allocation" ? "allocation" : "node";
  const nodeHost = pickConnectableHost(options.nodeHost);
  const allocationHost = pickConnectableHost(
    options.primaryAllocation?.ip_alias,
    options.primaryAllocation?.alias,
    options.primaryAllocation?.bind_ip,
    options.primaryAllocation?.ip,
  );
  const resolvedHost = mode === "allocation" ? allocationHost || nodeHost : nodeHost;
  const port =
    typeof options.sftpPort === "number" && Number.isFinite(options.sftpPort) && options.sftpPort > 0
      ? options.sftpPort
      : 2022;

  return {
    ip: resolvedHost,
    host: resolvedHost,
    port,
    mode,
  };
}

function mergeClientAllocations(
  primary: SkyportAllocationAttributes | null | undefined,
  list: SkyportAllocationAttributes[] | null | undefined,
): SkyportAllocationAttributes[] {
  const byId = new Map<number, SkyportAllocationAttributes>();
  const hasExplicitPrimary = Array.isArray(list) && list.some((alloc) => Boolean(alloc.is_primary));

  if (Array.isArray(list)) {
    for (const alloc of list) {
      byId.set(alloc.id, alloc);
    }
  }

  if (primary) {
    const existing = byId.get(primary.id);
    const shouldMarkPrimary = Boolean(primary.is_primary) || !hasExplicitPrimary;
    byId.set(primary.id, {
      ...(existing || primary),
      ...primary,
      is_primary: Boolean(existing?.is_primary) || shouldMarkPrimary,
    });
  }

  return Array.from(byId.values()).sort(
    (a, b) => Number(Boolean(b.is_primary)) - Number(Boolean(a.is_primary)),
  );
}

export function inferMimeType(filename: string, kind: "file" | "directory"): string {
  if (kind === "directory") {
    return "inode/directory";
  }
  const idx = filename.lastIndexOf(".");
  if (idx === -1) {
    return "application/octet-stream";
  }
  const ext = filename.slice(idx + 1).toLowerCase();
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

// ---------------------------------------------------------------------------
// Adapters
// ---------------------------------------------------------------------------

export function adaptAllocation(
  alloc: SkyportAllocationAttributes,
  forcePrimary?: boolean,
): AdaptedAllocationAttributes {
  const isPrimary = forcePrimary !== undefined ? forcePrimary : Boolean(alloc.is_primary);
  return {
    id: alloc.id,
    node_id: alloc.node_id,
    server_id: alloc.server_id,
    ip: alloc.bind_ip,
    bind_ip: alloc.bind_ip,
    ip_alias: alloc.ip_alias ?? null,
    alias: alloc.ip_alias ?? null,
    notes: alloc.ip_alias ?? null,
    port: alloc.port,
    is_default: isPrimary,
    is_primary: isPrimary,
    is_assigned: Boolean(alloc.is_assigned),
  };
}

export function adaptUserAttributes(
  user: Partial<SkyportUserAttributes> & { id: number; name: string; email: string },
  servers?: AdaptedApplicationServer[],
): AdaptedUserAttributes {
  const { firstName, lastName } = splitName(user.name);
  const adapted: AdaptedUserAttributes = {
    id: user.id,
    name: user.name,
    username: user.name,
    first_name: firstName,
    last_name: lastName,
    email: user.email,
    is_admin: Boolean(user.is_admin),
    root_admin: Boolean(user.is_admin),
    is_suspended: Boolean(user.is_suspended),
    suspended_at: user.suspended_at ?? null,
    email_verified_at: user.email_verified_at ?? null,
    two_factor_enabled: Boolean(user.two_factor_enabled),
    created_at: user.created_at ?? null,
    updated_at: user.updated_at ?? null,
  };

  if (user.servers_count !== undefined) {
    adapted.servers_count = user.servers_count;
  }

  if (servers !== undefined) {
    adapted.relationships = {
      servers: {
        object: "list",
        data: servers,
      },
    };
  }

  return adapted;
}

export function adaptUser(
  envelope: SkyportResourceEnvelope<SkyportUserAttributes>,
  servers?: AdaptedApplicationServer[],
): AdaptedUser {
  return {
    object: "user",
    attributes: adaptUserAttributes(envelope.attributes, servers),
  };
}

export function adaptApplicationServer(
  envelope: SkyportResourceEnvelope<SkyportApplicationServerAttributes>,
  options?: { suspended?: boolean; sftpMode?: string },
): AdaptedApplicationServer {
  const attrs = envelope.attributes;
  const suspended = Boolean(options?.suspended);
  const status = attrs.status || "offline";
  const primaryAdaptedAllocation = attrs.allocation ? adaptAllocation(attrs.allocation, true) : null;
  const allocationList = primaryAdaptedAllocation
    ? [{ object: "allocation" as const, attributes: primaryAdaptedAllocation }]
    : [];

  const relationships: AdaptedApplicationServerAttributes["relationships"] = {};
  if (attrs.user) {
    relationships.user = {
      object: "user",
      attributes: adaptUserAttributes(attrs.user),
    };
  }
  if (attrs.node) {
    relationships.node = {
      object: "node",
      attributes: {
        id: attrs.node.id,
        name: attrs.node.name,
        fqdn: attrs.node.fqdn,
        ...(attrs.node.sftp_port !== undefined ? { sftp_port: attrs.node.sftp_port } : {}),
        online: Boolean(attrs.node.online),
      },
    };
  }
  if (attrs.cargo) {
    relationships.cargo = {
      object: "cargo",
      attributes: attrs.cargo,
    };
  }
  if (allocationList.length > 0) {
    relationships.allocations = {
      object: "list",
      data: allocationList,
    };
  }

  const sftpDetails = resolveSftpDetails({
    sftpMode: options?.sftpMode,
    nodeHost: attrs.node?.fqdn,
    sftpPort: attrs.node?.sftp_port,
    primaryAllocation: primaryAdaptedAllocation,
  });

  return {
    object: "server",
    attributes: {
      id: attrs.id,
      identifier: String(attrs.id),
      uuid: String(attrs.id),
      name: attrs.name,
      status,
      runtimeStatus: status,
      isOnline: status === "running",
      suspended,
      is_suspended: suspended,
      user_id: attrs.user_id,
      user: attrs.user_id,
      node_id: attrs.node_id,
      node: attrs.node_id,
      cargo_id: attrs.cargo_id,
      egg: attrs.cargo_id,
      allocation_id: attrs.allocation_id ?? attrs.allocation?.id ?? null,
      allocation: attrs.allocation_id ?? attrs.allocation?.id ?? null,
      memory_mib: attrs.memory_mib,
      cpu_limit: attrs.cpu_limit,
      disk_mib: attrs.disk_mib,
      backup_limit: attrs.backup_limit ?? 0,
      allocation_limit: attrs.allocation_limit ?? 0,
      database_limit: attrs.database_limit ?? 0,
      docker_image: attrs.docker_image,
      docker_image_override: attrs.docker_image_override,
      startup_command_override: attrs.startup_command_override,
      variables: attrs.variables ?? {},
      last_error: attrs.last_error,
      active_transfer: attrs.active_transfer ?? null,
      limits: {
        memory: attrs.memory_mib,
        memory_mib: attrs.memory_mib,
        swap: 0,
        disk: attrs.disk_mib,
        disk_mib: attrs.disk_mib,
        io: 500,
        cpu: attrs.cpu_limit,
        cpu_limit: attrs.cpu_limit,
        threads: null,
      },
      feature_limits: {
        databases: attrs.database_limit ?? 0,
        database_limit: attrs.database_limit ?? 0,
        allocations: attrs.allocation_limit ?? 0,
        allocation_limit: attrs.allocation_limit ?? 0,
        backups: attrs.backup_limit ?? 0,
        backup_limit: attrs.backup_limit ?? 0,
      },
      container: {
        startup_command: attrs.startup_command_override || attrs.cargo?.startup_command || "",
        image: attrs.docker_image_override || attrs.docker_image || "",
        environment: attrs.variables ?? {},
      },
      owner: attrs.user ?? null,
      sftp_details: sftpDetails,
      created_at: attrs.created_at,
      updated_at: attrs.updated_at,
      relationships,
    },
  };
}

export function adaptClientServer(
  envelope: SkyportResourceEnvelope<SkyportClientServerAttributes>,
  options?: {
    settings?: SkyportServerSettingsAttributes | null;
    sftpMode?: string;
    isOwner?: boolean;
    suspended?: boolean;
  },
): AdaptedClientServer {
  const attrs = envelope.attributes;
  const settings = options?.settings ?? null;
  const isOwner = options?.isOwner !== undefined ? options.isOwner : Boolean(attrs.is_owner);
  const suspended = Boolean(options?.suspended);

  const rawAllocations = mergeClientAllocations(attrs.allocation, attrs.allocations);

  const adaptedAllocations = rawAllocations.map((alloc) => ({
    object: "allocation" as const,
    attributes: adaptAllocation(alloc),
  }));

  const primaryAlloc = adaptedAllocations[0]?.attributes ?? null;
  const sftpDetails = resolveSftpDetails({
    sftpMode: options?.sftpMode,
    nodeHost: settings?.sftp?.host || attrs.node?.fqdn,
    sftpPort: settings?.sftp?.port || attrs.node?.sftp_port,
    primaryAllocation: primaryAlloc,
  });

  const dockerImage =
    settings?.effective_docker_image ||
    settings?.docker_image ||
    attrs.cargo?.effective_docker_image ||
    attrs.docker_image ||
    "";

  return {
    object: "server",
    attributes: {
      id: attrs.id,
      identifier: String(attrs.id),
      uuid: String(attrs.id),
      name: attrs.name,
      status: attrs.status || "offline",
      is_owner: isOwner,
      is_suspended: suspended,
      suspended,
      node: attrs.node?.name || "",
      node_details: attrs.node ?? null,
      cargo: attrs.cargo ?? null,
      cargo_id: attrs.cargo?.id ?? null,
      limits: {
        memory: attrs.limits?.memory_mib ?? 0,
        memory_mib: attrs.limits?.memory_mib ?? 0,
        swap: 0,
        disk: attrs.limits?.disk_mib ?? 0,
        disk_mib: attrs.limits?.disk_mib ?? 0,
        io: 500,
        cpu: attrs.limits?.cpu_limit ?? 0,
        cpu_limit: attrs.limits?.cpu_limit ?? 0,
      },
      feature_limits: {
        databases: attrs.feature_limits?.database_limit ?? 0,
        database_limit: attrs.feature_limits?.database_limit ?? 0,
        allocations: attrs.feature_limits?.allocation_limit ?? 0,
        allocation_limit: attrs.feature_limits?.allocation_limit ?? null,
        backups: attrs.feature_limits?.backup_limit ?? 0,
        backup_limit: attrs.feature_limits?.backup_limit ?? 0,
      },
      allowed_power_actions: attrs.allowed_power_actions ?? {
        start: false,
        stop: false,
        restart: false,
        kill: false,
        reinstall: false,
      },
      docker_image: dockerImage,
      invocation: settings?.startup_command || "",
      startup_command_override: settings?.startup_command_override ?? null,
      last_error: attrs.last_error,
      permissions: attrs.permissions ?? [],
      sftp_details: sftpDetails,
      relationships: {
        allocations: {
          object: "list",
          data: adaptedAllocations,
        },
      },
      created_at: attrs.created_at,
      updated_at: attrs.updated_at,
    },
    meta: {
      is_server_owner: isOwner,
      isOwner,
      user_permissions: attrs.permissions ?? [],
    },
  };
}

export function adaptFileEntry(entry: SkyportFileEntry): AdaptedFileObject {
  const isoModified =
    typeof entry.last_modified_at === "number" && entry.last_modified_at > 0
      ? new Date(entry.last_modified_at * 1000).toISOString()
      : null;
  const size = typeof entry.size_bytes === "number" ? entry.size_bytes : 0;
  const perms = entry.permissions || (entry.kind === "directory" ? "755" : "644");

  return {
    object: "file_object",
    attributes: {
      name: entry.name,
      kind: entry.kind,
      path: entry.path,
      mode: perms,
      permissions: perms,
      mode_bits: perms,
      size,
      size_bytes: size,
      is_file: entry.kind === "file",
      is_symlink: false,
      mimetype: inferMimeType(entry.name, entry.kind),
      created_at: isoModified,
      modified_at: isoModified,
    },
  };
}

export function adaptBackup(envelope: SkyportResourceEnvelope<SkyportBackupAttributes>): AdaptedBackup {
  const attrs = envelope.attributes;
  const bytes = typeof attrs.size_bytes === "number" ? attrs.size_bytes : 0;
  return {
    object: "backup",
    attributes: {
      id: attrs.id,
      uuid: String(attrs.id),
      backup_uuid: attrs.uuid,
      name: attrs.name,
      bytes,
      size_bytes: bytes,
      checksum: attrs.checksum,
      status: attrs.status,
      error: attrs.error,
      is_successful: attrs.status === "completed",
      is_locked: false,
      completed_at: attrs.completed_at,
      created_at: attrs.created_at,
      updated_at: attrs.updated_at,
    },
  };
}

export function adaptSubuser(envelope: SkyportResourceEnvelope<SkyportSubuserAttributes>): AdaptedSubuser {
  const attrs = envelope.attributes;
  const localPart = attrs.email.includes("@") ? attrs.email.split("@")[0] : attrs.email;
  return {
    object: "server_subuser",
    attributes: {
      id: attrs.id,
      uuid: String(attrs.id),
      email: attrs.email,
      username: localPart || attrs.email,
      permissions: Array.isArray(attrs.permissions) ? attrs.permissions : [],
      created_at: attrs.created_at,
      updated_at: attrs.updated_at,
    },
  };
}

export function adaptCargoVariables(
  cargoVariables: SkyportCargoVariable[],
  serverValues: Record<string, string>,
): AdaptedVariableObject[] {
  return cargoVariables
    .filter((v) => v.user_viewable !== false)
    .map((v) => {
      const defaultValue = v.default_value ?? "";
      const serverValue =
        serverValues[v.env_variable] !== undefined
          ? String(serverValues[v.env_variable])
          : defaultValue;
      return {
        object: "egg_variable",
        attributes: {
          name: v.name || v.env_variable,
          description: v.description || "",
          env_variable: v.env_variable,
          default_value: defaultValue,
          server_value: serverValue,
          is_editable: v.user_editable !== false,
          rules: v.rules || "",
        },
      };
    });
}

/**
 * Keeps only environment values customers may see. Keys without a Cargo definition
 * are dropped too, matching what adaptCargoVariables exposes.
 */
export function filterViewableEnvironment(
  environment: Record<string, string>,
  cargoVariables: SkyportCargoVariable[],
): Record<string, string> {
  const viewableKeys = new Set(
    cargoVariables.filter((v) => v.user_viewable !== false).map((v) => v.env_variable),
  );
  return Object.fromEntries(Object.entries(environment).filter(([key]) => viewableKeys.has(key)));
}

export function getDefaultCargoDockerImage(cargo: SkyportCargoAttributes): string {
  const images = cargo.docker_images ? Object.values(cargo.docker_images) : [];
  return images[0] || "";
}

export function getDefaultCargoEnvironment(cargo: SkyportCargoAttributes): Record<string, string> {
  const env: Record<string, string> = {};
  for (const variable of cargo.variables || []) {
    if (variable.env_variable) {
      env[variable.env_variable] = variable.default_value ?? "";
    }
  }
  return env;
}

export function adaptNode(
  envelope: SkyportResourceEnvelope<SkyportNodeAttributes>,
  allocatedResources?: { memory: number; disk: number },
): {
  object: "node";
  attributes: SkyportNodeAttributes & {
    memory: number;
    disk: number;
    allocated_resources: { memory: number; disk: number };
  };
} {
  const attrs = envelope.attributes;
  return {
    object: "node",
    attributes: {
      ...attrs,
      memory: 0,
      disk: 0,
      allocated_resources: allocatedResources ?? { memory: 0, disk: 0 },
    },
  };
}
