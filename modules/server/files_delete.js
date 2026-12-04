"use strict";

/* --------------------------------------------- */
/* files_delete                                  */
/* --------------------------------------------- */

const express = require("express");
const { isAuthenticated, requireServerPermission } = require("./core.js");
const { validate, schemas } = require("../../handlers/validate");
const cache = require("../../handlers/cache");
const { recordServerActivity } = require("../../handlers/activityLog");
const { isServerSuspended } = require("../../handlers/suspensions");
const {
  skyport,
  joinSkyportPath,
  normalizeSkyportPath,
  extractSkyportError,
} = require("../../handlers/skyportRuntime");

async function invalidateFolderSizeCache(serverId) {
  await cache.delPattern(`folder_size:${serverId}:*`);
}

/* --------------------------------------------- */
/* Heliactyl Next Module                         */
/* --------------------------------------------- */
const HeliactylModule = {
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

module.exports.HeliactylModule = HeliactylModule;
module.exports.load = async function (app, db) {
  const router = express.Router();

  // POST /api/server/:id/files/delete
  router.post(
    "/server/:id/files/delete",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    requireServerPermission("file.delete"),
    validate(schemas.fileDelete),
    async (req, res) => {
      try {
        const serverId = req.serverIdentifier || req.params.id;
        if (await isServerSuspended(db, [serverId, req.serverNumericId ?? req.matchedServer?.attributes?.id])) {
          return res.status(403).json({ error: "Server is suspended" });
        }
        const { root, files } = req.body;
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
    async (req, res) => {
      try {
        const serverId = req.serverIdentifier || req.params.id;
        if (await isServerSuspended(db, [serverId, req.serverNumericId ?? req.matchedServer?.attributes?.id])) {
          return res.status(403).json({ error: "Server is suspended" });
        }
        const { root, files, name } = req.body;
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
    async (req, res) => {
      try {
        const serverId = req.serverIdentifier || req.params.id;
        if (await isServerSuspended(db, [serverId, req.serverNumericId ?? req.matchedServer?.attributes?.id])) {
          return res.status(403).json({ error: "Server is suspended" });
        }
        const { root, file } = req.body;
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
};
