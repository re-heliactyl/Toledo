import crypto from "node:crypto";
import { urlencoded } from "express";
import type { Application, NextFunction, Request, Response } from "express";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import loadConfig from "../handlers/config.ts";
import { validate, schemas } from "../handlers/validate.ts";
import createAuthz, { type AuthzDb, type AuthzRequest } from "../handlers/authz.ts";
import { loginRateLimit } from "../handlers/rateLimit.ts";
import { createSessionIpCheck } from "../handlers/sessionIpCheck.ts";
import {
  escapeHtml,
  isSameOriginConsentRequest,
  renderAuthHandoffPage,
  renderConsentHandoffBody,
  renderTwoFactorHandoffContent,
  sha256Base64Url,
  sha256Hex,
  verifyConsentNonce,
} from "../handlers/authHandoff.ts";
import {
  consumeOneTimeAuthToken,
  createHandoffToken,
  loadExchangeUserAndEstablishSession,
} from "../handlers/authExchange.ts";

const settings = loadConfig("./config.toml");

const DESKTOP_AUTH_TTL_MS = 10 * 60 * 1000;
const DESKTOP_CODE_TTL_MS = 2 * 60 * 1000;

export const HeliactylModule = {
  name: "Desktop Authentication",
  version: "1.0.3",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Browser-mediated PKCE authentication handoff for native desktop clients",
  author: {
    name: "aachul123",
    email: "ludo@overnode.fr",
    url: "https://achul123.pages.dev/",
  },
  contributors: [
    {
      name: "Pandev22",
      email: "matheus@overnode.fr",
      url: "https://github.com/Pandev22",
    },
  ],
  dependencies: [],
  permissions: [],
  routes: [
    { path: "/auth/desktop/start", method: "GET" },
    { path: "/auth/desktop/passkey", method: "GET" },
    { path: "/auth/desktop/complete", method: "GET" },
    { path: "/auth/desktop/complete", method: "POST" },
    { path: "/auth/desktop/error", method: "GET" },
    { path: "/api/v5/auth/desktop/exchange", method: "POST" },
  ],
  config: {},
  hooks: [],
  tags: ["core", "auth", "desktop"],
  license: "MIT",
};

interface DesktopAuthState {
  port: number;
  state: string;
  codeChallenge: string;
  provider: "discord" | "passkey";
  consentNonce: string;
  createdAt: number;
}

interface DesktopSessionUser {
  id: string | number;
  username?: string;
  email?: string;
  global_name?: string;
}

interface DesktopSessionFields {
  desktopAuth?: DesktopAuthState;
  twoFactorPending?: boolean;
  twoFactorUserId?: string;
  adminStatusCache?: unknown;
  userinfo?: DesktopSessionUser;
  sessionIp?: string | null;
  userAgent?: string;
  createdAt?: number;
  skyport?: unknown;
  pterodactyl?: unknown;
}

interface DesktopRequest extends Request {
  session: Request["session"] & DesktopSessionFields;
}

interface DesktopStartQuery {
  provider: "discord" | "passkey";
  port: number;
  state: string;
  code_challenge: string;
}

interface DesktopErrorQuery {
  error?: string;
}

interface DesktopConsentBody {
  nonce: string;
}

interface DesktopExchangeBody {
  code: string;
  codeVerifier: string;
}

function isFreshDesktopAuth(
  desktopAuth: DesktopAuthState | undefined,
): desktopAuth is DesktopAuthState {
  return Boolean(
    desktopAuth &&
      typeof desktopAuth.createdAt === "number" &&
      Date.now() - desktopAuth.createdAt <= DESKTOP_AUTH_TTL_MS,
  );
}

function buildDesktopCallbackUrl(
  desktopAuth: DesktopAuthState | undefined,
  paramsObj: Record<string, string>,
): string | null {
  const port = Number(desktopAuth?.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    return null;
  }
  const params = new URLSearchParams(paramsObj);
  if (desktopAuth?.state) {
    params.set("state", String(desktopAuth.state));
  }
  return `http://127.0.0.1:${port}/callback?${params.toString()}`;
}

function renderPasskeyPromptPage(siteName?: string, siteLogo?: string): string {
  const safeName = escapeHtml(siteName || "Heliactyl");

  return renderAuthHandoffPage({
    siteName,
    siteLogo,
    title: "Passkey Sign-In",
    centered: true,
    includeActions: true,
    includeSecondaryButton: true,
    includeStatus: true,
    includeStatusInfo: true,
    buttonTransition: true,
    bodyHtml: `<h1>Sign in with Passkey</h1>
    <p>Verify your passkey to continue signing in to the ${safeName} desktop application.</p>
    <div class="actions">
      <button id="auth-btn" class="btn-primary" type="button">Authenticate with Passkey</button>
      <button id="cancel-btn" class="btn-secondary" type="button">Cancel</button>
    </div>
    <div id="status" class="status"></div>`,
    scriptHtml: `<script>
    const authBtn = document.getElementById('auth-btn');
    const cancelBtn = document.getElementById('cancel-btn');
    const statusEl = document.getElementById('status');

    function setStatus(kind, message) {
      statusEl.className = 'status ' + kind;
      statusEl.textContent = message;
    }

    function base64urlToBuffer(base64url) {
      const padding = '='.repeat((4 - (base64url.length % 4)) % 4);
      const base64 = base64url.replace(/-/g, '+').replace(/_/g, '/') + padding;
      const binary = window.atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      return bytes.buffer;
    }

    function bufferToBase64url(buffer) {
      const bytes = new Uint8Array(buffer);
      let binary = '';
      for (let i = 0; i < bytes.byteLength; i++) {
        binary += String.fromCharCode(bytes[i]);
      }
      return window.btoa(binary).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=/g, '');
    }

    let passkeyAttemptInFlight = false;

    async function authenticate() {
      if (passkeyAttemptInFlight) {
        return;
      }
      if (!window.PublicKeyCredential) {
        setStatus('error', 'Your browser does not support passkeys.');
        return;
      }

      passkeyAttemptInFlight = true;
      authBtn.disabled = true;
      setStatus('info', 'Waiting for passkey prompt...');

      try {
        const optionsRes = await fetch('/auth/passkey/options', { credentials: 'include' });
        if (!optionsRes.ok) {
          const errData = await optionsRes.json().catch(() => ({}));
          throw new Error(errData.error || 'Failed to request passkey challenge.');
        }

        const options = await optionsRes.json();
        options.challenge = base64urlToBuffer(options.challenge);
        if (Array.isArray(options.allowCredentials)) {
          options.allowCredentials = options.allowCredentials.map((cred) => ({
            ...cred,
            id: base64urlToBuffer(cred.id),
          }));
        }

        const credential = await navigator.credentials.get({ publicKey: options });
        if (!credential) {
          throw new Error('No passkey credential returned.');
        }

        const payload = {
          id: credential.id,
          rawId: bufferToBase64url(credential.rawId),
          response: {
            clientDataJSON: bufferToBase64url(credential.response.clientDataJSON),
            authenticatorData: bufferToBase64url(credential.response.authenticatorData),
            signature: bufferToBase64url(credential.response.signature),
            userHandle: credential.response.userHandle
              ? bufferToBase64url(credential.response.userHandle)
              : undefined,
          },
          type: credential.type,
        };

        const verifyRes = await fetch('/auth/passkey/verify', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });

        const verifyData = await verifyRes.json().catch(() => ({}));
        if (!verifyRes.ok) {
          if (verifyData.code === 'USER_BANNED') {
            window.location.href = '/auth/desktop/error?error=user_banned';
            return;
          }
          throw new Error(verifyData.error || 'Passkey verification failed.');
        }

        setStatus('info', 'Verified. Returning to desktop app...');
        window.location.href = '/auth/desktop/complete';
      } catch (err) {
        passkeyAttemptInFlight = false;
        if (err && err.name === 'NotAllowedError') {
          setStatus('error', 'Passkey prompt was dismissed or timed out. Click "Authenticate with Passkey" to try again.');
        } else if (err && err.name === 'SecurityError') {
          setStatus('error', 'Security error: passkeys require HTTPS or localhost.');
        } else {
          setStatus('error', (err && err.message) || 'Failed to authenticate with passkey.');
        }
        authBtn.disabled = false;
      }
    }

    authBtn.addEventListener('click', authenticate);
    cancelBtn.addEventListener('click', () => {
      window.location.href = '/auth/desktop/error?error=cancelled';
    });

    window.addEventListener('DOMContentLoaded', () => {
      setTimeout(() => {
        authenticate();
      }, 150);
    });
  </script>`,
  });
}

function renderTwoFactorPromptPage(siteName?: string, siteLogo?: string): string {
  const safeName = escapeHtml(siteName || "Heliactyl");
  const { bodyHtml, scriptHtml } = renderTwoFactorHandoffContent({
    heading: "Two-Factor Authentication",
    description: `Enter your 6-digit authenticator code or backup code to finish signing in to ${safeName} Desktop.`,
    verifyButtonLabel: "Verify Code",
    completeUrl: "/auth/desktop/complete",
    cancelUrl: "/auth/desktop/error?error=cancelled",
    bannedRedirectUrl: "/auth/desktop/error?error=user_banned",
  });

  return renderAuthHandoffPage({
    siteName,
    siteLogo,
    title: "Two-Factor Authentication",
    bodyHtml,
    scriptHtml,
    includeInput: true,
    includeActions: true,
    includeSecondaryButton: true,
    includeStatus: true,
  });
}

function renderDesktopConsentPage(
  siteName: string | undefined,
  siteLogo: string | undefined,
  sessionUser: DesktopSessionUser | null,
  desktopAuth: DesktopAuthState,
  consentNonce: string,
): string {
  const safeName = escapeHtml(siteName || "Heliactyl");
  const accountDisplay = sessionUser?.email
    ? `${sessionUser.username || sessionUser.email} (${sessionUser.email})`
    : sessionUser?.username || "User";
  const bodyHtml = renderConsentHandoffBody({
    heading: `Authorize ${safeName} Desktop`,
    description: "Confirm that you want to sign in to the local desktop application with your account.",
    details: [
      { label: "Account", value: accountDisplay },
      { label: "Callback", value: `http://127.0.0.1:${desktopAuth?.port}/callback` },
      { label: "Method", value: desktopAuth?.provider || "passkey" },
    ],
    action: "/auth/desktop/complete",
    nonce: consentNonce,
    approveLabel: "Authorize Desktop App",
    cancelUrl: "/auth/desktop/error?error=cancelled",
  });

  return renderAuthHandoffPage({
    siteName,
    siteLogo,
    title: "Authorize Desktop App",
    maxWidth: 440,
    bodyHtml,
    includeDetails: true,
    includeActions: true,
    includeSecondaryButton: true,
  });
}

export async function load(app: Application, db: PrismaClient): Promise<void> {
  const authz = createAuthz(db as unknown as AuthzDb);
  const requireSessionIp = createSessionIpCheck({ allowExemptPaths: false });

  // Start a browser-mediated desktop login flow
  app.get(
    "/auth/desktop/start",
    validate(schemas.desktopAuthStartQuery, "query"),
    (req: Request, res: Response) => {
      const typedReq = req as DesktopRequest;
      const {
        provider,
        port,
        state,
        code_challenge: codeChallenge,
      } = req.query as unknown as DesktopStartQuery;

      typedReq.session.desktopAuth = {
        port,
        state,
        codeChallenge,
        provider,
        consentNonce: crypto.randomBytes(24).toString("hex"),
        createdAt: Date.now(),
      };

      if (provider === "discord") {
        return res.redirect("/auth/discord/login");
      }

      return res.redirect("/auth/desktop/passkey");
    },
  );

  // Render the passkey prompt page on the exact RP origin
  app.get(
    "/auth/desktop/passkey",
    validate(schemas.emptyPayload, "query"),
    (req: Request, res: Response) => {
      const typedReq = req as DesktopRequest;
      const desktopAuth = typedReq.session?.desktopAuth;
      if (!isFreshDesktopAuth(desktopAuth)) {
        if (typedReq.session) {
          delete typedReq.session.desktopAuth;
        }
        return res.redirect("/auth?error=desktop_session_expired");
      }

      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.send(renderPasskeyPromptPage(settings.website?.name, settings.website?.logo));
    },
  );

  // Non-intrusive desktop interceptors for existing web redirects (/dashboard, /auth/2fa, /auth, /banned).
  // Web visitors without an active desktopAuth session fall straight through via next().
  app.get("/dashboard", (req: Request, res: Response, next: NextFunction) => {
    const typedReq = req as DesktopRequest;
    if (
      isFreshDesktopAuth(typedReq.session?.desktopAuth) &&
      authz.hasUserSession(req as unknown as AuthzRequest) &&
      !typedReq.session?.twoFactorPending
    ) {
      return res.redirect("/auth/desktop/complete");
    }
    return next();
  });

  app.get("/auth/2fa", (req: Request, res: Response, next: NextFunction) => {
    const typedReq = req as DesktopRequest;
    if (isFreshDesktopAuth(typedReq.session?.desktopAuth) && typedReq.session?.twoFactorPending) {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      return res.send(renderTwoFactorPromptPage(settings.website?.name, settings.website?.logo));
    }
    return next();
  });

  app.get("/auth", (req: Request, res: Response, next: NextFunction) => {
    const typedReq = req as DesktopRequest;
    if (
      isFreshDesktopAuth(typedReq.session?.desktopAuth) &&
      typeof req.query?.error === "string" &&
      req.query.error.length > 0
    ) {
      return res.redirect(`/auth/desktop/error?error=${encodeURIComponent(req.query.error)}`);
    }
    return next();
  });

  app.get("/banned", (req: Request, res: Response, next: NextFunction) => {
    const typedReq = req as DesktopRequest;
    if (isFreshDesktopAuth(typedReq.session?.desktopAuth)) {
      return res.redirect("/auth/desktop/error?error=user_banned");
    }
    return next();
  });

  // Forward desktop auth errors back to the local desktop callback listener
  app.get(
    "/auth/desktop/error",
    validate(schemas.desktopAuthErrorQuery, "query"),
    (req: Request, res: Response) => {
      const typedReq = req as DesktopRequest;
      const desktopAuth = typedReq.session?.desktopAuth;
      const query = req.query as unknown as DesktopErrorQuery;
      const reason = query?.error || "desktop_auth_failed";

      if (typedReq.session?.desktopAuth) {
        delete typedReq.session.desktopAuth;
      }

      const callbackUrl = buildDesktopCallbackUrl(desktopAuth, { error: reason });
      if (callbackUrl) {
        return res.redirect(callbackUrl);
      }

      return res.redirect(`/auth?error=${encodeURIComponent(reason)}`);
    },
  );

  // Render explicit user consent confirmation before issuing PKCE handoff code
  app.get(
    "/auth/desktop/complete",
    requireSessionIp,
    validate(schemas.emptyPayload, "query"),
    async (req: Request, res: Response) => {
      const typedReq = req as DesktopRequest;
      const desktopAuth = typedReq.session?.desktopAuth;
      if (!isFreshDesktopAuth(desktopAuth)) {
        if (typedReq.session?.desktopAuth) {
          delete typedReq.session.desktopAuth;
        }
        return res.redirect("/auth?error=desktop_session_expired");
      }

      if (typedReq.session?.twoFactorPending) {
        return res.redirect("/auth/2fa");
      }

      if (!authz.hasUserSession(req as unknown as AuthzRequest)) {
        const callbackUrl = buildDesktopCallbackUrl(desktopAuth, { error: "not_authenticated" });
        delete typedReq.session.desktopAuth;
        return res.redirect(callbackUrl || "/auth");
      }

      try {
        const banRecord = await authz.getFreshSessionUserRecord(req as unknown as AuthzRequest);
        if (authz.isUserBanned(banRecord)) {
          const callbackUrl = buildDesktopCallbackUrl(desktopAuth, { error: "user_banned" });
          delete typedReq.session.desktopAuth;
          return res.redirect(callbackUrl || "/banned");
        }

        if (!desktopAuth.consentNonce) {
          desktopAuth.consentNonce = crypto.randomBytes(24).toString("hex");
        }

        const sessionUser = authz.getSessionUser(req as unknown as AuthzRequest);
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        return res.send(
          renderDesktopConsentPage(
            settings.website?.name,
            settings.website?.logo,
            sessionUser,
            desktopAuth,
            desktopAuth.consentNonce,
          ),
        );
      } catch (error) {
        console.error("[DesktopAuth] Failed to render desktop consent:", error);
        const callbackUrl = buildDesktopCallbackUrl(desktopAuth, { error: "desktop_handoff_failed" });
        delete typedReq.session.desktopAuth;
        return res.redirect(callbackUrl || "/auth?error=desktop_handoff_failed");
      }
    },
  );

  // Finalize browser authentication after explicit POST consent and issue a short-lived PKCE-bound one-time code
  app.post(
    "/auth/desktop/complete",
    requireSessionIp,
    urlencoded({ extended: false, limit: "1kb", parameterLimit: 1 }),
    validate(schemas.desktopAuthConsent),
    async (req: Request, res: Response) => {
      const typedReq = req as DesktopRequest;
      const desktopAuth = typedReq.session?.desktopAuth;
      if (!isFreshDesktopAuth(desktopAuth)) {
        if (typedReq.session?.desktopAuth) {
          delete typedReq.session.desktopAuth;
        }
        return res.redirect("/auth?error=desktop_session_expired");
      }

      if (typedReq.session?.twoFactorPending) {
        return res.redirect("/auth/2fa");
      }

      if (!authz.hasUserSession(req as unknown as AuthzRequest)) {
        const callbackUrl = buildDesktopCallbackUrl(desktopAuth, { error: "not_authenticated" });
        delete typedReq.session.desktopAuth;
        return res.redirect(callbackUrl || "/auth");
      }

      if (!isSameOriginConsentRequest(req)) {
        delete typedReq.session.desktopAuth;
        return res.status(403).send("Cross-site desktop handoff rejected.");
      }

      const body = req.body as DesktopConsentBody | undefined;
      if (!verifyConsentNonce(desktopAuth.consentNonce, body?.nonce)) {
        delete typedReq.session.desktopAuth;
        return res.status(403).send("Invalid or expired desktop consent confirmation.");
      }

      try {
        const banRecord = await authz.getFreshSessionUserRecord(req as unknown as AuthzRequest);
        if (authz.isUserBanned(banRecord)) {
          const callbackUrl = buildDesktopCallbackUrl(desktopAuth, { error: "user_banned" });
          delete typedReq.session.desktopAuth;
          return res.redirect(callbackUrl || "/banned");
        }

        const sessionUser = authz.getSessionUser(req as unknown as AuthzRequest);
        if (!sessionUser) {
          const callbackUrl = buildDesktopCallbackUrl(desktopAuth, { error: "not_authenticated" });
          delete typedReq.session.desktopAuth;
          return res.redirect(callbackUrl || "/auth");
        }
        const rawCode = crypto.randomBytes(32).toString("hex");
        const tokenHash = sha256Hex(rawCode);

        const created = await createHandoffToken(req, db, {
          userId: String(sessionUser.id),
          token: tokenHash,
          type: `desktop:${desktopAuth.codeChallenge}`,
          expiresAt: new Date(Date.now() + DESKTOP_CODE_TTL_MS),
        });
        if (!created) {
          const callbackUrl = buildDesktopCallbackUrl(desktopAuth, { error: "not_authenticated" });
          delete typedReq.session.desktopAuth;
          return res.redirect(callbackUrl || "/auth");
        }

        const callbackUrl = buildDesktopCallbackUrl(desktopAuth, { code: rawCode });
        delete typedReq.session.desktopAuth;

        if (!callbackUrl) {
          return res.status(400).send("Invalid desktop callback port.");
        }

        return res.redirect(callbackUrl);
      } catch (error) {
        console.error("[DesktopAuth] Failed to complete desktop handoff:", error);
        const callbackUrl = buildDesktopCallbackUrl(desktopAuth, { error: "desktop_handoff_failed" });
        delete typedReq.session.desktopAuth;
        return res.redirect(callbackUrl || "/auth?error=desktop_handoff_failed");
      }
    },
  );

  // Exchange the one-time PKCE code for a native app express-session cookie
  app.post(
    "/api/v5/auth/desktop/exchange",
    loginRateLimit,
    validate(schemas.desktopAuthExchange),
    async (req: Request, res: Response) => {
      try {
        const { code, codeVerifier } = req.body as DesktopExchangeBody;
        const tokenHash = sha256Hex(code);
        const expectedType = `desktop:${sha256Base64Url(codeVerifier)}`;

        const result = await consumeOneTimeAuthToken(db, tokenHash, expectedType);
        if (result.status !== "consumed") {
          return res.status(401).json({ error: "Invalid or expired desktop authentication code" });
        }

        const fallbackApp = (settings.website?.name || "Toledo").replace(/[^a-zA-Z0-9]/g, "") || "Toledo";
        const sessionUser = await loadExchangeUserAndEstablishSession(
          req,
          res,
          db,
          authz,
          result.record.userId,
          {
            logPrefix: "DesktopAuth",
            fallbackUserAgent: `${fallbackApp}Desktop/1.0`,
          },
        );
        if (!sessionUser) {
          return;
        }

        return res.json({
          success: true,
          user: sessionUser,
        });
      } catch (error) {
        console.error("[DesktopAuth] Token exchange failed:", error);
        return res.status(500).json({ error: "Failed to exchange desktop authentication code" });
      }
    },
  );
}

export default { HeliactylModule, load };
