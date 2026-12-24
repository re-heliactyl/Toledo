import assert from "node:assert";
import crypto from "node:crypto";
import * as authDesktopModule from "../modules/auth_desktop.ts";

interface DesktopAuthSession {
  port: number;
  codeChallenge: string;
  consentNonce?: string;
}

interface MockSession {
  desktopAuth?: DesktopAuthSession;
  userinfo?: { id: string; username: string; email?: string };
}

interface MockRequest {
  query?: Record<string, string | number>;
  body?: Record<string, unknown>;
  headers?: Record<string, string>;
  ip?: string;
  session: MockSession;
  sessionID?: string;
  sessionStore?: { get(sid: string, cb: (err: null, session: MockSession) => void): void };
}

interface MockResponse {
  statusCode?: number;
  body?: unknown;
  status?(code: number): this;
  setHeader?(): void;
  send?(body: unknown): this;
  json?(data: unknown): this;
  redirect?(url: string): void;
}

type RouteHandler = (req: MockRequest, res: MockResponse) => Promise<unknown> | unknown;

interface TokenRecord {
  id: string;
  token: string;
  type: string;
  userId: string;
  usedAt: Date | null;
  expiresAt: Date;
  createdAt: Date;
}

assert.strictEqual(authDesktopModule.HeliactylModule.name, "Desktop Authentication");
assert.strictEqual(authDesktopModule.HeliactylModule.version, "1.0.2");

(async () => {
  const routes: Record<string, RouteHandler> = {};
  const mockApp = {
    get(path: string, ...handlers: RouteHandler[]): void {
      const last = handlers[handlers.length - 1];
      if (last) routes["GET " + path] = last;
    },
    post(path: string, ...handlers: RouteHandler[]): void {
      const last = handlers[handlers.length - 1];
      if (last) routes["POST " + path] = last;
    },
  };

  const tokenStore = new Map<string, TokenRecord>();
  const mockDb = {
    authToken: {
      create: async ({
        data,
      }: {
        data: { token: string; type: string; userId: string; expiresAt: Date };
      }): Promise<TokenRecord> => {
        const record: TokenRecord = {
          id: "tok-" + tokenStore.size,
          usedAt: null,
          createdAt: new Date(),
          ...data,
        };
        tokenStore.set(data.token, record);
        return record;
      },
      findUnique: async ({ where }: { where: { token: string } }): Promise<TokenRecord | null> => {
        return tokenStore.get(where.token) ?? null;
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: { id: string; type: string; expiresAt: { gt: Date } };
        data: { usedAt: Date };
      }): Promise<{ count: number }> => {
        for (const record of tokenStore.values()) {
          if (
            record.id === where.id &&
            record.usedAt === null &&
            record.type === where.type &&
            record.expiresAt > where.expiresAt.gt
          ) {
            record.usedAt = data.usedAt;
            return { count: 1 };
          }
        }
        return { count: 0 };
      },
    },
    user: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        if (where.id === "user-desktop-1") {
          return {
            id: "user-desktop-1",
            username: "desktop_user",
            email: "desktop@example.com",
            skyportId: null,
            isBanned: false,
          };
        }
        if (where.id === "user-desktop-banned") {
          return {
            id: "user-desktop-banned",
            username: "banned_user",
            email: "banned@example.com",
            skyportId: null,
            isBanned: true,
            banReason: "Violation",
            bannedAt: new Date(),
            bannedByUserId: "admin-1",
            bannedByUsername: "Admin",
          };
        }
        return null;
      },
    },
  };

  await authDesktopModule.load(
    mockApp as unknown as Parameters<typeof authDesktopModule.load>[0],
    mockDb as unknown as Parameters<typeof authDesktopModule.load>[1],
  );

  const codeVerifier = "verifier_abcdefghijklmnopqrstuvwxyz_0123456789";
  const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
  const state = "state_1234567890abcdef";

  // 1. Start Discord desktop flow
  const startReq: MockRequest = {
    query: { provider: "discord", port: 45123, state, code_challenge: codeChallenge },
    session: {},
  };
  let startRedirect: string | null = null;
  const startRes: MockResponse = {
    redirect(url: string) {
      startRedirect = url;
    },
  };
  const startHandler = routes["GET /auth/desktop/start"];
  assert.ok(startHandler);
  startHandler(startReq, startRes);
  assert.strictEqual(startRedirect, "/auth/discord/login");
  assert.ok(startReq.session.desktopAuth);
  assert.strictEqual(startReq.session.desktopAuth.port, 45123);
  assert.strictEqual(startReq.session.desktopAuth.codeChallenge, codeChallenge);
  console.log("PASS: GET /auth/desktop/start initializes desktopAuth session and redirects");

  // 2. GET /auth/desktop/complete renders explicit consent page (no silent code minting)
  const consentReq: MockRequest = {
    session: {
      desktopAuth: startReq.session.desktopAuth,
      userinfo: { id: "user-desktop-1", username: "desktop_user", email: "desktop@example.com" },
    },
  };
  const consentState: { html: string | null; redirect: string | null } = {
    html: null,
    redirect: null,
  };
  const consentRes: MockResponse = {
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    setHeader() {},
    send(body: unknown) {
      consentState.html = String(body);
      return this;
    },
    redirect(url: string) {
      consentState.redirect = url;
    },
  };
  const getCompleteHandler = routes["GET /auth/desktop/complete"];
  assert.ok(getCompleteHandler);
  await getCompleteHandler(consentReq, consentRes);
  assert.strictEqual(consentState.redirect, null, "GET /auth/desktop/complete must not silently redirect");
  assert.ok(consentState.html && consentState.html.includes('method="POST" action="/auth/desktop/complete"'));
  assert.ok(consentReq.session.desktopAuth?.consentNonce, "Consent nonce must be set");
  console.log("PASS: GET /auth/desktop/complete renders explicit POST consent page");

  // 2b. POST /auth/desktop/complete with valid nonce issues one-time hashed code
  const completeReq: MockRequest = {
    body: { nonce: consentReq.session.desktopAuth.consentNonce },
    headers: { "sec-fetch-site": "same-origin" },
    session: {
      desktopAuth: consentReq.session.desktopAuth,
      userinfo: { id: "user-desktop-1", username: "desktop_user", email: "desktop@example.com" },
    },
    sessionID: "sid-desktop-1",
    sessionStore: { get: (_sid, cb) => cb(null, completeReq.session) },
  };
  let completeRedirect = "";
  const completeRes: MockResponse = {
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    send(body: unknown) {
      this.body = body;
      return this;
    },
    redirect(url: string) {
      completeRedirect = url;
    },
  };
  const postCompleteHandler = routes["POST /auth/desktop/complete"];
  assert.ok(postCompleteHandler);
  await postCompleteHandler(completeReq, completeRes);
  assert.ok(completeRedirect.startsWith("http://127.0.0.1:45123/callback?"));
  const callbackUrl = new URL(completeRedirect);
  const rawCode = callbackUrl.searchParams.get("code");
  assert.ok(rawCode && rawCode.length === 64);
  assert.strictEqual(callbackUrl.searchParams.get("state"), state);
  assert.strictEqual(completeReq.session.desktopAuth, undefined);
  console.log("PASS: POST /auth/desktop/complete issues PKCE-bound one-time code");

  // 3. Exchange rejects wrong codeVerifier
  const exchangeHandler = routes["POST /api/v5/auth/desktop/exchange"];
  assert.ok(exchangeHandler);

  const badExchangeReq: MockRequest = {
    body: { code: rawCode, codeVerifier: "wrong_verifier_abcdefghijklmnopqrstuvwxyz_0123" },
    session: {},
    headers: { "user-agent": "OvernodeDesktop/1.0" },
    ip: "127.0.0.1",
  };
  let badStatus = 200;
  const badState: { json: { error?: string } | null } = { json: null };
  await exchangeHandler(badExchangeReq, {
    status(c: number) {
      badStatus = c;
      return this;
    },
    json(d: unknown) {
      badState.json = d as { error?: string };
      return this;
    },
  });
  assert.strictEqual(badStatus, 401);
  assert.ok(badState.json?.error);
  console.log("PASS: POST /api/v5/auth/desktop/exchange rejects wrong PKCE codeVerifier");

  // 4. Exchange succeeds with valid codeVerifier and establishes session
  const goodExchangeReq: MockRequest = {
    body: { code: rawCode, codeVerifier },
    session: {},
    headers: { "user-agent": "OvernodeDesktop/1.0" },
    ip: "127.0.0.1",
  };
  let goodStatus = 200;
  const goodState: { json: { success?: boolean; user?: { id: string } } | null } = { json: null };
  await exchangeHandler(goodExchangeReq, {
    status(c: number) {
      goodStatus = c;
      return this;
    },
    json(d: unknown) {
      goodState.json = d as { success?: boolean; user?: { id: string } };
      return this;
    },
  });
  assert.strictEqual(goodStatus, 200);
  assert.strictEqual(goodState.json?.success, true);
  assert.strictEqual(goodState.json?.user?.id, "user-desktop-1");
  assert.strictEqual(goodExchangeReq.session.userinfo?.username, "desktop_user");
  console.log("PASS: POST /api/v5/auth/desktop/exchange establishes session on valid PKCE exchange");

  // 5. Replay attack fails
  const replayReq: MockRequest = {
    body: { code: rawCode, codeVerifier },
    session: {},
    headers: { "user-agent": "OvernodeDesktop/1.0" },
    ip: "127.0.0.1",
  };
  let replayStatus = 200;
  await exchangeHandler(replayReq, {
    status(c: number) {
      replayStatus = c;
      return this;
    },
    json() {
      return this;
    },
  });
  assert.strictEqual(replayStatus, 401);
  console.log("PASS: Replay of consumed desktop code is rejected");

  console.log("ALL DESKTOP AUTH TESTS PASSED");
})().catch((err: unknown) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
