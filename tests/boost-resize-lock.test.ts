import assert from "node:assert/strict";
import http from "node:http";
import { after, mock, test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import express from "express";
import type { Boost, PrismaClient } from "../generated/sqlite-client/index.js";
import { BoostManager } from "../modules/boosts.ts";
import { load as loadServers } from "../modules/server/servers.ts";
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
  serverId?: string | { in: string[] };
  boostType?: string;
  status?: string | { in: string[] };
  expiresAt?: { gt?: Date; lte?: Date };
  OR?: BoostWhere[];
}

const QUOTA = { ram: 2048, disk: 3072, cpu: 100, servers: 2 };
const BASE_A: Limits = { memory: 1920, disk: 2816, cpu: 99 };
const BASE_B: Limits = { memory: 128, disk: 256, cpu: 1 };
const HOUR = 60 * 60 * 1000;

function matchesValue(value: string, filter: string | { in: string[] } | undefined): boolean {
  if (filter === undefined) return true;
  return typeof filter === "string" ? value === filter : filter.in.includes(value);
}

function matches(row: Boost, where: BoostWhere): boolean {
  const { gt, lte } = where.expiresAt ?? {};
  return (!where.OR || where.OR.some((part) => matches(row, part))) &&
    matchesValue(row.id, where.id) &&
    matchesValue(row.userId, where.userId) &&
    matchesValue(row.serverId, where.serverId) &&
    matchesValue(row.boostType, where.boostType) &&
    matchesValue(row.status, where.status) &&
    (!gt || (row.expiresAt !== null && row.expiresAt > gt)) &&
    (!lte || (row.expiresAt !== null && row.expiresAt <= lte));
}

async function setup(t: TestContext) {
  const config = loadConfig("./config.toml");
  assert.ok(config.api?.client);
  const client = config.api.client;
  const previousPackages = client.packages;
  client.packages = { default: "resize-test", list: { "resize-test": QUOTA } };
  t.after(() => { client.packages = previousPackages; });

  const rows = new Map<string, Boost>();
  const panel = new Map<string, Limits>([["1", { ...BASE_A }], ["2", { ...BASE_B }]]);
  let sequence = 0;
  let heldWrite: { reached: () => void; released: Promise<void> } | null = null;

  const addBoost = (data: Partial<Boost>): Boost => {
    const row: Boost = {
      id: `boost-${++sequence}`, userId: "user", serverId: "1", serverName: null,
      boostType: "performance", duration: "1h", durationMs: HOUR, price: 0, status: "active",
      scheduledFor: null, appliedAt: new Date(), expiresAt: new Date(Date.now() + HOUR),
      memoryDelta: 0, cpuDelta: 0, diskDelta: 0,
      initialLimits: JSON.stringify(BASE_A), createdAt: new Date(), ...data,
    };
    rows.set(row.id, row);
    return row;
  };
  const find = (where: BoostWhere) =>
    structuredClone([...rows.values()].filter((row) => matches(row, where)));

  const db = {
    boost: {
      findMany: async ({ where }: { where: BoostWhere }) => find(where),
      findFirst: async ({ where }: { where: BoostWhere }) => find(where)[0] ?? null,
      findUnique: async ({ where }: { where: BoostWhere }) => find(where)[0] ?? null,
      create: async ({ data }: { data: Partial<Boost> }) => structuredClone(addBoost(data)),
      update: async ({ where, data }: { where: { id: string }; data: Partial<Boost> }) => {
        const row = rows.get(where.id);
        assert.ok(row);
        return structuredClone(Object.assign(row, data));
      },
      updateMany: async ({ where, data }: { where: BoostWhere; data: Partial<Boost> }) => {
        const found = [...rows.values()].filter((row) => matches(row, where));
        for (const row of found) Object.assign(row, data);
        return { count: found.length };
      },
    },
    user: {
      findUnique: async () => ({
        coins: 1000, skyportId: 7, packageName: "resize-test",
        extraRam: 0, extraDisk: 0, extraCpu: 0, extraServers: 0,
      }),
      updateMany: async () => ({ count: 1 }),
      update: async () => ({ coins: 1000 }),
    },
    transaction: { create: async () => ({}) },
    eggConfig: { findMany: async () => [] },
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
      id: 7, name: "Boost User", email: "boost@example.test", is_admin: false,
      is_suspended: false, suspended_at: null, email_verified_at: null, two_factor_enabled: false,
      created_at: null, updated_at: null,
    } })),
    mock.method(skyport.application.servers, "updateResources", async (id: number | string, patch: {
      memory_mib?: number; disk_mib?: number; cpu_limit?: number;
    }) => {
      const held = heldWrite;
      heldWrite = null;
      if (held) {
        held.reached();
        await held.released;
      }
      const limits = panel.get(String(id));
      assert.ok(limits);
      panel.set(String(id), {
        memory: patch.memory_mib ?? limits.memory,
        cpu: patch.cpu_limit ?? limits.cpu,
        disk: patch.disk_mib ?? limits.disk,
      });
      return envelope(String(id));
    }),
  ];
  t.after(() => { for (const spy of spies) spy.mock.restore(); });

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    Object.assign(req, {
      session: { userinfo: { id: "user", username: "Boost User" }, skyport: { id: 7 } },
    });
    next();
  });
  await loadServers(app, db as unknown as PrismaClient);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const { port } = address;

  const manager = new BoostManager(db as unknown as PrismaClient, { startChecker: false });
  return {
    rows, panel, manager, addBoost,
    boost: () => manager.applyBoost("user", "1", { limits: BASE_A }, "performance", "1h"),
    async resize(serverId: string, limits: Limits): Promise<number> {
      const response = await fetch(`http://127.0.0.1:${port}/api/v5/servers/${serverId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ram: limits.memory, disk: limits.disk, cpu: limits.cpu }),
      });
      await response.text();
      return response.status;
    },
    /** Blocks the next panel write until `release` is called. */
    holdNextWrite() {
      let release!: () => void;
      let reached!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      const started = new Promise<void>((resolve) => { reached = resolve; });
      heldWrite = { reached, released };
      return { started, release };
    },
  };
}

after(closeConfigWatchers);

test("a resize sent while a boost is being applied cannot free the quota", async (t) => {
  const h = await setup(t);
  const write = h.holdNextWrite();
  const boosting = h.boost();
  await write.started;
  assert.equal([...h.rows.values()][0].status, "applying");

  const resizing = h.resize("1", BASE_A);
  // Unserialized, the resize completes here, while the boost write is still held.
  await Promise.race([resizing, delay(500)]);
  write.release();
  const { boost } = await boosting;

  assert.equal(await resizing, 409);
  assert.deepEqual(h.panel.get("1"), { memory: 3840, disk: 5632, cpu: 198 });
  assert.equal(await h.resize("2", { memory: 2048, disk: 3072, cpu: 100 }), 400);

  const row = h.rows.get(boost.id);
  assert.ok(row);
  row.expiresAt = new Date(Date.now() - 1000);
  await h.manager.checkExpiredBoosts();
  assert.equal(row.status, "expired");
  assert.deepEqual(h.panel.get("1"), BASE_A);
  assert.deepEqual(h.panel.get("2"), BASE_B);
});

test("a boost sent during a resize starts from the resized limits", async (t) => {
  const h = await setup(t);
  const smaller: Limits = { memory: 1024, disk: 1024, cpu: 50 };
  const write = h.holdNextWrite();
  const resizing = h.resize("1", smaller);
  await write.started;
  const boosting = h.boost();
  await Promise.race([boosting, delay(500)]);
  write.release();

  assert.equal(await resizing, 200);
  await boosting;
  assert.deepEqual(h.panel.get("1"), { memory: 2048, disk: 2048, cpu: 100 });
});

test("resizes are refused until a boost is fully reverted", async (t) => {
  const h = await setup(t);
  const row = h.addBoost({});
  const overdue = new Date(Date.now() - 1000);
  for (const [status, expiresAt] of [
    ["applying", row.expiresAt], ["cancelling", row.expiresAt], ["active", overdue],
  ] as const) {
    Object.assign(row, { status, expiresAt });
    assert.equal(await h.resize("1", BASE_A), 409, `${status} boost must block the resize`);
  }
  for (const status of ["expired", "cancelled", "failed"]) {
    row.status = status;
    assert.equal(await h.resize("1", BASE_A), 200, `${status} boost must not block the resize`);
  }
});
