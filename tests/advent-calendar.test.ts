import assert from "node:assert";
import {
  DEFAULT_REWARDS,
  getCalendarState,
  normalizeConfig,
  withOdds,
  summarizeOdds,
  drawReward,
  describeGrant,
  describeUserAgent,
  buildWebhookPayload,
} from "../handlers/adventCalendar.ts";
import { schemas } from "../handlers/validate.ts";
import * as adventModule from "../modules/adventCalendar.ts";

assert.strictEqual(adventModule.HeliactylModule.name, "Advent Calendar");
assert.strictEqual(typeof adventModule.load, "function");
console.log("✔ Manifest validation passed");

// --- Calendar phases in the operator timezone ---
// 2026-11-30 23:30 UTC is already Dec 1 00:30 in Paris.
let state = getCalendarState(new Date("2026-11-30T23:30:00Z"), "Europe/Paris");
assert.strictEqual(state.phase, "active");
assert.strictEqual(state.today, 1);
assert.ok(state.nextUnlockAt);
assert.strictEqual(state.nextUnlockAt.toISOString(), "2026-12-01T23:00:00.000Z");

state = getCalendarState(new Date("2026-11-30T23:30:00Z"), "UTC");
assert.strictEqual(state.phase, "upcoming");
assert.strictEqual(state.today, null);
assert.ok(state.nextUnlockAt);
assert.strictEqual(state.nextUnlockAt.toISOString(), "2026-12-01T00:00:00.000Z");

state = getCalendarState(new Date("2026-11-20T12:00:00Z"), "UTC");
assert.ok(state.nextUnlockAt);
assert.strictEqual(state.nextUnlockAt.toISOString(), "2026-12-01T00:00:00.000Z");

state = getCalendarState(new Date("2026-12-24T10:00:00Z"), "UTC");
assert.strictEqual(state.phase, "active");
assert.strictEqual(state.today, 24);
assert.strictEqual(state.nextUnlockAt, null);

state = getCalendarState(new Date("2026-12-25T10:00:00Z"), "UTC");
assert.strictEqual(state.phase, "ended");

state = getCalendarState(new Date("2026-12-05T10:00:00Z"), "Not/AZone");
assert.strictEqual(state.timeZone, "Europe/Paris");
console.log("✔ Calendar phases passed");

// --- Default table matches the operator's weights (total 1000) ---
const defaults = normalizeConfig(null);
assert.strictEqual(defaults.webhookUrl, "");
assert.strictEqual(defaults.rewards.reduce((s, r) => s + r.weight, 0), 1000);
const odds = withOdds(defaults.rewards);
const god = odds.find((r) => r.id === "god_pack");
assert.ok(god);
assert.strictEqual(god.probability, 0.001);
assert.ok(Math.abs(god.seasonProbability - 0.0237) < 0.001);
const slot = odds.find((r) => r.id === "server_slot");
assert.ok(slot);
assert.ok(slot.seasonProbability > 0.99);
// Average value per box matches the operator's table (≈ 290 coins).
const summary = summarizeOdds(defaults.rewards);
assert.strictEqual(summary.totalWeight, 1000);
assert.ok(Math.abs(summary.expectedValuePerBox - 290.1) < 0.05);
assert.ok(Math.abs(slot.expectedValue - 57.4) < 0.01);
console.log("✔ Odds passed");

// --- Weighted draw walks the cumulative weights ---
assert.strictEqual(drawReward(DEFAULT_REWARDS, () => 0)?.id, "empty");
assert.strictEqual(drawReward(DEFAULT_REWARDS, () => 349)?.id, "empty");
assert.strictEqual(drawReward(DEFAULT_REWARDS, () => 350)?.id, "server_slot");
assert.strictEqual(drawReward(DEFAULT_REWARDS, () => 999)?.id, "god_pack");
assert.strictEqual(drawReward([{ id: "a", type: "coins", amount: 1, weight: 0 }]), null);
// Zero-weight rewards are never drawn.
assert.strictEqual(
  drawReward(
    [
      { id: "off", type: "coins", amount: 1, weight: 0 },
      { id: "on", type: "coins", amount: 1, weight: 5 },
    ],
    () => 0,
  )?.id,
  "on",
);
console.log("✔ Weighted draw passed");

// --- Config normalisation drops invalid data ---
const cleaned = normalizeConfig({
  webhookUrl: "https://evil.example.com/hook",
  rewards: [
    { id: "x", label: "X", type: "bogus", amount: 1, weight: 1 },
    { id: "y", label: "Y", type: "nothing", amount: 50, weight: 2 },
  ],
});
assert.strictEqual(cleaned.webhookUrl, "");
assert.deepStrictEqual(cleaned.rewards, [
  { id: "y", label: "Y", type: "nothing", amount: 0, weight: 2, coinValue: 0 },
]);
// A coins reward is always worth its own amount.
assert.strictEqual(
  normalizeConfig({
    rewards: [{ id: "c", label: "C", type: "coins", amount: 150, weight: 1, coinValue: 9 }],
  }).rewards[0]?.coinValue,
  150,
);
console.log("✔ Config normalisation passed");

// --- Descriptions ---
assert.strictEqual(describeGrant({ type: "disk", amount: 5120 }), "+5 GB disk");
assert.strictEqual(describeGrant({ type: "servers", amount: 1 }), "+1 server slot");
assert.strictEqual(describeGrant({ type: "god_pack", amount: 7 }), "God Pack for 7 days");
assert.strictEqual(
  describeUserAgent(
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15",
  ),
  "Safari on macOS",
);
console.log("✔ Descriptions passed");

// --- Webhook payload carries who / what / how / where without pinging ---
const payload = buildWebhookPayload({
  siteName: "Toledo",
  logo: "https://example.com/logo.png",
  user: {
    id: "u1",
    username: "alice",
    email: "alice@example.com",
    discordId: "123",
    createdAt: new Date("2026-01-01T00:00:00Z"),
  },
  day: 3,
  year: 2026,
  reward: { id: "god_pack", label: "God Pack", type: "god_pack", amount: 7 },
  probability: 0.001,
  openedCount: 3,
  ipAddress: "2001:db8::1",
  location: { country: "FR", region: "IDF", city: "Paris" },
  userAgent: "Mozilla/5.0 (Windows NT 10.0) Chrome/130.0",
  openedAt: new Date("2026-12-03T08:00:00Z"),
});
assert.deepStrictEqual(payload.allowed_mentions, { parse: [] });
const embed = payload.embeds[0];
assert.ok(embed);
assert.strictEqual(embed.color, 0xf59e0b);
const field = (name: string): string | undefined =>
  embed.fields.find((f) => f.name === name)?.value;
assert.strictEqual(field("Odds"), "0.10%");
assert.strictEqual(field("Boxes opened"), "3/24");
assert.strictEqual(field("Client"), "Chrome on Windows");
assert.strictEqual(field("Location"), "Paris, IDF, FR");
assert.ok(embed.description?.includes("<@123>"));
console.log("✔ Webhook payload passed");

// --- Request schemas ---
assert.ok(schemas.adventOpen.safeParse({ day: 1 }).success);
assert.ok(!schemas.adventOpen.safeParse({ day: 25 }).success);
assert.ok(schemas.adventConfigUpdate.safeParse({ webhookUrl: "", rewards: DEFAULT_REWARDS }).success);
assert.ok(
  schemas.adventConfigUpdate.safeParse({
    webhookUrl: "https://discord.com/api/webhooks/1/abc-DEF_1",
    rewards: DEFAULT_REWARDS,
  }).success,
);
assert.ok(
  !schemas.adventConfigUpdate.safeParse({
    webhookUrl: "https://example.com/x",
    rewards: DEFAULT_REWARDS,
  }).success,
);
assert.ok(
  !schemas.adventConfigUpdate.safeParse({
    webhookUrl: "",
    rewards: [{ id: "a", label: "A", type: "coins", amount: 0, weight: 1 }],
  }).success,
);
assert.ok(
  !schemas.adventConfigUpdate.safeParse({
    webhookUrl: "",
    rewards: [{ id: "a", label: "A", type: "god_pack", amount: 400, weight: 1 }],
  }).success,
);
assert.ok(
  !schemas.adventConfigUpdate.safeParse({
    webhookUrl: "",
    rewards: [{ id: "a", label: "A", type: "nothing", amount: 0, weight: 0 }],
  }).success,
);
assert.ok(
  !schemas.adventConfigUpdate.safeParse({
    webhookUrl: "",
    rewards: [
      { id: "a", label: "A", type: "nothing", amount: 0, weight: 1 },
      { id: "a", label: "B", type: "nothing", amount: 0, weight: 1 },
    ],
  }).success,
);
console.log("✔ Request schemas passed");
