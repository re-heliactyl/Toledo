import type { NextFunction, Request, Response } from "express";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import type { PanelUserInfo } from "./authz.ts";
import { skyport, adaptClientServer, generateStrongPassword } from "./skyportRuntime.ts";
import { getSftpIpMode } from "./sftp.ts";

export const DEFAULT_SFTP_PASSWORD_LENGTH = 24;

export interface DesktopAppSettings {
  desktop_app?: {
    enabled?: boolean;
  };
}

/**
 * Native SFTP for the Overnode Desktop app follows the `[desktop_app] enabled` switch:
 * when the desktop app is turned off, its SFTP credential endpoint is turned off too.
 */
export function isDesktopSftpEnabled(settings: DesktopAppSettings | null | undefined): boolean {
  return settings?.desktop_app?.enabled !== false;
}

/**
 * Answers 404 while the desktop app is disabled, so desktop clients fall back to the
 * HTTP upload proxy exactly as they would against an older Toledo.
 */
export function requireDesktopSftp(settings: DesktopAppSettings) {
  return (_req: Request, res: Response, next: NextFunction): unknown => {
    if (!isDesktopSftpEnabled(settings)) {
      return res.status(404).json({ error: "Desktop SFTP is not available" });
    }
    return next();
  };
}

/**
 * Builds the `email.server_id` login skyportd expects (see Skyport `daemon/sftp_auth.rs`):
 * the panel email, trimmed and lowercased, then the numeric Skyport server id.
 */
export function buildSftpUsername(email: unknown, serverId: unknown): string | null {
  if (typeof email !== "string") return null;
  const normalizedEmail = email.trim().toLowerCase();
  const normalizedId = String(serverId ?? "").trim();
  if (!normalizedEmail || !/^\d+$/.test(normalizedId)) return null;
  return `${normalizedEmail}.${Number(normalizedId)}`;
}

/** Sets the Skyport account password (which is also the SFTP password) and stores it. */
export async function setSftpPassword(
  db: PrismaClient,
  panelUserInfo: PanelUserInfo,
  userId: string,
  newPassword: string,
): Promise<void> {
  if (typeof panelUserInfo.id !== "number") {
    throw new Error("Panel user ID missing");
  }

  await skyport.application.users.update(panelUserInfo.id, {
    password: newPassword,
  });

  await db.user.update({
    where: { id: userId },
    data: { sftpPassword: newPassword },
  });
}

/**
 * Returns the user's SFTP password, generating one only when none was ever set.
 * An existing password is never rotated, so other SFTP clients keep working.
 */
export async function ensureSftpPassword(
  db: PrismaClient,
  panelUserInfo: PanelUserInfo,
  userId: string,
  length: number = DEFAULT_SFTP_PASSWORD_LENGTH,
): Promise<string> {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { sftpPassword: true },
  });

  if (user?.sftpPassword) {
    return user.sftpPassword;
  }

  const newPassword = generateStrongPassword(length);
  await setSftpPassword(db, panelUserInfo, userId, newPassword);
  return newPassword;
}

export interface ServerSftpCredentials {
  host: string;
  port: number;
  username: string;
  password: string;
}

export type ResolveServerSftpResult =
  | { ok: true; credentials: ServerSftpCredentials }
  | { ok: false; status: number; error: string };

/**
 * Resolves the SFTP host, port, username, and password for a user's server.
 */
export async function resolveServerSftpCredentials(
  db: PrismaClient,
  panelUser: PanelUserInfo | null | undefined,
  sessionUserId: string | null | undefined,
  serverId: string,
  passwordLength: number = DEFAULT_SFTP_PASSWORD_LENGTH,
): Promise<ResolveServerSftpResult> {
  if (!panelUser?.id || !sessionUserId) {
    return { ok: false, status: 401, error: "Unauthorized" };
  }

  const [serverEnvelope, settingsEnvelope, sftpMode] = await Promise.all([
    skyport.client.servers.get(serverId, "node,allocation,allocations"),
    skyport.client.settings.get(serverId).catch(() => null),
    getSftpIpMode(db),
  ]);
  const adapted = adaptClientServer(serverEnvelope, {
    settings: settingsEnvelope?.attributes || null,
    sftpMode,
  });

  const sftp = adapted.attributes.sftp_details;
  const username = buildSftpUsername(panelUser.email, adapted.attributes.identifier);
  if (!sftp.host || !username) {
    return { ok: false, status: 409, error: "SFTP is not available for this server" };
  }

  const password = await ensureSftpPassword(db, panelUser, sessionUserId, passwordLength);
  return {
    ok: true,
    credentials: {
      host: sftp.host,
      port: sftp.port,
      username,
      password,
    },
  };
}
