import geoip from "geoip-lite";
import type { Application, Request, Response } from "express";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import { validate, schemas } from "../handlers/validate.ts";
import { normalizeIp } from "../handlers/antiVpnAllowlist.ts";
import createAuthz, { type AuthzDb, type AuthzRequest } from "../handlers/authz.ts";
import {
  getStore,
  getSessionsDbPath,
  fetchActiveSessionRows,
  fetchSingleSession,
  deleteSessionRecord,
  revokeHandoffTokens,
  revokePushSubscriptions,
  type SessionPrismaLike,
} from "../handlers/sessionStore.ts";

export const HeliactylModule = {
  name: "Sessions",
  version: "1.1.2",
  api_level: 4,
  target_platform: "10.0.0",
  description: "Active session management",
  author: {
    name: "aachul123",
    email: "ludo@overnode.fr",
    url: "https://achul123.pages.dev/",
  },
  dependencies: ["geoip-lite"],
  tags: ["core"],
  license: "MIT",
};

interface SessionLocation {
  country: string | null;
  region: string | null;
  city: string | null;
}

interface SessionListEntry {
  id: string;
  isCurrent: boolean;
  ip: string | null;
  userAgent: string | null;
  createdAt: number;
  lastActivity: number;
  expiresAt: number;
  location?: SessionLocation | null;
}

interface ParsedSessionData {
  userinfo?: { id?: string | number };
  sessionIp?: string | null;
  userAgent?: string | null;
  createdAt?: number;
  lastActivity?: number;
  cookie?: {
    originalMaxAge?: number | null;
    expires?: string | Date | null;
  };
}

interface SessionsRequest extends Request {
  session: Request["session"] & {
    sessionIp?: string | null;
    userAgent?: string | null;
    createdAt?: number;
    lastActivity?: number;
  };
}

function isPrivateIp(rawIp: string | null | undefined): boolean {
  if (!rawIp) return true;
  const ip = normalizeIp(rawIp) || String(rawIp).trim();
  if (!ip) return true;
  if (ip.startsWith("127.") || ip === "::1" || ip.toLowerCase() === "localhost") return true;
  if (ip.startsWith("10.") || ip.startsWith("192.168.") || ip.startsWith("169.254.")) return true;
  if (/^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(ip)) return true;
  const lower = ip.toLowerCase();
  if (lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("fe80:")) return true;
  return false;
}

function lookupLocation(rawIp: string | null | undefined): SessionLocation | null {
  if (isPrivateIp(rawIp)) return null;
  const ip = normalizeIp(rawIp) || String(rawIp).trim();
  try {
    const geo = geoip.lookup(ip);
    if (!geo) return null;
    return {
      country: geo.country || null,
      region: geo.region || null,
      city: geo.city || null,
    };
  } catch {
    return null;
  }
}

export async function load(app: Application, db: PrismaClient): Promise<void> {
  const authz = createAuthz(db as unknown as AuthzDb);
  const sessionsDbPath = getSessionsDbPath();

  app.get(
    "/api/user/sessions",
    authz.requireSession,
    validate(schemas.emptyPayload, "query"),
    async (req: Request, res: Response) => {
      try {
        const typedReq = req as SessionsRequest;
        const sessionUser = authz.getSessionUser(req as unknown as AuthzRequest);
        if (!sessionUser) {
          return res.status(401).json({ error: "Not authenticated" });
        }
        const userId = String(sessionUser.id);
        const currentSid = req.sessionID;
        const store = getStore(
          req as unknown as Parameters<typeof getStore>[0],
          app as unknown as Parameters<typeof getStore>[1],
        );
        const now = Date.now();

        await new Promise<void>((resolve) => {
          if (typedReq.session && typeof typedReq.session.save === "function") {
            typedReq.session.save(() => resolve());
          } else {
            resolve();
          }
        });

        const rows = await fetchActiveSessionRows(
          store,
          db as unknown as SessionPrismaLike,
          sessionsDbPath,
          now,
        );

        const sessions: SessionListEntry[] = [];
        for (const row of rows) {
          let sess: ParsedSessionData;
          try {
            sess = (
              typeof row.sess === "string" ? JSON.parse(row.sess) : row.sess
            ) as ParsedSessionData;
          } catch {
            continue;
          }
          if (!sess || !sess.userinfo || String(sess.userinfo.id) !== userId) continue;

          const isCurrent = row.sid === currentSid;
          const maxAge = sess.cookie?.originalMaxAge || 7 * 24 * 60 * 60 * 1000;
          const expiredTime =
            row.expired instanceof Date ? row.expired.getTime() : Number(row.expired);
          const lastActivity =
            sess.lastActivity ||
            (expiredTime ? expiredTime - maxAge : null) ||
            sess.createdAt ||
            now;

          sessions.push({
            id: row.sid,
            isCurrent,
            ip: sess.sessionIp || (isCurrent ? typedReq.session.sessionIp || null : null),
            userAgent:
              sess.userAgent ||
              (isCurrent ? typedReq.session.userAgent || req.headers["user-agent"] || null : null),
            createdAt: sess.createdAt || lastActivity || now,
            lastActivity: isCurrent ? typedReq.session.lastActivity || now : lastActivity,
            expiresAt: expiredTime,
          });
        }

        if (!sessions.some((s) => s.isCurrent)) {
          sessions.unshift({
            id: currentSid,
            isCurrent: true,
            ip: typedReq.session.sessionIp || null,
            userAgent: typedReq.session.userAgent || req.headers["user-agent"] || null,
            createdAt: typedReq.session.createdAt || now,
            lastActivity: typedReq.session.lastActivity || now,
            expiresAt: typedReq.session.cookie?.expires
              ? new Date(typedReq.session.cookie.expires).getTime()
              : now + 7 * 86400000,
          });
        }

        sessions.sort((a, b) => {
          if (a.isCurrent) return -1;
          if (b.isCurrent) return 1;
          return (b.lastActivity || b.createdAt || 0) - (a.lastActivity || a.createdAt || 0);
        });

        const uniqueIps = [
          ...new Set(sessions.map((s) => s.ip).filter((ip): ip is string => Boolean(ip))),
        ];
        const locationMap = new Map<string, SessionLocation | null>();

        for (const ip of uniqueIps) {
          locationMap.set(ip, lookupLocation(ip));
        }

        for (const session of sessions) {
          if (session.ip) {
            session.location = locationMap.get(session.ip) || null;
          }
        }

        res.json({ sessions });
      } catch (error) {
        console.error("Error listing sessions:", error);
        res.status(500).json({ error: "Failed to list sessions" });
      }
    },
  );

  const handleRevokeOthers = async (req: Request, res: Response) => {
    try {
      const sessionUser = authz.getSessionUser(req as unknown as AuthzRequest);
      if (!sessionUser) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      const userId = String(sessionUser.id);
      const currentSid = req.sessionID;
      const store = getStore(
        req as unknown as Parameters<typeof getStore>[0],
        app as unknown as Parameters<typeof getStore>[1],
      );
      const now = Date.now();

      const rows = await fetchActiveSessionRows(
        store,
        db as unknown as SessionPrismaLike,
        sessionsDbPath,
        now,
      );
      let revokedCount = 0;

      for (const row of rows) {
        if (row.sid === currentSid) continue;
        let sess: ParsedSessionData;
        try {
          sess = (
            typeof row.sess === "string" ? JSON.parse(row.sess) : row.sess
          ) as ParsedSessionData;
        } catch {
          continue;
        }
        if (sess && sess.userinfo && String(sess.userinfo.id) === userId) {
          await deleteSessionRecord(
            store,
            db as unknown as SessionPrismaLike,
            sessionsDbPath,
            row.sid,
          );
          revokedCount++;
        }
      }
      await revokeHandoffTokens(db as unknown as SessionPrismaLike, userId);
      await revokePushSubscriptions(db as unknown as SessionPrismaLike, userId, { not: currentSid });

      try {
        await db.notification.create({
          data: {
            userId,
            action: "user:sessions_revoked",
            name: "All other sessions disconnected",
          },
        });
      } catch {
        // Ignore notification write errors
      }

      res.json({
        success: true,
        revokedCount,
        message: `${revokedCount} other session${revokedCount !== 1 ? "s" : ""} disconnected`,
      });
    } catch (error) {
      console.error("Error revoking other sessions:", error);
      res.status(500).json({ error: "Failed to revoke other sessions" });
    }
  };

  // Register literal /others and /revoke-others BEFORE parameterized /:sid to prevent route conflicts
  app.post("/api/user/sessions/revoke-others", authz.requireSession, handleRevokeOthers);
  app.delete("/api/user/sessions/revoke-others", authz.requireSession, handleRevokeOthers);
  app.delete("/api/user/sessions/others", authz.requireSession, handleRevokeOthers);

  app.delete(
    "/api/user/sessions/:sid",
    authz.requireSession,
    validate(schemas.sessionIdParam, "params"),
    async (req: Request, res: Response) => {
      try {
        const sessionUser = authz.getSessionUser(req as unknown as AuthzRequest);
        if (!sessionUser) {
          return res.status(401).json({ error: "Not authenticated" });
        }
        const userId = String(sessionUser.id);
        const targetSid = String(req.params.sid);
        const currentSid = req.sessionID;
        const store = getStore(
          req as unknown as Parameters<typeof getStore>[0],
          app as unknown as Parameters<typeof getStore>[1],
        );

        if (targetSid === currentSid) {
          return res
            .status(400)
            .json({ error: "Cannot disconnect your current session. Use logout instead." });
        }

        const sess = (await fetchSingleSession(
          store,
          db as unknown as SessionPrismaLike,
          sessionsDbPath,
          targetSid,
        )) as ParsedSessionData | null;
        if (!sess) return res.status(404).json({ error: "Session not found" });
        if (!sess.userinfo || String(sess.userinfo.id) !== userId) {
          return res.status(403).json({ error: "Not your session" });
        }

        await deleteSessionRecord(
          store,
          db as unknown as SessionPrismaLike,
          sessionsDbPath,
          targetSid,
        );
        await revokeHandoffTokens(db as unknown as SessionPrismaLike, userId);
        await revokePushSubscriptions(db as unknown as SessionPrismaLike, userId, targetSid);

        try {
          await db.notification.create({
            data: { userId, action: "user:session_disconnected", name: "Session disconnected" },
          });
        } catch {
          // Ignore notification write errors
        }

        res.json({ message: "Session disconnected" });
      } catch (error) {
        console.error("Error disconnecting session:", error);
        res.status(500).json({ error: "Failed to disconnect session" });
      }
    },
  );
}

export default { HeliactylModule, load };
