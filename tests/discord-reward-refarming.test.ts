import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, mock, test } from "node:test";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import axios from "axios";
import express from "express";
import session from "express-session";
import { PrismaClient } from "../generated/sqlite-client/index.js";
import { closeConfigWatchers } from "../handlers/config.ts";
import { BetterSqlite3SessionStore } from "../handlers/sessionStore.ts";
import { SkyportApiError, skyport } from "../handlers/skyportRuntime.ts";
import { load as loadAuth } from "../modules/auth.ts";
import { load as loadDiscord } from "../modules/auth_discord.ts";
import { load as loadReferrals } from "../modules/referrals.ts";

const FARMER = "100000000000000001";
const OTHER = "100000000000000002";
const rootDir = path.resolve(import.meta.dirname, "..");
const dir = await mkdtemp(path.join(tmpdir(), "discord-reward-refarming-"));
const dbPath = path.join(dir, "test.db");

const push = spawnSync(
  process.execPath,
  [path.join(rootDir, "scripts", "prisma-runner.ts"), "db", "push", "--provider=sqlite"],
  { cwd: rootDir, encoding: "utf8", env: { ...process.env, SQLITE_DATABASE_URL: `file:${dbPath}` } },
);
assert.equal(push.status, 0, push.stderr);

const db = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${dbPath}` }) });
const store = new BetterSqlite3SessionStore({ dbPath: path.join(dir, "sessions.db"), cleanupIntervalMs: 0 });

// Fake Discord (the OAuth code is the Discord ID), VPN lookup and panel.
mock.method(axios, "post", async (url: string, body: URLSearchParams) => {
  assert.equal(url, "https://discord.com/api/oauth2/token");
  return { data: { access_token: body.get("code"), refresh_token: "refresh" } };
});
mock.method(axios, "get", async (url: string, config: { headers?: { Authorization?: string } }) => {
  if (url.startsWith("https://api.ippriv.com/")) return { data: {} };
  assert.equal(url, "https://discord.com/api/v10/users/@me");
  const id = String(config.headers?.Authorization).replace("Bearer ", "");
  return { data: { id, username: `discord${id}`, email: `${id}@example.com`, verified: true } };
});

let nextPanelId = 1;
let panelCreationFails = false;
const panelUser = (id: number | string) => ({
  object: "user",
  attributes: { id: Number(id), name: `user${id}`, email: `u${id}@example.com`, is_admin: false },
});
const users = skyport.application.users;
mock.method(users, "create", async () => {
  if (panelCreationFails) throw new SkyportApiError({ status: 503, code: "unavailable", message: "Panel unavailable" });
  return panelUser(nextPanelId++);
});
mock.method(users, "get", async (id: number | string) => panelUser(id));
mock.method(users, "delete", async () => undefined);
mock.method(skyport.application.servers, "listByUser", async () => []);

const app = express();
app.use(express.json());
app.use(session({ secret: "discord-reward-refarming", resave: false, saveUninitialized: false, store }));
app.post("/test/state", (req, res) => {
  Object.assign(req.session, { oauthState: "state" });
  res.json({});
});
await loadAuth(app, db);
await loadDiscord(app, db);
await loadReferrals(app, db);
const server = app.listen(0, "127.0.0.1");
let baseUrl = "";

const request = (method: string, url: string, cookie = "", body?: unknown): Promise<Response> =>
  fetch(`${baseUrl}${url}`, {
    method,
    redirect: "manual",
    headers: { cookie, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

function sessionCookie(response: Response): string {
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie, "a session cookie is set");
  return cookie;
}

const discordCallback = async (discordId: string): Promise<Response> => {
  const cookie = sessionCookie(await request("POST", "/test/state"));
  return request("GET", `/auth/discord/callback?code=${discordId}&state=state`, cookie);
};

async function signIn(discordId: string): Promise<string> {
  const response = await discordCallback(discordId);
  assert.equal(response.headers.get("location"), "/dashboard");
  return sessionCookie(response);
}

async function deleteAccount(cookie: string): Promise<void> {
  assert.equal((await request("DELETE", "/api/user/account", cookie, {})).status, 200);
}

const userByDiscord = (discordId: string) => db.user.findUniqueOrThrow({ where: { discordId } });
async function claim(cookie: string, code: string): Promise<{ success?: string; error?: string }> {
  const response = await request("POST", "/claim", cookie, { code });
  return (await response.json()) as { success?: string; error?: string };
}

async function createReferrer(id: string): Promise<void> {
  await db.user.create({ data: { id, username: id, email: `${id}@example.com`, password: "hash" } });
  await db.referral.create({ data: { code: id, userId: id } });
}

const coinsOf = async (id: string) => (await db.user.findUniqueOrThrow({ where: { id } })).coins;
const bonusNotifications = (userId: string) =>
  db.notification.count({ where: { userId, action: "coins:bonus" } });

before(async () => {
  if (!server.listening) await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

beforeEach(async () => {
  await db.user.deleteMany();
  await db.discordRewardClaim.deleteMany();
  await db.ipHistory.deleteMany();
  panelCreationFails = false;
});

after(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.$disconnect();
  store.close();
  await closeConfigWatchers();
  await rm(dir, { recursive: true, force: true });
});

test("the signup bonus is paid once per Discord identity, even after account deletion", async () => {
  let cookie = await signIn(FARMER);
  const first = await userByDiscord(FARMER);
  assert.equal(first.coins, 100);
  assert.equal(await bonusNotifications(first.id), 1);

  for (let cycle = 0; cycle < 2; cycle++) {
    await deleteAccount(cookie);
    assert.equal(await db.user.count(), 0);
    cookie = await signIn(FARMER);
    const again = await userByDiscord(FARMER);
    assert.equal(again.coins, 0, "a re-created account gets no second bonus");
    assert.equal(await bonusNotifications(again.id), 0);
  }

  const kept = await db.discordRewardClaim.findMany();
  assert.equal(kept.length, 1);
  assert.ok(!JSON.stringify(kept).includes(FARMER), "the raw Discord ID is not kept");

  await db.ipHistory.deleteMany(); // the shared test address would trip the anti-alt check
  await signIn(OTHER);
  assert.equal((await userByDiscord(OTHER)).coins, 100, "other identities still get the bonus");
});

test("a sign-up that fails on the panel does not use up the bonus", async () => {
  panelCreationFails = true;
  assert.match((await discordCallback(FARMER)).headers.get("location") ?? "", /^\/auth\?error=/);
  assert.equal(await db.user.count(), 0);

  panelCreationFails = false;
  await signIn(FARMER);
  assert.equal((await userByDiscord(FARMER)).coins, 100);
});

test("a Discord identity cannot claim a referral code again after account deletion", async () => {
  await createReferrer("ref1");
  await createReferrer("ref2");

  let cookie = await signIn(FARMER);
  assert.ok((await claim(cookie, "ref1")).success);
  const paid = await coinsOf("ref1");
  assert.ok(paid > 0);

  await deleteAccount(cookie);
  cookie = await signIn(FARMER);
  for (const code of ["ref1", "ref2"]) {
    assert.match((await claim(cookie, code)).error ?? "", /already claimed/);
  }
  assert.equal(await coinsOf("ref1"), paid);
  assert.equal(await coinsOf("ref2"), 0);
  assert.equal((await userByDiscord(FARMER)).coins, 0);
});

test("claims made before the record existed count once the account is deleted", async () => {
  await createReferrer("ref1");
  let cookie = await signIn(FARMER);
  assert.ok((await claim(cookie, "ref1")).success);
  await db.discordRewardClaim.deleteMany();

  await deleteAccount(cookie);
  cookie = await signIn(FARMER);
  assert.match((await claim(cookie, "ref1")).error ?? "", /already claimed/);
});

test("deleting the code owner does not let the same identity claim again", async () => {
  await createReferrer("ref1");
  await createReferrer("ref2");
  const cookie = await signIn(FARMER);
  assert.ok((await claim(cookie, "ref1")).success);
  await db.user.delete({ where: { id: "ref1" } });

  assert.match((await claim(cookie, "ref2")).error ?? "", /already claimed/);
  assert.equal(await coinsOf("ref2"), 0);
});

test("an identity that never claimed can still claim after re-creating its account", async () => {
  await createReferrer("ref1");
  await deleteAccount(await signIn(FARMER));
  assert.ok((await claim(await signIn(FARMER), "ref1")).success);
});
