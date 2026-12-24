import assert from "node:assert/strict";
import crypto from "node:crypto";
import { once } from "node:events";
import axios from "axios";
import express from "express";
import session from "express-session";
import speakeasy from "speakeasy";
import { closeConfigWatchers } from "../handlers/config.ts";
import { skyport } from "../handlers/skyportRuntime.ts";
import { load as loadDiscord } from "../modules/auth_discord.ts";
import { load as loadPwa } from "../modules/auth_pwa.ts";

interface FakeUser {
  id: string;
  username: string;
  email: string;
  discordId: string;
  skyportId: number;
  isBanned: boolean;
  banReason: string | null;
  twoFactorEnabled: boolean;
  twoFactorSecret: string | null;
  backupCodes: string | null;
}

interface FakeToken {
  id: string;
  token: string;
  type: string;
  userId: string;
  expiresAt: Date;
  usedAt: Date | null;
}

interface IpRecord {
  ipAddress: string;
  discordId: string;
  userId: string;
}

const totpSecret = speakeasy.generateSecret().base32;

function makeUser(id: string, overrides: Partial<FakeUser> = {}): FakeUser {
  return {
    id,
    username: id,
    email: `${id}@example.com`,
    discordId: `discord-${id}`,
    skyportId: 1,
    isBanned: false,
    banReason: null,
    twoFactorEnabled: false,
    twoFactorSecret: null,
    backupCodes: null,
    ...overrides,
  };
}

const users = [
  makeUser("victim"),
  makeUser("attacker"),
  makeUser("alt"),
  makeUser("vpnuser"),
  makeUser("mfa", {
    twoFactorEnabled: true,
    twoFactorSecret: totpSecret,
    backupCodes: JSON.stringify(["AAAA-BBBB", "CCCC-DDDD"]),
  }),
];
const tokens: FakeToken[] = [];
const ipHistory: IpRecord[] = [];
const VPN_IP = "198.51.100.99";
const godPackUserIds = new Set<string>();

const db = {
  user: {
    async findUnique({ where }: { where: { id?: string; discordId?: string; email?: string } }) {
      const found = users.find(
        (u) => u.id === where.id || u.discordId === where.discordId || u.email === where.email,
      );
      return found ? { ...found } : null;
    },
    async update({ where, data }: { where: { id: string }; data: Partial<FakeUser> }) {
      const found = users.find((u) => u.id === where.id);
      assert.ok(found);
      return { ...Object.assign(found, data) };
    },
    async updateMany({
      where,
      data,
    }: {
      where: { id: string; backupCodes: string | null };
      data: Partial<FakeUser>;
    }) {
      const found = users.find((u) => u.id === where.id && u.backupCodes === where.backupCodes);
      if (found) Object.assign(found, data);
      return { count: found ? 1 : 0 };
    },
  },
  authToken: {
    async create({ data }: { data: Omit<FakeToken, "id" | "usedAt"> }) {
      const record = { id: `token-${tokens.length}`, usedAt: null, ...data };
      tokens.push(record);
      return record;
    },
    async findUnique({ where }: { where: { token: string } }) {
      return tokens.find((t) => t.token === where.token) ?? null;
    },
    async updateMany({ where, data }: { where: { id: string }; data: { usedAt: Date } }) {
      const record = tokens.find((t) => t.id === where.id && t.usedAt === null);
      if (record) record.usedAt = data.usedAt;
      return { count: record ? 1 : 0 };
    },
  },
  ipHistory: {
    async findFirst({ where }: { where: { ipAddress: string; NOT: { discordId: string } } }) {
      return (
        ipHistory.find(
          (r) => r.ipAddress === where.ipAddress && r.discordId !== where.NOT.discordId,
        ) ?? null
      );
    },
    async upsert({ create }: { create: IpRecord }) {
      if (!ipHistory.some((r) => r.ipAddress === create.ipAddress && r.discordId === create.discordId)) {
        ipHistory.push(create);
      }
    },
  },
  antiVpnAllowlist: { findFirst: async () => null, findMany: async () => [] },
  heliactyl: { findUnique: async () => null, delete: async () => null, upsert: async () => null },
  notification: { create: async () => null },
  userPack: {
    findFirst: async ({ where }: { where: { userId: string } }) =>
      godPackUserIds.has(where.userId) ? { id: "pack" } : null,
  },
};

// Outbound services: the Discord code doubles as the Toledo user id.
Object.assign(axios, {
  post: async (url: string, body: URLSearchParams) => {
    assert.equal(url, "https://discord.com/api/oauth2/token");
    return { data: { access_token: body.get("code"), refresh_token: "refresh" } };
  },
  get: async (url: string, config?: { headers?: { Authorization?: string } }) => {
    if (url.startsWith("https://api.ippriv.com/")) {
      return { data: { isVPN: url.endsWith(VPN_IP) } };
    }
    assert.equal(url, "https://discord.com/api/v10/users/@me");
    const user = users.find((u) => `Bearer ${u.id}` === config?.headers?.Authorization);
    assert.ok(user);
    return {
      data: { id: user.discordId, username: user.username, email: user.email, verified: true },
    };
  },
});
Object.assign(skyport.application.users, {
  get: async () => ({ attributes: { id: 1, name: "panel", email: "panel@example.com" } }),
});
Object.assign(skyport.application.servers, { listByUser: async () => [] });

const app = express();
app.set("trust proxy", 1);
app.use(express.json());
app.use(session({ secret: "pwa-binding-test", resave: false, saveUninitialized: false }));
app.get("/test/session", (req, res) => {
  const current = req.session as unknown as {
    userinfo?: { id: string };
    twoFactorPending?: boolean;
  };
  res.json({ user: current.userinfo?.id ?? null, twoFactorPending: current.twoFactorPending === true });
});
app.get("/test/desktop", (req, res) => {
  Object.assign(req.session, { desktopAuth: { port: 4000 } });
  res.json({});
});
await loadDiscord(app, db as unknown as Parameters<typeof loadDiscord>[1]);
await loadPwa(app, db as unknown as Parameters<typeof loadPwa>[1]);
const server = app.listen(0, "127.0.0.1");

try {
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  /** One cookie jar at one client address. */
  class Browser {
    private cookie = "";
    readonly ip: string;
    constructor(ip: string) {
      this.ip = ip;
    }
    async request(path: string, init: { method?: string; body?: string; type?: string } = {}) {
      const response = await fetch(`${baseUrl}${path}`, {
        method: init.method ?? "GET",
        redirect: "manual",
        headers: {
          "x-forwarded-for": this.ip,
          ...(this.cookie ? { cookie: this.cookie } : {}),
          ...(init.body !== undefined ? { "content-type": init.type ?? "application/json" } : {}),
        },
        ...(init.body !== undefined ? { body: init.body } : {}),
      });
      const setCookie = response.headers.get("set-cookie")?.split(";")[0];
      if (setCookie) this.cookie = setCookie;
      return response;
    }
    async sessionState() {
      return (await this.request("/test/session")).json();
    }
    async startLogin(challenge?: string, handoff = "1") {
      const query = challenge ? `?pwa_challenge=${challenge}&pwa_handoff=${handoff}` : "";
      const response = await this.request(`/auth/discord/login${query}`);
      const state = new URL(response.headers.get("location") ?? "").searchParams.get("state");
      assert.ok(state);
      return state;
    }
    callback(code: string, state: string) {
      return this.request(`/auth/discord/callback?${new URLSearchParams({ code, state })}`);
    }
    async approve() {
      const page = await this.request("/auth/pwa/complete");
      assert.equal(page.status, 200);
      const html = await page.text();
      const nonce = html.match(/name="nonce" value="([^"]+)"/)?.[1];
      assert.ok(nonce);
      const approved = await this.request("/auth/pwa/complete", {
        method: "POST",
        body: new URLSearchParams({ nonce }).toString(),
        type: "application/x-www-form-urlencoded",
      });
      return { html, approved };
    }
    exchange(codeVerifier: string) {
      return this.request("/api/v5/auth/pwa/exchange", {
        method: "POST",
        body: JSON.stringify({ codeVerifier }),
      });
    }
    verify2fa(code: string, path = "/auth/pwa/2fa/verify") {
      return this.request(path, { method: "POST", body: JSON.stringify({ code }) });
    }
  }

  function pkce() {
    const verifier = crypto.randomBytes(32).toString("base64url");
    return { verifier, challenge: crypto.createHash("sha256").update(verifier).digest("base64url") };
  }

  // 1. A signed state opened in another signed-in browser changes neither its user nor any IP record.
  const victim = new Browser("203.0.113.10");
  assert.equal(
    (await victim.callback("victim", await victim.startLogin())).headers.get("location"),
    "/dashboard",
  );
  assert.deepEqual(await victim.sessionState(), { user: "victim", twoFactorPending: false });
  assert.deepEqual(ipHistory, [
    { ipAddress: "203.0.113.10", discordId: "discord-victim", userId: "victim" },
  ]);

  const attacker = new Browser("192.0.2.66");
  const forged = pkce();
  const forgedState = await attacker.startLogin(forged.challenge);
  // Treat the address as not recorded yet, so that a conflict cannot stop the callback early.
  const victimRecords = ipHistory.splice(0);
  const swapped = await victim.callback("attacker", forgedState);
  assert.deepEqual(await victim.sessionState(), { user: "victim", twoFactorPending: false });
  assert.equal(ipHistory.length, 0);
  assert.equal(swapped.headers.get("location"), "/auth/pwa/complete");
  ipHistory.push(...victimRecords);
  assert.equal(users.some((u) => u.isBanned), false);
  console.log("PASS: Foreign signed state leaves the victim session and IP history unchanged");

  // The consent page names the pending account and never approves the signed-in one.
  const { html, approved } = await victim.approve();
  assert.match(html, /attacker@example\.com/);
  assert.doesNotMatch(html, /victim@example\.com/);
  assert.equal(approved.status, 200);
  assert.equal(tokens.at(-1)?.userId, "attacker");
  assert.deepEqual(await victim.sessionState(), { user: "victim", twoFactorPending: false });
  console.log("PASS: Consent for a foreign callback only covers the pending identity");

  // 2. A cookie-less embed cannot poison a fresh address.
  await new Browser("203.0.113.20").callback("attacker", forgedState);
  assert.equal(ipHistory.length, 1);
  const cleanLogin = new Browser("203.0.113.20");
  await cleanLogin.callback("alt", await cleanLogin.startLogin());
  assert.deepEqual(await cleanLogin.sessionState(), { user: "alt", twoFactorPending: false });
  assert.equal(users.some((u) => u.isBanned), false);
  console.log("PASS: Cookie-less callback cannot poison IP history or ban the next user");

  // 3. A failed foreign callback leaves nothing to approve; a pending desktop login changes nothing.
  assert.equal((await victim.callback("", forgedState)).status, 400);
  assert.equal((await victim.request("/auth/pwa/complete")).status, 400);
  const desktop = new Browser("203.0.113.30");
  await desktop.request("/test/desktop");
  await desktop.callback("attacker", forgedState);
  assert.deepEqual(await desktop.sessionState(), { user: null, twoFactorPending: false });
  assert.equal(ipHistory.some((r) => r.ipAddress === "203.0.113.30"), false);
  console.log("PASS: A desktop login in progress does not bypass the browser binding");

  // 4. The isolated sheet flow still signs the app in, and the IP check runs there.
  const phone = new Browser("192.0.2.66");
  const sheet = new Browser("192.0.2.66");
  const flow = pkce();
  await sheet.callback("attacker", await phone.startLogin(flow.challenge));
  assert.equal((await phone.exchange(flow.verifier)).status, 202);
  assert.equal((await sheet.approve()).approved.status, 200);
  assert.deepEqual(await sheet.sessionState(), { user: null, twoFactorPending: false });
  assert.equal((await phone.exchange(flow.verifier)).status, 200);
  assert.deepEqual(await phone.sessionState(), { user: "attacker", twoFactorPending: false });
  assert.ok(ipHistory.some((r) => r.ipAddress === "192.0.2.66" && r.userId === "attacker"));
  assert.equal((await phone.exchange(flow.verifier)).status, 410);
  console.log("PASS: Isolated sheet handoff signs in the app and records its IP");

  // 5. Same-browser logins keep working, including the bound iOS sheet.
  const bound = new Browser("192.0.2.66");
  const boundFlow = pkce();
  await bound.callback("attacker", await bound.startLogin(boundFlow.challenge));
  assert.deepEqual(await bound.sessionState(), { user: "attacker", twoFactorPending: false });
  assert.equal((await bound.approve()).approved.status, 200);
  assert.equal((await new Browser("192.0.2.66").exchange(boundFlow.verifier)).status, 200);
  console.log("PASS: Browser-bound PWA handoff is unchanged");

  // 6. A 2FA account needs its code before consent, without creating a dashboard session.
  const mfaApp = new Browser("192.0.2.80");
  const mfaSheet = new Browser("192.0.2.80");
  const mfaFlow = pkce();
  await mfaSheet.callback("mfa", await mfaApp.startLogin(mfaFlow.challenge));
  const tokenCount = tokens.length;
  const gate = await mfaSheet.request("/auth/pwa/complete");
  assert.equal(gate.headers.get("location"), "/auth/pwa/2fa");
  const bypass = await mfaSheet.request("/auth/pwa/complete", {
    method: "POST",
    body: "nonce=guess",
    type: "application/x-www-form-urlencoded",
  });
  assert.equal(bypass.status, 403);
  assert.equal(tokens.length, tokenCount);
  assert.equal((await mfaApp.exchange(mfaFlow.verifier)).status, 202);

  await mfaSheet.callback("mfa", await mfaApp.startLogin(mfaFlow.challenge));
  assert.match(await (await mfaSheet.request("/auth/pwa/2fa")).text(), /\/auth\/pwa\/2fa\/verify/);
  assert.equal((await mfaSheet.verify2fa("WRONG")).status, 400);
  assert.equal((await mfaSheet.request("/auth/pwa/complete")).status, 302);
  const totp = speakeasy.totp({ secret: totpSecret, encoding: "base32" });
  assert.equal((await mfaSheet.verify2fa(totp)).status, 200);
  assert.deepEqual(await mfaSheet.sessionState(), { user: null, twoFactorPending: false });
  assert.equal((await mfaSheet.approve()).approved.status, 200);
  assert.equal((await mfaApp.exchange(mfaFlow.verifier)).status, 200);
  assert.deepEqual(await mfaApp.sessionState(), { user: "mfa", twoFactorPending: false });

  const backupSheet = new Browser("192.0.2.80");
  await backupSheet.callback("mfa", await mfaApp.startLogin(pkce().challenge));
  assert.equal((await backupSheet.verify2fa("AAAA-BBBB")).status, 200);
  await backupSheet.callback("mfa", await mfaApp.startLogin(pkce().challenge));
  assert.equal((await backupSheet.verify2fa("AAAA-BBBB")).status, 400);
  console.log("PASS: 2FA account cannot be approved or exchanged without its code");

  // 7. The deferred policy still stops alts and VPN addresses in the app.
  const altApp = new Browser("203.0.113.10");
  const altFlow = pkce();
  const altSheet = new Browser("192.0.2.90");
  await altSheet.callback("alt", await altApp.startLogin(altFlow.challenge));
  await altSheet.approve();
  const altExchange = await altApp.exchange(altFlow.verifier);
  assert.equal(altExchange.status, 403);
  assert.equal(((await altExchange.json()) as { code?: string }).code, "USER_BANNED");
  assert.equal(users.find((u) => u.id === "alt")?.isBanned, true);
  assert.equal(users.find((u) => u.id === "victim")?.isBanned, false);

  const vpnApp = new Browser(VPN_IP);
  const vpnFlow = pkce();
  const vpnSheet = new Browser("192.0.2.91");
  await vpnSheet.callback("vpnuser", await vpnApp.startLogin(vpnFlow.challenge));
  await vpnSheet.approve();
  const vpnExchange = await vpnApp.exchange(vpnFlow.verifier);
  assert.equal(vpnExchange.status, 403);
  assert.equal(((await vpnExchange.json()) as { code?: string }).code, "VPN_BLOCKED");
  assert.equal(ipHistory.some((r) => r.ipAddress === VPN_IP), false);
  assert.deepEqual(await vpnApp.sessionState(), { user: null, twoFactorPending: false });

  godPackUserIds.add("vpnuser");
  const packFlow = pkce();
  await vpnSheet.callback("vpnuser", await vpnApp.startLogin(packFlow.challenge));
  await vpnSheet.approve();
  assert.equal((await vpnApp.exchange(packFlow.verifier)).status, 200);
  assert.equal(ipHistory.some((r) => r.ipAddress === VPN_IP), false);
  console.log("PASS: Exchange enforces the anti-alt and VPN policy for pending identities");
} finally {
  server.close();
  server.closeAllConnections();
  closeConfigWatchers();
}
