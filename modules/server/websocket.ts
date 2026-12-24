/* --------------------------------------------- */
/* websocket                                     */
/* --------------------------------------------- */

import express from "express";
import type { Application, Request, Response } from "express";
import WebSocket, { type RawData } from "ws";
import { z } from "zod";
import type { PrismaClient } from "../../generated/sqlite-client/index.js";
import { validate, schemas } from "../../handlers/validate.ts";
import createAuthz, { type AuthzRequest } from "../../handlers/authz.ts";
import loadConfig from "../../handlers/config.ts";
import {
  WS_TICKET_TTL_MS,
  consumeWsTicket,
  extractWsQueryTicket,
  signWsTicket,
  verifyWsTicket,
} from "../../handlers/wsTicket.ts";
import {
  expandPermissions,
  isAuthenticated,
  requireServerPermission,
  SERVER_ID_REGEX,
} from "./core.ts";
import { POWER_SIGNAL_PERMISSIONS, type PowerSignal } from "./power.ts";
import {
  fetchWebSocketCredentials,
  invalidateWebSocketCredentials,
} from "./websocketCredentials.ts";
import { isServerSuspended } from "../../handlers/suspensions.ts";
import { isServerExpired, SERVER_EXPIRED_MESSAGE } from "./renewals.ts";
import { extractSkyportError } from "../../handlers/skyportRuntime.ts";

const relaySignalSchema = z.enum(["start", "stop", "restart", "kill", "reinstall"]);
type RelaySignal = z.infer<typeof relaySignalSchema>;

/** Who is behind a relay socket and which daemon "set state" signals they may send. */
interface RelayAccess {
  userId: string;
  signals: string[];
}

/** The only client events the relay understands; everything else is refused. */
const relayClientEventSchema = z.discriminatedUnion("event", [
  z.object({ event: z.literal("auth"), args: z.array(z.unknown()).default([]) }),
  z.object({ event: z.literal("send logs") }),
  z.object({ event: z.literal("send stats") }),
  z.object({ event: z.literal("send command"), args: z.tuple([z.string()]) }),
  z.object({ event: z.literal("set state"), args: z.tuple([relaySignalSchema]) }),
]);
type RelayClientEvent = z.infer<typeof relayClientEventSchema>;

type WsCapableApplication = Application & {
  ws?: (path: string, handler: (ws: WebSocket, req: Request) => void | Promise<void>) => unknown;
};

const MAX_PENDING_CLIENT_MESSAGES = 64;
const WS_HEARTBEAT_INTERVAL_MS = 30_000;
const DEV_LOCAL_ORIGIN_PATTERN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

function getConfiguredOrigin(): string | null {
  try {
    const cfg = loadConfig("./config.toml") as { website?: { domain?: string } };
    if (typeof cfg?.website?.domain === "string" && cfg.website.domain.length > 0) {
      return new URL(cfg.website.domain).origin;
    }
  } catch {
    // Ignore invalid domain
  }
  return null;
}

function isRequestSecure(req: Request): boolean {
  const forwardedProto = req.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  return Boolean(req.secure || forwardedProto === "https" || req.protocol === "https");
}

function isAllowedWsOrigin(req: Request): boolean {
  const origin = req.headers.origin;
  if (!origin) {
    return true;
  }

  const configuredOrigin = getConfiguredOrigin();
  if (configuredOrigin && origin === configuredOrigin) {
    return true;
  }

  const host = req.get("host");
  if (host) {
    const expectedHttpOrigin = `${isRequestSecure(req) ? "https" : "http"}://${host}`;
    if (origin === expectedHttpOrigin) {
      return true;
    }
  }

  return process.env.NODE_ENV !== "production" && DEV_LOCAL_ORIGIN_PATTERN.test(origin);
}

/** Mirrors POST /power and POST /reinstall. Requires ownsServer to have run on the request. */
function getAllowedSignals(req: Request): RelaySignal[] {
  const permissions = expandPermissions(req.serverPermissions || []);
  const unrestricted = req.isOwner || permissions.has("*") || permissions.has("admin");
  const signals: RelaySignal[] = (Object.keys(POWER_SIGNAL_PERMISSIONS) as PowerSignal[]).filter(
    (signal) =>
      unrestricted || POWER_SIGNAL_PERMISSIONS[signal].some((perm) => permissions.has(perm)),
  );
  // matchedServer is only set for the actual owner, not for subusers or forced access.
  if (req.matchedServer) {
    signals.push("reinstall");
  }
  return signals;
}

function parseRelayClientEvent(data: RawData): RelayClientEvent | null {
  try {
    return relayClientEventSchema.safeParse(JSON.parse(data.toString())).data ?? null;
  } catch {
    return null;
  }
}

function sendWsEvent(ws: WebSocket | null, event: string, args: string[] = []): void {
  if (ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ event, args }));
  }
}

function sanitizeWsCloseCode(code: number | undefined): number {
  if (typeof code !== "number" || !Number.isInteger(code)) {
    return 1000;
  }
  if (code === 1000 || (code >= 3000 && code <= 4999)) {
    return code;
  }
  return 1011;
}

function safeCloseWs(ws: WebSocket | null | undefined, code?: number, reason?: string): void {
  if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
    return;
  }
  try {
    if (code !== undefined) {
      ws.close(sanitizeWsCloseCode(code), reason ? reason.slice(0, 120) : undefined);
    } else {
      ws.close();
    }
  } catch {
    try {
      ws.terminate();
    } catch {
      // Ignore already closed socket
    }
  }
}

async function authorizeWsProxySession(
  req: Request,
  db: PrismaClient | undefined,
  rawServerId: string,
): Promise<{
  authorized: boolean;
  canonicalServerId: string;
  statusCode: number;
  reason: string;
  access?: RelayAccess;
}> {
  const authz = db ? createAuthz(db) : null;
  const rawTicket = extractWsQueryTicket(req);

  if (rawTicket) {
    const ticket = consumeWsTicket(rawTicket, rawServerId);
    if (!ticket) {
      return {
        authorized: false,
        canonicalServerId: rawServerId,
        statusCode: 4001,
        reason: "Invalid or expired WebSocket ticket",
      };
    }

    if (db?.user && typeof db.user.findUnique === "function") {
      const user = await db.user
        .findUnique({
          where: { id: ticket.userId },
          select: { id: true, isBanned: true },
        })
        .catch(() => null);
      if (!user || user.isBanned) {
        return {
          authorized: false,
          canonicalServerId: rawServerId,
          statusCode: 4003,
          reason: "Account access denied",
        };
      }
    }

    if (db && (await isServerSuspended(db, rawServerId))) {
      return {
        authorized: false,
        canonicalServerId: rawServerId,
        statusCode: 4003,
        reason: "Server is suspended",
      };
    }

    return {
      authorized: true,
      canonicalServerId: rawServerId,
      statusCode: 1000,
      reason: "",
      access: { userId: ticket.userId, signals: ticket.signals },
    };
  }

  if (!authz || !authz.hasUserSession(req) || !authz.hasPanelSession(req)) {
    return {
      authorized: false,
      canonicalServerId: rawServerId,
      statusCode: 4001,
      reason: "Unauthorized",
    };
  }

  const sessReq = req as AuthzRequest;
  if (sessReq.session?.twoFactorPending) {
    return {
      authorized: false,
      canonicalServerId: rawServerId,
      statusCode: 4001,
      reason: "Two-factor verification required",
    };
  }

  let permAllowed = false;
  let permStatus = 403;
  let permError = "You do not have permission to access this server";
  const permMiddleware = requireServerPermission(["websocket.connect", "control.console"]);
  const fakeRes = {
    status(code: number) {
      permStatus = code;
      return {
        json(payload?: { error?: string }) {
          if (payload?.error) {
            permError = payload.error;
          }
          return fakeRes;
        },
      };
    },
  } as unknown as Response;

  await new Promise<void>((resolve) => {
    void permMiddleware(req, fakeRes, (err?: unknown) => {
      if (!err) {
        permAllowed = true;
      }
      resolve();
    });
    setImmediate(() => {
      if (!permAllowed && permStatus !== 200) {
        resolve();
      }
    });
  });

  if (!permAllowed) {
    return {
      authorized: false,
      canonicalServerId: rawServerId,
      statusCode: permStatus === 401 ? 4001 : 4003,
      reason: permError,
    };
  }

  const canonicalServerId = req.serverIdentifier || rawServerId;
  if (db && (await isServerSuspended(db, [canonicalServerId, req.serverNumericId]))) {
    return {
      authorized: false,
      canonicalServerId,
      statusCode: 4003,
      reason: "Server is suspended",
    };
  }

  return {
    authorized: true,
    canonicalServerId,
    statusCode: 1000,
    reason: "",
    access: {
      userId: String(authz.getSessionUser(req)?.id || authz.getPanelUser(req)?.id || ""),
      signals: getAllowedSignals(req),
    },
  };
}

/* --------------------------------------------- */
/* Heliactyl Next Module                         */
/* --------------------------------------------- */
export const HeliactylModule = {
  name: "Server -> WebSocket",
  version: "1.3.0",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Skyport daemon WebSocket credentials and same-origin console relay",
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
  dependencies: [{ name: "server/core", optional: false }],
  permissions: [],
  routes: [],
  config: {},
  hooks: [],
  tags: ["core"],
  license: "MIT",
};

export async function load(app: Application, db: PrismaClient): Promise<void> {
  const router = express.Router();
  const wsApp = app as WsCapableApplication;
  const authz = createAuthz(db);

  // WS /ws/server/:id - Same-origin relay to skyportd (avoids browser Origin 403 rejections and /api middleware traps)
  wsApp.ws?.("/ws/server/:id", async (clientWs: WebSocket, req: Request) => {
    if (!isAllowedWsOrigin(req)) {
      safeCloseWs(clientWs, 4003, "Origin not allowed");
      return;
    }

    const rawServerId = String(req.params.id || "").trim();
    if (!rawServerId || !SERVER_ID_REGEX.test(rawServerId)) {
      safeCloseWs(clientWs, 4004, "Invalid server ID");
      return;
    }

    // Clients send "auth" as soon as the socket opens: keep early frames until access is known.
    const earlyMessages: RawData[] = [];
    const keepEarlyMessage = (data: RawData): void => {
      if (earlyMessages.length < MAX_PENDING_CLIENT_MESSAGES) earlyMessages.push(data);
    };
    clientWs.on("message", keepEarlyMessage);
    const authResult = await authorizeWsProxySession(req, db, rawServerId);
    clientWs.off("message", keepEarlyMessage);
    if (!authResult.authorized || !authResult.access) {
      safeCloseWs(clientWs, authResult.statusCode, authResult.reason);
      return;
    }

    const serverId = authResult.canonicalServerId;
    let access = authResult.access;
    const pendingClientEvents: RelayClientEvent[] = [];
    let upstreamWs: WebSocket | null = null;
    let upstreamReady = false;
    let renewalNeeded = false;
    let draining = false;
    let closed = false;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      pendingClientEvents.length = 0;
    };

    // The relay holds the daemon token, so a client "auth" only proves continued access:
    // renewing the daemon session requires a new ticket from the permission-checked HTTP route.
    const handleAuthEvent = async (token: unknown): Promise<void> => {
      const ticket = typeof token === "string" ? verifyWsTicket(token) : null;
      const isFresh = ticket?.serverId === serverId && ticket.userId === access.userId;
      if (ticket && isFresh) {
        access = { userId: ticket.userId, signals: ticket.signals };
      }
      if (!renewalNeeded) {
        sendWsEvent(clientWs, "auth success");
        return;
      }
      if (!isFresh || !consumeWsTicket(String(token), serverId)) {
        sendWsEvent(clientWs, "jwt error", ["Authentication failed."]);
        return;
      }
      try {
        const creds = await fetchWebSocketCredentials({ serverId });
        sendWsEvent(upstreamWs, "auth", [creds.data.token]);
      } catch (error) {
        console.error(
          `Failed to renew daemon session for server ${serverId}:`,
          extractSkyportError(error).message,
        );
        sendWsEvent(clientWs, "daemon error", ["Failed to renew the console session."]);
      }
    };

    // Console access is already required to open the relay or obtain a ticket, so only
    // power signals need their own permission. Frames are rebuilt, never forwarded as received.
    const handleClientEvent = async (message: RelayClientEvent): Promise<void> => {
      if (message.event === "auth") {
        await handleAuthEvent(message.args[0]);
        return;
      }
      if (message.event === "send logs" || message.event === "send stats") {
        sendWsEvent(upstreamWs, message.event);
        return;
      }

      const [value] = message.args;
      if (message.event === "set state" && !access.signals.some((signal) => signal === value)) {
        sendWsEvent(clientWs, "daemon error", [
          "You do not have permission to perform this power action",
        ]);
        return;
      }
      const allowedWhileSuspended =
        message.event === "set state" && (value === "stop" || value === "kill");
      if (!allowedWhileSuspended && (await isServerSuspended(db, serverId))) {
        sendWsEvent(clientWs, "daemon error", ["Server is suspended"]);
        return;
      }
      const startsServer =
        message.event === "set state" && (value === "start" || value === "restart");
      if (startsServer && (await isServerExpired(db, serverId))) {
        sendWsEvent(clientWs, "daemon error", [SERVER_EXPIRED_MESSAGE]);
        return;
      }
      if (!closed) {
        sendWsEvent(upstreamWs, message.event, [value]);
      }
    };

    // Handles events one at a time so commands keep their order across async checks.
    const drainClientEvents = async (): Promise<void> => {
      if (draining) return;
      draining = true;
      while (upstreamReady && !closed) {
        const message = pendingClientEvents.shift();
        if (!message) break;
        await handleClientEvent(message);
      }
      draining = false;
    };

    const handleClientMessage = (data: RawData): void => {
      if (closed) return;
      const message = parseRelayClientEvent(data);
      if (!message) {
        sendWsEvent(clientWs, "daemon error", ["Unsupported websocket event"]);
        return;
      }
      if (pendingClientEvents.length < MAX_PENDING_CLIENT_MESSAGES) {
        pendingClientEvents.push(message);
        void drainClientEvents();
      }
    };
    earlyMessages.forEach(handleClientMessage);
    clientWs.on("message", handleClientMessage);

    clientWs.on("close", (code: number, reason: Buffer) => {
      cleanup();
      safeCloseWs(upstreamWs, code, reason?.toString("utf8"));
    });

    clientWs.on("error", () => {
      cleanup();
      safeCloseWs(upstreamWs, 1011, "Client socket error");
    });

    try {
      const creds = await fetchWebSocketCredentials({ serverId });
      if (closed || clientWs.readyState !== WebSocket.OPEN) {
        return;
      }

      const upstreamUrl = creds.data.socket;
      if (!upstreamUrl) {
        safeCloseWs(clientWs, 1011, "Missing upstream WebSocket URL");
        return;
      }

      // Connect server-side without a browser Origin header so skyportd accepts panels on separate domains.
      upstreamWs = new WebSocket(upstreamUrl);

      upstreamWs.on("open", () => {
        if (closed || !upstreamWs || clientWs.readyState !== WebSocket.OPEN) {
          safeCloseWs(upstreamWs, 1000);
          return;
        }
        sendWsEvent(upstreamWs, "auth", [creds.data.token]);
        heartbeatTimer = setInterval(() => {
          if (clientWs.readyState === WebSocket.OPEN) {
            clientWs.ping();
          }
          if (upstreamWs?.readyState === WebSocket.OPEN) {
            upstreamWs.ping();
          }
        }, WS_HEARTBEAT_INTERVAL_MS);
      });

      upstreamWs.on("message", (data: RawData, isBinary: boolean) => {
        if (closed || clientWs.readyState !== WebSocket.OPEN) {
          return;
        }
        if (!isBinary) {
          const text = typeof data === "string" ? data : data.toString("utf8");
          if (
            text.includes("token expiring") ||
            text.includes("token expired") ||
            text.includes("auth success")
          ) {
            try {
              const parsed = JSON.parse(text) as { event?: string };
              if (parsed.event === "token expiring" || parsed.event === "token expired") {
                renewalNeeded = true;
                invalidateWebSocketCredentials(serverId);
              } else if (parsed.event === "auth success") {
                renewalNeeded = false;
                if (!upstreamReady) {
                  // The client gets its own "auth success" in reply to its "auth" event.
                  upstreamReady = true;
                  void drainClientEvents();
                  return;
                }
              }
            } catch {
              // Forward raw frame even if non-JSON
            }
          }
        }
        clientWs.send(data, { binary: isBinary });
      });

      upstreamWs.on("close", (code: number, reason: Buffer) => {
        cleanup();
        safeCloseWs(clientWs, code, reason?.toString("utf8"));
      });

      upstreamWs.on("error", (err: Error) => {
        console.error(`Upstream WebSocket error for server ${serverId}:`, err.message);
        if (!closed && clientWs.readyState === WebSocket.OPEN) {
          try {
            clientWs.send(
              JSON.stringify({
                event: "daemon error",
                args: ["Failed to connect to daemon console stream."],
              }),
            );
          } catch {
            // Ignore send error on closing socket
          }
        }
        cleanup();
        safeCloseWs(clientWs, 1011, "Upstream daemon connection failed");
      });
    } catch (error) {
      const extracted = extractSkyportError(error);
      console.error(`Failed to open upstream WebSocket for server ${serverId}:`, extracted.message);
      cleanup();
      safeCloseWs(clientWs, 1011, extracted.message || "Failed to connect to daemon");
    }
  });

  // GET /api/server/:id/websocket - Get WebSocket credentials for skyportd
  router.get(
    "/server/:id/websocket",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    requireServerPermission(["websocket.connect", "control.console"]),
    async (req: Request, res: Response) => {
      try {
        const serverId = req.serverIdentifier || String(req.params.id);

        if (await isServerSuspended(db, serverId)) {
          return res.status(403).json({ error: "Server is suspended" });
        }

        const host = req.get("host");
        if (!host) {
          return res.status(400).json({ error: "Missing Host header" });
        }

        const responseData = await fetchWebSocketCredentials({ serverId });
        const userId = String(authz.getSessionUser(req)?.id || authz.getPanelUser(req)?.id || "");
        const wsProto = isRequestSecure(req) ? "wss" : "ws";
        const ticket = signWsTicket({
          serverId,
          userId,
          signals: getAllowedSignals(req),
          exp: Date.now() + WS_TICKET_TTL_MS,
        });
        // The daemon token carries the operator's permissions and must never reach a client:
        // "token" is the relay ticket, which clients send back in their "auth" event.
        const relayCredentials = {
          socket: `${wsProto}://${host}/ws/server/${encodeURIComponent(serverId)}?ticket=${encodeURIComponent(ticket)}`,
          token: ticket,
          expires_at: responseData.data.expires_at,
        };
        res.json({
          object: responseData.object,
          data: relayCredentials,
          attributes: relayCredentials,
        });
      } catch (error) {
        console.error("Error fetching WebSocket credentials:", error);
        const extracted = extractSkyportError(error);

        if (extracted.status === 429) {
          if (extracted.retryAfter) {
            res.set("Retry-After", String(extracted.retryAfter));
          }
          return res.status(429).json({
            error: extracted.message || "Rate limited while fetching WebSocket credentials",
          });
        }

        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  app.use("/api", router);
}

export default { HeliactylModule, load };
