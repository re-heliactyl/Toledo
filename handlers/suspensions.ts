/**
 * Per-server suspension helper backed by Prisma `ServerSuspension`.
 * Skyport Panel v1 provides user-level suspension natively; Toledo layers
 * per-server suspension on top so individual servers can be stopped and locked
 * without locking a user out of their unrelated servers.
 */

/** Together with a null `suspendedBy`, identifies rows owned by the automatic over-limit check. */
const OVER_LIMIT_REASON = "Account exceeds resource limits";

export interface MarkServerSuspendedOptions {
  reason?: string | null;
  suspendedBy?: string | null;
}

export interface SuspensionDb {
  serverSuspension?: {
    findMany?: (args: {
      where?: { serverId: { in: string[] } };
      select: { serverId: true };
    }) => Promise<Array<{ serverId: string }>>;
    findUnique?: (args: {
      where: { serverId: string };
      select: { id: true };
    }) => Promise<{ id: string } | null>;
    findFirst?: (args: {
      where: { serverId: { in: string[] } };
      select: { id: true };
    }) => Promise<{ id: string } | null>;
    upsert?: (args: {
      where: { serverId: string };
      create: {
        serverId: string;
        reason: string | null;
        suspendedBy: string | null;
        suspendedAt: Date;
      };
      update: {
        reason?: string | null;
        suspendedBy?: string | null;
        suspendedAt?: Date;
      };
    }) => Promise<unknown>;
    deleteMany?: (args: {
      where: { serverId: string; reason?: string; suspendedBy?: null };
    }) => Promise<unknown>;
  } | null;
}

export async function getSuspendedServerIdSet(
  db: SuspensionDb | null | undefined,
  serverIds?: ReadonlyArray<string | number> | null,
): Promise<Set<string>> {
  if (!db?.serverSuspension || typeof db.serverSuspension.findMany !== "function") {
    return new Set();
  }

  const normalized = Array.isArray(serverIds)
    ? serverIds.map((id) => String(id)).filter(Boolean)
    : null;

  if (normalized && normalized.length === 0) {
    return new Set();
  }

  try {
    const rows = await db.serverSuspension.findMany({
      where: normalized ? { serverId: { in: normalized } } : undefined,
      select: { serverId: true },
    });
    return new Set(rows.map((r) => String(r.serverId)));
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : error;
    console.error("[Suspensions] Failed to query suspended server IDs:", message);
    return new Set();
  }
}

export async function isServerSuspended(
  db: SuspensionDb | null | undefined,
  serverId:
    | string
    | number
    | null
    | undefined
    | ReadonlyArray<string | number | null | undefined>,
): Promise<boolean> {
  const candidates = (Array.isArray(serverId) ? serverId : [serverId])
    .filter((v): v is string | number => v !== null && v !== undefined && String(v).trim() !== "")
    .map((v) => String(v));

  if (candidates.length === 0 || !db?.serverSuspension) {
    return false;
  }

  try {
    if (candidates.length === 1 && typeof db.serverSuspension.findUnique === "function") {
      const row = await db.serverSuspension.findUnique({
        where: { serverId: candidates[0] },
        select: { id: true },
      });
      return Boolean(row);
    }
    if (typeof db.serverSuspension.findFirst === "function") {
      const row = await db.serverSuspension.findFirst({
        where: { serverId: { in: candidates } },
        select: { id: true },
      });
      return Boolean(row);
    }
    if (typeof db.serverSuspension.findUnique === "function") {
      for (const candidate of candidates) {
        const row = await db.serverSuspension.findUnique({
          where: { serverId: candidate },
          select: { id: true },
        });
        if (row) return true;
      }
    }
    return false;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : error;
    console.error("[Suspensions] Failed to check server suspension (failing closed):", message);
    return true;
  }
}

export async function markServerSuspended(
  db: SuspensionDb | null | undefined,
  serverId: string | number,
  options: MarkServerSuspendedOptions = {},
): Promise<unknown> {
  if (!db?.serverSuspension || typeof db.serverSuspension.upsert !== "function") {
    return null;
  }

  const { reason = null, suspendedBy = null } = options;

  return db.serverSuspension.upsert({
    where: { serverId: String(serverId) },
    create: {
      serverId: String(serverId),
      reason,
      suspendedBy,
      suspendedAt: new Date(),
    },
    update: {
      reason,
      suspendedBy,
      suspendedAt: new Date(),
    },
  });
}

export async function clearServerSuspension(
  db: SuspensionDb | null | undefined,
  serverId: string | number,
): Promise<void> {
  if (!db?.serverSuspension || typeof db.serverSuspension.deleteMany !== "function") {
    return;
  }

  await db.serverSuspension.deleteMany({
    where: { serverId: String(serverId) },
  });
}

/** Suspends an over-limit server, leaving any existing suspension (manual or automatic) unchanged. */
export async function markServerOverLimit(
  db: SuspensionDb | null | undefined,
  serverId: string | number,
): Promise<void> {
  if (!db?.serverSuspension || typeof db.serverSuspension.upsert !== "function") {
    return;
  }

  await db.serverSuspension.upsert({
    where: { serverId: String(serverId) },
    create: {
      serverId: String(serverId),
      reason: OVER_LIMIT_REASON,
      suspendedBy: null,
      suspendedAt: new Date(),
    },
    update: {},
  });
}

/** Lifts a suspension only if the automatic over-limit check created it. */
export async function clearOverLimitSuspension(
  db: SuspensionDb | null | undefined,
  serverId: string | number,
): Promise<void> {
  if (!db?.serverSuspension || typeof db.serverSuspension.deleteMany !== "function") {
    return;
  }

  await db.serverSuspension.deleteMany({
    where: { serverId: String(serverId), reason: OVER_LIMIT_REASON, suspendedBy: null },
  });
}

export default {
  getSuspendedServerIdSet,
  isServerSuspended,
  markServerSuspended,
  clearServerSuspension,
  markServerOverLimit,
  clearOverLimitSuspension,
};
