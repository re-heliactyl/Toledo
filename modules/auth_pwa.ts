import crypto from "node:crypto";
import { urlencoded } from "express";
import type { Application, Request, Response } from "express";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import createAuthz, { type AuthzDb, type AuthzRequest, type AuthzSession } from "../handlers/authz.ts";
import { validate, schemas } from "../handlers/validate.ts";
import { getErrorCode } from "../handlers/errors.ts";
import { pwaAuthExchangeRateLimit } from "../handlers/rateLimit.ts";
import {
  isSameOriginConsentRequest,
  saveSession,
  sha256Base64Url,
  sha256Hex,
  verifyConsentNonce,
} from "../handlers/authHandoff.ts";
import {
  consumeOneTimeAuthToken,
  loadExchangeUserAndEstablishSession,
} from "../handlers/authExchange.ts";
import {
  PWA_CODE_TTL_MS,
  clearAndFailPwaAuth,
  isFreshPwaAuth,
  renderPwaConsentBody,
  renderPwaTwoFactorPage,
  sendPwaHtml,
  sendPwaSuccessPage,
  type PwaAuthState,
} from "../handlers/pwaAuth.ts";

export const HeliactylModule = {
  name: "PWA Authentication",
  version: "1.0.0",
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

interface PwaExchangeBody {
  codeVerifier: string;
}

export async function load(app: Application, db: PrismaClient): Promise<void> {
  const authz = createAuthz(db as unknown as AuthzDb);

  app.get("/auth/pwa/2fa", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    const session = req.session as unknown as PwaSession;
    if (!isFreshPwaAuth(session.pwaAuth)) {
      await clearAndFailPwaAuth(req, res, "discord_session_expired");
      return;
    }
    if (!session.twoFactorPending) {
      res.redirect("/auth/pwa/complete");
      return;
    }
    const { bodyHtml, scriptHtml } = renderPwaTwoFactorPage();
    sendPwaHtml(res, 200, "Two-Factor Authentication", bodyHtml, scriptHtml, {
      includeInput: true,
      includeActions: true,
      includeStatus: true,
      includeHint: true,
    });
  });

  app.get("/auth/pwa/complete", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    const authReq = req as unknown as AuthzRequest;
    const session = req.session as unknown as PwaSession;
    const pwaAuth = session.pwaAuth;

    if (!isFreshPwaAuth(pwaAuth)) {
      await clearAndFailPwaAuth(req, res, "discord_session_expired");
      return;
    }

    if (session.twoFactorPending) {
      res.redirect("/auth/pwa/2fa");
      return;
    }

    if (!authz.hasUserSession(authReq)) {
      await clearAndFailPwaAuth(req, res, "discord_session_expired", 401);
      return;
    }

    try {
      const banRecord = await authz.getFreshSessionUserRecord(authReq);
      if (authz.isUserBanned(banRecord)) {
        await clearAndFailPwaAuth(req, res, "user_banned", 403);
        return;
      }

      if (!pwaAuth.consentNonce) {
        pwaAuth.consentNonce = crypto.randomBytes(24).toString("hex");
        await saveSession(req);
      }

      const sessionUser = authz.getSessionUser(authReq);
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

      if (session.twoFactorPending) {
        res.redirect("/auth/pwa/2fa");
        return;
      }

      if (!authz.hasUserSession(authReq)) {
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
        const banRecord = await authz.getFreshSessionUserRecord(authReq);
        if (authz.isUserBanned(banRecord)) {
          await clearAndFailPwaAuth(req, res, "user_banned", 403);
          return;
        }

        const sessionUser = authz.getSessionUser(authReq);
        if (!sessionUser) {
          await clearAndFailPwaAuth(req, res, "discord_session_expired", 401);
          return;
        }

        const tokenHash = sha256Hex(`pwa:${pwaAuth.codeChallenge}`);
        try {
          await db.authToken.create({
            data: {
              userId: String(sessionUser.id),
              token: tokenHash,
              type: "pwa_discord",
              expiresAt: new Date(Date.now() + PWA_CODE_TTL_MS),
            },
          });
        } catch (error) {
          if (getErrorCode(error) !== "P2002") {
            throw error;
          }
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
        const tokenHash = sha256Hex(`pwa:${codeChallenge}`);

        const result = await consumeOneTimeAuthToken(db, tokenHash, "pwa_discord");
        if (result.status === "missing") {
          return res.status(202).json({ status: "pending" });
        }
        if (result.status === "expired") {
          return res.status(410).json({
            status: "expired",
            error: "Sign-in session expired. Please try again.",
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
