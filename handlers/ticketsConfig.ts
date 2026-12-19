export interface TicketsConfig {
  enabled: boolean;
}

export interface TicketsConfigDb {
  heliactyl?: {
    findUnique?: (args: { where: { key: string } }) => Promise<{ value: string } | null>;
    upsert?: (args: {
      where: { key: string };
      create: { key: string; value: string };
      update: { value: string };
    }) => Promise<unknown>;
  } | null;
}

export const TICKETS_CONFIG_KEY = "tickets-config";
export const DEFAULT_TICKETS_CONFIG: Readonly<TicketsConfig> = Object.freeze({ enabled: true });

export function normalizeTicketsConfig(raw: unknown): TicketsConfig {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_TICKETS_CONFIG };
  }

  const enabled = (raw as { enabled?: unknown }).enabled;
  return {
    enabled: typeof enabled === "boolean" ? enabled : DEFAULT_TICKETS_CONFIG.enabled,
  };
}

export async function getTicketsConfig(
  db: TicketsConfigDb | null | undefined,
): Promise<TicketsConfig> {
  if (!db?.heliactyl || typeof db.heliactyl.findUnique !== "function") {
    return { ...DEFAULT_TICKETS_CONFIG };
  }

  try {
    const row = await db.heliactyl.findUnique({ where: { key: TICKETS_CONFIG_KEY } });
    if (!row?.value) {
      return { ...DEFAULT_TICKETS_CONFIG };
    }
    const parsed: unknown = JSON.parse(row.value);
    return normalizeTicketsConfig(parsed);
  } catch {
    return { ...DEFAULT_TICKETS_CONFIG };
  }
}

export async function setTicketsConfig(
  db: TicketsConfigDb | null | undefined,
  nextConfig: Partial<TicketsConfig>,
): Promise<TicketsConfig> {
  const current = await getTicketsConfig(db);
  const merged = normalizeTicketsConfig({ ...current, ...nextConfig });

  if (db?.heliactyl && typeof db.heliactyl.upsert === "function") {
    await db.heliactyl.upsert({
      where: { key: TICKETS_CONFIG_KEY },
      create: {
        key: TICKETS_CONFIG_KEY,
        value: JSON.stringify(merged),
      },
      update: {
        value: JSON.stringify(merged),
      },
    });
  }

  return merged;
}

export async function isTicketsEnabled(
  db: TicketsConfigDb | null | undefined,
): Promise<boolean> {
  const config = await getTicketsConfig(db);
  return config.enabled !== false;
}

export default {
  TICKETS_CONFIG_KEY,
  DEFAULT_TICKETS_CONFIG,
  normalizeTicketsConfig,
  getTicketsConfig,
  setTicketsConfig,
  isTicketsEnabled,
};
