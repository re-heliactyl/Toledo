import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, before, beforeEach } from "node:test";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import express from "express";
import session from "express-session";
import { PrismaClient } from "../generated/sqlite-client/index.js";
import { getClientIp } from "../handlers/antiVpnAllowlist.ts";
import { closeConfigWatchers } from "../handlers/config.ts";
import {
  BetterSqlite3SessionStore,
  revokeUserSessions,
  type SessionPrismaLike,
} from "../handlers/sessionStore.ts";
import { load as loadDesktop } from "../modules/auth_desktop.ts";
import { load as loadPwa } from "../modules/auth_pwa.ts";
import { load as loadSessions } from "../modules/sessions.ts";

type Flow = "desktop" | "pwa";

const user = { id: "user-1", username: "victim", email: "victim@example.com" };
const nonce = "a".repeat(48);

const dir = await mkdtemp(path.join(tmpdir(), "revoked-session-"));
const db = new PrismaClient({
  adapter: new PrismaBetterSqlite3({ url: `file:${path.join(dir, "app.db")}` }),
});
const store = new BetterSqlite3SessionStore({
  dbPath: path.join(dir, "sessions.db"),
  cleanupIntervalMs: 0,
});
const app = express();
let server: http.Server;
let port = 0;
let loaded: () => void = () => {};
let release: () => void = () => {};
let beforeInsert: (() => Promise<void>) | null = null;

// Runs a callback between the handler's session check and the token insert.
const racingDb = db.$extends({
  query: {
    authToken: {
      async create({ args, query }) {
        const hook = beforeInsert;
        beforeInsert = null;
        await hook?.();
        return query(args);
      },
    },
  },
}) as unknown as PrismaClient;

before(async () => {
  await db.$executeRawUnsafe(`CREATE TABLE "User" (
    "id" TEXT NOT NULL PRIMARY KEY, "email" TEXT NOT NULL, "username" TEXT NOT NULL,
    "password" TEXT NOT NULL, "skyportId" INTEGER, "discordId" TEXT,
    "isBanned" BOOLEAN NOT NULL DEFAULT 0, "banReason" TEXT, "bannedAt" DATETIME,
    "bannedByUserId" TEXT, "bannedByUsername" TEXT,
    "twoFactorEnabled" BOOLEAN NOT NULL DEFAULT 0)`);
  await db.$executeRawUnsafe(`CREATE TABLE "AuthToken" (
    "id" TEXT NOT NULL PRIMARY KEY, "userId" TEXT NOT NULL, "token" TEXT NOT NULL UNIQUE,
    "type" TEXT NOT NULL, "expiresAt" DATETIME NOT NULL, "usedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
  await db.$executeRawUnsafe(
    `INSERT INTO "User" ("id", "email", "username", "password") VALUES (?, ?, ?, 'x')`,
    user.id,
    user.email,
    user.username,
  );

  app.set("sessionStore", store);
  app.use(express.json());
  app.use(session({ store, secret: "revoked-session-test", resave: false, saveUninitialized: false }));
  app.use((req, _res, next) => {
    if (req.headers["x-held"]) loaded();
    next();
  });
  app.post("/test/login", (req, res) => {
    const { flow, challenge } = req.body as { flow?: Flow; challenge?: string };
    Object.assign(req.session, { userinfo: user, sessionIp: getClientIp(req) });
    const auth = { codeChallenge: challenge, consentNonce: nonce, createdAt: Date.now() };
    if (flow === "desktop") {
      Object.assign(req.session, {
        desktopAuth: { ...auth, port: 45123, state: "state_1234567890abcdef", provider: "passkey" },
      });
    } else if (flow === "pwa") {
      Object.assign(req.session, { pwaAuth: { ...auth, pairingCode: "123456", handoff: true } });
    }
    res.json({ sid: req.sessionID });
  });
  app.get("/test/slow", async (req, res) => {
    await new Promise<void>((resolve) => {
      release = resolve;
      loaded();
    });
    Object.assign(req.session, { lastActivity: Date.now() });
    res.json({});
  });
  app.get("/test/me", (req, res) => {
    const { userinfo } = req.session as { userinfo?: { id: string } };
    res.status(userinfo ? 200 : 401).json({});
  });
  await loadDesktop(app, racingDb);
  await loadPwa(app, racingDb);
  await loadSessions(app, db);
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  port = (server.address() as AddressInfo).port;
});

beforeEach(async () => {
  beforeInsert = null;
  await db.authToken.deleteMany();
});

after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  store.close();
  await db.$disconnect();
  await closeConfigWatchers();
  await rm(dir, { recursive: true, force: true });
});

function request(
  method: string,
  url: string,
  cookie = "",
  body?: Record<string, unknown>,
): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}${url}`, {
    method,
    redirect: "manual",
    headers: { cookie, "content-type": "application/json", "sec-fetch-site": "same-origin" },
    body: body ? JSON.stringify(body) : undefined,
  });
}

async function login(flow?: Flow) {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const response = await request("POST", "/test/login", "", { flow, challenge });
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie);
  const { sid } = (await response.json()) as { sid: string };
  return { cookie, verifier, sid };
}

function revokeAll(): Promise<number> {
  return revokeUserSessions(null, app, db as unknown as SessionPrismaLike, user.id);
}

function isStored(sid: string): boolean {
  return store.getAllActiveRows().some((row) => row.sid === sid);
}

function liveTokens(): Promise<number> {
  return db.authToken.count({ where: { usedAt: null } });
}

/** Sends the consent POST but keeps the last body bytes back until `finish` is called. */
async function openHeldConsent(flow: Flow, cookie: string) {
  const body = `nonce=${nonce}`;
  const sessionLoaded = new Promise<void>((resolve) => {
    loaded = resolve;
  });
  const req = http.request({
    port,
    host: "127.0.0.1",
    method: "POST",
    path: `/auth/${flow}/complete`,
    headers: {
      cookie,
      "x-held": "1",
      "sec-fetch-site": "same-origin",
      "content-type": "application/x-www-form-urlencoded",
      "content-length": body.length,
    },
  });
  const response = new Promise<http.IncomingMessage>((resolve, reject) => {
    req.once("response", resolve);
    req.once("error", reject);
  });
  req.write(body.slice(0, 3));
  await sessionLoaded;
  return async () => {
    req.end(body.slice(3));
    const res = await response;
    res.resume();
    return res;
  };
}

async function exchange(flow: Flow, verifier: string, consent: Response): Promise<Response> {
  const location = consent.headers.get("location");
  const code = location ? new URL(location).searchParams.get("code") : undefined;
  return request("POST", `/api/v5/auth/${flow}/exchange`, "", { code, codeVerifier: verifier });
}

test("a slow request does not restore a session signed out from another device", async () => {
  const old = await login();
  const current = await login();
  const started = new Promise<void>((resolve) => {
    loaded = resolve;
  });
  const slow = request("GET", "/test/slow", old.cookie);
  await started;
  assert.equal((await request("POST", "/api/user/sessions/revoke-others", current.cookie)).status, 200);
  assert.equal(isStored(old.sid), false);
  release();
  assert.equal((await slow).status, 200);
  assert.equal(isStored(old.sid), false);
  assert.equal((await request("GET", "/test/me", old.cookie)).status, 401);
  assert.equal((await request("GET", "/test/me", current.cookie)).status, 200);
});

test("changes to a live session are still saved", async () => {
  const { cookie, sid } = await login();
  const started = new Promise<void>((resolve) => {
    loaded = resolve;
  });
  const slow = request("GET", "/test/slow", cookie);
  await started;
  release();
  await slow;
  const row = store.getAllActiveRows().find((entry) => entry.sid === sid);
  assert.match(String(row?.sess), /lastActivity/);
});

for (const flow of ["desktop", "pwa"] as const) {
  test(`${flow}: a consent request held open across a revocation gets no code`, async () => {
    const { cookie, sid } = await login(flow);
    const finish = await openHeldConsent(flow, cookie);
    await revokeAll();
    const res = await finish();
    assert.equal(res.statusCode, flow === "desktop" ? 302 : 401);
    if (flow === "desktop") assert.match(String(res.headers.location), /error=not_authenticated/);
    assert.equal(isStored(sid), false);
    assert.equal(await liveTokens(), 0);
  });

  test(`${flow}: a revocation during the code insert leaves no usable code`, async () => {
    const { cookie } = await login(flow);
    beforeInsert = async () => {
      await revokeAll();
    };
    const res = await request("POST", `/auth/${flow}/complete`, cookie, { nonce });
    assert.equal(beforeInsert, null);
    assert.equal(res.status, flow === "desktop" ? 302 : 401);
    assert.equal(await liveTokens(), 0);
  });

  const revocations: Array<[string, () => Promise<unknown>]> = [
    ["password reset", () => revokeAll()],
    [
      "signing out other devices",
      async () => request("POST", "/api/user/sessions/revoke-others", (await login()).cookie),
    ],
  ];
  for (const [name, revoke] of revocations) {
    test(`${flow}: a code created before ${name} cannot be exchanged`, async () => {
      const { cookie, verifier, sid } = await login(flow);
      const consent = await request("POST", `/auth/${flow}/complete`, cookie, { nonce });
      assert.equal(await liveTokens(), 1);
      await revoke();
      assert.equal(isStored(sid), false);
      const res = await exchange(flow, verifier, consent);
      assert.equal(res.status, flow === "desktop" ? 401 : 410);
      assert.equal(await liveTokens(), 0);
    });
  }

  test(`${flow}: sign-in works normally and other tokens survive a revocation`, async () => {
    const resetToken = `reset-${flow}`;
    await db.authToken.create({
      data: { userId: user.id, token: resetToken, type: "reset", expiresAt: new Date(Date.now() + 60_000) },
    });
    await revokeAll();
    const reset = await db.authToken.findUnique({ where: { token: resetToken } });
    assert.equal(reset?.usedAt, null);

    const { cookie, verifier } = await login(flow);
    const consent = await request("POST", `/auth/${flow}/complete`, cookie, { nonce });
    const res = await exchange(flow, verifier, consent);
    assert.equal(res.status, 200);
    const newCookie = res.headers.get("set-cookie")?.split(";")[0];
    assert.equal((await request("GET", "/test/me", newCookie)).status, 200);
  });
}
