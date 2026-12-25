import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import express from "express";
import { PrismaClient } from "../generated/sqlite-client/index.js";
import { closeConfigWatchers } from "../handlers/config.ts";

const ROOT_ID = 100;
const OTHER_ROOT_ID = 101;
const MOD_ID = 200;
const PLAIN_ID = 300;
const SECOND_PLAIN_ID = 301;
const MISSING_ID = 404;
const UNREADABLE_ID = 500;

const DDL = [
  `CREATE TABLE "User" (
    "id" TEXT NOT NULL PRIMARY KEY, "email" TEXT NOT NULL UNIQUE, "username" TEXT NOT NULL UNIQUE,
    "password" TEXT NOT NULL, "emailVerified" BOOLEAN NOT NULL DEFAULT 1, "skyportId" INTEGER UNIQUE, "discordId" TEXT UNIQUE, "panelUsername" TEXT,
    "discordAccessToken" TEXT, "discordRefreshToken" TEXT, "passkeysEnabled" BOOLEAN NOT NULL DEFAULT 0,
    "uiTheme" TEXT, "isBanned" BOOLEAN NOT NULL DEFAULT 0, "banReason" TEXT, "bannedAt" DATETIME,
    "bannedByUserId" TEXT, "bannedByUsername" TEXT, "coins" INTEGER NOT NULL DEFAULT 0,
    "creditUsd" REAL NOT NULL DEFAULT 0, "packageName" TEXT NOT NULL DEFAULT 'default', "sftpPassword" TEXT,
    "extraRam" INTEGER NOT NULL DEFAULT 0, "extraDisk" INTEGER NOT NULL DEFAULT 0,
    "extraCpu" INTEGER NOT NULL DEFAULT 0, "extraServers" INTEGER NOT NULL DEFAULT 0,
    "currentStreak" INTEGER NOT NULL DEFAULT 0, "longestStreak" INTEGER NOT NULL DEFAULT 0,
    "lastClaimDate" TEXT, "totalClaimed" INTEGER NOT NULL DEFAULT 0,
    "totalCoinsEarned" INTEGER NOT NULL DEFAULT 0, "streakProtection" INTEGER NOT NULL DEFAULT 0,
    "twoFactorEnabled" BOOLEAN NOT NULL DEFAULT 0, "twoFactorSecret" TEXT, "backupCodes" TEXT,
    "twoFactorAt" DATETIME, "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE "Role" (
    "id" TEXT NOT NULL PRIMARY KEY, "name" TEXT NOT NULL UNIQUE, "description" TEXT,
    "color" TEXT NOT NULL DEFAULT '#6366f1', "priority" INTEGER NOT NULL DEFAULT 0,
    "isSystem" BOOLEAN NOT NULL DEFAULT 0, "permissions" TEXT NOT NULL DEFAULT '[]',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" DATETIME NOT NULL
  )`,
  `CREATE TABLE "UserRole" (
    "id" TEXT NOT NULL PRIMARY KEY, "userId" TEXT NOT NULL, "roleId" TEXT NOT NULL,
    "assignedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE "IpHistory" (
    "id" TEXT NOT NULL PRIMARY KEY, "ipAddress" TEXT NOT NULL, "discordId" TEXT NOT NULL,
    "userId" TEXT NOT NULL, "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE "Notification" (
    "id" TEXT NOT NULL PRIMARY KEY, "userId" TEXT NOT NULL, "action" TEXT NOT NULL, "name" TEXT NOT NULL,
    "read" BOOLEAN NOT NULL DEFAULT 0, "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
];

async function listen(handler: http.RequestListener): Promise<{ server: http.Server; url: string }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

test("only root admins can ban or unban root admin accounts", async (t) => {
  const panelWrites: string[] = [];
  const panel = await listen((req, res) => {
    const id = Number(/\/users\/(\d+)/.exec(req.url ?? "")?.[1]);
    if (req.method !== "GET") panelWrites.push(`${req.method} ${req.url}`);
    res.setHeader("content-type", "application/json");
    if (id === MISSING_ID || id === UNREADABLE_ID) {
      res.statusCode = id;
      res.end(JSON.stringify({ message: "lookup failed" }));
      return;
    }
    const isAdmin = id === ROOT_ID || id === OTHER_ROOT_ID;
    res.end(JSON.stringify({ object: "user", attributes: { id, is_admin: isAdmin } }));
  });
  const { setSkyportConfigOverride } = await import("../handlers/skyport.ts");
  setSkyportConfigOverride({
    domain: panel.url,
    applicationKey: "test-application-key",
    clientKey: "test-client-key",
    maxRetries: 0,
  });

  const dir = await mkdtemp(path.join(tmpdir(), "ban-root-target-"));
  const db = new PrismaClient({
    adapter: new PrismaBetterSqlite3({ url: `file:${path.join(dir, "test.db")}` }),
  });
  for (const ddl of DDL) await db.$executeRawUnsafe(ddl);

  const users: Array<[string, number]> = [
    ["root", ROOT_ID],
    ["other-root", OTHER_ROOT_ID],
    ["mod", MOD_ID],
    ["plain", PLAIN_ID],
    ["second-plain", SECOND_PLAIN_ID],
    ["missing", MISSING_ID],
    ["unreadable", UNREADABLE_ID],
  ];
  for (const [id, skyportId] of users) {
    await db.user.create({
      data: { id, username: id, email: `${id}@example.test`, password: "hash", skyportId },
    });
  }
  await db.role.create({
    data: { id: "moderator", name: "Moderator", permissions: JSON.stringify(["admin.users.ban"]) },
  });
  await db.userRole.create({ data: { userId: "mod", roleId: "moderator" } });

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const id = String(req.headers["x-test-user"]);
    const skyportId = users.find(([userId]) => userId === id)?.[1];
    (req as unknown as { session: Record<string, unknown> }).session = {
      userinfo: { id, username: id },
      skyport: { id: skyportId },
    };
    next();
  });
  const admin = await import("../modules/admin.ts");
  await admin.load(app, db);
  const toledo = await listen(app);

  const call = async (actor: string, method: string, route: string, body?: unknown) => {
    const res = await fetch(`${toledo.url}${route}`, {
      method,
      headers: { "content-type": "application/json", "x-test-user": actor },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as { error?: string } };
  };
  const ban = (actor: string, target: string | number) =>
    call(actor, "POST", `/api/users/${target}/ban`, { reason: "locked out" });
  const unban = (actor: string, target: string | number) =>
    call(actor, "DELETE", `/api/users/${target}/ban`);
  const resolveAlt = (actor: string, keepIdentifier: string, banIdentifier: string) =>
    call(actor, "POST", "/api/users/alt-conflict/resolve", { keepIdentifier, banIdentifier });
  const isBanned = async (id: string) =>
    (await db.user.findUniqueOrThrow({ where: { id } })).isBanned;
  const setBanned = (id: string, banned: boolean) =>
    db.user.update({ where: { id }, data: { isBanned: banned } });

  t.after(async () => {
    await closeConfigWatchers();
    setSkyportConfigOverride(null);
    for (const { server } of [toledo, panel]) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    await db.$disconnect();
    await rm(dir, { recursive: true, force: true });
  });
  t.beforeEach(async () => {
    panelWrites.length = 0;
    await db.user.updateMany({ data: { isBanned: false } });
    await db.notification.deleteMany();
  });

  await t.test("a moderator cannot ban a root admin by panel or local id", async () => {
    for (const target of [ROOT_ID, "root"]) {
      const res = await ban("mod", target);
      assert.equal(res.status, 403);
      assert.match(res.body.error ?? "", /root admin/);
    }
    assert.equal(await isBanned("root"), false);
    assert.deepEqual(panelWrites, []);
  });

  await t.test("a moderator cannot lift a ban on a root admin", async () => {
    await setBanned("root", true);
    assert.equal((await unban("mod", "root")).status, 403);
    assert.equal(await isBanned("root"), true);
    assert.deepEqual(panelWrites, []);
  });

  await t.test("alt resolution cannot ban a root admin", async () => {
    assert.equal((await resolveAlt("mod", "plain", "root")).status, 403);
    assert.equal(await isBanned("root"), false);
    assert.equal(await db.notification.count(), 0);
    assert.deepEqual(panelWrites, []);
  });

  await t.test("alt resolution cannot unban a root admin", async () => {
    await setBanned("root", true);
    assert.equal((await resolveAlt("mod", "root", "plain")).status, 403);
    assert.equal(await isBanned("root"), true);
    assert.equal(await isBanned("plain"), false);
    assert.deepEqual(panelWrites, []);
  });

  await t.test("the target is refused when its panel status cannot be verified", async () => {
    assert.equal((await ban("mod", "unreadable")).status, 403);
    assert.equal((await resolveAlt("mod", "plain", "unreadable")).status, 403);
    assert.equal(await isBanned("unreadable"), false);
    await setBanned("unreadable", true);
    assert.equal((await unban("mod", "unreadable")).status, 403);
    assert.equal(await isBanned("unreadable"), true);
  });

  await t.test("a moderator can still act on ordinary accounts", async () => {
    assert.equal((await ban("mod", "plain")).status, 200);
    assert.equal(await isBanned("plain"), true);
    assert.equal((await unban("mod", "plain")).status, 200);
    assert.equal(await isBanned("plain"), false);
    assert.equal((await resolveAlt("mod", "plain", "second-plain")).status, 200);
    assert.equal(await isBanned("second-plain"), true);
    // The panel account is gone (404), so it cannot be a root admin.
    assert.equal((await ban("mod", "missing")).status, 200);
    assert.equal(await isBanned("missing"), true);
  });

  await t.test("a root admin can ban, unban and alt-resolve another root admin", async () => {
    assert.equal((await ban("root", "other-root")).status, 200);
    assert.equal(await isBanned("other-root"), true);
    assert.equal((await unban("root", "other-root")).status, 200);
    assert.equal(await isBanned("other-root"), false);
    assert.equal((await resolveAlt("root", "plain", "other-root")).status, 200);
    assert.equal(await isBanned("other-root"), true);
  });
});
