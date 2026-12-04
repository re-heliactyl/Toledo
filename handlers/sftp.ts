export type SftpIpMode = "node" | "allocation";

export const SFTP_IP_MODE_KEY = "sftp-ip-mode";
export const DEFAULT_SFTP_IP_MODE: SftpIpMode = "node";
const SFTP_IP_MODE_SET = new Set<string>(["node", "allocation"]);
export const SFTP_IP_MODES: SftpIpMode[] = Array.from(SFTP_IP_MODE_SET) as SftpIpMode[];

export interface SftpDb {
  heliactyl?: {
    findUnique?: (args: { where: { key: string } }) => Promise<{ value: string } | null>;
    upsert: (args: {
      where: { key: string };
      create: { key: string; value: string };
      update: { value: string };
    }) => Promise<unknown>;
  } | null;
}

export interface SftpReadDb {
  heliactyl?: {
    findUnique?: (args: { where: { key: string } }) => Promise<{ value: string } | null>;
  } | null;
}

export function normalizeSftpIpMode(mode: unknown): SftpIpMode {
  if (typeof mode !== "string") {
    return DEFAULT_SFTP_IP_MODE;
  }

  return SFTP_IP_MODE_SET.has(mode) ? (mode as SftpIpMode) : DEFAULT_SFTP_IP_MODE;
}

export async function getSftpIpMode(db: SftpReadDb | null | undefined): Promise<SftpIpMode> {
  if (!db?.heliactyl || typeof db.heliactyl.findUnique !== "function") {
    return DEFAULT_SFTP_IP_MODE;
  }

  const result = await db.heliactyl.findUnique({ where: { key: SFTP_IP_MODE_KEY } });

  if (!result?.value) {
    return DEFAULT_SFTP_IP_MODE;
  }

  try {
    const parsed: unknown = JSON.parse(result.value);
    const mode =
      parsed && typeof parsed === "object" && "mode" in parsed
        ? (parsed as { mode?: unknown }).mode
        : undefined;
    return normalizeSftpIpMode(mode);
  } catch {
    return normalizeSftpIpMode(result.value);
  }
}

export async function setSftpIpMode(db: SftpDb, mode: unknown): Promise<SftpIpMode> {
  const normalizedMode = normalizeSftpIpMode(mode);

  if (!db.heliactyl) {
    return normalizedMode;
  }

  await db.heliactyl.upsert({
    where: { key: SFTP_IP_MODE_KEY },
    create: {
      key: SFTP_IP_MODE_KEY,
      value: JSON.stringify({ mode: normalizedMode }),
    },
    update: {
      value: JSON.stringify({ mode: normalizedMode }),
    },
  });

  return normalizedMode;
}

export default {
  SFTP_IP_MODE_KEY,
  DEFAULT_SFTP_IP_MODE,
  SFTP_IP_MODES,
  normalizeSftpIpMode,
  getSftpIpMode,
  setSftpIpMode,
};
