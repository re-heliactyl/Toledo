/* --------------------------------------------- */
/* files_delete                                  */
/* --------------------------------------------- */

import express from "express";
import type { Application, Request, Response } from "express";
import type { PrismaClient } from "../../generated/sqlite-client/index.js";
import { isAuthenticated, requireServerPermission } from "./core.ts";
import { validate, schemas } from "../../handlers/validate.ts";
import cache from "../../handlers/cache.ts";
import { recordServerActivity } from "../../handlers/activityLog.ts";
import { isServerSuspended } from "../../handlers/suspensions.ts";
import {
  skyport,
  joinSkyportPath,
  normalizeSkyportPath,
  extractSkyportError,
} from "../../handlers/skyportRuntime.ts";

async function invalidateFolderSizeCache(serverId: string): Promise<void> {
  await cache.delPattern(`folder_size:${serverId}:*`);
}

/* --------------------------------------------- */
/* Heliactyl Next Module                         */
/* --------------------------------------------- */
export const HeliactylModule = {
  name: "Server -> Files Delete",
  version: "1.1.0",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Server file deletion, compression, and extraction via Skyport",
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

  // POST /api/server/:id/files/delete
  router.post(
    "/server/:id/files/delete",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    requireServerPermission("file.delete"),
    validate(schemas.fileDelete),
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
        const { root, files } = req.body as { root: string; files: string[] };
        const paths = files.map((file) => joinSkyportPath(root, file)).filter(Boolean);

        if (paths.length === 0) {
          return res.status(400).json({ error: "No valid file paths provided" });
        }

        await skyport.client.files.delete(serverId, paths);

        await invalidateFolderSizeCache(serverId);
        await recordServerActivity(db, req, serverId, "files.delete", {
          root,
          files,
        });
        res.status(204).send();
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error deleting files:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  // POST /api/server/:id/files/compress
  router.post(
    "/server/:id/files/compress",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    requireServerPermission(["file.archive", "file.create"]),
    validate(schemas.fileCompress),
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
        const { root, files, name } = req.body as {
          root: string;
          files: string[];
          name?: string;
        };
        const paths = files.map((file) => joinSkyportPath(root, file)).filter(Boolean);

        if (paths.length === 0) {
          return res.status(400).json({ error: "No valid file paths provided" });
        }

        const archiveName =
          typeof name === "string" && name.trim().length > 0
            ? name.trim()
            : `archive-${Date.now()}.zip`;
        const destDir = normalizeSkyportPath(root);

        const result = await skyport.client.files.archive(serverId, paths, destDir, archiveName);

        await invalidateFolderSizeCache(serverId);
        await recordServerActivity(db, req, serverId, "files.compress", {
          root,
          files,
          archiveName,
        });

        res.status(200).json({
          object: "file_object",
          attributes: {
            name: archiveName,
            path: joinSkyportPath(destDir, archiveName),
            kind: "file",
            is_file: true,
            mimetype: "application/zip",
          },
          result: result?.attributes || { ok: true },
        });
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error compressing files:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  // POST /api/server/:id/files/decompress
  router.post(
    "/server/:id/files/decompress",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    requireServerPermission(["file.archive", "file.create"]),
    validate(schemas.fileDecompress),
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
        const { root, file } = req.body as { root: string; file: string };
        const archivePath = joinSkyportPath(root, file);
        const destDir = normalizeSkyportPath(root);

        await skyport.client.files.extract(serverId, archivePath, destDir);

        await invalidateFolderSizeCache(serverId);
        await recordServerActivity(db, req, serverId, "files.decompress", {
          root,
          file,
        });
        res.status(204).send();
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error decompressing file:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  app.use("/api", router);
}

export default { HeliactylModule, load };
