import assert from "node:assert";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import test from "node:test";
import express, { type NextFunction, type Request, type Response } from "express";
import expressWs from "express-ws";
import session, { type SessionData } from "express-session";
import WebSocket, { WebSocketServer } from "ws";
import axios from "axios";
import { destroySkyportAgents, setSkyportConfigOverride } from "../handlers/skyportRuntime.ts";
import * as serverCore from "../modules/server/core.ts";
import * as websocketModule from "../modules/server/websocket.ts";
import { invalidateWebSocketCredentials } from "../modules/server/websocketCredentials.ts";
import type { PrismaClient } from "../generated/sqlite-client/index.js";

interface WsEvent {
  event: string;
  args: string[];
}

interface RelayCredentials {
  socket: string;
  token: string;
  expires_at: string | null;
}

const DAEMON_TOKEN_PREFIX = "operator-daemon-token-";
const USERS: Record<string, { id: string; skyportId: number; permissions?: string[] }> = {
  owner: { id: "user-owner", skyportId: 1 },
  console: { id: "user-console", skyportId: 2, permissions: ["control.console"] },
  starter: { id: "user-starter", skyportId: 3, permissions: ["control.console", "control.start"] },
};

const listen = async (server: http.Server): Promise<number> => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
};

/** Relay client that records every event and can wait for the next one of a kind. */
class RelayClient {
  readonly events: WsEvent[] = [];
  readonly ws: WebSocket;

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.on("message", (raw) => this.events.push(JSON.parse(raw.toString()) as WsEvent));
    this.ws.on("error", () => {});
  }

  send(event: string, ...args: string[]): void {
    this.ws.send(JSON.stringify({ event, args }));
  }

  async waitFor(event: string, count = 1): Promise<WsEvent> {
    for (let i = 0; i < 300; i += 1) {
      const hits = this.events.filter((entry) => entry.event === event);
      if (hits.length >= count) return hits[count - 1];
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Timed out waiting for "${event}" #${count}: ${JSON.stringify(this.events)}`);
  }

  /** Sends an event and returns the relay or daemon answer to it. */
  async ask(event: string, ...args: string[]): Promise<WsEvent> {
    const isAnswer = (entry: WsEvent): boolean =>
      entry.event === "daemon error" || entry.event === "daemon message";
    const before = this.events.filter(isAnswer).length;
    this.send(event, ...args);
    for (let i = 0; i < 300; i += 1) {
      const answers = this.events.filter(isAnswer);
      if (answers.length > before) return answers[before];
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`No answer to "${event} ${args.join(" ")}"`);
  }
}

test("Console relay enforces power permissions and keeps the daemon token private", async (t) => {
  const executed: string[] = [];
  const daemonAuths: string[] = [];
  const daemonSockets = new Set<WebSocket>();
  let issuedTokens = 0;
  let suspended = false;

  // Fake skyportd: like the real one, it trusts whatever the operator token allows ("*").
  const daemonServer = http.createServer();
  const daemonWss = new WebSocketServer({ server: daemonServer });
  daemonWss.on("connection", (ws) => {
    let authenticated = false;
    const reply = (event: string, args: string[] = []): void =>
      ws.send(JSON.stringify({ event, args }));
    daemonSockets.add(ws);
    ws.on("message", (raw) => {
      const { event, args } = JSON.parse(raw.toString()) as WsEvent;
      if (event === "auth") {
        daemonAuths.push(args[0]);
        authenticated = args[0].startsWith(DAEMON_TOKEN_PREFIX);
        reply(authenticated ? "auth success" : "jwt error", authenticated ? [] : ["bad token"]);
      } else if (!authenticated) {
        reply("jwt error", ["unauthenticated"]);
      } else {
        executed.push([event, ...args].join(" "));
        reply("daemon message", ["ok"]);
      }
    });
  });
  const daemonPort = await listen(daemonServer);

  const panelServer = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://panel.test");
    const json = (body: unknown): void => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/api/v1/application/servers") {
      const base = { id: 42, name: "Shared", user_id: 1, node_id: 1, cargo_id: 1, status: "running" };
      const owned = url.searchParams.get("user_id") === "1" ? [{ attributes: base }] : [];
      json({ data: owned, meta: { pagination: { total: owned.length, total_pages: 1 } } });
    } else if (url.pathname === "/api/v1/client/servers/42/users") {
      json({
        data: Object.entries(USERS)
          .filter(([, user]) => user.permissions)
          .map(([name, user]) => ({
            attributes: {
              id: user.skyportId,
              email: `${name}@example.test`,
              permissions: user.permissions,
              user: { id: user.skyportId, email: `${name}@example.test`, name },
            },
          })),
      });
    } else if (url.pathname === "/api/v1/client/servers/42/websocket") {
      issuedTokens += 1;
      json({
        attributes: {
          socket: `ws://127.0.0.1:${daemonPort}/ws`,
          token: `${DAEMON_TOKEN_PREFIX}${issuedTokens}`,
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
    user: { findUnique: async ({ where }: { where: { id: string } }) => ({ id: where.id, isBanned: false }) },
    subuserServer: { findFirst: async () => null, deleteMany: async () => ({ count: 0 }) },
    serverSuspension: {
      findUnique: async () => (suspended ? { id: "s" } : null),
      findFirst: async () => (suspended ? { id: "s" } : null),
    },
  } as unknown as PrismaClient;

  const app = express();
  const wsInstance = expressWs(app);
  const sessionStore = new session.MemoryStore();
  app.set("sessionStore", sessionStore);
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const name = String(req.headers["x-test-user"] || "");
    const user = USERS[name];
    if (user) {
      const email = `${name}@example.test`;
      const data = {
        userinfo: { id: user.id, username: name, email },
        skyport: { id: user.skyportId, username: name, email },
      };
      sessionStore.set(`sid-${name}`, data as unknown as SessionData);
      Object.assign(req, { session: data, sessionID: `sid-${name}` });
    }
    next();
  });
  await serverCore.load(app, db);
  await websocketModule.load(app, db);
  const listening = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => listening.once("listening", resolve));
  const appPort = (listening.address() as AddressInfo).port;

  const getCredentials = async (name: string): Promise<RelayCredentials> => {
    const res = await axios.get(`http://127.0.0.1:${appPort}/api/server/42/websocket`, {
      headers: { "x-test-user": name },
    });
    assert.ok(!JSON.stringify(res.data).includes(DAEMON_TOKEN_PREFIX), "daemon token leaked");
    assert.deepStrictEqual(res.data.attributes, res.data.data);
    assert.deepStrictEqual(Object.keys(res.data).sort(), ["attributes", "data", "object"]);
    assert.deepStrictEqual(Object.keys(res.data.data).sort(), ["expires_at", "socket", "token"]);
    return res.data.data as RelayCredentials;
  };

  // Same sequence as the web and native clients: connect, send "auth" with the token, wait.
  const connect = async (name: string): Promise<RelayClient> => {
    const creds = await getCredentials(name);
    const client = new RelayClient(creds.socket);
    client.ws.on("open", () => client.send("auth", creds.token));
    await client.waitFor("auth success");
    executed.length = 0;
    return client;
  };

  const DENIED = "You do not have permission to perform this power action";

  try {
    await t.test("console-only subuser can use the console but no power signal", async () => {
      const client = await connect("console");
      for (const signal of ["start", "stop", "restart", "kill", "reinstall"]) {
        const answer = await client.ask("set state", signal);
        assert.deepStrictEqual(answer, { event: "daemon error", args: [DENIED] }, signal);
      }
      assert.deepStrictEqual(executed, []);
      for (const command of ["one", "two", "three"]) client.send("send command", command);
      await client.waitFor("daemon message", 3);
      await client.ask("send logs");
      await client.ask("send stats");
      assert.deepStrictEqual(executed, [
        "send command one",
        "send command two",
        "send command three",
        "send logs",
        "send stats",
      ]);
      client.ws.close();
    });

    await t.test("unknown and malformed frames never reach the daemon", async () => {
      const client = await connect("owner");
      const frames = [
        "not json",
        "[]",
        JSON.stringify({ event: "delete server", args: [] }),
        JSON.stringify({ event: "set state", args: ["explode"] }),
        JSON.stringify({ event: "send command", args: [{ nested: true }] }),
      ];
      for (const frame of frames) client.ws.send(frame);
      await client.waitFor("daemon error", frames.length);
      assert.deepStrictEqual(executed, []);
      client.ws.close();
    });

    await t.test("subuser with control.start can only start", async () => {
      const client = await connect("starter");
      assert.strictEqual((await client.ask("set state", "start")).event, "daemon message");
      for (const signal of ["stop", "restart", "kill", "reinstall"]) {
        assert.strictEqual((await client.ask("set state", signal)).event, "daemon error", signal);
      }
      assert.deepStrictEqual(executed, ["set state start"]);
      client.ws.close();
    });

    await t.test("owner keeps every signal, but cannot start a suspended server", async () => {
      const client = await connect("owner");
      const signals = ["start", "stop", "restart", "kill", "reinstall"];
      for (const signal of signals) {
        assert.strictEqual((await client.ask("set state", signal)).event, "daemon message", signal);
      }
      assert.deepStrictEqual(executed, signals.map((signal) => `set state ${signal}`));

      executed.length = 0;
      suspended = true;
      for (const signal of ["start", "restart", "reinstall"]) {
        assert.deepStrictEqual((await client.ask("set state", signal)).args, ["Server is suspended"]);
      }
      assert.deepStrictEqual((await client.ask("send command", "x")).args, ["Server is suspended"]);
      assert.strictEqual((await client.ask("set state", "stop")).event, "daemon message");
      assert.deepStrictEqual(executed, ["set state stop"]);
      suspended = false;
      client.ws.close();
    });

    await t.test("daemon session is renewed only with a fresh ticket of the same user", async () => {
      const client = await connect("console");
      const authsBefore = daemonAuths.length;
      for (const ws of daemonSockets) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ event: "token expiring", args: [] }));
        }
      }
      await client.waitFor("token expiring");

      client.send("auth", "forged");
      await client.waitFor("jwt error", 1);
      client.send("auth", (await getCredentials("owner")).token);
      await client.waitFor("jwt error", 2);
      assert.strictEqual(daemonAuths.length, authsBefore);
      assert.deepStrictEqual((await client.ask("set state", "kill")).args, [DENIED]);

      client.send("auth", (await getCredentials("console")).token);
      await client.waitFor("auth success", 2);
      assert.strictEqual(daemonAuths.length, authsBefore + 1);
      assert.strictEqual(daemonAuths.at(-1), `${DAEMON_TOKEN_PREFIX}${issuedTokens}`);
      assert.notStrictEqual(daemonAuths.at(-1), daemonAuths.at(-2));
      client.ws.close();
    });

    await t.test("a request without a Host header does not fall back to daemon credentials", async () => {
      const raw = await new Promise<string>((resolve, reject) => {
        let body = "";
        const socket = net.connect(appPort, "127.0.0.1", () => {
          socket.write("GET /api/server/42/websocket HTTP/1.0\r\nx-test-user: console\r\n\r\n");
        });
        socket.on("data", (chunk) => (body += chunk.toString()));
        socket.on("end", () => resolve(body));
        socket.on("error", reject);
      });
      assert.match(raw, /^HTTP\/1\.1 400 /);
      assert.ok(!raw.includes(DAEMON_TOKEN_PREFIX));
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
