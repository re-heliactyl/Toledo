const fs = require("fs");
const loadConfig = require("../handlers/config.js");
const settings = loadConfig("./config.toml");
const { validate, schemas } = require('../handlers/validate');
const createAuthz = require('../handlers/authz');
const { adminWriteRateLimit } = require('../handlers/rateLimit');
const log = require('../handlers/log');
const { getStakingConfig, setStakingConfig, isStakingEnabled } = require('../handlers/stakingConfig');

const HeliactylModule = {
  "name": "Staking",
  "version": "1.1.0",
  "api_level": 4,
  "target_platform": "11.0.0",
  "description": "Core module",
  "author": {
    "name": "Matt James",
    "email": "me@ether.pizza",
    "url": "https://ether.pizza"
  },
  "contributors": [
    {
      "name": "aachul123",
      "email": "ludo@overnode.fr",
      "url": "https://achul123.pages.dev/"
    }
  ],
  "dependencies": [],
  "permissions": [],
  "routes": [],
  "config": {},
  "hooks": [],
  "tags": ['core'],
  "license": "MIT"
};

module.exports.HeliactylModule = HeliactylModule;

class StakingError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'StakingError';
    this.code = code;
  }
}

class StakingManager {
  constructor(db) {
    this.db = db;

    // Define staking plans with increasing rates
    this.STAKING_PLANS = {
      flexible: {
        id: 'flexible',
        name: 'Flexible',
        apy: 15, // 15% APY
        minDuration: 0, // No minimum duration
        penaltyPercent: 0, // No penalty
        minAmount: 100
      },
      bronze: {
        id: 'bronze',
        name: 'Bronze',
        apy: 25, // 25% APY
        minDuration: 7 * 24 * 60 * 60 * 1000, // 7 days in ms
        penaltyPercent: 20, // 20% penalty for early withdrawal
        minAmount: 250
      },
      silver: {
        id: 'silver',
        name: 'Silver',
        apy: 40, // 40% APY
        minDuration: 14 * 24 * 60 * 60 * 1000, // 14 days in ms
        penaltyPercent: 30, // 30% penalty for early withdrawal
        minAmount: 500
      },
      gold: {
        id: 'gold',
        name: 'Gold',
        apy: 60, // 60% APY
        minDuration: 30 * 24 * 60 * 60 * 1000, // 30 days in ms
        penaltyPercent: 40, // 40% penalty for early withdrawal
        minAmount: 1000
      },
      platinum: {
        id: 'platinum',
        name: 'Platinum',
        apy: 80, // 80% APY
        minDuration: 60 * 24 * 60 * 60 * 1000, // 60 days in ms
        penaltyPercent: 50, // 50% penalty for early withdrawal
        minAmount: 2500
      }
    };

    // Create scheduled rewards processor
    this.REWARDS_INTERVAL_MS = 24 * 60 * 60 * 1000; // Process rewards daily
    this.startDailyRewardsProcessor();
  }

  startDailyRewardsProcessor() {
    // Process rewards for all active stakes daily
    setInterval(() => {
      this.processAllStakingRewards()
        .catch(err => console.error(' Error processing daily rewards:', err));
    }, this.REWARDS_INTERVAL_MS);

    // Also process immediately on startup
    this.processAllStakingRewards()
      .catch(err => console.error(' Error processing startup rewards:', err));
  }

  async processAllStakingRewards() {
    try {
      if (!(await isStakingEnabled(this.db))) {
        return;
      }

      // Get all active stakes
      const activeStakes = await this.db.stake.findMany({
        where: { status: 'active' }
      });

      for (const stake of activeStakes) {
        try {
          const now = new Date();
          const lastRewardAt = new Date(stake.lastRewardAt);
          const timeSinceLastReward = now.getTime() - lastRewardAt.getTime();

          // Only process if at least a day has passed since last reward
          if (timeSinceLastReward >= 24 * 60 * 60 * 1000) {
            // Calculate daily rewards (APY / 365)
            const plan = this.STAKING_PLANS[stake.planId];
            if (!plan) continue;
            
            const dailyRate = plan.apy / 365 / 100;
            const dailyReward = stake.amount * dailyRate;

            // Update stake with new rewards
            await this.db.stake.update({
              where: { id: stake.id },
              data: {
                accruedRewards: { increment: dailyReward },
                lastRewardAt: now
              }
            });
          }
        } catch (err) {
          console.error(` Error processing rewards for stake ${stake.id}:`, err);
        }
      }
    } catch (err) {
      console.error(' Error getting active stakes:', err);
    }
  }

  async createStake(userId, planId, amount) {
    // Validate plan
    const plan = this.STAKING_PLANS[planId];
    if (!plan) {
      throw new StakingError('Invalid staking plan', 'INVALID_PLAN');
    }

    // Validate amount
    if (!Number.isFinite(amount) || amount < plan.minAmount) {
      throw new StakingError(`Minimum stake amount is ${plan.minAmount} coins`, 'INSUFFICIENT_AMOUNT');
    }

    // Check user balance and create stake atomically inside a transaction
    const { updatedUser, stake } = await this.db.$transaction(async (tx) => {
      const debited = await tx.user.updateMany({
        where: { id: userId, coins: { gte: amount } },
        data: { coins: { decrement: amount } }
      });

      if (debited.count !== 1) {
        throw new StakingError('Insufficient balance', 'INSUFFICIENT_BALANCE');
      }

      const nextUser = await tx.user.findUnique({
        where: { id: userId },
        select: { coins: true }
      });

      const createdStake = await tx.stake.create({
        data: {
          userId,
          planId,
          amount,
          status: 'active',
          lastRewardAt: new Date(),
          endTime: plan.minDuration > 0 ? new Date(Date.now() + plan.minDuration) : null
        }
      });

      return { updatedUser: nextUser, stake: createdStake };
    });

    // Log wallet transaction
    await this.logWalletTransaction(userId, 'stake_create', `Staked in ${plan.name}`, -amount, {
      stakeId: stake.id,
      planId,
      amount
    });
    
    return {
      stake: {
        ...stake,
        createdAt: stake.createdAt.getTime(),
        lastRewardTime: stake.lastRewardAt.getTime(),
        endTime: stake.endTime?.getTime()
      },
      balance: updatedUser.coins
    };
  }

  async claimStake(userId, stakeId) {
    const stake = await this.db.stake.findFirst({
      where: { id: stakeId, userId }
    });

    if (!stake) {
      throw new StakingError('Stake not found', 'STAKE_NOT_FOUND');
    }

    if (stake.status !== 'active') {
      throw new StakingError('Stake is not active', 'STAKE_NOT_ACTIVE');
    }

    // Calculate if early withdrawal
    const plan = this.STAKING_PLANS[stake.planId];
    const createdAtTime = stake.createdAt.getTime();
    const isEarlyWithdrawal = plan.minDuration > 0 &&
      Date.now() < createdAtTime + plan.minDuration;

    // Calculate total amount to return to user
    let totalReward = stake.amount + stake.accruedRewards;
    let penalty = 0;

    if (isEarlyWithdrawal) {
      penalty = stake.amount * (plan.penaltyPercent / 100);
      totalReward -= penalty;
    }

    // Update status and balance in transaction
    const { updatedUser, updatedStake } = await this.db.$transaction(async (tx) => {
      const stakeUpdate = await tx.stake.updateMany({
        where: { id: stakeId, status: 'active' },
        data: {
          status: 'completed',
          claimedAt: new Date(),
          returnedAmount: Math.floor(totalReward),
          penalty
        }
      });

      if (stakeUpdate.count === 0) {
        throw new StakingError('Stake is not active', 'STAKE_NOT_ACTIVE');
      }

      const user = await tx.user.update({
        where: { id: userId },
        data: { coins: { increment: Math.floor(totalReward) } }
      });

      const completedStake = await tx.stake.findUnique({
        where: { id: stakeId }
      });

      return { updatedUser: user, updatedStake: completedStake };
    });

    // Log wallet transaction
    await this.logWalletTransaction(userId, 'stake_claim', `Claimed Stake (Reward: ${stake.accruedRewards.toFixed(2)})`, Math.floor(totalReward), {
      stakeId,
      amount: stake.amount,
      rewards: stake.accruedRewards,
      penalty,
      totalReturned: totalReward
    });

    return {
      stake: {
        ...updatedStake,
        createdAt: updatedStake.createdAt.getTime(),
        lastRewardTime: updatedStake.lastRewardAt.getTime(),
        claimedAt: updatedStake.claimedAt?.getTime(),
        endTime: updatedStake.endTime?.getTime()
      },
      balance: updatedUser.coins
    };
  }

  async getUserStakes(userId) {
    const stakes = await this.db.stake.findMany({
      where: { userId }
    });

    return stakes.map(stake => {
      const plan = this.STAKING_PLANS[stake.planId];
      return {
        ...stake,
        createdAt: stake.createdAt.getTime(),
        lastRewardTime: stake.lastRewardAt.getTime(),
        endTime: stake.endTime?.getTime(),
        claimedAt: stake.claimedAt?.getTime(),
        planDetails: plan
      };
    });
  }

  async getAvailablePlans() {
    return this.STAKING_PLANS;
  }

  async getStakingSummary(userId) {
    const stakes = await this.db.stake.findMany({
      where: { userId }
    });

    const user = await this.db.user.findUnique({
      where: { id: userId },
      select: { coins: true }
    });

    const activeStakes = stakes.filter(s => s.status === 'active');
    const totalStaked = activeStakes.reduce((sum, stake) => sum + stake.amount, 0);
    const totalRewards = activeStakes.reduce((sum, stake) => sum + stake.accruedRewards, 0);

    return {
      totalStaked,
      totalRewards,
      activeStakesCount: activeStakes.length,
      totalStakesCount: stakes.length,
      availableBalance: user?.coins ?? 0
    };
  }

  async refundAllActiveStakes() {
    const activeStakes = await this.db.stake.findMany({
      where: { status: 'active' },
      orderBy: { createdAt: 'asc' }
    });

    let refundedStakesCount = 0;
    const refundedUserIds = new Set();
    let totalPrincipalRefunded = 0;
    let totalRewardsRefunded = 0;
    let totalCoinsRefunded = 0;
    const now = new Date();

    for (const stake of activeStakes) {
      const accruedRewards = Number(stake.accruedRewards || 0);
      const refundAmount = Math.max(stake.amount, Math.floor(stake.amount + accruedRewards));

      const refunded = await this.db.$transaction(async (tx) => {
        const stakeUpdate = await tx.stake.updateMany({
          where: { id: stake.id, status: 'active' },
          data: {
            status: 'cancelled',
            claimedAt: now,
            returnedAmount: refundAmount,
            penalty: 0
          }
        });

        if (stakeUpdate.count === 0) {
          return false;
        }

        await tx.user.update({
          where: { id: stake.userId },
          data: { coins: { increment: refundAmount } }
        });

        await tx.transaction.create({
          data: {
            userId: stake.userId,
            type: 'stake_refund',
            amount: refundAmount,
            description: `Saving disabled refund (${stake.amount} staked + ${Math.max(0, refundAmount - stake.amount)} rewards)`,
            details: JSON.stringify({
              stakeId: stake.id,
              planId: stake.planId,
              amount: stake.amount,
              rewards: accruedRewards,
              penalty: 0,
              totalReturned: refundAmount,
              reason: 'staking_disabled'
            })
          }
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
            action: 'staking:disabled_refund',
            name: `Saving disabled: ${refundAmount.toLocaleString()} coins refunded to your wallet`
          }
        });
      } catch (err) {
        console.error('[STAKING] Error creating refund notification:', err);
      }
    }

    return {
      refundedStakesCount,
      refundedUsersCount: refundedUserIds.size,
      totalPrincipalRefunded,
      totalRewardsRefunded,
      totalCoinsRefunded
    };
  }

  async logWalletTransaction(userId, type, description, amount, details) {
    try {
      await this.db.transaction.create({
        data: {
          userId,
          type,
          amount,
          description,
          details: JSON.stringify(details)
        }
      });
    } catch (err) {
      console.error('[STAKING] Error logging transaction:', err);
    }
  }
}

module.exports.load = function (app, db) {
  const stakingManager = new StakingManager(db);
  const authz = createAuthz(db);

  // ==== API ENDPOINTS ====

  // Get available staking plans
  app.get('/api/staking/plans', validate(schemas.emptyPayload, 'query'), async (req, res) => {
    try {
      const plans = await stakingManager.getAvailablePlans();
      res.json(plans);
    } catch (error) {
      console.error('[API] [STAKING] Error getting plans:', error);
      res.status(500).json({ error: 'Internal server error', message: error.message });
    }
  });

  // Get user's stakes
  app.get('/api/staking/stakes', validate(schemas.emptyPayload, 'query'), async (req, res) => {
    try {
      if (!authz.hasUserSession(req)) return res.status(401).json({ error: 'Unauthorized' });

      const userId = authz.getSessionUser(req).id;
      const stakes = await stakingManager.getUserStakes(userId);
      res.json(stakes);
    } catch (error) {
      console.error('[API] [STAKING] Error getting stakes:', error);
      res.status(500).json({ error: 'Internal server error', message: error.message });
    }
  });

  // Get user's staking summary
  app.get('/api/staking/summary', validate(schemas.emptyPayload, 'query'), async (req, res) => {
    try {
      if (!authz.hasUserSession(req)) return res.status(401).json({ error: 'Unauthorized' });

      const userId = authz.getSessionUser(req).id;
      const [summary, enabled] = await Promise.all([
        stakingManager.getStakingSummary(userId),
        isStakingEnabled(db)
      ]);
      res.json({ ...summary, enabled });
    } catch (error) {
      console.error('[API] [STAKING] Error getting summary:', error);
      res.status(500).json({ error: 'Internal server error', message: error.message });
    }
  });

  // Create a new stake
  app.post('/api/staking/stakes', validate(schemas.stakingCreate), async (req, res) => {
    try {
      if (!authz.hasUserSession(req)) return res.status(401).json({ error: 'Unauthorized' });

      if (!(await isStakingEnabled(db))) {
        return res.status(403).json({
          error: 'Saving is currently disabled by the administrator',
          code: 'STAKING_DISABLED'
        });
      }

      const userId = authz.getSessionUser(req).id;
      const { planId, amount } = req.body;
      const numericAmount = parseFloat(amount);

      const result = await stakingManager.createStake(userId, planId, numericAmount);

      res.json({
        success: true,
        stake: result.stake,
        balance: result.balance
      });
    } catch (error) {
      if (error instanceof StakingError) {
        return res.status(400).json({ error: error.message, code: error.code });
      }
      console.error(' Error creating stake:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Claim a stake
  app.post('/api/staking/stakes/:stakeId/claim', validate(schemas.stakeIdParam, 'params'), async (req, res) => {
    try {
      if (!authz.hasUserSession(req)) return res.status(401).json({ error: 'Unauthorized' });

      const userId = authz.getSessionUser(req).id;
      const { stakeId } = req.params;

      const result = await stakingManager.claimStake(userId, stakeId);

      res.json({
        success: true,
        stake: result.stake,
        balance: result.balance
      });
    } catch (error) {
      if (error instanceof StakingError) {
        return res.status(400).json({ error: error.message, code: error.code });
      }
      console.error(' Error claiming stake:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Get staking transaction history
  app.get('/api/staking/history', validate(schemas.emptyPayload, 'query'), async (req, res) => {
    try {
      if (!authz.hasUserSession(req)) return res.status(401).json({ error: 'Unauthorized' });

      const userId = authz.getSessionUser(req).id;
      const transactions = await db.transaction.findMany({
        where: {
          userId,
          type: { in: ['stake_create', 'stake_claim', 'stake_refund'] }
        },
        orderBy: { createdAt: 'desc' }
      });

      res.json(transactions.map(txn => ({
        id: txn.id,
        userId: txn.userId,
        type: txn.type,
        details: JSON.parse(txn.details),
        amount: txn.amount,
        timestamp: txn.createdAt.getTime()
      })));
    } catch (error) {
      console.error(' Error getting history:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Get projected earnings for a potential stake
  app.get('/api/staking/calculate', validate(schemas.stakingCalcQuery, 'query'), async (req, res) => {
    try {
      const { planId, amount, duration } = req.query;

      if (!planId || !amount) {
        return res.status(400).json({ error: 'Missing required parameters', code: 'MISSING_PARAMS' });
      }

      const plan = stakingManager.STAKING_PLANS[planId];
      if (!plan) {
        return res.status(400).json({ error: 'Invalid plan', code: 'INVALID_PLAN' });
      }

      const numericAmount = parseFloat(amount);
      if (isNaN(numericAmount) || numericAmount < plan.minAmount) {
        return res.status(400).json({
          error: `Minimum amount is ${plan.minAmount}`,
          code: 'INVALID_AMOUNT'
        });
      }

      // Calculate projected earnings
      const durationDays = parseInt(duration) || 30; // Default to 30 days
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
        yearlyReward: numericAmount * (plan.apy / 100)
      });
    } catch (error) {
      console.error(' Error calculating earnings:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Get staking config and active stats (admin only)
  app.get('/api/admin/staking/config', validate(schemas.emptyPayload, 'query'), async (req, res) => {
    try {
      if (!await authz.hasPermission(req, 'admin.settings.manage')) {
        return res.status(403).json({ error: 'Forbidden' });
      }

      const [config, activeStakes] = await Promise.all([
        getStakingConfig(db),
        db.stake.findMany({
          where: { status: 'active' },
          select: { userId: true, amount: true, accruedRewards: true }
        })
      ]);

      const activeUsers = new Set(activeStakes.map((s) => s.userId));
      const totalStakedCoins = activeStakes.reduce((sum, s) => sum + (s.amount || 0), 0);
      const totalAccruedRewards = activeStakes.reduce((sum, s) => sum + (s.accruedRewards || 0), 0);

      res.json({
        enabled: config.enabled,
        activeStakesCount: activeStakes.length,
        activeUsersCount: activeUsers.size,
        totalStakedCoins,
        totalAccruedRewards
      });
    } catch (error) {
      console.error(' Error getting staking config:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Enable/disable saving/staking; disabling refunds all active stakes without penalty (admin only)
  app.post('/api/admin/staking/config', adminWriteRateLimit, validate(schemas.stakingConfigUpdate), async (req, res) => {
    try {
      if (!await authz.hasPermission(req, 'admin.settings.manage')) {
        return res.status(403).json({ error: 'Forbidden' });
      }

      const { enabled } = req.body;
      const previous = await getStakingConfig(db);

      // Persist disabled state first so new stakes cannot be created during the refund sweep
      const updatedConfig = await setStakingConfig(db, { enabled });
      if (typeof app.locals?.invalidatePublicSettingsCache === 'function') {
        app.locals.invalidatePublicSettingsCache();
      }

      let refundSummary = null;
      if (!updatedConfig.enabled) {
        refundSummary = await stakingManager.refundAllActiveStakes();
        const actor = authz.getSessionUser(req)?.username || 'Admin';
        log(
          'staking disabled',
          `${actor} disabled Saving/Staking and refunded ${refundSummary.totalCoinsRefunded} coins across ${refundSummary.refundedStakesCount} stake(s) for ${refundSummary.refundedUsersCount} user(s).`
        );
      } else if (!previous.enabled && updatedConfig.enabled) {
        const actor = authz.getSessionUser(req)?.username || 'Admin';
        log('staking enabled', `${actor} enabled Saving/Staking.`);
      }

      res.json({
        success: true,
        config: updatedConfig,
        refundSummary
      });
    } catch (error) {
      console.error(' Error updating staking config:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Get active staking users (admin only)
  app.get('/api/admin/staking/active-users', validate(schemas.emptyPayload, 'query'), async (req, res) => {
    try {
      if (!authz.hasUserSession(req) || !authz.hasPanelSession(req) || !await authz.getAdminStatus(req)) {
        return res.status(403).json({ error: 'Forbidden' });
      }

      const activeStakes = await db.stake.findMany({
        where: { status: 'active' },
        distinct: ['userId'],
        select: { userId: true }
      });
      
      const activeUsers = activeStakes.map(s => s.userId);
      res.json({ activeUsers });
    } catch (error) {
      console.error(' Error getting active users:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });
};
