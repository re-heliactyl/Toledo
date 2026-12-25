/* --------------------------------------------- */
/* startup                                       */
/* --------------------------------------------- */

import express from "express";
import type { Application, Request, Response } from "express";
import type { PrismaClient } from "../../generated/sqlite-client/index.js";
import { isAuthenticated, isServerOwner } from "./core.ts";
import { enqueueServerVariableUpdate } from "./variables.ts";
import { validate, schemas } from "../../handlers/validate.ts";
import { recordServerActivity } from "../../handlers/activityLog.ts";
import { isServerSuspended } from "../../handlers/suspensions.ts";
import {
  skyport,
  adaptApplicationServer,
  extractSkyportError,
  hideCargoVariables,
} from "../../handlers/skyportRuntime.ts";

/* --------------------------------------------- */
/* Heliactyl Next Module                         */
/* --------------------------------------------- */
export const HeliactylModule = {
  name: "Server -> Startup",
  version: "1.1.1",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Owner-only startup environment configuration via Skyport Application API",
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

interface StartupBody {
  environment?: Record<string, string>;
  skip_scripts?: boolean;
}

export async function load(app: Application, db: PrismaClient): Promise<void> {
  const router = express.Router();

  // PUT /api/server/:serverId/startup - Update startup environment variables (owner only)
  // Strictly binds startup command and Docker image to server defaults; arbitrary overrides are rejected by schema.
  router.put(
    "/server/:serverId/startup",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    isServerOwner,
    validate(schemas.serverStartup),
    async (req: Request, res: Response) => {
      try {
        const serverId = req.serverIdentifier || String(req.params.serverId);
        const { environment, skip_scripts } = req.body as StartupBody;

        if (
          await isServerSuspended(db, [
            serverId,
            req.serverNumericId ?? req.matchedServer?.attributes?.id,
          ])
        ) {
          return res.status(403).json({ error: "Server is suspended" });
        }

        const outcome = await enqueueServerVariableUpdate(serverId, async () => {
          if (
            await isServerSuspended(db, [
              serverId,
              req.serverNumericId ?? req.matchedServer?.attributes?.id,
            ])
          ) {
            return { status: 403, body: { error: "Server is suspended" } };
          }

          const currentServer = await skyport.application.servers.get(serverId);
          const existingVars = currentServer.attributes?.variables || {};

          if (environment && Object.keys(environment).length > 0) {
            const cargoEnvelope = await skyport.application.cargo.get(
              currentServer.attributes.cargo_id,
            );
            const cargoVars = cargoEnvelope.attributes?.variables || [];
            const byKey = new Map(cargoVars.map((v) => [v.env_variable, v]));

            for (const key of Object.keys(environment)) {
              const def = byKey.get(key);
              if (!def) {
                return {
                  status: 404,
                  body: { error: `Variable "${key}" is not defined on this Cargo` },
                };
              }
              if (def.user_editable === false) {
                return { status: 403, body: { error: `Variable "${key}" cannot be edited` } };
              }
            }
          }

          const mergedVariables = environment
            ? { ...existingVars, ...environment }
            : existingVars;

          // updateStartup preserves existing startup_command_override & docker_image_override strictly
          const updated = await skyport.application.servers.updateStartup(serverId, {
            variables: mergedVariables,
          });

          await recordServerActivity(db, req, serverId, "settings.startup", {
            skip_scripts: skip_scripts !== undefined ? skip_scripts : false,
            environmentKeys: Object.keys(mergedVariables),
          });

          const [body] = await hideCargoVariables(db, [adaptApplicationServer(updated)]);
          return { status: 200, body };
        });

        res.status(outcome.status).json(outcome.body);
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error updating server startup:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  app.use("/api", router);
}

export default { HeliactylModule, load };
