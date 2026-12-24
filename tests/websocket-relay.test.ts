import assert from "node:assert";
import http from "node:http";
import test from "node:test";
import express, { type NextFunction, type Request, type Response } from "express";
import expressWs from "express-ws";
import session, { type SessionData } from "express-session";
import WebSocket, { WebSocketServer } from "ws";
import axios from "axios";
import {
  setSkyportConfigOverride,
  destroySkyportAgents,
} from "../handlers/skyportRuntime.ts";
import {
  markServerSuspended,
  clearServerSuspension,
} from "../handlers/suspensions.ts";
import { createSessionIpCheck } from "../handlers/sessionIpCheck.ts";
import { signWsTicket } from "../handlers/wsTicket.ts";
import * as rolesModule from "../modules/roles.ts";
import * as serverCore from "../modules/server/core.ts";
import * as websocketModule from "../modules/server/websocket.ts";
import * as filesReadModule from "../modules/server/files_read.ts";
import { invalidateWebSocketCredentials } from "../modules/server/websocketCredentials.ts";
import type { PrismaClient } from "../generated/sqlite-client/index.js";

function createMockDb() {
  const suspensions = new Map<string, { serverId: string; reason: string; suspendedAt: Date }>();
  const users = new Map<
    string,
    { id: string; username: string; email: string; isBanned: boolean; sftpPassword: string | null }
  >();
  users.set("user-1", {
    id: "user-1",
    username: "juno",
    email: "juno@example.test",
    isBanned: false,
    sftpPassword: "test-sftp-password",
  });

  return {
    user: {
      async findUnique({ where }: { where: { id?: string } }) {
        return where.id ? (users.get(where.id) ?? null) : null;
      },
    },
    subuserServer: {
      async findFirst() {
        return null;
      },
      async deleteMany() {
        return { count: 0 };
      },
    },
    serverSuspension: {
      async findMany({ where }: { where: { serverId?: { in?: string[] } } }) {
        const ids = where?.serverId?.in ?? [];
        return ids.map((id) => suspensions.get(id)).filter(Boolean);
      },
      async findFirst({ where }: { where: { serverId?: { in?: string[] } } }) {
        const ids = where?.serverId?.in ?? [];
        for (const id of ids) {
          const hit = suspensions.get(id);
          if (hit) return hit;
        }
        return null;
      },
      async upsert({
        where,
        create,
        update,
      }: {
        where: { serverId: string };
        create: { serverId: string; reason: string; suspendedAt?: Date };
        update: { reason: string; suspendedAt?: Date };
      }) {
        const record = {
          serverId: where.serverId,
          reason: create.reason || update.reason,
          suspendedAt: create.suspendedAt || update.suspendedAt || new Date(),
        };
        suspensions.set(where.serverId, record);
        return record;
      },
      async deleteMany({ where }: { where: { serverId?: { in?: string[] } } }) {
        const ids = where?.serverId?.in ?? [];
        let count = 0;
        for (const id of ids) {
          if (suspensions.delete(id)) count += 1;
        }
        return { count };
      },
    },
    setting: {
      async findUnique() {
        return null;
      },
    },
  };
}

test("WebSocket relay bypasses skyportd Origin rejection and handles token refresh + binary download fallback", async () => {
  let wsTokenSeq = 0;
  const mockDaemonCommands: string[] = [];
  const rejectedOrigins: string[] = [];

  // 1. Mock skyportd daemon WS server enforcing strict Origin check (matching production skyportd)
  const daemonServer = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  const daemonWss = new WebSocketServer({ noServer: true });
  daemonServer.on("upgrade", (req, socket, head) => {
    const origin = req.headers.origin;
    if (origin && origin !== "https://skyport.overnode.fr") {
      rejectedOrigins.push(origin);
      socket.write(
        "HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: 45\r\n\r\nThis origin may not open a console websocket.",
      );
      socket.destroy();
      return;
    }

    daemonWss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as { event?: string; args?: unknown[] };
        if (msg.event === "auth") {
          ws.send(JSON.stringify({ event: "auth success", args: [] }));
        } else if (msg.event === "send command") {
          mockDaemonCommands.push(String(msg.args?.[0] ?? ""));
          ws.send(JSON.stringify({ event: "console output", args: ["[Server] ran command"] }));
          ws.send(JSON.stringify({ event: "token expiring", args: [] }));
        }
      });
    });
  });
  await new Promise<void>((resolve) => daemonServer.listen(0, "127.0.0.1", resolve));
  const daemonAddr = daemonServer.address() as { port: number };

  // 2. Mock Skyport Panel API
  const panelServer = http.createServer((req, res) => {
    const url = req.url || "/";
    if (url.startsWith("/api/v1/application/servers")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              attributes: {
                id: 42,
                uuid: "uuid-42",
                name: "HyperMC",
                user_id: 690,
                node_id: 3,
                cargo_id: 31,
                allocation_id: 10,
                memory_mib: 2048,
                cpu_limit: 100,
                disk_mib: 4096,
                backup_limit: 2,
                allocation_limit: 1,
                database_limit: 2,
                docker_image: "ghcr.io/skyportsh/images:java_25",
                variables: {},
                status: "running",
                node: { id: 3, name: "us-phx-1", fqdn: "127.0.0.1", sftp_port: 2026 },
                allocation: { id: 10, ip: "127.0.0.1", port: 25565 },
              },
            },
          ],
          meta: { pagination: { total: 1, count: 1, per_page: 50, current_page: 1, total_pages: 1 } },
        }),
      );
      return;
    }

    if (url.startsWith("/api/v1/client/servers/42/websocket")) {
      wsTokenSeq += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          object: "websocket_credentials",
          attributes: {
            socket: `ws://127.0.0.1:${daemonAddr.port}/api/daemon/servers/42/ws`,
            token: `token_${wsTokenSeq}`,
            expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
          },
        }),
      );
      return;
    }

    if (url.startsWith("/api/v1/client/servers/42?") || url === "/api/v1/client/servers/42") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          object: "server",
          attributes: {
            id: 42,
            identifier: "uuid-42",
            uuid: "uuid-42",
            name: "HyperMC",
            node_id: 3,
            node: { id: 3, name: "us-phx-1", fqdn: "127.0.0.1", sftp_port: 1 },
            allocation: { id: 10, ip: "127.0.0.1", port: 25565 },
          },
        }),
      );
      return;
    }

    if (url.startsWith("/api/v1/client/servers/42/files/download")) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }

    if (url.startsWith("/api/v1/client/servers/42/files/contents")) {
      res.writeHead(422, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "File is binary and cannot be read as UTF-8" }));
      return;
    }

    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => panelServer.listen(0, "127.0.0.1", resolve));
  const panelAddr = panelServer.address() as { port: number };

  setSkyportConfigOverride({
    domain: `http://127.0.0.1:${panelAddr.port}`,
    applicationKey: "app_key",
    clientKey: "client_key",
  });

  // 3. Toledo Express + express-ws app
  const mockDb = createMockDb();
  let sessionDestroyed = false;
  const app = express();
  app.set("trust proxy", 1);
  const wsInstance = expressWs(app);
  const sessionStore = new session.MemoryStore();
  app.set("sessionStore", sessionStore);
  app.use((req: Request, _res: Response, next: NextFunction) => {
    if (req.headers["x-no-session"] === "1") {
      next();
      return;
    }
    const sessionIpHeader = req.headers["x-session-ip"];
    const sessionIp =
      typeof sessionIpHeader === "string" && sessionIpHeader.length > 0
        ? sessionIpHeader
        : "127.0.0.1";
    const data = {
      userinfo: { id: "user-1", username: "juno", email: "juno@example.test" },
      skyport: { id: 690, username: "juno", email: "juno@example.test" },
      sessionIp,
      destroy(cb: (err?: unknown) => void) {
        sessionDestroyed = true;
        cb();
      },
    };
    sessionStore.set("sid-1", data as unknown as SessionData);
    Object.assign(req, { session: data, sessionID: "sid-1" });
    next();
  });
  app.use(createSessionIpCheck());

  await rolesModule.load(app, mockDb as unknown as PrismaClient);
  await serverCore.load(app, mockDb as unknown as PrismaClient);
  await websocketModule.load(app, mockDb as unknown as PrismaClient);
  await filesReadModule.load(app, mockDb as unknown as PrismaClient);

  let afkHandlerReached = false;
  (app as unknown as { ws: (p: string, h: (ws: WebSocket) => void) => void }).ws("/ws", (ws) => {
    afkHandlerReached = true;
    ws.close(1000, "ok");
  });
  (app as unknown as { ws: (p: string, h: (ws: WebSocket) => void) => void }).ws("/ws/app/afk", (ws) => {
    afkHandlerReached = true;
    ws.close(1000, "ok");
  });

  const appServer = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => appServer.once("listening", resolve));
  const appAddr = appServer.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${appAddr.port}`;

  try {
    // Verify direct connection with browser Origin fails as expected in prod
    await assert.rejects(
      new Promise<void>((resolve, reject) => {
        const directWs = new WebSocket(`ws://127.0.0.1:${daemonAddr.port}/api/daemon/servers/42/ws`, {
          headers: { Origin: "https://console.overnode.fr" },
        });
        directWs.once("open", () => {
          directWs.close();
          resolve();
        });
        directWs.once("error", (err) => reject(err));
      }),
    );
    assert.deepStrictEqual(rejectedOrigins, ["https://console.overnode.fr"]);

    // Fetch WS credentials from Toledo
    invalidateWebSocketCredentials("42");
    const credsRes = await axios.get(`${baseUrl}/api/server/42/websocket`);
    assert.strictEqual(credsRes.status, 200);
    assert.ok(!JSON.stringify(credsRes.data).includes("token_1"));
    assert.strictEqual(wsTokenSeq, 1);
    assert.ok(String(credsRes.data.data.socket).includes("/ws/server/42?ticket="));

    // Connect through Toledo WS relay with browser-like Origin (matching Host)
    const relayUrl = String(credsRes.data.data.socket);
    const clientMessages: Array<{ event?: string; args?: unknown[] }> = [];
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(relayUrl, {
        headers: { Origin: `http://127.0.0.1:${appAddr.port}` },
      });
      const timer = setTimeout(() => reject(new Error("Timed out waiting for relay flow")), 5000);

      ws.on("open", () => {
        // Send auth immediately (tests relay event buffering) and command right after
        ws.send(JSON.stringify({ event: "auth", args: [credsRes.data.data.token] }));
      });

      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as { event?: string; args?: unknown[] };
        clientMessages.push(msg);
        if (msg.event === "auth success") {
          ws.send(JSON.stringify({ event: "send command", args: ["say hi"] }));
        } else if (msg.event === "token expiring") {
          clearTimeout(timer);
          ws.close();
          resolve();
        }
      });

      ws.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    assert.deepStrictEqual(mockDaemonCommands, ["say hi"]);
    assert.ok(clientMessages.some((m) => m.event === "auth success"));
    assert.ok(clientMessages.some((m) => m.event === "console output"));
    assert.ok(clientMessages.some((m) => m.event === "token expiring"));

    // Cache should have been invalidated by "token expiring", so next call fetches a new daemon token
    const credsRes2 = await axios.get(`${baseUrl}/api/server/42/websocket`);
    assert.strictEqual(wsTokenSeq, 2);

    // Foreign browser Origin should be rejected with 4003 (and must NOT consume a fresh ticket)
    const credsForOriginTest = await axios.get(`${baseUrl}/api/server/42/websocket`);
    const originTestUrl = String(credsForOriginTest.data.data.socket);
    const foreignCloseCode = await new Promise<number>((resolve) => {
      const foreignWs = new WebSocket(originTestUrl, {
        headers: { Origin: "https://evil.example.com" },
      });
      foreignWs.once("close", (code) => resolve(code));
    });
    assert.strictEqual(foreignCloseCode, 4003);

    // Replaying an already-consumed ticket must fail closed with 4001 even with a valid session cookie
    const replayCloseCode = await new Promise<number>((resolve) => {
      const replayWs = new WebSocket(relayUrl);
      replayWs.once("close", (code) => resolve(code));
    });
    assert.strictEqual(replayCloseCode, 4001);

    // Tampered ticket should be rejected with 4001 even when a valid session is attached
    const badTicketCloseCode = await new Promise<number>((resolve) => {
      const badWs = new WebSocket(
        `ws://127.0.0.1:${appAddr.port}/ws/server/42?ticket=invalid.sig`,
      );
      badWs.once("close", (code) => resolve(code));
    });
    assert.strictEqual(badTicketCloseCode, 4001);

    // Valid ticket works even without a session cookie (e.g. native/desktop clients)
    // Also proves the ticket from the rejected Origin test was not consumed.
    const ticketOnlyOk = await new Promise<boolean>((resolve) => {
      const ticketWs = new WebSocket(originTestUrl, {
        headers: { "x-no-session": "1" },
      });
      ticketWs.once("open", () => {
        ticketWs.send(JSON.stringify({ event: "auth", args: [credsRes2.data.data.token] }));
      });
      ticketWs.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as { event?: string };
        if (msg.event === "auth success") {
          ticketWs.close();
          resolve(true);
        }
      });
      ticketWs.once("error", () => resolve(false));
    });
    assert.strictEqual(ticketOnlyOk, true);

    // Dual-stack WS upgrade: IPv6 session opening /ws/server/:id over IPv4 with a fresh valid ticket
    // must NOT destroy the session and must buffer early auth frames while DB auth runs.
    const dualStackCreds = await axios.get(`${baseUrl}/api/server/42/websocket`);
    const dualStackUrl = String(dualStackCreds.data.data.socket);
    sessionDestroyed = false;
    const origFindUnique = mockDb.user.findUnique;
    mockDb.user.findUnique = async (args) => {
      await new Promise((r) => setTimeout(r, 40));
      return origFindUnique(args);
    };
    const dualStackWsOk = await new Promise<boolean>((resolve) => {
      const dsWs = new WebSocket(dualStackUrl, {
        headers: {
          "x-session-ip": "2601:204:cd89:84f0:682b:24a5:b64a:5516",
          "X-Forwarded-For": "76.125.44.76",
        },
      });
      const timer = setTimeout(() => {
        dsWs.terminate();
        resolve(false);
      }, 5000);
      dsWs.once("open", () => {
        dsWs.send(JSON.stringify({ event: "auth", args: [dualStackCreds.data.data.token] }));
      });
      dsWs.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as { event?: string };
        if (msg.event === "auth success") {
          clearTimeout(timer);
          dsWs.close();
          resolve(true);
        }
      });
      dsWs.once("error", () => {
        clearTimeout(timer);
        resolve(false);
      });
    });
    mockDb.user.findUnique = origFindUnique;
    assert.strictEqual(dualStackWsOk, true);
    assert.strictEqual(sessionDestroyed, false);

    // Replaying the consumed dual-stack ticket from a mismatched IP must be blocked with 4003 & destroy session
    sessionDestroyed = false;
    const replayMismatchCode = await new Promise<number>((resolve) => {
      const ws = new WebSocket(dualStackUrl, {
        headers: {
          "x-session-ip": "2601:204:cd89:84f0:682b:24a5:b64a:5516",
          "X-Forwarded-For": "76.125.44.76",
        },
      });
      ws.once("close", (code) => resolve(code));
    });
    assert.strictEqual(replayMismatchCode, 4003);
    assert.strictEqual(sessionDestroyed, true);

    // Ticketless /ws/server/:id from mismatched IP must be blocked with 4003 & destroy session
    sessionDestroyed = false;
    const ticketlessMismatchCode = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${appAddr.port}/ws/server/42`, {
        headers: {
          "x-session-ip": "2601:204:cd89:84f0:682b:24a5:b64a:5516",
          "X-Forwarded-For": "76.125.44.76",
        },
      });
      ws.once("close", (code) => resolve(code));
    });
    assert.strictEqual(ticketlessMismatchCode, 4003);
    assert.strictEqual(sessionDestroyed, true);

    // Valid ticket for a DIFFERENT server must NOT bypass IP check on /ws/server/42
    const wrongServerTicket = signWsTicket({ serverId: "999", userId: "user-1", sessionId: "sid-1" });
    sessionDestroyed = false;
    const wrongServerMismatchCode = await new Promise<number>((resolve) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${appAddr.port}/ws/server/42?ticket=${encodeURIComponent(wrongServerTicket)}`,
        {
          headers: {
            "x-session-ip": "2601:204:cd89:84f0:682b:24a5:b64a:5516",
            "X-Forwarded-For": "76.125.44.76",
          },
        },
      );
      ws.once("close", (code) => resolve(code));
    });
    assert.strictEqual(wrongServerMismatchCode, 4003);
    assert.strictEqual(sessionDestroyed, true);

    // Cookie-authenticated AFK WebSockets (/ws and /ws/app/afk) must stay strictly IP-bound
    for (const afkPath of ["/ws", "/ws/app/afk"]) {
      afkHandlerReached = false;
      sessionDestroyed = false;
      const afkMismatchCode = await new Promise<number>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${appAddr.port}${afkPath}`, {
          headers: {
            "x-session-ip": "2601:204:cd89:84f0:682b:24a5:b64a:5516",
            "X-Forwarded-For": "76.125.44.76",
          },
        });
        ws.once("close", (code) => resolve(code));
      });
      assert.strictEqual(afkMismatchCode, 4003, `${afkPath} should close with 4003 on IP mismatch`);
      assert.strictEqual(sessionDestroyed, true, `${afkPath} should destroy session on IP mismatch`);
      assert.strictEqual(afkHandlerReached, false, `${afkPath} handler must not run on IP mismatch`);
    }

    // Non-WS HTTP API request with mismatched IP family must still trigger SESSION_IP_CHANGED
    sessionDestroyed = false;
    const mismatchRes = await axios.get(`${baseUrl}/api/server/42/websocket`, {
      headers: {
        "x-session-ip": "2601:204:cd89:84f0:682b:24a5:b64a:5516",
        "X-Forwarded-For": "76.125.44.76",
      },
      validateStatus: () => true,
    });
    assert.strictEqual(mismatchRes.status, 401);
    assert.strictEqual(mismatchRes.data?.code, "SESSION_IP_CHANGED");
    assert.strictEqual(sessionDestroyed, true);
    sessionDestroyed = false;

    // Suspended server rejects relay WS connection with 4003
    const suspCreds = await axios.get(`${baseUrl}/api/server/42/websocket`);
    await markServerSuspended(mockDb as unknown as Parameters<typeof markServerSuspended>[0], "42", {
      reason: "Test",
    });
    const suspendedCode = await new Promise<number>((resolve) => {
      const suspWs = new WebSocket(String(suspCreds.data.data.socket));
      suspWs.once("close", (code) => resolve(code));
    });
    assert.strictEqual(suspendedCode, 4003);
    await clearServerSuspension(mockDb as unknown as Parameters<typeof clearServerSuspension>[0], "42");

    // Binary file download fallback: 404 on download + 422 on contents -> falls back to SFTP -> returns 415 cleanly when SFTP is unreachable
    const dlRes = await axios.get(`${baseUrl}/api/server/42/files/download/raw?file=server.jar`, {
      validateStatus: () => true,
    });
    assert.strictEqual(dlRes.status, 415);
    assert.ok(String(dlRes.data?.error || "").includes("SFTP"));
  } finally {
    invalidateWebSocketCredentials("42");
    setSkyportConfigOverride(null);
    destroySkyportAgents();
    wsInstance.getWss().clients.forEach((client) => client.terminate());
    daemonWss.clients.forEach((client) => client.terminate());
    wsInstance.getWss().close();
    daemonWss.close();
    appServer.closeAllConnections?.();
    daemonServer.closeAllConnections?.();
    panelServer.closeAllConnections?.();
    await new Promise<void>((resolve) => appServer.close(() => resolve()));
    await new Promise<void>((resolve) => daemonServer.close(() => resolve()));
    await new Promise<void>((resolve) => panelServer.close(() => resolve()));
  }
});
