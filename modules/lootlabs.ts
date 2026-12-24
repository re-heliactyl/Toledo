import crypto from "node:crypto";
import express, { type Application, type Request, type Response } from "express";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import loadConfig, { type ToledoSettings } from "../handlers/config.ts";
import createAuthz, { type AuthzDb, type AuthzRequest } from "../handlers/authz.ts";
import { validate, schemas } from "../handlers/validate.ts";
import { getClientIp, type ClientIpRequest } from "../handlers/antiVpnAllowlist.ts";
import { getAdsConfig, getLootLabsSecrets } from "../handlers/adsConfig.ts";
import {
  lootlabsStartRateLimit,
  lootlabsCallbackRateLimit,
} from "../handlers/rateLimit.ts";
import {
  MINUTE_MS,
  buildSessionRedirectUrl,
  computeLootLabsHmac,
  constantTimeEquals,
  defaultGenerateMonetizedUrl,
  getBaseRedirectDomain,
  hashClientIp,
  hmacSha256Hex,
  isAllowedLootLabsTaskUrl,
  verifyPostbackAuth,
  type LootLabsLinkGeneratorInput,
  type LootLabsPurpose,
  type LootLabsSessionStatus,
} from "../handlers/lootlabsClient.ts";
import {
  buildCallbackSuccessPayload,
  buildSessionStatusPayload,
  computeUserQuota,
  defaultCheckServerOwnership,
  defaultRestartServerIfStopped,
  finalizeVerifiedSession,
  type LootLabsModuleDeps,
} from "../handlers/lootlabsService.ts";

export {
  computeLootLabsHmac,
  defaultGenerateMonetizedUrl,
  type LootLabsLinkGeneratorInput,
  type LootLabsModuleDeps,
};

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

interface LootLabsCallbackInput {
  token?: string;
  unique_id?: string;
  puid?: string;
  subid?: string;
  click_id?: string;
  ip?: string;
  secret?: string;
  sig?: string;
  format?: "json" | "html";
}

function pickString(...values: unknown[]): string {
  for (const v of values) {
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

function extractCallbackParams(req: Request) {
  const query = (req.query ?? {}) as LootLabsCallbackInput;
  const body =
    req.body && typeof req.body === "object" && !Array.isArray(req.body)
      ? (req.body as LootLabsCallbackInput)
      : {};

  const authHeader = req.get("authorization") || "";
  const bearerSecret = authHeader.toLowerCase().startsWith("bearer ")
    ? authHeader.slice(7).trim()
    : "";

  // LootLabs populates {CLICK_ID} from the outgoing `&puid=` parameter, while
  // {UNIQUE_ID} is LootLabs' own distinct event ID and must never act as the session token.
  const token = pickString(
    query.token,
    query.click_id,
    query.puid,
    query.subid,
    body.token,
    body.click_id,
    body.puid,
    body.subid,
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
  const uniqueId = pickString(query.unique_id, body.unique_id);
  const callbackIp = pickString(query.ip, body.ip);

  const explicitFormat = pickString(query.format);
  const acceptsHtml = req.method === "GET" && req.accepts(["json", "html"]) === "html";
  const wantsJson = req.method === "POST" || explicitFormat === "json" || !acceptsHtml;

  return { token, uniqueId, callbackIp, secret, sig, wantsJson };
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
  let warnedMissingPostbackIp = false;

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

        const quota = await computeUserQuota(db, userId, adsConfig);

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
        purpose: LootLabsPurpose;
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

        const quota = await computeUserQuota(db, userId, adsConfig);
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
        // Hash canonical dual-stack IP key (IPv6 /64 prefix) to respect RFC 4941
        // privacy rotations without storing reversible raw IP addresses.
        const ipHash = hashClientIp(clientIp, secrets.postbackSecret);
        const userAgentHash = hmacSha256Hex(req.get("user-agent"), secrets.postbackSecret);

        // Destination URL contains only the public session token (no secret or HMAC),
        // so bypassing the locker cannot forge server-to-server postback verification.
        const destinationUrl = buildSessionRedirectUrl(baseUrl, purpose, resolvedServerId, token);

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
        const adsConfig = resolveAdsConfig();
        const secrets = resolveSecrets();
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
            ipHash: true,
            userAgentHash: true,
            expiresAt: true,
            completedAt: true,
          },
        });

        if (!session || session.userId !== String(sessionUser.id)) {
          return res.status(404).json({ error: "LootLabs session not found" });
        }

        res.setHeader("Cache-Control", "private, no-store");

        // Only finalize and credit once BOTH the real LootLabs S2S postback arrived
        // (`status === "verified"`) AND the authenticated owner returned to Toledo.
        if (session.status === "verified") {
          if (adsConfig.lootlabs.requireReturnIpMatch && session.ipHash) {
            const clientIp = getClientIp(req as unknown as ClientIpRequest);
            const expectedIpHash = hashClientIp(clientIp, secrets.postbackSecret);
            if (!expectedIpHash || !constantTimeEquals(expectedIpHash, session.ipHash)) {
              await db.lootLabsSession.updateMany({
                where: { id: session.id, status: "verified" },
                data: { status: "rejected" },
              });
              console.warn(`[LOOTLABS] Rejected session ${session.id} on return: IP mismatch`);
              return res.json(
                buildSessionStatusPayload({ ...session, completedAt: null }, "rejected"),
              );
            }
          }

          if (adsConfig.lootlabs.requireReturnUaMatch && session.userAgentHash) {
            const currentUaHash = hmacSha256Hex(req.get("user-agent"), secrets.postbackSecret);
            if (!currentUaHash || !constantTimeEquals(currentUaHash, session.userAgentHash)) {
              await db.lootLabsSession.updateMany({
                where: { id: session.id, status: "verified" },
                data: { status: "rejected" },
              });
              console.warn(`[LOOTLABS] Rejected session ${session.id} on return: user-agent mismatch`);
              return res.json(
                buildSessionStatusPayload({ ...session, completedAt: null }, "rejected"),
              );
            }
          }

          const outcome = await finalizeVerifiedSession(
            db,
            token,
            String(sessionUser.id),
            adsConfig,
            { checkServerOwnership, restartServerIfStopped },
          );
          if (outcome.kind === "not_found") {
            return res.status(404).json({ error: "LootLabs session not found" });
          }
          if (outcome.kind === "completed") {
            return res.json(buildSessionStatusPayload(outcome, "completed"));
          }
          const finalStatus: LootLabsSessionStatus =
            outcome.kind === "ownership_unavailable" || outcome.kind === "renewal_conflict"
              ? "verified"
              : outcome.kind === "expired"
                ? "expired"
                : outcome.kind === "rejected"
                  ? "rejected"
                  : "pending";
          return res.json(
            buildSessionStatusPayload({ ...session, completedAt: null }, finalStatus),
          );
        }

        const effectiveStatus: LootLabsSessionStatus =
          session.status === "pending" && session.expiresAt <= new Date()
            ? "expired"
            : (session.status as LootLabsSessionStatus);

        return res.json(buildSessionStatusPayload(session, effectiveStatus));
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

      const { token, uniqueId, callbackIp, secret, sig, wantsJson } = extractCallbackParams(req);
      if (!token) {
        return res.status(400).json({ error: "Missing session token" });
      }

      if (!verifyPostbackAuth(token, secret, sig, secrets.postbackSecret)) {
        return res.status(403).json({ error: "Invalid postback verification" });
      }

      // Require LootLabs' own distinct event ID ({UNIQUE_ID}) so requests cannot
      // bypass confirmation or replay a previously used postback event.
      if (!uniqueId || !/^[a-zA-Z0-9_-]{4,191}$/.test(uniqueId) || uniqueId === token) {
        return res.status(400).json({
          error: "Missing or invalid LootLabs unique_id",
          code: "INVALID_UNIQUE_ID",
        });
      }

      const now = new Date();
      res.setHeader("Cache-Control", "no-store");

      const existing = await db.lootLabsSession.findUnique({
        where: { token },
        include: {
          user: {
            select: { id: true, isBanned: true, skyportId: true },
          },
        },
      });
      if (!existing) {
        return res.status(404).json({ error: "LootLabs session not found" });
      }

      // Dual-stack IP match (IPv6 /64 prefix, exact IPv4 /32) against the session creator.
      // When `requirePostbackIp` is enabled (default), LootLabs must include `&ip={IP}`
      // so bypass servers solving tasks from another IP cannot trigger rewards.
      if (existing.ipHash) {
        if (!callbackIp) {
          if (adsConfig.lootlabs.requirePostbackIp) {
            if (!warnedMissingPostbackIp) {
              warnedMissingPostbackIp = true;
              console.warn(
                "[LOOTLABS] Postback rejected: missing &ip={IP} parameter. Add &ip={IP} to your LootLabs postback URL.",
              );
            }
            return res.status(403).json({
              error: "Postback IP parameter is required",
              code: "IP_REQUIRED",
            });
          }
          if (!warnedMissingPostbackIp) {
            warnedMissingPostbackIp = true;
            console.warn(
              "[LOOTLABS] Postback received without &ip={IP}; add &ip={IP} and enable require_postback_ip for strict anti-bypass protection.",
            );
          }
        } else {
          const expectedHash = hashClientIp(callbackIp, secrets.postbackSecret);
          if (!expectedHash || !constantTimeEquals(expectedHash, existing.ipHash)) {
            if (existing.status === "pending") {
              await db.lootLabsSession.updateMany({
                where: { id: existing.id, status: "pending" },
                data: { status: "rejected" },
              });
            }
            console.warn(`[LOOTLABS] Postback rejected for session ${existing.id}: IP mismatch`);
            return res.status(403).json({
              error: "Postback IP does not match session",
              code: "IP_MISMATCH",
            });
          }
        }
      }

      if (existing.status === "completed") {
        if (existing.lootlabsUniqueId && existing.lootlabsUniqueId !== uniqueId) {
          return res.status(409).json({
            error: "LootLabs session already completed with a different event",
            code: "DUPLICATE_UNIQUE_ID",
          });
        }
        if (!wantsJson) {
          const baseUrl = getBaseRedirectDomain(adsConfig, resolvePanelDomain());
          if (!baseUrl) {
            return res.status(503).json({ error: "Callback base URL is not configured" });
          }
          return res.redirect(
            302,
            buildSessionRedirectUrl(baseUrl, existing.purpose, existing.serverId, token),
          );
        }
        return res.json(
          buildCallbackSuccessPayload(existing, "completed", { alreadyCompleted: true }),
        );
      }

      if (existing.status === "verified") {
        if (existing.lootlabsUniqueId && existing.lootlabsUniqueId !== uniqueId) {
          return res.status(409).json({
            error: "LootLabs session already verified with a different event",
            code: "DUPLICATE_UNIQUE_ID",
          });
        }
        return res.json(
          buildCallbackSuccessPayload(existing, "verified", {
            alreadyVerified: true,
            pendingReturn: true,
          }),
        );
      }

      if (existing.status === "rejected") {
        return res.status(403).json({ error: "Session rejected", code: "SESSION_REJECTED" });
      }

      if (existing.status !== "pending" || existing.expiresAt <= now) {
        if (existing.status === "pending") {
          await db.lootLabsSession.updateMany({
            where: { id: existing.id, status: "pending" },
            data: { status: "expired" },
          });
        }
        return res.status(410).json({ error: "LootLabs session expired", code: "SESSION_EXPIRED" });
      }

      if (!existing.user || existing.user.isBanned) {
        await db.lootLabsSession.updateMany({
          where: { id: existing.id, status: "pending" },
          data: { status: "rejected" },
        });
        return res.status(403).json({ error: "User is banned", code: "SESSION_REJECTED" });
      }

      // Reject impossibly fast completions typical of automated bypass APIs and scripts.
      const minCompletionMs = adsConfig.lootlabs.minCompletionSeconds * 1000;
      const elapsedMs = now.getTime() - existing.createdAt.getTime();
      if (minCompletionMs > 0 && elapsedMs < minCompletionMs) {
        await db.lootLabsSession.updateMany({
          where: { id: existing.id, status: "pending" },
          data: { status: "rejected" },
        });
        console.warn(
          `[LOOTLABS] Postback rejected for session ${existing.id}: completed in ${Math.round(elapsedMs / 1000)}s (min ${adsConfig.lootlabs.minCompletionSeconds}s)`,
        );
        return res.status(403).json({
          error: "LootLabs task completed too quickly",
          code: "COMPLETED_TOO_FAST",
        });
      }

      // Prevent replaying the same LootLabs unique_id across multiple sessions.
      const replay = await db.lootLabsSession.findUnique({
        where: { lootlabsUniqueId: uniqueId },
        select: { id: true },
      });
      if (replay && replay.id !== existing.id) {
        return res.status(409).json({
          error: "LootLabs event already used",
          code: "DUPLICATE_UNIQUE_ID",
        });
      }

      // Record verified S2S confirmation WITHOUT paying yet. Reward is credited only
      // when the authenticated owner actually finishes the challenge and returns to Toledo.
      const updated = await db.lootLabsSession.updateMany({
        where: {
          id: existing.id,
          status: "pending",
          expiresAt: { gt: now },
        },
        data: {
          status: "verified",
          lootlabsUniqueId: uniqueId,
          postbackVerifiedAt: now,
        },
      });

      if (updated.count !== 1) {
        const refreshed = await db.lootLabsSession.findUnique({
          where: { id: existing.id },
          select: { status: true },
        });
        if (refreshed?.status === "verified" || refreshed?.status === "completed") {
          return res.json(
            buildCallbackSuccessPayload(existing, refreshed.status, {
              alreadyVerified: refreshed.status === "verified",
              alreadyCompleted: refreshed.status === "completed",
            }),
          );
        }
        return res.status(410).json({ error: "LootLabs session expired", code: "SESSION_EXPIRED" });
      }

      if (!wantsJson) {
        const baseUrl = getBaseRedirectDomain(adsConfig, resolvePanelDomain());
        if (!baseUrl) {
          return res.status(503).json({ error: "Callback base URL is not configured" });
        }
        return res.redirect(
          302,
          buildSessionRedirectUrl(baseUrl, existing.purpose, existing.serverId, token),
        );
      }

      return res.json(buildCallbackSuccessPayload(existing, "verified", { pendingReturn: true }));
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
