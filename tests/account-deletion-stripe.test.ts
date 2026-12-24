import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, mock, test } from "node:test";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import express from "express";
import session from "express-session";
import Stripe from "stripe";
import { PrismaClient } from "../generated/sqlite-client/index.js";
import { closeConfigWatchers } from "../handlers/config.ts";
import { BetterSqlite3SessionStore } from "../handlers/sessionStore.ts";
import { SkyportApiError, skyport } from "../handlers/skyportRuntime.ts";
import { getStripe } from "../handlers/stripe.ts";
import { load as loadAdmin } from "../modules/admin.ts";
import { load as loadAuth } from "../modules/auth.ts";
import { BundleManager } from "../modules/bundles.ts";

const rootDir = path.resolve(import.meta.dirname, "..");
const dir = await mkdtemp(path.join(tmpdir(), "account-deletion-stripe-"));
const dbPath = path.join(dir, "test.db");

const push = spawnSync(
  process.execPath,
  [path.join(rootDir, "scripts", "prisma-runner.ts"), "db", "push", "--provider=sqlite"],
  { cwd: rootDir, encoding: "utf8", env: { ...process.env, SQLITE_DATABASE_URL: `file:${dbPath}` } },
);
assert.equal(push.status, 0, push.stderr);

const db = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${dbPath}` }) });
const store = new BetterSqlite3SessionStore({ dbPath: path.join(dir, "sessions.db"), cleanupIntervalMs: 0 });

// Ordered record of every external side effect.
let calls: string[] = [];
let stripeErrors = new Map<string, Error>();
let serverDeletionFails = false;
let panelServerIds: number[] = [];

// Fake Stripe: nothing in this file reaches the real API.
mock.method(getStripe().subscriptions, "cancel", async (id: string) => {
  calls.push(`stripe:${id}`);
  const error = stripeErrors.get(id);
  if (error) throw error;
  return { id, status: "canceled" };
});

const { users, servers } = skyport.application;
mock.method(users, "get", async (id: number | string) => ({
  object: "user",
  attributes: { id: Number(id), name: `user${id}`, email: `u${id}@example.com`, is_admin: Number(id) === 1 },
}));
mock.method(users, "delete", async (id: number | string) => {
  calls.push(`panel-user:${id}`);
});
mock.method(servers, "listByUser", async (id: number | string) =>
  (Number(id) === 2 ? panelServerIds : []).map((serverId) => ({
    object: "server",
    attributes: { id: serverId, identifier: `srv${serverId}`, name: `Server ${serverId}`, user_id: 2, status: "running" },
  })));
mock.method(servers, "delete", async (id: number | string) => {
  if (serverDeletionFails) throw new SkyportApiError({ status: 503, code: "unavailable", message: "Panel unavailable" });
  calls.push(`server:${id}`);
  panelServerIds = panelServerIds.filter((serverId) => serverId !== Number(id));
});

const app = express();
app.use(express.json());
app.use(session({ secret: "account-deletion-stripe", resave: false, saveUninitialized: false, store }));
await loadAuth(app, db);
await loadAdmin(app, db);
app.post("/test/session", (req, res) => {
  const { userId, skyportId } = req.body as { userId: string; skyportId: number };
  Object.assign(req.session, {
    userinfo: { id: userId, username: userId, email: `${userId}@example.com` },
    skyport: { id: skyportId },
    pterodactyl: { id: skyportId },
  });
  res.json({});
});
const server = app.listen(0, "127.0.0.1");
let baseUrl = "";

async function request(method: string, url: string, cookie = "", body: unknown = {}): Promise<Response> {
  return fetch(`${baseUrl}${url}`, {
    method,
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function openSession(userId: string, skyportId: number): Promise<string> {
  const response = await request("POST", "/test/session", "", { userId, skyportId });
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie);
  return cookie;
}

const deleteOwnAccount = async () =>
  request("DELETE", "/api/user/account", await openSession("customer", 2));
const deleteAsAdministrator = async () =>
  request("DELETE", "/api/users/2", await openSession("root", 1));

const addPack = (type: string, stripeSubscriptionId: string | null, status = "active", userId = "customer") =>
  db.userPack.create({
    data: {
      userId,
      type,
      status,
      stripeSubscriptionId,
      stripeCustomerId: stripeSubscriptionId ? "cus_1" : null,
      expiresAt: new Date(Date.now() + (status === "active" ? 1 : -1) * 86_400_000),
    },
  });

const customerExists = async () => Boolean(await db.user.findUnique({ where: { id: "customer" } }));

before(async () => {
  if (!server.listening) await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

beforeEach(async () => {
  store.clear();
  await db.user.deleteMany();
  calls = [];
  stripeErrors = new Map();
  serverDeletionFails = false;
  panelServerIds = [20];
  for (const [id, skyportId] of [["root", 1], ["customer", 2]] as const) {
    await db.user.create({ data: { id, username: id, email: `${id}@example.com`, password: "unused", skyportId } });
  }
});

after(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.$disconnect();
  store.close();
  await closeConfigWatchers();
  await rm(dir, { recursive: true, force: true });
});

for (const [name, remove, successStatus] of [
  ["self-deletion", deleteOwnAccount, 200],
  ["administrator deletion", deleteAsAdministrator, 204],
] as const) {
  test(`${name} cancels a God Pack subscription once, before removing anything`, async () => {
    await addPack("god_pack", "sub_god");
    await addPack("auto_renew", "sub_god:auto_renew");
    await addPack("upgraded_pack", "sub_god:upgraded_pack");
    await addPack("auto_renew", "sub_other_user", "active", "root");

    assert.equal((await remove()).status, successStatus);
    assert.deepEqual(calls, ["stripe:sub_god", "server:20", "panel-user:2"]);
    assert.equal(await customerExists(), false);
  });

  test(`${name} keeps the account intact when Stripe fails, and can be retried`, async () => {
    await addPack("auto_renew", "sub_a");
    stripeErrors.set("sub_a", new Stripe.errors.StripeConnectionError({ type: "api_error", message: "Stripe is down" }));

    const response = await remove();
    assert.equal(response.status, 502);
    assert.match(((await response.json()) as { error: string }).error, /cancel an active subscription/);
    assert.deepEqual(calls, ["stripe:sub_a"], "no server or panel account is removed");
    assert.equal(await customerExists(), true);
    assert.equal(await db.userPack.count({ where: { userId: "customer" } }), 1);

    stripeErrors.clear();
    assert.equal((await remove()).status, successStatus);
    assert.equal(await customerExists(), false);
  });
}

test("a subscription already cancelled in Stripe does not block deletion", async () => {
  await addPack("auto_renew", "sub_gone");
  await addPack("upgraded_pack", "sub_live");
  stripeErrors.set(
    "sub_gone",
    new Stripe.errors.StripeInvalidRequestError({
      type: "invalid_request_error",
      code: "resource_missing",
      message: "No such subscription: 'sub_gone'",
    }),
  );
  assert.equal((await deleteOwnAccount()).status, 200);
  assert.deepEqual(calls.filter((call) => call.startsWith("stripe:")).sort(), ["stripe:sub_gone", "stripe:sub_live"]);
  assert.equal(await customerExists(), false);
});

test("a pack that expired locally still has its subscription cancelled", async () => {
  await addPack("auto_renew", "sub_past_due", "expired");
  assert.equal((await deleteOwnAccount()).status, 200);
  assert.ok(calls.includes("stripe:sub_past_due"));
});

test("packs without a subscription make no Stripe call", async () => {
  await addPack("auto_renew", null);
  assert.equal((await deleteOwnAccount()).status, 200);
  assert.deepEqual(calls, ["server:20", "panel-user:2"]);
});

test("a server failure after cancellation keeps the account and can be retried", async () => {
  await addPack("auto_renew", "sub_a");
  serverDeletionFails = true;
  assert.equal((await deleteOwnAccount()).status, 502);
  assert.equal(await customerExists(), true);

  serverDeletionFails = false;
  assert.equal((await deleteOwnAccount()).status, 200);
  assert.equal(await customerExists(), false);
});

test("a refused self-deletion leaves the subscription running", async () => {
  await addPack("auto_renew", "sub_a");
  await db.serverSuspension.create({ data: { serverId: "20", reason: "abuse" } });
  try {
    assert.equal((await deleteOwnAccount()).status, 403);
    assert.deepEqual(calls, []);
  } finally {
    await db.serverSuspension.deleteMany();
  }
});

test("a paid renewal for a subscription without an account is reported", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const manager = new BundleManager(db);
  const pay = (billing_reason: string, amount_paid: number) =>
    manager.handleWebhookEvent({
      type: "invoice.payment_succeeded",
      data: { object: { id: "in_1", subscription: "sub_orphan", billing_reason, amount_paid } },
    } as unknown as Stripe.Event);

  await pay("subscription_create", 299);
  await pay("subscription_cycle", 0);
  assert.equal(warn.mock.callCount(), 0, "new checkouts and free invoices are not reported");

  await pay("subscription_cycle", 299);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(String(warn.mock.calls[0]?.arguments[0]), /in_1.*sub_orphan/);
});
