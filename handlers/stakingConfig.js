"use strict";

const STAKING_CONFIG_KEY = "staking-config";
const DEFAULT_STAKING_CONFIG = Object.freeze({ enabled: true });

function normalizeStakingConfig(raw) {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_STAKING_CONFIG };
  }

  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_STAKING_CONFIG.enabled,
  };
}

async function getStakingConfig(db) {
  if (!db?.heliactyl || typeof db.heliactyl.findUnique !== "function") {
    return { ...DEFAULT_STAKING_CONFIG };
  }

  try {
    const row = await db.heliactyl.findUnique({ where: { key: STAKING_CONFIG_KEY } });
    if (!row?.value) {
      return { ...DEFAULT_STAKING_CONFIG };
    }
    const parsed = JSON.parse(row.value);
    return normalizeStakingConfig(parsed);
  } catch {
    return { ...DEFAULT_STAKING_CONFIG };
  }
}

async function setStakingConfig(db, nextConfig) {
  const current = await getStakingConfig(db);
  const merged = normalizeStakingConfig({ ...current, ...nextConfig });

  await db.heliactyl.upsert({
    where: { key: STAKING_CONFIG_KEY },
    create: {
      key: STAKING_CONFIG_KEY,
      value: JSON.stringify(merged),
    },
    update: {
      value: JSON.stringify(merged),
    },
  });

  return merged;
}

async function isStakingEnabled(db) {
  const config = await getStakingConfig(db);
  return config.enabled !== false;
}

module.exports = {
  STAKING_CONFIG_KEY,
  DEFAULT_STAKING_CONFIG,
  normalizeStakingConfig,
  getStakingConfig,
  setStakingConfig,
  isStakingEnabled,
};
