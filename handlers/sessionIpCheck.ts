import type { NextFunction, Request, Response } from "express";
import { getClientIp, areIpsEquivalent } from "./antiVpnAllowlist.ts";
import { isAllowedServerWsTicketRequest } from "./wsTicket.ts";
import loadConfig from "./config.ts";
import db from "../db.ts";

const settings = loadConfig("./config.toml");

interface SessionWithIp {
  userinfo?: { id: string };
  sessionIp?: string;
  userAgent?: string;
  createdAt?: number;
  lastActivity?: number;
  vpnBypassed?: boolean;
  destroy: (cb: (err?: unknown) => void) => void;
}

interface WsSocketLike {
  readyState?: number;
  close: (code?: number, reason?: string) => void;
}

interface RequestWithWs extends Request {
  ws?: WsSocketLike;
}

function closeWsIfPresent(req: Request, code: number, reason: string): boolean {
  const ws = (req as RequestWithWs).ws;
  if (!ws || typeof ws.close !== "function") {
    return false;
  }
  try {
    ws.close(code, reason.slice(0, 120));
  } catch {
    // Ignore already closed socket
  }
  return true;
}

// Safe endpoints that must stay reachable while a session is being
// re-validated (ban page, settings bootstrap, logout, public app info).
const ALLOWED_PATHS = new Set([
  "/",
  "/website",
  "/auth",
  "/banned",
  "/favicon.ico",
  "/api/user/logout",
  "/api/v5/state",
  "/api/v5/settings",
]);

function isAllowedRequest(req: Request): boolean {
  const reqPath = req.path || "/";

  if (ALLOWED_PATHS.has(reqPath)) return true;
  if (reqPath.startsWith("/assets/")) return true;
  if (reqPath.startsWith("/auth/")) return true;
  if (reqPath.startsWith("/api/v5/app")) return true;
  // Allow only /ws/server/:id upgrades carrying an unused, validly signed HMAC
  // ticket minted by GET /api/server/:id/websocket (which remains behind IP binding).
  // All cookie-authenticated WebSockets (/ws, /ws/app/afk, ticketless /ws/server/:id)
  // stay strictly enforced to prevent session sharing / bot bypasses.
  if (isAllowedServerWsTicketRequest(req)) return true;

  return false;
}

/**
 * With `allowExemptPaths: false` the check ignores the exempt path list. Mount that
 * variant on exempt routes that turn the current session into a new credential, such
 * as the desktop and PWA handoff consent routes.
 */
export function createSessionIpCheck({ allowExemptPaths = true } = {}) {
  return async function sessionIpCheck(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const session = (req as { session?: unknown }).session as SessionWithIp | undefined;
    if (!session?.userinfo) {
      next();
      return;
    }

    if (allowExemptPaths && isAllowedRequest(req)) {
      next();
      return;
    }

    // Force re-login for sessions created before IP binding feature
    if (!session.sessionIp) {
      session.destroy((err?: unknown) => {
        if (err) {
          if (closeWsIfPresent(req, 4001, "Session expired")) return;
          next();
          return;
        }
        if (closeWsIfPresent(req, 4001, "Session expired")) return;
        const isApiRequest = req.path.startsWith("/api/");
        if (isApiRequest) {
          res.status(401).json({
            code: "SESSION_IP_REQUIRED",
            error: "Session expired. Please login again.",
            redirectTo: "/auth",
          });
          return;
        }
        res.redirect("/auth?error=session_expired");
      });
      return;
    }

    const currentIp = getClientIp(req);
    if (!currentIp) {
      next();
      return;
    }

    if (!session.userAgent && req.headers["user-agent"]) {
      session.userAgent = req.headers["user-agent"];
    }
    if (!session.createdAt) {
      session.createdAt = Date.now();
    }
    const now = Date.now();
    if (!session.lastActivity || now - session.lastActivity > 60000) {
      session.lastActivity = now;
    }

    // Check if IP changed to an entirely different network / subnet
    if (!areIpsEquivalent(session.sessionIp, currentIp)) {
      if (session.vpnBypassed === undefined) {
        try {
          const user = await db.user.findUnique({
            where: { id: session.userinfo.id },
            select: { discordId: true, twoFactorEnabled: true },
          });

          const bypassIds = (settings.api?.client?.discord?.vpn_bypass_ids || []).map(String);
          session.vpnBypassed = Boolean(
            user?.discordId &&
              user.twoFactorEnabled &&
              bypassIds.includes(user.discordId),
          );
        } catch {
          session.vpnBypassed = false;
        }
      }

      if (session.vpnBypassed === true) {
        session.sessionIp = currentIp;
        next();
        return;
      }

      session.destroy((err?: unknown) => {
        if (err) {
          if (closeWsIfPresent(req, 4003, "Session IP changed")) return;
          next();
          return;
        }
        if (closeWsIfPresent(req, 4003, "Session IP changed")) return;

        const isApiRequest = req.path.startsWith("/api/");
        if (isApiRequest) {
          res.status(401).json({
            code: "SESSION_IP_CHANGED",
            error: "Your IP address has changed. Please login again.",
            redirectTo: "/auth",
          });
          return;
        }

        res.redirect("/auth?error=ip_changed");
      });
      return;
    } else if (session.sessionIp !== currentIp) {
      // User rotated temporary IPv6 host identifier within same /64 subnet (RFC 4941).
      // Smoothly update sessionIp without dropping the active session.
      session.sessionIp = currentIp;
    }

    next();
  };
}

export default createSessionIpCheck;
