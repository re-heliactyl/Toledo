/* --------------------------------------------- */
/* files_read                                    */
/* --------------------------------------------- */

import express from "express";
import type { Application, Request, Response } from "express";
import type { PrismaClient } from "../../generated/sqlite-client/index.js";
import path from "path";
import { validate, schemas } from "../../handlers/validate.ts";
import { isAuthenticated, requireServerPermission } from "./core.ts";
import {
  skyport,
  normalizeSkyportPath,
  extractSkyportError,
} from "../../handlers/skyportRuntime.ts";

/* --------------------------------------------- */
/* Heliactyl Next Module                         */
/* --------------------------------------------- */
export const HeliactylModule = {
  name: "Server -> Files Read",
  version: "1.1.0",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Server file read and download proxy endpoints via Skyport",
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

function sanitizeDownloadFilename(filePath: string): string {
  const base = path.posix.basename(filePath || "download");
  return base.replace(/["\\\r\n]/g, "_") || "download";
}

function buildExternalUrl(req: Request, relativePath: string): string {
  const host = req.get("host");
  if (host) {
    return `${req.protocol}://${host}${relativePath}`;
  }
  return relativePath;
}

export async function load(app: Application, _db?: PrismaClient): Promise<void> {
  const router = express.Router();

  // GET /api/server/:id/files/contents
  router.get(
    "/server/:id/files/contents",
    validate(schemas.serverIdParam, "params"),
    validate(schemas.filePathQuery, "query"),
    isAuthenticated,
    requireServerPermission("file.read"),
    async (req: Request, res: Response) => {
      try {
        const serverId = req.serverIdentifier || String(req.params.id);
        const rawFile = String(req.query.file || req.query.path || "").trim();
        if (!rawFile) {
          return res.status(400).json({ error: "File parameter is required" });
        }

        const normalizedFile = normalizeSkyportPath(rawFile);
        if (!normalizedFile) {
          return res.status(400).json({ error: "Invalid file path" });
        }

        const envelope = await skyport.client.files.contents(serverId, normalizedFile);
        const contents = envelope?.attributes?.contents ?? "";

        res.type("text/plain; charset=utf-8").send(contents);
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error getting file contents:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  // GET /api/server/:id/files/download/raw - Authenticated download stream proxy
  router.get(
    "/server/:id/files/download/raw",
    validate(schemas.serverIdParam, "params"),
    validate(schemas.filePathQuery, "query"),
    isAuthenticated,
    requireServerPermission("file.read"),
    async (req: Request, res: Response) => {
      try {
        const serverId = req.serverIdentifier || String(req.params.id);
        const rawFile = String(req.query.file || req.query.path || "").trim();
        if (!rawFile) {
          return res.status(400).json({ error: "File parameter is required" });
        }

        const normalizedFile = normalizeSkyportPath(rawFile);
        if (!normalizedFile) {
          return res.status(400).json({ error: "Invalid file path" });
        }

        const envelope = await skyport.client.files.contents(serverId, normalizedFile);
        const contents = envelope?.attributes?.contents ?? "";
        const text = String(contents);
        if (text.includes("\uFFFD")) {
          return res.status(415).json({
            error: "Binary files cannot be downloaded safely via this endpoint; please use SFTP",
          });
        }
        const filename = sanitizeDownloadFilename(normalizedFile);

        res.attachment(filename);
        res.setHeader("Content-Type", "application/octet-stream");
        res.send(Buffer.from(text, "utf8"));
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error downloading file:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  // GET /api/server/:id/files/download - Backward-compatible signed_url descriptor pointing to proxy
  router.get(
    "/server/:id/files/download",
    validate(schemas.serverIdParam, "params"),
    validate(schemas.filePathQuery, "query"),
    isAuthenticated,
    requireServerPermission("file.read"),
    async (req: Request, res: Response) => {
      try {
        const serverId = req.serverIdentifier || String(req.params.id);
        const rawFile = String(req.query.file || req.query.path || "").trim();
        if (!rawFile) {
          return res.status(400).json({ error: "File parameter is required" });
        }

        const normalizedFile = normalizeSkyportPath(rawFile);
        if (!normalizedFile) {
          return res.status(400).json({ error: "Invalid file path" });
        }

        const relativeUrl = `/api/server/${encodeURIComponent(String(serverId))}/files/download/raw?file=${encodeURIComponent(normalizedFile)}`;
        res.json({
          object: "signed_url",
          attributes: {
            url: buildExternalUrl(req, relativeUrl),
          },
        });
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error getting download link:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  app.use("/api", router);
}

export default { HeliactylModule, load };
