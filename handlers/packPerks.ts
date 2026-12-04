/**
 * Pack perk flags and entitlement checks shared by auth, AFK and billing.
 *
 * Every perk is toggleable from `[api.client.bundles]` in config.toml so
 * operators can disable it without code changes. Entitlement is always read
 * from the database (indexed `UserPack` lookup) and honours `expiresAt`, so a
 * lapsed or cancelled pack loses its perks immediately.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import loadConfig, { type ToledoSettings } from "./config.ts";

export interface PerkFlags {
  godPackVpnAccess: boolean;
  appAfkAccess: boolean;
}

export interface PerkConfigShape {
  api?: {
    client?: {
      bundles?: {
        god_pack_vpn_access?: unknown;
        app_afk_access?: unknown;
        [key: string]: unknown;
      };
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface PackPerksDb {
  userPack?: {
    findFirst: (args: {
      where: {
        userId: string;
        type: { in: string[] };
        status: string;
        expiresAt: { gt: Date };
      };
      select: { id: true };
    }) => Promise<{ id: string } | null>;
  } | null;
}

function readDefaultConfig(): ToledoSettings {
  try {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    return loadConfig(path.resolve(currentDir, "..", "config.toml"));
  } catch {
    return {};
  }
}

export const PACKS_WITH_VPN_ACCESS: readonly string[] = Object.freeze(["god_pack"]);
export const PACKS_WITH_APP_AFK: readonly string[] = Object.freeze(["upgraded_pack", "god_pack"]);

export function getPerkFlags(config?: PerkConfigShape | ToledoSettings | null): PerkFlags {
  const resolved: unknown = config !== undefined ? config : readDefaultConfig();
  const api =
    resolved && typeof resolved === "object" && "api" in resolved
      ? (resolved as { api?: unknown }).api
      : undefined;
  const client =
    api && typeof api === "object" && "client" in api
      ? (api as { client?: unknown }).client
      : undefined;
  const bundles =
    client && typeof client === "object" && "bundles" in client
      ? (client as { bundles?: unknown }).bundles
      : undefined;
  const bundleFlags =
    bundles && typeof bundles === "object"
      ? (bundles as { god_pack_vpn_access?: unknown; app_afk_access?: unknown })
      : {};

  return {
    godPackVpnAccess: bundleFlags.god_pack_vpn_access === true,
    appAfkAccess: bundleFlags.app_afk_access === true,
  };
}

export async function hasAnyActivePack(
  db: PackPerksDb | null | undefined,
  userId: string | null | undefined,
  packTypes: readonly string[] | null | undefined,
  now: Date = new Date(),
): Promise<boolean> {
  if (!db?.userPack || !userId || !Array.isArray(packTypes) || packTypes.length === 0) {
    return false;
  }

  const pack = await db.userPack.findFirst({
    where: {
      userId,
      type: { in: [...packTypes] },
      status: "active",
      expiresAt: { gt: now },
    },
    select: { id: true },
  });

  return Boolean(pack);
}

export async function canBypassVpn(
  db: PackPerksDb | null | undefined,
  userId: string | null | undefined,
  flags: PerkFlags = getPerkFlags(),
): Promise<boolean> {
  return flags.godPackVpnAccess && hasAnyActivePack(db, userId, PACKS_WITH_VPN_ACCESS);
}

export async function canUseAppAfk(
  db: PackPerksDb | null | undefined,
  userId: string | null | undefined,
  flags: PerkFlags = getPerkFlags(),
): Promise<boolean> {
  return flags.appAfkAccess && hasAnyActivePack(db, userId, PACKS_WITH_APP_AFK);
}

export default {
  PACKS_WITH_VPN_ACCESS,
  PACKS_WITH_APP_AFK,
  getPerkFlags,
  hasAnyActivePack,
  canBypassVpn,
  canUseAppAfk,
};
