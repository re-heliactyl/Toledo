"use strict";

/* --------------------------------------------- */
/* core                                          */
/* --------------------------------------------- */

const WebSocket = require("ws");
const path = require("path");
const dbClient = require("../../db.js");
const NodeCache = require("node-cache");
const createAuthz = require("../../handlers/authz");
const {
  skyport,
  adaptApplicationServer,
  adaptSubuser,
} = require("../../handlers/skyportRuntime");
const {
  fetchWebSocketCredentials,
  invalidateWebSocketCredentials,
} = require("./websocketCredentials");

let db;
const serverCache = new NodeCache({ stdTTL: 60 });
let authz = null;

function invalidateServerAccessCache(serverId) {
  if (!serverId) {
    return;
  }

  serverCache.del(`server_subusers_${serverId}`);
}

const workflowsFilePath = path.join(__dirname, "../../storage/workflows.json");

/* --------------------------------------------- */
/* Heliactyl Next Module                         */
/* --------------------------------------------- */
const HeliactylModule = {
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

function ensureAuthz() {
  if (!db) {
    db = dbClient;
  }

  if (!authz && db) {
    authz = createAuthz(db);
  }

  return authz;
}

// Middleware for authentication check
const isAuthenticated = (req, res, next) => {
  const authzHandler = ensureAuthz();

  if (!authzHandler) {
    return res.status(500).json({ error: "Authentication handler is not initialized" });
  }

  return authzHandler.requirePanelSession(req, res, next);
};

// Server ID validation pattern: integer ID (Skyport native), 8-char hex ID, or standard UUID
const SERVER_ID_REGEX = /^(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|\d+)$/;

// Exact comparison function for server IDs without splitting on '-'
function matchServerId(serverAttr, targetId) {
  if (!serverAttr || !targetId) return false;
  const target = String(targetId).trim().toLowerCase();
  const internalId =
    serverAttr.id !== undefined && serverAttr.id !== null ? String(serverAttr.id) : "";
  const identifier = serverAttr.identifier ? String(serverAttr.identifier).toLowerCase() : "";
  const uuid = serverAttr.uuid ? String(serverAttr.uuid).toLowerCase() : "";
  return target === identifier || target === uuid || target === internalId;
}

// Find server owned by user via Skyport Application API
async function findOwnedServer(panelUser, serverId) {
  if (!panelUser?.id || !serverId) return null;
  const target = String(serverId).trim().toLowerCase();
  const cacheKey = `user_servers_${panelUser.id}`;
  let ownedServers = serverCache.get(cacheKey);

  if (!ownedServers) {
    const rawServers = await skyport.application.servers.listByUser(
      panelUser.id,
      "node,cargo,allocation",
    );
    ownedServers = rawServers.map((envelope) => adaptApplicationServer(envelope));
    serverCache.set(cacheKey, ownedServers);
  }

  return ownedServers.find((s) => matchServerId(s.attributes || s, target)) || null;
}

// Check if a Skyport user is the actual owner of a server via Application API
// Uses serverCache (60s TTL) - same cache as isServerOwner middleware.
async function checkIsServerOwner(panelUser, serverId) {
  try {
    const server = await findOwnedServer(panelUser, serverId);
    return Boolean(server);
  } catch (error) {
    console.error("Error fetching fresh server data from Skyport:", error);
    return false;
  }
}

// Invalidate the ownership cache for a given user
async function invalidateOwnershipCache(userIdOrSkyportId) {
  if (!userIdOrSkyportId) return;
  serverCache.del(`user_servers_${userIdOrSkyportId}`);

  try {
    const activeDb = db || dbClient;
    const user = await activeDb.user.findUnique({
      where: { id: String(userIdOrSkyportId) },
      select: { skyportId: true },
    });
    if (user?.skyportId) {
      serverCache.del(`user_servers_${user.skyportId}`);
    }
  } catch {
    // Ignore db lookup failures when db is not initialized
  }
}

// Fetch subusers for a server directly from Skyport Client API
async function fetchServerSubusers(serverId) {
  const key = String(serverId);
  const cacheKey = `server_subusers_${key}`;
  let serverUsers = serverCache.get(cacheKey);
  if (serverUsers) {
    return serverUsers;
  }

  try {
    const rawSubusers = await skyport.client.subusers.listAll(key);
    serverUsers = rawSubusers.map((entry) => adaptSubuser(entry));
    serverUsers.clientServerId = key;
    serverCache.set(cacheKey, serverUsers);
    return serverUsers;
  } catch (error) {
    console.error("Error fetching server subusers from Skyport:", error.message);
    const empty = [];
    empty.clientServerId = key;
    return empty;
  }
}

// Match subuser against Skyport server users (email-keyed) and return permissions
async function fetchSubuserPermissions(panelUser, serverId) {
  const subusers = await fetchServerSubusers(serverId);
  const panelEmail = panelUser?.email ? String(panelUser.email).trim().toLowerCase() : "";

  const matched = subusers.find((u) => {
    const attr = u.attributes || {};
    const attrEmail = attr.email ? String(attr.email).trim().toLowerCase() : "";
    return Boolean(panelEmail && attrEmail && attrEmail === panelEmail);
  });

  if (matched) {
    return {
      isSubuser: true,
      permissions: Array.isArray(matched.attributes?.permissions)
        ? matched.attributes.permissions
        : [],
      serverIdentifier: subusers.clientServerId || String(serverId),
    };
  }
  return {
    isSubuser: false,
    permissions: [],
    serverIdentifier: subusers.clientServerId || String(serverId),
  };
}

// Server ownership & subuser access middleware backed by Skyport Application & Client APIs
const ownsServer = async (req, res, next) => {
  try {
    const serverId =
      req.params.id ||
      req.params.serverId ||
      req.params.instanceId ||
      req.params.idOrIdentifier ||
      req.query?.id;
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
    let ownedServer = null;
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
    try {
      const forced = await db.subuserServer.findFirst({
        where: { serverId: String(serverId), userId: sessionUser.id, source: "forced" },
      });
      if (forced) {
        req.isOwner = true;
        req.serverPermissions = ["*"];
        const normalizedId = /^\d+$/.test(String(serverId)) ? String(Number(serverId)) : String(serverId);
        req.serverIdentifier = normalizedId;
        return next();
      }
    } catch (error) {
      console.error("Error checking force access:", error);
    }

    // SUBUSER CHECK: Retrieve granular permissions from Skyport
    const subuserResult = await fetchSubuserPermissions(panelUser, serverId);
    if (subuserResult.isSubuser) {
      req.isOwner = false;
      req.serverPermissions = subuserResult.permissions;
      const rawId = subuserResult.serverIdentifier || String(serverId);
      const canonicalIdentifier = /^\d+$/.test(String(rawId)) ? String(Number(rawId)) : String(rawId);
      req.serverIdentifier = canonicalIdentifier;
      if (req.params) {
        if (req.params.id) req.params.id = canonicalIdentifier;
        if (req.params.serverId) req.params.serverId = canonicalIdentifier;
      }
      return next();
    }

    // FALLBACK DATABASE CHECK: Check if registered in local db
    let dbSubuser = false;
    try {
      const userId = sessionUser.id;
      const orConditions = [{ userId }];
      if (panelUser.email) {
        orConditions.push({ user: { email: String(panelUser.email).trim().toLowerCase() } });
      }

      const exists = await db.subuserServer.findFirst({
        where: {
          serverId: String(serverId),
          source: "subuser",
          OR: orConditions,
        },
      });
      if (exists) {
        dbSubuser = true;
      }
    } catch (error) {
      console.error("Error checking subuser access in database:", error);
    }

    if (dbSubuser) {
      req.isOwner = false;
      req.serverPermissions = subuserResult.permissions || [];
      const rawId = subuserResult.serverIdentifier || String(serverId);
      const canonicalIdentifier = /^\d+$/.test(String(rawId)) ? String(Number(rawId)) : String(rawId);
      req.serverIdentifier = canonicalIdentifier;
      if (req.params) {
        if (req.params.id) req.params.id = canonicalIdentifier;
        if (req.params.serverId) req.params.serverId = canonicalIdentifier;
      }
      return next();
    }

    return res.status(403).json({ error: "You do not have permission to access this server" });
  } catch (error) {
    console.error("Error in ownsServer middleware:", error);
    return res.status(500).json({ error: "Internal server error while checking server access" });
  }
};

// Middleware that only allows the actual server owner (rejects subusers)
const isServerOwner = async (req, res, next) => {
  try {
    const serverId =
      req.params.id ||
      req.params.serverId ||
      req.params.instanceId ||
      req.params.idOrIdentifier ||
      req.query?.id;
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

    let ownedServer = null;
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
const PERMISSION_EQUIVALENTS = {
  "websocket.connect": ["control.console"],
  "control.console": ["websocket.connect"],
  "file.archive": ["file.create"],
  "file.read-content": ["file.read"],
  "startup.read": ["settings.read"],
  "startup.update": ["settings.startup"],
  "control.kill": ["control.stop"],
};

function expandPermissions(perms) {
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

// Middleware to require specific Skyport permission(s) for a server
const requireServerPermission = (requiredPermission) => {
  return async (req, res, next) => {
    const evaluate = () => {
      if (req.isOwner) {
        return next();
      }

      const perms = req.serverPermissions || [];
      if (perms.includes("*") || perms.includes("admin")) {
        return next();
      }

      const expanded = expandPermissions(perms);
      const requiredList = Array.isArray(requiredPermission)
        ? requiredPermission
        : [requiredPermission];
      const hasPerm = requiredList.some((p) => expanded.has(p));

      if (hasPerm) {
        return next();
      }

      return res.status(403).json({
        error: "You do not have permission to perform this action",
        required: requiredList,
      });
    };

    if (req.isOwner === undefined || req.serverPermissions === undefined) {
      return ownsServer(req, res, (err) => {
        if (err) return next(err);
        evaluate();
      });
    }

    evaluate();
  };
};

// Skyport daemon WebSocket helper with automatic retry & token refresh
async function withServerWebSocket(serverId, callback, retries = 2) {
  let ws = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const credsResponse = await fetchWebSocketCredentials({ serverId });
      const { socket, token } = credsResponse.data;

      return await new Promise((resolve, reject) => {
        const socketAttempt = new WebSocket(socket);
        ws = socketAttempt;
        let attemptClosed = false;
        const timeout = setTimeout(() => {
          attemptClosed = true;
          if (socketAttempt.readyState !== WebSocket.CLOSED) {
            socketAttempt.close();
          }
          reject(new Error("WebSocket operation timed out"));
        }, 10_000);

        const consoleBuffer = [];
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
          let message;
          try {
            message = JSON.parse(data.toString());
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
              console.error("Failed to refresh Skyport WebSocket token:", refreshError.message);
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
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.close();
      }
    }
  }
}

// Helper to send a console command via skyportd WebSocket and collect output
async function sendCommandAndGetResponse(serverId, command, responseTimeout = 5000) {
  return withServerWebSocket(serverId, async (ws, consoleBuffer) => {
    return new Promise((resolve) => {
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

module.exports.load = async function (app, _db) {
  db = _db;
  authz = createAuthz(_db || dbClient);
};

module.exports = {
  HeliactylModule,
  load: module.exports.load,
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
