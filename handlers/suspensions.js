"use strict";

/**
 * Per-server suspension helper backed by Prisma `ServerSuspension`.
 * Skyport Panel v1 provides user-level suspension natively; Toledo layers
 * per-server suspension on top so individual servers can be stopped and locked
 * without locking a user out of their unrelated servers.
 */

async function getSuspendedServerIdSet(db, serverIds) {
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
  } catch (error) {
    console.error("[Suspensions] Failed to query suspended server IDs:", error?.message || error);
    return new Set();
  }
}

async function isServerSuspended(db, serverId) {
  const candidates = (Array.isArray(serverId) ? serverId : [serverId])
    .filter((v) => v !== null && v !== undefined && String(v).trim() !== "")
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
  } catch (error) {
    console.error("[Suspensions] Failed to check server suspension (failing closed):", error?.message || error);
    return true;
  }
}

async function markServerSuspended(db, serverId, { reason = null, suspendedBy = null } = {}) {
  if (!db?.serverSuspension || typeof db.serverSuspension.upsert !== "function") {
    return null;
  }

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

async function clearServerSuspension(db, serverId) {
  if (!db?.serverSuspension || typeof db.serverSuspension.deleteMany !== "function") {
    return;
  }

  await db.serverSuspension.deleteMany({
    where: { serverId: String(serverId) },
  });
}

module.exports = {
  getSuspendedServerIdSet,
  isServerSuspended,
  markServerSuspended,
  clearServerSuspension,
};
