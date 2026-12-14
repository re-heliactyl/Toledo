import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import express, { type Request, type RequestHandler, type Response } from "express";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaClient, type Prisma } from "../generated/sqlite-client/index.js";
import { closeConfigWatchers } from "../handlers/config.ts";
import * as dailyModule from "../modules/daily.ts";
import * as boostsModule from "../modules/boosts.ts";

const HOUR = 60 * 60 * 1000;
const protectionPath = "/api/daily-rewards/protection";
const extensionPath = "/api/boosts/extend";

interface RouteLayer {
  route?: { path: string; stack: Array<{ handle: RequestHandler }> };
}

interface RouteResult {
  status: number;
  body: Record<string, unknown>;
}

function simultaneousBalanceReads(db: PrismaClient): PrismaClient {
  let reads = 0;
  let release: () => void = () => { throw new Error("Balance read barrier is not initialized"); };
  const ready = new Promise<void>((resolve) => { release = resolve; });
  const user = new Proxy(db.user, {
    get(target, key, receiver) {
      if (key === "findUnique") {
        return async (args: Prisma.UserFindUniqueArgs) => {
          const result = await target.findUnique(args);
          reads += 1;
          if (reads === 2) release();
          await ready;
          return result;
        };
      }
      return Reflect.get(target, key, receiver);
    },
  });
  return new Proxy(db, {
    get(target, key, receiver) {
      if (key === "user") return user;
      if (key === "$transaction") return target.$transaction.bind(target);
      return Reflect.get(target, key, receiver);
    },
  });
}

function routes(db: PrismaClient) {
  const app = express();
  dailyModule.load(app, db);
  boostsModule.load(app, db);
  const router = app.router as { stack: RouteLayer[] };

  return async (routePath: string, body: Record<string, unknown>): Promise<RouteResult> => {
    const route = router.stack.find((layer) => layer.route?.path === routePath)?.route;
    assert.ok(route, `Production route ${routePath} is registered`);
    const req = {
      body,
      session: { userinfo: { id: "buyer" } },
    } as unknown as Request;
    const result: RouteResult = { status: 200, body: {} };
    const res = {
      status(status: number) {
        result.status = status;
        return this;
      },
      json(payload: Record<string, unknown>) {
        result.body = payload;
        return this;
      },
    } as unknown as Response;
    for (const { handle } of route.stack) {
      let continued = false;
      await handle(req, res, () => { continued = true; });
      if (!continued) break;
    }
    return result;
  };
}

async function createDatabase(file: string): Promise<void> {
  const schema = await readFile(new URL("../prisma/schema.prisma", import.meta.url), "utf8");
  const sqlite = new Database(file);
  try {
    for (const name of ["User", "Boost", "Transaction"]) {
      const model = schema.match(new RegExp(`model ${name} \\{([\\s\\S]*?)\\n\\s*\\}`))?.[1];
      assert.ok(model, `Production schema includes ${name}`);
      const columns: string[] = [];
      for (const line of model.split("\n")) {
        const field = line.trim().match(/^(\w+)\s+(String|Int|Float|Boolean|DateTime)(\?)?(?:\s|$)/);
        if (!field) continue;
        const [, fieldName, type, optional] = field;
        const sqlType = type === "Int" || type === "Boolean" ? "INTEGER"
          : type === "Float" ? "REAL" : type === "DateTime" ? "DATETIME" : "TEXT";
        const defaultValue = line.match(/@default\(("[^"]*"|-?\d+(?:\.\d+)?|true|false|now\(\))\)/)?.[1];
        const sqlDefault = defaultValue === "now()" ? "CURRENT_TIMESTAMP"
          : defaultValue === "true" ? "1" : defaultValue === "false" ? "0" : defaultValue;
        columns.push(`"${fieldName}" ${sqlType}${optional ? "" : " NOT NULL"}${line.includes("@id") ? " PRIMARY KEY" : ""}${sqlDefault ? ` DEFAULT ${sqlDefault}` : ""}`);
      }
      sqlite.exec(`CREATE TABLE "${name}" (${columns.join(", ")})`);
    }
  } finally {
    sqlite.close();
  }
}

async function main(): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), "toledo-atomic-purchases-"));
  const file = path.join(directory, "purchases.db");
  await createDatabase(file);
  const db = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${file}` }) });
  const post = routes(db);
  const extend = () => post(extensionPath, { serverId: "server", boostId: "boost", additionalDuration: "1h", tosAccepted: true });
  const protect = () => post(protectionPath, { level: "silver" });
  const expiresAt = new Date(Date.now() + HOUR);

  async function reset(coins: number): Promise<void> {
    await db.transaction.deleteMany();
    await db.boost.deleteMany();
    await db.user.deleteMany();
    await db.user.create({ data: {
      id: "buyer", email: "buyer@example.test", username: "buyer", password: "unused", coins,
    } });
    await db.boost.create({ data: {
      id: "boost", userId: "buyer", serverId: "server", boostType: "performance",
      duration: "1h", durationMs: HOUR, price: 150, status: "active", expiresAt,
    } });
  }

  try {
    await test("concurrent protection purchases grant and charge exactly once", async () => {
    await reset(1000);
    const protections = await Promise.all([protect(), protect(), protect()]);
    assert.equal(protections.filter((result) => result.status === 200).length, 1);
    assert.deepEqual(protections.filter((result) => result.status !== 200).map((result) => result.body.code),
      ["ALREADY_PROTECTED", "ALREADY_PROTECTED"]);
    const protectedUser = await db.user.findUniqueOrThrow({ where: { id: "buyer" } });
    assert.equal(protectedUser.coins, 750);
    assert.equal(protectedUser.streakProtection, 3);
    assert.equal(await db.transaction.count({ where: { type: "protection_purchase" } }), 1);
    });

    await test("competing protection and extension purchases cannot overspend shared coins", async () => {
    await reset(300);
    const competingPost = routes(simultaneousBalanceReads(db));
    const competing = await Promise.all([
      competingPost(protectionPath, { level: "silver" }),
      competingPost(extensionPath, { serverId: "server", boostId: "boost", additionalDuration: "1h", tosAccepted: true }),
    ]);
    assert.equal(competing.filter((result) => result.status === 200).length, 1);
    assert.equal(competing.find((result) => result.status !== 200)?.body.code, "INSUFFICIENT_COINS");
    const remaining = await db.user.findUniqueOrThrow({ where: { id: "buyer" } });
    const competingBoost = await db.boost.findUniqueOrThrow({ where: { id: "boost" } });
    assert.equal(remaining.coins, competing[0].status === 200 ? 50 : 150);
    assert.equal(remaining.streakProtection, competing[0].status === 200 ? 3 : 0);
    assert.equal(competingBoost.durationMs, competing[1].status === 200 ? 2 * HOUR : HOUR);
    assert.equal(await db.transaction.count(), 1);
    });

    await test("concurrent extensions debit only the affordable duration", async () => {
    await reset(200);
    const unaffordable = await Promise.all([extend(), extend()]);
    assert.equal(unaffordable.filter((result) => result.status === 200).length, 1);
    assert.equal(unaffordable.find((result) => result.status !== 200)?.body.code, "INSUFFICIENT_COINS");
    assert.equal((await db.user.findUniqueOrThrow({ where: { id: "buyer" } })).coins, 50);
    assert.equal((await db.boost.findUniqueOrThrow({ where: { id: "boost" } })).durationMs, 2 * HOUR);
    assert.equal(await db.transaction.count({ where: { type: "boost_extend" } }), 1);
    });

    await test("concurrent extensions accumulate expiry, duration, and price", async () => {
    await reset(1000);
    const extensions = await Promise.all([extend(), extend(), extend()]);
    assert.deepEqual(extensions.map((result) => result.status), [200, 200, 200]);
    const extended = await db.boost.findUniqueOrThrow({ where: { id: "boost" } });
    assert.equal(extended.expiresAt?.getTime(), expiresAt.getTime() + 3 * HOUR);
    assert.equal(extended.durationMs, 4 * HOUR);
    assert.equal(extended.price, 600);
    assert.equal((await db.user.findUniqueOrThrow({ where: { id: "buyer" } })).coins, 550);
    assert.equal(await db.transaction.count({ where: { type: "boost_extend" } }), 3);
    });

    await test("cancellation after the initial boost read rolls back the extension debit", async () => {
    await reset(1000);
    const originalTransaction = db.$transaction.bind(db);
    let cancelBeforeTransaction = true;
    const racedDb = new Proxy(db, {
      get(target, key, receiver) {
        if (key === "$transaction") {
          return async (operation: ((tx: Prisma.TransactionClient) => Promise<unknown>) | Prisma.PrismaPromise<unknown>[]) => {
            if (cancelBeforeTransaction) {
              cancelBeforeTransaction = false;
              await db.boost.update({ where: { id: "boost" }, data: { status: "cancelled" } });
            }
            return typeof operation === "function"
              ? originalTransaction(operation)
              : originalTransaction(operation);
          };
        }
        return Reflect.get(target, key, receiver);
      },
    });
    const cancelled = await routes(racedDb)(extensionPath, {
      serverId: "server", boostId: "boost", additionalDuration: "1h", tosAccepted: true,
    });
    assert.equal(cancelled.status, 400);
    assert.equal(cancelled.body.code, "BOOST_NOT_FOUND");
    assert.equal((await db.user.findUniqueOrThrow({ where: { id: "buyer" } })).coins, 1000);
    assert.equal((await db.boost.findUniqueOrThrow({ where: { id: "boost" } })).durationMs, HOUR);
    assert.equal(await db.transaction.count(), 0);
    });

    await test("extension ledger failure rolls back the debit and added duration", async () => {
      await reset(1000);
      await db.$executeRawUnsafe(`CREATE TRIGGER reject_extension_log BEFORE INSERT ON "Transaction" WHEN NEW.type = 'boost_extend' BEGIN SELECT RAISE(ABORT, 'forced log failure'); END`);
      const failed = await extend();
      assert.equal(failed.status, 400);
      assert.equal(failed.body.code, "INTERNAL_ERROR");
      const rolledBack = await db.boost.findUniqueOrThrow({ where: { id: "boost" } });
      assert.equal((await db.user.findUniqueOrThrow({ where: { id: "buyer" } })).coins, 1000);
      assert.equal(rolledBack.expiresAt?.getTime(), expiresAt.getTime());
      assert.equal(rolledBack.durationMs, HOUR);
      assert.equal(rolledBack.price, 150);
      assert.equal(await db.transaction.count(), 0);
    });

    await test("protection ledger failure rolls back the debit and protection grant", async () => {
    await reset(1000);
    await db.$executeRawUnsafe(`CREATE TRIGGER reject_protection_log BEFORE INSERT ON "Transaction" WHEN NEW.type = 'protection_purchase' BEGIN SELECT RAISE(ABORT, 'forced log failure'); END`);
    const failed = await protect();
    assert.equal(failed.status, 400);
    assert.equal(failed.body.code, "INTERNAL_ERROR");
    const rolledBack = await db.user.findUniqueOrThrow({ where: { id: "buyer" } });
    assert.equal(rolledBack.coins, 1000);
    assert.equal(rolledBack.streakProtection, 0);
    assert.equal(await db.transaction.count(), 0);
    });
  } finally {
    await db.$disconnect();
    await closeConfigWatchers();
    await rm(directory, { recursive: true, force: true });
  }
}

await main();
