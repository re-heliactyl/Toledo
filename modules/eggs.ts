import express, { type Application, type Request, type Response } from "express";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import loadConfig from "../handlers/config.ts";
import log from "../handlers/log.ts";
import { validate, validateMultiple, schemas } from "../handlers/validate.ts";
import createAuthz, {
  checkAdminStatus as sharedCheckAdminStatus,
  type AuthzDb,
  type AuthzRequest,
} from "../handlers/authz.ts";
import {
  skyport,
  getDefaultCargoDockerImage,
  getDefaultCargoEnvironment,
  extractSkyportError,
  filterViewableEnvironment,
} from "../handlers/skyportRuntime.ts";
import type { SkyportCargoAttributes, SkyportCargoVariable } from "../handlers/skyport.ts";

const settings = loadConfig("./config.toml");

export const HeliactylModule = {
  name: "Eggs",
  version: "1.2.1",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Dynamic Cargo / software template management synced with Skyport Panel v1",
  author: {
    name: "aachul123",
    email: "ludo@overnode.fr",
    url: "https://achul123.pages.dev/",
  },
  dependencies: [],
  permissions: [],
  routes: [],
  config: {},
  hooks: [],
  tags: ["core"],
  license: "MIT",
};

export interface EggMinimum {
  ram?: number;
  disk?: number;
  cpu?: number;
}

export interface EggMaximum {
  ram?: number | null;
  disk?: number | null;
  cpu?: number | null;
}

export interface EggFeatureLimits {
  databases?: number;
  backups?: number;
  allocations?: number;
}

export interface EggEntry {
  skyportCargoId: number;
  pterodactylEggId?: number;
  cargoSlug: string;
  author: string;
  sourceType: string;
  nestName: string;
  originalName: string;
  displayName: string;
  description: string;
  dockerImage: string;
  dockerImages: Record<string, string>;
  startup: string;
  environment: Record<string, string>;
  variables: SkyportCargoVariable[];
  enabled: boolean;
  goldOnly: boolean;
  nodeId: string | null;
  category: string;
  minimum: EggMinimum;
  maximum: EggMaximum | null;
  packages: string[];
  featureLimits: EggFeatureLimits;
  order: number;
  lastSyncedAt: string | null;
  updatedAt?: string;
}

export interface EggCategoryEntry {
  id: string;
  name: string;
  icon: string;
  order: number;
}

interface EggUpdateBody {
  displayName?: string;
  description?: string;
  category?: string;
  minimum?: EggMinimum;
  maximum?: EggMaximum | null;
  featureLimits?: EggFeatureLimits;
  packages?: string[];
  order?: number;
  dockerImage?: string;
  startup?: string;
  environment?: Record<string, string>;
  enabled?: boolean;
  goldOnly?: boolean;
  nodeId?: string | null;
}

interface EggBatchBody {
  ids: string[];
  action: "enable" | "disable" | "delete" | "setCategory" | "setMinimum";
  data?: {
    category?: unknown;
    minimum?: EggMinimum;
    [key: string]: unknown;
  };
}

interface EggCategoryCreateBody {
  id: string;
  name: string;
  icon?: string;
  order?: number;
}

interface EggCategoryUpdateBody {
  name?: string;
  icon?: string;
  order?: number;
}

function safeJsonParse<T>(value: unknown, fallback: T): T {
  if (!value) return fallback;
  if (typeof value !== "string") return value as T;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function getDefaultPackageName(): string {
  const clientConfig = settings.api?.client as
    | { packages?: { default?: string } }
    | undefined;
  return clientConfig?.packages?.default || "default";
}

export function checkAdminStatus(
  req: Request,
  res: Response,
  db: PrismaClient,
  requiredPerm = "admin.eggs.view",
): Promise<boolean> {
  return sharedCheckAdminStatus(req, res, db as unknown as AuthzDb, requiredPerm);
}

/**
 * Get all configured Cargo / Egg entries from the database.
 */
export async function getEggsFromDB(db: PrismaClient): Promise<Record<string, EggEntry>> {
  const eggRows = await db.eggConfig.findMany();
  const eggs: Record<string, EggEntry> = {};
  for (const row of eggRows) {
    const cargoId = row.skyportCargoId;
    const dockerImages = safeJsonParse<Record<string, string>>(row.dockerImages, {});
    const variables = safeJsonParse<SkyportCargoVariable[]>(row.variables, []);
    const maximumParsed = safeJsonParse<EggMaximum | null>(row.maximum, null);
    const hasMaximum =
      Boolean(maximumParsed) &&
      typeof maximumParsed === "object" &&
      Object.keys(maximumParsed as object).length > 0;

    eggs[row.id] = {
      skyportCargoId: cargoId,
      pterodactylEggId: cargoId,
      cargoSlug: row.cargoSlug || "",
      author: row.author || "",
      sourceType: row.sourceType || "native",
      nestName: row.nestName || row.author || "Skyport",
      originalName: row.originalName,
      displayName: row.displayName,
      description: row.description,
      dockerImage: row.dockerImage,
      dockerImages,
      startup: row.startup,
      environment: safeJsonParse<Record<string, string>>(row.environment, {}),
      variables,
      enabled: row.enabled,
      goldOnly: Boolean(row.goldOnly),
      nodeId: row.nodeId || null,
      category: row.categoryId || "other",
      minimum: safeJsonParse<EggMinimum>(row.minimum, {}),
      maximum: hasMaximum ? maximumParsed : null,
      packages: safeJsonParse<string[]>(row.packages, []),
      featureLimits: safeJsonParse<EggFeatureLimits>(row.featureLimits, {}),
      order: row.orderIndex,
      lastSyncedAt: row.lastSyncedAt?.toISOString() || null,
    };
  }
  return eggs;
}

export async function getCategoriesFromDB(db: PrismaClient): Promise<EggCategoryEntry[]> {
  const categories = await db.eggCategory.findMany({ orderBy: { orderIndex: "asc" } });
  if (categories.length === 0) {
    return [
      { id: "minecraft", name: "Minecraft", icon: "cube", order: 0 },
      { id: "discord", name: "Discord Bots", icon: "message-circle", order: 1 },
      { id: "web", name: "Web Hosting", icon: "globe", order: 2 },
      { id: "game", name: "Game Servers", icon: "gamepad-2", order: 3 },
      { id: "other", name: "Other", icon: "box", order: 99 },
    ];
  }
  return categories.map((c) => ({
    id: c.id,
    name: c.name,
    icon: c.icon,
    order: c.orderIndex,
  }));
}

async function ensureDefaultCategories(db: PrismaClient): Promise<string[]> {
  const defaults = [
    { id: "minecraft", name: "Minecraft", icon: "cube", orderIndex: 0 },
    { id: "discord", name: "Discord Bots", icon: "message-circle", orderIndex: 1 },
    { id: "web", name: "Web Hosting", icon: "globe", orderIndex: 2 },
    { id: "game", name: "Game Servers", icon: "gamepad-2", orderIndex: 3 },
    { id: "other", name: "Other", icon: "box", orderIndex: 99 },
  ];

  for (const category of defaults) {
    await db.eggCategory.upsert({
      where: { id: category.id },
      update: {},
      create: category,
    });
  }
  return defaults.map((d) => d.id);
}

function inferCargoCategory(cargo: SkyportCargoAttributes): string {
  const haystack =
    `${cargo.name || ""} ${cargo.slug || ""} ${cargo.description || ""}`.toLowerCase();
  if (
    haystack.includes("minecraft") ||
    haystack.includes("paper") ||
    haystack.includes("purpur") ||
    haystack.includes("forge") ||
    haystack.includes("fabric") ||
    haystack.includes("velocity") ||
    haystack.includes("bungee")
  ) {
    return "minecraft";
  }
  if (
    haystack.includes("discord") ||
    haystack.includes("bot") ||
    haystack.includes("node.js") ||
    haystack.includes("nodejs") ||
    haystack.includes("python")
  ) {
    return "discord";
  }
  if (
    haystack.includes("nginx") ||
    haystack.includes("web") ||
    haystack.includes("php") ||
    haystack.includes("caddy") ||
    haystack.includes("apache")
  ) {
    return "web";
  }
  if (
    haystack.includes("game") ||
    haystack.includes("rust") ||
    haystack.includes("valheim") ||
    haystack.includes("terraria") ||
    haystack.includes("palworld") ||
    haystack.includes("fivem") ||
    haystack.includes("gmod") ||
    haystack.includes("counter-strike")
  ) {
    return "game";
  }
  return "other";
}

export async function load(app: Application, db: PrismaClient): Promise<void> {
  const router = express.Router();
  const authz = createAuthz(db as unknown as AuthzDb);

  ensureDefaultCategories(db).catch((err: unknown) =>
    console.error("Error ensuring categories:", err),
  );

  // ============================================
  // PUBLIC ENDPOINTS (for server creation)
  // ============================================

  router.get("/eggs", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    try {
      const authReq = req as unknown as AuthzRequest;
      if (!authz.hasPanelSession(authReq)) {
        return res.status(401).json({ error: "Unauthorized" });
      }

      const sessionUser = authz.getSessionUser(authReq);
      if (!sessionUser) {
        return res.status(401).json({ error: "Unauthorized" });
      }

      const eggs = await getEggsFromDB(db);
      const categories = await getCategoriesFromDB(db);

      const userRecord = await db.user.findUnique({
        where: { id: String(sessionUser.id) },
        select: { packageName: true },
      });
      const userPackage = userRecord?.packageName || getDefaultPackageName();

      const enabledEggs = Object.entries(eggs)
        .filter(([, egg]) => egg.enabled)
        .filter(([, egg]) => {
          if (egg.packages && egg.packages.length > 0) {
            return egg.packages.includes(userPackage);
          }
          return true;
        })
        .map(([id, egg]) => ({
          id,
          name: egg.displayName || egg.originalName,
          description: egg.description || "",
          category: egg.category || "other",
          goldOnly: Boolean(egg.goldOnly),
          nodeId: egg.nodeId || null,
          minimum: {
            ram: egg.minimum?.ram || 0,
            disk: egg.minimum?.disk || 0,
            cpu: egg.minimum?.cpu || 0,
          },
          maximum: egg.maximum || null,
          info: {
            cargo_id: egg.skyportCargoId,
            egg: egg.skyportCargoId,
            docker_image: egg.dockerImage,
            docker_images: egg.dockerImages || {},
            startup: egg.startup,
            environment: filterViewableEnvironment(egg.environment || {}, egg.variables || []),
            feature_limits: egg.featureLimits || { databases: 4, backups: 4, allocations: 0 },
          },
        }));

      const groupedEggs: Record<
        string,
        EggCategoryEntry & { eggs: typeof enabledEggs }
      > = {};
      for (const category of categories) {
        groupedEggs[category.id] = {
          ...category,
          eggs: enabledEggs.filter((e) => e.category === category.id),
        };
      }

      res.json({
        eggs: enabledEggs,
        categories: groupedEggs,
      });
    } catch (error) {
      console.error("Error fetching cargos:", error);
      res.status(500).json({ error: "Failed to fetch software templates" });
    }
  });

  router.get(
    "/eggs/categories",
    validate(schemas.emptyPayload, "query"),
    async (req: Request, res: Response) => {
      try {
        if (!authz.hasPanelSession(req as unknown as AuthzRequest)) {
          return res.status(401).json({ error: "Unauthorized" });
        }

        const categories = await getCategoriesFromDB(db);
        res.json(categories);
      } catch (error) {
        console.error("Error fetching categories:", error);
        res.status(500).json({ error: "Failed to fetch categories" });
      }
    },
  );

  // ============================================
  // ADMIN ENDPOINTS
  // ============================================

  router.get(
    "/admin/eggs",
    validate(schemas.emptyPayload, "query"),
    async (req: Request, res: Response) => {
      if (!(await checkAdminStatus(req, res, db))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const eggs = await getEggsFromDB(db);
        const categories = await getCategoriesFromDB(db);

        const lastSyncRow = await db.heliactyl.findUnique({ where: { key: "eggs-last-sync" } });
        res.json({
          eggs,
          categories,
          lastSync: lastSyncRow ? safeJsonParse<unknown>(lastSyncRow.value, null) : null,
        });
      } catch (error) {
        console.error("Error fetching admin cargos:", error);
        res.status(500).json({ error: "Failed to fetch software templates" });
      }
    },
  );

  /**
   * POST /api/admin/eggs/sync
   * Sync all Cargo templates from Skyport Panel using O(1) cursor pagination
   */
  router.post(
    "/admin/eggs/sync",
    validate(schemas.emptyPayload),
    async (req: Request, res: Response) => {
      if (!(await checkAdminStatus(req, res, db, "admin.eggs.manage"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const validCategoryIds = await db.eggCategory
          .findMany({ select: { id: true } })
          .then((cats) => cats.map((c) => c.id));
        if (!validCategoryIds.includes("other")) {
          await ensureDefaultCategories(db);
        }

        const cargoList = await skyport.application.cargo.listAll({
          include_definition: true,
        });

        const existingEggs = await getEggsFromDB(db);
        const syncedAt = new Date();
        const syncedIso = syncedAt.toISOString();
        const newEggs: Record<string, EggEntry> = {};
        let syncedCount = 0;
        let newCount = 0;

        for (const item of cargoList) {
          const cargo = item.attributes;
          const id = String(cargo.id);
          const existingEgg =
            existingEggs[id] ||
            Object.values(existingEggs).find((e) => e.skyportCargoId === cargo.id);

          const defaultDockerImage = getDefaultCargoDockerImage(cargo);
          const defaultEnvironment = getDefaultCargoEnvironment(cargo);
          const inferredCategory = inferCargoCategory(cargo);
          let finalCategory = existingEgg?.category || inferredCategory;
          if (!validCategoryIds.includes(finalCategory)) {
            finalCategory = "other";
          }

          const sourceLabel = cargo.source_type === "pterodactyl" ? "Imported" : "Skyport Cargo";
          const groupLabel = cargo.author ? `${cargo.author} (${sourceLabel})` : sourceLabel;

          newEggs[id] = {
            skyportCargoId: cargo.id,
            cargoSlug: cargo.slug || "",
            author: cargo.author || "",
            sourceType: cargo.source_type || "native",
            nestName: groupLabel,
            originalName: cargo.name,
            description: (cargo.description || "").slice(0, 1000),
            dockerImage: existingEgg?.dockerImage || defaultDockerImage,
            dockerImages: cargo.docker_images || {},
            startup: cargo.startup_command || "",
            environment: {
              ...defaultEnvironment,
              ...(existingEgg?.environment || {}),
            },
            variables: cargo.variables || [],

            enabled: existingEgg?.enabled ?? false,
            goldOnly: existingEgg?.goldOnly ?? false,
            nodeId: existingEgg?.nodeId || null,
            displayName: existingEgg?.displayName || cargo.name,
            category: finalCategory,
            minimum: existingEgg?.minimum || { ram: 512, disk: 1024, cpu: 50 },
            maximum: existingEgg?.maximum || null,
            packages: existingEgg?.packages || [],
            featureLimits: existingEgg?.featureLimits || {
              databases: 4,
              backups: 4,
              allocations: 0,
            },
            order: existingEgg?.order ?? 0,
            lastSyncedAt: syncedIso,
          };

          if (!existingEgg) newCount++;
          syncedCount++;
        }

        const syncedIds = Object.keys(newEggs);

        await db.$transaction([
          ...Object.entries(newEggs).map(([id, egg]) =>
            db.eggConfig.upsert({
              where: { id },
              update: {
                skyportCargoId: egg.skyportCargoId,
                cargoSlug: egg.cargoSlug,
                author: egg.author,
                sourceType: egg.sourceType,
                nestName: egg.nestName,
                originalName: egg.originalName,
                displayName: egg.displayName,
                description: egg.description || "",
                dockerImage: egg.dockerImage,
                dockerImages: JSON.stringify(egg.dockerImages || {}),
                startup: egg.startup,
                environment: JSON.stringify(egg.environment || {}),
                variables: JSON.stringify(egg.variables || []),
                enabled: egg.enabled ?? false,
                goldOnly: egg.goldOnly ?? false,
                nodeId: egg.nodeId || null,
                categoryId: egg.category,
                minimum: JSON.stringify(egg.minimum || {}),
                maximum: egg.maximum ? JSON.stringify(egg.maximum) : "{}",
                packages: JSON.stringify(egg.packages || []),
                featureLimits: JSON.stringify(egg.featureLimits || {}),
                orderIndex: egg.order ?? 0,
                lastSyncedAt: syncedAt,
              },
              create: {
                id,
                skyportCargoId: egg.skyportCargoId,
                cargoSlug: egg.cargoSlug,
                author: egg.author,
                sourceType: egg.sourceType,
                nestName: egg.nestName,
                originalName: egg.originalName,
                displayName: egg.displayName,
                description: egg.description || "",
                dockerImage: egg.dockerImage,
                dockerImages: JSON.stringify(egg.dockerImages || {}),
                startup: egg.startup,
                environment: JSON.stringify(egg.environment || {}),
                variables: JSON.stringify(egg.variables || []),
                enabled: egg.enabled ?? false,
                goldOnly: egg.goldOnly ?? false,
                nodeId: egg.nodeId || null,
                categoryId: egg.category,
                minimum: JSON.stringify(egg.minimum || {}),
                maximum: egg.maximum ? JSON.stringify(egg.maximum) : "{}",
                packages: JSON.stringify(egg.packages || []),
                featureLimits: JSON.stringify(egg.featureLimits || {}),
                orderIndex: egg.order ?? 0,
                lastSyncedAt: syncedAt,
              },
            }),
          ),
          ...(syncedIds.length > 0
            ? [db.eggConfig.deleteMany({ where: { id: { notIn: syncedIds } } })]
            : []),
          db.heliactyl.upsert({
            where: { key: "eggs-last-sync" },
            update: { value: JSON.stringify(syncedIso) },
            create: { key: "eggs-last-sync", value: JSON.stringify(syncedIso) },
          }),
        ]);

        const actor = authz.getSessionUser(req as unknown as AuthzRequest);
        log(
          "eggs synced",
          `${actor?.username || "Admin"} synced Cargo templates from Skyport. ${syncedCount} cargos synced, ${newCount} new.`,
        );

        res.json({
          success: true,
          message: `Synced ${syncedCount} Skyport cargos (${newCount} new)`,
          syncedCount,
          newCount,
          lastSync: syncedIso,
        });
      } catch (error) {
        const err = extractSkyportError(error);
        console.error("Error syncing cargos from Skyport:", err.message);
        res.status(500).json({ error: "Failed to sync cargos from Skyport" });
      }
    },
  );

  // Skyport Depot catalog browsing & install (admin only)
  router.get(
    "/admin/depot",
    validate(schemas.emptyPayload, "query"),
    async (req: Request, res: Response) => {
      if (!(await checkAdminStatus(req, res, db))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const catalog = await skyport.application.depot.list();
        res.json(catalog);
      } catch (error) {
        const err = extractSkyportError(error);
        console.error("Error fetching Skyport Depot catalog:", err.message);
        res.status(err.status >= 400 && err.status < 500 ? err.status : 500).json({
          error: err.message || "Failed to fetch Skyport Depot catalog",
        });
      }
    },
  );

  router.post(
    "/admin/depot/:id/install",
    validate(schemas.stringIdParam, "params"),
    async (req: Request, res: Response) => {
      if (!(await checkAdminStatus(req, res, db, "admin.eggs.manage"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const result = await skyport.application.depot.install(String(req.params.id));
        res.status(result.meta?.already_installed ? 200 : 201).json(result);
      } catch (error) {
        const err = extractSkyportError(error);
        console.error("Error installing Depot cargo:", err.message);
        res.status(err.status >= 400 && err.status < 500 ? err.status : 500).json({
          error: err.message || "Failed to install Depot cargo",
        });
      }
    },
  );

  router.patch(
    "/admin/eggs/:id",
    validateMultiple({ params: schemas.stringIdParam, body: schemas.eggUpdate }),
    async (req: Request, res: Response) => {
      if (!(await checkAdminStatus(req, res, db, "admin.eggs.manage"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const eggId = String(req.params.id);
        const eggs = await getEggsFromDB(db);

        if (!eggs[eggId]) {
          return res.status(404).json({ error: "Cargo template not found" });
        }

        const body = req.body as EggUpdateBody;
        const eggData = eggs[eggId];
        if (body.enabled !== undefined) eggData.enabled = body.enabled;
        if (body.goldOnly !== undefined) eggData.goldOnly = body.goldOnly;
        if (body.nodeId !== undefined) eggData.nodeId = body.nodeId;
        if (body.displayName !== undefined) eggData.displayName = body.displayName;
        if (body.category !== undefined) eggData.category = body.category;
        if (body.minimum !== undefined) eggData.minimum = body.minimum;
        if (body.maximum !== undefined) eggData.maximum = body.maximum;
        if (body.packages !== undefined) eggData.packages = body.packages;
        if (body.featureLimits !== undefined) eggData.featureLimits = body.featureLimits;
        if (body.order !== undefined) eggData.order = body.order;
        if (body.dockerImage !== undefined) eggData.dockerImage = body.dockerImage;
        if (body.startup !== undefined) eggData.startup = body.startup;
        if (body.environment !== undefined) eggData.environment = body.environment;

        eggData.updatedAt = new Date().toISOString();

        await db.eggConfig.update({
          where: { id: eggId },
          data: {
            enabled: eggData.enabled,
            goldOnly: Boolean(eggData.goldOnly),
            nodeId: eggData.nodeId ? String(eggData.nodeId) : null,
            displayName: eggData.displayName,
            categoryId: eggData.category,
            minimum: JSON.stringify(eggData.minimum || {}),
            maximum: eggData.maximum ? JSON.stringify(eggData.maximum) : "{}",
            packages: JSON.stringify(eggData.packages || []),
            featureLimits: JSON.stringify(eggData.featureLimits || {}),
            orderIndex: eggData.order ?? 0,
            dockerImage: eggData.dockerImage,
            startup: eggData.startup,
            environment: JSON.stringify(eggData.environment || {}),
          },
        });

        const actor = authz.getSessionUser(req as unknown as AuthzRequest);
        log(
          "egg updated",
          `${actor?.username || "Admin"} updated cargo "${eggData.displayName}"`,
        );

        res.json({
          success: true,
          egg: eggData,
        });
      } catch (error) {
        console.error("Error updating cargo:", error);
        res.status(500).json({ error: "Failed to update cargo template" });
      }
    },
  );

  router.patch(
    "/admin/eggs/:id/toggle",
    validate(schemas.stringIdParam, "params"),
    async (req: Request, res: Response) => {
      if (!(await checkAdminStatus(req, res, db, "admin.eggs.manage"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const eggId = String(req.params.id);
        const eggs = await getEggsFromDB(db);

        if (!eggs[eggId]) {
          return res.status(404).json({ error: "Cargo template not found" });
        }

        eggs[eggId].enabled = !eggs[eggId].enabled;
        eggs[eggId].updatedAt = new Date().toISOString();

        await db.eggConfig.update({
          where: { id: eggId },
          data: { enabled: eggs[eggId].enabled },
        });

        const actor = authz.getSessionUser(req as unknown as AuthzRequest);
        log(
          "egg toggled",
          `${actor?.username || "Admin"} ${eggs[eggId].enabled ? "enabled" : "disabled"} cargo "${eggs[eggId].displayName}"`,
        );

        res.json({
          success: true,
          enabled: eggs[eggId].enabled,
        });
      } catch (error) {
        console.error("Error toggling cargo:", error);
        res.status(500).json({ error: "Failed to toggle cargo template" });
      }
    },
  );

  router.patch(
    "/admin/eggs/:id/toggle-gold",
    validate(schemas.stringIdParam, "params"),
    async (req: Request, res: Response) => {
      if (!(await checkAdminStatus(req, res, db, "admin.eggs.manage"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const eggId = String(req.params.id);
        const existing = await db.eggConfig.findUnique({ where: { id: eggId } });

        if (!existing) {
          return res.status(404).json({ error: "Cargo template not found" });
        }

        const egg = await db.eggConfig.update({
          where: { id: eggId },
          data: { goldOnly: !existing.goldOnly },
        });

        const actor = authz.getSessionUser(req as unknown as AuthzRequest);
        log(
          "egg_gold_only_toggled",
          `${actor?.username || "Admin"} set Gold Only to ${egg.goldOnly} on cargo "${egg.displayName || egg.originalName}"`,
        );

        res.json({ success: true, goldOnly: egg.goldOnly, enabled: egg.enabled });
      } catch (error) {
        console.error("Error toggling cargo gold only status:", error);
        res.status(500).json({ error: "Failed to toggle cargo gold only status" });
      }
    },
  );

  router.post("/admin/eggs/batch", validate(schemas.eggBatch), async (req: Request, res: Response) => {
    if (!(await checkAdminStatus(req, res, db, "admin.eggs.manage"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const { action, ids, data } = req.body as EggBatchBody;
      const eggs = await getEggsFromDB(db);
      const validIds = ids.filter((id) => Boolean(eggs[id]));
      const actor = authz.getSessionUser(req as unknown as AuthzRequest);
      const actorUsername = actor?.username || "Admin";

      if (action === "delete") {
        const result = await db.eggConfig.deleteMany({
          where: { id: { in: validIds } },
        });
        log("eggs batch deleted", `${actorUsername} batch delete on ${result.count} cargos`);
        return res.json({
          success: true,
          updatedCount: result.count,
        });
      }

      if (action === "setCategory" && data?.category) {
        const cat = await db.eggCategory.findUnique({ where: { id: String(data.category) } });
        if (!cat) {
          return res.status(400).json({ error: "Invalid category ID" });
        }
      }

      let updatedCount = 0;

      for (const eggId of validIds) {
        switch (action) {
          case "enable":
            eggs[eggId].enabled = true;
            break;
          case "disable":
            eggs[eggId].enabled = false;
            break;
          case "setCategory":
            if (data?.category) eggs[eggId].category = String(data.category);
            break;
          case "setMinimum":
            if (data?.minimum && typeof data.minimum === "object") {
              eggs[eggId].minimum = data.minimum as EggMinimum;
            }
            break;
        }

        eggs[eggId].updatedAt = new Date().toISOString();
        updatedCount++;
      }

      await db.$transaction(
        validIds.map((id) => {
          const egg = eggs[id];
          return db.eggConfig.update({
            where: { id },
            data: {
              enabled: egg.enabled,
              categoryId: egg.category,
              minimum: JSON.stringify(egg.minimum || {}),
            },
          });
        }),
      );

      log("eggs batch updated", `${actorUsername} batch ${action} on ${updatedCount} cargos`);

      res.json({
        success: true,
        updatedCount,
      });
    } catch (error) {
      console.error("Error batch updating cargos:", error);
      res.status(500).json({ error: "Failed to batch update cargos" });
    }
  });

  // ============================================
  // CATEGORY MANAGEMENT
  // ============================================

  router.get(
    "/admin/eggs/categories",
    validate(schemas.emptyPayload, "query"),
    async (req: Request, res: Response) => {
      if (!(await checkAdminStatus(req, res, db))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const categories = await getCategoriesFromDB(db);
        res.json(categories);
      } catch (error) {
        console.error("Error fetching categories:", error);
        res.status(500).json({ error: "Failed to fetch categories" });
      }
    },
  );

  router.post(
    "/admin/eggs/categories",
    validate(schemas.eggCategory),
    async (req: Request, res: Response) => {
      if (!(await checkAdminStatus(req, res, db, "admin.eggs.manage"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const { id, name, icon, order } = req.body as EggCategoryCreateBody;
        const categories = await getCategoriesFromDB(db);

        if (categories.find((c) => c.id === id)) {
          return res.status(400).json({ error: "Category ID already exists" });
        }

        categories.push({
          id,
          name,
          icon: icon || "folder",
          order: order ?? categories.length,
        });

        await db.eggCategory.upsert({
          where: { id },
          update: { name, icon: icon || "folder", orderIndex: order ?? categories.length },
          create: { id, name, icon: icon || "folder", orderIndex: order ?? categories.length },
        });

        const actor = authz.getSessionUser(req as unknown as AuthzRequest);
        log("category created", `${actor?.username || "Admin"} created category "${name}"`);

        res.status(201).json({
          success: true,
          categories,
        });
      } catch (error) {
        console.error("Error creating category:", error);
        res.status(500).json({ error: "Failed to create category" });
      }
    },
  );

  router.patch(
    "/admin/eggs/categories/:id",
    validateMultiple({ params: schemas.stringIdParam, body: schemas.eggCategoryUpdate }),
    async (req: Request, res: Response) => {
      if (!(await checkAdminStatus(req, res, db, "admin.eggs.manage"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const categoryId = String(req.params.id);
        const categories = await getCategoriesFromDB(db);

        const categoryIndex = categories.findIndex((c) => c.id === categoryId);
        if (categoryIndex === -1) {
          return res.status(404).json({ error: "Category not found" });
        }

        const body = req.body as EggCategoryUpdateBody;
        const updatedCategory = categories[categoryIndex];
        if (body.name !== undefined) updatedCategory.name = body.name;
        if (body.icon !== undefined) updatedCategory.icon = body.icon;
        if (body.order !== undefined) updatedCategory.order = body.order;

        await db.eggCategory.update({
          where: { id: categoryId },
          data: {
            name: updatedCategory.name,
            icon: updatedCategory.icon,
            orderIndex: updatedCategory.order,
          },
        });

        const actor = authz.getSessionUser(req as unknown as AuthzRequest);
        log(
          "category updated",
          `${actor?.username || "Admin"} updated category "${updatedCategory.name}"`,
        );

        res.json({
          success: true,
          category: updatedCategory,
        });
      } catch (error) {
        console.error("Error updating category:", error);
        res.status(500).json({ error: "Failed to update category" });
      }
    },
  );

  router.delete(
    "/admin/eggs/categories/:id",
    validate(schemas.stringIdParam, "params"),
    async (req: Request, res: Response) => {
      if (!(await checkAdminStatus(req, res, db, "admin.eggs.manage"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const categoryId = String(req.params.id);

        if (categoryId === "other") {
          return res.status(400).json({ error: 'Cannot delete the "other" category' });
        }

        const categories = await getCategoriesFromDB(db);
        const categoryIndex = categories.findIndex((c) => c.id === categoryId);

        if (categoryIndex === -1) {
          return res.status(404).json({ error: "Category not found" });
        }

        const deletedCategory = categories[categoryIndex];

        await db.$transaction([
          db.eggConfig.updateMany({
            where: { categoryId },
            data: { categoryId: "other" },
          }),
          db.eggCategory.delete({
            where: { id: categoryId },
          }),
        ]);

        const actor = authz.getSessionUser(req as unknown as AuthzRequest);
        log(
          "category deleted",
          `${actor?.username || "Admin"} deleted category "${deletedCategory.name}"`,
        );

        res.status(204).send();
      } catch (error) {
        console.error("Error deleting category:", error);
        res.status(500).json({ error: "Failed to delete category" });
      }
    },
  );

  app.use("/api", router);
}

export default { HeliactylModule, load, getEggsFromDB, getCategoriesFromDB, checkAdminStatus };
