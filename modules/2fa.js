"use strict";

const crypto = require("crypto");
const bcrypt = require("bcrypt");
const speakeasy = require("speakeasy");
const qrcode = require("qrcode");
const { getClientIp } = require("../handlers/antiVpnAllowlist");
const { validate, schemas } = require("../handlers/validate");
const { loginRateLimit } = require("../handlers/rateLimit");
const createAuthz = require("../handlers/authz");
const { revokeUserSessions } = require("../handlers/sessionStore");
const { verifyStepUp } = require("../handlers/stepUp");
const { skyport, adaptUser, adaptApplicationServer } = require("../handlers/skyportRuntime");

const HeliactylModule = {
  name: "Two-factor authentication",
  version: "1.2.0",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Two-factor authentication module for Heliactyl Next",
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

function generateBackupCodes(count = 8) {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const randomCodePart = () =>
    Array.from(crypto.randomBytes(4), (byte) => chars[byte % chars.length]).join("");
  const codes = [];
  for (let i = 0; i < count; i++) {
    codes.push(`${randomCodePart()}-${randomCodePart()}`);
  }
  return codes;
}

async function attachSkyportSession(req, skyportId) {
  if (!skyportId) {
    return;
  }
  const [skyportUser, rawServers] = await Promise.all([
    skyport.application.users.get(skyportId),
    skyport.application.servers.listByUser(skyportId, "node,cargo,allocation"),
  ]);
  const adaptedServers = rawServers.map((s) => adaptApplicationServer(s));
  const panelUser = adaptUser(skyportUser, adaptedServers);
  req.session.skyport = panelUser.attributes;
  req.session.pterodactyl = panelUser.attributes;
}

module.exports.HeliactylModule = HeliactylModule;
module.exports.load = async function (app, db) {
  const authz = createAuthz(db);
  const isAuthenticated = authz.requireSession;

  app.get(
    "/api/2fa/status",
    isAuthenticated,
    validate(schemas.emptyPayload, "query"),
    async (req, res) => {
      try {
        const userId = authz.getSessionUser(req).id;
        const user = await db.user.findUnique({
          where: { id: userId },
          select: { twoFactorEnabled: true },
        });

        res.json({
          enabled: user?.twoFactorEnabled || false,
        });
      } catch (error) {
        console.error("Error fetching 2FA status:", error);
        res.status(500).json({ error: "Failed to fetch 2FA status" });
      }
    },
  );

  app.post(
    "/api/2fa/setup",
    isAuthenticated,
    validate(schemas.stepUpBody),
    async (req, res) => {
      try {
        const sessionUser = authz.getSessionUser(req);
        const username = sessionUser.username;

        const stepUp = await verifyStepUp(req, db, sessionUser.id, {
          requirePassword: true,
          requireMfa: false,
        });
        if (!stepUp.ok) {
          return res.status(stepUp.status).json({ error: stepUp.error });
        }
        if (stepUp.user.twoFactorEnabled) {
          return res.status(400).json({ error: "Two-factor authentication is already enabled" });
        }

        const secret = speakeasy.generateSecret({
          length: 20,
          name: `Heliactyl:${username}`,
        });

        const qrCodeUrl = await qrcode.toDataURL(secret.otpauth_url);

        req.session.twoFactorSetup = {
          secret: secret.base32,
          tempSecret: secret.base32,
          userId: sessionUser.id,
          stepUpVerified: true,
        };

        res.json({
          secret: secret.base32,
          qrCodeUrl,
        });
      } catch (error) {
        console.error("Error setting up 2FA:", error);
        res.status(500).json({ error: "Failed to set up two-factor authentication" });
      }
    },
  );

  app.post(
    "/api/2fa/verify",
    isAuthenticated,
    validate(schemas.twoFactorVerify),
    async (req, res) => {
      try {
        const { code, secret } = req.body;
        const userId = authz.getSessionUser(req).id;

        if (!secret) {
          return res.status(400).json({ error: "Secret is required" });
        }

        if (
          !req.session.twoFactorSetup ||
          req.session.twoFactorSetup.tempSecret !== secret ||
          req.session.twoFactorSetup.userId !== userId ||
          req.session.twoFactorSetup.stepUpVerified !== true
        ) {
          return res.status(400).json({ error: "Invalid setup session" });
        }

        const existingUser = await db.user.findUnique({
          where: { id: userId },
          select: { twoFactorEnabled: true },
        });
        if (!existingUser) {
          return res.status(404).json({ error: "User not found" });
        }
        if (existingUser.twoFactorEnabled) {
          return res.status(400).json({ error: "Two-factor authentication is already enabled" });
        }

        const verified = speakeasy.totp.verify({
          secret,
          encoding: "base32",
          token: code,
          window: 1,
        });

        if (!verified) {
          return res.status(400).json({ error: "Invalid verification code" });
        }

        const backupCodes = generateBackupCodes(8);

        await db.user.update({
          where: { id: userId },
          data: {
            twoFactorEnabled: true,
            twoFactorSecret: secret,
            backupCodes: JSON.stringify(backupCodes),
            twoFactorAt: new Date(),
          },
        });

        delete req.session.twoFactorSetup;

        await revokeUserSessions(req, app, db, userId, { excludeSid: req.sessionID });

        await db.notification.create({
          data: {
            userId,
            action: "security:2fa",
            name: "Two-factor authentication enabled",
          },
        });

        res.json({
          enabled: true,
          backupCodes,
        });
      } catch (error) {
        console.error("Error verifying 2FA:", error);
        res.status(500).json({ error: "Failed to verify and enable two-factor authentication" });
      }
    },
  );

  app.post(
    "/api/2fa/disable",
    loginRateLimit,
    isAuthenticated,
    validate(schemas.twoFactorDisable),
    async (req, res) => {
      try {
        const userId = authz.getSessionUser(req).id;
        const { currentPassword } = req.body;

        const user = await db.user.findUnique({
          where: { id: userId },
          select: { twoFactorEnabled: true, password: true },
        });

        if (!user || !user.twoFactorEnabled) {
          return res.status(400).json({ error: "Two-factor authentication is not enabled" });
        }

        const passwordMatch = await bcrypt.compare(currentPassword, user.password);
        if (!passwordMatch) {
          return res.status(401).json({ error: "Current password is incorrect" });
        }

        await db.user.update({
          where: { id: userId },
          data: {
            twoFactorEnabled: false,
            twoFactorSecret: null,
            backupCodes: null,
            twoFactorAt: null,
          },
        });

        await revokeUserSessions(req, app, db, userId, { excludeSid: req.sessionID });

        await db.notification.create({
          data: {
            userId,
            action: "security:2fa",
            name: "Two-factor authentication disabled",
          },
        });

        res.json({ success: true });
      } catch (error) {
        console.error("Error disabling 2FA:", error);
        res.status(500).json({ error: "Failed to disable two-factor authentication" });
      }
    },
  );

  app.post(
    "/api/2fa/backup-codes",
    isAuthenticated,
    validate(schemas.stepUpBody),
    async (req, res) => {
      try {
        const userId = authz.getSessionUser(req).id;

        const stepUp = await verifyStepUp(req, db, userId, {
          requirePassword: true,
          requireMfa: true,
        });
        if (!stepUp.ok) {
          return res.status(stepUp.status).json({ error: stepUp.error });
        }

        const user = stepUp.user;
        if (!user || !user.twoFactorEnabled) {
          return res.status(400).json({ error: "Two-factor authentication is not enabled" });
        }

        const backupCodes = generateBackupCodes(8);

        await db.user.update({
          where: { id: userId },
          data: {
            backupCodes: JSON.stringify(backupCodes),
          },
        });

        await revokeUserSessions(req, app, db, userId, { excludeSid: req.sessionID });

        await db.notification.create({
          data: {
            userId,
            action: "security:2fa",
            name: "New backup codes generated",
          },
        });

        res.json({ backupCodes });
      } catch (error) {
        console.error("Error generating backup codes:", error);
        res.status(500).json({ error: "Failed to generate new backup codes" });
      }
    },
  );

  app.post("/auth/2fa/verify", loginRateLimit, validate(schemas.auth2FALoginVerify), async (req, res) => {
    try {
      const { code } = req.body;

      if (!req.session.twoFactorPending || !req.session.twoFactorUserId) {
        return res.status(400).json({ error: "2FA verification not required" });
      }

      const userId = req.session.twoFactorUserId;
      const user = await db.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          username: true,
          email: true,
          twoFactorEnabled: true,
          twoFactorSecret: true,
          backupCodes: true,
          skyportId: true,
        },
      });

      if (!user || !user.twoFactorEnabled) {
        return res.status(400).json({ error: "2FA is not enabled" });
      }

      let backupCodes = [];
      try {
        const parsed = JSON.parse(user.backupCodes || "[]");
        backupCodes = Array.isArray(parsed) ? parsed : [];
      } catch {
        backupCodes = [];
      }

      if (backupCodes.includes(code)) {
        const newBackupCodes = backupCodes.filter((c) => c !== code);
        await db.user.update({
          where: { id: userId },
          data: {
            backupCodes: JSON.stringify(newBackupCodes),
          },
        });

        await authz.regenerateSession(req, ["desktopAuth"]);

        req.session.userinfo = {
          id: user.id,
          username: user.username,
          email: user.email,
          global_name: user.username,
        };
        req.session.sessionIp = getClientIp(req);

        const banRecord = await authz.getFreshSessionUserRecord(req);
        if (authz.isUserBanned(banRecord)) {
          return authz.denyBannedRequest(req, res, banRecord, { forceJson: true });
        }

        await attachSkyportSession(req, user.skyportId);

        await db.notification.create({
          data: { userId, action: "security:2fa", name: "Logged in using backup code" },
        });

        return res.json({ success: true });
      }

      const verified = speakeasy.totp.verify({
        secret: user.twoFactorSecret,
        encoding: "base32",
        token: code,
        window: 1,
      });

      if (!verified) {
        return res.status(400).json({ error: "Invalid verification code" });
      }

      await authz.regenerateSession(req, ["desktopAuth"]);

      req.session.userinfo = {
        id: user.id,
        username: user.username,
        email: user.email,
        global_name: user.username,
      };
      req.session.sessionIp = getClientIp(req);

      const banRecord = await authz.getFreshSessionUserRecord(req);
      if (authz.isUserBanned(banRecord)) {
        return authz.denyBannedRequest(req, res, banRecord, { forceJson: true });
      }

      await attachSkyportSession(req, user.skyportId);

      await db.notification.create({
        data: {
          userId,
          action: "security:2fa",
          name: "Successful 2FA verification during login",
        },
      });

      res.json({ success: true });
    } catch (error) {
      console.error("Error in 2FA login verification:", error);
      res.status(500).json({ error: "Failed to verify 2FA during login" });
    }
  });
};
