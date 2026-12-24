import crypto from "node:crypto";
import bcrypt from "bcrypt";
import speakeasy from "speakeasy";
import qrcode from "qrcode";
import type { Application, Request, Response } from "express";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import { getClientIp } from "../handlers/antiVpnAllowlist.ts";
import createIpCheck from "../handlers/ipCheck.ts";
import { validate, schemas } from "../handlers/validate.ts";
import { loginRateLimit } from "../handlers/rateLimit.ts";
import createAuthz, { type AuthzDb, type AuthzRequest } from "../handlers/authz.ts";
import { PRESERVED_AUTH_FLOW_SESSION_KEYS } from "../handlers/authHandoff.ts";
import { revokeUserSessions, type SessionPrismaLike } from "../handlers/sessionStore.ts";
import { verifyStepUp, type StepUpDb } from "../handlers/stepUp.ts";
import { skyport, adaptUser, adaptApplicationServer } from "../handlers/skyportRuntime.ts";

export const HeliactylModule = {
  name: "Two-factor authentication",
  version: "1.2.1",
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
    {
      name: "Pandev22",
      email: "matheus@overnode.fr",
      url: "https://github.com/Pandev22",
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

interface TwoFactorSetupState {
  secret: string;
  tempSecret: string;
  userId: string;
  stepUpVerified: boolean;
}

interface TwoFactorSessionFields {
  userinfo?: {
    id: string;
    username: string;
    email: string;
    global_name?: string;
  };
  sessionIp?: string | null;
  skyport?: unknown;
  pterodactyl?: unknown;
  twoFactorPending?: boolean;
  twoFactorUserId?: string;
  twoFactorIpCheckExempt?: boolean;
  twoFactorSetup?: TwoFactorSetupState;
}

interface TwoFactorRequest extends Request {
  session: Request["session"] & TwoFactorSessionFields;
}

interface TwoFactorVerifyBody {
  code: string;
  secret: string;
}

interface TwoFactorDisableBody {
  currentPassword: string;
}

interface TwoFactorLoginVerifyBody {
  code: string;
}

function generateBackupCodes(count = 8): string[] {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const randomCodePart = (): string =>
    Array.from(crypto.randomBytes(4), (byte) => chars[byte % chars.length]).join("");
  const codes: string[] = [];
  for (let i = 0; i < count; i++) {
    codes.push(`${randomCodePart()}-${randomCodePart()}`);
  }
  return codes;
}

async function attachSkyportSession(
  req: TwoFactorRequest,
  skyportId: number | null,
): Promise<void> {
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

export async function load(app: Application, db: PrismaClient): Promise<void> {
  const authz = createAuthz(db as unknown as AuthzDb);
  const ipCheck = createIpCheck(db);
  const isAuthenticated = authz.requireSession;

  /**
   * Runs the anti-alt IP check that the login handlers defer for 2FA accounts. Call it only after
   * the second factor is accepted; a conflict bans the account, which the ban check then refuses.
   */
  async function enforceDeferredIpCheck(
    req: TwoFactorRequest,
    user: { id: string; discordId: string | null; isBanned: boolean },
  ): Promise<void> {
    if (user.isBanned || req.session.twoFactorIpCheckExempt) return;
    await ipCheck.checkAndRecordIp(getClientIp(req), user.discordId, user.id);
  }

  app.get(
    "/api/2fa/status",
    isAuthenticated,
    validate(schemas.emptyPayload, "query"),
    async (req: Request, res: Response) => {
      try {
        const sessionUser = authz.getSessionUser(req as unknown as AuthzRequest);
        if (!sessionUser) {
          return res.status(401).json({ error: "Not authenticated" });
        }
        const userId = String(sessionUser.id);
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
    async (req: Request, res: Response) => {
      try {
        const typedReq = req as TwoFactorRequest;
        const sessionUser = authz.getSessionUser(req as unknown as AuthzRequest);
        if (!sessionUser) {
          return res.status(401).json({ error: "Not authenticated" });
        }
        const userId = String(sessionUser.id);
        const username = sessionUser.username || "user";

        const stepUp = await verifyStepUp(req, db as unknown as StepUpDb, sessionUser.id, {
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

        const otpauthUrl =
          secret.otpauth_url ??
          speakeasy.otpauthURL({
            secret: secret.base32,
            label: `Heliactyl:${username}`,
            encoding: "base32",
          });
        const qrCodeUrl = await qrcode.toDataURL(otpauthUrl);

        typedReq.session.twoFactorSetup = {
          secret: secret.base32,
          tempSecret: secret.base32,
          userId,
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
    async (req: Request, res: Response) => {
      try {
        const typedReq = req as TwoFactorRequest;
        const { code, secret } = req.body as TwoFactorVerifyBody;
        const sessionUser = authz.getSessionUser(req as unknown as AuthzRequest);
        if (!sessionUser) {
          return res.status(401).json({ error: "Not authenticated" });
        }
        const userId = String(sessionUser.id);

        if (!secret) {
          return res.status(400).json({ error: "Secret is required" });
        }

        if (
          !typedReq.session.twoFactorSetup ||
          typedReq.session.twoFactorSetup.tempSecret !== secret ||
          typedReq.session.twoFactorSetup.userId !== userId ||
          typedReq.session.twoFactorSetup.stepUpVerified !== true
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

        delete typedReq.session.twoFactorSetup;

        await revokeUserSessions(
          req as unknown as Parameters<typeof revokeUserSessions>[0],
          app as unknown as Parameters<typeof revokeUserSessions>[1],
          db as unknown as SessionPrismaLike,
          userId,
          { excludeSid: req.sessionID },
        );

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
    async (req: Request, res: Response) => {
      try {
        const sessionUser = authz.getSessionUser(req as unknown as AuthzRequest);
        if (!sessionUser) {
          return res.status(401).json({ error: "Not authenticated" });
        }
        const userId = String(sessionUser.id);
        const { currentPassword } = req.body as TwoFactorDisableBody;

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

        await revokeUserSessions(
          req as unknown as Parameters<typeof revokeUserSessions>[0],
          app as unknown as Parameters<typeof revokeUserSessions>[1],
          db as unknown as SessionPrismaLike,
          userId,
          { excludeSid: req.sessionID },
        );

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
    async (req: Request, res: Response) => {
      try {
        const sessionUser = authz.getSessionUser(req as unknown as AuthzRequest);
        if (!sessionUser) {
          return res.status(401).json({ error: "Not authenticated" });
        }
        const userId = String(sessionUser.id);

        const stepUp = await verifyStepUp(req, db as unknown as StepUpDb, sessionUser.id, {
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

        await revokeUserSessions(
          req as unknown as Parameters<typeof revokeUserSessions>[0],
          app as unknown as Parameters<typeof revokeUserSessions>[1],
          db as unknown as SessionPrismaLike,
          userId,
          { excludeSid: req.sessionID },
        );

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

  app.post(
    "/auth/2fa/verify",
    loginRateLimit,
    validate(schemas.auth2FALoginVerify),
    async (req: Request, res: Response) => {
      try {
        const typedReq = req as TwoFactorRequest;
        const { code } = req.body as TwoFactorLoginVerifyBody;

        if (!typedReq.session.twoFactorPending || !typedReq.session.twoFactorUserId) {
          return res.status(400).json({ error: "2FA verification not required" });
        }

        const userId = String(typedReq.session.twoFactorUserId);
        const user = await db.user.findUnique({
          where: { id: userId },
          select: {
            id: true,
            username: true,
            email: true,
            twoFactorEnabled: true,
            twoFactorSecret: true,
            backupCodes: true,
            discordId: true,
            isBanned: true,
            skyportId: true,
          },
        });

        if (!user || !user.twoFactorEnabled) {
          return res.status(400).json({ error: "2FA is not enabled" });
        }

        let backupCodes: string[] = [];
        try {
          const parsed: unknown = JSON.parse(user.backupCodes || "[]");
          backupCodes = Array.isArray(parsed)
            ? parsed.filter((c): c is string => typeof c === "string")
            : [];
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

          await enforceDeferredIpCheck(typedReq, user);
          await authz.regenerateSession(
            req as unknown as AuthzRequest,
            PRESERVED_AUTH_FLOW_SESSION_KEYS,
          );

          typedReq.session.userinfo = {
            id: user.id,
            username: user.username,
            email: user.email,
            global_name: user.username,
          };
          typedReq.session.sessionIp = getClientIp(req);

          const banRecord = await authz.getFreshSessionUserRecord(req as unknown as AuthzRequest);
          if (authz.isUserBanned(banRecord)) {
            return authz.denyBannedRequest(req, res, banRecord, { forceJson: true });
          }

          await attachSkyportSession(typedReq, user.skyportId);

          await db.notification.create({
            data: { userId, action: "security:2fa", name: "Logged in using backup code" },
          });

          return res.json({ success: true });
        }

        if (!user.twoFactorSecret) {
          return res.status(400).json({ error: "Invalid verification code" });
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

        await enforceDeferredIpCheck(typedReq, user);
        await authz.regenerateSession(
          req as unknown as AuthzRequest,
          PRESERVED_AUTH_FLOW_SESSION_KEYS,
        );

        typedReq.session.userinfo = {
          id: user.id,
          username: user.username,
          email: user.email,
          global_name: user.username,
        };
        typedReq.session.sessionIp = getClientIp(req);

        const banRecord = await authz.getFreshSessionUserRecord(req as unknown as AuthzRequest);
        if (authz.isUserBanned(banRecord)) {
          return authz.denyBannedRequest(req, res, banRecord, { forceJson: true });
        }

        await attachSkyportSession(typedReq, user.skyportId);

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
    },
  );
}

export default { HeliactylModule, load };
