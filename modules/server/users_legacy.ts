/* --------------------------------------------- */
/* users_legacy                                  */
/* --------------------------------------------- */

import express from "express";
import type { Application, Request, Response } from "express";
import type { PrismaClient } from "../../generated/sqlite-client/index.js";
import { validate, schemas } from "../../handlers/validate.ts";
import { isAuthenticated } from "./core.ts";
import { updateSubuserInfo } from "./users.ts";
import createAuthz from "../../handlers/authz.ts";
import { skyport } from "../../handlers/skyportRuntime.ts";

/* --------------------------------------------- */
/* Heliactyl Next Module                         */
/* --------------------------------------------- */
export const HeliactylModule = {
  name: "Server -> Users Legacy",
  version: "1.1.0",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Subuser server listing and synchronization endpoints",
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

  // GET /api/subuser-servers - List servers where user is a subuser
  router.get(
    "/subuser-servers",
    isAuthenticated,
    validate(schemas.emptyPayload, "query"),
    async (req: Request, res: Response) => {
      try {
        const sessionUser = authz.getSessionUser(req);
        if (!sessionUser?.id) {
          return res.status(401).json({ error: "Unauthorized" });
        }
        const results = await db.subuserServer.findMany({
          where: { userId: sessionUser.id },
        });

        const allServers = results.map((s) => ({
          id: s.serverId,
          name: s.serverName,
          ownerId: s.ownerId,
        }));

        res.json(allServers);
      } catch (error) {
        console.error("Error fetching subuser servers:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // POST /api/subuser-servers-sync - Sync user's servers and subuser permissions
  router.post(
    "/subuser-servers-sync",
    isAuthenticated,
    validate(schemas.emptyPayload),
    async (req: Request, res: Response) => {
      try {
        const sessionUser = authz.getSessionUser(req);
        const panelUser = authz.getPanelUser(req);
        if (!sessionUser?.id || !panelUser) {
          return res.status(401).json({ error: "Unauthorized" });
        }
        const panelUsername = panelUser.username || panelUser.name || sessionUser.username;
        const skyportId = Number(panelUser.id);
        const userId = sessionUser.id;

        if (Number.isInteger(skyportId) && skyportId > 0) {
          await db.user.update({
            where: { id: userId },
            data: { panelUsername, skyportId },
          });

          const ownedServers = await skyport.application.servers.listByUser(skyportId, "");
          for (const server of ownedServers) {
            await updateSubuserInfo(String(server.attributes.id), userId);
          }
        }

        const results = await db.subuserServer.findMany({
          where: { userId },
        });

        for (const server of results) {
          await updateSubuserInfo(server.serverId, server.ownerId ?? "");
        }

        res.json({
          success: true,
          message: "User servers synced successfully",
          servers: results.length,
        });
      } catch (error) {
        console.error("Error syncing user servers:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  app.use("/api", router);
}

export default { HeliactylModule, load };
