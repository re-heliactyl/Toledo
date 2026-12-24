import crypto from "node:crypto";
import type { Prisma } from "../generated/sqlite-client/index.js";
import loadConfig, { type ToledoSettings } from "./config.ts";

type DiscordReward = "signup_bonus" | "referral_claim";
type RewardDb = Pick<Prisma.TransactionClient, "discordRewardClaim">;

// These rows outlive the account, so they hold a keyed hash instead of the Discord ID.
function rewardKey(discordId: string, reward: DiscordReward) {
  const { website } = loadConfig("./config.toml") as ToledoSettings;
  const secret = typeof website?.secret === "string" ? website.secret : "";
  const identityHash = crypto
    .createHmac("sha256", secret)
    .update(`toledo:discord-reward:${discordId}`)
    .digest("hex");
  return { identityHash, reward };
}

export async function hasReceivedDiscordReward(
  db: RewardDb,
  discordId: string,
  reward: DiscordReward
): Promise<boolean> {
  const claim = await db.discordRewardClaim.findUnique({
    where: { identityHash_reward: rewardKey(discordId, reward) },
  });
  return claim !== null;
}

export async function recordDiscordReward(
  db: RewardDb,
  discordId: string,
  reward: DiscordReward
): Promise<void> {
  const key = rewardKey(discordId, reward);
  await db.discordRewardClaim.upsert({
    where: { identityHash_reward: key },
    create: key,
    update: {},
  });
}
