/* --------------------------------------------- */
/* backups                                       */
/* --------------------------------------------- */

import express from "express";
import type { Application, Request, Response } from "express";
import type { PrismaClient } from "../../generated/sqlite-client/index.js";
import { validate, schemas } from "../../handlers/validate.ts";
import { isAuthenticated, requireServerPermission } from "./core.ts";
import { recordServerActivity } from "../../handlers/activityLog.ts";
import { isServerSuspended } from "../../handlers/suspensions.ts";
import {
  skyport,
  adaptBackup,
  extractSkyportError,
} from "../../handlers/skyportRuntime.ts";

function buildExternalUrl(req: Request, relativePath: string): string {
  const host = req.get("host");
  if (host) {
    return `${req.protocol}://${host}${relativePath}`;
  }
  return relativePath;
}

/* --------------------------------------------- */
/* Heliactyl Next Module                         */
/* --------------------------------------------- */
export const HeliactylModule = {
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

function sanitizeHeaderFilename(name: string): string {
  return String(name || "backup")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/_+/g, "_")
    .slice(0, 120);
}

async function resolveBackupId(serverId: string, backupIdParam: unknown): Promise<number | null> {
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

export async function load(app: Application, db: PrismaClient): Promise<void> {
  const router = express.Router();

  // GET /api/server/:id/backups - List backups
  router.get(
    "/server/:id/backups",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    requireServerPermission("backup.read"),
    async (req: Request, res: Response) => {
      try {
        const serverId = req.serverIdentifier || String(req.params.id);
        const firstPage = await skyport.client.backups.list(serverId, {
          pagination: "cursor",
          per_page: 100,
        });
        let rawBackups = Array.isArray(firstPage?.data) ? firstPage.data : [];

        if (firstPage?.meta?.pagination?.mode === "cursor" && firstPage.meta.pagination.next_cursor) {
          rawBackups = await skyport.client.backups.listAll(serverId);
        }

        const adapted = rawBackups.map((item) => adaptBackup(item));
        const meta = firstPage?.meta as { backup_limit?: number } | undefined;
        const backupLimit = typeof meta?.backup_limit === "number" ? meta.backup_limit : 0;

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
        const body = req.body as { name?: unknown } | undefined;
        const requestedName = typeof body?.name === "string" ? body.name.trim() : "";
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
    async (req: Request, res: Response) => {
      try {
        const serverId = req.serverIdentifier || String(req.params.id);
        const resolvedBackupId = await resolveBackupId(serverId, req.params.backupId);
        if (!resolvedBackupId) {
          return res.status(404).json({ error: "Backup not found" });
        }

        const upstream = await skyport.client.backups.downloadStream(serverId, resolvedBackupId);
        const headers = upstream.headers as Record<string, string | undefined> | undefined;
        const contentType = headers?.["content-type"] || "application/gzip";
        const fallbackFilename = sanitizeHeaderFilename(`backup-${serverId}-${resolvedBackupId}.tar.gz`);
        const rawDisposition = String(headers?.["content-disposition"] || "");
        const filenameMatch = rawDisposition.match(/filename\*?=(?:UTF-8''|")?([^";\r\n"]+)/i);
        const safeFilename = filenameMatch ? sanitizeHeaderFilename(filenameMatch[1]) : fallbackFilename;
        const contentDisposition = `attachment; filename="${safeFilename || fallbackFilename}"`;
        const contentLength = headers?.["content-length"];

        res.setHeader("Content-Type", contentType);
        res.setHeader("Content-Disposition", contentDisposition);
        if (contentLength) {
          res.setHeader("Content-Length", contentLength);
        }

        const destroyUpstream = (): void => {
          if (upstream.data && !upstream.data.destroyed) {
            upstream.data.destroy();
          }
        };

        res.on("close", destroyUpstream);

        upstream.data.on("error", (streamErr: Error) => {
          console.error("Backup download stream error:", streamErr.message);
          destroyUpstream();
          if (!res.headersSent) {
            res.status(502).json({ error: "Failed to stream backup archive" });
          } else {
            res.destroy(streamErr);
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
    async (req: Request, res: Response) => {
      try {
        const serverId = req.serverIdentifier || String(req.params.id);
        const resolvedBackupId = await resolveBackupId(serverId, req.params.backupId);
        if (!resolvedBackupId) {
          return res.status(404).json({ error: "Backup not found" });
        }

        await recordServerActivity(db, req, serverId, "backup.download", {
          backupId: resolvedBackupId,
        });

        const relativeUrl = `/api/server/${encodeURIComponent(String(serverId))}/backups/${encodeURIComponent(String(resolvedBackupId))}/download/stream`;
        res.json({
          object: "signed_url",
          attributes: {
            url: buildExternalUrl(req, relativeUrl),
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
}

export default { HeliactylModule, load };
