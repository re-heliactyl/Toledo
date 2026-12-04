import express, { type Application, type Request, type Response } from "express";
import type { Prisma, PrismaClient } from "../generated/sqlite-client/index.js";
import log from "../handlers/log.ts";
import { validate, validateMultiple, schemas } from "../handlers/validate.ts";
import createAuthz, { type AuthzDb, type AuthzRequest } from "../handlers/authz.ts";
import { skyport, extractSkyportError } from "../handlers/skyportRuntime.ts";

const LAST_SYNC_KEY = "locations-nodes-last-sync";

export const HeliactylModule = {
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

export interface AllocatedResources {
  memory: number;
  disk: number;
}

export interface LocationEntry {
  id: string;
  skyportLocationId: number;
  pterodactylLocationId: number;
  name: string;
  country: string;
  description: string;
  enabled: boolean;
  packages: string[];
  full: boolean;
  flags: string[];
  order: number;
  lastSyncedAt: string | null;
}

export interface NodeEntry {
  id: string;
  skyportNodeId: number;
  pterodactylNodeId: number;
  locationId: string;
  locationName: string | null;
  name: string;
  fqdn: string;
  daemonPort: number;
  sftpPort: number;
  useSsl: boolean;
  online: boolean;
  connectionStatus: string;
  serverCount: number;
  maxServers: number | null;
  allocated_resources: AllocatedResources;
  enabled: boolean;
  goldOnly: boolean;
  lastSyncedAt: string | null;
}

export interface SyncLocationsNodesResult {
  syncedCount: number;
  locationCount: number;
  nodeCount: number;
  lastSync: string;
}

interface LocationConfigUpdateBody {
  name?: string;
  description?: string;
  enabled?: boolean;
  packages?: string[];
  full?: boolean;
  flags?: string[];
  order?: number;
}

interface NodeConfigUpdateBody {
  enabled?: boolean;
  goldOnly?: boolean;
  maxServers?: number | null;
}

function safeJsonParse<T>(value: string | null | undefined, fallback: T): T {
  if (!value) return fallback;

  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export async function checkAdminStatus(
  req: Request,
  _res: Response,
  db: PrismaClient,
  requiredPerm = "admin.nodes.view",
): Promise<boolean> {
  const authz = createAuthz(db as unknown as AuthzDb);
  const authReq = req as unknown as AuthzRequest;
  if (requiredPerm === "admin.nodes.edit") {
    return (
      (await authz.hasPermission(authReq, "admin.nodes.edit")) ||
      (await authz.hasPermission(authReq, "admin.nodes.manage"))
    );
  }
  if (requiredPerm === "admin.nodes.view") {
    return (
      (await authz.hasPermission(authReq, "admin.nodes.view")) ||
      (await authz.hasPermission(authReq, "admin.nodes.edit")) ||
      (await authz.hasPermission(authReq, "admin.nodes.manage"))
    );
  }
  return authz.hasPermission(authReq, requiredPerm);
}

export async function getLocationsFromDB(db: PrismaClient): Promise<LocationEntry[]> {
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
    packages: safeJsonParse<string[]>(location.packages, []),
    full: location.full,
    flags: safeJsonParse<string[]>(location.flags, []),
    order: location.orderIndex,
    lastSyncedAt: location.lastSyncedAt?.toISOString() || null,
  }));
}

export async function getNodesFromDB(db: PrismaClient): Promise<NodeEntry[]> {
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
    allocated_resources: safeJsonParse<AllocatedResources>(node.allocatedResources, {
      memory: 0,
      disk: 0,
    }),
    enabled: node.enabled,
    goldOnly: Boolean(node.goldOnly),
    lastSyncedAt: node.lastSyncedAt?.toISOString() || null,
  }));
}

export async function syncLocationsAndNodes(db: PrismaClient): Promise<SyncLocationsNodesResult> {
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
  const serverCountByNodeId = new Map<string, number>();
  const allocatedByNodeId = new Map<string, AllocatedResources>();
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
        ? (serverCountByNodeId.get(nodeId) ?? 0)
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
          allocatedResources: node.allocatedResources,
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

export async function load(app: Application, db: PrismaClient): Promise<void> {
  const router = express.Router();
  const authz = createAuthz(db as unknown as AuthzDb);

  router.get(
    "/locations",
    validate(schemas.emptyPayload, "query"),
    async (_req: Request, res: Response) => {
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
    },
  );

  router.get(
    "/admin/locations-nodes",
    validate(schemas.emptyPayload, "query"),
    async (req: Request, res: Response) => {
      if (!(await checkAdminStatus(req, res, db))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        let [locations, nodes] = await Promise.all([getLocationsFromDB(db), getNodesFromDB(db)]);

        if (locations.length === 0) {
          await syncLocationsAndNodes(db);
          [locations, nodes] = await Promise.all([getLocationsFromDB(db), getNodesFromDB(db)]);
        }

        const nodesByLocationId: Record<string, NodeEntry[]> = {};
        for (const node of nodes) {
          if (!nodesByLocationId[node.locationId]) {
            nodesByLocationId[node.locationId] = [];
          }
          nodesByLocationId[node.locationId].push(node);
        }

        const lastSyncRow = await db.heliactyl.findUnique({ where: { key: LAST_SYNC_KEY } });

        res.json({
          locations: locations.map((location) => ({
            ...location,
            nodes: nodesByLocationId[location.id] || [],
          })),
          lastSync: lastSyncRow ? safeJsonParse<unknown>(lastSyncRow.value, null) : null,
        });
      } catch (error) {
        console.error("Error fetching locations and nodes:", error);
        res.status(500).json({ error: "Failed to fetch locations and nodes" });
      }
    },
  );

  router.post(
    "/admin/locations-nodes/sync",
    validate(schemas.emptyPayload),
    async (req: Request, res: Response) => {
      if (!(await checkAdminStatus(req, res, db, "admin.nodes.manage"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const syncResult = await syncLocationsAndNodes(db);
        const actor = authz.getSessionUser(req as unknown as AuthzRequest);

        log(
          "locations_nodes_synced",
          `${actor?.username || "Admin"} synced ${syncResult.locationCount} locations and ${syncResult.nodeCount} nodes from Skyport.`,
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
    },
  );

  router.patch(
    "/admin/locations/:id",
    validateMultiple({ params: schemas.stringIdParam, body: schemas.locationConfigUpdate }),
    async (req: Request, res: Response) => {
      if (!(await checkAdminStatus(req, res, db, "admin.nodes.edit"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const locationId = String(req.params.id);
        const existing = await db.locationConfig.findUnique({ where: { id: locationId } });

        if (!existing) {
          return res.status(404).json({ error: "Location not found" });
        }

        const body = req.body as LocationConfigUpdateBody;
        const updates: Prisma.LocationConfigUpdateInput = {};
        if (body.name !== undefined) updates.name = body.name;
        if (body.description !== undefined) updates.description = body.description;
        if (body.enabled !== undefined) updates.enabled = body.enabled;
        if (body.packages !== undefined) updates.packages = JSON.stringify(body.packages);
        if (body.full !== undefined) updates.full = body.full;
        if (body.flags !== undefined) updates.flags = JSON.stringify(body.flags);
        if (body.order !== undefined) updates.orderIndex = body.order;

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
            packages: safeJsonParse<string[]>(location.packages, []),
            full: location.full,
            flags: safeJsonParse<string[]>(location.flags, []),
            order: location.orderIndex,
            lastSyncedAt: location.lastSyncedAt?.toISOString() || null,
          },
        });
      } catch (error) {
        console.error("Error updating location:", error);
        res.status(500).json({ error: "Failed to update location" });
      }
    },
  );

  router.patch(
    "/admin/locations/:id/toggle",
    validate(schemas.stringIdParam, "params"),
    async (req: Request, res: Response) => {
      if (!(await checkAdminStatus(req, res, db, "admin.nodes.edit"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const locationId = String(req.params.id);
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
    async (req: Request, res: Response) => {
      if (!(await checkAdminStatus(req, res, db, "admin.nodes.edit"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const nodeId = String(req.params.id);
        const existing = await db.nodeConfig.findUnique({ where: { id: nodeId } });

        if (!existing) {
          return res.status(404).json({ error: "Node not found" });
        }

        const body = req.body as NodeConfigUpdateBody;
        const updates: Prisma.NodeConfigUpdateInput = {};
        if (body.enabled !== undefined) updates.enabled = body.enabled;
        if (body.goldOnly !== undefined) updates.goldOnly = body.goldOnly;
        if (body.maxServers !== undefined) {
          updates.maxServers =
            body.maxServers === null ? null : Math.max(0, Number(body.maxServers));
        }

        const node = await db.nodeConfig.update({
          where: { id: nodeId },
          data: updates,
        });

        const actor = authz.getSessionUser(req as unknown as AuthzRequest);
        log(
          "node_updated",
          `${actor?.username || "Admin"} updated node ${node.name} (enabled: ${node.enabled}, goldOnly: ${node.goldOnly}, maxServers: ${node.maxServers ?? "unlimited"})`,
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
    },
  );

  router.patch(
    "/admin/nodes/:id/toggle",
    validate(schemas.stringIdParam, "params"),
    async (req: Request, res: Response) => {
      if (!(await checkAdminStatus(req, res, db, "admin.nodes.edit"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const nodeId = String(req.params.id);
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
    },
  );

  router.patch(
    "/admin/nodes/:id/toggle-gold",
    validate(schemas.stringIdParam, "params"),
    async (req: Request, res: Response) => {
      if (!(await checkAdminStatus(req, res, db, "admin.nodes.edit"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const nodeId = String(req.params.id);
        const existing = await db.nodeConfig.findUnique({ where: { id: nodeId } });

        if (!existing) {
          return res.status(404).json({ error: "Node not found" });
        }

        const node = await db.nodeConfig.update({
          where: { id: nodeId },
          data: { goldOnly: !existing.goldOnly },
        });

        const actorUsername =
          authz.getSessionUser(req as unknown as AuthzRequest)?.username || "Admin";
        log(
          "node_gold_only_toggled",
          `${actorUsername} set Gold Only to ${node.goldOnly} on node ${node.name}`,
        );

        res.json({ success: true, goldOnly: node.goldOnly, enabled: node.enabled });
      } catch (error) {
        console.error("Error toggling node gold only status:", error);
        res.status(500).json({ error: "Failed to toggle node gold only status" });
      }
    },
  );

  app.use("/api", router);
}

export default {
  HeliactylModule,
  load,
  checkAdminStatus,
  getLocationsFromDB,
  getNodesFromDB,
  syncLocationsAndNodes,
};
