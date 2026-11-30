"use strict";

const express = require("express");
const log = require("../handlers/log.js");
const { validate, validateMultiple, schemas } = require("../handlers/validate");
const createAuthz = require("../handlers/authz");
const { skyport, extractSkyportError } = require("../handlers/skyportRuntime");

const LAST_SYNC_KEY = "locations-nodes-last-sync";

const HeliactylModule = {
  name: "Locations & Nodes",
  version: "1.2.0",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Dynamic location and node management synced with Skyport Panel v1",
  author: {
    name: "aachul123",
    email: "ludo@overnode.fr",
    url: "https://achul123.pages.dev/",
  },
  dependencies: [],
  permissions: [],
  routes: [],
  config: {},
  hooks: [],
  tags: ["core"],
  license: "MIT",
};

module.exports.HeliactylModule = HeliactylModule;
module.exports.checkAdminStatus = checkAdminStatus;

function safeJsonParse(value, fallback) {
  if (!value) return fallback;

  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

async function checkAdminStatus(req, res, db, requiredPerm = "admin.nodes.view") {
  const authz = createAuthz(db);
  if (requiredPerm === "admin.nodes.edit") {
    return (
      (await authz.hasPermission(req, "admin.nodes.edit")) ||
      (await authz.hasPermission(req, "admin.nodes.manage"))
    );
  }
  if (requiredPerm === "admin.nodes.view") {
    return (
      (await authz.hasPermission(req, "admin.nodes.view")) ||
      (await authz.hasPermission(req, "admin.nodes.edit")) ||
      (await authz.hasPermission(req, "admin.nodes.manage"))
    );
  }
  return authz.hasPermission(req, requiredPerm);
}

async function getLocationsFromDB(db) {
  const locations = await db.locationConfig.findMany({
    orderBy: [{ orderIndex: "asc" }, { skyportLocationId: "asc" }],
  });

  return locations.map((location) => ({
    id: location.id,
    skyportLocationId: location.skyportLocationId,
    pterodactylLocationId: location.skyportLocationId,
    name: location.name,
    country: location.country || "",
    description: location.description,
    enabled: location.enabled,
    packages: safeJsonParse(location.packages, []),
    full: location.full,
    flags: safeJsonParse(location.flags, []),
    order: location.orderIndex,
    lastSyncedAt: location.lastSyncedAt?.toISOString() || null,
  }));
}

async function getNodesFromDB(db) {
  const nodes = await db.nodeConfig.findMany({
    include: {
      location: true,
    },
    orderBy: [{ locationId: "asc" }, { skyportNodeId: "asc" }],
  });

  return nodes.map((node) => ({
    id: node.id,
    skyportNodeId: node.skyportNodeId,
    pterodactylNodeId: node.skyportNodeId,
    locationId: node.locationId,
    locationName: node.location?.name || null,
    name: node.name,
    fqdn: node.fqdn,
    daemonPort: node.daemonPort,
    sftpPort: node.sftpPort,
    useSsl: Boolean(node.useSsl),
    online: Boolean(node.online),
    connectionStatus: node.connectionStatus || "offline",
    serverCount: Number(node.serverCount || 0),
    maxServers: node.maxServers ?? null,
    allocated_resources: safeJsonParse(node.allocatedResources, { memory: 0, disk: 0 }),
    enabled: node.enabled,
    goldOnly: Boolean(node.goldOnly),
    lastSyncedAt: node.lastSyncedAt?.toISOString() || null,
  }));
}

async function syncLocationsAndNodes(db) {
  const [rawLocations, rawNodes, rawServers, existingLocations, existingNodes] = await Promise.all([
    skyport.application.locations.listAll(),
    skyport.application.nodes.listAll({ include: "location" }),
    skyport.application.servers.listAll(),
    db.locationConfig.findMany(),
    db.nodeConfig.findMany(),
  ]);

  const existingLocationMap = new Map(existingLocations.map((location) => [location.id, location]));
  const existingNodeMap = new Map(existingNodes.map((node) => [node.id, node]));
  const syncedAt = new Date();

  // Aggregate active server counts and allocated memory/disk per Skyport node
  const serverCountByNodeId = new Map();
  const allocatedByNodeId = new Map();
  for (const server of rawServers) {
    const nodeKey = String(server.attributes.node_id);
    serverCountByNodeId.set(nodeKey, (serverCountByNodeId.get(nodeKey) || 0) + 1);
    const current = allocatedByNodeId.get(nodeKey) || { memory: 0, disk: 0 };
    current.memory += Number(server.attributes.memory_mib) || 0;
    current.disk += Number(server.attributes.disk_mib) || 0;
    allocatedByNodeId.set(nodeKey, current);
  }

  const locationIdsWithNodes = new Set(
    rawNodes.map((node) => String(node.attributes.location_id)),
  );

  const locationRows = rawLocations.map((location, index) => {
    const locationId = String(location.attributes.id);
    const existing = existingLocationMap.get(locationId);
    const hasNodes = locationIdsWithNodes.has(locationId);
    const country = location.attributes.country || "";

    return {
      id: locationId,
      skyportLocationId: location.attributes.id,
      name: existing?.name || location.attributes.name || `Location ${locationId}`,
      country,
      description: existing?.description || country,
      enabled: existing?.enabled ?? hasNodes,
      packages: existing?.packages || "[]",
      full: existing?.full ?? false,
      flags: existing?.flags || "[]",
      orderIndex: existing?.orderIndex ?? index,
      lastSyncedAt: syncedAt,
    };
  });

  const availableLocationIds = new Set(locationRows.map((location) => location.id));

  const nodeRows = rawNodes
    .filter((node) => availableLocationIds.has(String(node.attributes.location_id)))
    .map((node) => {
      const attrs = node.attributes;
      const nodeId = String(attrs.id);
      const existing = existingNodeMap.get(nodeId);
      const allocated = allocatedByNodeId.get(nodeId) || { memory: 0, disk: 0 };
      const serverCount = serverCountByNodeId.has(nodeId)
        ? serverCountByNodeId.get(nodeId)
        : Number(attrs.servers_count || 0);

      return {
        id: nodeId,
        skyportNodeId: attrs.id,
        locationId: String(attrs.location_id),
        name: attrs.name,
        fqdn: attrs.fqdn,
        daemonPort: attrs.daemon_port || 8080,
        sftpPort: attrs.sftp_port || 2022,
        useSsl: Boolean(attrs.use_ssl),
        online: Boolean(attrs.online),
        connectionStatus: attrs.connection_status || (attrs.online ? "online" : "offline"),
        serverCount,
        maxServers: existing?.maxServers ?? null,
        allocatedResources: JSON.stringify(allocated),
        enabled: existing?.enabled ?? true,
        goldOnly: existing?.goldOnly ?? false,
        lastSyncedAt: syncedAt,
      };
    });

  await db.$transaction([
    ...locationRows.map((location) =>
      db.locationConfig.upsert({
        where: { id: location.id },
        update: {
          skyportLocationId: location.skyportLocationId,
          name: location.name,
          country: location.country,
          description: location.description,
          enabled: location.enabled,
          packages: location.packages,
          full: location.full,
          flags: location.flags,
          orderIndex: location.orderIndex,
          lastSyncedAt: location.lastSyncedAt,
        },
        create: location,
      }),
    ),
    ...nodeRows.map((node) =>
      db.nodeConfig.upsert({
        where: { id: node.id },
        update: {
          skyportNodeId: node.skyportNodeId,
          locationId: node.locationId,
          name: node.name,
          fqdn: node.fqdn,
          daemonPort: node.daemonPort,
          sftpPort: node.sftpPort,
          useSsl: node.useSsl,
          online: node.online,
          connectionStatus: node.connectionStatus,
          serverCount: node.serverCount,
          maxServers: node.maxServers,
          allocatedResources: node.allocatedResources,
          enabled: node.enabled,
          goldOnly: node.goldOnly,
          lastSyncedAt: node.lastSyncedAt,
        },
        create: node,
      }),
    ),
    ...(locationRows.length > 0
      ? [
          db.nodeConfig.deleteMany({
            where: {
              id: {
                notIn: nodeRows.map((node) => node.id),
              },
            },
          }),
          db.locationConfig.deleteMany({
            where: {
              id: {
                notIn: locationRows.map((location) => location.id),
              },
            },
          }),
        ]
      : []),
    db.heliactyl.upsert({
      where: { key: LAST_SYNC_KEY },
      update: { value: JSON.stringify(syncedAt.toISOString()) },
      create: { key: LAST_SYNC_KEY, value: JSON.stringify(syncedAt.toISOString()) },
    }),
  ]);

  return {
    syncedCount: nodeRows.length,
    locationCount: locationRows.length,
    nodeCount: nodeRows.length,
    lastSync: syncedAt.toISOString(),
  };
}

module.exports.getLocationsFromDB = getLocationsFromDB;
module.exports.getNodesFromDB = getNodesFromDB;
module.exports.syncLocationsAndNodes = syncLocationsAndNodes;

module.exports.load = async function (app, db) {
  const router = express.Router();

  router.get("/locations", validate(schemas.emptyPayload, "query"), async (req, res) => {
    try {
      const [locations, nodes] = await Promise.all([
        db.locationConfig.count({ where: { enabled: true } }),
        db.nodeConfig.count({ where: { enabled: true } }),
      ]);

      res.json({ locations, nodes });
    } catch (error) {
      console.error("Error fetching location counts:", error);
      res.status(500).json({ error: "Failed to fetch location counts" });
    }
  });

  router.get("/admin/locations-nodes", validate(schemas.emptyPayload, "query"), async (req, res) => {
    if (!(await checkAdminStatus(req, res, db))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      let [locations, nodes] = await Promise.all([getLocationsFromDB(db), getNodesFromDB(db)]);

      if (locations.length === 0) {
        await syncLocationsAndNodes(db);
        [locations, nodes] = await Promise.all([getLocationsFromDB(db), getNodesFromDB(db)]);
      }

      const nodesByLocationId = nodes.reduce((accumulator, node) => {
        if (!accumulator[node.locationId]) {
          accumulator[node.locationId] = [];
        }
        accumulator[node.locationId].push(node);
        return accumulator;
      }, {});

      const lastSyncRow = await db.heliactyl.findUnique({ where: { key: LAST_SYNC_KEY } });

      res.json({
        locations: locations.map((location) => ({
          ...location,
          nodes: nodesByLocationId[location.id] || [],
        })),
        lastSync: lastSyncRow ? safeJsonParse(lastSyncRow.value, null) : null,
      });
    } catch (error) {
      console.error("Error fetching locations and nodes:", error);
      res.status(500).json({ error: "Failed to fetch locations and nodes" });
    }
  });

  router.post("/admin/locations-nodes/sync", validate(schemas.emptyPayload), async (req, res) => {
    if (!(await checkAdminStatus(req, res, db, "admin.nodes.manage"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const syncResult = await syncLocationsAndNodes(db);

      log(
        "locations_nodes_synced",
        `${req.session.userinfo.username} synced ${syncResult.locationCount} locations and ${syncResult.nodeCount} nodes from Skyport.`,
      );

      res.json({
        success: true,
        ...syncResult,
      });
    } catch (error) {
      const err = extractSkyportError(error);
      console.error("Error syncing locations and nodes from Skyport:", err.message);
      res.status(500).json({ error: "Failed to sync locations and nodes from Skyport" });
    }
  });

  router.patch(
    "/admin/locations/:id",
    validateMultiple({ params: schemas.stringIdParam, body: schemas.locationConfigUpdate }),
    async (req, res) => {
    if (!(await checkAdminStatus(req, res, db, "admin.nodes.edit"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const locationId = req.params.id;
      const existing = await db.locationConfig.findUnique({ where: { id: locationId } });

      if (!existing) {
        return res.status(404).json({ error: "Location not found" });
      }

      const updates = {};
      if (req.body.name !== undefined) updates.name = req.body.name;
      if (req.body.description !== undefined) updates.description = req.body.description;
      if (req.body.enabled !== undefined) updates.enabled = req.body.enabled;
      if (req.body.packages !== undefined) updates.packages = JSON.stringify(req.body.packages);
      if (req.body.full !== undefined) updates.full = req.body.full;
      if (req.body.flags !== undefined) updates.flags = JSON.stringify(req.body.flags);
      if (req.body.order !== undefined) updates.orderIndex = req.body.order;

      const location = await db.locationConfig.update({
        where: { id: locationId },
        data: updates,
      });

      res.json({
        success: true,
        location: {
          id: location.id,
          skyportLocationId: location.skyportLocationId,
          pterodactylLocationId: location.skyportLocationId,
          name: location.name,
          country: location.country || "",
          description: location.description,
          enabled: location.enabled,
          packages: safeJsonParse(location.packages, []),
          full: location.full,
          flags: safeJsonParse(location.flags, []),
          order: location.orderIndex,
          lastSyncedAt: location.lastSyncedAt?.toISOString() || null,
        },
      });
    } catch (error) {
      console.error("Error updating location:", error);
      res.status(500).json({ error: "Failed to update location" });
    }
  });

  router.patch(
    "/admin/locations/:id/toggle",
    validate(schemas.idParam, "params"),
    async (req, res) => {
      if (!(await checkAdminStatus(req, res, db, "admin.nodes.edit"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const locationId = req.params.id;
        const existing = await db.locationConfig.findUnique({ where: { id: locationId } });

        if (!existing) {
          return res.status(404).json({ error: "Location not found" });
        }

        const location = await db.locationConfig.update({
          where: { id: locationId },
          data: { enabled: !existing.enabled },
        });

        res.json({ success: true, enabled: location.enabled });
      } catch (error) {
        console.error("Error toggling location:", error);
        res.status(500).json({ error: "Failed to toggle location" });
      }
    },
  );

  router.patch(
    "/admin/nodes/:id",
    validateMultiple({ params: schemas.stringIdParam, body: schemas.nodeConfigUpdate }),
    async (req, res) => {
    if (!(await checkAdminStatus(req, res, db, "admin.nodes.edit"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const nodeId = req.params.id;
      const existing = await db.nodeConfig.findUnique({ where: { id: nodeId } });

      if (!existing) {
        return res.status(404).json({ error: "Node not found" });
      }

      const updates = {};
      if (req.body.enabled !== undefined) updates.enabled = req.body.enabled;
      if (req.body.goldOnly !== undefined) updates.goldOnly = req.body.goldOnly;
      if (req.body.maxServers !== undefined) {
        updates.maxServers =
          req.body.maxServers === null ? null : Math.max(0, Number(req.body.maxServers));
      }

      const node = await db.nodeConfig.update({
        where: { id: nodeId },
        data: updates,
      });

      log(
        "node_updated",
        `${req.session.userinfo.username} updated node ${node.name} (enabled: ${node.enabled}, goldOnly: ${node.goldOnly}, maxServers: ${node.maxServers ?? "unlimited"})`,
      );

      res.json({
        success: true,
        enabled: node.enabled,
        goldOnly: node.goldOnly,
        serverCount: Number(node.serverCount || 0),
        maxServers: node.maxServers ?? null,
      });
    } catch (error) {
      console.error("Error updating node:", error);
      res.status(500).json({ error: "Failed to update node" });
    }
  });

  router.patch("/admin/nodes/:id/toggle", validate(schemas.idParam, "params"), async (req, res) => {
    if (!(await checkAdminStatus(req, res, db, "admin.nodes.edit"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const nodeId = req.params.id;
      const existing = await db.nodeConfig.findUnique({ where: { id: nodeId } });

      if (!existing) {
        return res.status(404).json({ error: "Node not found" });
      }

      const node = await db.nodeConfig.update({
        where: { id: nodeId },
        data: { enabled: !existing.enabled },
      });

      res.json({ success: true, enabled: node.enabled, goldOnly: node.goldOnly });
    } catch (error) {
      console.error("Error toggling node:", error);
      res.status(500).json({ error: "Failed to toggle node" });
    }
  });

  router.patch(
    "/admin/nodes/:id/toggle-gold",
    validate(schemas.idParam, "params"),
    async (req, res) => {
      if (!(await checkAdminStatus(req, res, db, "admin.nodes.edit"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const nodeId = req.params.id;
        const existing = await db.nodeConfig.findUnique({ where: { id: nodeId } });

        if (!existing) {
          return res.status(404).json({ error: "Node not found" });
        }

        const node = await db.nodeConfig.update({
          where: { id: nodeId },
          data: { goldOnly: !existing.goldOnly },
        });

        log(
          "node_gold_only_toggled",
          `${req.session.userinfo.username} set Gold Only to ${node.goldOnly} on node ${node.name}`,
        );

        res.json({ success: true, goldOnly: node.goldOnly, enabled: node.enabled });
      } catch (error) {
        console.error("Error toggling node gold only status:", error);
        res.status(500).json({ error: "Failed to toggle node gold only status" });
      }
    },
  );

  app.use("/api", router);
};
