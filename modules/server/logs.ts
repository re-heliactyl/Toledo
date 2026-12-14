/* --------------------------------------------- */
/* logs                                          */
/* --------------------------------------------- */

import express from "express";
import type { Application, Request, Response } from "express";
import type { PrismaClient } from "../../generated/sqlite-client/index.js";
import { validate, schemas } from "../../handlers/validate.ts";
import { isAuthenticated, ownsServer } from "./core.ts";

function parseLogDetails(details: string | null): unknown {
  if (!details) {
    return null;
  }

  try {
    return JSON.parse(details) as unknown;
  } catch {
    return details;
  }
}

/* --------------------------------------------- */
/* Heliactyl Next Module                         */
/* --------------------------------------------- */
export const HeliactylModule = {
  name: "Server -> Logs",
  version: "1.0.1",
  api_level: 4,
  target_platform: "10.0.0",
  description: "Core module",
  author: {
    name: "Matt James",
    email: "me@ether.pizza",
    url: "https://ether.pizza",
  },
  contributors: [{ name: "achul123", email: "achul123@users.noreply.github.com", url: "https://github.com/achul123" }],
  dependencies: [],
  permissions: [],
  routes: [],
  config: {},
  hooks: [],
  tags: ["core"],
  license: "MIT",
};

export async function load(app: Application, db: PrismaClient): Promise<void> {
  const router = express.Router();

  // GET /api/server/:id/logs - Get server activity logs
  router.get(
    "/server/:id/logs",
    isAuthenticated,
    ownsServer,
    validate(schemas.serverIdParam, "params"),
    validate(schemas.serverLogsQuery, "query"),
    async (req: Request, res: Response) => {
      try {
        const serverId = req.serverIdentifier || String(req.params.id);
        const page = parseInt(String(req.query.page ?? ""), 10) || 1;
        const limit = parseInt(String(req.query.limit ?? ""), 10) || 20;
        const skip = (page - 1) * limit;

        const [totalLogs, activityLogs] = await Promise.all([
          db.activityLog.count({
            where: { serverId },
          }),
          db.activityLog.findMany({
            where: { serverId },
            orderBy: { createdAt: "desc" },
            skip,
            take: limit,
          }),
        ]);

        // Calculate pagination
        const totalPages = totalLogs === 0 ? 1 : Math.ceil(totalLogs / limit);
        const endIndex = skip + activityLogs.length;

        const paginatedLogs = activityLogs.map((log) => ({
          id: log.id,
          timestamp: log.createdAt,
          action: log.action,
          details: parseLogDetails(log.details),
          username: log.username,
        }));

        // Format response with pagination metadata
        const response = {
          data: paginatedLogs,
          pagination: {
            current_page: page,
            total_pages: totalPages,
            total_items: totalLogs,
            items_per_page: limit,
            has_more: endIndex < totalLogs,
          },
        };

        res.json(response);
      } catch (error) {
        console.error("Error fetching activity logs:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  app.use("/api", router);
}

export default { HeliactylModule, load };
