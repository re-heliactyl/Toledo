/* --------------------------------------------- */
/* allocations                                   */
/* --------------------------------------------- */

import express from "express";
import type { Application, Request, Response } from "express";
import type { PrismaClient } from "../../generated/sqlite-client/index.js";
import { validate, schemas } from "../../handlers/validate.ts";
import { isAuthenticated, requireServerPermission, isServerOwner } from "./core.ts";
import cache from "../../handlers/cache.ts";
import { recordServerActivity } from "../../handlers/activityLog.ts";
import { isServerSuspended } from "../../handlers/suspensions.ts";
import {
  skyport,
  adaptAllocation,
  extractSkyportError,
} from "../../handlers/skyportRuntime.ts";

/* --------------------------------------------- */
/* Heliactyl Next Module                         */
/* --------------------------------------------- */
export const HeliactylModule = {
  name: "Server -> Allocations",
  version: "1.1.1",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Server network allocation management via Skyport",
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

  // GET /api/server/:id/allocations - List server allocations
  router.get(
    "/server/:id/allocations",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    requireServerPermission("allocation.read"),
    async (req: Request, res: Response) => {
      try {
        const serverId = req.serverIdentifier || String(req.params.id);
        const response = await skyport.client.allocations.list(serverId);
        const items = Array.isArray(response?.data) ? response.data : [];

        const allocations = items.map((item) => {
          const adapted = adaptAllocation(item.attributes);
          return {
            id: adapted.id,
            ip: adapted.ip,
            bind_ip: adapted.bind_ip,
            port: adapted.port,
            is_primary: adapted.is_primary,
            is_default: adapted.is_default,
            alias: adapted.alias,
            ip_alias: adapted.ip_alias,
          };
        });

        res.json(allocations);
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error fetching allocations:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({
          error: extracted.message || "Failed to fetch allocations",
        });
      }
    },
  );

  // POST /api/server/:id/allocations - Request a new free allocation
  router.post(
    "/server/:id/allocations",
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
        const created = await skyport.client.allocations.create(serverId);
        const adapted = adaptAllocation(created.attributes);

        const newAllocation = {
          id: adapted.id,
          ip: adapted.ip,
          bind_ip: adapted.bind_ip,
          port: adapted.port,
          is_primary: adapted.is_primary,
          is_default: adapted.is_default,
          alias: adapted.alias,
          ip_alias: adapted.ip_alias,
        };

        await recordServerActivity(db, req, serverId, "settings.allocation.create", newAllocation);
        res.status(201).json(newAllocation);
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error adding allocation:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({
          error: extracted.message || "Failed to add allocation",
        });
      }
    },
  );

  // DELETE /api/server/:id/allocations/:allocationId - Release a secondary allocation
  router.delete(
    "/server/:id/allocations/:allocationId",
    validate(schemas.allocationIdParam, "params"),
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
        const allocationId = String(req.params.allocationId);

        const allocationsResponse = await skyport.client.allocations.list(serverId);
        const items = Array.isArray(allocationsResponse?.data) ? allocationsResponse.data : [];

        const allocationToDelete = items.find(
          (alloc) => String(alloc.attributes.id) === allocationId,
        );

        if (!allocationToDelete) {
          return res.status(404).json({ error: "Allocation not found" });
        }

        if (allocationToDelete.attributes.is_primary) {
          return res.status(400).json({ error: "Cannot delete the primary allocation" });
        }

        await skyport.client.allocations.delete(serverId, allocationId);

        await recordServerActivity(db, req, serverId, "settings.allocation.delete", {
          allocationId,
          ip: allocationToDelete.attributes.bind_ip,
          port: allocationToDelete.attributes.port,
        });
        res.status(200).json({ message: "Allocation removed successfully" });
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error removing allocation:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({
          error: extracted.message || "Failed to remove allocation",
        });
      }
    },
  );

  // POST /api/server/:id/allocations/:allocationId/set-primary - Promote allocation to primary
  router.post(
    "/server/:id/allocations/:allocationId/set-primary",
    validate(schemas.allocationIdParam, "params"),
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
        const allocationId = Number(req.params.allocationId);
        if (!Number.isInteger(allocationId) || allocationId <= 0) {
          return res.status(400).json({ error: "Invalid allocation ID" });
        }

        await skyport.client.allocations.setPrimary(serverId, allocationId);
        await cache.invalidateAllUserServers();

        await recordServerActivity(db, req, serverId, "settings.allocation.primary", {
          allocationId,
        });
        res.status(200).json({ message: "Primary allocation updated successfully" });
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error setting primary allocation:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({
          error: extracted.message || "Failed to set primary allocation",
        });
      }
    },
  );

  // POST /api/server/:id/allocations/:allocationId/alias - Unsupported on Skyport Client API
  router.post(
    "/server/:id/allocations/:allocationId/alias",
    validate(schemas.allocationIdParam, "params"),
    isAuthenticated,
    isServerOwner,
    validate(schemas.allocationAlias),
    async (_req: Request, res: Response) => {
      res.status(501).json({
        error: "Allocation aliases are managed by administrators in Skyport",
      });
    },
  );

  app.use("/api", router);
}

export default { HeliactylModule, load };
