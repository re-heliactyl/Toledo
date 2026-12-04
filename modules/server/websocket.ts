/* --------------------------------------------- */
/* websocket                                     */
/* --------------------------------------------- */

import express from "express";
import type { Application, Request, Response } from "express";
import type { PrismaClient } from "../../generated/sqlite-client/index.js";
import { validate, schemas } from "../../handlers/validate.ts";
import { isAuthenticated, requireServerPermission } from "./core.ts";
import { fetchWebSocketCredentials } from "./websocketCredentials.ts";
import { isServerSuspended } from "../../handlers/suspensions.ts";
import { extractSkyportError } from "../../handlers/skyportRuntime.ts";

/* --------------------------------------------- */
/* Heliactyl Next Module                         */
/* --------------------------------------------- */
export const HeliactylModule = {
  name: "Server -> WebSocket",
  version: "1.2.0",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Skyport daemon WebSocket credentials endpoint",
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

  // GET /api/server/:id/websocket - Get WebSocket credentials for skyportd
  router.get(
    "/server/:id/websocket",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    requireServerPermission(["websocket.connect", "control.console"]),
    async (req: Request, res: Response) => {
      try {
        const serverId = req.serverIdentifier || String(req.params.id);

        if (await isServerSuspended(db, serverId)) {
          return res.status(403).json({ error: "Server is suspended" });
        }

        const responseData = await fetchWebSocketCredentials({ serverId });
        res.json(responseData);
      } catch (error) {
        console.error("Error fetching WebSocket credentials:", error);
        const extracted = extractSkyportError(error);

        if (extracted.status === 429) {
          if (extracted.retryAfter) {
            res.set("Retry-After", String(extracted.retryAfter));
          }
          return res.status(429).json({
            error: extracted.message || "Rate limited while fetching WebSocket credentials",
          });
        }

        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  app.use("/api", router);
}

export default { HeliactylModule, load };
