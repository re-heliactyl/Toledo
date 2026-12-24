import assert from "node:assert/strict";
import { once } from "node:events";
import express from "express";
import { closeConfigWatchers } from "../handlers/config.ts";
import { skyport } from "../handlers/skyportRuntime.ts";
import { load as loadServers } from "../modules/server/servers.ts";
import { load as loadSettings } from "../modules/server/settings.ts";

const PLACEMENT_ERROR = "This software is not available on the selected node";
const PINNED_CARGO = 5;
const UNPINNED_CARGO = 6;
const UNKNOWN_CARGO = 99;

let serverCargoId = PINNED_CARGO;
let serverNodeId = 3;
const transfers: Array<{ target_node_id: number; target_allocation_id: number }> = [];

// Fake panel: replace only the calls the two routes reach.
const panel = skyport.application;
function envelope() {
  return {
    object: "server",
    attributes: {
      id: 42,
      name: "pinned",
      status: "running",
      user_id: 7,
      node_id: serverNodeId,
      cargo_id: serverCargoId,
      active_transfer: null,
    },
  };
}
Object.assign(panel.servers, {
  get: async () => envelope(),
  listByUser: async () => [envelope()],
  transfer: async (_id: string, payload: (typeof transfers)[number]) => {
    transfers.push(payload);
    return { object: "server_transfer", attributes: payload };
  },
  create: async () => {
    throw new Error("creation must be refused before reaching the panel");
  },
});
Object.assign(panel.users, {
  get: async () => ({ object: "user", attributes: { id: 7, email: "owner@example.com" } }),
});
Object.assign(panel.nodes, {
  listFreeAllocations: async (nodeId: number) => [
    { object: "allocation", attributes: { id: nodeId * 100, is_assigned: false } },
  ],
});

function eggRow(cargoId: number, nodeId: string | null) {
  return {
    id: String(cargoId),
    skyportCargoId: cargoId,
    originalName: "Template",
    displayName: "Template",
    enabled: true,
    goldOnly: false,
    nodeId,
    packages: "[]",
    orderIndex: 0,
  };
}
const eggs = [eggRow(PINNED_CARGO, "3"), eggRow(UNPINNED_CARGO, null)];
const nodes = [3, 7].map((id) => ({
  id: String(id),
  skyportNodeId: id,
  locationId: "1",
  name: `node-${id}`,
  online: true,
  enabled: true,
  goldOnly: false,
  maxServers: null,
}));

const db = {
  eggConfig: {
    findMany: async () => eggs,
    findUnique: async ({ where }: { where: { skyportCargoId: number } }) =>
      eggs.find((egg) => egg.skyportCargoId === where.skyportCargoId) ?? null,
  },
  locationConfig: {
    findMany: async () => [
      { id: "1", skyportLocationId: 1, name: "loc", enabled: true, full: false, packages: "[]" },
    ],
  },
  nodeConfig: { findMany: async () => nodes },
  user: {
    findUnique: async () => ({
      packageName: null,
      skyportId: 7,
      extraRam: 100_000,
      extraDisk: 100_000,
      extraCpu: 10_000,
      extraServers: 10,
    }),
  },
  activityLog: { create: async () => ({}) },
};

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  Object.assign(req, {
    session: { userinfo: { id: "owner", username: "owner" }, skyport: { id: 7 } },
  });
  next();
});
await loadServers(app, db as unknown as Parameters<typeof loadServers>[1]);
await loadSettings(app, db as unknown as Parameters<typeof loadSettings>[1]);
const server = app.listen(0, "127.0.0.1");

try {
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  async function post(path: string, body: unknown) {
    const response = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as { error?: string } };
  }
  const transferTo = (nodeId: number) =>
    post("/api/server/42/transfer", { target_node_id: nodeId });

  const created = await post("/api/v5/servers", {
    name: "pinned",
    egg: String(PINNED_CARGO),
    nodeId: 7,
    ram: 128,
    disk: 1024,
    cpu: 50,
  });
  assert.deepEqual(created, { status: 400, body: { error: PLACEMENT_ERROR } });
  console.log("PASS: Creation refuses a pinned template on another node");

  assert.deepEqual(await transferTo(7), { status: 400, body: { error: PLACEMENT_ERROR } });
  assert.equal(transfers.length, 0);
  console.log("PASS: Transfer refuses to move a pinned template to another node");

  serverNodeId = 7;
  assert.equal((await transferTo(3)).status, 202);
  assert.deepEqual(transfers.pop(), { target_node_id: 3, target_allocation_id: 300 });
  console.log("PASS: A misplaced server can still be transferred to its pinned node");

  serverNodeId = 3;
  for (const cargoId of [UNPINNED_CARGO, UNKNOWN_CARGO]) {
    serverCargoId = cargoId;
    assert.equal((await transferTo(7)).status, 202);
    assert.deepEqual(transfers.pop(), { target_node_id: 7, target_allocation_id: 700 });
  }
  console.log("PASS: Templates without a node restriction still transfer freely");
} finally {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  await closeConfigWatchers();
}
