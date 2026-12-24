/* --------------------------------------------- */
/* files_write                                   */
/* --------------------------------------------- */

import express from "express";
import type { Application, Request, Response } from "express";
import type { PrismaClient } from "../../generated/sqlite-client/index.js";
import { hasServerPermission, isAuthenticated, requireServerPermission } from "./core.ts";
import { validate, schemas } from "../../handlers/validate.ts";
import { findExistingFileName } from "../../handlers/fileOverwriteGuard.ts";
import cache from "../../handlers/cache.ts";
import { recordServerActivity } from "../../handlers/activityLog.ts";
import { isServerSuspended } from "../../handlers/suspensions.ts";
import {
  skyport,
  normalizeSkyportPath,
  joinSkyportPath,
  splitSkyportParentAndName,
  extractSkyportError,
} from "../../handlers/skyportRuntime.ts";

async function invalidateFolderSizeCache(serverId: string): Promise<void> {
  await cache.delPattern(`folder_size:${serverId}:*`);
}

/* --------------------------------------------- */
/* Heliactyl Next Module                         */
/* --------------------------------------------- */
export const HeliactylModule = {
  name: "Server -> Files Write",
  version: "1.1.0",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Server file write, create, rename, move, and permissions endpoints via Skyport",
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

  // POST /api/server/:id/files/write
  router.post(
    "/server/:id/files/write",
    validate(schemas.serverIdParam, "params"),
    validate(schemas.filePathQuery, "query"),
    isAuthenticated,
    requireServerPermission(["file.create", "file.update"]),
    express.text({ limit: "50mb", type: "*/*" }),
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
        const rawFile = String(req.query.file || req.query.path || "").trim();
        if (!rawFile) {
          return res.status(400).json({ error: "File parameter is required" });
        }

        const normalizedFile = normalizeSkyportPath(rawFile);
        if (!normalizedFile) {
          return res.status(400).json({ error: "Invalid file path" });
        }

        const rawReq = req as Request & { rawBody?: Buffer };
        let content: unknown = req.body;
        if (typeof content !== "string" && Buffer.isBuffer(rawReq.rawBody)) {
          content = rawReq.rawBody.toString("utf8");
        } else if (content === undefined || content === null) {
          content = "";
        } else if (typeof content !== "string") {
          content =
            typeof content === "object" ? JSON.stringify(content, null, 2) : String(content);
        }

        if (!hasServerPermission(req, "file.update")) {
          const { parent, name } = splitSkyportParentAndName(normalizedFile);
          if (await findExistingFileName(serverId, parent, [name])) {
            return res.status(403).json({
              error: "You do not have permission to modify an existing file",
              required: ["file.update"],
            });
          }
        }

        await skyport.client.files.writeContents(serverId, normalizedFile, String(content));

        await invalidateFolderSizeCache(serverId);
        await recordServerActivity(db, req, serverId, "files.write", {
          file: normalizedFile,
        });
        res.status(204).send();
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error writing file:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  // POST /api/server/:id/files/create-file
  router.post(
    "/server/:id/files/create-file",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    requireServerPermission("file.create"),
    validate(schemas.fileCreateFile),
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
        const body = req.body as { path?: string; root?: string; name: string };
        const dirPath = normalizeSkyportPath(body.path ?? body.root ?? "");
        const { name } = body;

        await skyport.client.files.createFile(serverId, dirPath, name);

        await invalidateFolderSizeCache(serverId);
        await recordServerActivity(db, req, serverId, "files.create-file", {
          path: dirPath,
          name,
        });
        res.status(204).send();
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error creating file:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  // POST /api/server/:id/files/create-folder
  router.post(
    "/server/:id/files/create-folder",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    requireServerPermission("file.create"),
    validate(schemas.fileCreateFolder),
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
        const { root, path: rawPath, name } = req.body as {
          root?: string;
          path?: string;
          name: string;
        };
        const dirPath = normalizeSkyportPath(rawPath ?? root ?? "");

        await skyport.client.files.createFolder(serverId, dirPath, name);

        await invalidateFolderSizeCache(serverId);
        await recordServerActivity(db, req, serverId, "files.create", {
          root: dirPath,
          name,
        });
        res.status(204).send();
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error creating folder:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  // PUT /api/server/:id/files/rename
  router.put(
    "/server/:id/files/rename",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    requireServerPermission("file.update"),
    validate(schemas.fileRename),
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
        const { root, files } = req.body as {
          root: string;
          files: Array<{ from: string; to: string }>;
        };

        for (const item of files) {
          const fromPath = joinSkyportPath(root, item.from);
          const toPath = joinSkyportPath(root, item.to);
          const fromParts = splitSkyportParentAndName(fromPath);
          const toParts = splitSkyportParentAndName(toPath);

          if (fromParts.parent === toParts.parent) {
            await skyport.client.files.rename(serverId, fromPath, toParts.name);
          } else {
            await skyport.client.files.move(serverId, [fromPath], toParts.parent || ".");
            if (fromParts.name !== toParts.name) {
              const movedPath = joinSkyportPath(toParts.parent, fromParts.name);
              await skyport.client.files.rename(serverId, movedPath, toParts.name);
            }
          }
        }

        await invalidateFolderSizeCache(serverId);
        await recordServerActivity(db, req, serverId, "files.rename", {
          root,
          files,
        });
        res.status(204).send();
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error renaming file/folder:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  // POST /api/server/:id/files/move
  router.post(
    "/server/:id/files/move",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    requireServerPermission("file.update"),
    validate(schemas.fileMove),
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
        const { paths, destination } = req.body as { paths: string[]; destination: string };

        await skyport.client.files.move(serverId, paths, destination);
        await invalidateFolderSizeCache(serverId);
        await recordServerActivity(db, req, serverId, "files.move", {
          paths,
          destination,
        });
        res.status(204).send();
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error moving files:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  // PATCH /api/server/:id/files/permissions
  router.patch(
    "/server/:id/files/permissions",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    requireServerPermission("file.update"),
    validate(schemas.filePermissions),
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
        const { paths, permissions } = req.body as { paths: string[]; permissions: string };

        await skyport.client.files.permissions(serverId, paths, permissions);
        await recordServerActivity(db, req, serverId, "files.permissions", {
          paths,
          permissions,
        });
        res.status(204).send();
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error updating file permissions:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  app.use("/api", router);
}

export default { HeliactylModule, load };
