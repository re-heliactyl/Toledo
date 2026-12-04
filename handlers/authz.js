"use strict";

const { skyport } = require("./skyportRuntime");

function createAuthz(db) {
  function getSessionUser(req) {
    return req.session?.userinfo || null;
  }

  function getPanelUser(req) {
    return req.session?.skyport || req.session?.pterodactyl || null;
  }

  function hasUserSession(req) {
    return Boolean(getSessionUser(req)?.id);
  }

  function hasPanelSession(req) {
    return Boolean(getPanelUser(req));
  }

  async function getFreshSessionUserRecord(req) {
    const sessionUser = getSessionUser(req);
    if (!sessionUser?.id) {
      return null;
    }

    return db.user.findUnique({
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
  }

  function isUserBanned(user) {
    return user?.isBanned === true;
  }

  function buildBanPayload(user) {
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

  function isBanAllowedRequest(req) {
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

  function denyBannedRequest(req, res, user, options = {}) {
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

  async function enforceBanPolicy(req, res, next) {
    if (!hasUserSession(req) || isBanAllowedRequest(req)) {
      return next();
    }

    try {
      const user = await getFreshSessionUserRecord(req);
      if (!user) {
        if (req.session && typeof req.session.destroy === "function") {
          req.session.destroy(() => {});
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

  function requireSession(req, res, next) {
    if (!hasUserSession(req)) {
      return res.status(401).json({ error: "Not authenticated" });
    }

    next();
  }

  function requirePanelSession(req, res, next) {
    if (!hasPanelSession(req)) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    next();
  }

  async function getAdminStatus(req) {
    if (!hasUserSession(req) || !hasPanelSession(req)) {
      return false;
    }

    const sessionUser = getSessionUser(req);
    const panelUser = getPanelUser(req);
    const sessionId = req.sessionID || null;
    const cacheKey = "adminStatusCache";
    const cacheExpiry = 60 * 1000;
    const cached = req.session?.[cacheKey];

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
      const user = await db.user.findUnique({
        where: { id: sessionUser.id },
        select: { skyportId: true },
      });

      if (!user?.skyportId) {
        req.session[cacheKey] = {
          isAdmin: false,
          source: "skyport",
          userId: sessionUser.id,
          skyportId: null,
          sessionId,
          timestamp: Date.now(),
        };
        return false;
      }

      const response = await skyport.application.users.get(user.skyportId);
      const isAdmin = response?.attributes?.is_admin === true;

      req.session[cacheKey] = {
        isAdmin,
        source: "skyport",
        userId: sessionUser.id,
        skyportId: user.skyportId,
        sessionId,
        timestamp: Date.now(),
      };

      return isAdmin;
    } catch {
      return false;
    }
  }

  async function getUserPermissions(req) {
    if (!hasUserSession(req)) {
      return { isRootAdmin: false, permissions: [], roles: [] };
    }

    const isRootAdmin = await getAdminStatus(req);
    const sessionUser = getSessionUser(req);

    const userWithRoles = await db.user.findUnique({
      where: { id: sessionUser.id },
      include: {
        roles: {
          include: {
            role: true,
          },
        },
      },
    });

    const userRoles = (userWithRoles?.roles || []).map((ur) => ur.role);

    if (isRootAdmin) {
      return {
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
    }

    const permSet = new Set();
    for (const r of userRoles) {
      if (!r.permissions) continue;
      try {
        const list =
          typeof r.permissions === "string" ? JSON.parse(r.permissions) : r.permissions;
        if (Array.isArray(list)) {
          list.forEach((p) => permSet.add(p));
        }
      } catch (err) {
        console.error("Error parsing role permissions:", err);
      }
    }

    return {
      isRootAdmin: false,
      permissions: Array.from(permSet),
      roles: userRoles,
    };
  }

  async function hasPermission(req, requiredPerm) {
    const { isRootAdmin, permissions } = await getUserPermissions(req);
    if (isRootAdmin || permissions.includes("*")) {
      return true;
    }
    return permissions.includes(requiredPerm);
  }

  function requirePermission(requiredPerm) {
    return async function (req, res, next) {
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

  async function requireAdmin(req, res, next) {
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

  function clearAdminCache(req) {
    if (req.session?.adminStatusCache) {
      delete req.session.adminStatusCache;
    }
  }

  function regenerateSession(req, preserveKeys = []) {
    const preserved = {};
    if (req.session) {
      for (const key of preserveKeys) {
        if (req.session[key] !== undefined) {
          preserved[key] = req.session[key];
        }
      }
    }

    const clearAuthKeys = () => {
      if (!req.session) return;
      delete req.session.adminStatusCache;
      delete req.session.userinfo;
      delete req.session.skyport;
      delete req.session.pterodactyl;
      delete req.session.twoFactorPending;
      delete req.session.twoFactorUserId;
      delete req.session.twoFactorSetup;
      delete req.session.tempUserInfo;
      delete req.session.passkeyRegistrationChallenge;
      delete req.session.passkeyAuthenticationChallenge;
    };

    return new Promise((resolve, reject) => {
      if (req.session && typeof req.session.regenerate === "function") {
        req.session.regenerate((err) => {
          if (err) return reject(err);
          Object.assign(req.session, preserved);
          resolve();
        });
      } else {
        clearAuthKeys();
        if (req.session) {
          Object.assign(req.session, preserved);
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

module.exports = createAuthz;
