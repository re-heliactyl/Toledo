import crypto from "node:crypto";
import axios from "axios";
import express, { type Application, type Request, type Response } from "express";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import loadConfig, { type ToledoSettings } from "../handlers/config.ts";
import createAuthz, { type AuthzDb, type AuthzRequest } from "../handlers/authz.ts";
import { validate, schemas } from "../handlers/validate.ts";
import { getClientIp, type ClientIpRequest } from "../handlers/antiVpnAllowlist.ts";
import {
  getAdsConfig,
  getLootLabsSecrets,
  type AdsConfig,
  type LootLabsSecrets,
} from "../handlers/adsConfig.ts";
import {
  lootlabsStartRateLimit,
  lootlabsCallbackRateLimit,
} from "../handlers/rateLimit.ts";
import cache from "../handlers/cache.ts";
import { skyport } from "../handlers/skyportRuntime.ts";
import { isServerSuspended } from "../handlers/suspensions.ts";
import { findOwnedServer } from "./server/core.ts";

export const HeliactylModule = {
  name: "LootLabs",
  version: "1.0.0",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Server-verified LootLabs reward links for coins and server renewal extensions",
  author: {
    name: "pan_dev",
    email: "matheus@overnode.fr",
    url: "https://github.com/re-heliactyl",
  },
  dependencies: [],
  permissions: [],
  routes: [
    { path: "/api/ads/lootlabs/status", method: "GET", description: "Get LootLabs user quota and cooldown status" },
    { path: "/api/ads/lootlabs/start", method: "POST", description: "Create a LootLabs reward session and link" },
    { path: "/api/ads/lootlabs/callback", method: "GET", description: "Verify LootLabs completion postback (GET)" },
    { path: "/api/ads/lootlabs/callback", method: "POST", description: "Verify LootLabs completion postback (POST)" },
    { path: "/api/ads/lootlabs/session/:token", method: "GET", description: "Get LootLabs session status for current user" },
  ],
  config: {},
  hooks: [],
  tags: ["ads", "lootlabs", "monetization"],
  license: "MIT",
};

const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

export interface LootLabsLinkGeneratorInput {
  apiBaseUrl: string;
  apiToken: string;
  title: string;
  destinationUrl: string;
  token: string;
  tierId: number;
  numberOfTasks: number;
  theme: number;
  redirectLinkUrl: string;
}

export interface LootLabsModuleDeps {
  getAdsConfig?: () => AdsConfig;
  getSecrets?: () => LootLabsSecrets;
  getPanelDomain?: () => string;
  generateMonetizedUrl?: (input: LootLabsLinkGeneratorInput) => Promise<string>;
  checkServerOwnership?: (
    db: PrismaClient,
    userId: string,
    skyportId: number | null,
    serverId: string,
  ) => Promise<string | null>;
  restartServerIfStopped?: (db: PrismaClient, serverId: string) => Promise<void>;
}

function getStartOfToday(): Date {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

function sha256Hex(value: string | null | undefined): string | null {
  if (!value || !value.trim()) return null;
  return crypto.createHash("sha256").update(value.trim()).digest("hex");
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function computeLootLabsHmac(token: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(token).digest("hex");
}

function appendTrackingParams(rawUrl: string, token: string): string {
  const parsed = new URL(rawUrl);
  parsed.searchParams.set("unique_id", token);
  parsed.searchParams.set("subid", token);
  parsed.searchParams.set("click_id", token);
  return parsed.toString();
}

export async function defaultGenerateMonetizedUrl(
  input: LootLabsLinkGeneratorInput,
): Promise<string> {
  const headers = {
    Authorization: `Bearer ${input.apiToken}`,
    "Content-Type": "application/json",
  };

  if (input.redirectLinkUrl) {
    const response = await axios.post<{
      type?: string;
      message?: string;
      data?: string;
      encrypted_data?: string;
    }>(
      `${input.apiBaseUrl}/url_encryptor`,
      {
        destination_url: input.destinationUrl,
        url: input.destinationUrl,
      },
      { headers, timeout: 10000 },
    );

    const encrypted = response.data?.encrypted_data || response.data?.data;
    if (response.data?.type === "error" || !encrypted) {
      throw new Error(response.data?.message || "LootLabs url_encryptor returned an error");
    }

    const redirectUrl = new URL(input.redirectLinkUrl);
    redirectUrl.searchParams.set("data", encrypted);
    redirectUrl.searchParams.set("unique_id", input.token);
    redirectUrl.searchParams.set("subid", input.token);
    redirectUrl.searchParams.set("click_id", input.token);
    return redirectUrl.toString();
  }

  const response = await axios.post<{
    type?: string;
    loot_url?: string;
    url?: string;
    message?: string;
  }>(
    `${input.apiBaseUrl}/content_locker`,
    {
      title: input.title.slice(0, 30),
      url: input.destinationUrl,
      tier_id: input.tierId,
      number_of_tasks: input.numberOfTasks,
      theme: input.theme,
    },
    { headers, timeout: 10000 },
  );

  const lootUrl = response.data?.loot_url || response.data?.url;
  if (response.data?.type === "error" || !lootUrl) {
    throw new Error(response.data?.message || "LootLabs content_locker returned an error");
  }

  return appendTrackingParams(lootUrl, input.token);
}

async function defaultCheckServerOwnership(
  db: PrismaClient,
  userId: string,
  skyportId: number | null,
  serverId: string,
): Promise<string | null> {
  if (skyportId) {
    const owned = await findOwnedServer({ id: skyportId }, serverId).catch(() => null);
    if (owned?.attributes?.identifier) {
      return String(owned.attributes.identifier);
    }
  }

  const numericId = /^\d+$/.test(serverId) ? Number.parseInt(serverId, 10) : null;
  const renewalRow = await db.serverRenewal.findFirst({
    where: {
      userId,
      OR: [
        { serverId },
        ...(numericId !== null ? [{ panelId: numericId }] : []),
      ],
    },
    select: { serverId: true },
  });

  return renewalRow?.serverId ?? null;
}

async function defaultRestartServerIfStopped(
  db: PrismaClient,
  serverId: string,
): Promise<void> {
  const suspended = await isServerSuspended(db, serverId);
  if (suspended) return;
  try {
    await skyport.client.servers.power(serverId, "start");
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.warn(`[LOOTLABS] Could not restart renewed server ${serverId}:`, msg);
  }
}

function getBaseRedirectDomain(adsConfig: AdsConfig, req: Request, fallbackDomain: string): string {
  if (adsConfig.lootlabs.callbackBaseUrl) {
    return adsConfig.lootlabs.callbackBaseUrl.replace(/\/+$/, "");
  }
  if (fallbackDomain) {
    return fallbackDomain.replace(/\/+$/, "");
  }
  const proto = req.protocol || "https";
  const host = req.get("host") || "";
  return host ? `${proto}://${host}` : "";
}

function extractCallbackParams(req: Request): {
  token: string;
  secret: string;
  sig: string;
  wantsJson: boolean;
} {
  const query = (req.query ?? {}) as Record<string, unknown>;
  const body =
    req.body && typeof req.body === "object" && !Array.isArray(req.body)
      ? (req.body as Record<string, unknown>)
      : {};

  const pickString = (...values: unknown[]): string => {
    for (const v of values) {
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return "";
  };

  const authHeader = req.get("authorization") || "";
  const bearerSecret = authHeader.toLowerCase().startsWith("bearer ")
    ? authHeader.slice(7).trim()
    : "";

  const token = pickString(
    query.token,
    query.unique_id,
    query.subid,
    query.click_id,
    body.token,
    body.unique_id,
    body.subid,
    body.click_id,
  );
  const secret = pickString(
    query.secret,
    body.secret,
    req.get("x-lootlabs-secret"),
    req.get("x-postback-secret"),
    bearerSecret,
  );
  const sig = pickString(
    query.sig,
    body.sig,
    req.get("x-lootlabs-signature"),
  );

  const explicitFormat = pickString(query.format);
  const acceptsHtml = req.method === "GET" && req.accepts(["json", "html"]) === "html";
  const wantsJson = req.method === "POST" || explicitFormat === "json" || !acceptsHtml;

  return { token, secret, sig, wantsJson };
}

function verifyPostbackAuth(
  token: string,
  secret: string,
  sig: string,
  expectedSecret: string,
): boolean {
  if (!expectedSecret) return false;
  if (secret && constantTimeEquals(secret, expectedSecret)) {
    return true;
  }
  if (sig && token) {
    const expectedHmac = computeLootLabsHmac(token, expectedSecret);
    if (constantTimeEquals(sig.toLowerCase(), expectedHmac)) {
      return true;
    }
  }
  return false;
}

export async function load(
  app: Application,
  db: PrismaClient,
  deps: LootLabsModuleDeps = {},
): Promise<void> {
  const authz = createAuthz(db as unknown as AuthzDb);
  const resolveAdsConfig = deps.getAdsConfig ?? (() => getAdsConfig());
  const resolveSecrets = deps.getSecrets ?? getLootLabsSecrets;
  const resolvePanelDomain =
    deps.getPanelDomain ??
    (() => {
      try {
        const cfg = loadConfig("./config.toml") as ToledoSettings;
        return typeof cfg.website?.domain === "string" ? cfg.website.domain.trim() : "";
      } catch {
        return "";
      }
    });
  const generateMonetizedUrl = deps.generateMonetizedUrl ?? defaultGenerateMonetizedUrl;
  const checkServerOwnership = deps.checkServerOwnership ?? defaultCheckServerOwnership;
  const restartServerIfStopped = deps.restartServerIfStopped ?? defaultRestartServerIfStopped;

  async function computeUserQuota(userId: string, adsConfig: AdsConfig) {
    const now = new Date();
    const todayStart = getStartOfToday();

    const [completedToday, lastCompleted] = await Promise.all([
      db.lootLabsSession.count({
        where: {
          userId,
          status: "completed",
          completedAt: { gte: todayStart },
        },
      }),
      db.lootLabsSession.findFirst({
        where: {
          userId,
          status: "completed",
          completedAt: { not: null },
        },
        orderBy: { completedAt: "desc" },
        select: { completedAt: true },
      }),
    ]);

    const dailyLimit = adsConfig.lootlabs.dailyLimit;
    const remainingToday = Math.max(0, dailyLimit - completedToday);
    const cooldownMs = adsConfig.lootlabs.cooldownMinutes * MINUTE_MS;

    let cooldownRemainingSeconds = 0;
    let nextAvailableAt: string | null = null;

    if (lastCompleted?.completedAt && cooldownMs > 0) {
      const elapsedMs = now.getTime() - lastCompleted.completedAt.getTime();
      if (elapsedMs < cooldownMs) {
        const remainingMs = cooldownMs - elapsedMs;
        cooldownRemainingSeconds = Math.ceil(remainingMs / 1000);
        nextAvailableAt = new Date(lastCompleted.completedAt.getTime() + cooldownMs).toISOString();
      }
    }

    return {
      completedToday,
      dailyLimit,
      remainingToday,
      cooldownMinutes: adsConfig.lootlabs.cooldownMinutes,
      cooldownRemainingSeconds,
      nextAvailableAt,
    };
  }

  // GET /api/ads/lootlabs/status
  app.get(
    "/api/ads/lootlabs/status",
    validate(schemas.emptyPayload, "query"),
    async (req: Request, res: Response) => {
      const authReq = req as unknown as AuthzRequest;
      const sessionUser = authz.getSessionUser(authReq);
      if (!sessionUser?.id || authReq.session?.twoFactorPending) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      try {
        const userId = String(sessionUser.id);
        const adsConfig = resolveAdsConfig();
        const secrets = resolveSecrets();
        const enabled =
          adsConfig.enabled && adsConfig.lootlabs.enabled && Boolean(secrets.apiToken);

        const quota = await computeUserQuota(userId, adsConfig);

        res.setHeader("Cache-Control", "private, no-store");
        return res.json({
          enabled,
          rewardCoins: adsConfig.lootlabs.rewardCoins,
          dailyLimit: quota.dailyLimit,
          completedToday: quota.completedToday,
          remainingToday: quota.remainingToday,
          cooldownMinutes: quota.cooldownMinutes,
          cooldownRemainingSeconds: quota.cooldownRemainingSeconds,
          nextAvailableAt: quota.nextAvailableAt,
          allowServerRenewalReward: adsConfig.lootlabs.allowServerRenewalReward,
          renewalExtensionHours: adsConfig.lootlabs.renewalExtensionHours,
          blockedByAdblock:
            adsConfig.enabled &&
            adsConfig.antiAdblock.enabled &&
            adsConfig.antiAdblock.blockLootlabsIfAdblock,
        });
      } catch (error: unknown) {
        console.error("[LOOTLABS] Failed to get status:", error);
        return res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // POST /api/ads/lootlabs/start
  app.post(
    "/api/ads/lootlabs/start",
    lootlabsStartRateLimit,
    validate(schemas.lootlabsStart),
    async (req: Request, res: Response) => {
      const authReq = req as unknown as AuthzRequest;
      const sessionUser = authz.getSessionUser(authReq);
      if (!sessionUser?.id || authReq.session?.twoFactorPending) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      const userId = String(sessionUser.id);
      const { purpose, serverId } = req.body as {
        purpose: "coins" | "server_renewal";
        serverId?: string;
      };

      try {
        const adsConfig = resolveAdsConfig();
        const secrets = resolveSecrets();

        if (!adsConfig.enabled || !adsConfig.lootlabs.enabled) {
          return res.status(403).json({ error: "LootLabs rewards are currently disabled" });
        }
        if (!secrets.apiToken || !secrets.postbackSecret) {
          return res.status(503).json({ error: "LootLabs integration is not configured" });
        }

        const user = await db.user.findUnique({
          where: { id: userId },
          select: { id: true, isBanned: true, skyportId: true },
        });
        if (!user) {
          return res.status(401).json({ error: "Not authenticated" });
        }
        if (user.isBanned) {
          return res.status(403).json({ error: "Banned accounts cannot claim rewards" });
        }

        const baseUrl = getBaseRedirectDomain(adsConfig, req, resolvePanelDomain());
        if (!baseUrl) {
          return res.status(503).json({ error: "Callback base URL is not configured" });
        }

        let resolvedServerId: string | null = null;
        if (purpose === "server_renewal") {
          if (!adsConfig.lootlabs.allowServerRenewalReward) {
            return res.status(403).json({ error: "LootLabs server renewal rewards are disabled" });
          }
          if (!serverId) {
            return res.status(400).json({ error: "serverId is required for server_renewal" });
          }
          resolvedServerId = await checkServerOwnership(db, userId, user.skyportId, serverId);
          if (!resolvedServerId) {
            return res.status(403).json({ error: "You do not own this server" });
          }
        }

        const quota = await computeUserQuota(userId, adsConfig);
        if (quota.remainingToday <= 0) {
          return res.status(429).json({
            error: `Daily limit of ${quota.dailyLimit} LootLabs rewards reached`,
            code: "DAILY_LIMIT_REACHED",
          });
        }
        if (quota.cooldownRemainingSeconds > 0) {
          return res.status(429).json({
            error: `Please wait ${quota.cooldownRemainingSeconds} seconds before starting another task`,
            code: "COOLDOWN_ACTIVE",
            cooldownRemainingSeconds: quota.cooldownRemainingSeconds,
            nextAvailableAt: quota.nextAvailableAt,
          });
        }

        const now = new Date();
        // Expire any stale pending sessions for this user.
        await db.lootLabsSession.updateMany({
          where: {
            userId,
            status: "pending",
            expiresAt: { lte: now },
          },
          data: { status: "expired" },
        });

        const token = crypto.randomBytes(32).toString("hex");
        const expiresAt = new Date(
          now.getTime() + adsConfig.lootlabs.tokenTtlMinutes * MINUTE_MS,
        );
        const rewardCoins = purpose === "coins" ? adsConfig.lootlabs.rewardCoins : 0;
        const renewalExtensionHours =
          purpose === "server_renewal" ? adsConfig.lootlabs.renewalExtensionHours : 0;

        const clientIp = getClientIp(req as unknown as ClientIpRequest);
        const ipHash = sha256Hex(clientIp);
        const userAgentHash = sha256Hex(req.get("user-agent"));

        // Destination URL contains only the public session token (no secret or HMAC),
        // so bypassing the locker cannot forge server-to-server postback verification.
        const destinationUrl =
          purpose === "server_renewal" && resolvedServerId
            ? `${baseUrl}/server/${encodeURIComponent(resolvedServerId)}/overview?lootlabs_session=${token}`
            : `${baseUrl}/coins/daily?lootlabs_session=${token}`;

        const sessionRecord = await db.lootLabsSession.create({
          data: {
            token,
            userId,
            purpose,
            serverId: resolvedServerId,
            rewardCoins,
            renewalExtensionHours,
            status: "pending",
            ipHash,
            userAgentHash,
            expiresAt,
          },
        });

        let monetizedUrl: string;
        try {
          monetizedUrl = await generateMonetizedUrl({
            apiBaseUrl: adsConfig.lootlabs.apiBaseUrl,
            apiToken: secrets.apiToken,
            title: purpose === "server_renewal" ? "Extend Server Time" : "Claim Coin Reward",
            destinationUrl,
            token,
            tierId: adsConfig.lootlabs.tierId,
            numberOfTasks: adsConfig.lootlabs.numberOfTasks,
            theme: adsConfig.lootlabs.theme,
            redirectLinkUrl: adsConfig.lootlabs.redirectLinkUrl,
          });
        } catch (apiError: unknown) {
          await db.lootLabsSession
            .update({
              where: { id: sessionRecord.id },
              data: { status: "rejected" },
            })
            .catch(() => null);
          const msg = apiError instanceof Error ? apiError.message : String(apiError);
          console.error("[LOOTLABS] Failed to generate monetized link:", msg);
          return res.status(502).json({ error: "Failed to generate LootLabs task link" });
        }

        await db.lootLabsSession
          .update({
            where: { id: sessionRecord.id },
            data: { lootlabsLinkUrl: monetizedUrl },
          })
          .catch(() => null);

        return res.json({
          url: monetizedUrl,
          expiresAt: expiresAt.toISOString(),
          purpose,
          rewardCoins,
          renewalExtensionHours,
        });
      } catch (error: unknown) {
        console.error("[LOOTLABS] Failed to start session:", error);
        return res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // GET /api/ads/lootlabs/session/:token
  app.get(
    "/api/ads/lootlabs/session/:token",
    validate(schemas.lootlabsTokenParam, "params"),
    async (req: Request, res: Response) => {
      const authReq = req as unknown as AuthzRequest;
      const sessionUser = authz.getSessionUser(authReq);
      if (!sessionUser?.id || authReq.session?.twoFactorPending) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      try {
        const token = String(req.params.token);
        const session = await db.lootLabsSession.findUnique({
          where: { token },
          select: {
            id: true,
            userId: true,
            purpose: true,
            serverId: true,
            rewardCoins: true,
            renewalExtensionHours: true,
            status: true,
            expiresAt: true,
            completedAt: true,
          },
        });

        if (!session || session.userId !== String(sessionUser.id)) {
          return res.status(404).json({ error: "LootLabs session not found" });
        }

        const effectiveStatus =
          session.status === "pending" && session.expiresAt <= new Date()
            ? "expired"
            : session.status;

        res.setHeader("Cache-Control", "private, no-store");
        return res.json({
          status: effectiveStatus,
          purpose: session.purpose,
          serverId: session.serverId,
          rewardCoins: session.rewardCoins,
          renewalExtensionHours: session.renewalExtensionHours,
          expiresAt: session.expiresAt.toISOString(),
          completedAt: session.completedAt ? session.completedAt.toISOString() : null,
        });
      } catch (error: unknown) {
        console.error("[LOOTLABS] Failed to fetch session status:", error);
        return res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  async function handleLootLabsCallback(req: Request, res: Response) {
    try {
      const adsConfig = resolveAdsConfig();
      const secrets = resolveSecrets();
      if (!adsConfig.enabled || !adsConfig.lootlabs.enabled) {
        return res.status(403).json({ error: "LootLabs rewards are currently disabled" });
      }
      if (!secrets.postbackSecret) {
        return res.status(503).json({ error: "LootLabs postback secret is not configured" });
      }

      const { token, secret, sig, wantsJson } = extractCallbackParams(req);
      if (!token) {
        return res.status(400).json({ error: "Missing session token" });
      }

      if (!verifyPostbackAuth(token, secret, sig, secrets.postbackSecret)) {
        return res.status(403).json({ error: "Invalid postback verification" });
      }

      const now = new Date();
      type CallbackOutcome =
        | { kind: "not_found" }
        | {
            kind: "already_completed";
            purpose: string;
            serverId: string | null;
            rewardCoins: number;
            renewalExtensionHours: number;
          }
        | { kind: "expired" }
        | { kind: "rejected"; reason: string }
        | {
            kind: "completed";
            userId: string;
            purpose: string;
            serverId: string | null;
            rewardCoins: number;
            renewalExtensionHours: number;
            shouldRestartServer: boolean;
          };

      const outcome: CallbackOutcome = await db.$transaction(async (tx) => {
        const existing = await tx.lootLabsSession.findUnique({
          where: { token },
          include: {
            user: {
              select: { id: true, isBanned: true },
            },
          },
        });

        if (!existing) {
          return { kind: "not_found" };
        }

        if (existing.status === "completed") {
          return {
            kind: "already_completed",
            purpose: existing.purpose,
            serverId: existing.serverId,
            rewardCoins: existing.rewardCoins,
            renewalExtensionHours: existing.renewalExtensionHours,
          };
        }

        if (existing.status === "rejected") {
          return { kind: "rejected", reason: "Session rejected" };
        }

        if (existing.status !== "pending" || existing.expiresAt <= now) {
          if (existing.status === "pending") {
            await tx.lootLabsSession.updateMany({
              where: { id: existing.id, status: "pending" },
              data: { status: "expired" },
            });
          }
          return { kind: "expired" };
        }

        if (!existing.user || existing.user.isBanned) {
          await tx.lootLabsSession.updateMany({
            where: { id: existing.id, status: "pending" },
            data: { status: "rejected" },
          });
          return { kind: "rejected", reason: "User is banned" };
        }

        // Atomic status transition prevents race conditions and double-crediting.
        const claimed = await tx.lootLabsSession.updateMany({
          where: {
            id: existing.id,
            status: "pending",
            expiresAt: { gt: now },
          },
          data: {
            status: "completed",
            completedAt: now,
          },
        });

        if (claimed.count !== 1) {
          const refreshed = await tx.lootLabsSession.findUnique({
            where: { id: existing.id },
            select: { status: true },
          });
          if (refreshed?.status === "completed") {
            return {
              kind: "already_completed",
              purpose: existing.purpose,
              serverId: existing.serverId,
              rewardCoins: existing.rewardCoins,
              renewalExtensionHours: existing.renewalExtensionHours,
            };
          }
          return { kind: "expired" };
        }

        let shouldRestartServer = false;

        if (existing.purpose === "server_renewal") {
          if (!existing.serverId || existing.renewalExtensionHours <= 0) {
            return { kind: "rejected", reason: "Invalid renewal target" };
          }

          const currentRenewal = await tx.serverRenewal.findUnique({
            where: { serverId: existing.serverId },
          });

          const extensionMs = existing.renewalExtensionHours * HOUR_MS;
          if (currentRenewal) {
            const baseMs = Math.max(currentRenewal.expiresAt.getTime(), now.getTime());
            const nextExpiry = new Date(baseMs + extensionMs);
            shouldRestartServer = currentRenewal.isActive === false;
            await tx.serverRenewal.update({
              where: { serverId: existing.serverId },
              data: {
                expiresAt: nextExpiry,
                lastRenewedAt: now,
                expiredAt: null,
                isActive: true,
                renewalCount: { increment: 1 },
              },
            });
          } else {
            await tx.serverRenewal.create({
              data: {
                serverId: existing.serverId,
                userId: existing.userId,
                expiresAt: new Date(now.getTime() + extensionMs),
                lastRenewedAt: now,
                isActive: true,
                renewalCount: 1,
              },
            });
          }

          await tx.transaction.create({
            data: {
              userId: existing.userId,
              type: "lootlabs_renewal",
              amount: 0,
              description: `LootLabs server renewal (+${existing.renewalExtensionHours}h)`,
              externalId: `lootlabs:${existing.id}`,
              details: JSON.stringify({
                description: `LootLabs server renewal (+${existing.renewalExtensionHours}h)`,
                source: "lootlabs",
                sessionId: existing.id,
                serverId: existing.serverId,
                extensionHours: existing.renewalExtensionHours,
              }),
            },
          });
        } else {
          if (existing.rewardCoins > 0) {
            await tx.user.update({
              where: { id: existing.userId },
              data: {
                coins: { increment: existing.rewardCoins },
                totalCoinsEarned: { increment: existing.rewardCoins },
              },
            });
          }

          await tx.transaction.create({
            data: {
              userId: existing.userId,
              type: "lootlabs_reward",
              amount: existing.rewardCoins,
              description: `LootLabs task reward (+${existing.rewardCoins} coins)`,
              externalId: `lootlabs:${existing.id}`,
              details: JSON.stringify({
                description: `LootLabs task reward (+${existing.rewardCoins} coins)`,
                source: "lootlabs",
                sessionId: existing.id,
                rewardCoins: existing.rewardCoins,
              }),
            },
          });
        }

        return {
          kind: "completed",
          userId: existing.userId,
          purpose: existing.purpose,
          serverId: existing.serverId,
          rewardCoins: existing.rewardCoins,
          renewalExtensionHours: existing.renewalExtensionHours,
          shouldRestartServer,
        };
      });

      if (outcome.kind === "not_found") {
        return res.status(404).json({ error: "LootLabs session not found" });
      }
      if (outcome.kind === "expired") {
        return res.status(410).json({ error: "LootLabs session expired", code: "SESSION_EXPIRED" });
      }
      if (outcome.kind === "rejected") {
        return res.status(403).json({ error: outcome.reason, code: "SESSION_REJECTED" });
      }

      if (outcome.kind === "completed" && outcome.purpose === "server_renewal" && outcome.serverId) {
        if (outcome.shouldRestartServer) {
          await restartServerIfStopped(db, outcome.serverId);
        }
        await cache.del(`ptero:user:${outcome.userId}:servers`).catch(() => null);
      }

      if (!wantsJson) {
        const baseUrl = getBaseRedirectDomain(adsConfig, req, resolvePanelDomain());
        const redirectTarget =
          outcome.purpose === "server_renewal" && outcome.serverId
            ? `${baseUrl}/server/${encodeURIComponent(outcome.serverId)}/overview?lootlabs=success&hours=${outcome.renewalExtensionHours}`
            : `${baseUrl}/coins/daily?lootlabs=success&coins=${outcome.rewardCoins}`;
        return res.redirect(302, redirectTarget);
      }

      return res.json({
        success: true,
        status: "completed",
        alreadyCompleted: outcome.kind === "already_completed",
        purpose: outcome.purpose,
        serverId: outcome.serverId,
        rewardCoins: outcome.rewardCoins,
        renewalExtensionHours: outcome.renewalExtensionHours,
      });
    } catch (error: unknown) {
      console.error("[LOOTLABS] Callback processing error:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  }

  // GET & POST /api/ads/lootlabs/callback
  app.get(
    "/api/ads/lootlabs/callback",
    lootlabsCallbackRateLimit,
    validate(schemas.lootlabsCallbackQuery, "query"),
    handleLootLabsCallback,
  );

  app.post(
    "/api/ads/lootlabs/callback",
    lootlabsCallbackRateLimit,
    express.urlencoded({ extended: false }),
    validate(schemas.lootlabsCallbackQuery, "query"),
    validate(schemas.lootlabsCallbackBody, "body"),
    handleLootLabsCallback,
  );
}

export default { HeliactylModule, load };
