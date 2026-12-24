import type { Express, NextFunction, Request, Response } from "express";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import axios from "axios";
import type { output } from "zod";
import { LRUCache } from "lru-cache";
import { validate, schemas } from "../handlers/validate.ts";
import { removeServerSubdomains } from "./server/subdomains.ts";
import {
  isServerExpired,
  removeServerRenewal,
  SERVER_EXPIRED_MESSAGE,
} from "./server/renewals.ts";
import { invalidateOwnershipCache } from "./server/core.ts";
import { clearServerSuspension, isServerSuspended } from "../handlers/suspensions.ts";
import loadConfig, { type ToledoSettings } from "../handlers/config.ts";
import getPteroUser from "../handlers/getPteroUser.ts";
import cache from "../handlers/cache.ts";
import createAuthz, { type AuthzDb, type AuthzRequest } from "../handlers/authz.ts";
import { getErrorMessage } from "../handlers/errors.ts";
import { getPerkFlags } from "../handlers/packPerks.ts";
import { getAdsConfig, type UserAdStatus } from "../handlers/adsConfig.ts";
import { resolveUserAdStatus, type AdsExemptionDb } from "../handlers/adsExemption.ts";
import { getPromoBannersConfig, getReferralConfig } from "../handlers/promoConfig.ts";
import { isStakingEnabled } from "../handlers/stakingConfig.ts";
import { isTicketsEnabled } from "../handlers/ticketsConfig.ts";
import log from "../handlers/log.ts";
import { suspend as suspendIfNeeded, type AdminSettings } from "./admin.ts";
import {
  skyport,
  adaptApplicationServersWithContext,
  adaptApplicationServerWithContext,
  adaptAllocation,
  adaptNode,
  extractSkyportError,
} from "../handlers/skyportRuntime.ts";
import type { AdaptedApplicationServer } from "../handlers/skyportAdapters.ts";
import type {
  SkyportApplicationServerAttributes,
  SkyportResourceEnvelope,
} from "../handlers/skyport.ts";

interface ApiSettings extends ToledoSettings {
  desktop_app?: {
    enabled?: boolean;
    updater_url?: string;
  };
  seasonal?: {
    christmas_effects?: boolean;
  };
  advent_calendar?: {
    enabled?: boolean;
  };
  api?: {
    client?: {
      api?: { code?: string };
      coins?: { transfer?: { enabled?: boolean }; boosts?: { enabled?: boolean } };
      packages?: {
        default?: string;
        list?: Record<string, { ram?: number; disk?: number; cpu?: number; servers?: number }>;
      };
      allow?: { overresourcessuspend?: boolean };
      discord?: { vpn_bypass_ids?: Array<string | number> };
    };
  };
}

const settings = loadConfig("./config.toml") as ApiSettings;

interface DesktopReleasePayload {
  enabled: boolean;
  latestVersion: string;
  releaseNotes: string;
  publishedAt: string;
  platforms: {
    mac: {
      name: string;
      arch: string;
      version: string;
      format: string;
      downloadUrl: string;
      publishedAt: string;
    };
    windows: {
      name: string;
      arch: string;
      version: string;
      format: string;
      downloadUrl: string;
      publishedAt: string;
    };
  };
}

type PublicSettingsPayload = output<typeof schemas.publicSettingsResponse>;

interface ExpressWithAfk extends Express {
  afkManager?: {
    disconnectUser: (userId: string, reason: string) => void;
  };
}

const settingsCache = new LRUCache<string, PublicSettingsPayload>({
  max: 1,
  ttl: 1000 * 30, // 30s
});

const appReleaseCache = new LRUCache<string, DesktopReleasePayload>({
  max: 5,
  ttl: 1000 * 60, // 1 minute
});

function normalizeUpdaterBase(rawUrl: string | undefined): string {
  const trimmed = String(rawUrl || "")
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/api\/v1\/update$/i, "");
  return /^https?:\/\/.+/i.test(trimmed) ? trimmed : "";
}

interface UpstreamDesktopUpdateCheck {
  latestVersion?: string;
  releaseNotes?: string;
  publishedAt?: string;
  format?: string;
  downloadUrl?: string;
  assets?: {
    dmg?: { downloadUrl?: string };
    msi?: { downloadUrl?: string };
  };
}

async function fetchLatestAppRelease(): Promise<DesktopReleasePayload> {
  const cached = appReleaseCache.get("latest");
  if (cached) return cached;

  const updaterBase = normalizeUpdaterBase(settings.desktop_app?.updater_url);

  const appName = `${settings.website?.name || "Heliactyl"} Desktop`;

  const fallback: DesktopReleasePayload = {
    enabled: settings.desktop_app?.enabled !== false,
    latestVersion: "1.1.57",
    releaseNotes: `Official ${appName} native application for macOS and Windows.`,
    publishedAt: new Date().toISOString(),
    platforms: {
      mac: {
        name: "macOS",
        arch: "Apple Silicon (arm64)",
        version: "1.1.57",
        format: "dmg",
        downloadUrl: updaterBase
          ? `${updaterBase}/api/v1/update/download?platform=darwin-arm64&type=dmg`
          : "/api/v5/app/download/mac",
        publishedAt: new Date().toISOString(),
      },
      windows: {
        name: "Windows",
        arch: "x64 Native",
        version: "1.1.57",
        format: "msi",
        downloadUrl: updaterBase
          ? `${updaterBase}/api/v1/update/download?platform=win-x64&type=msi`
          : "/api/v5/app/download/windows",
        publishedAt: new Date().toISOString(),
      },
    },
  };

  if (!updaterBase) {
    appReleaseCache.set("latest", fallback);
    return fallback;
  }

  try {
    const [macRes, winRes] = await Promise.allSettled([
      axios.get<UpstreamDesktopUpdateCheck>(`${updaterBase}/api/v1/update/check?platform=darwin-arm64`, {
        timeout: 4000,
      }),
      axios.get<UpstreamDesktopUpdateCheck>(`${updaterBase}/api/v1/update/check?platform=win-x64`, {
        timeout: 4000,
      }),
    ]);

    const macData = macRes.status === "fulfilled" && macRes.value?.data ? macRes.value.data : null;
    const winData = winRes.status === "fulfilled" && winRes.value?.data ? winRes.value.data : null;

    const latestVersion = macData?.latestVersion || winData?.latestVersion || fallback.latestVersion;
    const macVersion = macData?.latestVersion || latestVersion;
    const winVersion = winData?.latestVersion || latestVersion;

    const macDownloadUrl =
      macData?.assets?.dmg?.downloadUrl ||
      macData?.downloadUrl ||
      `${updaterBase}/api/v1/update/download?platform=darwin-arm64&type=dmg`;

    const winDownloadUrl =
      winData?.assets?.msi?.downloadUrl ||
      winData?.downloadUrl ||
      `${updaterBase}/api/v1/update/download?platform=win-x64&type=msi`;

    const result: DesktopReleasePayload = {
      enabled: settings.desktop_app?.enabled !== false,
      latestVersion,
      releaseNotes: macData?.releaseNotes || winData?.releaseNotes || fallback.releaseNotes,
      publishedAt: macData?.publishedAt || winData?.publishedAt || fallback.publishedAt,
      platforms: {
        mac: {
          name: "macOS",
          arch: "Apple Silicon (arm64)",
          version: macVersion,
          format: macData?.format || "dmg",
          downloadUrl: macDownloadUrl,
          publishedAt: macData?.publishedAt || fallback.platforms.mac.publishedAt,
        },
        windows: {
          name: "Windows",
          arch: "x64 Native",
          version: winVersion,
          format: winData?.format || "msi",
          downloadUrl: winDownloadUrl,
          publishedAt: winData?.publishedAt || fallback.platforms.windows.publishedAt,
        },
      },
    };

    appReleaseCache.set("latest", result);
    return result;
  } catch {
    appReleaseCache.set("latest", fallback);
    return fallback;
  }
}

async function getPublicSettings(db: PrismaClient): Promise<PublicSettingsPayload> {
  const cached = settingsCache.get("public");
  if (cached) return cached;

  const isDesktopAppEnabled = settings.desktop_app?.enabled !== false;
  const [stakingEnabled, ticketsEnabled] = await Promise.all([
    isStakingEnabled(db),
    isTicketsEnabled(db),
  ]);

  const panelDomain = skyport.getConfig().domain;
  const bannerConfig = getPromoBannersConfig(settings);
  const referralConfig = getReferralConfig(settings);
  const adsConfig = getAdsConfig(settings);

  const payload = schemas.publicSettingsResponse.parse({
    name: settings.website?.name || "Heliactyl",
    logo: settings.website?.logo || "https://i.imgur.com/gUUze6A.png",
    domain: settings.website?.domain,
    skyport: panelDomain,
    panelUrl: panelDomain,
    pterodactyl: panelDomain,
    features: {
      coinTransfer: settings.api?.client?.coins?.transfer?.enabled ?? true,
      boosts: settings.api?.client?.coins?.boosts?.enabled ?? true,
      staking: stakingEnabled,
      tickets: ticketsEnabled,
      desktopApp: isDesktopAppEnabled,
      christmasEffects: settings.seasonal?.christmas_effects === true,
      adventCalendar: settings.advent_calendar?.enabled === true,
      godPackVpnAccess: getPerkFlags().godPackVpnAccess,
      promoBanners: bannerConfig.enabled,
      referrals: referralConfig.enabled,
      referralGodPackReward: referralConfig.godPackReward.enabled,
      adsEnabled: adsConfig.enabled,
      adsOnPwa: adsConfig.enabled && adsConfig.enabledOnPwa,
    },
    desktopApp: {
      enabled: isDesktopAppEnabled,
      updaterUrl: settings.desktop_app?.updater_url || "",
    },
    promotions: {
      banners: {
        enabled: bannerConfig.enabled,
        ramWarningEnabled: bannerConfig.ramWarningEnabled,
        ramThresholdPercent: bannerConfig.ramThresholdPercent,
        renewalPromptEnabled: bannerConfig.renewalPromptEnabled,
        veteranAccountDays: bannerConfig.veteranAccountDays,
      },
    },
    referrals: {
      enabled: referralConfig.enabled,
      referrerCoins: referralConfig.referrerCoins,
      claimerCoins: referralConfig.claimerCoins,
      godPackReward: {
        enabled: referralConfig.godPackReward.enabled,
        requiredReferrals: referralConfig.godPackReward.requiredReferrals,
        trialDays: referralConfig.godPackReward.trialDays,
        discountPercent: referralConfig.godPackReward.discountPercent,
        promoCodeValidDays: referralConfig.godPackReward.promoCodeValidDays,
      },
    },
  } satisfies PublicSettingsPayload);
  settingsCache.set("public", payload);
  return payload;
}

export const HeliactylModule = {
  name: "API v5",
  version: "1.6.1",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Core API v5 module integrated with Skyport Panel v1",
  author: {
    name: "Matt James",
    email: "me@ether.pizza",
    url: "https://ether.pizza",
  },
  contributors: [
    { name: "achul123", email: "achul123@users.noreply.github.com", url: "https://github.com/achul123" },
    {
      name: "aachul123",
      email: "ludo@overnode.fr",
      url: "https://achul123.pages.dev/",
    },
    {
      name: "Pandev22",
      email: "matheus@overnode.fr",
      url: "https://github.com/Pandev22",
    },
  ],
  dependencies: [],
  permissions: [],
  routes: [],
  config: {},
  hooks: [],
  tags: ["core"],
  license: "MIT",
};

interface TargetBody {
  target: string;
}

interface CoinsBody {
  target: string;
  action: "add" | "remove" | "set";
  amount: string | number;
  reason?: string;
  moderator: string;
}

interface ResourcesBody {
  target: string;
  action: "add" | "remove" | "set";
  reason?: string;
  cpu?: string | number | null;
  ram?: string | number | null;
  disk?: string | number | null;
  servers?: string | number | null;
  moderator: string;
}

interface BanBody {
  target: string;
  reason: string;
  moderator: string;
  moderatorId?: string;
}

interface UnbanBody {
  target: string;
  reason?: string;
  moderator: string;
}

interface ServerInfoBody {
  serverId: string | number;
  reason?: string;
  moderator?: string;
}

interface ServerControlBody {
  serverId: string | number;
  action: "start" | "stop" | "restart" | "kill";
  reason?: string;
  moderator?: string;
}

/* Module */
export async function load(app: Express, db: PrismaClient): Promise<void> {
  const authz = createAuthz(db as unknown as AuthzDb);

  app.get("/api/v5/state", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    try {
      const authReq = req as unknown as AuthzRequest;
      if (!authz.hasUserSession(authReq)) {
        return res.status(401).json({
          authenticated: false,
          message: "Not authenticated",
        });
      }

      // Check if 2FA verification is pending
      const twoFactorPending = Boolean(authReq.session?.twoFactorPending);

      // Get user data
      const userData = authz.getSessionUser(authReq);
      if (!userData) {
        return res.status(401).json({
          authenticated: false,
          message: "Not authenticated",
        });
      }
      const userId = String(userData.id);

      // Get 2FA status
      const user = await db.user.findUnique({
        where: { id: userId },
        select: {
          twoFactorEnabled: true,
          isBanned: true,
          banReason: true,
          bannedAt: true,
          bannedByUserId: true,
          bannedByUsername: true,
        },
      });
      const twoFactorEnabled = user?.twoFactorEnabled || false;
      const banned = user?.isBanned === true;
      const userPerms = await authz.getUserPermissions(authReq);
      const adsConfig = getAdsConfig();
      let adStatus: UserAdStatus = { adFree: false, adFreeReason: null };
      if (!twoFactorPending && adsConfig.enabled) {
        adStatus = await resolveUserAdStatus(
          db as unknown as AdsExemptionDb,
          userId,
          {
            config: adsConfig,
            isRootAdmin: userPerms.isRootAdmin,
          },
        ).catch(() => ({ adFree: false, adFreeReason: null }));
      }

      // Return authentication state
      return res.json({
        authenticated: !twoFactorPending,
        twoFactorPending,
        twoFactorEnabled,
        banned,
        ban: banned ? authz.buildBanPayload(user as unknown as Parameters<typeof authz.buildBanPayload>[0]) : null,
        admin: userPerms.isRootAdmin,
        permissions: userPerms.permissions,
        roles: userPerms.roles,
        adFree: adStatus.adFree,
        adFreeReason: adStatus.adFreeReason,
        site_name: settings.website?.name || "Heliactyl",
        user: {
          id: userData.id,
          username: userData.username,
          email: userData.email,
        },
      });
    } catch (error) {
      console.error("Error in auth state check:", error);
      return res.status(500).json({
        authenticated: false,
        message: "Internal server error",
      });
    }
  });

  app.locals.invalidatePublicSettingsCache = () => {
    settingsCache.delete("public");
  };

  app.get("/api/v5/settings", validate(schemas.emptyPayload, "query"), async (_req: Request, res: Response) => {
    res.json(await getPublicSettings(db));
  });

  app.get("/api/v5/skyport/health", validate(schemas.emptyPayload, "query"), async (_req: Request, res: Response) => {
    try {
      const health = await skyport.health();
      res.json({ ok: true, skyport: health });
    } catch (error) {
      const err = extractSkyportError(error);
      res.status(502).json({ ok: false, error: err.message });
    }
  });

  app.get("/api/v5/app/latest", validate(schemas.emptyPayload, "query"), async (_req: Request, res: Response) => {
    const isAppEnabled = settings.desktop_app?.enabled !== false;
    if (!isAppEnabled) {
      const appName = `${settings.website?.name || "Heliactyl"} Desktop`;
      return res.json({
        enabled: false,
        message: `${appName} is disabled in configuration.`,
      });
    }

    const releaseInfo = await fetchLatestAppRelease();
    return res.json(releaseInfo);
  });

  app.get(
    "/api/v5/app/download/:platform",
    validate(schemas.platformParam, "params"),
    async (req: Request, res: Response) => {
      const isAppEnabled = settings.desktop_app?.enabled !== false;
      if (!isAppEnabled) {
        const appName = `${settings.website?.name || "Heliactyl"} Desktop`;
        return res.status(403).json({ error: `${appName} download is disabled.` });
      }

      const rawPlatform = String(req.params.platform || "").toLowerCase();
      const updaterBase = normalizeUpdaterBase(settings.desktop_app?.updater_url);

      if (!updaterBase) {
        return res.status(503).json({ error: "Desktop app updater URL is not configured in config.toml." });
      }

      if (rawPlatform === "mac" || rawPlatform === "macos" || rawPlatform === "darwin") {
        return res.redirect(`${updaterBase}/api/v1/update/download?platform=darwin-arm64&type=dmg`);
      }

      if (rawPlatform === "win" || rawPlatform === "windows" || rawPlatform === "win-x64") {
        return res.redirect(`${updaterBase}/api/v1/update/download?platform=win-x64&type=msi`);
      }

      return res.status(400).json({ error: "Invalid platform. Use 'mac' or 'windows'." });
    }
  );

  app.get("/api/v5/resources", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    try {
      const authReq = req as unknown as AuthzRequest;
      if (!authz.hasUserSession(authReq)) {
        return res.status(401).json({
          error: "Not authenticated",
        });
      }

      const sessionUser = authz.getSessionUser(authReq);
      if (!sessionUser) {
        return res.status(401).json({ error: "Not authenticated" });
      }
      const userId = String(sessionUser.id);
      const user = await db.user.findUnique({
        where: { id: userId },
        select: {
          packageName: true,
          extraRam: true,
          extraDisk: true,
          extraCpu: true,
          extraServers: true,
        },
      });

      const packageKey = user?.packageName || settings.api?.client?.packages?.default || "default";
      const packageConfig =
        settings.api?.client?.packages?.list?.[packageKey] ||
        settings.api?.client?.packages?.list?.default || {
          ram: 0,
          disk: 0,
          cpu: 0,
          servers: 0,
        };

      const allowed = {
        ram: (packageConfig.ram ?? 0) + (user?.extraRam ?? 0),
        disk: (packageConfig.disk ?? 0) + (user?.extraDisk ?? 0),
        cpu: (packageConfig.cpu ?? 0) + (user?.extraCpu ?? 0),
        servers: (packageConfig.servers ?? 0) + (user?.extraServers ?? 0),
      };

      let current = {
        ram: 0,
        disk: 0,
        cpu: 0,
        servers: 0,
      };

      try {
        const pteroUser = await cache.getOrSet(
          `ptero:user:${userId}:servers`,
          () => getPteroUser(userId, db),
          15
        );
        const ownedServers = pteroUser?.attributes?.relationships?.servers?.data ?? [];

        current = ownedServers.reduce((totals, server) => {
          const limits = server?.attributes?.limits ?? { memory: 0, disk: 0, cpu: 0 };

          return {
            ram: totals.ram + (limits.memory ?? 0),
            disk: totals.disk + (limits.disk ?? 0),
            cpu: totals.cpu + (limits.cpu ?? 0),
            servers: totals.servers + 1,
          };
        }, current);
      } catch (error: unknown) {
        console.error("Error fetching current resource usage for /api/v5/resources:", getErrorMessage(error));
      }

      const remaining = {
        ram: Math.max(allowed.ram - current.ram, 0),
        disk: Math.max(allowed.disk - current.disk, 0),
        cpu: Math.max(allowed.cpu - current.cpu, 0),
        servers: Math.max(allowed.servers - current.servers, 0),
      };

      const limits = {
        ram: allowed.ram,
        disk: allowed.disk,
        cpu: allowed.cpu,
        servers: allowed.servers,
      };

      return res.json({
        package: packageKey,
        allowed,
        remaining,
        current,
        limits,
      });
    } catch (error) {
      console.error("Error in /api/v5/resources:", error);
      return res.status(500).json({
        error: "Internal server error",
      });
    }
  });

  app.get("/api/coins", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    const authReq = req as unknown as AuthzRequest;
    if (!authz.hasUserSession(authReq)) {
      return res.status(401).json({
        error: "Not authenticated",
      });
    }
    const sessionUser = authz.getSessionUser(authReq);
    if (!sessionUser) {
      return res.status(401).json({ error: "Not authenticated" });
    }
    const userId = String(sessionUser.id);
    const user = await db.user.findUnique({
      where: { id: userId },
      select: { coins: true },
    });
    const coins = user?.coins || 0;
    return res.json({
      coins,
      index: 0,
    });
  });

  // User
  app.get("/api/user", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    const authReq = req as unknown as AuthzRequest;
    if (!authz.hasUserSession(authReq)) {
      return res.status(401).json({
        error: "Not authenticated",
      });
    }
    return res.json(authz.getSessionUser(authReq));
  });

  app.get("/api/remote/user", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    const authReq = req as unknown as AuthzRequest;
    if (!authz.hasPanelSession(authReq)) {
      return res.status(401).json({
        error: "Not authenticated",
      });
    }
    const panelUser = authz.getPanelUser(authReq);
    if (!panelUser) {
      return res.status(401).json({ error: "Not authenticated" });
    }
    return res.json({
      user: {
        Id: panelUser.id,
        Username: panelUser.username || panelUser.name,
        Name: panelUser.name || panelUser.username,
        Email: panelUser.email,
      },
      Index: 0,
    });
  });

  // Consolidated init endpoint - replaces 5+ separate calls on page load
  app.get("/api/v5/init", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    try {
      const authReq = req as unknown as AuthzRequest;
      if (!authz.hasUserSession(authReq)) {
        return res.status(401).json({
          authenticated: false,
          message: "Not authenticated",
        });
      }

      const userData = authz.getSessionUser(authReq);
      if (!userData) {
        return res.status(401).json({
          authenticated: false,
          message: "Not authenticated",
        });
      }
      const panelUser = authz.getPanelUser(authReq);
      const userId = String(userData.id);
      const twoFactorPending = Boolean(authReq.session?.twoFactorPending);

      const panelEmailOrUsername =
        typeof panelUser?.email === "string"
          ? panelUser.email
          : typeof panelUser?.username === "string"
            ? panelUser.username
            : undefined;

      const [userRecord, subuserServersFromPanel, subuserServersFromUserId] = await Promise.all([
        db.user.findUnique({
          where: { id: userId },
          select: {
            twoFactorEnabled: true,
            coins: true,
            skyportId: true,
            discordId: true,
            createdAt: true,
          },
        }),
        panelUser
          ? db.subuserServer.findMany({
              where: {
                OR: [
                  { user: { panelUsername: panelEmailOrUsername } },
                  { user: { email: (typeof panelUser.email === "string" ? panelUser.email : undefined) || userData.email } },
                ],
                source: "subuser",
              },
            })
          : Promise.resolve([]),
        panelUser
          ? db.subuserServer.findMany({
              where: { userId, source: "subuser" },
            })
          : Promise.resolve([]),
      ]);

      const twoFactorEnabled = userRecord?.twoFactorEnabled || false;
      const coins = userRecord?.coins || 0;
      const isAdmin = await authz.getAdminStatus(authReq);

      let servers: AdaptedApplicationServer[] = [];
      let subuserServers: Awaited<ReturnType<typeof db.subuserServer.findMany>> = [];
      try {
        const user = await cache.getOrSet(
          `ptero:user:${userId}:servers`,
          () => getPteroUser(userId, db),
          15
        );
        if (user?.attributes?.relationships?.servers?.data) {
          servers = user.attributes.relationships.servers.data;
        }
      } catch {
        // Non-blocking fallback
      }

      if (panelUser) {
        const panelSubs = subuserServersFromPanel || [];
        const localSubs = subuserServersFromUserId || [];
        const serverIds = new Set(panelSubs.map((s) => s.serverId));
        subuserServers = [...panelSubs];
        localSubs.forEach((s) => {
          if (!serverIds.has(s.serverId)) {
            subuserServers.push(s);
            serverIds.add(s.serverId);
          }
        });
      }

      const userPerms = await authz.getUserPermissions(authReq);
      const userDataRecord = userData as unknown as { global_name?: string };
      const panelEmail = typeof panelUser?.email === "string" ? panelUser.email : undefined;

      return res.json({
        state: {
          authenticated: !twoFactorPending,
          twoFactorPending,
          twoFactorEnabled,
          site_name: settings.website?.name || "Heliactyl",
        },
        user: {
          id: userData.id,
          username: userData.username,
          email: userData.email,
          global_name: userDataRecord.global_name || userData.username,
          skyportEmail: panelEmail || userData.email,
          pterodactylEmail: panelEmail || userData.email,
          createdAt: userRecord?.createdAt ? userRecord.createdAt.toISOString() : null,
        },
        coins,
        admin: isAdmin,
        permissions: userPerms.permissions,
        roles: userPerms.roles,
        settings: await getPublicSettings(db),
        servers,
        subuserServers,
      });
    } catch (error) {
      console.error("Error in /api/v5/init:", error);
      return res.status(500).json({
        authenticated: false,
        message: "Internal server error",
      });
    }
  });

  const apiKey = settings.api?.client?.api?.code || "YOUR_API_KEY";

  async function resolveSkyportServer(
    serverIdInput: string | number
  ): Promise<SkyportResourceEnvelope<SkyportApplicationServerAttributes> | null> {
    const raw = String(serverIdInput || "").trim();
    if (!raw) return null;

    if (/^\d+$/.test(raw)) {
      try {
        const srv = await skyport.application.servers.get(raw);
        return srv;
      } catch (err: unknown) {
        if (extractSkyportError(err).status === 404) {
          return null;
        }
        throw err;
      }
    }

    const all = await skyport.application.servers.listAll({ include: "node,cargo,allocation" });
    return (
      all.find(
        (s) =>
          String(s.attributes.id) === raw ||
          s.attributes.name.toLowerCase() === raw.toLowerCase()
      ) || null
    );
  }

  // Authentication middleware for API keys
  const authenticateApiKey = (req: Request, res: Response, next: NextFunction) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({ error: "Unauthorized: Missing API Key" });
    }
    const token = authHeader.split(" ")[1];
    if (token !== apiKey || apiKey === "YOUR_API_KEY") {
      return res.status(403).json({ error: "Forbidden: Invalid API Key" });
    }
    return next();
  };

  // Helper to resolve user
  async function resolveUser(target: string | number) {
    if (!target) return null;
    const targetStr = String(target);
    const mentionMatch = targetStr.match(/^<@!?(\d+)>$/);
    const idToSearch = mentionMatch ? mentionMatch[1] : targetStr;

    let user = await db.user.findFirst({
      where: {
        OR: [
          { discordId: idToSearch },
          { username: idToSearch },
          { email: idToSearch },
          { id: idToSearch },
        ],
      },
    });

    if (!user && /^\d+$/.test(idToSearch)) {
      const panelUserId = Number.parseInt(idToSearch, 10);
      if (panelUserId >= 1 && panelUserId <= 2147483647) {
        user = await db.user.findUnique({
          where: { skyportId: panelUserId },
        });
      }
    }

    return user;
  }

  // 1. Get User Info
  app.post("/api/v5/user/info", authenticateApiKey, validate(schemas.apiV5UserInfo), async (req: Request, res: Response) => {
    try {
      const { target } = req.body as TargetBody;
      const user = await resolveUser(target);
      if (!user) return res.status(404).json({ error: "User not found" });

      const {
        password: _password,
        twoFactorSecret: _twoFactorSecret,
        backupCodes: _backupCodes,
        discordAccessToken: _discordAccessToken,
        discordRefreshToken: _discordRefreshToken,
        sftpPassword: _sftpPassword,
        ...sanitizedUser
      } = user;

      return res.json(sanitizedUser);
    } catch (error) {
      console.error(error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // 2. Modify User Coins
  app.post("/api/v5/user/coins", authenticateApiKey, validate(schemas.apiV5UserCoins), async (req: Request, res: Response) => {
    try {
      const { target, action, amount, reason, moderator } = req.body as CoinsBody;
      const user = await resolveUser(target);
      if (!user) return res.status(404).json({ error: "User not found" });

      const parsedAmount = Number.parseInt(String(amount), 10);
      if (Number.isNaN(parsedAmount) || parsedAmount < 0) {
        return res.status(400).json({ error: "Amount must be a non-negative integer" });
      }

      const oldCoins = user.coins;
      let newCoins = oldCoins;

      if (action === "add") {
        newCoins = oldCoins + parsedAmount;
      } else if (action === "remove") {
        newCoins = Math.max(0, oldCoins - parsedAmount);
      } else if (action === "set") {
        newCoins = parsedAmount;
      }

      const updatedUser = await db.user.update({
        where: { id: user.id },
        data: { coins: newCoins },
      });

      await db.transaction.create({
        data: {
          userId: user.id,
          type: action === "add" ? "earn" : "spend",
          amount: action === "set" ? Math.abs(newCoins - oldCoins) : parsedAmount,
          description: `Modified via API client by ${moderator}${reason ? ` (Reason: ${reason})` : ""}`,
        },
      });

      log(
        "coins updated",
        `${moderator} updated coins from ${oldCoins} to ${newCoins} for user ${user.username} (ID: ${user.id})${reason ? ` - Reason: ${reason}` : ""}`
      );

      return res.json({ success: true, oldCoins, newCoins: updatedUser.coins, username: user.username });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // 3. Modify User Resources
  app.post(
    "/api/v5/user/resources",
    authenticateApiKey,
    validate(schemas.apiV5UserResources),
    async (req: Request, res: Response) => {
      try {
        const { target, action, reason, cpu, ram, disk, servers, moderator } = req.body as ResourcesBody;
        const user = await resolveUser(target);
        if (!user) return res.status(404).json({ error: "User not found" });

        let newCpu = user.extraCpu;
        let newRam = user.extraRam;
        let newDisk = user.extraDisk;
        let newServers = user.extraServers;

        const cpuVal = cpu !== undefined && cpu !== null ? Number.parseInt(String(cpu), 10) : null;
        const ramVal = ram !== undefined && ram !== null ? Number.parseInt(String(ram), 10) : null;
        const diskVal = disk !== undefined && disk !== null ? Number.parseInt(String(disk), 10) : null;
        const serversVal =
          servers !== undefined && servers !== null ? Number.parseInt(String(servers), 10) : null;

        if (
          (cpuVal !== null && Number.isNaN(cpuVal)) ||
          (ramVal !== null && Number.isNaN(ramVal)) ||
          (diskVal !== null && Number.isNaN(diskVal)) ||
          (serversVal !== null && Number.isNaN(serversVal))
        ) {
          return res.status(400).json({ error: "Resource values must be integers" });
        }

        if (action === "add") {
          newCpu += cpuVal || 0;
          newRam += ramVal || 0;
          newDisk += diskVal || 0;
          newServers += serversVal || 0;
        } else if (action === "remove") {
          newCpu = Math.max(0, newCpu - (cpuVal || 0));
          newRam = Math.max(0, newRam - (ramVal || 0));
          newDisk = Math.max(0, newDisk - (diskVal || 0));
          newServers = Math.max(0, newServers - (serversVal || 0));
        } else if (action === "set") {
          if (cpuVal !== null) newCpu = Math.max(0, cpuVal);
          if (ramVal !== null) newRam = Math.max(0, ramVal);
          if (diskVal !== null) newDisk = Math.max(0, diskVal);
          if (serversVal !== null) newServers = Math.max(0, serversVal);
        }

        const updatedUser = await db.user.update({
          where: { id: user.id },
          data: {
            extraCpu: newCpu,
            extraRam: newRam,
            extraDisk: newDisk,
            extraServers: newServers,
          },
        });

        await suspendIfNeeded(user.id, settings as AdminSettings, db);

        log(
          "resources updated",
          `${moderator} updated resources for ${user.username}: CPU ${newCpu}%, RAM ${newRam}MB, Disk ${newDisk}MB, Servers ${newServers}${reason ? ` - Reason: ${reason}` : ""}`
        );

        return res.json({
          success: true,
          username: user.username,
          oldResources: {
            cpu: user.extraCpu,
            ram: user.extraRam,
            disk: user.extraDisk,
            servers: user.extraServers,
          },
          newResources: {
            cpu: updatedUser.extraCpu,
            ram: updatedUser.extraRam,
            disk: updatedUser.extraDisk,
            servers: updatedUser.extraServers,
          },
        });
      } catch (error) {
        console.error(error);
        return res.status(500).json({ error: "Internal server error" });
      }
    }
  );

  // 4. Ban User
  app.post("/api/v5/user/ban", authenticateApiKey, validate(schemas.apiV5UserBan), async (req: Request, res: Response) => {
    try {
      const { target, reason, moderator, moderatorId } = req.body as BanBody;
      const user = await resolveUser(target);
      if (!user) return res.status(404).json({ error: "User not found" });

      await db.user.update({
        where: { id: user.id },
        data: {
          isBanned: true,
          banReason: reason,
          bannedAt: new Date(),
          bannedByUserId: moderatorId ?? null,
          bannedByUsername: moderator,
        },
      });

      if (user.skyportId) {
        await skyport.application.users.suspend(user.skyportId).catch((err: unknown) => {
          console.warn(
            `[Skyport] Could not suspend user #${user.skyportId} on ban:`,
            extractSkyportError(err).message
          );
        });
      }

      const appWithAfk = app as ExpressWithAfk;
      if (appWithAfk.afkManager) {
        appWithAfk.afkManager.disconnectUser(user.id, "banned");
      }

      await db.notification.create({
        data: {
          userId: user.id,
          action: "user:ban",
          name: `Account banned by ${moderator}: ${reason}`,
        },
      });

      log("user banned", `${moderator} banned ${user.username}: ${reason}`);

      return res.json({ success: true, username: user.username, reason });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // 5. Unban User
  app.post("/api/v5/user/unban", authenticateApiKey, validate(schemas.apiV5UserUnban), async (req: Request, res: Response) => {
    try {
      const { target, reason, moderator } = req.body as UnbanBody;
      const user = await resolveUser(target);
      if (!user) return res.status(404).json({ error: "User not found" });

      await db.user.update({
        where: { id: user.id },
        data: {
          isBanned: false,
          banReason: null,
          bannedAt: null,
          bannedByUserId: null,
          bannedByUsername: null,
        },
      });

      if (user.skyportId) {
        await skyport.application.users.unsuspend(user.skyportId).catch((err: unknown) => {
          console.warn(
            `[Skyport] Could not unsuspend user #${user.skyportId} on unban:`,
            extractSkyportError(err).message
          );
        });
      }

      // Clear the unbanned user's IP history to prevent immediate re-ban conflicts
      await db.ipHistory.deleteMany({
        where: { userId: user.id },
      });

      await db.notification.create({
        data: {
          userId: user.id,
          action: "user:unban",
          name: `Account unbanned by ${moderator}${reason ? `: ${reason}` : ""}`,
        },
      });

      log("user unbanned", `${moderator} unbanned ${user.username}${reason ? ` - Reason: ${reason}` : ""}`);

      return res.json({ success: true, username: user.username });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // 6. List User Servers
  app.post("/api/v5/server/list", authenticateApiKey, validate(schemas.apiV5ServerList), async (req: Request, res: Response) => {
    try {
      const { target } = req.body as TargetBody;
      const user = await resolveUser(target);
      if (!user) return res.status(404).json({ error: "User not found" });
      if (!user.skyportId) return res.status(400).json({ error: "User has no Skyport account linked" });

      const rawServers = await skyport.application.servers.listByUser(
        user.skyportId,
        "node,cargo,allocation"
      );
      const servers = await adaptApplicationServersWithContext(db, rawServers);

      return res.json({ username: user.username, servers });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // 7. Get Server Info
  app.post("/api/v5/server/info", authenticateApiKey, validate(schemas.apiV5ServerInfo), async (req: Request, res: Response) => {
    try {
      const { serverId } = req.body as ServerInfoBody;
      if (!serverId) return res.status(400).json({ error: "Missing serverId" });

      const rawServer = await resolveSkyportServer(serverId);
      if (!rawServer) return res.status(404).json({ error: "Server not found" });

      const adapted = await adaptApplicationServerWithContext(db, rawServer);
      if (!adapted) return res.status(404).json({ error: "Server not found" });
      const statusText = adapted.attributes.status || "offline";
      const liveStats = {
        current_state: statusText,
        is_suspended: adapted.attributes.suspended,
      };

      return res.json({ server: adapted.attributes, liveStats, statusText });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // 8. Control Server Power
  app.post(
    "/api/v5/server/control",
    authenticateApiKey,
    validate(schemas.apiV5ServerControl),
    async (req: Request, res: Response) => {
      try {
        const { serverId, action, reason, moderator } = req.body as ServerControlBody;
        if (!serverId) return res.status(400).json({ error: "Missing serverId" });

        const rawServer = await resolveSkyportServer(serverId);
        if (!rawServer) return res.status(404).json({ error: "Server not found" });

        const resolvedIdentifier = String(rawServer.attributes.id);
        if ((action === "start" || action === "restart") && (await isServerSuspended(db, resolvedIdentifier))) {
          return res.status(403).json({ error: "Server is suspended" });
        }

        if ((action === "start" || action === "restart") && (await isServerExpired(db, resolvedIdentifier))) {
          return res.status(403).json({ error: SERVER_EXPIRED_MESSAGE });
        }

        await skyport.client.servers.power(resolvedIdentifier, action);

        const mod = moderator || "API Client";
        log(
          "server_modified",
          `${mod} sent power signal **${action}** to server \`${resolvedIdentifier}\`${reason ? ` - Reason: ${reason}` : ""}`
        );

        return res.json({ success: true, identifier: resolvedIdentifier });
      } catch (error) {
        console.error(error);
        return res.status(500).json({ error: "Internal server error" });
      }
    }
  );

  app.post(
    "/api/v5/server/allocation/add",
    authenticateApiKey,
    validate(schemas.apiV5ServerInfo),
    async (req: Request, res: Response) => {
      try {
        const { serverId, reason, moderator } = req.body as ServerInfoBody;
        if (!serverId) return res.status(400).json({ error: "Missing serverId" });

        const rawServer = await resolveSkyportServer(serverId);
        if (!rawServer) return res.status(404).json({ error: "Server not found" });

        const resolvedIdentifier = String(rawServer.attributes.id);
        const response = await skyport.client.allocations.create(resolvedIdentifier);
        const attributes = adaptAllocation(response.attributes);

        const mod = moderator || "API Client";
        log(
          "server_modified",
          `${mod} added port ${attributes.port} to server \`${resolvedIdentifier}\`${reason ? ` - Reason: ${reason}` : ""}`
        );

        return res.json({
          success: true,
          identifier: resolvedIdentifier,
          allocation: {
            id: attributes.id,
            ip: attributes.ip,
            port: attributes.port,
            is_primary: attributes.is_primary,
            alias: attributes.alias,
          },
        });
      } catch (error: unknown) {
        const err = extractSkyportError(error);
        console.error("Error adding allocation:", err.message);
        return res.status(err.status >= 400 && err.status < 500 ? err.status : 500).json({
          error: "Failed to add allocation",
          details: err.message,
        });
      }
    }
  );

  // Delete Server
  app.post(
    "/api/v5/server/delete",
    authenticateApiKey,
    validate(schemas.apiV5ServerInfo),
    async (req: Request, res: Response) => {
      try {
        const { serverId, reason, moderator } = req.body as ServerInfoBody;
        if (!serverId) return res.status(400).json({ error: "Missing serverId" });

        const rawServer = await resolveSkyportServer(serverId);
        if (!rawServer) return res.status(404).json({ error: "Server not found" });

        const internalId = rawServer.attributes.id;
        const resolvedIdentifier = String(internalId);

        await skyport.application.servers.delete(internalId);

        try {
          await clearServerSuspension(db, resolvedIdentifier);
        } catch (suspError) {
          console.error("Failed to clear server suspension:", suspError);
        }

        try {
          await removeServerSubdomains(db, [resolvedIdentifier]);
        } catch (subdomainError) {
          console.error("Failed to remove server subdomains:", subdomainError);
        }

        try {
          await removeServerRenewal(db, {
            identifier: resolvedIdentifier,
            panelId: internalId,
          });
        } catch (renewalError) {
          console.error("Failed to remove server renewal:", renewalError);
        }

        try {
          await db.subuserServer.deleteMany({
            where: { serverId: resolvedIdentifier },
          });
        } catch (subuserError) {
          console.error("Failed to remove server subusers:", subuserError);
        }

        try {
          const owner = await db.user.findUnique({ where: { skyportId: rawServer.attributes.user_id } });
          if (owner) {
            await cache.del(`ptero:user:${owner.id}:servers`);
            await invalidateOwnershipCache(owner.id);
          }
        } catch (cacheErr) {
          console.error("Failed to invalidate owner server cache:", cacheErr);
        }

        const mod = moderator || "API Client";
        log(
          "server_deleted",
          `${mod} deleted server "${rawServer.attributes.name}" (${resolvedIdentifier}) - Reason: ${reason || "No reason specified"}`
        );

        return res.json({ success: true, identifier: resolvedIdentifier, name: rawServer.attributes.name });
      } catch (error: unknown) {
        const err = extractSkyportError(error);
        console.error("Error deleting server:", err.message);
        return res.status(500).json({
          error: "Failed to delete server",
          details: err.message,
        });
      }
    }
  );

  // 9. List Nodes
  app.post("/api/v5/node/list", authenticateApiKey, validate(schemas.emptyPayload), async (_req: Request, res: Response) => {
    try {
      const nodes = await skyport.application.nodes.listAll({ include: "location" });
      return res.json(nodes.map((n) => adaptNode(n)));
    } catch (error) {
      console.error(error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // 10. Platform Stats
  app.post("/api/v5/stats", authenticateApiKey, validate(schemas.emptyPayload), async (_req: Request, res: Response) => {
    try {
      const totalUsers = await db.user.count();
      const bannedUsers = await db.user.count({ where: { isBanned: true } });
      const totalCoinsRes = await db.user.aggregate({ _sum: { coins: true } });
      const totalCoins = totalCoinsRes._sum.coins || 0;

      return res.json({ totalUsers, bannedUsers, totalCoins });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });
}

export default { HeliactylModule, load };
