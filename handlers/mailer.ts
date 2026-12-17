/**
 * Shared Resend transactional email helper.
 *
 * Reads `[api.client.resend]` live from `config.toml` so API key or sender
 * updates apply automatically without restarting the server.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import axios from "axios";
import loadConfig, { type ToledoSettings } from "./config.ts";

export interface ResendConfig {
  apiKey: string;
  from: string;
  appName: string;
}

export interface SendEmailInput {
  to: string;
  subject: string;
  html: string;
}

export interface ReferralMilestoneEmailInput {
  siteName: string;
  username: string;
  requiredReferrals: number;
  trialDays: number;
  trialExpiresAt: Date;
  promoCode: string;
  discountPercent: number;
  promoExpiresAt: Date | null;
  storeUrl: string;
}

const PLACEHOLDER_KEY_PREFIX = "re_xxxxxxxx";

function readDefaultConfig(): ToledoSettings {
  try {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    return loadConfig(path.resolve(currentDir, "..", "config.toml"));
  } catch {
    return {};
  }
}

export function getResendConfig(config?: ToledoSettings | null): ResendConfig {
  const resolved = config !== undefined ? config : readDefaultConfig();
  const api = resolved && typeof resolved === "object" ? resolved.api : undefined;
  const client = api && typeof api === "object" ? api.client : undefined;
  const rawResend =
    client && typeof client === "object" && "resend" in client
      ? (client as { resend?: unknown }).resend
      : undefined;
  const resend =
    rawResend && typeof rawResend === "object"
      ? (rawResend as { api_key?: unknown; from?: unknown; app_name?: unknown })
      : {};

  const websiteName =
    resolved && typeof resolved === "object" && typeof resolved.website?.name === "string"
      ? resolved.website.name
      : "Heliactyl";

  return {
    apiKey: typeof resend.api_key === "string" ? resend.api_key.trim() : "",
    from: typeof resend.from === "string" ? resend.from.trim() : "",
    appName:
      typeof resend.app_name === "string" && resend.app_name.trim()
        ? resend.app_name.trim()
        : websiteName,
  };
}

export function isResendConfigured(config?: ToledoSettings | null): boolean {
  const cfg = getResendConfig(config);
  if (!cfg.apiKey || !cfg.from) return false;
  if (cfg.apiKey.startsWith(PLACEHOLDER_KEY_PREFIX)) return false;
  return true;
}

export async function sendResendEmail(
  input: SendEmailInput,
  config?: ToledoSettings | null,
): Promise<boolean> {
  if (!isResendConfigured(config)) {
    return false;
  }

  const cfg = getResendConfig(config);
  const response = await axios.post(
    "https://api.resend.com/emails",
    {
      from: cfg.from,
      to: input.to,
      subject: input.subject,
      html: input.html,
    },
    {
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "Content-Type": "application/json",
      },
      timeout: 8000,
    },
  );

  if (response.status !== 200 && response.status !== 201) {
    throw new Error(`Resend API returned status ${response.status}`);
  }

  return true;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function buildReferralMilestoneEmail(input: ReferralMilestoneEmailInput): {
  subject: string;
  html: string;
} {
  const safeSite = escapeHtml(input.siteName);
  const safeUser = escapeHtml(input.username);
  const safeCode = escapeHtml(input.promoCode);
  const safeStoreUrl = escapeHtml(input.storeUrl);
  const trialEnds = input.trialExpiresAt.toUTCString();
  const promoEnds = input.promoExpiresAt
    ? `<p style="color:#666;font-size:13px;">Promo code valid until ${escapeHtml(input.promoExpiresAt.toUTCString())}.</p>`
    : "";

  return {
    subject: `You unlocked a ${input.trialDays}-day God Pack trial on ${input.siteName}!`,
    html: [
      `<div style="font-family:sans-serif;max-width:560px;margin:0 auto;padding:24px;">`,
      `<h1 style="margin-bottom:12px;">Congratulations, ${safeUser}!</h1>`,
      `<p>You reached <strong>${input.requiredReferrals} referrals</strong> on ${safeSite} and unlocked your referral milestone reward:</p>`,
      `<ul>`,
      `<li><strong>Free God Pack trial for ${input.trialDays} days</strong> (active now until ${escapeHtml(trialEnds)})</li>`,
      `<li><strong>${input.discountPercent}% off your first renewal month</strong> of God Pack using your personal promo code:</li>`,
      `</ul>`,
      `<div style="margin:20px 0;padding:14px 18px;border:1px dashed #444;border-radius:8px;text-align:center;font-family:monospace;font-size:20px;font-weight:bold;letter-spacing:1px;">${safeCode}</div>`,
      promoEnds,
      input.storeUrl
        ? `<p style="margin-top:20px;"><a href="${safeStoreUrl}" style="display:inline-block;padding:10px 18px;background:#111;color:#fff;text-decoration:none;border-radius:6px;">Renew God Pack with ${input.discountPercent}% off</a></p>`
        : "",
      `</div>`,
    ].join(""),
  };
}

export default {
  getResendConfig,
  isResendConfigured,
  sendResendEmail,
  buildReferralMilestoneEmail,
};
