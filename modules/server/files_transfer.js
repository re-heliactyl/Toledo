"use strict";

/* --------------------------------------------- */
/* files_transfer                                */
/* --------------------------------------------- */

const express = require("express");
const multer = require("multer");
const path = require("path");
const { isAuthenticated, requireServerPermission } = require("./core.js");
const { validate, schemas } = require("../../handlers/validate");
const cache = require("../../handlers/cache");
const { recordServerActivity } = require("../../handlers/activityLog");
const {
  skyport,
  normalizeSkyportPath,
  joinSkyportPath,
  splitSkyportParentAndName,
  extractSkyportError,
} = require("../../handlers/skyportRuntime");

const MAX_UPLOAD_BYTES = 100 * 1024 * 1024; // 100 MB (Skyport Panel limit)

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_UPLOAD_BYTES,
    files: 20,
  },
});

async function invalidateFolderSizeCache(serverId) {
  await cache.delPattern(`folder_size:${serverId}:*`);
}

function buildDuplicateName(originalName, existingNames) {
  const ext = path.posix.extname(originalName);
  const stem = ext ? originalName.slice(0, -ext.length) : originalName;
  let candidate = `${stem} copy${ext}`;
  let counter = 2;
  while (existingNames.has(candidate)) {
    candidate = `${stem} copy (${counter})${ext}`;
    counter += 1;
  }
  return candidate;
}

/* --------------------------------------------- */
/* Heliactyl Next Module                         */
/* --------------------------------------------- */
const HeliactylModule = {
  name: "Server -> Files Transfer",
  version: "1.2.0",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Server multipart file uploads and copy operations via Skyport",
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

  // GET /api/server/:id/files/upload - Backward-compatible signed_url descriptor pointing to direct Toledo proxy
  router.get(
    "/server/:id/files/upload",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    requireServerPermission("file.create"),
    async (req, res) => {
      try {
        const serverId = req.serverIdentifier || req.params.id;
        const directory = normalizeSkyportPath(String(req.query.directory || req.query.path || ""));
        const query = directory ? `?directory=${encodeURIComponent(directory)}` : "";

        res.json({
          object: "signed_url",
          attributes: {
            url: `/api/server/${encodeURIComponent(String(serverId))}/files/upload${query}`,
          },
        });
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error getting upload URL:", extracted.message);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // POST /api/server/:id/files/upload - Direct multipart upload forwarded to Skyport Panel (no CORS/Wings issues)
  router.post(
    "/server/:id/files/upload",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    requireServerPermission("file.create"),
    (req, res, next) => {
      upload.fields([
        { name: "file", maxCount: 20 },
        { name: "files", maxCount: 20 },
      ])(req, res, (err) => {
        if (err) {
          const status = err.code === "LIMIT_FILE_SIZE" ? 413 : 400;
          return res.status(status).json({ error: err.message || "File upload rejected" });
        }
        next();
      });
    },
    async (req, res) => {
      try {
        const serverId = req.serverIdentifier || req.params.id;
        const dirPath = normalizeSkyportPath(
          String(req.query.directory || req.body?.path || req.body?.directory || ""),
        );

        const uploadedFiles = [
          ...((req.files && req.files.file) || []),
          ...((req.files && req.files.files) || []),
        ];

        if (uploadedFiles.length === 0) {
          return res.status(400).json({ error: "At least one file is required" });
        }

        const uploadedNames = [];
        for (const file of uploadedFiles) {
          await skyport.client.files.upload(
            serverId,
            dirPath,
            file.buffer,
            file.originalname,
            file.mimetype || "application/octet-stream",
          );
          uploadedNames.push(file.originalname);
        }

        await invalidateFolderSizeCache(serverId);
        await recordServerActivity(db, req, serverId, "files.upload", {
          path: dirPath,
          files: uploadedNames,
        });

        res.json({
          ok: true,
          uploaded: uploadedNames,
        });
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error uploading files:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  // POST /api/server/:id/files/copy - Supports both Skyport-native { paths, destination } and legacy { location }
  router.post(
    "/server/:id/files/copy",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    requireServerPermission("file.create"),
    validate(schemas.filesCopy),
    async (req, res) => {
      try {
        const serverId = req.serverIdentifier || req.params.id;
        const { location, paths, destination } = req.body;

        if (Array.isArray(paths) && paths.length > 0 && destination !== undefined) {
          await skyport.client.files.copy(serverId, paths, destination);
          await invalidateFolderSizeCache(serverId);
          await recordServerActivity(db, req, serverId, "files.copy", {
            paths,
            destination,
          });
          return res.status(204).send();
        }

        const normalizedLocation = normalizeSkyportPath(location);
        if (!normalizedLocation) {
          return res.status(400).json({ error: "A valid file path is required" });
        }

        const { parent, name } = splitSkyportParentAndName(normalizedLocation);
        const listing = await skyport.client.files.list(serverId, parent);
        const entries = Array.isArray(listing?.attributes?.entries)
          ? listing.attributes.entries
          : [];
        const existingNames = new Set(entries.map((entry) => entry.name));
        const sourceEntry = entries.find((entry) => entry.name === name);

        if (sourceEntry?.kind === "directory") {
          return res.status(400).json({
            error: "Please specify a destination directory when copying folders",
          });
        }

        const contentsEnvelope = await skyport.client.files.contents(serverId, normalizedLocation);
        const copyName = buildDuplicateName(name, existingNames);
        const targetPath = joinSkyportPath(parent, copyName);

        await skyport.client.files.writeContents(
          serverId,
          targetPath,
          contentsEnvelope?.attributes?.contents ?? "",
        );

        await invalidateFolderSizeCache(serverId);
        await recordServerActivity(db, req, serverId, "files.copy", {
          location: normalizedLocation,
          target: targetPath,
        });
        res.status(204).send();
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error copying files:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  app.use("/api", router);
};
