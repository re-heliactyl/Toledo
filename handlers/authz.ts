import type { NextFunction, Request, Response } from "express";
import type { Session, SessionData } from "express-session";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import { skyport } from "./skyportRuntime.ts";

export interface SessionUserInfo {
  id: string;
  username?: string;
  email?: string;
}

export interface PanelUserInfo {
  id?: number;
  [key: string]: unknown;
}

export interface AdminStatusCache {
  isAdmin: boolean;
  source: string;
  userId: string;
  skyportId: number | null;
  sessionId: string | null;
  timestamp: number;
}

export interface AuthzSessionFields {
  userinfo?: SessionUserInfo;
  skyport?: PanelUserInfo;
  pterodactyl?: PanelUserInfo;
  adminStatusCache?: AdminStatusCache;
  twoFactorPending?: unknown;
  twoFactorUserId?: unknown;
  twoFactorIpCheckExempt?: boolean;
  twoFactorSetup?: unknown;
  tempUserInfo?: unknown;
  passkeyRegistrationChallenge?: unknown;
  passkeyAuthenticationChallenge?: unknown;
}

export type AuthzSession = Session &
  Partial<SessionData> &
  AuthzSessionFields &
  Record<string, unknown>;

export interface AuthzRequest extends Request {
  session: AuthzSession;
}

export interface AuthzUserRecord {
  id: string;
  username: string;
  email: string;
  isBanned: boolean;
  banReason: string | null;
  bannedAt: Date | string | null;
  bannedByUserId: string | null;
  bannedByUsername: string | null;
  twoFactorEnabled: boolean;
  skyportId: number | null;
}

export interface AuthzRoleRecord {
  id: number | string;
  name: string;
  description: string | null;
  color: string;
  priority: number;
  isSystem: boolean;
  permissions: string | string[];
}

export type AuthzDb = Pick<PrismaClient, "user">;

export interface UserPermissionsResult {
  isRootAdmin: boolean;
  permissions: string[];
  roles: AuthzRoleRecord[];
}

interface RequestAuthzCache {
  userId: string;
  userRecord?: AuthzUserRecord | null;
  userRecordLoaded?: boolean;
  permissions?: UserPermissionsResult;
}

const requestAuthzCache = new WeakMap<Request, RequestAuthzCache>();

function getRequestAuthzCache(req: Request, userId: string): RequestAuthzCache {
  const existing = requestAuthzCache.get(req);
  if (existing && existing.userId === userId) {
    return existing;
  }
  const fresh: RequestAuthzCache = { userId };
  requestAuthzCache.set(req, fresh);
  return fresh;
}

function getAuthzSession(req: Request): AuthzSession | undefined {
  return (req as { session?: unknown }).session as AuthzSession | undefined;
}

export function createAuthz(db: AuthzDb) {
  function getSessionUser(req: Request): SessionUserInfo | null {
    return getAuthzSession(req)?.userinfo || null;
  }

  function getPanelUser(req: Request): PanelUserInfo | null {
    const session = getAuthzSession(req);
    return session?.skyport || session?.pterodactyl || null;
  }

  function hasUserSession(req: Request): boolean {
    return Boolean(getSessionUser(req)?.id);
  }

  function hasPanelSession(req: Request): boolean {
    return Boolean(getPanelUser(req));
  }

  async function getFreshSessionUserRecord(
    req: Request,
  ): Promise<AuthzUserRecord | null> {
    const sessionUser = getSessionUser(req);
    if (!sessionUser?.id) {
      return null;
    }

    const reqCache = getRequestAuthzCache(req, sessionUser.id);
    if (reqCache.userRecordLoaded) {
      return reqCache.userRecord ?? null;
    }

    const user = await db.user.findUnique({
      where: { id: sessionUser.id },
      select: {
        id: true,
        username: true,
        email: true,
        isBanned: true,
        banReason: true,
        bannedAt: true,
        bannedByUserId: true,
        bannedByUsername: true,
        twoFactorEnabled: true,
        skyportId: true,
      },
    });

    reqCache.userRecord = user;
    reqCache.userRecordLoaded = true;
    return user;
  }

  function isUserBanned(user: AuthzUserRecord | null | undefined): boolean {
    return user?.isBanned === true;
  }

  function buildBanPayload(user: AuthzUserRecord | null | undefined) {
    if (!user) {
      return null;
    }

    return {
      reason: user.banReason || "No reason provided.",
      bannedAt: user.bannedAt || null,
      staff: {
        id: user.bannedByUserId || null,
        username: user.bannedByUsername || "Unknown staff member",
      },
    };
  }

  function isBanAllowedRequest(req: Request): boolean {
    const requestPath = req.path || "/";

    if (
      requestPath === "/" ||
      requestPath === "/website" ||
      requestPath === "/auth" ||
      requestPath === "/banned" ||
      requestPath === "/favicon.ico" ||
      requestPath === "/api/user/logout" ||
      requestPath === "/api/v5/state" ||
      requestPath === "/api/v5/settings" ||
      requestPath.startsWith("/api/v5/app")
    ) {
      return true;
    }

    if (requestPath.startsWith("/assets/") || requestPath.startsWith("/auth/")) {
      return true;
    }

    return false;
  }

  function denyBannedRequest(
    req: Request,
    res: Response,
    user: AuthzUserRecord | null | undefined,
    options: { forceJson?: boolean } = {},
  ) {
    const payload = buildBanPayload(user);
    const shouldForceJson = options.forceJson === true;
    const isApiRequest = req.path.startsWith("/api/");

    if (shouldForceJson || isApiRequest) {
      return res.status(403).json({
        code: "USER_BANNED",
        error: "Your account is banned",
        redirectTo: "/banned",
        ban: payload,
      });
    }

    return res.redirect("/banned");
  }

  async function enforceBanPolicy(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    if (!hasUserSession(req) || isBanAllowedRequest(req)) {
      return next();
    }

    try {
      const user = await getFreshSessionUserRecord(req);
      if (!user) {
        const session = getAuthzSession(req);
        if (session && typeof session.destroy === "function") {
          session.destroy(() => {});
        }
        if (typeof res.clearCookie === "function") {
          res.clearCookie("connect.sid");
        }
        return res.status(401).json({ error: "Not authenticated" });
      }
      if (!isUserBanned(user)) {
        return next();
      }

      return denyBannedRequest(req, res, user);
    } catch {
      return res.status(500).json({ error: "Failed to verify account access" });
    }
  }

  function requireSession(req: Request, res: Response, next: NextFunction) {
    if (!hasUserSession(req)) {
      return res.status(401).json({ error: "Not authenticated" });
    }

    next();
  }

  function requirePanelSession(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    if (!hasPanelSession(req)) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    next();
  }

  async function getAdminStatus(req: Request): Promise<boolean> {
    if (!hasUserSession(req) || !hasPanelSession(req)) {
      return false;
    }

    const session = getAuthzSession(req);
    const sessionUser = getSessionUser(req);
    if (!sessionUser) {
      return false;
    }
    const panelUser = getPanelUser(req);
    const sessionId = req.sessionID || null;
    const cacheExpiry = 60 * 1000;
    const cached = session?.adminStatusCache;

    if (
      cached?.source === "skyport" &&
      cached?.userId === sessionUser.id &&
      (!cached.skyportId || !panelUser?.id || cached.skyportId === panelUser.id) &&
      (cached.sessionId === undefined || cached.sessionId === sessionId) &&
      cached?.timestamp &&
      Date.now() - cached.timestamp < cacheExpiry
    ) {
      return cached.isAdmin === true;
    }

    try {
      const reqCache = getRequestAuthzCache(req, sessionUser.id);
      let skyportId: number | null | undefined;
      if (reqCache.userRecordLoaded) {
        skyportId = reqCache.userRecord?.skyportId ?? null;
      } else {
        const user = await db.user.findUnique({
          where: { id: sessionUser.id },
          select: { skyportId: true },
        });
        skyportId = user?.skyportId ?? null;
      }

      if (!skyportId) {
        if (session) {
          session.adminStatusCache = {
            isAdmin: false,
            source: "skyport",
            userId: sessionUser.id,
            skyportId: null,
            sessionId,
            timestamp: Date.now(),
          };
        }
        return false;
      }

      const response = await skyport.application.users.get(skyportId);
      const isAdmin = response?.attributes?.is_admin === true;

      if (session) {
        session.adminStatusCache = {
          isAdmin,
          source: "skyport",
          userId: sessionUser.id,
          skyportId,
          sessionId,
          timestamp: Date.now(),
        };
      }

      return isAdmin;
    } catch {
      return false;
    }
  }

  async function getUserPermissions(
    req: Request,
  ): Promise<UserPermissionsResult> {
    if (!hasUserSession(req)) {
      return { isRootAdmin: false, permissions: [], roles: [] };
    }

    const sessionUser = getSessionUser(req);
    if (!sessionUser) {
      return { isRootAdmin: false, permissions: [], roles: [] };
    }

    const reqCache = getRequestAuthzCache(req, sessionUser.id);
    if (reqCache.permissions) {
      return reqCache.permissions;
    }

    const isRootAdmin = await getAdminStatus(req);

    const userWithRoles = await db.user.findUnique({
      where: { id: sessionUser.id },
      select: {
        roles: {
          include: {
            role: true,
          },
        },
      },
    });

    const userRoles: AuthzRoleRecord[] = (userWithRoles?.roles || []).map(
      (ur) => ur.role,
    );

    if (isRootAdmin) {
      const result: UserPermissionsResult = {
        isRootAdmin: true,
        permissions: ["*"],
        roles:
          userRoles.length > 0
            ? userRoles
            : [
                {
                  id: "superadmin",
                  name: "Super Admin",
                  description: "Skyport Administrator",
                  color: "#ef4444",
                  priority: 999,
                  isSystem: true,
                  permissions: JSON.stringify(["*"]),
                },
              ],
      };
      reqCache.permissions = result;
      return result;
    }

    const permSet = new Set<string>();
    for (const r of userRoles) {
      if (!r.permissions) continue;
      try {
        const list: unknown =
          typeof r.permissions === "string"
            ? JSON.parse(r.permissions)
            : r.permissions;
        if (Array.isArray(list)) {
          for (const p of list) {
            if (typeof p === "string") {
              permSet.add(p);
            }
          }
        }
      } catch (err) {
        console.error("Error parsing role permissions:", err);
      }
    }

    const result: UserPermissionsResult = {
      isRootAdmin: false,
      permissions: Array.from(permSet),
      roles: userRoles,
    };
    reqCache.permissions = result;
    return result;
  }

  async function hasPermission(
    req: Request,
    requiredPerm: string,
  ): Promise<boolean> {
    const { isRootAdmin, permissions } = await getUserPermissions(req);
    if (isRootAdmin || permissions.includes("*")) {
      return true;
    }
    return permissions.includes(requiredPerm);
  }

  function requirePermission(requiredPerm: string) {
    return async function (req: Request, res: Response, next: NextFunction) {
      if (!hasUserSession(req)) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const permitted = await hasPermission(req, requiredPerm);
      if (!permitted) {
        return res
          .status(403)
          .json({ error: `Access denied: missing permission ${requiredPerm}` });
      }

      next();
    };
  }

  async function requireAdmin(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    const { isRootAdmin, permissions } = await getUserPermissions(req);
    if (
      isRootAdmin ||
      permissions.includes("*") ||
      permissions.includes("admin.access") ||
      permissions.some((p) => p.startsWith("admin."))
    ) {
      return next();
    }

    return res.status(403).json({ error: "Unauthorized" });
  }

  function clearAdminCache(req: Request): void {
    requestAuthzCache.delete(req);
    const session = getAuthzSession(req);
    if (session?.adminStatusCache) {
      delete session.adminStatusCache;
    }
  }

  function regenerateSession(
    req: Request,
    preserveKeys: readonly string[] = [],
  ): Promise<void> {
    requestAuthzCache.delete(req);
    const session = getAuthzSession(req);
    const preserved: Record<string, unknown> = {};
    if (session) {
      for (const key of preserveKeys) {
        if (session[key] !== undefined) {
          preserved[key] = session[key];
        }
      }
    }

    const clearAuthKeys = (): void => {
      const current = getAuthzSession(req);
      if (!current) return;
      delete current.adminStatusCache;
      delete current.userinfo;
      delete current.skyport;
      delete current.pterodactyl;
      delete current.twoFactorPending;
      delete current.twoFactorUserId;
      delete current.twoFactorIpCheckExempt;
      delete current.twoFactorSetup;
      delete current.tempUserInfo;
      delete current.passkeyRegistrationChallenge;
      delete current.passkeyAuthenticationChallenge;
    };

    return new Promise((resolve, reject) => {
      if (session && typeof session.regenerate === "function") {
        session.regenerate((err?: unknown) => {
          if (err) return reject(err);
          const nextSession = getAuthzSession(req);
          if (nextSession) {
            Object.assign(nextSession, preserved);
          }
          resolve();
        });
      } else {
        clearAuthKeys();
        const nextSession = getAuthzSession(req);
        if (nextSession) {
          Object.assign(nextSession, preserved);
        }
        resolve();
      }
    });
  }

  return {
    getSessionUser,
    getPanelUser,
    getPterodactylUser: getPanelUser,
    getFreshSessionUserRecord,
    hasUserSession,
    hasPanelSession,
    hasPterodactylSession: hasPanelSession,
    isUserBanned,
    buildBanPayload,
    isBanAllowedRequest,
    denyBannedRequest,
    enforceBanPolicy,
    requireSession,
    requirePanelSession,
    requirePterodactylSession: requirePanelSession,
    getAdminStatus,
    getUserPermissions,
    hasPermission,
    requirePermission,
    requireAdmin,
    clearAdminCache,
    regenerateSession,
  };
}

const authzByDb = new WeakMap<AuthzDb, ReturnType<typeof createAuthz>>();

export function getAuthz(db: AuthzDb): ReturnType<typeof createAuthz> {
  let instance = authzByDb.get(db);
  if (!instance) {
    instance = createAuthz(db);
    authzByDb.set(db, instance);
  }
  return instance;
}

export async function checkAdminStatus(
  req: Request,
  _res: Response,
  db: AuthzDb,
  requiredPerm: string | readonly string[],
): Promise<boolean> {
  const authz = getAuthz(db);
  const authReq = req as unknown as AuthzRequest;
  if (Array.isArray(requiredPerm)) {
    for (const perm of requiredPerm) {
      if (await authz.hasPermission(authReq, perm)) {
        return true;
      }
    }
    return false;
  }
  return authz.hasPermission(authReq, requiredPerm as string);
}

export default createAuthz;
