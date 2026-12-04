"use strict";

const crypto = require("crypto");
const bcrypt = require("bcrypt");
const axios = require("axios");
const loadConfig = require("../handlers/config.js");
const settings = loadConfig("./config.toml");
const getPteroUser = require("../handlers/getPteroUser");
const cache = require("../handlers/cache");
const log = require("../handlers/log");
const createAuthz = require("../handlers/authz");
const { revokeUserSessions } = require("../handlers/sessionStore");
const createIpCheck = require("../handlers/ipCheck");
const { getClientIp } = require("../handlers/antiVpnAllowlist");
const { removeServerRenewal } = require("./server/renewals");
const { clearServerSuspension } = require("../handlers/suspensions");
const { validate, schemas } = require("../handlers/validate");
const {
  skyport,
  adaptUser,
  adaptApplicationServer,
  generateStrongPassword,
  extractSkyportError,
} = require("../handlers/skyportRuntime");
const {
  loginRateLimit,
  registerRateLimit,
  resetRequestRateLimit,
  resetConsumeRateLimit,
  magicLinkRateLimit,
  magicLoginRateLimit,
} = require("../handlers/rateLimit");

const RESEND_API_KEY = settings.api.client.resend.api_key;

const HeliactylModule = {
  name: "Authentication",
  version: "1.2.0",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Core authentication module integrated with Skyport Panel v1",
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

function setPanelSession(req, adaptedUserAttributes) {
  req.session.skyport = adaptedUserAttributes;
  req.session.pterodactyl = adaptedUserAttributes;
}

async function createSkyportAccount(username, email, attempt = 0) {
  if (attempt > 3) {
    throw new Error("Maximum retry attempts reached for creating Skyport account");
  }

  const length = settings.api?.client?.passwordgenerator?.length || 24;
  const password = generateStrongPassword(length);
  const displayName = String(username || "User").trim().slice(0, 255) || "User";
  const normalizedEmail = String(email || "").trim().toLowerCase();

  try {
    const created = await skyport.application.users.create({
      name: displayName,
      email: normalizedEmail,
      password,
      is_admin: false,
    });
    return {
      id: created.attributes.id,
      password,
    };
  } catch (error) {
    const err = extractSkyportError(error);
    if (err.status === 422 && attempt < 3 && normalizedEmail.includes("@")) {
      const suffix = crypto.randomBytes(2).toString("hex");
      const [localPart, domainPart] = normalizedEmail.split("@");
      return createSkyportAccount(displayName, `${localPart}+${suffix}@${domainPart}`, attempt + 1);
    }
    console.error("[Skyport] Failed to create account:", err.message);
    throw error;
  }
}

async function loadAdaptedPanelUser(skyportId) {
  const [skyportUser, rawServers] = await Promise.all([
    skyport.application.users.get(skyportId),
    skyport.application.servers.listByUser(skyportId, "node,cargo,allocation"),
  ]);
  const adaptedServers = rawServers.map((s) => adaptApplicationServer(s));
  return adaptUser(skyportUser, adaptedServers);
}

async function deleteOwnedServers(userId, username, db, servers) {
  const results = await Promise.all(
    servers.map(async (server) => {
      const serverId = server.attributes.id;
      const serverName = server.attributes.name || server.attributes.identifier || `#${serverId}`;

      try {
        await skyport.application.servers.delete(serverId);
        await removeServerRenewal(db, {
          identifier: server.attributes.identifier,
          panelId: serverId,
        });
        await clearServerSuspension(db, serverId);

        log(
          "server_deleted",
          `User ${username} deleted server "${serverName}" during account deletion`,
        );

        return {
          success: true,
          name: serverName,
        };
      } catch (error) {
        const err = extractSkyportError(error);
        console.error(
          `Failed to delete server ${serverId} during account deletion:`,
          err.message,
        );

        return {
          success: false,
          name: serverName,
        };
      }
    }),
  );

  return {
    deletedServers: results.filter((result) => result.success).map((result) => result.name),
    failedServers: results.filter((result) => !result.success).map((result) => result.name),
  };
}

module.exports.HeliactylModule = HeliactylModule;
module.exports.load = async function (app, db) {
  const authz = createAuthz(db);
  const ipCheck = createIpCheck(db);

  const setSessionUser = (req, user) => {
    req.session.userinfo = {
      id: user.id,
      username: user.username,
      email: user.email,
      global_name: user.username,
    };
  };

  const getBanAwareUser = async (userId) => {
    return db.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        username: true,
        email: true,
        discordId: true,
        skyportId: true,
        twoFactorEnabled: true,
        isBanned: true,
        banReason: true,
        bannedAt: true,
        bannedByUserId: true,
        bannedByUsername: true,
      },
    });
  };

  const getBanAwareUserByEmail = async (email) => {
    return db.user.findUnique({
      where: { email },
      select: {
        id: true,
        username: true,
        email: true,
        password: true,
        discordId: true,
        skyportId: true,
        twoFactorEnabled: true,
        isBanned: true,
        banReason: true,
        bannedAt: true,
        bannedByUserId: true,
        bannedByUsername: true,
      },
    });
  };

  const sendEmail = async (to, subject, html) => {
    const response = await axios.post(
      "https://api.resend.com/emails",
      {
        from: settings.api.client.resend.from,
        to,
        subject,
        html,
      },
      {
        headers: {
          Authorization: `Bearer ${RESEND_API_KEY}`,
          "Content-Type": "application/json",
        },
      },
    );

    if (response.status !== 200 && response.status !== 201) {
      throw new Error("Failed to send email");
    }
  };

  // Registration route
  app.post(
    "/auth/register",
    registerRateLimit,
    validate(schemas.authRegister),
    async (req, res) => {
      const { username, email, password } = req.body;

      const existingUser = await db.user.findUnique({ where: { email } });
      if (existingUser) {
        return res.status(409).json({ error: "Email already in use" });
      }

      const existingUsername = await db.user.findUnique({ where: { username } });
      if (existingUsername) {
        return res.status(409).json({ error: "Username already taken" });
      }

      const saltRounds = 12;
      const hashedPassword = await bcrypt.hash(password, saltRounds);

      const createdUser = await db.user.create({
        data: {
          username,
          email,
          password: hashedPassword,
        },
      });

      try {
        const account = await createSkyportAccount(username, email);
        await db.user.update({
          where: { id: createdUser.id },
          data: {
            skyportId: account.id,
            ...(account.password ? { sftpPassword: account.password } : {}),
          },
        });
      } catch (err) {
        console.error("[Skyport] Account provisioning deferred on register:", err.message);
        return res.status(201).json({
          message: "Your account has been created. Please log in to complete panel sync.",
        });
      }

      log("auth_register", `**${username}** (${email}) registered a new account`);

      res.status(201).json({ message: "User registered successfully" });
    },
  );

  app.post("/auth/login", loginRateLimit, validate(schemas.authLogin), async (req, res) => {
    const { email, password } = req.body;
    const clientIp = getClientIp(req);

    const user = await getBanAwareUserByEmail(email);
    if (!user) {
      return res.status(401).json({ error: "Invalid email or password" });
    }

    const passwordMatch = await bcrypt.compare(password, user.password);
    if (!passwordMatch) {
      return res.status(401).json({ error: "Invalid email or password" });
    }

    if (clientIp && user.discordId) {
      const ipCheckResult = await ipCheck.checkAndRecordIp(clientIp, user.discordId, user.id);
      if (!ipCheckResult.allowed) {
        const bannedUser = await getBanAwareUser(user.id);
        return authz.denyBannedRequest(req, res, bannedUser, { forceJson: true });
      }
    }

    await authz.regenerateSession(req, ["desktopAuth"]);

    if (user.twoFactorEnabled) {
      req.session.twoFactorPending = true;
      req.session.twoFactorUserId = user.id;
      req.session.sessionIp = clientIp;
      req.session.userAgent = req.headers["user-agent"] || "";
      return res.json({ requires2FA: true, twoFactorPending: true });
    }

    setSessionUser(req, user);
    req.session.sessionIp = clientIp;
    req.session.userAgent = req.headers["user-agent"] || "";
    req.session.createdAt = Date.now();

    if (authz.isUserBanned(user)) {
      return authz.denyBannedRequest(req, res, user, { forceJson: true });
    }

    try {
      let skyportId = user.skyportId;
      let panelUser = null;

      if (skyportId) {
        try {
          panelUser = await loadAdaptedPanelUser(skyportId);
        } catch (err) {
          if (extractSkyportError(err).status !== 404) {
            throw err;
          }
        }
      }

      if (!panelUser) {
        const account = await createSkyportAccount(user.username, user.email);
        skyportId = account.id;
        await db.user.update({
          where: { id: user.id },
          data: {
            skyportId,
            ...(account.password ? { sftpPassword: account.password } : {}),
          },
        });
        panelUser = await loadAdaptedPanelUser(skyportId);
      }

      setPanelSession(req, panelUser.attributes);

      await db.notification.create({
        data: {
          userId: user.id,
          action: "user:auth",
          name: "Sign in from new location",
        },
      });

      log(
        "auth_login",
        `**${user.username}** (${user.email}) logged in with email/password\nIP: \`${clientIp || "unknown"}\``,
      );

      res.json({ message: "Login successful" });
    } catch (error) {
      console.error("Login error:", error);
      return res.status(500).json({ error: "Failed to complete login process" });
    }
  });

  // Password reset request route
  app.post(
    "/auth/reset-password-request",
    resetRequestRateLimit,
    validate(schemas.authResetRequest),
    async (req, res) => {
      const { email } = req.body;

      const user = await db.user.findUnique({ where: { email } });
      if (!user) {
        return res.json({ message: "If the email exists, a reset link will be sent" });
      }

      const resetToken = crypto.randomBytes(32).toString("hex");
      const resetTokenExpiry = Date.now() + 3600000;

      await db.authToken.create({
        data: {
          userId: user.id,
          token: resetToken,
          type: "reset",
          expiresAt: new Date(resetTokenExpiry),
        },
      });

      const resetLink = `${settings.website.domain}/auth/reset-password?token=${resetToken}`;

      try {
        await sendEmail(
          email,
          "Reset Your " + settings.api.client.resend.app_name + " Password",
          `<h1>Reset Your Password</h1><p>Click the link below to reset your password:</p><a href="${resetLink}">${resetLink}</a><p>This link will expire in 1 hour.</p>`,
        );
      } catch (error) {
        console.error("Failed to send password reset email:", error);
        return res.status(500).json({ error: "Failed to send reset email" });
      }

      res.json({ message: "If the email exists, a reset link will be sent" });
    },
  );

  // Password reset route
  app.post(
    "/auth/reset-password",
    resetConsumeRateLimit,
    validate(schemas.authResetPassword),
    async (req, res) => {
      const { token, password } = req.body;

      const resetInfo = await db.authToken.findUnique({ where: { token } });
      if (!resetInfo || resetInfo.type !== "reset" || resetInfo.usedAt || resetInfo.expiresAt < new Date()) {
        return res.status(400).json({ error: "Invalid or expired token" });
      }

      const user = await db.user.findUnique({ where: { id: resetInfo.userId } });
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      const hashedPassword = await bcrypt.hash(password, 12);

      const consumeResult = await db.authToken.updateMany({
        where: {
          token,
          usedAt: null,
          type: "reset",
          expiresAt: { gt: new Date() },
        },
        data: { usedAt: new Date() },
      });

      if (consumeResult.count !== 1) {
        return res.status(400).json({ error: "Invalid or expired token" });
      }

      await db.user.update({
        where: { id: resetInfo.userId },
        data: { password: hashedPassword },
      });

      await revokeUserSessions(req, app, db, resetInfo.userId);

      res.json({ message: "Password reset successful" });
    },
  );

  // Magic link login request
  app.post(
    "/auth/magic-link",
    magicLinkRateLimit,
    validate(schemas.authMagicLink),
    async (req, res) => {
      const { email } = req.body;

      const user = await db.user.findUnique({ where: { email } });
      if (!user) {
        return res.json({ message: "If the email exists, a magic link will be sent" });
      }

      const magicToken = crypto.randomBytes(32).toString("hex");
      const magicTokenExpiry = Date.now() + 600000;

      await db.authToken.create({
        data: {
          userId: user.id,
          token: magicToken,
          type: "magic",
          expiresAt: new Date(magicTokenExpiry),
        },
      });

      const magicLink = `${settings.website.domain}/auth/magic-login?token=${magicToken}`;

      try {
        await sendEmail(
          email,
          "Login to " + settings.api.client.resend.app_name,
          `<h1>Login to ${settings.api.client.resend.app_name}</h1><p>Click the link below to log in:</p><a href="${magicLink}">${magicLink}</a><p>This link will expire in 10 minutes.</p>`,
        );
      } catch (error) {
        console.error("Failed to send magic link email:", error);
        return res.status(500).json({ error: "Failed to send magic link email" });
      }

      res.json({ message: "If the email exists, a magic link will be sent" });
    },
  );

  // Magic link login verification
  app.get(
    "/auth/magic-login",
    validate(schemas.magicTokenQuery, "query"),
    magicLoginRateLimit,
    async (req, res) => {
      const { token } = req.query;
      const clientIp = getClientIp(req);

      if (!token) {
        return res.status(400).json({ error: "Token is required" });
      }

      const magicInfo = await db.authToken.findUnique({ where: { token } });
      if (!magicInfo || magicInfo.type !== "magic" || magicInfo.usedAt || magicInfo.expiresAt < new Date()) {
        return res.status(400).json({ error: "Invalid or expired token" });
      }

      const consumeResult = await db.authToken.updateMany({
        where: {
          token,
          usedAt: null,
          type: "magic",
          expiresAt: { gt: new Date() },
        },
        data: { usedAt: new Date() },
      });

      if (consumeResult.count !== 1) {
        return res.status(400).json({ error: "Invalid or expired token" });
      }

      const user = await getBanAwareUser(magicInfo.userId);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      if (clientIp && user.discordId) {
        const ipCheckResult = await ipCheck.checkAndRecordIp(clientIp, user.discordId, user.id);
        if (!ipCheckResult.allowed) {
          const bannedUser = await getBanAwareUser(user.id);
          return authz.denyBannedRequest(req, res, bannedUser);
        }
      }

      await authz.regenerateSession(req, ["desktopAuth"]);

      if (user.twoFactorEnabled) {
        req.session.twoFactorPending = true;
        req.session.twoFactorUserId = user.id;
        req.session.sessionIp = clientIp;
        req.session.userAgent = req.headers["user-agent"] || "";
        return res.redirect("/auth/2fa");
      }

      setSessionUser(req, user);
      req.session.sessionIp = clientIp;
      req.session.userAgent = req.headers["user-agent"] || "";
      req.session.createdAt = Date.now();

      if (authz.isUserBanned(user)) {
        return authz.denyBannedRequest(req, res, user);
      }

      try {
        let skyportId = user.skyportId;
        let panelUser = null;

        if (skyportId) {
          try {
            panelUser = await loadAdaptedPanelUser(skyportId);
          } catch (err) {
            if (extractSkyportError(err).status !== 404) {
              throw err;
            }
          }
        }

        if (!panelUser) {
          const account = await createSkyportAccount(user.username, user.email);
          skyportId = account.id;
          await db.user.update({
            where: { id: user.id },
            data: {
              skyportId,
              ...(account.password ? { sftpPassword: account.password } : {}),
            },
          });
          panelUser = await loadAdaptedPanelUser(skyportId);
        }

        setPanelSession(req, panelUser.attributes);
      } catch (err) {
        console.error("[Skyport] Failed to load panel user during magic login:", err);
        return res.status(500).json({ error: "Failed to fetch user information" });
      }

      await db.notification.create({
        data: {
          userId: user.id,
          action: "user:auth",
          name: "Sign in using magic link",
        },
      });

      res.redirect("/dashboard");
    },
  );

  app.post("/api/user/logout", validate(schemas.emptyPayload), async (req, res) => {
    if (!authz.hasUserSession(req)) {
      return res.status(401).json({ error: "Not logged in" });
    }

    const userId = authz.getSessionUser(req).id;

    try {
      if (userId) {
        const existingUser = await db.user.findUnique({
          where: { id: userId },
          select: { id: true },
        });

        if (existingUser) {
          await db.notification.create({
            data: {
              userId,
              action: "user:logout",
              name: "Signed out",
            },
          });
        }
      }
    } catch (error) {
      console.error("Logout notification error:", error);
    }

    req.session.destroy((err) => {
      if (err) {
        console.error("Session destruction error:", err);
        return res.status(500).json({ error: "Failed to logout" });
      }

      authz.clearAdminCache(req);
      res.json({ message: "Logged out successfully" });
    });
  });

  app.delete("/api/user/account", validate(schemas.emptyPayload), async (req, res) => {
    if (!authz.hasUserSession(req)) {
      return res.status(401).json({ error: "Not authenticated" });
    }

    const sessionUser = authz.getSessionUser(req);

    try {
      const user = await db.user.findUnique({
        where: { id: sessionUser.id },
        select: {
          id: true,
          username: true,
          email: true,
          skyportId: true,
        },
      });

      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      let servers = [];

      if (user.skyportId) {
        try {
          const panelUser = await getPteroUser(user.id, db);
          servers = panelUser?.attributes?.relationships?.servers?.data || [];
        } catch (error) {
          if (error.message !== "Skyport account not found!") {
            console.error("Failed to fetch Skyport account during account deletion:", error);
            return res.status(502).json({ error: "Failed to fetch Skyport account information" });
          }
        }
      }

      const suspendedServers = servers.filter((server) => server.attributes?.suspended === true);
      if (suspendedServers.length > 0) {
        return res.status(403).json({
          error: "Cannot delete account with suspended servers. Please contact support.",
          servers: suspendedServers.map(
            (server) => server.attributes.name || server.attributes.identifier,
          ),
        });
      }

      const { deletedServers, failedServers } = await deleteOwnedServers(
        user.id,
        user.username,
        db,
        servers,
      );
      if (failedServers.length > 0) {
        return res.status(502).json({
          error: "Failed to delete one or more servers. Please try again or contact support.",
          servers: failedServers,
        });
      }

      if (user.skyportId) {
        try {
          await skyport.application.users.delete(user.skyportId);
        } catch (error) {
          const err = extractSkyportError(error);
          if (err.status !== 404) {
            console.error("Failed to delete Skyport user during account deletion:", err.message);
            return res.status(502).json({ error: "Failed to delete the linked Skyport account" });
          }
        }
      }

      log(
        "user:account_deleted",
        `User ${user.username} (${user.email}) deleted their account. Deleted ${deletedServers.length} server(s).`,
      );

      await db.user.delete({ where: { id: user.id } });
      await revokeUserSessions(req, app, db, user.id, { excludeSid: req.sessionID });
      await cache.del(`ptero:user:${user.id}:servers`);
      await cache.delPattern(`ptero:user:${user.id}:*`);

      req.session.destroy((sessionError) => {
        if (sessionError) {
          console.error("Session destruction error after account deletion:", sessionError);
        }

        res.clearCookie("connect.sid");
        res.json({ message: "Account deleted successfully" });
      });
    } catch (error) {
      console.error("Account deletion error:", error);
      res.status(500).json({ error: "Failed to delete account" });
    }
  });

  const authTokenCleanup = setInterval(async () => {
    try {
      await db.authToken.deleteMany({
        where: {
          OR: [{ expiresAt: { lt: new Date() } }, { usedAt: { not: null } }],
        },
      });
    } catch (error) {
      console.error("Auth token cleanup error:", error);
    }
  }, 15 * 60 * 1000);

  authTokenCleanup.unref?.();
};
