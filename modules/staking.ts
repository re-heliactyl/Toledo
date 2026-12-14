import type { Application, Request, Response } from "express";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import { validate, schemas, requireTosAcceptance } from "../handlers/validate.ts";
import createAuthz, { type AuthzRequest } from "../handlers/authz.ts";
import { adminWriteRateLimit } from "../handlers/rateLimit.ts";
import log from "../handlers/log.ts";
import { getStakingConfig, setStakingConfig, isStakingEnabled } from "../handlers/stakingConfig.ts";

export const HeliactylModule = {
  name: "Staking",
  version: "1.1.0",
  api_level: 4,
  target_platform: "11.0.0",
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

interface StakingPlan {
  id: string;
  name: string;
  apy: number;
  minDuration: number;
  penaltyPercent: number;
  minAmount: number;
}

interface FormattedStake {
  id: string;
  userId: string;
  planId: string;
  amount: number;
  accruedRewards: number;
  lastRewardAt: Date;
  status: string;
  endTime: number | undefined;
  claimedAt: number | undefined;
  returnedAmount: number | null;
  penalty: number | null;
  createdAt: number;
  lastRewardTime: number;
  planDetails?: StakingPlan;
}

interface RefundSummary {
  refundedStakesCount: number;
  refundedUsersCount: number;
  totalPrincipalRefunded: number;
  totalRewardsRefunded: number;
  totalCoinsRefunded: number;
}

interface StakingAppLocals {
  invalidatePublicSettingsCache?: () => void;
  [key: string]: unknown;
}

class StakingError extends Error {
  readonly code: string;

  constructor(message: string, code: string) {
    super(message);
    this.name = "StakingError";
    this.code = code;
  }
}

export class StakingManager {
  private readonly db: PrismaClient;
  readonly STAKING_PLANS: Record<string, StakingPlan>;
  private readonly REWARDS_INTERVAL_MS: number;

  constructor(db: PrismaClient, options: { startProcessor?: boolean } = {}) {
    this.db = db;

    // Define staking plans with increasing rates
    this.STAKING_PLANS = {
      flexible: {
        id: "flexible",
        name: "Flexible",
        apy: 15,
        minDuration: 0,
        penaltyPercent: 0,
        minAmount: 100,
      },
      bronze: {
        id: "bronze",
        name: "Bronze",
        apy: 25,
        minDuration: 7 * 24 * 60 * 60 * 1000,
        penaltyPercent: 20,
        minAmount: 250,
      },
      silver: {
        id: "silver",
        name: "Silver",
        apy: 40,
        minDuration: 14 * 24 * 60 * 60 * 1000,
        penaltyPercent: 30,
        minAmount: 500,
      },
      gold: {
        id: "gold",
        name: "Gold",
        apy: 60,
        minDuration: 30 * 24 * 60 * 60 * 1000,
        penaltyPercent: 40,
        minAmount: 1000,
      },
      platinum: {
        id: "platinum",
        name: "Platinum",
        apy: 80,
        minDuration: 60 * 24 * 60 * 60 * 1000,
        penaltyPercent: 50,
        minAmount: 2500,
      },
    };

    this.REWARDS_INTERVAL_MS = 24 * 60 * 60 * 1000;
    if (options.startProcessor !== false) {
      this.startDailyRewardsProcessor();
    }
  }

  startDailyRewardsProcessor(): void {
    setInterval(() => {
      this.processAllStakingRewards().catch((err: unknown) =>
        console.error(" Error processing daily rewards:", err),
      );
    }, this.REWARDS_INTERVAL_MS).unref();

    this.processAllStakingRewards().catch((err: unknown) =>
      console.error(" Error processing startup rewards:", err),
    );
  }

  async processAllStakingRewards(): Promise<void> {
    try {
      if (!(await isStakingEnabled(this.db))) {
        return;
      }

      const activeStakes = await this.db.stake.findMany({
        where: { status: "active" },
      });

      for (const stake of activeStakes) {
        try {
          const now = new Date();
          const lastRewardAt = new Date(stake.lastRewardAt);
          const timeSinceLastReward = now.getTime() - lastRewardAt.getTime();
          const daysElapsed = Math.floor(timeSinceLastReward / this.REWARDS_INTERVAL_MS);

          if (daysElapsed >= 1) {
            const plan = this.STAKING_PLANS[stake.planId];
            if (!plan) continue;

            const dailyRate = plan.apy / 365 / 100;
            const reward = stake.amount * dailyRate * daysElapsed;
            const nextLastRewardAt = new Date(
              lastRewardAt.getTime() + daysElapsed * this.REWARDS_INTERVAL_MS,
            );

            await this.db.stake.updateMany({
              where: { id: stake.id, status: "active", lastRewardAt: stake.lastRewardAt },
              data: {
                accruedRewards: { increment: reward },
                lastRewardAt: nextLastRewardAt,
              },
            });
          }
        } catch (err: unknown) {
          console.error(` Error processing rewards for stake ${stake.id}:`, err);
        }
      }
    } catch (err: unknown) {
      console.error(" Error getting active stakes:", err);
    }
  }

  async createStake(
    userId: string,
    planId: string,
    amount: number,
  ): Promise<{ stake: FormattedStake; balance: number }> {
    const plan = this.STAKING_PLANS[planId];
    if (!plan) {
      throw new StakingError("Invalid staking plan", "INVALID_PLAN");
    }

    if (!Number.isFinite(amount) || amount < plan.minAmount) {
      throw new StakingError(`Minimum stake amount is ${plan.minAmount} coins`, "INSUFFICIENT_AMOUNT");
    }

    const { updatedUser, stake } = await this.db.$transaction(async (tx) => {
      const debited = await tx.user.updateMany({
        where: { id: userId, coins: { gte: amount } },
        data: { coins: { decrement: amount } },
      });

      if (debited.count !== 1) {
        throw new StakingError("Insufficient balance", "INSUFFICIENT_BALANCE");
      }

      const nextUser = await tx.user.findUnique({
        where: { id: userId },
        select: { coins: true },
      });

      const createdStake = await tx.stake.create({
        data: {
          userId,
          planId,
          amount,
          status: "active",
          lastRewardAt: new Date(),
          endTime: plan.minDuration > 0 ? new Date(Date.now() + plan.minDuration) : null,
        },
      });

      return { updatedUser: nextUser, stake: createdStake };
    });

    await this.logWalletTransaction(userId, "stake_create", `Staked in ${plan.name}`, -amount, {
      stakeId: stake.id,
      planId,
      amount,
    });

    return {
      stake: {
        ...stake,
        createdAt: stake.createdAt.getTime(),
        lastRewardTime: stake.lastRewardAt.getTime(),
        claimedAt: stake.claimedAt?.getTime(),
        endTime: stake.endTime?.getTime(),
      },
      balance: updatedUser?.coins ?? 0,
    };
  }

  async claimStake(
    userId: string,
    stakeId: string,
  ): Promise<{ stake: FormattedStake; balance: number }> {
    const stake = await this.db.stake.findFirst({
      where: { id: stakeId, userId },
    });

    if (!stake) {
      throw new StakingError("Stake not found", "STAKE_NOT_FOUND");
    }

    if (stake.status !== "active") {
      throw new StakingError("Stake is not active", "STAKE_NOT_ACTIVE");
    }

    const plan = this.STAKING_PLANS[stake.planId];
    if (!plan) {
      throw new StakingError("Invalid staking plan", "INVALID_PLAN");
    }

    const now = new Date();
    const createdAtTime = stake.createdAt.getTime();
    const isEarlyWithdrawal =
      plan.minDuration > 0 && now.getTime() < createdAtTime + plan.minDuration;

    const lastRewardAt = new Date(stake.lastRewardAt);
    const unsettledDays = Math.max(
      0,
      Math.floor((now.getTime() - lastRewardAt.getTime()) / this.REWARDS_INTERVAL_MS),
    );
    const dailyRate = plan.apy / 365 / 100;
    const unsettledRewards = stake.amount * dailyRate * unsettledDays;
    const totalAccruedRewards = stake.accruedRewards + unsettledRewards;
    const nextLastRewardAt = new Date(
      lastRewardAt.getTime() + unsettledDays * this.REWARDS_INTERVAL_MS,
    );

    let totalReward = stake.amount + totalAccruedRewards;
    let penalty = 0;

    if (isEarlyWithdrawal) {
      penalty = stake.amount * (plan.penaltyPercent / 100);
      totalReward -= penalty;
    }

    const { updatedUser, updatedStake } = await this.db.$transaction(async (tx) => {
      const stakeUpdate = await tx.stake.updateMany({
        where: { id: stakeId, status: "active", lastRewardAt: stake.lastRewardAt },
        data: {
          status: "completed",
          claimedAt: now,
          accruedRewards: totalAccruedRewards,
          lastRewardAt: nextLastRewardAt,
          returnedAmount: Math.floor(totalReward),
          penalty,
        },
      });

      if (stakeUpdate.count === 0) {
        throw new StakingError("Stake is not active", "STAKE_NOT_ACTIVE");
      }

      const user = await tx.user.update({
        where: { id: userId },
        data: { coins: { increment: Math.floor(totalReward) } },
      });

      const completedStake = await tx.stake.findUnique({
        where: { id: stakeId },
      });

      if (!completedStake) {
        throw new StakingError("Stake not found", "STAKE_NOT_FOUND");
      }

      return { updatedUser: user, updatedStake: completedStake };
    });

    await this.logWalletTransaction(
      userId,
      "stake_claim",
      `Claimed Stake (Reward: ${totalAccruedRewards.toFixed(2)})`,
      Math.floor(totalReward),
      {
        stakeId,
        amount: stake.amount,
        rewards: totalAccruedRewards,
        penalty,
        totalReturned: totalReward,
      },
    );

    return {
      stake: {
        ...updatedStake,
        createdAt: updatedStake.createdAt.getTime(),
        lastRewardTime: updatedStake.lastRewardAt.getTime(),
        claimedAt: updatedStake.claimedAt?.getTime(),
        endTime: updatedStake.endTime?.getTime(),
      },
      balance: updatedUser.coins,
    };
  }

  async getUserStakes(userId: string): Promise<FormattedStake[]> {
    const stakes = await this.db.stake.findMany({
      where: { userId },
    });

    return stakes.map((stake) => {
      const plan = this.STAKING_PLANS[stake.planId];
      return {
        ...stake,
        createdAt: stake.createdAt.getTime(),
        lastRewardTime: stake.lastRewardAt.getTime(),
        endTime: stake.endTime?.getTime(),
        claimedAt: stake.claimedAt?.getTime(),
        planDetails: plan,
      };
    });
  }

  async getAvailablePlans(): Promise<Record<string, StakingPlan>> {
    return this.STAKING_PLANS;
  }

  async getStakingSummary(userId: string) {
    const stakes = await this.db.stake.findMany({
      where: { userId },
    });

    const user = await this.db.user.findUnique({
      where: { id: userId },
      select: { coins: true },
    });

    const activeStakes = stakes.filter((s) => s.status === "active");
    const totalStaked = activeStakes.reduce((sum, stake) => sum + stake.amount, 0);
    const totalRewards = activeStakes.reduce((sum, stake) => sum + stake.accruedRewards, 0);

    return {
      totalStaked,
      totalRewards,
      activeStakesCount: activeStakes.length,
      totalStakesCount: stakes.length,
      availableBalance: user?.coins ?? 0,
    };
  }

  async refundAllActiveStakes(): Promise<RefundSummary> {
    const activeStakes = await this.db.stake.findMany({
      where: { status: "active" },
      orderBy: { createdAt: "asc" },
    });

    let refundedStakesCount = 0;
    const refundedUserIds = new Set<string>();
    let totalPrincipalRefunded = 0;
    let totalRewardsRefunded = 0;
    let totalCoinsRefunded = 0;
    const now = new Date();

    for (const stake of activeStakes) {
      const accruedRewards = Number(stake.accruedRewards || 0);
      const refundAmount = Math.max(stake.amount, Math.floor(stake.amount + accruedRewards));

      const refunded = await this.db.$transaction(async (tx) => {
        const stakeUpdate = await tx.stake.updateMany({
          where: { id: stake.id, status: "active" },
          data: {
            status: "cancelled",
            claimedAt: now,
            returnedAmount: refundAmount,
            penalty: 0,
          },
        });

        if (stakeUpdate.count === 0) {
          return false;
        }

        await tx.user.update({
          where: { id: stake.userId },
          data: { coins: { increment: refundAmount } },
        });

        await tx.transaction.create({
          data: {
            userId: stake.userId,
            type: "stake_refund",
            amount: refundAmount,
            description: `Saving disabled refund (${stake.amount} staked + ${Math.max(0, refundAmount - stake.amount)} rewards)`,
            details: JSON.stringify({
              stakeId: stake.id,
              planId: stake.planId,
              amount: stake.amount,
              rewards: accruedRewards,
              penalty: 0,
              totalReturned: refundAmount,
              reason: "staking_disabled",
            }),
          },
        });

        return true;
      });

      if (!refunded) continue;

      refundedStakesCount += 1;
      refundedUserIds.add(stake.userId);
      totalPrincipalRefunded += stake.amount;
      totalCoinsRefunded += refundAmount;
      totalRewardsRefunded += Math.max(0, refundAmount - stake.amount);

      try {
        await this.db.notification.create({
          data: {
            userId: stake.userId,
            action: "staking:disabled_refund",
            name: `Saving disabled: ${refundAmount.toLocaleString()} coins refunded to your wallet`,
          },
        });
      } catch (err: unknown) {
        console.error("[STAKING] Error creating refund notification:", err);
      }
    }

    return {
      refundedStakesCount,
      refundedUsersCount: refundedUserIds.size,
      totalPrincipalRefunded,
      totalRewardsRefunded,
      totalCoinsRefunded,
    };
  }

  async logWalletTransaction(
    userId: string,
    type: string,
    description: string,
    amount: number,
    details: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.db.transaction.create({
        data: {
          userId,
          type,
          amount,
          description,
          details: JSON.stringify(details),
        },
      });
    } catch (err: unknown) {
      console.error("[STAKING] Error logging transaction:", err);
    }
  }
}

export function load(app: Application, db: PrismaClient): void {
  const stakingManager = new StakingManager(db);
  const authz = createAuthz(db);

  // Get available staking plans
  app.get("/api/staking/plans", validate(schemas.emptyPayload, "query"), async (_req: Request, res: Response) => {
    try {
      const plans = await stakingManager.getAvailablePlans();
      res.json(plans);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("[API] [STAKING] Error getting plans:", error);
      res.status(500).json({ error: "Internal server error", message });
    }
  });

  // Get user's stakes
  app.get("/api/staking/stakes", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    try {
      const authReq = req as unknown as AuthzRequest;
      if (!authz.hasUserSession(authReq)) {
        return res.status(401).json({ error: "Unauthorized" });
      }

      const sessionUser = authz.getSessionUser(authReq);
      if (!sessionUser?.id) {
        return res.status(401).json({ error: "Unauthorized" });
      }
      const stakes = await stakingManager.getUserStakes(String(sessionUser.id));
      res.json(stakes);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("[API] [STAKING] Error getting stakes:", error);
      res.status(500).json({ error: "Internal server error", message });
    }
  });

  // Get user's staking summary
  app.get("/api/staking/summary", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    try {
      const authReq = req as unknown as AuthzRequest;
      if (!authz.hasUserSession(authReq)) {
        return res.status(401).json({ error: "Unauthorized" });
      }

      const sessionUser = authz.getSessionUser(authReq);
      if (!sessionUser?.id) {
        return res.status(401).json({ error: "Unauthorized" });
      }
      const [summary, enabled] = await Promise.all([
        stakingManager.getStakingSummary(String(sessionUser.id)),
        isStakingEnabled(db),
      ]);
      res.json({ ...summary, enabled });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("[API] [STAKING] Error getting summary:", error);
      res.status(500).json({ error: "Internal server error", message });
    }
  });

  // Create a new stake
  app.post(
    "/api/staking/stakes",
    authz.requireSession,
    requireTosAcceptance,
    validate(schemas.stakingCreate),
    async (req: Request, res: Response) => {
    try {
      const authReq = req as unknown as AuthzRequest;
      if (!authz.hasUserSession(authReq)) {
        return res.status(401).json({ error: "Unauthorized" });
      }

      if (!(await isStakingEnabled(db))) {
        return res.status(403).json({
          error: "Saving is currently disabled by the administrator",
          code: "STAKING_DISABLED",
        });
      }

      const sessionUser = authz.getSessionUser(authReq);
      if (!sessionUser?.id) {
        return res.status(401).json({ error: "Unauthorized" });
      }
      const { planId, amount } = req.body as { planId: string; amount: string | number };
      const numericAmount = typeof amount === "number" ? amount : Number.parseFloat(amount);

      const result = await stakingManager.createStake(String(sessionUser.id), planId, numericAmount);

      res.json({
        success: true,
        stake: result.stake,
        balance: result.balance,
      });
    } catch (error: unknown) {
      if (error instanceof StakingError) {
        return res.status(400).json({ error: error.message, code: error.code });
      }
      console.error(" Error creating stake:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Claim a stake
  app.post(
    "/api/staking/stakes/:stakeId/claim",
    validate(schemas.stakeIdParam, "params"),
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
        const stakeId = String(req.params.stakeId);

        const result = await stakingManager.claimStake(String(sessionUser.id), stakeId);

        res.json({
          success: true,
          stake: result.stake,
          balance: result.balance,
        });
      } catch (error: unknown) {
        if (error instanceof StakingError) {
          return res.status(400).json({ error: error.message, code: error.code });
        }
        console.error(" Error claiming stake:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // Get staking transaction history
  app.get("/api/staking/history", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    try {
      const authReq = req as unknown as AuthzRequest;
      if (!authz.hasUserSession(authReq)) {
        return res.status(401).json({ error: "Unauthorized" });
      }

      const sessionUser = authz.getSessionUser(authReq);
      if (!sessionUser?.id) {
        return res.status(401).json({ error: "Unauthorized" });
      }
      const transactions = await db.transaction.findMany({
        where: {
          userId: String(sessionUser.id),
          type: { in: ["stake_create", "stake_claim", "stake_refund"] },
        },
        orderBy: { createdAt: "desc" },
      });

      res.json(
        transactions.map((txn) => ({
          id: txn.id,
          userId: txn.userId,
          type: txn.type,
          details: JSON.parse(txn.details || "{}") as Record<string, unknown>,
          amount: txn.amount,
          timestamp: txn.createdAt.getTime(),
        })),
      );
    } catch (error: unknown) {
      console.error(" Error getting history:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Get projected earnings for a potential stake
  app.get("/api/staking/calculate", validate(schemas.stakingCalcQuery, "query"), async (req: Request, res: Response) => {
    try {
      const planId = typeof req.query.planId === "string" ? req.query.planId : "";
      const amountRaw = typeof req.query.amount === "string" ? req.query.amount : "";
      const durationRaw = typeof req.query.duration === "string" ? req.query.duration : "";

      if (!planId || !amountRaw) {
        return res.status(400).json({ error: "Missing required parameters", code: "MISSING_PARAMS" });
      }

      const plan = stakingManager.STAKING_PLANS[planId];
      if (!plan) {
        return res.status(400).json({ error: "Invalid plan", code: "INVALID_PLAN" });
      }

      const numericAmount = Number.parseFloat(amountRaw);
      if (Number.isNaN(numericAmount) || numericAmount < plan.minAmount) {
        return res.status(400).json({
          error: `Minimum amount is ${plan.minAmount}`,
          code: "INVALID_AMOUNT",
        });
      }

      const parsedDuration = Number.parseInt(durationRaw, 10);
      const durationDays = Number.isNaN(parsedDuration) || parsedDuration <= 0 ? 30 : parsedDuration;
      const dailyRate = plan.apy / 365 / 100;
      const projectedRewards = numericAmount * dailyRate * durationDays;
      const totalReturn = numericAmount + projectedRewards;

      res.json({
        plan,
        initialAmount: numericAmount,
        durationDays,
        projectedRewards,
        totalReturn,
        dailyReward: numericAmount * dailyRate,
        monthlyReward: numericAmount * dailyRate * 30,
        yearlyReward: numericAmount * (plan.apy / 100),
      });
    } catch (error: unknown) {
      console.error(" Error calculating earnings:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Get staking config and active stats (admin only)
  app.get("/api/admin/staking/config", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    try {
      const authReq = req as unknown as AuthzRequest;
      if (!(await authz.hasPermission(authReq, "admin.settings.manage"))) {
        return res.status(403).json({ error: "Forbidden" });
      }

      const [config, activeStakes] = await Promise.all([
        getStakingConfig(db),
        db.stake.findMany({
          where: { status: "active" },
          select: { userId: true, amount: true, accruedRewards: true },
        }),
      ]);

      const activeUsers = new Set(activeStakes.map((s) => s.userId));
      const totalStakedCoins = activeStakes.reduce((sum, s) => sum + (s.amount || 0), 0);
      const totalAccruedRewards = activeStakes.reduce(
        (sum, s) => sum + (s.accruedRewards || 0),
        0,
      );

      res.json({
        enabled: config.enabled,
        activeStakesCount: activeStakes.length,
        activeUsersCount: activeUsers.size,
        totalStakedCoins,
        totalAccruedRewards,
      });
    } catch (error: unknown) {
      console.error(" Error getting staking config:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Enable/disable saving/staking; disabling refunds all active stakes without penalty (admin only)
  app.post(
    "/api/admin/staking/config",
    adminWriteRateLimit,
    validate(schemas.stakingConfigUpdate),
    async (req: Request, res: Response) => {
      try {
        const authReq = req as unknown as AuthzRequest;
        if (!(await authz.hasPermission(authReq, "admin.settings.manage"))) {
          return res.status(403).json({ error: "Forbidden" });
        }

        const { enabled } = req.body as { enabled: boolean };
        const previous = await getStakingConfig(db);

        // Persist disabled state first so new stakes cannot be created during the refund sweep
        const updatedConfig = await setStakingConfig(db, { enabled });
        const locals = app.locals as StakingAppLocals | undefined;
        if (typeof locals?.invalidatePublicSettingsCache === "function") {
          locals.invalidatePublicSettingsCache();
        }

        let refundSummary: RefundSummary | null = null;
        if (!updatedConfig.enabled) {
          refundSummary = await stakingManager.refundAllActiveStakes();
          const actor = authz.getSessionUser(authReq)?.username || "Admin";
          log(
            "staking disabled",
            `${actor} disabled Saving/Staking and refunded ${refundSummary.totalCoinsRefunded} coins across ${refundSummary.refundedStakesCount} stake(s) for ${refundSummary.refundedUsersCount} user(s).`,
          );
        } else if (!previous.enabled && updatedConfig.enabled) {
          const actor = authz.getSessionUser(authReq)?.username || "Admin";
          log("staking enabled", `${actor} enabled Saving/Staking.`);
        }

        res.json({
          success: true,
          config: updatedConfig,
          refundSummary,
        });
      } catch (error: unknown) {
        console.error(" Error updating staking config:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // Get active staking users (admin only)
  app.get("/api/admin/staking/active-users", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    try {
      const authReq = req as unknown as AuthzRequest;
      if (
        !authz.hasUserSession(authReq) ||
        !authz.hasPanelSession(authReq) ||
        !(await authz.getAdminStatus(authReq))
      ) {
        return res.status(403).json({ error: "Forbidden" });
      }

      const activeStakes = await db.stake.findMany({
        where: { status: "active" },
        distinct: ["userId"],
        select: { userId: true },
      });

      const activeUsers = activeStakes.map((s) => s.userId);
      res.json({ activeUsers });
    } catch (error: unknown) {
      console.error(" Error getting active users:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });
}
