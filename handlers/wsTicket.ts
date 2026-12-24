import crypto from "node:crypto";
import type { Request } from "express";
import loadConfig from "./config.ts";

export interface WsTicketPayload {
  serverId: string;
  userId: string;
  /** Session that requested the ticket: the relay ends when it is revoked. */
  sessionId: string;
  exp: number;
  jti: string;
}

export const WS_TICKET_TTL_MS = 60 * 1000;

const EPHEMERAL_FALLBACK_SECRET = crypto.randomBytes(32).toString("hex");
const SERVER_WS_PATH_REGEX = /^\/ws\/server\/([^/]+?)(?:\/\.websocket|\/)?$/;
const PRUNE_THRESHOLD = 1024;

// Tracks consumed single-use ticket IDs until their expiration timestamp.
const consumedTickets = new Map<string, number>();

export function getWsTicketSigningSecret(): string {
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

function pruneConsumedTickets(now: number): void {
  for (const [jti, exp] of consumedTickets) {
    if (exp <= now) {
      consumedTickets.delete(jti);
    }
  }
}

export function signWsTicket(
  payload: { serverId: string; userId: string; sessionId: string; exp?: number; jti?: string },
  secret: string = getWsTicketSigningSecret(),
): string {
  const fullPayload: WsTicketPayload = {
    serverId: payload.serverId,
    userId: payload.userId,
    sessionId: payload.sessionId,
    exp: payload.exp ?? Date.now() + WS_TICKET_TTL_MS,
    jti: payload.jti ?? crypto.randomBytes(16).toString("base64url"),
  };
  const encodedPayload = Buffer.from(JSON.stringify(fullPayload), "utf8").toString("base64url");
  const signature = crypto
    .createHmac("sha256", secret)
    .update(encodedPayload)
    .digest("base64url");
  return `${encodedPayload}.${signature}`;
}

export function verifyWsTicket(
  token: string,
  secret: string = getWsTicketSigningSecret(),
): WsTicketPayload | null {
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
      parsed.serverId.length === 0 ||
      typeof parsed.userId !== "string" ||
      parsed.userId.length === 0 ||
      typeof parsed.sessionId !== "string" ||
      parsed.sessionId.length === 0 ||
      typeof parsed.jti !== "string" ||
      parsed.jti.length === 0 ||
      typeof parsed.exp !== "number" ||
      !Number.isFinite(parsed.exp) ||
      parsed.exp <= Date.now()
    ) {
      return null;
    }
    return {
      serverId: parsed.serverId,
      userId: parsed.userId,
      sessionId: parsed.sessionId,
      exp: parsed.exp,
      jti: parsed.jti,
    };
  } catch {
    return null;
  }
}

export function extractServerWsPathId(reqPath: string): string | null {
  const match = SERVER_WS_PATH_REGEX.exec(reqPath);
  if (!match?.[1]) {
    return null;
  }
  try {
    const decoded = decodeURIComponent(match[1]);
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

export function extractWsQueryTicket(req: Request): string {
  return typeof req.query?.ticket === "string" ? req.query.ticket : "";
}

/**
 * Checks whether a ticket is valid, matches the target server ID, and has not
 * been consumed yet, without consuming it (safe for pre-upgrade middleware).
 */
export function isWsTicketUsable(
  token: string,
  expectedServerId: string,
  secret: string = getWsTicketSigningSecret(),
): boolean {
  if (!token || !expectedServerId) {
    return false;
  }
  const ticket = verifyWsTicket(token, secret);
  if (!ticket || ticket.serverId !== expectedServerId) {
    return false;
  }
  const now = Date.now();
  if (consumedTickets.size > PRUNE_THRESHOLD) {
    pruneConsumedTickets(now);
  }
  const consumedExp = consumedTickets.get(ticket.jti);
  if (consumedExp !== undefined) {
    if (consumedExp > now) {
      return false;
    }
    consumedTickets.delete(ticket.jti);
  }
  return true;
}

/**
 * Verifies a ticket against the target server ID and atomically marks its jti
 * as consumed so it cannot be replayed.
 */
export function consumeWsTicket(
  token: string,
  expectedServerId: string,
  secret: string = getWsTicketSigningSecret(),
): WsTicketPayload | null {
  if (!token || !expectedServerId) {
    return null;
  }
  const ticket = verifyWsTicket(token, secret);
  if (!ticket || ticket.serverId !== expectedServerId) {
    return null;
  }
  const now = Date.now();
  if (consumedTickets.size > PRUNE_THRESHOLD) {
    pruneConsumedTickets(now);
  }
  const existingExp = consumedTickets.get(ticket.jti);
  if (existingExp !== undefined && existingExp > now) {
    return null;
  }
  consumedTickets.set(ticket.jti, ticket.exp);
  return ticket;
}

export function isAllowedServerWsTicketRequest(req: Request): boolean {
  const serverId = extractServerWsPathId(req.path || "/");
  if (!serverId) {
    return false;
  }
  const ticket = extractWsQueryTicket(req);
  if (!ticket) {
    return false;
  }
  return isWsTicketUsable(ticket, serverId);
}
