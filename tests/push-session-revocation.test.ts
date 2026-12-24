import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
import loadConfig, { closeConfigWatchers } from "../handlers/config.ts";
import { BetterSqlite3SessionStore } from "../handlers/sessionStore.ts";
import { load as loadAuth } from "../modules/auth.ts";
import { load as loadPush } from "../modules/push.ts";
import { load as loadSessions } from "../modules/sessions.ts";

const user = { id: "user-1", username: "victim", email: "victim@example.com" };
const bystander = { id: "user-2", username: "other", email: "other@example.com" };

const dir = await mkdtemp(path.join(tmpdir(), "push-revocation-"));
const databaseUrl = `file:${path.join(dir, "app.db")}`;
const db = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: databaseUrl }) });
const store = new BetterSqlite3SessionStore({
  dbPath: path.join(dir, "sessions.db"),
  cleanupIntervalMs: 0,
});
const app = express();
let server: http.Server;
let port = 0;
let beforeUpsert: (() => Promise<unknown>) | null = null;

// Runs a callback after the session was loaded but before the subscription is written.
const racingDb = db.$extends({
  query: {
    pushSubscription: {
      async upsert({ args, query }) {
        const hook = beforeUpsert;
        beforeUpsert = null;
        await hook?.();
        return query(args);
      },
    },
  },
}) as unknown as PrismaClient;

before(async () => {
  const pushed = spawnSync(
    process.execPath,
    ["scripts/prisma-runner.ts", "db", "push", "--provider=sqlite"],
    {
      cwd: path.resolve(import.meta.dirname, ".."),
      encoding: "utf8",
      env: { ...process.env, SQLITE_DATABASE_URL: databaseUrl },
    },
  );
  assert.equal(pushed.status, 0, pushed.stderr);
  for (const data of [user, bystander]) await db.user.create({ data: { ...data, password: "x" } });

  const config = loadConfig("./config.toml") as { pwa?: Record<string, string> };
  config.pwa = {
    vapid_public_key: "test-public-key",
    vapid_private_key: "test-private-key",
    vapid_subject: "mailto:push-test@example.com",
  };

  app.set("sessionStore", store);
  app.use(express.json());
  app.use(session({ store, secret: "push-revocation-test", resave: false, saveUninitialized: false }));
  app.post("/test/login", (req, res) => {
    const { userId } = req.body as { userId: string };
    Object.assign(req.session, { userinfo: userId === user.id ? user : bystander });
    res.json({ sid: req.sessionID });
  });
  await loadAuth(app, db);
  await loadPush(app, racingDb);
  await loadSessions(app, db);
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  port = (server.address() as AddressInfo).port;
});

beforeEach(async () => {
  beforeUpsert = null;
  await db.pushSubscription.deleteMany();
});

after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  store.close();
  await db.$disconnect();
  await closeConfigWatchers();
  await rm(dir, { recursive: true, force: true });
});

function request(method: string, url: string, cookie = "", body: object = {}): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}${url}`, {
    method,
    headers: { cookie, "content-type": "application/json", "sec-fetch-site": "same-origin" },
    body: JSON.stringify(body),
  });
}

async function login(userId = user.id) {
  const response = await request("POST", "/test/login", "", { userId });
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie);
  const { sid } = (await response.json()) as { sid: string };
  return { cookie, sid };
}

function register(cookie: string, name: string): Promise<Response> {
  return request("POST", "/api/v5/push/subscriptions", cookie, {
    endpoint: `https://push.example.com/send/${name}`,
    keys: { p256dh: "p256dhKey", auth: "authKey" },
  });
}

async function loginWithPush(name: string, userId = user.id) {
  const device = await login(userId);
  assert.equal((await register(device.cookie, name)).status, 201);
  return device;
}

/** A subscription saved before sessions were recorded on it. */
async function addLegacySubscription(name: string): Promise<void> {
  await db.pushSubscription.create({
    data: {
      userId: user.id,
      endpoint: `https://push.example.com/send/${name}`,
      p256dh: "p256dhKey",
      auth: "authKey",
    },
  });
}

async function remaining(): Promise<string[]> {
  const rows = await db.pushSubscription.findMany({ select: { endpoint: true } });
  return rows.map((row) => row.endpoint.split("/").at(-1) ?? "").sort();
}

test("a password reset removes every push subscription of the account", async () => {
  await loginWithPush("active");
  const expired = await loginWithPush("expired");
  store.destroy(expired.sid);
  await addLegacySubscription("legacy");
  await loginWithPush("bystander", bystander.id);

  const token = "a".repeat(64);
  await db.authToken.create({
    data: { userId: user.id, token, type: "reset", expiresAt: new Date(Date.now() + 60_000) },
  });
  const reset = await request("POST", "/auth/reset-password", "", { token, password: "N3w-Passw0rd!" });
  assert.equal(reset.status, 200);
  assert.deepEqual(await remaining(), ["bystander"]);
});

test("signing out other devices keeps only the current device's subscription", async () => {
  await loginWithPush("other-device");
  const expired = await loginWithPush("expired");
  store.destroy(expired.sid);
  await addLegacySubscription("legacy");
  await loginWithPush("bystander", bystander.id);
  const current = await loginWithPush("current");

  assert.equal((await request("POST", "/api/user/sessions/revoke-others", current.cookie)).status, 200);
  assert.deepEqual(await remaining(), ["bystander", "current"]);
});

test("a registration open during a revocation leaves no subscription", async () => {
  const old = await login();
  const current = await login();
  beforeUpsert = () => request("POST", "/api/user/sessions/revoke-others", current.cookie);
  assert.equal((await register(old.cookie, "late")).status, 401);
  assert.deepEqual(await remaining(), []);
});

test("signing out removes only that device's subscription", async () => {
  await loginWithPush("other-device");
  const current = await loginWithPush("current");
  assert.equal((await request("POST", "/api/user/logout", current.cookie)).status, 200);
  assert.deepEqual(await remaining(), ["other-device"]);
});

test("registering again moves the subscription to the new session", async () => {
  await loginWithPush("browser");
  const current = await loginWithPush("browser");
  assert.equal((await request("POST", "/api/user/sessions/revoke-others", current.cookie)).status, 200);
  assert.deepEqual(await remaining(), ["browser"]);
});

test("disconnecting one session signs it out and removes its subscription", async () => {
  const target = await loginWithPush("target");
  await loginWithPush("other-device");
  await addLegacySubscription("legacy");
  const current = await loginWithPush("current");

  const res = await request("DELETE", `/api/user/sessions/${target.sid}`, current.cookie);
  assert.equal(res.status, 200);
  assert.equal(store.getAllActiveRows().some((row) => row.sid === target.sid), false);
  assert.deepEqual(await remaining(), ["current", "other-device"]);
});

test("another account's session cannot be disconnected", async () => {
  const target = await loginWithPush("bystander", bystander.id);
  const current = await login();
  const res = await request("DELETE", `/api/user/sessions/${target.sid}`, current.cookie);
  assert.equal(res.status, 403);
  assert.equal(store.getAllActiveRows().some((row) => row.sid === target.sid), true);
  assert.deepEqual(await remaining(), ["bystander"]);
});
