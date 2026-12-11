import assert from "node:assert";
import http from "node:http";
import express from "express";
import { WebSocketServer } from "ws";
import axios from "axios";
import FormData from "form-data";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  setSkyportConfigOverride,
  destroySkyportAgents,
} from "../handlers/skyportRuntime.ts";
import {
  markServerSuspended,
  clearServerSuspension,
} from "../handlers/suspensions.ts";
import * as serverCore from "../modules/server/core.ts";

interface MockServerStateEntry {
  id: number;
  name: string;
  status: string;
  user_id: number;
  node_id: number;
  cargo_id: number;
  allocation_id: number;
  memory_mib: number;
  cpu_limit: number;
  disk_mib: number;
  backup_limit: number;
  allocation_limit: number;
  database_limit: number;
  docker_image: string;
  docker_image_override: string | null;
  startup_command_override: string | null;
  variables: Record<string, string>;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

interface MockBackupEntry {
  id: number;
  server_id: number;
  name: string;
  uuid: string;
  size_bytes: number;
  checksum: string | null;
  status: string;
  error: string | null;
  completed_at: string;
  created_at: string;
  updated_at: string;
}

interface MockDatabaseEntry {
  id: number;
  server_id: number;
  database_host_id: unknown;
  name: unknown;
  database: string;
  username: string;
  remote: unknown;
  password: string;
  host: { id: number; name: string; host: string; port: number };
  created_at: null;
  updated_at: null;
}

interface MockSubuserEntry {
  id: number;
  email: unknown;
  permissions: unknown;
  created_at: null;
  updated_at: null;
}

interface MockFirewallRuleEntry {
  id: number;
  server_id: number;
  created_at: null;
  updated_at: null;
  [key: string]: unknown;
}

interface MockSession {
  userinfo: { id: string; username: string; email: string };
  skyport: { id: number; name: string; username: string; email: string; is_admin: boolean; root_admin: boolean };
  pterodactyl: { id: number; name: string; username: string; email: string; is_admin: boolean; root_admin: boolean };
  adminStatusCache: { isAdmin: boolean; timestamp: number };
}

interface DynamicallyLoadedModule {
  load?: (app: express.Application, db: unknown) => Promise<void> | void;
  default?: {
    load?: (app: express.Application, db: unknown) => Promise<void> | void;
  };
}

async function readBody(req: http.IncomingMessage): Promise<Record<string, unknown> | Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  const raw = Buffer.concat(chunks);
  const ct = String(req.headers["content-type"] ?? "");
  if (ct.includes("application/json")) {
    return JSON.parse(raw.toString("utf8") || "{}") as Record<string, unknown>;
  }
  return raw;
}

async function runTests(): Promise<void> {
  console.log("=== Running Skyport End-to-End Integration Tests ===");

  // 1. Start mock skyportd WebSocket server
  const wsServer = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => wsServer.once("listening", resolve));
  const wsAddr = wsServer.address();
  assert.ok(wsAddr && typeof wsAddr !== "string");
  const wsPort = wsAddr.port;
  const wsCommandsReceived: string[] = [];

  wsServer.on("connection", (socket) => {
    socket.on("message", (raw: Buffer | string) => {
      const msg = JSON.parse(raw.toString("utf8")) as { event: string; args: string[] };
      if (msg.event === "auth") {
        socket.send(JSON.stringify({ event: "auth success", args: [] }));
        socket.send(JSON.stringify({ event: "status", args: ["running"] }));
      } else if (msg.event === "send command") {
        const cmd = msg.args[0];
        if (cmd !== undefined) {
          wsCommandsReceived.push(cmd);
          socket.send(JSON.stringify({ event: "console output", args: [`Executed: ${cmd}`] }));
        }
      }
    });
  });

  // 2. Start stateful mock Skyport Panel v1 HTTP server
  const state = {
    servers: new Map<number, MockServerStateEntry>([
      [
        42,
        {
          id: 42,
          name: "Alpha SMP",
          status: "running",
          user_id: 7,
          node_id: 1,
          cargo_id: 5,
          allocation_id: 100,
          memory_mib: 2048,
          cpu_limit: 100,
          disk_mib: 10240,
          backup_limit: 3,
          allocation_limit: 3,
          database_limit: 2,
          docker_image: "ghcr.io/skyport/java:21",
          docker_image_override: null,
          startup_command_override: null,
          variables: { SERVER_JARFILE: "paper.jar", EULA: "TRUE" },
          last_error: null,
          created_at: "2026-01-01T00:00:00Z",
          updated_at: "2026-01-01T00:00:00Z",
        },
      ],
    ]),
    files: new Map<string, string>([
      ["server.properties", "motd=Welcome to Skyport\nmax-players=20\n"],
    ]),
    backups: new Map<number, MockBackupEntry>([
      [
        10,
        {
          id: 10,
          server_id: 42,
          name: "Initial Backup",
          uuid: "bkp-10-uuid",
          size_bytes: 1024,
          checksum: "sha256:deadbeef",
          status: "completed",
          error: null,
          completed_at: "2026-01-01T01:00:00Z",
          created_at: "2026-01-01T00:59:00Z",
          updated_at: "2026-01-01T01:00:00Z",
        },
      ],
    ]),
    allocations: [
      { id: 100, node_id: 1, server_id: 42, bind_ip: "198.51.100.10", port: 25565, ip_alias: "play.skyport.test", is_assigned: true, is_primary: true, created_at: null, updated_at: null },
      { id: 101, node_id: 1, server_id: 42, bind_ip: "198.51.100.10", port: 25566, ip_alias: null, is_assigned: true, is_primary: false, created_at: null, updated_at: null },
    ],
    subusers: [
      { id: 50, email: "helper@example.com", permissions: ["control.console", "file.read"], created_at: null, updated_at: null },
    ] as MockSubuserEntry[],
    databases: [] as MockDatabaseEntry[],
    firewallRules: [] as MockFirewallRuleEntry[],
    powerCalls: [] as unknown[],
    reinstalled: false,
    uploadedPayloads: [] as unknown[],
    nextBackupId: 11,
    nextDbId: 1,
    nextRuleId: 1,
    nextSubuserId: 51,
  };

  const skyportServer = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const rawBody = req.method === "GET" || req.method === "HEAD" ? null : await readBody(req);
    const body: Record<string, unknown> =
      rawBody !== null && !Buffer.isBuffer(rawBody) ? rawBody : {};
    const json = (status: number, data: unknown): void => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };

    const p = url.pathname;
    if (p === "/api/v1/health") {
      json(200, { status: "ok", api_version: "v1", protocol_version: 2 });
      return;
    }
    if (p === "/api/v1/application/overview") {
      json(200, {
        object: "overview",
        attributes: {
          version: "1.0.0",
          protocol_version: 2,
          commit: "deadbeef",
          counts: { users: 2, admins: 1, nodes: 1, nodes_online: 1, locations: 1, cargos: 1, servers: state.servers.size, api_keys: 2 },
          allocated_resources: { memory_mib: 2048, disk_mib: 10240 },
          nodes: [{ id: 1, name: "EU-Node-1", fqdn: "eu1.skyport.test", status: "active", online: true, last_seen_at: "2026-01-01T00:00:00Z" }],
        },
      });
      return;
    }
    if (p === "/api/v1/application/users" && req.method === "GET") {
      const search = (url.searchParams.get("search") ?? "").toLowerCase();
      const users = [
        { object: "user", attributes: { id: 7, name: "Owner", email: "owner@example.com", is_admin: true, is_suspended: false, suspended_at: null, email_verified_at: null, two_factor_enabled: false, created_at: null, updated_at: null } },
        { object: "user", attributes: { id: 8, name: "Teammate", email: "teammate@example.com", is_admin: false, is_suspended: false, suspended_at: null, email_verified_at: null, two_factor_enabled: false, created_at: null, updated_at: null } },
      ].filter((u) => !search || u.attributes.email.toLowerCase().includes(search));
      json(200, { object: "list", data: users, meta: { pagination: { mode: "cursor", count: users.length, per_page: 100, next_cursor: null, previous_cursor: null, has_more_pages: false, links: { next: null, previous: null } } } });
      return;
    }
    if (p === "/api/v1/application/users/7" && req.method === "GET") {
      json(200, { object: "user", attributes: { id: 7, name: "Owner", email: "owner@example.com", is_admin: true, is_suspended: false, suspended_at: null, email_verified_at: null, two_factor_enabled: false, created_at: null, updated_at: null } });
      return;
    }
    if (p === "/api/v1/application/locations" && req.method === "GET") {
      json(200, {
        object: "list",
        data: [{ object: "location", attributes: { id: 1, name: "Frankfurt", country: "DE", created_at: null, updated_at: null, nodes_count: 1 } }],
        meta: { pagination: { mode: "cursor", count: 1, per_page: 100, next_cursor: null, previous_cursor: null, has_more_pages: false, links: { next: null, previous: null } } },
      });
      return;
    }
    if (p === "/api/v1/application/nodes" && req.method === "GET") {
      json(200, {
        object: "list",
        data: [{ object: "node", attributes: { id: 1, location_id: 1, name: "EU-Node-1", fqdn: "eu1.skyport.test", daemon_port: 8080, sftp_port: 2022, use_ssl: true, status: "active", connection_status: "online", online: true, daemon_uuid: null, daemon_version: "1.0.0", enrolled_at: null, last_seen_at: null, created_at: null, updated_at: null } }],
        meta: { pagination: { mode: "cursor", count: 1, per_page: 100, next_cursor: null, previous_cursor: null, has_more_pages: false, links: { next: null, previous: null } } },
      });
      return;
    }
    if (p === "/api/v1/application/cargo" && req.method === "GET") {
      json(200, {
        object: "list",
        data: [
          {
            object: "cargo",
            attributes: {
              id: 5, name: "Paper Minecraft", slug: "paper", author: "Skyport", description: "High-performance PaperMC server",
              source_type: "native", docker_images: { "Java 21": "ghcr.io/skyport/java:21", "Java 17": "ghcr.io/skyport/java:17" },
              docker_images_count: 2,
              variables: [
                { name: "Server Jar", env_variable: "SERVER_JARFILE", default_value: "paper.jar", user_viewable: true, user_editable: true },
                { name: "Locked Flag", env_variable: "LOCKED_FLAG", default_value: "1", user_viewable: true, user_editable: false },
              ],
              variables_count: 2, startup_command: "java -Xmx{{SERVER_MEMORY}}M -jar {{SERVER_JARFILE}}", requires_privileged: false, created_at: null, updated_at: null,
            },
          },
        ],
        meta: { pagination: { mode: "cursor", count: 1, per_page: 100, next_cursor: null, previous_cursor: null, has_more_pages: false, links: { next: null, previous: null } } },
      });
      return;
    }
    if (p === "/api/v1/application/cargo/5" && req.method === "GET") {
      json(200, {
        object: "cargo",
        attributes: {
          id: 5, name: "Paper Minecraft", slug: "paper", author: "Skyport", description: "PaperMC",
          source_type: "native", docker_images: { "Java 21": "ghcr.io/skyport/java:21", "Java 17": "ghcr.io/skyport/java:17" },
          docker_images_count: 2,
          variables: [
            { name: "Server Jar", env_variable: "SERVER_JARFILE", default_value: "paper.jar", user_viewable: true, user_editable: true },
            { name: "Locked Flag", env_variable: "LOCKED_FLAG", default_value: "1", user_viewable: true, user_editable: false },
          ],
          variables_count: 2, startup_command: "java -Xmx{{SERVER_MEMORY}}M -jar {{SERVER_JARFILE}}", requires_privileged: false, created_at: null, updated_at: null,
        },
      });
      return;
    }
    if (p === "/api/v1/application/depot" && req.method === "GET") {
      json(200, { object: "depot_catalog", attributes: { source_url: "https://depot.skyport.test", categories: [], items: [{ key: "paper", category: "minecraft", icon: "cube", name: "Paper", author: "Skyport", description: "Paper", slug: "paper", docker_image_count: 2, variable_count: 2 }], installed: { paper: 5 } } });
      return;
    }
    if (p === "/api/v1/application/servers" && req.method === "GET") {
      const uid = url.searchParams.get("user_id");
      const list = Array.from(state.servers.values())
        .filter((s) => !uid || String(s.user_id) === String(uid))
        .map((s) => ({
          object: "server",
          attributes: {
            ...s,
            node: { id: 1, name: "EU-Node-1", fqdn: "eu1.skyport.test", sftp_port: 2022, online: true },
            allocation: state.allocations[0],
          },
        }));
      json(200, { object: "list", data: list, meta: { pagination: { mode: "cursor", count: list.length, per_page: 100, next_cursor: null, previous_cursor: null, has_more_pages: false, links: { next: null, previous: null } } } });
      return;
    }
    if (p === "/api/v1/application/servers/42" && req.method === "GET") {
      json(200, { object: "server", attributes: state.servers.get(42) });
      return;
    }
    if (p === "/api/v1/application/servers/42/startup" && req.method === "PATCH") {
      const srv = state.servers.get(42);
      assert.ok(srv);
      if (Object.prototype.hasOwnProperty.call(body, "startup_command_override")) {
        srv.startup_command_override = (body.startup_command_override as string | null | undefined) ?? null;
      }
      if (Object.prototype.hasOwnProperty.call(body, "docker_image_override")) {
        srv.docker_image_override = (body.docker_image_override as string | null | undefined) ?? null;
      }
      srv.variables = (body.variables as Record<string, string> | undefined) ?? srv.variables;
      json(200, {
        object: "server",
        attributes: {
          ...srv,
          cargo: {
            id: 5,
            name: "Paper Minecraft",
            slug: "paper",
            startup_command: "java -Xmx{{SERVER_MEMORY}}M -jar {{SERVER_JARFILE}}",
          },
        },
        meta: { daemon_synced: true },
      });
      return;
    }
    if (p === "/api/v1/application/servers/42/reinstall" && req.method === "POST") {
      state.reinstalled = true;
      json(200, { object: "server", attributes: state.servers.get(42) });
      return;
    }

    // Client endpoints
    if (p === "/api/v1/client/servers/42" && req.method === "GET") {
      const srv = state.servers.get(42);
      assert.ok(srv);
      json(200, {
        object: "server",
        attributes: {
          id: srv.id, name: srv.name, status: srv.status, is_owner: true,
          limits: { memory_mib: srv.memory_mib, cpu_limit: srv.cpu_limit, disk_mib: srv.disk_mib },
          feature_limits: { backup_limit: srv.backup_limit, allocation_limit: srv.allocation_limit, database_limit: srv.database_limit },
          allowed_power_actions: { start: false, stop: true, restart: true, kill: true, reinstall: true },
          docker_image: srv.docker_image, last_error: null, created_at: srv.created_at, updated_at: srv.updated_at,
          node: { id: 1, name: "EU-Node-1", fqdn: "eu1.skyport.test", sftp_port: 2022, online: true },
          cargo: { id: 5, name: "Paper Minecraft", slug: "paper", effective_docker_image: srv.docker_image },
          allocation: state.allocations[0],
          allocations: state.allocations,
        },
      });
      return;
    }
    if (p === "/api/v1/client/servers/42/settings" && req.method === "GET") {
      const srv = state.servers.get(42);
      assert.ok(srv);
      json(200, {
        object: "server_settings",
        attributes: {
          id: 42, name: srv.name, status: srv.status, docker_image: srv.docker_image,
          effective_docker_image: srv.docker_image, effective_docker_image_label: "Java 21",
          startup_command: srv.startup_command_override ?? "java -Xmx2048M -jar paper.jar",
          startup_command_override: srv.startup_command_override,
          docker_image_override: srv.docker_image_override,
          cargo: { id: 5, name: "Paper Minecraft", docker_images: [{ image: "ghcr.io/skyport/java:21", label: "Java 21" }] },
          sftp: { host: "eu1.skyport.test", port: 2022 },
        },
      });
      return;
    }
    if (p === "/api/v1/client/servers/42/settings/general" && req.method === "PATCH") {
      const srv = state.servers.get(42);
      assert.ok(srv);
      srv.name = String(body.name);
      json(200, { object: "server_settings", attributes: { id: 42, name: body.name } });
      return;
    }
    if (p === "/api/v1/client/servers/42/settings/startup" && req.method === "PATCH") {
      const srv = state.servers.get(42);
      assert.ok(srv);
      srv.docker_image = String(body.docker_image);
      json(200, { object: "server_startup", attributes: { id: 42, docker_image: body.docker_image, effective_docker_image: body.docker_image } });
      return;
    }
    if (p === "/api/v1/client/servers/42/websocket" && req.method === "GET") {
      json(200, {
        object: "websocket_credentials",
        attributes: {
          socket: `ws://127.0.0.1:${wsPort}`,
          token: "skyport_ws_token_42",
          expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
        },
      });
      return;
    }
    if (p === "/api/v1/client/servers/42/power" && req.method === "POST") {
      state.powerCalls.push(body.signal);
      json(200, { object: "power_action", attributes: { ok: true, server: { id: 42, status: body.signal === "stop" ? "offline" : "running", allowed_actions: { start: true, stop: true, restart: true, kill: true, reinstall: true } } } });
      return;
    }
    if (p === "/api/v1/client/servers/42/files/list" && req.method === "GET") {
      const entries = Array.from(state.files.entries()).map(([name, content]) => ({
        kind: "file", name, path: name, permissions: "644", size_bytes: Buffer.byteLength(content), last_modified_at: 1700000000,
      }));
      json(200, { object: "directory_listing", attributes: { path: "", parent_path: null, entries } });
      return;
    }
    if (p === "/api/v1/client/servers/42/files/download" && req.method === "GET") {
      const fp = url.searchParams.get("path") ?? "";
      if (fp === "archive-test.zip") {
        const zipBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff, 0x00, 0xfe]);
        res.writeHead(200, {
          "Content-Type": "application/zip",
          "Content-Length": String(zipBytes.length),
          "Content-Disposition": 'attachment; filename="archive-test.zip"',
        });
        res.end(zipBytes);
        return;
      }
      json(404, { message: "File download endpoint not found" });
      return;
    }
    if (p === "/api/v1/client/servers/42/files/contents" && req.method === "GET") {
      const fp = url.searchParams.get("path") ?? "";
      const contents = state.files.get(fp);
      if (contents === undefined) {
        json(404, { message: "File not found" });
        return;
      }
      json(200, { object: "file_contents", attributes: { path: fp, contents, size_bytes: Buffer.byteLength(contents), permissions: "644", last_modified_at: 1700000000 } });
      return;
    }
    if (p === "/api/v1/client/servers/42/files/contents" && req.method === "PUT") {
      state.files.set(String(body.path), String(body.contents));
      json(200, { object: "file_action", attributes: { ok: true, message: "Saved" } });
      return;
    }
    if (p === "/api/v1/client/servers/42/files/upload" && req.method === "POST") {
      state.uploadedPayloads.push(rawBody);
      json(200, { object: "file_action", attributes: { ok: true, message: "Uploaded" } });
      return;
    }
    if (p === "/api/v1/client/servers/42/backups" && req.method === "GET") {
      const data = Array.from(state.backups.values()).map((b) => ({ object: "backup", attributes: b }));
      json(200, { object: "list", data, meta: { backup_limit: 3, pagination: { mode: "cursor", count: data.length, per_page: 100, next_cursor: null, previous_cursor: null, has_more_pages: false, links: { next: null, previous: null } } } });
      return;
    }
    if (p === "/api/v1/client/servers/42/backups" && req.method === "POST") {
      const id = state.nextBackupId++;
      const bkp: MockBackupEntry = {
        id,
        server_id: 42,
        name: String(body.name),
        uuid: `bkp-${id}-uuid`,
        size_bytes: 2048,
        checksum: null,
        status: "completed",
        error: null,
        completed_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      state.backups.set(id, bkp);
      json(201, { object: "backup", attributes: bkp });
      return;
    }
    if (p === "/api/v1/client/servers/42/backups/10/download" && req.method === "GET") {
      res.writeHead(200, {
        "Content-Type": "application/gzip",
        "Content-Disposition": 'attachment; filename="backup-10.tar.gz"',
      });
      res.end(Buffer.from("FAKE_GZIP_ARCHIVE_BYTES"));
      return;
    }
    if (p === "/api/v1/client/servers/42/backups/10/restore" && req.method === "POST") {
      const bkp = { ...state.backups.get(10), status: "restoring" };
      json(202, { object: "backup", attributes: bkp });
      return;
    }
    if (p === "/api/v1/client/servers/42/networking/allocations" && req.method === "GET") {
      json(200, { object: "list", data: state.allocations.map((a) => ({ object: "allocation", attributes: a })), meta: { allocations_enabled: true, allocation_limit: 3 } });
      return;
    }
    if (p === "/api/v1/client/servers/42/networking/allocations/primary" && req.method === "PATCH") {
      state.allocations.forEach((a) => {
        a.is_primary = a.id === body.allocation_id;
      });
      const primary = state.allocations.find((a) => a.is_primary);
      json(200, { object: "allocation", attributes: primary });
      return;
    }
    if (p === "/api/v1/client/servers/42/users" && req.method === "GET") {
      json(200, { object: "list", data: state.subusers.map((u) => ({ object: "server_subuser", attributes: u })), meta: { pagination: { mode: "cursor", count: state.subusers.length, per_page: 100, next_cursor: null, previous_cursor: null, has_more_pages: false, links: { next: null, previous: null } } } });
      return;
    }
    if (p === "/api/v1/client/servers/42/users" && req.method === "POST") {
      const created: MockSubuserEntry = { id: state.nextSubuserId++, email: body.email, permissions: body.permissions, created_at: null, updated_at: null };
      state.subusers.push(created);
      json(201, { object: "server_subuser", attributes: created });
      return;
    }
    if (p === "/api/v1/client/servers/42/users/51" && req.method === "PATCH") {
      const sub = state.subusers.find((u) => u.id === 51);
      if (sub) sub.permissions = body.permissions;
      json(200, { object: "server_subuser", attributes: sub });
      return;
    }
    if (p === "/api/v1/client/servers/42/users/51" && req.method === "DELETE") {
      state.subusers = state.subusers.filter((u) => u.id !== 51);
      res.writeHead(204);
      res.end();
      return;
    }
    if (p === "/api/v1/client/servers/42/databases" && req.method === "GET") {
      json(200, { object: "list", data: state.databases.map((d) => ({ object: "database", attributes: d })), meta: { database_limit: 2 } });
      return;
    }
    if (p === "/api/v1/client/servers/42/databases" && req.method === "POST") {
      const dbRow: MockDatabaseEntry = {
        id: state.nextDbId++,
        server_id: 42,
        database_host_id: body.database_host_id,
        name: body.database,
        database: `s42_${String(body.database)}`,
        username: "u42_abc",
        remote: body.remote ?? "%",
        password: "db_secret_password_1!",
        host: { id: 1, name: "MySQL 1", host: "db.skyport.test", port: 3306 },
        created_at: null,
        updated_at: null,
      };
      state.databases.push(dbRow);
      json(201, { object: "database", attributes: dbRow });
      return;
    }
    if (p === "/api/v1/client/servers/42/databases/1/rotate-password" && req.method === "POST") {
      const firstDb = state.databases[0];
      assert.ok(firstDb);
      firstDb.password = "rotated_secret_password_2!";
      json(200, { object: "database", attributes: firstDb });
      return;
    }
    if (p === "/api/v1/client/servers/42/databases/1" && req.method === "DELETE") {
      state.databases = [];
      res.writeHead(204);
      res.end();
      return;
    }
    if (p === "/api/v1/client/servers/42/networking/firewall" && req.method === "GET") {
      json(200, { object: "list", data: state.firewallRules.map((r) => ({ object: "firewall_rule", attributes: r })), meta: {} });
      return;
    }
    if (p === "/api/v1/client/servers/42/networking/firewall" && req.method === "POST") {
      const rule: MockFirewallRuleEntry = { id: state.nextRuleId++, server_id: 42, ...body, created_at: null, updated_at: null };
      state.firewallRules.push(rule);
      json(201, { object: "firewall_rule", attributes: rule });
      return;
    }
    if (p === "/api/v1/client/servers/42/networking/firewall/1" && req.method === "DELETE") {
      state.firewallRules = [];
      res.writeHead(204);
      res.end();
      return;
    }

    json(404, { message: `Unhandled mock route: ${req.method} ${p}` });
  });

  await new Promise<void>((resolve) => skyportServer.listen(0, "127.0.0.1", resolve));
  const skyportAddr = skyportServer.address();
  assert.ok(skyportAddr && typeof skyportAddr !== "string");
  const skyportPort = skyportAddr.port;

  setSkyportConfigOverride({
    domain: `http://127.0.0.1:${skyportPort}`,
    applicationKey: "skp_a_integration_test",
    clientKey: "skp_c_integration_test",
    timeoutMs: 5000,
    maxRetries: 1,
  });

  // 3. In-memory Prisma mock DB
  const suspensions = new Map<string, Record<string, unknown>>();
  const eggConfigs = new Map<string, Record<string, unknown>>();
  const locationConfigs = new Map<string, Record<string, unknown>>();
  const nodeConfigs = new Map<string, Record<string, unknown>>();
  const heliactylStore = new Map<string, Record<string, unknown>>();

  const mockDb = {
    user: {
      findUnique: async ({ where }: { where: { id?: string; skyportId?: number } }) => {
        if (where.id === "user-owner" || where.skyportId === 7) {
          return {
            id: "user-owner",
            username: "owner",
            email: "owner@example.com",
            skyportId: 7,
            panelUsername: "owner",
            packageName: "default",
            extraRam: 0,
            extraDisk: 0,
            extraCpu: 0,
            extraServers: 0,
            roles: [],
          };
        }
        return null;
      },
      findFirst: async () => null,
      findMany: async () => [],
    },
    heliactyl: {
      findUnique: async ({ where }: { where: { key: string } }) => heliactylStore.get(where.key) ?? null,
      upsert: async ({
        where,
        create,
        update,
      }: {
        where: { key: string };
        create: Record<string, unknown>;
        update: Record<string, unknown>;
      }) => {
        const existing = heliactylStore.get(where.key);
        const row = existing ? { ...existing, ...update } : { key: where.key, ...create };
        heliactylStore.set(where.key, row);
        return row;
      },
    },
    activityLog: {
      create: async () => ({}),
    },
    subuserServer: {
      findFirst: async () => null,
      findMany: async () => [],
      upsert: async () => ({}),
      deleteMany: async () => ({ count: 0 }),
    },
    serverSuspension: {
      findUnique: async ({ where }: { where: { serverId: string | number } }) =>
        suspensions.get(String(where.serverId)) ?? null,
      findMany: async () => Array.from(suspensions.values()),
      upsert: async ({
        where,
        create,
        update,
      }: {
        where: { serverId: string | number };
        create: Record<string, unknown>;
        update: Record<string, unknown>;
      }) => {
        const record = { id: 1, ...create, ...update, serverId: String(where.serverId) };
        suspensions.set(String(where.serverId), record);
        return record;
      },
      deleteMany: async ({ where }: { where: { serverId: string | number } }) => {
        suspensions.delete(String(where.serverId));
        return { count: 1 };
      },
    },
    eggCategory: {
      findMany: async () => [
        { id: "minecraft", name: "Minecraft", icon: "cube", orderIndex: 0 },
        { id: "other", name: "Other", icon: "box", orderIndex: 99 },
      ],
      upsert: async () => ({}),
    },
    eggConfig: {
      findMany: async () => Array.from(eggConfigs.values()),
      deleteMany: async () => ({ count: 0 }),
      upsert: async ({
        where,
        create,
        update,
      }: {
        where: { id: string };
        create: Record<string, unknown>;
        update: Record<string, unknown>;
      }) => {
        const row = { ...(eggConfigs.get(where.id) ?? {}), ...create, ...update, id: where.id };
        eggConfigs.set(where.id, row);
        return row;
      },
    },
    locationConfig: {
      findMany: async () => Array.from(locationConfigs.values()),
      deleteMany: async () => ({ count: 0 }),
      upsert: async ({
        where,
        create,
        update,
      }: {
        where: { id: string };
        create: Record<string, unknown>;
        update: Record<string, unknown>;
      }) => {
        const row = { ...(locationConfigs.get(where.id) ?? {}), ...create, ...update, id: where.id };
        locationConfigs.set(where.id, row);
        return row;
      },
    },
    nodeConfig: {
      findMany: async () => Array.from(nodeConfigs.values()),
      deleteMany: async () => ({ count: 0 }),
      upsert: async ({
        where,
        create,
        update,
      }: {
        where: { id: string };
        create: Record<string, unknown>;
        update: Record<string, unknown>;
      }) => {
        const row = { ...(nodeConfigs.get(where.id) ?? {}), ...create, ...update, id: where.id };
        nodeConfigs.set(where.id, row);
        return row;
      },
    },
    $transaction: async (ops: ((tx: unknown) => Promise<unknown>) | Array<Promise<unknown>>) => {
      if (typeof ops === "function") return ops(mockDb);
      return Promise.all(ops);
    },
  };

  // 4. Mount Toledo Express app with authenticated owner+admin session
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { session: MockSession }).session = {
      userinfo: { id: "user-owner", username: "owner", email: "owner@example.com" },
      skyport: { id: 7, name: "Owner", username: "owner", email: "owner@example.com", is_admin: true, root_admin: true },
      pterodactyl: { id: 7, name: "Owner", username: "owner", email: "owner@example.com", is_admin: true, root_admin: true },
      adminStatusCache: { isAdmin: true, timestamp: Date.now() },
    };
    next();
  });

  await serverCore.load(
    app,
    mockDb as unknown as Parameters<typeof serverCore.load>[1],
  );
  for (const modPath of [
    "../modules/api.ts",
    "../modules/admin.ts",
    "../modules/eggs.ts",
    "../modules/locations-nodes.ts",
    "../modules/server/servers.ts",
    "../modules/server/power.ts",
    "../modules/server/websocket.ts",
    "../modules/server/files_list.ts",
    "../modules/server/files_read.ts",
    "../modules/server/files_write.ts",
    "../modules/server/files_delete.ts",
    "../modules/server/files_transfer.ts",
    "../modules/server/backups.ts",
    "../modules/server/allocations.ts",
    "../modules/server/settings.ts",
    "../modules/server/startup.ts",
    "../modules/server/variables.ts",
    "../modules/server/users.ts",
    "../modules/server/databases.ts",
    "../modules/server/firewall.ts",
  ]) {
    const mod = (await import(modPath)) as DynamicallyLoadedModule;
    const loadFn = mod.load ?? mod.default?.load;
    if (typeof loadFn === "function") {
      await loadFn(app, mockDb);
    }
  }

  const toledoServer = http.createServer(app);
  await new Promise<void>((resolve) => toledoServer.listen(0, "127.0.0.1", resolve));
  const toledoAddr = toledoServer.address();
  assert.ok(toledoAddr && typeof toledoAddr !== "string");
  const toledoBase = `http://127.0.0.1:${toledoAddr.port}`;
  const client = axios.create({ baseURL: toledoBase, validateStatus: () => true });

  try {
    // Health & Settings
    const healthRes = await client.get("/api/v5/skyport/health");
    assert.strictEqual(healthRes.status, 200);
    assert.strictEqual(healthRes.data.ok, true);
    assert.strictEqual(healthRes.data.skyport.api_version, "v1");

    const settingsRes = await client.get("/api/v5/settings");
    assert.strictEqual(settingsRes.status, 200);
    assert.ok(settingsRes.data.skyport, "settings must expose skyport panel URL");
    assert.strictEqual(settingsRes.data.skyport, settingsRes.data.pterodactyl);
    console.log("PASS 1: Skyport health & settings aliases verified");

    // Server details & SFTP details + SFTP IP mode toggling
    const sftpGetRes = await client.get("/api/settings/sftp");
    assert.strictEqual(sftpGetRes.status, 200);
    assert.strictEqual(sftpGetRes.data.mode, "node");

    const srvRes = await client.get("/api/v5/server/42");
    assert.strictEqual(srvRes.status, 200);
    assert.strictEqual(srvRes.data.attributes.identifier, "42");
    assert.strictEqual(srvRes.data.attributes.sftp_details.ip, "eu1.skyport.test");
    assert.strictEqual(srvRes.data.attributes.sftp_details.mode, "node");
    assert.strictEqual(srvRes.data.attributes.sftp_details.port, 2022);

    const listSrvResNode = await client.get("/api/v5/servers");
    assert.strictEqual(listSrvResNode.status, 200);
    assert.strictEqual(listSrvResNode.data[0].attributes.sftp_details.ip, "eu1.skyport.test");

    const sftpPatchAlloc = await client.patch("/api/settings/sftp", { mode: "allocation" });
    assert.strictEqual(sftpPatchAlloc.status, 200);
    assert.strictEqual(sftpPatchAlloc.data.mode, "allocation");

    const srvResAlloc = await client.get("/api/v5/server/42");
    assert.strictEqual(srvResAlloc.status, 200);
    assert.strictEqual(srvResAlloc.data.attributes.sftp_details.ip, "play.skyport.test");
    assert.strictEqual(srvResAlloc.data.attributes.sftp_details.mode, "allocation");

    const listSrvResAlloc = await client.get("/api/v5/servers");
    assert.strictEqual(listSrvResAlloc.status, 200);
    assert.strictEqual(listSrvResAlloc.data[0].attributes.sftp_details.ip, "play.skyport.test");

    const sftpPatchNode = await client.patch("/api/settings/sftp", { mode: "node" });
    assert.strictEqual(sftpPatchNode.status, 200);
    assert.strictEqual(sftpPatchNode.data.mode, "node");

    const srvResNodeAgain = await client.get("/api/v5/server/42");
    assert.strictEqual(srvResNodeAgain.status, 200);
    assert.strictEqual(srvResNodeAgain.data.attributes.sftp_details.ip, "eu1.skyport.test");
    console.log("PASS 2: GET /api/v5/server/42 & /api/v5/servers honor SFTP IP mode toggles");

    // Power & live skyportd WebSocket command dispatch
    const powerRes = await client.post("/api/server/42/power", { signal: "restart" });
    assert.strictEqual(powerRes.status, 204);
    assert.deepStrictEqual(state.powerCalls, ["restart"]);

    const cmdRes = await client.post("/api/server/42/command", { command: "say Hello Skyport" });
    assert.strictEqual(cmdRes.status, 200);
    assert.ok(wsCommandsReceived.includes("say Hello Skyport"));

    const wsRes = await client.get("/api/server/42/websocket");
    assert.strictEqual(wsRes.status, 200);
    assert.strictEqual(wsRes.data.data.token, "skyport_ws_token_42");
    console.log("PASS 3: Power actions, skyportd WebSocket command, and WS credentials verified");

    // Per-server suspension enforcement
    type SuspensionDb = Parameters<typeof markServerSuspended>[0];
    await markServerSuspended(mockDb as unknown as SuspensionDb, 42, { reason: "Test lock" });
    const blockedStart = await client.post("/api/server/42/power", { signal: "start" });
    assert.strictEqual(blockedStart.status, 403);
    const blockedWs = await client.get("/api/server/42/websocket");
    assert.strictEqual(blockedWs.status, 403);
    await clearServerSuspension(mockDb as unknown as SuspensionDb, 42);
    console.log("PASS 4: Per-server suspension locks start & WebSocket cleanly");

    // Files: list, read, download raw, write, direct multipart upload
    const listRes = await client.get("/api/server/42/files/list");
    assert.strictEqual(listRes.status, 200);
    assert.strictEqual(listRes.data.data[0].attributes.name, "server.properties");

    const readRes = await client.get("/api/server/42/files/contents?file=server.properties");
    assert.strictEqual(readRes.status, 200);
    assert.ok(String(readRes.data).includes("motd=Welcome to Skyport"));

    const dlLinkRes = await client.get("/api/server/42/files/download?file=server.properties");
    assert.strictEqual(dlLinkRes.status, 200);
    assert.strictEqual(dlLinkRes.data.object, "signed_url");
    const dlRawRes = await client.get(String(dlLinkRes.data.attributes.url));
    assert.strictEqual(dlRawRes.status, 200);
    assert.ok(String(dlRawRes.data).includes("max-players=20"));

    const zipLinkRes = await client.get("/api/server/42/files/download?file=archive-test.zip");
    assert.strictEqual(zipLinkRes.status, 200);
    assert.strictEqual(zipLinkRes.data.object, "signed_url");
    assert.ok(String(zipLinkRes.data.attributes.url).startsWith("/api/server/42/files/download/raw?file="));
    const zipRawRes = await client.get<ArrayBuffer>(String(zipLinkRes.data.attributes.url), {
      responseType: "arraybuffer",
    });
    assert.strictEqual(zipRawRes.status, 200);
    assert.strictEqual(zipRawRes.headers["content-type"], "application/zip");
    assert.ok(
      Buffer.from(zipRawRes.data).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff, 0x00, 0xfe])),
    );

    const writeRes = await client.post("/api/server/42/files/write?file=eula.txt", "eula=true", {
      headers: { "Content-Type": "text/plain" },
    });
    assert.strictEqual(writeRes.status, 204);
    assert.strictEqual(state.files.get("eula.txt"), "eula=true");

    const form = new FormData();
    form.append("files", Buffer.from("plugin-binary-data"), { filename: "TestPlugin.jar", contentType: "application/java-archive" });
    const uploadRes = await client.post("/api/server/42/files/upload?directory=plugins", form, {
      headers: form.getHeaders(),
    });
    assert.strictEqual(uploadRes.status, 200);
    assert.deepStrictEqual(uploadRes.data.uploaded, ["TestPlugin.jar"]);
    assert.strictEqual(state.uploadedPayloads.length, 1);
    console.log("PASS 5: Files list, read, raw download proxy, write, and multipart upload verified");

    // Backups: list, create, stream download, restore
    const bkpList = await client.get("/api/server/42/backups");
    assert.strictEqual(bkpList.status, 200);
    assert.strictEqual(bkpList.data.meta.backup_limit, 3);

    const bkpCreate = await client.post("/api/server/42/backups", { name: "Pre-Migration" });
    assert.strictEqual(bkpCreate.status, 201);
    assert.strictEqual(bkpCreate.data.attributes.name, "Pre-Migration");

    const bkpDlDesc = await client.get("/api/server/42/backups/10/download");
    assert.strictEqual(bkpDlDesc.status, 200);
    const bkpStream = await client.get(String(bkpDlDesc.data.attributes.url), { responseType: "text" });
    assert.strictEqual(bkpStream.status, 200);
    assert.strictEqual(bkpStream.data, "FAKE_GZIP_ARCHIVE_BYTES");

    const bkpRestore = await client.post("/api/server/42/backups/10/restore");
    assert.strictEqual(bkpRestore.status, 202);
    assert.strictEqual(bkpRestore.data.attributes.status, "restoring");
    console.log("PASS 6: Backups list, create, gzip download proxy, and native restore verified");

    // Allocations: list, set-primary, alias 501
    const allocsRes = await client.get("/api/server/42/allocations");
    assert.strictEqual(allocsRes.status, 200);
    assert.strictEqual(allocsRes.data.length, 2);

    const setPrimRes = await client.post("/api/server/42/allocations/101/set-primary");
    assert.strictEqual(setPrimRes.status, 200);
    assert.strictEqual(state.allocations[1]?.is_primary, true);

    const aliasRes = await client.post("/api/server/42/allocations/101/alias", { alias: "x" });
    assert.strictEqual(aliasRes.status, 501);
    console.log("PASS 7: Allocations list, set-primary, and alias 501 verified");

    // Settings, Docker Image & Variables
    const renameRes = await client.post("/api/server/42/rename", { name: "Beta SMP" });
    assert.strictEqual(renameRes.status, 204);
    assert.strictEqual(state.servers.get(42)?.name, "Beta SMP");

    const dockerRes = await client.patch("/api/server/42/docker-image", { docker_image: "ghcr.io/skyport/java:17" });
    assert.strictEqual(dockerRes.status, 200);
    assert.strictEqual(dockerRes.data.attributes.docker_image, "ghcr.io/skyport/java:17");

    const startupCmdRes = await client.patch("/api/server/42/startup-command", {
      startup_command: "java -Xms512M -Xmx{{SERVER_MEMORY}}M -jar custom.jar",
    });
    assert.strictEqual(startupCmdRes.status, 200);
    assert.strictEqual(
      startupCmdRes.data.attributes.startup_command_override,
      "java -Xms512M -Xmx{{SERVER_MEMORY}}M -jar custom.jar",
    );
    assert.strictEqual(
      startupCmdRes.data.attributes.startup_command,
      "java -Xms512M -Xmx{{SERVER_MEMORY}}M -jar custom.jar",
    );

    const varsAfterOverride = await client.get("/api/server/42/variables");
    assert.strictEqual(varsAfterOverride.status, 200);
    assert.strictEqual(
      varsAfterOverride.data.meta.startup_command_override,
      "java -Xms512M -Xmx{{SERVER_MEMORY}}M -jar custom.jar",
    );

    const startupCmdReset = await client.patch("/api/server/42/startup-command", {
      startup_command: null,
    });
    assert.strictEqual(startupCmdReset.status, 200);
    assert.strictEqual(startupCmdReset.data.attributes.startup_command_override, null);
    assert.strictEqual(
      startupCmdReset.data.attributes.startup_command,
      "java -Xmx{{SERVER_MEMORY}}M -jar {{SERVER_JARFILE}}",
    );

    const reinstallRes = await client.post("/api/server/42/reinstall");
    assert.strictEqual(reinstallRes.status, 204);
    assert.strictEqual(state.reinstalled, true);

    const varsGet = await client.get("/api/server/42/variables");
    assert.strictEqual(varsGet.status, 200);
    assert.strictEqual(varsGet.data.data.length, 2);

    const varsPutOk = await client.put("/api/server/42/variables", { key: "SERVER_JARFILE", value: "purpur.jar" });
    assert.strictEqual(varsPutOk.status, 200);
    assert.strictEqual(varsPutOk.data.attributes.server_value, "purpur.jar");

    const varsPutLocked = await client.put("/api/server/42/variables", { key: "LOCKED_FLAG", value: "2" });
    assert.strictEqual(varsPutLocked.status, 403);
    console.log("PASS 8: Rename, Docker image PATCH, reinstall, and editable/locked variables verified");

    // Subusers
    const subAdd = await client.post("/api/server/42/users", { email: "teammate@example.com" });
    assert.strictEqual(subAdd.status, 201);
    assert.strictEqual(subAdd.data.attributes.email, "teammate@example.com");
    assert.strictEqual(subAdd.data.attributes.permissions.length, 31);

    const subPatch = await client.patch(`/api/server/42/users/${subAdd.data.attributes.id}`, { permissions: ["control.console", "control.start"] });
    assert.strictEqual(subPatch.status, 200);

    const subDel = await client.delete(`/api/server/42/users/${subAdd.data.attributes.id}`);
    assert.strictEqual(subDel.status, 204);
    console.log("PASS 9: Subuser create, update, delete with Skyport email check & 31 canonical permissions verified");

    // Skyport Native Databases & Firewall
    const dbCreate = await client.post("/api/server/42/databases", { database: "survival", remote: "%", database_host_id: 1 });
    assert.strictEqual(dbCreate.status, 201);
    const dbRotate = await client.post("/api/server/42/databases/1/rotate-password");
    assert.strictEqual(dbRotate.status, 200);
    assert.strictEqual(dbRotate.data.attributes.password, "rotated_secret_password_2!");
    const dbDel = await client.delete("/api/server/42/databases/1");
    assert.strictEqual(dbDel.status, 204);

    const fwCreate = await client.post("/api/server/42/firewall", { direction: "inbound", action: "allow", protocol: "tcp", source: "0.0.0.0/0", port_start: 25565, port_end: 25565, notes: "Minecraft" });
    assert.strictEqual(fwCreate.status, 201);
    const fwDel = await client.delete("/api/server/42/firewall/1");
    assert.strictEqual(fwDel.status, 204);
    console.log("PASS 10: Skyport native Databases & Firewall endpoints verified");

    // Admin Cargo sync, Depot, and Locations/Nodes sync
    const cargoSync = await client.post("/api/admin/eggs/sync", {});
    assert.strictEqual(cargoSync.status, 200);
    assert.strictEqual(cargoSync.data.syncedCount, 1);

    const depotRes = await client.get("/api/admin/depot");
    assert.strictEqual(depotRes.status, 200);
    assert.strictEqual(depotRes.data.attributes.items[0].key, "paper");

    const locNodeSync = await client.post("/api/admin/locations-nodes/sync", {});
    assert.strictEqual(locNodeSync.status, 200);
    assert.strictEqual(locNodeSync.data.locationCount, 1);
    assert.strictEqual(locNodeSync.data.nodeCount, 1);
    const syncedNode = nodeConfigs.get("1");
    assert.ok(syncedNode);
    assert.deepStrictEqual(JSON.parse(String(syncedNode.allocatedResources)), { memory: 2048, disk: 10240 });
    console.log("PASS 11: Admin Cargo sync, Depot catalog, and Locations/Nodes allocation sync verified");

    // Frontend skyportStats.js parser verification (ESM dynamic import when sibling frontend repo is present)
    const statsCandidates = [
      path.resolve(import.meta.dirname, "../../Toledo-Mono/src/lib/skyportStats.js"),
      path.resolve(import.meta.dirname, "../../frontend/src/lib/skyportStats.js"),
    ];
    const statsPath = statsCandidates.find((candidate) => fs.existsSync(candidate));
    if (statsPath) {
      const { parseSkyportStats } = (await import(pathToFileURL(statsPath).href)) as {
        parseSkyportStats: (input: unknown) => {
          cpuPercent: number;
          memoryBytes: number;
          diskBytes: number;
          rxBytes: number;
          txBytes: number;
          state: string;
        };
      };

      const skyportParsed = parseSkyportStats({
        disk_bytes: 52428800,
        server: 42,
        running: true,
        state: "running",
        stats: {
          CPUPerc: "37.50%",
          MemUsage: "512MiB / 2GiB",
          NetIO: "1.5MB / 2.5MB",
        },
      });
      assert.strictEqual(skyportParsed.cpuPercent, 37.5);
      assert.strictEqual(skyportParsed.memoryBytes, 512 * 1024 * 1024);
      assert.strictEqual(skyportParsed.diskBytes, 52428800);
      assert.strictEqual(skyportParsed.rxBytes, 1.5 * 1000 * 1000);
      assert.strictEqual(skyportParsed.txBytes, 2.5 * 1000 * 1000);
      assert.strictEqual(skyportParsed.state, "running");

      const legacyParsed = parseSkyportStats(
        JSON.stringify({ cpu_absolute: 14.2, memory_bytes: 1048576, disk_bytes: 2048, network: { rx_bytes: 100, tx_bytes: 200 }, state: "running" }),
      );
      assert.strictEqual(legacyParsed.cpuPercent, 14.2);
      assert.strictEqual(legacyParsed.memoryBytes, 1048576);
      console.log("PASS 12: Frontend skyportStats.js parser (skyportd object + legacy string) verified");
    } else {
      console.log("SKIP 12: Sibling frontend repository not present; skipping skyportStats.js ESM import check");
    }

    console.log("=== ALL SKYPORT INTEGRATION TESTS PASSED ===");
  } finally {
    setSkyportConfigOverride(null);
    destroySkyportAgents();
    toledoServer.close();
    skyportServer.close();
    wsServer.close();
  }
}

runTests()
  .then(() => process.exit(0))
  .catch((err: unknown) => {
    console.error("Skyport integration tests failed:", err);
    process.exit(1);
  });
