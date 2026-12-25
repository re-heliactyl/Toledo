import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test, { mock } from "node:test";
import axios from "axios";
import express, { type NextFunction, type Request, type Response } from "express";
import session, { type SessionData } from "express-session";
import expressWs from "express-ws";
import WebSocket, { WebSocketServer } from "ws";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import { closeConfigWatchers, loadConfig } from "../handlers/config.ts";
import { destroySkyportAgents, setSkyportConfigOverride } from "../handlers/skyportRuntime.ts";

const HOUR = 60 * 60 * 1000;
const API_CODE = "expired-start-test-key";
const EXPIRED = "Server has expired. Renew it before starting it again.";

interface RenewalRow {
  serverId: string;
  panelId: number;
  userId: string;
  expiresAt: Date;
  lastRenewedAt: Date;
  expiredAt: Date | null;
  isActive: boolean;
  renewalCount: number;
}

const listen = async (server: http.Server): Promise<number> => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
};

test("An expired server can only be started again by renewing it", async (t) => {
  const settings = loadConfig("./config.toml") as {
    renewal: { enabled: boolean };
    api: { client: { api: { enabled: boolean; code: string } } };
  };
  settings.renewal.enabled = true;
  settings.api.client.api = { ...settings.api.client.api, enabled: true, code: API_CODE };

  // Signals that got through, whether by the panel API or straight to the daemon.
  const signals: string[] = [];
  let row: RenewalRow | null = null;
  let databaseDown = false;
  const setRow = (isActive: boolean, expiresInMs: number): void => {
    row = {
      serverId: "42",
      panelId: 42,
      userId: "owner",
      expiresAt: new Date(Date.now() + expiresInMs),
      lastRenewedAt: new Date(Date.now() - 48 * HOUR),
      expiredAt: isActive ? null : new Date(Date.now() + expiresInMs),
      isActive,
      renewalCount: 0,
    };
  };

  const daemonServer = http.createServer();
  const daemonWss = new WebSocketServer({ server: daemonServer });
  daemonWss.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const { event, args } = JSON.parse(raw.toString()) as { event: string; args: string[] };
      if (event === "set state") signals.push(args[0]);
      ws.send(JSON.stringify({ event: event === "auth" ? "auth success" : "daemon message", args: ["ok"] }));
    });
  });
  const daemonPort = await listen(daemonServer);

  const attributes = { id: 42, name: "Expired", user_id: 1, node_id: 1, cargo_id: 1, status: "offline" };
  const panelServer = http.createServer(async (req, res) => {
    const { pathname } = new URL(req.url || "/", "http://panel.test");
    let body = "";
    for await (const chunk of req) body += String(chunk);
    let answer: unknown;
    if (pathname === "/api/v1/application/servers") {
      answer = { data: [{ attributes }], meta: { pagination: { total: 1, total_pages: 1 } } };
    } else if (pathname === "/api/v1/application/servers/42") {
      answer = { object: "server", attributes };
    } else if (pathname === "/api/v1/client/servers/42/power") {
      signals.push((JSON.parse(body) as { signal: string }).signal);
      answer = { object: "power_action", attributes: { ok: true } };
    } else if (pathname === "/api/v1/client/servers/42/websocket") {
      answer = { attributes: { socket: `ws://127.0.0.1:${daemonPort}/ws`, token: "daemon", expires_at: null } };
    }
    res.writeHead(answer ? 200 : 404, { "Content-Type": "application/json" });
    res.end(JSON.stringify(answer ?? {}));
  });
  setSkyportConfigOverride({
    domain: `http://127.0.0.1:${await listen(panelServer)}`,
    applicationKey: "app_key",
    clientKey: "client_key",
  });

  const db = {
    user: { findUnique: async ({ where }: { where: { id: string } }) => ({ id: where.id, isBanned: false }) },
    heliactyl: { findMany: async () => [], findUnique: async () => null },
    subuserServer: { findFirst: async () => null, deleteMany: async () => ({ count: 0 }) },
    serverSuspension: { findUnique: async () => null, findFirst: async () => null },
    serverRenewal: {
      findUnique: async () => {
        if (databaseDown) throw new Error("database unavailable");
        return row;
      },
      updateMany: async () => {
        assert.ok(row);
        setRow(true, 48 * HOUR);
        return { count: 1 };
      },
    },
  } as unknown as PrismaClient;

  const app = express();
  const wsInstance = expressWs(app);
  app.use(express.json());
  const ownerSession = {
    cookie: { originalMaxAge: null },
    userinfo: { id: "owner", username: "owner", email: "owner@example.test" },
    skyport: { id: 1, username: "owner", email: "owner@example.test" },
  };
  // The relay reads the session back from the store before every event.
  const sessionStore = new session.MemoryStore();
  sessionStore.set("sid-owner", ownerSession as unknown as SessionData);
  app.set("sessionStore", sessionStore);
  app.use((req: Request, _res: Response, next: NextFunction) => {
    Object.assign(req, { session: ownerSession, sessionID: "sid-owner" });
    next();
  });
  for (const module of ["server/core.ts", "server/power.ts", "server/renewals.ts", "server/websocket.ts", "api.ts"]) {
    const { load } = (await import(`../modules/${module}`)) as {
      load: (target: typeof app, database: PrismaClient) => Promise<void>;
    };
    await load(app, db);
  }
  const listening = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => listening.once("listening", resolve));
  const client = axios.create({
    baseURL: `http://127.0.0.1:${(listening.address() as AddressInfo).port}`,
    validateStatus: () => true,
  });

  const credentials = await client.get("/api/server/42/websocket");
  assert.equal(credentials.status, 200);
  const relay = new WebSocket(String(credentials.data.data.socket));
  const nextAnswer = () =>
    new Promise<{ event: string; args: string[] }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("No answer from the relay")), 5000);
      relay.once("message", (raw) => {
        clearTimeout(timer);
        resolve(JSON.parse(raw.toString()) as { event: string; args: string[] });
      });
    });
  await new Promise<void>((resolve) => relay.once("open", () => resolve()));

  /** Sends a signal through one entry point; returns the refusal, or null when accepted. */
  const paths: Record<string, (signal: string) => Promise<string | null>> = {
    http: async (signal) => {
      const res = await client.post("/api/server/42/power", { signal });
      if (res.status === 204) return null;
      assert.equal(res.status, 403);
      return String(res.data.error);
    },
    relay: async (signal) => {
      const answer = nextAnswer();
      relay.send(JSON.stringify({ event: "set state", args: [signal] }));
      const { event, args } = await answer;
      return event === "daemon error" ? args[0] : null;
    },
    apiV5: async (signal) => {
      const res = await client.post(
        "/api/v5/server/control",
        { serverId: "42", action: signal },
        { headers: { Authorization: `Bearer ${API_CODE}` } },
      );
      if (res.status === 200) return null;
      assert.equal(res.status, 403);
      return String(res.data.error);
    },
  };

  try {
    for (const [name, send] of Object.entries(paths)) {
      const expectSignals = async (expected: Record<string, string | null>): Promise<void> => {
        signals.length = 0;
        for (const [signal, refusal] of Object.entries(expected)) {
          assert.equal(await send(signal), refusal, `${name} ${signal}`);
        }
        assert.deepEqual(signals, Object.keys(expected).filter((signal) => expected[signal] === null));
      };

      await t.test(`${name}: refuses start and restart, but not stop or kill, once expired`, async () => {
        setRow(false, -HOUR);
        await expectSignals({ start: EXPIRED, restart: EXPIRED, stop: null, kill: null });
      });

      await t.test(`${name}: leaves other servers alone`, async () => {
        const allowed = { start: null, restart: null };
        setRow(true, 24 * HOUR);
        await expectSignals(allowed);
        // Due, but maintenance has not run yet and may still auto-renew it.
        setRow(true, -1000);
        await expectSignals(allowed);
        row = null;
        await expectSignals(allowed);
      });

      await t.test(`${name}: ignores expiry while renewals are disabled`, async () => {
        settings.renewal.enabled = false;
        try {
          setRow(false, -HOUR);
          await expectSignals({ start: null, restart: null });
        } finally {
          settings.renewal.enabled = true;
        }
      });

      await t.test(`${name}: a failed expiry lookup refuses the start without breaking the path`, async () => {
        const logged = mock.method(console, "error", () => {});
        databaseDown = true;
        try {
          await expectSignals({ start: EXPIRED, stop: null });
        } finally {
          databaseDown = false;
          logged.mock.restore();
        }
      });

      await t.test(`${name}: renewing starts the server and allows starting it again`, async () => {
        setRow(false, -HOUR);
        signals.length = 0;
        const renewed = await client.post("/api/server/42/renewal/renew");
        assert.equal(renewed.status, 200);
        assert.equal(renewed.data.restarted, true);
        assert.deepEqual(signals, ["start"]);
        await expectSignals({ start: null, restart: null });
      });
    }
  } finally {
    relay.terminate();
    setSkyportConfigOverride(null);
    destroySkyportAgents();
    wsInstance.getWss().clients.forEach((socket) => socket.terminate());
    daemonWss.clients.forEach((socket) => socket.terminate());
    for (const server of [listening, daemonServer, panelServer]) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await closeConfigWatchers();
  }
});
