export interface StakingConfig {
  enabled: boolean;
}

export interface StakingConfigDb {
  heliactyl?: {
    findUnique?: (args: { where: { key: string } }) => Promise<{ value: string } | null>;
    upsert?: (args: {
      where: { key: string };
      create: { key: string; value: string };
      update: { value: string };
    }) => Promise<unknown>;
  } | null;
}

export const STAKING_CONFIG_KEY = "staking-config";
export const DEFAULT_STAKING_CONFIG: Readonly<StakingConfig> = Object.freeze({ enabled: true });

export function normalizeStakingConfig(raw: unknown): StakingConfig {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_STAKING_CONFIG };
  }

  const enabled = (raw as { enabled?: unknown }).enabled;
  return {
    enabled: typeof enabled === "boolean" ? enabled : DEFAULT_STAKING_CONFIG.enabled,
  };
}

export async function getStakingConfig(
  db: StakingConfigDb | null | undefined,
): Promise<StakingConfig> {
  if (!db?.heliactyl || typeof db.heliactyl.findUnique !== "function") {
    return { ...DEFAULT_STAKING_CONFIG };
  }

  try {
    const row = await db.heliactyl.findUnique({ where: { key: STAKING_CONFIG_KEY } });
    if (!row?.value) {
      return { ...DEFAULT_STAKING_CONFIG };
    }
    const parsed: unknown = JSON.parse(row.value);
    return normalizeStakingConfig(parsed);
  } catch {
    return { ...DEFAULT_STAKING_CONFIG };
  }
}

export async function setStakingConfig(
  db: StakingConfigDb | null | undefined,
  nextConfig: Partial<StakingConfig>,
): Promise<StakingConfig> {
  const current = await getStakingConfig(db);
  const merged = normalizeStakingConfig({ ...current, ...nextConfig });

  if (db?.heliactyl && typeof db.heliactyl.upsert === "function") {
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
  }

  return merged;
}

export async function isStakingEnabled(
  db: StakingConfigDb | null | undefined,
): Promise<boolean> {
  const config = await getStakingConfig(db);
  return config.enabled !== false;
}

export default {
  STAKING_CONFIG_KEY,
  DEFAULT_STAKING_CONFIG,
  normalizeStakingConfig,
  getStakingConfig,
  setStakingConfig,
  isStakingEnabled,
};
