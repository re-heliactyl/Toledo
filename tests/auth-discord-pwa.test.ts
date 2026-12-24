import assert from "node:assert";
import crypto from "node:crypto";
import * as authDiscordModule from "../modules/auth_discord.ts";
import * as authPwaModule from "../modules/auth_pwa.ts";
import { verifyPwaOAuthState } from "../handlers/pwaAuth.ts";

interface PwaAuthSession {
  codeChallenge: string;
  pairingCode: string;
  handoff: boolean;
  consentNonce?: string;
  createdAt: number;
}

interface MockSession {
  oauthState?: string;
  pwaAuth?: PwaAuthSession;
  twoFactorPending?: boolean;
  twoFactorUserId?: string;
  userinfo?: { id: string; username: string; email?: string; global_name?: string };
  sessionIp?: string | null;
  userAgent?: string;
  createdAt?: number;
  save?: (cb: (err?: unknown) => void) => void;
  regenerate?: (cb: (err?: unknown) => void) => void;
}

interface MockRequest {
  query?: Record<string, string | number>;
  body?: Record<string, unknown>;
  headers?: Record<string, string>;
  ip?: string;
  path?: string;
  session: MockSession;
  sessionID?: string;
  sessionStore?: { get(sid: string, cb: (err: null, session: MockSession) => void): void };
}

interface MockResponse {
  statusCode?: number;
  headers: Record<string, string>;
  body?: unknown;
  redirectUrl?: string;
  status(code: number): this;
  setHeader(name: string, value: string): void;
  send(body: unknown): this;
  json(data: unknown): this;
  redirect(url: string): void;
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

function createMockResponse(): MockResponse {
  return {
    statusCode: 200,
    headers: {},
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    setHeader(name: string, value: string) {
      this.headers[name.toLowerCase()] = value;
    },
    send(body: unknown) {
      this.body = body;
      return this;
    },
    json(data: unknown) {
      this.body = data;
      return this;
    },
    redirect(url: string) {
      this.redirectUrl = url;
    },
  };
}

assert.strictEqual(authDiscordModule.HeliactylModule.name, "Discord OAuth2");
assert.strictEqual(authDiscordModule.HeliactylModule.version, "1.4.0");
assert.strictEqual(authPwaModule.HeliactylModule.name, "PWA Authentication");
assert.strictEqual(authPwaModule.HeliactylModule.version, "1.0.1");

(async () => {
  const routes: Record<string, RouteHandler> = {};
  const mockApp = {
    get(path: string, ...handlers: RouteHandler[]): void {
      const last = handlers[handlers.length - 1];
      if (last) routes[`GET ${path}`] = last;
    },
    post(path: string, ...handlers: RouteHandler[]): void {
      const last = handlers[handlers.length - 1];
      if (last) routes[`POST ${path}`] = last;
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
          id: `tok-${tokenStore.size}`,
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
        where: { id: string; usedAt: null; type: string; expiresAt: { gt: Date } };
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
      findUnique: async ({ where }: { where: { id?: string } }) => {
        if (where.id === "user-pwa-1") {
          return {
            id: "user-pwa-1",
            username: "pwa_user",
            email: "pwa@example.com",
            skyportId: null,
            isBanned: false,
            twoFactorEnabled: false,
          };
        }
        if (where.id === "user-pwa-banned") {
          return {
            id: "user-pwa-banned",
            username: "banned_pwa_user",
            email: "banned-pwa@example.com",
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

  await authDiscordModule.load(
    mockApp as unknown as Parameters<typeof authDiscordModule.load>[0],
    mockDb as unknown as Parameters<typeof authDiscordModule.load>[1],
  );
  await authPwaModule.load(
    mockApp as unknown as Parameters<typeof authPwaModule.load>[0],
    mockDb as unknown as Parameters<typeof authPwaModule.load>[1],
  );

  const loginHandler = routes["GET /auth/discord/login"];
  const callbackHandler = routes["GET /auth/discord/callback"];
  const getCompleteHandler = routes["GET /auth/pwa/complete"];
  const postCompleteHandler = routes["POST /auth/pwa/complete"];
  const exchangeHandler = routes["POST /api/v5/auth/pwa/exchange"];
  const twoFaHandler = routes["GET /auth/pwa/2fa"];
  assert.ok(loginHandler);
  assert.ok(callbackHandler);
  assert.ok(getCompleteHandler);
  assert.ok(postCompleteHandler);
  assert.ok(exchangeHandler);
  assert.ok(twoFaHandler);

  // 1. Plain non-PWA Discord login uses plain UUID state and saves session
  let plainSaved = false;
  const plainLoginReq: MockRequest = {
    query: {},
    session: {
      save(cb) {
        plainSaved = true;
        cb();
      },
    },
  };
  const plainLoginRes = createMockResponse();
  await loginHandler(plainLoginReq, plainLoginRes);
  assert.strictEqual(plainSaved, true);
  assert.ok(plainLoginRes.redirectUrl?.startsWith("https://discord.com/api/oauth2/authorize?"));
  const plainState = new URL(plainLoginRes.redirectUrl!).searchParams.get("state");
  assert.strictEqual(plainState, plainLoginReq.session.oauthState);
  assert.ok(plainState && !plainState.startsWith("pwa."));
  console.log("PASS: Plain Discord login preserves standard UUID state and saves session");

  // 2. PWA Discord login creates HMAC-signed state and stores pwaAuth
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
  const pairingCode = "482917";

  let pwaSaved = false;
  const pwaLoginReq: MockRequest = {
    query: {
      pwa_challenge: codeChallenge,
      pwa_code: pairingCode,
      pwa_handoff: "1",
    },
    session: {
      save(cb) {
        pwaSaved = true;
        cb();
      },
    },
  };
  const pwaLoginRes = createMockResponse();
  await loginHandler(pwaLoginReq, pwaLoginRes);
  assert.strictEqual(pwaSaved, true);
  const signedState = new URL(pwaLoginRes.redirectUrl!).searchParams.get("state");
  assert.ok(signedState?.startsWith("pwa."));
  const decodedState = verifyPwaOAuthState(signedState ?? undefined);
  assert.ok(decodedState);
  assert.strictEqual(decodedState.nonce, pwaLoginReq.session.oauthState);
  assert.strictEqual(decodedState.codeChallenge, codeChallenge);
  assert.strictEqual(decodedState.pairingCode, pairingCode);
  assert.strictEqual(decodedState.handoff, true);
  assert.strictEqual(typeof decodedState.issuedAt, "number");
  assert.strictEqual(pwaLoginReq.session.pwaAuth?.codeChallenge, codeChallenge);
  assert.strictEqual(pwaLoginReq.session.pwaAuth?.pairingCode, pairingCode);
  assert.strictEqual(pwaLoginReq.session.pwaAuth?.handoff, true);
  console.log("PASS: PWA Discord login creates HMAC-signed state and saves pwaAuth");

  // 3. Tampered PWA state is rejected safely with HTML error page (isolated sheet friendly)
  const tamperedRes = createMockResponse();
  await callbackHandler(
    {
      query: { code: "dummy_code", state: `${signedState}tampered` },
      session: {},
    },
    tamperedRes,
  );
  assert.strictEqual(tamperedRes.statusCode, 400);
  assert.ok(String(tamperedRes.body).includes("expired"));
  console.log("PASS: Tampered PWA OAuth state is rejected");

  // 4. GET /auth/pwa/2fa renders prompt when 2FA is pending
  const twoFaRes = createMockResponse();
  await twoFaHandler(
    {
      session: {
        pwaAuth: pwaLoginReq.session.pwaAuth,
        twoFactorPending: true,
        twoFactorUserId: "user-pwa-1",
      },
    },
    twoFaRes,
  );
  assert.strictEqual(twoFaRes.statusCode, 200);
  assert.ok(String(twoFaRes.body).includes("Two-factor authentication"));
  assert.ok(String(twoFaRes.body).includes("/auth/2fa/verify"));
  console.log("PASS: GET /auth/pwa/2fa renders 2FA prompt for PWA handoff");

  // 5. GET /auth/pwa/complete renders explicit consent page with formatted pairing code
  const consentSession: MockSession = {
    pwaAuth: {
      codeChallenge,
      pairingCode,
      handoff: true,
      createdAt: Date.now(),
    },
    userinfo: { id: "user-pwa-1", username: "pwa_user", email: "pwa@example.com" },
    save(cb) {
      cb();
    },
  };
  const getConsentRes = createMockResponse();
  await getCompleteHandler({ session: consentSession }, getConsentRes);
  assert.strictEqual(getConsentRes.statusCode, 200);
  assert.ok(String(getConsentRes.body).includes("482 917"));
  assert.ok(String(getConsentRes.body).includes('method="POST" action="/auth/pwa/complete"'));
  assert.ok(consentSession.pwaAuth?.consentNonce);
  console.log("PASS: GET /auth/pwa/complete renders explicit consent page with pairing code");

  // 6. Exchange before approval returns 202 pending
  const pendingRes = createMockResponse();
  await exchangeHandler(
    {
      body: { codeVerifier },
      headers: { "user-agent": "iPhone PWA" },
      ip: "127.0.0.1",
      session: {},
    },
    pendingRes,
  );
  assert.strictEqual(pendingRes.statusCode, 202);
  assert.deepStrictEqual(pendingRes.body, { status: "pending" });
  console.log("PASS: POST /api/v5/auth/pwa/exchange returns 202 while pending");

  // 7. POST /auth/pwa/complete with invalid nonce is rejected
  const badNonceRes = createMockResponse();
  await postCompleteHandler(
    {
      body: { nonce: "wrong-nonce" },
      headers: { "sec-fetch-site": "same-origin" },
      session: {
        ...consentSession,
        pwaAuth: { ...consentSession.pwaAuth! },
      },
    },
    badNonceRes,
  );
  assert.strictEqual(badNonceRes.statusCode, 403);
  console.log("PASS: POST /auth/pwa/complete rejects invalid consent nonce");

  // 8. POST /auth/pwa/complete with valid nonce issues hashed AuthToken and clears pwaAuth
  const postConsentRes = createMockResponse();
  await postCompleteHandler(
    {
      body: { nonce: consentSession.pwaAuth!.consentNonce! },
      headers: { "sec-fetch-site": "same-origin" },
      session: consentSession,
      sessionID: "sid-pwa-1",
      sessionStore: { get: (_sid, cb) => cb(null, consentSession) },
    },
    postConsentRes,
  );
  assert.strictEqual(postConsentRes.statusCode, 200);
  assert.ok(String(postConsentRes.body).includes("You're signed in"));
  assert.strictEqual(consentSession.pwaAuth, undefined);
  console.log("PASS: POST /auth/pwa/complete issues hashed PKCE token and clears pwaAuth");

  // 9. Exchange with wrong verifier still returns 202 pending
  const wrongVerifierRes = createMockResponse();
  await exchangeHandler(
    {
      body: { codeVerifier: crypto.randomBytes(32).toString("base64url") },
      headers: { "user-agent": "iPhone PWA" },
      ip: "127.0.0.1",
      session: {},
    },
    wrongVerifierRes,
  );
  assert.strictEqual(wrongVerifierRes.statusCode, 202);
  console.log("PASS: POST /api/v5/auth/pwa/exchange ignores wrong PKCE verifier");

  // 10. Exchange with valid verifier establishes authenticated session
  const goodExchangeSession: MockSession = {
    regenerate(cb) {
      cb();
    },
    save(cb) {
      cb();
    },
  };
  const goodExchangeRes = createMockResponse();
  await exchangeHandler(
    {
      body: { codeVerifier },
      headers: { "user-agent": "iPhone PWA" },
      ip: "127.0.0.1",
      session: goodExchangeSession,
    },
    goodExchangeRes,
  );
  assert.strictEqual(goodExchangeRes.statusCode, 200);
  assert.strictEqual((goodExchangeRes.body as { status?: string }).status, "authenticated");
  assert.strictEqual(goodExchangeSession.userinfo?.id, "user-pwa-1");
  assert.strictEqual(goodExchangeSession.sessionIp, "127.0.0.1");
  console.log("PASS: POST /api/v5/auth/pwa/exchange establishes session on valid verifier");

  // 11. Replay of consumed token returns 410 expired
  const replayRes = createMockResponse();
  await exchangeHandler(
    {
      body: { codeVerifier },
      headers: { "user-agent": "iPhone PWA" },
      ip: "127.0.0.1",
      session: {},
    },
    replayRes,
  );
  assert.strictEqual(replayRes.statusCode, 410);
  console.log("PASS: Replay of consumed PWA auth token returns 410");

  // 12. Banned user exchange returns 403 USER_BANNED
  const bannedVerifier = crypto.randomBytes(32).toString("base64url");
  const bannedChallenge = crypto.createHash("sha256").update(bannedVerifier).digest("base64url");
  const bannedTokenHash = crypto.createHash("sha256").update(`pwa:${bannedChallenge}`).digest("hex");
  tokenStore.set(bannedTokenHash, {
    id: "tok-banned",
    token: bannedTokenHash,
    type: "pwa_discord",
    userId: "user-pwa-banned",
    usedAt: null,
    expiresAt: new Date(Date.now() + 60_000),
    createdAt: new Date(),
  });
  const bannedExchangeRes = createMockResponse();
  await exchangeHandler(
    {
      body: { codeVerifier: bannedVerifier },
      headers: { "user-agent": "iPhone PWA" },
      ip: "127.0.0.1",
      path: "/api/v5/auth/pwa/exchange",
      session: {},
    },
    bannedExchangeRes,
  );
  assert.strictEqual(bannedExchangeRes.statusCode, 403);
  assert.strictEqual((bannedExchangeRes.body as { code?: string }).code, "USER_BANNED");
  console.log("PASS: Banned user cannot exchange PWA auth token");

  console.log("ALL PWA DISCORD AUTH TESTS PASSED");
})().catch((err: unknown) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
