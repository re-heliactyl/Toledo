import type { Application, Request, Response } from "express";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import { validate, schemas } from "../handlers/validate.ts";
import createAuthz, { type AuthzDb, type AuthzRequest } from "../handlers/authz.ts";

export const HeliactylModule = {
  name: "Notifications",
  version: "1.0.0",
  api_level: 4,
  target_platform: "10.0.0",
  description: "User notification center module",
  author: {
    name: "aachul123",
    email: "ludo@overnode.fr",
    url: "https://achul123.pages.dev/",
  },
  dependencies: [],
  permissions: [],
  routes: [
    { path: "/api/v5/notifications", method: "GET" },
    { path: "/api/v5/notifications/:id/read", method: "POST" },
    { path: "/api/v5/notifications/read-all", method: "POST" },
    { path: "/api/v5/notifications/:id", method: "DELETE" },
  ],
  config: {},
  hooks: [],
  tags: ["core", "notifications"],
  license: "MIT",
};

export async function load(app: Application, db: PrismaClient): Promise<void> {
  const authz = createAuthz(db as unknown as AuthzDb);

  // GET /api/v5/notifications - Retrieve paginated user notifications
  app.get(
    "/api/v5/notifications",
    authz.requireSession,
    validate(schemas.pagination, "query"),
    async (req: Request, res: Response) => {
      try {
        const sessionUser = authz.getSessionUser(req as AuthzRequest);
        const userId = sessionUser?.id;

        if (!userId) {
          return res.status(401).json({ error: "Unauthorized" });
        }

        const query = req.query as Record<string, unknown>;
        const rawPage = Number.parseInt(String(query.page ?? ""), 10);
        const rawLimit = Number.parseInt(String(query.limit ?? ""), 10);
        const page = Number.isInteger(rawPage) && rawPage > 0 ? rawPage : 1;
        const parsedLimit = Number.isInteger(rawLimit) && rawLimit > 0 ? rawLimit : 20;
        const limit = Math.min(parsedLimit, 50);
        const unreadOnly = query.unreadOnly === "true" || query.unreadOnly === true;

        const whereClause = {
          userId,
          ...(unreadOnly ? { read: false } : {}),
        };

        const [notifications, total, unreadCount] = await Promise.all([
          db.notification.findMany({
            where: whereClause,
            orderBy: { createdAt: "desc" },
            skip: (page - 1) * limit,
            take: limit,
            select: {
              id: true,
              action: true,
              name: true,
              read: true,
              createdAt: true,
            },
          }),
          db.notification.count({
            where: whereClause,
          }),
          db.notification.count({
            where: {
              userId,
              read: false,
            },
          }),
        ]);

        const totalPages = Math.ceil(total / limit) || 1;

        return res.json({
          data: notifications,
          unreadCount,
          pagination: {
            page,
            limit,
            total,
            totalPages,
          },
        });
      } catch (error) {
        console.error("[Notifications] Error retrieving notifications:", error);
        return res.status(500).json({ error: "Failed to retrieve notifications" });
      }
    }
  );

  // POST /api/v5/notifications/:id/read - Mark specific notification as read
  app.post(
    "/api/v5/notifications/:id/read",
    authz.requireSession,
    validate(schemas.stringIdParam, "params"),
    async (req: Request, res: Response) => {
      try {
        const sessionUser = authz.getSessionUser(req as AuthzRequest);
        const userId = sessionUser?.id;

        if (!userId) {
          return res.status(401).json({ error: "Unauthorized" });
        }

        const notificationId = String(req.params.id);
        await db.notification.updateMany({
          where: {
            id: notificationId,
            userId,
          },
          data: {
            read: true,
          },
        });

        return res.json({ success: true });
      } catch (error) {
        console.error("[Notifications] Error marking notification as read:", error);
        return res.status(500).json({ error: "Failed to mark notification as read" });
      }
    }
  );

  // Backward compatibility alias for /api/notifications/:id/read
  app.post(
    "/api/notifications/:id/read",
    authz.requireSession,
    validate(schemas.stringIdParam, "params"),
    async (req: Request, res: Response) => {
      try {
        const sessionUser = authz.getSessionUser(req as AuthzRequest);
        const userId = sessionUser?.id;

        if (!userId) {
          return res.status(401).json({ error: "Unauthorized" });
        }

        const notificationId = String(req.params.id);
        await db.notification.updateMany({
          where: {
            id: notificationId,
            userId,
          },
          data: {
            read: true,
          },
        });

        return res.json({ success: true });
      } catch (error) {
        console.error("[Notifications] Error marking notification as read:", error);
        return res.status(500).json({ error: "Failed to mark notification as read" });
      }
    }
  );

  // POST /api/v5/notifications/read-all - Mark all unread notifications as read
  app.post(
    "/api/v5/notifications/read-all",
    authz.requireSession,
    validate(schemas.emptyPayload),
    async (req: Request, res: Response) => {
      try {
        const sessionUser = authz.getSessionUser(req as AuthzRequest);
        const userId = sessionUser?.id;

        if (!userId) {
          return res.status(401).json({ error: "Unauthorized" });
        }

        const updateResult = await db.notification.updateMany({
          where: {
            userId,
            read: false,
          },
          data: {
            read: true,
          },
        });

        return res.json({
          success: true,
          updatedCount: updateResult.count,
        });
      } catch (error) {
        console.error("[Notifications] Error marking all notifications as read:", error);
        return res.status(500).json({ error: "Failed to mark all notifications as read" });
      }
    }
  );

  // DELETE /api/v5/notifications/:id - Delete a notification
  app.delete(
    "/api/v5/notifications/:id",
    authz.requireSession,
    validate(schemas.stringIdParam, "params"),
    async (req: Request, res: Response) => {
      try {
        const sessionUser = authz.getSessionUser(req as AuthzRequest);
        const userId = sessionUser?.id;

        if (!userId) {
          return res.status(401).json({ error: "Unauthorized" });
        }

        const notificationId = String(req.params.id);
        await db.notification.deleteMany({
          where: {
            id: notificationId,
            userId,
          },
        });

        return res.json({ success: true });
      } catch (error) {
        console.error("[Notifications] Error deleting notification:", error);
        return res.status(500).json({ error: "Failed to delete notification" });
      }
    }
  );
}

export default { HeliactylModule, load };
