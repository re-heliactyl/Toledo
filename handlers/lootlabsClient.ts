/**
 * LootLabs domain constants, crypto verification helpers, URL safety checks,
 * and HTTP client for monetized link generation.
 */

import crypto from "node:crypto";
import axios from "axios";
import { getIpMatchKey } from "./antiVpnAllowlist.ts";
import type { AdsConfig } from "./adsConfig.ts";

export const HOUR_MS = 60 * 60 * 1000;
export const MINUTE_MS = 60 * 1000;

export const LOOTLABS_PURPOSES = ["coins", "server_renewal"] as const;
export type LootLabsPurpose = (typeof LOOTLABS_PURPOSES)[number];

export const LOOTLABS_SESSION_STATUSES = [
  "pending",
  "verified",
  "completed",
  "expired",
  "rejected",
] as const;
export type LootLabsSessionStatus = (typeof LOOTLABS_SESSION_STATUSES)[number];

export interface LootLabsLinkGeneratorInput {
  apiBaseUrl: string;
  apiToken: string;
  title: string;
  destinationUrl: string;
  token: string;
  tierId: number;
  numberOfTasks: number;
  theme: number;
  redirectLinkUrl: string;
}

const ALLOWED_LOOTLABS_HOSTS = [
  "loot-link.com",
  "www.loot-link.com",
  "loot-links.com",
  "www.loot-links.com",
  "lootdest.org",
  "www.lootdest.org",
  "lootdest.com",
  "www.lootdest.com",
  "lootlink.org",
  "www.lootlink.org",
  "lootlabs.gg",
] as const;

export function getStartOfToday(now = new Date()): Date {
  // Use a single UTC boundary across all application instances.
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

export function hmacSha256Hex(value: string | null | undefined, secret: string): string | null {
  if (!value || !value.trim() || !secret) return null;
  return crypto.createHmac("sha256", secret).update(value.trim()).digest("hex");
}

/**
 * Hash a client IP using its dual-stack canonical match key (exact /32 for IPv4,
 * /64 subnet prefix for standard IPv6, full expanded form for special IPv6).
 */
export function hashClientIp(ip: string | null | undefined, secret: string): string | null {
  const matchKey = getIpMatchKey(ip);
  return hmacSha256Hex(matchKey, secret);
}

export function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function computeLootLabsHmac(token: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(token).digest("hex");
}

export function verifyPostbackAuth(
  token: string,
  secret: string,
  sig: string,
  expectedSecret: string,
): boolean {
  if (!expectedSecret) return false;
  if (secret && constantTimeEquals(secret, expectedSecret)) {
    return true;
  }
  if (sig && token) {
    const expectedHmac = computeLootLabsHmac(token, expectedSecret);
    if (constantTimeEquals(sig.toLowerCase(), expectedHmac)) {
      return true;
    }
  }
  return false;
}

export function parseSafeHttpUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl);
    if (
      (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
      parsed.username ||
      parsed.password
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function isAllowedLootLabsTaskUrl(rawUrl: string, adsConfig: AdsConfig): boolean {
  const parsed = parseSafeHttpUrl(rawUrl);
  if (!parsed || parsed.protocol !== "https:") return false;

  const hostname = parsed.hostname.toLowerCase();
  const allowedHosts = new Set<string>(ALLOWED_LOOTLABS_HOSTS);
  for (const configuredUrl of [
    adsConfig.lootlabs.apiBaseUrl,
    adsConfig.lootlabs.redirectLinkUrl,
  ]) {
    if (!configuredUrl) continue;
    try {
      const configured = new URL(configuredUrl);
      if (configured.protocol === "https:") {
        allowedHosts.add(configured.hostname.toLowerCase());
      }
    } catch {
      // Invalid optional configuration is ignored; the final URL must still match.
    }
  }

  return allowedHosts.has(hostname) || hostname.endsWith(".lootlabs.gg");
}

export function getBaseRedirectDomain(adsConfig: AdsConfig, fallbackDomain: string): string {
  const configuredBase = adsConfig.lootlabs.callbackBaseUrl || fallbackDomain;
  if (!configuredBase) return "";

  const parsed = parseSafeHttpUrl(configuredBase);
  if (!parsed) return "";

  // Callback bases are origin/path only. Never derive them from the Host header,
  // and discard query/fragment components that could produce an unsafe redirect.
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

export function buildSessionRedirectUrl(
  baseUrl: string,
  purpose: string,
  serverId: string | null,
  token: string,
): string {
  const encodedToken = encodeURIComponent(token);
  if (purpose === "server_renewal" && serverId) {
    return `${baseUrl}/server/${encodeURIComponent(serverId)}/overview?lootlabs_session=${encodedToken}`;
  }
  return `${baseUrl}/coins/daily?lootlabs_session=${encodedToken}`;
}

function appendTrackingParams(
  rawUrl: string,
  token: string,
  extraParams: Record<string, string> = {},
): string {
  const parsed = parseSafeHttpUrl(rawUrl);
  if (!parsed) {
    throw new Error("LootLabs returned an unsafe task URL");
  }
  // Preserve valueless LootLabs short-link flags like `?ADKTQPSr`: URLSearchParams
  // re-serializes them as `?ADKTQPSr=`, which makes LootLabs return an empty 200 page.
  const replacedKeys = new Set([
    "puid",
    "unique_id",
    "subid",
    "click_id",
    ...Object.keys(extraParams).map((key) => key.toLowerCase()),
  ]);
  const existingSegments = parsed.search
    ? parsed.search
        .slice(1)
        .split("&")
        .filter((segment) => {
          if (!segment) return false;
          const eqIdx = segment.indexOf("=");
          const rawKey = eqIdx === -1 ? segment : segment.slice(0, eqIdx);
          try {
            return !replacedKeys.has(decodeURIComponent(rawKey).toLowerCase());
          } catch {
            return true;
          }
        })
    : [];
  for (const [key, value] of Object.entries(extraParams)) {
    existingSegments.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
  }
  const encodedToken = encodeURIComponent(token);
  // Per LootLabs docs, outgoing `puid` maps to `{CLICK_ID}` in the S2S postback.
  // Never echo our session token as `unique_id` (LootLabs generates `{UNIQUE_ID}`).
  existingSegments.push(
    `puid=${encodedToken}`,
    `subid=${encodedToken}`,
    `click_id=${encodedToken}`,
  );
  return `${parsed.origin}${parsed.pathname}?${existingSegments.join("&")}${parsed.hash || ""}`;
}

export async function defaultGenerateMonetizedUrl(
  input: LootLabsLinkGeneratorInput,
): Promise<string> {
  const headers = {
    Authorization: `Bearer ${input.apiToken}`,
    "Content-Type": "application/json",
  };

  if (input.redirectLinkUrl) {
    const response = await axios.post<{
      type?: string;
      message?: string;
      data?: string;
      encrypted_data?: string;
    }>(
      `${input.apiBaseUrl}/url_encryptor`,
      {
        destination_url: input.destinationUrl,
        url: input.destinationUrl,
      },
      { headers, timeout: 10000 },
    );

    const encrypted = response.data?.encrypted_data || response.data?.data;
    if (
      response.data?.type === "error" ||
      typeof encrypted !== "string" ||
      !encrypted
    ) {
      throw new Error(response.data?.message || "LootLabs url_encryptor returned an error");
    }

    return appendTrackingParams(input.redirectLinkUrl, input.token, { data: encrypted });
  }

  const response = await axios.post<{
    type?: string;
    loot_url?: string;
    url?: string;
    message?: string | Array<{ loot_url?: string; url?: string }>;
  }>(
    `${input.apiBaseUrl}/content_locker`,
    {
      title: input.title.slice(0, 30),
      url: input.destinationUrl,
      tier_id: input.tierId,
      number_of_tasks: input.numberOfTasks,
      theme: input.theme,
    },
    { headers, timeout: 10000 },
  );

  const firstEntry = Array.isArray(response.data?.message) ? response.data.message[0] : undefined;
  const lootUrl =
    response.data?.loot_url ||
    response.data?.url ||
    firstEntry?.loot_url ||
    firstEntry?.url;
  if (
    response.data?.type === "error" ||
    typeof lootUrl !== "string" ||
    !lootUrl
  ) {
    const errMsg =
      typeof response.data?.message === "string" && response.data.message
        ? response.data.message
        : "LootLabs content_locker returned an error";
    throw new Error(errMsg);
  }

  return appendTrackingParams(lootUrl, input.token);
}
