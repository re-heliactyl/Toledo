import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import express from "express";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaClient } from "../generated/sqlite-client/index.js";

const API_KEY = "user-resolution-test-key";
const VICTIM_PANEL_ID = 12345;
const VICTIM_ID = "cm0victim0000000000000001";
const VICTIM_DISCORD_ID = "123456789012345678";
const UNLINKED_DISCORD_ID = "987654321098765432";

const rootDir = path.resolve(import.meta.dirname, "..");
const originalCwd = process.cwd();
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "toledo-user-resolution-"));

// Local stand-in for the panel, recording which panel accounts get suspended
const panelCalls: string[] = [];
const panel = http.createServer((req, res) => {
  panelCalls.push(`${req.method} ${req.url}`);
  res.setHeader("Content-Type", "application/json");
  res.end("{}");
});
await new Promise<void>((resolve) => panel.listen(0, "127.0.0.1", resolve));

function replaceOnce(source: string, pattern: RegExp, replacement: string): string {
  assert.match(source, pattern);
  return source.replace(pattern, replacement);
}

let config = fs.readFileSync(path.join(rootDir, "example_config.toml"), "utf8");
config = replaceOnce(
  config,
  /(\[api\.client\.api\][^\r\n]*\r?\n)\s*enabled = false[^\r\n]*\r?\n\s*code = "YOUR_API_KEY"/,
  `$1enabled = true\ncode = "${API_KEY}"`,
);
config = replaceOnce(
  config,
  /domain = "https:\/\/panel\.example\.com"/,
  `domain = "http://127.0.0.1:${(panel.address() as AddressInfo).port}"`,
);
config = replaceOnce(config, /application_key = ""/, 'application_key = "skp_a_test"');
config = replaceOnce(config, /(\[logging\]\r?\n)status = true/, "$1status = false");
fs.writeFileSync(path.join(tempDir, "config.toml"), config);
process.chdir(tempDir);

const { closeConfigWatchers } = await import("../handlers/config.ts");
const apiModule = await import("../modules/api.ts");

function createDatabase(file: string): void {
  const schema = fs.readFileSync(path.join(rootDir, "prisma", "schema.prisma"), "utf8");
  const sqlite = new Database(file);
  try {
    for (const name of ["User", "Transaction", "Notification", "IpHistory"]) {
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
          : defaultValue === "true" ? "1" : defaultValue === "false" ? "0" : defaultValue?.replaceAll('"', "'");
        columns.push(`"${fieldName}" ${sqlType}${optional ? "" : " NOT NULL"}${line.includes("@id") ? " PRIMARY KEY" : ""}${sqlDefault ? ` DEFAULT ${sqlDefault}` : ""}`);
      }
      sqlite.exec(`CREATE TABLE "${name}" (${columns.join(", ")})`);
    }
  } finally {
    sqlite.close();
  }
}

const dbFile = path.join(tempDir, "users.db");
createDatabase(dbFile);
const db = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: `file:${dbFile}` }) });

const app = express();
app.use(express.json());
await apiModule.load(app, db);
const server = app.listen(0, "127.0.0.1");
await new Promise<void>((resolve) => server.once("listening", () => resolve()));
const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

async function post(route: string, body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${baseUrl}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function expectUser(target: string | number, username: string | null, label: string): Promise<void> {
  const result = await post("/api/v5/user/info", { target });
  assert.equal(result.status, username === null ? 404 : 200, label);
  if (username !== null) assert.equal(result.body.username, username, label);
}

try {
  // Attackers come first so an unordered lookup cannot pass by row order
  const usernames = [String(VICTIM_PANEL_ID), VICTIM_ID, VICTIM_DISCORD_ID, UNLINKED_DISCORD_ID, "00012345", "777"];
  for (const [index, username] of usernames.entries()) {
    await db.user.create({
      data: { id: `other-${index}`, username, email: `other-${index}@example.test`, password: "unused", skyportId: 500 + index },
    });
  }
  await db.user.create({
    data: {
      id: VICTIM_ID,
      username: "victim",
      email: "victim@example.test",
      password: "unused",
      skyportId: VICTIM_PANEL_ID,
      discordId: VICTIM_DISCORD_ID,
    },
  });

  await expectUser(String(VICTIM_PANEL_ID), "victim", "panel ID as a string");
  await expectUser(VICTIM_PANEL_ID, "victim", "panel ID as a number");
  await expectUser(VICTIM_ID, "victim", "internal ID");
  await expectUser(VICTIM_DISCORD_ID, "victim", "Discord ID");
  await expectUser(`<@${VICTIM_DISCORD_ID}>`, "victim", "Discord mention");
  await expectUser(`<@!${VICTIM_DISCORD_ID}>`, "victim", "Discord nickname mention");
  await expectUser(`<@${UNLINKED_DISCORD_ID}>`, null, "a mention never matches a username");

  await expectUser("victim", "victim", "username");
  await expectUser("victim@example.test", "victim", "e-mail");
  await expectUser("777", "777", "numeric username that is nobody's ID");
  await expectUser("00012345", "00012345", "zero-padded username is not a panel ID");
  await expectUser("99999999999", null, "number beyond the panel ID range");

  const coins = await post("/api/v5/user/coins", {
    target: String(VICTIM_PANEL_ID), action: "add", amount: 50, moderator: "test",
  });
  assert.equal(coins.status, 200);
  const credited = await db.user.findMany({ where: { coins: { gt: 0 } }, select: { id: true, coins: true } });
  assert.deepEqual(credited, [{ id: VICTIM_ID, coins: 50 }], "only the panel ID's owner is credited");

  const ban = await post("/api/v5/user/ban", { target: VICTIM_PANEL_ID, reason: "test", moderator: "test" });
  assert.equal(ban.status, 200);
  const banned = await db.user.findMany({ where: { isBanned: true }, select: { id: true } });
  assert.deepEqual(banned, [{ id: VICTIM_ID }], "only the panel ID's owner is banned");
  assert.equal(panelCalls.length, 1);
  assert.match(panelCalls[0], new RegExp(`/users/${VICTIM_PANEL_ID}/suspend$`));

  console.log("API user resolution tests passed");
} finally {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  panel.closeAllConnections();
  await new Promise<void>((resolve) => panel.close(() => resolve()));
  await db.$disconnect();
  await closeConfigWatchers();
  process.chdir(originalCwd);
  fs.rmSync(tempDir, { recursive: true, force: true });
}
