const axios = require("axios");
const geoip = require("geoip-lite");
const loadConfig = require("../handlers/config");
const settings = loadConfig("./config.toml");
const log = require("../handlers/log");
const { validate, schemas } = require("../handlers/validate");
const { adminWriteRateLimit, createAuthRateLimit } = require("../handlers/rateLimit");
const createAuthz = require("../handlers/authz");
const { getClientIp, normalizeIp } = require("../handlers/antiVpnAllowlist");
const {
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
} = require("../handlers/adventCalendar");

const HeliactylModule = {
  name: "Advent Calendar",
  version: "1.0.0",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Seasonal advent calendar (Dec 1-24) with admin-weighted rewards and a dedicated Discord webhook",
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

module.exports.HeliactylModule = HeliactylModule;

const DAY_MS = 24 * 60 * 60 * 1000;
const WEBHOOK_TIMEOUT_MS = 5000;
const RECENT_WINNERS_LIMIT = 12;

const openRateLimit = createAuthRateLimit({ windowMs: 60 * 1000, limit: 10 });

class AdventCalendarError extends Error {
  constructor(message, code, status = 400) {
    super(message);
    this.name = "AdventCalendarError";
    this.code = code;
    this.status = status;
  }
}

function isEnabled() {
  return settings.advent_calendar?.enabled === true;
}

function getTimeZone() {
  return resolveTimeZone(settings.advent_calendar?.timezone);
}

function lookupLocation(ip) {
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

function serializeReward(reward) {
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
async function grantPack(tx, userId, type, days, now) {
  const types = type === "god_pack" ? ["god_pack", "auto_renew", "upgraded_pack"] : [type];
  for (const packType of types) {
    const latest = await tx.userPack.findFirst({
      where: { userId, type: packType, status: "active", expiresAt: { gt: now } },
      orderBy: { expiresAt: "desc" },
    });
    const base = latest ? latest.expiresAt : now;
    const expiresAt = new Date(base.getTime() + days * DAY_MS);
    if (latest && !latest.stripeSubscriptionId) {
      await tx.userPack.update({ where: { id: latest.id }, data: { expiresAt } });
    } else {
      await tx.userPack.create({ data: { userId, type: packType, status: "active", startedAt: now, expiresAt } });
    }
  }
}

const RESOURCE_FIELDS = {
  coins: "coins",
  ram: "extraRam",
  disk: "extraDisk",
  cpu: "extraCpu",
  servers: "extraServers",
};

async function applyReward(tx, userId, reward, now) {
  const field = RESOURCE_FIELDS[reward.type];
  if (field) {
    await tx.user.update({ where: { id: userId }, data: { [field]: { increment: reward.amount } } });
    return;
  }
  if (PACK_TYPES.includes(reward.type)) {
    await grantPack(tx, userId, reward.type, reward.amount, now);
  }
}

function readUserAgent(req, max = 512) {
  const ua = req.headers["user-agent"];
  return typeof ua === "string" ? ua.slice(0, max) : null;
}

module.exports.load = function (app, db) {
  const authz = createAuthz(db);

  async function getConfig() {
    try {
      const row = await db.heliactyl.findUnique({ where: { key: CONFIG_KEY } });
      return normalizeConfig(row ? JSON.parse(row.value) : null);
    } catch {
      return normalizeConfig(null);
    }
  }

  async function saveConfig(config) {
    const value = JSON.stringify(normalizeConfig(config));
    await db.heliactyl.upsert({
      where: { key: CONFIG_KEY },
      update: { value },
      create: { key: CONFIG_KEY, value },
    });
    return getConfig();
  }

  async function postWebhook(url, payload) {
    if (!url) return false;
    try {
      await axios.post(url, payload, { timeout: WEBHOOK_TIMEOUT_MS });
      return true;
    } catch (error) {
      console.error("[ADVENT] Discord webhook failed:", error.response?.status || error.message);
      return false;
    }
  }

  function requireAdvent(perm) {
    return async (req, res, next) => {
      if (!authz.hasUserSession(req)) return res.status(401).json({ error: "Not authenticated" });
      if (!isEnabled()) return res.status(404).json({ error: "The advent calendar is not enabled", code: "NOT_ENABLED" });
      if (!(await authz.hasPermission(req, perm))) return res.status(403).json({ error: "Unauthorized" });
      next();
    };
  }

  function loadWebhookUser(userId) {
    return db.user.findUnique({
      where: { id: userId },
      select: { id: true, username: true, email: true, discordId: true, createdAt: true },
    });
  }

  async function openBox(req, day) {
    if (!isEnabled()) throw new AdventCalendarError("The advent calendar is not enabled", "NOT_ENABLED", 404);

    const now = new Date();
    const state = getCalendarState(now, getTimeZone());
    if (state.phase !== "active" || state.today !== day) {
      throw new AdventCalendarError("This box cannot be opened today", "DAY_LOCKED", 409);
    }

    const config = await getConfig();
    const reward = drawReward(config.rewards);
    if (!reward) throw new AdventCalendarError("The advent calendar has no rewards configured", "NOT_CONFIGURED", 503);

    const sessionUser = authz.getSessionUser(req);
    const userId = sessionUser.id;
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
            data: { userId, action: "advent:reward", name: `Advent calendar day ${day}: ${description}` },
          });
        }
      });
    } catch (error) {
      if (error?.code === "P2002") {
        throw new AdventCalendarError("You already opened today's box", "ALREADY_OPENED", 409);
      }
      throw error;
    }

    if (reward.type === "god_pack") {
      try { await app.bundleManager?.assignDiscordRole(userId); } catch {}
    }

    const probability = withOdds(config.rewards).find((r) => r.id === reward.id)?.probability ?? 0;
    log("advent calendar", `${sessionUser.username} opened advent box ${day} and won: ${reward.label} (${description}).`);

    if (config.webhookUrl) {
      void (async () => {
        const [user, openedCount] = await Promise.all([
          loadWebhookUser(userId),
          db.adventCalendarOpening.count({ where: { userId, year: state.year } }),
        ]);
        if (!user) return;
        await postWebhook(config.webhookUrl, buildWebhookPayload({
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
        }));
      })().catch((error) => console.error("[ADVENT] Webhook dispatch error:", error.message));
    }

    return { day, reward: { ...serializeReward(reward), probability } };
  }

  // ==== User endpoints ====

  app.get("/api/v5/advent-calendar", validate(schemas.emptyPayload, "query"), async (req, res) => {
    try {
      if (!authz.hasUserSession(req)) return res.status(401).json({ error: "Not authenticated" });
      if (!isEnabled()) return res.status(404).json({ error: "The advent calendar is not enabled", code: "NOT_ENABLED" });

      const userId = authz.getSessionUser(req).id;
      const state = getCalendarState(new Date(), getTimeZone());
      const [openings, winners] = await Promise.all([
        db.adventCalendarOpening.findMany({ where: { userId, year: state.year }, orderBy: { day: "asc" } }),
        // Public feed: only the username and what was won, never ids or IPs.
        db.adventCalendarOpening.findMany({
          where: { year: state.year, rewardType: { not: "nothing" } },
          orderBy: { createdAt: "desc" },
          take: RECENT_WINNERS_LIMIT,
          select: { id: true, day: true, rewardLabel: true, rewardType: true, createdAt: true, user: { select: { username: true } } },
        }),
      ]);
      const openedByDay = new Map(openings.map((o) => [o.day, o]));

      const days = Array.from({ length: CALENDAR_DAYS }, (_, index) => {
        const day = index + 1;
        const opening = openedByDay.get(day);
        let status = "locked";
        if (opening) status = "opened";
        else if (state.phase === "ended" || (state.phase === "active" && day < state.today)) status = "missed";
        else if (state.phase === "active" && day === state.today) status = "available";

        return {
          day,
          status,
          reward: opening
            ? serializeReward({ id: opening.rewardId, label: opening.rewardLabel, type: opening.rewardType, amount: opening.amount })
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
  });

  app.post("/api/v5/advent-calendar/open", openRateLimit, validate(schemas.adventOpen), async (req, res) => {
    try {
      if (!authz.hasUserSession(req)) return res.status(401).json({ error: "Not authenticated" });
      const result = await openBox(req, req.body.day);
      res.json({ success: true, ...result });
    } catch (error) {
      if (error instanceof AdventCalendarError) {
        return res.status(error.status).json({ error: error.message, code: error.code });
      }
      console.error("[ADVENT] Error opening box:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // ==== Admin endpoints ====

  app.get("/api/admin/advent-calendar", requireAdvent("admin.events.view"), validate(schemas.emptyPayload, "query"), async (req, res) => {
    try {
      const state = getCalendarState(new Date(), getTimeZone());
      const yearWhere = { year: state.year };
      const [config, totalOpenings, uniqueUsers, openedToday, byReward, recent] = await Promise.all([
        getConfig(),
        db.adventCalendarOpening.count({ where: yearWhere }),
        db.adventCalendarOpening.findMany({ where: yearWhere, distinct: ["userId"], select: { userId: true } }),
        state.today ? db.adventCalendarOpening.count({ where: { ...yearWhere, day: state.today } }) : Promise.resolve(0),
        db.adventCalendarOpening.groupBy({ by: ["rewardId", "rewardLabel", "rewardType"], where: yearWhere, _count: { _all: true } }),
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
        config: { webhookUrl: config.webhookUrl, rewards: withOdds(config.rewards), summary: summarizeOdds(config.rewards) },
        stats: {
          totalOpenings,
          uniqueUsers: uniqueUsers.length,
          openedToday,
          byReward: byReward
            .map((row) => ({ rewardId: row.rewardId, label: row.rewardLabel, type: row.rewardType, count: row._count._all }))
            .sort((a, b) => b.count - a.count),
          recent: recent.map((o) => ({
            id: o.id,
            day: o.day,
            user: o.user ? { id: o.user.id, username: o.user.username } : null,
            reward: serializeReward({ id: o.rewardId, label: o.rewardLabel, type: o.rewardType, amount: o.amount }),
            ipAddress: o.ipAddress,
            createdAt: o.createdAt.toISOString(),
          })),
        },
      });
    } catch (error) {
      console.error("[ADVENT] Error loading admin overview:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.put("/api/admin/advent-calendar", adminWriteRateLimit, requireAdvent("admin.events.manage"), validate(schemas.adventConfigUpdate), async (req, res) => {
    try {
      const config = await saveConfig({ webhookUrl: req.body.webhookUrl, rewards: req.body.rewards });
      const actor = authz.getSessionUser(req);
      log("advent calendar updated", `${actor.username} updated the advent calendar rewards (${config.rewards.length} rewards).`);
      res.json({ success: true, config: { webhookUrl: config.webhookUrl, rewards: withOdds(config.rewards), summary: summarizeOdds(config.rewards) } });
    } catch (error) {
      console.error("[ADVENT] Error saving config:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.post("/api/admin/advent-calendar/webhook-test", adminWriteRateLimit, requireAdvent("admin.events.manage"), validate(schemas.adventWebhookTest), async (req, res) => {
    try {
      const url = req.body?.webhookUrl || (await getConfig()).webhookUrl;
      if (!url) return res.status(400).json({ error: "No webhook URL configured", code: "NO_WEBHOOK" });

      const actor = authz.getSessionUser(req);
      const user = await loadWebhookUser(actor.id);
      const now = new Date();
      const state = getCalendarState(now, getTimeZone());
      const ipAddress = getClientIp(req) || null;
      const payload = buildWebhookPayload({
        siteName: settings.website?.name || "Heliactyl",
        logo: settings.website?.logo,
        user: user || { id: actor.id, username: actor.username },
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
      if (!delivered) return res.status(502).json({ error: "Discord rejected the webhook request", code: "WEBHOOK_FAILED" });
      res.json({ success: true });
    } catch (error) {
      console.error("[ADVENT] Error testing webhook:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });
};
