import assert from "node:assert";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import axios from "axios";
import { setSkyportConfigOverride, destroySkyportAgents } from "../handlers/skyportRuntime.ts";
import * as serverCore from "../modules/server/core.ts";
import * as logsModule from "../modules/server/logs.ts";
import * as variablesModule from "../modules/server/variables.ts";

interface LogRow {
  id: string;
  serverId: string;
  userId: string | null;
  username: string | null;
  action: string;
  details: string | null;
  createdAt: Date;
}

interface LogEntry {
  action: string;
  details: unknown;
  username: string | null;
}

const OLD_SECRET = "legacy-rcon-secret";
const NEW_SECRET = "fresh-rcon-secret";
const COMMAND = "login console-only-token";

// Session user id -> panel identity. Everyone except the owner and the outsider is a subuser.
const USERS: Record<string, { skyportId: number; permissions?: string[] }> = {
  owner: { skyportId: 1 },
  outsider: { skyportId: 2 },
  backup: { skyportId: 3, permissions: ["backup.read"] },
  settings: { skyportId: 4, permissions: ["startup.read"] },
  console: { skyportId: 5, permissions: ["websocket.connect"] },
  members: { skyportId: 6, permissions: ["user.read"] },
};

async function listen(handler: http.RequestListener): Promise<{ server: http.Server; url: string }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function runTests(): Promise<void> {
  console.log("=== Testing Activity Log Exposure ===");

  const serverAttributes = {
    id: 42,
    name: "Test",
    status: "running",
    user_id: 1,
    node_id: 1,
    cargo_id: 5,
    allocation_id: 1,
    variables: { RCON_PASSWORD: "initial" } as Record<string, string>,
  };
  const meta = { pagination: { mode: "cursor", next_cursor: null, has_more_pages: false } };

  const skyport = await listen((req, res) => {
    const url = new URL(req.url ?? "/", "http://skyport.test");
    const json = (status: number, body: unknown): void => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    let raw = "";
    req.on("data", (chunk: Buffer) => (raw += chunk.toString()));
    req.on("end", () => {
      const envelope = { object: "server", attributes: serverAttributes };
      switch (`${req.method} ${url.pathname}`) {
        case "GET /api/v1/application/servers":
          return json(200, { object: "list", data: url.searchParams.get("user_id") === "1" ? [envelope] : [], meta });
        case "GET /api/v1/application/servers/42":
          return json(200, envelope);
        case "PATCH /api/v1/application/servers/42/startup":
          serverAttributes.variables = (JSON.parse(raw) as { variables: Record<string, string> }).variables;
          return json(200, envelope);
        case "GET /api/v1/application/cargo/5":
          return json(200, {
            object: "cargo",
            attributes: {
              id: 5,
              name: "Paper",
              variables: [{ name: "RCON", env_variable: "RCON_PASSWORD", default_value: "", user_viewable: true, user_editable: true, rules: "" }],
            },
          });
        case "GET /api/v1/client/servers/42/users":
          return json(200, {
            object: "list",
            data: Object.entries(USERS)
              .filter(([, user]) => user.permissions)
              .map(([name, user]) => ({
                object: "server_subuser",
                attributes: { id: user.skyportId, email: `${name}@example.com`, permissions: user.permissions },
              })),
            meta,
          });
        default:
          return json(404, { message: "Not mocked" });
      }
    });
  });
  setSkyportConfigOverride({
    domain: skyport.url,
    applicationKey: "skp_a_test",
    clientKey: "skp_c_test",
    timeoutMs: 5000,
    maxRetries: 0,
  });

  const rows: LogRow[] = [];
  const addRow = (action: string, details: string | null): void => {
    rows.push({ id: String(rows.length), serverId: "42", userId: "owner", username: "owner", action, details, createdAt: new Date() });
  };
  addRow("settings.variable", JSON.stringify({ key: "RCON_PASSWORD", value: OLD_SECRET }));
  addRow("settings.variable", `RCON_PASSWORD=${OLD_SECRET}`);
  addRow("settings.startup_command", JSON.stringify({ startup_command_override: "java -Dtoken=abc" }));
  addRow("server.command", JSON.stringify({ command: COMMAND }));
  addRow("user.create", JSON.stringify({ email: "friend@example.com" }));
  addRow("backup.create", JSON.stringify({ name: "nightly" }));
  addRow("future.action", JSON.stringify({ anything: "unclassified" }));
  const seededRows = rows.length;
  const seededSnapshot = JSON.stringify(rows);

  const mockDb = {
    activityLog: {
      create: async ({ data }: { data: { action: string; details: string | null } }) => addRow(data.action, data.details),
      count: async () => rows.length,
      findMany: async () => rows,
    },
    user: { findUnique: async () => ({ emailVerified: true }) },
    subuserServer: { findFirst: async () => null, deleteMany: async () => ({ count: 0 }) },
    serverSuspension: { findUnique: async () => null, findFirst: async () => null, findMany: async () => [] },
  };

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const name = String(req.headers["x-test-user"]);
    const identity = { id: USERS[name]?.skyportId, username: name, email: `${name}@example.com` };
    (req as unknown as { session: unknown }).session = { userinfo: { ...identity, id: name }, skyport: identity };
    next();
  });
  const db = mockDb as unknown as Parameters<typeof logsModule.load>[1];
  await serverCore.load(app, db);
  await logsModule.load(app, db);
  await variablesModule.load(app, db);
  const toledo = await listen(app);

  const as = (user: string) =>
    axios.create({ baseURL: toledo.url, headers: { "x-test-user": user }, validateStatus: () => true });
  const readLogs = async (user: string): Promise<LogEntry[]> => {
    const res = await as(user).get<{ data: LogEntry[] }>("/api/server/42/logs");
    assert.strictEqual(res.status, 200, `${user} should be able to list the activity log`);
    assert.strictEqual(res.data.data.length, rows.length, "Entries must not disappear from pagination");
    return res.data.data;
  };
  const visibleActions = (logs: LogEntry[]): string[] =>
    logs.filter((log) => log.details !== null).map((log) => log.action);

  try {
    console.log("Test 1: updating a variable does not record its value");
    const updated = await as("owner").put("/api/server/42/variables", { key: "RCON_PASSWORD", value: NEW_SECRET });
    assert.strictEqual(updated.status, 200);
    assert.strictEqual(serverAttributes.variables.RCON_PASSWORD, NEW_SECRET, "The update must reach the panel");
    assert.strictEqual(rows.length, seededRows + 1);
    assert.deepStrictEqual(JSON.parse(rows[seededRows]?.details ?? "null"), { key: "RCON_PASSWORD" });

    console.log("Test 2: a backup.read subuser only sees backup details");
    assert.strictEqual((await as("backup").get("/api/server/42/variables")).status, 403);
    const backupLogs = await readLogs("backup");
    assert.deepStrictEqual(visibleActions(backupLogs), ["backup.create"]);
    assert.strictEqual(backupLogs[0]?.username, "owner");

    console.log("Test 3: each permission, including its alias, unlocks its own details");
    const settingsLogs = await readLogs("settings");
    assert.deepStrictEqual(visibleActions(settingsLogs), ["settings.variable", "settings.startup_command", "settings.variable"]);
    const consoleLogs = await readLogs("console");
    assert.deepStrictEqual(visibleActions(consoleLogs), ["server.command"]);
    assert.deepStrictEqual(visibleActions(await readLogs("members")), ["user.create"]);

    console.log("Test 4: the owner sees every detail except stored variable values");
    const ownerLogs = await readLogs("owner");
    assert.deepStrictEqual(ownerLogs[0]?.details, { key: "RCON_PASSWORD" });
    assert.strictEqual(ownerLogs[1]?.details, null, "Unparseable variable details must be withheld");
    assert.deepStrictEqual(ownerLogs[3]?.details, { command: COMMAND });
    assert.deepStrictEqual(ownerLogs[6]?.details, { anything: "unclassified" });
    for (const logs of [ownerLogs, settingsLogs]) {
      assert.ok(!JSON.stringify(logs).includes(OLD_SECRET), "Legacy values must be redacted on read");
    }

    console.log("Test 5: outsiders are rejected and stored rows are left untouched");
    assert.strictEqual((await as("outsider").get("/api/server/42/logs")).status, 403);
    assert.strictEqual(JSON.stringify(rows.slice(0, seededRows)), seededSnapshot);
  } finally {
    toledo.server.close();
    skyport.server.close();
    toledo.server.closeAllConnections();
    skyport.server.closeAllConnections();
    destroySkyportAgents();
    setSkyportConfigOverride(null);
  }

  console.log("=== Activity log exposure tests passed! ===");
}

runTests()
  .then(() => process.exit(0))
  .catch((err: unknown) => {
    console.error("Test failure:", err);
    process.exit(1);
  });
