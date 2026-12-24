import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, mock, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import axios from "axios";
import express from "express";
import session from "express-session";
import { PrismaClient } from "../generated/sqlite-client/index.js";
import loadConfig, { closeConfigWatchers } from "../handlers/config.ts";
import { skyport } from "../handlers/skyportRuntime.ts";
import { load as loadCore } from "../modules/server/core.ts";
import { load as loadSubdomains } from "../modules/server/subdomains.ts";

const LIMIT = 2;
const config = loadConfig("./config.toml") as { cloudflare?: Record<string, unknown> };
config.cloudflare = {
  api_token: "test-token",
  max_subdomains_per_server: LIMIT,
  domains: [{ enabled: true, name: "main", domain: "example.com", zone_id: "zone", is_default: true }],
};

const rootDir = path.resolve(import.meta.dirname, "..");
const dir = await mkdtemp(path.join(tmpdir(), "subdomain-limit-race-"));
const dbPath = path.join(dir, "test.db");

const push = spawnSync(
  process.execPath,
  [path.join(rootDir, "scripts", "prisma-runner.ts"), "db", "push", "--provider=sqlite"],
  { cwd: rootDir, encoding: "utf8", env: { ...process.env, SQLITE_DATABASE_URL: `file:${dbPath}` } },
);
assert.equal(push.status, 0, push.stderr);

const db = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${dbPath}` }) });

// Fake Cloudflare: every call the backend makes through axios.post lands here.
let createdRecords: string[] = [];
let failNextCreate = false;
let blockedServer: string | null = null;
let unblock = () => {};
mock.method(axios, "post", async (_url: string, body: { data: { name: string }; comment: string }) => {
  if (blockedServer && body.comment.endsWith(`Server ${blockedServer}`)) {
    await new Promise<void>((resolve) => { unblock = resolve; });
  }
  await delay(25);
  if (failNextCreate) {
    failNextCreate = false;
    throw new Error("Cloudflare unavailable");
  }
  createdRecords.push(body.data.name);
  return { data: { success: true, result: { id: `rec-${body.data.name}` } } };
});

mock.method(skyport.application.servers, "listByUser", async () =>
  [10, 11].map((id) => ({
    object: "server",
    attributes: { id, name: `Server ${id}`, user_id: 1, status: "running" },
  })));
mock.method(skyport.client.servers, "get", async (id: number | string) => ({
  object: "server",
  attributes: { id: Number(id), allocation: { id: 1, bind_ip: "192.0.2.1", port: 25565 } },
}));

const app = express();
app.use(express.json());
app.use(session({ secret: "subdomain-limit-race", resave: false, saveUninitialized: false }));
app.post("/test/session", (req, res) => {
  Object.assign(req.session, {
    userinfo: { id: "owner", username: "owner", email: "owner@example.com" },
    skyport: { id: 1 },
    pterodactyl: { id: 1 },
  });
  res.json({});
});
await loadCore(app, db);
await loadSubdomains(app, db);
const server = app.listen(0, "127.0.0.1");
let baseUrl = "";
let cookie = "";

async function createSubdomain(serverId: number, subdomain: string): Promise<number> {
  const response = await fetch(`${baseUrl}/api/v5/server/${serverId}/subdomains`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ subdomain, domainName: "example.com" }),
  });
  await response.arrayBuffer();
  return response.status;
}

before(async () => {
  if (!server.listening) await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  baseUrl = `http://127.0.0.1:${address.port}`;
  await db.user.create({
    data: { id: "owner", username: "owner", email: "owner@example.com", password: "unused", skyportId: 1 },
  });
  const signIn = await fetch(`${baseUrl}/test/session`, { method: "POST" });
  cookie = signIn.headers.get("set-cookie")?.split(";")[0] ?? "";
});

beforeEach(async () => {
  await db.serverSubdomain.deleteMany();
  createdRecords = [];
  failNextCreate = false;
  blockedServer = null;
});

after(async () => {
  unblock();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.$disconnect();
  await closeConfigWatchers();
  await rm(dir, { recursive: true, force: true });
});

test("parallel requests never exceed the per-server subdomain limit", async () => {
  const statuses = await Promise.all(
    ["a", "b", "c", "d", "e"].map((name) => createSubdomain(10, name)),
  );

  assert.deepEqual(statuses.sort(), [201, 201, 400, 400, 400]);
  assert.equal(createdRecords.length, LIMIT);
  assert.equal(await db.serverSubdomain.count({ where: { serverId: "10" } }), LIMIT);
});

test("a failed creation neither uses the limit nor blocks the queued requests", async () => {
  failNextCreate = true;
  const statuses = await Promise.all(["a", "b", "c", "d"].map((name) => createSubdomain(10, name)));

  assert.deepEqual(statuses.sort(), [201, 201, 400, 500]);
  assert.equal(await db.serverSubdomain.count({ where: { serverId: "10" } }), LIMIT);
});

test("a slow creation on one server does not delay another server", { timeout: 10_000 }, async () => {
  blockedServer = "10";
  const slow = createSubdomain(10, "slow");

  assert.equal(await createSubdomain(11, "fast"), 201);
  assert.deepEqual(createdRecords, ["fast"]);

  blockedServer = null;
  while (createdRecords.length < 2) {
    unblock();
    await delay(5);
  }
  assert.equal(await slow, 201);
});
