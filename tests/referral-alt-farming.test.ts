import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import express from "express";
import { PrismaClient } from "../generated/sqlite-client/index.js";
import { closeConfigWatchers } from "../handlers/config.ts";
import { getReferralConfig } from "../handlers/promoConfig.ts";
import * as referralsModule from "../modules/referrals.ts";

async function createTempDb() {
  const dir = await mkdtemp(path.join(tmpdir(), "referral-alt-farming-"));
  const db = new PrismaClient({
    adapter: new PrismaBetterSqlite3({ url: `file:${path.join(dir, "test.db")}` }),
  });

  const ddlStatements = [
    `CREATE TABLE "User" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "email" TEXT NOT NULL UNIQUE,
      "username" TEXT NOT NULL UNIQUE,
      "password" TEXT NOT NULL,
      "emailVerified" BOOLEAN NOT NULL DEFAULT 1,
      "skyportId" INTEGER UNIQUE,
      "discordId" TEXT UNIQUE,
      "panelUsername" TEXT,
      "discordAccessToken" TEXT,
      "discordRefreshToken" TEXT,
      "passkeysEnabled" BOOLEAN NOT NULL DEFAULT 0,
      "uiTheme" TEXT,
      "isBanned" BOOLEAN NOT NULL DEFAULT 0,
      "banReason" TEXT,
      "bannedAt" DATETIME,
      "bannedByUserId" TEXT,
      "bannedByUsername" TEXT,
      "coins" INTEGER NOT NULL DEFAULT 0,
      "creditUsd" REAL NOT NULL DEFAULT 0,
      "packageName" TEXT NOT NULL DEFAULT 'default',
      "sftpPassword" TEXT,
      "extraRam" INTEGER NOT NULL DEFAULT 0,
      "extraDisk" INTEGER NOT NULL DEFAULT 0,
      "extraCpu" INTEGER NOT NULL DEFAULT 0,
      "extraServers" INTEGER NOT NULL DEFAULT 0,
      "currentStreak" INTEGER NOT NULL DEFAULT 0,
      "longestStreak" INTEGER NOT NULL DEFAULT 0,
      "lastClaimDate" TEXT,
      "totalClaimed" INTEGER NOT NULL DEFAULT 0,
      "totalCoinsEarned" INTEGER NOT NULL DEFAULT 0,
      "streakProtection" INTEGER NOT NULL DEFAULT 0,
      "twoFactorEnabled" BOOLEAN NOT NULL DEFAULT 0,
      "twoFactorSecret" TEXT,
      "backupCodes" TEXT,
      "twoFactorAt" DATETIME,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE "Referral" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "code" TEXT NOT NULL UNIQUE,
      "userId" TEXT NOT NULL UNIQUE,
      "claimedById" TEXT UNIQUE,
      "claimedAt" DATETIME,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE "ReferralClaim" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "referralId" TEXT NOT NULL,
      "referrerId" TEXT NOT NULL,
      "claimedById" TEXT NOT NULL UNIQUE,
      "claimedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE "DiscordRewardClaim" (
      "identityHash" TEXT NOT NULL,
      "reward" TEXT NOT NULL,
      PRIMARY KEY ("identityHash", "reward")
    )`,
    `CREATE TABLE "Transaction" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "userId" TEXT NOT NULL,
      "type" TEXT NOT NULL,
      "amount" INTEGER NOT NULL,
      "description" TEXT NOT NULL,
      "details" TEXT,
      "externalId" TEXT UNIQUE,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
  ];
  for (const ddl of ddlStatements) {
    await db.$executeRawUnsafe(ddl);
  }

  return {
    db,
    cleanup: async () => {
      await db.$disconnect();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("password-only accounts cannot farm referral rewards, Discord-linked accounts still can claim", async () => {
  const { db, cleanup } = await createTempDb();
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const id = String(req.headers["x-test-user"]);
    Object.assign(req, { session: { userinfo: { id }, skyport: { id: 1 }, pterodactyl: { id: 1 } } });
    next();
  });
  await referralsModule.load(app, db);
  const server = app.listen(0, "127.0.0.1");

  try {
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const { port } = server.address() as AddressInfo;
    const claim = async (userId: string): Promise<{ error?: string; coinsAwarded?: number }> => {
      const response = await fetch(`http://127.0.0.1:${port}/claim`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-test-user": userId },
        body: JSON.stringify({ code: "FARM" }),
      });
      return (await response.json()) as { error?: string; coinsAwarded?: number };
    };
    const coinsOf = async (id: string): Promise<number> =>
      (await db.user.findUniqueOrThrow({ where: { id }, select: { coins: true } })).coins;

    await db.user.createMany({
      data: [
        { id: "owner", discordId: null },
        { id: "alt1", discordId: null },
        { id: "alt2", discordId: null },
        { id: "alt3", discordId: null },
        { id: "friend", discordId: "100000000000000001" },
      ].map((user) => ({
        ...user,
        username: user.id,
        email: `${user.id}@example.com`,
        password: "hash",
      })),
    });
    await db.referral.create({ data: { code: "FARM", userId: "owner" } });

    for (const alt of ["alt1", "alt2", "alt3"]) {
      const result = await claim(alt);
      assert.match(result.error ?? "", /Discord/, `${alt} must be refused`);
      assert.equal(await coinsOf(alt), 0);
    }
    assert.equal(await coinsOf("owner"), 0);
    assert.equal(await db.transaction.count(), 0);
    assert.equal(await db.referralClaim.count(), 0, "refused claims must not count toward the milestone");

    const { referrerCoins, claimerCoins } = getReferralConfig();
    const accepted = await claim("friend");
    assert.equal(accepted.error, undefined);
    assert.equal(accepted.coinsAwarded, claimerCoins);
    assert.equal(await coinsOf("friend"), claimerCoins);
    assert.equal(await coinsOf("owner"), referrerCoins);
    assert.equal(await db.referralClaim.count({ where: { referrerId: "owner" } }), 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await cleanup();
    closeConfigWatchers();
  }
});
