import assert from "node:assert/strict";
import { once } from "node:events";
import express from "express";
import session from "express-session";
import { closeConfigWatchers } from "../handlers/config.ts";
import { generateOpenApiSpec } from "../handlers/openapi.ts";
import { skyport } from "../handlers/skyportRuntime.ts";
import { load } from "../modules/auth.ts";

interface TokenRow {
  token: string;
  type: string;
  userId: string;
  usedAt: Date | null;
  expiresAt: Date;
}

function makeUser(id: string, username: string, discordId: string, skyportId: number) {
  return {
    id,
    username,
    email: `${username}@example.com`,
    discordId,
    skyportId,
    twoFactorEnabled: false,
    isBanned: false,
  };
}

const eve = makeUser("user-eve", "eve<b>", "discord-eve", 1);
const pat = makeUser("user-pat", "pat", "discord-pat", 2);
const users = [eve, pat];
const tokens = new Map<string, TokenRow>();
const ipHistory: Array<{ ipAddress: string; discordId: string; userId: string }> = [];

function addToken(token: string, expiresInMs = 600_000): void {
  tokens.set(token, {
    token,
    type: "magic",
    userId: eve.id,
    usedAt: null,
    expiresAt: new Date(Date.now() + expiresInMs),
  });
}

const db = {
  user: {
    async findUnique({ where }: { where: { id?: string } }) {
      return users.find((user) => user.id === where.id) ?? null;
    },
    async update({ where, data }: { where: { id: string }; data: Record<string, unknown> }) {
      return Object.assign(users.find((user) => user.id === where.id) ?? {}, data);
    },
  },
  authToken: {
    async findUnique({ where }: { where: { token: string } }) {
      return tokens.get(where.token) ?? null;
    },
    async updateMany({ where }: { where: { token: string } }) {
      const row = tokens.get(where.token);
      if (!row || row.usedAt || row.expiresAt <= new Date()) return { count: 0 };
      row.usedAt = new Date();
      return { count: 1 };
    },
  },
  antiVpnAllowlist: {
    async findFirst() {
      return null;
    },
    async findMany() {
      return [];
    },
  },
  ipHistory: {
    async findFirst({ where }: { where: { ipAddress?: string; NOT: { discordId: string } } }) {
      return (
        ipHistory.find(
          (row) => row.ipAddress === where.ipAddress && row.discordId !== where.NOT.discordId,
        ) ?? null
      );
    },
    async upsert({ create }: { create: { ipAddress: string; discordId: string; userId: string } }) {
      ipHistory.push(create);
      return create;
    },
  },
  notification: {
    async create() {
      return {};
    },
  },
};

// Fake panel: no request may leave the process.
Object.assign(skyport.application.users, {
  get: async (id: number) => ({
    object: "user",
    attributes: { id, name: "Panel User", email: "panel@example.com" },
  }),
});
Object.assign(skyport.application.servers, { listByUser: async () => [] });

const app = express();
app.use(express.json());
app.use(session({ secret: "magic-login-test", resave: false, saveUninitialized: false }));
app.get("/test/sign-in-pat", (req, res) => {
  Object.assign(req.session, { userinfo: { id: pat.id, username: pat.username, email: pat.email } });
  res.json({});
});
app.get("/test/whoami", (req, res) => {
  const current = req.session as unknown as { userinfo?: { id: string } };
  res.json({ id: current.userinfo?.id ?? null });
});

await load(app, db as unknown as Parameters<typeof load>[1]);
const server = app.listen(0, "127.0.0.1");

try {
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const readCookie = (response: Response): string | undefined =>
    response.headers.get("set-cookie")?.split(";")[0];

  async function signInPat(): Promise<string> {
    const cookie = readCookie(await fetch(`${baseUrl}/test/sign-in-pat`));
    assert.ok(cookie);
    return cookie;
  }

  async function whoami(cookie: string): Promise<string | null> {
    const response = await fetch(`${baseUrl}/test/whoami`, { headers: { cookie } });
    return ((await response.json()) as { id: string | null }).id;
  }

  function openLink(token: string, cookie?: string): Promise<Response> {
    return fetch(`${baseUrl}/auth/magic-login?token=${token}`, {
      redirect: "manual",
      headers: cookie ? { cookie } : {},
    });
  }

  function confirm(cookie: string, nonce: string, site = "same-origin"): Promise<Response> {
    return fetch(`${baseUrl}/auth/magic-login`, {
      method: "POST",
      redirect: "manual",
      headers: {
        cookie,
        "content-type": "application/x-www-form-urlencoded",
        "sec-fetch-site": site,
      },
      body: new URLSearchParams({ nonce }).toString(),
    });
  }

  function assertUntouched(token: string): void {
    assert.equal(tokens.get(token)?.usedAt, null, "token must not be consumed");
    assert.deepEqual(ipHistory, [], "no IP may be recorded");
    assert.ok(users.every((user) => !user.isBanned), "nobody may be banned");
  }

  // Opening the link while signed in as somebody else
  addToken("token-a");
  const patCookie = await signInPat();
  const page = await openLink("token-a", patCookie);
  assert.equal(page.status, 200, "GET must render a confirmation page, not sign in");
  assert.equal(page.headers.get("x-frame-options"), "DENY");
  assert.equal(page.headers.get("cache-control"), "no-store");
  assertUntouched("token-a");
  assert.equal(await whoami(patCookie), pat.id, "GET must not replace the signed-in account");
  const html = await page.text();
  assert.match(html, /eve&lt;b&gt;/, "the page must name the (escaped) target account");
  assert.match(html, /pat@example\.com/, "the page must name the current account");
  assert.ok(!html.includes("token-a"), "the token must stay in the server-side session");
  const nonce = html.match(/name="nonce" value="([^"]+)"/)?.[1];
  assert.ok(nonce);
  console.log("PASS: Opening a magic link changes neither the session, the token nor IpHistory");

  // Cookie-less load, such as an embedded image or a mail scanner
  assert.equal((await openLink("token-a")).status, 200);
  assertUntouched("token-a");
  console.log("PASS: Cookie-less load has no side effects");

  // Forged confirmations
  assert.equal((await confirm(await signInPat(), nonce)).status, 403, "nonce is bound to one session");
  assert.equal((await confirm(patCookie, "x".repeat(nonce.length))).status, 403);
  for (const site of ["cross-site", "same-site"]) {
    const retry = await openLink("token-a", patCookie);
    const retryNonce = (await retry.text()).match(/name="nonce" value="([^"]+)"/)?.[1];
    assert.ok(retryNonce);
    assert.equal((await confirm(patCookie, retryNonce, site)).status, 403);
  }
  assertUntouched("token-a");
  assert.equal(await whoami(patCookie), pat.id);
  console.log("PASS: Confirmation requires the nonce of the same browser session and origin");

  // Token that expires between the page and the confirmation
  addToken("token-expiring");
  const expiring = await openLink("token-expiring", patCookie);
  const expiringNonce = (await expiring.text()).match(/name="nonce" value="([^"]+)"/)?.[1];
  assert.ok(expiringNonce);
  addToken("token-expiring", -1);
  assert.equal((await confirm(patCookie, expiringNonce)).status, 400);
  assert.equal(await whoami(patCookie), pat.id);
  assert.equal((await openLink("token-expiring", patCookie)).status, 400);
  console.log("PASS: Expired links are rejected on both steps");

  // Legitimate sign-in in a fresh browser
  const fresh = await openLink("token-a");
  const freshCookie = readCookie(fresh);
  const freshNonce = (await fresh.text()).match(/name="nonce" value="([^"]+)"/)?.[1];
  assert.ok(freshCookie && freshNonce);
  const confirmed = await confirm(freshCookie, freshNonce);
  assert.equal(confirmed.status, 302);
  assert.equal(confirmed.headers.get("location"), "/dashboard");
  const signedInCookie = readCookie(confirmed);
  assert.ok(signedInCookie && signedInCookie !== freshCookie, "session ID must be regenerated");
  assert.equal(await whoami(signedInCookie), eve.id);
  assert.ok(tokens.get("token-a")?.usedAt);
  assert.equal(ipHistory.length, 1);
  assert.equal(ipHistory[0]?.discordId, eve.discordId);
  console.log("PASS: Confirmed sign-in consumes the token, records the IP and signs in");

  const paths = generateOpenApiSpec({ version: "11.1.0" }).paths?.["/auth/magic-login"];
  assert.ok(paths?.get && paths.post, "both steps must be documented");
  console.log("PASS: OpenAPI documents the confirmation step");
} finally {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  await closeConfigWatchers();
}
