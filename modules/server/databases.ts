/* --------------------------------------------- */
/* databases (Skyport Native)                    */
/* --------------------------------------------- */

import express from "express";
import type { Application, Request, Response } from "express";
import type { PrismaClient } from "../../generated/sqlite-client/index.js";
import { validate, schemas } from "../../handlers/validate.ts";
import { isAuthenticated, requireServerPermission, expandPermissions } from "./core.ts";
import { recordServerActivity } from "../../handlers/activityLog.ts";
import { skyport, extractSkyportError } from "../../handlers/skyportRuntime.ts";
import { isServerSuspended } from "../../handlers/suspensions.ts";

function canViewDatabasePassword(req: Request): boolean {
  if (req.isOwner) return true;
  const perms = req.serverPermissions || [];
  if (perms.includes("*") || perms.includes("admin")) return true;
  return expandPermissions(perms).has("database.view_password");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function redactDatabaseEntry(entry: unknown): unknown {
  if (!isRecord(entry)) return entry;
  const next: Record<string, unknown> = { ...entry };
  if (isRecord(next.attributes)) {
    const attrs: Record<string, unknown> = { ...next.attributes };
    if ("password" in attrs) {
      attrs.password = null;
    }
    if (isRecord(attrs.relationships) && attrs.relationships.password) {
      attrs.relationships = {
        ...attrs.relationships,
        password: null,
      };
    }
    next.attributes = attrs;
  }
  if ("password" in next) {
    next.password = null;
  }
  return next;
}

function sanitizeDatabasePayload(payload: unknown, allowPassword: boolean): unknown {
  if (allowPassword || !isRecord(payload)) {
    return payload;
  }
  if (Array.isArray(payload.data)) {
    return {
      ...payload,
      data: payload.data.map(redactDatabaseEntry),
      ...(isRecord(payload.meta)
        ? { meta: { ...payload.meta, can_view_password: false } }
        : {}),
    };
  }
  return redactDatabaseEntry(payload);
}

export const HeliactylModule = {
  name: "Server -> Databases",
  version: "1.0.0",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Server database management via Skyport Client API",
  author: {
    name: "aachul123",
    email: "ludo@overnode.fr",
    url: "https://achul123.pages.dev/",
  },
  dependencies: [{ name: "server/core", optional: false }],
  permissions: [],
  routes: [],
  config: {},
  hooks: [],
  tags: ["core"],
  license: "MIT",
};

interface DatabaseCreateBody {
  database: string;
  remote?: string;
  database_host_id: string | number;
}

export async function load(app: Application, db: PrismaClient): Promise<void> {
  const router = express.Router();

  // GET /api/server/:id/databases - List server databases
  router.get(
    "/server/:id/databases",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    requireServerPermission("database.read"),
    async (req: Request, res: Response) => {
      try {
        const serverId = req.serverIdentifier || String(req.params.id);
        const response = await skyport.client.databases.list(serverId, { per_page: 100 });
        res.json(sanitizeDatabasePayload(response, canViewDatabasePassword(req)));
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error listing server databases:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Failed to fetch databases" });
      }
    },
  );

  // GET /api/server/:id/databases/hosts - List eligible database hosts
  router.get(
    "/server/:id/databases/hosts",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    requireServerPermission("database.create"),
    async (req: Request, res: Response) => {
      try {
        const serverId = req.serverIdentifier || String(req.params.id);
        const response = await skyport.client.databases.hosts(serverId);
        res.json(response);
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error listing database hosts:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Failed to fetch database hosts" });
      }
    },
  );

  // POST /api/server/:id/databases - Create a new database
  router.post(
    "/server/:id/databases",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    requireServerPermission("database.create"),
    validate(schemas.databaseCreate),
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
        const { database, remote, database_host_id } = req.body as DatabaseCreateBody;

        const created = await skyport.client.databases.create(serverId, {
          database,
          remote: remote || "%",
          database_host_id: Number(database_host_id),
        });

        await recordServerActivity(db, req, serverId, "database.create", {
          database,
          database_host_id,
        });

        res.status(201).json(sanitizeDatabasePayload(created, canViewDatabasePassword(req)));
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error creating server database:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Failed to create database" });
      }
    },
  );

  // POST /api/server/:id/databases/:databaseId/rotate-password - Rotate database password
  router.post(
    "/server/:id/databases/:databaseId/rotate-password",
    validate(schemas.databaseIdParam, "params"),
    isAuthenticated,
    requireServerPermission("database.update"),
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
        const databaseId = String(req.params.databaseId);

        const rotated = await skyport.client.databases.rotatePassword(serverId, databaseId);

        await recordServerActivity(db, req, serverId, "database.rotate_password", {
          databaseId,
        });

        res.json(sanitizeDatabasePayload(rotated, canViewDatabasePassword(req)));
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error rotating database password:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res
          .status(status)
          .json({ error: extracted.message || "Failed to rotate database password" });
      }
    },
  );

  // DELETE /api/server/:id/databases/:databaseId - Delete a database
  router.delete(
    "/server/:id/databases/:databaseId",
    validate(schemas.databaseIdParam, "params"),
    isAuthenticated,
    requireServerPermission("database.delete"),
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
        const databaseId = String(req.params.databaseId);

        await skyport.client.databases.delete(serverId, databaseId);

        await recordServerActivity(db, req, serverId, "database.delete", { databaseId });
        res.status(204).send();
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error deleting server database:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Failed to delete database" });
      }
    },
  );

  app.use("/api", router);
}

export default { HeliactylModule, load };
