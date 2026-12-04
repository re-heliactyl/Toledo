import assert from "node:assert";
import http from "node:http";
import express from "express";
import * as locationsNodes from "../modules/locations-nodes.ts";
import { closeConfigWatchers } from "../handlers/config.ts";

interface MockSession {
  userinfo: { id: string | number; username?: string };
  skyport: { id: number };
  adminStatusCache: { isAdmin: boolean; source?: string; timestamp: number };
}

interface LocationRecord {
  id: string;
  name: string;
  enabled: boolean;
}

interface NodeRecord {
  id: string;
  name: string;
  enabled: boolean;
  goldOnly: boolean;
}

// 1. Manifest validation
assert.strictEqual(locationsNodes.HeliactylModule.name, "Locations & Nodes");
assert.strictEqual(locationsNodes.HeliactylModule.version, "1.2.0");
assert.strictEqual(locationsNodes.HeliactylModule.author.name, "aachul123");
console.log("✔ Manifest validation passed");

// 2. Permission hierarchy testing
(async function testPermissionHierarchy(): Promise<void> {
  function createTestEnv(permissions: string[], isRoot = false) {
    const mockDb = {
      user: {
        findUnique: async () => ({
          id: 1,
          roles: [
            {
              role: {
                permissions: JSON.stringify(permissions),
              },
            },
          ],
        }),
      },
    };

    const req = {
      session: {
        userinfo: { id: 1 },
        skyport: { id: 1 },
        adminStatusCache: {
          isAdmin: isRoot,
          timestamp: Date.now(),
        },
      },
    };

    return { mockDb, req };
  }

  type CheckAdminArgs = Parameters<typeof locationsNodes.checkAdminStatus>;
  const res = {} as CheckAdminArgs[1];

  // Case 1: User with only admin.nodes.view
  const { mockDb: db1, req: viewOnlyReq } = createTestEnv(["admin.nodes.view"]);
  assert.strictEqual(
    await locationsNodes.checkAdminStatus(viewOnlyReq as unknown as CheckAdminArgs[0], res, db1 as unknown as CheckAdminArgs[2], "admin.nodes.view"),
    true,
    "admin.nodes.view should permit view",
  );
  assert.strictEqual(
    await locationsNodes.checkAdminStatus(viewOnlyReq as unknown as CheckAdminArgs[0], res, db1 as unknown as CheckAdminArgs[2], "admin.nodes.edit"),
    false,
    "admin.nodes.view should NOT permit edit",
  );
  assert.strictEqual(
    await locationsNodes.checkAdminStatus(viewOnlyReq as unknown as CheckAdminArgs[0], res, db1 as unknown as CheckAdminArgs[2], "admin.nodes.manage"),
    false,
    "admin.nodes.view should NOT permit manage",
  );

  // Case 2: User with admin.nodes.edit (without explicit admin.nodes.view)
  const { mockDb: db2, req: editOnlyReq } = createTestEnv(["admin.nodes.edit"]);
  assert.strictEqual(
    await locationsNodes.checkAdminStatus(editOnlyReq as unknown as CheckAdminArgs[0], res, db2 as unknown as CheckAdminArgs[2], "admin.nodes.view"),
    true,
    "admin.nodes.edit should permit view",
  );
  assert.strictEqual(
    await locationsNodes.checkAdminStatus(editOnlyReq as unknown as CheckAdminArgs[0], res, db2 as unknown as CheckAdminArgs[2], "admin.nodes.edit"),
    true,
    "admin.nodes.edit should permit edit",
  );
  assert.strictEqual(
    await locationsNodes.checkAdminStatus(editOnlyReq as unknown as CheckAdminArgs[0], res, db2 as unknown as CheckAdminArgs[2], "admin.nodes.manage"),
    false,
    "admin.nodes.edit should NOT permit manage",
  );

  // Case 3: User with admin.nodes.manage (without explicit admin.nodes.view or admin.nodes.edit)
  const { mockDb: db3, req: manageOnlyReq } = createTestEnv(["admin.nodes.manage"]);
  assert.strictEqual(
    await locationsNodes.checkAdminStatus(manageOnlyReq as unknown as CheckAdminArgs[0], res, db3 as unknown as CheckAdminArgs[2], "admin.nodes.view"),
    true,
    "admin.nodes.manage should permit view",
  );
  assert.strictEqual(
    await locationsNodes.checkAdminStatus(manageOnlyReq as unknown as CheckAdminArgs[0], res, db3 as unknown as CheckAdminArgs[2], "admin.nodes.edit"),
    true,
    "admin.nodes.manage should permit edit",
  );
  assert.strictEqual(
    await locationsNodes.checkAdminStatus(manageOnlyReq as unknown as CheckAdminArgs[0], res, db3 as unknown as CheckAdminArgs[2], "admin.nodes.manage"),
    true,
    "admin.nodes.manage should permit manage",
  );

  // Case 4: Default parameter (requiredPerm = 'admin.nodes.view')
  assert.strictEqual(
    await locationsNodes.checkAdminStatus(editOnlyReq as unknown as CheckAdminArgs[0], res, db2 as unknown as CheckAdminArgs[2]),
    true,
    "Default requiredPerm should be satisfied by admin.nodes.edit",
  );
  assert.strictEqual(
    await locationsNodes.checkAdminStatus(manageOnlyReq as unknown as CheckAdminArgs[0], res, db3 as unknown as CheckAdminArgs[2]),
    true,
    "Default requiredPerm should be satisfied by admin.nodes.manage",
  );

  // Case 5: Unauthorized user
  const { mockDb: db4, req: unauthReq } = createTestEnv(["user.basic"]);
  assert.strictEqual(
    await locationsNodes.checkAdminStatus(unauthReq as unknown as CheckAdminArgs[0], res, db4 as unknown as CheckAdminArgs[2], "admin.nodes.view"),
    false,
    "unauthorized user should not satisfy view",
  );

  console.log("✔ All permission hierarchy test assertions passed successfully!");

  // 3. Route validation & string ID handling for toggle endpoints
  const mockLocations: Record<string, LocationRecord> = {
    "2": { id: "2", name: "Frankfurt", enabled: true },
  };
  const mockNodes: Record<string, NodeRecord> = {
    "6": { id: "6", name: "Node-6", enabled: true, goldOnly: false },
  };

  function assertStringId(where: { id?: unknown } | undefined): asserts where is { id: string } {
    assert.strictEqual(
      typeof where?.id,
      "string",
      `Expected string ID in Prisma where clause, got ${typeof where?.id}`,
    );
  }

  const routeDb = {
    user: {
      findUnique: async () => ({
        id: "admin-1",
        roles: [
          {
            role: {
              permissions: JSON.stringify(["admin.nodes.edit"]),
            },
          },
        ],
      }),
    },
    locationConfig: {
      findUnique: async ({ where }: { where: { id?: unknown } }) => {
        assertStringId(where);
        return mockLocations[where.id] ?? null;
      },
      update: async ({ where, data }: { where: { id?: unknown }; data: Partial<LocationRecord> }) => {
        assertStringId(where);
        const current = mockLocations[where.id];
        if (!current) throw new Error(`Location ${where.id} not found`);
        mockLocations[where.id] = { ...current, ...data };
        return mockLocations[where.id];
      },
    },
    nodeConfig: {
      findUnique: async ({ where }: { where: { id?: unknown } }) => {
        assertStringId(where);
        return mockNodes[where.id] ?? null;
      },
      update: async ({ where, data }: { where: { id?: unknown }; data: Partial<NodeRecord> }) => {
        assertStringId(where);
        const current = mockNodes[where.id];
        if (!current) throw new Error(`Node ${where.id} not found`);
        mockNodes[where.id] = { ...current, ...data };
        return mockNodes[where.id];
      },
    },
  };

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: MockSession }).session = {
      userinfo: { id: "admin-1", username: "AdminUser" },
      skyport: { id: 1 },
      adminStatusCache: { isAdmin: true, source: "skyport", timestamp: Date.now() },
    };
    next();
  });

  await locationsNodes.load(
    app,
    routeDb as unknown as Parameters<typeof locationsNodes.load>[1],
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const { port } = addr;

  try {
    const patch = async (routePath: string): Promise<{ status: number; body: unknown }> => {
      const response = await fetch(`http://127.0.0.1:${port}${routePath}`, {
        method: "PATCH",
      });
      const text = await response.text();
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        throw new Error(`Expected JSON from ${routePath} (${response.status}), got: ${text}`);
      }
      return { status: response.status, body };
    };

    const goldRes1 = await patch("/api/admin/nodes/6/toggle-gold");
    assert.strictEqual(goldRes1.status, 200);
    assert.deepStrictEqual(goldRes1.body, {
      success: true,
      goldOnly: true,
      enabled: true,
    });

    const goldRes2 = await patch("/api/admin/nodes/6/toggle-gold");
    assert.strictEqual(goldRes2.status, 200);
    assert.deepStrictEqual(goldRes2.body, {
      success: true,
      goldOnly: false,
      enabled: true,
    });

    const nodeToggleRes = await patch("/api/admin/nodes/6/toggle");
    assert.strictEqual(nodeToggleRes.status, 200);
    assert.deepStrictEqual(nodeToggleRes.body, {
      success: true,
      enabled: false,
      goldOnly: false,
    });

    const locToggleRes = await patch("/api/admin/locations/2/toggle");
    assert.strictEqual(locToggleRes.status, 200);
    assert.deepStrictEqual(locToggleRes.body, {
      success: true,
      enabled: false,
    });

    const missingNodeRes = await patch("/api/admin/nodes/999/toggle-gold");
    assert.strictEqual(missingNodeRes.status, 404);

    console.log("✔ Toggle routes preserve string IDs and return expected responses!");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeConfigWatchers();
  }
})();
