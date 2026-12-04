export interface ActivityLogSessionUser {
  id?: string | number | null;
  username?: string | null;
}

export interface ActivityLogRequest {
  session?: unknown;
}

export interface ActivityLogCreateArgs {
  data: {
    serverId: string;
    userId: string | null;
    username: string | null;
    action: string;
    details: string | null;
  };
}

export interface ActivityLogDb {
  activityLog?: {
    create: (args: ActivityLogCreateArgs) => Promise<unknown>;
  } | null;
}

function getSessionUser(req: ActivityLogRequest | null | undefined): ActivityLogSessionUser | null {
  const session = req?.session;
  if (!session || typeof session !== "object" || !("userinfo" in session)) {
    return null;
  }
  const userinfo = (session as { userinfo?: unknown }).userinfo;
  if (!userinfo || typeof userinfo !== "object") {
    return null;
  }
  return userinfo as ActivityLogSessionUser;
}

function serializeDetails(details: unknown): string | null {
  if (details === undefined) {
    return null;
  }

  if (typeof details === "string") {
    return details;
  }

  try {
    return JSON.stringify(details);
  } catch {
    return JSON.stringify({ error: "Failed to serialize activity log details" });
  }
}

export async function recordServerActivity(
  db: ActivityLogDb | null | undefined,
  req: ActivityLogRequest | null | undefined,
  serverId: string,
  action: string,
  details?: unknown,
): Promise<unknown> {
  if (!db?.activityLog || !serverId || !action) {
    return null;
  }

  const sessionUser = getSessionUser(req);
  const userId =
    sessionUser?.id !== undefined && sessionUser.id !== null
      ? String(sessionUser.id)
      : null;

  try {
    return await db.activityLog.create({
      data: {
        serverId,
        userId,
        username: sessionUser?.username || null,
        action,
        details: serializeDetails(details),
      },
    });
  } catch (error) {
    console.error("Failed to record server activity log:", error);
    return null;
  }
}

export default {
  recordServerActivity,
};
