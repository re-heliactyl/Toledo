import crypto from "node:crypto";

/**
 * Advent calendar helpers: calendar dates in the operator's timezone,
 * reward configuration, weighted draws and the Discord webhook payload.
 * Route handlers live in modules/adventCalendar.ts.
 */

export const CALENDAR_MONTH = 12;
export const CALENDAR_DAYS = 24;
export const DEFAULT_TIMEZONE = "Europe/Paris";
export const CONFIG_KEY = "advent-calendar-config";

export type PackType = "auto_renew" | "upgraded_pack" | "god_pack";
export type ResourceType = "ram" | "disk" | "cpu" | "servers";
export type RewardType = "nothing" | "coins" | ResourceType | PackType;
export type CalendarPhase = "upcoming" | "active" | "ended";

export interface AdventReward {
  id: string;
  label: string;
  type: RewardType;
  amount: number;
  weight: number;
  coinValue: number;
}

export interface AdventRewardWithOdds extends AdventReward {
  probability: number;
  expectedValue: number;
  seasonProbability: number;
}

export interface AdventConfig {
  webhookUrl: string;
  rewards: AdventReward[];
}

export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export interface CalendarState {
  timeZone: string;
  year: number;
  phase: CalendarPhase;
  today: number | null;
  nextUnlockAt: Date | null;
}

export interface OddsSummary {
  totalWeight: number;
  expectedValuePerBox: number;
  expectedValueSeason: number;
}

export interface WebhookUser {
  id: string | number;
  username: string;
  email?: string | null;
  discordId?: string | null;
  createdAt?: Date | string | null;
}

export interface WebhookLocation {
  city?: string | null;
  region?: string | null;
  country?: string | null;
}

export interface WebhookRewardInput {
  id?: string;
  label: string;
  type: RewardType | string;
  amount: number;
}

export interface WebhookPayloadInput {
  siteName: string;
  logo?: string | null;
  user: WebhookUser;
  day: number;
  year: number;
  reward: WebhookRewardInput;
  probability: number;
  openedCount: number;
  ipAddress?: string | null;
  location?: WebhookLocation | null;
  userAgent?: string | null;
  openedAt: Date;
}

export interface DiscordEmbedField {
  name: string;
  value: string;
  inline: boolean;
}

export interface DiscordEmbed {
  title: string;
  description: string;
  color: number;
  fields: DiscordEmbedField[];
  timestamp: string;
  footer: { text: string };
}

export interface DiscordWebhookPayload {
  username: string;
  avatar_url: string | undefined;
  allowed_mentions: { parse: string[] };
  embeds: DiscordEmbed[];
}

export const PACK_TYPES: readonly PackType[] = ["auto_renew", "upgraded_pack", "god_pack"];
export const RESOURCE_TYPES: readonly ResourceType[] = ["ram", "disk", "cpu", "servers"];
export const REWARD_TYPES: readonly RewardType[] = [
  "nothing",
  "coins",
  ...RESOURCE_TYPES,
  ...PACK_TYPES,
];

const PACK_LABELS: Record<PackType, string> = {
  auto_renew: "Auto Renew",
  upgraded_pack: "Upgraded Pack",
  god_pack: "God Pack",
};

export const DISCORD_WEBHOOK_PATTERN =
  /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/;

// `coinValue` is what one unit of the reward is worth in coins; it only feeds
// the "average value per box" statistic shown to admins.
export const DEFAULT_REWARDS: AdventReward[] = [
  { id: "empty", label: "Empty box", type: "nothing", amount: 0, weight: 350, coinValue: 0 },
  { id: "server_slot", label: "1 server slot", type: "servers", amount: 1, weight: 287, coinValue: 200 },
  { id: "disk_5gb", label: "5 GB of disk", type: "disk", amount: 5120, weight: 143, coinValue: 400 },
  { id: "cpu_100", label: "100% of CPU", type: "cpu", amount: 100, weight: 115, coinValue: 500 },
  { id: "ram_1gb", label: "1 GB of RAM", type: "ram", amount: 1024, weight: 95, coinValue: 600 },
  { id: "auto_renew", label: "Auto Renew", type: "auto_renew", amount: 7, weight: 6, coinValue: 5000 },
  { id: "upgraded_pack", label: "Upgraded Pack", type: "upgraded_pack", amount: 7, weight: 3, coinValue: 7000 },
  { id: "god_pack", label: "God Pack", type: "god_pack", amount: 7, weight: 1, coinValue: 10000 },
];

function isValidTimeZone(timeZone: unknown): timeZone is string {
  if (typeof timeZone !== "string" || !timeZone) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

export function resolveTimeZone(timeZone: unknown): string {
  return isValidTimeZone(timeZone) ? timeZone : DEFAULT_TIMEZONE;
}

/**
 * Wall-clock date parts of `date` in `timeZone`.
 */
function getZonedParts(date: Date, timeZone: string): ZonedParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const pick = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((p) => p.type === type)?.value || 0);
  return {
    year: pick("year"),
    month: pick("month"),
    day: pick("day"),
    hour: pick("hour"),
    minute: pick("minute"),
    second: pick("second"),
  };
}

/**
 * Where the calendar stands at `now`: before December ("upcoming"),
 * during Dec 1-24 ("active") or after ("ended"), with the next local midnight
 * at which a box unlocks.
 */
export function getCalendarState(now: Date, timeZone?: string | null): CalendarState {
  const tz = resolveTimeZone(timeZone);
  const parts = getZonedParts(now, tz);
  const msIntoDay =
    ((parts.hour * 60 + parts.minute) * 60 + parts.second) * 1000 +
    now.getUTCMilliseconds();
  const msUntilMidnight = 24 * 60 * 60 * 1000 - msIntoDay;

  let phase: CalendarPhase = "upcoming";
  if (parts.month === CALENDAR_MONTH && parts.day <= CALENDAR_DAYS) phase = "active";
  else if (parts.month === CALENDAR_MONTH) phase = "ended";

  let nextUnlockAt: Date | null = null;
  if (phase === "active" && parts.day < CALENDAR_DAYS) {
    nextUnlockAt = new Date(now.getTime() + msUntilMidnight);
  } else if (phase === "upcoming") {
    // Days left until December 1 (local), counted from tomorrow's midnight.
    const daysInMonth = new Date(Date.UTC(parts.year, parts.month, 0)).getUTCDate();
    const fullDaysAfterTonight =
      parts.month === CALENDAR_MONTH - 1 ? daysInMonth - parts.day : null;
    if (fullDaysAfterTonight !== null) {
      nextUnlockAt = new Date(
        now.getTime() + msUntilMidnight + fullDaysAfterTonight * 24 * 60 * 60 * 1000,
      );
    }
  }

  return {
    timeZone: tz,
    year: parts.year,
    phase,
    today: phase === "active" ? parts.day : null,
    nextUnlockAt,
  };
}

function isRewardType(value: unknown): value is RewardType {
  return typeof value === "string" && (REWARD_TYPES as readonly string[]).includes(value);
}

function cleanReward(raw: unknown, index: number): AdventReward | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  if (!isRewardType(record.type)) return null;
  const type = record.type;
  const id =
    typeof record.id === "string" && /^[a-z0-9_-]{1,40}$/i.test(record.id)
      ? record.id
      : `reward_${index}`;
  const label =
    typeof record.label === "string" && record.label.trim()
      ? record.label.trim().slice(0, 120)
      : id;
  const amount = type === "nothing" ? 0 : Math.max(0, Math.floor(Number(record.amount) || 0));
  const weight = Math.max(0, Math.floor(Number(record.weight) || 0));
  const coinValue =
    type === "coins" ? amount : Math.max(0, Math.floor(Number(record.coinValue) || 0));
  return { id, label, type, amount, weight, coinValue };
}

/**
 * Normalise a stored configuration, falling back to the default reward table.
 */
export function normalizeConfig(stored: unknown): AdventConfig {
  const source =
    stored && typeof stored === "object" ? (stored as Record<string, unknown>) : {};
  const rewards = Array.isArray(source.rewards)
    ? source.rewards
        .map((item, idx) => cleanReward(item, idx))
        .filter((r): r is AdventReward => r !== null)
    : DEFAULT_REWARDS.map((r) => ({ ...r }));
  const webhookUrl =
    typeof source.webhookUrl === "string" && DISCORD_WEBHOOK_PATTERN.test(source.webhookUrl)
      ? source.webhookUrl
      : "";
  return { webhookUrl, rewards };
}

function totalWeight(rewards: ReadonlyArray<{ weight: number }>): number {
  return rewards.reduce((sum, r) => sum + r.weight, 0);
}

/**
 * Per-day probability of each reward, its average coin value per opened box
 * and the chance of getting it at least once when every box is opened.
 */
export function withOdds(rewards: readonly AdventReward[]): AdventRewardWithOdds[] {
  const total = totalWeight(rewards);
  return rewards.map((r) => {
    const probability = total > 0 ? r.weight / total : 0;
    return {
      ...r,
      probability,
      expectedValue: probability * r.coinValue,
      seasonProbability: 1 - Math.pow(1 - probability, CALENDAR_DAYS),
    };
  });
}

/**
 * Totals for the reward table: summed weight and average coin value per box.
 */
export function summarizeOdds(rewards: readonly AdventReward[]): OddsSummary {
  const rows = withOdds(rewards);
  const expectedValuePerBox = rows.reduce((sum, r) => sum + r.expectedValue, 0);
  return {
    totalWeight: totalWeight(rewards),
    expectedValuePerBox,
    expectedValueSeason: expectedValuePerBox * CALENDAR_DAYS,
  };
}

/**
 * Draw one reward proportionally to its weight using a CSPRNG.
 * `randomInt` is injectable for tests.
 */
export function drawReward<T extends { weight: number }>(
  rewards: readonly T[],
  randomInt: (max: number) => number = (max) => crypto.randomInt(max),
): T | null {
  const pool = rewards.filter((r) => r.weight > 0);
  const total = totalWeight(pool);
  if (total <= 0) return null;
  let roll = randomInt(total);
  for (const reward of pool) {
    if (roll < reward.weight) return reward;
    roll -= reward.weight;
  }
  return pool[pool.length - 1];
}

function formatMegabytes(mb: number): string {
  if (mb >= 1024 && mb % 1024 === 0) return `${mb / 1024} GB`;
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${mb} MB`;
}

/**
 * Short human description of what a reward grants, e.g. "+5 GB disk".
 */
export function describeGrant(reward: { type: RewardType | string; amount: number }): string {
  switch (reward.type) {
    case "coins":
      return `+${reward.amount} coins`;
    case "ram":
      return `+${formatMegabytes(reward.amount)} RAM`;
    case "disk":
      return `+${formatMegabytes(reward.amount)} disk`;
    case "cpu":
      return `+${reward.amount}% CPU`;
    case "servers":
      return `+${reward.amount} server slot${reward.amount === 1 ? "" : "s"}`;
    case "auto_renew":
    case "upgraded_pack":
    case "god_pack":
      return `${PACK_LABELS[reward.type]} for ${reward.amount} day${reward.amount === 1 ? "" : "s"}`;
    default:
      return "Nothing this time";
  }
}

export function describeUserAgent(userAgent: unknown): string {
  const ua = String(userAgent || "");
  if (!ua) return "Unknown client";
  if (/OvernodeDesktop|ToledoDesktop|Electron/i.test(ua)) return "Desktop app";

  let browser = "Browser";
  if (/Edg\//.test(ua)) browser = "Edge";
  else if (/OPR\//.test(ua)) browser = "Opera";
  else if (/Firefox\//.test(ua)) browser = "Firefox";
  else if (/Chrome\//.test(ua)) browser = "Chrome";
  else if (/Safari\//.test(ua)) browser = "Safari";

  let os = "Unknown OS";
  if (/iPhone|iPad|iPod/.test(ua)) os = "iOS";
  else if (/Android/.test(ua)) os = "Android";
  else if (/Windows/.test(ua)) os = "Windows";
  else if (/Mac OS X|Macintosh/.test(ua)) os = "macOS";
  else if (/Linux/.test(ua)) os = "Linux";

  return `${browser} on ${os}`;
}

function rarityColor(probability: number, type: string): number {
  if (type === "nothing") return 0x6b7280;
  if (probability < 0.01) return 0xf59e0b;
  if (probability < 0.05) return 0xa855f7;
  return 0x22c55e;
}

function formatPercent(probability: number): string {
  const pct = probability * 100;
  return `${pct < 1 ? pct.toFixed(2) : pct.toFixed(1)}%`;
}

function truncate(value: unknown, max: number): string {
  const text = String(value ?? "");
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * Discord embed describing who opened which box, what they won, how
 * (client) and where (IP / location).
 */
export function buildWebhookPayload({
  siteName,
  logo,
  user,
  day,
  year,
  reward,
  probability,
  openedCount,
  ipAddress,
  location,
  userAgent,
  openedAt,
}: WebhookPayloadInput): DiscordWebhookPayload {
  const userLine = user.discordId ? `${user.username} (<@${user.discordId}>)` : user.username;
  const where = location
    ? [location.city, location.region, location.country].filter(Boolean).join(", ")
    : "Unknown";

  return {
    username: `${truncate(siteName, 60)} Advent Calendar`,
    avatar_url: logo || undefined,
    allowed_mentions: { parse: [] },
    embeds: [
      {
        title:
          reward.type === "nothing"
            ? `Day ${day}: empty box`
            : `Day ${day}: ${truncate(reward.label, 200)}`,
        description: `**${truncate(userLine, 200)}** opened box **${day}** of the ${year} advent calendar.`,
        color: rarityColor(probability, reward.type),
        fields: [
          {
            name: "Reward",
            value: truncate(`${reward.label} — ${describeGrant(reward)}`, 1024),
            inline: false,
          },
          { name: "Odds", value: formatPercent(probability), inline: true },
          { name: "Boxes opened", value: `${openedCount}/${CALENDAR_DAYS}`, inline: true },
          { name: "User ID", value: `\`${truncate(user.id, 100)}\``, inline: true },
          { name: "Email", value: truncate(user.email || "—", 1024), inline: true },
          {
            name: "Account created",
            value: user.createdAt
              ? `<t:${Math.floor(new Date(user.createdAt).getTime() / 1000)}:R>`
              : "—",
            inline: true,
          },
          { name: "Client", value: truncate(describeUserAgent(userAgent), 1024), inline: true },
          {
            name: "IP address",
            value: `\`${truncate(ipAddress || "unknown", 100)}\``,
            inline: true,
          },
          { name: "Location", value: truncate(where, 1024), inline: true },
          { name: "User agent", value: truncate(userAgent || "—", 1024), inline: false },
        ],
        timestamp: openedAt.toISOString(),
        footer: { text: `${truncate(siteName, 100)} · Advent Calendar` },
      },
    ],
  };
}

export default {
  CALENDAR_DAYS,
  CALENDAR_MONTH,
  CONFIG_KEY,
  DEFAULT_TIMEZONE,
  DEFAULT_REWARDS,
  DISCORD_WEBHOOK_PATTERN,
  PACK_TYPES,
  RESOURCE_TYPES,
  REWARD_TYPES,
  resolveTimeZone,
  getCalendarState,
  normalizeConfig,
  withOdds,
  summarizeOdds,
  drawReward,
  describeGrant,
  describeUserAgent,
  buildWebhookPayload,
};
