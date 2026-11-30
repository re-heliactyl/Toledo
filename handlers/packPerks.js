"use strict";

/**
 * Pack perk flags and entitlement checks shared by auth, AFK and billing.
 *
 * Every perk is toggleable from `[api.client.bundles]` in config.toml so
 * operators can disable it without code changes. Entitlement is always read
 * from the database (indexed `UserPack` lookup) and honours `expiresAt`, so a
 * lapsed or cancelled pack loses its perks immediately.
 */

const path = require("path");
const loadConfig = require("./config");

function readDefaultConfig() {
  try {
    return loadConfig(path.resolve(__dirname, "..", "config.toml"));
  } catch {
    return {};
  }
}

const PACKS_WITH_VPN_ACCESS = Object.freeze(["god_pack"]);
const PACKS_WITH_APP_AFK = Object.freeze(["upgraded_pack", "god_pack"]);

function getPerkFlags(config) {
  const resolved = config !== undefined ? config : readDefaultConfig();
  const bundles = resolved?.api?.client?.bundles || {};
  return {
    godPackVpnAccess: bundles.god_pack_vpn_access === true,
    appAfkAccess: bundles.app_afk_access === true,
  };
}

async function hasAnyActivePack(db, userId, packTypes, now = new Date()) {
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

async function canBypassVpn(db, userId, flags = getPerkFlags()) {
  return flags.godPackVpnAccess && hasAnyActivePack(db, userId, PACKS_WITH_VPN_ACCESS);
}

async function canUseAppAfk(db, userId, flags = getPerkFlags()) {
  return flags.appAfkAccess && hasAnyActivePack(db, userId, PACKS_WITH_APP_AFK);
}

module.exports = {
  PACKS_WITH_VPN_ACCESS,
  PACKS_WITH_APP_AFK,
  getPerkFlags,
  hasAnyActivePack,
  canBypassVpn,
  canUseAppAfk,
};
