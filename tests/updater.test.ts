import assert from "node:assert";
import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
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
  query?: Record<string, unknown>;
  params?: Record<string, string>;
  on?: (event: string, listener: () => void) => void;
}

interface MockResponse {
  status: (code: number) => MockResponse;
  json: (data: unknown) => MockResponse;
  setHeader?: (name: string, value: string) => void;
  flushHeaders?: () => void;
  write?: (chunk: string) => boolean;
}

type MiddlewareOrHandler = (
  req: MockRequest,
  res: MockResponse,
  next: () => void,
) => Promise<unknown> | unknown;

type RouteExecutor = (req: MockRequest, res: MockResponse) => Promise<void>;

function createMockApp() {
  const routes: Record<string, RouteExecutor> = {};
  const runHandlers = (handlers: MiddlewareOrHandler[]): RouteExecutor => {
    return async (req: MockRequest, res: MockResponse): Promise<void> => {
      for (const h of handlers) {
        let nextCalled = false;
        await h(req, res, () => {
          nextCalled = true;
        });
        if (!nextCalled) break;
      }
    };
  };

  const mockApp = {
    get: (routePath: string, ...handlers: MiddlewareOrHandler[]): void => {
      routes["GET " + routePath] = runHandlers(handlers);
    },
    post: (routePath: string, ...handlers: MiddlewareOrHandler[]): void => {
      routes["POST " + routePath] = runHandlers(handlers);
    },
    delete: (routePath: string, ...handlers: MiddlewareOrHandler[]): void => {
      routes["DELETE " + routePath] = runHandlers(handlers);
    },
  };

  return { mockApp, routes };
}

function createMockDb() {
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
  return { mockDb, store };
}

function createAdminReq(overrides: Partial<MockRequest> = {}): MockRequest {
  return {
    session: {
      userinfo: { id: 1 },
      skyport: { id: 100 },
      adminStatusCache: { isAdmin: true, timestamp: Date.now() },
    },
    body: {},
    query: {},
    params: {},
    ...overrides,
  };
}

async function runTests(): Promise<void> {
  console.log("--- Testing Updater Module ---");

  // 1. Verify Manifest & Exclusion Invariants
  assert.ok(updater.HeliactylModule, "Manifest exists");
  assert.strictEqual(updater.HeliactylModule.name, "Updater");
  assert.strictEqual(updater.HeliactylModule.version, "2.0.0");
  assert.strictEqual(updater.HeliactylModule.api_level, 4);
  assert.strictEqual(updater.HeliactylModule.target_platform, "10.0.0");
  assert.strictEqual(updater.HeliactylModule.author.name, "aachul123");

  for (const required of [
    "config.toml",
    "heliactyl.db",
    "heliactyl.db-shm",
    "heliactyl.db-wal",
    "sessions.db",
    "node_modules",
    "logs",
    "backups",
    "public",
    ".git",
  ]) {
    assert.ok(updater.SERVER_EXCLUDE.has(required), `SERVER_EXCLUDE must contain ${required}`);
  }
  for (const required of ["node_modules", "dist", ".git"]) {
    assert.ok(updater.FRONTEND_EXCLUDE.has(required), `FRONTEND_EXCLUDE must contain ${required}`);
  }
  assert.strictEqual(updater.isProtectedDbFile("heliactyl.db"), true);
  assert.strictEqual(updater.isProtectedDbFile("heliactyl.db-wal"), true);
  assert.strictEqual(updater.isProtectedDbFile("app.ts"), false);
  console.log("  Manifest and safety exclusion invariants passed");

  // 2. Test Branch, Tag & Backup ID Sanitization
  assert.strictEqual(updater.sanitizeGitBranch("main"), "main");
  assert.strictEqual(updater.sanitizeGitBranch("release/v2.0_rc-1"), "release/v2.0_rc-1");
  for (const badBranch of [
    "",
    "-rf",
    "--upload-pack=evil",
    "../secret",
    "main;rm -rf /",
    "main && whoami",
    "$(id)",
    "a//b",
    "/leading",
    "trailing/",
    "branch.lock",
  ]) {
    assert.throws(
      () => updater.sanitizeGitBranch(badBranch),
      `Unsafe branch "${badBranch}" must be rejected`,
    );
  }

  assert.strictEqual(updater.sanitizeGitTag("v2.0.0"), "v2.0.0");
  assert.strictEqual(updater.sanitizeGitTag("11.0.1-beta.1"), "11.0.1-beta.1");
  for (const badTag of ["", "-v1.0.0", "v1..2", "v1;id", "v1/2", "v1 $(ls)"]) {
    assert.throws(() => updater.sanitizeGitTag(badTag), `Unsafe tag "${badTag}" must be rejected`);
  }

  assert.strictEqual(updater.isValidBackupId("backup_1700000000000"), true);
  assert.strictEqual(updater.isValidBackupId("backup_1700000000000_v2.0"), true);
  for (const badId of [
    "../backup_1700000000000",
    "backup_1700000000000/../../etc",
    "backup_1700000000000\\evil",
    "backup_abc",
    "not_a_backup",
    "backup_1700000000000\0",
  ]) {
    assert.strictEqual(
      updater.isValidBackupId(badId),
      false,
      `Unsafe backup ID "${badId}" must be rejected`,
    );
  }
  console.log("  Tag, branch, and backup ID sanitization passed");

  // 3. Test Hybrid Deployment Mode Detection
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "toledo-updater-test-"));
  const tmpServer = path.join(tmpRoot, "server-toledo");
  const tmpFrontend = path.join(tmpRoot, "frontend");
  await fs.mkdir(tmpServer, { recursive: true });
  await fs.mkdir(tmpFrontend, { recursive: true });

  try {
    const { mockDb } = createMockDb();
    const { mockApp, routes } = createMockApp();
    const manager = new updater.UpdateManager(
      mockDb as unknown as Parameters<typeof updater.load>[1],
      {
        rootDir: tmpRoot,
        serverDir: tmpServer,
        frontendDir: tmpFrontend,
        disableTimers: true,
      },
    );

    // Without .git -> auto resolves to release
    assert.strictEqual(await manager.detectDeploymentMode("auto"), "release");
    assert.strictEqual(await manager.detectDeploymentMode("git"), "git");
    assert.strictEqual(await manager.detectDeploymentMode("release"), "release");

    // With .git at root -> auto resolves to git (when git binary is installed)
    await fs.mkdir(path.join(tmpRoot, ".git"), { recursive: true });
    const hasGit = await manager.hasCommand("git");
    assert.strictEqual(await manager.detectDeploymentMode("auto"), hasGit ? "git" : "release");
    assert.strictEqual(await manager.detectDeploymentMode("release"), "release");
    console.log("  Hybrid deployment mode detection passed");

    // Register routes
    await manager.init(mockApp as unknown as Parameters<typeof updater.load>[0]);

    const expectedRoutes = [
      "GET /api/admin/updater/config",
      "POST /api/admin/updater/config",
      "POST /api/admin/updater/webhook/regenerate",
      "GET /api/admin/updater/status",
      "POST /api/admin/updater/check",
      "POST /api/admin/updater/apply",
      "POST /api/admin/updater/trigger",
      "GET /api/admin/updater/stream",
      "GET /api/admin/updater/backups",
      "POST /api/admin/updater/backups/:id/rollback",
      "DELETE /api/admin/updater/backups/:id",
      "GET /api/admin/updater/history",
      "POST /api/webhooks/github",
    ];
    for (const r of expectedRoutes) {
      assert.ok(routes[r], `Route ${r} must be registered`);
    }
    console.log("  All 13 updater routes registered successfully");

    // Response mock helper
    const resState: { status: number; data: Record<string, unknown> | null } = {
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
        resState.data = data as Record<string, unknown>;
        return mockRes;
      },
    };

    const getConfig = routes["GET /api/admin/updater/config"];
    const postConfig = routes["POST /api/admin/updater/config"];
    const postRegenSecret = routes["POST /api/admin/updater/webhook/regenerate"];
    const getBackups = routes["GET /api/admin/updater/backups"];
    const deleteBackup = routes["DELETE /api/admin/updater/backups/:id"];
    const postRollback = routes["POST /api/admin/updater/backups/:id/rollback"];
    const getHistory = routes["GET /api/admin/updater/history"];
    const getStream = routes["GET /api/admin/updater/stream"];
    const postWebhook = routes["POST /api/webhooks/github"];

    // 4. Test Config defaults & validation
    resetRes();
    await getConfig(createAdminReq(), mockRes);
    assert.strictEqual(resState.status, 200);
    assert.strictEqual(resState.data?.enabled, true);
    assert.strictEqual(resState.data?.mode, "notify_only");
    assert.strictEqual(resState.data?.channel, "auto");
    assert.strictEqual(resState.data?.branch, "main");
    assert.strictEqual(resState.data?.checkInterval, 30);
    assert.strictEqual(resState.data?.maxBackups, 3);
    assert.strictEqual(resState.data?.requireDigest, false);
    assert.strictEqual(resState.data?.requireSignedTag, false);
    console.log("  Initial config returns extended defaults");

    // Test unconfigured webhook secret rejected with 403
    resetRes();
    await postWebhook(
      {
        headers: {
          "x-github-event": "push",
          "x-hub-signature-256": "sha256=abcdef",
        },
        body: { ref: "refs/heads/main" },
      },
      mockRes,
    );
    assert.strictEqual(resState.status, 403);
    assert.strictEqual(resState.data?.error, "Webhook secret not configured");

    // Update extended config
    resetRes();
    await postConfig(
      createAdminReq({
        body: {
          enabled: false,
          mode: "auto_apply",
          channel: "git",
          branch: "release/next",
          checkInterval: 60,
          maxBackups: 5,
          webhookSecret: "secret123",
          requireDigest: true,
          requireSignedTag: true,
        },
      }),
      mockRes,
    );
    assert.strictEqual(resState.status, 200);
    assert.strictEqual(resState.data?.success, true);
    const savedCfg = resState.data?.config as Record<string, unknown>;
    assert.strictEqual(savedCfg.enabled, false);
    assert.strictEqual(savedCfg.mode, "auto_apply");
    assert.strictEqual(savedCfg.channel, "git");
    assert.strictEqual(savedCfg.branch, "release/next");
    assert.strictEqual(savedCfg.checkInterval, 60);
    assert.strictEqual(savedCfg.maxBackups, 5);
    assert.strictEqual(savedCfg.requireDigest, true);
    assert.strictEqual(savedCfg.requireSignedTag, true);

    // Masked secret on GET
    resetRes();
    await getConfig(createAdminReq(), mockRes);
    assert.strictEqual(resState.data?.webhookSecret, "*********");

    // Invalid config rejections
    for (const invalidBody of [
      { checkInterval: 2 },
      { maxBackups: 0 },
      { branch: "../evil" },
      { branch: "-flag" },
      { mode: "invalid_mode" },
      { channel: "invalid_channel" },
    ]) {
      resetRes();
      await postConfig(createAdminReq({ body: invalidBody }), mockRes);
      assert.strictEqual(
        resState.status,
        400,
        `Invalid config ${JSON.stringify(invalidBody)} must return 400`,
      );
    }
    console.log("  Extended config update & validation passed");

    // 5. Test Webhook secret regeneration
    resetRes();
    await postRegenSecret(createAdminReq(), mockRes);
    assert.strictEqual(resState.status, 200);
    const regeneratedSecret = resState.data?.webhookSecret;
    assert.strictEqual(typeof regeneratedSecret, "string");
    assert.ok(
      /^[a-f0-9]{64}$/.test(regeneratedSecret as string),
      "Regenerated secret must be 64-char hex",
    );

    resetRes();
    await getConfig(createAdminReq(), mockRes);
    assert.strictEqual(resState.data?.webhookSecret, "*".repeat(64));
    console.log("  Webhook secret regeneration passed");

    // 6. Test Backups listing, deletion, and path traversal rejection
    const backupId1 = "backup_1700000000000";
    const backupId2 = "backup_1700000005000";
    await fs.mkdir(path.join(tmpServer, backupId1, "server"), { recursive: true });
    await fs.writeFile(path.join(tmpServer, backupId1, "server", "app.ts"), "// v1", "utf8");
    await fs.writeFile(
      path.join(tmpServer, backupId1, "backup.meta.json"),
      JSON.stringify({
        id: backupId1,
        version: "10.0.0",
        commit: "abc1234",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
      "utf8",
    );

    await fs.mkdir(path.join(tmpServer, backupId2, "server"), { recursive: true });
    await fs.mkdir(path.join(tmpServer, backupId2, "frontend"), { recursive: true });
    await fs.writeFile(path.join(tmpServer, backupId2, "frontend", "index.html"), "<html/>", "utf8");
    await fs.writeFile(
      path.join(tmpServer, backupId2, "backup.meta.json"),
      JSON.stringify({
        id: backupId2,
        version: "11.0.0",
        commit: "def5678",
        createdAt: "2026-02-01T00:00:00.000Z",
      }),
      "utf8",
    );

    resetRes();
    await getBackups(createAdminReq(), mockRes);
    assert.strictEqual(resState.status, 200);
    const backups = resState.data?.backups as updater.BackupEntry[];
    assert.strictEqual(backups.length, 2);
    assert.strictEqual(backups[0].id, backupId2, "Backups must be sorted newest first");
    assert.strictEqual(backups[0].version, "11.0.0");
    assert.strictEqual(backups[0].commit, "def5678");
    assert.strictEqual(backups[0].hasServer, true);
    assert.strictEqual(backups[0].hasFrontend, true);
    assert.ok(backups[0].sizeBytes > 0);
    assert.strictEqual(backups[1].id, backupId1);
    assert.strictEqual(backups[1].hasFrontend, false);

    // Reject traversal on DELETE and rollback
    resetRes();
    await deleteBackup(createAdminReq({ params: { id: "../escape" } }), mockRes);
    assert.strictEqual(resState.status, 400);

    resetRes();
    await postRollback(createAdminReq({ params: { id: "../escape" } }), mockRes);
    assert.strictEqual(resState.status, 400);

    // Nonexistent valid backup ID -> 404
    resetRes();
    await deleteBackup(createAdminReq({ params: { id: "backup_1799999999999" } }), mockRes);
    assert.strictEqual(resState.status, 404);

    resetRes();
    await postRollback(createAdminReq({ params: { id: "backup_1799999999999" } }), mockRes);
    assert.strictEqual(resState.status, 404);

    // Delete valid existing backup -> 200
    resetRes();
    await deleteBackup(createAdminReq({ params: { id: backupId1 } }), mockRes);
    assert.strictEqual(resState.status, 200);
    assert.strictEqual(resState.data?.deleted, backupId1);

    resetRes();
    await getBackups(createAdminReq(), mockRes);
    assert.strictEqual((resState.data?.backups as updater.BackupEntry[]).length, 1);
    console.log("  Backups listing, deletion, and path traversal checks passed");

    // 7. Test History persistence & 30-entry cap
    for (let i = 1; i <= 35; i++) {
      await manager.saveRunToHistory({
        id: `run-${i}`,
        type: i % 5 === 0 ? "rollback" : "update",
        status: "success",
        fromVersion: `10.0.${i - 1}`,
        toVersion: `10.0.${i}`,
        startedAt: new Date(1700000000000 + i * 1000).toISOString(),
        finishedAt: new Date(1700000000500 + i * 1000).toISOString(),
        durationMs: 500,
        steps: [],
        logs: [],
        error: null,
      });
    }

    resetRes();
    await getHistory(createAdminReq(), mockRes);
    assert.strictEqual(resState.status, 200);
    const history = resState.data?.history as updater.UpdateRunRecord[];
    assert.strictEqual(history.length, 30, "History must be capped at 30 runs");
    assert.strictEqual(history[0].id, "run-35", "Newest run must be first");
    assert.strictEqual(history[29].id, "run-6", "Oldest retained run must be run-6");
    console.log("  History persistence and 30-entry cap passed");

    // 8. Test SSE stream snapshot & disconnect cleanup
    const sseHeaders: Record<string, string> = {};
    const sseChunks: string[] = [];
    let closeHandler: (() => void) | null = null;
    const sseReq = createAdminReq({
      on: (event: string, listener: () => void) => {
        if (event === "close") closeHandler = listener;
      },
    });
    const sseRes: MockResponse = {
      status: (code: number) => {
        resState.status = code;
        return sseRes;
      },
      json: (data: unknown) => {
        resState.data = data as Record<string, unknown>;
        return sseRes;
      },
      setHeader: (name: string, value: string) => {
        sseHeaders[name.toLowerCase()] = value;
      },
      flushHeaders: () => {},
      write: (chunk: string) => {
        sseChunks.push(chunk);
        return true;
      },
    };

    await getStream(sseReq, sseRes);
    assert.strictEqual(sseHeaders["content-type"], "text/event-stream");
    assert.ok(
      sseChunks.some((c) => c.startsWith("event: status\n")),
      "SSE stream must emit initial status snapshot",
    );
    assert.ok(closeHandler, "SSE stream must register close listener");
    (closeHandler as () => void)();
    console.log("  SSE stream snapshot and disconnect cleanup passed");

    // 9. Test notify_only mode never auto-applies
    await manager.setConfig({ enabled: true, mode: "notify_only" });
    let applyCalled = false;
    manager.checkUpdates = async () => ({
      currentVersion: "10.0.0",
      latestVersion: "11.0.0",
      currentCommit: "aaa1111",
      latestCommit: "bbb2222",
      upToDate: false,
      updateAvailable: true,
      mode: "release",
      releaseUrl: null,
      releaseNotes: "Release notes",
      pendingCommits: [],
      checkedAt: new Date().toISOString(),
    });
    manager.performUpdatePipeline = async () => {
      applyCalled = true;
      return null;
    };
    await manager.checkForUpdates();
    assert.strictEqual(applyCalled, false, "notify_only mode must not auto-apply updates");

    await manager.setConfig({ enabled: true, mode: "auto_apply" });
    await manager.checkForUpdates();
    assert.strictEqual(applyCalled, true, "auto_apply mode must trigger update pipeline");
    console.log("  notify_only vs auto_apply scheduling behavior passed");

    // 10. Test Webhook HMAC-SHA256 verification
    await manager.setConfig({ webhookSecret: "secret123", enabled: false });

    resetRes();
    await postWebhook(
      { headers: { "x-github-event": "push" }, body: { ref: "refs/heads/main" } },
      mockRes,
    );
    assert.strictEqual(resState.status, 401);

    resetRes();
    await postWebhook(
      {
        headers: { "x-github-event": "push", "x-hub-signature-256": "sha1=abcdef" },
        body: { ref: "refs/heads/main" },
      },
      mockRes,
    );
    assert.strictEqual(resState.status, 401);

    resetRes();
    await postWebhook(
      {
        headers: {
          "x-github-event": "push",
          "x-hub-signature-256":
            "sha256=0000000000000000000000000000000000000000000000000000000000000000",
        },
        body: { ref: "refs/heads/main" },
      },
      mockRes,
    );
    assert.strictEqual(resState.status, 403);

    const payload = JSON.stringify({ action: "ping" });
    const rawBody = Buffer.from(payload, "utf8");
    const validHash = crypto.createHmac("sha256", "secret123").update(rawBody).digest("hex");
    resetRes();
    await postWebhook(
      {
        headers: { "x-github-event": "ping", "x-hub-signature-256": "sha256=" + validHash },
        rawBody,
        body: JSON.parse(payload) as Record<string, unknown>,
      },
      mockRes,
    );
    assert.strictEqual(resState.status, 200);
    assert.strictEqual(resState.data?.status, "ignored");
    assert.strictEqual(resState.data?.event, "ping");

    const releasePayload = JSON.stringify({ action: "published" });
    const releaseRawBody = Buffer.from(releasePayload, "utf8");
    const releaseHash = crypto
      .createHmac("sha256", "secret123")
      .update(releaseRawBody)
      .digest("hex");
    resetRes();
    await postWebhook(
      {
        headers: {
          "x-github-event": "release",
          "x-hub-signature-256": "sha256=" + releaseHash,
        },
        rawBody: releaseRawBody,
        body: JSON.parse(releasePayload) as Record<string, unknown>,
      },
      mockRes,
    );
    assert.strictEqual(resState.status, 200);
    assert.strictEqual(resState.data?.status, "updating");
    console.log("  HMAC-SHA256 webhook verification passed");
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }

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
