import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaClient } from "../generated/sqlite-client/index.js";
import createIpCheck, { parseAutoBanReason, type IpCheckDb } from "../handlers/ipCheck.ts";
import {
  AltResolutionError,
  inspectAltConflict,
  resolveAltConflict,
  resolveFlexibleUser,
} from "../handlers/altResolution.ts";

async function createTempDb() {
  const dir = await mkdtemp(path.join(tmpdir(), "alt-resolution-"));
  const dbPath = path.join(dir, "test.db");
  const adapter = new PrismaBetterSqlite3({ url: `file:${dbPath}` });
  const db = new PrismaClient({ adapter });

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
    `CREATE TABLE "IpHistory" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "ipAddress" TEXT NOT NULL,
      "discordId" TEXT NOT NULL,
      "userId" TEXT NOT NULL,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE UNIQUE INDEX "IpHistory_ipAddress_discordId_key" ON "IpHistory"("ipAddress", "discordId")`,
    `CREATE TABLE "Notification" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "userId" TEXT NOT NULL,
      "action" TEXT NOT NULL,
      "name" TEXT NOT NULL,
      "read" BOOLEAN NOT NULL DEFAULT 0,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE "AntiVpnAllowlist" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "ipAddress" TEXT NOT NULL UNIQUE,
      "reason" TEXT NOT NULL,
      "createdByUserId" TEXT,
      "createdByUsername" TEXT,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE "AntiVpnAllowlistUser" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "allowlistId" TEXT NOT NULL,
      "userId" TEXT NOT NULL,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE UNIQUE INDEX "AntiVpnAllowlistUser_allowlistId_userId_key" ON "AntiVpnAllowlistUser"("allowlistId", "userId")`,
    `CREATE TABLE "AntiVpnAllowlistAudit" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "allowlistId" TEXT,
      "action" TEXT NOT NULL,
      "actorUserId" TEXT,
      "actorUsername" TEXT,
      "actorIpAddress" TEXT,
      "oldValue" TEXT,
      "newValue" TEXT,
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

test("parseAutoBanReason extracts user IDs, Discord IDs, and IP", () => {
  const sample =
    "Suspicious login detected: this IP address is already associated with a different Discord account. Banned user ID: cmw9yyq4f041dh5c2vd5g0i9o | Banned Discord ID: 1565845102159724665 | Conflicting user ID: cmqwh72hi06jkyp6v3cenxlot | Conflicting Discord ID: 1519727623075401834 | IP: 2600:4040:7970:dd00:b4ed:2975:79f3:ec0f If you believe this is a mistake, open a support ticket or create a Discord ticket for an unban review.";
  const parsed = parseAutoBanReason(sample);
  assert.deepEqual(parsed, {
    bannedUserId: "cmw9yyq4f041dh5c2vd5g0i9o",
    bannedDiscordId: "1565845102159724665",
    conflictingUserId: "cmqwh72hi06jkyp6v3cenxlot",
    conflictingDiscordId: "1519727623075401834",
    ipAddress: "2600:4040:7970:dd00:b4ed:2975:79f3:ec0f",
  });

  assert.equal(parseAutoBanReason("Manual violation"), null);
  assert.equal(parseAutoBanReason(null), null);
});

test("inspectAltConflict and resolveAltConflict unban main, ban alt, and transfer IP cleanly", async () => {
  const { db, cleanup } = await createTempDb();
  try {
    const ipCheck = createIpCheck(db as unknown as IpCheckDb);

    // Account A (alt) logged in first on IPv6 /64 subnet; no skyportId
    await db.user.create({
      data: {
        id: "alt-user-1",
        username: "alt_account",
        email: "alt@example.test",
        password: "hash",
        discordId: "1519727623075401834",
        skyportId: null,
      },
    });
    const firstLogin = await ipCheck.checkAndRecordIp(
      "2600:4040:7970:dd00:a1f5:045a:70ff:e9d9",
      "1519727623075401834",
      "alt-user-1",
    );
    assert.equal(firstLogin.allowed, true);

    // Account B (main) logs in from rotated IPv6 in same /64 -> gets auto-banned
    await db.user.create({
      data: {
        id: "main-user-1",
        username: "main_account",
        email: "main@example.test",
        password: "hash",
        discordId: "1565845102159724665",
        skyportId: 1510,
      },
    });
    const mainAutoBan = await ipCheck.checkAndRecordIp(
      "2600:4040:7970:dd00:e988:3346:5237:b5ba",
      "1565845102159724665",
      "main-user-1",
    );
    assert.equal(mainAutoBan.allowed, false);

    // Resolving by Discord snowflake (> 32-bit int) works safely without Prisma INT overflow
    const resolvedMain = await resolveFlexibleUser(db, "1565845102159724665");
    assert.equal(resolvedMain?.id, "main-user-1");

    // Forward inspect from banned main discovers local-only alt
    const forwardInspect = await inspectAltConflict(db, "1565845102159724665");
    assert.equal(forwardInspect.primaryUser?.id, "main-user-1");
    assert.equal(forwardInspect.candidates.length, 1);
    assert.equal(forwardInspect.candidates[0].id, "alt-user-1");
    assert.ok(forwardInspect.sharedIps.includes("2600:4040:7970:dd00:e988:3346:5237:b5ba"));

    // Reverse inspect from unbanned alt discovers auto-banned main ("soit l'inverse")
    const reverseInspect = await inspectAltConflict(db, "alt_account");
    assert.equal(reverseInspect.primaryUser?.id, "alt-user-1");
    assert.equal(reverseInspect.candidates.length, 1);
    assert.equal(reverseInspect.candidates[0].id, "main-user-1");

    // IP inspect finds alt owning the /64 subnet
    const ipInspect = await inspectAltConflict(db, "2600:4040:7970:dd00:b4ed:2975:79f3:ec0f");
    assert.equal(ipInspect.primaryUser, null);
    assert.ok(ipInspect.candidates.some((c) => c.id === "alt-user-1"));
    assert.ok(ipInspect.candidates.some((c) => c.id === "main-user-1"));

    // Resolve: keep main unbanned, ban alt, transfer IP, allowlist IP
    const resolution = await resolveAltConflict(db, {
      keepIdentifier: "1565845102159724665",
      banIdentifier: "alt-user-1",
      clearIpHistory: true,
      allowlistIp: true,
      actor: { id: "staff-1", username: "staff_admin" },
      actorIp: "203.0.113.10",
    });

    assert.equal(resolution.keptUser.isBanned, false);
    assert.equal(resolution.keptUser.banReason, null);
    assert.equal(resolution.bannedUser.isBanned, true);
    assert.equal(resolution.clearedIpCount, 1);
    assert.equal(resolution.transferredIps.length, 1);
    assert.equal(resolution.allowlistedIp, "2600:4040:7970:dd00:e988:3346:5237:b5ba");

    // Kept main account can now log in again on another rotated IPv6 in same /64 without re-ban!
    const mainRelogin = await ipCheck.checkAndRecordIp(
      "2600:4040:7970:dd00:1111:2222:3333:4444",
      "1565845102159724665",
      "main-user-1",
    );
    assert.equal(mainRelogin.allowed, true);

    // A 3rd unrelated alt account on that same /64 subnet is still caught by anti-alt!
    await db.user.create({
      data: {
        id: "third-alt-1",
        username: "third_alt",
        email: "third@example.test",
        password: "hash",
        discordId: "999999999999999999",
      },
    });
    const thirdLogin = await ipCheck.checkAndRecordIp(
      "2600:4040:7970:dd00:aaaa:bbbb:cccc:dddd",
      "999999999999999999",
      "third-alt-1",
    );
    assert.equal(thirdLogin.allowed, false);

    // Guards: same account or banning self
    await assert.rejects(
      () =>
        resolveAltConflict(db, {
          keepIdentifier: "main-user-1",
          banIdentifier: "main-user-1",
          actor: { id: "staff-1", username: "staff_admin" },
        }),
      (err: unknown) => err instanceof AltResolutionError && err.status === 400,
    );
    await db.user.create({
      data: {
        id: "staff-1",
        username: "staff_admin",
        email: "staff@example.test",
        password: "hash",
      },
    });
    await assert.rejects(
      () =>
        resolveAltConflict(db, {
          keepIdentifier: "main-user-1",
          banIdentifier: "staff-1",
          actor: { id: "staff-1", username: "staff_admin" },
        }),
      (err: unknown) => err instanceof AltResolutionError && err.status === 400,
    );
  } finally {
    await cleanup();
  }
});
