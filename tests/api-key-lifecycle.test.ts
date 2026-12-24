import assert from "node:assert/strict";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import type { PrismaClient } from "../generated/sqlite-client/index.js";

const FIRST_KEY = "first-key-for-tests";
const SECOND_KEY = "second-key-for-tests";

// Run from a temp directory so the real config loader and watcher use a throwaway config.toml
const exampleConfig = fs.readFileSync(path.resolve(import.meta.dirname, "..", "example_config.toml"), "utf8");
const originalCwd = process.cwd();
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "toledo-api-key-"));

function writeConfig(enabledLine: string, code: string): void {
  const section = /(\[api\.client\.api\][^\r\n]*\r?\n)\s*enabled = false[^\r\n]*\r?\n\s*code = "YOUR_API_KEY"/;
  assert.match(exampleConfig, section, "example_config.toml must ship with the API disabled");
  fs.writeFileSync(
    path.join(tempDir, "config.toml"),
    exampleConfig.replace(section, (_match, header: string) => `${header}${enabledLine}\ncode = "${code}"`),
  );
}

writeConfig("enabled = false", FIRST_KEY);
process.chdir(tempDir);

const { loadConfig, closeConfigWatchers } = await import("../handlers/config.ts");
const apiModule = await import("../modules/api.ts");
const discountsModule = await import("../modules/discounts.ts");
const settings = loadConfig("./config.toml");

async function reconfigure(enabledLine: string, code: string): Promise<void> {
  writeConfig(enabledLine, code);
  const expectedEnabled = enabledLine ? enabledLine.split(" = ")[1] : undefined;
  const deadline = Date.now() + 10_000;
  for (;;) {
    const live = settings.api?.client?.api as { enabled?: unknown; code?: unknown } | undefined;
    const liveEnabled = live?.enabled === undefined ? undefined : JSON.stringify(live.enabled);
    if (live?.code === code && liveEnabled === expectedEnabled) return;
    assert.ok(Date.now() < deadline, "config watcher did not apply the change");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const db = {
  user: {
    count: async () => 0,
    aggregate: async () => ({ _sum: { coins: 0 } }),
  },
  discount: { findMany: async () => [] },
  discountRedemption: { groupBy: async () => [] },
} as unknown as PrismaClient;

const app = express();
app.use(express.json());
await apiModule.load(app, db);
await discountsModule.load(app, db);
const server = app.listen(0, "127.0.0.1");
await new Promise<void>((resolve) => server.once("listening", () => resolve()));
const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

// One route from each module that accepts the API key
const ROUTES = ["/api/v5/stats", "/api/v5/discounts/list"];

async function expectStatus(authorization: string | null, expected: number, label: string): Promise<void> {
  for (const route of ROUTES) {
    const response = await fetch(`${baseUrl}${route}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(authorization === null ? {} : { Authorization: authorization }),
      },
      body: "{}",
    });
    await response.text();
    assert.equal(response.status, expected, `${label} (${route})`);
  }
}

try {
  await expectStatus(`Bearer ${FIRST_KEY}`, 403, "disabled API refuses the configured key");

  await reconfigure("enabled = true", FIRST_KEY);
  await expectStatus(`Bearer ${FIRST_KEY}`, 200, "enabled API accepts the configured key without a restart");
  await expectStatus(null, 401, "missing key");
  await expectStatus("Bearer wrong-key", 403, "wrong key");

  await reconfigure("enabled = true", SECOND_KEY);
  await expectStatus(`Bearer ${FIRST_KEY}`, 403, "rotation revokes the old key without a restart");
  await expectStatus(`Bearer ${SECOND_KEY}`, 200, "rotation activates the new key without a restart");

  await reconfigure("enabled = false", SECOND_KEY);
  await expectStatus(`Bearer ${SECOND_KEY}`, 403, "disabling revokes the key without a restart");

  await reconfigure("", SECOND_KEY);
  await expectStatus(`Bearer ${SECOND_KEY}`, 403, "a missing enabled flag counts as disabled");

  await reconfigure('enabled = "true"', SECOND_KEY);
  await expectStatus(`Bearer ${SECOND_KEY}`, 403, "a non-boolean enabled flag counts as disabled");

  await reconfigure("enabled = true", "YOUR_API_KEY");
  await expectStatus("Bearer YOUR_API_KEY", 403, "the placeholder key is never accepted");

  await reconfigure("enabled = true", "");
  await expectStatus("Bearer ", 401, "an empty bearer token is a missing key");
  await expectStatus("Bearer YOUR_API_KEY", 403, "an unset key accepts nothing");

  console.log("API key lifecycle tests passed");
} finally {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await closeConfigWatchers();
  process.chdir(originalCwd);
  fs.rmSync(tempDir, { recursive: true, force: true });
}
