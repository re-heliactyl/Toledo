import assert from "node:assert/strict";
import { once } from "node:events";
import { after, before, beforeEach, mock, test } from "node:test";
import type { Server } from "node:http";
import express from "express";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import cache from "../handlers/cache.ts";
import { closeConfigWatchers } from "../handlers/config.ts";
import {
  skyport,
  type CreateServerPayload,
  type SkyportApplicationServerAttributes,
  type SkyportCargoVariable,
} from "../handlers/skyportRuntime.ts";
import * as adminModule from "../modules/admin.ts";
import * as apiModule from "../modules/api.ts";
import * as eggsModule from "../modules/eggs.ts";
import * as coreModule from "../modules/server/core.ts";
import * as serversModule from "../modules/server/servers.ts";
import * as startupModule from "../modules/server/startup.ts";

const SECRET = "dummy-hidden-value";
const STALE = "dummy-undefined-value";
const FULL_ENV = { JAR: "server.jar", LICENSE_KEY: SECRET, REMOVED_KEY: STALE };
const VISIBLE_ENV = { JAR: "server.jar" };
const DEFINITIONS: SkyportCargoVariable[] = [
  { name: "Jar", env_variable: "JAR", default_value: "server.jar", user_viewable: true },
  { name: "License", env_variable: "LICENSE_KEY", default_value: SECRET, user_viewable: false },
];

const eggRow = {
  id: "5",
  skyportCargoId: 5,
  originalName: "Paper",
  displayName: "Paper",
  description: "",
  dockerImage: "java:21",
  dockerImages: "{}",
  startup: "java -jar {{JAR}}",
  environment: JSON.stringify(FULL_ENV),
  variables: JSON.stringify(DEFINITIONS),
  enabled: true,
  orderIndex: 0,
};
const user = { id: "u1", username: "customer", email: "customer@example.com", skyportId: 7, coins: 0, roles: [] };

let isAdmin = false;
let eggRows = [eggRow];
let eggLookupFails = false;
let created: CreateServerPayload | null = null;

/** Prisma stand-in: tables without an entry are empty. */
const tables: Record<string, Record<string, () => Promise<unknown>>> = {
  user: { findUnique: async () => user },
  eggConfig: {
    findMany: async () => {
      if (eggLookupFails) throw new Error("database unavailable");
      return eggRows;
    },
  },
  locationConfig: { findMany: async () => [{ id: "1", skyportLocationId: 1, name: "EU", enabled: true }] },
  nodeConfig: {
    findMany: async () => [
      { id: "1", skyportNodeId: 1, locationId: "1", name: "Node", online: true, enabled: true },
    ],
  },
};
const db = new Proxy({} as PrismaClient, {
  get: (_target, table) =>
    new Proxy({}, {
      get: (_model, method) =>
        tables[String(table)]?.[String(method)] ??
        (async () => (method === "findMany" ? [] : null)),
    }),
});

function serverEnvelope() {
  const attributes: SkyportApplicationServerAttributes = {
    id: 42,
    name: "Server",
    status: "running",
    user_id: 7,
    node_id: 1,
    cargo_id: 5,
    allocation_id: 1,
    memory_mib: 512,
    cpu_limit: 50,
    disk_mib: 1024,
    backup_limit: 0,
    allocation_limit: 0,
    database_limit: 0,
    docker_image: "java:21",
    docker_image_override: null,
    startup_command_override: null,
    variables: { ...FULL_ENV },
    last_error: null,
    created_at: null,
    updated_at: null,
  };
  return { object: "server", attributes };
}

let server: Server;
let baseUrl = "";

before(async () => {
  const servers = skyport.application.servers;
  mock.method(servers, "listByUser", async () => [serverEnvelope()]);
  mock.method(servers, "listAll", async () => [serverEnvelope()]);
  mock.method(servers, "get", async () => serverEnvelope());
  mock.method(servers, "updateResources", async () => serverEnvelope());
  mock.method(servers, "updateStartup", async () => serverEnvelope());
  mock.method(servers, "create", async (payload: CreateServerPayload) => {
    created = payload;
    return serverEnvelope();
  });
  mock.method(skyport.application.users, "get", async () => ({
    object: "user",
    attributes: { id: 7, name: "Customer", email: user.email, is_admin: isAdmin },
  }));
  mock.method(skyport.application.cargo, "get", async () => ({
    object: "cargo",
    attributes: { id: 5, name: "Paper", variables: DEFINITIONS },
  }));
  mock.method(skyport.application.nodes, "listFreeAllocations", async () => [
    { object: "allocation", attributes: { id: 1, is_assigned: false } },
  ]);

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    Object.assign(req, { session: { userinfo: user, skyport: { id: 7, email: user.email } } });
    next();
  });
  for (const module of [coreModule, apiModule, adminModule, eggsModule, serversModule, startupModule]) {
    await module.load(app, db);
  }
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

beforeEach(async () => {
  isAdmin = false;
  eggRows = [eggRow];
  eggLookupFails = false;
  created = null;
  await cache.del(`ptero:user:${user.id}:servers`);
});

after(async () => {
  server.close();
  server.closeAllConnections();
  mock.restoreAll();
  await closeConfigWatchers();
});

async function call(path: string, method = "GET", body?: unknown, status = 200): Promise<unknown> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  assert.equal(response.status, status, `${method} ${path}: ${text}`);
  return JSON.parse(text);
}

interface ServerView {
  attributes: { variables: unknown; container: { environment: unknown; image: string } };
}

function assertServer(value: unknown, expected: Record<string, string>): void {
  const { attributes } = value as ServerView;
  assert.deepEqual(attributes.variables, expected);
  assert.deepEqual(attributes.container.environment, expected);
  assert.equal(attributes.container.image, "java:21");
}

test("GET /api/eggs only returns viewable variable defaults", async () => {
  const body = (await call("/api/eggs")) as { eggs: Array<{ info: { environment: unknown } }> };
  assert.deepEqual(body.eggs[0].info.environment, VISIBLE_ENV);
  assert.ok(!JSON.stringify(body).includes(SECRET));
  assert.ok(!JSON.stringify(body).includes(STALE));
});

test("customer server lists hide non-viewable variables", async () => {
  const init = (await call("/api/v5/init")) as { servers: unknown[] };
  assert.equal(init.servers.length, 1);
  assertServer(init.servers[0], VISIBLE_ENV);

  const list = (await call("/api/v5/servers")) as unknown[];
  assert.equal(list.length, 1);
  assertServer(list[0], VISIBLE_ENV);
});

test("server creation uses the full environment but does not return hidden values", async () => {
  await call("/api/v5/servers");
  const body = { name: "Server", egg: "5", nodeId: "1", ram: 512, disk: 1024, cpu: 50 };
  assertServer(await call("/api/v5/servers", "POST", body, 201), VISIBLE_ENV);
  assert.deepEqual(created?.variables, FULL_ENV);

  const list = (await call("/api/v5/servers")) as unknown[];
  assert.equal(list.length, 2, "the created server is appended to the cached list");
  for (const entry of list) assertServer(entry, VISIBLE_ENV);
});

test("server update responses hide non-viewable variables", async () => {
  const resources = { ram: 512, disk: 1024, cpu: 50 };
  assertServer(await call("/api/v5/servers/42", "PATCH", resources), VISIBLE_ENV);
  const startup = { environment: { JAR: "server.jar" } };
  assertServer(await call("/api/server/42/startup", "PUT", startup), VISIBLE_ENV);
});

test("servers expose no variables when the Cargo definition is unavailable", async () => {
  eggRows = [];
  assertServer(((await call("/api/v5/servers")) as unknown[])[0], {});

  await cache.del(`ptero:user:${user.id}:servers`);
  eggLookupFails = true;
  assertServer(((await call("/api/v5/servers")) as unknown[])[0], {});
});

test("administrator endpoints keep the full environment", async () => {
  await call("/api/admin/eggs", "GET", undefined, 403);
  isAdmin = true;
  const catalog = (await call("/api/admin/eggs")) as {
    eggs: Record<string, { environment: unknown; variables: unknown }>;
  };
  assert.deepEqual(catalog.eggs["5"].environment, FULL_ENV);
  assert.deepEqual(catalog.eggs["5"].variables, DEFINITIONS);
  assertServer(((await call("/api/servers")) as { data: unknown[] }).data[0], FULL_ENV);
});
