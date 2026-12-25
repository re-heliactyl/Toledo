import assert from "node:assert";
import http from "node:http";
import net from "node:net";
import express from "express";
import expressWs from "express-ws";
import WebSocket from "ws";
import * as storeModule from "../modules/store.ts";

interface AfkManager {
  INTERVAL_MS: number;
  sessions: Map<string, { ws: WebSocket }>;
  timeouts: Map<string, unknown>;
  stateTimeouts: Map<string, unknown>;
  processReward(userId: string, ws: WebSocket): Promise<void>;
  cleanup(userId: string): void;
}

const INTERVAL_MS = 200;
const DAILY_CAP = 45;

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitFor(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await wait(5);
  }
}

function createDb() {
  const earned = new Map<string, number>();
  // Lets a test hold one query open to change the socket while it is pending.
  const gates: { user: Promise<void> | null; total: Promise<void> | null } = {
    user: null,
    total: null,
  };
  const calls = { user: 0, total: 0 };
  return {
    earned,
    gates,
    calls,
    heliactyl: { findUnique: async () => null },
    user: {
      async findUnique() {
        calls.user += 1;
        if (gates.user) await gates.user;
        return { email: "user@example.test", discordId: "1", isBanned: false };
      },
      update: async () => ({}),
    },
    userPack: { findFirst: async () => null },
    transaction: {
      async aggregate({ where }: { where: { userId: string } }) {
        calls.total += 1;
        if (gates.total) await gates.total;
        return { _sum: { amount: earned.get(where.userId) ?? 0 } };
      },
      async create({ data }: { data: { userId: string; amount: number } }) {
        earned.set(data.userId, (earned.get(data.userId) ?? 0) + data.amount);
        return {};
      },
    },
    async $transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      return fn(this);
    },
  };
}

function openGate(): { promise: Promise<void>; release: () => void } {
  let release: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

// Raw client: it can send a close frame and then keep its half of the TCP
// connection open, which holds the server socket in CLOSING.
function rawConnect(port: number, user: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ port, host: "127.0.0.1", allowHalfOpen: true });
    socket.on("error", reject);
    socket.once("data", () => {
      socket.resume();
      resolve(socket);
    });
    socket.write(
      `GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
        `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\nx-test-user: ${user}\r\n\r\n`,
    );
  });
}

// Masked close frame (code 1000) with an all-zero mask.
const CLOSE_FRAME = Buffer.from([0x88, 0x82, 0, 0, 0, 0, 0x03, 0xe8]);

async function runTests(): Promise<void> {
  console.log("--- Testing orphaned AFK reward timers ---");

  const db = createDb();
  const app = express();
  const server = http.createServer(app);
  expressWs(app, server);
  app.use((req, _res, next) => {
    const user = String(req.headers["x-test-user"]);
    (req as unknown as { session: Record<string, unknown> }).session = {
      userinfo: { id: user, username: user },
    };
    next();
  });
  storeModule.load(
    app as unknown as Parameters<typeof storeModule.load>[0],
    db as unknown as Parameters<typeof storeModule.load>[1],
    { resolveUserAdStatus: async () => ({ adFree: true, adFreeReason: null }) },
  );
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as net.AddressInfo;
  const manager = (app as unknown as { afkManager: AfkManager }).afkManager;
  manager.INTERVAL_MS = INTERVAL_MS;

  const rawSockets: net.Socket[] = [];
  const earnedBy = (user: string): number => db.earned.get(user) ?? 0;

  async function openRaw(user: string): Promise<{ socket: net.Socket; serverWs: WebSocket }> {
    const previous = manager.sessions.get(user)?.ws;
    const socket = await rawConnect(port, user);
    rawSockets.push(socket);
    await waitFor(() => {
      const current = manager.sessions.get(user)?.ws;
      return current !== undefined && current !== previous;
    }, `${user} session`);
    const serverWs = manager.sessions.get(user)?.ws;
    assert.ok(serverWs);
    return { socket, serverWs };
  }

  async function openThenCloseSlowly(user: string): Promise<WebSocket> {
    const { socket, serverWs } = await openRaw(user);
    socket.write(CLOSE_FRAME);
    await waitFor(() => serverWs.readyState === WebSocket.CLOSING, `${user} closing`);
    return serverWs;
  }

  async function connect(user: string): Promise<{ ws: WebSocket; closed: Promise<number> }> {
    const previous = manager.sessions.get(user)?.ws;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { "x-test-user": user } });
    const closed = new Promise<number>((resolve) => ws.on("close", (code) => resolve(code)));
    const opened = new Promise<void>((resolve) => ws.once("open", () => resolve()));
    await waitFor(() => {
      const current = manager.sessions.get(user)?.ws;
      return current !== undefined && current !== previous;
    }, `${user} session`);
    await opened;
    return { ws, closed };
  }

  const failures: string[] = [];
  async function check(name: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
      console.log(`✔ ${name}`);
    } catch (error: unknown) {
      failures.push(name);
      console.error(`✘ ${name}:`, error instanceof Error ? error.message : error);
    }
  }

  try {
    await check("A connected user earns once per interval", async () => {
      const { ws, closed } = await connect("steady");
      await waitFor(() => earnedBy("steady") >= 2, "two payouts");
      ws.close();
      await closed;
    });

    await check("A socket stuck in its closing handshake earns nothing", async () => {
      await openThenCloseSlowly("closing");
      await wait(INTERVAL_MS * 3);
      assert.strictEqual(earnedBy("closing"), 0);
    });

    await check("Reconnecting after slow closes leaves one timer, and none after disconnect", async () => {
      for (let i = 0; i < 4; i += 1) await openThenCloseSlowly("repeat");
      const { ws, closed } = await connect("repeat");
      const start = Date.now();
      await waitFor(() => earnedBy("repeat") >= 1, "first payout");
      await wait(INTERVAL_MS * 3);
      const intervals = Math.floor((Date.now() - start) / INTERVAL_MS) + 1;
      assert.ok(
        earnedBy("repeat") <= intervals,
        `earned ${earnedBy("repeat")} coins in at most ${intervals} intervals`,
      );

      ws.close();
      await closed;
      await waitFor(() => !manager.sessions.has("repeat"), "session removal");
      const afterDisconnect = earnedBy("repeat");
      await wait(INTERVAL_MS * 3);
      assert.strictEqual(earnedBy("repeat"), afterDisconnect, "no coins with nobody connected");
      assert.strictEqual(manager.timeouts.has("repeat"), false);
      assert.strictEqual(manager.stateTimeouts.has("repeat"), false);
    });

    await check("A payout in flight when its socket is replaced is dropped", async () => {
      const { socket, serverWs } = await openRaw("inflight");
      const gate = openGate();
      const before = db.calls.total;
      db.gates.total = gate.promise;
      const reward = manager.processReward("inflight", serverWs);
      await waitFor(() => db.calls.total > before, "pending payout");
      db.gates.total = null;
      socket.write(CLOSE_FRAME);
      await waitFor(() => serverWs.readyState === WebSocket.CLOSING, "closing");
      const { ws, closed } = await connect("inflight");
      const replacementTimer = manager.timeouts.get("inflight");
      gate.release();
      await reward;
      assert.strictEqual(earnedBy("inflight"), 0);
      assert.strictEqual(manager.timeouts.get("inflight"), replacementTimer);
      ws.close();
      await closed;
    });

    await check("A socket that closes during setup never gets a session", async () => {
      const gate = openGate();
      const before = db.calls.user;
      db.gates.user = gate.promise;
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { "x-test-user": "early" } });
      const opened = new Promise<void>((resolve) => ws.once("open", () => resolve()));
      await waitFor(() => db.calls.user > before, "pending setup");
      db.gates.user = null;
      const closed = new Promise<void>((resolve) => ws.on("close", () => resolve()));
      await opened;
      ws.close();
      await closed;
      await wait(50);
      gate.release();
      await wait(INTERVAL_MS * 2);
      assert.strictEqual(manager.sessions.has("early"), false);
      assert.strictEqual(earnedBy("early"), 0);
    });

    await check("The daily cap still ends the session at exactly the cap", async () => {
      db.earned.set("capped", DAILY_CAP - 1);
      for (let i = 0; i < 3; i += 1) await openThenCloseSlowly("capped");
      const { closed } = await connect("capped");
      assert.strictEqual(await closed, 4004);
      await wait(INTERVAL_MS * 2);
      assert.strictEqual(earnedBy("capped"), DAILY_CAP);
      const refused = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
        headers: { "x-test-user": "capped" },
      });
      const code = await new Promise<number>((resolve) => refused.on("close", resolve));
      assert.strictEqual(code, 4004, "a capped user cannot start again today");
    });
  } finally {
    for (const userId of [...manager.sessions.keys()]) manager.cleanup(userId);
    for (const socket of rawSockets) socket.destroy();
    server.close();
  }

  assert.deepStrictEqual(failures, []);
  console.log("All orphaned AFK timer tests passed.");
}

runTests()
  .then(() => process.exit(0))
  .catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
