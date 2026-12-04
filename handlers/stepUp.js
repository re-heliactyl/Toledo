"use strict";

const bcrypt = require("bcrypt");
const speakeasy = require("speakeasy");

/**
 * Verifies currentPassword (when user has a local password) and/or TOTP code
 * (when 2FA is enabled and requireMfa is true).
 */
async function verifyStepUp(req, db, userId, options = {}) {
  const { requirePassword = true, requireMfa = true } = options;
  const body = req.body || {};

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

module.exports = { verifyStepUp };
