import assert from "node:assert";
import bcrypt from "bcrypt";
import * as authModule from "../modules/auth.ts";

interface MockSession {
  magicLogin?: { token: string; nonce: string };
  twoFactorPending?: boolean;
  twoFactorUserId?: string;
  userinfo?: unknown;
  skyport?: unknown;
  pterodactyl?: unknown;
}

interface MockRequest {
  body?: Record<string, unknown>;
  query?: Record<string, string>;
  session: MockSession;
  headers: Record<string, string>;
  path: string;
}

interface MockResponse {
  statusCode?: number;
  status(code: number): this;
  json(data: unknown): this;
  redirect?(url: string): this;
}

type RouteHandler = (req: MockRequest, res: MockResponse) => Promise<unknown> | unknown;

// 1. Manifest validation
assert.strictEqual(authModule.HeliactylModule.name, "Authentication");
assert.strictEqual(authModule.HeliactylModule.version, "1.3.0");
console.log("PASS: Manifest validation passed");

(async () => {
  const routes: Record<string, RouteHandler> = {};
  const middlewares: unknown[] = [];
  const mockApp = {
    use(fn: unknown): void {
      middlewares.push(fn);
    },
    post(path: string, ...handlers: RouteHandler[]): void {
      const last = handlers[handlers.length - 1];
      if (last) routes["POST " + path] = last;
    },
    get(path: string, ...handlers: RouteHandler[]): void {
      const last = handlers[handlers.length - 1];
      if (last) routes["GET " + path] = last;
    },
    delete(path: string, ...handlers: RouteHandler[]): void {
      const last = handlers[handlers.length - 1];
      if (last) routes["DELETE " + path] = last;
    },
  };

  const passwordHash = await bcrypt.hash("secret123", 10);

  const mockDb = {
    user: {
      findUnique({ where }: { where: { email?: string; id?: string } }) {
        if (where.email === "2fa-user@example.com") {
          return Promise.resolve({
            id: "user-2fa-1",
            username: "twofa_user",
            email: "2fa-user@example.com",
            password: passwordHash,
            twoFactorEnabled: true,
            discordId: null,
            skyportId: 101,
            isBanned: false,
          });
        }
        if (where.email === "normal-user@example.com") {
          return Promise.resolve({
            id: "user-normal-1",
            username: "normal_user",
            email: "normal-user@example.com",
            password: passwordHash,
            twoFactorEnabled: false,
            discordId: null,
            skyportId: 102,
            isBanned: false,
          });
        }
        if (where.id === "user-2fa-1") {
          return Promise.resolve({
            id: "user-2fa-1",
            username: "twofa_user",
            email: "2fa-user@example.com",
            twoFactorEnabled: true,
            discordId: null,
            skyportId: 101,
            isBanned: false,
          });
        }
        return Promise.resolve(null);
      },
      update: () => Promise.resolve({}),
    },
    authToken: {
      findUnique({ where }: { where: { token?: string } }) {
        if (where.token === "valid-magic-2fa") {
          return Promise.resolve({
            token: "valid-magic-2fa",
            type: "magic",
            userId: "user-2fa-1",
            usedAt: null,
            expiresAt: new Date(Date.now() + 600000),
          });
        }
        return Promise.resolve(null);
      },
      updateMany({ where }: { where: { token?: string } }) {
        if (where.token === "valid-magic-2fa") {
          return Promise.resolve({ count: 1 });
        }
        return Promise.resolve({ count: 0 });
      },
    },
    notification: {
      create: () => Promise.resolve({}),
    },
  };

  await authModule.load(
    mockApp as unknown as Parameters<typeof authModule.load>[0],
    mockDb as unknown as Parameters<typeof authModule.load>[1],
  );

  // Assert dead middleware is completely removed
  assert.strictEqual(middlewares.length, 0, "No dead middleware should be registered with app.use");
  console.log("PASS: Dead req.login middleware removal verified");

  // Test 1: POST /auth/login with 2FA enabled
  const loginHandler = routes["POST /auth/login"];
  assert.ok(loginHandler, "POST /auth/login handler must exist");

  const req1: MockRequest = {
    body: { email: "2fa-user@example.com", password: "secret123" },
    session: {},
    headers: { "user-agent": "test-agent" },
    path: "/auth/login",
  };
  let jsonRes1: unknown = null;
  const res1: MockResponse = {
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(data: unknown) {
      jsonRes1 = data;
      return this;
    },
  };

  await loginHandler(req1, res1);
  assert.strictEqual(req1.session.twoFactorPending, true, "twoFactorPending must be true");
  assert.strictEqual(req1.session.twoFactorUserId, "user-2fa-1", "twoFactorUserId must match user.id");
  assert.strictEqual(req1.session.userinfo, undefined, "userinfo must NOT be set when 2FA is pending");
  assert.strictEqual(req1.session.skyport, undefined, "skyport session must NOT be set when 2FA is pending");
  assert.strictEqual(req1.session.pterodactyl, undefined, "legacy panel session must NOT be set when 2FA is pending");
  assert.deepStrictEqual(jsonRes1, { requires2FA: true, twoFactorPending: true }, "Must return requires2FA response");
  console.log("PASS: POST /auth/login halts and sets twoFactorPending when user has 2FA enabled");

  // Test 2: POST /auth/magic-login (confirmed sign-in) with 2FA enabled
  const magicHandler = routes["POST /auth/magic-login"];
  assert.ok(magicHandler, "POST /auth/magic-login handler must exist");

  const req2: MockRequest = {
    body: { nonce: "magic-nonce" },
    session: { magicLogin: { token: "valid-magic-2fa", nonce: "magic-nonce" } },
    headers: { "user-agent": "test-agent" },
    path: "/auth/magic-login",
  };
  let redirectUrl2: string | null = null;
  const res2: MockResponse = {
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(_data: unknown) {
      return this;
    },
    redirect(url: string) {
      redirectUrl2 = url;
      return this;
    },
  };

  await magicHandler(req2, res2);
  assert.strictEqual(req2.session.twoFactorPending, true, "twoFactorPending must be true for magic login");
  assert.strictEqual(req2.session.twoFactorUserId, "user-2fa-1", "twoFactorUserId must match user.id for magic login");
  assert.strictEqual(req2.session.userinfo, undefined, "userinfo must NOT be set for magic login when 2FA pending");
  assert.strictEqual(redirectUrl2, "/auth/2fa", "Must redirect to /auth/2fa");
  console.log("PASS: POST /auth/magic-login halts and redirects to /auth/2fa when user has 2FA enabled");

  console.log("ALL TESTS PASSED SUCCESSFULLY");
})().catch((err: unknown) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
