import assert from "node:assert";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import express, { type NextFunction, type Request, type Response } from "express";
import session, { type SessionData } from "express-session";
import expressWs from "express-ws";
import WebSocket, { WebSocketServer } from "ws";
import axios from "axios";
import { destroySkyportAgents, setSkyportConfigOverride } from "../handlers/skyportRuntime.ts";
import * as serverCore from "../modules/server/core.ts";
import * as websocketModule from "../modules/server/websocket.ts";
import { invalidateWebSocketCredentials } from "../modules/server/websocketCredentials.ts";
import type { PrismaClient } from "../generated/sqlite-client/index.js";

const HEARTBEAT_MS = 30_000;
const EMAIL = "sub@example.test";
const SESSION = {
  userinfo: { id: "user-sub", username: "sub", email: EMAIL },
  skyport: { id: 2, username: "sub", email: EMAIL },
};

const listen = async (server: http.Server): Promise<number> => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
};

const waitUntil = async (condition: () => boolean, label: string): Promise<void> => {
  for (let i = 0; i < 300; i += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
};

test("Console relay ends when access is withdrawn", async (t) => {
  // Only the relay heartbeat uses setInterval here; real timeouts keep the network working.
  t.mock.timers.enable({ apis: ["setInterval"] });

  let permissions: string[] | null = null;
  let banned = false;
  let suspended = false;
  let panelDown = false;
  let subuserRequests = 0;
  let subuserDelayMs = 0;
  const executed: string[] = [];
  const sessionStore = new session.MemoryStore();

  const daemonServer = http.createServer();
  const daemonWss = new WebSocketServer({ server: daemonServer });
  daemonWss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const { event, args } = JSON.parse(raw.toString()) as { event: string; args: string[] };
      if (event !== "auth") executed.push([event, ...args].join(" "));
      ws.send(JSON.stringify({ event: event === "auth" ? "auth success" : "daemon message", args: [] }));
    });
  });
  const daemonPort = await listen(daemonServer);

  const panelServer = http.createServer(async (req, res) => {
    const { pathname } = new URL(req.url || "/", "http://panel.test");
    const json = (body: unknown): void => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (pathname === "/api/v1/application/servers") {
      json({ data: [], meta: { pagination: { total: 0, total_pages: 1 } } });
    } else if (pathname === "/api/v1/client/servers/42/users" && !panelDown) {
      subuserRequests += 1;
      await new Promise((resolve) => setTimeout(resolve, subuserDelayMs));
      json({ data: permissions ? [{ attributes: { id: 7, email: EMAIL, permissions } }] : [] });
    } else if (pathname === "/api/v1/client/servers/42/websocket") {
      json({
        attributes: {
          socket: `ws://127.0.0.1:${daemonPort}/ws`,
          token: "daemon-token",
          expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
        },
      });
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  const panelPort = await listen(panelServer);
  setSkyportConfigOverride({
    domain: `http://127.0.0.1:${panelPort}`,
    applicationKey: "app_key",
    clientKey: "client_key",
  });

  const db = {
    user: { findUnique: async () => ({ id: "user-sub", isBanned: banned }) },
    subuserServer: { findFirst: async () => null, deleteMany: async () => ({ count: 0 }) },
    serverSuspension: { findUnique: async () => (suspended ? { id: "s" } : null) },
  } as unknown as PrismaClient;

  const app = express();
  const wsInstance = expressWs(app);
  app.set("sessionStore", sessionStore);
  app.use((req: Request, _res: Response, next: NextFunction) => {
    // Relay sockets carry no cookie, like the native clients: only the ticket identifies them.
    if (req.headers["x-signed-in"]) Object.assign(req, { session: SESSION, sessionID: "sid-sub" });
    next();
  });
  await serverCore.load(app, db);
  await websocketModule.load(app, db);
  const listening = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => listening.once("listening", resolve));
  const appPort = (listening.address() as AddressInfo).port;

  /** What modules/server/users.ts does after a subuser is changed or removed. */
  const setPermissions = (next: string[] | null): void => {
    permissions = next;
    serverCore.invalidateServerAccessCache("42");
  };

  const reset = (): void => {
    banned = false;
    suspended = false;
    panelDown = false;
    subuserDelayMs = 0;
    executed.length = 0;
    sessionStore.set("sid-sub", SESSION as unknown as SessionData);
    setPermissions(["control.console", "control.start"]);
  };

  const open = (url: string, token: string) => {
    const ws = new WebSocket(url);
    const state = { ws, events: [] as string[], closeCode: 0 };
    ws.on("open", () => ws.send(JSON.stringify({ event: "auth", args: [token] })));
    ws.on("message", (raw) => state.events.push((JSON.parse(raw.toString()) as { event: string }).event));
    ws.on("close", (code) => (state.closeCode = code));
    ws.on("error", () => {});
    return state;
  };

  const getCredentials = async (): Promise<{ socket: string; token: string }> => {
    const res = await axios.get(`http://127.0.0.1:${appPort}/api/server/42/websocket`, {
      headers: { "x-signed-in": "1" },
    });
    return res.data.data as { socket: string; token: string };
  };

  const connect = async () => {
    const creds = await getCredentials();
    const client = open(creds.socket, creds.token);
    await waitUntil(() => client.events.includes("auth success"), "auth success");
    return { client };
  };

  const revocations: Array<{ name: string; code: number; revoke: () => void }> = [
    { name: "subuser removal", code: 4003, revoke: () => setPermissions(null) },
    { name: "loss of the console permission", code: 4003, revoke: () => setPermissions(["file.read"]) },
    { name: "account ban", code: 4003, revoke: () => (banned = true) },
    { name: "sign-out", code: 4001, revoke: () => sessionStore.destroy("sid-sub") },
    {
      name: "unverifiable permissions (panel down)",
      code: 4003,
      revoke: () => {
        panelDown = true;
        serverCore.invalidateServerAccessCache("42");
      },
    },
  ];

  try {
    for (const { name, code, revoke } of revocations) {
      await t.test(`${name} refuses the next command, a new socket and an idle socket`, async () => {
        reset();
        const active = await connect();
        const idle = await connect();
        const unused = await getCredentials();
        revoke();

        active.client.ws.send(JSON.stringify({ event: "send command", args: ["after"] }));
        await waitUntil(() => active.client.closeCode !== 0, "active socket closure");
        assert.strictEqual(active.client.closeCode, code);

        const late = open(unused.socket, unused.token);
        await waitUntil(() => late.closeCode !== 0, "earlier ticket refusal");
        assert.strictEqual(late.closeCode, code);

        assert.strictEqual(idle.client.closeCode, 0);
        t.mock.timers.tick(HEARTBEAT_MS);
        await waitUntil(() => idle.client.closeCode !== 0, "idle socket closure");
        assert.strictEqual(idle.client.closeCode, code);
        assert.deepStrictEqual(executed, []);
        await waitUntil(() => daemonWss.clients.size === 0, "daemon socket closure");
      });
    }

    await t.test("suspension closes an idle socket", async () => {
      reset();
      const { client } = await connect();
      suspended = true;
      t.mock.timers.tick(HEARTBEAT_MS);
      await waitUntil(() => client.closeCode !== 0, "closure");
      assert.strictEqual(client.closeCode, 4003);
    });

    await t.test("a permission change applies to the open socket", async () => {
      reset();
      const { client } = await connect();
      client.ws.send(JSON.stringify({ event: "set state", args: ["start"] }));
      await waitUntil(() => client.events.includes("daemon message"), "start");
      setPermissions(["control.console"]);
      client.ws.send(JSON.stringify({ event: "set state", args: ["start"] }));
      await waitUntil(() => client.events.includes("daemon error"), "refusal");
      assert.deepStrictEqual(executed, ["set state start"]);
      assert.strictEqual(client.closeCode, 0);
      client.ws.close();
    });

    await t.test("valid sockets stay open and share one cached panel lookup", async () => {
      reset();
      const { client: first } = await connect();
      const { client: second } = await connect();
      const before = subuserRequests;
      for (let i = 0; i < 5; i += 1) {
        t.mock.timers.tick(HEARTBEAT_MS);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.deepStrictEqual([first.closeCode, second.closeCode], [0, 0]);
      assert.strictEqual(subuserRequests, before);
      first.ws.close();
      second.ws.close();
    });

    await t.test("events sent while access is still being checked are not lost", async () => {
      reset();
      const creds = await getCredentials();
      serverCore.invalidateServerAccessCache("42");
      subuserDelayMs = 150;
      const client = open(creds.socket, creds.token);
      await waitUntil(() => client.events.includes("auth success"), "auth success");
      client.ws.close();
    });
  } finally {
    invalidateWebSocketCredentials("42");
    setSkyportConfigOverride(null);
    destroySkyportAgents();
    wsInstance.getWss().clients.forEach((client) => client.terminate());
    daemonWss.clients.forEach((client) => client.terminate());
    for (const server of [listening, daemonServer, panelServer]) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
});
