import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { mock } from "node:test";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaClient } from "../generated/sqlite-client/index.js";
import { skyport } from "../handlers/skyportRuntime.ts";
import { markServerSuspended } from "../handlers/suspensions.ts";
import { suspendIfNeeded, type AdminSettings } from "../modules/admin.ts";

const MANUAL_ID = "41";
const OTHER_ID = "42";
const AUTO_REASON = "Account exceeds resource limits";

const settings = {
  api: {
    client: {
      allow: { overresourcessuspend: true },
      packages: {
        default: "default",
        list: { default: { ram: 1024, disk: 1024, cpu: 100, servers: 2 } },
      },
    },
  },
} as unknown as AdminSettings;

async function createTempDb() {
  const dir = await mkdtemp(path.join(tmpdir(), "manual-suspension-"));
  const adapter = new PrismaBetterSqlite3({ url: `file:${path.join(dir, "test.db")}` });
  const db = new PrismaClient({ adapter });
  await db.$executeRawUnsafe(`CREATE TABLE "User" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "skyportId" INTEGER UNIQUE,
    "packageName" TEXT NOT NULL DEFAULT 'default',
    "extraRam" INTEGER NOT NULL DEFAULT 0,
    "extraDisk" INTEGER NOT NULL DEFAULT 0,
    "extraCpu" INTEGER NOT NULL DEFAULT 0,
    "extraServers" INTEGER NOT NULL DEFAULT 0
  )`);
  await db.$executeRawUnsafe(`CREATE TABLE "ServerSuspension" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "serverId" TEXT NOT NULL UNIQUE,
    "reason" TEXT,
    "suspendedBy" TEXT,
    "suspendedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
  )`);
  await db.$executeRawUnsafe(`INSERT INTO "User" ("id", "skyportId") VALUES ('owner', 7)`);
  return {
    db,
    cleanup: async () => {
      await db.$disconnect();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function mockPanel() {
  const usage = { memory: 512 };
  const stopped: string[] = [];
  mock.method(skyport.application.servers, "listByUser", async () =>
    [MANUAL_ID, OTHER_ID].map((id) => ({
      object: "server",
      attributes: { id: Number(id), memory_mib: usage.memory, disk_mib: 100, cpu_limit: 10 },
    })),
  );
  mock.method(skyport.client.servers, "power", async (id: number | string) => {
    stopped.push(String(id));
  });
  return { usage, stopped };
}

for (const manualReason of ["Abuse report", AUTO_REASON]) {
  test(`resource checks preserve a manual suspension (reason: ${manualReason})`, async () => {
    const { db, cleanup } = await createTempDb();
    const { usage, stopped } = mockPanel();
    try {
      await markServerSuspended(db, MANUAL_ID, { reason: manualReason, suspendedBy: "boss" });
      const original = await db.serverSuspension.findUnique({ where: { serverId: MANUAL_ID } });
      assert.ok(original);

      // Within limits: nothing to lift, the manual row stays.
      await suspendIfNeeded("owner", settings, db);
      assert.deepEqual(await db.serverSuspension.findMany(), [original]);

      // Over limits: both servers are stopped, only the other one gets an automatic row.
      usage.memory = 4096;
      await suspendIfNeeded("owner", settings, db);
      assert.deepEqual(stopped, [MANUAL_ID, OTHER_ID]);
      const manual = await db.serverSuspension.findUnique({ where: { serverId: MANUAL_ID } });
      assert.equal(manual?.reason, manualReason);
      assert.equal(manual?.suspendedBy, "boss");
      assert.deepEqual(manual?.suspendedAt, original.suspendedAt);
      const automatic = await db.serverSuspension.findUnique({ where: { serverId: OTHER_ID } });
      assert.equal(automatic?.reason, AUTO_REASON);
      assert.equal(automatic?.suspendedBy, null);

      // Back within limits: only the automatic row is lifted.
      usage.memory = 512;
      await suspendIfNeeded("owner", settings, db);
      const remaining = await db.serverSuspension.findMany();
      assert.deepEqual(
        remaining.map(({ serverId, reason, suspendedBy }) => ({ serverId, reason, suspendedBy })),
        [{ serverId: MANUAL_ID, reason: manualReason, suspendedBy: "boss" }],
      );
    } finally {
      mock.restoreAll();
      await cleanup();
    }
  });
}
