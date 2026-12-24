import assert from "node:assert/strict";
import crypto from "node:crypto";
import { once } from "node:events";
import express from "express";
import session from "express-session";
import { closeConfigWatchers } from "../handlers/config.ts";
import { generateOpenApiSpec } from "../handlers/openapi.ts";
import { load } from "../modules/auth_desktop.ts";

interface CreatedToken {
  userId: string;
  token: string;
  type: string;
  expiresAt: Date;
}

const tokens: CreatedToken[] = [];
const user = {
  id: "desktop-http-user",
  username: "desktop_user",
  email: "desktop@example.com",
  isBanned: false,
};
const db = {
  authToken: {
    async create({ data }: { data: CreatedToken }) {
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

const app = express();
app.use(express.json({ limit: "500kb" }));
app.use(express.text({ limit: "5mb", type: "text/plain" }));
app.use(session({ secret: "desktop-consent-http-test", resave: false, saveUninitialized: false }));
app.use((req, _res, next) => {
  Object.assign(req.session, { userinfo: user, sessionIp: "127.0.0.1" });
  next();
});

await load(app, db as unknown as Parameters<typeof load>[1]);
const server = app.listen(0, "127.0.0.1");

try {
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const verifier = "verifier_abcdefghijklmnopqrstuvwxyz_0123456789";
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const state = "state_1234567890abcdef";

  async function startConsent() {
    const query = new URLSearchParams({
      provider: "passkey",
      port: "45123",
      state,
      code_challenge: challenge,
    });
    const start = await fetch(`${baseUrl}/auth/desktop/start?${query}`, { redirect: "manual" });
    assert.equal(start.status, 302);
    const cookie = start.headers.get("set-cookie")?.split(";")[0];
    assert.ok(cookie);
    const consent = await fetch(`${baseUrl}/auth/desktop/complete`, { headers: { cookie } });
    assert.equal(consent.status, 200);
    const html = await consent.text();
    assert.match(html, /<form method="POST" action="\/auth\/desktop\/complete">/);
    const nonce = html.match(/name="nonce" value="([^"]+)"/)?.[1];
    assert.ok(nonce);
    return { cookie, nonce };
  }

  async function submit(cookie: string, body: string, contentType = "application/x-www-form-urlencoded", site = "same-origin") {
    return fetch(`${baseUrl}/auth/desktop/complete`, {
      method: "POST",
      redirect: "manual",
      headers: { cookie, "content-type": contentType, "sec-fetch-site": site },
      body,
    });
  }

  function assertHandoff(response: Response, tokenIndex: number) {
    assert.equal(response.status, 302);
    const location = response.headers.get("location");
    assert.ok(location);
    const callback = new URL(location);
    assert.equal(callback.origin, "http://127.0.0.1:45123");
    assert.equal(callback.pathname, "/callback");
    assert.equal(callback.searchParams.get("state"), state);
    const code = callback.searchParams.get("code");
    assert.ok(code);
    assert.match(code, /^[a-f0-9]{64}$/);
    assert.equal(tokens.length, tokenIndex + 1);
    const token = tokens[tokenIndex];
    assert.equal(token.token, crypto.createHash("sha256").update(code).digest("hex"));
    assert.equal(token.type, `desktop:${challenge}`);
    assert.equal(token.userId, user.id);
    assert.ok(token.expiresAt.getTime() > Date.now());
    assert.ok(token.expiresAt.getTime() <= Date.now() + 120_000);
  }

  const form = await startConsent();
  const encodedBody = new URLSearchParams({ nonce: form.nonce }).toString();
  assertHandoff(await submit(form.cookie, encodedBody), 0);
  const replay = await submit(form.cookie, encodedBody);
  assert.equal(replay.status, 302);
  assert.equal(replay.headers.get("location"), "/auth?error=desktop_session_expired");
  assert.equal(tokens.length, 1);
  console.log("PASS: Registered middleware accepts HTML consent POST and consumes the PKCE handoff session");

  const invalid = await startConsent();
  const rejected = await submit(invalid.cookie, new URLSearchParams({ nonce: "x".repeat(invalid.nonce.length) }).toString());
  assert.equal(rejected.status, 403);
  assert.match(await rejected.text(), /Invalid or expired desktop consent/);
  assert.equal(tokens.length, 1);

  const missing = await startConsent();
  assert.equal((await submit(missing.cookie, "")).status, 400);
  assert.equal(tokens.length, 1);
  console.log("PASS: Invalid and missing HTML consent nonces cannot mint codes");

  const crossSite = await startConsent();
  assert.equal((await submit(crossSite.cookie, new URLSearchParams({ nonce: crossSite.nonce }).toString(), undefined, "cross-site")).status, 403);
  assert.equal(tokens.length, 1);
  console.log("PASS: URL-encoded consent retains same-origin protection");

  const json = await startConsent();
  assertHandoff(await submit(json.cookie, JSON.stringify({ nonce: json.nonce }), "application/json"), 1);
  console.log("PASS: Registered middleware preserves JSON consent clients");

  const spec = generateOpenApiSpec({ version: "11.1.0" });
  const body = spec.paths?.["/auth/desktop/complete"]?.post?.requestBody;
  assert.ok(body && "content" in body);
  assert.deepEqual(Object.keys(body.content).sort(), ["application/json", "application/x-www-form-urlencoded"]);
  assert.deepEqual(body.content["application/json"], body.content["application/x-www-form-urlencoded"]);
  console.log("PASS: OpenAPI documents both consent request content types with the same schema");
} finally {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await closeConfigWatchers();
}
