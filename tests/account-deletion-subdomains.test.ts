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

const rootDir = path.resolve(import.meta.dirname, "..");
const dir = await mkdtemp(path.join(tmpdir(), "account-deletion-subdomains-"));
const dbPath = path.join(dir, "test.db");

const push = spawnSync(
  process.execPath,
  [path.join(rootDir, "scripts", "prisma-runner.ts"), "db", "push", "--provider=sqlite"],
  { cwd: rootDir, encoding: "utf8", env: { ...process.env, SQLITE_DATABASE_URL: `file:${dbPath}` } },
);
assert.equal(push.status, 0, push.stderr);

const db = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${dbPath}` }) });
const store = new BetterSqlite3SessionStore({ dbPath: path.join(dir, "sessions.db"), cleanupIntervalMs: 0 });

// Fake Cloudflare: every call the backend makes through axios.delete lands here.
let deletedRecords: string[] = [];
mock.method(axios, "delete", async (url: string) => {
  deletedRecords.push(url);
  return { data: { success: true } };
});

// Fake panel: server id -> owner's panel user id.
const panelServers = new Map<number, number>();
let serverLookupFails = false;

function panelServer(id: number) {
  return {
    object: "server",
    attributes: { id, name: `Server ${id}`, user_id: panelServers.get(id), status: "running" },
  };
}

const { users, servers } = skyport.application;
mock.method(users, "get", async (id: number | string) => ({
  object: "user",
  attributes: { id: Number(id), name: `user${id}`, email: `u${id}@example.com`, is_admin: false },
}));
mock.method(users, "delete", async () => {});
mock.method(servers, "listByUser", async (id: number | string) =>
  [...panelServers].filter(([, owner]) => owner === Number(id)).map(([serverId]) => panelServer(serverId)));
mock.method(servers, "get", async (id: number | string) => {
  if (serverLookupFails) throw new SkyportApiError({ status: 503, code: "unavailable", message: "Panel unavailable" });
  if (!panelServers.has(Number(id))) {
    throw new SkyportApiError({ status: 404, code: "not_found", message: "Not found" });
  }
  return panelServer(Number(id));
});
mock.method(servers, "delete", async (id: number | string) => {
  panelServers.delete(Number(id));
});

const app = express();
app.use(express.json());
app.use(session({ secret: "account-deletion-subdomains", resave: false, saveUninitialized: false, store }));
await loadAuth(app, db);
app.post("/test/session", (req, res) => {
  Object.assign(req.session, {
    userinfo: { id: "leaver", username: "leaver", email: "leaver@example.com" },
    skyport: { id: 1 },
    pterodactyl: { id: 1 },
  });
  res.json({});
});
const server = app.listen(0, "127.0.0.1");
let baseUrl = "";

async function deleteAccount(): Promise<number> {
  const signIn = await fetch(`${baseUrl}/test/session`, { method: "POST" });
  const cookie = signIn.headers.get("set-cookie")?.split(";")[0] ?? "";
  const response = await fetch(`${baseUrl}/api/user/account`, {
    method: "DELETE",
    headers: { cookie, "content-type": "application/json" },
    body: "{}",
  });
  return response.status;
}

const addSubdomain = (name: string, serverId: string, userId: string) =>
  db.serverSubdomain.create({
    data: { name, serverId, userId, domain: "example.com", zoneId: "zone", recordId: `rec-${name}` },
  });

const recordUrl = (name: string) =>
  `https://api.cloudflare.com/client/v4/zones/zone/dns_records/rec-${name}`;

const remainingRows = async () =>
  (await db.serverSubdomain.findMany({ orderBy: { name: "asc" } })).map((row) => [row.name, row.userId]);

before(async () => {
  if (!server.listening) await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

beforeEach(async () => {
  store.clear();
  await db.user.deleteMany();
  for (const [id, skyportId] of [["leaver", 1], ["friend", 2]] as const) {
    await db.user.create({
      data: { id, username: id, email: `${id}@example.com`, password: "unused", skyportId },
    });
  }
  panelServers.clear();
  panelServers.set(10, 1);
  panelServers.set(11, 1);
  panelServers.set(20, 2);
  deletedRecords = [];
  serverLookupFails = false;
});

after(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.$disconnect();
  store.close();
  await closeConfigWatchers();
  await rm(dir, { recursive: true, force: true });
});

test("account deletion removes the DNS record of every subdomain on the user's servers", async () => {
  await addSubdomain("one", "10", "leaver");
  await addSubdomain("two", "10", "friend"); // created by a subuser
  await addSubdomain("three", "11", "leaver");
  await addSubdomain("other", "20", "friend");

  assert.equal(await deleteAccount(), 200);
  assert.deepEqual(deletedRecords.sort(), ["one", "three", "two"].map(recordUrl));
  assert.deepEqual(await remainingRows(), [["other", "friend"]]);
});

test("a subdomain created on someone else's server stays with that server's owner", async () => {
  await addSubdomain("shared", "20", "leaver");

  assert.equal(await deleteAccount(), 200);
  assert.deepEqual(deletedRecords, []);
  assert.deepEqual(await remainingRows(), [["shared", "friend"]]);
});

test("a subdomain whose server is already gone from the panel loses its DNS record", async () => {
  await addSubdomain("gone", "99", "leaver");

  assert.equal(await deleteAccount(), 200);
  assert.deepEqual(deletedRecords, [recordUrl("gone")]);
  assert.deepEqual(await remainingRows(), []);
});

test("a failed owner lookup keeps the account and its subdomains for a retry", async () => {
  await addSubdomain("shared", "20", "leaver");
  serverLookupFails = true;

  assert.equal(await deleteAccount(), 502);
  assert.ok(await db.user.findUnique({ where: { id: "leaver" } }));
  assert.deepEqual(await remainingRows(), [["shared", "leaver"]]);

  serverLookupFails = false;
  assert.equal(await deleteAccount(), 200);
  assert.deepEqual(await remainingRows(), [["shared", "friend"]]);
});
