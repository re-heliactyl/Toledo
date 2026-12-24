/* --------------------------------------------- */
/* users                                         */
/* --------------------------------------------- */

import express from "express";
import type { Application, Request, Response } from "express";
import type { PrismaClient, User } from "../../generated/sqlite-client/index.js";
import {
  isAuthenticated,
  isServerOwner,
  requireServerPermission,
  invalidateServerAccessCache,
  hasUnverifiedEmail,
} from "./core.ts";
import { validate, schemas } from "../../handlers/validate.ts";
import createAuthz from "../../handlers/authz.ts";
import { recordServerActivity } from "../../handlers/activityLog.ts";
import {
  skyport,
  adaptSubuser,
  SKYPORT_SUBUSER_PERMISSIONS,
  extractSkyportError,
} from "../../handlers/skyportRuntime.ts";
import type { SkyportResourceEnvelope, SkyportSubuserAttributes } from "../../handlers/skyport.ts";

let db: PrismaClient | undefined;

/* --------------------------------------------- */
/* Heliactyl Next Module                         */
/* --------------------------------------------- */
export const HeliactylModule = {
  name: "Server -> Users",
  version: "1.2.0",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Server subuser management via Skyport Client & Application APIs",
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

async function getServerName(serverId: string): Promise<string> {
  try {
    const response = await skyport.client.servers.get(serverId, "");
    return response?.attributes?.name || "Unknown Server";
  } catch {
    return "Unknown Server";
  }
}

async function resolveLocalUserForSubuser(
  attrs: { email?: string | null } | null | undefined,
): Promise<User | null> {
  if (!db) return null;
  let user: User | null = null;
  if (attrs?.email && attrs.email.startsWith("discord_")) {
    const potentialCuid = attrs.email.split("@")[0].substring(8).split("+")[0];
    if (potentialCuid) {
      user = await db.user.findUnique({ where: { id: potentialCuid } });
    }
  }
  if (!user && attrs?.email) {
    user = await db.user.findFirst({ where: { email: attrs.email.toLowerCase() } });
  }
  return user;
}

export async function updateSubuserInfo(
  serverId: string,
  serverOwnerId: string,
  preloadedRawSubusers: Array<SkyportResourceEnvelope<SkyportSubuserAttributes>> | null = null,
): Promise<void> {
  if (!db) return;
  try {
    const rawSubusers = Array.isArray(preloadedRawSubusers)
      ? preloadedRawSubusers
      : await skyport.client.subusers.listAll(serverId);
    const subusers = rawSubusers.map((entry) => adaptSubuser(entry));
    const serverName = await getServerName(serverId);
    const activeUserIds: string[] = [];

    for (const subuser of subusers) {
      const attrs = subuser.attributes;
      const user = await resolveLocalUserForSubuser(attrs);

      if (user && user.emailVerified !== false) {
        activeUserIds.push(user.id);
        await db.subuserServer.upsert({
          where: {
            userId_serverId_source: {
              userId: user.id,
              serverId: String(serverId),
              source: "subuser",
            },
          },
          create: {
            userId: user.id,
            serverId: String(serverId),
            serverName,
            ownerId: serverOwnerId,
            source: "subuser",
          },
          update: {
            serverName,
            ownerId: serverOwnerId,
          },
        });
      }
    }

    await db.subuserServer.deleteMany({
      where: {
        serverId: String(serverId),
        source: "subuser",
        ...(activeUserIds.length > 0 ? { userId: { notIn: activeUserIds } } : {}),
      },
    });

    invalidateServerAccessCache(serverId);
  } catch (error) {
    console.error("Error updating subuser info:", error);
  }
}

export async function load(app: Application, _db: PrismaClient): Promise<void> {
  db = _db;
  const router = express.Router();
  const authz = createAuthz(_db);

  // GET /api/server/:id/users - List subusers
  router.get(
    "/server/:id/users",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    requireServerPermission("user.read"),
    async (req: Request, res: Response) => {
      try {
        const serverId = req.serverIdentifier || String(req.params.id);
        const rawSubusers = await skyport.client.subusers.listAll(serverId);
        const adapted = rawSubusers.map((entry) => adaptSubuser(entry));

        if (req.isOwner) {
          const sessionUser = authz.getSessionUser(req);
          if (sessionUser?.id) {
            await updateSubuserInfo(serverId, sessionUser.id, rawSubusers);
          }
        }

        res.json({
          object: "list",
          data: adapted,
        });
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error fetching users:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  // POST /api/server/:id/users - Add subuser (owner only)
  router.post(
    "/server/:id/users",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    isServerOwner,
    validate(schemas.subuserCreate),
    async (req: Request, res: Response) => {
      try {
        const serverId = req.serverIdentifier || String(req.params.id);
        const { email, permissions } = req.body as {
          email: string;
          permissions?: string[];
        };

        const panelUser = await skyport.application.users.findByEmail(email);
        if (!panelUser) {
          return res.status(400).json({
            error: "No Skyport account exists with this email. The user must register first.",
          });
        }
        if (await hasUnverifiedEmail(panelUser.attributes.id)) {
          return res.status(400).json({
            error: "This user has not confirmed their email address and cannot be invited yet.",
          });
        }

        const created = await skyport.client.subusers.create(
          serverId,
          email,
          Array.isArray(permissions) && permissions.length > 0
            ? permissions
            : SKYPORT_SUBUSER_PERMISSIONS,
        );
        const adapted = adaptSubuser(created);

        if (req.isOwner) {
          const sessionUser = authz.getSessionUser(req);
          if (sessionUser?.id) {
            await updateSubuserInfo(serverId, sessionUser.id);
          }
        }
        await recordServerActivity(_db, req, serverId, "user.create", {
          email,
          username: adapted.attributes.username,
        });

        res.status(201).json(adapted);
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error creating subuser:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  // PATCH /api/server/:id/users/:userId - Update subuser permissions (owner only)
  router.patch(
    "/server/:id/users/:userId",
    validate(schemas.subuserIdParam, "params"),
    isAuthenticated,
    isServerOwner,
    validate(schemas.subuserUpdate),
    async (req: Request, res: Response) => {
      try {
        const serverId = req.serverIdentifier || String(req.params.id);
        const userId = String(req.params.userId);
        const { permissions } = req.body as { permissions: string[] };

        const updated = await skyport.client.subusers.update(serverId, userId, permissions);
        const adapted = adaptSubuser(updated);

        invalidateServerAccessCache(serverId);
        await recordServerActivity(_db, req, serverId, "user.update", {
          userId,
          permissions: adapted.attributes.permissions,
        });

        res.json(adapted);
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error updating subuser:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  // DELETE /api/server/:id/users/:userId - Remove subuser (owner only)
  router.delete(
    "/server/:id/users/:userId",
    validate(schemas.subuserIdParam, "params"),
    isAuthenticated,
    isServerOwner,
    async (req: Request, res: Response) => {
      try {
        const serverId = req.serverIdentifier || String(req.params.id);
        const userId = String(req.params.userId);

        let targetLocalUser: User | null = null;
        try {
          const currentSubusers = await skyport.client.subusers.listAll(serverId);
          const matchedSubuser = currentSubusers
            .map((entry) => adaptSubuser(entry))
            .find(
              (u) =>
                String(u.attributes?.id) === String(userId) ||
                String(u.attributes?.uuid) === String(userId),
            );
          if (matchedSubuser) {
            targetLocalUser = await resolveLocalUserForSubuser(matchedSubuser.attributes);
          }
        } catch {
          // Proceed with Skyport delete even if pre-lookup fails
        }

        await skyport.client.subusers.delete(serverId, userId);

        if (targetLocalUser) {
          await _db.subuserServer.deleteMany({
            where: {
              serverId: String(serverId),
              userId: targetLocalUser.id,
              source: "subuser",
            },
          });
        }
        if (req.isOwner) {
          const sessionUser = authz.getSessionUser(req);
          if (sessionUser?.id) {
            await updateSubuserInfo(serverId, sessionUser.id);
          }
        }

        invalidateServerAccessCache(serverId);
        await recordServerActivity(_db, req, serverId, "user.delete", { userId });
        res.status(204).send();
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error deleting subuser:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  app.use("/api", router);
}

export default { HeliactylModule, load, updateSubuserInfo };
