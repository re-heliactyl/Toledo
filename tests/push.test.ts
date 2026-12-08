import assert from "node:assert";
import * as pushModule from "../modules/push.ts";

interface SubscriptionRecord {
  id: string;
  userId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  notifyInbox: boolean;
  notifyServers: boolean;
  notifyBroadcasts: boolean;
}

interface MockRequest {
  session: { userinfo: { id: string } };
  query: Record<string, string>;
  body: Record<string, unknown>;
  get(name: string): string | undefined;
}

interface MockResponse {
  statusCode: number;
  jsonBody: unknown;
  status(code: number): this;
  json(data: unknown): this;
}

type RouteHandler = (req: MockRequest, res: MockResponse) => Promise<unknown> | unknown;

assert.strictEqual(pushModule.HeliactylModule.name, "Push");
assert.strictEqual(typeof pushModule.load, "function");
console.log("✔ Manifest validation passed");

const routes: Record<string, RouteHandler> = {};
function register(method: string) {
  return (path: string, ...handlers: RouteHandler[]): void => {
    const handler = handlers.at(-1);
    if (handler) routes[`${method} ${path}`] = handler;
  };
}
const mockApp = { get: register("GET"), post: register("POST"), patch: register("PATCH"), delete: register("DELETE") };

const ENDPOINT = "https://push.example.com/send/device-1";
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
    async updateMany(args: { where: { endpoint: string; userId: string }; data: Partial<SubscriptionRecord> }) {
      let count = 0;
      store = store.map((s) => {
        if (s.endpoint !== args.where.endpoint || s.userId !== args.where.userId) return s;
        count += 1;
        return { ...s, ...args.data };
      });
      return { count };
    },
    async deleteMany(args: { where: { endpoint: string; userId: string } }) {
      const before = store.length;
      store = store.filter((s) => !(s.endpoint === args.where.endpoint && s.userId === args.where.userId));
      return { count: before - store.length };
    },
  },
  notification: {
    async count() {
      return 0;
    },
  },
};

function mockReq(userId: string, input: { query?: Record<string, string>; body?: Record<string, unknown> }): MockRequest {
  return {
    session: { userinfo: { id: userId } },
    query: input.query ?? {},
    body: input.body ?? {},
    get: () => undefined,
  };
}

function mockRes(): MockResponse {
  return {
    statusCode: 200,
    jsonBody: null,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(data: unknown) {
      this.jsonBody = data;
      return this;
    },
  };
}

await pushModule.load(mockApp as never, mockDb as never);

for (const key of [
  "GET /api/v5/push/config",
  "GET /api/v5/push/subscriptions/current",
  "POST /api/v5/push/subscriptions",
  "PATCH /api/v5/push/subscriptions",
  "DELETE /api/v5/push/subscriptions",
  "POST /api/v5/push/test",
]) {
  assert.ok(routes[key], `${key} is registered`);
}
console.log("✔ Routes registered");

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
