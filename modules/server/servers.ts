import express from "express";
import type { Application, Request, Response } from "express";
import axios from "axios";
import type { PrismaClient } from "../../generated/sqlite-client/index.js";
import type { CreateServerPayload } from "../../handlers/skyport.ts";
import loadConfig from "../../handlers/config.ts";
import getPteroUser from "../../handlers/getPteroUser.ts";
import log from "../../handlers/log.ts";
import cache from "../../handlers/cache.ts";
import { validate, validateMultiple, schemas } from "../../handlers/validate.ts";
import createAuthz from "../../handlers/authz.ts";
import {
  ownsServer,
  isServerOwner,
  checkIsServerOwner,
  invalidateOwnershipCache,
} from "./core.ts";
import { initializeServerRenewal, removeServerRenewal } from "./renewals.ts";
import { removeServerSubdomains } from "./subdomains.ts";
import { getSftpIpMode } from "../../handlers/sftp.ts";
import {
  skyport,
  adaptApplicationServer,
  adaptClientServer,
  extractSkyportError,
} from "../../handlers/skyportRuntime.ts";
import {
  isServerSuspended,
  clearServerSuspension,
} from "../../handlers/suspensions.ts";

interface PackageLimits {
  ram: number;
  disk: number;
  cpu: number;
  servers: number;
}

interface ServerSettingsConfig {
  api?: {
    client?: {
      packages?: {
        default?: string;
        list?: Record<string, PackageLimits>;
      };
    };
  };
}

interface EggRecord {
  enabled?: boolean;
  packages?: string[];
  skyportCargoId?: number;
  pterodactylEggId?: number;
  cargoSlug?: string;
  displayName?: string;
  originalName?: string;
  description?: string;
  category?: string;
  goldOnly?: boolean;
  nodeId?: string | number | null;
  minimum?: { ram?: number; disk?: number; cpu?: number };
  maximum?: { ram?: number; disk?: number; cpu?: number } | null;
  info?: Record<string, unknown>;
  startup?: string;
  dockerImage?: string;
  dockerImages?: Record<string, string>;
  environment?: Record<string, string>;
  featureLimits?: { databases?: number; backups?: number; allocations?: number };
}

interface LocationRecord {
  id: string | number;
  name?: string;
  country?: string;
  description?: string;
  full?: boolean;
  flags?: string[];
  enabled?: boolean;
  packages?: string[];
}

interface NodeRecord {
  id: string | number;
  skyportNodeId?: number;
  name?: string;
  locationId?: string | number | null;
  fqdn?: string;
  daemonPort?: number;
  sftpPort?: number;
  online?: boolean;
  connectionStatus?: string;
  serverCount?: number;
  maxServers?: number | null;
  allocated_resources?: unknown;
  goldOnly?: boolean;
  enabled?: boolean;
}

interface PteroUserServerEntry {
  attributes: {
    id: number;
    identifier?: string;
    name?: string;
    cargo_id?: number;
    egg?: number;
    node_id?: number;
    node?: number;
    memory_mib?: number;
    disk_mib?: number;
    cpu_limit?: number;
    limits?: {
      memory?: number;
      disk?: number;
      cpu?: number;
    };
  };
}

interface PteroUserData {
  attributes: {
    relationships: {
      servers: {
        data: PteroUserServerEntry[];
      };
    };
  };
}

const settings = loadConfig("./config.toml") as ServerSettingsConfig;

const serverActionQueues = new Map<string, Promise<unknown>>();

function enqueueServerAction<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = serverActionQueues.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  const cleanup = next.catch(() => {}).finally(() => {
    if (serverActionQueues.get(key) === cleanup) {
      serverActionQueues.delete(key);
    }
  });
  serverActionQueues.set(key, cleanup);
  return next;
}

function getPackageConfig(packageName: string | null | undefined): PackageLimits {
  const list = settings.api?.client?.packages?.list || {};
  const fallbackName = settings.api?.client?.packages?.default;
  return (
    (packageName && list[packageName]) ||
    (fallbackName && list[fallbackName]) ||
    Object.values(list)[0] || { ram: 0, disk: 0, cpu: 0, servers: 0 }
  );
}

// Dynamic cargo & location/node helpers initialized in load()
let getEggsFromDB: ((db: PrismaClient) => Promise<Record<string, EggRecord>>) | null = null;
let getLocationsFromDB: ((db: PrismaClient) => Promise<LocationRecord[]>) | null = null;
let getNodesFromDB: ((db: PrismaClient) => Promise<NodeRecord[]>) | null = null;
let syncLocationsAndNodes: ((db: PrismaClient) => Promise<unknown>) | null = null;

/* --------------------------------------------- */
/* Heliactyl Next Module                         */
/* --------------------------------------------- */
export const HeliactylModule = {
  name: "Servers",
  version: "1.2.0",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Server lifecycle, resource quota, and Skyport v1 provisioning module",
  author: {
    name: "Matt James",
    email: "me@ether.pizza",
    url: "https://ether.pizza",
  },
  contributors: [
    {
      name: "aachul123",
      email: "ludo@overnode.fr",
      url: "https://achul123.pages.dev/",
    },
  ],
  dependencies: [],
  permissions: [],
  routes: [],
  config: {},
  hooks: [],
  tags: ["core"],
  license: "MIT",
};

function safePercent(used: number, total: number): number {
  if (!total || total <= 0) {
    return 0;
  }
  return (used / total) * 100;
}

async function checkUserResources(
  userId: string,
  db: PrismaClient,
  additionalResources: { ram: number; disk: number; cpu: number } = { ram: 0, disk: 0, cpu: 0 },
) {
  const userRecord = await db.user.findUnique({
    where: { id: userId },
    select: {
      packageName: true,
      extraRam: true,
      extraDisk: true,
      extraCpu: true,
      extraServers: true,
    },
  });
  const packageName = userRecord?.packageName;
  const packageConfig = getPackageConfig(packageName);
  const extra = userRecord
    ? {
        ram: userRecord.extraRam,
        disk: userRecord.extraDisk,
        cpu: userRecord.extraCpu,
        servers: userRecord.extraServers,
      }
    : { ram: 0, disk: 0, cpu: 0, servers: 0 };

  const userServers = (await cache.getOrSet(
    `ptero:user:${userId}:servers`,
    () => getPteroUser(userId, db),
    15,
  )) as PteroUserData | null;
  if (!userServers) throw new Error("Failed to fetch user servers");

  const usage = userServers.attributes.relationships.servers.data.reduce(
    (acc, server) => ({
      ram: acc.ram + (server.attributes.limits?.memory ?? server.attributes.memory_mib ?? 0),
      disk: acc.disk + (server.attributes.limits?.disk ?? server.attributes.disk_mib ?? 0),
      cpu: acc.cpu + (server.attributes.limits?.cpu ?? server.attributes.cpu_limit ?? 0),
      servers: acc.servers + 1,
    }),
    { ram: 0, disk: 0, cpu: 0, servers: 0 },
  );

  return {
    allowed: {
      ram: packageConfig.ram + extra.ram,
      disk: packageConfig.disk + extra.disk,
      cpu: packageConfig.cpu + extra.cpu,
      servers: packageConfig.servers + extra.servers,
    },
    used: usage,
    remaining: {
      ram: packageConfig.ram + extra.ram - (usage.ram + additionalResources.ram),
      disk: packageConfig.disk + extra.disk - (usage.disk + additionalResources.disk),
      cpu: packageConfig.cpu + extra.cpu - (usage.cpu + additionalResources.cpu),
      servers: packageConfig.servers + extra.servers - usage.servers,
    },
  };
}

async function getAvailableNodeAllocation(skyportNodeId: number) {
  const freeAllocations = await skyport.application.nodes.listFreeAllocations(skyportNodeId, 100);
  return (
    freeAllocations.find((allocation) => allocation?.attributes?.is_assigned === false) ||
    freeAllocations[0] ||
    null
  );
}

// Main module export
export async function load(app: Application, db: PrismaClient): Promise<void> {
  const router = express.Router();
  const authz = createAuthz(db);

  try {
    const eggsModule = (await import("../eggs.ts")) as {
      getEggsFromDB?: (db: PrismaClient) => Promise<Record<string, EggRecord>>;
    };
    getEggsFromDB = eggsModule.getEggsFromDB ?? null;
  } catch {
    console.log("[CARGO] Dynamic cargo module not loaded");
  }

  try {
    const locationsNodesModule = (await import("../locations-nodes.ts")) as {
      getLocationsFromDB?: (db: PrismaClient) => Promise<LocationRecord[]>;
      getNodesFromDB?: (db: PrismaClient) => Promise<NodeRecord[]>;
      syncLocationsAndNodes?: (db: PrismaClient) => Promise<unknown>;
    };
    getLocationsFromDB = locationsNodesModule.getLocationsFromDB ?? null;
    getNodesFromDB = locationsNodesModule.getNodesFromDB ?? null;
    syncLocationsAndNodes = locationsNodesModule.syncLocationsAndNodes ?? null;
  } catch {
    console.log("[LOCATIONS_NODES] Dynamic locations/nodes module not loaded");
  }

  router.use(authz.requirePanelSession);

  // GET /api/v5/eggs - List available Cargo / software templates
  router.get("/eggs", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    try {
      const sessionUser = authz.getSessionUser(req);
      if (!sessionUser?.id) {
        return res.status(401).json({ error: "Unauthorized" });
      }
      const userRecord = await db.user.findUnique({
        where: { id: sessionUser.id },
        select: { packageName: true },
      });
      const packageName = userRecord?.packageName;

      if (getEggsFromDB) {
        try {
          const dbEggs = await getEggsFromDB(db);

          if (dbEggs && Object.keys(dbEggs).length > 0) {
            const defaultPkg = settings.api?.client?.packages?.default || "";
            const eggs = Object.entries(dbEggs)
              .filter(([, egg]) => egg.enabled)
              .filter(([, egg]) => {
                if (egg.packages && egg.packages.length > 0) {
                  return egg.packages.includes(packageName || defaultPkg);
                }
                return true;
              })
              .map(([id, egg]) => ({
                id,
                cargoId: egg.skyportCargoId,
                skyportCargoId: egg.skyportCargoId,
                cargoSlug: egg.cargoSlug || "",
                name: egg.displayName || egg.originalName,
                description: egg.description || "",
                category: egg.category || "other",
                goldOnly: Boolean(egg.goldOnly),
                nodeId: egg.nodeId || null,
                minimum: {
                  ram: egg.minimum?.ram || 0,
                  disk: egg.minimum?.disk || 0,
                  cpu: egg.minimum?.cpu || 0,
                },
                maximum: egg.maximum || null,
                info: egg.info || {},
                startup: egg.startup || "",
                image: egg.dockerImage || "",
                dockerImages: egg.dockerImages || {},
                requirements: {
                  ram: Math.max(egg.minimum?.ram || 0, 1),
                  disk: Math.max(egg.minimum?.disk || 0, 1),
                  cpu: Math.max(egg.minimum?.cpu || 0, 1),
                },
              }));

            return res.json(eggs);
          }
        } catch (dbError) {
          const msg = dbError instanceof Error ? dbError.message : String(dbError);
          console.log("[CARGO] DB cargo fetch failed:", msg);
        }
      }

      res.json([]);
    } catch (error) {
      console.error("Error fetching cargos:", error);
      res.status(500).json({ error: "Failed to fetch cargos" });
    }
  });

  // GET /api/v5/locations - List all available locations
  router.get("/locations", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    try {
      const sessionUser = authz.getSessionUser(req);
      if (!sessionUser?.id) {
        return res.status(401).json({ error: "Unauthorized" });
      }
      const userRecord = await db.user.findUnique({
        where: { id: sessionUser.id },
        select: { packageName: true },
      });
      const packageName = userRecord?.packageName;
      const activePackage = packageName || settings.api?.client?.packages?.default || "";

      if (!getLocationsFromDB || !getNodesFromDB) {
        return res.json([]);
      }

      let [locations, nodes] = await Promise.all([getLocationsFromDB(db), getNodesFromDB(db)]);

      if (locations.length === 0 && syncLocationsAndNodes) {
        await syncLocationsAndNodes(db);
        [locations, nodes] = await Promise.all([getLocationsFromDB(db), getNodesFromDB(db)]);
      }

      const enabledNodeLocationIds = new Set(
        nodes.filter((node) => node.enabled).map((node) => node.locationId?.toString()),
      );

      const filteredLocations = locations
        .filter((location) => {
          if (!location.enabled) {
            return false;
          }

          if (Array.isArray(location.packages) && location.packages.length > 0) {
            return (
              location.packages.includes(activePackage) &&
              enabledNodeLocationIds.has(location.id.toString())
            );
          }

          return enabledNodeLocationIds.has(location.id.toString());
        })
        .map((location) => ({
          id: location.id,
          name: location.name || location.id,
          country: location.country || "",
          description: location.description,
          full: location.full || false,
          flags: location.flags || [],
        }));

      res.json(filteredLocations);
    } catch (error) {
      console.error("Error fetching locations:", error);
      res.status(500).json({ error: "Failed to fetch locations" });
    }
  });

  // GET /api/v5/nodes - List all available nodes
  router.get("/nodes", validate(schemas.emptyPayload, "query"), async (_req: Request, res: Response) => {
    try {
      if (!getNodesFromDB) {
        return res.json([]);
      }

      let nodes = await getNodesFromDB(db);

      if (nodes.length === 0 && syncLocationsAndNodes) {
        await syncLocationsAndNodes(db);
        nodes = await getNodesFromDB(db);
      }

      const formattedNodes = nodes
        .filter((node) => node.enabled)
        .map((node) => ({
          id: node.id,
          skyportNodeId: node.skyportNodeId,
          name: node.name,
          locationId: node.locationId,
          fqdn: node.fqdn,
          daemonPort: node.daemonPort,
          sftpPort: node.sftpPort,
          online: Boolean(node.online),
          connectionStatus: node.connectionStatus || "offline",
          serverCount: Number(node.serverCount || 0),
          maxServers: node.maxServers ?? null,
          allocated_resources: node.allocated_resources,
          goldOnly: Boolean(node.goldOnly),
        }));

      res.json(formattedNodes);
    } catch (error) {
      console.error("Error fetching nodes:", error);
      res.status(500).json({ error: "Failed to fetch nodes" });
    }
  });

  // GET /api/v5/resources - Get user's resource usage and limits
  router.get("/resources", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    try {
      const sessionUser = authz.getSessionUser(req);
      if (!sessionUser?.id) {
        return res.status(401).json({ error: "Unauthorized" });
      }
      const userRecord = await db.user.findUnique({
        where: { id: sessionUser.id },
        select: {
          packageName: true,
          extraRam: true,
          extraDisk: true,
          extraCpu: true,
          extraServers: true,
        },
      });
      const resolvedPackageName =
        userRecord?.packageName && settings.api?.client?.packages?.list?.[userRecord.packageName]
          ? userRecord.packageName
          : settings.api?.client?.packages?.default;
      const packageConfig = getPackageConfig(resolvedPackageName);

      const extra = userRecord
        ? {
            ram: userRecord.extraRam,
            disk: userRecord.extraDisk,
            cpu: userRecord.extraCpu,
            servers: userRecord.extraServers,
          }
        : { ram: 0, disk: 0, cpu: 0, servers: 0 };

      const resources = await checkUserResources(sessionUser.id, db);

      const percentages = {
        ram: safePercent(resources.used.ram, packageConfig.ram + extra.ram),
        disk: safePercent(resources.used.disk, packageConfig.disk + extra.disk),
        cpu: safePercent(resources.used.cpu, packageConfig.cpu + extra.cpu),
        servers: safePercent(resources.used.servers, packageConfig.servers + extra.servers),
      };

      res.json({
        package: {
          name: resolvedPackageName,
          ...packageConfig,
        },
        extra,
        current: {
          ...resources.used,
          percentages,
        },
        limits: {
          ...resources.allowed,
        },
        remaining: {
          ...resources.remaining,
        },
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : "";
      if (msg.includes("not linked")) {
        return res.status(400).json({ error: "Skyport account not linked" });
      }
      if (msg.includes("authentication failed")) {
        return res.status(500).json({ error: "Skyport API authentication failed" });
      }
      res.status(500).json({ error: "Failed to fetch resource information" });
    }
  });

  // GET /api/v5/servers - List all servers owned by the current user
  router.get("/servers", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    try {
      const sessionUser = authz.getSessionUser(req);
      if (!sessionUser?.id) {
        return res.status(401).json({ error: "Unauthorized" });
      }
      const user = (await cache.getOrSet(
        `ptero:user:${sessionUser.id}:servers`,
        () => getPteroUser(sessionUser.id, db),
        15,
      )) as PteroUserData | null;
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }
      res.json(user.attributes.relationships.servers.data);
    } catch (error) {
      const msg = error instanceof Error ? error.message : "";
      if (msg.includes("not linked")) {
        return res.status(400).json({ error: "Skyport account not linked" });
      }
      if (msg.includes("authentication failed")) {
        return res.status(500).json({ error: "Skyport API authentication failed" });
      }
      res.status(500).json({ error: "Failed to fetch servers" });
    }
  });

  // GET /api/v5/server/:id - Get detailed server information from Skyport Client API
  router.get(
    "/server/:id",
    validate(schemas.serverIdParam, "params"),
    ownsServer,
    async (req: Request, res: Response) => {
      try {
        const panelUser = authz.getPanelUser(req);
        const serverIdentifier = req.serverIdentifier || String(req.params.id);

        const [serverEnvelope, settingsEnvelope, sftpMode, suspended, isOwner] = await Promise.all([
          skyport.client.servers.get(serverIdentifier, "node,cargo,allocation,allocations"),
          skyport.client.settings.get(serverIdentifier).catch(() => null),
          getSftpIpMode(db),
          isServerSuspended(db, serverIdentifier),
          checkIsServerOwner(panelUser, serverIdentifier).catch(() => Boolean(req.isOwner)),
        ]);

        const adapted = adaptClientServer(serverEnvelope, {
          settings: settingsEnvelope?.attributes || null,
          sftpMode,
          isOwner,
          suspended,
        });

        res.json(adapted);
      } catch (error) {
        console.error("Error fetching server:", error);
        const extracted = extractSkyportError(error);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Failed to fetch server" });
      }
    },
  );

  // POST /api/v5/servers - Provision a new server in Skyport
  router.post("/servers", validate(schemas.serverCreate), async (req: Request, res: Response) => {
    try {
      const sessionUser = authz.getSessionUser(req);
      if (!sessionUser?.id) {
        return res.status(401).json({ error: "Unauthorized" });
      }
      const { name, egg, nodeId, ram, disk, cpu } = req.body as {
        name: string;
        egg: string;
        nodeId: string | number;
        ram: number;
        disk: number;
        cpu: number;
      };

      return await enqueueServerAction(`user:${sessionUser.id}`, () =>
        enqueueServerAction(`node:${String(nodeId)}`, async () => {
          // Fresh resource lookup (bypass cache to prevent race over-allocation)
          const user = (await getPteroUser(sessionUser.id, db)) as PteroUserData;
          const userRecord = await db.user.findUnique({
            where: { id: sessionUser.id },
            select: {
              packageName: true,
              extraRam: true,
              extraDisk: true,
              extraCpu: true,
              extraServers: true,
              skyportId: true,
            },
          });
          if (!userRecord?.skyportId) {
            return res.status(400).json({ error: "Skyport account not linked" });
          }

          const packageName = userRecord.packageName;
          const packageConfig = getPackageConfig(packageName);
          const extra = {
            ram: userRecord.extraRam || 0,
            disk: userRecord.extraDisk || 0,
            cpu: userRecord.extraCpu || 0,
            servers: userRecord.extraServers || 0,
          };

          const usage = user.attributes.relationships.servers.data.reduce(
            (acc, server) => ({
              ram: acc.ram + (server.attributes.limits?.memory ?? server.attributes.memory_mib ?? 0),
              disk: acc.disk + (server.attributes.limits?.disk ?? server.attributes.disk_mib ?? 0),
              cpu: acc.cpu + (server.attributes.limits?.cpu ?? server.attributes.cpu_limit ?? 0),
              servers: acc.servers + 1,
            }),
            { ram: 0, disk: 0, cpu: 0, servers: 0 },
          );

          if (usage.servers >= packageConfig.servers + extra.servers) {
            return res.status(400).json({ error: "Server limit reached" });
          }
          if (usage.ram + ram > packageConfig.ram + extra.ram) {
            return res.status(400).json({ error: "Insufficient RAM available" });
          }
          if (usage.disk + disk > packageConfig.disk + extra.disk) {
            return res.status(400).json({ error: "Insufficient disk space available" });
          }
          if (usage.cpu + cpu > packageConfig.cpu + extra.cpu) {
            return res.status(400).json({ error: "Insufficient CPU available" });
          }

          // Resolve Cargo / software template configuration from DB
          let cargoInfo: {
            cargoId: number;
            minimum?: { ram?: number; disk?: number; cpu?: number };
            maximum?: { ram?: number; disk?: number; cpu?: number } | null;
            dockerImage?: string;
            environment: Record<string, string>;
            featureLimits: { databases?: number; backups?: number; allocations?: number };
          } | null = null;

          if (getEggsFromDB) {
            try {
              const dbEggs = await getEggsFromDB(db);
              if (dbEggs && dbEggs[egg]) {
                const dbEgg = dbEggs[egg];
                if (!dbEgg.enabled) {
                  return res.status(400).json({ error: "This software template is not available" });
                }

                if (dbEgg.goldOnly) {
                  const hasGodPack = await db.userPack.findFirst({
                    where: {
                      userId: sessionUser.id,
                      type: "god_pack",
                      status: "active",
                      expiresAt: { gt: new Date() },
                    },
                  });

                  if (!hasGodPack) {
                    return res.status(403).json({
                      error: "This software is reserved for God Pack subscribers only",
                    });
                  }
                }

                if (Array.isArray(dbEgg.packages) && dbEgg.packages.length > 0) {
                  const activePackage = packageName || settings.api?.client?.packages?.default || "";
                  if (!dbEgg.packages.includes(activePackage)) {
                    return res
                      .status(403)
                      .json({ error: "This software is not available for your package" });
                  }
                }

                if (dbEgg.nodeId && String(dbEgg.nodeId) !== String(nodeId)) {
                  return res.status(400).json({
                    error: "This software is not available on the selected node",
                  });
                }

                cargoInfo = {
                  cargoId: Number(dbEgg.skyportCargoId ?? dbEgg.pterodactylEggId),
                  minimum: dbEgg.minimum,
                  maximum: dbEgg.maximum,
                  dockerImage: dbEgg.dockerImage || undefined,
                  environment: dbEgg.environment || {},
                  featureLimits: dbEgg.featureLimits || {
                    databases: 0,
                    backups: 0,
                    allocations: 0,
                  },
                };
              }
            } catch (dbError) {
              const msg = dbError instanceof Error ? dbError.message : String(dbError);
              console.log("[CARGO] DB cargo lookup failed:", msg);
            }
          }

          if (!cargoInfo || !Number.isInteger(cargoInfo.cargoId)) {
            return res.status(400).json({ error: "Invalid software template specified" });
          }

          let skyportNodeId = Number(nodeId);
          let selectedNodeIdForCount = String(nodeId);
          let availableAllocationId: number | null = null;

          if (getLocationsFromDB && getNodesFromDB) {
            let [locations, nodes] = await Promise.all([
              getLocationsFromDB(db),
              getNodesFromDB(db),
            ]);

            if (locations.length === 0 && syncLocationsAndNodes) {
              await syncLocationsAndNodes(db);
              [locations, nodes] = await Promise.all([
                getLocationsFromDB(db),
                getNodesFromDB(db),
              ]);
            }

            const selectedNode = nodes.find((entry) => entry.id.toString() === nodeId.toString());

            if (!selectedNode || !selectedNode.enabled) {
              return res.status(400).json({ error: "This node is not available" });
            }

            if (selectedNode.online === false) {
              return res.status(400).json({ error: "This node is currently offline" });
            }

            if (selectedNode.goldOnly) {
              const hasGodPack = await db.userPack.findFirst({
                where: {
                  userId: sessionUser.id,
                  type: "god_pack",
                  status: "active",
                  expiresAt: { gt: new Date() },
                },
              });

              if (!hasGodPack) {
                return res.status(403).json({
                  error: "This node is reserved for God Pack subscribers only",
                });
              }
            }

            const selectedLocation = locations.find(
              (entry) => entry.id.toString() === selectedNode.locationId?.toString(),
            );

            if (!selectedLocation || !selectedLocation.enabled) {
              return res.status(400).json({ error: "This node location is not available" });
            }

            if (selectedLocation.full) {
              return res.status(400).json({ error: "This location is currently full" });
            }

            if (Array.isArray(selectedLocation.packages) && selectedLocation.packages.length > 0) {
              const activePackage = packageName || settings.api?.client?.packages?.default || "";
              if (!selectedLocation.packages.includes(activePackage)) {
                return res
                  .status(400)
                  .json({ error: "This node is not available for your package" });
              }
            }

            skyportNodeId = Number(selectedNode.skyportNodeId || selectedNode.id);
            selectedNodeIdForCount = String(selectedNode.id);

            if (selectedNode.maxServers !== null && selectedNode.maxServers !== undefined) {
              let currentServers = Number(selectedNode.serverCount || 0);
              try {
                const nodeDetails = await skyport.application.nodes.get(skyportNodeId);
                if (nodeDetails?.attributes?.servers_count !== undefined) {
                  currentServers = Number(nodeDetails.attributes.servers_count) || 0;
                  await db.nodeConfig
                    .update({
                      where: { id: String(selectedNode.id) },
                      data: { serverCount: currentServers },
                    })
                    .catch(() => {});
                }
              } catch {
                // Fall back to cached serverCount if live node lookup fails
              }

              if (currentServers >= selectedNode.maxServers) {
                return res.status(400).json({
                  error: `This node has reached its maximum server limit (${currentServers}/${selectedNode.maxServers})`,
                });
              }
            }

            const availableAllocation = await getAvailableNodeAllocation(skyportNodeId);

            if (!availableAllocation) {
              return res.status(400).json({ error: "No allocation is available on this node" });
            }

            availableAllocationId = availableAllocation.attributes.id;
          } else {
            const availableAllocation = await getAvailableNodeAllocation(skyportNodeId);
            if (!availableAllocation) {
              return res.status(400).json({ error: "No allocation is available on this node" });
            }
            availableAllocationId = availableAllocation.attributes.id;
          }

          // Validate against cargo minimums
          if (cargoInfo.minimum) {
            if (ram < (cargoInfo.minimum.ram || 0)) {
              return res
                .status(400)
                .json({ error: `Minimum RAM required is ${cargoInfo.minimum.ram}MB` });
            }
            if (disk < (cargoInfo.minimum.disk || 0)) {
              return res
                .status(400)
                .json({ error: `Minimum disk required is ${cargoInfo.minimum.disk}MB` });
            }
            if (cpu < (cargoInfo.minimum.cpu || 0)) {
              return res
                .status(400)
                .json({ error: `Minimum CPU required is ${cargoInfo.minimum.cpu}%` });
            }
          }

          // Validate against cargo maximums
          if (cargoInfo.maximum) {
            let maxRam = cargoInfo.maximum.ram;
            let maxDisk = cargoInfo.maximum.disk;
            let maxCpu = cargoInfo.maximum.cpu;

            try {
              const hasPack = await db.userPack.findFirst({
                where: {
                  userId: sessionUser.id,
                  type: { in: ["upgraded_pack", "god_pack"] },
                  status: "active",
                  expiresAt: { gt: new Date() },
                },
              });
              if (hasPack) {
                if (maxRam) maxRam = Math.round(maxRam * 1.5);
                if (maxDisk) maxDisk = Math.round(maxDisk * 1.5);
              }
            } catch {
              // Non-fatal pack check
            }

            if (maxRam && ram > maxRam) {
              return res.status(400).json({ error: `Maximum RAM allowed is ${maxRam}MB` });
            }
            if (maxDisk && disk > maxDisk) {
              return res.status(400).json({ error: `Maximum disk allowed is ${maxDisk}MB` });
            }
            if (maxCpu && cpu > maxCpu) {
              return res.status(400).json({ error: `Maximum CPU allowed is ${maxCpu}%` });
            }
          }

          // Build Skyport Application API server creation payload
          const createPayload: CreateServerPayload = {
            name,
            user_id: Number(userRecord.skyportId),
            node_id: skyportNodeId,
            cargo_id: cargoInfo.cargoId,
            allocation_id: Number(availableAllocationId),
            memory_mib: Number(ram),
            cpu_limit: Number(cpu),
            disk_mib: Number(disk),
            backup_limit: Number(cargoInfo.featureLimits.backups || 0),
            allocation_limit: Number(cargoInfo.featureLimits.allocations || 0),
            database_limit: Number(cargoInfo.featureLimits.databases || 0),
            variables: cargoInfo.environment,
          };
          if (cargoInfo.dockerImage) {
            createPayload.docker_image = cargoInfo.dockerImage;
          }

          const createdEnvelope = await skyport.application.servers.create(createPayload);
          const adaptedServer = adaptApplicationServer(createdEnvelope);

          try {
            await db.nodeConfig.updateMany({
              where: { id: selectedNodeIdForCount },
              data: { serverCount: { increment: 1 } },
            });
          } catch {
            // Non-fatal cached counter update
          }

          try {
            await initializeServerRenewal(db, adaptedServer.attributes, sessionUser.id);
          } catch (renewalError) {
            console.error("Failed to initialize server renewal:", renewalError);
          }

          log(
            "server_created",
            `User ${sessionUser.username} created server "${name}" (RAM: ${ram}MB, CPU: ${cpu}%, Disk: ${disk}MB)`,
          );

          try {
            const cachedUser = (await cache.get(
              `ptero:user:${sessionUser.id}:servers`,
            )) as PteroUserData | null;
            if (cachedUser?.attributes?.relationships?.servers?.data) {
              cachedUser.attributes.relationships.servers.data.push(
                adaptedServer as unknown as PteroUserServerEntry,
              );
              await cache.set(`ptero:user:${sessionUser.id}:servers`, cachedUser, 15);
            } else {
              await cache.del(`ptero:user:${sessionUser.id}:servers`);
            }
          } catch {
            await cache.del(`ptero:user:${sessionUser.id}:servers`);
          }

          await invalidateOwnershipCache(sessionUser.id);

          return res.status(201).json(adaptedServer);
        }),
      );
    } catch (error) {
      const extracted = extractSkyportError(error);
      if (extracted.status >= 400 && extracted.status < 500) {
        console.error("Skyport API Error:", extracted.message);
        return res.status(extracted.status).json({
          error: extracted.message,
          code: extracted.code,
          field: extracted.field,
        });
      }
      console.error("Error creating server:", error);
      res.status(500).json({ error: "Failed to create server" });
    }
  });

  // PATCH /api/v5/servers/:idOrIdentifier - Modify server resources
  router.patch(
    "/servers/:idOrIdentifier",
    validateMultiple({ params: schemas.serverIdParam, body: schemas.serverModify }),
    async (req: Request, res: Response) => {
      try {
        const sessionUser = authz.getSessionUser(req);
        if (!sessionUser?.id) {
          return res.status(401).json({ error: "Unauthorized" });
        }
        const { ram, disk, cpu } = req.body as { ram: number; disk: number; cpu: number };
        const idOrIdentifier = String(req.params.idOrIdentifier);

        return await enqueueServerAction(`user:${sessionUser.id}`, async () => {
          const user = (await getPteroUser(sessionUser.id, db)) as PteroUserData;
          const userRecord = await db.user.findUnique({
            where: { id: sessionUser.id },
            select: {
              packageName: true,
              extraRam: true,
              extraDisk: true,
              extraCpu: true,
              extraServers: true,
            },
          });
          const packageName = userRecord?.packageName;
          const packageConfig = getPackageConfig(packageName);
          const extra = userRecord
            ? {
                ram: userRecord.extraRam,
                disk: userRecord.extraDisk,
                cpu: userRecord.extraCpu,
                servers: userRecord.extraServers,
              }
            : { ram: 0, disk: 0, cpu: 0, servers: 0 };

          const server = user.attributes.relationships.servers.data.find(
            (s) =>
              String(s.attributes.id) === idOrIdentifier ||
              String(s.attributes.identifier) === idOrIdentifier,
          );
          const serverId = server?.attributes?.id;

          if (!server || !serverId) {
            return res.status(404).json({ error: "Server not found or not owned by you" });
          }

          if (await isServerSuspended(db, serverId)) {
            return res.status(403).json({ error: "Cannot modify a suspended server" });
          }

          const targetServerIds = [
            String(serverId),
            server.attributes.identifier ? String(server.attributes.identifier) : null,
          ].filter((v): v is string => Boolean(v));
          const activeBoostForTarget = await db.boost.findFirst({
            where: {
              serverId: { in: targetServerIds },
              status: "active",
              expiresAt: { gt: new Date() },
            },
          });
          if (activeBoostForTarget) {
            return res.status(409).json({
              error: "Cannot modify server resources while a boost is active",
            });
          }

          const activeUserBoosts = await db.boost.findMany({
            where: {
              userId: sessionUser.id,
              status: "active",
              expiresAt: { gt: new Date() },
            },
            select: {
              serverId: true,
              memoryDelta: true,
              diskDelta: true,
              cpuDelta: true,
            },
          });
          const boostDeltaByServer = new Map<
            string,
            { ram: number; disk: number; cpu: number }
          >();
          for (const b of activeUserBoosts) {
            const key = String(b.serverId);
            const prev = boostDeltaByServer.get(key) || { ram: 0, disk: 0, cpu: 0 };
            boostDeltaByServer.set(key, {
              ram: prev.ram + (b.memoryDelta || 0),
              disk: prev.disk + (b.diskDelta || 0),
              cpu: prev.cpu + (b.cpuDelta || 0),
            });
          }

          const usage = user.attributes.relationships.servers.data.reduce(
            (acc, s) => {
              if (String(s.attributes.id) !== String(serverId)) {
                const sId = String(s.attributes.id);
                const sIdent = s.attributes.identifier ? String(s.attributes.identifier) : null;
                const delta =
                  boostDeltaByServer.get(sId) ||
                  (sIdent ? boostDeltaByServer.get(sIdent) : null) || {
                    ram: 0,
                    disk: 0,
                    cpu: 0,
                  };
                const rawRam = s.attributes.limits?.memory ?? s.attributes.memory_mib ?? 0;
                const rawDisk = s.attributes.limits?.disk ?? s.attributes.disk_mib ?? 0;
                const rawCpu = s.attributes.limits?.cpu ?? s.attributes.cpu_limit ?? 0;
                return {
                  ram: acc.ram + Math.max(0, rawRam - delta.ram),
                  disk: acc.disk + Math.max(0, rawDisk - delta.disk),
                  cpu: acc.cpu + Math.max(0, rawCpu - delta.cpu),
                };
              }
              return acc;
            },
            { ram: 0, disk: 0, cpu: 0 },
          );

          if (ram === 0 && (server.attributes.limits?.memory ?? 0) !== 0) {
            return res.status(400).json({ error: "RAM cannot be set to 0 (unlimited)" });
          }
          if (disk === 0 && (server.attributes.limits?.disk ?? 0) !== 0) {
            return res.status(400).json({ error: "Disk space cannot be set to 0 (unlimited)" });
          }
          if (cpu === 0 && (server.attributes.limits?.cpu ?? 0) !== 0) {
            return res.status(400).json({ error: "CPU limit cannot be set to 0 (unlimited)" });
          }

          if (usage.ram + ram > packageConfig.ram + extra.ram) {
            return res.status(400).json({
              error: `Insufficient RAM. Maximum available is ${packageConfig.ram + extra.ram - usage.ram}MB`,
            });
          }
          if (usage.disk + disk > packageConfig.disk + extra.disk) {
            return res.status(400).json({
              error: `Insufficient disk space. Maximum available is ${packageConfig.disk + extra.disk - usage.disk}MB`,
            });
          }
          if (usage.cpu + cpu > packageConfig.cpu + extra.cpu) {
            return res.status(400).json({
              error: `Insufficient CPU. Maximum available is ${packageConfig.cpu + extra.cpu - usage.cpu}%`,
            });
          }

          let cargoInfo: {
            minimum?: { ram?: number; disk?: number; cpu?: number };
            maximum?: { ram?: number; disk?: number; cpu?: number } | null;
          } | null = null;
          const serverCargoId = Number(server.attributes.cargo_id ?? server.attributes.egg);
          if (getEggsFromDB) {
            try {
              const dbEggs = await getEggsFromDB(db);
              if (dbEggs) {
                for (const [, dbEgg] of Object.entries(dbEggs)) {
                  if (Number(dbEgg.skyportCargoId ?? dbEgg.pterodactylEggId) === serverCargoId) {
                    cargoInfo = { minimum: dbEgg.minimum, maximum: dbEgg.maximum };
                    break;
                  }
                }
              }
            } catch (dbError) {
              const msg = dbError instanceof Error ? dbError.message : String(dbError);
              console.log("[CARGO] DB cargo lookup failed:", msg);
            }
          }

          if (cargoInfo?.minimum) {
            if (ram > 0 && ram < (cargoInfo.minimum.ram || 0)) {
              return res
                .status(400)
                .json({ error: `Minimum RAM required is ${cargoInfo.minimum.ram}MB` });
            }
            if (disk > 0 && disk < (cargoInfo.minimum.disk || 0)) {
              return res
                .status(400)
                .json({ error: `Minimum disk required is ${cargoInfo.minimum.disk}MB` });
            }
            if (cpu > 0 && cpu < (cargoInfo.minimum.cpu || 0)) {
              return res
                .status(400)
                .json({ error: `Minimum CPU required is ${cargoInfo.minimum.cpu}%` });
            }
          }

          if (cargoInfo?.maximum) {
            let maxRam = cargoInfo.maximum.ram;
            let maxDisk = cargoInfo.maximum.disk;
            let maxCpu = cargoInfo.maximum.cpu;

            try {
              const hasPack = await db.userPack.findFirst({
                where: {
                  userId: sessionUser.id,
                  type: { in: ["upgraded_pack", "god_pack"] },
                  status: "active",
                  expiresAt: { gt: new Date() },
                },
              });
              if (hasPack) {
                if (maxRam) maxRam = Math.round(maxRam * 1.5);
                if (maxDisk) maxDisk = Math.round(maxDisk * 1.5);
              }
            } catch {
              // Non-fatal pack check
            }

            if (maxRam && ram > maxRam) {
              return res.status(400).json({ error: `Maximum RAM allowed is ${maxRam}MB` });
            }
            if (maxDisk && disk > maxDisk) {
              return res.status(400).json({ error: `Maximum disk allowed is ${maxDisk}MB` });
            }
            if (maxCpu && cpu > maxCpu) {
              return res.status(400).json({ error: `Maximum CPU allowed is ${maxCpu}%` });
            }
          }

          const updatedEnvelope = await skyport.application.servers.updateResources(serverId, {
            memory_mib: Number(ram),
            disk_mib: Number(disk),
            cpu_limit: Number(cpu),
          });
          const adapted = adaptApplicationServer(updatedEnvelope);

          await cache.del(`ptero:user:${sessionUser.id}:servers`);
          await invalidateOwnershipCache(sessionUser.id);

          log(
            "server_modified",
            `User ${sessionUser.username} modified server "${server.attributes.name}" (RAM: ${ram}MB, CPU: ${cpu}%, Disk: ${disk}MB)`,
          );

          return res.json(adapted);
        });
      } catch (error) {
        const extracted = extractSkyportError(error);
        if (extracted.status >= 400 && extracted.status < 500) {
          return res.status(extracted.status).json({ error: extracted.message });
        }
        console.error("Error modifying server:", error);
        res.status(500).json({ error: "Failed to modify server" });
      }
    },
  );

  // DELETE /api/v5/servers/:idOrIdentifier - Delete server
  router.delete(
    "/servers/:idOrIdentifier",
    validate(schemas.serverIdParam, "params"),
    isServerOwner,
    async (req: Request, res: Response) => {
      try {
        const sessionUser = authz.getSessionUser(req);
        if (!sessionUser?.id) {
          return res.status(401).json({ error: "Unauthorized" });
        }
        const idOrIdentifier = String(req.params.idOrIdentifier);

        const user = (await getPteroUser(sessionUser.id, db)) as PteroUserData | null;
        if (!user) {
          return res.status(404).json({ error: "User not found" });
        }

        const server = user.attributes.relationships.servers.data.find(
          (s) =>
            String(s.attributes.id) === idOrIdentifier ||
            String(s.attributes.identifier) === idOrIdentifier,
        );
        const serverId = server?.attributes?.id;

        if (!server || !serverId) {
          return res.status(404).json({ error: "Server not found" });
        }

        if (await isServerSuspended(db, serverId)) {
          return res.status(400).json({ error: "Cannot delete suspended server" });
        }

        await skyport.application.servers.delete(serverId);
        await clearServerSuspension(db, serverId);

        const deletedNodeId = server.attributes.node_id ?? server.attributes.node;
        if (deletedNodeId !== undefined && deletedNodeId !== null) {
          try {
            const nodeDetails = await skyport.application.nodes.get(Number(deletedNodeId));
            const nextCount = Number(nodeDetails?.attributes?.servers_count);
            if (Number.isFinite(nextCount)) {
              await db.nodeConfig.updateMany({
                where: { skyportNodeId: Number(deletedNodeId) },
                data: { serverCount: Math.max(0, nextCount) },
              });
            }
          } catch {
            // Non-fatal cached counter refresh
          }
        }

        const idVariants = Array.from(
          new Set([String(server.attributes.identifier), String(serverId)]),
        );

        try {
          await removeServerSubdomains(db, idVariants);
        } catch (subdomainError) {
          console.error("Failed to remove server subdomains:", subdomainError);
        }

        try {
          await removeServerRenewal(db, {
            identifier: String(server.attributes.identifier),
            panelId: serverId,
          });
        } catch (renewalError) {
          console.error("Failed to remove server renewal:", renewalError);
        }

        try {
          await db.subuserServer.deleteMany({
            where: { serverId: { in: idVariants } },
          });
        } catch (subuserError) {
          console.error("Failed to remove server subusers:", subuserError);
        }

        log(
          "server_deleted",
          `User ${sessionUser.username} deleted server "${server.attributes.name}"`,
        );

        await cache.del(`ptero:user:${sessionUser.id}:servers`);
        await invalidateOwnershipCache(sessionUser.id);

        res.status(204).send();
      } catch (error) {
        const extracted = extractSkyportError(error);
        if (extracted.status >= 400 && extracted.status < 500) {
          return res.status(extracted.status).json({ error: extracted.message });
        }
        console.error("Error deleting server:", error);
        res.status(500).json({ error: "Failed to delete server" });
      }
    },
  );

  // Proxy endpoint for Minecraft server status API (avoids CORS issues)
  router.get(
    "/server/:id/minecraft-status",
    validate(schemas.serverIdParam, "params"),
    ownsServer,
    async (req: Request, res: Response) => {
      try {
        const serverIdentifier = req.serverIdentifier || String(req.params.id);
        const serverEnvelope = await skyport.client.servers.get(
          serverIdentifier,
          "allocation,allocations",
        );

        const attrs = serverEnvelope.attributes || {};
        const primaryAllocation =
          attrs.allocation ||
          (Array.isArray(attrs.allocations)
            ? attrs.allocations.find((a) => a.is_primary) || attrs.allocations[0]
            : null);

        if (!primaryAllocation) {
          return res.status(404).json({ error: "No allocation found for server" });
        }

        const ip = primaryAllocation.ip_alias || primaryAllocation.bind_ip;
        const port = primaryAllocation.port;

        const statusResponse = await axios.get<unknown>(`https://api.mcsrvstat.us/3/${ip}:${port}`, {
          timeout: 10_000,
          headers: {
            "User-Agent": "Toledo/11.0.0",
          },
        });

        res.json(statusResponse.data);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        console.error("Error fetching Minecraft status:", msg);
        res.status(500).json({
          error: "Failed to fetch Minecraft server status",
          online: false,
        });
      }
    },
  );

  app.use("/api/v5/", router);
}

export default { HeliactylModule, load };
