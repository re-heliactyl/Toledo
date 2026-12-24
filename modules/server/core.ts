/* --------------------------------------------- */
/* core                                          */
/* --------------------------------------------- */

import WebSocket from "ws";
import path from "path";
import dbClient from "../../db.ts";
import { LRUCache } from "lru-cache";
import createAuthz from "../../handlers/authz.ts";
import {
  skyport,
  adaptApplicationServer,
  adaptSubuser,
} from "../../handlers/skyportRuntime.ts";
import {
  fetchWebSocketCredentials,
  invalidateWebSocketCredentials,
} from "./websocketCredentials.ts";
import type { Application, NextFunction, Request, Response } from "express";
import type { PrismaClient } from "../../generated/sqlite-client/index.js";

export type AdaptedServer = ReturnType<typeof adaptApplicationServer>;
export type AdaptedSubuser = ReturnType<typeof adaptSubuser>;
type AuthzHandler = ReturnType<typeof createAuthz>;

export interface ServerSubuserList extends Array<AdaptedSubuser> {
  clientServerId?: string;
  fetchOk?: boolean;
}

export interface SubuserPermissionResult {
  isSubuser: boolean;
  fetchOk: boolean;
  permissions: string[];
  serverIdentifier: string;
}

interface ServerAttrLike {
  id?: string | number | null;
  identifier?: string | null;
  uuid?: string | null;
}

interface PanelUserLike {
  id?: string | number;
  email?: string | null;
}

declare global {
  namespace Express {
    interface Request {
      isOwner?: boolean;
      serverPermissions?: string[];
      serverIdentifier?: string;
      serverNumericId?: number | null;
      matchedServer?: AdaptedServer | null;
    }
  }
}

let db: PrismaClient | undefined;
const userServersCache = new LRUCache<string, AdaptedServer[]>({ max: 2000, ttl: 60_000 });
const serverSubusersCache = new LRUCache<string, ServerSubuserList>({ max: 2000, ttl: 60_000 });
let authz: AuthzHandler | null = null;

export function invalidateServerAccessCache(serverId: string | number | null | undefined): void {
  if (!serverId) {
    return;
  }

  serverSubusersCache.delete(`server_subusers_${serverId}`);
}

export const workflowsFilePath = path.join(import.meta.dirname, "../../storage/workflows.json");

/* --------------------------------------------- */
/* Heliactyl Next Module                         */
/* --------------------------------------------- */
export const HeliactylModule = {
  name: "Server -> Core",
  version: "1.2.0",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Core server authorization, caching, and Skyport daemon WebSocket helpers",
  author: {
    name: "Matt James",
    email: "me@ether.pizza",
    url: "https://ether.pizza",
  },
  contributors: [
    {
      name: "aachul123",
      email: "ludo@overnode.fr",
      url: "https://achul123.pages.dev/",
    },
  ],
  dependencies: [],
  permissions: [],
  routes: [],
  config: {},
  hooks: [],
  tags: ["core"],
  license: "MIT",
};

function ensureAuthz(): AuthzHandler | null {
  if (!db) {
    db = dbClient;
  }

  if (!authz && db) {
    authz = createAuthz(db);
  }

  return authz;
}

// Middleware for authentication check
export const isAuthenticated = (req: Request, res: Response, next: NextFunction): unknown => {
  const authzHandler = ensureAuthz();

  if (!authzHandler) {
    return res.status(500).json({ error: "Authentication handler is not initialized" });
  }

  return authzHandler.requirePanelSession(req, res, next);
};

// Server ID validation pattern: integer ID (Skyport native), 8-char hex ID, or standard UUID
export const SERVER_ID_REGEX =
  /^(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|\d+)$/;

// Exact comparison function for server IDs without splitting on '-'
export function matchServerId(
  serverAttr: ServerAttrLike | null | undefined,
  targetId: string | number | null | undefined,
): boolean {
  if (!serverAttr || !targetId) return false;
  const target = String(targetId).trim().toLowerCase();
  const internalId =
    serverAttr.id !== undefined && serverAttr.id !== null ? String(serverAttr.id) : "";
  const identifier = serverAttr.identifier ? String(serverAttr.identifier).toLowerCase() : "";
  const uuid = serverAttr.uuid ? String(serverAttr.uuid).toLowerCase() : "";
  return target === identifier || target === uuid || target === internalId;
}

// Find server owned by user via Skyport Application API
export async function findOwnedServer(
  panelUser: PanelUserLike | null | undefined,
  serverId: string | number,
): Promise<AdaptedServer | null> {
  if (!panelUser?.id || !serverId) return null;
  const target = String(serverId).trim().toLowerCase();
  const cacheKey = `user_servers_${panelUser.id}`;
  let ownedServers = userServersCache.get(cacheKey);

  if (!ownedServers) {
    const rawServers = await skyport.application.servers.listByUser(
      panelUser.id,
      "node,cargo,allocation",
    );
    ownedServers = rawServers.map((envelope) => adaptApplicationServer(envelope));
    userServersCache.set(cacheKey, ownedServers);
  }

  return (
    ownedServers.find((s) =>
      matchServerId((s.attributes || s) as ServerAttrLike, target),
    ) || null
  );
}

// Check if a Skyport user is the actual owner of a server via Application API
// Uses serverCache (60s TTL) - same cache as isServerOwner middleware.
export async function checkIsServerOwner(
  panelUser: PanelUserLike | null | undefined,
  serverId: string | number,
): Promise<boolean> {
  try {
    const server = await findOwnedServer(panelUser, serverId);
    return Boolean(server);
  } catch (error) {
    console.error("Error fetching fresh server data from Skyport:", error);
    return false;
  }
}

// Invalidate the ownership cache for a given user
export async function invalidateOwnershipCache(
  userIdOrSkyportId: string | number | null | undefined,
): Promise<void> {
  if (!userIdOrSkyportId) return;
  userServersCache.delete(`user_servers_${userIdOrSkyportId}`);

  try {
    const activeDb = db || dbClient;
    const user = await activeDb.user.findUnique({
      where: { id: String(userIdOrSkyportId) },
      select: { skyportId: true },
    });
    if (user?.skyportId) {
      userServersCache.delete(`user_servers_${user.skyportId}`);
    }
  } catch {
    // Ignore db lookup failures when db is not initialized
  }
}

// Fetch subusers for a server directly from Skyport Client API
export async function fetchServerSubusers(serverId: string | number): Promise<ServerSubuserList> {
  const key = String(serverId);
  const cacheKey = `server_subusers_${key}`;
  const cached = serverSubusersCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  try {
    const rawSubusers = await skyport.client.subusers.listAll(key);
    const serverUsers: ServerSubuserList = rawSubusers.map((entry) => adaptSubuser(entry));
    serverUsers.clientServerId = key;
    serverUsers.fetchOk = true;
    serverSubusersCache.set(cacheKey, serverUsers);
    return serverUsers;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("Error fetching server subusers from Skyport:", message);
    const empty: ServerSubuserList = [];
    empty.clientServerId = key;
    empty.fetchOk = false;
    return empty;
  }
}

// True when the panel account belongs to a local user who never proved control of their email.
// Invitations are keyed by email, so such an account must not receive any.
export async function hasUnverifiedEmail(
  panelUserId: string | number | null | undefined,
): Promise<boolean> {
  const skyportId = Number(panelUserId);
  if (!Number.isInteger(skyportId) || skyportId <= 0) return false;
  const user = await (db || dbClient).user.findUnique({
    where: { skyportId },
    select: { emailVerified: true },
  });
  return user?.emailVerified === false;
}

// Match subuser against Skyport server users (email-keyed) and return permissions
export async function fetchSubuserPermissions(
  panelUser: PanelUserLike | null | undefined,
  serverId: string | number,
): Promise<SubuserPermissionResult> {
  const subusers = await fetchServerSubusers(serverId);
  const panelEmail = panelUser?.email ? String(panelUser.email).trim().toLowerCase() : "";

  const matched = subusers.find((u) => {
    const attr = u.attributes;
    const attrEmail = attr?.email ? String(attr.email).trim().toLowerCase() : "";
    return Boolean(panelEmail && attrEmail && attrEmail === panelEmail);
  });

  if (matched && !(await hasUnverifiedEmail(panelUser?.id))) {
    return {
      isSubuser: true,
      fetchOk: Boolean(subusers.fetchOk),
      permissions: Array.isArray(matched.attributes?.permissions)
        ? matched.attributes.permissions
        : [],
      serverIdentifier: subusers.clientServerId || String(serverId),
    };
  }
  return {
    isSubuser: false,
    fetchOk: Boolean(subusers.fetchOk),
    permissions: [],
    serverIdentifier: subusers.clientServerId || String(serverId),
  };
}

function extractServerId(req: Request): string | undefined {
  const candidates = [
    req.params.id,
    req.params.serverId,
    req.params.instanceId,
    req.params.idOrIdentifier,
    req.query?.id,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.length > 0) {
      return candidate;
    }
    if (Array.isArray(candidate) && typeof candidate[0] === "string" && candidate[0].length > 0) {
      return candidate[0];
    }
  }
  return undefined;
}

// Server ownership & subuser access middleware backed by Skyport Application & Client APIs
export const ownsServer = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<unknown> => {
  try {
    const serverId = extractServerId(req);
    if (!serverId) {
      return res.status(400).json({ error: "No server ID provided" });
    }

    if (!SERVER_ID_REGEX.test(String(serverId))) {
      return res.status(400).json({ error: "Invalid server ID format" });
    }

    const authzHandler = ensureAuthz();

    if (!authzHandler) {
      return res.status(500).json({ error: "Authentication handler is not initialized" });
    }

    if (!authzHandler.hasPanelSession(req) || !authzHandler.hasUserSession(req)) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const panelUser = authzHandler.getPanelUser(req);
    const sessionUser = authzHandler.getSessionUser(req);

    // FIRST CHECK: Verify ownership via Skyport Application API
    let ownedServer: AdaptedServer | null = null;
    try {
      ownedServer = await findOwnedServer(panelUser, serverId);
    } catch (error) {
      console.error("Error fetching fresh server data from Skyport:", error);
    }

    if (ownedServer) {
      req.isOwner = true;
      req.serverPermissions = ["*"];
      const canonicalIdentifier = ownedServer.attributes?.identifier || String(serverId);
      req.serverIdentifier = canonicalIdentifier;
      req.serverNumericId = ownedServer.attributes?.id ?? null;
      req.matchedServer = ownedServer;
      if (req.params) {
        if (req.params.id) req.params.id = canonicalIdentifier;
        if (req.params.serverId) req.params.serverId = canonicalIdentifier;
      }
      return next();
    }

    // FORCE CHECK
    const activeDb = db || dbClient;
    if (sessionUser?.id) {
      try {
        const forced = await activeDb.subuserServer.findFirst({
          where: { serverId: String(serverId), userId: sessionUser.id, source: "forced" },
        });
        if (forced) {
          req.isOwner = true;
          req.serverPermissions = ["*"];
          const normalizedId = /^\d+$/.test(String(serverId))
            ? String(Number(serverId))
            : String(serverId);
          req.serverIdentifier = normalizedId;
          return next();
        }
      } catch (error) {
        console.error("Error checking force access:", error);
      }
    }

    // SUBUSER CHECK: Retrieve granular permissions from Skyport
    const subuserResult = await fetchSubuserPermissions(panelUser, serverId);
    if (subuserResult.isSubuser) {
      req.isOwner = false;
      req.serverPermissions = subuserResult.permissions;
      const rawId = subuserResult.serverIdentifier || String(serverId);
      const canonicalIdentifier = /^\d+$/.test(String(rawId))
        ? String(Number(rawId))
        : String(rawId);
      req.serverIdentifier = canonicalIdentifier;
      if (req.params) {
        if (req.params.id) req.params.id = canonicalIdentifier;
        if (req.params.serverId) req.params.serverId = canonicalIdentifier;
      }
      return next();
    }

    // Prune stale local subuser rows when Skyport authoritatively reports non-membership
    if (subuserResult.fetchOk && sessionUser?.id) {
      try {
        const userId = sessionUser.id;
        const orConditions: Array<{ userId?: string; user?: { email: string } }> = [{ userId }];
        if (panelUser?.email) {
          orConditions.push({ user: { email: String(panelUser.email).trim().toLowerCase() } });
        }
        await activeDb.subuserServer.deleteMany({
          where: {
            serverId: String(serverId),
            source: "subuser",
            OR: orConditions,
          },
        });
      } catch (error) {
        console.error("Error pruning stale subuser access in database:", error);
      }
    }

    return res.status(403).json({ error: "You do not have permission to access this server" });
  } catch (error) {
    console.error("Error in ownsServer middleware:", error);
    return res.status(500).json({ error: "Internal server error while checking server access" });
  }
};

// Middleware that only allows the actual server owner (rejects subusers)
export const isServerOwner = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<unknown> => {
  try {
    const serverId = extractServerId(req);
    if (!serverId) {
      return res.status(400).json({ error: "No server ID provided" });
    }

    if (!SERVER_ID_REGEX.test(String(serverId))) {
      return res.status(400).json({ error: "Invalid server ID format" });
    }

    const authzHandler = ensureAuthz();

    if (!authzHandler) {
      return res.status(500).json({ error: "Authentication handler is not initialized" });
    }

    if (!authzHandler.hasPanelSession(req) || !authzHandler.hasUserSession(req)) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const panelUser = authzHandler.getPanelUser(req);

    let ownedServer: AdaptedServer | null = null;
    try {
      ownedServer = await findOwnedServer(panelUser, serverId);
    } catch (error) {
      console.error("Error verifying server ownership:", error);
      return res.status(403).json({ error: "Only the server owner can perform this action" });
    }

    if (!ownedServer) {
      return res.status(403).json({ error: "Only the server owner can perform this action" });
    }

    req.isOwner = true;
    req.serverPermissions = ["*"];
    const canonicalIdentifier = ownedServer.attributes?.identifier || String(serverId);
    req.serverIdentifier = canonicalIdentifier;
    req.matchedServer = ownedServer;
    if (req.params) {
      if (req.params.id) req.params.id = canonicalIdentifier;
      if (req.params.serverId) req.params.serverId = canonicalIdentifier;
    }
    next();
  } catch (error) {
    console.error("Error in isServerOwner middleware:", error);
    return res.status(500).json({ error: "Internal server error while checking server ownership" });
  }
};

// Bidirectional permission alias equivalences between legacy keys and Skyport canonical keys
const PERMISSION_EQUIVALENTS: Record<string, string[]> = {
  "websocket.connect": ["control.console"],
  "control.console": ["websocket.connect"],
  "file.archive": ["file.create"],
  "file.read-content": ["file.read"],
  "startup.read": ["settings.read"],
  "startup.update": ["settings.startup"],
  "control.kill": ["control.stop"],
};

export function expandPermissions(perms: string[]): Set<string> {
  const expanded = new Set(perms);
  for (const perm of perms) {
    const alts = PERMISSION_EQUIVALENTS[perm];
    if (alts) {
      for (const alt of alts) {
        expanded.add(alt);
      }
    }
  }
  return expanded;
}

// Checks a permission on a request already resolved by ownsServer / requireServerPermission
export function hasServerPermission(req: Request, permission: string): boolean {
  const perms = req.serverPermissions || [];
  return (
    req.isOwner === true ||
    perms.includes("*") ||
    perms.includes("admin") ||
    expandPermissions(perms).has(permission)
  );
}

// Middleware to require specific Skyport permission(s) for a server
export const requireServerPermission = (requiredPermission: string | string[]) => {
  return async (req: Request, res: Response, next: NextFunction): Promise<unknown> => {
    const evaluate = (): unknown => {
      const requiredList = Array.isArray(requiredPermission)
        ? requiredPermission
        : [requiredPermission];

      if (requiredList.some((permission) => hasServerPermission(req, permission))) {
        return next();
      }

      return res.status(403).json({
        error: "You do not have permission to perform this action",
        required: requiredList,
      });
    };

    if (req.isOwner === undefined || req.serverPermissions === undefined) {
      return ownsServer(req, res, (err?: unknown) => {
        if (err) return next(err);
        evaluate();
      });
    }

    return evaluate();
  };
};

interface DaemonWsMessage {
  event?: string;
  args?: unknown[];
}

// Skyport daemon WebSocket helper with automatic retry & token refresh
export async function withServerWebSocket<T>(
  serverId: string | number,
  callback: (ws: WebSocket, consoleBuffer: string[]) => Promise<T>,
  retries = 2,
): Promise<T> {
  const socketRef: { current: WebSocket | null } = { current: null };
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const credsResponse = await fetchWebSocketCredentials({ serverId });
      const { socket, token } = credsResponse.data;

      return await new Promise<T>((resolve, reject) => {
        const socketAttempt = new WebSocket(socket);
        socketRef.current = socketAttempt;
        let attemptClosed = false;
        const timeout = setTimeout(() => {
          attemptClosed = true;
          if (socketAttempt.readyState !== WebSocket.CLOSED) {
            socketAttempt.close();
          }
          reject(new Error("WebSocket operation timed out"));
        }, 10_000);

        const consoleBuffer: string[] = [];
        let authenticated = false;
        let callbackStarted = false;

        socketAttempt.on("error", (error) => {
          attemptClosed = true;
          clearTimeout(timeout);
          reject(error);
        });

        socketAttempt.on("open", () => {
          socketAttempt.send(
            JSON.stringify({
              event: "auth",
              args: [token],
            }),
          );
        });

        socketAttempt.on("message", async (data) => {
          let message: DaemonWsMessage;
          try {
            message = JSON.parse(data.toString()) as DaemonWsMessage;
          } catch {
            return;
          }

          if (message.event === "auth success") {
            if (callbackStarted) {
              return;
            }

            callbackStarted = true;
            authenticated = true;
            try {
              const result = await callback(socketAttempt, consoleBuffer);
              attemptClosed = true;
              clearTimeout(timeout);
              resolve(result);
            } catch (error) {
              attemptClosed = true;
              clearTimeout(timeout);
              reject(error);
            }
          } else if (message.event === "console output" || message.event === "daemon message") {
            if (Array.isArray(message.args) && message.args.length > 0) {
              consoleBuffer.push(String(message.args[0]));
            }
          } else if (message.event === "token expiring") {
            try {
              invalidateWebSocketCredentials(serverId);
              const newCredsResponse = await fetchWebSocketCredentials({ serverId });
              if (!attemptClosed && socketAttempt.readyState === WebSocket.OPEN) {
                socketAttempt.send(
                  JSON.stringify({
                    event: "auth",
                    args: [newCredsResponse.data.token],
                  }),
                );
              }
            } catch (refreshError) {
              const msg =
                refreshError instanceof Error ? refreshError.message : String(refreshError);
              console.error("Failed to refresh Skyport WebSocket token:", msg);
            }
          }
        });

        socketAttempt.on("close", () => {
          attemptClosed = true;
          if (!authenticated) {
            clearTimeout(timeout);
            reject(new Error("WebSocket closed before authentication"));
          }
        });
      });
    } catch (error) {
      if (attempt < retries) {
        invalidateWebSocketCredentials(serverId);
        console.warn(
          `WebSocket attempt ${attempt + 1}/${retries + 1} failed for server ${serverId}, retrying...`,
        );
        await new Promise((r) => setTimeout(r, 1000 * Math.pow(2, attempt)));
        continue;
      }
      console.error(`WebSocket failed after ${retries + 1} attempts for server ${serverId}:`, error);
      throw error;
    } finally {
      if (socketRef.current && socketRef.current.readyState === WebSocket.OPEN) {
        socketRef.current.close();
      }
    }
  }
  throw new Error(`WebSocket failed after ${retries + 1} attempts for server ${serverId}`);
}

// Helper to send a console command via skyportd WebSocket and collect output
export async function sendCommandAndGetResponse(
  serverId: string | number,
  command: string,
  responseTimeout = 5000,
): Promise<string[]> {
  return withServerWebSocket(serverId, async (ws, consoleBuffer) => {
    return new Promise<string[]>((resolve) => {
      consoleBuffer.length = 0;

      ws.send(
        JSON.stringify({
          event: "send command",
          args: [command],
        }),
      );

      setTimeout(() => {
        resolve([...consoleBuffer]);
      }, responseTimeout);
    });
  });
}

export async function load(_app: Application, _db?: PrismaClient): Promise<void> {
  db = _db;
  authz = createAuthz(_db || dbClient);
}

export default {
  HeliactylModule,
  load,
  isAuthenticated,
  ownsServer,
  isServerOwner,
  expandPermissions,
  requireServerPermission,
  fetchServerSubusers,
  fetchSubuserPermissions,
  findOwnedServer,
  matchServerId,
  SERVER_ID_REGEX,
  checkIsServerOwner,
  invalidateOwnershipCache,
  invalidateServerAccessCache,
  withServerWebSocket,
  sendCommandAndGetResponse,
  workflowsFilePath,
};
