import assert from "node:assert/strict";
import { after, mock, test, type TestContext } from "node:test";
import type { Boost, PrismaClient } from "../generated/sqlite-client/index.js";
import { BoostManager } from "../modules/boosts.ts";
import loadConfig, { closeConfigWatchers } from "../handlers/config.ts";
import { skyport, type SkyportApplicationServerAttributes } from "../handlers/skyportRuntime.ts";

interface Limits {
  memory: number;
  cpu: number;
  disk: number;
}

interface BoostWhere {
  id?: string;
  userId?: string;
  serverId?: string;
  boostType?: string;
  status?: string | { in: string[] };
  expiresAt?: { lt?: Date; lte?: Date; gt?: Date };
  OR?: BoostWhere[];
}

const BASE: Limits = { memory: 1024, cpu: 100, disk: 2048 };

function matches(boost: Boost, where: BoostWhere): boolean {
  if (where.OR && !where.OR.some((part) => matches(boost, part))) return false;
  for (const key of ["id", "userId", "serverId", "boostType"] as const) {
    if (where[key] !== undefined && boost[key] !== where[key]) return false;
  }
  if (typeof where.status === "string" && boost.status !== where.status) return false;
  if (typeof where.status === "object" && !where.status.in.includes(boost.status)) return false;
  if (where.expiresAt) {
    if (!boost.expiresAt) return false;
    if (where.expiresAt.lt && !(boost.expiresAt < where.expiresAt.lt)) return false;
    if (where.expiresAt.lte && !(boost.expiresAt <= where.expiresAt.lte)) return false;
    if (where.expiresAt.gt && !(boost.expiresAt > where.expiresAt.gt)) return false;
  }
  return true;
}

function setup(t: TestContext) {
  const rows = new Map<string, Boost>();
  const transactions: Array<{ type: string; amount: number }> = [];
  const panel = new Map<string, Limits>([["1", { ...BASE }]]);
  const state = { coins: 10000, failWrites: 0, failFinalizations: 0, writes: 0, quotaFails: false };
  let sequence = 0;
  let quota = { ram: 100000, cpu: 100000, disk: 100000 };
  const config = loadConfig("./config.toml");
  const packages = { default: "boost-test", list: { "boost-test": quota } };
  assert.ok(config.api?.client);
  const previousPackages = config.api.client.packages;
  config.api.client.packages = packages;
  t.after(() => { config.api!.client!.packages = previousPackages; });

  const db = {
    boost: {
      async findMany({ where, orderBy }: { where: BoostWhere; orderBy?: unknown }) {
        const found = [...rows.values()].filter((row) => matches(row, where));
        if (orderBy) found.sort((a, b) =>
          (a.appliedAt?.getTime() ?? 0) - (b.appliedAt?.getTime() ?? 0) ||
          a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
        return structuredClone(found);
      },
      async findFirst({ where }: { where: BoostWhere }) {
        return structuredClone([...rows.values()].find((row) => matches(row, where)) ?? null);
      },
      async findUnique({ where }: { where: { id: string } }) {
        return structuredClone(rows.get(where.id) ?? null);
      },
      async create({ data }: { data: Omit<Boost, "id" | "createdAt" | "scheduledFor" | "serverName"> &
        { scheduledFor?: Date | null; serverName?: string | null } }) {
        const row: Boost = {
          ...data,
          id: `boost-${++sequence}`,
          createdAt: new Date(Date.now() + sequence),
          scheduledFor: data.scheduledFor ?? null,
          serverName: data.serverName ?? null,
        };
        rows.set(row.id, row);
        return structuredClone(row);
      },
      async update({ where, data }: { where: { id: string }; data: Partial<Boost> }) {
        const row = rows.get(where.id);
        assert.ok(row);
        Object.assign(row, data);
        return structuredClone(row);
      },
      async updateMany({ where, data }: { where: BoostWhere; data: Partial<Boost> }) {
        if (state.failFinalizations > 0 && ["active", "expired", "cancelled"].includes(data.status ?? "")) {
          state.failFinalizations--;
          throw new Error("Database commit unavailable");
        }
        const found = [...rows.values()].filter((row) => matches(row, where));
        for (const row of found) Object.assign(row, data);
        return { count: found.length };
      },
    },
    user: {
      async findUnique() {
        if (state.quotaFails) throw new Error("User quota unavailable");
        return { coins: state.coins, skyportId: 7, packageName: "boost-test", extraRam: 0, extraDisk: 0, extraCpu: 0 };
      },
      async update({ data }: { data: { coins: { increment?: number; decrement?: number } } }) {
        state.coins += (data.coins.increment ?? 0) - (data.coins.decrement ?? 0);
        return { coins: state.coins };
      },
      async updateMany({ where, data }: {
        where: { coins?: { gte: number } };
        data: { coins: { decrement: number } };
      }) {
        if (state.coins < (where.coins?.gte ?? 0)) return { count: 0 };
        state.coins -= data.coins.decrement;
        return { count: 1 };
      },
    },
    eggConfig: { async findMany() { return []; } },
    transaction: {
      async create({ data }: { data: { type: string; amount: number } }) {
        transactions.push(data);
        return data;
      },
    },
    async $transaction<T>(action: ((tx: unknown) => Promise<T>) | Array<Promise<unknown>>): Promise<T | unknown[]> {
      if (Array.isArray(action)) return Promise.all(action);
      const savedRows = structuredClone(rows);
      const savedCoins = state.coins;
      const savedTransactions = transactions.length;
      try {
        return await action(db);
      } catch (error: unknown) {
        rows.clear();
        for (const [id, row] of savedRows) rows.set(id, row);
        state.coins = savedCoins;
        transactions.length = savedTransactions;
        throw error;
      }
    },
  };

  function envelope(serverId: string) {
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
  }

  const spies = [
    mock.method(skyport.application.servers, "get", async (serverId: number | string) => envelope(String(serverId))),
    mock.method(skyport.application.servers, "listByUser", async () => [...panel.keys()].map(envelope)),
    mock.method(skyport.application.users, "get", async () => ({ object: "user", attributes: {
      id: 7, name: "Boost User", email: "boost@example.test", is_admin: false,
      is_suspended: false, suspended_at: null, email_verified_at: null, two_factor_enabled: false,
      created_at: null, updated_at: null,
    } })),
    mock.method(skyport.application.servers, "updateResources", async (serverId: number | string, patch: {
      memory_mib?: number; disk_mib?: number; cpu_limit?: number;
    }) => {
      state.writes++;
      if (state.failWrites > 0) {
        state.failWrites--;
        throw new Error("Panel unavailable");
      }
      const limits = panel.get(String(serverId));
      assert.ok(limits);
      panel.set(String(serverId), {
        memory: patch.memory_mib ?? limits.memory,
        cpu: patch.cpu_limit ?? limits.cpu,
        disk: patch.disk_mib ?? limits.disk,
      });
      return envelope(String(serverId));
    }),
  ];
  t.after(() => { for (const spy of spies) spy.mock.restore(); });
  const restart = () => new BoostManager(db as unknown as PrismaClient, { startChecker: false });
  const manager = restart();
  const apply = (type: string, serverId = "1", via = manager) => via.applyBoost(
    "user", serverId, { name: "Server", limits: BASE }, type, "1h",
  );
  const expire = (id: string) => {
    const row = rows.get(id);
    assert.ok(row);
    row.expiresAt = new Date(Date.now() - 1000);
  };
  return { manager, rows, state, transactions, panel, apply, expire, restart, setQuota(next: typeof quota) {
    quota = next;
    packages.list["boost-test"] = quota;
  } };
}

after(closeConfigWatchers);

test("RAM, CPU and combined boosts compose from the base and expire in purchase order", async (t) => {
  const h = setup(t);
  const memory = await h.apply("memory");
  const cpu = await h.apply("cpu");
  const combo = await h.apply("performance");
  assert.deepEqual(h.panel.get("1"), { memory: 4096, cpu: 400, disk: 4096 });
  assert.deepEqual(combo.boost.appliedChange, BASE);
  assert.deepEqual(combo.boost.initialResources, { memory: 3072, cpu: 300, disk: 2048 });
  assert.deepEqual(JSON.parse(combo.boost.initialLimits!), combo.boost.initialResources);
  h.expire(memory.boost.id);
  await h.restart().checkExpiredBoosts();
  assert.deepEqual(h.panel.get("1"), { memory: 2048, cpu: 400, disk: 4096 });
  h.expire(cpu.boost.id);
  await h.restart().checkExpiredBoosts();
  assert.deepEqual(h.panel.get("1"), { memory: 2048, cpu: 200, disk: 4096 });
  h.expire(combo.boost.id);
  await h.restart().checkExpiredBoosts();
  assert.deepEqual(h.panel.get("1"), BASE);
  assert.ok([...h.rows.values()].every((row) => row.status === "expired"));
});

test("reverse expiration and cancellation preserve each surviving paid boost", async (t) => {
  const h = setup(t);
  const combo = await h.apply("performance");
  const memory = await h.apply("memory");
  const cpu = await h.apply("cpu");
  assert.deepEqual(h.panel.get("1"), { memory: 4096, cpu: 400, disk: 4096 });
  h.expire(cpu.boost.id);
  await h.manager.checkExpiredBoosts();
  assert.deepEqual(h.panel.get("1"), { memory: 4096, cpu: 200, disk: 4096 });
  await h.manager.cancelBoost("user", "1", memory.boost.id);
  assert.deepEqual(h.panel.get("1"), { memory: 2048, cpu: 200, disk: 4096 });
  h.expire(combo.boost.id);
  await h.restart().checkExpiredBoosts();
  assert.deepEqual(h.panel.get("1"), BASE);
});

test("concurrent purchases with stale snapshots serialize and compose once", async (t) => {
  const h = setup(t);
  const results = await Promise.allSettled([h.apply("memory"), h.apply("cpu"), h.apply("memory", "1", h.restart())]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 2);
  assert.equal(h.rows.size, 2);
  assert.equal(h.state.coins, 9800);
  assert.deepEqual(h.panel.get("1"), { memory: 3072, cpu: 300, disk: 2048 });
});

test("failed expiry remains retryable across restart without clobbering survivors", async (t) => {
  const h = setup(t);
  const memory = await h.apply("memory");
  const cpu = await h.apply("cpu");
  h.expire(memory.boost.id);
  h.state.failWrites = 2;
  await h.manager.checkExpiredBoosts();
  await h.restart().checkExpiredBoosts();
  assert.equal(h.rows.get(memory.boost.id)?.status, "active");
  assert.deepEqual(h.panel.get("1"), { memory: 3072, cpu: 300, disk: 2048 });
  await Promise.all([h.restart().checkExpiredBoosts(), h.manager.checkExpiredBoosts()]);
  assert.equal(h.rows.get(memory.boost.id)?.status, "expired");
  assert.equal(h.rows.get(cpu.boost.id)?.status, "active");
  assert.deepEqual(h.panel.get("1"), { memory: 1024, cpu: 300, disk: 2048 });
  h.expire(cpu.boost.id);
  await h.manager.checkExpiredBoosts();
  assert.deepEqual(h.panel.get("1"), BASE);
});

test("failed cancellation is persisted, retried and refunded exactly once", async (t) => {
  const h = setup(t);
  const memory = await h.apply("memory");
  await h.apply("cpu");
  const balance = h.state.coins;
  h.state.failWrites = 2;
  await assert.rejects(h.manager.cancelBoost("user", "1", memory.boost.id), { code: "UPDATE_FAILED" });
  assert.equal(h.rows.get(memory.boost.id)?.status, "cancelling");
  const snapshot = JSON.parse(h.rows.get(memory.boost.id)!.initialLimits!) as { cancellationRefund: number };
  assert.ok(snapshot.cancellationRefund > 0);
  assert.equal(h.state.coins, balance);
  await h.restart().checkExpiredBoosts();
  assert.equal(h.rows.get(memory.boost.id)?.status, "cancelling");
  await Promise.allSettled([
    h.restart().checkExpiredBoosts(), h.manager.cancelBoost("user", "1", memory.boost.id),
  ]);
  assert.equal(h.rows.get(memory.boost.id)?.status, "cancelled");
  assert.equal(h.state.coins, balance + snapshot.cancellationRefund);
  assert.equal(h.transactions.filter((entry) => entry.type === "boost_refund").length, 1);
  assert.deepEqual(h.panel.get("1"), { memory: 1024, cpu: 300, disk: 2048 });
  await h.restart().checkExpiredBoosts();
  await assert.rejects(h.manager.cancelBoost("user", "1", memory.boost.id), { code: "BOOST_NOT_FOUND" });
  assert.equal(h.state.coins, balance + snapshot.cancellationRefund);
});

test("upstream success followed by database failure retries the same absolute removal", async (t) => {
  const h = setup(t);
  const memory = await h.apply("memory");
  const cpu = await h.apply("cpu");
  h.expire(memory.boost.id);
  h.state.failFinalizations = 1;
  await h.manager.checkExpiredBoosts();
  assert.equal(h.rows.get(memory.boost.id)?.status, "active");
  assert.deepEqual(h.panel.get("1"), { memory: 1024, cpu: 300, disk: 2048 });
  await h.restart().checkExpiredBoosts();
  assert.equal(h.rows.get(memory.boost.id)?.status, "expired");
  assert.deepEqual(h.panel.get("1"), { memory: 1024, cpu: 300, disk: 2048 });
  h.expire(cpu.boost.id);
  await h.manager.checkExpiredBoosts();
  assert.deepEqual(h.panel.get("1"), BASE);
});

test("interrupted activation is recovered without another debit or duplicate boost", async (t) => {
  const h = setup(t);
  h.state.failFinalizations = 1;
  await assert.rejects(h.apply("memory"), { code: "INTERNAL_ERROR" });
  const row = [...h.rows.values()][0];
  assert.equal(row.status, "applying");
  assert.equal(h.state.coins, 9900);
  h.state.failWrites = 2;
  await h.restart().checkExpiredBoosts();
  await assert.rejects(h.apply("memory", "1", h.restart()), { code: "UPDATE_FAILED" });
  assert.equal(h.rows.size, 1);
  assert.equal(h.rows.get(row.id)?.status, "applying");
  await h.restart().checkExpiredBoosts();
  assert.equal(h.rows.get(row.id)?.status, "active");
  assert.equal(h.state.coins, 9900);
  assert.deepEqual(h.panel.get("1"), { memory: 3072, cpu: 100, disk: 2048 });
  const active = await h.manager.getServerActiveBoosts("1");
  assert.deepEqual(active[row.id].initialResources, BASE);
  assert.deepEqual(JSON.parse(active[row.id].initialLimits!), BASE);
});

test("immediate activation failure preserves the existing refund behavior", async (t) => {
  const h = setup(t);
  h.state.failWrites = 1;
  await assert.rejects(h.apply("memory"), { code: "UPDATE_FAILED" });
  assert.equal(h.state.coins, 10000);
  assert.equal([...h.rows.values()][0].status, "failed");
  await h.restart().checkExpiredBoosts();
  assert.deepEqual(h.panel.get("1"), BASE);
});

test("quota downgrades clamp only the durable base and cannot be revived by later expiry", async (t) => {
  const h = setup(t);
  const memory = await h.apply("memory");
  const combo = await h.apply("performance");
  h.setQuota({ ram: 512, cpu: 50, disk: 1024 });
  h.expire(memory.boost.id);
  await h.manager.checkExpiredBoosts();
  assert.deepEqual(h.panel.get("1"), { memory: 1536, cpu: 150, disk: 3072 });
  h.setQuota({ ram: 100000, cpu: 100000, disk: 100000 });
  h.expire(combo.boost.id);
  await h.restart().checkExpiredBoosts();
  assert.deepEqual(h.panel.get("1"), { memory: 512, cpu: 50, disk: 1024 });
});

test("legacy snapshots acquire a shared base before the earliest boost is removed", async (t) => {
  const h = setup(t);
  const memory = await h.apply("memory");
  const combo = await h.apply("performance");
  for (const row of h.rows.values()) {
    const initial = JSON.parse(row.initialLimits!) as Limits;
    row.initialLimits = JSON.stringify({ memory: initial.memory, cpu: initial.cpu, disk: initial.disk });
  }
  h.expire(memory.boost.id);
  await h.restart().checkExpiredBoosts();
  assert.deepEqual(h.panel.get("1"), { memory: 2048, cpu: 200, disk: 4096 });
  h.expire(combo.boost.id);
  await h.restart().checkExpiredBoosts();
  assert.deepEqual(h.panel.get("1"), BASE);
});

test("a failed server does not prevent another server's boosts from expiring", async (t) => {
  const h = setup(t);
  h.panel.set("2", { ...BASE });
  const first = await h.apply("memory");
  const second = await h.apply("cpu", "2");
  h.expire(first.boost.id);
  h.expire(second.boost.id);
  h.state.failWrites = 1;
  await h.manager.checkExpiredBoosts();
  assert.equal(h.rows.get(first.boost.id)?.status, "active");
  assert.equal(h.rows.get(second.boost.id)?.status, "expired");
  assert.deepEqual(h.panel.get("2"), BASE);
});
