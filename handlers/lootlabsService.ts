/**
 * LootLabs quota calculation, ownership verification, and atomic session
 * finalization service.
 */

import type { PrismaClient } from "../generated/sqlite-client/index.js";
import cache from "./cache.ts";
import { log } from "./log.ts";
import { skyport } from "./skyportRuntime.ts";
import { isServerSuspended } from "./suspensions.ts";
import { withoutActiveDeletionClaim } from "./renewalClaims.ts";
import type { AdsConfig, LootLabsSecrets } from "./adsConfig.ts";
import {
  HOUR_MS,
  MINUTE_MS,
  getStartOfToday,
  type LootLabsLinkGeneratorInput,
  type LootLabsPurpose,
  type LootLabsSessionStatus,
} from "./lootlabsClient.ts";
import { findOwnedServer, invalidateOwnershipCache } from "../modules/server/core.ts";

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

export interface LootLabsQuota {
  completedToday: number;
  dailyLimit: number;
  remainingToday: number;
  cooldownMinutes: number;
  cooldownRemainingSeconds: number;
  nextAvailableAt: string | null;
}

interface SessionUserSummary {
  id: string;
  username: string;
  discordId: string | null;
  isBanned: boolean;
  skyportId: number | null;
}

interface SessionSnapshot {
  id: string;
  userId: string;
  purpose: string;
  serverId: string | null;
  rewardCoins: number;
  renewalExtensionHours: number;
  expiresAt: Date;
  completedAt: Date | null;
  user?: SessionUserSummary | null;
}

export interface CompletedOutcome {
  kind: "completed";
  alreadyCompleted: boolean;
  sessionId: string;
  userId: string;
  username: string;
  discordId: string | null;
  purpose: string;
  serverId: string | null;
  rewardCoins: number;
  renewalExtensionHours: number;
  expiresAt: Date;
  completedAt: Date | null;
  shouldRestartServer: boolean;
}

export type FinalizeSessionOutcome =
  | { kind: "not_found" }
  | { kind: "pending" }
  | { kind: "expired" }
  | { kind: "rejected" }
  | { kind: "ownership_unavailable" }
  | { kind: "renewal_conflict" }
  | CompletedOutcome;

function buildCompletedOutcome(
  existing: SessionSnapshot,
  overrides: {
    alreadyCompleted: boolean;
    completedAt: Date | null;
    shouldRestartServer: boolean;
  },
): CompletedOutcome {
  return {
    kind: "completed",
    alreadyCompleted: overrides.alreadyCompleted,
    sessionId: existing.id,
    userId: existing.userId,
    username: existing.user?.username || existing.userId,
    discordId: existing.user?.discordId || null,
    purpose: existing.purpose,
    serverId: existing.serverId,
    rewardCoins: existing.rewardCoins,
    renewalExtensionHours: existing.renewalExtensionHours,
    expiresAt: existing.expiresAt,
    completedAt: overrides.completedAt,
    shouldRestartServer: overrides.shouldRestartServer,
  };
}

export function buildSessionStatusPayload(
  session: {
    purpose: string;
    serverId: string | null;
    rewardCoins: number;
    renewalExtensionHours: number;
    expiresAt: Date;
    completedAt: Date | null;
  },
  status: LootLabsSessionStatus,
) {
  return {
    status,
    purpose: session.purpose as LootLabsPurpose,
    serverId: session.serverId,
    rewardCoins: session.rewardCoins,
    renewalExtensionHours: session.renewalExtensionHours,
    expiresAt: session.expiresAt.toISOString(),
    completedAt: session.completedAt ? session.completedAt.toISOString() : null,
  };
}

export function buildCallbackSuccessPayload(
  session: {
    purpose: string;
    serverId: string | null;
    rewardCoins: number;
    renewalExtensionHours: number;
  },
  status: "verified" | "completed",
  flags: {
    alreadyVerified?: boolean;
    alreadyCompleted?: boolean;
    pendingReturn?: boolean;
  } = {},
) {
  return {
    success: true as const,
    status,
    ...flags,
    purpose: session.purpose as LootLabsPurpose,
    serverId: session.serverId,
    rewardCoins: session.rewardCoins,
    renewalExtensionHours: session.renewalExtensionHours,
  };
}

export async function defaultCheckServerOwnership(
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

export async function defaultRestartServerIfStopped(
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

export async function computeUserQuota(
  dbClient: Pick<PrismaClient, "lootLabsSession">,
  userId: string,
  adsConfig: AdsConfig,
  now = new Date(),
): Promise<LootLabsQuota> {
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

/** Rolls back the finalization so the verified session can be retried. */
class RenewalConflictError extends Error {}

export async function finalizeVerifiedSession(
  db: PrismaClient,
  token: string,
  expectedUserId: string,
  adsConfig: AdsConfig,
  callbacks: {
    checkServerOwnership: NonNullable<LootLabsModuleDeps["checkServerOwnership"]>;
    restartServerIfStopped: NonNullable<LootLabsModuleDeps["restartServerIfStopped"]>;
  },
): Promise<FinalizeSessionOutcome> {
  const now = new Date();
  const sessionHint = await db.lootLabsSession.findUnique({
    where: { token },
    include: {
      user: {
        select: { id: true, isBanned: true, skyportId: true },
      },
    },
  });
  if (!sessionHint || sessionHint.userId !== expectedUserId) {
    return { kind: "not_found" };
  }

  let verifiedRenewalServerId: string | null = null;
  let renewalOwnershipError: "invalid" | "unavailable" | null = null;
  if (
    sessionHint.purpose === "server_renewal" &&
    sessionHint.serverId &&
    sessionHint.status === "verified" &&
    sessionHint.expiresAt > now &&
    sessionHint.user &&
    !sessionHint.user.isBanned
  ) {
    try {
      const ownedServerId = await callbacks.checkServerOwnership(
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

  const outcome = await db.$transaction(async (tx): Promise<FinalizeSessionOutcome> => {
    await tx.user.update({
      where: { id: sessionHint.userId },
      data: { coins: { increment: 0 } },
    });

    const existing = await tx.lootLabsSession.findUnique({
      where: { token },
      include: {
        user: {
          select: { id: true, username: true, discordId: true, isBanned: true, skyportId: true },
        },
      },
    });

    if (!existing || existing.userId !== expectedUserId) {
      return { kind: "not_found" };
    }
    if (existing.status === "completed") {
      return buildCompletedOutcome(existing, {
        alreadyCompleted: true,
        completedAt: existing.completedAt,
        shouldRestartServer: false,
      });
    }
    if (existing.status === "rejected") {
      return { kind: "rejected" };
    }
    if (existing.status !== "verified" || !existing.lootlabsUniqueId || !existing.postbackVerifiedAt) {
      if (existing.status === "pending" && existing.expiresAt <= now) {
        await tx.lootLabsSession.updateMany({
          where: { id: existing.id, status: "pending" },
          data: { status: "expired" },
        });
        return { kind: "expired" };
      }
      return { kind: "pending" };
    }
    if (existing.expiresAt <= now) {
      await tx.lootLabsSession.updateMany({
        where: { id: existing.id, status: "verified" },
        data: { status: "expired" },
      });
      return { kind: "expired" };
    }
    if (!existing.user || existing.user.isBanned) {
      await tx.lootLabsSession.updateMany({
        where: { id: existing.id, status: "verified" },
        data: { status: "rejected" },
      });
      return { kind: "rejected" };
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
        return { kind: "rejected" };
      }
    }

    if (
      existing.purpose === "server_renewal" &&
      (!existing.serverId || existing.renewalExtensionHours <= 0)
    ) {
      await tx.lootLabsSession.updateMany({
        where: { id: existing.id, status: "verified" },
        data: { status: "rejected" },
      });
      return { kind: "rejected" };
    }

    const quota = await computeUserQuota(tx, existing.userId, adsConfig, now);
    if (quota.remainingToday <= 0 || quota.cooldownRemainingSeconds > 0) {
      await tx.lootLabsSession.updateMany({
        where: { id: existing.id, status: "verified" },
        data: { status: "rejected" },
      });
      return { kind: "rejected" };
    }

    // Atomic transition from postback-verified -> completed prevents double crediting.
    const claimed = await tx.lootLabsSession.updateMany({
      where: {
        id: existing.id,
        status: "verified",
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
        select: { status: true, completedAt: true },
      });
      if (refreshed?.status === "completed") {
        return buildCompletedOutcome(existing, {
          alreadyCompleted: true,
          completedAt: refreshed.completedAt,
          shouldRestartServer: false,
        });
      }
      return { kind: "expired" };
    }

    let shouldRestartServer = false;
    if (existing.purpose === "server_renewal") {
      const renewalServerId = existing.serverId;
      if (!renewalServerId) {
        throw new Error("Invalid renewal target");
      }
      const currentRenewal = await tx.serverRenewal.findUnique({
        where: { serverId: renewalServerId },
      });
      const extensionMs = existing.renewalExtensionHours * HOUR_MS;
      if (currentRenewal) {
        const baseMs = Math.max(currentRenewal.expiresAt.getTime(), now.getTime());
        shouldRestartServer = currentRenewal.isActive === false;
        const renewed = await tx.serverRenewal.updateMany({
          where: {
            serverId: renewalServerId,
            renewalCount: currentRenewal.renewalCount,
            isActive: currentRenewal.isActive,
            ...withoutActiveDeletionClaim(now),
          },
          data: {
            expiresAt: new Date(baseMs + extensionMs),
            lastRenewedAt: now,
            expiredAt: null,
            isActive: true,
            renewalCount: { increment: 1 },
            deletingAt: null,
          },
        });
        if (renewed.count === 0) {
          throw new RenewalConflictError();
        }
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
            lootlabsUniqueId: existing.lootlabsUniqueId,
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
            lootlabsUniqueId: existing.lootlabsUniqueId,
          }),
        },
      });
    }

    return buildCompletedOutcome(existing, {
      alreadyCompleted: false,
      completedAt: now,
      shouldRestartServer,
    });
  }).catch((error: unknown): FinalizeSessionOutcome => {
    if (error instanceof RenewalConflictError) {
      return { kind: "renewal_conflict" };
    }
    throw error;
  });

  if (outcome.kind === "completed" && !outcome.alreadyCompleted) {
    if (outcome.purpose === "server_renewal" && outcome.serverId) {
      if (outcome.shouldRestartServer) {
        await callbacks.restartServerIfStopped(db, outcome.serverId);
      }
      await cache.del(`ptero:user:${outcome.userId}:servers`).catch(() => null);
    }
    if (outcome.purpose === "coins" && outcome.rewardCoins > 0) {
      const discordSuffix = outcome.discordId ? `\nDiscord: \`${outcome.discordId}\`` : "";
      log(
        "lootlabs_reward",
        `**${outcome.username}** earned **+${outcome.rewardCoins} coins** via LootLabs${discordSuffix}\nSession: \`${outcome.sessionId}\``,
      );
    }
  }

  return outcome;
}
