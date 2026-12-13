import type { Application, Request, Response } from "express";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import { validate, schemas } from "../handlers/validate.ts";
import createAuthz, { type AuthzRequest } from "../handlers/authz.ts";

export const HeliactylModule = {
  name: "Daily Rewards",
  version: "1.0.3",
  api_level: 4,
  target_platform: "10.0.0",
  description: "Core module",
  author: {
    name: "Matt James",
    email: "me@ether.pizza",
    url: "https://ether.pizza",
  },
  contributors: [
    {
      name: "aachul123",
      email: "ludo@overnode.fr",
      url: "https://achul123.pages.dev/",
    },
  ],
  dependencies: [],
  permissions: [],
  routes: [],
  config: {},
  hooks: [],
  tags: ["core"],
  license: "MIT",
};

type ProtectionLevel = "bronze" | "silver" | "gold";

interface MilestoneReward {
  bonus: number;
  message: string;
  streakProtection?: boolean;
}

interface DailyRewardsConfig {
  baseAmount: number;
  streakMultipliers: Record<number, number>;
  milestoneRewards: Record<number, MilestoneReward>;
  maxStreakGap: number;
  streakProtection: Record<ProtectionLevel, number>;
}

interface RewardCalculation {
  amount: number;
  baseAmount: number;
  multiplier: number;
  milestoneBonus: number;
  milestoneMessage: string | null;
  milestone: MilestoneReward | undefined;
}

interface StreakInfo {
  currentStreak: number;
  longestStreak: number;
  lastClaimDate: string | null;
  totalClaimed: number;
  totalCoinsEarned: number;
  streakProtection: number;
}

interface ClaimDetails {
  timestamp: number;
  streak: number;
  reward: number;
  streakMaintained: boolean;
  streakProtectionUsed: boolean;
  baseAmount: number;
  multiplier: number;
  milestoneBonus: number;
  milestoneMessage: string | null;
}

interface DailyClaimResult {
  userId: string;
  timestamp: number;
  streak: number;
  reward: number;
  newBalance: number;
  streakMaintained: boolean;
  streakProtectionUsed: boolean;
  streakProtectionRemaining: number;
  baseAmount: number;
  multiplier: number;
  milestoneBonus: number;
  milestoneMessage: string | null;
  nextReward: RewardCalculation;
}

interface ClaimStatus {
  userId: string;
  canClaim: boolean;
  daysSinceLastClaim: number;
  currentStreak: number;
  longestStreak: number;
  lastClaimTimestamp: number;
  totalClaimed: number;
  totalCoinsEarned: number;
  streakProtection: number;
  projectedStreak: number;
  streakWillMaintain: boolean;
  willUseProtection: boolean;
  nextReward: RewardCalculation;
}

interface StreakLeaderboardEntry {
  userId: string;
  username: string;
  currentStreak: number;
  longestStreak: number;
  totalClaimed: number;
}

class DailyRewardsError extends Error {
  readonly code: string;

  constructor(message: string, code: string) {
    super(message);
    this.name = "DailyRewardsError";
    this.code = code;
  }
}

export class DailyRewardsManager {
  private readonly db: PrismaClient;
  readonly DAILY_REWARDS: DailyRewardsConfig;

  constructor(db: PrismaClient) {
    this.db = db;

    // Configure reward tiers for daily login streaks
    this.DAILY_REWARDS = {
      baseAmount: 25,
      streakMultipliers: {
        // Days 1-6
        1: 1.0,
        2: 1.0,
        3: 1.1,
        4: 1.1,
        5: 1.2,
        6: 1.2,
        // Week milestone
        7: 1.5, // 50% bonus for 7-day streak
        // Days 8-13
        8: 1.2,
        9: 1.2,
        10: 1.3,
        11: 1.3,
        12: 1.4,
        13: 1.4,
        // Two-week milestone
        14: 1.75, // 75% bonus for 14-day streak
        // Days 15-20
        15: 1.4,
        16: 1.4,
        17: 1.5,
        18: 1.5,
        19: 1.6,
        20: 1.6,
        // Three-week milestone
        21: 2.0, // 100% bonus for 21-day streak
        // Days 22-27
        22: 1.6,
        23: 1.6,
        24: 1.7,
        25: 1.7,
        26: 1.8,
        27: 1.8,
        // Four-week milestone
        28: 2.5, // 150% bonus for 28-day streak
        // Days 29+
        29: 1.8,
        30: 2.0, // 30-day milestone
      },
      // Special rewards at milestones
      milestoneRewards: {
        7: {
          bonus: 50,
          message: "Weekly streak bonus! +50 coins",
        },
        14: {
          bonus: 100,
          message: "Two-week streak bonus! +100 coins",
        },
        21: {
          bonus: 150,
          message: "Three-week streak bonus! +150 coins",
        },
        28: {
          bonus: 200,
          message: "Four-week streak bonus! +200 coins",
        },
        30: {
          bonus: 300,
          message: "Monthly streak bonus! +300 coins",
          streakProtection: true,
        },
        60: {
          bonus: 600,
          message: "Two-month streak bonus! +600 coins",
          streakProtection: true,
        },
        90: {
          bonus: 1000,
          message: "Three-month streak bonus! +1000 coins",
          streakProtection: true,
        },
      },
      maxStreakGap: 1,
      streakProtection: {
        bronze: 1,
        silver: 3,
        gold: 7,
      },
    };
  }

  /**
   * Claim daily reward for a user.
   */
  async claimDailyReward(userId: string): Promise<DailyClaimResult> {
    try {
      const streakInfo = await this.getUserStreakInfo(userId);
      const now = new Date();
      const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();

      const lastClaimTimestamp = streakInfo.lastClaimDate
        ? new Date(streakInfo.lastClaimDate).getTime()
        : 0;

      if (lastClaimTimestamp === today) {
        throw new DailyRewardsError("You already claimed your daily reward today", "ALREADY_CLAIMED");
      }

      const daysSinceLastClaim = this.calculateDaysSinceLastClaim(lastClaimTimestamp);
      const missedDays = daysSinceLastClaim - this.DAILY_REWARDS.maxStreakGap;

      let newStreak = 0;
      let streakMaintained = false;
      let streakProtectionUsed = false;
      let streakProtectionRemaining = streakInfo.streakProtection || 0;

      if (lastClaimTimestamp === 0 || daysSinceLastClaim <= this.DAILY_REWARDS.maxStreakGap) {
        newStreak = streakInfo.currentStreak + 1;
        streakMaintained = true;
      } else if (streakProtectionRemaining > 0 && missedDays <= streakProtectionRemaining) {
        newStreak = streakInfo.currentStreak + 1;
        streakMaintained = true;
        streakProtectionUsed = true;
        streakProtectionRemaining -= missedDays;
      } else {
        newStreak = 1;
        streakMaintained = false;
      }

      const rewardDetails = this.calculateRewardAmount(newStreak);
      const totalReward = rewardDetails.amount;

      if (rewardDetails.milestone && rewardDetails.milestone.streakProtection) {
        if (streakProtectionRemaining < this.DAILY_REWARDS.streakProtection.bronze) {
          streakProtectionRemaining = this.DAILY_REWARDS.streakProtection.bronze;
        }
      }

      const todayIso = new Date(today).toISOString();

      // Atomically check that the reward has not already been claimed today
      const claimResult = await this.db.user.updateMany({
        where: {
          id: userId,
          OR: [{ lastClaimDate: null }, { lastClaimDate: { not: todayIso } }],
        },
        data: {
          coins: { increment: totalReward },
          currentStreak: newStreak,
          longestStreak: Math.max(newStreak, streakInfo.longestStreak),
          lastClaimDate: todayIso,
          totalClaimed: { increment: 1 },
          totalCoinsEarned: { increment: totalReward },
          streakProtection: streakProtectionRemaining,
        },
      });

      if (claimResult.count === 0) {
        throw new DailyRewardsError("You already claimed your daily reward today", "ALREADY_CLAIMED");
      }

      const updatedUser = await this.db.user.findUnique({
        where: { id: userId },
        select: { coins: true },
      });

      const claimDetails: ClaimDetails = {
        timestamp: now.getTime(),
        streak: newStreak,
        reward: totalReward,
        streakMaintained,
        streakProtectionUsed,
        baseAmount: rewardDetails.baseAmount,
        multiplier: rewardDetails.multiplier,
        milestoneBonus: rewardDetails.milestoneBonus,
        milestoneMessage: rewardDetails.milestoneMessage,
      };

      await this.logDailyRewardClaim(userId, claimDetails);

      return {
        userId,
        timestamp: now.getTime(),
        streak: newStreak,
        reward: totalReward,
        newBalance: updatedUser?.coins ?? 0,
        streakMaintained,
        streakProtectionUsed,
        streakProtectionRemaining,
        baseAmount: rewardDetails.baseAmount,
        multiplier: rewardDetails.multiplier,
        milestoneBonus: rewardDetails.milestoneBonus,
        milestoneMessage: rewardDetails.milestoneMessage,
        nextReward: this.calculateRewardAmount(newStreak + 1),
      };
    } catch (err: unknown) {
      if (err instanceof DailyRewardsError) {
        throw err;
      }
      console.error("[DAILY-REWARDS] Error claiming daily reward:", err);
      throw new DailyRewardsError("Failed to claim daily reward", "INTERNAL_ERROR");
    }
  }

  /**
   * Calculate days since last claim.
   */
  calculateDaysSinceLastClaim(lastClaimTimestamp: number): number {
    if (!lastClaimTimestamp) return Infinity;

    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const lastClaimDate = new Date(lastClaimTimestamp);
    const lastClaimDay = new Date(
      lastClaimDate.getFullYear(),
      lastClaimDate.getMonth(),
      lastClaimDate.getDate(),
    ).getTime();

    const diffTime = Math.abs(today - lastClaimDay);
    return Math.floor(diffTime / (1000 * 60 * 60 * 24));
  }

  /**
   * Calculate reward amount based on streak.
   */
  calculateRewardAmount(streak: number): RewardCalculation {
    const baseAmount = this.DAILY_REWARDS.baseAmount;
    let multiplier = 1.0;
    let milestoneBonus = 0;
    let milestoneMessage: string | null = null;

    if (streak <= 30) {
      multiplier = this.DAILY_REWARDS.streakMultipliers[streak] || 2.0;
    } else if (streak > 30 && streak < 60) {
      multiplier = 2.0;
    } else if (streak >= 60 && streak < 90) {
      multiplier = 2.2;
    } else {
      multiplier = 2.5;
    }

    const milestone = this.DAILY_REWARDS.milestoneRewards[streak];
    if (milestone) {
      milestoneBonus = milestone.bonus;
      milestoneMessage = milestone.message;
    }

    const amount = Math.floor(baseAmount * multiplier + milestoneBonus);

    return {
      amount,
      baseAmount,
      multiplier,
      milestoneBonus,
      milestoneMessage,
      milestone,
    };
  }

  /**
   * Get user's streak information.
   */
  async getUserStreakInfo(userId: string): Promise<StreakInfo> {
    const user = await this.db.user.findUnique({
      where: { id: userId },
      select: {
        currentStreak: true,
        longestStreak: true,
        lastClaimDate: true,
        totalClaimed: true,
        totalCoinsEarned: true,
        streakProtection: true,
      },
    });

    if (!user) {
      return {
        currentStreak: 0,
        longestStreak: 0,
        lastClaimDate: null,
        totalClaimed: 0,
        totalCoinsEarned: 0,
        streakProtection: 0,
      };
    }
    return user;
  }

  /**
   * Get user's daily reward claim status.
   */
  async getClaimStatus(userId: string): Promise<ClaimStatus> {
    const streakInfo = await this.getUserStreakInfo(userId);
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();

    const lastClaimTimestamp = streakInfo.lastClaimDate
      ? new Date(streakInfo.lastClaimDate).getTime()
      : 0;
    const canClaim = lastClaimTimestamp !== today;
    const daysSinceLastClaim = this.calculateDaysSinceLastClaim(lastClaimTimestamp);
    const missedDays = daysSinceLastClaim - this.DAILY_REWARDS.maxStreakGap;

    let projectedStreak = 0;
    let streakWillMaintain = false;
    let willUseProtection = false;

    if (lastClaimTimestamp === 0 || daysSinceLastClaim <= this.DAILY_REWARDS.maxStreakGap) {
      projectedStreak = streakInfo.currentStreak + 1;
      streakWillMaintain = true;
    } else if (streakInfo.streakProtection > 0 && missedDays <= streakInfo.streakProtection) {
      projectedStreak = streakInfo.currentStreak + 1;
      streakWillMaintain = true;
      willUseProtection = true;
    } else {
      projectedStreak = 1;
      streakWillMaintain = false;
    }

    const nextReward = this.calculateRewardAmount(projectedStreak);

    return {
      userId,
      canClaim,
      daysSinceLastClaim,
      currentStreak: streakInfo.currentStreak,
      longestStreak: streakInfo.longestStreak,
      lastClaimTimestamp,
      totalClaimed: streakInfo.totalClaimed,
      totalCoinsEarned: streakInfo.totalCoinsEarned,
      streakProtection: streakInfo.streakProtection,
      projectedStreak,
      streakWillMaintain,
      willUseProtection,
      nextReward,
    };
  }

  /**
   * Purchase streak protection for a user.
   */
  async purchaseStreakProtection(userId: string, level: string) {
    try {
      if (level !== "bronze" && level !== "silver" && level !== "gold") {
        throw new DailyRewardsError("Invalid protection level", "INVALID_LEVEL");
      }

      const protectionPrices: Record<ProtectionLevel, number> = {
        bronze: 100,
        silver: 250,
        gold: 500,
      };

      const price = protectionPrices[level];
      const protectionDays = this.DAILY_REWARDS.streakProtection[level];

      const updatedUser = await this.db.$transaction(async (tx) => {
        const purchase = await tx.user.updateMany({
          where: {
            id: userId,
            coins: { gte: price },
            streakProtection: { lt: protectionDays },
          },
          data: {
            coins: { decrement: price },
            streakProtection: protectionDays,
          },
        });

        if (purchase.count !== 1) {
          const user = await tx.user.findUnique({
            where: { id: userId },
            select: { coins: true, streakProtection: true },
          });
          if (!user) {
            throw new DailyRewardsError("User not found", "USER_NOT_FOUND");
          }
          if (user.streakProtection >= protectionDays) {
            throw new DailyRewardsError(
              "You already have equal or better streak protection",
              "ALREADY_PROTECTED",
            );
          }
          throw new DailyRewardsError("Insufficient coins", "INSUFFICIENT_COINS");
        }

        await tx.transaction.create({
          data: {
            userId,
            type: "protection_purchase",
            amount: -price,
            description: `Streak Protection: ${level.toUpperCase()}`,
            details: JSON.stringify({
              level,
              protectionDays,
              timestamp: Date.now(),
            }),
          },
        });

        return tx.user.findUniqueOrThrow({ where: { id: userId } });
      });

      return {
        userId,
        level,
        protectionDays,
        price,
        newBalance: updatedUser.coins,
        streakInfo: updatedUser,
      };
    } catch (err: unknown) {
      if (err instanceof DailyRewardsError) {
        throw err;
      }
      console.error("[DAILY-REWARDS] Error purchasing streak protection:", err);
      throw new DailyRewardsError("Failed to purchase streak protection", "INTERNAL_ERROR");
    }
  }

  /**
   * Get streak leaderboard.
   */
  async getStreakLeaderboard(limit = 10): Promise<StreakLeaderboardEntry[]> {
    try {
      const users = await this.db.user.findMany({
        where: { currentStreak: { gt: 0 } },
        select: {
          id: true,
          username: true,
          currentStreak: true,
          longestStreak: true,
          totalClaimed: true,
        },
        orderBy: [{ currentStreak: "desc" }, { longestStreak: "desc" }, { totalClaimed: "desc" }],
        take: limit,
      });

      return users.map((user) => ({
        userId: user.id,
        username: user.username,
        currentStreak: user.currentStreak,
        longestStreak: user.longestStreak,
        totalClaimed: user.totalClaimed,
      }));
    } catch (err: unknown) {
      console.error("[DAILY-REWARDS] Error getting streak leaderboard:", err);
      throw new DailyRewardsError("Failed to get streak leaderboard", "INTERNAL_ERROR");
    }
  }

  /**
   * Log daily reward claim.
   */
  async logDailyRewardClaim(userId: string, details: ClaimDetails): Promise<void> {
    try {
      await this.db.transaction.create({
        data: {
          userId,
          type: "daily_claim",
          amount: details.reward,
          description: `Daily Reward (Streak: ${details.streak})`,
          details: JSON.stringify(details),
        },
      });
    } catch (err: unknown) {
      console.error("[DAILY-REWARDS] Error logging claim:", err);
    }
  }

  /**
   * Get user's claim history.
   */
  async getClaimHistory(userId: string, limit = 10): Promise<Array<Record<string, unknown>>> {
    try {
      const transactions = await this.db.transaction.findMany({
        where: {
          userId,
          type: "daily_claim",
        },
        orderBy: { createdAt: "desc" },
        take: limit,
      });

      return transactions.map((txn) => {
        const details = JSON.parse(txn.details || "{}") as Record<string, unknown>;
        return {
          ...details,
          id: txn.id,
          timestamp: txn.createdAt.getTime(),
        };
      });
    } catch (err: unknown) {
      console.error("[DAILY-REWARDS] Error getting claim history:", err);
      throw new DailyRewardsError("Failed to get claim history", "INTERNAL_ERROR");
    }
  }
}

export function load(app: Application, db: PrismaClient): void {
  const dailyRewardsManager = new DailyRewardsManager(db);
  const authz = createAuthz(db);

  // Get claim status
  app.get(
    "/api/daily-rewards/status",
    validate(schemas.emptyPayload, "query"),
    async (req: Request, res: Response) => {
      try {
        const authReq = req as unknown as AuthzRequest;
        if (!authz.hasUserSession(authReq)) {
          return res.status(401).json({ error: "Unauthorized" });
        }

        const sessionUser = authz.getSessionUser(authReq);
        if (!sessionUser?.id) {
          return res.status(401).json({ error: "Unauthorized" });
        }
        const status = await dailyRewardsManager.getClaimStatus(String(sessionUser.id));

        res.json(status);
      } catch (error: unknown) {
        console.error("[DAILY-REWARDS] Error getting claim status:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // Claim daily reward
  app.post(
    "/api/daily-rewards/claim",
    validate(schemas.emptyPayload),
    async (req: Request, res: Response) => {
      try {
        const authReq = req as unknown as AuthzRequest;
        if (!authz.hasUserSession(authReq)) {
          return res.status(401).json({ error: "Unauthorized" });
        }

        const sessionUser = authz.getSessionUser(authReq);
        if (!sessionUser?.id) {
          return res.status(401).json({ error: "Unauthorized" });
        }
        const result = await dailyRewardsManager.claimDailyReward(String(sessionUser.id));

        res.json({
          success: true,
          ...result,
        });
      } catch (error: unknown) {
        if (error instanceof DailyRewardsError) {
          return res.status(400).json({ error: error.message, code: error.code });
        }
        console.error("[DAILY-REWARDS] Error claiming daily reward:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // Purchase streak protection
  app.post(
    "/api/daily-rewards/protection",
    validate(schemas.dailyProtection),
    async (req: Request, res: Response) => {
      try {
        const authReq = req as unknown as AuthzRequest;
        if (!authz.hasUserSession(authReq)) {
          return res.status(401).json({ error: "Unauthorized" });
        }

        const { level } = req.body as { level: string };
        const sessionUser = authz.getSessionUser(authReq);
        if (!sessionUser?.id) {
          return res.status(401).json({ error: "Unauthorized" });
        }
        const result = await dailyRewardsManager.purchaseStreakProtection(
          String(sessionUser.id),
          level,
        );

        res.json({
          success: true,
          ...result,
        });
      } catch (error: unknown) {
        if (error instanceof DailyRewardsError) {
          return res.status(400).json({ error: error.message, code: error.code });
        }
        console.error("[DAILY-REWARDS] Error purchasing streak protection:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // Get streak leaderboard
  app.get(
    "/api/daily-rewards/leaderboard",
    validate(schemas.dailyLeaderboardQuery, "query"),
    async (req: Request, res: Response) => {
      try {
        const rawLimit = typeof req.query.limit === "string" ? Number.parseInt(req.query.limit, 10) : 10;
        const limit = Number.isNaN(rawLimit) ? 10 : rawLimit;
        const leaderboard = await dailyRewardsManager.getStreakLeaderboard(limit);

        res.json(leaderboard);
      } catch (error: unknown) {
        console.error("[DAILY-REWARDS] Error getting leaderboard:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // Get claim history
  app.get(
    "/api/daily-rewards/history",
    validate(schemas.emptyPayload, "query"),
    async (req: Request, res: Response) => {
      try {
        const authReq = req as unknown as AuthzRequest;
        if (!authz.hasUserSession(authReq)) {
          return res.status(401).json({ error: "Unauthorized" });
        }

        const sessionUser = authz.getSessionUser(authReq);
        if (!sessionUser?.id) {
          return res.status(401).json({ error: "Unauthorized" });
        }
        const rawLimit = typeof req.query.limit === "string" ? Number.parseInt(req.query.limit, 10) : 10;
        const limit = Number.isNaN(rawLimit) ? 10 : rawLimit;

        const history = await dailyRewardsManager.getClaimHistory(String(sessionUser.id), limit);

        res.json(history);
      } catch (error: unknown) {
        console.error("[DAILY-REWARDS] Error getting claim history:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );
}
