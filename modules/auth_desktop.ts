import crypto from "node:crypto";
import { urlencoded } from "express";
import type { Application, NextFunction, Request, Response } from "express";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import loadConfig from "../handlers/config.ts";
import { validate, schemas } from "../handlers/validate.ts";
import createAuthz, { type AuthzDb, type AuthzRequest } from "../handlers/authz.ts";
import { getClientIp } from "../handlers/antiVpnAllowlist.ts";
import { loginRateLimit } from "../handlers/rateLimit.ts";
import {
  skyport,
  adaptUser,
  adaptApplicationServer,
} from "../handlers/skyportRuntime.ts";

const settings = loadConfig("./config.toml");

const DESKTOP_AUTH_TTL_MS = 10 * 60 * 1000;
const DESKTOP_CODE_TTL_MS = 2 * 60 * 1000;

export const HeliactylModule = {
  name: "Desktop Authentication",
  version: "1.0.1",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Browser-mediated PKCE authentication handoff for native desktop clients",
  author: {
    name: "aachul123",
    email: "ludo@overnode.fr",
    url: "https://achul123.pages.dev/",
  },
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

function escapeHtml(value: unknown): string {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function sha256Base64Url(value: string): string {
  return crypto.createHash("sha256").update(value).digest("base64url");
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
  const safeLogo = escapeHtml(siteLogo || "");

  return `<!DOCTYPE html>
<html lang="en" class="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Passkey Sign-In - ${safeName}</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #090a0e;
      --card: #11131a;
      --border: #242936;
      --text: #f5f7fa;
      --muted: #8e98a8;
      --accent: #6366f1;
      --danger: #ef4444;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
      padding: 24px;
    }
    .card {
      width: 100%;
      max-width: 420px;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 28px;
      text-align: center;
    }
    .logo {
      height: 36px;
      width: auto;
      margin-bottom: 18px;
      border-radius: 6px;
    }
    h1 { margin: 0 0 8px; font-size: 20px; font-weight: 600; }
    p { margin: 0 0 22px; font-size: 14px; line-height: 1.5; color: var(--muted); }
    .actions { display: flex; flex-direction: column; gap: 10px; }
    button {
      width: 100%;
      height: 42px;
      border-radius: 8px;
      font-size: 14px;
      font-weight: 500;
      cursor: pointer;
      border: 1px solid transparent;
      transition: opacity 0.15s ease;
    }
    button:disabled { opacity: 0.6; cursor: not-allowed; }
    .btn-primary { background: #ffffff; color: #090a0e; }
    .btn-secondary { background: transparent; color: var(--muted); border-color: var(--border); }
    .status {
      margin-top: 16px;
      padding: 10px 12px;
      border-radius: 8px;
      font-size: 13px;
      display: none;
      text-align: left;
    }
    .status.error {
      display: block;
      background: rgba(239, 68, 68, 0.12);
      border: 1px solid rgba(239, 68, 68, 0.25);
      color: #fca5a5;
    }
    .status.info {
      display: block;
      background: rgba(99, 102, 241, 0.12);
      border: 1px solid rgba(99, 102, 241, 0.25);
      color: #c7d2fe;
    }
  </style>
</head>
<body>
  <div class="card">
    ${safeLogo ? `<img class="logo" src="${safeLogo}" alt="${safeName}" />` : ""}
    <h1>Sign in with Passkey</h1>
    <p>Verify your passkey to continue signing in to the ${safeName} desktop application.</p>
    <div class="actions">
      <button id="auth-btn" class="btn-primary" type="button">Authenticate with Passkey</button>
      <button id="cancel-btn" class="btn-secondary" type="button">Cancel</button>
    </div>
    <div id="status" class="status"></div>
  </div>
  <script>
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
  </script>
</body>
</html>`;
}

function renderTwoFactorPromptPage(siteName?: string, siteLogo?: string): string {
  const safeName = escapeHtml(siteName || "Heliactyl");
  const safeLogo = escapeHtml(siteLogo || "");

  return `<!DOCTYPE html>
<html lang="en" class="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Two-Factor Authentication - ${safeName}</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #090a0e;
      --card: #11131a;
      --border: #242936;
      --text: #f5f7fa;
      --muted: #8e98a8;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
      padding: 24px;
    }
    .card {
      width: 100%;
      max-width: 420px;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 28px;
    }
    .logo { height: 34px; width: auto; margin-bottom: 16px; border-radius: 6px; }
    h1 { margin: 0 0 8px; font-size: 20px; font-weight: 600; }
    p { margin: 0 0 20px; font-size: 14px; line-height: 1.5; color: var(--muted); }
    input {
      width: 100%;
      height: 44px;
      padding: 0 14px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: #0b0d13;
      color: var(--text);
      font-size: 16px;
      letter-spacing: 0.2em;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      margin-bottom: 14px;
    }
    .actions { display: flex; flex-direction: column; gap: 10px; }
    button {
      width: 100%;
      height: 42px;
      border-radius: 8px;
      font-size: 14px;
      font-weight: 500;
      cursor: pointer;
      border: 1px solid transparent;
    }
    button:disabled { opacity: 0.6; cursor: not-allowed; }
    .btn-primary { background: #ffffff; color: #090a0e; }
    .btn-secondary { background: transparent; color: var(--muted); border-color: var(--border); }
    .status {
      margin-top: 14px;
      padding: 10px 12px;
      border-radius: 8px;
      font-size: 13px;
      display: none;
    }
    .status.error {
      display: block;
      background: rgba(239, 68, 68, 0.12);
      border: 1px solid rgba(239, 68, 68, 0.25);
      color: #fca5a5;
    }
  </style>
</head>
<body>
  <div class="card">
    ${safeLogo ? `<img class="logo" src="${safeLogo}" alt="${safeName}" />` : ""}
    <h1>Two-Factor Authentication</h1>
    <p>Enter your 6-digit authenticator code or backup code to finish signing in to ${safeName} Desktop.</p>
    <form id="twofa-form">
      <input id="code-input" type="text" placeholder="000000" autocomplete="one-time-code" autofocus required />
      <div class="actions">
        <button id="verify-btn" class="btn-primary" type="submit">Verify Code</button>
        <button id="cancel-btn" class="btn-secondary" type="button">Cancel</button>
      </div>
    </form>
    <div id="status" class="status"></div>
  </div>
  <script>
    const form = document.getElementById('twofa-form');
    const codeInput = document.getElementById('code-input');
    const verifyBtn = document.getElementById('verify-btn');
    const cancelBtn = document.getElementById('cancel-btn');
    const statusEl = document.getElementById('status');

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const code = codeInput.value.trim();
      if (!code) return;
      verifyBtn.disabled = true;
      statusEl.className = 'status';
      statusEl.textContent = '';

      try {
        const res = await fetch('/auth/2fa/verify', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          if (data.code === 'USER_BANNED') {
            window.location.href = '/auth/desktop/error?error=user_banned';
            return;
          }
          throw new Error(data.error || 'Invalid verification code.');
        }
        window.location.href = '/auth/desktop/complete';
      } catch (err) {
        statusEl.className = 'status error';
        statusEl.textContent = (err && err.message) || 'Verification failed.';
        verifyBtn.disabled = false;
      }
    });

    cancelBtn.addEventListener('click', () => {
      window.location.href = '/auth/desktop/error?error=cancelled';
    });
  </script>
</body>
</html>`;
}

function renderDesktopConsentPage(
  siteName: string | undefined,
  siteLogo: string | undefined,
  sessionUser: DesktopSessionUser | null,
  desktopAuth: DesktopAuthState,
  consentNonce: string,
): string {
  const safeName = escapeHtml(siteName || "Heliactyl");
  const safeLogo = escapeHtml(siteLogo || "");
  const safeUsername = escapeHtml(sessionUser?.username || sessionUser?.email || "User");
  const safeEmail = escapeHtml(sessionUser?.email || "");
  const safePort = escapeHtml(desktopAuth?.port);
  const safeProvider = escapeHtml(desktopAuth?.provider || "passkey");
  const safeNonce = escapeHtml(consentNonce);

  return `<!DOCTYPE html>
<html lang="en" class="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Authorize Desktop App - ${safeName}</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #090a0e;
      --card: #11131a;
      --border: #242936;
      --text: #f5f7fa;
      --muted: #8e98a8;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
      padding: 24px;
    }
    .card {
      width: 100%;
      max-width: 440px;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 28px;
    }
    .logo { height: 34px; width: auto; margin-bottom: 16px; border-radius: 6px; }
    h1 { margin: 0 0 8px; font-size: 20px; font-weight: 600; }
    p { margin: 0 0 18px; font-size: 14px; line-height: 1.5; color: var(--muted); }
    .details {
      background: #0b0d13;
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 12px 14px;
      font-size: 13px;
      margin-bottom: 18px;
      line-height: 1.6;
    }
    .actions { display: flex; flex-direction: column; gap: 10px; }
    button {
      width: 100%;
      height: 42px;
      border-radius: 8px;
      font-size: 14px;
      font-weight: 500;
      cursor: pointer;
      border: 1px solid transparent;
    }
    .btn-primary { background: #ffffff; color: #090a0e; }
    .btn-secondary { background: transparent; color: var(--muted); border-color: var(--border); }
  </style>
</head>
<body>
  <div class="card">
    ${safeLogo ? `<img class="logo" src="${safeLogo}" alt="${safeName}" />` : ""}
    <h1>Authorize ${safeName} Desktop</h1>
    <p>Confirm that you want to sign in to the local desktop application with your account.</p>
    <div class="details">
      <div><strong>Account:</strong> ${safeUsername}${safeEmail ? ` (${safeEmail})` : ""}</div>
      <div><strong>Callback:</strong> http://127.0.0.1:${safePort}/callback</div>
      <div><strong>Method:</strong> ${safeProvider}</div>
    </div>
    <form method="POST" action="/auth/desktop/complete">
      <input type="hidden" name="nonce" value="${safeNonce}" />
      <div class="actions">
        <button class="btn-primary" type="submit">Authorize Desktop App</button>
        <button class="btn-secondary" type="button" onclick="window.location.href='/auth/desktop/error?error=cancelled'">Cancel</button>
      </div>
    </form>
  </div>
</body>
</html>`;
}

export async function load(app: Application, db: PrismaClient): Promise<void> {
  const authz = createAuthz(db as unknown as AuthzDb);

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

      const secFetchSite = req.headers?.["sec-fetch-site"];
      if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
        delete typedReq.session.desktopAuth;
        return res.status(403).send("Cross-site desktop handoff rejected.");
      }

      const body = req.body as DesktopConsentBody | undefined;
      const submittedNonce = String(body?.nonce || "");
      const expectedNonce = String(desktopAuth.consentNonce || "");
      const nonceBufA = Buffer.from(submittedNonce, "utf8");
      const nonceBufB = Buffer.from(expectedNonce, "utf8");
      if (
        !expectedNonce ||
        nonceBufA.length !== nonceBufB.length ||
        !crypto.timingSafeEqual(nonceBufA, nonceBufB)
      ) {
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

        await db.authToken.create({
          data: {
            userId: String(sessionUser.id),
            token: tokenHash,
            type: `desktop:${desktopAuth.codeChallenge}`,
            expiresAt: new Date(Date.now() + DESKTOP_CODE_TTL_MS),
          },
        });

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
        const typedReq = req as DesktopRequest;
        const { code, codeVerifier } = req.body as DesktopExchangeBody;
        const tokenHash = sha256Hex(code);
        const expectedType = `desktop:${sha256Base64Url(codeVerifier)}`;
        const now = new Date();

        const authToken = await db.authToken.findUnique({
          where: { token: tokenHash },
        });

        if (
          !authToken ||
          authToken.type !== expectedType ||
          authToken.usedAt ||
          authToken.expiresAt <= now
        ) {
          return res.status(401).json({ error: "Invalid or expired desktop authentication code" });
        }

        const consumeTime = new Date();
        const consumed = await db.authToken.updateMany({
          where: {
            id: authToken.id,
            usedAt: null,
            type: expectedType,
            expiresAt: { gt: consumeTime },
          },
          data: { usedAt: consumeTime },
        });

        if (consumed.count !== 1) {
          return res.status(401).json({ error: "Invalid or expired desktop authentication code" });
        }

        const user = await db.user.findUnique({
          where: { id: authToken.userId },
          select: {
            id: true,
            username: true,
            email: true,
            skyportId: true,
            isBanned: true,
            banReason: true,
            bannedAt: true,
            bannedByUserId: true,
            bannedByUsername: true,
          },
        });

        if (!user) {
          return res.status(404).json({ error: "User not found" });
        }

        if (authz.isUserBanned(user as unknown as Parameters<typeof authz.isUserBanned>[0])) {
          return authz.denyBannedRequest(
            req,
            res,
            user as unknown as Parameters<typeof authz.denyBannedRequest>[2],
            { forceJson: true },
          );
        }

        await new Promise<void>((resolve, reject) => {
          if (typeof typedReq.session.regenerate === "function") {
            typedReq.session.regenerate((err?: unknown) => (err ? reject(err) : resolve()));
          } else {
            delete typedReq.session.adminStatusCache;
            delete typedReq.session.skyport;
            delete typedReq.session.pterodactyl;
            delete typedReq.session.twoFactorPending;
            delete typedReq.session.twoFactorUserId;
            resolve();
          }
        });

        const clientIp = getClientIp(req);
        typedReq.session.userinfo = {
          id: user.id,
          username: user.username,
          email: user.email,
          global_name: user.username,
        };
        typedReq.session.sessionIp = clientIp;
        const fallbackApp = (settings.website?.name || "Toledo").replace(/[^a-zA-Z0-9]/g, "") || "Toledo";
        typedReq.session.userAgent = req.headers["user-agent"] || `${fallbackApp}Desktop/1.0`;
        typedReq.session.createdAt = Date.now();

        if (user.skyportId) {
          try {
            const [skyportUser, rawServers] = await Promise.all([
              skyport.application.users.get(user.skyportId),
              skyport.application.servers.listByUser(user.skyportId, "node,cargo,allocation"),
            ]);
            const adaptedServers = rawServers.map((s) => adaptApplicationServer(s));
            const panelUser = adaptUser(skyportUser, adaptedServers);
            typedReq.session.skyport = panelUser.attributes;
            typedReq.session.pterodactyl = panelUser.attributes;
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            console.error("[DesktopAuth] Error fetching Skyport panel data:", message);
          }
        }

        await new Promise<void>((resolve, reject) => {
          if (typeof typedReq.session.save === "function") {
            typedReq.session.save((err?: unknown) => (err ? reject(err) : resolve()));
          } else {
            resolve();
          }
        });

        return res.json({
          success: true,
          user: {
            id: user.id,
            username: user.username,
            email: user.email,
            global_name: user.username,
          },
        });
      } catch (error) {
        console.error("[DesktopAuth] Token exchange failed:", error);
        return res.status(500).json({ error: "Failed to exchange desktop authentication code" });
      }
    },
  );
}

export default { HeliactylModule, load };
