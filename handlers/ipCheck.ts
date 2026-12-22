import net from "node:net";
import {
  normalizeIp,
  expandIpv6,
  getIpv6Subnet64,
  isSpecialIpv6,
  areIpsEquivalent,
  isUserAllowlisted,
  type AntiVpnAllowlistDb,
} from "./antiVpnAllowlist.ts";

export const AUTO_BAN_REASON =
  "Suspicious login detected: this IP address is already associated with a different Discord account.";
export const AUTO_BAN_ACTOR = "System (IP mismatch check)";

export interface AutoBanReasonContext {
  userId: string;
  discordId: string;
  conflictingUserId?: string | null;
  conflictingDiscordId?: string | null;
  ipAddress: string;
}

export interface ParsedAutoBanReason {
  bannedUserId: string | null;
  bannedDiscordId: string | null;
  conflictingUserId: string | null;
  conflictingDiscordId: string | null;
  ipAddress: string | null;
}

export interface IpHistoryRecord {
  ipAddress: string;
  discordId: string;
  userId: string;
}

export type IpHistoryCondition =
  | { ipAddress: string }
  | { ipAddress: { startsWith: string } };

export interface IpCheckDb extends AntiVpnAllowlistDb {
  ipHistory: {
    findFirst: (args: {
      where: {
        OR?: IpHistoryCondition[];
        ipAddress?: string;
        NOT: { discordId: string };
      };
    }) => Promise<IpHistoryRecord | null>;
    findMany: (args: {
      where: {
        ipAddress: { contains: string };
        NOT: { discordId: string };
      };
      take: number;
      orderBy: { createdAt: "desc" };
    }) => Promise<IpHistoryRecord[]>;
    upsert: (args: {
      where: {
        ipAddress_discordId: {
          ipAddress: string;
          discordId: string;
        };
      };
      create: {
        ipAddress: string;
        discordId: string;
        userId: string;
      };
      update: {
        userId: string;
      };
    }) => Promise<unknown>;
  };
  user: {
    update: (args: {
      where: { id: string };
      data: {
        isBanned: boolean;
        banReason: string;
        bannedAt: Date;
        bannedByUserId: null;
        bannedByUsername: string;
      };
    }) => Promise<unknown>;
  };
}

export interface IpCheckResult {
  allowed: boolean;
  allowlistBypassed?: boolean;
  reason?: string;
}

export interface IpCheckService {
  checkAndRecordIp: (
    clientIp: string | string[] | null | undefined,
    discordId: string | null | undefined,
    userId: string | null | undefined,
  ) => Promise<IpCheckResult>;
  AUTO_BAN_REASON: string;
  AUTO_BAN_ACTOR: string;
  buildAutoBanReason: (context: AutoBanReasonContext) => string;
}

export function buildAutoBanReason({
  userId,
  discordId,
  conflictingUserId,
  conflictingDiscordId,
  ipAddress,
}: AutoBanReasonContext): string {
  const details = [
    `Banned user ID: ${userId}`,
    `Banned Discord ID: ${discordId}`,
    `Conflicting user ID: ${conflictingUserId || "unknown"}`,
    `Conflicting Discord ID: ${conflictingDiscordId || "unknown"}`,
    `IP: ${ipAddress}`,
  ].join(" | ");

  return `${AUTO_BAN_REASON} ${details} If you believe this is a mistake, open a support ticket or create a Discord ticket for an unban review.`;
}

function normalizeParsedToken(value: string | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === "unknown") {
    return null;
  }
  return trimmed;
}

export function parseAutoBanReason(
  reason: string | null | undefined,
): ParsedAutoBanReason | null {
  if (!reason || !reason.trim()) {
    return null;
  }

  const bannedUserId = normalizeParsedToken(
    reason.match(/Banned user ID:\s*([^|\s]+)/i)?.[1],
  );
  const bannedDiscordId = normalizeParsedToken(
    reason.match(/Banned Discord ID:\s*([^|\s]+)/i)?.[1],
  );
  const conflictingUserId = normalizeParsedToken(
    reason.match(/Conflicting user ID:\s*([^|\s]+)/i)?.[1],
  );
  const conflictingDiscordId = normalizeParsedToken(
    reason.match(/Conflicting Discord ID:\s*([^|\s]+)/i)?.[1],
  );
  const rawIp = normalizeParsedToken(reason.match(/IP:\s*([^|\s]+)/i)?.[1]);
  const ipAddress = rawIp ? normalizeIp(rawIp) || rawIp : null;

  if (
    !bannedUserId &&
    !bannedDiscordId &&
    !conflictingUserId &&
    !conflictingDiscordId &&
    !ipAddress
  ) {
    return null;
  }

  return {
    bannedUserId,
    bannedDiscordId,
    conflictingUserId,
    conflictingDiscordId,
    ipAddress,
  };
}

export default function createIpCheck(db: IpCheckDb): IpCheckService {
  async function checkAndRecordIp(
    clientIp: string | string[] | null | undefined,
    discordId: string | null | undefined,
    userId: string | null | undefined,
  ): Promise<IpCheckResult> {
    if (!clientIp || !discordId || !userId) {
      return { allowed: true };
    }

    const normalizedIp = normalizeIp(clientIp);
    if (!normalizedIp) {
      return { allowed: true };
    }

    if (await isUserAllowlisted(db, normalizedIp, userId)) {
      return { allowed: true, allowlistBypassed: true };
    }

    const isIpv6 = net.isIP(normalizedIp) === 6;
    let existingRecord: IpHistoryRecord | null = null;

    if (isIpv6) {
      if (isSpecialIpv6(normalizedIp)) {
        // Loopback / special IPv6 must only match exact address, querying normalized and expanded canonical forms
        const expandedSpecial = expandIpv6(normalizedIp);
        const specialConditions: IpHistoryCondition[] = [{ ipAddress: normalizedIp }];
        if (expandedSpecial && expandedSpecial !== normalizedIp) {
          specialConditions.push({ ipAddress: expandedSpecial });
        }
        existingRecord = await db.ipHistory.findFirst({
          where: {
            OR: specialConditions,
            NOT: { discordId },
          },
        });
      } else {
        const subnet = getIpv6Subnet64(normalizedIp);
        const conditions: IpHistoryCondition[] = subnet
          ? [
              { ipAddress: { startsWith: subnet.expandedPrefix } },
              { ipAddress: { startsWith: subnet.shortPrefix } },
              { ipAddress: normalizedIp },
            ]
          : [{ ipAddress: normalizedIp }];

        if (subnet?.compressedPrefix) {
          conditions.push({ ipAddress: { startsWith: subnet.compressedPrefix } });
        }

        existingRecord = await db.ipHistory.findFirst({
          where: {
            OR: conditions,
            NOT: { discordId },
          },
        });

        // Fallback check for any legacy IPv6 records matching subnet equivalence
        if (!existingRecord) {
          const potentialRecords = await db.ipHistory.findMany({
            where: {
              ipAddress: { contains: ":" },
              NOT: { discordId },
            },
            take: 100,
            orderBy: { createdAt: "desc" },
          });
          existingRecord =
            potentialRecords.find((r) => areIpsEquivalent(r.ipAddress, normalizedIp)) || null;
        }
      }
    } else {
      existingRecord = await db.ipHistory.findFirst({
        where: {
          ipAddress: normalizedIp,
          NOT: { discordId },
        },
      });
    }

    if (existingRecord) {
      const reason = buildAutoBanReason({
        userId,
        discordId,
        conflictingUserId: existingRecord.userId,
        conflictingDiscordId: existingRecord.discordId,
        ipAddress: normalizedIp,
      });

      await db.user.update({
        where: { id: userId },
        data: {
          isBanned: true,
          banReason: reason,
          bannedAt: new Date(),
          bannedByUserId: null,
          bannedByUsername: AUTO_BAN_ACTOR,
        },
      });

      return {
        allowed: false,
        reason,
      };
    }

    // Store the canonical expanded address for every IPv6 address
    const recordIp = isIpv6 ? expandIpv6(normalizedIp) || normalizedIp : normalizedIp;

    await db.ipHistory.upsert({
      where: {
        ipAddress_discordId: {
          ipAddress: recordIp,
          discordId,
        },
      },
      create: {
        ipAddress: recordIp,
        discordId,
        userId,
      },
      update: {
        userId,
      },
    });

    return { allowed: true };
  }

  return {
    checkAndRecordIp,
    AUTO_BAN_REASON,
    AUTO_BAN_ACTOR,
    buildAutoBanReason,
  };
}
