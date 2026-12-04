/* --------------------------------------------- */
/* files_list                                    */
/* --------------------------------------------- */

import express from "express";
import type { Application, Request, Response } from "express";
import type { PrismaClient } from "../../generated/sqlite-client/index.js";
import { validate, schemas } from "../../handlers/validate.ts";
import { isAuthenticated, requireServerPermission } from "./core.ts";
import cache from "../../handlers/cache.ts";
import {
  skyport,
  adaptFileEntry,
  normalizeSkyportPath,
  joinSkyportPath,
  extractSkyportError,
} from "../../handlers/skyportRuntime.ts";

const FOLDER_SIZE_CACHE_TTL = 120;
const MAX_FOLDER_SIZE_DEPTH = 12;
const MAX_FOLDER_SIZE_DIRS = 200;

interface ComputeFolderSizeOptions {
  bypassCache?: boolean;
}

async function computeFolderSize(
  serverId: string,
  directory: string,
  visited: Set<string> = new Set(),
  options: ComputeFolderSizeOptions = {},
  depth = 0,
): Promise<number> {
  const normalizedDirectory = normalizeSkyportPath(directory);
  const { bypassCache = false } = options;

  if (
    depth > MAX_FOLDER_SIZE_DEPTH ||
    visited.size >= MAX_FOLDER_SIZE_DIRS ||
    visited.has(normalizedDirectory)
  ) {
    return 0;
  }

  visited.add(normalizedDirectory);

  const cacheKey = `folder_size:${serverId}:${normalizedDirectory || "/"}`;
  if (!bypassCache) {
    const cachedSize = await cache.get(cacheKey);
    if (typeof cachedSize === "number") {
      return cachedSize;
    }
  }

  const listing = await skyport.client.files.list(serverId, normalizedDirectory);
  const entries = Array.isArray(listing?.attributes?.entries) ? listing.attributes.entries : [];
  let totalSize = 0;

  for (const entry of entries) {
    if (entry.kind === "file") {
      totalSize += typeof entry.size_bytes === "number" ? entry.size_bytes : 0;
      continue;
    }

    const childDirectory = entry.path || joinSkyportPath(normalizedDirectory, entry.name || "");
    totalSize += await computeFolderSize(serverId, childDirectory, visited, options, depth + 1);
  }

  await cache.set(cacheKey, totalSize, FOLDER_SIZE_CACHE_TTL);
  return totalSize;
}

/* --------------------------------------------- */
/* Heliactyl Next Module                         */
/* --------------------------------------------- */
export const HeliactylModule = {
  name: "Server -> Files List",
  version: "1.1.0",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Server directory listing and recursive folder size via Skyport",
  author: {
    name: "Matt James",
    email: "me@ether.pizza",
    url: "https://ether.pizza",
  },
  dependencies: [{ name: "server/core", optional: false }],
  permissions: [],
  routes: [],
  config: {},
  hooks: [],
  tags: ["core"],
  license: "MIT",
};

export async function load(app: Application, _db?: PrismaClient): Promise<void> {
  const router = express.Router();

  // GET /api/server/:id/files/list
  router.get(
    "/server/:id/files/list",
    validate(schemas.serverIdParam, "params"),
    validate(schemas.directoryQuery, "query"),
    isAuthenticated,
    requireServerPermission("file.read"),
    async (req: Request, res: Response) => {
      try {
        const serverId = req.serverIdentifier || String(req.params.id);
        const rawDir = req.query.directory ?? req.query.path ?? "/";
        const normalizedDir = normalizeSkyportPath(String(rawDir));

        const listing = await skyport.client.files.list(serverId, normalizedDir);
        const entries = Array.isArray(listing?.attributes?.entries)
          ? listing.attributes.entries
          : [];
        const adapted = entries.map((entry) => adaptFileEntry(entry));
        const totalItems = adapted.length;

        const hasExplicitPagination =
          req.query.page !== undefined || req.query.per_page !== undefined;

        let pagedData = adapted;
        let currentPage = 1;
        let perPage = totalItems || 50;
        let totalPages = 1;

        if (hasExplicitPagination) {
          currentPage = Math.max(1, Number.parseInt(String(req.query.page || "1"), 10) || 1);
          perPage = Math.max(
            1,
            Math.min(500, Number.parseInt(String(req.query.per_page || "50"), 10) || 50),
          );
          totalPages = totalItems === 0 ? 1 : Math.ceil(totalItems / perPage);
          const start = (currentPage - 1) * perPage;
          pagedData = adapted.slice(start, start + perPage);
        }

        res.json({
          object: "list",
          data: pagedData,
          meta: {
            path: listing?.attributes?.path ?? normalizedDir,
            parent_path: listing?.attributes?.parent_path ?? null,
            pagination: {
              total: totalItems,
              count: pagedData.length,
              per_page: perPage,
              current_page: currentPage,
              total_pages: totalPages,
            },
          },
        });
      } catch (error) {
        console.error("Error listing files:", error);
        const extracted = extractSkyportError(error);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  // GET /api/server/:id/files/folder-size
  router.get(
    "/server/:id/files/folder-size",
    validate(schemas.serverIdParam, "params"),
    validate(schemas.directoryQuery, "query"),
    isAuthenticated,
    requireServerPermission("file.read"),
    async (req: Request, res: Response) => {
      try {
        const serverId = req.serverIdentifier || String(req.params.id);
        const rawDir = req.query.directory ?? req.query.path ?? "/";
        const normalizedDir = normalizeSkyportPath(String(rawDir));
        const bypassCache = req.query.refresh === "1";
        const size = await computeFolderSize(serverId, normalizedDir, new Set(), { bypassCache });

        res.json({
          object: "folder_size",
          attributes: {
            directory: normalizedDir ? `/${normalizedDir}/` : "/",
            path: normalizedDir,
            size,
            cached_ttl: FOLDER_SIZE_CACHE_TTL,
          },
        });
      } catch (error) {
        console.error("Error getting folder size:", error);
        const extracted = extractSkyportError(error);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  app.use("/api", router);
}

export default { HeliactylModule, load };
