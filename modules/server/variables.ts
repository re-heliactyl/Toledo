/* --------------------------------------------- */
/* variables                                     */
/* --------------------------------------------- */

import express from "express";
import type { Application, Request, Response } from "express";
import type { PrismaClient } from "../../generated/sqlite-client/index.js";
import { isAuthenticated, requireServerPermission } from "./core.ts";
import { validate, schemas } from "../../handlers/validate.ts";
import { recordServerActivity } from "../../handlers/activityLog.ts";
import { isServerSuspended } from "../../handlers/suspensions.ts";
import {
  skyport,
  adaptCargoVariables,
  extractSkyportError,
} from "../../handlers/skyportRuntime.ts";

const serverVariableQueues = new Map<string, Promise<unknown>>();

export function enqueueServerVariableUpdate<T>(
  serverId: string | number,
  fn: () => Promise<T>,
): Promise<T> {
  const key = String(serverId);
  const previous = serverVariableQueues.get(key) || Promise.resolve();
  const next = previous.catch(() => {}).then(fn);
  const cleanup = next.catch(() => {}).finally(() => {
    if (serverVariableQueues.get(key) === cleanup) {
      serverVariableQueues.delete(key);
    }
  });
  serverVariableQueues.set(key, cleanup);
  return next;
}

function respondWithUpstreamError(
  res: Response,
  error: unknown,
  fallbackMessage: string,
): Response {
  const extracted = extractSkyportError(error);
  if (extracted.retryAfter) {
    res.set("Retry-After", String(extracted.retryAfter));
  }

  if (extracted.status >= 400 && extracted.status < 500) {
    return res.status(extracted.status).json({
      error: extracted.message || fallbackMessage,
      code: extracted.code,
      field: extracted.field,
    });
  }

  return res.status(500).json({ error: "Internal server error" });
}

/* --------------------------------------------- */
/* Heliactyl Next Module                         */
/* --------------------------------------------- */
export const HeliactylModule = {
  name: "Server -> Variables",
  version: "1.1.1",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Cargo environment variable inspection and updates via Skyport",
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

  // GET /api/server/:id/variables - Get server Cargo variables & startup metadata
  router.get(
    "/server/:id/variables",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    requireServerPermission(["settings.read", "startup.read"]),
    async (req: Request, res: Response) => {
      try {
        const serverId = req.serverIdentifier || String(req.params.id);
        const [serverEnvelope, settingsEnvelope] = await Promise.all([
          skyport.application.servers.get(serverId),
          skyport.client.settings.get(serverId).catch(() => null),
        ]);

        const serverAttrs = serverEnvelope.attributes;
        const cargoEnvelope = await skyport.application.cargo.get(serverAttrs.cargo_id);
        const cargo = cargoEnvelope.attributes;
        const settingsAttrs = settingsEnvelope?.attributes || null;

        const adaptedVariables = adaptCargoVariables(
          cargo.variables || [],
          serverAttrs.variables || {},
        );

        res.json({
          object: "list",
          data: adaptedVariables,
          meta: {
            startup_command:
              settingsAttrs?.startup_command ||
              serverAttrs.startup_command_override ||
              cargo.startup_command ||
              "",
            startup_command_override: serverAttrs.startup_command_override ?? null,
            raw_startup_command: cargo.startup_command || "",
            docker_images: cargo.docker_images || {},
            docker_image:
              settingsAttrs?.effective_docker_image ||
              serverAttrs.docker_image_override ||
              serverAttrs.docker_image ||
              "",
          },
        });
      } catch (error) {
        console.error("Error fetching server variables:", error);
        return respondWithUpstreamError(
          res,
          error,
          "Unable to fetch server variables from Skyport",
        );
      }
    },
  );

  // PUT /api/server/:id/variables - Update an editable Cargo variable
  router.put(
    "/server/:id/variables",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    requireServerPermission(["settings.startup", "startup.update"]),
    validate(schemas.serverVariable),
    async (req: Request, res: Response) => {
      try {
        const serverId = req.serverIdentifier || String(req.params.id);
        const { key, value } = req.body as { key: string; value: string | number | boolean };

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
            return { status: 403 as const, body: { error: "Server is suspended" } };
          }
          const serverEnvelope = await skyport.application.servers.get(serverId);
          const serverAttrs = serverEnvelope.attributes;
          const cargoEnvelope = await skyport.application.cargo.get(serverAttrs.cargo_id);
          const cargoVariables = cargoEnvelope.attributes.variables || [];

          const variableDef = cargoVariables.find((v) => v.env_variable === key);
          if (!variableDef) {
            return {
              status: 404 as const,
              body: { error: `Variable "${key}" is not defined on this Cargo` },
            };
          }

          if (variableDef.user_editable === false) {
            return {
              status: 403 as const,
              body: { error: `Variable "${key}" cannot be edited` },
            };
          }

          const mergedVariables = {
            ...(serverAttrs.variables || {}),
            [key]: String(value),
          };

          const updatedEnvelope = await skyport.application.servers.updateStartup(serverId, {
            variables: mergedVariables,
          });

          return {
            status: 200 as const,
            variableDef,
            mergedVariables,
            updatedEnvelope,
          };
        });

        if (outcome.status !== 200) {
          return res.status(outcome.status).json(outcome.body);
        }

        const { variableDef, mergedVariables, updatedEnvelope } = outcome;

        await recordServerActivity(db, req, serverId, "settings.variable", { key, value });

        const adaptedList = adaptCargoVariables(
          [variableDef],
          updatedEnvelope.attributes?.variables || mergedVariables,
        );

        res.json(
          adaptedList[0] || {
            object: "egg_variable",
            attributes: {
              name: variableDef.name || key,
              description: variableDef.description || "",
              env_variable: key,
              default_value: variableDef.default_value ?? "",
              server_value: String(value),
              is_editable: true,
              rules: variableDef.rules || "",
            },
          },
        );
      } catch (error) {
        console.error("Error updating server variable:", error);
        return respondWithUpstreamError(
          res,
          error,
          "Unable to update server variable in Skyport",
        );
      }
    },
  );

  app.use("/api", router);
}

export default { HeliactylModule, load, enqueueServerVariableUpdate };
