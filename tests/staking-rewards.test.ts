import assert from "node:assert/strict";
import test from "node:test";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import { closeConfigWatchers } from "../handlers/config.ts";
import { StakingManager } from "../modules/staking.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

interface MockStake {
  id: string;
  userId: string;
  planId: string;
  amount: number;
  status: string;
  accruedRewards: number;
  lastRewardAt: Date;
  createdAt: Date;
  endTime: Date | null;
  claimedAt: Date | null;
  returnedAmount: number | null;
  penalty: number | null;
}

function createMockDb(initialStake: MockStake) {
  const stakeState = { ...initialStake };
  const userState = { id: initialStake.userId, coins: 0 };

  const tx = {
    stake: {
      async updateMany({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) {
        if (
          where.id !== stakeState.id ||
          where.status !== stakeState.status ||
          (where.lastRewardAt instanceof Date && where.lastRewardAt.getTime() !== stakeState.lastRewardAt.getTime())
        ) {
          return { count: 0 };
        }
        if (typeof data.status === "string") stakeState.status = data.status;
        if (data.claimedAt instanceof Date) stakeState.claimedAt = data.claimedAt;
        if (typeof data.accruedRewards === "number") stakeState.accruedRewards = data.accruedRewards;
        if (data.lastRewardAt instanceof Date) stakeState.lastRewardAt = data.lastRewardAt;
        if (typeof data.returnedAmount === "number") stakeState.returnedAmount = data.returnedAmount;
        if (typeof data.penalty === "number") stakeState.penalty = data.penalty;
        return { count: 1 };
      },
      async findUnique({ where }: { where: { id: string } }) {
        return where.id === stakeState.id ? { ...stakeState } : null;
      },
    },
    user: {
      async update({ data }: { data: { coins?: { increment?: number } } }) {
        userState.coins += data.coins?.increment ?? 0;
        return { ...userState };
      },
    },
  };

  const db = {
    setting: {
      async findUnique() {
        return { value: "true" };
      },
    },
    stake: {
      async findMany({ where }: { where: { status: string } }) {
        return stakeState.status === where.status ? [{ ...stakeState }] : [];
      },
      async findFirst({ where }: { where: { id: string; userId: string } }) {
        return where.id === stakeState.id && where.userId === stakeState.userId ? { ...stakeState } : null;
      },
      async updateMany({ where, data }: { where: Record<string, unknown>; data: { accruedRewards?: { increment?: number }; lastRewardAt?: Date } }) {
        if (
          where.id !== stakeState.id ||
          where.status !== stakeState.status ||
          (where.lastRewardAt instanceof Date && where.lastRewardAt.getTime() !== stakeState.lastRewardAt.getTime())
        ) {
          return { count: 0 };
        }
        stakeState.accruedRewards += data.accruedRewards?.increment ?? 0;
        if (data.lastRewardAt instanceof Date) stakeState.lastRewardAt = data.lastRewardAt;
        return { count: 1 };
      },
    },
    transaction: {
      async create() {
        return {};
      },
    },
    async $transaction<T>(fn: (client: typeof tx) => Promise<T>): Promise<T> {
      return fn(tx);
    },
  };

  return { db, stakeState, userState };
}

test("processAllStakingRewards pays all missed days and preserves sub-day remainder", async () => {
  const now = Date.now();
  const initialLastRewardAt = new Date(now - (4 * DAY_MS + 3 * 60 * 60 * 1000));
  const { db, stakeState } = createMockDb({
    id: "stake-1",
    userId: "u-1",
    planId: "platinum",
    amount: 3650,
    status: "active",
    accruedRewards: 0,
    lastRewardAt: initialLastRewardAt,
    createdAt: new Date(now - 5 * DAY_MS),
    endTime: null,
    claimedAt: null,
    returnedAmount: null,
    penalty: null,
  });

  const manager = new StakingManager(db as unknown as PrismaClient, { startProcessor: false });
  await manager.processAllStakingRewards();

  // 3650 * (80 / 365 / 100) * 4 days = 8 * 4 = 32
  assert.equal(Math.round(stakeState.accruedRewards), 32);
  assert.equal(stakeState.lastRewardAt.getTime(), initialLastRewardAt.getTime() + 4 * DAY_MS);
});

test("claimStake settles pending full days before returning principal and rewards", async () => {
  const now = Date.now();
  const initialLastRewardAt = new Date(now - 3 * DAY_MS - 1_000);
  const { db, stakeState, userState } = createMockDb({
    id: "stake-2",
    userId: "u-2",
    planId: "platinum",
    amount: 3650,
    status: "active",
    accruedRewards: 10,
    lastRewardAt: initialLastRewardAt,
    createdAt: new Date(now - 90 * DAY_MS),
    endTime: null,
    claimedAt: null,
    returnedAmount: null,
    penalty: null,
  });

  const manager = new StakingManager(db as unknown as PrismaClient, { startProcessor: false });
  const result = await manager.claimStake("u-2", "stake-2");

  // 10 existing + (3650 * 80 / 365 / 100 * 3 = 24) = 34 rewards; 3650 + 34 = 3684
  assert.equal(Math.round(stakeState.accruedRewards), 34);
  assert.equal(userState.coins, 3684);
  assert.equal(result.balance, 3684);
});

test.after(async () => {
  await closeConfigWatchers();
});
