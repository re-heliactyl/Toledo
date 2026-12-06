/* --------------------------------------------- */
/* files_transfer                                */
/* --------------------------------------------- */

import express from "express";
import type { Application, NextFunction, Request, Response } from "express";
import type { PrismaClient } from "../../generated/sqlite-client/index.js";
import fs from "fs";
import os from "os";
import multer from "multer";
import path from "path";
import { isAuthenticated, requireServerPermission } from "./core.ts";
import { validate, schemas } from "../../handlers/validate.ts";
import cache from "../../handlers/cache.ts";
import { recordServerActivity } from "../../handlers/activityLog.ts";
import { isServerSuspended } from "../../handlers/suspensions.ts";
import {
  skyport,
  adaptClientServer,
  normalizeSkyportPath,
  joinSkyportPath,
  splitSkyportParentAndName,
  extractSkyportError,
} from "../../handlers/skyportRuntime.ts";
import loadConfig, { type ToledoSettings } from "../../handlers/config.ts";
import createAuthz from "../../handlers/authz.ts";
import { getSftpIpMode } from "../../handlers/sftp.ts";
import {
  DEFAULT_SFTP_PASSWORD_LENGTH,
  buildSftpUsername,
  ensureSftpPassword,
  requireDesktopSftp,
} from "../../handlers/sftpCredentials.ts";

interface FilesTransferSettings extends ToledoSettings {
  desktop_app?: {
    enabled?: boolean;
  };
  api?: {
    client?: {
      passwordgenerator?: {
        length?: number;
      };
    };
  };
}

const settings = loadConfig("./config.toml") as FilesTransferSettings;

const MAX_UPLOAD_BYTES = 100 * 1024 * 1024; // 100 MB (Skyport Panel limit)

function buildExternalUrl(req: Request, relativePath: string): string {
  const host = req.get("host");
  if (host) {
    return `${req.protocol}://${host}${relativePath}`;
  }
  return relativePath;
}

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, os.tmpdir()),
    filename: (_req, file, cb) => {
      const safeBase = path.posix
        .basename(String(file.originalname || "upload"))
        .replace(/[^a-zA-Z0-9._-]/g, "_");
      cb(
        null,
        `toledo-up-${Date.now()}-${Math.random().toString(36).slice(2, 10)}-${safeBase}`,
      );
    },
  }),
  limits: {
    fileSize: MAX_UPLOAD_BYTES,
    files: 20,
  },
});

async function invalidateFolderSizeCache(serverId: string): Promise<void> {
  await cache.delPattern(`folder_size:${serverId}:*`);
}

function buildDuplicateName(originalName: string, existingNames: Set<string>): string {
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
export const HeliactylModule = {
  name: "Server -> Files Transfer",
  version: "1.3.0",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Server multipart file uploads, copy operations and desktop SFTP credentials via Skyport",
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
  const authz = createAuthz(db);

  // POST /api/server/:id/sftp/credentials - SFTP login for the Overnode Desktop app (only while [desktop_app] is enabled)
  router.post(
    "/server/:id/sftp/credentials",
    validate(schemas.serverIdParam, "params"),
    validate(schemas.emptyPayload),
    requireDesktopSftp(settings),
    isAuthenticated,
    requireServerPermission("file.sftp"),
    async (req: Request, res: Response) => {
      res.setHeader("Cache-Control", "no-store");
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

        const panelUser = authz.getPanelUser(req);
        const sessionUser = authz.getSessionUser(req);
        if (!panelUser?.id || !sessionUser?.id) {
          return res.status(401).json({ error: "Unauthorized" });
        }

        const [serverEnvelope, settingsEnvelope, sftpMode] = await Promise.all([
          skyport.client.servers.get(serverId, "node,allocation,allocations"),
          skyport.client.settings.get(serverId).catch(() => null),
          getSftpIpMode(db),
        ]);
        const adapted = adaptClientServer(serverEnvelope, {
          settings: settingsEnvelope?.attributes || null,
          sftpMode,
        });

        const sftp = adapted.attributes.sftp_details;
        const username = buildSftpUsername(panelUser.email, adapted.attributes.identifier);
        if (!sftp.host || !username) {
          return res.status(409).json({ error: "SFTP is not available for this server" });
        }

        const password = await ensureSftpPassword(
          db,
          panelUser,
          sessionUser.id,
          settings.api?.client?.passwordgenerator?.length || DEFAULT_SFTP_PASSWORD_LENGTH,
        );

        await recordServerActivity(db, req, serverId, "sftp.credentials", { client: "desktop" });
        res.json({
          object: "sftp_credentials",
          attributes: {
            host: sftp.host,
            port: sftp.port,
            username,
            password,
          },
        });
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error issuing SFTP credentials:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  // GET /api/server/:id/files/upload - Backward-compatible signed_url descriptor pointing to direct Toledo proxy
  router.get(
    "/server/:id/files/upload",
    validate(schemas.serverIdParam, "params"),
    validate(schemas.directoryQuery, "query"),
    isAuthenticated,
    requireServerPermission("file.create"),
    async (req: Request, res: Response) => {
      try {
        const serverId = req.serverIdentifier || String(req.params.id);
        const directory = normalizeSkyportPath(String(req.query.directory || req.query.path || ""));
        const query = directory ? `?directory=${encodeURIComponent(directory)}` : "";
        const relativeUrl = `/api/server/${encodeURIComponent(String(serverId))}/files/upload${query}`;

        res.json({
          object: "signed_url",
          attributes: {
            url: buildExternalUrl(req, relativeUrl),
          },
        });
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error getting upload URL:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  // POST /api/server/:id/files/upload - Direct multipart upload forwarded to Skyport Panel (no CORS/Wings issues)
  router.post(
    "/server/:id/files/upload",
    validate(schemas.serverIdParam, "params"),
    validate(schemas.directoryQuery, "query"),
    isAuthenticated,
    requireServerPermission("file.create"),
    async (req: Request, res: Response, next: NextFunction) => {
      const serverId = req.serverIdentifier || String(req.params.id);
      if (
        await isServerSuspended(db, [
          serverId,
          req.serverNumericId ?? req.matchedServer?.attributes?.id,
        ])
      ) {
        return res.status(403).json({ error: "Server is suspended" });
      }
      upload.fields([
        { name: "file", maxCount: 20 },
        { name: "files", maxCount: 20 },
      ])(req, res, (err: unknown) => {
        if (err) {
          const errObj = err as { code?: string; message?: string };
          const status = errObj.code === "LIMIT_FILE_SIZE" ? 413 : 400;
          return res.status(status).json({ error: errObj.message || "File upload rejected" });
        }
        next();
      });
    },
    async (req: Request, res: Response) => {
      const filesMap =
        req.files && !Array.isArray(req.files)
          ? (req.files as Record<string, Express.Multer.File[]>)
          : {};
      const uploadedFiles: Express.Multer.File[] = [
        ...(filesMap.file || []),
        ...(filesMap.files || []),
      ];

      try {
        const serverId = req.serverIdentifier || String(req.params.id);
        const body = req.body as { path?: unknown; directory?: unknown } | undefined;
        const dirPath = normalizeSkyportPath(
          String(req.query.directory || body?.path || body?.directory || ""),
        );

        if (uploadedFiles.length === 0) {
          return res.status(400).json({ error: "At least one file is required" });
        }

        const uploadedNames: string[] = [];
        for (const file of uploadedFiles) {
          const safeName = path.posix
            .basename(String(file.originalname || "file"))
            .replace(/\0/g, "");
          if (!safeName || safeName === "." || safeName === "..") {
            return res.status(400).json({ error: "Invalid uploaded filename" });
          }
          const stream = fs.createReadStream(file.path);
          try {
            await skyport.client.files.upload(
              serverId,
              dirPath,
              stream,
              safeName,
              file.mimetype || "application/octet-stream",
            );
          } finally {
            stream.destroy();
          }
          uploadedNames.push(safeName);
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
      } finally {
        await Promise.all(
          uploadedFiles.map((f) =>
            f?.path ? fs.promises.unlink(f.path).catch(() => {}) : Promise.resolve(),
          ),
        );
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
        const { location, paths, destination } = req.body as {
          location?: string;
          paths?: string[];
          destination?: string;
        };

        if (Array.isArray(paths) && paths.length > 0 && destination !== undefined) {
          await skyport.client.files.copy(serverId, paths, destination);
          await invalidateFolderSizeCache(serverId);
          await recordServerActivity(db, req, serverId, "files.copy", {
            paths,
            destination,
          });
          return res.status(204).send();
        }

        const normalizedLocation = normalizeSkyportPath(location || "");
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
        const rawText = contentsEnvelope?.attributes?.contents ?? "";
        if (typeof rawText !== "string" || rawText.includes("\uFFFD")) {
          return res.status(415).json({
            error:
              "Binary files cannot be duplicated in-place safely; please specify a destination directory",
          });
        }
        const copyName = buildDuplicateName(name, existingNames);
        const targetPath = joinSkyportPath(parent, copyName);

        await skyport.client.files.writeContents(serverId, targetPath, rawText);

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
}

export default { HeliactylModule, load };
