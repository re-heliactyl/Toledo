"use strict";

const express = require("express");
const axios = require("axios");
const { isAuthenticated, ownsServer, requireServerPermission } = require("./core.js");
const { validate, schemas } = require("../../handlers/validate");
const { recordServerActivity } = require("../../handlers/activityLog");
const { isServerSuspended } = require("../../handlers/suspensions");
const {
  skyport,
  adaptFileEntry,
  extractSkyportError,
} = require("../../handlers/skyportRuntime");

/* --------------------------------------------- */
/* Heliactyl Next Module                         */
/* --------------------------------------------- */
const HeliactylModule = {
  name: "Server -> Plugins",
  version: "1.1.0",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Spigot and Modrinth plugin discovery, scan, and direct installation via Skyport",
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

  const SPIGOT_API_BASE = "https://api.spiget.org/v2";
  const MODRINTH_API_BASE = "https://api.modrinth.com/v2";

  const normalizeSpigotIconUrl = (url) => {
    if (!url) {
      return null;
    }

    if (/^https?:\/\//i.test(url)) {
      return url;
    }

    return `https://www.spigotmc.org/${url.replace(/^\/+/, "")}`;
  };

  const getServerFilesList = async (serverId, directory) => {
    const listing = await skyport.client.files.list(serverId, directory);
    const entries = Array.isArray(listing?.attributes?.entries) ? listing.attributes.entries : [];
    return entries.map((entry) => adaptFileEntry(entry));
  };

  const getPluginDirectoryFiles = async (serverId) => {
    try {
      return await getServerFilesList(serverId, "plugins");
    } catch (error) {
      const extracted = extractSkyportError(error);
      if (extracted.status !== 404 && extracted.status !== 500 && extracted.status !== 422) {
        throw error;
      }

      const rootEntries = await getServerFilesList(serverId, "");
      const hasPluginsDirectory = rootEntries.some((entry) => {
        const attributes = entry?.attributes;
        return attributes?.name === "plugins" && attributes?.is_file === false;
      });

      if (!hasPluginsDirectory) {
        return [];
      }

      throw error;
    }
  };

  const getInstalledPluginExternalUrl = (pluginId, platform) => {
    if (platform === "spigot") {
      return `https://www.spigotmc.org/resources/${pluginId}`;
    }

    return null;
  };

  const serializeInstalledPlugin = (plugin) => ({
    id: plugin.pluginId,
    name: plugin.name,
    pluginName: plugin.pluginName,
    platform: plugin.platform,
    installedAt: plugin.installedAt.toISOString(),
    manuallyAdded: plugin.manuallyAdded,
    external_url: getInstalledPluginExternalUrl(plugin.pluginId, plugin.platform),
  });

  const MAX_CACHE_ENTRIES = 200;
  const cache = {
    plugins: {},
    categories: {},
    platforms: ["spigot", "bukkit", "modrinth"],
    ttl: 15 * 60 * 1000,
  };

  const setBoundedCache = (key, data) => {
    const keys = Object.keys(cache).filter((k) => k !== "plugins" && k !== "categories" && k !== "platforms" && k !== "ttl");
    if (keys.length >= MAX_CACHE_ENTRIES) {
      delete cache[keys[0]];
    }
    cache[key] = { timestamp: Date.now(), data };
  };

  const isCacheValid = (key) => {
    return (
      cache[key] && cache[key].timestamp && Date.now() - cache[key].timestamp < cache.ttl
    );
  };

  // GET /api/plugins/platforms - List available plugin platforms
  router.get("/plugins/platforms", validate(schemas.emptyPayload, "query"), (_req, res) => {
    res.json({
      platforms: cache.platforms,
      default: "spigot",
    });
  });

  // GET /api/plugins/categories - List plugin categories
  router.get("/plugins/categories", validate(schemas.emptyPayload, "query"), async (req, res) => {
    const { platform = "spigot" } = req.query;

    if (!cache.platforms.includes(platform)) {
      return res.status(400).json({ error: "Invalid platform" });
    }

    try {
      if (isCacheValid(`categories_${platform}`)) {
        return res.json(cache[`categories_${platform}`].data);
      }

      let categories = [];

      if (platform === "spigot") {
        const response = await axios.get(`${SPIGOT_API_BASE}/categories`);
        categories = response.data.map((category) => ({
          id: category.id,
          name: category.name,
          icon: category.icon?.url || null,
        }));
      } else if (platform === "modrinth") {
        const response = await axios.get(`${MODRINTH_API_BASE}/categories`);
        categories = response.data.map((category) => ({
          id: category.name,
          name: category.name,
          icon: null,
        }));
      }

      cache[`categories_${platform}`] = {
        timestamp: Date.now(),
        data: categories,
      };

      res.json(categories);
    } catch (error) {
      console.error(`Error fetching ${platform} categories:`, error);
      res.status(500).json({ error: "Failed to fetch categories" });
    }
  });

  // GET /api/plugins/list - List plugins with filtering and pagination
  router.get("/plugins/list", validate(schemas.pluginSearchQuery, "query"), async (req, res) => {
    const {
      platform = "spigot",
      category,
      page = 1,
      size = 50,
      sort = "downloads",
    } = req.query;

    if (!cache.platforms.includes(platform)) {
      return res.status(400).json({ error: "Invalid platform" });
    }

    try {
      let plugins = [];
      const cacheKey = `plugins_${platform}_${category || "all"}_${page}_${size}_${sort}`;

      if (isCacheValid(cacheKey)) {
        return res.json(cache[cacheKey].data);
      }

      if (platform === "spigot") {
        const params = {
          size,
          page: page - 1,
          sort:
            sort === "downloads"
              ? "-downloads"
              : sort === "rating"
                ? "-rating.average"
                : sort === "newest"
                  ? "-updateDate"
                  : "-downloads",
        };

        if (category) {
          params.category = category;
        }

        const response = await axios.get(`${SPIGOT_API_BASE}/resources`, { params });

        plugins = response.data.map((plugin) => ({
          id: plugin.id,
          name: plugin.name,
          tag: plugin.tag || plugin.description || "",
          version: {
            id: plugin.version?.id || "latest",
          },
          downloads: plugin.downloads || 0,
          rating: plugin.rating || { average: 0 },
          icon: normalizeSpigotIconUrl(plugin.icon?.url),
          premium: plugin.premium || false,
          price: plugin.price || null,
          author: {
            id: plugin.author?.id || "Unknown",
            name: plugin.author?.name || "Unknown",
          },
          platform: "spigot",
          updateDate: plugin.updateDate,
          external_url: `https://www.spigotmc.org/resources/${plugin.id}`,
        }));
      } else if (platform === "modrinth") {
        const params = {
          limit: size,
          offset: (page - 1) * size,
          index:
            sort === "downloads"
              ? "downloads"
              : sort === "rating"
                ? "follows"
                : sort === "newest"
                  ? "newest"
                  : "relevance",
          facets: JSON.stringify(
            category
              ? [["project_type:plugin"], [`categories:${category}`]]
              : [["project_type:plugin"]],
          ),
        };

        const response = await axios.get(`${MODRINTH_API_BASE}/search`, { params });

        plugins = response.data.hits.map((plugin) => ({
          id: plugin.project_id,
          name: plugin.title,
          tag: plugin.description || "",
          version: {
            id: "latest",
          },
          downloads: plugin.downloads || 0,
          rating: { average: plugin.follows / 10 || 0 },
          icon: plugin.icon_url || null,
          premium: false,
          price: null,
          author: {
            id: plugin.author || "Unknown",
            name: plugin.author || "Unknown",
          },
          platform: "modrinth",
          updateDate: plugin.date_modified,
          external_url: `https://modrinth.com/plugin/${plugin.slug}`,
        }));
      }

      setBoundedCache(cacheKey, plugins);

      res.json(plugins);
    } catch (error) {
      console.error(`Error fetching ${platform} plugins:`, error);
      res.status(500).json({ error: "Failed to fetch plugins" });
    }
  });

  // GET /api/plugins/search - Search plugins
  router.get("/plugins/search", validate(schemas.pluginSearchQuery, "query"), async (req, res) => {
    const { query, platform = "spigot", page = 1, size = 50 } = req.query;

    if (!query) {
      return res.status(400).json({ error: "Search query is required" });
    }

    if (!cache.platforms.includes(platform)) {
      return res.status(400).json({ error: "Invalid platform" });
    }

    try {
      const cacheKey = `search_${platform}_${query}_${page}_${size}`;

      if (isCacheValid(cacheKey)) {
        return res.json(cache[cacheKey].data);
      }

      let plugins = [];

      if (platform === "spigot") {
        const response = await axios.get(
          `${SPIGOT_API_BASE}/search/resources/${encodeURIComponent(query)}`,
          {
            params: {
              size,
              page: page - 1,
              sort: "-downloads",
            },
          },
        );

        plugins = response.data.map((plugin) => ({
          id: plugin.id,
          name: plugin.name,
          tag: plugin.tag || "",
          version: {
            id: plugin.version?.id || "latest",
          },
          downloads: plugin.downloads || 0,
          rating: plugin.rating || { average: 0 },
          icon: normalizeSpigotIconUrl(plugin.icon?.url),
          premium: plugin.premium || false,
          price: plugin.price || null,
          author: {
            id: plugin.author?.id || "Unknown",
            name: plugin.author?.name || "Unknown",
          },
          platform: "spigot",
          updateDate: plugin.updateDate,
          external_url: `https://www.spigotmc.org/resources/${plugin.id}`,
        }));
      } else if (platform === "modrinth") {
        const response = await axios.get(`${MODRINTH_API_BASE}/search`, {
          params: {
            query,
            limit: size,
            offset: (page - 1) * size,
            facets: JSON.stringify([["project_type:plugin"]]),
          },
        });

        plugins = response.data.hits.map((plugin) => ({
          id: plugin.project_id,
          name: plugin.title,
          tag: plugin.description || "",
          version: {
            id: "latest",
          },
          downloads: plugin.downloads || 0,
          rating: { average: plugin.follows / 10 || 0 },
          icon: plugin.icon_url || null,
          premium: false,
          price: null,
          author: {
            id: plugin.author || "Unknown",
            name: plugin.author || "Unknown",
          },
          platform: "modrinth",
          updateDate: plugin.date_modified,
          external_url: `https://modrinth.com/plugin/${plugin.slug}`,
        }));
      }

      setBoundedCache(cacheKey, plugins);

      res.json(plugins);
    } catch (error) {
      console.error(`Error searching ${platform} plugins:`, error);
      res.status(500).json({ error: "Failed to search plugins" });
    }
  });

  // GET /api/plugins/details/:pluginId - Get plugin details
  router.get(
    "/plugins/details/:pluginId",
    validate(schemas.pluginIdParam, "params"),
    async (req, res) => {
      const { pluginId } = req.params;
      const { platform = "spigot" } = req.query;

      if (!pluginId) {
        return res.status(400).json({ error: "Plugin ID is required" });
      }

      if (!cache.platforms.includes(platform)) {
        return res.status(400).json({ error: "Invalid platform" });
      }

      try {
        const cacheKey = `details_${platform}_${pluginId}`;

        if (isCacheValid(cacheKey)) {
          return res.json(cache[cacheKey].data);
        }

        let pluginDetails = {};

        if (platform === "spigot") {
          const [detailsResponse, versionResponse] = await Promise.all([
            axios.get(`${SPIGOT_API_BASE}/resources/${pluginId}`),
            axios.get(`${SPIGOT_API_BASE}/resources/${pluginId}/versions?size=5`),
          ]);

          pluginDetails = {
            id: detailsResponse.data.id,
            name: detailsResponse.data.name,
            tag: detailsResponse.data.tag || "",
            description: detailsResponse.data.description || "No description available",
            version: {
              id: detailsResponse.data.version?.id || "latest",
              name: detailsResponse.data.version?.name || "Latest Version",
            },
            versions: versionResponse.data.map((version) => ({
              id: version.id,
              name: version.name,
              releaseDate: version.releaseDate,
            })),
            downloads: detailsResponse.data.downloads || 0,
            rating: detailsResponse.data.rating || { average: 0 },
            icon: normalizeSpigotIconUrl(detailsResponse.data.icon?.url),
            premium: detailsResponse.data.premium || false,
            price: detailsResponse.data.price || null,
            author: {
              id: detailsResponse.data.author?.id || "Unknown",
              name: detailsResponse.data.author?.name || "Unknown",
            },
            platform: "spigot",
            releaseDate: detailsResponse.data.releaseDate,
            updateDate: detailsResponse.data.updateDate,
            testedVersions: detailsResponse.data.testedVersions || [],
            external_url: `https://www.spigotmc.org/resources/${detailsResponse.data.id}`,
          };
        } else if (platform === "modrinth") {
          const [detailsResponse, versionResponse] = await Promise.all([
            axios.get(`${MODRINTH_API_BASE}/project/${pluginId}`),
            axios.get(`${MODRINTH_API_BASE}/project/${pluginId}/version`),
          ]);

          pluginDetails = {
            id: detailsResponse.data.id,
            name: detailsResponse.data.title,
            tag: detailsResponse.data.description || "",
            description: detailsResponse.data.body || "No description available",
            version: {
              id: "latest",
              name: versionResponse.data[0]?.name || "Latest Version",
            },
            versions: versionResponse.data.slice(0, 5).map((version) => ({
              id: version.id,
              name: version.name,
              releaseDate: version.date_published,
            })),
            downloads: detailsResponse.data.downloads || 0,
            rating: { average: detailsResponse.data.follows / 10 || 0 },
            icon: detailsResponse.data.icon_url || null,
            premium: false,
            price: null,
            author: {
              id: detailsResponse.data.team || "Unknown",
              name: detailsResponse.data.team || "Unknown",
            },
            platform: "modrinth",
            releaseDate: detailsResponse.data.published,
            updateDate: detailsResponse.data.updated,
            testedVersions: detailsResponse.data.game_versions || [],
            external_url: `https://modrinth.com/plugin/${detailsResponse.data.slug}`,
          };
        }

        setBoundedCache(cacheKey, pluginDetails);

        res.json(pluginDetails);
      } catch (error) {
        console.error(`Error fetching ${platform} plugin details:`, error);
        res.status(500).json({ error: "Failed to fetch plugin details" });
      }
    },
  );

  // GET /api/plugins/scan/:serverId - Scan server plugins directory via Skyport
  router.get(
    "/plugins/scan/:serverId",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    requireServerPermission("file.read"),
    async (req, res) => {
      const serverId = req.serverIdentifier || req.params.serverId || req.params.id;

      try {
        const pluginFiles = (await getPluginDirectoryFiles(serverId))
          .filter((file) => file.attributes.name.endsWith(".jar"))
          .map((file) => ({
            name: file.attributes.name.replace(/\.jar$/, ""),
            size: file.attributes.size,
            modified: file.attributes.modified_at,
          }));

        let installedPlugins = [];
        if (db) {
          const plugins = await db.installedPlugin.findMany({ where: { serverId } });
          installedPlugins = plugins.map(serializeInstalledPlugin);
        }

        let added = 0;
        for (const file of pluginFiles) {
          const normalizedName = file.name.toLowerCase();
          const isTracked = installedPlugins.some(
            (p) =>
              p &&
              (p.name.toLowerCase() === normalizedName ||
                p.pluginName?.toLowerCase() === normalizedName),
          );

          if (!isTracked) {
            if (db) {
              await db.installedPlugin.create({
                data: {
                  serverId,
                  pluginId: `manual-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
                  name: file.name,
                  pluginName: file.name,
                  platform: "manual",
                  installedAt: file.modified ? new Date(file.modified) : new Date(),
                  manuallyAdded: true,
                },
              });
            }
            added++;
          }
        }

        if (db && added > 0) {
          const plugins = await db.installedPlugin.findMany({ where: { serverId } });
          installedPlugins = plugins.map(serializeInstalledPlugin);
        }

        res.json({
          success: true,
          message: `Scanned plugins directory and found ${pluginFiles.length} plugin files. Added ${added} new plugins to tracking.`,
          plugins: installedPlugins,
        });
      } catch (error) {
        console.error("Error scanning plugins directory:", error);
        res.status(500).json({
          success: false,
          error: "Failed to scan plugins directory",
          details: error.message,
        });
      }
    },
  );

  // POST /api/plugins/install/:serverId - Download JAR and upload directly to Skyport plugins/
  router.post(
    "/plugins/install/:serverId",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    requireServerPermission(["file.create", "file.update"]),
    validate(schemas.pluginInstall),
    async (req, res) => {
      const serverId = req.serverIdentifier || req.params.serverId || req.params.id;
      const { pluginId, platform = "spigot" } = req.body;

      if (!/^[a-zA-Z0-9_-]+$/.test(String(pluginId))) {
        return res.status(400).json({ error: "Invalid plugin ID format" });
      }

      if (await isServerSuspended(db, serverId)) {
        return res.status(403).json({ error: "Server is suspended" });
      }

      try {
        let downloadUrl;
        let pluginName;

        if (platform === "spigot") {
          const pluginDetails = await axios.get(`${SPIGOT_API_BASE}/resources/${pluginId}`, { timeout: 15_000 });
          pluginName = pluginDetails.data.name.replace(/[^a-zA-Z0-9-_]/g, "_");
          downloadUrl = `https://api.spiget.org/v2/resources/${pluginId}/download`;
        } else if (platform === "modrinth") {
          const [pluginDetails, versions] = await Promise.all([
            axios.get(`${MODRINTH_API_BASE}/project/${pluginId}`, { timeout: 15_000 }),
            axios.get(`${MODRINTH_API_BASE}/project/${pluginId}/version`, { timeout: 15_000 }),
          ]);

          if (versions.data.length === 0) {
            return res.status(404).json({ error: "No version available to download" });
          }

          pluginName = pluginDetails.data.title.replace(/[^a-zA-Z0-9-_]/g, "_");
          const latestVersion = versions.data[0];
          if (!latestVersion.files || latestVersion.files.length === 0) {
            return res.status(404).json({ error: "No download file available" });
          }

          downloadUrl = latestVersion.files[0].url;
          const parsedDl = new URL(downloadUrl);
          if (parsedDl.protocol !== "https:" || parsedDl.hostname !== "cdn.modrinth.com") {
            return res.status(400).json({ error: "Untrusted plugin download host" });
          }
        } else {
          return res.status(400).json({ error: "Platform not supported for installation" });
        }

        const MAX_PLUGIN_BYTES = 100 * 1024 * 1024;
        const pluginResponse = await axios.get(downloadUrl, {
          responseType: "stream",
          timeout: 60_000,
          maxContentLength: MAX_PLUGIN_BYTES,
        });

        const contentLength = Number(pluginResponse.headers?.["content-length"] || 0);
        if (contentLength > MAX_PLUGIN_BYTES) {
          pluginResponse.data.destroy();
          return res.status(413).json({ error: "Plugin archive exceeds the 100 MB size limit" });
        }

        let streamedBytes = 0;
        pluginResponse.data.on("data", (chunk) => {
          streamedBytes += chunk.length;
          if (streamedBytes > MAX_PLUGIN_BYTES) {
            pluginResponse.data.destroy(new Error("Plugin download exceeded 100 MB limit"));
          }
        });

        // Ensure plugins directory exists (ignore conflict if already present)
        try {
          await skyport.client.files.createFolder(serverId, "", "plugins");
        } catch {
          // Directory already exists
        }

        // Direct streamed multipart upload into Skyport server plugins/ directory
        await skyport.client.files.upload(
          serverId,
          "plugins",
          pluginResponse.data,
          `${pluginName}.jar`,
          "application/java-archive",
        );

        if (db) {
          try {
            const pluginIdentifier = String(pluginId);
            const platformName = String(platform);

            await db.installedPlugin.upsert({
              where: {
                serverId_pluginId_platform: {
                  serverId,
                  pluginId: pluginIdentifier,
                  platform: platformName,
                },
              },
              update: {
                name: pluginName,
                pluginName,
              },
              create: {
                serverId,
                pluginId: pluginIdentifier,
                name: pluginName,
                pluginName,
                platform: platformName,
                manuallyAdded: false,
              },
            });
          } catch (dbError) {
            console.error("Error tracking plugin installation in database:", dbError);
          }
        }

        await recordServerActivity(db, req, serverId, "plugins.install", {
          pluginId: String(pluginId),
          platform: String(platform),
          pluginName,
        });

        res.json({
          success: true,
          message: "Plugin installed successfully",
          pluginName,
        });
      } catch (error) {
        console.error("Error installing plugin:", error);
        res.status(500).json({
          success: false,
          error: "Failed to install plugin",
          details: error.message,
        });
      }
    },
  );

  // GET /api/plugins/installed/:serverId - List tracked plugins
  router.get(
    "/plugins/installed/:serverId",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    ownsServer,
    async (req, res) => {
      const serverId = req.serverIdentifier || req.params.serverId || req.params.id;

      try {
        let installedPlugins = [];
        if (db) {
          const plugins = await db.installedPlugin.findMany({ where: { serverId } });
          installedPlugins = plugins.map(serializeInstalledPlugin);
        }

        res.json(installedPlugins);
      } catch (error) {
        console.error("Error fetching installed plugins:", error);
        res.json([]);
      }
    },
  );

  // DELETE /api/plugins/untrack/:serverId - Untrack a plugin
  router.delete(
    "/plugins/untrack/:serverId",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    requireServerPermission(["file.create", "file.update"]),
    validate(schemas.pluginUntrack),
    async (req, res) => {
      const serverId = req.serverIdentifier || req.params.serverId || req.params.id;
      const { pluginId, platform } = req.body;

      try {
        if (!db) {
          return res.status(503).json({
            success: false,
            error: "Plugin tracking database is unavailable",
          });
        }

        const result = await db.installedPlugin.deleteMany({
          where: {
            serverId,
            pluginId,
            platform,
          },
        });

        if (result.count === 0) {
          return res.status(404).json({
            success: false,
            error: "Plugin tracking entry not found",
          });
        }

        await recordServerActivity(db, req, serverId, "plugins.untrack", {
          pluginId,
          platform,
        });
        res.json({
          success: true,
          message: "Plugin untracked successfully",
        });
      } catch (error) {
        console.error("Error untracking plugin:", error);
        res.status(500).json({
          success: false,
          error: "Failed to untrack plugin",
        });
      }
    },
  );

  app.use("/api", router);
};
