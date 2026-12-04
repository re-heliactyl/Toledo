"use strict";

const assert = require("assert");
const crypto = require("crypto");
const authDesktopModule = require("../modules/auth_desktop.js");

assert.strictEqual(authDesktopModule.HeliactylModule.name, "Desktop Authentication");
assert.strictEqual(authDesktopModule.HeliactylModule.version, "1.0.0");

(async () => {
  const routes = {};
  const mockApp = {
    get(path, ...handlers) {
      routes["GET " + path] = handlers[handlers.length - 1];
    },
    post(path, ...handlers) {
      routes["POST " + path] = handlers[handlers.length - 1];
    },
  };

  const tokenStore = new Map();
  const mockDb = {
    authToken: {
      create: async ({ data }) => {
        const record = {
          id: "tok-" + tokenStore.size,
          usedAt: null,
          createdAt: new Date(),
          ...data,
        };
        tokenStore.set(data.token, record);
        return record;
      },
      findUnique: async ({ where }) => {
        return tokenStore.get(where.token) || null;
      },
      updateMany: async ({ where, data }) => {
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
      findUnique: async ({ where }) => {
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

  await authDesktopModule.load(mockApp, mockDb);

  const codeVerifier = "verifier_abcdefghijklmnopqrstuvwxyz_0123456789";
  const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
  const state = "state_1234567890abcdef";

  // 1. Start Discord desktop flow
  const startReq = {
    query: { provider: "discord", port: 45123, state, code_challenge: codeChallenge },
    session: {},
  };
  let startRedirect = null;
  const startRes = {
    redirect(url) {
      startRedirect = url;
    },
  };
  routes["GET /auth/desktop/start"](startReq, startRes);
  assert.strictEqual(startRedirect, "/auth/discord/login");
  assert.strictEqual(startReq.session.desktopAuth.port, 45123);
  assert.strictEqual(startReq.session.desktopAuth.codeChallenge, codeChallenge);
  console.log("PASS: GET /auth/desktop/start initializes desktopAuth session and redirects");

  // 2. GET /auth/desktop/complete renders explicit consent page (no silent code minting)
  const consentReq = {
    session: {
      desktopAuth: startReq.session.desktopAuth,
      userinfo: { id: "user-desktop-1", username: "desktop_user", email: "desktop@example.com" },
    },
  };
  let consentHtml = null;
  let consentRedirect = null;
  const consentRes = {
    status(code) {
      this.statusCode = code;
      return this;
    },
    setHeader() {},
    send(body) {
      consentHtml = body;
      return this;
    },
    redirect(url) {
      consentRedirect = url;
    },
  };
  await routes["GET /auth/desktop/complete"](consentReq, consentRes);
  assert.strictEqual(consentRedirect, null, "GET /auth/desktop/complete must not silently redirect");
  assert.ok(consentHtml && consentHtml.includes('method="POST" action="/auth/desktop/complete"'));
  assert.ok(consentReq.session.desktopAuth.consentNonce, "Consent nonce must be set");
  console.log("PASS: GET /auth/desktop/complete renders explicit POST consent page");

  // 2b. POST /auth/desktop/complete with valid nonce issues one-time hashed code
  const completeReq = {
    body: { nonce: consentReq.session.desktopAuth.consentNonce },
    headers: { "sec-fetch-site": "same-origin" },
    session: {
      desktopAuth: consentReq.session.desktopAuth,
      userinfo: { id: "user-desktop-1", username: "desktop_user", email: "desktop@example.com" },
    },
  };
  let completeRedirect = null;
  const completeRes = {
    status(code) {
      this.statusCode = code;
      return this;
    },
    send(body) {
      this.body = body;
      return this;
    },
    redirect(url) {
      completeRedirect = url;
    },
  };
  await routes["POST /auth/desktop/complete"](completeReq, completeRes);
  assert.ok(completeRedirect.startsWith("http://127.0.0.1:45123/callback?"));
  const callbackUrl = new URL(completeRedirect);
  const rawCode = callbackUrl.searchParams.get("code");
  assert.ok(rawCode && rawCode.length === 64);
  assert.strictEqual(callbackUrl.searchParams.get("state"), state);
  assert.strictEqual(completeReq.session.desktopAuth, undefined);
  console.log("PASS: POST /auth/desktop/complete issues PKCE-bound one-time code");

  // 3. Exchange rejects wrong codeVerifier
  const badExchangeReq = {
    body: { code: rawCode, codeVerifier: "wrong_verifier_abcdefghijklmnopqrstuvwxyz_0123" },
    session: {},
    headers: { "user-agent": "OvernodeDesktop/1.0" },
    ip: "127.0.0.1",
  };
  let badStatus = 200;
  let badJson = null;
  await routes["POST /api/v5/auth/desktop/exchange"](badExchangeReq, {
    status(c) {
      badStatus = c;
      return this;
    },
    json(d) {
      badJson = d;
      return this;
    },
  });
  assert.strictEqual(badStatus, 401);
  assert.ok(badJson.error);
  console.log("PASS: POST /api/v5/auth/desktop/exchange rejects wrong PKCE codeVerifier");

  // 4. Exchange succeeds with valid codeVerifier and establishes session
  const goodExchangeReq = {
    body: { code: rawCode, codeVerifier },
    session: {},
    headers: { "user-agent": "OvernodeDesktop/1.0" },
    ip: "127.0.0.1",
  };
  let goodStatus = 200;
  let goodJson = null;
  await routes["POST /api/v5/auth/desktop/exchange"](goodExchangeReq, {
    status(c) {
      goodStatus = c;
      return this;
    },
    json(d) {
      goodJson = d;
      return this;
    },
  });
  assert.strictEqual(goodStatus, 200);
  assert.strictEqual(goodJson.success, true);
  assert.strictEqual(goodJson.user.id, "user-desktop-1");
  assert.strictEqual(goodExchangeReq.session.userinfo.username, "desktop_user");
  console.log("PASS: POST /api/v5/auth/desktop/exchange establishes session on valid PKCE exchange");

  // 5. Replay attack fails
  const replayReq = {
    body: { code: rawCode, codeVerifier },
    session: {},
    headers: { "user-agent": "OvernodeDesktop/1.0" },
    ip: "127.0.0.1",
  };
  let replayStatus = 200;
  await routes["POST /api/v5/auth/desktop/exchange"](replayReq, {
    status(c) {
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
})().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
