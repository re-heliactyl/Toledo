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
  if (!serverId || !db?.serverSuspension || typeof db.serverSuspension.findUnique !== "function") {
    return false;
  }

  try {
    const row = await db.serverSuspension.findUnique({
      where: { serverId: String(serverId) },
      select: { id: true },
    });
    return Boolean(row);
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
