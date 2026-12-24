import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, mock, type TestContext } from "node:test";
import Database from "better-sqlite3";
import express, { type Request, type RequestHandler, type Response } from "express";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaClient, type Prisma } from "../generated/sqlite-client/index.js";
import { getAdsConfig } from "../handlers/adsConfig.ts";
import { closeConfigWatchers } from "../handlers/config.ts";
import { finalizeVerifiedSession } from "../handlers/lootlabsService.ts";
import { skyport, type SkyportApplicationServerAttributes } from "../handlers/skyportRuntime.ts";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const MODELS = [
  "User", "ServerRenewal", "ServerSuspension", "ServerSubdomain", "SubuserServer",
  "UserPack", "Heliactyl", "LootLabsSession", "Transaction",
];

interface RouteLayer {
  route?: { path: string; stack: Array<{ handle: RequestHandler }> };
  handle: { stack?: RouteLayer[] };
}

type RenewalsModule = typeof import("../modules/server/renewals.ts");

let instance = 0;
after(closeConfigWatchers);

async function createDatabase(file: string): Promise<void> {
  const schema = await readFile(new URL("../prisma/schema.prisma", import.meta.url), "utf8");
  const sqlite = new Database(file);
  try {
    for (const name of MODELS) {
      const model = schema.match(new RegExp(`model ${name} \\{([\\s\\S]*?)\\n\\s*\\}`, "i"));
      assert.ok(model, `Production schema includes ${name}`);
      const columns: string[] = [];
      for (const line of model[1].split("\n")) {
        const field = line.trim().match(/^(\w+)\s+(String|Int|Float|Boolean|DateTime)(\?)?(?:\s|$)/);
        if (!field) continue;
        const [, fieldName, type, optional] = field;
        const sqlType = type === "Int" || type === "Boolean" ? "INTEGER"
          : type === "Float" ? "REAL" : type === "DateTime" ? "DATETIME" : "TEXT";
        const defaultValue = line.match(/@default\(("[^"]*"|-?\d+(?:\.\d+)?|true|false|now\(\))\)/)?.[1];
        const sqlDefault = defaultValue === "now()" ? "CURRENT_TIMESTAMP"
          : defaultValue === "true" ? "1" : defaultValue === "false" ? "0"
            : defaultValue?.replace(/^"(.*)"$/, "'$1'");
        columns.push(`"${fieldName}" ${sqlType}${optional ? "" : " NOT NULL"}${line.includes("@id") ? " PRIMARY KEY" : line.includes("@unique") ? " UNIQUE" : ""}${sqlDefault ? ` DEFAULT ${sqlDefault}` : ""}`);
      }
      const tableName = model[0].match(/^model (\w+)/)?.[1];
      sqlite.exec(`CREATE TABLE "${tableName}" (${columns.join(", ")})`);
    }
  } finally {
    sqlite.close();
  }
}

/** Real SQLite database, renewal route and maintenance job; only the panel is fake. */
async function setup(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), "renewal-race-"));
  const file = path.join(dir, "test.db");
  await createDatabase(file);
  const db = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${file}` }) });
  await db.user.create({ data: { id: "owner", email: "o@example.test", username: "owner", password: "x" } });

  const calls: string[] = [];
  const hooks: Record<string, () => Promise<unknown>> = {};
  const record = async (call: string) => {
    calls.push(call);
    await hooks[call]?.();
  };
  const spies = [
    mock.method(skyport.application.servers, "listAll", async () =>
      (await db.serverRenewal.findMany()).map(({ serverId }) => ({
        object: "server",
        attributes: {
          id: Number(serverId), name: serverId, status: "running", user_id: 7,
          node_id: 1, cargo_id: 1, allocation_id: 1, memory_mib: 1, cpu_limit: 1, disk_mib: 1,
          backup_limit: 0, allocation_limit: 0, database_limit: 0,
          docker_image: null, docker_image_override: null, startup_command_override: null,
          variables: {}, last_error: null, created_at: null, updated_at: null,
        } satisfies SkyportApplicationServerAttributes,
      }))),
    mock.method(skyport.application.servers, "delete", async (id: number | string) => record(`delete ${id}`)),
    mock.method(skyport.client.servers, "power", async (id: number | string, signal: string) => record(`${signal} ${id}`)),
  ];
  t.after(async () => {
    for (const spy of spies) spy.mock.restore();
    await db.$disconnect();
    await rm(dir, { recursive: true, force: true });
  });

  // Maintenance keeps its schedule in module state, so each test loads its own copy.
  const specifier = `../modules/server/renewals.ts?instance=${++instance}`;
  const renewals = (await import(specifier)) as RenewalsModule;
  let afterRenewalRead: ((serverId: string) => Promise<unknown>) | null = null;
  const serverRenewal = new Proxy(db.serverRenewal, {
    get(target, key, receiver) {
      if (key !== "findUnique") return Reflect.get(target, key, receiver);
      return async (args: Prisma.ServerRenewalFindUniqueArgs) => {
        const row = await target.findUnique(args);
        await afterRenewalRead?.(String(args.where.serverId));
        return row;
      };
    },
  });
  const moduleDb = new Proxy(db, {
    get: (target, key, receiver) =>
      key === "serverRenewal" ? serverRenewal : Reflect.get(target, key, receiver),
  });

  const app = express();
  let tick: () => void = () => assert.fail("Maintenance was not scheduled");
  const timer = { unref() {} } as unknown as NodeJS.Timeout;
  const originalSetInterval = globalThis.setInterval;
  const originalSetTimeout = globalThis.setTimeout;
  const captureInterval = mock.method(globalThis, "setInterval", ((callback: () => void, ms?: number) => {
    if (ms !== 60_000) return originalSetInterval(callback, ms);
    tick = callback;
    return timer;
  }) as typeof setInterval);
  const captureTimeout = mock.method(globalThis, "setTimeout", ((callback: () => void, ms?: number) =>
    ms === 10_000 ? timer : originalSetTimeout(callback, ms)) as typeof setTimeout);
  await renewals.load(app, moduleDb);
  captureInterval.mock.restore();
  captureTimeout.mock.restore();

  const layers = (app.router as unknown as { stack: RouteLayer[] }).stack
    .flatMap((layer) => layer.handle.stack ?? []);
  const handler = layers.find((l) => l.route?.path === "/server/:id/renewal/renew")?.route?.stack.at(-1)?.handle;
  assert.ok(handler);

  return {
    db,
    calls,
    hooks,
    onRenewalRead(callback: typeof afterRenewalRead) { afterRenewalRead = callback; },
    row: (id: number) => db.serverRenewal.findUnique({ where: { serverId: String(id) } }),
    seed: (id: number, expiredForMs: number, extra: { deletingAt?: Date; userId?: string } = {}) =>
      db.serverRenewal.create({
        data: {
          serverId: String(id), panelId: id, userId: "owner",
          expiresAt: new Date(Date.now() - expiredForMs),
          lastRenewedAt: new Date(Date.now() - expiredForMs - 2 * DAY), ...extra,
        },
      }),
    async renew(id: number) {
      const result = { status: 200 };
      const res = {
        status(status: number) { result.status = status; return this; },
        json() { return this; },
      } as unknown as Response;
      await handler({ params: { id: String(id) }, serverIdentifier: String(id) } as unknown as Request, res, () => {});
      return result.status;
    },
    /** Runs one maintenance pass and waits for the pause that follows its last record. */
    async maintain(records: number) {
      let pauses = 0;
      const finished = new Promise<void>((resolve, reject) => {
        const guard = originalSetTimeout(() => reject(new Error("Maintenance did not finish")), 5000);
        const spy = mock.method(globalThis, "setTimeout", ((callback: () => void, ms?: number) => {
          if (ms !== 1000) return originalSetTimeout(callback, ms);
          pauses += 1;
          if (pauses === records) {
            spy.mock.restore();
            clearTimeout(guard);
            resolve();
          }
          return originalSetTimeout(callback, 0);
        }) as typeof setTimeout);
      });
      tick();
      await finished;
    },
  };
}

test("a server renewed after the snapshot is not stopped and keeps its renewal", async (t) => {
  const h = await setup(t);
  await h.seed(1, 2 * HOUR);
  await h.seed(2, HOUR);
  let status = 0;
  h.hooks["stop 1"] = async () => { status = await h.renew(2); };
  await h.maintain(2);

  assert.equal(status, 200);
  assert.deepEqual(h.calls, ["stop 1"]);
  const stopped = await h.row(1);
  assert.equal(stopped?.isActive, false);
  assert.ok(stopped?.expiredAt);
  const renewed = await h.row(2);
  assert.equal(renewed?.isActive, true);
  assert.equal(renewed?.renewalCount, 1);
  assert.ok(renewed && renewed.expiresAt.getTime() > Date.now());
});

test("a server renewed after the snapshot is not deleted, and one being deleted cannot be renewed", async (t) => {
  const h = await setup(t);
  await h.seed(1, 9 * DAY);
  await h.seed(2, 8 * DAY);
  const statuses: number[] = [];
  h.hooks["delete 1"] = async () => { statuses.push(await h.renew(1), await h.renew(2)); };
  await h.maintain(2);

  assert.deepEqual(statuses, [409, 200]);
  assert.deepEqual(h.calls, ["delete 1"]);
  assert.equal(await h.row(1), null);
  assert.equal((await h.row(2))?.renewalCount, 1);
});

test("auto-renew does not overwrite a renewal made after the snapshot", async (t) => {
  const h = await setup(t);
  await h.db.user.create({ data: { id: "pack", email: "p@example.test", username: "pack", password: "x" } });
  await h.db.userPack.create({
    data: { userId: "pack", type: "auto_renew", expiresAt: new Date(Date.now() + DAY) },
  });
  await h.seed(1, 3 * HOUR);
  await h.seed(2, 2 * HOUR, { userId: "pack" });
  await h.seed(3, HOUR, { userId: "pack" });
  const longExpiry = new Date(Date.now() + 10 * DAY);
  h.hooks["stop 1"] = () => h.db.serverRenewal.update({
    where: { serverId: "2" },
    data: { expiresAt: longExpiry, renewalCount: { increment: 1 } },
  });
  await h.maintain(3);

  assert.deepEqual(h.calls, ["stop 1"]);
  const renewed = await h.row(2);
  assert.equal(renewed?.expiresAt.getTime(), longExpiry.getTime());
  assert.equal(renewed?.lastAutoRenewedAt, null);
  const autoRenewed = await h.row(3);
  assert.equal(autoRenewed?.renewalCount, 1);
  assert.ok(autoRenewed?.lastAutoRenewedAt);
});

test("failed panel calls release the row, and an abandoned deletion claim does not block renewal", async (t) => {
  const h = await setup(t);
  await h.seed(1, 9 * DAY);
  await h.seed(2, HOUR);
  h.hooks["delete 1"] = async () => { throw new Error("Panel unavailable"); };
  h.hooks["stop 2"] = async () => { throw new Error("Panel unavailable"); };
  await h.maintain(2);

  assert.equal((await h.row(1))?.deletingAt, null);
  assert.equal((await h.row(2))?.isActive, true);
  assert.equal((await h.row(2))?.expiredAt, null);
  assert.equal(await h.renew(1), 200);

  await h.seed(3, 9 * DAY, { deletingAt: new Date(Date.now() - 11 * 60 * 1000) });
  assert.equal(await h.renew(3), 200);
  assert.equal((await h.row(3))?.deletingAt, null);
});

test("a renewal that read the row before the stop claim is refused, then restarts the server", async (t) => {
  const h = await setup(t);
  await h.seed(1, HOUR);
  // The handler reads twice; only its second read must be stale.
  let reads = 0;
  h.onRenewalRead(async (serverId) => {
    if (++reads === 2) await h.db.serverRenewal.update({ where: { serverId }, data: { isActive: false } });
  });
  assert.equal(await h.renew(1), 409);
  assert.deepEqual(h.calls, []);
  assert.equal(await h.renew(1), 200);
  assert.deepEqual(h.calls, ["start 1"]);
});

test("a LootLabs renewal waits for a deletion claim without consuming the session", async (t) => {
  const h = await setup(t);
  await h.seed(1, 9 * DAY, { deletingAt: new Date() });
  await h.db.lootLabsSession.create({
    data: {
      token: "token", userId: "owner", purpose: "server_renewal", serverId: "1",
      renewalExtensionHours: 24, status: "verified", lootlabsUniqueId: "event",
      postbackVerifiedAt: new Date(), expiresAt: new Date(Date.now() + HOUR),
    },
  });
  const finalize = () => finalizeVerifiedSession(h.db, "token", "owner", getAdsConfig(), {
    checkServerOwnership: async () => "1",
    restartServerIfStopped: async () => {},
  });

  assert.equal((await finalize()).kind, "renewal_conflict");
  assert.equal((await h.db.lootLabsSession.findUnique({ where: { token: "token" } }))?.status, "verified");
  assert.equal(await h.db.transaction.count(), 0);
  assert.equal((await h.row(1))?.renewalCount, 0);

  await h.db.serverRenewal.update({ where: { serverId: "1" }, data: { deletingAt: null } });
  assert.equal((await finalize()).kind, "completed");
  assert.equal((await h.row(1))?.renewalCount, 1);
});
