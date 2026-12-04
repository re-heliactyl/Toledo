import axios from "axios";
import { normalizeIp } from "./antiVpnAllowlist.ts";

export interface VpnCheckDb {
  heliactyl: {
    findUnique: (args: { where: { key: string } }) => Promise<{ value: string } | null>;
    delete: (args: { where: { key: string } }) => Promise<unknown>;
    upsert: (args: {
      where: { key: string };
      update: { value: string };
      create: { key: string; value: string };
    }) => Promise<unknown>;
  };
}

export interface VpnCheckResult {
  blocked: boolean;
  ip: string | null;
}

export interface VpnResponseLike {
  send?: (body: string) => unknown;
}

interface IpPrivResponse {
  isVPN?: boolean;
  isProxy?: boolean;
  isTor?: boolean;
  isHosting?: boolean;
}

interface CachedVpnEntry {
  value?: string;
  expires?: number;
}

async function checkVpn(
  _key: string | null | undefined,
  db: VpnCheckDb,
  ip: string | string[] | null | undefined,
  _res?: unknown,
): Promise<VpnCheckResult> {
  if (!ip) {
    return { blocked: false, ip: null };
  }

  const cleanIp = normalizeIp(ip) || (Array.isArray(ip) ? ip[0] : ip);
  if (!cleanIp) {
    return { blocked: false, ip: null };
  }

  const cacheKey = `vpncheckcache-${cleanIp}`;

  let ipcache: string | null = null;
  const row = await db.heliactyl.findUnique({ where: { key: cacheKey } });
  if (row) {
    try {
      const parsed = JSON.parse(row.value) as CachedVpnEntry;
      if (parsed.expires && Date.now() > parsed.expires) {
        await db.heliactyl.delete({ where: { key: cacheKey } });
      } else {
        ipcache = parsed.value ?? null;
      }
    } catch {
      /* corrupted cache entry, ignore */
    }
  }

  if (!ipcache) {
    try {
      const response = await axios.get<IpPrivResponse>(
        `https://api.ippriv.com/api/security/${encodeURIComponent(cleanIp)}`,
        {
          timeout: 5000,
        },
      );

      const data = response.data;

      if (data) {
        // Check if VPN, proxy, Tor, or hosting/datacenter IP
        if (
          data.isVPN === true ||
          data.isProxy === true ||
          data.isTor === true ||
          data.isHosting === true
        ) {
          ipcache = "yes";
        } else {
          ipcache = "no";
        }
      }
    } catch {
      // Silently fail - allow request if check fails
      return { blocked: false, ip: cleanIp };
    }
  }

  // Cache result for 48 hours
  if (ipcache) {
    const cacheData = JSON.stringify({ value: ipcache, expires: Date.now() + 172800000 });
    await db.heliactyl.upsert({
      where: { key: cacheKey },
      update: { value: cacheData },
      create: { key: cacheKey, value: cacheData },
    });
  }

  // Block if VPN/proxy detected
  if (ipcache === "yes") {
    return { blocked: true, ip: cleanIp };
  }

  return { blocked: false, ip: cleanIp };
}

/**
 * Check VPN and send response directly (legacy mode)
 */
export async function checkAndBlock(
  key: string | null | undefined,
  db: VpnCheckDb,
  ip: string | string[] | null | undefined,
  res?: VpnResponseLike | null,
): Promise<boolean> {
  const result = await checkVpn(key, db, ip);
  if (result.blocked) {
    if (res && typeof res.send === "function") {
      res.send("VPN Detected! Please disable your VPN to continue.");
    }
    return true;
  }
  return false;
}

export type VpnCheckFn = ((
  key: string | null | undefined,
  db: VpnCheckDb,
  ip: string | string[] | null | undefined,
  res?: unknown,
) => Promise<VpnCheckResult>) & {
  checkAndBlock: typeof checkAndBlock;
};

const vpnCheck: VpnCheckFn = Object.assign(checkVpn, { checkAndBlock });

export default vpnCheck;
