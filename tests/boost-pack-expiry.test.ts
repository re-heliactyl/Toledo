import assert from "node:assert/strict";
import { after, mock, test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Boost, PrismaClient } from "../generated/sqlite-client/index.js";
import { BoostManager } from "../modules/boosts.ts";
import { BundleManager } from "../modules/bundles.ts";
import loadConfig, { closeConfigWatchers } from "../handlers/config.ts";
import { skyport, type SkyportApplicationServerAttributes } from "../handlers/skyportRuntime.ts";

interface Limits {
  memory: number;
  cpu: number;
  disk: number;
}

interface RowWhere {
  id?: string;
  userId?: string;
  serverId?: string;
  boostType?: string;
  stripeSubscriptionId?: string;
  type?: string | { in: string[] };
  status?: string | { in: string[] };
  expiresAt?: { gt?: Date; lte?: Date };
  OR?: RowWhere[];
}

interface Pack {
  id: string;
  userId: string;
  type: string;
  status: string;
  expiresAt: Date;
  stripeSubscriptionId: string | null;
  stripeCustomerId: string | null;
}

const HOUR = 60 * 60 * 1000;
const PACK_LIMITS: Limits = { memory: 1500, cpu: 100, disk: 1500 };
const NORMAL_LIMITS: Limits = { memory: 1000, cpu: 100, disk: 1000 };
const SMALL_LIMITS: Limits = { memory: 512, cpu: 50, disk: 512 };

function matches(row: Boost | Pack, where: RowWhere): boolean {
  if (where.OR && !where.OR.some((part) => matches(row, part))) return false;
  const { gt, lte } = where.expiresAt ?? {};
  if (gt && !(row.expiresAt && row.expiresAt > gt)) return false;
  if (lte && !(row.expiresAt && row.expiresAt <= lte)) return false;
  const values = new Map<string, unknown>(Object.entries(row));
  return (["id", "userId", "serverId", "boostType", "stripeSubscriptionId", "type", "status"] as const)
    .every((key) => {
      const filter = where[key];
      if (filter === undefined) return true;
      const value = values.get(key);
      return typeof filter === "string" ? value === filter : filter.in.includes(String(value));
    });
}

function table<Row extends Boost | Pack>(rows: Row[]) {
  const find = (where: RowWhere) => rows.filter((row) => matches(row, where));
  return {
    findMany: async ({ where }: { where: RowWhere }) => structuredClone(find(where)),
    findFirst: async ({ where }: { where: RowWhere }) => structuredClone(find(where)[0] ?? null),
    findUnique: async ({ where }: { where: RowWhere }) => structuredClone(find(where)[0] ?? null),
    update: async ({ where, data }: { where: RowWhere; data: Partial<Row> }) => {
      const [row] = find(where);
      assert.ok(row);
      return structuredClone(Object.assign(row, data));
    },
    updateMany: async ({ where, data }: { where: RowWhere; data: Partial<Row> }) => {
      const found = find(where);
      for (const row of found) Object.assign(row, data);
      return { count: found.length };
    },
  };
}

function setup(t: TestContext) {
  const config = loadConfig("./config.toml");
  assert.ok(config.api?.client);
  const client = config.api.client;
  const previousPackages = client.packages;
  client.packages = { default: "pack-expiry", list: { "pack-expiry": { ram: 9000, cpu: 900, disk: 9000 } } };

  const boosts: Boost[] = [];
  const pack: Pack = {
    id: "pack", userId: "user", type: "upgraded_pack", status: "active",
    expiresAt: new Date(Date.now() + HOUR), stripeSubscriptionId: null, stripeCustomerId: null,
  };
  const panel = new Map<string, Limits>([
    ["1", { ...PACK_LIMITS }], ["2", { ...PACK_LIMITS }], ["3", { ...SMALL_LIMITS }],
  ]);
  const state = { panelDown: false };
  let heldWrite: { reached: () => void; released: Promise<void> } | null = null;

  const db = {
    boost: {
      ...table(boosts),
      create: async ({ data }: { data: Omit<Boost, "id" | "createdAt" | "scheduledFor"> }) => {
        const row: Boost = { ...data, id: `boost-${boosts.length + 1}`, createdAt: new Date(), scheduledFor: null };
        boosts.push(row);
        return structuredClone(row);
      },
    },
    userPack: table([pack]),
    user: {
      findUnique: async () => ({
        coins: 10000, skyportId: 7, packageName: "pack-expiry", extraRam: 0, extraDisk: 0, extraCpu: 0,
      }),
      update: async () => ({ coins: 10000 }),
      updateMany: async () => ({ count: 1 }),
    },
    eggConfig: {
      findFirst: async () => ({ maximum: JSON.stringify({ ram: 1000, disk: 1000, cpu: 100 }) }),
      findMany: async () => [],
    },
    transaction: { create: async () => ({}) },
    async $transaction<T>(action: (tx: unknown) => Promise<T>): Promise<T> {
      return action(db);
    },
  };

  const envelope = (serverId: string) => {
    const limits = panel.get(serverId);
    assert.ok(limits);
    const attributes: SkyportApplicationServerAttributes = {
      id: Number(serverId), name: `Server ${serverId}`, status: "offline", user_id: 7,
      node_id: 1, cargo_id: 1, allocation_id: 1,
      memory_mib: limits.memory, cpu_limit: limits.cpu, disk_mib: limits.disk,
      backup_limit: 0, allocation_limit: 0, database_limit: 0,
      docker_image: null, docker_image_override: null, startup_command_override: null,
      variables: {}, last_error: null, created_at: null, updated_at: null,
    };
    return { object: "server", attributes };
  };
  const spies = [
    mock.method(skyport.application.servers, "get", async (id: number | string) => envelope(String(id))),
    mock.method(skyport.application.servers, "listByUser", async () => [...panel.keys()].map(envelope)),
    mock.method(skyport.application.users, "get", async () => ({ object: "user", attributes: {
      id: 7, name: "Pack User", email: "pack@example.test", is_admin: false,
      is_suspended: false, suspended_at: null, email_verified_at: null, two_factor_enabled: false,
      created_at: null, updated_at: null,
    } })),
    mock.method(skyport.application.servers, "updateResources", async (id: number | string, patch: {
      memory_mib: number; disk_mib: number; cpu_limit: number;
    }) => {
      const held = heldWrite;
      heldWrite = null;
      if (held) {
        held.reached();
        await held.released;
      }
      if (state.panelDown) throw new Error("Panel unavailable");
      panel.set(String(id), { memory: patch.memory_mib, cpu: patch.cpu_limit, disk: patch.disk_mib });
      return envelope(String(id));
    }),
  ];
  t.after(() => {
    for (const spy of spies) spy.mock.restore();
    client.packages = previousPackages;
  });

  const prisma = db as unknown as PrismaClient;
  const boostManager = new BoostManager(prisma, { startChecker: false });
  const bundleManager = new BundleManager(prisma);
  return {
    boosts, pack, panel, state, bundleManager,
    boost: (serverId = "1", type = "performance") =>
      boostManager.applyBoost("user", serverId, { limits: PACK_LIMITS }, type, "1h"),
    async expirePack() {
      pack.expiresAt = new Date(Date.now() - 1000);
      await bundleManager.checkExpiredPacks();
    },
    async expireBoosts() {
      for (const row of boosts) row.expiresAt = new Date(Date.now() - 1000);
      await boostManager.checkExpiredBoosts();
      assert.ok(boosts.every((row) => row.status === "expired"));
    },
    /** Blocks the next panel write until `release` is called. */
    holdNextWrite() {
      const reached = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      heldWrite = { reached: reached.resolve, released: released.promise };
      return { started: reached.promise, release: released.resolve };
    },
  };
}

after(closeConfigWatchers);

test("a boost that outlives a pack reverts to the maximum allowed without the pack", async (t) => {
  const h = setup(t);
  await h.boost();
  await h.boost("1", "memory");
  await h.boost("3");
  await h.expirePack();
  assert.equal(h.pack.status, "expired");

  // The paid boosts keep running on top of the capped limits.
  assert.deepEqual(h.panel.get("1"), { memory: 5500, cpu: 200, disk: 2500 });
  assert.deepEqual(h.panel.get("2"), NORMAL_LIMITS);
  assert.deepEqual(h.panel.get("3"), { memory: 1024, cpu: 100, disk: 1024 });
  assert.ok(h.boosts.every((row) => row.status === "active"));

  await h.expireBoosts();
  assert.deepEqual(h.panel.get("1"), NORMAL_LIMITS);
  assert.deepEqual(h.panel.get("2"), NORMAL_LIMITS);
  assert.deepEqual(h.panel.get("3"), SMALL_LIMITS);
});

test("a pack cancelled while a boost is being applied still caps the restored limits", async (t) => {
  const h = setup(t);
  h.pack.stripeSubscriptionId = "sub_1";
  const write = h.holdNextWrite();
  t.after(() => write.release());
  const boosting = h.boost();
  await write.started;
  const cancelling = h.bundleManager.cancelSubscriptionPacks("sub_1", "user", false, true);
  // Without the shared lock, the downgrade completes here, while the boost write is still held.
  await Promise.race([cancelling, delay(300)]);
  assert.deepEqual(h.panel.get("2"), PACK_LIMITS);
  write.release();
  await Promise.all([boosting, cancelling]);

  assert.equal(h.pack.status, "cancelled");
  assert.deepEqual(h.panel.get("1"), { memory: 2500, cpu: 200, disk: 2500 });
  await h.expireBoosts();
  assert.deepEqual(h.panel.get("1"), NORMAL_LIMITS);
});

test("the capped limits are kept when the panel write fails as the pack ends", async (t) => {
  const h = setup(t);
  await h.boost();
  h.state.panelDown = true;
  await h.expirePack();
  assert.deepEqual(h.panel.get("1"), { memory: 3000, cpu: 200, disk: 3000 });
  assert.equal(h.pack.status, "expiring");

  h.state.panelDown = false;
  await h.bundleManager.checkExpiredPacks();
  assert.equal(h.pack.status, "expired");
  assert.deepEqual(h.panel.get("1"), { memory: 2500, cpu: 200, disk: 2500 });
  assert.deepEqual(h.panel.get("2"), NORMAL_LIMITS);
  await h.expireBoosts();
  assert.deepEqual(h.panel.get("1"), NORMAL_LIMITS);
});
