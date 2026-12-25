/* --------------------------------------------- */
/* settings                                      */
/* --------------------------------------------- */

import express from "express";
import type { Application, Request, Response } from "express";
import type { PrismaClient } from "../../generated/sqlite-client/index.js";
import { validate, schemas } from "../../handlers/validate.ts";
import { isAuthenticated, isServerOwner, requireServerPermission } from "./core.ts";
import { recordServerActivity } from "../../handlers/activityLog.ts";
import { isServerSuspended } from "../../handlers/suspensions.ts";
import { getTemplatePlacementError } from "../../handlers/placement.ts";
import { skyport, extractSkyportError } from "../../handlers/skyportRuntime.ts";
import createAuthz from "../../handlers/authz.ts";
import loadConfig from "../../handlers/config.ts";
import {
  getLocationsFromDB,
  getNodesFromDB,
  syncLocationsAndNodes,
} from "../locations-nodes.ts";

export const HeliactylModule = {
  name: "Server -> Settings",
  version: "1.2.1",
  api_level: 4,
  target_platform: "11.0.0",
  description:
    "Server reinstall, rename, startup command override, and Cargo Docker image selection via Skyport",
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
  dependencies: [{ name: "server/core", optional: false }],
  permissions: [],
  routes: [],
  config: {},
  hooks: [],
  tags: ["core"],
  license: "MIT",
};

export async function load(app: Application, db: PrismaClient): Promise<void> {
  const router = express.Router();
  const authz = createAuthz(db);
  const config = loadConfig("./config.toml") as {
    api?: { client?: { packages?: { default?: string } } };
  };

  // POST /api/server/:id/reinstall - Reinstall server via Skyport Application API
  router.post(
    "/server/:id/reinstall",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    isServerOwner,
    async (req: Request, res: Response) => {
      try {
        const serverId = req.serverIdentifier || String(req.params.id);
        if (
          await isServerSuspended(db, [
            serverId,
            req.serverNumericId ?? req.matchedServer?.attributes?.id,
          ])
        ) {
          return res.status(403).json({ error: "Server is suspended" });
        }
        await skyport.application.servers.reinstall(serverId);
        await recordServerActivity(db, req, serverId, "settings.reinstall", {});
        res.status(204).send();
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error reinstalling server:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  // POST /api/server/:id/rename - Rename server via Skyport Client API
  router.post(
    "/server/:id/rename",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    requireServerPermission("settings.rename"),
    validate(schemas.serverRename),
    async (req: Request, res: Response) => {
      try {
        const serverId = req.serverIdentifier || String(req.params.id);
        if (
          await isServerSuspended(db, [
            serverId,
            req.serverNumericId ?? req.matchedServer?.attributes?.id,
          ])
        ) {
          return res.status(403).json({ error: "Server is suspended" });
        }
        const { name } = req.body as { name: string };

        await skyport.client.settings.updateGeneral(serverId, name);
        await recordServerActivity(db, req, serverId, "settings.rename", { name });
        res.status(204).send();
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error renaming server:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  // PATCH /api/server/:id/docker-image - Select a Cargo-approved Docker image via Skyport Client API
  router.patch(
    "/server/:id/docker-image",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    isServerOwner,
    validate(schemas.dockerImageUpdate),
    async (req: Request, res: Response) => {
      try {
        const serverId = req.serverIdentifier || String(req.params.id);
        if (
          await isServerSuspended(db, [
            serverId,
            req.serverNumericId ?? req.matchedServer?.attributes?.id,
          ])
        ) {
          return res.status(403).json({ error: "Server is suspended" });
        }
        const { docker_image } = req.body as { docker_image: string };

        const updated = await skyport.client.settings.updateStartup(serverId, docker_image);
        await recordServerActivity(db, req, serverId, "settings.docker_image", {
          docker_image,
        });

        res.json({
          object: "server_startup",
          attributes: updated.attributes,
        });
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error updating Docker image:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  // PATCH /api/server/:id/startup-command - Update or reset custom server startup command via Skyport Application API
  router.patch(
    "/server/:id/startup-command",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    isServerOwner,
    validate(schemas.startupCommandUpdate),
    async (req: Request, res: Response) => {
      try {
        const serverId = req.serverIdentifier || String(req.params.id);
        if (
          await isServerSuspended(db, [
            serverId,
            req.serverNumericId ?? req.matchedServer?.attributes?.id,
          ])
        ) {
          return res.status(403).json({ error: "Server is suspended" });
        }
        const body = req.body as { startup_command?: unknown };
        const rawCommand = body.startup_command;
        const startupCommandOverride =
          typeof rawCommand === "string" && rawCommand.length > 0 ? rawCommand : null;

        const updated = await skyport.application.servers.updateStartup(serverId, {
          startup_command_override: startupCommandOverride,
        });

        await recordServerActivity(db, req, serverId, "settings.startup_command", {
          startup_command_override: startupCommandOverride,
        });

        const attrs = updated.attributes;
        let cargoDefaultCommand = attrs.cargo?.startup_command || "";
        if (!attrs.startup_command_override && !cargoDefaultCommand && attrs.cargo_id) {
          try {
            const cargoEnvelope = await skyport.application.cargo.get(attrs.cargo_id);
            cargoDefaultCommand = cargoEnvelope?.attributes?.startup_command || "";
          } catch {
            // Fall back to empty string if cargo metadata is unavailable
          }
        }
        res.json({
          object: "server_startup",
          attributes: {
            id: attrs.id,
            startup_command_override: attrs.startup_command_override ?? null,
            startup_command: attrs.startup_command_override || cargoDefaultCommand,
          },
          meta: updated.meta ?? {},
        });
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error updating startup command:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  // GET /api/server/:id/transfer - Get active server transfer status (owner only)
  router.get(
    "/server/:id/transfer",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    isServerOwner,
    async (req: Request, res: Response) => {
      try {
        const serverId = req.serverIdentifier || String(req.params.id);
        const server = await skyport.application.servers.get(serverId);
        const activeTransfer = server.attributes.active_transfer ?? null;
        return res.json({
          transferring: Boolean(activeTransfer) || server.attributes.status === "transferring",
          transfer: activeTransfer,
          status: server.attributes.status,
        });
      } catch (error) {
        const extracted = extractSkyportError(error);
        if (extracted.status === 404) {
          return res.status(404).json({ error: "Server not found" });
        }
        console.error("Error fetching server transfer status:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        return res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  // POST /api/server/:id/transfer - Initiate server transfer to an eligible node (owner only)
  router.post(
    "/server/:id/transfer",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    isServerOwner,
    validate(schemas.userServerTransfer),
    async (req: Request, res: Response) => {
      try {
        const serverId = req.serverIdentifier || String(req.params.id);
        if (
          await isServerSuspended(db, [
            serverId,
            req.serverNumericId ?? req.matchedServer?.attributes?.id,
          ])
        ) {
          return res.status(403).json({ error: "Server is suspended" });
        }

        const sessionUser = authz.getSessionUser(req);
        if (!sessionUser?.id) {
          return res.status(401).json({ error: "Unauthorized" });
        }

        const { target_node_id } = req.body as { target_node_id: number };
        const server = await skyport.application.servers.get(serverId);
        if (server.attributes.active_transfer || server.attributes.status === "transferring") {
          return res.status(422).json({ error: "A transfer is already in progress for this server" });
        }

        const currentNodeId = Number(server.attributes.node_id);

        let [locations, nodes] = await Promise.all([
          getLocationsFromDB(db),
          getNodesFromDB(db),
        ]);
        if (locations.length === 0) {
          await syncLocationsAndNodes(db);
          [locations, nodes] = await Promise.all([
            getLocationsFromDB(db),
            getNodesFromDB(db),
          ]);
        }

        const selectedNode = nodes.find(
          (entry) =>
            Number(entry.skyportNodeId || entry.id) === Number(target_node_id) ||
            entry.id.toString() === String(target_node_id),
        );

        if (!selectedNode || !selectedNode.enabled) {
          return res.status(400).json({ error: "This node is not available" });
        }

        const skyportNodeId = Number(selectedNode.skyportNodeId || selectedNode.id);
        if (skyportNodeId === currentNodeId) {
          return res.status(400).json({ error: "Server is already on this node" });
        }

        const template = await db.eggConfig.findUnique({
          where: { skyportCargoId: server.attributes.cargo_id },
          select: { nodeId: true },
        });
        const placementError = getTemplatePlacementError(template, selectedNode.id);
        if (placementError) {
          return res.status(400).json({ error: placementError });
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
          const userRecord = await db.user.findUnique({
            where: { id: sessionUser.id },
            select: { packageName: true },
          });
          const activePackage =
            userRecord?.packageName || config.api?.client?.packages?.default || "";
          if (!selectedLocation.packages.includes(activePackage)) {
            return res
              .status(400)
              .json({ error: "This node is not available for your package" });
          }
        }

        if (selectedNode.maxServers !== null && selectedNode.maxServers !== undefined) {
          let currentServers = Number(selectedNode.serverCount || 0);
          try {
            const nodeDetails = await skyport.application.nodes.get(skyportNodeId);
            if (nodeDetails?.attributes?.servers_count !== undefined) {
              currentServers = Number(nodeDetails.attributes.servers_count) || 0;
            }
          } catch {
            // Fall back to cached server count
          }
          if (currentServers >= selectedNode.maxServers) {
            return res.status(400).json({
              error: `This node has reached its maximum server limit (${currentServers}/${selectedNode.maxServers})`,
            });
          }
        }

        const freeAllocations = await skyport.application.nodes.listFreeAllocations(skyportNodeId, 100);
        const availableAllocation =
          freeAllocations.find((allocation) => allocation?.attributes?.is_assigned === false) ||
          freeAllocations[0] ||
          null;

        if (!availableAllocation?.attributes?.id) {
          return res.status(422).json({
            error: "No free allocations available on the target node",
          });
        }

        const result = await skyport.application.servers.transfer(serverId, {
          target_node_id: skyportNodeId,
          target_allocation_id: availableAllocation.attributes.id,
        });

        await recordServerActivity(db, req, serverId, "server.transfer.start", {
          target_node_id: skyportNodeId,
          target_allocation_id: availableAllocation.attributes.id,
        });

        return res.status(202).json(result);
      } catch (error) {
        const extracted = extractSkyportError(error);
        if (extracted.status >= 400 && extracted.status < 500) {
          return res.status(extracted.status).json({
            error: extracted.message || "Failed to start server transfer",
          });
        }
        console.error("Error starting server transfer:", extracted.message);
        return res.status(500).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  // POST /api/server/:id/transfer/cancel - Cancel active server transfer (owner only)
  router.post(
    "/server/:id/transfer/cancel",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    isServerOwner,
    async (req: Request, res: Response) => {
      try {
        const serverId = req.serverIdentifier || String(req.params.id);
        if (
          await isServerSuspended(db, [
            serverId,
            req.serverNumericId ?? req.matchedServer?.attributes?.id,
          ])
        ) {
          return res.status(403).json({ error: "Server is suspended" });
        }

        const result = await skyport.application.servers.cancelTransfer(serverId);
        await recordServerActivity(db, req, serverId, "server.transfer.cancel", {});
        return res.json(result);
      } catch (error) {
        const extracted = extractSkyportError(error);
        if (extracted.status >= 400 && extracted.status < 500) {
          return res.status(extracted.status).json({
            error: extracted.message || "Failed to cancel server transfer",
          });
        }
        console.error("Error cancelling server transfer:", extracted.message);
        return res.status(500).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  app.use("/api", router);
}

export default { HeliactylModule, load };
