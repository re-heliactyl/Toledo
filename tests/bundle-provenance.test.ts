import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import type Stripe from "stripe";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaClient } from "../generated/sqlite-client/index.js";
import { closeConfigWatchers } from "../handlers/config.ts";
import { BundleManager } from "../modules/bundles.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

async function createTempDb() {
  const dir = await mkdtemp(path.join(tmpdir(), "bundle-provenance-"));
  const dbPath = path.join(dir, "test.db");
  const sqlite = new Database(dbPath);
  sqlite.exec(`
    CREATE TABLE "User" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "username" TEXT NOT NULL,
      "email" TEXT NOT NULL,
      "password" TEXT NOT NULL,
      "emailVerified" BOOLEAN NOT NULL DEFAULT 1,
      "coins" INTEGER NOT NULL DEFAULT 0,
      "discordId" TEXT
    );
    CREATE TABLE "UserPack" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "userId" TEXT NOT NULL,
      "type" TEXT NOT NULL,
      "status" TEXT NOT NULL DEFAULT 'active',
      "stripeSubscriptionId" TEXT,
      "stripeCustomerId" TEXT,
      "startedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "expiresAt" DATETIME NOT NULL,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE UNIQUE INDEX "UserPack_stripeSubscriptionId_key" ON "UserPack"("stripeSubscriptionId");
    CREATE TABLE "Transaction" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "userId" TEXT NOT NULL,
      "type" TEXT NOT NULL,
      "amount" INTEGER NOT NULL,
      "description" TEXT NOT NULL,
      "details" TEXT,
      "externalId" TEXT,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE UNIQUE INDEX "Transaction_externalId_key" ON "Transaction"("externalId");
  `);
  sqlite.close();

  const adapter = new PrismaBetterSqlite3({ url: `file:${dbPath}` });
  const db = new PrismaClient({ adapter });
  return {
    db,
    async cleanup() {
      await db.$disconnect();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("God Pack renewal and cancellation do not shorten or cancel Advent gifts", async () => {
  const { db, cleanup } = await createTempDb();
  try {
    const mgr = new BundleManager(db);
    mgr.downgradeUserServerResources = async () => {};
    mgr.removeDiscordRole = async () => {};
    mgr.assignDiscordRole = async () => {};

    const now = Date.now();
    // 1. Activate God Pack Stripe subscription
    await mgr.activatePack("user-1", "god_pack", "sub_god_1", "cus_god_1");

    // 2. Grant Advent upgraded_pack + auto_renew gifts (expires in 45 days, no Stripe ids)
    const adventExp = new Date(now + 45 * DAY_MS);
    await db.userPack.createMany({
      data: [
        {
          userId: "user-1",
          type: "upgraded_pack",
          status: "active",
          expiresAt: adventExp,
          stripeSubscriptionId: null,
          stripeCustomerId: null,
        },
        {
          userId: "user-1",
          type: "auto_renew",
          status: "active",
          expiresAt: adventExp,
          stripeSubscriptionId: null,
          stripeCustomerId: null,
        },
      ],
    });

    // 3. Renew God Pack subscription to +20 days via Stripe invoice webhook
    const renewalEndSec = Math.floor((now + 20 * DAY_MS) / 1000);
    await mgr.handleWebhookEvent({
      type: "invoice.payment_succeeded",
      data: {
        object: {
          id: "in_1",
          amount_paid: 999,
          currency: "eur",
          billing_reason: "subscription_cycle",
          parent: { subscription_details: { subscription: "sub_god_1" } },
          lines: { data: [{ period: { end: renewalEndSec } }] },
        },
      },
    } as unknown as Stripe.Event);

    const adventPacksAfterRenewal = await db.userPack.findMany({
      where: { userId: "user-1", stripeSubscriptionId: null, stripeCustomerId: null },
    });
    assert.equal(adventPacksAfterRenewal.length, 2);
    for (const pack of adventPacksAfterRenewal) {
      assert.equal(pack.status, "active");
      assert.equal(pack.expiresAt.getTime(), adventExp.getTime(), "Advent expiry must not be shortened by God Pack renewal");
    }

    // 4. Cancel God Pack subscription
    let downgraded = false;
    mgr.downgradeUserServerResources = async () => {
      downgraded = true;
    };
    await mgr.cancelSubscriptionPacks("sub_god_1", "user-1", true, true);

    assert.equal(downgraded, false, "Must not downgrade server resources while Advent upgraded_pack is active");

    const adventPacksAfterCancel = await db.userPack.findMany({
      where: { userId: "user-1", stripeSubscriptionId: null, stripeCustomerId: null },
    });
    assert.equal(adventPacksAfterCancel.length, 2);
    for (const pack of adventPacksAfterCancel) {
      assert.equal(pack.status, "active", "Advent gift must stay active when God Pack is cancelled");
    }

    const subPacksAfterCancel = await db.userPack.findMany({
      where: {
        userId: "user-1",
        stripeSubscriptionId: { in: ["sub_god_1", "sub_god_1:auto_renew", "sub_god_1:upgraded_pack"] },
      },
    });
    assert.equal(subPacksAfterCancel.length, 3);
    for (const pack of subPacksAfterCancel) {
      assert.equal(pack.status, "cancelled");
    }
  } finally {
    await cleanup();
  }
});

test.after(async () => {
  await closeConfigWatchers();
});
