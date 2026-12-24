import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, mock, test } from "node:test";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import bcrypt from "bcrypt";
import express from "express";
import session from "express-session";
import { PrismaClient } from "../generated/sqlite-client/index.js";
import { closeConfigWatchers } from "../handlers/config.ts";
import { BetterSqlite3SessionStore } from "../handlers/sessionStore.ts";
import { SkyportApiError, skyport } from "../handlers/skyportRuntime.ts";
import { load as loadAdmin } from "../modules/admin.ts";
import { load as loadAuth } from "../modules/auth.ts";

const PASSWORD = "correct-horse-battery";
const rootDir = path.resolve(import.meta.dirname, "..");
const dir = await mkdtemp(path.join(tmpdir(), "admin-user-deletion-"));
const dbPath = path.join(dir, "test.db");

const push = spawnSync(
  process.execPath,
  [path.join(rootDir, "scripts", "prisma-runner.ts"), "db", "push", "--provider=sqlite"],
  { cwd: rootDir, encoding: "utf8", env: { ...process.env, SQLITE_DATABASE_URL: `file:${dbPath}` } },
);
assert.equal(push.status, 0, push.stderr);

const db = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${dbPath}` }) });
const store = new BetterSqlite3SessionStore({ dbPath: path.join(dir, "sessions.db"), cleanupIntervalMs: 0 });

interface PanelServer {
  id: number;
  owner: number;
}

// In-memory panel: user id -> is_admin, plus servers.
const panelUsers = new Map<number, boolean>();
let panelServers: PanelServer[] = [];
let serverDeletionFails = false;

function requirePanelUser(id: number | string): number {
  const userId = Number(id);
  if (!panelUsers.has(userId)) throw new SkyportApiError({ status: 404, code: "not_found", message: "Not found" });
  return userId;
}

const users = skyport.application.users;
const servers = skyport.application.servers;
mock.method(users, "get", async (id: number | string) => {
  const userId = requirePanelUser(id);
  return {
    object: "user",
    attributes: { id: userId, name: `user${userId}`, email: `u${userId}@example.com`, is_admin: panelUsers.get(userId) },
  };
});
mock.method(users, "delete", async (id: number | string) => {
  panelUsers.delete(requirePanelUser(id));
});
mock.method(users, "create", async () => {
  panelUsers.set(900, false);
  return { object: "user", attributes: { id: 900 } };
});
mock.method(servers, "listByUser", async (id: number | string) =>
  panelServers
    .filter((server) => server.owner === Number(id))
    .map((server) => ({
      object: "server",
      attributes: {
        id: server.id,
        identifier: `srv${server.id}`,
        name: `Server ${server.id}`,
        user_id: server.owner,
        status: "running",
      },
    })));
mock.method(servers, "delete", async (id: number | string) => {
  if (serverDeletionFails) throw new SkyportApiError({ status: 503, code: "unavailable", message: "Panel unavailable" });
  panelServers = panelServers.filter((server) => server.id !== Number(id));
});

const app = express();
app.use(express.json());
app.use(session({ secret: "admin-user-deletion", resave: false, saveUninitialized: false, store }));
await loadAuth(app, db);
await loadAdmin(app, db);
const server = app.listen(0, "127.0.0.1");
let baseUrl = "";

async function request(method: string, url: string, cookie = "", body?: unknown): Promise<Response> {
  return fetch(`${baseUrl}${url}`, {
    method,
    headers: { cookie, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function openSession(userId: string, skyportId: number): Promise<string> {
  // Sign in through a one-off route so the per-IP login rate limit stays out of the way.
  const response = await request("POST", "/test/session", "", { userId, skyportId });
  assert.equal(response.status, 200);
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie);
  return cookie;
}

app.post("/test/session", (req, res) => {
  const { userId, skyportId } = req.body as { userId: string; skyportId: number };
  Object.assign(req.session, {
    userinfo: { id: userId, username: userId, email: `${userId}@example.com` },
    skyport: { id: skyportId },
    pterodactyl: { id: skyportId },
  });
  res.json({});
});

const login = (userId: string) =>
  request("POST", "/auth/login", "", { email: `${userId}@example.com`, password: PASSWORD });

const setBystanderCoins = (cookie: string, coins: number) =>
  request("PATCH", "/api/users/3/coins", cookie, { coins });

const bystanderCoins = async () => (await db.user.findUniqueOrThrow({ where: { id: "bystander" } })).coins;

before(async () => {
  if (!server.listening) await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

beforeEach(async () => {
  store.clear();
  await db.user.deleteMany();
  await db.role.deleteMany();
  await db.serverSuspension.deleteMany();
  panelUsers.clear();
  panelServers = [];
  serverDeletionFails = false;

  const password = await bcrypt.hash(PASSWORD, 4);
  for (const [id, skyportId] of [["root", 1], ["staff", 2], ["bystander", 3]] as const) {
    panelUsers.set(skyportId, id === "root");
    await db.user.create({
      data: { id, username: id, email: `${id}@example.com`, password, skyportId, coins: 500 },
    });
  }
  await db.role.create({
    data: {
      name: "Staff",
      permissions: JSON.stringify(["admin.users.manage"]),
      users: { create: { userId: "staff" } },
    },
  });
});

after(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.$disconnect();
  store.close();
  await closeConfigWatchers();
  await rm(dir, { recursive: true, force: true });
});

test("deleting a staff member ends their session, roles, balance and sign-in", async () => {
  const rootCookie = await openSession("root", 1);
  const staffCookie = await openSession("staff", 2);
  const otherCookie = await openSession("bystander", 3);
  assert.equal((await setBystanderCoins(staffCookie, 700)).status, 200, "staff permission works before deletion");

  panelServers = [
    { id: 20, owner: 2 },
    { id: 30, owner: 3 },
  ];
  await db.serverSuspension.create({ data: { serverId: "20", reason: "abuse" } });

  assert.equal((await request("DELETE", "/api/users/2", rootCookie)).status, 204);

  const reuse = await setBystanderCoins(staffCookie, 1234);
  assert.ok([401, 403].includes(reuse.status), `old session must be refused, got ${reuse.status}`);
  assert.equal(await bystanderCoins(), 700);
  assert.equal((await login("staff")).status, 401);

  assert.equal(await db.user.findUnique({ where: { id: "staff" } }), null);
  assert.equal(await db.userRole.count(), 0);
  assert.equal(await db.serverSuspension.count(), 0);
  assert.equal(panelUsers.has(2), false);
  assert.deepEqual(panelServers.map((entry) => entry.id), [30], "other users' servers are untouched");

  const owners = store.getAllActiveRows().map((row) =>
    (JSON.parse(String(row.sess)) as { userinfo?: { id: string } }).userinfo?.id);
  assert.deepEqual(owners.filter((id) => id === "staff"), []);
  assert.ok(owners.includes("root") && owners.includes("bystander"), "other sessions survive");
  assert.ok(otherCookie);
});

test("a failed server deletion is reported and leaves the account in place", async () => {
  const rootCookie = await openSession("root", 1);
  panelServers = [{ id: 20, owner: 2 }];
  serverDeletionFails = true;

  const response = await request("DELETE", "/api/users/2", rootCookie);
  assert.equal(response.status, 502);
  assert.ok(await db.user.findUnique({ where: { id: "staff" } }));
  assert.equal(panelUsers.has(2), true);

  serverDeletionFails = false;
  assert.equal((await request("DELETE", "/api/users/2", rootCookie)).status, 204);
  assert.equal(await db.user.findUnique({ where: { id: "staff" } }), null);
});

test("a local account whose panel account is already gone can still be removed", async () => {
  const rootCookie = await openSession("root", 1);
  panelUsers.delete(2);
  assert.equal((await request("DELETE", "/api/users/2", rootCookie)).status, 204);
  assert.equal(await db.user.findUnique({ where: { id: "staff" } }), null);
});

test("panel users without a local account keep the panel-only behaviour", async () => {
  const rootCookie = await openSession("root", 1);
  panelUsers.set(50, false);
  assert.equal((await request("DELETE", "/api/users/50", rootCookie)).status, 204);
  assert.equal(panelUsers.has(50), false);
  assert.equal((await request("DELETE", "/api/users/50", rootCookie)).status, 404);
  assert.equal(await db.user.count(), 3);
});

test("staff still cannot delete a root admin", async () => {
  const staffCookie = await openSession("staff", 2);
  assert.equal((await request("DELETE", "/api/users/1", staffCookie)).status, 403);
  assert.ok(await db.user.findUnique({ where: { id: "root" } }));
});

test("an administrator deleting their own account loses the current session", async () => {
  const rootCookie = await openSession("root", 1);
  assert.equal((await request("DELETE", "/api/users/1", rootCookie)).status, 204);
  assert.equal(await db.user.findUnique({ where: { id: "root" } }), null);
  assert.equal(store.getAllActiveRows().length, 0);
});

test("self-deletion still refuses suspended servers and otherwise removes the account", async () => {
  const cookie = await openSession("bystander", 3);
  panelServers = [{ id: 30, owner: 3 }];
  await db.serverSuspension.create({ data: { serverId: "30", reason: "abuse" } });
  const refused = await request("DELETE", "/api/user/account", cookie, {});
  assert.equal(refused.status, 403);
  assert.deepEqual(((await refused.json()) as { servers: string[] }).servers, ["Server 30"]);
  assert.ok(await db.user.findUnique({ where: { id: "bystander" } }));

  await db.serverSuspension.deleteMany();
  assert.equal((await request("DELETE", "/api/user/account", cookie, {})).status, 200);
  assert.equal(await db.user.findUnique({ where: { id: "bystander" } }), null);
  assert.equal(store.getAllActiveRows().length, 0);
  assert.equal((await login("bystander")).status, 401);
});
