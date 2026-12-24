/**
 * Zod validation middleware for API endpoints
 * Provides centralized input validation with clear error messages
 *
 * Usage:
 *   import { validate, schemas } from '../handlers/validate.ts';
 *   router.post('/endpoint', validate(schemas.storeBuy), handler);
 */

import { z, type ZodType } from "zod";
import { extendZodWithOpenApi } from "@asteasolutions/zod-to-openapi";
import net from "net";
import type { NextFunction, Request, Response } from "express";
import { THEME_IDS } from "./themes.ts";
import {
  REWARD_TYPES as ADVENT_REWARD_TYPES,
  PACK_TYPES as ADVENT_PACK_TYPES,
  CALENDAR_DAYS as ADVENT_DAYS,
  DISCORD_WEBHOOK_PATTERN,
} from "./adventCalendar.ts";
import { AD_FREE_REASONS, AD_SLOT_KEYS, type AdSlotKey } from "./adsConfig.ts";
import { LOOTLABS_PURPOSES, LOOTLABS_SESSION_STATUSES } from "./lootlabsClient.ts";
import { PAIRING_CODE_PATTERN, PKCE_BASE64URL_PATTERN } from "./authHandoff.ts";

extendZodWithOpenApi(z);

const consentNonceBody = z.object({
  nonce: z
    .string({ error: "Consent nonce is required" })
    .min(1, "Consent nonce is required"),
});

const pwaAuthExchangeUserSchema = z.object({
  id: z.string(),
  username: z.string(),
  email: z.string(),
  global_name: z.string(),
});

export type ValidationTarget = "body" | "query" | "params";

/**
 * Apply parsed/coerced data back onto the Express request object
 */
function applyValidatedTarget(
  req: Request,
  target: ValidationTarget,
  data: unknown,
): void {
  if (target === "query") {
    (req as Request & { validatedQuery?: unknown }).validatedQuery = data;
    Object.defineProperty(req, "query", {
      value: data,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    return;
  }
  if (target === "body") {
    req.body = data;
    return;
  }
  req.params = data as Request["params"];
}

/**
 * Create validation middleware for request body, query, or params
 */
export function validate(schema: ZodType, target: ValidationTarget = "body") {
  return (req: Request, res: Response, next?: NextFunction) => {
    const result = schema.safeParse(req[target]);

    if (!result.success) {
      return res.status(400).json({
        error: "Validation failed",
        details: result.error.issues.map((issue) => ({
          field: issue.path.join("."),
          message: issue.message,
          code: issue.code,
        })),
      });
    }

    // Replace with parsed/coerced data
    applyValidatedTarget(req, target, result.data);
    if (typeof next === "function") next();
  };
}

/**
 * Validate multiple targets at once
 */
export function validateMultiple(
  targetSchemas: Partial<Record<ValidationTarget, ZodType>>,
) {
  return (req: Request, res: Response, next?: NextFunction) => {
    const errors: Array<{
      target: ValidationTarget;
      field: string;
      message: string;
      code: string;
    }> = [];

    for (const [target, schema] of Object.entries(targetSchemas) as Array<
      [ValidationTarget, ZodType | undefined]
    >) {
      if (!schema) continue;
      const result = schema.safeParse(req[target]);
      if (!result.success) {
        errors.push(
          ...result.error.issues.map((issue) => ({
            target,
            field: issue.path.join("."),
            message: issue.message,
            code: issue.code,
          })),
        );
      } else {
        applyValidatedTarget(req, target, result.data);
      }
    }

    if (errors.length > 0) {
      return res.status(400).json({
        error: "Validation failed",
        details: errors,
      });
    }

    if (typeof next === "function") next();
  };
}

/**
 * Enforce Terms of Service acceptance before financial actions.
 */
export function requireTosAcceptance(req: Request, res: Response, next: NextFunction) {
  const body = req.body as { tosAccepted?: unknown } | undefined;
  if (body?.tosAccepted !== true) {
    return res.status(400).json({
      error: "Terms of Service acceptance is required before making a purchase",
      code: "TOS_NOT_ACCEPTED",
    });
  }
  next();
}

// ============================================
// Common Validation Schemas
// ============================================

const discountCodeField = z
  .string()
  .trim()
  .min(3, "Promo code must be at least 3 characters")
  .max(32, "Promo code must be at most 32 characters")
  .regex(/^[A-Za-z0-9_-]+$/, "Promo code may only contain letters, digits, - and _");

const adventWebhookField = z
  .string()
  .trim()
  .max(300)
  .refine((v) => v === "" || DISCORD_WEBHOOK_PATTERN.test(v), {
    message: "Must be a Discord webhook URL (https://discord.com/api/webhooks/...)",
  });

const isoDateField = z.string().refine((v) => !Number.isNaN(Date.parse(v)), {
  message: "Must be a valid ISO 8601 date",
});

const RADAR_HOSTNAME_REGEX =
  /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((part) => Number.parseInt(part, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (Loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (Link-local / metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a >= 224) return true; // Multicast & reserved (224.0.0.0/4+)
  return false;
}

function isBlockedIpv6(ip: string): boolean {
  // Canonicalize first: the same address can be written uncompressed, zero-padded or in hexadecimal
  const normalized = new URL(`http://[${ip.split("%")[0]}]`).hostname.slice(1, -1);
  if (normalized === "::" || normalized === "::1") return true;
  if (normalized.startsWith("::ffff:")) {
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normalized);
    if (!mapped) return true;
    const [high, low] = [Number.parseInt(mapped[1], 16), Number.parseInt(mapped[2], 16)];
    return isBlockedIpv4([high >> 8, high & 255, low >> 8, low & 255].join("."));
  }
  if (/^fe[89ab][0-9a-f]:/.test(normalized) || /^fe[89ab][0-9a-f]$/.test(normalized)) return true; // fe80::/10 link-local
  if (/^f[cd][0-9a-f]{2}:/.test(normalized) || /^f[cd][0-9a-f]{2}$/.test(normalized)) return true; // fc00::/7 ULA
  if (/^ff[0-9a-f]{2}:/.test(normalized)) return true; // ff00::/8 multicast
  return false;
}

export function isBlockedIp(ip: string): boolean {
  const ipVersion = net.isIP(ip);
  if (ipVersion === 4) return isBlockedIpv4(ip);
  if (ipVersion === 6) return isBlockedIpv6(ip);
  return true;
}

export function isSafeRadarHost(host: unknown): boolean {
  if (typeof host !== "string") return false;
  const trimmed = host.trim();
  if (!trimmed || trimmed.length > 253) return false;

  const ipVersion = net.isIP(trimmed);
  if (ipVersion !== 0) {
    return !isBlockedIp(trimmed);
  }

  // Reject URL authority, path, scheme, query, fragment, port, or whitespace characters
  if (/[/?#@:\s\\]/.test(trimmed)) return false;
  if (!RADAR_HOSTNAME_REGEX.test(trimmed)) return false;

  const lower = trimmed.toLowerCase();
  if (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal")
  ) {
    return false;
  }

  return true;
}

const radarFqdnField = z
  .string({ error: "FQDN is required" })
  .trim()
  .min(1, "FQDN is required")
  .max(253, "FQDN cannot exceed 253 characters")
  .refine(isSafeRadarHost, {
    message:
      "FQDN must be a valid public hostname or IP address (loopback, private, link-local, and URL characters are not allowed)",
  });

export function isSafePushEndpoint(raw: unknown): boolean {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 768) return false;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }

  if (parsed.protocol !== "https:") return false;
  if (parsed.username !== "" || parsed.password !== "") return false;

  const rawHost = parsed.hostname.toLowerCase();
  const unbracketed =
    rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  const host = unbracketed.replace(/\.+$/, "");
  if (!host || host.length > 253) return false;

  if (net.isIP(host) !== 0) {
    return !isBlockedIp(host);
  }

  // Require a public multi-label FQDN (reject single-label internal hostnames like "localhost" or "redis")
  if (!host.includes(".") || !RADAR_HOSTNAME_REGEX.test(host)) return false;

  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".localdomain") ||
    host.endsWith(".internal") ||
    host.endsWith(".arpa") ||
    host === "metadata.goog" ||
    host.endsWith(".metadata.goog")
  ) {
    return false;
  }

  return true;
}

// Web push: a browser push service endpoint (always public https, bounded for the unique index)
const pushEndpointField = z
  .string()
  .url()
  .startsWith("https://")
  .max(768)
  .refine(isSafePushEndpoint, {
    message:
      "Push endpoint must be a valid public HTTPS URL (loopback, private, link-local, and internal hosts are not allowed)",
  });

const pushPreferenceFields = {
  notifyInbox: z.boolean().optional(),
  notifyServers: z.boolean().optional(),
  notifyBroadcasts: z.boolean().optional(),
};

const publicSettingsFeatures = z.object({
  coinTransfer: z.boolean(),
  boosts: z.boolean(),
  staking: z.boolean(),
  tickets: z.boolean(),
  desktopApp: z.boolean(),
  christmasEffects: z.boolean(),
  adventCalendar: z.boolean(),
  godPackVpnAccess: z.boolean(),
  adsEnabled: z.boolean().optional(),
  adsOnPwa: z.boolean().optional(),
}).catchall(z.boolean());

const publicSettingsResponse = z.object({
  name: z.string(),
  logo: z.string(),
  domain: z.string().optional(),
  console: z.string().optional(),
  skyport: z.string(),
  panelUrl: z.string(),
  pterodactyl: z.string(),
  features: publicSettingsFeatures,
  desktopApp: z.object({
    enabled: z.boolean(),
    updaterUrl: z.string(),
  }).passthrough(),
  promotions: z.object({
    banners: z.object({
      enabled: z.boolean(),
      ramWarningEnabled: z.boolean(),
      ramThresholdPercent: z.number(),
      renewalPromptEnabled: z.boolean(),
      veteranAccountDays: z.number(),
    }),
  }).optional(),
  referrals: z.object({
    enabled: z.boolean(),
    referrerCoins: z.number(),
    claimerCoins: z.number(),
    godPackReward: z.object({
      enabled: z.boolean(),
      requiredReferrals: z.number(),
      trialDays: z.number(),
      discountPercent: z.number(),
      promoCodeValidDays: z.number(),
    }),
  }).optional(),
}).passthrough();

const referralStatusResponse = z.object({
  enabled: z.boolean(),
  code: z.string().nullable(),
  createdAt: z.string().nullable(),
  referralCount: z.number(),
  hasClaimedCode: z.boolean(),
  claimedCode: z.string().nullable(),
  rewards: z.object({
    referrerCoins: z.number(),
    claimerCoins: z.number(),
  }),
  milestone: z.object({
    enabled: z.boolean(),
    requiredReferrals: z.number(),
    trialDays: z.number(),
    discountPercent: z.number(),
    promoCodeValidDays: z.number(),
    progress: z.number(),
    unlocked: z.boolean(),
    grant: z.object({
      grantedAt: z.string(),
      trialDays: z.number(),
      trialExpiresAt: z.string(),
      trialActive: z.boolean(),
      promoCode: z.string().nullable(),
      discountPercent: z.number(),
      promoExpiresAt: z.string().nullable(),
      promoUsed: z.boolean(),
      promoActive: z.boolean(),
    }).nullable(),
  }),
  recentReferrals: z.array(z.object({
    username: z.string(),
    claimedAt: z.string(),
  })),
});

const adsSlotConfigSchema = z.object({
  enabled: z.boolean(),
  type: z.enum(["banner", "native"]),
  scriptUrl: z.string(),
  containerId: z.string(),
  atOptionsKey: z.string(),
  width: z.number().int(),
  height: z.number().int(),
  mobileWidth: z.number().int(),
  mobileHeight: z.number().int(),
  minHeightPx: z.number().int(),
  desktopOnly: z.boolean(),
});

const adsSlotsResponseSchema = z.object(
  Object.fromEntries(
    AD_SLOT_KEYS.map((key) => [key, adsSlotConfigSchema]),
  ) as Record<AdSlotKey, typeof adsSlotConfigSchema>,
);

const lootlabsCallbackFields = {
  token: z.string().trim().max(128).optional(),
  unique_id: z.string().trim().max(128).optional(),
  puid: z.string().trim().max(128).optional(),
  subid: z.string().trim().max(128).optional(),
  click_id: z.string().trim().max(128).optional(),
  ip: z.string().trim().max(64).optional(),
  secret: z.string().trim().max(512).optional(),
  sig: z.string().trim().max(256).optional(),
};

const altUserSummarySchema = z.object({
  id: z.string(),
  username: z.string(),
  email: z.string(),
  skyportId: z.number().nullable(),
  discordId: z.string().nullable(),
  isBanned: z.boolean(),
  banReason: z.string().nullable(),
  bannedAt: z.string().nullable(),
  bannedByUsername: z.string().nullable(),
  createdAt: z.string(),
  coins: z.number(),
  ipHistory: z.array(
    z.object({
      id: z.string(),
      ipAddress: z.string(),
      createdAt: z.string(),
    }),
  ),
  parsedBanReason: z
    .object({
      bannedUserId: z.string().nullable(),
      bannedDiscordId: z.string().nullable(),
      conflictingUserId: z.string().nullable(),
      conflictingDiscordId: z.string().nullable(),
      ipAddress: z.string().nullable(),
    })
    .nullable(),
  detectionSources: z.array(z.string()),
});

export const schemas = {
  publicSettingsFeatures,
  publicSettingsResponse,
  referralStatusResponse,
  ticketListQuery: z.object({
    page: z.string().optional(),
    per_page: z.string().optional(),
    query: z.string().optional(),
    status: z.string().optional(),
    priority: z.string().optional(),
    category: z.string().optional(),
  }),
  bulkUserQuery: z.object({ ids: z.string().min(1) }),
  serverLogsQuery: z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  }),
  pluginPlatformQuery: z.object({ platform: z.string().optional() }),
  // Store purchases
  storeBuy: z.object({
    resourceType: z.enum(["ram", "disk", "cpu", "servers"], { error: "Invalid resource type. Must be: ram, disk, cpu, or servers" }),
    amount: z
      .number({ error: "Amount must be a number" })
      .int("Amount must be a whole number")
      .min(1, "Amount must be at least 1")
      .max(100, "Amount cannot exceed 100"),
    tosAccepted: z.boolean().optional(),
  }),

  // Coin transfer
  coinTransfer: z.object({
    recipientEmail: z
      .string({ error: "Recipient is required" })
      .min(1, "Recipient cannot be empty")
      .trim(),
    amount: z
      .number({ error: "Amount must be a number" })
      .int("Amount must be a whole number")
      .min(1, "Amount must be at least 1"),
    tosAccepted: z.boolean().optional(),
  }),

  // Ticket creation
  ticketCreate: z.object({
    subject: z
      .string({ error: "Subject is required" })
      .min(3, "Subject must be at least 3 characters")
      .max(200, "Subject cannot exceed 200 characters")
      .trim(),
    description: z
      .string({ error: "Description is required" })
      .min(10, "Description must be at least 10 characters")
      .max(5000, "Description cannot exceed 5000 characters")
      .trim(),
    priority: z.enum(["low", "medium", "high", "urgent"], { error: "Priority must be: low, medium, high, or urgent" }),
    category: z.enum(["technical", "billing", "general", "abuse"], { error: "Category must be: technical, billing, general, or abuse" }),
  }),

  // Ticket message
  ticketMessage: z.object({
    content: z
      .string({ error: "Message content is required" })
      .min(1, "Message cannot be empty")
      .max(10000, "Message cannot exceed 10000 characters")
      .trim(),
  }),

  // Server creation
  serverCreate: z.object({
    name: z
      .string({ error: "Server name is required" })
      .trim()
      .min(1, "Server name cannot be empty")
      .max(100, "Server name cannot exceed 100 characters")
      .regex(
        /^[a-zA-Z0-9\s\-_.]+$/,
        "Server name can only contain letters, numbers, spaces, hyphens, underscores, and periods",
      ),
    egg: z
      .string({ error: "Egg/server type is required" })
      .min(1, "Egg cannot be empty")
      .trim(),
    nodeId: z.coerce
      .number({ error: "Node ID must be a number" })
      .int("Node ID must be a whole number")
      .positive("Node ID must be positive"),
    ram: z
      .number({ error: "RAM must be a number" })
      .int("RAM must be a whole number")
      .min(128, "RAM must be at least 128MB"),
    disk: z
      .number({ error: "Disk must be a number" })
      .int("Disk must be a whole number")
      .min(256, "Disk must be at least 256MB"),
    cpu: z
      .number({ error: "CPU must be a number" })
      .int("CPU must be a whole number")
      .min(1, "CPU must be at least 1%"),
  }),

  // Server resource modification
  serverModify: z.object({
    ram: z.coerce
      .number({ error: "RAM must be a number" })
      .int("RAM must be a whole number")
      .refine((val) => val === 0 || val >= 128, "RAM must be at least 128MB"),
    disk: z.coerce
      .number({ error: "Disk must be a number" })
      .int("Disk must be a whole number")
      .refine((val) => val === 0 || val >= 256, "Disk must be at least 256MB"),
    cpu: z.coerce
      .number({ error: "CPU must be a number" })
      .int("CPU must be a whole number")
      .refine((val) => val === 0 || val >= 1, "CPU must be at least 1%"),
  }),

  // Billing checkout
  billingCheckout: z
    .object({
      amount_eur: z
        .number({ error: "Amount must be a number" })
        .min(1, "Minimum amount is 1 €")
        .max(1000, "Maximum amount is 1000 €")
        .optional(),
      amount_usd: z
        .number({ error: "Amount must be a number" })
        .min(1, "Minimum amount is $1")
        .max(1000, "Maximum amount is $1000")
        .optional(),
      tosAccepted: z.boolean().optional(),
    })
    .refine((data) => (data.amount_eur !== undefined) !== (data.amount_usd !== undefined), {
      message: "Specify exactly one amount currency",
    }),

  // User ID parameter
  userIdParam: z.object({
    id: z.string({ error: "User ID is required" }).min(1, "User ID cannot be empty"),
  }),

  // Server ID parameter (accepts integer ID, 8-character hex ID, or full UUID)
  serverIdParam: z
    .object({
      id: z
        .string()
        .regex(
          /^(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|\d+)$/,
          "Invalid server ID format",
        )
        .optional(),
      serverId: z
        .string()
        .regex(
          /^(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|\d+)$/,
          "Invalid server ID format",
        )
        .optional(),
      idOrIdentifier: z
        .string()
        .regex(
          /^(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|\d+)$/,
          "Invalid server ID format",
        )
        .optional(),
    })
    .refine((data) => Boolean(data.id || data.serverId || data.idOrIdentifier), {
      message: "Server ID is required",
    }),

  // Pagination query
  pagination: z.object({
    page: z.coerce
      .number()
      .int("Page must be a whole number")
      .min(1, "Page must be at least 1")
      .default(1),
    perPage: z.coerce
      .number()
      .int("Items per page must be a whole number")
      .min(1, "Items per page must be at least 1")
      .max(100, "Items per page cannot exceed 100")
      .default(20),
  }),

  // Admin user actions
  adminSetCoins: z.object({
    coins: z
      .number({ error: "Coins must be a number" })
      .int("Coins must be a whole number")
      .min(0, "Coins cannot be negative")
      .max(999999999, "Coins amount too high"),
  }),

  adminSetPackage: z.object({
    package: z
      .string({ error: "Package name is required" })
      .min(1, "Package name cannot be empty"),
  }),

  adminSetResources: z.object({
    ram: z
      .number({ error: "RAM must be a number" })
      .int("RAM must be a whole number")
      .min(0, "RAM cannot be negative")
      .max(999999999, "RAM amount too high"),
    disk: z
      .number({ error: "Disk must be a number" })
      .int("Disk must be a whole number")
      .min(0, "Disk cannot be negative")
      .max(999999999, "Disk amount too high"),
    cpu: z
      .number({ error: "CPU must be a number" })
      .int("CPU must be a whole number")
      .min(0, "CPU cannot be negative")
      .max(999999999, "CPU amount too high"),
    servers: z
      .number({ error: "Servers must be a number" })
      .int("Servers must be a whole number")
      .min(0, "Servers cannot be negative")
      .max(999999999, "Servers amount too high"),
  }),

  // Dashboard config updates
  configName: z.object({
    name: z
      .string({ error: "Name is required" })
      .min(1, "Name cannot be empty")
      .max(100, "Name cannot exceed 100 characters")
      .trim(),
  }),

  configLogo: z.object({
    logo: z
      .string({ error: "Logo URL is required" })
      .min(1, "Logo URL cannot be empty")
      .max(500, "Logo URL cannot exceed 500 characters")
      .regex(/^https?:\/\/.+/, "Logo must be a valid URL starting with http:// or https://")
      .trim(),
  }),

  adminAntiVpnAllowlistCreate: z.object({
    ipAddress: z
      .string({ error: "IP address is required" })
      .trim()
      .refine((value) => net.isIP(value) !== 0, "IP address must be a valid IPv4 or IPv6 address"),
    reason: z
      .string({ error: "Reason is required" })
      .min(3, "Reason must be at least 3 characters")
      .max(1000, "Reason cannot exceed 1000 characters")
      .trim(),
  }),

  configSftpMode: z.object({
    mode: z.enum(["node", "allocation"], { error: "SFTP mode must be: node or allocation" }),
  }),

  // Egg management (admin)
  eggUpdate: z.object({
    displayName: z.string().min(1).max(100).trim().optional(),
    description: z.string().max(5000).trim().optional(),
    category: z.string().min(1).max(50).trim().optional(),
    minimum: z
      .object({
        ram: z.number().int().min(0),
        disk: z.number().int().min(0),
        cpu: z.number().int().min(0),
      })
      .optional(),
    maximum: z
      .object({
        ram: z.number().int().min(0).nullable(),
        disk: z.number().int().min(0).nullable(),
        cpu: z.number().int().min(0).nullable(),
      })
      .optional()
      .nullable(),
    featureLimits: z
      .object({
        databases: z.number().int().min(0),
        backups: z.number().int().min(0),
      })
      .optional(),
    packages: z.array(z.string()).optional(),
    order: z.number().int().optional(),
    dockerImage: z.string().trim().optional(),
    startup: z.string().trim().optional(),
    environment: z.record(z.string(), z.string()).optional(),
    enabled: z.boolean().optional(),
    goldOnly: z.boolean().optional(),
    nodeId: z.string().trim().nullable().optional(),
  }),

  eggBatch: z.object({
    ids: z
      .array(z.string().trim().min(1, "Cargo ID cannot be empty"))
      .min(1, "At least one cargo ID is required"),
    action: z.enum(["enable", "disable", "delete", "setCategory", "setMinimum"], { error: "Action must be: enable, disable, delete, setCategory, or setMinimum" }),
    data: z.record(z.string(), z.unknown()).optional(),
  }),

  eggCategory: z.object({
    id: z.string().min(1).max(50).trim(),
    name: z.string().min(1).max(100).trim(),
    icon: z.string().max(50).trim().optional(),
    order: z.number().int().min(0).optional(),
  }),

  eggCategoryUpdate: z.object({
    name: z.string().min(1).max(100).trim().optional(),
    icon: z.string().max(50).trim().optional(),
    order: z.number().int().min(0).optional(),
  }),

  locationConfigUpdate: z.object({
    name: z.string().min(1).max(100).trim().optional(),
    description: z.string().max(500).trim().optional(),
    enabled: z.boolean().optional(),
    packages: z.array(z.string().trim()).optional(),
    full: z.boolean().optional(),
    flags: z.array(z.string().trim()).optional(),
    order: z.number().int().min(0).optional(),
  }),

  nodeConfigUpdate: z.object({
    enabled: z.boolean().optional(),
    goldOnly: z.boolean().optional(),
    maxServers: z
      .union([z.null(), z.coerce.number().int().min(0).max(2147483647)])
      .optional(),
  }),

  // Boost management
  boostApply: z.object({
    serverId: z.string({ error: "Server ID is required" }).trim().min(1),
    boostType: z.enum(["performance", "cpu", "memory", "storage", "extreme"], { error: "Boost type must be: performance, cpu, memory, storage, or extreme" }),
    duration: z.enum(["1h", "3h", "6h", "12h", "24h"], { error: "Duration must be: 1h, 3h, 6h, 12h, or 24h" }),
    tosAccepted: z.boolean().optional(),
  }),

  boostServer: z.object({
    serverId: z.string({ error: "Server ID is required" }).trim().min(1),
  }),

  boostCancel: z.object({
    serverId: z.string({ error: "Server ID is required" }).trim().min(1),
    boostId: z.string({ error: "Boost ID is required" }).trim().min(1),
  }),

  boostExtend: z.object({
    serverId: z.string({ error: "Server ID is required" }).trim().min(1),
    boostId: z.string({ error: "Boost ID is required" }).trim().min(1),
    additionalDuration: z.enum(["1h", "3h", "6h", "12h", "24h"], { error: "Duration must be: 1h, 3h, 6h, 12h, or 24h" }),
    tosAccepted: z.boolean().optional(),
  }),

  boostSchedule: z.object({
    serverId: z.string({ error: "Server ID is required" }).trim().min(1),
    boostType: z.enum(["performance", "cpu", "memory", "storage", "extreme"], { error: "Boost type must be: performance, cpu, memory, storage, or extreme" }),
    duration: z.enum(["1h", "3h", "6h", "12h", "24h"], { error: "Duration must be: 1h, 3h, 6h, 12h, or 24h" }),
    startTime: z
      .number({ error: "Start time is required" })
      .int("Start time must be a timestamp")
      .min(1, "Start time must be a valid timestamp"),
    tosAccepted: z.boolean().optional(),
  }),

  boostCancelScheduled: z.object({
    scheduledBoostId: z
      .string({ error: "Scheduled boost ID is required" })
      .trim()
      .min(1),
  }),

  // Authentication
  authRegister: z.object({
    username: z
      .string({ error: "Username is required" })
      .trim()
      .min(3, "Username must be at least 3 characters")
      .max(32, "Username cannot exceed 32 characters")
      .regex(/^[a-zA-Z0-9_]+$/, "Username can only contain letters, numbers, and underscores"),
    email: z
      .string({ error: "Email is required" })
      .trim()
      .toLowerCase()
      .email("Invalid email format")
      .max(255, "Email cannot exceed 255 characters"),
    password: z
      .string({ error: "Password is required" })
      .min(12, "Password must be at least 12 characters")
      .max(128, "Password cannot exceed 128 characters")
      .regex(/[A-Z]/, "Password must contain at least one uppercase letter")
      .regex(/[a-z]/, "Password must contain at least one lowercase letter")
      .regex(/[0-9]/, "Password must contain at least one number")
      .regex(/[^A-Za-z0-9]/, "Password must contain at least one special character"),
    firstName: z.string().trim().max(50).optional(),
    lastName: z.string().trim().max(50).optional(),
  }),

  authLogin: z.object({
    email: z
      .string({ error: "Email is required" })
      .trim()
      .toLowerCase()
      .email("Invalid email format"),
    password: z
      .string({ error: "Password is required" })
      .min(1, "Password is required"),
    remember: z.boolean().optional(),
  }),

  authResetRequest: z.object({
    email: z
      .string({ error: "Email is required" })
      .trim()
      .toLowerCase()
      .email("Invalid email format"),
  }),

  authResetPassword: z.object({
    token: z.string({ error: "Token is required" }).trim().min(1),
    password: z
      .string({ error: "Password is required" })
      .min(12, "Password must be at least 12 characters")
      .max(128, "Password cannot exceed 128 characters")
      .regex(/[A-Z]/, "Password must contain at least one uppercase letter")
      .regex(/[a-z]/, "Password must contain at least one lowercase letter")
      .regex(/[0-9]/, "Password must contain at least one number")
      .regex(/[^A-Za-z0-9]/, "Password must contain at least one special character"),
  }),

  authVerifyEmail: z.object({
    token: z.string({ error: "Token is required" }).trim().min(1),
    password: z
      .string({ error: "Password is required" })
      .min(1, "Password is required"),
  }),

  authMagicLink: z.object({
    email: z
      .string({ error: "Email is required" })
      .trim()
      .toLowerCase()
      .email("Invalid email format"),
  }),

  // 2FA
  twoFactorSetup: z.object({
    method: z.enum(["totp", "sms", "email"], { error: "Method must be: totp, sms, or email" }),
  }),

  twoFactorDisable: z.object({
    currentPassword: z
      .string({ error: "Current password is required" })
      .min(1, "Current password is required"),
    totpCode: z
      .string()
      .length(6, "Code must be exactly 6 digits")
      .regex(/^\d+$/, "Code must contain only digits")
      .optional(),
    backupCode: z
      .string()
      .trim()
      .min(1, "Backup code cannot be empty")
      .max(20, "Backup code cannot exceed 20 characters")
      .optional(),
  }),

  stepUpBody: z.object({
    currentPassword: z.string().min(1).optional(),
    totpCode: z
      .string()
      .length(6, "Code must be exactly 6 digits")
      .regex(/^\d+$/, "Code must contain only digits")
      .optional(),
    twoFactorCode: z
      .string()
      .length(6, "Code must be exactly 6 digits")
      .regex(/^\d+$/, "Code must contain only digits")
      .optional(),
  }),

  desktopAuthConsent: consentNonceBody,

  pwaAuthConsent: consentNonceBody,

  magicLoginConsent: consentNonceBody,

  // Password change (with current password) — satisfies Skyport Password::default()
  passwordChange: z.object({
    currentPassword: z.string({ error: "Current password is required" }).min(1),
    newPassword: z
      .string({ error: "New password is required" })
      .min(12, "Password must be at least 12 characters")
      .max(128, "Password cannot exceed 128 characters")
      .regex(/[A-Z]/, "Password must contain at least one uppercase letter")
      .regex(/[a-z]/, "Password must contain at least one lowercase letter")
      .regex(/[0-9]/, "Password must contain at least one number")
      .regex(/[^A-Za-z0-9]/, "Password must contain at least one special character"),
  }),

  // Direct password change (no current password required - uses session)
  passwordChangeDirect: z
    .object({
      password: z
        .string({ error: "Password is required" })
        .min(12, "Password must be at least 12 characters")
        .max(128, "Password cannot exceed 128 characters")
        .regex(/[A-Z]/, "Password must contain at least one uppercase letter")
        .regex(/[a-z]/, "Password must contain at least one lowercase letter")
        .regex(/[0-9]/, "Password must contain at least one number")
        .regex(/[^A-Za-z0-9]/, "Password must contain at least one special character"),
      confirmPassword: z
        .string({ error: "Password confirmation is required" })
        .min(1, "Password confirmation is required"),
    })
    .refine((data) => data.password === data.confirmPassword, {
      message: "Passwords do not match",
      path: ["confirmPassword"],
    }),

  // Server management
  serverRename: z.object({
    name: z
      .string({ error: "Server name is required" })
      .trim()
      .min(1, "Server name cannot be empty")
      .max(100, "Server name cannot exceed 100 characters"),
  }),

  serverPower: z.object({
    signal: z.enum(["start", "stop", "restart", "kill"], { error: "Signal must be: start, stop, restart, or kill" }),
  }),

  serverCommand: z.object({
    command: z
      .string({ error: "Command is required" })
      .trim()
      .min(1, "Command cannot be empty")
      .max(1000, "Command cannot exceed 1000 characters"),
  }),

  // File management
  fileDelete: z.object({
    root: z.string().trim().optional(),
    files: z
      .array(z.string().trim().min(1))
      .min(1, "At least one file path is required"),
  }),

  fileCompress: z.object({
    root: z.string().trim().optional(),
    files: z
      .array(z.string().trim().min(1))
      .min(1, "At least one file path is required"),
    name: z
      .string()
      .trim()
      .max(255)
      .regex(/^[^/\\]+$/, "Archive name cannot contain / or \\")
      .refine((v) => v !== "." && v !== "..", "Invalid archive name")
      .optional(),
  }),

  fileDecompress: z.object({
    root: z.string().trim().optional(),
    file: z.string({ error: "File path is required" }).trim().min(1),
  }),

  fileWrite: z.object({
    file: z.string({ error: "File path is required" }).trim().min(1),
    content: z.string({ error: "Content is required" }),
  }),

  fileCreateFile: z.object({
    root: z.string().trim().optional(),
    path: z.string().trim().optional(),
    name: z
      .string({ error: "File name is required" })
      .trim()
      .min(1, "File name cannot be empty")
      .max(255, "File name cannot exceed 255 characters")
      .regex(/^[^/\\]+$/, "File name cannot contain / or \\")
      .refine((v) => v !== "." && v !== "..", "File name cannot be . or .."),
  }),

  fileCreateFolder: z.object({
    root: z.string().trim().optional(),
    path: z.string().trim().optional(),
    name: z
      .string({ error: "Folder name is required" })
      .trim()
      .min(1, "Folder name cannot be empty")
      .max(255, "Folder name cannot exceed 255 characters")
      .regex(/^[^/\\]+$/, "Folder name cannot contain / or \\")
      .refine((v) => v !== "." && v !== "..", "Folder name cannot be . or .."),
  }),

  fileMove: z.object({
    paths: z
      .array(z.string().trim().min(1))
      .min(1, "At least one file path is required"),
    destination: z.string({ error: "Destination path is required" }).trim(),
  }),

  filePermissions: z.object({
    paths: z
      .array(z.string().trim().min(1))
      .min(1, "At least one file path is required"),
    permissions: z
      .string({ error: "Permissions are required" })
      .trim()
      .regex(
        /^[0-7]{3,4}$/,
        "Permissions must be a valid 3- or 4-digit octal mode (e.g. 644, 755)",
      ),
  }),

  // Subuser management
  subuserCreate: z.object({
    email: z
      .string({ error: "Email is required" })
      .trim()
      .toLowerCase()
      .email("Invalid email format"),
    permissions: z
      .array(z.string().trim().min(1))
      .min(1, "At least one permission is required")
      .optional(),
  }),

  subuserUpdate: z.object({
    permissions: z
      .array(z.string().trim().min(1))
      .min(1, "At least one permission is required"),
  }),

  // Admin user management
  adminCreateUser: z
    .object({
      username: z
        .string({ error: "Username is required" })
        .trim()
        .min(3, "Username must be at least 3 characters")
        .max(32, "Username cannot exceed 32 characters")
        .optional(),
      name: z.string().trim().min(1).max(100).optional(),
      email: z
        .string({ error: "Email is required" })
        .trim()
        .toLowerCase()
        .email("Invalid email format"),
      first_name: z.string().trim().max(50).optional(),
      last_name: z.string().trim().max(50).optional(),
      is_admin: z.boolean().optional(),
      password: z
        .string()
        .min(12, "Password must be at least 12 characters")
        .max(128, "Password cannot exceed 128 characters")
        .regex(/[A-Z]/, "Password must contain at least one uppercase letter")
        .regex(/[a-z]/, "Password must contain at least one lowercase letter")
        .regex(/[0-9]/, "Password must contain at least one number")
        .regex(/[^A-Za-z0-9]/, "Password must contain at least one special character")
        .optional(),
    })
    .refine((data) => Boolean(data.username || data.name || data.first_name), {
      message: "Username or name is required",
    }),

  adminUpdateUser: z.object({
    email: z.string().trim().toLowerCase().email("Invalid email format").optional(),
    username: z.string().trim().min(3).max(32).optional(),
    name: z.string().trim().min(1).max(100).optional(),
    first_name: z.string().trim().max(50).optional(),
    last_name: z.string().trim().max(50).optional(),
    is_admin: z.boolean().optional(),
    password: z
      .string()
      .min(12, "Password must be at least 12 characters")
      .max(128, "Password cannot exceed 128 characters")
      .regex(/[A-Z]/, "Password must contain at least one uppercase letter")
      .regex(/[a-z]/, "Password must contain at least one lowercase letter")
      .regex(/[0-9]/, "Password must contain at least one number")
      .regex(/[^A-Za-z0-9]/, "Password must contain at least one special character")
      .optional(),
  }),

  adminBanUser: z.object({
    reason: z
      .string({ error: "Ban reason is required" })
      .min(3, "Ban reason must be at least 3 characters")
      .max(2000, "Ban reason cannot exceed 2000 characters")
      .trim(),
  }),

  adminAltConflictInspectQuery: z.object({
    query: z
      .string({ error: "Query is required" })
      .trim()
      .min(1, "Query is required")
      .max(191, "Query is too long"),
    altQuery: z
      .string()
      .trim()
      .min(1, "Alt query cannot be empty")
      .max(191, "Alt query is too long")
      .optional(),
  }),

  adminResolveAltConflict: z.object({
    keepIdentifier: z
      .string({ error: "Account to keep is required" })
      .trim()
      .min(1, "Account to keep is required")
      .max(191, "Account identifier is too long"),
    banIdentifier: z
      .string({ error: "Alt account to ban is required" })
      .trim()
      .min(1, "Alt account to ban is required")
      .max(191, "Account identifier is too long"),
    banReason: z
      .string()
      .trim()
      .min(3, "Ban reason must be at least 3 characters")
      .max(2000, "Ban reason cannot exceed 2000 characters")
      .optional(),
    clearIpHistory: z.boolean().optional().default(true),
    allowlistIp: z.boolean().optional().default(false),
    ipAddress: z
      .string()
      .trim()
      .max(64, "IP address is too long")
      .optional(),
  }),

  adminAltConflictInspectResponse: z.object({
    primaryUser: z.lazy(() => altUserSummarySchema).nullable(),
    candidates: z.array(z.lazy(() => altUserSummarySchema)),
    sharedIps: z.array(z.string()),
    searchedIp: z.string().nullable(),
  }),

  adminResolveAltConflictResponse: z.object({
    success: z.boolean(),
    keptUser: z.object({
      id: z.string(),
      username: z.string(),
      email: z.string(),
      discordId: z.string().nullable(),
      skyportId: z.number().nullable(),
      isBanned: z.boolean(),
      reason: z.string().nullable(),
      bannedAt: z.string().nullable(),
      bannedByUserId: z.string().nullable(),
      bannedByUsername: z.string().nullable(),
    }),
    bannedUser: z.object({
      id: z.string(),
      username: z.string(),
      email: z.string(),
      discordId: z.string().nullable(),
      skyportId: z.number().nullable(),
      isBanned: z.boolean(),
      reason: z.string().nullable(),
      bannedAt: z.string().nullable(),
      bannedByUserId: z.string().nullable(),
      bannedByUsername: z.string().nullable(),
    }),
    clearedIpCount: z.number(),
    transferredIps: z.array(z.string()),
    allowlistedIp: z.string().nullable(),
  }),

  // Node management
  nodeCreate: z.object({
    name: z.string({ error: "Node name is required" }).min(1).max(100).trim(),
    fqdn: radarFqdnField,
    port: z.coerce.number({ error: "Port is required" }).int().min(1).max(65535),
    webhookUrl: z.string().max(500).trim().optional(),
  }),

  nodeUpdate: z.object({
    name: z.string().min(1).max(100).trim().optional(),
    fqdn: radarFqdnField.optional(),
    port: z.coerce.number().int().min(1).max(65535).optional(),
    webhookUrl: z.string().max(500).trim().optional(),
  }),

  // 2FA verification
  twoFactorVerify: z.object({
    code: z
      .string({ error: "Code is required" })
      .length(6, "Code must be exactly 6 digits")
      .regex(/^\d+$/, "Code must contain only digits"),
    secret: z
      .string({ error: "Secret is required" })
      .min(1, "Secret cannot be empty"),
  }),

  // Bundle purchase
  bundlePurchase: z.object({
    bundle_id: z.enum(["starter", "network", "enterprise"], { error: "Bundle must be: starter, network, or enterprise" }),
  }),

  // Subscription bundle purchase (Auto Renew / Upgraded Pack / God Pack)
  bundlePurchaseSub: z.object({
    type: z.enum(["auto_renew", "upgraded_pack", "god_pack"], { error: "Bundle type must be: auto_renew, upgraded_pack, or god_pack" }),
  }),

  // Coin package purchase
  purchaseCoins: z.object({
    package_id: z
      .number({ error: "Package ID must be a number" })
      .int("Package ID must be a whole number"),
    discount_code: discountCodeField.optional(),
  }),

  // Ticket status update
  ticketStatus: z.object({
    status: z.enum(["open", "closed"], { error: "Status must be: open or closed" }),
  }),

  // Ticket priority update
  ticketPriority: z.object({
    priority: z.enum(["low", "medium", "high", "urgent"], { error: "Priority must be: low, medium, high, or urgent" }),
  }),

  // Staking
  stakingCreate: z.object({
    planId: z
      .string({ error: "Plan ID is required" })
      .trim()
      .min(1, "Plan ID cannot be empty"),
    amount: z
      .number({ error: (iss) => (iss.input === undefined ? "Amount is required" : "Amount must be a number") })
      .int("Amount must be a whole number of coins")
      .positive("Amount must be positive")
      .min(1, "Amount must be at least 1"),
    tosAccepted: z.boolean().optional(),
  }),

  stakeIdParam: z.object({
    stakeId: z.string({ error: "Stake ID is required" }).trim().min(1),
  }),

  stakingCalcQuery: z
    .object({
      planId: z.string().trim().min(1).optional(),
      amount: z.coerce.number().int().min(1).optional(),
    })
    .passthrough(),

  boostHistoryQuery: z
    .object({
      limit: z.coerce.number().int().min(1).max(200).optional(),
    })
    .passthrough(),

  serverSuspend: z
    .object({
      reason: z.string().trim().max(500).optional(),
    })
    .optional()
    .default({}),

  serverTransfer: z.object({
    target_node_id: z.coerce
      .number({ error: "Target node ID is required" })
      .int("Target node ID must be an integer")
      .positive("Target node ID must be positive"),
    target_allocation_id: z.coerce
      .number({ error: "Target allocation ID is required" })
      .int("Target allocation ID must be an integer")
      .positive("Target allocation ID must be positive"),
  }),

  userServerTransfer: z.object({
    target_node_id: z.coerce
      .number({ error: "Target node ID is required" })
      .int("Target node ID must be an integer")
      .positive("Target node ID must be positive"),
  }),

  afkConfigUpdate: z.object({
    enabled: z.boolean().optional(),
    dailyCap: z.coerce.number().int().min(0).max(10000).optional(),
  }),

  stakingConfigUpdate: z.object({
    enabled: z.boolean({ error: "Enabled flag is required" }),
  }),

  ticketsConfigUpdate: z.object({
    enabled: z.boolean({ error: "Enabled flag is required" }),
  }),

  ticketsConfigResponse: z.object({
    enabled: z.boolean(),
    openTicketsCount: z.number().int().min(0),
    closedTicketsCount: z.number().int().min(0),
    totalTicketsCount: z.number().int().min(0),
  }),

  ticketsConfigUpdateResponse: z.object({
    success: z.boolean(),
    enabled: z.boolean(),
    config: z.object({
      enabled: z.boolean(),
    }),
  }),

  // Passkey registration
  passkeyRegistration: z.object({
    name: z
      .string({ error: "Passkey name is required" })
      .min(1, "Name cannot be empty")
      .max(100, "Name cannot exceed 100 characters")
      .trim(),
    currentPassword: z.string().min(1).optional(),
    totpCode: z
      .string()
      .length(6, "Code must be exactly 6 digits")
      .regex(/^\d+$/, "Code must contain only digits")
      .optional(),
    twoFactorCode: z
      .string()
      .length(6, "Code must be exactly 6 digits")
      .regex(/^\d+$/, "Code must contain only digits")
      .optional(),
  }),

  // Server startup configuration
  serverStartup: z.object({
    environment: z.record(z.string(), z.string()).optional(),
    skip_scripts: z.boolean().optional(),
  }),

  // Server variables
  serverVariable: z.object({
    key: z
      .string({ error: "Variable key is required" })
      .min(1, "Key cannot be empty")
      .trim(),
    value: z.string({ error: "Variable value is required" }).trim(),
  }),

  // File rename
  fileRename: z.object({
    root: z.string().trim().optional(),
    files: z
      .array(
        z.object({
          from: z.string().min(1, "Source path required").trim(),
          to: z.string().min(1, "Destination path required").trim(),
        }),
      )
      .min(1, "At least one file to rename is required"),
  }),

  // Daily rewards protection
  dailyProtection: z.object({
    level: z.enum(["bronze", "silver", "gold"], { error: "Level must be: bronze, silver, or gold" }),
  }),

  dailyLeaderboardQuery: z
    .object({
      limit: z.coerce.number().int().min(1).max(100).optional(),
    })
    .passthrough(),

  // Auth 2FA verify (for login flow)
  auth2FAVerify: z.object({
    token: z
      .string({ error: "Token is required" })
      .length(6, "Token must be exactly 6 digits")
      .regex(/^\d+$/, "Token must contain only digits"),
  }),

  // Server allocations
  allocationCreate: z.object({
    ip: z.union([z.string().ipv4(), z.string().ipv6()], { error: "Invalid IP address" }),
    port: z.number({ error: "Port is required" }).int().min(1).max(65535),
  }),

  // Files copy (supports Skyport-native { paths, destination } and legacy { location })
  filesCopy: z
    .object({
      location: z.string().trim().min(1).optional(),
      paths: z
        .array(
          z
            .string()
            .trim()
            .refine((val) => {
              const cleaned = val.replace(/^\/+|\/+$/g, "");
              return cleaned.length > 0 && cleaned !== ".";
            }, "Copy source path cannot be empty or root"),
        )
        .min(1)
        .optional(),
      destination: z.string().trim().optional(),
    })
    .refine(
      (data) =>
        Boolean(
          data.location ||
            (data.paths && data.paths.length > 0 && data.destination !== undefined),
        ),
      {
        message: "Either location or paths with destination is required",
      },
    ),

  // Server backup creation (Skyport accepts optional custom name)
  backupCreate: z
    .object({
      name: z.string().max(255).trim().optional(),
    })
    .optional()
    .default({}),

  // Server Docker image update (validated against Cargo docker_images in Skyport)
  dockerImageUpdate: z.object({
    docker_image: z
      .string({ error: "Docker image is required" })
      .trim()
      .min(1)
      .max(255),
  }),

  // Server startup command override update (forwarded to Skyport Application API; null/empty resets to Cargo default)
  startupCommandUpdate: z.object({
    startup_command: z
      .string({ error: "Startup command must be a string" })
      .max(1000, "Startup command cannot exceed 1000 characters")
      .trim()
      .nullable(),
  }),

  // Server database creation (Skyport native)
  databaseCreate: z.object({
    database: z
      .string({ error: "Database name is required" })
      .min(1, "Database name cannot be empty")
      .max(64, "Database name cannot exceed 64 characters")
      .regex(/^[a-zA-Z0-9_]+$/, "Database name may only contain letters, numbers, and underscores")
      .trim(),
    remote: z.string().max(255).trim().optional(),
    database_host_id: z.coerce
      .number({ error: "Database host ID must be a number" })
      .int()
      .positive(),
  }),

  databaseIdParam: z.object({
    id: z
      .string()
      .regex(
        /^(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|\d+)$/,
        "Invalid server ID format",
      ),
    databaseId: z.coerce.number().int().positive("Database ID must be a positive integer"),
  }),

  // Server firewall rules (Skyport native)
  firewallRuleCreate: z.object({
    direction: z.enum(["inbound", "outbound"]),
    action: z.enum(["allow", "deny"]),
    protocol: z.enum(["tcp", "udp", "icmp"]),
    source: z.string({ error: "Source CIDR or IP is required" }).min(1).max(255).trim(),
    port_start: z.coerce.number().int().min(1).max(65535).nullable().optional(),
    port_end: z.coerce.number().int().min(1).max(65535).nullable().optional(),
    notes: z.string().max(255).trim().nullable().optional(),
  }),

  firewallRuleIdParam: z.object({
    id: z
      .string()
      .regex(
        /^(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|\d+)$/,
        "Invalid server ID format",
      ),
    ruleId: z.coerce.number().int().positive("Rule ID must be a positive integer"),
  }),

  allocationIdParam: z.object({
    id: z
      .string()
      .regex(
        /^(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|\d+)$/,
        "Invalid server ID format",
      ),
    allocationId: z.coerce.number().int().positive("Allocation ID must be a positive integer"),
  }),

  subuserIdParam: z.object({
    id: z
      .string()
      .regex(
        /^(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|\d+)$/,
        "Invalid server ID format",
      ),
    userId: z
      .string({ error: "User ID is required" })
      .trim()
      .regex(/^\d+$/, "Subuser ID must be a positive integer"),
  }),

  // Plugin install
  pluginInstall: z.object({
    pluginId: z.string({ error: "Plugin ID is required" }).min(1).trim(),
    platform: z
      .enum(["spigot", "modrinth", "hangar"], { error: "Platform must be: spigot, modrinth, or hangar" })
      .optional(),
  }),

  // Plugin untrack
  pluginUntrack: z.object({
    pluginId: z.string({ error: "Plugin ID is required" }).min(1).trim(),
    platform: z.string({ error: "Platform is required" }).min(1).trim(),
  }),

  // 2FA login verification (accepts TOTP or backup codes)
  auth2FALoginVerify: z.object({
    code: z
      .string({ error: "Verification code is required" })
      .min(1, "Code cannot be empty")
      .max(20, "Code cannot exceed 20 characters")
      .trim(),
  }),

  // Passkey registration (WebAuthn response)
  passkeyRegister: z.object({
    id: z.string().min(1),
    rawId: z.string().min(1),
    response: z.object({
      clientDataJSON: z.string().min(1),
      attestationObject: z.string().min(1),
      transports: z.array(z.string()).optional(),
    }),
    type: z.literal("public-key"),
    clientExtensionResults: z.object({}).optional(),
  }),

  // Generic ID parameter
  fileParam: z.object({ file: z.string().min(1).trim() }),
  idParam: z.object({
    id: z.coerce.number().int().positive("ID must be a positive integer"),
  }),

  // Generic string ID parameter
  stringIdParam: z.object({
    id: z.string({ error: "ID is required" }).min(1).trim(),
  }),

  sessionIdParam: z.object({
    sid: z.string({ error: "Session ID is required" }).min(1).trim(),
  }),

  // Allocation alias update
  allocationAlias: z.object({
    alias: z.string().max(255).trim().optional().default(""),
  }),

  // Subdomain creation
  subdomainCreate: z.object({
    subdomain: z
      .string({ error: "Subdomain name is required" })
      .min(1, "Subdomain name is required")
      .max(63, "Subdomain cannot exceed 63 characters")
      .regex(
        /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/,
        "Invalid subdomain format. Must be 1-63 characters, lowercase alphanumeric, cannot start or end with hyphen",
      )
      .trim(),
    domainName: z.string().min(1).trim().optional(),
  }),

  // Subdomain deletion params
  subdomainIdParam: z.object({
    id: z
      .string()
      .regex(
        /^(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|\d+)$/,
        "Invalid server ID format",
      ),
    subdomainId: z.coerce.number().int().positive(),
  }),

  // Role creation
  roleCreate: z.object({
    name: z.string({ error: "Role name is required" }).min(1).max(100).trim(),
    description: z.string().max(255).trim().optional().nullable(),
    color: z.string().max(30).optional(),
    priority: z.coerce.number().int().optional(),
    permissions: z.array(z.string()).optional(),
  }),

  // Role update
  roleUpdate: z.object({
    name: z.string().min(1).max(100).trim().optional(),
    description: z.string().max(255).trim().optional().nullable(),
    color: z.string().max(30).optional(),
    priority: z.coerce.number().int().optional(),
    permissions: z.array(z.string()).optional(),
  }),

  // Assign roles to user
  userRolesUpdate: z.object({
    roleIds: z.array(z.coerce.number().int(), { error: "roleIds array is required" }),
  }),

  // API v5 - User Info
  apiV5UserInfo: z.object({
    target: z.union([z.string().min(1), z.number()]),
  }),

  // API v5 - User Coins
  apiV5UserCoins: z.object({
    target: z.union([z.string().min(1), z.number()]),
    action: z.enum(["add", "set", "remove"]),
    amount: z.coerce.number().int().min(0, "Amount must be a non-negative integer"),
    reason: z.string().optional(),
    moderator: z.string().optional(),
  }),

  // API v5 - User Resources
  apiV5UserResources: z.object({
    target: z.union([z.string().min(1), z.number()]),
    action: z.enum(["add", "set", "remove"]),
    reason: z.string().optional(),
    cpu: z.coerce.number().int().optional().nullable(),
    ram: z.coerce.number().int().optional().nullable(),
    disk: z.coerce.number().int().optional().nullable(),
    servers: z.coerce.number().int().optional().nullable(),
    moderator: z.string().optional(),
  }),

  // API v5 - User Ban
  apiV5UserBan: z.object({
    target: z.union([z.string().min(1), z.number()]),
    reason: z.string({ error: "Reason is required" }).min(1).trim(),
    moderator: z.string().optional(),
    moderatorId: z.coerce.number().optional(),
  }),

  // API v5 - User Unban
  apiV5UserUnban: z.object({
    target: z.union([z.string().min(1), z.number()]),
    reason: z.string().optional(),
    moderator: z.string().optional(),
  }),

  // API v5 - Server List
  apiV5ServerList: z.object({
    target: z.union([z.string().min(1), z.number()]).optional(),
  }),

  // API v5 - Server Info
  apiV5ServerInfo: z.object({
    serverId: z.string({ error: "serverId is required" }).min(1).trim(),
  }),

  // API v5 - Server Control
  apiV5ServerControl: z.object({
    serverId: z.string({ error: "serverId is required" }).min(1).trim(),
    action: z.enum(["start", "stop", "restart", "kill"]),
    reason: z.string().optional(),
    moderator: z.string().optional(),
  }),

  // Bundle checkout session creation
  bundleCheckout: z.object({
    type: z.enum(["auto_renew", "upgraded_pack", "god_pack"], { error: "Invalid bundle type" }),
    discount_code: discountCodeField.optional(),
  }),

  // --- Discounts & promotions ---
  discountQuote: z.object({
    code: discountCodeField,
  }),

  discountCreate: z
    .object({
      name: z.string().trim().min(1, "Name is required").max(80),
      description: z.string().trim().max(280).optional().nullable(),
      code: discountCodeField.optional().nullable(),
      type: z.enum(["percent", "fixed"]).default("percent"),
      value: z.number().positive("Value must be greater than 0"),
      targets: z
        .array(z.enum(["auto_renew", "upgraded_pack", "god_pack", "coins"]))
        .min(1, "Select at least one product"),
      maxUses: z.number().int().positive().optional().nullable(),
      newUsersOnly: z.boolean().default(false),
      showPublicly: z.boolean().default(true),
      stripeCheckout: z.boolean().default(false),
      startsAt: isoDateField.optional().nullable(),
      expiresAt: isoDateField.optional().nullable(),
    })
    .refine((d) => d.type !== "percent" || d.value <= 100, {
      message: "A percentage discount cannot exceed 100",
      path: ["value"],
    })
    .refine(
      (d) =>
        !d.stripeCheckout ||
        (Boolean(d.code) && !d.newUsersOnly && d.targets.some((t) => t !== "coins")),
      {
        message:
          "Only promo codes for subscription packs that are open to all customers can be used on the Stripe payment page",
        path: ["stripeCheckout"],
      },
    ),

  discountUpdate: z.object({
    name: z.string().trim().min(1).max(80).optional(),
    description: z.string().trim().max(280).optional().nullable(),
    maxUses: z.number().int().positive().optional().nullable(),
    newUsersOnly: z.boolean().optional(),
    showPublicly: z.boolean().optional(),
    stripeCheckout: z.boolean().optional(),
    isActive: z.boolean().optional(),
    expiresAt: isoDateField.optional().nullable(),
  }),

  discountIdParam: z.object({
    id: z.string().min(1).max(64),
  }),

  // --- Advent calendar ---
  adventOpen: z.object({
    day: z.number().int().min(1).max(ADVENT_DAYS),
  }),

  adventConfigUpdate: z
    .object({
      webhookUrl: adventWebhookField,
      rewards: z
        .array(
          z
            .object({
              id: z
                .string()
                .regex(
                  /^[a-z0-9_-]{1,40}$/i,
                  "Reward ids may only contain letters, numbers, - and _",
                ),
              label: z.string().trim().min(1, "Label is required").max(120),
              type: z.enum(ADVENT_REWARD_TYPES),
              amount: z.number().int().min(0).max(1000000),
              weight: z.number().int().min(0).max(1000000),
              coinValue: z.number().int().min(0).max(100000000).default(0),
            })
            .refine((r) => r.type === "nothing" || r.amount > 0, {
              message: "Amount must be greater than 0",
              path: ["amount"],
            })
            .refine(
              (r) => !(ADVENT_PACK_TYPES as readonly string[]).includes(r.type) || r.amount <= 365,
              {
                message: "Pack rewards last at most 365 days",
                path: ["amount"],
              },
            ),
        )
        .min(1, "Add at least one reward")
        .max(50),
    })
    .refine((d) => d.rewards.some((r) => r.weight > 0), {
      message: "At least one reward needs a weight above 0",
      path: ["rewards"],
    })
    .refine((d) => new Set(d.rewards.map((r) => r.id)).size === d.rewards.length, {
      message: "Reward ids must be unique",
      path: ["rewards"],
    }),

  adventWebhookTest: z
    .object({
      webhookUrl: adventWebhookField.optional(),
    })
    .optional(),

  adminInvoicesQuery: z.object({
    page: z.coerce.number().int().min(1).default(1),
    perPage: z.coerce.number().int().min(1).max(100).default(20),
    search: z.string().trim().max(120).optional(),
  }),

  apiV5DiscountList: z
    .object({
      status: z.enum(["all", "active"]).default("all"),
    })
    .optional(),

  // Referral generation
  referralGenerate: z.object({
    code: z
      .string({ error: "Referral code is required" })
      .min(1)
      .max(15)
      .regex(/^[^\s]+$/, "Referral code cannot contain spaces")
      .trim(),
  }),

  // Referral claim
  referralClaim: z.object({
    code: z.string({ error: "Referral code is required" }).min(1).max(50).trim(),
  }),

  // Updater configuration
  updaterConfig: z.object({
    enabled: z.boolean().optional(),
    mode: z.enum(["notify_only", "auto_apply"]).optional(),
    channel: z.enum(["auto", "release", "git"]).optional(),
    branch: z
      .string()
      .trim()
      .min(1, "Branch name cannot be empty")
      .max(128, "Branch name cannot exceed 128 characters")
      .refine(
        (v) =>
          /^[a-zA-Z0-9._\-/]+$/.test(v) &&
          !v.startsWith("-") &&
          !v.startsWith("/") &&
          !v.endsWith("/") &&
          !v.includes("..") &&
          !v.includes("//") &&
          !v.endsWith(".lock"),
        {
          message:
            "Invalid branch name. Only alphanumeric characters, dots, hyphens, underscores, and slashes are allowed",
        },
      )
      .optional(),
    checkInterval: z.coerce
      .number()
      .int()
      .min(5, "Check interval must be at least 5 minutes")
      .max(10080, "Check interval cannot exceed 7 days")
      .optional(),
    maxBackups: z.coerce
      .number()
      .int()
      .min(1, "Max backups must be at least 1")
      .max(50, "Max backups cannot exceed 50")
      .optional(),
    webhookSecret: z.string().max(256).optional(),
    requireDigest: z.boolean().optional(),
    requireSignedTag: z.boolean().optional(),
  }),

  updaterBackupIdParam: z.object({
    id: z
      .string({ error: "Backup ID is required" })
      .regex(
        /^backup_\d{10,16}(?:_[a-zA-Z0-9._-]{1,32})?$/,
        "Invalid backup ID format",
      ),
  }),

  // UI themes: ids are restricted to the code-defined registry (handlers/themes.ts)
  userThemeUpdate: z
    .object({
      theme: z.enum(THEME_IDS).nullable(),
    })
    .strict(),

  adminThemeSettingsUpdate: z
    .object({
      defaultTheme: z.enum(THEME_IDS).optional(),
      allowUserThemes: z.boolean().optional(),
    })
    .strict()
    .refine((value) => value.defaultTheme !== undefined || value.allowUserThemes !== undefined, {
      message: "At least one theme setting must be provided",
    }),

  // Web push: a browser push service endpoint (always https, bounded for the unique index)
  pushEndpointBody: z
    .object({
      endpoint: pushEndpointField,
    })
    .strict(),

  pushEndpointQuery: z.object({
    endpoint: pushEndpointField,
  }),

  pushSubscriptionCreate: z
    .object({
      endpoint: pushEndpointField,
      keys: z
        .object({
          p256dh: z.string().min(1).max(256).regex(/^[A-Za-z0-9_-]+=*$/),
          auth: z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+=*$/),
        })
        .strict(),
      preferences: z.object(pushPreferenceFields).strict().optional(),
    })
    .strict(),

  pushSubscriptionUpdate: z
    .object({
      endpoint: pushEndpointField,
      ...pushPreferenceFields,
    })
    .strict()
    .refine(
      (value) =>
        value.notifyInbox !== undefined || value.notifyServers !== undefined || value.notifyBroadcasts !== undefined,
      { message: "At least one preference must be provided" },
    ),

  // Empty payload schema for trigger routes
  emptyPayload: z.object({}).passthrough().optional(),

  // Raw TOML configuration payload
  rawConfigText: z
    .string({ error: "Config text is required" })
    .min(1, "Config text cannot be empty"),

  // Query for file path
  filePathQuery: z
    .object({
      file: z.string().optional(),
      path: z.string().optional(),
    })
    .passthrough(),

  // Query for directory listing
  directoryQuery: z
    .object({
      directory: z.string().optional(),
    })
    .passthrough(),

  // User allowlist deletion params
  userAllowlistParam: z.object({
    id: z.union([z.string(), z.number()]),
    entryId: z.union([z.string(), z.number()]),
  }),

  // User add coins params
  userAddCoinsParam: z.object({
    id: z.union([z.string().min(1), z.number()]),
    coins: z.coerce
      .number({ error: "Coins must be a number" })
      .int("Coins must be a whole number")
      .min(0, "Coins cannot be negative")
      .max(999999999999999, "Coins amount too high"),
  }),

  // Platform param
  platformParam: z.object({
    platform: z.string().min(1).trim(),
  }),

  // Plugin ID param
  pluginIdParam: z.object({
    pluginId: z.string().min(1).trim(),
  }),

  // Backup download params
  backupDownloadParam: z.object({
    id: z.string().min(1),
    backupId: z.string().min(1),
  }),

  // Plugin search query
  pluginSearchQuery: z
    .object({
      query: z.string().optional(),
      category: z.string().optional(),
      platform: z.string().optional(),
      page: z.coerce.number().optional(),
    })
    .passthrough(),

  // Magic token query
  magicTokenQuery: z
    .object({
      token: z.string().optional(),
    })
    .passthrough(),

  // Discord OAuth2 login query (supports optional PKCE handoff for standalone PWAs)
  discordLoginQuery: z
    .object({
      pwa_challenge: z
        .string()
        .min(43)
        .max(128)
        .regex(PKCE_BASE64URL_PATTERN)
        .optional(),
      pwa_code: z
        .string()
        .regex(PAIRING_CODE_PATTERN)
        .optional(),
      pwa_handoff: z.enum(["0", "1"]).optional(),
    })
    .passthrough(),

  // Discord callback query
  discordCallbackQuery: z
    .object({
      code: z.string().optional(),
      state: z.string().optional(),
      error: z.string().optional(),
    })
    .passthrough(),

  // Checkout session query
  checkoutSessionQuery: z
    .object({
      session_id: z.string().optional(),
    })
    .passthrough(),

  // Transaction ID param
  transactionIdParam: z.object({
    transactionId: z.union([z.string(), z.number()]),
  }),

  passkeyAuthVerify: z.object({
    id: z.string().min(1),
    rawId: z.string().min(1),
    response: z.object({
      clientDataJSON: z.string().min(1),
      authenticatorData: z.string().min(1),
      signature: z.string().min(1),
      userHandle: z.string().optional(),
    }),
    type: z.literal("public-key"),
    clientExtensionResults: z.object({}).optional(),
  }),

  desktopAuthStartQuery: z.object({
    provider: z.enum(["discord", "passkey"]),
    port: z.coerce.number().int().min(1024).max(65535),
    state: z.string().min(16).max(128).regex(PKCE_BASE64URL_PATTERN),
    code_challenge: z.string().min(32).max(128).regex(PKCE_BASE64URL_PATTERN),
  }),

  desktopAuthErrorQuery: z.object({
    error: z.string().min(1).max(128).optional(),
  }),

  desktopAuthExchange: z.object({
    code: z.string().min(32).max(128).regex(PKCE_BASE64URL_PATTERN),
    codeVerifier: z.string().min(32).max(128).regex(PKCE_BASE64URL_PATTERN),
  }),

  pwaAuthExchange: z.object({
    codeVerifier: z.string().min(43).max(128).regex(PKCE_BASE64URL_PATTERN),
  }),

  pwaAuthExchangeResponse: z.object({
    status: z.literal("authenticated"),
    user: pwaAuthExchangeUserSchema,
  }),

  pwaAuthExchangePendingResponse: z.object({
    status: z.literal("pending"),
  }),

  pwaAuthExchangeExpiredResponse: z.object({
    status: z.literal("expired"),
    error: z.string(),
  }),

  // --- Monetization: Ads & LootLabs ---
  lootlabsStart: z.object({
    purpose: z.enum(LOOTLABS_PURPOSES).default("coins"),
    serverId: z
      .string()
      .trim()
      .regex(
        /^(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|\d+)$/,
        "Invalid server ID format",
      )
      .optional(),
  }),

  lootlabsTokenParam: z.object({
    token: z
      .string({ error: "Token is required" })
      .trim()
      .regex(/^[a-f0-9]{64}$/i, "Invalid LootLabs session token"),
  }),

  lootlabsCallbackQuery: z.object({
    ...lootlabsCallbackFields,
    format: z.enum(["json", "html"]).optional(),
  }),

  lootlabsCallbackBody: z.object(lootlabsCallbackFields).optional(),

  adsSlotConfigResponse: adsSlotConfigSchema,

  apiV5StateResponse: z
    .object({
      authenticated: z.boolean(),
      twoFactorPending: z.boolean(),
      twoFactorEnabled: z.boolean(),
      banned: z.boolean(),
      ban: z.unknown().nullable(),
      admin: z.boolean(),
      permissions: z.array(z.string()),
      roles: z.array(z.unknown()),
      adFree: z.boolean(),
      adFreeReason: z.enum(AD_FREE_REASONS).nullable(),
      site_name: z.string(),
      user: z.object({
        id: z.string(),
        username: z.string(),
        email: z.string(),
      }),
    })
    .catchall(z.unknown()),

  adsConfigResponse: z.object({
    enabled: z.boolean(),
    enabledOnPwa: z.boolean(),
    respectDnt: z.boolean(),
    dntActive: z.boolean(),
    labelText: z.string(),
    adFree: z.boolean(),
    adFreeReason: z.enum(AD_FREE_REASONS).nullable(),
    exemptions: z.object({
      exemptPacks: z.array(z.string()),
      exemptAutoRenew: z.boolean(),
    }),
    antiAdblock: z.object({
      enabled: z.boolean(),
      pauseAfkEarning: z.boolean(),
      blockServersIfAdblock: z.boolean(),
      blockLootlabsIfAdblock: z.boolean(),
      showUpgradeCta: z.boolean(),
      checkIntervalMs: z.number().int(),
    }),
    adsterra: z.object({
      enabled: z.boolean(),
      pauseWhenTabHidden: z.boolean(),
      frameUrl: z.string(),
      slots: adsSlotsResponseSchema,
    }),
    lootlabs: z.object({
      enabled: z.boolean(),
      rewardCoins: z.number().int(),
      dailyLimit: z.number().int(),
      cooldownMinutes: z.number().int(),
      allowServerRenewalReward: z.boolean(),
      renewalExtensionHours: z.number().int(),
    }),
  }),

  lootlabsStatusResponse: z.object({
    enabled: z.boolean(),
    rewardCoins: z.number().int(),
    dailyLimit: z.number().int(),
    completedToday: z.number().int(),
    remainingToday: z.number().int(),
    cooldownMinutes: z.number().int(),
    cooldownRemainingSeconds: z.number().int(),
    nextAvailableAt: z.string().nullable(),
    allowServerRenewalReward: z.boolean(),
    renewalExtensionHours: z.number().int(),
    blockedByAdblock: z.boolean(),
  }),

  lootlabsStartResponse: z.object({
    url: z.string(),
    expiresAt: z.string(),
    purpose: z.enum(LOOTLABS_PURPOSES),
    rewardCoins: z.number().int(),
    renewalExtensionHours: z.number().int(),
  }),

  lootlabsSessionStatusResponse: z.object({
    status: z.enum(LOOTLABS_SESSION_STATUSES),
    purpose: z.enum(LOOTLABS_PURPOSES),
    serverId: z.string().nullable(),
    rewardCoins: z.number().int(),
    renewalExtensionHours: z.number().int(),
    expiresAt: z.string(),
    completedAt: z.string().nullable(),
  }),

  lootlabsCallbackResponse: z.object({
    success: z.literal(true),
    status: z.enum(["verified", "completed"]),
    alreadyVerified: z.boolean().optional(),
    alreadyCompleted: z.boolean().optional(),
    pendingReturn: z.boolean().optional(),
    purpose: z.enum(LOOTLABS_PURPOSES),
    serverId: z.string().nullable(),
    rewardCoins: z.number().int(),
    renewalExtensionHours: z.number().int(),
  }),
};

export { z };

export default {
  validate,
  validateMultiple,
  schemas,
  z,
  isSafeRadarHost,
  isSafePushEndpoint,
  isBlockedIp,
};
