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
}

const BASE: Limits = { memory: 512, cpu: 50, disk: 1024 };
const MINIMUM = { ram: 256, cpu: 25, disk: 512 };

function matches(row: Boost, where: BoostWhere): boolean {
  for (const key of ["id", "userId", "serverId", "boostType"] as const) {
    if (where[key] !== undefined && row[key] !== where[key]) return false;
  }
  if (typeof where.status === "string") return row.status === where.status;
  return !where.status || where.status.in.includes(row.status);
}

function setup(t: TestContext, options: { minimum?: typeof MINIMUM } = {}) {
  const rows = new Map<string, Boost>();
  const panel = new Map<string, Limits>([["1", { ...BASE }], ["2", { ...BASE }]]);
  const state = { coins: 10000 };
  const quota = { ram: 1024, cpu: 100, disk: 2048 };
  const config = loadConfig("./config.toml");
  assert.ok(config.api?.client);
  const previousPackages = config.api.client.packages;
  config.api.client.packages = { default: "zero-limit", list: { "zero-limit": quota } };

  const db = {
    boost: {
      // Expiry is only filtered by the checker, which re-evaluates it for every row.
      async findMany({ where }: { where: BoostWhere & { OR?: unknown } }) {
        return structuredClone([...rows.values()].filter((row) => matches(row, where)));
      },
      async findFirst({ where }: { where: BoostWhere }) {
        return structuredClone([...rows.values()].find((row) => matches(row, where)) ?? null);
      },
      async findUnique({ where }: { where: { id: string } }) {
        return structuredClone(rows.get(where.id) ?? null);
      },
      async create({ data }: { data: Omit<Boost, "id" | "createdAt" | "scheduledFor"> }) {
        const row: Boost = { ...data, id: `boost-${rows.size + 1}`, createdAt: new Date(), scheduledFor: null };
        rows.set(row.id, row);
        return structuredClone(row);
      },
      async update({ where, data }: { where: { id: string }; data: Partial<Boost> }) {
        const row = rows.get(where.id);
        assert.ok(row);
        return structuredClone(Object.assign(row, data));
      },
      async updateMany({ where, data }: { where: BoostWhere; data: Partial<Boost> }) {
        const found = [...rows.values()].filter((row) => matches(row, where));
        for (const row of found) Object.assign(row, data);
        return { count: found.length };
      },
    },
    user: {
      async findUnique() {
        return { coins: state.coins, skyportId: 7, packageName: "zero-limit", extraRam: 0, extraDisk: 0, extraCpu: 0 };
      },
      async update({ data }: { data: { coins: { increment: number } } }) {
        state.coins += data.coins.increment;
        return { coins: state.coins };
      },
      async updateMany({ data }: { data: { coins: { decrement: number } } }) {
        state.coins -= data.coins.decrement;
        return { count: 1 };
      },
    },
    eggConfig: {
      async findMany() {
        return options.minimum ? [{ id: "egg", skyportCargoId: 1, minimum: JSON.stringify(options.minimum) }] : [];
      },
    },
    transaction: { async create() { return {}; } },
    async $transaction(action: ((tx: unknown) => Promise<unknown>) | Array<Promise<unknown>>) {
      return Array.isArray(action) ? Promise.all(action) : action(db);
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

  // Runs after a panel write lands and before the boost row is finalized.
  const hooks: { afterWrite?: () => Promise<void> } = {};
  const spies = [
    mock.method(skyport.application.servers, "get", async (id: number | string) => envelope(String(id))),
    mock.method(skyport.application.servers, "listByUser", async () => [...panel.keys()].map(envelope)),
    mock.method(skyport.application.users, "get", async () => ({ object: "user", attributes: {
      id: 7, name: "Boost User", email: "boost@example.test", is_admin: false,
      is_suspended: false, suspended_at: null, email_verified_at: null, two_factor_enabled: false,
      created_at: null, updated_at: null,
    } })),
    // Same validation as Skyport: memory and disk need at least 1, CPU accepts 0 as unlimited.
    mock.method(skyport.application.servers, "updateResources", async (id: number | string, patch: {
      memory_mib: number; disk_mib: number; cpu_limit: number;
    }) => {
      if (!(patch.memory_mib >= 1) || !(patch.disk_mib >= 1) || !(patch.cpu_limit >= 0)) {
        throw new Error("Validation failed");
      }
      panel.set(String(id), { memory: patch.memory_mib, cpu: patch.cpu_limit, disk: patch.disk_mib });
      const hook = hooks.afterWrite;
      hooks.afterWrite = undefined;
      await hook?.();
      return envelope(String(id));
    }),
  ];
  t.after(() => {
    for (const spy of spies) spy.mock.restore();
    config.api!.client!.packages = previousPackages;
  });

  const manager = new BoostManager(db as unknown as PrismaClient, { startChecker: false });
  const apply = (type: string, serverId = "1") =>
    manager.applyBoost("user", serverId, { name: "Server", limits: BASE }, type, "1h");
  const expire = async (id: string) => {
    const row = rows.get(id);
    assert.ok(row);
    row.expiresAt = new Date(Date.now() - 1000);
    await manager.checkExpiredBoosts();
  };
  return { manager, rows, panel, state, hooks, apply, expire };
}

after(closeConfigWatchers);

for (const [name, other] of [
  ["CPU", { ...BASE, cpu: 100 }],
  ["RAM", { ...BASE, memory: 1024 }],
  ["disk", { ...BASE, disk: 2048 }],
] as const) {
  test(`a boost is refused without a charge when other servers use the full ${name} quota`, async (t) => {
    const h = setup(t);
    h.panel.set("2", { ...other });
    await assert.rejects(h.apply("storage"), { code: "INSUFFICIENT_QUOTA" });
    assert.deepEqual(h.panel.get("1"), BASE);
    assert.equal(h.state.coins, 10000);
    assert.equal(h.rows.size, 0);
  });
}

test("an expired boost reverts to the software minimum when no quota is left", async (t) => {
  const h = setup(t, { minimum: MINIMUM });
  const { boost } = await h.apply("performance");
  h.panel.set("2", { memory: 1024, cpu: 100, disk: 2048 });
  await h.expire(boost.id);
  assert.equal(h.rows.get(boost.id)?.status, "expired");
  assert.deepEqual(h.panel.get("1"), { memory: 256, cpu: 25, disk: 512 });
});

test("a cancelled boost reverts to finite limits when no software minimum is configured", async (t) => {
  const h = setup(t);
  const { boost } = await h.apply("performance");
  h.panel.set("2", { memory: 1024, cpu: 100, disk: 2048 });
  await h.manager.cancelBoost("user", "1", boost.id);
  assert.equal(h.rows.get(boost.id)?.status, "cancelled");
  assert.deepEqual(h.panel.get("1"), { memory: 1, cpu: 1, disk: 1 });
});

test("a software minimum above the original limits does not raise them", async (t) => {
  const h = setup(t, { minimum: { ram: 4096, cpu: 400, disk: 8192 } });
  const { boost } = await h.apply("performance");
  h.panel.set("2", { memory: 1024, cpu: 100, disk: 2048 });
  await h.expire(boost.id);
  assert.deepEqual(h.panel.get("1"), BASE);
});

test("a boost still being applied on another server does not consume the quota", async (t) => {
  const h = setup(t);
  let overlapping: Awaited<ReturnType<typeof h.apply>> | undefined;
  h.hooks.afterWrite = async () => {
    assert.equal([...h.rows.values()][0].status, "applying");
    assert.equal(h.panel.get("1")?.cpu, 150);
    overlapping = await h.apply("cpu", "2");
  };
  const first = await h.apply("cpu");
  assert.ok(overlapping);
  assert.deepEqual(h.panel.get("2"), { ...BASE, cpu: 150 });
  await h.expire(first.boost.id);
  await h.expire(overlapping.boost.id);
  assert.deepEqual(h.panel.get("1"), BASE);
  assert.deepEqual(h.panel.get("2"), BASE);
});

test("the panel write refuses turning a finite limit into 0 but keeps an unlimited CPU", async (t) => {
  const h = setup(t);
  assert.equal(await h.manager.updateServerResources("1", { ...BASE, cpu: 0 }, BASE), false);
  assert.deepEqual(h.panel.get("1"), BASE);
  const unlimited = { ...BASE, cpu: 0 };
  h.panel.set("1", unlimited);
  const { boost } = await h.apply("storage");
  assert.equal(h.panel.get("1")?.cpu, 0);
  await h.expire(boost.id);
  assert.deepEqual(h.panel.get("1"), unlimited);
});
