import assert from "node:assert/strict";
import { once } from "node:events";
import axios from "axios";
import bcrypt from "bcrypt";
import express from "express";
import session from "express-session";
import speakeasy from "speakeasy";
import loadConfig, { closeConfigWatchers } from "../handlers/config.ts";
import { skyport } from "../handlers/skyportRuntime.ts";
import { load as loadTwoFactor } from "../modules/2fa.ts";
import { load as loadAuth } from "../modules/auth.ts";
import { load as loadDiscord } from "../modules/auth_discord.ts";

const PASSWORD = "Leaked-Pass-123!";
const SHARED_IP = "203.0.113.50";
const VPN_IP = "198.51.100.99";
const passwordHash = await bcrypt.hash(PASSWORD, 4);
const totpSecret = speakeasy.generateSecret().base32;
const totp = () => speakeasy.totp({ secret: totpSecret, encoding: "base32" });

function makeUser(id: string, twoFactorEnabled = true) {
  return {
    id,
    username: id,
    email: `${id}@example.com`,
    emailVerified: true,
    password: passwordHash,
    discordId: `discord-${id}`,
    skyportId: 1,
    isBanned: false,
    twoFactorEnabled,
    twoFactorSecret: twoFactorEnabled ? totpSecret : null,
    backupCodes: twoFactorEnabled ? JSON.stringify(["AAAA-BBBB"]) : null,
  };
}
type FakeUser = ReturnType<typeof makeUser>;

const other = { ipAddress: SHARED_IP, discordId: "discord-other", userId: "other" };
let users: FakeUser[] = [];
let ipHistory: Array<typeof other> = [];
const usedMagicTokens = new Set<string>();

/** Fresh accounts, with SHARED_IP already used by somebody else's Discord account. */
function reset(): void {
  users = [makeUser("mfa"), makeUser("bypass"), makeUser("pack"), makeUser("plain", false)];
  ipHistory = [other];
}
function getUser(id: string): FakeUser {
  const user = users.find((u) => u.id === id);
  assert.ok(user);
  return user;
}

const db = {
  user: {
    async findUnique({ where }: { where: { id?: string; discordId?: string; email?: string } }) {
      const found = users.find(
        (u) => u.id === where.id || u.discordId === where.discordId || u.email === where.email,
      );
      return found ? { ...found } : null;
    },
    async update({ where, data }: { where: { id: string }; data: Partial<FakeUser> }) {
      return { ...Object.assign(getUser(where.id), data) };
    },
  },
  // Magic tokens are named after the account they belong to.
  authToken: {
    async findUnique({ where }: { where: { token: string } }) {
      return {
        token: where.token,
        type: "magic",
        userId: where.token.split(":")[0],
        usedAt: null,
        expiresAt: new Date(Date.now() + 600_000),
      };
    },
    async updateMany({ where }: { where: { token: string } }) {
      if (usedMagicTokens.has(where.token)) return { count: 0 };
      usedMagicTokens.add(where.token);
      return { count: 1 };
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
    async upsert({ create }: { create: typeof other }) {
      ipHistory.push(create);
    },
  },
  antiVpnAllowlist: { findFirst: async () => null, findMany: async () => [] },
  heliactyl: { findUnique: async () => null, delete: async () => null, upsert: async () => null },
  notification: { create: async () => null },
  userPack: {
    findFirst: async ({ where }: { where: { userId: string } }) =>
      where.userId === "pack" ? { id: "pack" } : null,
  },
};

const discordSettings = loadConfig("./config.toml").api?.client?.discord as {
  vpn_bypass_ids?: string[];
};
discordSettings.vpn_bypass_ids = ["discord-bypass"];

// Outbound services: the Discord code doubles as the Toledo user id.
Object.assign(axios, {
  post: async (_url: string, body: URLSearchParams | object) => ({
    data: body instanceof URLSearchParams ? { access_token: body.get("code") } : {},
  }),
  get: async (url: string, config?: { headers?: { Authorization?: string } }) => {
    if (url.startsWith("https://api.ippriv.com/")) return { data: { isVPN: url.endsWith(VPN_IP) } };
    assert.equal(url, "https://discord.com/api/v10/users/@me");
    const user = users.find((u) => `Bearer ${u.id}` === config?.headers?.Authorization);
    assert.ok(user);
    return { data: { id: user.discordId, username: user.username, email: user.email, verified: true } };
  },
});
Object.assign(skyport.application.users, {
  get: async () => ({ attributes: { id: 1, name: "panel", email: "panel@example.com" } }),
});
Object.assign(skyport.application.servers, { listByUser: async () => [] });

const app = express();
app.set("trust proxy", 1);
app.use(express.json());
app.use(session({ secret: "deferred-ip-test", resave: false, saveUninitialized: false }));
app.get("/test/session", (req, res) => {
  const current = req.session as unknown as {
    userinfo?: { id: string };
    twoFactorPending?: boolean;
    twoFactorIpCheckExempt?: boolean;
  };
  res.json({
    user: current.userinfo?.id ?? null,
    pending: current.twoFactorPending === true,
    exempt: current.twoFactorIpCheckExempt === true,
  });
});
await loadAuth(app, db as unknown as Parameters<typeof loadAuth>[1]);
await loadDiscord(app, db as unknown as Parameters<typeof loadDiscord>[1]);
await loadTwoFactor(app, db as unknown as Parameters<typeof loadTwoFactor>[1]);
const server = app.listen(0, "127.0.0.1");

try {
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  class Browser {
    private cookie = "";
    readonly ip: string;
    constructor(ip: string) {
      this.ip = ip;
    }
    async request(path: string, body?: object): Promise<Response> {
      const response = await fetch(`${baseUrl}${path}`, {
        method: body ? "POST" : "GET",
        redirect: "manual",
        headers: {
          "x-forwarded-for": this.ip,
          "sec-fetch-site": "same-origin",
          ...(this.cookie ? { cookie: this.cookie } : {}),
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      this.cookie = response.headers.get("set-cookie")?.split(";")[0] ?? this.cookie;
      return response;
    }
    async state() {
      return (await this.request("/test/session")).json();
    }
    password(id: string) {
      return this.request("/auth/login", { email: `${id}@example.com`, password: PASSWORD });
    }
    async magic(id: string) {
      const page = await this.request(`/auth/magic-login?token=${id}:${crypto.randomUUID()}`);
      const nonce = (await page.text()).match(/name="nonce" value="([^"]+)"/)?.[1];
      assert.ok(nonce);
      return this.request("/auth/magic-login", { nonce });
    }
    async discord(id: string) {
      const start = await this.request("/auth/discord/login");
      const state = new URL(start.headers.get("location") ?? "").searchParams.get("state");
      assert.ok(state);
      return this.request(`/auth/discord/callback?${new URLSearchParams({ code: id, state })}`);
    }
    verify(code: string) {
      return this.request("/auth/2fa/verify", { code });
    }
  }

  const methods = ["password", "magic", "discord"] as const;
  const PENDING = { user: null, pending: true, exempt: false };

  // 1. The first factor alone never changes ban state or IP history, nor does a wrong code.
  for (const method of methods) {
    for (const ip of [SHARED_IP, "192.0.2.10"]) {
      reset();
      const browser = new Browser(ip);
      await browser[method]("mfa");
      assert.equal(getUser("mfa").isBanned, false, `${method}: must not ban before the second factor`);
      assert.deepEqual(ipHistory, [other], `${method}: must not record the IP before the second factor`);
      assert.deepEqual(await browser.state(), PENDING);
      assert.equal((await browser.verify("000-WRONG")).status, 400);
      assert.equal(getUser("mfa").isBanned, false);
      assert.deepEqual(ipHistory, [other]);
    }
  }
  console.log("PASS: A login waiting for 2FA changes neither ban state nor IP history");

  // 2. Both kinds of second factor run the deferred check. Every round uses new
  // addresses so the login rate limit never interferes.
  let host = 20;
  for (const method of methods) {
    for (const code of [totp, () => "AAAA-BBBB"]) {
      reset();
      const clean = new Browser(`192.0.2.${host++}`);
      await clean[method]("mfa");
      assert.equal((await clean.verify(code())).status, 200);
      assert.deepEqual(await clean.state(), { user: "mfa", pending: false, exempt: false });
      assert.deepEqual(ipHistory, [
        other,
        { ipAddress: clean.ip, discordId: "discord-mfa", userId: "mfa" },
      ]);

      reset();
      const conflictIp = `192.0.2.${host++}`;
      ipHistory = [{ ...other, ipAddress: conflictIp }];
      const conflicting = new Browser(conflictIp);
      await conflicting[method]("mfa");
      const denied = await conflicting.verify(code());
      assert.equal(denied.status, 403);
      assert.equal(((await denied.json()) as { code?: string }).code, "USER_BANNED");
      assert.equal(getUser("mfa").isBanned, true);
      assert.equal(ipHistory.length, 1);
    }
  }
  console.log("PASS: TOTP and backup codes run the deferred IP check");

  // 3. Discord exemptions survive the wait for the second factor, and only that one login.
  for (const id of ["bypass", "pack"]) {
    reset();
    ipHistory = [{ ...other, ipAddress: VPN_IP }];
    const vpn = new Browser(VPN_IP);
    assert.equal((await vpn.discord(id)).headers.get("location"), "/auth/2fa");
    assert.equal((await vpn.verify(totp())).status, 200);
    assert.deepEqual(await vpn.state(), { user: id, pending: false, exempt: false });
    assert.equal(getUser(id).isBanned, false);
    assert.equal(ipHistory.length, 1, "an exempt login must not be recorded");
  }
  reset();
  const reused = new Browser("192.0.2.90");
  await reused.discord("bypass");
  assert.deepEqual(await reused.state(), { user: null, pending: true, exempt: true });
  await reused.password("mfa");
  assert.deepEqual(await reused.state(), PENDING);
  console.log("PASS: Exempt Discord logins stay exempt, without leaking into another login");

  // 4. Accounts without 2FA are still checked at once.
  for (const method of methods) {
    reset();
    const browser = new Browser(SHARED_IP);
    await browser[method]("plain");
    assert.equal(getUser("plain").isBanned, true, `${method}: must still stop alts without 2FA`);
    assert.equal((await browser.state()).user, null);
  }
  console.log("PASS: Logins without 2FA keep the immediate IP check");

  // 5. An existing ban keeps its own reason.
  reset();
  Object.assign(getUser("mfa"), { isBanned: true, banReason: "staff decision" });
  const banned = new Browser(SHARED_IP);
  await banned.password("mfa");
  assert.equal((await banned.verify(totp())).status, 403);
  assert.equal((getUser("mfa") as FakeUser & { banReason?: string }).banReason, "staff decision");
  console.log("PASS: The deferred check does not overwrite an existing ban");
} finally {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await closeConfigWatchers();
}
