/* --------------------------------------------- */
/* files_read                                    */
/* --------------------------------------------- */

import express from "express";
import type { Application, Request, Response } from "express";
import type { PrismaClient } from "../../generated/sqlite-client/index.js";
import path from "path";
import SftpClient from "ssh2-sftp-client";
import { validate, schemas } from "../../handlers/validate.ts";
import { isAuthenticated, requireServerPermission } from "./core.ts";
import createAuthz from "../../handlers/authz.ts";
import { resolveServerSftpCredentials } from "../../handlers/sftpCredentials.ts";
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

function isUnsupportedEndpointStatus(status: number): boolean {
  return status === 404 || status === 405 || status === 501;
}

function pipeUpstreamFileStream(
  res: Response,
  upstream: Awaited<ReturnType<typeof skyport.client.files.downloadStream>>,
  filename: string,
): void {
  const headers = upstream.headers as Record<string, string | undefined> | undefined;
  const contentType = headers?.["content-type"] || "application/octet-stream";
  const contentLength = headers?.["content-length"];

  res.setHeader("Content-Type", contentType);
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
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
    console.error("File download stream error:", streamErr.message);
    destroyUpstream();
    if (!res.headersSent) {
      res.status(502).json({ error: "Failed to stream file" });
    } else {
      res.destroy(streamErr);
    }
  });

  upstream.data.pipe(res);
}

async function tryStreamViaSftp(
  req: Request,
  res: Response,
  db: PrismaClient | undefined,
  serverId: string,
  normalizedFile: string,
  filename: string,
): Promise<boolean> {
  if (!db) {
    return false;
  }

  const authz = createAuthz(db);
  const panelUser = authz.getPanelUser(req);
  const sessionUser = authz.getSessionUser(req);
  let resolved: Awaited<ReturnType<typeof resolveServerSftpCredentials>>;
  try {
    resolved = await resolveServerSftpCredentials(db, panelUser, sessionUser?.id, serverId);
  } catch (error) {
    console.error("Failed to resolve SFTP credentials for download fallback:", error);
    return false;
  }
  if (!resolved.ok) {
    return false;
  }

  const sftp = new SftpClient();
  const remotePath = `/${normalizedFile.replace(/^\/+/, "")}`;
  let closed = false;
  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    void sftp.end().catch(() => {});
  };

  try {
    await sftp.connect({
      host: resolved.credentials.host,
      port: resolved.credentials.port,
      username: resolved.credentials.username,
      password: resolved.credentials.password,
      readyTimeout: 15_000,
    });

    const stat = await sftp.stat(remotePath);
    if (typeof stat.size === "number" && Number.isFinite(stat.size)) {
      res.setHeader("Content-Length", String(stat.size));
    }
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);

    const stream = sftp.createReadStream(remotePath);
    res.on("close", () => {
      if (!stream.destroyed) {
        stream.destroy();
      }
      cleanup();
    });
    stream.on("end", cleanup);
    stream.on("error", (streamErr: Error) => {
      console.error("SFTP download stream error:", streamErr.message);
      cleanup();
      if (!res.headersSent) {
        res.status(502).json({ error: "Failed to stream file via SFTP" });
      } else {
        res.destroy(streamErr);
      }
    });

    stream.pipe(res);
    return true;
  } catch (error) {
    console.error("SFTP fallback failed:", error instanceof Error ? error.message : String(error));
    cleanup();
    return false;
  }
}

export async function load(app: Application, db?: PrismaClient): Promise<void> {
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

        const filename = sanitizeDownloadFilename(normalizedFile);

        try {
          const upstream = await skyport.client.files.downloadStream(serverId, normalizedFile);
          pipeUpstreamFileStream(res, upstream, filename);
          return;
        } catch (streamError) {
          const streamExtracted = extractSkyportError(streamError);
          if (!isUnsupportedEndpointStatus(streamExtracted.status)) {
            throw streamError;
          }
        }

        let text = "";
        let binaryContentsRejected = false;
        try {
          const envelope = await skyport.client.files.contents(serverId, normalizedFile);
          const contents = envelope?.attributes?.contents ?? "";
          text = String(contents);
        } catch (contentsError) {
          const contentsExtracted = extractSkyportError(contentsError);
          if (contentsExtracted.status === 415 || contentsExtracted.status === 422) {
            binaryContentsRejected = true;
          } else {
            throw contentsError;
          }
        }

        if (binaryContentsRejected || text.includes("\uFFFD")) {
          const streamed = await tryStreamViaSftp(
            req,
            res,
            db,
            serverId,
            normalizedFile,
            filename,
          );
          if (streamed || res.headersSent) {
            return;
          }
          return res.status(415).json({
            error: "Binary files cannot be downloaded safely via this endpoint; please use SFTP",
          });
        }

        res.attachment(filename);
        res.setHeader("Content-Type", "application/octet-stream");
        res.send(Buffer.from(text, "utf8"));
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error downloading file:", extracted.message);
        if (!res.headersSent) {
          const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
          res.status(status).json({ error: extracted.message || "Internal server error" });
        }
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
            url: relativeUrl,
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
