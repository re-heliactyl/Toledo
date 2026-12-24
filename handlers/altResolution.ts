import type { PrismaClient } from "../generated/sqlite-client/index.js";
import {
  areIpsEquivalent,
  expandIpv6,
  getIpMatchKey,
  normalizeIp,
} from "./antiVpnAllowlist.ts";
import { parseAutoBanReason, type ParsedAutoBanReason } from "./ipCheck.ts";

export interface AltUserRecord {
  id: string;
  username: string;
  email: string;
  skyportId: number | null;
  discordId: string | null;
  isBanned: boolean;
  banReason: string | null;
  bannedAt: Date | null;
  bannedByUserId: string | null;
  bannedByUsername: string | null;
  createdAt: Date;
  coins: number;
}

export interface AltIpHistoryEntry {
  id: string;
  ipAddress: string;
  discordId: string;
  userId: string;
  createdAt: Date;
}

export type AltDetectionSource =
  | "ban_reason"
  | "reverse_ban_reason"
  | "ip_history"
  | "ip_search"
  | "manual";

export interface SerializedAltUser {
  id: string;
  username: string;
  email: string;
  skyportId: number | null;
  discordId: string | null;
  isBanned: boolean;
  banReason: string | null;
  bannedAt: string | null;
  bannedByUsername: string | null;
  createdAt: string;
  coins: number;
  ipHistory: Array<{
    id: string;
    ipAddress: string;
    createdAt: string;
  }>;
  parsedBanReason: ParsedAutoBanReason | null;
  detectionSources: AltDetectionSource[];
}

export interface InspectAltConflictResult {
  primaryUser: SerializedAltUser | null;
  candidates: SerializedAltUser[];
  sharedIps: string[];
  searchedIp: string | null;
}

export interface ResolveAltConflictInput {
  keepIdentifier: string;
  banIdentifier: string;
  banReason?: string;
  clearIpHistory?: boolean;
  allowlistIp?: boolean;
  ipAddress?: string;
  actor: {
    id?: string | null;
    username?: string | null;
  } | null;
  actorIp?: string | null;
  /** Called for both resolved accounts before anything is written; throw to refuse the resolution. */
  authorizeTarget?: (user: AltUserRecord) => Promise<void>;
}

export interface ResolveAltConflictResult {
  keptUser: AltUserRecord;
  bannedUser: AltUserRecord;
  clearedIpCount: number;
  transferredIps: string[];
  allowlistedIp: string | null;
}

export class AltResolutionError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const ALT_USER_SELECT = {
  id: true,
  username: true,
  email: true,
  skyportId: true,
  discordId: true,
  isBanned: true,
  banReason: true,
  bannedAt: true,
  bannedByUserId: true,
  bannedByUsername: true,
  createdAt: true,
  coins: true,
} as const;

function getIpOwnershipWhere(user: Pick<AltUserRecord, "id" | "discordId">) {
  return user.discordId
    ? { OR: [{ userId: user.id }, { discordId: user.discordId }] }
    : { userId: user.id };
}

function toCanonicalRecordIp(ipAddress: string): string | null {
  const normalized = normalizeIp(ipAddress);
  if (!normalized) return null;
  return expandIpv6(normalized) || normalized;
}

/**
 * Resolve a local user by id, Discord ID, Skyport ID (safe 32-bit int), username, or email.
 */
export async function resolveFlexibleUser(
  db: PrismaClient,
  identifier: string,
): Promise<AltUserRecord | null> {
  const trimmed = identifier.trim();
  if (!trimmed) return null;

  // Skyport IDs are 32-bit ints; Discord snowflakes (17-20 digits) must not be passed as skyportId.
  let skyportMatch: number | null = null;
  if (/^\d{1,9}$/.test(trimmed)) {
    const parsed = Number.parseInt(trimmed, 10);
    if (parsed > 0 && parsed <= 2_147_483_647) {
      skyportMatch = parsed;
    }
  }

  return db.user.findFirst({
    where: {
      OR: [
        { id: trimmed },
        { discordId: trimmed },
        { username: trimmed },
        { email: trimmed },
        ...(skyportMatch !== null ? [{ skyportId: skyportMatch }] : []),
      ],
    },
    select: ALT_USER_SELECT,
  });
}

async function serializeAltUser(
  db: PrismaClient,
  user: AltUserRecord,
  sources: AltDetectionSource[],
): Promise<SerializedAltUser> {
  const historyRows = await db.ipHistory.findMany({
    where: getIpOwnershipWhere(user),
    orderBy: { createdAt: "desc" },
    take: 50,
  });

  return {
    id: user.id,
    username: user.username,
    email: user.email,
    skyportId: user.skyportId,
    discordId: user.discordId,
    isBanned: user.isBanned,
    banReason: user.banReason,
    bannedAt: user.bannedAt ? user.bannedAt.toISOString() : null,
    bannedByUsername: user.bannedByUsername,
    createdAt: user.createdAt.toISOString(),
    coins: user.coins,
    ipHistory: historyRows.map((row) => ({
      id: row.id,
      ipAddress: row.ipAddress,
      createdAt: row.createdAt.toISOString(),
    })),
    parsedBanReason: parseAutoBanReason(user.banReason),
    detectionSources: Array.from(new Set(sources)),
  };
}

/**
 * Inspect an account (or IP address) and discover linked / conflicting accounts across
 * auto-ban reasons (forward & reverse) and IpHistory (exact IPv4 and IPv6 /64 matches).
 */
export async function inspectAltConflict(
  db: PrismaClient,
  query: string,
  altQuery?: string,
): Promise<InspectAltConflictResult> {
  const trimmedQuery = query.trim();
  const normalizedSearchIp = normalizeIp(trimmedQuery);
  const primaryUser = await resolveFlexibleUser(db, trimmedQuery);

  const candidateSources = new Map<string, Set<AltDetectionSource>>();
  const candidateUsers = new Map<string, AltUserRecord>();
  const sharedIpSet = new Set<string>();

  const registerCandidate = (user: AltUserRecord | null, source: AltDetectionSource) => {
    if (!user) return;
    if (primaryUser && user.id === primaryUser.id) return;
    candidateUsers.set(user.id, user);
    const existing = candidateSources.get(user.id) ?? new Set<AltDetectionSource>();
    existing.add(source);
    candidateSources.set(user.id, existing);
  };

  if (!primaryUser && normalizedSearchIp) {
    // Allow staff to paste an IP address from a ban screenshot directly.
    const allHistory = await db.ipHistory.findMany({
      orderBy: { createdAt: "desc" },
      take: 500,
    });
    const matchedRows = allHistory.filter((row) =>
      areIpsEquivalent(row.ipAddress, normalizedSearchIp),
    );
    const userIds = Array.from(new Set(matchedRows.map((row) => row.userId)));
    const discordIds = Array.from(new Set(matchedRows.map((row) => row.discordId)));
    if (userIds.length > 0 || discordIds.length > 0) {
      const matchedUsers = await db.user.findMany({
        where: {
          OR: [
            ...(userIds.length > 0 ? [{ id: { in: userIds } }] : []),
            ...(discordIds.length > 0 ? [{ discordId: { in: discordIds } }] : []),
          ],
        },
        select: ALT_USER_SELECT,
      });
      for (const matched of matchedUsers) {
        registerCandidate(matched, "ip_search");
      }
    }
    sharedIpSet.add(normalizedSearchIp);

    // Also include banned users whose auto-ban IP matches (including IPv6 /64 subnet).
    const reasonMatches = await db.user.findMany({
      where: {
        isBanned: true,
        banReason: { contains: "IP:" },
      },
      select: ALT_USER_SELECT,
      orderBy: { bannedAt: "desc" },
      take: 100,
    });
    for (const matched of reasonMatches) {
      const parsed = parseAutoBanReason(matched.banReason);
      if (parsed?.ipAddress && areIpsEquivalent(parsed.ipAddress, normalizedSearchIp)) {
        registerCandidate(matched, "ban_reason");
      }
    }
  }

  if (primaryUser) {
    const parsedPrimary = parseAutoBanReason(primaryUser.banReason);
    if (parsedPrimary?.ipAddress) {
      sharedIpSet.add(parsedPrimary.ipAddress);
    }

    // 1. Conflicting account named directly inside primaryUser's banReason
    if (parsedPrimary?.conflictingUserId || parsedPrimary?.conflictingDiscordId) {
      const directConflicts = await db.user.findMany({
        where: {
          OR: [
            ...(parsedPrimary.conflictingUserId
              ? [{ id: parsedPrimary.conflictingUserId }]
              : []),
            ...(parsedPrimary.conflictingDiscordId
              ? [{ discordId: parsedPrimary.conflictingDiscordId }]
              : []),
          ],
        },
        select: ALT_USER_SELECT,
      });
      for (const c of directConflicts) {
        registerCandidate(c, "ban_reason");
      }
    }

    // 2. Reverse lookup: other accounts whose auto-ban reason points to primaryUser
    const reverseMatches = await db.user.findMany({
      where: {
        id: { not: primaryUser.id },
        isBanned: true,
        OR: [
          { banReason: { contains: primaryUser.id } },
          ...(primaryUser.discordId
            ? [{ banReason: { contains: primaryUser.discordId } }]
            : []),
        ],
      },
      select: ALT_USER_SELECT,
      take: 25,
    });
    for (const candidate of reverseMatches) {
      const parsedCandidate = parseAutoBanReason(candidate.banReason);
      const matchesPrimary =
        parsedCandidate?.conflictingUserId === primaryUser.id ||
        (Boolean(primaryUser.discordId) &&
          parsedCandidate?.conflictingDiscordId === primaryUser.discordId);
      if (matchesPrimary) {
        registerCandidate(candidate, "reverse_ban_reason");
        if (parsedCandidate?.ipAddress) {
          sharedIpSet.add(parsedCandidate.ipAddress);
        }
      }
    }

    // 3. Shared IpHistory lookup (same IPv4 or same IPv6 /64 subnet)
    const primaryIps = await db.ipHistory.findMany({
      where: getIpOwnershipWhere(primaryUser),
      orderBy: { createdAt: "desc" },
      take: 50,
    });
    const probeIps = [
      ...primaryIps.map((row) => row.ipAddress),
      ...(parsedPrimary?.ipAddress ? [parsedPrimary.ipAddress] : []),
    ];

    if (probeIps.length > 0) {
      const recentHistory = await db.ipHistory.findMany({
        where: {
          userId: { not: primaryUser.id },
          ...(primaryUser.discordId ? { discordId: { not: primaryUser.discordId } } : {}),
        },
        orderBy: { createdAt: "desc" },
        take: 500,
      });

      const matchedHistory = recentHistory.filter((row) =>
        probeIps.some((probeIp) => areIpsEquivalent(row.ipAddress, probeIp)),
      );
      for (const row of matchedHistory) {
        sharedIpSet.add(normalizeIp(row.ipAddress) || row.ipAddress);
      }

      if (matchedHistory.length > 0) {
        const userIds = Array.from(new Set(matchedHistory.map((row) => row.userId)));
        const discordIds = Array.from(new Set(matchedHistory.map((row) => row.discordId)));
        const historyUsers = await db.user.findMany({
          where: {
            OR: [
              { id: { in: userIds } },
              { discordId: { in: discordIds } },
            ],
          },
          select: ALT_USER_SELECT,
        });
        for (const candidate of historyUsers) {
          registerCandidate(candidate, "ip_history");
        }
      }
    }
  }

  if (altQuery && altQuery.trim()) {
    const manualAlt = await resolveFlexibleUser(db, altQuery);
    registerCandidate(manualAlt, "manual");
  }

  const serializedPrimary = primaryUser
    ? await serializeAltUser(db, primaryUser, [])
    : null;
  const serializedCandidates = await Promise.all(
    Array.from(candidateUsers.values()).map((candidate) =>
      serializeAltUser(
        db,
        candidate,
        Array.from(candidateSources.get(candidate.id) ?? ["manual"]),
      ),
    ),
  );

  return {
    primaryUser: serializedPrimary,
    candidates: serializedCandidates,
    sharedIps: Array.from(sharedIpSet),
    searchedIp: normalizedSearchIp,
  };
}

/**
 * Atomically unban the kept account, ban the alt account, clear the alt's IP history,
 * and transfer conflicting IPs to the kept account so it can log in without re-triggering
 * the IP mismatch auto-ban.
 */
export async function resolveAltConflict(
  db: PrismaClient,
  input: ResolveAltConflictInput,
): Promise<ResolveAltConflictResult> {
  const keepUser = await resolveFlexibleUser(db, input.keepIdentifier);
  if (!keepUser) {
    throw new AltResolutionError(404, "Account to keep was not found");
  }

  const banUser = await resolveFlexibleUser(db, input.banIdentifier);
  if (!banUser) {
    throw new AltResolutionError(404, "Alt account to ban was not found");
  }

  if (keepUser.id === banUser.id) {
    throw new AltResolutionError(400, "Account to keep and alt account must be different");
  }

  if (input.actor?.id && banUser.id === input.actor.id) {
    throw new AltResolutionError(400, "You cannot ban your own account");
  }

  await input.authorizeTarget?.(banUser);
  await input.authorizeTarget?.(keepUser);

  const parsedKeep = parseAutoBanReason(keepUser.banReason);
  const parsedBan = parseAutoBanReason(banUser.banReason);
  const explicitIp = input.ipAddress ? normalizeIp(input.ipAddress) : null;
  if (input.ipAddress && !explicitIp) {
    throw new AltResolutionError(400, "Provided IP address is invalid");
  }

  const shouldClearIpHistory = input.clearIpHistory !== false;
  const resolvedBanReason =
    input.banReason?.trim() ||
    `Alt account of ${keepUser.username} (User ID: ${keepUser.id}${
      keepUser.discordId ? `, Discord: ${keepUser.discordId}` : ""
    }). Main account kept active; alt account suspended.`;

  const actorUsername = input.actor?.username || "staff";
  const allowlistCandidateIp =
    explicitIp || parsedKeep?.ipAddress || parsedBan?.ipAddress || null;

  return db.$transaction(async (tx) => {
    const banUserIps = await tx.ipHistory.findMany({
      where: getIpOwnershipWhere(banUser),
      orderBy: { createdAt: "desc" },
    });

    const candidateTransferIps = [
      ...(explicitIp ? [explicitIp] : []),
      ...(parsedKeep?.ipAddress ? [parsedKeep.ipAddress] : []),
      ...(parsedBan?.ipAddress ? [parsedBan.ipAddress] : []),
      ...banUserIps.map((row) => row.ipAddress),
    ];

    let clearedIpCount = 0;
    const transferredIps: string[] = [];

    if (shouldClearIpHistory) {
      const deleted = await tx.ipHistory.deleteMany({
        where: getIpOwnershipWhere(banUser),
      });
      clearedIpCount = deleted.count;

      if (keepUser.discordId) {
        const seenKeys = new Set<string>();
        for (const rawIp of candidateTransferIps) {
          const canonicalIp = toCanonicalRecordIp(rawIp);
          const matchKey = getIpMatchKey(rawIp);
          if (!canonicalIp || !matchKey || seenKeys.has(matchKey)) {
            continue;
          }
          seenKeys.add(matchKey);

          await tx.ipHistory.upsert({
            where: {
              ipAddress_discordId: {
                ipAddress: canonicalIp,
                discordId: keepUser.discordId,
              },
            },
            create: {
              ipAddress: canonicalIp,
              discordId: keepUser.discordId,
              userId: keepUser.id,
            },
            update: {
              userId: keepUser.id,
            },
          });
          transferredIps.push(canonicalIp);
        }
      }
    }

    const updatedBanned = await tx.user.update({
      where: { id: banUser.id },
      data: {
        isBanned: true,
        banReason: resolvedBanReason,
        bannedAt: new Date(),
        bannedByUserId: input.actor?.id || null,
        bannedByUsername: actorUsername,
      },
      select: ALT_USER_SELECT,
    });

    await tx.notification.create({
      data: {
        userId: banUser.id,
        action: "user:ban",
        name: `Account banned by ${actorUsername} (alt account resolution)`,
      },
    });

    const updatedKept = await tx.user.update({
      where: { id: keepUser.id },
      data: {
        isBanned: false,
        banReason: null,
        bannedAt: null,
        bannedByUserId: null,
        bannedByUsername: null,
      },
      select: ALT_USER_SELECT,
    });

    await tx.notification.create({
      data: {
        userId: keepUser.id,
        action: "user:unban",
        name: `Account unbanned by ${actorUsername} (alt account resolved)`,
      },
    });

    let allowlistedIp: string | null = null;
    if (input.allowlistIp) {
      const targetAllowIp = normalizeIp(
        allowlistCandidateIp || banUserIps[0]?.ipAddress || null,
      );
      if (targetAllowIp) {
        const reason = `Alt conflict resolved by ${actorUsername}: kept ${keepUser.username}, banned alt ${banUser.username}`;
        const existingEntry = await tx.antiVpnAllowlist.findUnique({
          where: { ipAddress: targetAllowIp },
          include: { users: true },
        });
        const allowlist = await tx.antiVpnAllowlist.upsert({
          where: { ipAddress: targetAllowIp },
          update: { reason },
          create: {
            ipAddress: targetAllowIp,
            reason,
            createdByUserId: input.actor?.id || null,
            createdByUsername: actorUsername,
          },
        });
        await tx.antiVpnAllowlistUser.upsert({
          where: {
            allowlistId_userId: {
              allowlistId: allowlist.id,
              userId: keepUser.id,
            },
          },
          update: {},
          create: {
            allowlistId: allowlist.id,
            userId: keepUser.id,
          },
        });
        await tx.antiVpnAllowlistAudit.create({
          data: {
            allowlistId: allowlist.id,
            action: existingEntry ? "link" : "create",
            actorUserId: input.actor?.id || null,
            actorUsername,
            actorIpAddress: input.actorIp || null,
            oldValue: existingEntry
              ? JSON.stringify({
                  ipAddress: existingEntry.ipAddress,
                  reason: existingEntry.reason,
                  linkedUserIds: existingEntry.users.map((u) => u.userId),
                })
              : null,
            newValue: JSON.stringify({
              ipAddress: targetAllowIp,
              reason,
              linkedUserId: keepUser.id,
            }),
          },
        });
        allowlistedIp = targetAllowIp;
      }
    }

    return {
      keptUser: updatedKept,
      bannedUser: updatedBanned,
      clearedIpCount,
      transferredIps,
      allowlistedIp,
    };
  });
}
