const assert = require("assert");
const locationsNodes = require("../modules/locations-nodes.js");

// 1. Manifest validation
assert.strictEqual(locationsNodes.HeliactylModule.name, "Locations & Nodes");
assert.strictEqual(locationsNodes.HeliactylModule.version, "1.2.0");
assert.strictEqual(locationsNodes.HeliactylModule.author.name, "aachul123");
console.log("✔ Manifest validation passed");

// 2. Permission hierarchy testing
(async function testPermissionHierarchy() {
  // Helper to create mock db and request with specific permissions
  function createTestEnv(permissions, isRoot = false) {
    const mockDb = {
      user: {
        findUnique: async () => ({
          id: 1,
          roles: [
            {
              role: {
                permissions: JSON.stringify(permissions)
              }
            }
          ]
        })
      }
    };

    const req = {
      session: {
        userinfo: { id: 1 },
        skyport: { id: 1 },
        adminStatusCache: {
          isAdmin: isRoot,
          timestamp: Date.now()
        }
      }
    };

    return { mockDb, req };
  }

  const res = {};

  // Case 1: User with only admin.nodes.view
  const { mockDb: db1, req: viewOnlyReq } = createTestEnv(["admin.nodes.view"]);
  assert.strictEqual(
    await locationsNodes.checkAdminStatus(viewOnlyReq, res, db1, "admin.nodes.view"),
    true,
    "admin.nodes.view should permit view"
  );
  assert.strictEqual(
    await locationsNodes.checkAdminStatus(viewOnlyReq, res, db1, "admin.nodes.edit"),
    false,
    "admin.nodes.view should NOT permit edit"
  );
  assert.strictEqual(
    await locationsNodes.checkAdminStatus(viewOnlyReq, res, db1, "admin.nodes.manage"),
    false,
    "admin.nodes.view should NOT permit manage"
  );

  // Case 2: User with admin.nodes.edit (without explicit admin.nodes.view)
  const { mockDb: db2, req: editOnlyReq } = createTestEnv(["admin.nodes.edit"]);
  assert.strictEqual(
    await locationsNodes.checkAdminStatus(editOnlyReq, res, db2, "admin.nodes.view"),
    true,
    "admin.nodes.edit should permit view"
  );
  assert.strictEqual(
    await locationsNodes.checkAdminStatus(editOnlyReq, res, db2, "admin.nodes.edit"),
    true,
    "admin.nodes.edit should permit edit"
  );
  assert.strictEqual(
    await locationsNodes.checkAdminStatus(editOnlyReq, res, db2, "admin.nodes.manage"),
    false,
    "admin.nodes.edit should NOT permit manage"
  );

  // Case 3: User with admin.nodes.manage (without explicit admin.nodes.view or admin.nodes.edit)
  const { mockDb: db3, req: manageOnlyReq } = createTestEnv(["admin.nodes.manage"]);
  assert.strictEqual(
    await locationsNodes.checkAdminStatus(manageOnlyReq, res, db3, "admin.nodes.view"),
    true,
    "admin.nodes.manage should permit view"
  );
  assert.strictEqual(
    await locationsNodes.checkAdminStatus(manageOnlyReq, res, db3, "admin.nodes.edit"),
    true,
    "admin.nodes.manage should permit edit"
  );
  assert.strictEqual(
    await locationsNodes.checkAdminStatus(manageOnlyReq, res, db3, "admin.nodes.manage"),
    true,
    "admin.nodes.manage should permit manage"
  );

  // Case 4: Default parameter (requiredPerm = 'admin.nodes.view')
  assert.strictEqual(
    await locationsNodes.checkAdminStatus(editOnlyReq, res, db2),
    true,
    "Default requiredPerm should be satisfied by admin.nodes.edit"
  );
  assert.strictEqual(
    await locationsNodes.checkAdminStatus(manageOnlyReq, res, db3),
    true,
    "Default requiredPerm should be satisfied by admin.nodes.manage"
  );

  // Case 5: Unauthorized user
  const { mockDb: db4, req: unauthReq } = createTestEnv(["user.basic"]);
  assert.strictEqual(
    await locationsNodes.checkAdminStatus(unauthReq, res, db4, "admin.nodes.view"),
    false,
    "unauthorized user should not satisfy view"
  );

  console.log("✔ All permission hierarchy test assertions passed successfully!");

  // 3. Route validation & string ID handling for toggle endpoints
  const express = require("express");
  const http = require("http");

  const mockLocations = {
    "2": { id: "2", name: "Frankfurt", enabled: true },
  };
  const mockNodes = {
    "6": { id: "6", name: "Node-6", enabled: true, goldOnly: false },
  };

  function assertStringId(where) {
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
      findUnique: async ({ where }) => {
        assertStringId(where);
        return mockLocations[where.id] || null;
      },
      update: async ({ where, data }) => {
        assertStringId(where);
        mockLocations[where.id] = { ...mockLocations[where.id], ...data };
        return mockLocations[where.id];
      },
    },
    nodeConfig: {
      findUnique: async ({ where }) => {
        assertStringId(where);
        return mockNodes[where.id] || null;
      },
      update: async ({ where, data }) => {
        assertStringId(where);
        mockNodes[where.id] = { ...mockNodes[where.id], ...data };
        return mockNodes[where.id];
      },
    },
  };

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.session = {
      userinfo: { id: "admin-1", username: "AdminUser" },
      skyport: { id: 1 },
      adminStatusCache: { isAdmin: true, source: "skyport", timestamp: Date.now() },
    };
    next();
  });

  await locationsNodes.load(app, routeDb);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const patch = async (path) => {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: "PATCH",
      });
      const text = await response.text();
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        throw new Error(`Expected JSON from ${path} (${response.status}), got: ${text}`);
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
    await new Promise((resolve) => server.close(resolve));
  }

  process.exit(0);
})();

