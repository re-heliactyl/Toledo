import net from "node:net";

export interface Ipv6Subnet64 {
  expanded: string;
  expandedPrefix: string;
  shortPrefix: string;
  compressedPrefix: string | null;
}

export interface ClientIpRequest {
  ip?: string;
  socket?: {
    remoteAddress?: string | null;
  } | null;
  app?: {
    get?: (setting: string) => unknown;
  } | null;
  headers?: Record<string, string | string[] | undefined> | null;
}

export interface AllowlistEntry {
  id: string;
  ipAddress: string;
  reason: string;
}

export interface AntiVpnAllowlistDb {
  antiVpnAllowlist: {
    findFirst: (args: {
      where: {
        ipAddress: string;
        users: {
          some: { userId: string };
        };
      };
      select: {
        id: true;
        ipAddress: true;
        reason: true;
      };
    }) => Promise<AllowlistEntry | null>;
    findMany: (args: {
      where: {
        users: {
          some: { userId: string };
        };
      };
      select: {
        id: true;
        ipAddress: true;
        reason: true;
      };
    }) => Promise<AllowlistEntry[]>;
  };
}

/**
 * Expand an IPv6 address to its full 8 4-digit hexadecimal groups (39 chars).
 * Example: '2001:db8::1' -> '2001:0db8:0000:0000:0000:0000:0000:0001'
 */
export function expandIpv6(ip: string | null | undefined): string | null {
  if (!ip || net.isIP(ip) !== 6) return null;
  // If IPv4-mapped, do not expand as pure IPv6
  if (ip.includes(".")) return null;

  const lower = ip.toLowerCase();
  let full: string[];
  if (lower.includes("::")) {
    const [left, right] = lower.split("::");
    const leftParts = left ? left.split(":").filter(Boolean) : [];
    const rightParts = right ? right.split(":").filter(Boolean) : [];
    const missing = Math.max(0, 8 - (leftParts.length + rightParts.length));
    const zeros = Array<string>(missing).fill("0000");
    full = [...leftParts, ...zeros, ...rightParts];
  } else {
    full = lower.split(":");
  }
  return full.map((p) => p.padStart(4, "0")).join(":");
}

/**
 * Check if an IPv6 address is a special address that should not be grouped by /64
 * (e.g. loopback ::1, unspecified ::, or link-local fe80::)
 */
export function isSpecialIpv6(ip: string | null | undefined): boolean {
  const norm = normalizeIp(ip);
  if (!norm || net.isIP(norm) !== 6) return false;
  const exp = expandIpv6(norm);
  if (!exp) return false;
  // ::1 loopback
  if (exp === "0000:0000:0000:0000:0000:0000:0000:0001") return true;
  // :: unspecified
  if (exp === "0000:0000:0000:0000:0000:0000:0000:0000") return true;
  // fe80::/10 link-local (covers fe80:: through febf::)
  const firstWord = Number.parseInt(exp.split(":")[0], 16);
  if ((firstWord & 0xffc0) === 0xfe80) return true;
  return false;
}

/**
 * Clean and normalize any IP address (IPv4 or IPv6).
 * Handles:
 * - Arrays or comma-separated proxy headers (takes client IP)
 * - Quotes and whitespace
 * - IPv4-mapped IPv6 (::ffff:192.168.1.1)
 * - Bracketed IPv6 ([2001:db8::1] or [2001:db8::1]:443, [::ffff:192.168.1.1])
 * - IPv4 with port (1.2.3.4:8080)
 */
export function normalizeIp(ipAddress: string | string[] | null | undefined): string | null {
  if (!ipAddress) return null;

  let str = String(ipAddress).split(",")[0].trim().replace(/^["']+|["']+$/g, "");

  // Strip brackets from bracketed IPv6 (with or without port, including IPv4-mapped)
  const bracketMatch = str.match(/^\[([a-fA-F0-9:.]+)\](?::\d+)?$/);
  if (bracketMatch) {
    str = bracketMatch[1];
  }

  // Handle IPv4-mapped IPv6 (e.g. ::ffff:192.168.1.1)
  if (str.toLowerCase().startsWith("::ffff:")) {
    str = str.slice(7);
  }

  // Strip port from IPv4 if present (e.g. 192.168.1.1:8080)
  if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(str)) {
    str = str.split(":")[0];
  }

  const version = net.isIP(str);
  if (version === 4) {
    return str;
  }
  if (version === 6) {
    return str.toLowerCase();
  }

  return null;
}

/**
 * Extract the /64 prefix information for an IPv6 address.
 * Under RFC 4941 / SLAAC, ISPs assign a /64 subnet to a subscriber.
 */
export function getIpv6Subnet64(ip: string): Ipv6Subnet64 | null {
  const expanded = expandIpv6(ip);
  if (!expanded) return null;
  const parts = expanded.split(":");
  const expandedPrefix = `${parts.slice(0, 4).join(":")}:`;
  const shortParts = parts.slice(0, 4).map((p) => p.replace(/^0+/, "") || "0");
  const shortPrefix = `${shortParts.join(":")}:`;

  // Compute compressed prefix if ends with trailing zeros (e.g. 2001:db8:0:0: -> 2001:db8::)
  let compressedPrefix: string | null = null;
  const unpaddedStr = shortParts.join(":");
  if (unpaddedStr.endsWith(":0:0")) {
    compressedPrefix = `${unpaddedStr.slice(0, -4)}::`;
  } else if (unpaddedStr.endsWith(":0")) {
    compressedPrefix = `${unpaddedStr.slice(0, -2)}::`;
  }

  return { expanded, expandedPrefix, shortPrefix, compressedPrefix };
}

/**
 * Derive a privacy-preserving, dual-stack canonical match key for an IP address:
 * - IPv4 addresses keep their normalized /32 string.
 * - Special IPv6 addresses (loopback, unspecified, link-local) keep their full expanded form.
 * - Standard IPv6 addresses collapse to their /64 subnet prefix (RFC 4941 / SLAAC).
 * - Invalid or empty values return null.
 */
export function getIpMatchKey(ipAddress: string | string[] | null | undefined): string | null {
  const normalized = normalizeIp(ipAddress);
  if (!normalized) return null;

  const version = net.isIP(normalized);
  if (version === 4) {
    return normalized;
  }
  if (version === 6) {
    if (isSpecialIpv6(normalized)) {
      return expandIpv6(normalized);
    }
    const subnet = getIpv6Subnet64(normalized);
    return subnet ? `${subnet.expandedPrefix}:/64` : expandIpv6(normalized);
  }
  return null;
}

/**
 * Check if two IP addresses are equivalent:
 * - Equal IPv4 addresses
 * - Equal IPv6 addresses
 * - Or two IPv6 addresses within the same /64 subnet (handles privacy extension rotations)
 */
export function areIpsEquivalent(
  ip1: string | string[] | null | undefined,
  ip2: string | string[] | null | undefined,
): boolean {
  const k1 = getIpMatchKey(ip1);
  const k2 = getIpMatchKey(ip2);
  return Boolean(k1 && k2 && k1 === k2);
}

/**
 * Retrieve the client IP address from the Express request.
 * Only trusts proxy headers when Express trust proxy is configured,
 * otherwise safely defaults to the direct socket address.
 */
export function getClientIp(req: ClientIpRequest | null | undefined): string | null {
  if (!req) return null;

  // 1. If Express resolved req.ip (e.g. app.set('trust proxy', 1)), use it if valid
  if (req.ip) {
    const norm = normalizeIp(req.ip);
    if (norm) return norm;
  }

  const socketIp = normalizeIp(req.socket?.remoteAddress);

  // 2. Only inspect forwarded proxy headers if the request is from a trusted proxy setup
  const trustProxyConfig = req.app?.get?.("trust proxy");
  if (trustProxyConfig) {
    if (req.headers?.["cf-connecting-ip"]) {
      const cfIp = normalizeIp(req.headers["cf-connecting-ip"]);
      if (cfIp) return cfIp;
    }

    if (req.headers?.["x-real-ip"]) {
      const realIp = normalizeIp(req.headers["x-real-ip"]);
      if (realIp) return realIp;
    }

    if (req.headers?.["x-forwarded-for"]) {
      const hops = String(req.headers["x-forwarded-for"])
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      // Select candidate counting from the right (closest untrusted hop)
      const candidate = hops[hops.length - 1] || hops[0];
      const normForwarded = normalizeIp(candidate);
      if (normForwarded) return normForwarded;
    }
  }

  return socketIp;
}

/**
 * Find allowlist entry for a user.
 * Supports exact IPv4/IPv6 matches, as well as /64 subnet matches for IPv6.
 */
export async function findUserAllowlistEntry(
  db: AntiVpnAllowlistDb,
  ipAddress: string | string[] | null | undefined,
  userId: string,
): Promise<AllowlistEntry | null> {
  const normalizedIp = normalizeIp(ipAddress);
  if (!normalizedIp || !userId) return null;

  // 1. Direct match
  const directMatch = await db.antiVpnAllowlist.findFirst({
    where: {
      ipAddress: normalizedIp,
      users: {
        some: { userId },
      },
    },
    select: {
      id: true,
      ipAddress: true,
      reason: true,
    },
  });

  if (directMatch) return directMatch;

  // 2. Subnet /64 match for IPv6
  if (net.isIP(normalizedIp) === 6) {
    const userAllowlists = await db.antiVpnAllowlist.findMany({
      where: {
        users: {
          some: { userId },
        },
      },
      select: {
        id: true,
        ipAddress: true,
        reason: true,
      },
    });

    for (const entry of userAllowlists) {
      if (areIpsEquivalent(entry.ipAddress, normalizedIp)) {
        return entry;
      }
    }
  }

  return null;
}

export async function isUserAllowlisted(
  db: AntiVpnAllowlistDb,
  ipAddress: string | string[] | null | undefined,
  userId: string,
): Promise<boolean> {
  return Boolean(await findUserAllowlistEntry(db, ipAddress, userId));
}

export default {
  normalizeIp,
  expandIpv6,
  isSpecialIpv6,
  getIpv6Subnet64,
  areIpsEquivalent,
  getClientIp,
  findUserAllowlistEntry,
  isUserAllowlisted,
};
