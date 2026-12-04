import assert from "node:assert";
import geoip from "geoip-lite";
import * as sessionsModule from "../modules/sessions.ts";

interface SessionItem {
  id: string;
  isCurrent: boolean;
  location: { country?: string; city?: string } | null;
}

interface SessionsResponse {
  sessions?: SessionItem[];
  statusCode?: number;
}

interface MockRequest {
  sessionID: string;
  session: {
    sessionIp: string;
    userAgent: string;
    createdAt: number;
    lastActivity: number;
    userinfo: { id: string };
    save(cb: () => void): void;
  };
  sessionStore: {
    db: {
      all(
        query: string,
        params: unknown,
        cb: (err: Error | null, rows: Array<{ sid: string; expired: number; sess: string }>) => void,
      ): void;
    };
  };
  headers: Record<string, string>;
}

interface MockResponse {
  json(data: unknown): void;
  status(code: number): { json(data: unknown): void };
}

type RouteHandler = (req: MockRequest, res: MockResponse) => Promise<unknown> | unknown;

interface RegisteredRoute {
  middleware: unknown[];
  handler: RouteHandler;
}

// 1. Manifest validation
assert.strictEqual(sessionsModule.HeliactylModule.name, "Sessions");
assert.strictEqual(sessionsModule.HeliactylModule.version, "1.1.1");
assert.strictEqual(sessionsModule.HeliactylModule.api_level, 4);
assert.strictEqual(sessionsModule.HeliactylModule.author.name, "aachul123");
assert.ok(sessionsModule.HeliactylModule.dependencies.includes("geoip-lite"));
assert.strictEqual(typeof sessionsModule.load, "function");
console.log("✔ Manifest validation passed");

// 2. Ensure NO outbound network requests occur
let outboundFetchAttempted = false;
const originalFetch = global.fetch;
global.fetch = (): never => {
  outboundFetchAttempted = true;
  throw new Error("Outbound fetch must not be called for geolocation lookups!");
};

// Mock Express app and db
const routes: Record<string, RegisteredRoute> = {};
const mockApp = {
  get(path: string, ...handlers: RouteHandler[]): void {
    const handler = handlers.at(-1);
    if (handler) routes[`GET ${path}`] = { middleware: handlers.slice(0, -1), handler };
  },
  post(path: string, ...handlers: RouteHandler[]): void {
    const handler = handlers.at(-1);
    if (handler) routes[`POST ${path}`] = { middleware: handlers.slice(0, -1), handler };
  },
  delete(path: string, ...handlers: RouteHandler[]): void {
    const handler = handlers.at(-1);
    if (handler) routes[`DELETE ${path}`] = { middleware: handlers.slice(0, -1), handler };
  },
  sessionStore: {
    get(_sid: string, cb: (err: null, data: null) => void): void {
      cb(null, null);
    },
    destroy(_sid: string, cb: (err: null) => void): void {
      cb(null);
    },
  },
};

const mockDb = {
  notification: {
    async create() {
      return {};
    },
  },
};

async function runTests(): Promise<void> {
  // Load the module onto mock app
  await sessionsModule.load(
    mockApp as unknown as Parameters<typeof sessionsModule.load>[0],
    mockDb as unknown as Parameters<typeof sessionsModule.load>[1],
  );

  // Verify routes are registered
  const getSessionsRoute = routes["GET /api/user/sessions"];
  assert.ok(getSessionsRoute, "GET /api/user/sessions must be registered");
  assert.ok(routes["POST /api/user/sessions/revoke-others"], "POST /api/user/sessions/revoke-others must be registered");
  assert.ok(routes["DELETE /api/user/sessions/revoke-others"], "DELETE /api/user/sessions/revoke-others must be registered");
  assert.ok(routes["DELETE /api/user/sessions/others"], "DELETE /api/user/sessions/others must be registered");
  assert.ok(routes["DELETE /api/user/sessions/:sid"], "DELETE /api/user/sessions/:sid must be registered");
  console.log("✔ Routes registration passed");

  // Verify direct in-memory geoip resolution
  const publicGeo = geoip.lookup("8.8.8.8");
  assert.ok(publicGeo, "geoip-lite should resolve public IP 8.8.8.8");
  assert.strictEqual(publicGeo.country, "US");

  const privateGeo = geoip.lookup("127.0.0.1");
  assert.strictEqual(privateGeo, null, "geoip-lite should return null for 127.0.0.1");
  console.log("✔ In-memory geoip resolution verified");

  // Mock request / response for GET /api/user/sessions
  const getSessionsHandler = getSessionsRoute.handler;
  const mockReq: MockRequest = {
    sessionID: "sid-current-123",
    session: {
      sessionIp: "82.64.0.1", // French public IP
      userAgent: "Mozilla/5.0 Test",
      createdAt: Date.now() - 3600000,
      lastActivity: Date.now(),
      userinfo: { id: "user-123" },
      save(cb: () => void) {
        cb();
      },
    },
    sessionStore: {
      db: {
        all(_query, _params, cb) {
          cb(null, [
            {
              sid: "sid-other-456",
              expired: Date.now() + 86400000,
              sess: JSON.stringify({
                userinfo: { id: "user-123" },
                sessionIp: "192.168.1.50", // Private LAN IP
                userAgent: "Mobile Safari",
                createdAt: Date.now() - 7200000,
                lastActivity: Date.now() - 1800000,
              }),
            },
          ]);
        },
      },
    },
    headers: { "user-agent": "Mozilla/5.0 Test" },
  };

  let jsonResponse: SessionsResponse | null = null;
  const mockRes: MockResponse = {
    json(data: unknown) {
      jsonResponse = data as SessionsResponse;
    },
    status(code: number) {
      return {
        json(data: unknown) {
          jsonResponse = { statusCode: code, ...(data as object) } as SessionsResponse;
        },
      };
    },
  };

  await getSessionsHandler(mockReq, mockRes);

  assert.ok(jsonResponse, "Response should be provided");
  const resp = jsonResponse as SessionsResponse;
  assert.ok(Array.isArray(resp.sessions), "Response should contain sessions array");
  assert.strictEqual(resp.sessions.length, 2, "Should return 2 active sessions");

  const currentSession = resp.sessions.find((s) => s.id === "sid-current-123");
  assert.ok(currentSession, "Current session should be found");
  assert.strictEqual(currentSession.isCurrent, true);
  assert.ok(currentSession.location, "Location should be resolved for public IP");
  assert.strictEqual(currentSession.location.country, "FR");
  assert.ok(currentSession.location.city, "City should be resolved");

  const otherSession = resp.sessions.find((s) => s.id === "sid-other-456");
  assert.ok(otherSession, "Other session should be found");
  assert.strictEqual(otherSession.isCurrent, false);
  assert.strictEqual(otherSession.location, null, "Private LAN IP should have null location");

  // Verify zero outbound fetch calls were made
  assert.strictEqual(outboundFetchAttempted, false, "Zero outbound fetch calls occurred during lookup");
  console.log("✔ GET /api/user/sessions returned in-memory locations without network calls");

  global.fetch = originalFetch;
  console.log("🎉 All sessions security and geolocation tests passed successfully!");
  process.exit(0);
}

runTests().catch((err: unknown) => {
  console.error("Test failed:", err);
  process.exit(1);
});
