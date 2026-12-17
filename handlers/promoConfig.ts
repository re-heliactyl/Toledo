/**
 * Configuration parser for contextual promo banners and referral milestone rewards.
 *
 * Reads live from `[promotions.banners]` and `[referrals]` in `config.toml` so
 * operator changes take effect immediately via hot-reload without restarting.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import loadConfig, { type ToledoSettings } from "./config.ts";

export interface PromoBannersConfig {
  enabled: boolean;
  ramWarningEnabled: boolean;
  ramThresholdPercent: number;
  renewalPromptEnabled: boolean;
  veteranAccountDays: number;
}

export interface ReferralGodPackRewardConfig {
  enabled: boolean;
  requiredReferrals: number;
  trialDays: number;
  discountPercent: number;
  promoCodeValidDays: number;
  sendEmail: boolean;
}

export interface ReferralsConfig {
  enabled: boolean;
  referrerCoins: number;
  claimerCoins: number;
  godPackReward: ReferralGodPackRewardConfig;
}

export interface PromoConfigSource {
  promotions?: {
    banners?: {
      enabled?: unknown;
      ram_warning_enabled?: unknown;
      ram_threshold_percent?: unknown;
      renewal_prompt_enabled?: unknown;
      veteran_account_days?: unknown;
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
  referrals?: {
    enabled?: unknown;
    referrer_coins?: unknown;
    claimer_coins?: unknown;
    god_pack_reward?: {
      enabled?: unknown;
      required_referrals?: unknown;
      trial_days?: unknown;
      discount_percent?: unknown;
      promo_code_valid_days?: unknown;
      send_email?: unknown;
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function readDefaultConfig(): ToledoSettings {
  try {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    return loadConfig(path.resolve(currentDir, "..", "config.toml"));
  } catch {
    return {};
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Parses a config toggle that may be configured as a TOML boolean (`true`/`false`)
 * or a string (`"yes"`/`"no"`, `"true"`/`"false"`, `"on"`/`"off"`).
 */
export function parseConfigBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (["true", "yes", "y", "on", "1"].includes(normalized)) return true;
    if (["false", "no", "n", "off", "0"].includes(normalized)) return false;
  }
  return fallback;
}

function parseClampedInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

function parseClampedNumber(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.round(Math.min(max, Math.max(min, parsed)) * 100) / 100;
}

export function getPromoBannersConfig(
  config?: PromoConfigSource | ToledoSettings | null,
): PromoBannersConfig {
  const resolved = asRecord(config !== undefined ? config : readDefaultConfig());
  const promotions = asRecord(resolved.promotions);
  const banners = asRecord(promotions.banners);

  return {
    enabled: parseConfigBoolean(banners.enabled, true),
    ramWarningEnabled: parseConfigBoolean(banners.ram_warning_enabled, true),
    ramThresholdPercent: parseClampedInt(banners.ram_threshold_percent, 70, 1, 100),
    renewalPromptEnabled: parseConfigBoolean(banners.renewal_prompt_enabled, true),
    veteranAccountDays: parseClampedInt(banners.veteran_account_days, 30, 0, 3650),
  };
}

export function getReferralConfig(
  config?: PromoConfigSource | ToledoSettings | null,
): ReferralsConfig {
  const resolved = asRecord(config !== undefined ? config : readDefaultConfig());
  const referrals = asRecord(resolved.referrals);
  const reward = asRecord(referrals.god_pack_reward);

  return {
    enabled: parseConfigBoolean(referrals.enabled, true),
    referrerCoins: parseClampedInt(referrals.referrer_coins, 80, 0, 1_000_000),
    claimerCoins: parseClampedInt(referrals.claimer_coins, 250, 0, 1_000_000),
    godPackReward: {
      enabled: parseConfigBoolean(reward.enabled, false),
      requiredReferrals: parseClampedInt(reward.required_referrals, 3, 1, 1000),
      trialDays: parseClampedInt(reward.trial_days, 7, 1, 365),
      discountPercent: parseClampedNumber(reward.discount_percent, 15, 1, 100),
      promoCodeValidDays: parseClampedInt(reward.promo_code_valid_days, 30, 0, 3650),
      sendEmail: parseConfigBoolean(reward.send_email, true),
    },
  };
}

export function getAccountAgeDays(
  createdAt: Date | string | null | undefined,
  now: Date = new Date(),
): number {
  if (!createdAt) return 0;
  const createdMs = new Date(createdAt).getTime();
  if (!Number.isFinite(createdMs)) return 0;
  return Math.max(0, Math.floor((now.getTime() - createdMs) / DAY_MS));
}

/**
 * Determines which renewal bundle to recommend based on account tenure:
 * newer accounts are offered Auto Renew; veteran accounts are offered God Pack.
 */
export function getRecommendedRenewalPack(
  createdAt: Date | string | null | undefined,
  veteranAccountDays: number,
  now: Date = new Date(),
): "auto_renew" | "god_pack" {
  return getAccountAgeDays(createdAt, now) >= veteranAccountDays ? "god_pack" : "auto_renew";
}

export default {
  parseConfigBoolean,
  getPromoBannersConfig,
  getReferralConfig,
  getAccountAgeDays,
  getRecommendedRenewalPack,
};
