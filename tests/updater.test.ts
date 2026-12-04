import assert from "node:assert";
import crypto from "node:crypto";
import * as updater from "../modules/updater.ts";

interface MockRequest {
  session?: {
    userinfo: { id: number };
    skyport: { id: number };
    adminStatusCache: { isAdmin: boolean; timestamp: number };
  };
  headers?: Record<string, string>;
  rawBody?: Buffer;
  body: Record<string, unknown>;
}

interface MockResponse {
  status: (code: number) => MockResponse;
  json: (data: unknown) => MockResponse;
}

type MiddlewareOrHandler = (
  req: MockRequest,
  res: MockResponse,
  next: () => void,
) => Promise<unknown> | unknown;

type RouteExecutor = (req: MockRequest, res: MockResponse) => Promise<void>;

interface UpdaterConfigData {
  enabled?: boolean;
  checkInterval?: number;
  maxBackups?: number;
  webhookSecret?: string;
  success?: boolean;
  config?: {
    enabled: boolean;
    checkInterval: number;
    maxBackups: number;
  };
  error?: string;
  status?: string;
  event?: string;
}

async function runTests(): Promise<void> {
  console.log("--- Testing Updater Module ---");

  // 1. Verify Manifest
  assert.ok(updater.HeliactylModule, "Manifest exists");
  assert.strictEqual(updater.HeliactylModule.name, "Updater");
  assert.strictEqual(updater.HeliactylModule.version, "1.2.2");
  assert.strictEqual(updater.HeliactylModule.api_level, 4);
  assert.strictEqual(updater.HeliactylModule.target_platform, "10.0.0");
  assert.strictEqual(updater.HeliactylModule.author.name, "aachul123");
  console.log("  Manifest verification passed");

  // 2. Test routes setup and mock DB / App
  const routes: Record<string, RouteExecutor> = {};
  const runHandlers = (handlers: MiddlewareOrHandler[]): RouteExecutor => {
    return async (req: MockRequest, res: MockResponse): Promise<void> => {
      for (const h of handlers) {
        let n = false;
        await h(req, res, () => {
          n = true;
        });
        if (!n) break;
      }
    };
  };
  const mockApp = {
    get: (path: string, ...handlers: MiddlewareOrHandler[]): void => {
      routes["GET " + path] = runHandlers(handlers);
    },
    post: (path: string, ...handlers: MiddlewareOrHandler[]): void => {
      routes["POST " + path] = runHandlers(handlers);
    },
  };

  const store: Record<string, string> = {};
  const mockDb = {
    heliactyl: {
      findUnique: async ({ where }: { where: { key: string } }) => {
        const val = store[where.key];
        return val ? { value: val } : null;
      },
      upsert: async ({
        where,
        update,
      }: {
        where: { key: string };
        update: { value: string };
        create: { key: string; value: string };
      }) => {
        store[where.key] = update.value;
        return { value: store[where.key] };
      },
    },
    user: {
      findUnique: async () => ({
        id: 1,
        username: "admin",
        email: "admin@example.com",
        skyportId: 100,
        roles: [{ role: { permissions: JSON.stringify(["admin.updater.manage", "*"]) } }],
      }),
    },
  };

  await updater.load(
    mockApp as unknown as Parameters<typeof updater.load>[0],
    mockDb as unknown as Parameters<typeof updater.load>[1],
  );

  const getConfig = routes["GET /api/admin/updater/config"];
  const postConfig = routes["POST /api/admin/updater/config"];
  const getStatus = routes["GET /api/admin/updater/status"];
  const postTrigger = routes["POST /api/admin/updater/trigger"];
  const postWebhook = routes["POST /api/webhooks/github"];

  assert.ok(getConfig, "GET /api/admin/updater/config exists");
  assert.ok(postConfig, "POST /api/admin/updater/config exists");
  assert.ok(getStatus, "GET /api/admin/updater/status exists");
  assert.ok(postTrigger, "POST /api/admin/updater/trigger exists");
  assert.ok(postWebhook, "POST /api/webhooks/github exists");
  console.log("  Routes registered successfully");

  // 3. Test Config GET and POST
  const resState: { status: number; data: UpdaterConfigData | null } = {
    status: 200,
    data: null,
  };
  const resetRes = (): void => {
    resState.status = 200;
    resState.data = null;
  };
  const mockRes: MockResponse = {
    status: (code: number) => {
      resState.status = code;
      return mockRes;
    },
    json: (data: unknown) => {
      resState.data = data as UpdaterConfigData;
      return mockRes;
    },
  };
  const adminReq: MockRequest = {
    session: {
      userinfo: { id: 1 },
      skyport: { id: 100 },
      adminStatusCache: { isAdmin: true, timestamp: Date.now() },
    },
    body: {},
  };

  // Initial config should have defaults
  await getConfig(adminReq, mockRes);
  assert.strictEqual(resState.data?.enabled, true);
  assert.strictEqual(resState.data?.checkInterval, 30);
  assert.strictEqual(resState.data?.maxBackups, 3);
  console.log("  Initial config returns defaults");

  // 4. Test Webhook when secret is empty / not configured
  const noSecretReq: MockRequest = {
    headers: {
      "x-github-event": "push",
      "x-hub-signature-256": "sha256=abcdef",
    },
    body: { ref: "refs/heads/main" },
  };
  resetRes();
  await postWebhook(noSecretReq, mockRes);
  assert.strictEqual(resState.status, 403, "Webhook without configured secret must be rejected with 403");
  assert.strictEqual(resState.data?.error, "Webhook secret not configured");
  console.log("  Unconfigured webhook secret rejected with 403");

  // Update config with a valid secret
  adminReq.body = { enabled: false, checkInterval: 60, maxBackups: 5, webhookSecret: "secret123" };
  await postConfig(adminReq, mockRes);
  assert.strictEqual(resState.data?.success, true);
  assert.strictEqual(resState.data?.config?.enabled, false);
  assert.strictEqual(resState.data?.config?.checkInterval, 60);
  assert.strictEqual(resState.data?.config?.maxBackups, 5);
  console.log("  Config update persists correctly");

  // Secret is masked on retrieval
  await getConfig(adminReq, mockRes);
  assert.strictEqual(resState.data?.webhookSecret, "*********");
  console.log("  Webhook secret is masked on GET");

  // Invalid checkInterval validation
  adminReq.body = { checkInterval: 2 };
  await postConfig(adminReq, mockRes);
  assert.strictEqual(resState.status, 400);
  console.log("  Invalid checkInterval rejection passed");

  // 5. Test Webhook with missing signature header
  resetRes();
  const missingSigReq: MockRequest = {
    headers: { "x-github-event": "push" },
    body: { ref: "refs/heads/main" },
  };
  await postWebhook(missingSigReq, mockRes);
  assert.strictEqual(resState.status, 401, "Webhook without signature header must be rejected with 401");
  assert.strictEqual(resState.data?.error, "Missing or invalid signature header");
  console.log("  Missing signature header rejected with 401");

  // 6. Test Webhook with invalid signature prefix (not sha256=)
  resetRes();
  const invalidFormatReq: MockRequest = {
    headers: {
      "x-github-event": "push",
      "x-hub-signature-256": "sha1=abcdef",
    },
    body: { ref: "refs/heads/main" },
  };
  await postWebhook(invalidFormatReq, mockRes);
  assert.strictEqual(resState.status, 401, "Webhook with non-sha256 signature format must be rejected with 401");
  console.log("  Invalid signature prefix rejected with 401");

  // 7. Test Webhook with wrong signature
  resetRes();
  const wrongSigReq: MockRequest = {
    headers: {
      "x-github-event": "push",
      "x-hub-signature-256": "sha256=0000000000000000000000000000000000000000000000000000000000000000",
    },
    body: { ref: "refs/heads/main" },
  };
  await postWebhook(wrongSigReq, mockRes);
  assert.strictEqual(resState.status, 403, "Webhook with incorrect signature must be rejected with 403");
  assert.strictEqual(resState.data?.error, "Invalid webhook signature");
  console.log("  Forged/wrong signature rejected with 403");

  // 8. Test Webhook with valid signature (rawBody buffer)
  const payload = JSON.stringify({ action: "ping" });
  const rawBody = Buffer.from(payload, "utf8");
  const validHash = crypto.createHmac("sha256", "secret123").update(rawBody).digest("hex");

  resetRes();
  const validPingReq: MockRequest = {
    headers: {
      "x-github-event": "ping",
      "x-hub-signature-256": "sha256=" + validHash,
    },
    rawBody,
    body: JSON.parse(payload) as Record<string, unknown>,
  };
  await postWebhook(validPingReq, mockRes);
  assert.strictEqual(resState.status, 200, "Valid webhook must return 200");
  assert.strictEqual(resState.data?.status, "ignored");
  assert.strictEqual(resState.data?.event, "ping");
  console.log("  Valid HMAC-SHA256 signature verified and accepted");

  // 9. Test Webhook release event trigger with valid signature
  const releasePayload = JSON.stringify({ action: "published" });
  const releaseRawBody = Buffer.from(releasePayload, "utf8");
  const releaseHash = crypto.createHmac("sha256", "secret123").update(releaseRawBody).digest("hex");

  resetRes();
  const validReleaseReq: MockRequest = {
    headers: {
      "x-github-event": "release",
      "x-hub-signature-256": "sha256=" + releaseHash,
    },
    rawBody: releaseRawBody,
    body: JSON.parse(releasePayload) as Record<string, unknown>,
  };
  await postWebhook(validReleaseReq, mockRes);
  assert.strictEqual(resState.status, 200);
  assert.strictEqual(resState.data?.status, "updating");
  console.log("  Valid release webhook triggers update check");

  console.log("All updater module tests passed successfully!");
}

runTests()
  .then(() => {
    process.exit(0);
  })
  .catch((err: unknown) => {
    console.error("Test failed:", err);
    process.exit(1);
  });
