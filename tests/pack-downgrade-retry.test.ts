import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, mock, test, type TestContext } from "node:test";
import Database from "better-sqlite3";
import type Stripe from "stripe";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaClient } from "../generated/sqlite-client/index.js";
import { closeConfigWatchers } from "../handlers/config.ts";
import { skyport, type SkyportApplicationServerAttributes } from "../handlers/skyportRuntime.ts";
import { BundleManager } from "../modules/bundles.ts";

const HOUR = 60 * 60 * 1000;
const PACK_LIMIT = 1500;
const NORMAL_LIMIT = 1000;

async function setup(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), "pack-downgrade-retry-"));
  const dbPath = path.join(dir, "test.db");
  const sqlite = new Database(dbPath);
  sqlite.exec(`
    CREATE TABLE "UserPack" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "userId" TEXT NOT NULL,
      "type" TEXT NOT NULL,
      "status" TEXT NOT NULL DEFAULT 'active',
      "stripeSubscriptionId" TEXT UNIQUE,
      "stripeCustomerId" TEXT,
      "startedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "expiresAt" DATETIME NOT NULL,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  sqlite.close();
  const packDb = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${dbPath}` }) });

  // Memory and disk limits of the user's servers, by server id.
  const panel = new Map<number, number>([[1, PACK_LIMIT], [2, PACK_LIMIT]]);
  const state = { listDown: false, failingWrites: new Set<number>(), writes: 0 };
  const envelope = (id: number) => {
    const limit = panel.get(id);
    assert.ok(limit);
    const attributes: SkyportApplicationServerAttributes = {
      id, name: `Server ${id}`, status: "offline", user_id: 7,
      node_id: 1, cargo_id: 1, allocation_id: 1,
      memory_mib: limit, cpu_limit: 100, disk_mib: limit,
      backup_limit: 0, allocation_limit: 0, database_limit: 0,
      docker_image: null, docker_image_override: null, startup_command_override: null,
      variables: {}, last_error: null, created_at: null, updated_at: null,
    };
    return { object: "server", attributes };
  };
  const spies = [
    mock.method(skyport.application.servers, "get", async (id: number | string) => envelope(Number(id))),
    mock.method(skyport.application.servers, "listByUser", async () => {
      if (state.listDown) throw new Error("Panel unavailable");
      return [...panel.keys()].map(envelope);
    }),
    mock.method(skyport.application.servers, "updateResources", async (
      id: number | string,
      patch: { memory_mib: number },
    ) => {
      state.writes += 1;
      if (state.failingWrites.has(Number(id))) throw new Error("Panel unavailable");
      panel.set(Number(id), patch.memory_mib);
      return envelope(Number(id));
    }),
  ];
  t.after(async () => {
    for (const spy of spies) spy.mock.restore();
    await packDb.$disconnect();
    await rm(dir, { recursive: true, force: true });
  });

  const manager = new BundleManager({
    userPack: packDb.userPack,
    boost: { findMany: async () => [] },
    user: { findUnique: async () => ({ skyportId: 7, packageName: null }) },
    eggConfig: { findFirst: async () => ({ maximum: JSON.stringify({ ram: NORMAL_LIMIT, disk: NORMAL_LIMIT }) }) },
  } as unknown as PrismaClient);
  const removeRole = mock.method(manager, "removeDiscordRole", async () => {});
  mock.method(manager, "assignDiscordRole", async () => {});

  return {
    manager, panel, state, removeRole,
    addPack: (type: string, expiresInMs: number, stripeSubscriptionId: string | null = null) =>
      packDb.userPack.create({
        data: { userId: "user", type, expiresAt: new Date(Date.now() + expiresInMs), stripeSubscriptionId },
      }),
    statusOf: async (id: string) => (await packDb.userPack.findUniqueOrThrow({ where: { id } })).status,
    sendSubscriptionEvent: (type: string, subscription: Record<string, unknown>) =>
      manager.handleWebhookEvent({ type, data: { object: subscription } } as unknown as Stripe.Event),
  };
}

after(closeConfigWatchers);

test("an expired pack is downgraded on the next run when one panel write failed", async (t) => {
  const h = await setup(t);
  const god = await h.addPack("god_pack", -HOUR);
  const upgraded = await h.addPack("upgraded_pack", -HOUR);
  h.state.failingWrites.add(2);
  await h.manager.checkExpiredPacks();

  assert.deepEqual([...h.panel.values()], [NORMAL_LIMIT, PACK_LIMIT]);
  assert.equal(await h.manager.hasUpgradedPack("user"), false);
  assert.equal(await h.statusOf(god.id), "expiring");

  h.state.failingWrites.clear();
  await h.manager.checkExpiredPacks();
  assert.deepEqual([...h.panel.values()], [NORMAL_LIMIT, NORMAL_LIMIT]);
  assert.equal(await h.statusOf(god.id), "expired");
  assert.equal(await h.statusOf(upgraded.id), "expired");
  assert.equal(h.removeRole.mock.callCount(), 1);

  const { writes } = h.state;
  await h.manager.checkExpiredPacks();
  assert.equal(h.state.writes, writes);
});

test("a pack cancelled by Stripe while the panel is down is downgraded by the expiry job", async (t) => {
  const h = await setup(t);
  const god = await h.addPack("god_pack", HOUR, "sub_1");
  const upgraded = await h.addPack("upgraded_pack", HOUR, "sub_1:upgraded_pack");
  const autoRenew = await h.addPack("auto_renew", HOUR, "sub_1:auto_renew");
  h.state.listDown = true;
  await h.sendSubscriptionEvent("customer.subscription.deleted", { id: "sub_1" });

  assert.equal(await h.manager.hasUpgradedPack("user"), false);
  assert.equal(await h.statusOf(god.id), "cancelling");
  assert.equal(await h.statusOf(autoRenew.id), "cancelled");

  h.state.listDown = false;
  await h.manager.checkExpiredPacks();
  assert.deepEqual([...h.panel.values()], [NORMAL_LIMIT, NORMAL_LIMIT]);
  assert.equal(await h.statusOf(god.id), "cancelled");
  assert.equal(await h.statusOf(upgraded.id), "cancelled");
  assert.equal(h.removeRole.mock.callCount(), 1);
});

test("a pending downgrade is dropped when the user gets another pack", async (t) => {
  const h = await setup(t);
  const old = await h.addPack("upgraded_pack", -HOUR);
  h.state.listDown = true;
  await h.manager.checkExpiredPacks();
  assert.equal(await h.statusOf(old.id), "expiring");

  await h.addPack("upgraded_pack", HOUR);
  h.state.listDown = false;
  await h.manager.checkExpiredPacks();
  assert.equal(await h.statusOf(old.id), "expired");
  assert.deepEqual([...h.panel.values()], [PACK_LIMIT, PACK_LIMIT]);
});

test("a pending downgrade is dropped when Stripe reactivates the subscription", async (t) => {
  const h = await setup(t);
  const pack = await h.addPack("upgraded_pack", HOUR, "sub_1");
  h.state.listDown = true;
  await h.sendSubscriptionEvent("customer.subscription.updated", { id: "sub_1", status: "unpaid" });
  assert.equal(await h.statusOf(pack.id), "cancelling");

  await h.sendSubscriptionEvent("customer.subscription.updated", {
    id: "sub_1", status: "active", current_period_end: Math.floor((Date.now() + HOUR) / 1000),
  });
  h.state.listDown = false;
  await h.manager.checkExpiredPacks();
  assert.equal(await h.statusOf(pack.id), "active");
  assert.deepEqual([...h.panel.values()], [PACK_LIMIT, PACK_LIMIT]);
});
