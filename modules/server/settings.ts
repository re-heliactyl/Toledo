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
import { skyport, extractSkyportError } from "../../handlers/skyportRuntime.ts";

export const HeliactylModule = {
  name: "Server -> Settings",
  version: "1.2.0",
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

  app.use("/api", router);
}

export default { HeliactylModule, load };
