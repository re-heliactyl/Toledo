import assert from "node:assert";
import * as pushModule from "../modules/push.ts";
import { isSafePushEndpoint, schemas } from "../handlers/validate.ts";
import loadConfig from "../handlers/config.ts";

interface SubscriptionRecord {
  id: string;
  userId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  userAgent?: string | null;
  notifyInbox: boolean;
  notifyServers: boolean;
  notifyBroadcasts: boolean;
  createdAt: Date;
}

interface MockRequest {
  session: { userinfo: { id: string } };
  sessionID: string;
  sessionStore: { get(sid: string, cb: (err: null, session: object) => void): void };
  query: Record<string, string>;
  body: Record<string, unknown>;
  ip?: string;
  headers?: Record<string, string>;
  socket?: { remoteAddress?: string };
  app?: { get(key: string): unknown };
  get(name: string): string | undefined;
}

interface MockResponse {
  statusCode: number;
  jsonBody: unknown;
  headers: Record<string, string>;
  headersSent: boolean;
  status(code: number): this;
  json(data: unknown): this;
  send(data: unknown): this;
  setHeader(name: string, value: string): void;
  getHeader(name: string): string | undefined;
  append(name: string, value: string | string[]): this;
  set(name: string, value: string): this;
}

type RouteHandler = (req: MockRequest, res: MockResponse, next?: (err?: unknown) => void) => Promise<unknown> | unknown;

assert.strictEqual(pushModule.HeliactylModule.name, "Push");
assert.strictEqual(typeof pushModule.load, "function");
assert.strictEqual(pushModule.MAX_PUSH_SUBSCRIPTIONS_PER_USER, 15);
console.log("✔ Manifest validation passed");

const routes: Record<string, RouteHandler> = {};
const routeChains: Record<string, RouteHandler[]> = {};
function register(method: string) {
  return (path: string, ...handlers: RouteHandler[]): void => {
    const key = `${method} ${path}`;
    routeChains[key] = handlers;
    const handler = handlers.at(-1);
    if (handler) routes[key] = handler;
  };
}
const mockApp = { get: register("GET"), post: register("POST"), patch: register("PATCH"), delete: register("DELETE") };

const ENDPOINT = "https://push.example.com/send/device-1";
let nextId = 2;
let clockMs = 1_700_000_000_000;
let store: SubscriptionRecord[] = [
  {
    id: "sub-1",
    userId: "user-1",
    endpoint: ENDPOINT,
    p256dh: "key",
    auth: "secret",
    notifyInbox: true,
    notifyServers: true,
    notifyBroadcasts: true,
    createdAt: new Date(clockMs),
  },
];

function pickPreferences(sub: SubscriptionRecord) {
  return { notifyInbox: sub.notifyInbox, notifyServers: sub.notifyServers, notifyBroadcasts: sub.notifyBroadcasts };
}

const mockDb = {
  pushSubscription: {
    async findUnique(args: { where: { endpoint: string } }) {
      const sub = store.find((s) => s.endpoint === args.where.endpoint);
      return sub ? { ...sub } : null;
    },
    async findMany(args: {
      where: { userId?: string; id?: { not?: string } };
      orderBy?: Array<{ createdAt?: "asc" | "desc"; id?: "asc" | "desc" }>;
      skip?: number;
    }) {
      let rows = store.filter((s) => {
        if (args.where.userId && s.userId !== args.where.userId) return false;
        if (args.where.id?.not && s.id === args.where.id.not) return false;
        return true;
      });
      if (args.orderBy) {
        rows = [...rows].sort((a, b) => {
          const timeDiff = b.createdAt.getTime() - a.createdAt.getTime();
          if (timeDiff !== 0) return timeDiff;
          return b.id.localeCompare(a.id);
        });
      }
      const offset = args.skip ?? 0;
      return rows.slice(offset).map((s) => ({ ...s }));
    },
    async upsert(args: {
      where: { endpoint: string };
      create: Omit<SubscriptionRecord, "id" | "createdAt" | "notifyInbox" | "notifyServers" | "notifyBroadcasts"> &
        Partial<Pick<SubscriptionRecord, "notifyInbox" | "notifyServers" | "notifyBroadcasts">>;
      update: Partial<SubscriptionRecord>;
    }) {
      const existingIndex = store.findIndex((s) => s.endpoint === args.where.endpoint);
      if (existingIndex >= 0) {
        store[existingIndex] = { ...store[existingIndex], ...args.update };
        return { ...store[existingIndex] };
      }
      clockMs += 1000;
      const created: SubscriptionRecord = {
        id: `sub-${nextId++}`,
        userId: args.create.userId,
        endpoint: args.create.endpoint,
        p256dh: args.create.p256dh,
        auth: args.create.auth,
        userAgent: args.create.userAgent ?? null,
        notifyInbox: args.create.notifyInbox ?? true,
        notifyServers: args.create.notifyServers ?? true,
        notifyBroadcasts: args.create.notifyBroadcasts ?? true,
        createdAt: new Date(clockMs),
      };
      store.push(created);
      return { ...created };
    },
    async updateMany(args: { where: { endpoint: string; userId: string }; data: Partial<SubscriptionRecord> }) {
      let count = 0;
      store = store.map((s) => {
        if (s.endpoint !== args.where.endpoint || s.userId !== args.where.userId) return s;
        count += 1;
        return { ...s, ...args.data };
      });
      return { count };
    },
    async deleteMany(args: { where: { endpoint?: string; userId?: string; id?: { in: string[] } } }) {
      const before = store.length;
      const idSet = args.where.id?.in ? new Set(args.where.id.in) : null;
      store = store.filter((s) => {
        if (args.where.userId && s.userId !== args.where.userId) return true;
        if (args.where.endpoint && s.endpoint !== args.where.endpoint) return true;
        if (idSet && !idSet.has(s.id)) return true;
        return false;
      });
      return { count: before - store.length };
    },
  },
  notification: {
    async count() {
      return 0;
    },
  },
};

function mockReq(userId: string, input: { query?: Record<string, string>; body?: Record<string, unknown>; ip?: string }): MockRequest {
  const ip = input.ip ?? "203.0.113.10";
  return {
    session: { userinfo: { id: userId } },
    sessionID: `sid-${userId}`,
    sessionStore: { get: (_sid, cb) => cb(null, {}) },
    query: input.query ?? {},
    body: input.body ?? {},
    ip,
    headers: {},
    socket: { remoteAddress: ip },
    app: { get: () => false },
    get: () => undefined,
  };
}

function mockRes(): MockResponse {
  return {
    statusCode: 200,
    jsonBody: null,
    headers: {},
    headersSent: false,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(data: unknown) {
      this.jsonBody = data;
      this.headersSent = true;
      return this;
    },
    send(data: unknown) {
      this.jsonBody = data;
      this.headersSent = true;
      return this;
    },
    setHeader(name: string, value: string) {
      this.headers[name.toLowerCase()] = value;
    },
    getHeader(name: string) {
      return this.headers[name.toLowerCase()];
    },
    append(name: string, value: string | string[]) {
      const key = name.toLowerCase();
      const next = Array.isArray(value) ? value.join(", ") : value;
      this.headers[key] = this.headers[key] ? `${this.headers[key]}, ${next}` : next;
      return this;
    },
    set(name: string, value: string) {
      this.headers[name.toLowerCase()] = value;
      return this;
    },
  };
}

await pushModule.load(mockApp as never, mockDb as never);

const expectedRoutes = [
  "GET /api/v5/push/config",
  "GET /api/v5/push/subscriptions/current",
  "POST /api/v5/push/subscriptions",
  "PATCH /api/v5/push/subscriptions",
  "DELETE /api/v5/push/subscriptions",
  "POST /api/v5/push/test",
];

for (const key of expectedRoutes) {
  assert.ok(routes[key], `${key} is registered`);
  assert.strictEqual(routeChains[key].length, 4, `${key} includes session, rateLimit, validate, and handler`);
}
assert.notStrictEqual(
  routeChains["POST /api/v5/push/test"][1],
  routeChains["POST /api/v5/push/subscriptions"][1],
  "POST /api/v5/push/test uses a dedicated strict rate limiter",
);
console.log("✔ Routes registered with rate limiters");

// Verify strict rate limit triggers 429 on POST /api/v5/push/test after 5 requests.
const testLimiter = routeChains["POST /api/v5/push/test"][1];
let testLimiterAllowed = 0;
let testLimiterBlockedStatus = 0;
for (let i = 0; i < 6; i += 1) {
  const limitRes = mockRes();
  let nextCalled = false;
  let nextError: unknown = null;
  await new Promise<void>((resolve) => {
    const wrappedRes: MockResponse = {
      ...limitRes,
      status(code: number) {
        limitRes.status(code);
        return this;
      },
      json(data: unknown) {
        limitRes.json(data);
        resolve();
        return this;
      },
      send(data: unknown) {
        limitRes.send(data);
        resolve();
        return this;
      },
      setHeader(name: string, value: string) {
        limitRes.setHeader(name, value);
      },
      getHeader(name: string) {
        return limitRes.getHeader(name);
      },
      append(name: string, value: string | string[]) {
        limitRes.append(name, value);
        return this;
      },
      set(name: string, value: string) {
        limitRes.set(name, value);
        return this;
      },
    };
    void testLimiter(mockReq("user-1", { ip: "198.51.100.42" }), wrappedRes, (err?: unknown) => {
      nextError = err ?? null;
      nextCalled = !err;
      resolve();
    });
  });
  assert.strictEqual(nextError, null, `rate limiter should not error: ${String(nextError)}`);
  if (nextCalled) {
    testLimiterAllowed += 1;
  } else {
    testLimiterBlockedStatus = limitRes.statusCode;
  }
}
assert.strictEqual(testLimiterAllowed, 5);
assert.strictEqual(testLimiterBlockedStatus, 429);
console.log("✔ Strict rate limit enforced on /api/v5/push/test");

// The owner sees its device preferences.
let res = mockRes();
await routes["GET /api/v5/push/subscriptions/current"](mockReq("user-1", { query: { endpoint: ENDPOINT } }), res);
assert.deepStrictEqual(res.jsonBody, { subscribed: true, preferences: pickPreferences(store[0]) });

// Another account never sees or changes it.
res = mockRes();
await routes["GET /api/v5/push/subscriptions/current"](mockReq("user-2", { query: { endpoint: ENDPOINT } }), res);
assert.deepStrictEqual(res.jsonBody, { subscribed: false });

res = mockRes();
await routes["PATCH /api/v5/push/subscriptions"](
  mockReq("user-2", { body: { endpoint: ENDPOINT, notifyServers: false } }),
  res,
);
assert.strictEqual(res.statusCode, 404);
assert.strictEqual(store[0].notifyServers, true);
console.log("✔ Subscriptions are scoped to their account");

res = mockRes();
await routes["PATCH /api/v5/push/subscriptions"](
  mockReq("user-1", { body: { endpoint: ENDPOINT, notifyServers: false } }),
  res,
);
assert.strictEqual(res.statusCode, 200);
assert.strictEqual(store[0].notifyServers, false);
assert.strictEqual(store[0].notifyInbox, true);
console.log("✔ Preferences update");

await routes["DELETE /api/v5/push/subscriptions"](mockReq("user-2", { body: { endpoint: ENDPOINT } }), mockRes());
assert.strictEqual(store.length, 1);
await routes["DELETE /api/v5/push/subscriptions"](mockReq("user-1", { body: { endpoint: ENDPOINT } }), mockRes());
assert.strictEqual(store.length, 0);
console.log("✔ Unsubscribe");

// Cap active subscriptions per user (15), evicting oldest while keeping newest & other users intact.
const liveConfig = loadConfig("./config.toml") as {
  pwa?: { vapid_public_key?: string; vapid_private_key?: string; vapid_subject?: string };
};
const previousPwa = liveConfig.pwa;
liveConfig.pwa = {
  vapid_public_key: "test-public-key",
  vapid_private_key: "test-private-key",
  vapid_subject: "mailto:push-test@example.com",
};
try {
  // Seed another user's subscription to ensure eviction is strictly per-user.
  await routes["POST /api/v5/push/subscriptions"](
    mockReq("user-other", {
      body: {
        endpoint: "https://push.example.com/send/other-user",
        keys: { p256dh: "p256dhKey", auth: "authKey" },
      },
    }),
    mockRes(),
  );

  const totalToCreate = pushModule.MAX_PUSH_SUBSCRIPTIONS_PER_USER + 3;
  for (let i = 1; i <= totalToCreate; i += 1) {
    const createRes = mockRes();
    await routes["POST /api/v5/push/subscriptions"](
      mockReq("user-cap", {
        body: {
          endpoint: `https://push.example.com/send/cap-${i}`,
          keys: { p256dh: "p256dhKey", auth: "authKey" },
        },
      }),
      createRes,
    );
    assert.strictEqual(createRes.statusCode, 201);
  }

  const capUserSubs = store.filter((s) => s.userId === "user-cap");
  assert.strictEqual(capUserSubs.length, pushModule.MAX_PUSH_SUBSCRIPTIONS_PER_USER);
  // Oldest 3 (cap-1, cap-2, cap-3) were evicted; cap-4..cap-18 remain.
  assert.strictEqual(
    capUserSubs.some((s) => s.endpoint === "https://push.example.com/send/cap-1"),
    false,
  );
  assert.strictEqual(
    capUserSubs.some((s) => s.endpoint === "https://push.example.com/send/cap-3"),
    false,
  );
  assert.strictEqual(
    capUserSubs.some((s) => s.endpoint === "https://push.example.com/send/cap-4"),
    true,
  );
  assert.strictEqual(
    capUserSubs.some((s) => s.endpoint === `https://push.example.com/send/cap-${totalToCreate}`),
    true,
  );
  // Other user's subscription was untouched.
  assert.strictEqual(
    store.some((s) => s.userId === "user-other" && s.endpoint === "https://push.example.com/send/other-user"),
    true,
  );
} finally {
  liveConfig.pwa = previousPwa;
}
console.log("✔ Subscription cap evicts oldest per user");

// SSRF protection on pushEndpointField
const allowedEndpoints = [
  "https://push.example.com/send/device-1",
  "https://fcm.googleapis.com/fcm/send/abc123",
  "https://updates.push.services.mozilla.com/wpush/v2/token",
  "https://web.push.apple.com/QBS/token",
];
for (const endpoint of allowedEndpoints) {
  assert.strictEqual(isSafePushEndpoint(endpoint), true, `should allow ${endpoint}`);
  assert.strictEqual(schemas.pushEndpointBody.safeParse({ endpoint }).success, true, `schema should allow ${endpoint}`);
}

const blockedEndpoints = [
  "http://push.example.com/send/insecure",
  "https://127.0.0.1/send",
  "https://localhost/send",
  "https://localhost./send",
  "https://sub.localhost/send",
  "https://10.0.0.1/send",
  "https://172.16.0.5/send",
  "https://192.168.1.10/send",
  "https://169.254.169.254/latest/meta-data/",
  "https://100.64.0.1/send",
  "https://0.0.0.0/send",
  "https://[::1]/send",
  "https://[::ffff:127.0.0.1]/send",
  "https://[::ffff:169.254.169.254]/latest/meta-data/",
  "https://[fe80::1]/send",
  "https://[fc00::1]/send",
  "https://[fd12:3456::1]/send",
  "https://metadata.google.internal/computeMetadata/v1/",
  "https://metadata.goog/computeMetadata/v1/",
  "https://printer.local/send",
  "https://redis/send",
  "https://user:pass@push.example.com/send",
];
for (const endpoint of blockedEndpoints) {
  assert.strictEqual(isSafePushEndpoint(endpoint), false, `should block ${endpoint}`);
  assert.strictEqual(schemas.pushEndpointBody.safeParse({ endpoint }).success, false, `schema should block ${endpoint}`);
  assert.strictEqual(schemas.pushEndpointQuery.safeParse({ endpoint }).success, false, `query schema should block ${endpoint}`);
}
console.log("✔ SSRF protection rejects private, loopback, link-local, and metadata endpoints");

res = mockRes();
await routes["GET /api/v5/push/config"](mockReq("user-1", {}), res);
const config = res.jsonBody as { enabled: boolean; publicKey: string | null };
assert.strictEqual(typeof config.enabled, "boolean");
assert.strictEqual(config.enabled, config.publicKey !== null);
console.log("✔ Config");

// Lock screen copy: a title naming the event, a body saying what happened.
const { describeInbox } = await import("../handlers/pushPollers.ts");
assert.strictEqual(describeInbox("user:logout", "Signed out"), null);
assert.deepStrictEqual(describeInbox("ticket_reply", "New reply on ticket #ab12cd34"), {
  title: "Support replied",
  body: "New reply on ticket #ab12cd34. Tap to read it.",
  url: "/support",
});
const signIn = describeInbox("user:auth", "Sign in with Discord");
assert.ok(signIn && signIn.title === "New sign-in" && signIn.body.startsWith("Sign in with Discord."));
assert.strictEqual(describeInbox("something:new", "Done!")?.body, "Done!");
console.log("✔ Push copy");
