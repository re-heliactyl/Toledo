import assert from "node:assert";
import http from "node:http";
import {
  skyport,
  setSkyportConfigOverride,
  SkyportApiError,
  extractSkyportError,
  generateStrongPassword,
  normalizeSkyportSubuserPermissions,
  SKYPORT_SUBUSER_PERMISSIONS,
  normalizeSkyportPath,
  joinSkyportPath,
  splitSkyportParentAndName,
  adaptAllocation,
  adaptUser,
  adaptApplicationServer,
  adaptClientServer,
  adaptFileEntry,
  adaptBackup,
  adaptSubuser,
  adaptCargoVariables,
  adaptNode,
} from "../handlers/skyportRuntime.ts";

interface RecordedRequest {
  method: string | undefined;
  pathname: string;
  searchParams: Record<string, string>;
  auth: string | null;
  requestId: string | null;
  body: Record<string, unknown> | string | null;
}

async function readRequestBody(req: http.IncomingMessage): Promise<Record<string, unknown> | string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  const raw = Buffer.concat(chunks);
  try {
    return JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
  } catch {
    return raw.toString("utf8");
  }
}

async function runTests(): Promise<void> {
  console.log("=== Running Skyport SDK & Adapters Unit Tests ===");

  const requests: RecordedRequest[] = [];
  let retryAttempt = 0;
  let postErrorAttempts = 0;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const body = req.method === "GET" || req.method === "HEAD" ? null : await readRequestBody(req);
    const jsonBody = typeof body === "object" && body !== null ? body : {};
    const requestIdHeader = req.headers["x-request-id"];
    requests.push({
      method: req.method,
      pathname: url.pathname,
      searchParams: Object.fromEntries(url.searchParams.entries()),
      auth: req.headers.authorization ?? null,
      requestId: typeof requestIdHeader === "string" ? requestIdHeader : null,
      body,
    });

    const json = (status: number, data: unknown, extraHeaders: Record<string, string> = {}): void => {
      res.writeHead(status, { "Content-Type": "application/json", ...extraHeaders });
      res.end(JSON.stringify(data));
    };

    if (url.pathname === "/api/v1/health") {
      json(200, { status: "ok", api_version: "v1", protocol_version: 2 });
      return;
    }

    // 429 retry test on GET
    if (url.pathname === "/api/v1/application/overview") {
      retryAttempt += 1;
      if (retryAttempt === 1) {
        json(
          429,
          {
            message: "Too Many Requests",
            errors: [{ code: "RateLimited", status: "429", detail: "Slow down" }],
          },
          { "Retry-After": "1" },
        );
        return;
      }
      json(200, {
        object: "overview",
        attributes: {
          version: "1.0.0",
          protocol_version: 2,
          commit: "abc123",
          counts: {
            users: 10,
            admins: 1,
            nodes: 2,
            nodes_online: 2,
            locations: 1,
            cargos: 5,
            servers: 7,
            api_keys: 2,
          },
          allocated_resources: { memory_mib: 8192, disk_mib: 51200 },
          nodes: [],
        },
      });
      return;
    }

    // Cursor pagination across 3 pages
    if (url.pathname === "/api/v1/application/users" && req.method === "GET") {
      assert.strictEqual(url.searchParams.get("pagination"), "cursor");
      const cursor = url.searchParams.get("cursor");
      if (!cursor) {
        json(200, {
          object: "list",
          data: [
            { object: "user", attributes: { id: 1, name: "Alice", email: "alice@example.com", is_admin: true, is_suspended: false } },
            { object: "user", attributes: { id: 2, name: "Bob", email: "bob@example.com", is_admin: false, is_suspended: false } },
          ],
          meta: {
            pagination: { mode: "cursor", count: 2, per_page: 100, next_cursor: "cur-2", previous_cursor: null, has_more_pages: true, links: { next: null, previous: null } },
          },
        });
        return;
      }
      if (cursor === "cur-2") {
        json(200, {
          object: "list",
          data: [
            { object: "user", attributes: { id: 3, name: "Charlie", email: "charlie@example.com", is_admin: false, is_suspended: false } },
          ],
          meta: {
            pagination: { mode: "cursor", count: 1, per_page: 100, next_cursor: "cur-3", previous_cursor: "cur-1", has_more_pages: true, links: { next: null, previous: null } },
          },
        });
        return;
      }
      json(200, {
        object: "list",
        data: [
          { object: "user", attributes: { id: 4, name: "Dana", email: "dana@example.com", is_admin: false, is_suspended: true } },
        ],
        meta: {
          pagination: { mode: "cursor", count: 1, per_page: 100, next_cursor: null, previous_cursor: "cur-2", has_more_pages: false, links: { next: null, previous: null } },
        },
      });
      return;
    }

    // Non-retry POST error test
    if (url.pathname === "/api/v1/application/users" && req.method === "POST") {
      postErrorAttempts += 1;
      json(422, {
        message: "The email has already been taken.",
        errors: [
          {
            code: "ValidationException",
            status: "422",
            detail: "The email has already been taken.",
            source: { field: "email" },
          },
        ],
      });
      return;
    }

    // Application server GET / PATCH / startup PATCH
    if (url.pathname === "/api/v1/application/servers/42" && req.method === "GET") {
      json(200, {
        object: "server",
        attributes: {
          id: 42,
          name: "Survival SMP",
          status: "running",
          user_id: 7,
          node_id: 3,
          cargo_id: 9,
          allocation_id: 100,
          memory_mib: 2048,
          cpu_limit: 100,
          disk_mib: 10240,
          backup_limit: 3,
          allocation_limit: 2,
          database_limit: 1,
          docker_image: "ghcr.io/skyport/java:21",
          docker_image_override: "ghcr.io/skyport/java:21-custom",
          startup_command_override: "java -Xmx{{SERVER_MEMORY}}M -jar server.jar",
          variables: { SERVER_JARFILE: "paper.jar", EULA: "TRUE" },
          last_error: null,
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      });
      return;
    }

    if (url.pathname === "/api/v1/application/servers/42" && req.method === "PATCH") {
      json(200, {
        object: "server",
        attributes: {
          id: 42,
          ...jsonBody,
          status: "running",
          docker_image: "ghcr.io/skyport/java:21",
          docker_image_override: null,
          startup_command_override: null,
          variables: { SERVER_JARFILE: "paper.jar" },
          last_error: null,
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      });
      return;
    }

    if (url.pathname === "/api/v1/application/servers/42/startup" && req.method === "PATCH") {
      json(200, {
        object: "server",
        attributes: {
          id: 42,
          name: "Survival SMP",
          status: "running",
          user_id: 7,
          node_id: 3,
          cargo_id: 9,
          allocation_id: 100,
          memory_mib: 2048,
          cpu_limit: 100,
          disk_mib: 10240,
          backup_limit: 3,
          allocation_limit: 2,
          database_limit: 1,
          docker_image: "ghcr.io/skyport/java:21",
          docker_image_override: jsonBody.docker_image_override,
          startup_command_override: jsonBody.startup_command_override,
          variables: jsonBody.variables,
          last_error: null,
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      });
      return;
    }

    // Empty-file writeContents fallback -> create-file
    if (url.pathname === "/api/v1/client/servers/42/files/create-file" && req.method === "POST") {
      json(200, { object: "file_action", attributes: { ok: true, message: "File created" } });
      return;
    }

    json(404, { message: `Unhandled mock path ${req.method} ${url.pathname}` });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const port = addr.port;

  setSkyportConfigOverride({
    domain: `http://127.0.0.1:${port}`,
    applicationKey: "skp_a_test_app_key",
    clientKey: "skp_c_test_client_key",
    timeoutMs: 5000,
    maxRetries: 2,
  });

  try {
    // 1. Health endpoint (public, no auth required, X-Request-Id sent)
    const health = await skyport.health();
    assert.strictEqual(health.status, "ok");
    assert.strictEqual(requests[0]?.auth, null);
    assert.ok(requests[0]?.requestId, "X-Request-Id header must be set");
    console.log("PASS 1: Public health & X-Request-Id verified");

    // 2. 429 Retry-After backoff on GET
    const overview = await skyport.application.overview();
    assert.strictEqual(overview.attributes.counts.servers, 7);
    assert.strictEqual(retryAttempt, 2, "GET must retry after 429 Retry-After");
    const overviewReq = requests.find((r) => r.pathname === "/api/v1/application/overview");
    assert.strictEqual(overviewReq?.auth, "Bearer skp_a_test_app_key");
    console.log("PASS 2: Application Bearer auth & 429 Retry-After GET backoff verified");

    // 3. O(1) cursor pagination across 3 pages
    const allUsers = await skyport.application.users.listAll();
    assert.strictEqual(allUsers.length, 4);
    assert.deepStrictEqual(
      allUsers.map((u) => u.attributes.id),
      [1, 2, 3, 4],
    );
    console.log("PASS 3: O(1) cursor pagination across 3 pages verified");

    // 4. POST error does not retry and raises typed SkyportApiError
    let caughtError: unknown = null;
    try {
      await skyport.application.users.create({
        name: "Dup",
        email: "alice@example.com",
        password: generateStrongPassword(),
      });
    } catch (err: unknown) {
      caughtError = err;
    }
    assert.ok(caughtError instanceof SkyportApiError, "Must throw SkyportApiError");
    assert.strictEqual(postErrorAttempts, 1, "POST must never be retried automatically");
    const extracted = extractSkyportError(caughtError);
    assert.strictEqual(extracted.status, 422);
    assert.strictEqual(extracted.code, "ValidationException");
    assert.strictEqual(extracted.field, "email");
    console.log("PASS 4: Non-retryable POST & SkyportApiError extraction verified");

    // 5. updateResources preserves all mandatory fields on PATCH /application/servers/{id}
    const resized = await skyport.application.servers.updateResources(42, {
      memory_mib: 4096,
      cpu_limit: 200,
    });
    assert.strictEqual(resized.attributes.memory_mib, 4096);
    const patchReq = requests.find(
      (r) => r.method === "PATCH" && r.pathname === "/api/v1/application/servers/42",
    );
    assert.ok(patchReq && typeof patchReq.body === "object" && patchReq.body !== null);
    assert.strictEqual(patchReq.body.name, "Survival SMP");
    assert.strictEqual(patchReq.body.user_id, 7);
    assert.strictEqual(patchReq.body.node_id, 3);
    assert.strictEqual(patchReq.body.cargo_id, 9);
    assert.strictEqual(patchReq.body.allocation_id, 100);
    assert.strictEqual(patchReq.body.disk_mib, 10240);
    console.log("PASS 5: updateResources sends complete Skyport server PATCH payload");

    // 6. updateStartup preserves docker_image_override & startup_command_override
    await skyport.application.servers.updateStartup(42, {
      variables: { SERVER_JARFILE: "purpur.jar" },
    });
    const startupPatch = requests.find(
      (r) => r.method === "PATCH" && r.pathname === "/api/v1/application/servers/42/startup",
    );
    assert.ok(startupPatch && typeof startupPatch.body === "object" && startupPatch.body !== null);
    assert.strictEqual(startupPatch.body.docker_image_override, "ghcr.io/skyport/java:21-custom");
    assert.strictEqual(
      startupPatch.body.startup_command_override,
      "java -Xmx{{SERVER_MEMORY}}M -jar server.jar",
    );
    assert.deepStrictEqual(startupPatch.body.variables, { SERVER_JARFILE: "purpur.jar" });
    console.log("PASS 6: updateStartup preserves command & image overrides");

    // 7. Empty-file writeContents uses create-file fallback with Client Bearer key
    await skyport.client.files.writeContents(42, "/config/empty.txt", "");
    const createFileReq = requests.find(
      (r) => r.pathname === "/api/v1/client/servers/42/files/create-file",
    );
    assert.ok(createFileReq, "Empty writeContents must call create-file");
    assert.strictEqual(createFileReq.auth, "Bearer skp_c_test_client_key");
    assert.deepStrictEqual(createFileReq.body, { path: "config", name: "empty.txt" });
    console.log("PASS 7: Empty-file writeContents fallback & Client Bearer auth verified");

    // 8. Strong password generator meets Skyport Password::default() (12+, upper, lower, digit, symbol)
    for (let i = 0; i < 50; i += 1) {
      const pw = generateStrongPassword(20);
      assert.ok(pw.length >= 16);
      assert.ok(/[A-Z]/.test(pw));
      assert.ok(/[a-z]/.test(pw));
      assert.ok(/[0-9]/.test(pw));
      assert.ok(/[^A-Za-z0-9]/.test(pw));
    }
    console.log("PASS 8: Strong password generator satisfies Skyport complexity rules");

    // 9. Subuser permission normalization (legacy aliases -> Skyport canonical 31 permissions)
    assert.strictEqual(SKYPORT_SUBUSER_PERMISSIONS.length, 31);
    const normalizedPerms = normalizeSkyportSubuserPermissions([
      "websocket.connect",
      "file.archive",
      "invalid.permission.foo",
      "backup.restore",
    ]);
    assert.ok(normalizedPerms.includes("control.console"));
    assert.ok(normalizedPerms.includes("file.create"));
    assert.ok(normalizedPerms.includes("backup.restore"));
    assert.ok(!normalizedPerms.includes("websocket.connect"));
    assert.ok(!normalizedPerms.includes("invalid.permission.foo"));
    assert.throws(() => normalizeSkyportSubuserPermissions(["invalid.only"]), /No valid Skyport subuser permissions/i);
    assert.throws(() => normalizeSkyportSubuserPermissions([]), /At least one subuser permission/i);
    console.log("PASS 9: Subuser permission normalization & fail-closed validation verified");

    // 10. Path utilities & traversal rejection
    assert.strictEqual(normalizeSkyportPath("/plugins//config/"), "plugins/config");
    assert.strictEqual(normalizeSkyportPath("/"), "");
    assert.throws(() => normalizeSkyportPath("../../etc/passwd"), /Path traversal/i);
    assert.throws(() => normalizeSkyportPath("plugins/\0evil"), /null bytes/i);
    assert.strictEqual(joinSkyportPath("/plugins/", "/WorldEdit.jar"), "plugins/WorldEdit.jar");
    assert.deepStrictEqual(splitSkyportParentAndName("plugins/a/b.yml"), {
      parent: "plugins/a",
      name: "b.yml",
    });
    console.log("PASS 10: Path normalization utilities verified");

    // 11. Adapters verification
    const adaptedAlloc = adaptAllocation({
      id: 10,
      node_id: 1,
      server_id: 42,
      bind_ip: "10.0.0.1",
      port: 25565,
      ip_alias: "play.example.com",
      is_assigned: true,
      is_primary: true,
      created_at: null,
      updated_at: null,
    });
    assert.strictEqual(adaptedAlloc.ip, "10.0.0.1");
    assert.strictEqual(adaptedAlloc.is_default, true);
    assert.strictEqual(adaptedAlloc.is_primary, true);
    assert.strictEqual(adaptedAlloc.alias, "play.example.com");

    const adaptedUser = adaptUser({
      object: "user",
      attributes: {
        id: 7,
        name: "Jane Doe",
        email: "jane@example.com",
        is_admin: true,
        is_suspended: false,
        suspended_at: null,
        email_verified_at: null,
        two_factor_enabled: false,
        created_at: null,
        updated_at: null,
      },
    });
    assert.strictEqual(adaptedUser.attributes.root_admin, true);
    assert.strictEqual(adaptedUser.attributes.first_name, "Jane");
    assert.strictEqual(adaptedUser.attributes.last_name, "Doe");

    const adaptedClientNode = adaptClientServer(
      {
        object: "server",
        attributes: {
          id: 42,
          name: "SMP",
          status: "running",
          is_owner: true,
          limits: { memory_mib: 2048, cpu_limit: 100, disk_mib: 10240 },
          feature_limits: { backup_limit: 2, allocation_limit: 2, database_limit: 1 },
          allowed_power_actions: { start: false, stop: true, restart: true, kill: true, reinstall: false },
          docker_image: "ghcr.io/skyport/java:21",
          last_error: null,
          created_at: null,
          updated_at: null,
          node: { id: 3, name: "EU-1", fqdn: "eu1.example.com", sftp_port: 2022, online: true },
          allocations: [
            { id: 11, node_id: 3, server_id: 42, bind_ip: "10.0.0.2", port: 25566, ip_alias: null, is_assigned: true, is_primary: false, created_at: null, updated_at: null },
            { id: 10, node_id: 3, server_id: 42, bind_ip: "10.0.0.1", port: 25565, ip_alias: "mc.example.com", is_assigned: true, is_primary: true, created_at: null, updated_at: null },
          ],
        },
      },
      { sftpMode: "allocation", isOwner: true, suspended: false },
    );
    assert.strictEqual(adaptedClientNode.attributes.identifier, "42");
    assert.strictEqual(adaptedClientNode.attributes.sftp_details.ip, "mc.example.com");
    assert.strictEqual(adaptedClientNode.attributes.sftp_details.port, 2022);
    assert.strictEqual(adaptedClientNode.attributes.relationships.allocations.data[0]?.attributes.id, 10);

    // Wildcard bind_ip ("0.0.0.0") without ip_alias must fall back to node FQDN in allocation mode
    const adaptedWildcardAlloc = adaptClientServer(
      {
        object: "server",
        attributes: {
          id: 43,
          name: "Wildcard",
          status: "running",
          is_owner: true,
          limits: { memory_mib: 1024, cpu_limit: 100, disk_mib: 5120 },
          feature_limits: { backup_limit: 1, allocation_limit: 1, database_limit: 0 },
          allowed_power_actions: { start: true, stop: false, restart: false, kill: false, reinstall: false },
          docker_image: "ghcr.io/skyport/java:21",
          last_error: null,
          created_at: null,
          updated_at: null,
          node: { id: 3, name: "EU-1", fqdn: "eu1.example.com", sftp_port: 3128, online: true },
          allocation: { id: 20, node_id: 3, server_id: 43, bind_ip: "0.0.0.0", port: 25570, ip_alias: null, is_assigned: true, is_primary: true, created_at: null, updated_at: null },
          allocations: [
            { id: 21, node_id: 3, server_id: 43, bind_ip: "198.51.100.5", port: 25571, ip_alias: null, is_assigned: true, is_primary: false, created_at: null, updated_at: null },
          ],
        },
      },
      { sftpMode: "allocation", isOwner: true, suspended: false },
    );
    assert.strictEqual(adaptedWildcardAlloc.attributes.sftp_details.ip, "eu1.example.com");
    assert.strictEqual(adaptedWildcardAlloc.attributes.sftp_details.port, 3128);
    assert.strictEqual(adaptedWildcardAlloc.attributes.relationships.allocations.data[0]?.attributes.id, 20);

    const adaptedFile = adaptFileEntry({
      kind: "file",
      name: "server.properties",
      path: "server.properties",
      permissions: "644",
      size_bytes: 512,
      last_modified_at: 1700000000,
    });
    assert.strictEqual(adaptedFile.attributes.is_file, true);
    assert.strictEqual(adaptedFile.attributes.size, 512);
    assert.strictEqual(adaptedFile.attributes.mimetype, "text/plain");

    const adaptedBkp = adaptBackup({
      object: "backup",
      attributes: {
        id: 88,
        server_id: 42,
        name: "Nightly",
        uuid: "bkp-uuid-1",
        size_bytes: 4096,
        checksum: "sha256:abc",
        status: "completed",
        error: null,
        completed_at: "2026-01-01T00:05:00Z",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:05:00Z",
      },
    });
    assert.strictEqual(adaptedBkp.attributes.id, 88);
    assert.strictEqual(adaptedBkp.attributes.uuid, "88");
    assert.strictEqual(adaptedBkp.attributes.backup_uuid, "bkp-uuid-1");
    assert.strictEqual(adaptedBkp.attributes.is_successful, true);

    const adaptedSub = adaptSubuser({
      object: "server_subuser",
      attributes: {
        id: 5,
        email: "helper@example.com",
        permissions: ["control.console"],
        created_at: null,
        updated_at: null,
      },
    });
    assert.strictEqual(adaptedSub.attributes.username, "helper");

    const adaptedVars = adaptCargoVariables(
      [
        { name: "Server Jar", env_variable: "SERVER_JARFILE", default_value: "server.jar", user_viewable: true, user_editable: true },
        { name: "Internal Secret", env_variable: "HIDDEN_KEY", default_value: "x", user_viewable: false, user_editable: false },
      ],
      { SERVER_JARFILE: "paper.jar" },
    );
    assert.strictEqual(adaptedVars.length, 1);
    assert.strictEqual(adaptedVars[0]?.attributes.server_value, "paper.jar");

    const adaptedAppSrv = adaptApplicationServer(
      {
        object: "server",
        attributes: {
          id: 42,
          name: "SMP",
          status: "running",
          user_id: 7,
          node_id: 3,
          cargo_id: 9,
          allocation_id: 10,
          memory_mib: 2048,
          cpu_limit: 100,
          disk_mib: 10240,
          backup_limit: 2,
          allocation_limit: 2,
          database_limit: 1,
          docker_image: "img",
          docker_image_override: null,
          startup_command_override: null,
          variables: {},
          last_error: null,
          created_at: null,
          updated_at: null,
          node: { id: 3, name: "EU-1", fqdn: "eu1.example.com", sftp_port: 3128, online: true },
          allocation: { id: 10, node_id: 3, server_id: 42, bind_ip: "198.51.100.20", port: 25565, ip_alias: "play.example.com", is_assigned: true, is_primary: true, created_at: null, updated_at: null },
        },
      },
      { suspended: true, sftpMode: "allocation" },
    );
    assert.strictEqual(adaptedAppSrv.attributes.suspended, true);
    assert.strictEqual(adaptedAppSrv.attributes.limits.memory, 2048);
    assert.strictEqual(adaptedAppSrv.attributes.sftp_details.ip, "play.example.com");
    assert.strictEqual(adaptedAppSrv.attributes.sftp_details.port, 3128);
    assert.strictEqual(adaptedAppSrv.attributes.sftp_details.mode, "allocation");

    // Wildcard bind IP fallback & node/allocation SFTP mode switching via adaptApplicationServer
    const sampleAppServer = {
      object: "server",
      attributes: {
        id: 43,
        name: "SMP-2",
        status: "running",
        user_id: 7,
        node_id: 3,
        cargo_id: 9,
        allocation_id: 11,
        memory_mib: 2048,
        cpu_limit: 100,
        disk_mib: 10240,
        backup_limit: 2,
        allocation_limit: 2,
        database_limit: 1,
        docker_image: "img",
        docker_image_override: null,
        startup_command_override: null,
        variables: {},
        last_error: null,
        created_at: null,
        updated_at: null,
        node: { id: 3, name: "EU-1", fqdn: "node1.skyport.test", sftp_port: 3128, online: true },
        allocation: { id: 11, node_id: 3, server_id: 43, bind_ip: "0.0.0.0", port: 25565, ip_alias: null, is_assigned: true, is_primary: true, created_at: null, updated_at: null },
      },
    };
    assert.strictEqual(
      adaptApplicationServer(sampleAppServer, { sftpMode: "allocation" }).attributes.sftp_details.ip,
      "node1.skyport.test",
    );
    const withRealAlloc = {
      ...sampleAppServer,
      attributes: {
        ...sampleAppServer.attributes,
        allocation: { ...sampleAppServer.attributes.allocation, bind_ip: "203.0.113.10" },
      },
    };
    assert.strictEqual(
      adaptApplicationServer(withRealAlloc, { sftpMode: "allocation" }).attributes.sftp_details.ip,
      "203.0.113.10",
    );
    assert.strictEqual(
      adaptApplicationServer(withRealAlloc, { sftpMode: "node" }).attributes.sftp_details.ip,
      "node1.skyport.test",
    );

    const adaptedNd = adaptNode(
      {
        object: "node",
        attributes: {
          id: 3,
          location_id: 1,
          name: "EU-1",
          fqdn: "eu1.example.com",
          daemon_port: 8080,
          sftp_port: 2022,
          use_ssl: true,
          status: "active",
          connection_status: "online",
          online: true,
          daemon_uuid: null,
          daemon_version: "1.0.0",
          enrolled_at: null,
          last_seen_at: null,
          created_at: null,
          updated_at: null,
        },
      },
      { memory: 4096, disk: 20480 },
    );
    assert.strictEqual(adaptedNd.attributes.allocated_resources.memory, 4096);
    console.log("PASS 11: All Skyport contract adapters verified");

    console.log("=== ALL SKYPORT CLIENT & ADAPTER UNIT TESTS PASSED ===");
  } finally {
    setSkyportConfigOverride(null);
    skyport.destroyAgents();
    server.close();
  }
}

runTests().catch((err: unknown) => {
  console.error("Skyport client unit tests failed:", err);
  process.exit(1);
});
