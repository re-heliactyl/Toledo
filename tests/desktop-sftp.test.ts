import assert from "node:assert";
import type { Request, Response } from "express";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import {
  buildSftpUsername,
  ensureSftpPassword,
  isDesktopSftpEnabled,
  requireDesktopSftp,
} from "../handlers/sftpCredentials.ts";

interface MockResponse {
  statusCode: number;
  body: { error?: string } | null;
  status(code: number): this;
  json(data: unknown): this;
}

function createMockRes(): MockResponse {
  return {
    statusCode: 200,
    body: null,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(data: unknown) {
      this.body = data as { error?: string } | null;
      return this;
    },
  };
}

async function runDesktopSftpTests(): Promise<void> {
  console.log("=== Running Desktop SFTP Tests ===");

  {
    console.log("Test 1: [desktop_app] enabled switch gates desktop SFTP (default on)");
    assert.strictEqual(isDesktopSftpEnabled({}), true);
    assert.strictEqual(isDesktopSftpEnabled(null), true);
    assert.strictEqual(isDesktopSftpEnabled({ desktop_app: { enabled: true } }), true);
    assert.strictEqual(isDesktopSftpEnabled({ desktop_app: { enabled: false } }), false);
    console.log("  Passed");
  }

  {
    console.log("Test 2: requireDesktopSftp answers 404 while disabled and follows live settings");
    const settings: { desktop_app: { enabled: boolean } } = { desktop_app: { enabled: false } };
    const middleware = requireDesktopSftp(settings);

    const res = createMockRes();
    let nextCalled = false;
    middleware({} as Request, res as unknown as Response, () => {
      nextCalled = true;
    });
    assert.strictEqual(nextCalled, false);
    assert.strictEqual(res.statusCode, 404);

    settings.desktop_app.enabled = true;
    const res2 = createMockRes();
    middleware({} as Request, res2 as unknown as Response, () => {
      nextCalled = true;
    });
    assert.strictEqual(nextCalled, true);
    console.log("  Passed");
  }

  {
    console.log("Test 3: buildSftpUsername matches skyportd's email.server_id format");
    assert.strictEqual(buildSftpUsername(" Player@Example.com ", "42"), "player@example.com.42");
    assert.strictEqual(buildSftpUsername("a.b@c.fr", 7), "a.b@c.fr.7");
    assert.strictEqual(buildSftpUsername("a@b.c", "abcd1234"), null);
    assert.strictEqual(buildSftpUsername("", "1"), null);
    assert.strictEqual(buildSftpUsername(undefined, "1"), null);
    assert.strictEqual(buildSftpUsername("a@b.c", "1/../2"), null);
    console.log("  Passed");
  }

  {
    console.log("Test 4: ensureSftpPassword never rotates an existing password");
    let updated = false;
    const db = {
      user: {
        findUnique: async () => ({ sftpPassword: "Existing-Pass-123!" }),
        update: async () => {
          updated = true;
          return {};
        },
      },
    } as unknown as PrismaClient;

    const password = await ensureSftpPassword(db, { id: 1 }, "user-1");
    assert.strictEqual(password, "Existing-Pass-123!");
    assert.strictEqual(updated, false);
    console.log("  Passed");
  }

  {
    console.log("Test 5: ensureSftpPassword refuses to set a password without a panel user id");
    const db = {
      user: {
        findUnique: async () => ({ sftpPassword: null }),
        update: async () => ({}),
      },
    } as unknown as PrismaClient;

    await assert.rejects(() => ensureSftpPassword(db, {}, "user-1"), /Panel user ID missing/);
    console.log("  Passed");
  }

  console.log("=== All Desktop SFTP tests passed successfully! ===");
  process.exit(0);
}

runDesktopSftpTests().catch((err: unknown) => {
  console.error("Test failure:", err);
  process.exit(1);
});
