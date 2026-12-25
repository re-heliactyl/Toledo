import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import axios from "axios";
import bcrypt from "bcrypt";
import express, { type Request } from "express";

// Use the real schema, in a throwaway database selected before db.ts is loaded.
const dir = await mkdtemp(path.join(tmpdir(), "unverified-email-"));
process.env.DB_PROVIDER = "sqlite";
process.env.SQLITE_DATABASE_URL = `file:${path.join(dir, "test.db")}`;
execFileSync(process.execPath, ["scripts/prisma-runner.ts", "db", "push", "--provider=sqlite"], {
  stdio: "pipe",
});

const { default: db } = await import("../db.ts");
const { default: loadConfig, closeConfigWatchers } = await import("../handlers/config.ts");
const { skyport } = await import("../handlers/skyportRuntime.ts");
const auth = await import("../modules/auth.ts");
const users = await import("../modules/server/users.ts");
const { ownsServer, invalidateServerAccessCache } = await import("../modules/server/core.ts");

const settings = loadConfig("./config.toml");
const PASSWORD = "Attacker-Pass-123!";
const REAL_KEY = "re_test_key";
const PLACEHOLDER_KEY = "re_xxxxxxxx_placeholder";
const SERVER_ID = "42";

function setMailKey(key: string): void {
  const client = settings.api?.client as Record<string, unknown>;
  client.resend = { api_key: key, from: "noreply@example.com", app_name: "Test" };
}

// Fake mail provider (the audit log webhook also goes through axios.post)
const mails: Array<{ to: string; html: string }> = [];
axios.post = (async (url: string, body: { to: string; html: string }) => {
  if (url.startsWith("https://api.resend.com/")) mails.push(body);
  return { status: 200, data: {} };
}) as unknown as typeof axios.post;

function lastMailToken(kind: string): string {
  const match = mails.at(-1)?.html.match(new RegExp(`/auth/${kind}\\?token=([0-9a-f]+)`));
  assert.ok(match?.[1], `last mail must contain a ${kind} link`);
  return match[1];
}

// Fake panel
interface PanelUser { id: number; name: string; email: string; password: string }
const panelUsers: PanelUser[] = [];
let subusers: Array<{ id: number; email: string; permissions: string[] }> = [];
const userEnvelope = (u: PanelUser) => ({
  object: "user",
  attributes: { ...u, is_admin: false, is_suspended: false, email_verified_at: null },
});
const subuserEnvelope = (s: (typeof subusers)[number]) => ({
  object: "server_subuser",
  attributes: { ...s, name: s.email, user: null },
});
Object.assign(skyport.application.users, {
  create: async (p: Omit<PanelUser, "id">) => {
    const user = { ...p, id: panelUsers.length + 100 };
    panelUsers.push(user);
    return userEnvelope(user);
  },
  get: async (id: number) => userEnvelope(panelUsers.find((u) => u.id === id) as PanelUser),
  update: async (id: number, p: Partial<PanelUser>) =>
    userEnvelope(Object.assign(panelUsers.find((u) => u.id === id) as PanelUser, p)),
  findByEmail: async (email: string) => {
    const user = panelUsers.find((u) => u.email === email);
    return user ? userEnvelope(user) : null;
  },
});
Object.assign(skyport.application.servers, {
  listByUser: async (id: number) =>
    id === 1
      ? [{ object: "server", attributes: { id: 42, name: "Owned", user_id: 1, limits: {}, feature_limits: {} } }]
      : [],
});
Object.assign(skyport.client.servers, { get: async () => ({ attributes: { name: "Owned" } }) });
Object.assign(skyport.client.subusers, {
  listAll: async () => subusers.map(subuserEnvelope),
  create: async (_id: string, email: string, permissions: string[]) => {
    const created = { id: subusers.length + 1, email, permissions };
    subusers.push(created);
    return subuserEnvelope(created);
  },
});

// Sessions are plain objects chosen by header
type TestSession = Record<string, unknown>;
const sessions = new Map<string, TestSession>();
const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  const key = String(req.headers["x-session"] || "anonymous");
  const session = sessions.get(key) ?? {};
  sessions.set(key, session);
  session.regenerate = (cb: (err?: unknown) => void) => {
    for (const name of Object.keys(session)) {
      if (name !== "regenerate" && name !== "save") delete session[name];
    }
    cb();
  };
  session.save = (cb: (err?: unknown) => void) => cb();
  Object.assign(req, { session, sessionID: key });
  next();
});
// Every request gets its own address so the auth rate limits never interfere
app.set("trust proxy", 1);
app.set("sessionStore", {
  getAllActiveRows: () => [...sessions].map(([sid, sess]) => ({ sid, sess })),
  destroy: (sid: string, cb: () => void) => { sessions.delete(sid); cb(); },
});
await auth.load(app, db);
await users.load(app, db);
app.get("/probe/:id", ownsServer as express.RequestHandler, (req: Request, res) => {
  res.json({ permissions: req.serverPermissions });
});
const server = http.createServer(app);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

let requestCount = 0;
async function call(method: string, url: string, session: string, body?: unknown): Promise<number> {
  requestCount += 1;
  const res = await fetch(base + url, {
    method,
    redirect: "manual",
    headers: {
      "Content-Type": "application/json",
      "sec-fetch-site": "same-origin",
      "x-session": session,
      "x-forwarded-for": `10.0.${Math.floor(requestCount / 250)}.${(requestCount % 250) + 1}`,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  await res.arrayBuffer();
  return res.status;
}

const register = (name: string) =>
  call("POST", "/auth/register", "anonymous", {
    username: name, email: `${name}@example.com`, password: PASSWORD,
  });
const login = (name: string) =>
  call("POST", "/auth/login", name, { email: `${name}@example.com`, password: PASSWORD });
const invite = (name: string) =>
  call("POST", `/api/server/${SERVER_ID}/users`, "owner", { email: `${name}@example.com` });
const getUser = (name: string) => db.user.findUniqueOrThrow({ where: { username: name } });

test.before(async () => {
  panelUsers.push({ id: 1, name: "owner", email: "owner@example.com", password: "x" });
  const owner = await db.user.create({
    data: { username: "owner", email: "owner@example.com", password: "x", skyportId: 1 },
  });
  sessions.set("owner", {
    userinfo: { id: owner.id, username: "owner", email: owner.email },
    skyport: { id: 1, email: owner.email },
    pterodactyl: { id: 1, email: owner.email },
  });
});

test.beforeEach(() => {
  subusers = [];
  invalidateServerAccessCache(SERVER_ID);
});

test.after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await db.$disconnect();
  await closeConfigWatchers();
  await rm(dir, { recursive: true, force: true });
});

test("with mail, an unconfirmed address gets no panel account, login or invitation", async () => {
  setMailKey(REAL_KEY);
  assert.equal(await register("victim"), 201);
  assert.equal(await login("victim"), 403);
  assert.equal((await getUser("victim")).skyportId, null);
  assert.equal(await invite("victim"), 400);
  assert.deepEqual(subusers, []);
});

test("confirmation needs both the emailed token and the registration password", async () => {
  setMailKey(REAL_KEY);
  assert.equal(await register("member"), 201);
  const token = lastMailToken("verify-email");
  assert.equal(await call("GET", `/auth/verify-email?token=${token}`, "anonymous"), 200);
  assert.equal(await call("POST", "/auth/verify-email", "anonymous", { token, password: "wrong" }), 401);
  assert.equal((await getUser("member")).emailVerified, false);
  assert.equal(await call("POST", "/auth/verify-email", "anonymous", { token, password: PASSWORD }), 200);
  assert.equal(await call("POST", "/auth/verify-email", "anonymous", { token, password: PASSWORD }), 400);
  assert.equal(await login("member"), 200);
  assert.equal(await invite("member"), 201);
  assert.equal(await call("GET", `/probe/${SERVER_ID}`, "member"), 200);
});

test("without mail, sign-in works but the account cannot receive invitations", async () => {
  setMailKey(PLACEHOLDER_KEY);
  assert.equal(await register("nomail"), 201);
  assert.equal(await login("nomail"), 200);
  assert.equal(await invite("nomail"), 400);
  assert.deepEqual(subusers, []);

  // Invited directly on the panel, outside Toledo
  subusers = [{ id: 9, email: "nomail@example.com", permissions: ["control.stop"] }];
  assert.equal(await call("GET", `/probe/${SERVER_ID}`, "nomail"), 403);
  const user = await getUser("nomail");
  await users.updateSubuserInfo(SERVER_ID, "owner");
  assert.equal(await db.subuserServer.count({ where: { userId: user.id } }), 0);

  // Enabling mail later must not lock the account out
  setMailKey(REAL_KEY);
  assert.equal(await login("nomail"), 200);
  assert.ok(lastMailToken("verify-email"));
});

test("a magic link claims the address and drops the earlier registrant's credentials", async () => {
  setMailKey(PLACEHOLDER_KEY);
  assert.equal(await register("claimed"), 201);
  assert.equal(await login("claimed"), 200);
  const before = await getUser("claimed");
  await db.passkey.create({
    data: {
      userId: before.id, name: "attacker", credentialID: "cred", credentialPublicKey: "key", counter: 0,
    },
  });

  setMailKey(REAL_KEY);
  assert.equal(await call("POST", "/auth/magic-link", "anonymous", { email: before.email }), 200);
  const token = lastMailToken("magic-login");
  assert.equal(await call("GET", `/auth/magic-login?token=${token}`, "real-owner"), 200);
  assert.equal((await getUser("claimed")).emailVerified, false, "opening the link alone must not claim the account");
  const { nonce } = sessions.get("real-owner")?.magicLogin as { nonce: string };
  assert.equal(await call("POST", "/auth/magic-login", "real-owner", { nonce }), 302);

  const after = await getUser("claimed");
  assert.equal(after.emailVerified, true);
  assert.equal(await bcrypt.compare(PASSWORD, after.password), false);
  assert.notEqual(after.sftpPassword, before.sftpPassword);
  assert.equal(await db.passkey.count({ where: { userId: before.id } }), 0);
  assert.equal(sessions.has("claimed"), false, "the attacker session must be revoked");
  assert.equal(await login("claimed"), 401);
  assert.equal(await invite("claimed"), 201);
  assert.equal(await call("GET", `/probe/${SERVER_ID}`, "real-owner"), 200);
});

test("existing accounts keep their password and stay invitable", async () => {
  setMailKey(REAL_KEY);
  panelUsers.push({ id: 7, name: "legacy", email: "legacy@example.com", password: "x" });
  await db.user.create({
    data: {
      username: "legacy", email: "legacy@example.com", skyportId: 7,
      password: await bcrypt.hash(PASSWORD, 4),
    },
  });
  assert.equal(await login("legacy"), 200);
  assert.equal(await invite("legacy"), 201);
  assert.equal(await call("GET", `/probe/${SERVER_ID}`, "legacy"), 200);
});
