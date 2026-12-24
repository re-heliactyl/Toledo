import assert from "node:assert/strict";
import crypto from "node:crypto";
import { once } from "node:events";
import express from "express";
import session from "express-session";
import { closeConfigWatchers } from "../handlers/config.ts";
import { createSessionIpCheck } from "../handlers/sessionIpCheck.ts";
import { load as loadDesktop } from "../modules/auth_desktop.ts";
import { load as loadPwa } from "../modules/auth_pwa.ts";

const VICTIM_IP = "198.51.100.21";
const ATTACKER_IP = "203.0.113.50";

const user = {
  id: "victim-user",
  username: "victim",
  email: "victim@example.com",
  isBanned: false,
};
const tokens: { type: string }[] = [];
const db = {
  authToken: {
    async create({ data }: { data: { type: string } }) {
      tokens.push(data);
      return data;
    },
  },
  user: {
    async findUnique() {
      return user;
    },
  },
};

const challenge = crypto.createHash("sha256").update("v".repeat(43)).digest("base64url");
const store = new session.MemoryStore();
const app = express();
app.set("trust proxy", true);
app.use(session({ store, secret: "session-ip-handoff-test", resave: false, saveUninitialized: false }));
app.use(createSessionIpCheck());

// Signs the victim in and opens both handoffs, bound to the caller address.
app.get("/auth/test-login", (req, res) => {
  Object.assign(req.session, {
    userinfo: user,
    ...(req.query.unbound ? {} : { sessionIp: req.ip }),
    vpnBypassed: Boolean(req.query.bypass),
    desktopAuth: {
      port: 45123,
      state: "state_1234567890abcdef",
      codeChallenge: challenge,
      provider: "passkey",
      createdAt: Date.now(),
    },
    pwaAuth: { codeChallenge: challenge, pairingCode: "482917", handoff: true, createdAt: Date.now() },
  });
  res.sendStatus(204);
});

await loadDesktop(app, db as unknown as Parameters<typeof loadDesktop>[1]);
await loadPwa(app, db as unknown as Parameters<typeof loadPwa>[1]);
const server = app.listen(0, "127.0.0.1");

try {
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  async function login(ip: string, query = ""): Promise<string> {
    const response = await fetch(`${baseUrl}/auth/test-login${query}`, { headers: { "x-forwarded-for": ip } });
    const cookie = response.headers.get("set-cookie")?.split(";")[0];
    assert.ok(cookie);
    return cookie;
  }

  function request(path: string, cookie: string, ip: string, nonce?: string) {
    return fetch(`${baseUrl}${path}`, {
      redirect: "manual",
      headers: {
        cookie,
        "x-forwarded-for": ip,
        ...(nonce
          ? { "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" }
          : {}),
      },
      ...(nonce ? { method: "POST", body: new URLSearchParams({ nonce }).toString() } : {}),
    });
  }

  async function readNonce(path: string, cookie: string, ip: string): Promise<string> {
    const page = await request(path, cookie, ip);
    assert.equal(page.status, 200);
    const nonce = (await page.text()).match(/name="nonce" value="([^"]+)"/)?.[1];
    assert.ok(nonce);
    return nonce;
  }

  async function sessionCount(): Promise<number> {
    return new Promise((resolve, reject) => {
      store.length((error, length) => (error ? reject(error) : resolve(length ?? 0)));
    });
  }

  async function assertRejected(response: Response, tokenCount: number, reason: string) {
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("location"), `/auth?error=${reason}`);
    assert.equal(tokens.length, tokenCount, "No handoff code may be created");
    assert.equal(await sessionCount(), 0, "The replayed session must be destroyed");
  }

  for (const path of ["/auth/desktop/complete", "/auth/pwa/complete"]) {
    const before = tokens.length;

    // Express also matches other letter cases and a trailing slash.
    for (const variant of [path, `${path}/`, path.toUpperCase()]) {
      await assertRejected(await request(variant, await login(VICTIM_IP), ATTACKER_IP), before, "ip_changed");

      const cookie = await login(VICTIM_IP);
      const nonce = await readNonce(path, cookie, VICTIM_IP);
      await assertRejected(await request(variant, cookie, ATTACKER_IP, nonce), before, "ip_changed");
    }
    console.log(`PASS: ${path} rejects a session replayed from another address`);

    await assertRejected(await request(path, await login(VICTIM_IP, "?unbound=1"), ATTACKER_IP), before, "session_expired");
    console.log(`PASS: ${path} rejects a session without a bound address`);

    const allowed = [
      { login: VICTIM_IP, consent: VICTIM_IP, query: "" },
      { login: "2001:db8:1:2::a", consent: "2001:db8:1:2::b", query: "" },
      { login: VICTIM_IP, consent: ATTACKER_IP, query: "?bypass=1" },
    ];
    for (const [index, entry] of allowed.entries()) {
      const cookie = await login(entry.login, entry.query);
      const nonce = await readNonce(path, cookie, entry.consent);
      const response = await request(path, cookie, entry.consent, nonce);
      assert.ok(response.status === 200 || response.headers.get("location")?.includes("code="));
      assert.equal(tokens.length, before + index + 1);
      await new Promise<void>((resolve) => store.clear(() => resolve()));
    }
    console.log(`PASS: ${path} still works for the same address, the same IPv6 /64 and VPN bypass users`);
  }
} finally {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  await closeConfigWatchers();
}
