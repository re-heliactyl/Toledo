"use strict";

/* --------------------------------------------- */
/* users                                         */
/* --------------------------------------------- */

const express = require("express");
const {
  isAuthenticated,
  isServerOwner,
  requireServerPermission,
  invalidateServerAccessCache,
} = require("./core.js");
const { validate, schemas } = require("../../handlers/validate");
const createAuthz = require("../../handlers/authz");
const { recordServerActivity } = require("../../handlers/activityLog");
const {
  skyport,
  adaptSubuser,
  SKYPORT_SUBUSER_PERMISSIONS,
  extractSkyportError,
} = require("../../handlers/skyportRuntime");

let db;

/* --------------------------------------------- */
/* Heliactyl Next Module                         */
/* --------------------------------------------- */
const HeliactylModule = {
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

module.exports.HeliactylModule = HeliactylModule;

async function getServerName(serverId) {
  try {
    const response = await skyport.client.servers.get(serverId, "");
    return response?.attributes?.name || "Unknown Server";
  } catch {
    return "Unknown Server";
  }
}

async function resolveLocalUserForSubuser(attrs) {
  let user = null;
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

async function updateSubuserInfo(serverId, serverOwnerId, preloadedRawSubusers = null) {
  try {
    const rawSubusers = Array.isArray(preloadedRawSubusers)
      ? preloadedRawSubusers
      : await skyport.client.subusers.listAll(serverId);
    const subusers = rawSubusers.map((entry) => adaptSubuser(entry));
    const serverName = await getServerName(serverId);
    const activeUserIds = [];

    for (const subuser of subusers) {
      const attrs = subuser.attributes;
      const user = await resolveLocalUserForSubuser(attrs);

      if (user) {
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

module.exports.updateSubuserInfo = updateSubuserInfo;
module.exports.load = async function (app, _db) {
  db = _db;
  const router = express.Router();
  const authz = createAuthz(_db);

  // GET /api/server/:id/users - List subusers
  router.get(
    "/server/:id/users",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    requireServerPermission("user.read"),
    async (req, res) => {
      try {
        const serverId = req.serverIdentifier || req.params.id;
        const rawSubusers = await skyport.client.subusers.listAll(serverId);
        const adapted = rawSubusers.map((entry) => adaptSubuser(entry));

        if (req.isOwner) {
          await updateSubuserInfo(serverId, authz.getSessionUser(req).id, rawSubusers);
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
    async (req, res) => {
      try {
        const serverId = req.serverIdentifier || req.params.id;
        const { email, permissions } = req.body;

        const panelUser = await skyport.application.users.findByEmail(email);
        if (!panelUser) {
          return res.status(400).json({
            error: "No Skyport account exists with this email. The user must register first.",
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
          await updateSubuserInfo(serverId, authz.getSessionUser(req).id);
        }
        await recordServerActivity(db, req, serverId, "user.create", {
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
    async (req, res) => {
      try {
        const serverId = req.serverIdentifier || req.params.id;
        const { userId } = req.params;
        const { permissions } = req.body;

        const updated = await skyport.client.subusers.update(serverId, userId, permissions);
        const adapted = adaptSubuser(updated);

        invalidateServerAccessCache(serverId);
        await recordServerActivity(db, req, serverId, "user.update", {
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
    async (req, res) => {
      try {
        const serverId = req.serverIdentifier || req.params.id;
        const { userId } = req.params;

        let targetLocalUser = null;
        try {
          const currentSubusers = await skyport.client.subusers.listAll(serverId);
          const matchedSubuser = currentSubusers
            .map((entry) => adaptSubuser(entry))
            .find((u) => String(u.attributes?.id) === String(userId) || String(u.attributes?.uuid) === String(userId));
          if (matchedSubuser) {
            targetLocalUser = await resolveLocalUserForSubuser(matchedSubuser.attributes);
          }
        } catch {
          // Proceed with Skyport delete even if pre-lookup fails
        }

        await skyport.client.subusers.delete(serverId, userId);

        if (targetLocalUser) {
          await db.subuserServer.deleteMany({
            where: {
              serverId: String(serverId),
              userId: targetLocalUser.id,
              source: "subuser",
            },
          });
        }
        if (req.isOwner) {
          await updateSubuserInfo(serverId, authz.getSessionUser(req).id);
        }

        invalidateServerAccessCache(serverId);
        await recordServerActivity(db, req, serverId, "user.delete", { userId });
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
};
