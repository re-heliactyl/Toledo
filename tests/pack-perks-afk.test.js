const assert = require("assert");
const http = require("http");
const path = require("path");
const express = require("express");
const expressWs = require("express-ws");
const WebSocket = require("ws");
const loadConfig = require("../handlers/config");
const {
  getPerkFlags,
  hasAnyActivePack,
  canBypassVpn,
  canUseAppAfk,
} = require("../handlers/packPerks");

const FUTURE = new Date(Date.now() + 86400000);
const PAST = new Date(Date.now() - 1000);

function createDb() {
  const packs = {
    god: [{ type: "god_pack", status: "active", expiresAt: FUTURE }],
    upgraded: [{ type: "upgraded_pack", status: "active", expiresAt: FUTURE }],
    expired: [{ type: "god_pack", status: "active", expiresAt: PAST }],
    cancelled: [{ type: "god_pack", status: "cancelled", expiresAt: FUTURE }],
  };
  const users = {
    god: { email: "god@example.test", discordId: "1", isBanned: false },
    upgraded: { email: "up@example.test", discordId: "2", isBanned: false },
    free: { email: "free@example.test", discordId: "3", isBanned: false },
    bannedGod: { email: "b@example.test", discordId: "4", isBanned: true },
  };
  packs.bannedGod = packs.god;

  return {
    packs,
    users,
    heliactyl: { async findUnique() { return null; }, async upsert() { return {}; } },
    user: {
      async findUnique({ where }) { return users[where.id] || null; },
      async update() { return {}; },
    },
    userPack: {
      async findFirst({ where }) {
        const list = packs[where.userId] || [];
        const match = list.find((p) =>
          where.type.in.includes(p.type) && p.status === where.status && p.expiresAt > where.expiresAt.gt);
        return match ? { id: "pack" } : null;
      },
    },
    transaction: {
      async aggregate() { return { _sum: { amount: 0 } }; },
      async create() { return {}; },
    },
    async $transaction(fn) { return fn(this); },
  };
}

function connect(port, path, user) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers: { "x-test-user": user } });
    const messages = [];
    let opened = false;
    ws.on("open", () => { opened = true; resolve({ ws, messages, closed: null, opened }); });
    ws.on("message", (data) => messages.push(JSON.parse(data.toString())));
    ws.on("close", (code) => resolve({ ws, messages, closed: code, opened }));
  });
}

function waitClose(ws) {
  return new Promise((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) return resolve(null);
    ws.on("close", (code) => resolve(code));
  });
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function runTests() {
  console.log("--- Testing pack perks & app AFK ---");

  // 1. Config flags are opt-in
  assert.deepStrictEqual(getPerkFlags({}), { godPackVpnAccess: false, appAfkAccess: false });
  assert.deepStrictEqual(
    getPerkFlags({ api: { client: { bundles: { god_pack_vpn_access: true, app_afk_access: true } } } }),
    { godPackVpnAccess: true, appAfkAccess: true }
  );
  assert.deepStrictEqual(getPerkFlags({ api: { client: { bundles: { god_pack_vpn_access: "yes" } } } }).godPackVpnAccess, false);
  console.log("✔ Perk flags default to disabled and require a strict boolean");

  // 2. Entitlement honours pack type, status and expiry
  const db = createDb();
  const on = { godPackVpnAccess: true, appAfkAccess: true };
  const off = { godPackVpnAccess: false, appAfkAccess: false };
  assert.strictEqual(await canBypassVpn(db, "god", on), true);
  assert.strictEqual(await canBypassVpn(db, "upgraded", on), false, "VPN access is God Pack only");
  assert.strictEqual(await canBypassVpn(db, "expired", on), false);
  assert.strictEqual(await canBypassVpn(db, "cancelled", on), false);
  assert.strictEqual(await canBypassVpn(db, "god", off), false, "disabled in config");
  assert.strictEqual(await canUseAppAfk(db, "upgraded", on), true);
  assert.strictEqual(await canUseAppAfk(db, "god", on), true);
  assert.strictEqual(await canUseAppAfk(db, "free", on), false);
  assert.strictEqual(await canUseAppAfk(db, "god", off), false);
  assert.strictEqual(await hasAnyActivePack(db, null, ["god_pack"]), false);
  console.log("✔ Entitlement checks pack type, status, expiry and config");

  // 3. Real WebSocket routes
  const storeModule = require("../modules/store.js");

  const app = express();
  const server = http.createServer(app);
  expressWs(app, server);
  app.use((req, res, next) => {
    const user = req.headers["x-test-user"];
    req.session = user ? { userinfo: { id: user, username: user } } : {};
    next();
  });
  storeModule.load(app, db);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const manager = app.afkManager;

  const exampleConfig = loadConfig(path.resolve(__dirname, "../example_config.toml"));
  assert.deepStrictEqual(getPerkFlags(exampleConfig), on, "example config enables both perks");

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
    assert.strictEqual(manager.sessions.get("upgraded").source, "app");

    const webDuplicate = await connect(port, "/ws", "upgraded");
    assert.strictEqual(webDuplicate.closed ?? (await waitClose(webDuplicate.ws)), 4002, "second session rejected");
    assert.ok(manager.sessions.get("upgraded"), "rejected duplicate must not tear down the live session");
    console.log("✔ One AFK session per user across web and app");

    // Heartbeat: ping is answered and refreshes liveness
    const before = manager.sessions.get("upgraded").lastClientPing;
    await wait(20);
    appSession.ws.send(JSON.stringify({ type: "ping" }));
    await wait(100);
    assert.ok(appSession.messages.some((m) => m.type === "pong"));
    assert.ok(manager.sessions.get("upgraded").lastClientPing > before);

    // Oversized messages close the socket
    const flood = await connect(port, "/ws/app/afk", "god");
    flood.ws.send("x".repeat(1024));
    assert.strictEqual(await waitClose(flood.ws), 1009);
    console.log("✔ Heartbeat pings are acknowledged; oversized messages are refused");

    // Silent client is dropped
    const session = manager.sessions.get("upgraded");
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
    db.$transaction = async () => { credited = true; };
    await manager.processReward("god", manager.sessions.get("god").ws);
    assert.strictEqual(await waitClose(god.ws), 4006);
    assert.strictEqual(credited, false, "no reward after the pack lapsed");
    db.$transaction = originalTx;
    console.log("✔ Lapsed packs stop earning at the next reward tick");

    // Web AFK stays available without a pack
    const web = await connect(port, "/ws", "free");
    assert.strictEqual(web.closed, null, "web AFK unchanged for everyone");
    web.ws.close();
    await waitClose(web.ws);
    console.log("✔ Browser AFK is unchanged");
  } finally {
    for (const userId of [...manager.sessions.keys()]) manager.cleanup(userId);
    server.close();
  }

  console.log("All pack perk tests passed.");
}

runTests()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
