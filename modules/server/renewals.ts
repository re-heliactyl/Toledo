import express from "express";
import type { Application, Request, Response } from "express";
import type { PrismaClient, ServerRenewal } from "../../generated/sqlite-client/index.js";
import { validate, schemas } from "../../handlers/validate.ts";
import loadConfig from "../../handlers/config.ts";
import cache from "../../handlers/cache.ts";
import { isAuthenticated, ownsServer, isServerOwner, invalidateOwnershipCache } from "./core.ts";
import { removeServerSubdomains } from "./subdomains.ts";
import { skyport, adaptApplicationServer } from "../../handlers/skyportRuntime.ts";
import { clearServerSuspension, isServerSuspended } from "../../handlers/suspensions.ts";
import { withoutActiveDeletionClaim } from "../../handlers/renewalClaims.ts";

interface RenewalSettingsConfig {
  renewal?: {
    enabled?: boolean;
    renewal_period_days?: number;
    renewal_window_hours?: number;
    check_interval_minutes?: number;
    auto_delete_enabled?: boolean;
    auto_delete_after_days?: number;
    api_delay_ms?: number;
  };
}

interface RenewalConfig {
  enabled: boolean;
  renewalPeriodDays: number;
  renewalWindowHours: number;
  checkIntervalMinutes: number;
  autoDeleteEnabled: boolean;
  autoDeleteAfterDays: number;
  apiDelayMs: number;
}

export interface RenewalRecord {
  id?: string;
  serverId?: string;
  serverIdentifier: string;
  panelId: number | null;
  userId: string | null;
  expiresAt: string | null;
  nextRenewalAt: string | null;
  lastRenewedAt: string | null;
  expiredAt: string | null;
  lastAutoRenewedAt?: string | null;
  isActive: boolean;
  renewalCount: number;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface RenewalWriteData {
  panelId?: number | string | null;
  userId?: string | null;
  expiresAt?: string | Date | null;
  nextRenewalAt?: string | Date | null;
  lastRenewedAt?: string | Date | null;
  expiredAt?: string | Date | null;
  lastAutoRenewedAt?: string | Date | null;
  renewalCount?: number;
  isActive?: boolean;
  serverIdentifier?: string;
}

interface ServerAttributesLike {
  identifier?: string | null;
  id?: number | null;
  user_id?: number;
  user?: number;
}

const settings = loadConfig("./config.toml") as RenewalSettingsConfig;

export const HeliactylModule = {
  name: "Server -> Renewals",
  version: "1.2.1",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Configurable server renewal and expiration management via Skyport",
  author: {
    name: "aachul123",
    email: "ludo@overnode.fr",
    url: "https://achul123.pages.dev/",
  },
  dependencies: [{ name: "server/core", optional: false }],
  permissions: [],
  routes: [],
  config: {},
  hooks: [],
  tags: ["core"],
  license: "MIT",
};

const RENEWAL_KEY_PREFIX = "server-renewal:";
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DEFAULT_SYNC_INTERVAL_MS = 12 * HOUR_MS;

let maintenanceDb: PrismaClient | null = null;
let renewalTicker: ReturnType<typeof setInterval> | null = null;
let maintenanceRunning = false;
let lastCheckAt = 0;
let lastSyncAt = 0;

function toPositiveInt(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : fallback;
}

function toNonNegativeInt(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed) : fallback;
}

function getRenewalConfig(): RenewalConfig {
  const renewal = settings.renewal || {};

  return {
    enabled: renewal.enabled ?? true,
    renewalPeriodDays: toPositiveInt(renewal.renewal_period_days, 2),
    renewalWindowHours: toPositiveInt(renewal.renewal_window_hours, 24),
    checkIntervalMinutes: toPositiveInt(renewal.check_interval_minutes, 5),
    autoDeleteEnabled: renewal.auto_delete_enabled ?? true,
    autoDeleteAfterDays: toPositiveInt(renewal.auto_delete_after_days, 7),
    apiDelayMs: toNonNegativeInt(renewal.api_delay_ms, 1000),
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isValidDateString(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(new Date(value).getTime());
}

function stripLegacyBypassFields(record: RenewalRecord): {
  record: RenewalRecord;
  changed: boolean;
} {
  const nextRecord: Record<string, unknown> = { ...record };
  let changed = false;

  for (const key of Object.keys(nextRecord)) {
    if (key.toLowerCase().includes("bypass")) {
      delete nextRecord[key];
      changed = true;
    }
  }

  return { record: nextRecord as unknown as RenewalRecord, changed };
}

function formatDuration(ms: number) {
  const safeMs = Math.max(0, Math.floor(ms));
  const totalSeconds = Math.floor(safeMs / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  return {
    totalMs: safeMs,
    totalSeconds,
    days,
    hours,
    minutes,
    seconds,
  };
}

function parseRenewalRow(row: { key: string; value: string }): RenewalWriteData | null {
  try {
    return JSON.parse(row.value) as RenewalWriteData;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`[Renewal] Failed to parse record ${row.key}:`, msg);
    return null;
  }
}

function formatRenewalRecord(row: ServerRenewal): RenewalRecord;
function formatRenewalRecord(row: ServerRenewal | null): RenewalRecord | null;
function formatRenewalRecord(row: ServerRenewal | null): RenewalRecord | null {
  if (!row) return null;
  const toIso = (val: Date | string | null | undefined): string | null =>
    val instanceof Date ? val.toISOString() : val ? new Date(val).toISOString() : null;

  const expiresIso = toIso(row.expiresAt);
  return {
    id: row.id,
    serverId: row.serverId,
    serverIdentifier: row.serverId,
    panelId: row.panelId ?? null,
    userId: row.userId ?? null,
    expiresAt: expiresIso,
    nextRenewalAt: expiresIso,
    lastRenewedAt: toIso(row.lastRenewedAt),
    expiredAt: toIso(row.expiredAt),
    lastAutoRenewedAt: toIso(row.lastAutoRenewedAt),
    isActive: row.isActive ?? true,
    renewalCount: row.renewalCount ?? 0,
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
  };
}

export async function writeRenewalRecord(
  db: PrismaClient,
  identifier: string,
  data: RenewalWriteData,
): Promise<RenewalRecord> {
  let validUserId: string | null | undefined = undefined;
  if (data.userId !== undefined) {
    if (data.userId) {
      const user = await db.user
        .findUnique({ where: { id: data.userId }, select: { id: true } })
        .catch(() => null);
      validUserId = user ? user.id : null;
    } else {
      validUserId = null;
    }
  }

  const expiresAtRaw = data.nextRenewalAt !== undefined ? data.nextRenewalAt : data.expiresAt;
  let parsedExpiresAt: Date | undefined = undefined;
  if (expiresAtRaw !== undefined) {
    if (expiresAtRaw) {
      const d = new Date(expiresAtRaw);
      parsedExpiresAt = Number.isNaN(d.getTime()) ? new Date() : d;
    } else {
      parsedExpiresAt = new Date();
    }
  }

  const parseOptionalDate = (val: string | Date | null | undefined): Date | null | undefined => {
    if (val === undefined) return undefined;
    if (!val) return null;
    const d = new Date(val);
    return Number.isNaN(d.getTime()) ? null : d;
  };

  const parsedLastRenewedAt = parseOptionalDate(data.lastRenewedAt);
  const parsedExpiredAt = parseOptionalDate(data.expiredAt);
  const parsedLastAutoRenewedAt = parseOptionalDate(data.lastAutoRenewedAt);
  const parsedRenewalCount =
    data.renewalCount !== undefined ? toNonNegativeInt(data.renewalCount, 0) : undefined;
  const parsedIsActive = data.isActive !== undefined ? Boolean(data.isActive) : undefined;

  const row = await db.serverRenewal.upsert({
    where: { serverId: String(identifier) },
    update: {
      panelId:
        data.panelId !== undefined ? (data.panelId !== null ? Number(data.panelId) : null) : undefined,
      userId: validUserId,
      expiresAt: parsedExpiresAt,
      lastRenewedAt: parsedLastRenewedAt,
      renewalCount: parsedRenewalCount,
      isActive: parsedIsActive,
      expiredAt: parsedExpiredAt,
      lastAutoRenewedAt: parsedLastAutoRenewedAt,
    },
    create: {
      serverId: String(identifier),
      panelId: data.panelId !== undefined && data.panelId !== null ? Number(data.panelId) : null,
      userId: validUserId !== undefined ? validUserId : null,
      expiresAt: parsedExpiresAt !== undefined ? parsedExpiresAt : new Date(),
      lastRenewedAt: parsedLastRenewedAt !== undefined ? parsedLastRenewedAt : null,
      renewalCount: parsedRenewalCount !== undefined ? parsedRenewalCount : 0,
      isActive: parsedIsActive !== undefined ? parsedIsActive : true,
      expiredAt: parsedExpiredAt !== undefined ? parsedExpiredAt : null,
      lastAutoRenewedAt: parsedLastAutoRenewedAt !== undefined ? parsedLastAutoRenewedAt : null,
    },
  });

  return formatRenewalRecord(row);
}

export async function readRenewalRecord(
  db: PrismaClient,
  identifier: string | null | undefined,
): Promise<RenewalRecord | null> {
  if (!identifier) {
    return null;
  }

  const row = await db.serverRenewal.findUnique({
    where: { serverId: String(identifier) },
  });

  return formatRenewalRecord(row);
}

export const SERVER_EXPIRED_MESSAGE = "Server has expired. Renew it before starting it again.";

/**
 * Whether renewal maintenance has stopped this server for expiry and it was not renewed since.
 * Fails closed, like isServerSuspended.
 */
export async function isServerExpired(
  db: Partial<Pick<PrismaClient, "serverRenewal">> | null | undefined,
  serverId: string,
): Promise<boolean> {
  if (!getRenewalConfig().enabled || !db?.serverRenewal) {
    return false;
  }

  try {
    const row = await db.serverRenewal.findUnique({
      where: { serverId },
      select: { isActive: true, expiresAt: true },
    });
    return row !== null && !row.isActive && row.expiresAt.getTime() <= Date.now();
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error("[Renewal] Failed to check server expiry (failing closed):", msg);
    return true;
  }
}

async function readAllRenewalRecords(db: PrismaClient): Promise<RenewalRecord[]> {
  const rows = await db.serverRenewal.findMany({
    orderBy: { expiresAt: "asc" },
  });

  return rows.map((row) => formatRenewalRecord(row));
}

async function readExpiredRenewalRecords(
  db: PrismaClient,
  asOf: Date = new Date(),
): Promise<RenewalRecord[]> {
  const rows = await db.serverRenewal.findMany({
    where: { expiresAt: { lte: asOf } },
    orderBy: { expiresAt: "asc" },
  });

  return rows.map((row) => formatRenewalRecord(row));
}

async function removeRenewalRecordByIdentifier(
  db: PrismaClient,
  identifier: string | null | undefined,
): Promise<boolean> {
  if (!identifier) {
    return false;
  }

  await db.serverRenewal.delete({ where: { serverId: String(identifier) } }).catch(() => null);
  return true;
}

function buildRenewalDates(config: RenewalConfig, now: Date) {
  return {
    lastRenewedAt: now.toISOString(),
    nextRenewalAt: new Date(now.getTime() + config.renewalPeriodDays * DAY_MS).toISOString(),
  };
}

function createRenewalRecord(
  serverAttributes: ServerAttributesLike,
  userId: string | null,
  config: RenewalConfig,
): RenewalRecord {
  const now = new Date();
  const renewalDates = buildRenewalDates(config, now);
  const identifier = String(serverAttributes.identifier || serverAttributes.id);

  return {
    serverIdentifier: identifier,
    panelId: serverAttributes.id ?? null,
    userId: userId ?? null,
    lastRenewedAt: renewalDates.lastRenewedAt,
    nextRenewalAt: renewalDates.nextRenewalAt,
    expiresAt: renewalDates.nextRenewalAt,
    expiredAt: null,
    isActive: true,
    renewalCount: 0,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  };
}

export async function initializeServerRenewal(
  db: PrismaClient,
  serverAttributes: ServerAttributesLike | null | undefined,
  userId: string | null = null,
  options: { allowCreate?: boolean } = {},
): Promise<RenewalRecord | null> {
  const identifier =
    serverAttributes?.identifier || (serverAttributes?.id ? String(serverAttributes.id) : null);
  if (!identifier || !serverAttributes) {
    return null;
  }

  const config = getRenewalConfig();
  const existing = await readRenewalRecord(db, identifier);

  if (!existing) {
    if (options.allowCreate === false) {
      return null;
    }

    const record = createRenewalRecord({ ...serverAttributes, identifier }, userId, config);
    return writeRenewalRecord(db, identifier, record);
  }

  const sanitizedExisting = stripLegacyBypassFields(existing);
  const nextRecord: RenewalRecord = {
    ...sanitizedExisting.record,
    serverIdentifier: identifier,
    panelId: serverAttributes.id ?? sanitizedExisting.record.panelId ?? null,
    userId: userId ?? sanitizedExisting.record.userId ?? null,
  };

  let changed = sanitizedExisting.changed;

  if (!existing.serverIdentifier || existing.serverIdentifier !== identifier) {
    changed = true;
  }

  if (
    serverAttributes.id !== undefined &&
    (serverAttributes.id ?? null) !== (sanitizedExisting.record.panelId ?? null)
  ) {
    changed = true;
  }

  if (userId !== null && userId !== undefined && userId !== (sanitizedExisting.record.userId ?? null)) {
    changed = true;
  }

  if (!isValidDateString(nextRecord.lastRenewedAt)) {
    nextRecord.lastRenewedAt = new Date().toISOString();
    changed = true;
  }

  if (!isValidDateString(nextRecord.nextRenewalAt)) {
    const renewalDates = buildRenewalDates(config, new Date());
    nextRecord.lastRenewedAt = renewalDates.lastRenewedAt;
    nextRecord.nextRenewalAt = renewalDates.nextRenewalAt;
    nextRecord.expiredAt = null;
    nextRecord.isActive = true;
    changed = true;
  }

  return changed ? writeRenewalRecord(db, identifier, nextRecord) : existing;
}

export async function removeServerRenewal(
  db: PrismaClient,
  serverDetails: { identifier?: string; serverId?: string; panelId?: number | string | null } = {},
): Promise<boolean> {
  const identifier = serverDetails.identifier || serverDetails.serverId;
  if (identifier) {
    return removeRenewalRecordByIdentifier(db, identifier);
  }

  if (!serverDetails.panelId) {
    return false;
  }

  const panelIdNum = Number(serverDetails.panelId);
  if (!Number.isInteger(panelIdNum)) {
    return false;
  }

  await db.serverRenewal
    .deleteMany({
      where: { panelId: panelIdNum },
    })
    .catch(() => null);

  return true;
}

async function getRenewalRecord(
  db: PrismaClient,
  identifier: string,
  fallbackUserId: string | null = null,
): Promise<RenewalRecord | null> {
  const record = await readRenewalRecord(db, identifier);

  if (!record) {
    return null;
  }

  return initializeServerRenewal(
    db,
    {
      identifier: record.serverIdentifier,
      id: record.panelId,
    },
    fallbackUserId ?? record.userId,
    { allowCreate: false },
  );
}

function getDeletionDate(record: RenewalRecord, config: RenewalConfig): Date | null {
  if (!config.autoDeleteEnabled || !record.nextRenewalAt) {
    return null;
  }

  const baseDate = isValidDateString(record.expiredAt)
    ? new Date(record.expiredAt)
    : new Date(record.nextRenewalAt);

  return new Date(baseDate.getTime() + config.autoDeleteAfterDays * DAY_MS);
}

function buildStatusResponse(record: RenewalRecord) {
  const config = getRenewalConfig();
  const now = Date.now();
  const cleanRecord = stripLegacyBypassFields(record).record;
  const nextRenewalMs = record.nextRenewalAt ? new Date(record.nextRenewalAt).getTime() : null;
  const expiresInMs = nextRenewalMs === null ? null : nextRenewalMs - now;
  const deletionDate = getDeletionDate(record, config);
  const deletionMs = deletionDate ? deletionDate.getTime() - now : null;

  return {
    ...cleanRecord,
    isUnlimited: false,
    requiresRenewal: Boolean(
      config.enabled && expiresInMs !== null && expiresInMs <= config.renewalWindowHours * HOUR_MS,
    ),
    canRenew: Boolean(
      config.enabled && expiresInMs !== null && expiresInMs <= config.renewalWindowHours * HOUR_MS,
    ),
    isExpired: Boolean(expiresInMs !== null && expiresInMs <= 0),
    timeRemaining: expiresInMs === null ? null : formatDuration(Math.max(expiresInMs, 0)),
    overdue: expiresInMs === null ? null : formatDuration(Math.max(-expiresInMs, 0)),
    autoDeleteAt: deletionDate ? deletionDate.toISOString() : null,
    autoDeleteIn: deletionMs === null ? null : formatDuration(Math.max(deletionMs, 0)),
    config: {
      enabled: config.enabled,
      renewalPeriodDays: config.renewalPeriodDays,
      renewalWindowHours: config.renewalWindowHours,
      autoDeleteEnabled: config.autoDeleteEnabled,
      autoDeleteAfterDays: config.autoDeleteAfterDays,
      checkIntervalMinutes: config.checkIntervalMinutes,
    },
  };
}

async function stopServer(serverIdentifier: string): Promise<void> {
  await skyport.client.servers.power(serverIdentifier, "stop");
}

async function startServer(serverIdentifier: string): Promise<void> {
  await skyport.client.servers.power(serverIdentifier, "start");
}

async function deleteServer(db: PrismaClient, panelId: number): Promise<void> {
  await skyport.application.servers.delete(panelId);
  await clearServerSuspension(db, panelId);
}

async function fetchAllPanelServers() {
  const rawServers = await skyport.application.servers.listAll();
  return rawServers.map((s) => adaptApplicationServer(s));
}

function getErrorStatus(error: unknown): number | null {
  if (!error || typeof error !== "object") return null;
  const errObj = error as { status?: unknown; response?: { status?: unknown } };
  if (typeof errObj.status === "number") return errObj.status;
  if (typeof errObj.response?.status === "number") return errObj.response.status;
  return null;
}

async function syncRenewalRecords(db: PrismaClient): Promise<void> {
  const panelServers = await fetchAllPanelServers();
  const panelServerMap = new Map<string, ServerAttributesLike>();
  const skyportIds = [
    ...new Set(
      panelServers
        .map((server) => server.attributes?.user_id ?? server.attributes?.user)
        .filter((value): value is number => Number.isInteger(value)),
    ),
  ];

  const users =
    skyportIds.length > 0
      ? await db.user.findMany({
          where: {
            skyportId: {
              in: skyportIds,
            },
          },
          select: {
            id: true,
            skyportId: true,
          },
        })
      : [];

  const userMap = new Map(users.map((user) => [user.skyportId, user]));

  for (const server of panelServers) {
    const attributes = server.attributes;
    if (!attributes?.identifier) {
      continue;
    }

    panelServerMap.set(String(attributes.identifier), attributes);
  }

  const records = await readAllRenewalRecords(db);
  for (const record of records) {
    if (!record?.serverIdentifier) {
      continue;
    }

    const attributes = panelServerMap.get(String(record.serverIdentifier));
    if (!attributes) {
      await removeRenewalRecordByIdentifier(db, record.serverIdentifier);
      continue;
    }

    const ownerId = attributes.user_id ?? attributes.user;
    const owner = ownerId !== undefined ? userMap.get(ownerId) : undefined;
    await initializeServerRenewal(db, attributes, owner?.id ?? null, { allowCreate: false });
  }
}

async function handleExpiredRecord(
  db: PrismaClient,
  record: RenewalRecord,
  config: RenewalConfig,
): Promise<void> {
  if (!record.serverIdentifier || !record.nextRenewalAt) {
    return;
  }

  const now = new Date();
  const nextRenewalAt = new Date(record.nextRenewalAt);
  if (nextRenewalAt.getTime() > now.getTime()) {
    return;
  }

  const expiredAt = isValidDateString(record.expiredAt) ? new Date(record.expiredAt) : nextRenewalAt;
  const expiredForMs = now.getTime() - expiredAt.getTime();

  // Every renewal increments renewalCount, so this only matches a row that has not
  // been renewed since the maintenance snapshot was taken.
  const stillExpired = {
    serverId: record.serverIdentifier,
    renewalCount: record.renewalCount,
    expiresAt: { lte: now },
  };

  if (config.autoDeleteEnabled && expiredForMs >= config.autoDeleteAfterDays * DAY_MS) {
    // Both renewal routes refuse to renew while this claim is held.
    const claim = await db.serverRenewal.updateMany({
      where: { ...stillExpired, ...withoutActiveDeletionClaim(now) },
      data: { deletingAt: now },
    });
    if (claim.count === 0) {
      return;
    }

    if (record.panelId) {
      try {
        await deleteServer(db, record.panelId);
      } catch (error) {
        const status = getErrorStatus(error);
        if (status !== 404) {
          await db.serverRenewal
            .updateMany({
              where: { serverId: record.serverIdentifier, deletingAt: now },
              data: { deletingAt: null },
            })
            .catch(() => null);
          throw error;
        }
      }
    }

    try {
      await removeServerSubdomains(db, record.serverIdentifier);
    } catch (subdomainError) {
      console.error("Failed to remove server subdomains during renewal expiry:", subdomainError);
    }

    try {
      await db.subuserServer.deleteMany({
        where: { serverId: record.serverIdentifier },
      });
    } catch (subuserError) {
      console.error("Failed to remove server subusers during renewal expiry:", subuserError);
    }

    await removeServerRenewal(db, {
      identifier: record.serverIdentifier,
      panelId: record.panelId,
    });

    if (record.userId) {
      await cache.del(`ptero:user:${record.userId}:servers`);
      await invalidateOwnershipCache(record.userId);
    }

    return;
  }

  if (record.isActive === false) {
    return;
  }

  // Auto-renew check for active auto_renew or god_pack subscriptions
  if (record.userId) {
    try {
      const hasAutoRenew = await db.userPack.findFirst({
        where: {
          userId: record.userId,
          type: { in: ["auto_renew", "god_pack"] },
          status: "active",
          expiresAt: { gt: new Date() },
        },
      });

      if (hasAutoRenew) {
        const renewalDates = buildRenewalDates(config, new Date());
        const renewed = await db.serverRenewal.updateMany({
          where: { ...stillExpired, isActive: true },
          data: {
            lastRenewedAt: renewalDates.lastRenewedAt,
            expiresAt: renewalDates.nextRenewalAt,
            expiredAt: null,
            renewalCount: { increment: 1 },
            lastAutoRenewedAt: new Date(),
          },
        });
        if (renewed.count === 0) {
          return;
        }

        if (record.userId) {
          await cache.del(`ptero:user:${record.userId}:servers`);
        }

        console.log(
          `[Renewal] Auto-renewed server ${record.serverIdentifier} for user ${record.userId}`,
        );
        return;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[Renewal] Error checking auto-renew for ${record.serverIdentifier}:`, msg);
    }
  }

  // Claim the row before stopping, so a renewal either prevents the stop or sees an
  // inactive server that it has to start again.
  const claim = await db.serverRenewal.updateMany({
    where: { ...stillExpired, isActive: true },
    data: { isActive: false, expiredAt },
  });
  if (claim.count === 0) {
    return;
  }

  try {
    await stopServer(record.serverIdentifier);
  } catch (error) {
    const status = getErrorStatus(error);

    if (status === 404) {
      await clearServerSuspension(db, record.panelId || record.serverIdentifier).catch(() => {});
      await removeServerRenewal(db, {
        identifier: record.serverIdentifier,
        panelId: record.panelId,
      });
      return;
    }

    if (status !== 409) {
      // Release the claim so that the next run retries the stop.
      await db.serverRenewal.updateMany({
        where: { ...stillExpired, isActive: false },
        data: { isActive: true, expiredAt: record.expiredAt },
      });
      throw error;
    }

    console.warn(
      `[Renewal] Server ${record.serverIdentifier} was already stopped or busy during expiration handling.`,
    );
  }
}

/** Applies a manual renewal unless the row changed since it was read or is being deleted. */
async function renewRecord(
  db: PrismaClient,
  record: RenewalRecord,
  config: RenewalConfig,
  now: Date,
): Promise<RenewalRecord | null> {
  const renewalDates = buildRenewalDates(config, now);
  const renewed = await db.serverRenewal.updateMany({
    where: {
      serverId: record.serverIdentifier,
      renewalCount: record.renewalCount,
      isActive: record.isActive,
      ...withoutActiveDeletionClaim(now),
    },
    data: {
      lastRenewedAt: renewalDates.lastRenewedAt,
      expiresAt: renewalDates.nextRenewalAt,
      expiredAt: null,
      isActive: true,
      renewalCount: { increment: 1 },
      deletingAt: null,
    },
  });

  return renewed.count === 0 ? null : readRenewalRecord(db, record.serverIdentifier);
}

async function runRenewalMaintenance(): Promise<void> {
  if (!maintenanceDb || maintenanceRunning) {
    return;
  }

  const config = getRenewalConfig();
  if (!config.enabled) {
    return;
  }

  const now = Date.now();
  if (now - lastCheckAt < config.checkIntervalMinutes * 60 * 1000) {
    return;
  }

  maintenanceRunning = true;
  lastCheckAt = now;

  try {
    if (now - lastSyncAt >= DEFAULT_SYNC_INTERVAL_MS) {
      await syncRenewalRecords(maintenanceDb);
      lastSyncAt = Date.now();
    }

    const records = await readExpiredRenewalRecords(maintenanceDb, new Date());
    for (const record of records) {
      try {
        await handleExpiredRecord(maintenanceDb, record, config);
      } catch (recordError) {
        const msg = recordError instanceof Error ? recordError.message : String(recordError);
        console.error(`[Renewal] Error processing record ${record?.serverIdentifier}:`, msg);
      } finally {
        if (config.apiDelayMs > 0) {
          await delay(config.apiDelayMs);
        }
      }
    }
  } catch (error) {
    console.error("[Renewal] Maintenance failed:", error);
  } finally {
    maintenanceRunning = false;
  }
}

async function migrateLegacyRenewalRecords(db: PrismaClient): Promise<void> {
  try {
    const rows = await db.heliactyl.findMany({
      where: {
        key: {
          startsWith: RENEWAL_KEY_PREFIX,
        },
      },
    });

    if (!rows || rows.length === 0) {
      return;
    }

    console.log(
      `[Renewal] Migrating ${rows.length} legacy renewal records to ServerRenewal model...`,
    );

    for (const row of rows) {
      try {
        const parsed = parseRenewalRow(row);
        const identifier = parsed?.serverIdentifier || row.key.replace(RENEWAL_KEY_PREFIX, "");

        if (identifier) {
          await writeRenewalRecord(db, identifier, parsed || {});
        }

        await db.heliactyl.delete({ where: { key: row.key } }).catch(() => null);
      } catch (rowErr) {
        const msg = rowErr instanceof Error ? rowErr.message : String(rowErr);
        console.error(`[Renewal] Failed to migrate legacy record ${row.key}:`, msg);
      }
    }

    console.log("[Renewal] Legacy renewal migration completed.");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[Renewal] Failed to migrate legacy renewal records:", msg);
  }
}

export async function load(app: Application, db: PrismaClient): Promise<void> {
  maintenanceDb = db;

  await migrateLegacyRenewalRecords(db);

  const router = express.Router();

  router.get(
    "/server/:id/renewal/status",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    ownsServer,
    async (req: Request, res: Response) => {
      try {
        const record = await getRenewalRecord(db, req.serverIdentifier || String(req.params.id));

        if (!record) {
          return res.status(404).json({ error: "Renewal data not found" });
        }

        res.json(buildStatusResponse(record));
      } catch (error) {
        console.error("[Renewal] Failed to get status:", error);
        res.status(500).json({ error: "Failed to get renewal status" });
      }
    },
  );

  router.post(
    "/server/:id/renewal/renew",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    isServerOwner,
    async (req: Request, res: Response) => {
      try {
        const config = getRenewalConfig();
        if (!config.enabled) {
          return res.status(400).json({ error: "Renewal system is disabled" });
        }

        const currentRecord = await getRenewalRecord(
          db,
          req.serverIdentifier || String(req.params.id),
        );
        if (!currentRecord) {
          return res.status(404).json({ error: "Renewal data not found" });
        }

        const now = new Date();
        const nextRenewalAt = new Date(currentRecord.nextRenewalAt || 0);
        const renewWindowMs = config.renewalWindowHours * HOUR_MS;
        const remainingMs = nextRenewalAt.getTime() - now.getTime();

        if (remainingMs > renewWindowMs) {
          return res.status(400).json({
            error: "Renewal not available yet",
            availableIn: formatDuration(remainingMs - renewWindowMs),
            renewalData: buildStatusResponse(currentRecord),
          });
        }

        const updatedRecord = await renewRecord(db, currentRecord, config, now);
        if (!updatedRecord) {
          return res.status(409).json({
            error: "This server is being updated or deleted. Please try again.",
          });
        }

        let restarted = false;
        if (currentRecord.isActive === false) {
          const suspended = await isServerSuspended(db, currentRecord.serverIdentifier);
          if (!suspended) {
            try {
              await startServer(currentRecord.serverIdentifier);
              restarted = true;
            } catch (error) {
              const msg = error instanceof Error ? error.message : String(error);
              console.error("[Renewal] Failed to restart renewed server:", msg);
            }
          }
        }

        if (currentRecord.userId) {
          await cache.del(`ptero:user:${currentRecord.userId}:servers`);
        }

        res.json({
          message: "Server renewed successfully",
          restarted,
          renewalData: buildStatusResponse(updatedRecord),
        });
      } catch (error) {
        console.error("[Renewal] Failed to renew server:", error);
        res.status(500).json({ error: "Failed to renew server" });
      }
    },
  );

  app.use("/api", router);

  if (!renewalTicker) {
    setTimeout(() => {
      runRenewalMaintenance().catch((error) => {
        console.error("[Renewal] Initial maintenance failed:", error);
      });
    }, 10_000).unref();

    renewalTicker = setInterval(() => {
      runRenewalMaintenance().catch((error) => {
        console.error("[Renewal] Scheduled maintenance failed:", error);
      });
    }, 60 * 1000);
    renewalTicker.unref();
  }
}

export default {
  HeliactylModule,
  load,
  initializeServerRenewal,
  removeServerRenewal,
  writeRenewalRecord,
  readRenewalRecord,
};
