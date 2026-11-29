"use strict";

/* --------------------------------------------- */
/* backups                                       */
/* --------------------------------------------- */

const express = require("express");
const { validate, schemas } = require("../../handlers/validate");
const { isAuthenticated, requireServerPermission } = require("./core.js");
const { recordServerActivity } = require("../../handlers/activityLog");
const {
  skyport,
  adaptBackup,
  extractSkyportError,
} = require("../../handlers/skyportRuntime");

/* --------------------------------------------- */
/* Heliactyl Next Module                         */
/* --------------------------------------------- */
const HeliactylModule = {
  name: "Server -> Backups",
  version: "1.1.0",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Server backup listing, creation, streaming download, restore, and deletion via Skyport",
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

function sanitizeHeaderFilename(name) {
  return String(name || "backup")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/_+/g, "_")
    .slice(0, 120);
}

async function resolveBackupId(serverId, backupIdParam) {
  const raw = String(backupIdParam || "").trim();
  if (/^\d+$/.test(raw)) {
    return Number(raw);
  }

  const allBackups = await skyport.client.backups.listAll(serverId);
  const found = allBackups.find(
    (b) => String(b.attributes.uuid).toLowerCase() === raw.toLowerCase(),
  );
  return found ? found.attributes.id : null;
}

module.exports.HeliactylModule = HeliactylModule;
module.exports.load = async function (app, db) {
  const router = express.Router();

  // GET /api/server/:id/backups - List backups
  router.get(
    "/server/:id/backups",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    requireServerPermission("backup.read"),
    async (req, res) => {
      try {
        const serverId = req.serverIdentifier || req.params.id;
        const firstPage = await skyport.client.backups.list(serverId, {
          pagination: "cursor",
          per_page: 100,
        });
        let rawBackups = Array.isArray(firstPage?.data) ? firstPage.data : [];

        if (firstPage?.meta?.pagination?.mode === "cursor" && firstPage.meta.pagination.next_cursor) {
          rawBackups = await skyport.client.backups.listAll(serverId);
        }

        const adapted = rawBackups.map((item) => adaptBackup(item));
        const backupLimit =
          typeof firstPage?.meta?.backup_limit === "number" ? firstPage.meta.backup_limit : 0;

        res.json({
          object: "list",
          data: adapted,
          meta: {
            backup_count: adapted.length,
            backup_limit: backupLimit,
          },
        });
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error fetching backups:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Failed to fetch backups" });
      }
    },
  );

  // POST /api/server/:id/backups - Create backup
  router.post(
    "/server/:id/backups",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    requireServerPermission("backup.create"),
    validate(schemas.backupCreate),
    async (req, res) => {
      try {
        const serverId = req.serverIdentifier || req.params.id;
        const requestedName = typeof req.body?.name === "string" ? req.body.name.trim() : "";
        const backupName =
          requestedName || `Backup ${new Date().toISOString().replace("T", " ").slice(0, 19)}`;

        const created = await skyport.client.backups.create(serverId, backupName);
        const adapted = adaptBackup(created);

        await recordServerActivity(db, req, serverId, "backup.create", {
          backup: adapted.attributes.id,
          uuid: adapted.attributes.backup_uuid,
          name: adapted.attributes.name,
        });

        res.status(201).json(adapted);
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error creating backup:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Failed to create backup" });
      }
    },
  );

  // GET /api/server/:id/backups/:backupId/download/stream - Direct streaming download proxy
  router.get(
    "/server/:id/backups/:backupId/download/stream",
    validate(schemas.backupDownloadParam, "params"),
    isAuthenticated,
    requireServerPermission("backup.download"),
    async (req, res) => {
      try {
        const serverId = req.serverIdentifier || req.params.id;
        const resolvedBackupId = await resolveBackupId(serverId, req.params.backupId);
        if (!resolvedBackupId) {
          return res.status(404).json({ error: "Backup not found" });
        }

        const upstream = await skyport.client.backups.downloadStream(serverId, resolvedBackupId);
        const contentType = upstream.headers?.["content-type"] || "application/gzip";
        const contentDisposition =
          upstream.headers?.["content-disposition"] ||
          `attachment; filename="${sanitizeHeaderFilename(`backup-${serverId}-${resolvedBackupId}.tar.gz`)}"`;
        const contentLength = upstream.headers?.["content-length"];

        res.setHeader("Content-Type", contentType);
        res.setHeader("Content-Disposition", contentDisposition);
        if (contentLength) {
          res.setHeader("Content-Length", contentLength);
        }

        upstream.data.on("error", (streamErr) => {
          console.error("Backup download stream error:", streamErr.message);
          if (!res.headersSent) {
            res.status(502).json({ error: "Failed to stream backup archive" });
          } else {
            res.end();
          }
        });

        upstream.data.pipe(res);
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error streaming backup download:", extracted.message);
        if (!res.headersSent) {
          const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
          res.status(status).json({ error: extracted.message || "Failed to download backup" });
        }
      }
    },
  );

  // GET /api/server/:id/backups/:backupId/download - Return download proxy descriptor
  router.get(
    "/server/:id/backups/:backupId/download",
    validate(schemas.backupDownloadParam, "params"),
    isAuthenticated,
    requireServerPermission("backup.download"),
    async (req, res) => {
      try {
        const serverId = req.serverIdentifier || req.params.id;
        const resolvedBackupId = await resolveBackupId(serverId, req.params.backupId);
        if (!resolvedBackupId) {
          return res.status(404).json({ error: "Backup not found" });
        }

        await recordServerActivity(db, req, serverId, "backup.download", {
          backupId: resolvedBackupId,
        });

        const downloadUrl = `/api/server/${encodeURIComponent(String(serverId))}/backups/${encodeURIComponent(String(resolvedBackupId))}/download/stream`;
        res.json({
          object: "signed_url",
          attributes: {
            url: downloadUrl,
          },
        });
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error generating backup download link:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res
          .status(status)
          .json({ error: extracted.message || "Failed to generate backup download link" });
      }
    },
  );

  // POST /api/server/:id/backups/:backupId/restore - Restore backup (Skyport native)
  router.post(
    "/server/:id/backups/:backupId/restore",
    validate(schemas.backupDownloadParam, "params"),
    isAuthenticated,
    requireServerPermission("backup.restore"),
    async (req, res) => {
      try {
        const serverId = req.serverIdentifier || req.params.id;
        const resolvedBackupId = await resolveBackupId(serverId, req.params.backupId);
        if (!resolvedBackupId) {
          return res.status(404).json({ error: "Backup not found" });
        }

        const restored = await skyport.client.backups.restore(serverId, resolvedBackupId);
        const adapted = adaptBackup(restored);

        await recordServerActivity(db, req, serverId, "backup.restore", {
          backupId: resolvedBackupId,
        });

        res.status(202).json(adapted);
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error restoring backup:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Failed to restore backup" });
      }
    },
  );

  // DELETE /api/server/:id/backups/:backupId - Delete backup
  router.delete(
    "/server/:id/backups/:backupId",
    validate(schemas.backupDownloadParam, "params"),
    isAuthenticated,
    requireServerPermission("backup.delete"),
    async (req, res) => {
      try {
        const serverId = req.serverIdentifier || req.params.id;
        const resolvedBackupId = await resolveBackupId(serverId, req.params.backupId);
        if (!resolvedBackupId) {
          return res.status(404).json({ error: "Backup not found" });
        }

        await skyport.client.backups.delete(serverId, resolvedBackupId);

        await recordServerActivity(db, req, serverId, "backup.delete", {
          backupId: resolvedBackupId,
        });
        res.status(204).send();
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error deleting backup:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Failed to delete backup" });
      }
    },
  );

  app.use("/api", router);
};
