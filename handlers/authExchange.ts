import type { Request, Response } from "express";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import type { AuthzDb, AuthzRequest, AuthzSession, PanelUserInfo } from "./authz.ts";
import { getClientIp } from "./antiVpnAllowlist.ts";
import { getErrorCode, getErrorMessage } from "./errors.ts";
import { saveSession } from "./authHandoff.ts";
import { fetchSingleSession, getSessionsDbPath, getStore } from "./sessionStore.ts";
import { skyport, adaptUser, adaptApplicationServer } from "./skyportRuntime.ts";

export interface ExchangeSessionUser {
  id: string;
  username: string;
  email: string;
  global_name: string;
}

interface ExchangeSession extends AuthzSession {
  sessionIp?: string | null;
  userAgent?: string;
  createdAt?: number;
}

interface AuthTokenRecord {
  id: string;
  userId: string;
  type: string;
  usedAt: Date | null;
  expiresAt: Date;
}

interface AuthzLike {
  isUserBanned: (user: AuthzUserLike | null | undefined) => boolean;
  denyBannedRequest: (
    req: Request,
    res: Response,
    user: AuthzUserLike | null | undefined,
    options?: { forceJson?: boolean },
  ) => unknown;
  regenerateSession: (req: Request, preserveKeys?: readonly string[]) => Promise<void>;
}

type AuthzUserLike = Parameters<ReturnType<typeof import("./authz.ts").default>["denyBannedRequest"]>[2];

export type ConsumeTokenResult =
  | { status: "missing"; record: null }
  | { status: "expired"; record: AuthTokenRecord }
  | { status: "consumed"; record: AuthTokenRecord };

export async function fetchSkyportPanelAttributes(skyportId: number): Promise<PanelUserInfo> {
  const [skyportUser, rawServers] = await Promise.all([
    skyport.application.users.get(skyportId),
    skyport.application.servers.listByUser(skyportId, "node,cargo,allocation"),
  ]);
  const adaptedServers = rawServers.map((s) => adaptApplicationServer(s));
  return adaptUser(skyportUser, adaptedServers).attributes as unknown as PanelUserInfo;
}

export async function isSessionStored(req: Request): Promise<boolean> {
  return Boolean(await fetchSingleSession(getStore(req), null, getSessionsDbPath(), req.sessionID));
}

/**
 * Creates a one-time sign-in code, unless the approving session has been revoked since this
 * request loaded it. Checking again afterwards catches a revocation that ran during the insert.
 */
export async function createHandoffToken(
  req: Request,
  db: PrismaClient,
  data: { userId: string; token: string; type: string; expiresAt: Date },
): Promise<boolean> {
  if (!(await isSessionStored(req))) return false;

  try {
    await db.authToken.create({ data });
  } catch (error) {
    // The PWA token is derived from the challenge, so approving twice hits the unique index
    if (getErrorCode(error) !== "P2002") throw error;
  }

  if (await isSessionStored(req)) return true;

  await db.authToken.updateMany({
    where: { token: data.token, userId: data.userId, usedAt: null },
    data: { usedAt: new Date() },
  });
  return false;
}

export async function consumeOneTimeAuthToken(
  db: PrismaClient,
  tokenHash: string,
  expectedType: string,
): Promise<ConsumeTokenResult> {
  const now = new Date();
  const authToken = await db.authToken.findUnique({
    where: { token: tokenHash },
  });

  if (!authToken || authToken.type !== expectedType) {
    return { status: "missing", record: null };
  }

  if (authToken.usedAt || authToken.expiresAt <= now) {
    return { status: "expired", record: authToken };
  }

  const consumeTime = new Date();
  const consumed = await db.authToken.updateMany({
    where: {
      id: authToken.id,
      usedAt: null,
      type: expectedType,
      expiresAt: { gt: consumeTime },
    },
    data: { usedAt: consumeTime },
  });

  if (consumed.count !== 1) {
    return { status: "expired", record: authToken };
  }

  return { status: "consumed", record: authToken };
}

export interface EstablishExchangeSessionOptions {
  logPrefix: string;
  fallbackUserAgent: string;
}

export async function loadExchangeUserAndEstablishSession(
  req: Request,
  res: Response,
  db: PrismaClient,
  authz: AuthzLike,
  userId: string,
  options: EstablishExchangeSessionOptions,
): Promise<ExchangeSessionUser | null> {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      username: true,
      email: true,
      skyportId: true,
      isBanned: true,
      banReason: true,
      bannedAt: true,
      bannedByUserId: true,
      bannedByUsername: true,
    },
  });

  if (!user) {
    res.status(404).json({ error: "User not found" });
    return null;
  }

  const banCandidate = user as unknown as AuthzUserLike;
  if (authz.isUserBanned(banCandidate)) {
    authz.denyBannedRequest(req, res, banCandidate, { forceJson: true });
    return null;
  }

  await authz.regenerateSession(req as unknown as AuthzRequest);

  const session = req.session as unknown as ExchangeSession;
  const sessionUser: ExchangeSessionUser = {
    id: user.id,
    username: user.username,
    email: user.email,
    global_name: user.username,
  };

  session.userinfo = sessionUser;
  session.sessionIp = getClientIp(req);
  session.userAgent = req.headers["user-agent"] || options.fallbackUserAgent;
  session.createdAt = Date.now();

  if (user.skyportId) {
    try {
      const panelAttributes = await fetchSkyportPanelAttributes(user.skyportId);
      session.skyport = panelAttributes;
      session.pterodactyl = panelAttributes;
    } catch (error) {
      console.error(
        `[${options.logPrefix}] Error fetching Skyport panel data:`,
        getErrorMessage(error),
      );
    }
  }

  await saveSession(req);
  return sessionUser;
}

export type { AuthzDb };
