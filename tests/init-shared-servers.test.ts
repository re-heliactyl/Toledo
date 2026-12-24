import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import express, { type NextFunction, type Request, type Response } from "express";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaClient } from "../generated/sqlite-client/index.js";
import { closeConfigWatchers } from "../handlers/config.ts";
import type { SkyportClientServerAttributes, SkyportResourceEnvelope } from "../handlers/skyport.ts";
import { skyport } from "../handlers/skyportRuntime.ts";
import * as apiModule from "../modules/api.ts";
import * as usersModule from "../modules/server/users.ts";

interface PanelSession {
  id: number;
  email?: string;
  username?: string;
}

const VICTIM_EMAIL = "victim@example.test";
const VICTIM_PANEL_EMAIL = "discord_victim@users.example.test";
const MEMBER_EMAIL = "member@example.test";

async function createDatabase(file: string): Promise<void> {
  const schema = await readFile(new URL("../prisma/schema.prisma", import.meta.url), "utf8");
  const sqlite = new Database(file);
  try {
    for (const name of ["User", "UserRole", "Role", "SubuserServer", "heliactyl"]) {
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
      if (name === "SubuserServer") columns.push('UNIQUE ("userId", "serverId", "source")');
      sqlite.exec(`CREATE TABLE "${name}" (${columns.join(", ")})`);
    }
  } finally {
    sqlite.close();
  }
}

const directory = await mkdtemp(path.join(tmpdir(), "toledo-init-shared-"));
const file = path.join(directory, "init.db");
await createDatabase(file);
const db = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${file}` }) });

// Accounts have no skyportId, so /api/v5/init never contacts a panel for them
for (const [id, email, panelUsername] of [
  ["victim", VICTIM_EMAIL, VICTIM_PANEL_EMAIL],
  ["member", MEMBER_EMAIL, null],
  ["staff", "staff@example.test", null],
] as const) {
  await db.user.create({ data: { id, email, username: id, password: "unused", panelUsername } });
}

let current: { userId: string; panel: PanelSession } | undefined;
const app = express();
app.use((req: Request, _res: Response, next: NextFunction) => {
  assert.ok(current);
  const session = {
    userinfo: { id: current.userId, username: current.userId, email: `${current.userId}@example.test` },
    skyport: current.panel,
  };
  Object.assign(req, { session });
  next();
});
await apiModule.load(app, db);
await usersModule.load(app, db);
const server = app.listen(0, "127.0.0.1");
await new Promise<void>((resolve) => server.once("listening", () => resolve()));
const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

async function sharedServers(userId: string, panel: PanelSession): Promise<string[]> {
  current = { userId, panel };
  const response = await fetch(`${baseUrl}/api/v5/init`);
  const body = await response.json() as { subuserServers: Array<{ userId: string; serverId: string }> };
  assert.equal(response.status, 200);
  return body.subuserServers.map((row) => `${row.userId}:${row.serverId}`).sort();
}

async function invite(serverId: string, ...emails: string[]): Promise<void> {
  await usersModule.updateSubuserInfo(serverId, "owner", emails.map((email, index) => ({
    object: "server_subuser",
    attributes: { id: index + 1, email, permissions: [], created_at: null, updated_at: null },
  })));
}

const originalGetServer = skyport.client.servers.get;
try {
  skyport.client.servers.get = async (id) => ({
    object: "server",
    attributes: { name: `Server ${id}` },
  }) as SkyportResourceEnvelope<SkyportClientServerAttributes>;

  // Rows come from the real invite sync: one Discord-style panel e-mail, one regular e-mail
  await invite("101", VICTIM_PANEL_EMAIL, MEMBER_EMAIL);
  await invite("102", MEMBER_EMAIL);

  assert.deepEqual(await sharedServers("victim", { id: 1, email: VICTIM_PANEL_EMAIL }), ["victim:101"],
    "an invited Discord user sees their shared server");
  assert.deepEqual(await sharedServers("member", { id: 2, email: MEMBER_EMAIL }), ["member:101", "member:102"],
    "an invited user sees all their shared servers");
  assert.deepEqual(await sharedServers("member", { id: 2, email: "changed@example.test" }), ["member:101", "member:102"],
    "a changed panel e-mail does not hide shared servers");

  assert.deepEqual(await sharedServers("staff", { id: 3, email: VICTIM_EMAIL }), [],
    "a panel e-mail equal to another user's dashboard e-mail reveals nothing");
  assert.deepEqual(await sharedServers("staff", { id: 3, email: VICTIM_PANEL_EMAIL }), [],
    "a panel e-mail equal to another user's panelUsername reveals nothing");
  assert.deepEqual(await sharedServers("staff", { id: 3 }), [],
    "a panel session without e-mail or username reveals nothing");

  await invite("103", "staff@example.test");
  assert.deepEqual(await sharedServers("staff", { id: 3, email: VICTIM_EMAIL }), ["staff:103"],
    "the caller only gets their own row");

  console.log("Init shared server tests passed");
} finally {
  skyport.client.servers.get = originalGetServer;
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.$disconnect();
  await closeConfigWatchers();
  await rm(directory, { recursive: true, force: true });
}
