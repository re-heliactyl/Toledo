import assert from "node:assert/strict";
import test from "node:test";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import { closeConfigWatchers } from "../handlers/config.ts";
import { DailyRewardsManager } from "../modules/daily.ts";

interface MockUser {
  id: string;
  coins: number;
  currentStreak: number;
  longestStreak: number;
  lastClaimDate: string | null;
  totalClaimed: number;
  totalCoinsEarned: number;
  streakProtection: number;
}

function daysAgoIso(days: number): string {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - days).toISOString();
}

async function createDailyManager(initialUser: MockUser) {
  const userState = { ...initialUser };
  const db = {
    user: {
      async findUnique({ where }: { where: { id: string } }) {
        return where.id === userState.id ? { ...userState } : null;
      },
      async updateMany({ where, data }: { where: { id: string }; data: Record<string, unknown> }) {
        if (where.id !== userState.id) return { count: 0 };
        if (typeof data.currentStreak === "number") userState.currentStreak = data.currentStreak;
        if (typeof data.longestStreak === "number") userState.longestStreak = data.longestStreak;
        if (typeof data.lastClaimDate === "string") userState.lastClaimDate = data.lastClaimDate;
        if (typeof data.streakProtection === "number") userState.streakProtection = data.streakProtection;
        const coinsInc = (data.coins as { increment?: number } | undefined)?.increment ?? 0;
        userState.coins += coinsInc;
        userState.totalCoinsEarned += coinsInc;
        userState.totalClaimed += 1;
        return { count: 1 };
      },
    },
    transaction: {
      async create() {
        return {};
      },
    },
  };

  const manager = new DailyRewardsManager(db as unknown as PrismaClient);
  return { manager, userState };
}

test("Bronze streak protection (1 day) protects 1 missed day", async () => {
  const { manager, userState } = await createDailyManager({
    id: "u-bronze",
    coins: 0,
    currentStreak: 5,
    longestStreak: 5,
    lastClaimDate: daysAgoIso(2),
    totalClaimed: 5,
    totalCoinsEarned: 100,
    streakProtection: 1,
  });

  const status = await manager.getClaimStatus("u-bronze");
  assert.equal(status.streakWillMaintain, true);
  assert.equal(status.willUseProtection, true);
  assert.equal(status.projectedStreak, 6);

  const claim = await manager.claimDailyReward("u-bronze");
  assert.equal(claim.streakMaintained, true);
  assert.equal(claim.streakProtectionUsed, true);
  assert.equal(claim.streak, 6);
  assert.equal(userState.streakProtection, 0);
});

test("Bronze streak protection (1 day) does not protect 2 missed days", async () => {
  const { manager, userState } = await createDailyManager({
    id: "u-bronze-expired",
    coins: 0,
    currentStreak: 5,
    longestStreak: 5,
    lastClaimDate: daysAgoIso(3),
    totalClaimed: 5,
    totalCoinsEarned: 100,
    streakProtection: 1,
  });

  const status = await manager.getClaimStatus("u-bronze-expired");
  assert.equal(status.streakWillMaintain, false);
  assert.equal(status.willUseProtection, false);
  assert.equal(status.projectedStreak, 1);

  const claim = await manager.claimDailyReward("u-bronze-expired");
  assert.equal(claim.streakMaintained, false);
  assert.equal(claim.streakProtectionUsed, false);
  assert.equal(claim.streak, 1);
  assert.equal(userState.streakProtection, 1);
});

test("Silver streak protection (3 days) consumes only missed days", async () => {
  const { manager, userState } = await createDailyManager({
    id: "u-silver",
    coins: 0,
    currentStreak: 10,
    longestStreak: 10,
    lastClaimDate: daysAgoIso(3),
    totalClaimed: 10,
    totalCoinsEarned: 300,
    streakProtection: 3,
  });

  const claim = await manager.claimDailyReward("u-silver");
  assert.equal(claim.streakMaintained, true);
  assert.equal(claim.streakProtectionUsed, true);
  assert.equal(claim.streak, 11);
  assert.equal(userState.streakProtection, 1);
});

test.after(async () => {
  await closeConfigWatchers();
});
