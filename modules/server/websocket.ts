/* --------------------------------------------- */
/* websocket                                     */
/* --------------------------------------------- */

import crypto from "node:crypto";
import express from "express";
import type { Application, Request, Response } from "express";
import WebSocket, { type RawData } from "ws";
import type { PrismaClient } from "../../generated/sqlite-client/index.js";
import { validate, schemas } from "../../handlers/validate.ts";
import createAuthz, { type AuthzRequest } from "../../handlers/authz.ts";
import loadConfig from "../../handlers/config.ts";
import {
  isAuthenticated,
  requireServerPermission,
  SERVER_ID_REGEX,
} from "./core.ts";
import {
  fetchWebSocketCredentials,
  invalidateWebSocketCredentials,
} from "./websocketCredentials.ts";
import { isServerSuspended } from "../../handlers/suspensions.ts";
import { extractSkyportError } from "../../handlers/skyportRuntime.ts";

interface WsTicketPayload {
  serverId: string;
  userId: string;
  exp: number;
}

type WsCapableApplication = Application & {
  ws?: (path: string, handler: (ws: WebSocket, req: Request) => void | Promise<void>) => unknown;
};

const WS_TICKET_TTL_MS = 2 * 60 * 1000;
const MAX_PENDING_CLIENT_MESSAGES = 64;
const WS_HEARTBEAT_INTERVAL_MS = 30_000;
const DEV_LOCAL_ORIGIN_PATTERN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
const EPHEMERAL_FALLBACK_SECRET = crypto.randomBytes(32).toString("hex");

function getSigningSecret(): string {
  try {
    const cfg = loadConfig("./config.toml") as { website?: { secret?: string } };
    if (typeof cfg?.website?.secret === "string" && cfg.website.secret.length > 0) {
      return cfg.website.secret;
    }
  } catch {
    // Fall back to ephemeral secret in tests without config.toml
  }
  return EPHEMERAL_FALLBACK_SECRET;
}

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

function signWsTicket(payload: WsTicketPayload, secret: string): string {
  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = crypto
    .createHmac("sha256", secret)
    .update(encodedPayload)
    .digest("base64url");
  return `${encodedPayload}.${signature}`;
}

function verifyWsTicket(token: string, secret: string): WsTicketPayload | null {
  const dotIdx = token.indexOf(".");
  if (dotIdx <= 0 || dotIdx === token.length - 1) {
    return null;
  }

  const encodedPayload = token.slice(0, dotIdx);
  const providedSig = token.slice(dotIdx + 1);
  const expectedSig = crypto
    .createHmac("sha256", secret)
    .update(encodedPayload)
    .digest("base64url");

  const providedBuf = Buffer.from(providedSig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (
    providedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(providedBuf, expectedBuf)
  ) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(encodedPayload, "base64url").toString("utf8"),
    ) as Partial<WsTicketPayload>;
    if (
      typeof parsed.serverId !== "string" ||
      typeof parsed.userId !== "string" ||
      typeof parsed.exp !== "number" ||
      !Number.isFinite(parsed.exp) ||
      parsed.exp <= Date.now()
    ) {
      return null;
    }
    return {
      serverId: parsed.serverId,
      userId: parsed.userId,
      exp: parsed.exp,
    };
  } catch {
    return null;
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
): Promise<{ authorized: boolean; canonicalServerId: string; statusCode: number; reason: string }> {
  const authz = db ? createAuthz(db) : null;
  const rawTicket = typeof req.query?.ticket === "string" ? req.query.ticket : "";

  if (rawTicket) {
    const ticket = verifyWsTicket(rawTicket, getSigningSecret());
    if (ticket && ticket.serverId === rawServerId) {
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
      };
    }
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
  const wsRelayEnabled = typeof wsApp.ws === "function";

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

    const authResult = await authorizeWsProxySession(req, db, rawServerId);
    if (!authResult.authorized) {
      safeCloseWs(clientWs, authResult.statusCode, authResult.reason);
      return;
    }

    const serverId = authResult.canonicalServerId;
    const pendingClientMessages: Array<{ data: RawData; isBinary: boolean }> = [];
    let upstreamWs: WebSocket | null = null;
    let closed = false;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      pendingClientMessages.length = 0;
    };

    clientWs.on("message", (data: RawData, isBinary: boolean) => {
      if (closed) return;
      if (upstreamWs && upstreamWs.readyState === WebSocket.OPEN) {
        upstreamWs.send(data, { binary: isBinary });
        return;
      }
      if (pendingClientMessages.length < MAX_PENDING_CLIENT_MESSAGES) {
        pendingClientMessages.push({ data, isBinary });
      }
    });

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
        while (pendingClientMessages.length > 0 && upstreamWs.readyState === WebSocket.OPEN) {
          const item = pendingClientMessages.shift();
          if (item) {
            upstreamWs.send(item.data, { binary: item.isBinary });
          }
        }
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
          if (text.includes("token expiring") || text.includes("token expired")) {
            try {
              const parsed = JSON.parse(text) as { event?: string };
              if (parsed.event === "token expiring" || parsed.event === "token expired") {
                invalidateWebSocketCredentials(serverId);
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

        const responseData = await fetchWebSocketCredentials({ serverId });
        const host = req.get("host");
        if (wsRelayEnabled && host) {
          const userId = String(authz.getSessionUser(req)?.id || authz.getPanelUser(req)?.id || "");
          const wsProto = isRequestSecure(req) ? "wss" : "ws";
          const ticket = signWsTicket(
            {
              serverId,
              userId,
              exp: Date.now() + WS_TICKET_TTL_MS,
            },
            getSigningSecret(),
          );
          const relaySocket = `${wsProto}://${host}/ws/server/${encodeURIComponent(serverId)}?ticket=${encodeURIComponent(ticket)}`;
          const proxiedCredentials = {
            ...responseData.data,
            socket: relaySocket,
          };
          return res.json({
            ...responseData,
            data: proxiedCredentials,
            attributes: proxiedCredentials,
          });
        }

        res.json(responseData);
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
