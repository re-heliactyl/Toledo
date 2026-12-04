import bcrypt from "bcrypt";
import speakeasy from "speakeasy";
import type { Request } from "express";
import type { PrismaClient } from "../generated/sqlite-client/index.js";

export interface StepUpUser {
  id: string;
  password: string | null;
  twoFactorEnabled: boolean;
  twoFactorSecret: string | null;
}

export type StepUpDb = Pick<PrismaClient, "user">;

export interface VerifyStepUpOptions {
  requirePassword?: boolean;
  requireMfa?: boolean;
}

export type VerifyStepUpResult =
  | { ok: true; user: StepUpUser }
  | { ok: false; status: number; error: string };

/**
 * Verifies currentPassword (when user has a local password) and/or TOTP code
 * (when 2FA is enabled and requireMfa is true).
 */
export async function verifyStepUp(
  req: Request,
  db: StepUpDb,
  userId: string,
  options: VerifyStepUpOptions = {},
): Promise<VerifyStepUpResult> {
  const { requirePassword = true, requireMfa = true } = options;
  const body = (req.body as Record<string, unknown> | undefined) || {};

  const user = await db.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      password: true,
      twoFactorEnabled: true,
      twoFactorSecret: true,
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
