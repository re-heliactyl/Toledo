import bcrypt from "bcrypt";
import speakeasy from "speakeasy";
import type { Request } from "express";
import type { PrismaClient } from "../generated/sqlite-client/index.js";

export interface StepUpUser {
  id: string;
  password: string | null;
  twoFactorEnabled: boolean;
  twoFactorSecret: string | null;
  backupCodes: string | null;
}

export type StepUpDb = Pick<PrismaClient, "user">;

export interface VerifyStepUpOptions {
  requirePassword?: boolean;
  requireMfa?: boolean;
  /**
   * Accept an unused backup code in place of the TOTP code. The code is not
   * consumed here, so only use this where success clears the backup codes.
   */
  allowBackupCode?: boolean;
}

export type VerifyStepUpResult =
  | { ok: true; user: StepUpUser }
  | { ok: false; status: number; error: string };

function isUnusedBackupCode(storedCodes: string | null, code: string): boolean {
  try {
    const codes: unknown = JSON.parse(storedCodes || "[]");
    return Array.isArray(codes) && codes.includes(code);
  } catch {
    return false;
  }
}

/**
 * Verifies currentPassword (when user has a local password) and/or TOTP code
 * (when 2FA is enabled and requireMfa is true). With allowBackupCode, a
 * backupCode in the body replaces the TOTP code.
 */
export async function verifyStepUp(
  req: Request,
  db: StepUpDb,
  userId: string,
  options: VerifyStepUpOptions = {},
): Promise<VerifyStepUpResult> {
  const { requirePassword = true, requireMfa = true, allowBackupCode = false } = options;
  const body = (req.body as Record<string, unknown> | undefined) || {};

  const user = await db.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      password: true,
      twoFactorEnabled: true,
      twoFactorSecret: true,
      backupCodes: true,
    },
  });

  if (!user) {
    return { ok: false, status: 404, error: "User not found" };
  }

  if (requirePassword && typeof user.password === "string" && user.password.length > 0) {
    const currentPassword =
      typeof body.currentPassword === "string" ? body.currentPassword : "";
    if (!currentPassword) {
      return { ok: false, status: 400, error: "Current password is required" };
    }
    const passwordMatch = await bcrypt.compare(currentPassword, user.password);
    if (!passwordMatch) {
      return { ok: false, status: 401, error: "Current password is incorrect" };
    }
  }

  if (requireMfa && user.twoFactorEnabled) {
    if (allowBackupCode && typeof body.backupCode === "string" && body.backupCode) {
      return isUnusedBackupCode(user.backupCodes, body.backupCode)
        ? { ok: true, user }
        : { ok: false, status: 401, error: "Invalid backup code" };
    }

    const totpCode =
      typeof body.totpCode === "string"
        ? body.totpCode
        : typeof body.twoFactorCode === "string"
          ? body.twoFactorCode
          : "";
    if (!totpCode) {
      return {
        ok: false,
        status: 400,
        error: "Two-factor authentication code is required",
      };
    }
    if (!user.twoFactorSecret) {
      return {
        ok: false,
        status: 400,
        error: "Two-factor authentication secret is not configured",
      };
    }
    const verified = speakeasy.totp.verify({
      secret: user.twoFactorSecret,
      encoding: "base32",
      token: totpCode,
      window: 1,
    });
    if (!verified) {
      return {
        ok: false,
        status: 401,
        error: "Invalid two-factor authentication code",
      };
    }
  }

  return { ok: true, user };
}

export default { verifyStepUp };
