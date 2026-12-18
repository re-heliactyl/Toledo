/**
 * Ad & Anti-AdBlock exemption resolver for Toledo.
 *
 * Determines whether a user qualifies for `adFree` status based on:
 * 1. Manual user IDs (`[ads.exemptions].exempt_user_ids`)
 * 2. Roles (`[ads.exemptions].exempt_roles`, including Skyport root admin and RBAC roles)
 * 3. Active paid/granted subscription packs (`UserPack`: `god_pack`, `upgraded_pack`, `auto_renew`)
 */

import {
  getAdsConfig,
  type AdFreeReason,
  type AdsConfig,
  type UserAdStatus,
} from "./adsConfig.ts";
import type { ToledoSettings } from "./config.ts";

export interface AdsExemptionUserRecord {
  id: string;
  skyportId?: number | null;
  discordId?: string | null;
  roles?: Array<{
    role?: {
      name?: string | null;
      permissions?: string | string[] | null;
    } | null;
  }>;
}

export interface AdsExemptionPackRecord {
  type: string;
}

export interface AdsExemptionDb {
  user?: {
    findUnique: (args: {
      where: { id: string };
      select: {
        id: true;
        skyportId: true;
        discordId: true;
        roles: {
          select: {
            role: {
              select: {
                name: true;
                permissions: true;
              };
            };
          };
        };
      };
    }) => Promise<AdsExemptionUserRecord | null>;
  };
  userPack?: {
    findMany: (args: {
      where: {
        userId: string;
        type: { in: string[] };
        status: string;
        expiresAt: { gt: Date };
      };
      select: { type: true };
    }) => Promise<AdsExemptionPackRecord[]>;
  };
}

export interface ResolveAdStatusOptions {
  config?: AdsConfig | ToledoSettings | null;
  isRootAdmin?: boolean;
  now?: Date;
}

export interface GetUserAdStatusOptions extends ResolveAdStatusOptions {
  db?: AdsExemptionDb;
}

function isAdsConfig(value: unknown): value is AdsConfig {
  return Boolean(
    value &&
      typeof value === "object" &&
      "exemptions" in value &&
      "antiAdblock" in value &&
      "adsterra" in value &&
      "lootlabs" in value,
  );
}

function parseRolePermissions(raw: string | string[] | null | undefined): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === "string");
  }
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function matchesExemptRole(
  user: AdsExemptionUserRecord | null,
  exemptRoles: readonly string[],
  isRootAdmin: boolean,
): boolean {
  if (exemptRoles.length === 0) return false;
  const normalizedRoles = new Set(exemptRoles.map((r) => r.trim().toLowerCase()).filter(Boolean));

  if (isRootAdmin && (normalizedRoles.has("admin") || normalizedRoles.has("staff"))) {
    return true;
  }

  const assignedRoles = user?.roles ?? [];
  for (const entry of assignedRoles) {
    const roleName = entry.role?.name?.trim().toLowerCase();
    if (roleName && normalizedRoles.has(roleName)) {
      return true;
    }

    const perms = parseRolePermissions(entry.role?.permissions);
    if (
      normalizedRoles.has("admin") &&
      perms.some((p) => p === "*" || p === "admin.access")
    ) {
      return true;
    }
    if (
      normalizedRoles.has("staff") &&
      perms.some((p) => p === "*" || p === "admin.access" || p.startsWith("admin."))
    ) {
      return true;
    }
  }

  return false;
}

function matchesManualExemption(
  userId: string,
  user: AdsExemptionUserRecord | null,
  exemptUserIds: readonly string[],
): boolean {
  if (exemptUserIds.length === 0) return false;
  const exemptSet = new Set(exemptUserIds.map((id) => id.trim()).filter(Boolean));
  if (exemptSet.has(userId)) return true;
  if (user?.id && exemptSet.has(user.id)) return true;
  if (user?.discordId && exemptSet.has(user.discordId)) return true;
  if (user?.skyportId !== null && user?.skyportId !== undefined && exemptSet.has(String(user.skyportId))) {
    return true;
  }
  return false;
}

function resolvePackReason(
  activePackTypes: readonly string[],
  exemptPacks: readonly string[],
  exemptAutoRenew: boolean,
): AdFreeReason {
  if (activePackTypes.length === 0) return null;

  const activeSet = new Set(activePackTypes.map((p) => p.toLowerCase()));
  const exemptPackSet = new Set(exemptPacks.map((p) => p.trim().toLowerCase()).filter(Boolean));

  // Highest-tier bundle takes precedence when God Pack also writes subsidiary pack rows.
  if (activeSet.has("god_pack") && exemptPackSet.has("god_pack")) {
    return "god_pack";
  }
  if (activeSet.has("upgraded_pack") && exemptPackSet.has("upgraded_pack")) {
    return "upgraded_pack";
  }
  if (activeSet.has("auto_renew") && (exemptAutoRenew || exemptPackSet.has("auto_renew"))) {
    return "auto_renew";
  }

  for (const pack of exemptPackSet) {
    if (activeSet.has(pack)) {
      if (pack === "god_pack" || pack === "upgraded_pack" || pack === "auto_renew") {
        return pack;
      }
      return "manual";
    }
  }

  return null;
}

export async function resolveUserAdStatus(
  db: AdsExemptionDb | null | undefined,
  userId: string | null | undefined,
  options: ResolveAdStatusOptions = {},
): Promise<UserAdStatus> {
  if (!userId || !db) {
    return { adFree: false, adFreeReason: null };
  }

  const adsConfig = isAdsConfig(options.config)
    ? options.config
    : getAdsConfig(options.config ?? undefined);
  const now = options.now ?? new Date();

  const packCandidates = new Set(
    adsConfig.exemptions.exemptPacks.map((p) => p.trim().toLowerCase()).filter(Boolean),
  );
  if (adsConfig.exemptions.exemptAutoRenew) {
    packCandidates.add("auto_renew");
  }

  const [userRecord, activePacks] = await Promise.all([
    db.user
      ? db.user.findUnique({
          where: { id: userId },
          select: {
            id: true,
            skyportId: true,
            discordId: true,
            roles: {
              select: {
                role: {
                  select: {
                    name: true,
                    permissions: true,
                  },
                },
              },
            },
          },
        })
      : Promise.resolve(null),
    db.userPack && packCandidates.size > 0
      ? db.userPack.findMany({
          where: {
            userId,
            type: { in: [...packCandidates] },
            status: "active",
            expiresAt: { gt: now },
          },
          select: { type: true },
        })
      : Promise.resolve([]),
  ]);

  if (matchesManualExemption(userId, userRecord, adsConfig.exemptions.exemptUserIds)) {
    return { adFree: true, adFreeReason: "manual" };
  }

  if (
    matchesExemptRole(
      userRecord,
      adsConfig.exemptions.exemptRoles,
      options.isRootAdmin === true,
    )
  ) {
    return { adFree: true, adFreeReason: "role" };
  }

  const packReason = resolvePackReason(
    activePacks.map((p) => p.type),
    adsConfig.exemptions.exemptPacks,
    adsConfig.exemptions.exemptAutoRenew,
  );
  if (packReason) {
    return { adFree: true, adFreeReason: packReason };
  }

  return { adFree: false, adFreeReason: null };
}

export async function getUserAdStatus(
  userId: string | null | undefined,
  options: GetUserAdStatusOptions = {},
): Promise<UserAdStatus> {
  if (!userId) {
    return { adFree: false, adFreeReason: null };
  }
  let targetDb = options.db;
  if (!targetDb) {
    const dbModule = await import("../db.ts");
    targetDb = dbModule.default as unknown as AdsExemptionDb;
  }
  return resolveUserAdStatus(targetDb, userId, options);
}

export default {
  resolveUserAdStatus,
  getUserAdStatus,
};
