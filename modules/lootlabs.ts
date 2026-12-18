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
import { findOwnedServer, invalidateOwnershipCache } from "./server/core.ts";

export const HeliactylModule = {
  name: "LootLabs",
  version: "1.0.0",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Server-verified LootLabs reward links for coins and server renewal extensions",
  author: {
    name: "Pandev22",
    email: "matheus@overnode.fr",
    url: "https://github.com/pandev22",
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

function getStartOfToday(now = new Date()): Date {
  // Use a single UTC boundary across all application instances.
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

function hmacSha256Hex(value: string | null | undefined, secret: string): string | null {
  if (!value || !value.trim() || !secret) return null;
  return crypto.createHmac("sha256", secret).update(value.trim()).digest("hex");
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

function parseSafeHttpUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl);
    if (
      (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
      parsed.username ||
      parsed.password
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function isAllowedLootLabsTaskUrl(rawUrl: string, adsConfig: AdsConfig): boolean {
  const parsed = parseSafeHttpUrl(rawUrl);
  if (!parsed || parsed.protocol !== "https:") return false;

  const hostname = parsed.hostname.toLowerCase();
  const allowedHosts = new Set(["loot-link.com", "www.loot-link.com", "lootlabs.gg"]);
  for (const configuredUrl of [
    adsConfig.lootlabs.apiBaseUrl,
    adsConfig.lootlabs.redirectLinkUrl,
  ]) {
    if (!configuredUrl) continue;
    try {
      const configured = new URL(configuredUrl);
      if (configured.protocol === "https:") {
        allowedHosts.add(configured.hostname.toLowerCase());
      }
    } catch {
      // Invalid optional configuration is ignored; the final URL must still match.
    }
  }

  return allowedHosts.has(hostname) || hostname.endsWith(".lootlabs.gg");
}

function appendTrackingParams(rawUrl: string, token: string): string {
  const parsed = parseSafeHttpUrl(rawUrl);
  if (!parsed) {
    throw new Error("LootLabs returned an unsafe task URL");
  }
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
    if (
      response.data?.type === "error" ||
      typeof encrypted !== "string" ||
      !encrypted
    ) {
      throw new Error(response.data?.message || "LootLabs url_encryptor returned an error");
    }

    const redirectUrl = parseSafeHttpUrl(input.redirectLinkUrl);
    if (!redirectUrl) {
      throw new Error("Invalid LootLabs redirect URL");
    }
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
  if (
    response.data?.type === "error" ||
    typeof lootUrl !== "string" ||
    !lootUrl
  ) {
    throw new Error(response.data?.message || "LootLabs content_locker returned an error");
  }

  return appendTrackingParams(lootUrl, input.token);
}

async function defaultCheckServerOwnership(
  _db: PrismaClient,
  _userId: string,
  skyportId: number | null,
  serverId: string,
): Promise<string | null> {
  // A local renewal row is not proof of current ownership after a server
  // transfer. Require live Skyport verification for every renewal.
  if (!skyportId) return null;
  // Renewal authorization must not rely on a stale ownership cache entry.
  await invalidateOwnershipCache(skyportId);
  const owned = await findOwnedServer({ id: skyportId }, serverId);
  return owned?.attributes?.identifier ? String(owned.attributes.identifier) : null;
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

function getBaseRedirectDomain(adsConfig: AdsConfig, fallbackDomain: string): string {
  const configuredBase = adsConfig.lootlabs.callbackBaseUrl || fallbackDomain;
  if (!configuredBase) return "";

  const parsed = parseSafeHttpUrl(configuredBase);
  if (!parsed) return "";

  // Callback bases are origin/path only. Never derive them from the Host header,
  // and discard query/fragment components that could produce an unsafe redirect.
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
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

  async function computeUserQuota(
    userId: string,
    adsConfig: AdsConfig,
    dbClient: Pick<PrismaClient, "lootLabsSession"> = db,
    now = new Date(),
  ) {
    const todayStart = getStartOfToday(now);

    const completedToday = await dbClient.lootLabsSession.count({
      where: {
        userId,
        status: "completed",
        completedAt: { gte: todayStart },
      },
    });
    const lastCompleted = await dbClient.lootLabsSession.findFirst({
      where: {
        userId,
        status: "completed",
        completedAt: { not: null },
      },
      orderBy: { completedAt: "desc" },
      select: { completedAt: true },
    });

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
          adsConfig.enabled &&
          adsConfig.lootlabs.enabled &&
          Boolean(secrets.apiToken && secrets.postbackSecret);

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
    validate(schemas.lootlabsStart, "body"),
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

        const baseUrl = getBaseRedirectDomain(adsConfig, resolvePanelDomain());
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
        // HMAC avoids storing a trivially reversible unsalted hash of a client IP.
        const ipHash = hmacSha256Hex(clientIp, secrets.postbackSecret);
        const userAgentHash = hmacSha256Hex(req.get("user-agent"), secrets.postbackSecret);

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
          if (!isAllowedLootLabsTaskUrl(monetizedUrl, adsConfig)) {
            throw new Error("LootLabs generator returned an unsafe URL");
          }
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
      res.setHeader("Cache-Control", "no-store");

      // Fetch the session state before starting the transaction. The external
      // Skyport ownership check must not run while holding the per-user write lock.
      const sessionHint = await db.lootLabsSession.findUnique({
        where: { token },
        include: {
          user: {
            select: { id: true, isBanned: true, skyportId: true },
          },
        },
      });
      if (!sessionHint) {
        return res.status(404).json({ error: "LootLabs session not found" });
      }

      let verifiedRenewalServerId: string | null = null;
      let renewalOwnershipError: "invalid" | "unavailable" | null = null;
      if (
        sessionHint.purpose === "server_renewal" &&
        sessionHint.serverId &&
        sessionHint.status === "pending" &&
        sessionHint.expiresAt > now &&
        sessionHint.user &&
        !sessionHint.user.isBanned
      ) {
        try {
          const ownedServerId = await checkServerOwnership(
            db,
            sessionHint.userId,
            sessionHint.user.skyportId,
            sessionHint.serverId,
          );
          if (ownedServerId === sessionHint.serverId) {
            verifiedRenewalServerId = ownedServerId;
          } else {
            renewalOwnershipError = "invalid";
          }
        } catch {
          renewalOwnershipError = "unavailable";
        }
      }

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
        | { kind: "ownership_unavailable" }
        | { kind: "ownership_invalid" }
        | { kind: "daily_limit"; dailyLimit: number; remainingToday: number }
        | {
            kind: "cooldown";
            cooldownRemainingSeconds: number;
            nextAvailableAt: string | null;
          }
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
        // A no-op increment acquires the user row write lock on both supported
        // databases. It does not change the balance; it only orders quota checks.
        await tx.user.update({
          where: { id: sessionHint.userId },
          data: { coins: { increment: 0 } },
        });

        const existing = await tx.lootLabsSession.findUnique({
          where: { token },
          include: {
            user: {
              select: { id: true, isBanned: true, skyportId: true },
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

        if (existing.purpose === "server_renewal" && existing.serverId) {
          if (renewalOwnershipError === "unavailable") {
            return { kind: "ownership_unavailable" };
          }
          if (
            renewalOwnershipError === "invalid" ||
            verifiedRenewalServerId !== existing.serverId ||
            sessionHint.serverId !== existing.serverId ||
            sessionHint.user?.skyportId !== existing.user.skyportId
          ) {
            return { kind: "ownership_invalid" };
          }
        }

        if (
          existing.purpose === "server_renewal" &&
          (!existing.serverId || existing.renewalExtensionHours <= 0)
        ) {
          await tx.lootLabsSession.updateMany({
            where: { id: existing.id, status: "pending" },
            data: { status: "rejected" },
          });
          return { kind: "rejected", reason: "Invalid renewal target" };
        }

        const quota = await computeUserQuota(existing.userId, adsConfig, tx, now);
        if (quota.remainingToday <= 0 || quota.cooldownRemainingSeconds > 0) {
          // A denied postback is terminal; do not leave an unpaid session pending
          // until its expiry and then report a different status to the user.
          await tx.lootLabsSession.updateMany({
            where: { id: existing.id, status: "pending" },
            data: { status: "rejected" },
          });
          if (quota.remainingToday <= 0) {
            return {
              kind: "daily_limit",
              dailyLimit: quota.dailyLimit,
              remainingToday: quota.remainingToday,
            };
          }
          return {
            kind: "cooldown",
            cooldownRemainingSeconds: quota.cooldownRemainingSeconds,
            nextAvailableAt: quota.nextAvailableAt,
          };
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
          const renewalServerId = existing.serverId;
          if (!renewalServerId) {
            // The pre-claim validation makes this unreachable; throwing keeps the
            // transaction atomic if the persisted record is ever changed.
            throw new Error("Invalid renewal target");
          }
          const currentRenewal = await tx.serverRenewal.findUnique({
            where: { serverId: renewalServerId },
          });

          const extensionMs = existing.renewalExtensionHours * HOUR_MS;
          if (currentRenewal) {
            const baseMs = Math.max(currentRenewal.expiresAt.getTime(), now.getTime());
            const nextExpiry = new Date(baseMs + extensionMs);
            shouldRestartServer = currentRenewal.isActive === false;
            await tx.serverRenewal.update({
              where: { serverId: renewalServerId },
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
                serverId: renewalServerId,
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
                serverId: renewalServerId,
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

      if (outcome.kind === "ownership_unavailable") {
        return res.status(503).json({ error: "Could not verify server ownership" });
      }
      if (outcome.kind === "ownership_invalid") {
        return res.status(403).json({
          error: "You do not own this server",
          code: "SERVER_OWNERSHIP_INVALID",
        });
      }
      if (outcome.kind === "daily_limit") {
        return res.status(429).json({
          error: `Daily limit of ${outcome.dailyLimit} LootLabs rewards reached`,
          code: "DAILY_LIMIT_REACHED",
          dailyLimit: outcome.dailyLimit,
          remainingToday: outcome.remainingToday,
        });
      }
      if (outcome.kind === "cooldown") {
        return res.status(429).json({
          error: `Please wait ${outcome.cooldownRemainingSeconds} seconds before completing another task`,
          code: "COOLDOWN_ACTIVE",
          cooldownRemainingSeconds: outcome.cooldownRemainingSeconds,
          nextAvailableAt: outcome.nextAvailableAt,
        });
      }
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
        const baseUrl = getBaseRedirectDomain(adsConfig, resolvePanelDomain());
        if (!baseUrl) {
          return res.status(503).json({ error: "Callback base URL is not configured" });
        }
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
