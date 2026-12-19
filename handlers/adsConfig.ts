/**
 * Live configuration parser and public payload serializer for `[ads]`.
 *
 * Reads live from `config.toml` via `loadConfig("./config.toml")` so operator
 * updates apply via hot-reload without restarting. Sensitive LootLabs secrets
 * (`LOOTLABS_API_TOKEN`, `LOOTLABS_POSTBACK_SECRET`) are strictly read from
 * environment variables and are never included in public payloads.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import loadConfig, { type ToledoSettings } from "./config.ts";
import { parseConfigBoolean } from "./promoConfig.ts";

export const AD_SLOT_KEYS = [
  "vitrine_footer",
  "afk_banner",
  "afk_native",
  "dashboard_store_bottom",
  "sidebar_desktop",
] as const;

export type AdSlotKey = (typeof AD_SLOT_KEYS)[number];

export type AdSlotType = "banner" | "native";

export const AD_FREE_REASONS = [
  "god_pack",
  "upgraded_pack",
  "auto_renew",
  "role",
  "manual",
] as const;

export type AdFreeReason = (typeof AD_FREE_REASONS)[number] | null;

export interface AdSlotConfig {
  enabled: boolean;
  type: AdSlotType;
  scriptUrl: string;
  containerId: string;
  atOptionsKey: string;
  width: number;
  height: number;
  mobileWidth: number;
  mobileHeight: number;
  minHeightPx: number;
  desktopOnly: boolean;
}

export interface AdsExemptionsConfig {
  exemptPacks: string[];
  exemptAutoRenew: boolean;
  exemptRoles: string[];
  exemptUserIds: string[];
}

export interface AntiAdblockConfig {
  enabled: boolean;
  pauseAfkEarning: boolean;
  blockServersIfAdblock: boolean;
  blockLootlabsIfAdblock: boolean;
  showUpgradeCta: boolean;
  checkIntervalMs: number;
}

export interface AdsterraConfig {
  enabled: boolean;
  pauseWhenTabHidden: boolean;
  frameUrl: string;
  slots: Record<AdSlotKey, AdSlotConfig>;
}

export interface LootLabsConfig {
  enabled: boolean;
  apiBaseUrl: string;
  callbackBaseUrl: string;
  rewardCoins: number;
  dailyLimit: number;
  cooldownMinutes: number;
  tokenTtlMinutes: number;
  minCompletionSeconds: number;
  requirePostbackIp: boolean;
  requireReturnIpMatch: boolean;
  requireReturnUaMatch: boolean;
  allowServerRenewalReward: boolean;
  renewalExtensionHours: number;
  tierId: number;
  numberOfTasks: number;
  theme: number;
  redirectLinkUrl: string;
}

export interface AdsConfig {
  enabled: boolean;
  enabledOnPwa: boolean;
  respectDnt: boolean;
  labelText: string;
  exemptions: AdsExemptionsConfig;
  antiAdblock: AntiAdblockConfig;
  adsterra: AdsterraConfig;
  lootlabs: LootLabsConfig;
}

export interface UserAdStatus {
  adFree: boolean;
  adFreeReason: AdFreeReason;
}

export type PublicAdSlotConfig = AdSlotConfig;

export interface PublicAdsExemptionsConfig {
  exemptPacks: string[];
  exemptAutoRenew: boolean;
}

export interface PublicAdsConfigPayload {
  enabled: boolean;
  enabledOnPwa: boolean;
  respectDnt: boolean;
  dntActive: boolean;
  labelText: string;
  adFree: boolean;
  adFreeReason: AdFreeReason;
  exemptions: PublicAdsExemptionsConfig;
  antiAdblock: {
    enabled: boolean;
    pauseAfkEarning: boolean;
    blockServersIfAdblock: boolean;
    blockLootlabsIfAdblock: boolean;
    showUpgradeCta: boolean;
    checkIntervalMs: number;
  };
  adsterra: {
    enabled: boolean;
    pauseWhenTabHidden: boolean;
    frameUrl: string;
    slots: Record<AdSlotKey, PublicAdSlotConfig>;
  };
  lootlabs: {
    enabled: boolean;
    rewardCoins: number;
    dailyLimit: number;
    cooldownMinutes: number;
    allowServerRenewalReward: boolean;
    renewalExtensionHours: number;
  };
}

export interface LootLabsSecrets {
  apiToken: string;
  postbackSecret: string;
}

const DEFAULT_SLOT_DEFAULTS: Record<AdSlotKey, Omit<AdSlotConfig, "scriptUrl" | "containerId" | "atOptionsKey">> = {
  vitrine_footer: {
    enabled: true,
    type: "native",
    width: 0,
    height: 0,
    mobileWidth: 0,
    mobileHeight: 0,
    minHeightPx: 120,
    desktopOnly: false,
  },
  afk_banner: {
    enabled: true,
    type: "banner",
    width: 728,
    height: 90,
    mobileWidth: 320,
    mobileHeight: 50,
    minHeightPx: 90,
    desktopOnly: false,
  },
  afk_native: {
    enabled: true,
    type: "native",
    width: 0,
    height: 0,
    mobileWidth: 0,
    mobileHeight: 0,
    minHeightPx: 220,
    desktopOnly: false,
  },
  dashboard_store_bottom: {
    enabled: true,
    type: "native",
    width: 0,
    height: 0,
    mobileWidth: 0,
    mobileHeight: 0,
    minHeightPx: 180,
    desktopOnly: false,
  },
  sidebar_desktop: {
    enabled: true,
    type: "native",
    width: 0,
    height: 0,
    mobileWidth: 0,
    mobileHeight: 0,
    minHeightPx: 200,
    desktopOnly: true,
  },
};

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

function parseStringArray(value: unknown, fallback: readonly string[]): string[] {
  if (!Array.isArray(value)) return [...fallback];
  return value
    .map((entry) => (typeof entry === "string" || typeof entry === "number" ? String(entry).trim() : ""))
    .filter((entry) => entry.length > 0);
}

/**
 * Only allows HTTPS external ad script URLs (protocol-relative URLs are
 * normalized to HTTPS). Rejects credentials, javascript:, data:, HTTP, or malformed strings.
 */
export function sanitizeScriptUrl(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const candidate = trimmed.startsWith("//") ? `https:${trimmed}` : trimmed;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === "https:" && !parsed.username && !parsed.password) {
      return parsed.toString();
    }
    return "";
  } catch {
    return "";
  }
}

function sanitizeHttpUrl(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return fallback;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return trimmed;
    }
    return fallback;
  } catch {
    return fallback;
  }
}

function sanitizeAdFrameUrl(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" && !parsed.username && !parsed.password) {
      return trimmed;
    }
    return "";
  } catch {
    return "";
  }
}

function sanitizeIdentifier(raw: unknown, maxLength = 128): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLength) return "";
  return /^[a-zA-Z0-9_-]+$/.test(trimmed) ? trimmed : "";
}

function parseSlotConfig(key: AdSlotKey, rawSlot: unknown): AdSlotConfig {
  const defaults = DEFAULT_SLOT_DEFAULTS[key];
  const slot = asRecord(rawSlot);
  const rawType = typeof slot.type === "string" ? slot.type.trim().toLowerCase() : defaults.type;
  // Strictly allow only clean "banner" or "native" placements. Any intrusive format is disabled.
  const isAllowedType = rawType === "banner" || rawType === "native";
  const type: AdSlotType = isAllowedType ? rawType : defaults.type;

  const width = parseClampedInt(slot.width, defaults.width, 0, 2000);
  const height = parseClampedInt(slot.height, defaults.height, 0, 2000);
  const mobileWidth = parseClampedInt(slot.mobile_width, defaults.mobileWidth, 0, 2000);
  const mobileHeight = parseClampedInt(slot.mobile_height, defaults.mobileHeight, 0, 2000);
  const defaultMinHeight = type === "banner" && height > 0 ? height : defaults.minHeightPx;
  const scriptUrl = sanitizeScriptUrl(slot.script_url);
  const containerId = sanitizeIdentifier(slot.container_id);
  const atOptionsKey = sanitizeIdentifier(slot.at_options_key);
  const hasRequiredCredentials =
    type === "banner" ? Boolean(atOptionsKey) : Boolean(scriptUrl && containerId);

  return {
    enabled:
      isAllowedType &&
      hasRequiredCredentials &&
      parseConfigBoolean(slot.enabled, defaults.enabled),
    type,
    scriptUrl,
    containerId,
    atOptionsKey,
    width,
    height,
    mobileWidth,
    mobileHeight,
    minHeightPx: parseClampedInt(slot.min_height_px, defaultMinHeight, 0, 1000),
    desktopOnly: parseConfigBoolean(slot.desktop_only, defaults.desktopOnly),
  };
}

export function getLootLabsSecrets(): LootLabsSecrets {
  return {
    apiToken: String(process.env.LOOTLABS_API_TOKEN || "").trim(),
    postbackSecret: String(process.env.LOOTLABS_POSTBACK_SECRET || "").trim(),
  };
}

export function getAdsConfig(config?: ToledoSettings | null): AdsConfig {
  const resolved = asRecord(config !== undefined ? config : readDefaultConfig());
  const website = asRecord(resolved.website);
  const ads = asRecord(resolved.ads);
  const exemptions = asRecord(ads.exemptions);
  const antiAdblock = asRecord(ads.anti_adblock);
  const adsterra = asRecord(ads.adsterra);
  const rawSlots = asRecord(adsterra.slots);
  const lootlabs = asRecord(ads.lootlabs);

  const labelRaw = typeof ads.label_text === "string" ? ads.label_text.trim() : "";
  const labelText = labelRaw.slice(0, 40) || "Sponsored";

  const websiteDomain = sanitizeHttpUrl(website.domain, "");
  const rawCallbackBase = sanitizeHttpUrl(lootlabs.callback_base_url, "");
  const isPlaceholderCallback = rawCallbackBase === "https://your-domain.tld";
  const callbackBaseUrl =
    rawCallbackBase && !isPlaceholderCallback ? rawCallbackBase : websiteDomain;

  const slots = {} as Record<AdSlotKey, AdSlotConfig>;
  for (const key of AD_SLOT_KEYS) {
    slots[key] = parseSlotConfig(key, rawSlots[key]);
  }

  return {
    enabled: parseConfigBoolean(ads.enabled, false),
    enabledOnPwa: parseConfigBoolean(ads.enabled_on_pwa, false),
    respectDnt: parseConfigBoolean(ads.respect_dnt, false),
    labelText,
    exemptions: {
      exemptPacks: parseStringArray(exemptions.exempt_packs, ["god_pack", "upgraded_pack"]),
      exemptAutoRenew: parseConfigBoolean(exemptions.exempt_auto_renew, true),
      exemptRoles: parseStringArray(exemptions.exempt_roles, ["admin", "staff"]).map((r) =>
        r.toLowerCase(),
      ),
      exemptUserIds: parseStringArray(exemptions.exempt_user_ids, []),
    },
    antiAdblock: {
      enabled: parseConfigBoolean(antiAdblock.enabled, true),
      pauseAfkEarning: parseConfigBoolean(antiAdblock.pause_afk_earning, true),
      blockServersIfAdblock: parseConfigBoolean(antiAdblock.block_servers_if_adblock, true),
      blockLootlabsIfAdblock: parseConfigBoolean(antiAdblock.block_lootlabs_if_adblock, false),
      showUpgradeCta: parseConfigBoolean(antiAdblock.show_upgrade_cta, true),
      checkIntervalMs: parseClampedInt(antiAdblock.check_interval_ms, 15000, 3000, 120000),
    },
    adsterra: {
      enabled: parseConfigBoolean(adsterra.enabled, true),
      pauseWhenTabHidden: parseConfigBoolean(adsterra.pause_when_tab_hidden, true),
      frameUrl: sanitizeAdFrameUrl(adsterra.frame_url),
      slots,
    },
    lootlabs: {
      enabled: parseConfigBoolean(lootlabs.enabled, true),
      apiBaseUrl: sanitizeHttpUrl(lootlabs.api_base_url, "https://creators.lootlabs.gg/api/public"),
      callbackBaseUrl,
      rewardCoins: parseClampedInt(lootlabs.reward_coins, 50, 1, 100000),
      dailyLimit: parseClampedInt(lootlabs.daily_limit, 3, 1, 100),
      cooldownMinutes: parseClampedInt(lootlabs.cooldown_minutes, 60, 0, 10080),
      tokenTtlMinutes: parseClampedInt(lootlabs.token_ttl_minutes, 30, 5, 1440),
      minCompletionSeconds: parseClampedInt(lootlabs.min_completion_seconds, 20, 0, 600),
      requirePostbackIp: parseConfigBoolean(lootlabs.require_postback_ip, true),
      requireReturnIpMatch: parseConfigBoolean(lootlabs.require_return_ip_match, true),
      requireReturnUaMatch: parseConfigBoolean(lootlabs.require_return_ua_match, false),
      allowServerRenewalReward: parseConfigBoolean(lootlabs.allow_server_renewal_reward, true),
      renewalExtensionHours: parseClampedInt(lootlabs.renewal_extension_hours, 24, 1, 720),
      tierId: parseClampedInt(lootlabs.tier_id, 1, 1, 4),
      numberOfTasks: parseClampedInt(lootlabs.number_of_tasks, 2, 1, 5),
      theme: parseClampedInt(lootlabs.theme, 3, 1, 5),
      redirectLinkUrl: sanitizeHttpUrl(lootlabs.redirect_link_url, ""),
    },
  };
}

function buildDisabledSlot(slot: AdSlotConfig): PublicAdSlotConfig {
  return {
    enabled: false,
    type: slot.type,
    scriptUrl: "",
    containerId: "",
    atOptionsKey: "",
    width: slot.width,
    height: slot.height,
    mobileWidth: slot.mobileWidth,
    mobileHeight: slot.mobileHeight,
    minHeightPx: slot.minHeightPx,
    desktopOnly: slot.desktopOnly,
  };
}

export function toPublicAdsConfig(
  adsConfig: AdsConfig,
  adStatus: UserAdStatus,
  options: { dntHeader?: string | null; lootlabsConfigured?: boolean } = {},
): PublicAdsConfigPayload {
  const dntActive = adsConfig.respectDnt && options.dntHeader === "1";
  const suppressAds = !adsConfig.enabled || adStatus.adFree || dntActive;
  const adsterraEnabled = !suppressAds && adsConfig.adsterra.enabled;
  const lootlabsSecrets = getLootLabsSecrets();
  const lootlabsConfigured =
    options.lootlabsConfigured ??
    Boolean(lootlabsSecrets.apiToken && lootlabsSecrets.postbackSecret);

  const publicSlots = {} as Record<AdSlotKey, PublicAdSlotConfig>;
  for (const key of AD_SLOT_KEYS) {
    const slot = adsConfig.adsterra.slots[key];
    if (!adsterraEnabled || !slot.enabled) {
      publicSlots[key] = buildDisabledSlot(slot);
    } else {
      publicSlots[key] = { ...slot };
    }
  }

  return {
    enabled: adsConfig.enabled,
    enabledOnPwa: adsConfig.enabled && adsConfig.enabledOnPwa,
    respectDnt: adsConfig.respectDnt,
    dntActive,
    labelText: adsConfig.labelText,
    adFree: adStatus.adFree,
    adFreeReason: adStatus.adFreeReason,
    exemptions: {
      exemptPacks: [...adsConfig.exemptions.exemptPacks],
      exemptAutoRenew: adsConfig.exemptions.exemptAutoRenew,
    },
    antiAdblock: {
      enabled: !suppressAds && adsConfig.antiAdblock.enabled,
      pauseAfkEarning: !suppressAds && adsConfig.antiAdblock.pauseAfkEarning,
      blockServersIfAdblock: !suppressAds && adsConfig.antiAdblock.blockServersIfAdblock,
      blockLootlabsIfAdblock: !suppressAds && adsConfig.antiAdblock.blockLootlabsIfAdblock,
      showUpgradeCta: !suppressAds && adsConfig.antiAdblock.showUpgradeCta,
      checkIntervalMs: adsConfig.antiAdblock.checkIntervalMs,
    },
    adsterra: {
      enabled: adsterraEnabled,
      pauseWhenTabHidden: adsConfig.adsterra.pauseWhenTabHidden,
      frameUrl: adsterraEnabled ? adsConfig.adsterra.frameUrl : "",
      slots: publicSlots,
    },
    lootlabs: {
      enabled: adsConfig.enabled && adsConfig.lootlabs.enabled && lootlabsConfigured,
      rewardCoins: adsConfig.lootlabs.rewardCoins,
      dailyLimit: adsConfig.lootlabs.dailyLimit,
      cooldownMinutes: adsConfig.lootlabs.cooldownMinutes,
      allowServerRenewalReward: adsConfig.lootlabs.allowServerRenewalReward,
      renewalExtensionHours: adsConfig.lootlabs.renewalExtensionHours,
    },
  };
}

export default {
  AD_SLOT_KEYS,
  AD_FREE_REASONS,
  getAdsConfig,
  getLootLabsSecrets,
  sanitizeScriptUrl,
  toPublicAdsConfig,
};
