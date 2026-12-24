import crypto from "node:crypto";
import speakeasy from "speakeasy";
import { urlencoded } from "express";
import type { Application, Request, Response } from "express";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import createAuthz, { type AuthzDb, type AuthzRequest, type AuthzSession } from "../handlers/authz.ts";
import { validate, schemas } from "../handlers/validate.ts";
import { loginRateLimit, pwaAuthExchangeRateLimit } from "../handlers/rateLimit.ts";
import { createSessionIpCheck } from "../handlers/sessionIpCheck.ts";
import { getClientIp, isUserAllowlisted } from "../handlers/antiVpnAllowlist.ts";
import { canBypassVpn } from "../handlers/packPerks.ts";
import createIpCheck from "../handlers/ipCheck.ts";
import loadConfig from "../handlers/config.ts";
import log from "../handlers/log.ts";
import vpnCheck, { type VpnCheckDb } from "../handlers/vpnCheck.ts";
import {
  isSameOriginConsentRequest,
  saveSession,
  sha256Base64Url,
  verifyConsentNonce,
} from "../handlers/authHandoff.ts";
import {
  consumeOneTimeAuthToken,
  createHandoffToken,
  loadExchangeUserAndEstablishSession,
} from "../handlers/authExchange.ts";
import {
  PWA_CODE_TTL_MS,
  clearAndFailPwaAuth,
  hashPwaExchangeToken,
  isFreshPwaAuth,
  renderPwaConsentBody,
  renderPwaTwoFactorPage,
  sendPwaHtml,
  sendPwaSuccessPage,
  type PwaAuthState,
} from "../handlers/pwaAuth.ts";

export const HeliactylModule = {
  name: "PWA Authentication",
  version: "1.0.1",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Standalone PWA PKCE OAuth2 handoff, consent confirmation, and session exchange",
  author: {
    name: "Pandev22",
    email: "matheus@overnode.fr",
    url: "https://github.com/Pandev22",
  },
  dependencies: [],
  permissions: [],
  routes: [
    { path: "/auth/pwa/2fa", method: "GET" },
    { path: "/auth/pwa/2fa/verify", method: "POST" },
    { path: "/auth/pwa/complete", method: "GET" },
    { path: "/auth/pwa/complete", method: "POST" },
    { path: "/api/v5/auth/pwa/exchange", method: "POST" },
  ],
  config: {},
  hooks: [],
  tags: ["core", "auth", "pwa"],
  license: "MIT",
};

interface PwaSession extends AuthzSession {
  pwaAuth?: PwaAuthState;
}

interface PwaConsentBody {
  nonce: string;
}

interface PwaTwoFactorBody {
  code: string;
}

interface PwaExchangeBody {
  codeVerifier: string;
}

function parseBackupCodes(raw: string | null): string[] {
  try {
    const parsed: unknown = JSON.parse(raw || "[]");
    return Array.isArray(parsed) ? parsed.filter((c): c is string => typeof c === "string") : [];
  } catch {
    return [];
  }
}

export async function load(app: Application, db: PrismaClient): Promise<void> {
  const authz = createAuthz(db as unknown as AuthzDb);
  const requireSessionIp = createSessionIpCheck({ allowExemptPaths: false });
  const ipCheck = createIpCheck(db);
  const settings = loadConfig("./config.toml");

  function loadPendingUser(userId: string) {
    return db.user.findUnique({
      where: { id: userId },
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

  /**
   * Runs the Discord login IP policy that the callback skipped for a pending identity. A conflicting
   * IP bans the account, which the session step then refuses. Returns false for a blocked VPN.
   */
  async function enforcePendingLoginIp(req: Request, userId: string): Promise<boolean> {
    const clientIp = getClientIp(req);
    const user = await db.user.findUnique({
      where: { id: userId },
      select: { discordId: true, twoFactorEnabled: true, isBanned: true },
    });
    if (!clientIp || !user?.discordId || user.isBanned) return true;

    const bypassIds = (settings.api?.client?.discord?.vpn_bypass_ids || []).map(String);
    if (user.twoFactorEnabled && bypassIds.includes(user.discordId)) return true;
    if (await isUserAllowlisted(db, clientIp, userId)) return true;

    const vpnResult = await vpnCheck(null, db as unknown as VpnCheckDb, clientIp);
    // Shared VPN exit IPs must never feed the anti-alt IP history.
    if (vpnResult.blocked) return canBypassVpn(db, userId);

    await ipCheck.checkAndRecordIp(clientIp, user.discordId, userId);
    return true;
  }

  app.get("/auth/pwa/2fa", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    const session = req.session as unknown as PwaSession;
    if (!isFreshPwaAuth(session.pwaAuth)) {
      await clearAndFailPwaAuth(req, res, "discord_session_expired");
      return;
    }
    const pendingIdentity = Boolean(session.pwaAuth.pendingUserId);
    if (pendingIdentity ? session.pwaAuth.pendingTwoFactorVerified : !session.twoFactorPending) {
      res.redirect("/auth/pwa/complete");
      return;
    }
    const { bodyHtml, scriptHtml } = renderPwaTwoFactorPage(pendingIdentity);
    sendPwaHtml(res, 200, "Two-Factor Authentication", bodyHtml, scriptHtml, {
      includeInput: true,
      includeActions: true,
      includeStatus: true,
      includeHint: true,
    });
  });

  // Verifies the second factor of a pending identity without signing this browser in.
  app.post(
    "/auth/pwa/2fa/verify",
    loginRateLimit,
    validate(schemas.auth2FALoginVerify),
    async (req: Request, res: Response) => {
      try {
        const pwaAuth = (req.session as unknown as PwaSession).pwaAuth;
        const { code } = req.body as PwaTwoFactorBody;
        if (!isFreshPwaAuth(pwaAuth) || !pwaAuth.pendingUserId) {
          return res.status(400).json({ error: "2FA verification not required" });
        }

        const user = await db.user.findUnique({
          where: { id: pwaAuth.pendingUserId },
          select: { id: true, twoFactorEnabled: true, twoFactorSecret: true, backupCodes: true },
        });
        if (!user?.twoFactorEnabled) {
          return res.status(400).json({ error: "2FA is not enabled" });
        }

        let verified = Boolean(
          user.twoFactorSecret &&
            speakeasy.totp.verify({
              secret: user.twoFactorSecret,
              encoding: "base32",
              token: code,
              window: 1,
            }),
        );
        if (!verified) {
          const backupCodes = parseBackupCodes(user.backupCodes);
          if (backupCodes.includes(code)) {
            const consumed = await db.user.updateMany({
              where: { id: user.id, backupCodes: user.backupCodes },
              data: { backupCodes: JSON.stringify(backupCodes.filter((c) => c !== code)) },
            });
            verified = consumed.count === 1;
          }
        }
        if (!verified) {
          return res.status(400).json({ error: "Invalid verification code" });
        }

        pwaAuth.pendingTwoFactorVerified = true;
        await saveSession(req);
        return res.json({ success: true });
      } catch (error) {
        console.error("[PwaAuth] Failed to verify 2FA for PWA sign-in:", error);
        return res.status(500).json({ error: "Failed to verify 2FA during login" });
      }
    },
  );

  app.get("/auth/pwa/complete", requireSessionIp, validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    const authReq = req as unknown as AuthzRequest;
    const session = req.session as unknown as PwaSession;
    const pwaAuth = session.pwaAuth;

    if (!isFreshPwaAuth(pwaAuth)) {
      await clearAndFailPwaAuth(req, res, "discord_session_expired");
      return;
    }

    if (!pwaAuth.pendingUserId && session.twoFactorPending) {
      res.redirect("/auth/pwa/2fa");
      return;
    }

    if (!pwaAuth.pendingUserId && !authz.hasUserSession(authReq)) {
      await clearAndFailPwaAuth(req, res, "discord_session_expired", 401);
      return;
    }

    try {
      const pendingUser = pwaAuth.pendingUserId
        ? await loadPendingUser(pwaAuth.pendingUserId)
        : undefined;
      if (pendingUser === null) {
        await clearAndFailPwaAuth(req, res, "discord_session_expired", 401);
        return;
      }

      const banRecord = pendingUser ?? (await authz.getFreshSessionUserRecord(authReq));
      if (authz.isUserBanned(banRecord)) {
        await clearAndFailPwaAuth(req, res, "user_banned", 403);
        return;
      }

      if (pendingUser?.twoFactorEnabled && !pwaAuth.pendingTwoFactorVerified) {
        res.redirect("/auth/pwa/2fa");
        return;
      }

      if (!pwaAuth.consentNonce) {
        pwaAuth.consentNonce = crypto.randomBytes(24).toString("hex");
        await saveSession(req);
      }

      const sessionUser = pendingUser ?? authz.getSessionUser(authReq);
      sendPwaHtml(
        res,
        200,
        "Confirm app sign-in",
        renderPwaConsentBody(
          sessionUser?.username || "",
          sessionUser?.email || "",
          pwaAuth.pairingCode,
          pwaAuth.consentNonce,
        ),
        "",
        {
          includeCode: true,
          includeDetails: true,
          includeActions: true,
          includeHint: true,
        },
      );
    } catch (error) {
      console.error("[PwaAuth] Failed to render PWA consent page:", error);
      await clearAndFailPwaAuth(req, res, "discord_auth_failed", 500);
    }
  });

  app.post(
    "/auth/pwa/complete",
    requireSessionIp,
    urlencoded({ extended: false, limit: "1kb", parameterLimit: 1 }),
    validate(schemas.pwaAuthConsent),
    async (req: Request, res: Response) => {
      const authReq = req as unknown as AuthzRequest;
      const session = req.session as unknown as PwaSession;
      const pwaAuth = session.pwaAuth;

      if (!isFreshPwaAuth(pwaAuth)) {
        await clearAndFailPwaAuth(req, res, "discord_session_expired");
        return;
      }

      if (!pwaAuth.pendingUserId && session.twoFactorPending) {
        res.redirect("/auth/pwa/2fa");
        return;
      }

      if (!pwaAuth.pendingUserId && !authz.hasUserSession(authReq)) {
        await clearAndFailPwaAuth(req, res, "discord_session_expired", 401);
        return;
      }

      if (!isSameOriginConsentRequest(req)) {
        await clearAndFailPwaAuth(req, res, "discord_oauth_error", 403);
        return;
      }

      const body = req.body as PwaConsentBody | undefined;
      if (!verifyConsentNonce(pwaAuth.consentNonce, body?.nonce)) {
        await clearAndFailPwaAuth(req, res, "discord_session_expired", 403);
        return;
      }

      try {
        const pendingUser = pwaAuth.pendingUserId
          ? await loadPendingUser(pwaAuth.pendingUserId)
          : undefined;
        if (pendingUser === null) {
          await clearAndFailPwaAuth(req, res, "discord_session_expired", 401);
          return;
        }

        const banRecord = pendingUser ?? (await authz.getFreshSessionUserRecord(authReq));
        if (authz.isUserBanned(banRecord)) {
          await clearAndFailPwaAuth(req, res, "user_banned", 403);
          return;
        }

        if (pendingUser?.twoFactorEnabled && !pwaAuth.pendingTwoFactorVerified) {
          res.redirect("/auth/pwa/2fa");
          return;
        }

        const sessionUser = pendingUser ?? authz.getSessionUser(authReq);
        if (!sessionUser) {
          await clearAndFailPwaAuth(req, res, "discord_session_expired", 401);
          return;
        }

        const tokenHash = hashPwaExchangeToken(
          pwaAuth.codeChallenge,
          pendingUser !== undefined,
        );
        const created = await createHandoffToken(req, db, {
          userId: String(sessionUser.id),
          token: tokenHash,
          type: "pwa_discord",
          expiresAt: new Date(Date.now() + PWA_CODE_TTL_MS),
        });
        if (!created) {
          await clearAndFailPwaAuth(req, res, "discord_session_expired", 401);
          return;
        }

        delete session.pwaAuth;
        await saveSession(req).catch(() => undefined);
        sendPwaSuccessPage(res);
      } catch (error) {
        console.error("[PwaAuth] Failed to finalize PWA sign-in handoff:", error);
        await clearAndFailPwaAuth(req, res, "discord_auth_failed", 500);
      }
    },
  );

  app.post(
    "/api/v5/auth/pwa/exchange",
    pwaAuthExchangeRateLimit,
    validate(schemas.pwaAuthExchange),
    async (req: Request, res: Response) => {
      try {
        const { codeVerifier } = req.body as PwaExchangeBody;
        const codeChallenge = sha256Base64Url(codeVerifier);

        let pendingIdentity = false;
        let result = await consumeOneTimeAuthToken(
          db,
          hashPwaExchangeToken(codeChallenge, false),
          "pwa_discord",
        );
        if (result.status === "missing") {
          pendingIdentity = true;
          result = await consumeOneTimeAuthToken(
            db,
            hashPwaExchangeToken(codeChallenge, true),
            "pwa_discord",
          );
        }
        if (result.status === "missing") {
          return res.status(202).json({ status: "pending" });
        }
        if (result.status === "expired") {
          return res.status(410).json({
            status: "expired",
            error: "Sign-in session expired. Please try again.",
          });
        }

        if (pendingIdentity && !(await enforcePendingLoginIp(req, result.record.userId))) {
          return res.status(403).json({
            code: "VPN_BLOCKED",
            error: "VPN or proxy detected. Please disable your VPN or proxy and try again.",
          });
        }

        const sessionUser = await loadExchangeUserAndEstablishSession(
          req,
          res,
          db,
          authz,
          result.record.userId,
          {
            logPrefix: "PwaAuth",
            fallbackUserAgent: "",
          },
        );
        if (!sessionUser) {
          return;
        }

        if (pendingIdentity) {
          await db.notification.create({
            data: { userId: sessionUser.id, action: "user:auth", name: "Sign in with Discord" },
          });
          log(
            "auth_discord",
            `**${sessionUser.username}** (${sessionUser.email}) logged in to the app with Discord\nIP: \`${getClientIp(req) || "unknown"}\``,
          );
        }

        return res.json({
          status: "authenticated",
          user: sessionUser,
        });
      } catch (error) {
        console.error("[PwaAuth] Token exchange failed:", error);
        return res.status(500).json({ error: "Failed to complete sign-in" });
      }
    },
  );
}

export default { HeliactylModule, load };
