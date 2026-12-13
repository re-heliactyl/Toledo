import axios from "axios";
import geoip from "geoip-lite";
import type { Application, NextFunction, Request, Response } from "express";
import type { Prisma, PrismaClient } from "../generated/sqlite-client/index.js";
import loadConfig from "../handlers/config.ts";
import log from "../handlers/log.ts";
import { validate, schemas } from "../handlers/validate.ts";
import { adminWriteRateLimit, createAuthRateLimit } from "../handlers/rateLimit.ts";
import createAuthz, { type AuthzDb, type AuthzRequest } from "../handlers/authz.ts";
import { getClientIp, normalizeIp } from "../handlers/antiVpnAllowlist.ts";
import {
  CALENDAR_DAYS,
  CONFIG_KEY,
  DEFAULT_REWARDS,
  PACK_TYPES,
  resolveTimeZone,
  getCalendarState,
  normalizeConfig,
  withOdds,
  summarizeOdds,
  drawReward,
  describeGrant,
  buildWebhookPayload,
  type AdventConfig,
  type AdventReward,
  type DiscordWebhookPayload,
  type PackType,
  type ResourceType,
  type WebhookLocation,
  type WebhookRewardInput,
} from "../handlers/adventCalendar.ts";

const settings = loadConfig("./config.toml");

export const HeliactylModule = {
  name: "Advent Calendar",
  version: "1.0.0",
  api_level: 4,
  target_platform: "11.0.0",
  description:
    "Seasonal advent calendar (Dec 1-24) with admin-weighted rewards and a dedicated Discord webhook",
  author: {
    name: "Pandev22",
    email: "matheus@overnode.fr",
    url: "https://github.com/Pandev22",
  },
  dependencies: ["geoip-lite"],
  permissions: [],
  routes: [],
  config: {},
  hooks: [],
  tags: ["seasonal", "rewards"],
  license: "MIT",
};

const DAY_MS = 24 * 60 * 60 * 1000;
const WEBHOOK_TIMEOUT_MS = 5000;
const RECENT_WINNERS_LIMIT = 12;

const openRateLimit = createAuthRateLimit({ windowMs: 60 * 1000, limit: 10 });

interface AdventSettings {
  enabled?: boolean;
  timezone?: string;
}

interface AppWithBundleManager extends Application {
  bundleManager?: {
    assignDiscordRole?: (userId: string) => Promise<unknown>;
  };
}

class AdventCalendarError extends Error {
  code: string;
  status: number;

  constructor(message: string, code: string, status = 400) {
    super(message);
    this.name = "AdventCalendarError";
    this.code = code;
    this.status = status;
  }
}

function getAdventSettings(): AdventSettings {
  const raw = settings.advent_calendar;
  return raw && typeof raw === "object" ? (raw as AdventSettings) : {};
}

function isEnabled(): boolean {
  return getAdventSettings().enabled === true;
}

function getTimeZone(): string {
  return resolveTimeZone(getAdventSettings().timezone);
}

function lookupLocation(ip: string | null): WebhookLocation | null {
  const normalized = normalizeIp(ip);
  if (!normalized) return null;
  try {
    const geo = geoip.lookup(normalized);
    if (!geo) return null;
    return { country: geo.country || null, region: geo.region || null, city: geo.city || null };
  } catch {
    return null;
  }
}

function serializeReward(reward: WebhookRewardInput & { id: string }) {
  return {
    id: reward.id,
    label: reward.label,
    type: reward.type,
    amount: reward.amount,
    description: describeGrant(reward),
  };
}

/**
 * Extend (or create) a pack the user won. Packs paid through Stripe are left
 * untouched because renewals overwrite their expiry; a separate record
 * stacked after them is created instead.
 */
async function grantPack(
  tx: Prisma.TransactionClient,
  userId: string,
  type: PackType,
  days: number,
  now: Date,
): Promise<void> {
  const types: PackType[] =
    type === "god_pack" ? ["god_pack", "auto_renew", "upgraded_pack"] : [type];
  for (const packType of types) {
    const latest = await tx.userPack.findFirst({
      where: {
        userId,
        type: packType,
        status: "active",
        expiresAt: { gt: now },
        stripeSubscriptionId: null,
        stripeCustomerId: null,
      },
      orderBy: { expiresAt: "desc" },
    });
    const base = latest ? latest.expiresAt : now;
    const expiresAt = new Date(base.getTime() + days * DAY_MS);
    if (latest) {
      await tx.userPack.update({ where: { id: latest.id }, data: { expiresAt } });
    } else {
      await tx.userPack.create({
        data: {
          userId,
          type: packType,
          status: "active",
          startedAt: now,
          expiresAt,
          stripeSubscriptionId: null,
          stripeCustomerId: null,
        },
      });
    }
  }
}

type UserIncrementField = "coins" | "extraRam" | "extraDisk" | "extraCpu" | "extraServers";

const RESOURCE_FIELDS: Record<"coins" | ResourceType, UserIncrementField> = {
  coins: "coins",
  ram: "extraRam",
  disk: "extraDisk",
  cpu: "extraCpu",
  servers: "extraServers",
};

function isResourceRewardType(type: string): type is "coins" | ResourceType {
  return type in RESOURCE_FIELDS;
}

function isPackRewardType(type: string): type is PackType {
  return (PACK_TYPES as readonly string[]).includes(type);
}

async function applyReward(
  tx: Prisma.TransactionClient,
  userId: string,
  reward: AdventReward,
  now: Date,
): Promise<void> {
  if (isResourceRewardType(reward.type)) {
    const field = RESOURCE_FIELDS[reward.type];
    await tx.user.update({ where: { id: userId }, data: { [field]: { increment: reward.amount } } });
    return;
  }
  if (isPackRewardType(reward.type)) {
    await grantPack(tx, userId, reward.type, reward.amount, now);
  }
}

function readUserAgent(req: Request, max = 512): string | null {
  const ua = req.headers["user-agent"];
  return typeof ua === "string" ? ua.slice(0, max) : null;
}

export async function load(app: Application, db: PrismaClient): Promise<void> {
  const authz = createAuthz(db as unknown as AuthzDb);
  const appWithBundle = app as AppWithBundleManager;

  async function getConfig(): Promise<AdventConfig> {
    try {
      const row = await db.heliactyl.findUnique({ where: { key: CONFIG_KEY } });
      return normalizeConfig(row ? JSON.parse(row.value) : null);
    } catch {
      return normalizeConfig(null);
    }
  }

  async function saveConfig(config: unknown): Promise<AdventConfig> {
    const value = JSON.stringify(normalizeConfig(config));
    await db.heliactyl.upsert({
      where: { key: CONFIG_KEY },
      update: { value },
      create: { key: CONFIG_KEY, value },
    });
    return getConfig();
  }

  async function postWebhook(
    url: string,
    payload: DiscordWebhookPayload & { content?: string },
  ): Promise<boolean> {
    if (!url) return false;
    try {
      await axios.post(url, payload, { timeout: WEBHOOK_TIMEOUT_MS });
      return true;
    } catch (error) {
      const statusOrMessage = axios.isAxiosError(error)
        ? error.response?.status || error.message
        : error instanceof Error
          ? error.message
          : String(error);
      console.error("[ADVENT] Discord webhook failed:", statusOrMessage);
      return false;
    }
  }

  function requireAdvent(perm: string) {
    return async (req: Request, res: Response, next: NextFunction) => {
      const authReq = req as unknown as AuthzRequest;
      if (!authz.hasUserSession(authReq)) return res.status(401).json({ error: "Not authenticated" });
      if (!isEnabled())
        return res
          .status(404)
          .json({ error: "The advent calendar is not enabled", code: "NOT_ENABLED" });
      if (!(await authz.hasPermission(authReq, perm)))
        return res.status(403).json({ error: "Unauthorized" });
      next();
    };
  }

  function loadWebhookUser(userId: string) {
    return db.user.findUnique({
      where: { id: userId },
      select: { id: true, username: true, email: true, discordId: true, createdAt: true },
    });
  }

  async function openBox(req: Request, day: number) {
    if (!isEnabled())
      throw new AdventCalendarError("The advent calendar is not enabled", "NOT_ENABLED", 404);

    const now = new Date();
    const state = getCalendarState(now, getTimeZone());
    if (state.phase !== "active" || state.today !== day) {
      throw new AdventCalendarError("This box cannot be opened today", "DAY_LOCKED", 409);
    }

    const config = await getConfig();
    const reward = drawReward(config.rewards);
    if (!reward)
      throw new AdventCalendarError(
        "The advent calendar has no rewards configured",
        "NOT_CONFIGURED",
        503,
      );

    const sessionUser = authz.getSessionUser(req as unknown as AuthzRequest);
    if (!sessionUser) {
      throw new AdventCalendarError("Not authenticated", "NOT_AUTHENTICATED", 401);
    }
    const userId = String(sessionUser.id);
    const username = sessionUser.username || "user";
    const ipAddress = getClientIp(req) || null;
    const userAgent = readUserAgent(req);
    const description = describeGrant(reward);

    try {
      await db.$transaction(async (tx) => {
        // The (userId, year, day) unique key makes a second opening fail here,
        // rolling back the reward as well.
        await tx.adventCalendarOpening.create({
          data: {
            userId,
            year: state.year,
            day,
            rewardId: reward.id,
            rewardType: reward.type,
            rewardLabel: reward.label,
            amount: reward.amount,
            ipAddress,
            userAgent,
          },
        });

        await applyReward(tx, userId, reward, now);

        if (reward.type !== "nothing") {
          await tx.transaction.create({
            data: {
              userId,
              type: "advent_reward",
              amount: reward.type === "coins" ? reward.amount : 0,
              description: `Advent calendar day ${day}: ${reward.label}`,
              details: JSON.stringify({
                description: `Advent calendar day ${day}: ${description}`,
                year: state.year,
                day,
                reward_id: reward.id,
                reward_type: reward.type,
                amount: reward.amount,
              }),
            },
          });
          await tx.notification.create({
            data: {
              userId,
              action: "advent:reward",
              name: `Advent calendar day ${day}: ${description}`,
            },
          });
        }
      });
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error
          ? (error as { code?: unknown }).code
          : undefined;
      if (code === "P2002") {
        throw new AdventCalendarError("You already opened today's box", "ALREADY_OPENED", 409);
      }
      throw error;
    }

    if (reward.type === "god_pack") {
      try {
        await appWithBundle.bundleManager?.assignDiscordRole?.(userId);
      } catch {
        // Ignore Discord role sync failures
      }
    }

    const probability = withOdds(config.rewards).find((r) => r.id === reward.id)?.probability ?? 0;
    log(
      "advent calendar",
      `${username} opened advent box ${day} and won: ${reward.label} (${description}).`,
    );

    if (config.webhookUrl) {
      void (async () => {
        const [user, openedCount] = await Promise.all([
          loadWebhookUser(userId),
          db.adventCalendarOpening.count({ where: { userId, year: state.year } }),
        ]);
        if (!user) return;
        await postWebhook(
          config.webhookUrl,
          buildWebhookPayload({
            siteName: settings.website?.name || "Heliactyl",
            logo: settings.website?.logo,
            user,
            day,
            year: state.year,
            reward,
            probability,
            openedCount,
            ipAddress,
            location: lookupLocation(ipAddress),
            userAgent,
            openedAt: now,
          }),
        );
      })().catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        console.error("[ADVENT] Webhook dispatch error:", message);
      });
    }

    return { day, reward: { ...serializeReward(reward), probability } };
  }

  // ==== User endpoints ====

  app.get(
    "/api/v5/advent-calendar",
    validate(schemas.emptyPayload, "query"),
    async (req: Request, res: Response) => {
      try {
        const authReq = req as unknown as AuthzRequest;
        if (!authz.hasUserSession(authReq))
          return res.status(401).json({ error: "Not authenticated" });
        if (!isEnabled())
          return res
            .status(404)
            .json({ error: "The advent calendar is not enabled", code: "NOT_ENABLED" });

        const sessionUser = authz.getSessionUser(authReq);
        if (!sessionUser) return res.status(401).json({ error: "Not authenticated" });
        const userId = String(sessionUser.id);

        const state = getCalendarState(new Date(), getTimeZone());
        const [openings, winners] = await Promise.all([
          db.adventCalendarOpening.findMany({
            where: { userId, year: state.year },
            orderBy: { day: "asc" },
          }),
          // Public feed: only the username and what was won, never ids or IPs.
          db.adventCalendarOpening.findMany({
            where: { year: state.year, rewardType: { not: "nothing" } },
            orderBy: { createdAt: "desc" },
            take: RECENT_WINNERS_LIMIT,
            select: {
              id: true,
              day: true,
              rewardLabel: true,
              rewardType: true,
              createdAt: true,
              user: { select: { username: true } },
            },
          }),
        ]);
        const openedByDay = new Map(openings.map((o) => [o.day, o]));

        const days = Array.from({ length: CALENDAR_DAYS }, (_, index) => {
          const day = index + 1;
          const opening = openedByDay.get(day);
          let status = "locked";
          if (opening) status = "opened";
          else if (
            state.phase === "ended" ||
            (state.phase === "active" && state.today !== null && day < state.today)
          )
            status = "missed";
          else if (state.phase === "active" && day === state.today) status = "available";

          return {
            day,
            status,
            reward: opening
              ? serializeReward({
                  id: opening.rewardId,
                  label: opening.rewardLabel,
                  type: opening.rewardType,
                  amount: opening.amount,
                })
              : null,
            openedAt: opening ? opening.createdAt.toISOString() : null,
          };
        });

        res.json({
          enabled: true,
          year: state.year,
          phase: state.phase,
          today: state.today,
          timeZone: state.timeZone,
          nextUnlockAt: state.nextUnlockAt ? state.nextUnlockAt.toISOString() : null,
          totalDays: CALENDAR_DAYS,
          openedCount: openings.length,
          days,
          recentWinners: winners
            .filter((w) => w.user)
            .map((w) => ({
              id: w.id,
              username: w.user.username,
              day: w.day,
              reward: { label: w.rewardLabel, type: w.rewardType },
              openedAt: w.createdAt.toISOString(),
            })),
        });
      } catch (error) {
        console.error("[ADVENT] Error loading calendar:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  app.post(
    "/api/v5/advent-calendar/open",
    openRateLimit,
    validate(schemas.adventOpen),
    async (req: Request, res: Response) => {
      try {
        if (!authz.hasUserSession(req as unknown as AuthzRequest))
          return res.status(401).json({ error: "Not authenticated" });
        const { day } = req.body as { day: number };
        const result = await openBox(req, day);
        res.json({ success: true, ...result });
      } catch (error) {
        if (error instanceof AdventCalendarError) {
          return res.status(error.status).json({ error: error.message, code: error.code });
        }
        console.error("[ADVENT] Error opening box:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // ==== Admin endpoints ====

  app.get(
    "/api/admin/advent-calendar",
    requireAdvent("admin.events.view"),
    validate(schemas.emptyPayload, "query"),
    async (_req: Request, res: Response) => {
      try {
        const state = getCalendarState(new Date(), getTimeZone());
        const yearWhere = { year: state.year };
        const [config, totalOpenings, uniqueUsers, openedToday, byReward, recent] =
          await Promise.all([
            getConfig(),
            db.adventCalendarOpening.count({ where: yearWhere }),
            db.adventCalendarOpening.findMany({
              where: yearWhere,
              distinct: ["userId"],
              select: { userId: true },
            }),
            state.today
              ? db.adventCalendarOpening.count({ where: { ...yearWhere, day: state.today } })
              : Promise.resolve(0),
            db.adventCalendarOpening.groupBy({
              by: ["rewardId", "rewardLabel", "rewardType"],
              where: yearWhere,
              _count: { _all: true },
            }),
            db.adventCalendarOpening.findMany({
              where: yearWhere,
              orderBy: { createdAt: "desc" },
              take: 25,
              include: { user: { select: { id: true, username: true } } },
            }),
          ]);

        res.json({
          timeZone: state.timeZone,
          year: state.year,
          phase: state.phase,
          today: state.today,
          defaultRewards: DEFAULT_REWARDS,
          config: {
            webhookUrl: config.webhookUrl,
            rewards: withOdds(config.rewards),
            summary: summarizeOdds(config.rewards),
          },
          stats: {
            totalOpenings,
            uniqueUsers: uniqueUsers.length,
            openedToday,
            byReward: byReward
              .map((row) => ({
                rewardId: row.rewardId,
                label: row.rewardLabel,
                type: row.rewardType,
                count: row._count._all,
              }))
              .sort((a, b) => b.count - a.count),
            recent: recent.map((o) => ({
              id: o.id,
              day: o.day,
              user: o.user ? { id: o.user.id, username: o.user.username } : null,
              reward: serializeReward({
                id: o.rewardId,
                label: o.rewardLabel,
                type: o.rewardType,
                amount: o.amount,
              }),
              ipAddress: o.ipAddress,
              createdAt: o.createdAt.toISOString(),
            })),
          },
        });
      } catch (error) {
        console.error("[ADVENT] Error loading admin overview:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  app.put(
    "/api/admin/advent-calendar",
    adminWriteRateLimit,
    requireAdvent("admin.events.manage"),
    validate(schemas.adventConfigUpdate),
    async (req: Request, res: Response) => {
      try {
        const body = req.body as { webhookUrl: string; rewards: AdventReward[] };
        const config = await saveConfig({ webhookUrl: body.webhookUrl, rewards: body.rewards });
        const actor = authz.getSessionUser(req as unknown as AuthzRequest);
        log(
          "advent calendar updated",
          `${actor?.username || "Admin"} updated the advent calendar rewards (${config.rewards.length} rewards).`,
        );
        res.json({
          success: true,
          config: {
            webhookUrl: config.webhookUrl,
            rewards: withOdds(config.rewards),
            summary: summarizeOdds(config.rewards),
          },
        });
      } catch (error) {
        console.error("[ADVENT] Error saving config:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  app.post(
    "/api/admin/advent-calendar/webhook-test",
    adminWriteRateLimit,
    requireAdvent("admin.events.manage"),
    validate(schemas.adventWebhookTest),
    async (req: Request, res: Response) => {
      try {
        const body = req.body as { webhookUrl?: string } | undefined;
        const url = body?.webhookUrl || (await getConfig()).webhookUrl;
        if (!url)
          return res.status(400).json({ error: "No webhook URL configured", code: "NO_WEBHOOK" });

        const actor = authz.getSessionUser(req as unknown as AuthzRequest);
        if (!actor) return res.status(401).json({ error: "Not authenticated" });
        const actorId = String(actor.id);
        const actorUsername = actor.username || "Admin";
        const user = await loadWebhookUser(actorId);
        const now = new Date();
        const state = getCalendarState(now, getTimeZone());
        const ipAddress = getClientIp(req) || null;
        const payload: DiscordWebhookPayload & { content?: string } = buildWebhookPayload({
          siteName: settings.website?.name || "Heliactyl",
          logo: settings.website?.logo,
          user: user || { id: actorId, username: actorUsername },
          day: state.today || 1,
          year: state.year,
          reward: { id: "test", label: "Test message", type: "coins", amount: 0 },
          probability: 1,
          openedCount: 0,
          ipAddress,
          location: lookupLocation(ipAddress),
          userAgent: readUserAgent(req),
          openedAt: now,
        });
        payload.content = "Test message from the advent calendar admin settings.";

        const delivered = await postWebhook(url, payload);
        if (!delivered)
          return res
            .status(502)
            .json({ error: "Discord rejected the webhook request", code: "WEBHOOK_FAILED" });
        res.json({ success: true });
      } catch (error) {
        console.error("[ADVENT] Error testing webhook:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );
}

export default { HeliactylModule, load };
