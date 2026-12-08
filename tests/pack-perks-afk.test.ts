import assert from "node:assert";
import http from "node:http";
import path from "node:path";
import express from "express";
import expressWs from "express-ws";
import WebSocket from "ws";
import loadConfig from "../handlers/config.ts";
import {
  getPerkFlags,
  hasAnyActivePack,
  canBypassVpn,
  canUseAppAfk,
} from "../handlers/packPerks.ts";
import * as storeModule from "../modules/store.ts";

interface PackEntry {
  type: string;
  status: string;
  expiresAt: Date;
}

interface UserEntry {
  email: string;
  discordId: string;
  isBanned: boolean;
}

interface AfkSessionEntry {
  source: string;
  lastClientPing: number;
  ws: WebSocket;
}

interface AfkManager {
  sessions: Map<string, AfkSessionEntry>;
  checkHeartbeat(userId: string, ws: WebSocket, now?: number): boolean;
  processReward(userId: string, ws: WebSocket): Promise<void>;
  cleanup(userId: string): void;
}

interface ConnectResult {
  ws: WebSocket;
  messages: Array<{ type?: string }>;
  closed: number | null;
  opened: boolean;
}

const FUTURE = new Date(Date.now() + 86400000);
const PAST = new Date(Date.now() - 1000);

function createDb() {
  const packs: Record<string, PackEntry[]> = {
    god: [{ type: "god_pack", status: "active", expiresAt: FUTURE }],
    upgraded: [{ type: "upgraded_pack", status: "active", expiresAt: FUTURE }],
    expired: [{ type: "god_pack", status: "active", expiresAt: PAST }],
    cancelled: [{ type: "god_pack", status: "cancelled", expiresAt: FUTURE }],
  };
  const users: Record<string, UserEntry> = {
    god: { email: "god@example.test", discordId: "1", isBanned: false },
    upgraded: { email: "up@example.test", discordId: "2", isBanned: false },
    free: { email: "free@example.test", discordId: "3", isBanned: false },
    bannedGod: { email: "b@example.test", discordId: "4", isBanned: true },
  };
  packs.bannedGod = packs.god;

  return {
    packs,
    users,
    heliactyl: {
      async findUnique() {
        return null;
      },
      async upsert() {
        return {};
      },
    },
    user: {
      async findUnique({ where }: { where: { id: string } }) {
        return users[where.id] ?? null;
      },
      async update() {
        return {};
      },
    },
    userPack: {
      async findFirst({
        where,
      }: {
        where: {
          userId: string;
          type: { in: string[] };
          status: string;
          expiresAt: { gt: Date };
        };
      }) {
        const list = packs[where.userId] ?? [];
        const match = list.find(
          (p) =>
            where.type.in.includes(p.type) &&
            p.status === where.status &&
            p.expiresAt > where.expiresAt.gt,
        );
        return match ? { id: "pack" } : null;
      },
    },
    transaction: {
      async aggregate() {
        return { _sum: { amount: 0 } };
      },
      async create() {
        return {};
      },
    },
    async $transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      return fn(this);
    },
  };
}

function connect(port: number, routePath: string, user: string): Promise<ConnectResult> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${routePath}`, {
      headers: { "x-test-user": user },
    });
    const messages: Array<{ type?: string }> = [];
    let opened = false;
    ws.on("open", () => {
      opened = true;
      resolve({ ws, messages, closed: null, opened });
    });
    ws.on("message", (data: WebSocket.RawData) => {
      messages.push(JSON.parse(data.toString()) as { type?: string });
    });
    ws.on("close", (code: number) => resolve({ ws, messages, closed: code, opened }));
  });
}

function waitClose(ws: WebSocket): Promise<number | null> {
  return new Promise((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) return resolve(null);
    ws.on("close", (code: number) => resolve(code));
  });
}

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function runTests(): Promise<void> {
  console.log("--- Testing pack perks & app AFK ---");

  // 1. Config flags are opt-in
  assert.deepStrictEqual(getPerkFlags({}), { godPackVpnAccess: false, appAfkAccess: false });
  assert.deepStrictEqual(
    getPerkFlags({ api: { client: { bundles: { god_pack_vpn_access: true, app_afk_access: true } } } }),
    { godPackVpnAccess: true, appAfkAccess: true },
  );
  assert.deepStrictEqual(
    getPerkFlags({ api: { client: { bundles: { god_pack_vpn_access: "yes" } } } }).godPackVpnAccess,
    false,
  );
  console.log("✔ Perk flags default to disabled and require a strict boolean");

  // 2. Entitlement honours pack type, status and expiry
  const db = createDb();
  type PackPerkDb = Parameters<typeof canBypassVpn>[0];
  const on = { godPackVpnAccess: true, appAfkAccess: true };
  const off = { godPackVpnAccess: false, appAfkAccess: false };
  assert.strictEqual(await canBypassVpn(db as unknown as PackPerkDb, "god", on), true);
  assert.strictEqual(await canBypassVpn(db as unknown as PackPerkDb, "upgraded", on), false, "VPN access is God Pack only");
  assert.strictEqual(await canBypassVpn(db as unknown as PackPerkDb, "expired", on), false);
  assert.strictEqual(await canBypassVpn(db as unknown as PackPerkDb, "cancelled", on), false);
  assert.strictEqual(await canBypassVpn(db as unknown as PackPerkDb, "god", off), false, "disabled in config");
  assert.strictEqual(await canUseAppAfk(db as unknown as PackPerkDb, "upgraded", on), true);
  assert.strictEqual(await canUseAppAfk(db as unknown as PackPerkDb, "god", on), true);
  assert.strictEqual(await canUseAppAfk(db as unknown as PackPerkDb, "free", on), false);
  assert.strictEqual(await canUseAppAfk(db as unknown as PackPerkDb, "god", off), false);
  assert.strictEqual(await hasAnyActivePack(db as unknown as PackPerkDb, null, ["god_pack"]), false);
  console.log("✔ Entitlement checks pack type, status, expiry and config");

  // 3. Real WebSocket routes
  const app = express();
  const server = http.createServer(app);
  expressWs(app, server);
  app.use((req, _res, next) => {
    const user = req.headers["x-test-user"];
    (req as unknown as { session: Record<string, unknown> }).session =
      typeof user === "string" && user ? { userinfo: { id: user, username: user } } : {};
    next();
  });
  const exampleConfig = loadConfig(path.resolve(import.meta.dirname, "../example_config.toml"));
  assert.deepStrictEqual(
    getPerkFlags(exampleConfig as Parameters<typeof getPerkFlags>[0]),
    on,
    "example config enables both perks",
  );

  storeModule.load(
    app as unknown as Parameters<typeof storeModule.load>[0],
    db as unknown as Parameters<typeof storeModule.load>[1],
    {
      getPerkFlags: () => getPerkFlags(exampleConfig as Parameters<typeof getPerkFlags>[0]),
    },
  );
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const { port } = addr;
  const manager = (app as unknown as { afkManager: AfkManager }).afkManager;

  try {
    const anon = await connect(port, "/ws/app/afk", "");
    assert.strictEqual(anon.closed ?? (await waitClose(anon.ws)), 4001);

    const free = await connect(port, "/ws/app/afk", "free");
    assert.strictEqual(free.closed ?? (await waitClose(free.ws)), 4006, "free users cannot use app AFK");

    const banned = await connect(port, "/ws/app/afk", "bannedGod");
    assert.strictEqual(banned.closed ?? (await waitClose(banned.ws)), 4005, "banned users are rejected");
    console.log("✔ /ws/app/afk rejects anonymous, non-pack and banned users");

    // Single session across web and app
    const appSession = await connect(port, "/ws/app/afk", "upgraded");
    assert.strictEqual(appSession.closed, null);
    await wait(100);
    assert.strictEqual(manager.sessions.get("upgraded")?.source, "app");

    const webDuplicate = await connect(port, "/ws", "upgraded");
    assert.strictEqual(webDuplicate.closed ?? (await waitClose(webDuplicate.ws)), 4002, "second session rejected");
    assert.ok(manager.sessions.get("upgraded"), "rejected duplicate must not tear down the live session");
    console.log("✔ One AFK session per user across web and app");

    // Heartbeat: ping is answered and refreshes liveness
    const upgradedSession = manager.sessions.get("upgraded");
    assert.ok(upgradedSession);
    const before = upgradedSession.lastClientPing;
    await wait(20);
    appSession.ws.send(JSON.stringify({ type: "ping" }));
    await wait(100);
    assert.ok(appSession.messages.some((m) => m.type === "pong"));
    assert.ok((manager.sessions.get("upgraded")?.lastClientPing ?? 0) > before);

    // Oversized messages close the socket
    const flood = await connect(port, "/ws/app/afk", "god");
    flood.ws.send("x".repeat(1024));
    assert.strictEqual(await waitClose(flood.ws), 1009);
    console.log("✔ Heartbeat pings are acknowledged; oversized messages are refused");

    // Silent client is dropped
    const session = manager.sessions.get("upgraded");
    assert.ok(session);
    assert.strictEqual(manager.checkHeartbeat("upgraded", session.ws, Date.now() + 10 * 60000), false);
    assert.strictEqual(await waitClose(appSession.ws), 4008);
    assert.strictEqual(manager.sessions.has("upgraded"), false);
    console.log("✔ Silent app clients are disconnected");

    // Pack lapses mid-session: next reward revokes access, no coins granted
    const god = await connect(port, "/ws/app/afk", "god");
    await wait(100);
    db.packs.god = [];
    let credited = false;
    const originalTx = db.$transaction;
    db.$transaction = async <T>(_fn: (tx: unknown) => Promise<T>): Promise<T> => {
      credited = true;
      return undefined as unknown as T;
    };
    const godSession = manager.sessions.get("god");
    assert.ok(godSession);
    await manager.processReward("god", godSession.ws);
    assert.strictEqual(await waitClose(god.ws), 4006);
    assert.strictEqual(credited, false, "no reward after the pack lapsed");
    db.$transaction = originalTx;
    console.log("✔ Lapsed packs stop earning at the next reward tick");

    // Web AFK stays available without a pack
    const web = await connect(port, "/ws", "free");
    assert.strictEqual(web.closed, null, "web AFK unchanged for everyone");
    await wait(100);
    const quietWeb = manager.sessions.get("free");
    assert.ok(quietWeb);
    const quietWebBefore = manager.sessions.get("free");
    assert.ok(quietWebBefore);
    const state = web.messages.find((m) => m.type === "afk_state") as { sessionEarned?: unknown } | undefined;
    assert.strictEqual(state?.sessionEarned, 0, "afk_state reports what this session has been paid");
    // Each payout is announced with the amount actually credited.
    await manager.processReward("free", quietWebBefore.ws);
    await wait(100);
    const reward = web.messages.find((m) => m.type === "afk_reward") as
      | { amount?: unknown; sessionEarned?: unknown }
      | undefined;
    assert.ok(reward, "afk_reward is sent after a payout");
    assert.strictEqual(typeof reward.amount, "number");
    assert.strictEqual(reward.sessionEarned, reward.amount);
    console.log("✔ Payouts are announced with the credited amount");
    // A browser that never pings (classic dashboard) is not held to a heartbeat.
    assert.strictEqual(manager.checkHeartbeat("free", quietWeb.ws, Date.now() + 60000), true);
    console.log("✔ Browser AFK is unchanged");

    // A browser that pings (installed web app) opts into a 30s liveness window,
    // so a locked phone stops earning instead of keeping a lingering socket.
    web.ws.send(JSON.stringify({ type: "ping" }));
    await wait(100);
    assert.ok(web.messages.some((m) => m.type === "pong"));
    const pingingWeb = manager.sessions.get("free");
    assert.ok(pingingWeb);
    assert.strictEqual(manager.checkHeartbeat("free", pingingWeb.ws, Date.now() + 20000), true);
    assert.strictEqual(manager.checkHeartbeat("free", pingingWeb.ws, Date.now() + 31000), false);
    assert.strictEqual(await waitClose(web.ws), 4008);
    assert.strictEqual(manager.sessions.has("free"), false);
    console.log("✔ Pinging browsers stop earning after 30s of silence");
  } finally {
    for (const userId of [...manager.sessions.keys()]) manager.cleanup(userId);
    server.close();
  }

  console.log("All pack perk tests passed.");
}

runTests()
  .then(() => process.exit(0))
  .catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
