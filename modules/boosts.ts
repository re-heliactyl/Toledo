import type { Application, NextFunction, Request, Response } from "express";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import loadConfig from "../handlers/config.ts";
import getPteroUser from "../handlers/getPteroUser.ts";
import { validate, schemas } from "../handlers/validate.ts";
import createAuthz, { type AuthzRequest } from "../handlers/authz.ts";
import {
  skyport,
  adaptApplicationServer,
  extractSkyportError,
} from "../handlers/skyportRuntime.ts";

const settings = loadConfig("./config.toml");

export const HeliactylModule = {
  name: "Boosts",
  version: "1.1.1",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Server resource boosts integrated with Skyport Panel v1",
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

interface BoostSettings {
  api?: {
    client?: {
      coins?: {
        boosts?: {
          enabled?: boolean;
        };
      };
      packages?: {
        default?: string;
        list?: Record<string, { ram?: number; disk?: number; cpu?: number }>;
      };
    };
  };
}

interface BoostLimits {
  memory: number;
  cpu: number;
  disk: number;
}

interface BoostTypeConfig {
  id: string;
  name: string;
  description: string;
  resourceMultiplier: {
    ram: number;
    cpu: number;
    disk: number;
  };
  prices: Record<string, number>;
  icon: string;
}

interface ServerAttributesForBoost {
  name?: string;
  limits: BoostLimits;
}

interface ApplyBoostOptions {
  skipCharge?: boolean;
}

interface FormattedActiveBoost {
  id: string;
  userId: string;
  serverId: string;
  serverName: string | null;
  boostType: string;
  duration: string;
  durationMs: number;
  price: number;
  status: string;
  scheduledFor: Date | null;
  appliedAt: number | undefined;
  expiresAt: number | undefined;
  memoryDelta: number;
  cpuDelta: number;
  diskDelta: number;
  initialLimits: string | null;
  createdAt: Date;
  appliedChange: BoostLimits;
  initialResources: BoostLimits;
  boostedResources?: BoostLimits;
}

interface FormattedScheduledBoost {
  id: string;
  userId: string;
  serverId: string;
  serverName: string | null;
  boostType: string;
  duration: string;
  durationMs: number;
  price: number;
  status: string;
  scheduledFor: Date | null;
  appliedAt: Date | null;
  expiresAt: Date | null;
  memoryDelta: number;
  cpuDelta: number;
  diskDelta: number;
  initialLimits: string | null;
  createdAt: number;
  scheduledTime: number;
}

interface BoostActivityDetails {
  boostType?: string;
  duration?: string;
  expiresAt?: number | Date | null;
  price?: number;
  additionalDuration?: string;
  newExpiresAt?: number;
  scheduledTime?: number;
  refundAmount?: number;
  resources?: BoostLimits;
  [key: string]: unknown;
}

interface ResourceDeltaAccumulator {
  ram: number;
  disk: number;
  cpu: number;
}

function getTypedSettings(): BoostSettings {
  return settings as unknown as BoostSettings;
}

function parseLimits(raw: string | null | undefined): BoostLimits {
  if (!raw) return { memory: 0, cpu: 0, disk: 0 };
  try {
    const parsed = JSON.parse(raw) as Partial<BoostLimits>;
    return {
      memory: Number(parsed.memory) || 0,
      cpu: Number(parsed.cpu) || 0,
      disk: Number(parsed.disk) || 0,
    };
  } catch {
    return { memory: 0, cpu: 0, disk: 0 };
  }
}

class BoostError extends Error {
  readonly code: string;

  constructor(message: string, code: string) {
    super(message);
    this.name = "BoostError";
    this.code = code;
  }
}

class BoostManager {
  private readonly db: PrismaClient;
  readonly BOOST_TYPES: Record<string, BoostTypeConfig>;

  constructor(db: PrismaClient) {
    this.db = db;

    this.BOOST_TYPES = {
      performance: {
        id: "performance",
        name: "Performance Boost",
        description: "Doubles your server's RAM, CPU and disk allocation for the duration",
        resourceMultiplier: {
          ram: 2.0,
          cpu: 2.0,
          disk: 2.0,
        },
        prices: {
          "1h": 150,
          "3h": 400,
          "6h": 700,
          "12h": 1200,
          "24h": 2000,
        },
        icon: "zap",
      },
      cpu: {
        id: "cpu",
        name: "CPU Boost",
        description: "Triples your server's CPU allocation for the duration",
        resourceMultiplier: {
          ram: 1.0,
          cpu: 3.0,
          disk: 1.0,
        },
        prices: {
          "1h": 100,
          "3h": 250,
          "6h": 450,
          "12h": 800,
          "24h": 1500,
        },
        icon: "cpu",
      },
      memory: {
        id: "memory",
        name: "Memory Boost",
        description: "Triples your server's RAM allocation for the duration",
        resourceMultiplier: {
          ram: 3.0,
          cpu: 1.0,
          disk: 1.0,
        },
        prices: {
          "1h": 100,
          "3h": 250,
          "6h": 450,
          "12h": 800,
          "24h": 1500,
        },
        icon: "memory-stick",
      },
      storage: {
        id: "storage",
        name: "Storage Boost",
        description: "Triples your server's disk allocation for the duration",
        resourceMultiplier: {
          ram: 1.0,
          cpu: 1.0,
          disk: 3.0,
        },
        prices: {
          "1h": 80,
          "3h": 200,
          "6h": 350,
          "12h": 600,
          "24h": 1000,
        },
        icon: "hard-drive",
      },
      extreme: {
        id: "extreme",
        name: "Extreme Boost",
        description: "Quadruples ALL resources for the duration - maximum power!",
        resourceMultiplier: {
          ram: 4.0,
          cpu: 4.0,
          disk: 4.0,
        },
        prices: {
          "1h": 300,
          "3h": 800,
          "6h": 1500,
          "12h": 2500,
          "24h": 4000,
        },
        icon: "rocket",
      },
    };

    void this.initializeBoostChecker();
  }

  async initializeBoostChecker(): Promise<void> {
    setInterval(() => {
      this.checkExpiredBoosts().catch((err: unknown) =>
        console.error("[BOOST] Error checking expired boosts:", err),
      );
    }, 60 * 1000).unref();

    await this.checkExpiredBoosts();
  }

  async checkExpiredBoosts(): Promise<void> {
    try {
      const expiredBoosts = await this.db.boost.findMany({
        where: {
          status: "active",
          expiresAt: { lt: new Date() },
        },
      });

      for (const boost of expiredBoosts) {
        const initialResources = parseLimits(boost.initialLimits);
        const clampedResources = await this.clampRevertResourcesToQuota(
          boost.userId,
          boost.serverId,
          initialResources,
        );
        await this.revertServerResources(boost.serverId, clampedResources);

        await this.db.boost.update({
          where: { id: boost.id },
          data: { status: "expired" },
        });

        await this.logBoostActivity(boost.userId, boost.serverId, "expired", {
          boostType: boost.boostType,
          duration: boost.duration,
          resources: {
            memory: boost.memoryDelta,
            cpu: boost.cpuDelta,
            disk: boost.diskDelta,
          },
        });
      }
    } catch (err: unknown) {
      console.error("[BOOST] Error in checkExpiredBoosts:", err);
    }
  }

  async getAvailableBoosts(): Promise<Record<string, BoostTypeConfig>> {
    return this.BOOST_TYPES;
  }

  async getServerActiveBoosts(serverId: string): Promise<Record<string, FormattedActiveBoost>> {
    const boosts = await this.db.boost.findMany({
      where: {
        serverId,
        status: "active",
      },
    });

    const formattedBoosts: Record<string, FormattedActiveBoost> = {};
    for (const boost of boosts) {
      formattedBoosts[boost.id] = {
        ...boost,
        appliedAt: boost.appliedAt?.getTime(),
        expiresAt: boost.expiresAt?.getTime(),
        appliedChange: {
          memory: boost.memoryDelta,
          cpu: boost.cpuDelta,
          disk: boost.diskDelta,
        },
        initialResources: parseLimits(boost.initialLimits),
      };
    }
    return formattedBoosts;
  }

  async getUserActiveBoosts(
    userId: string,
  ): Promise<Record<string, Record<string, FormattedActiveBoost>>> {
    const boosts = await this.db.boost.findMany({
      where: {
        userId,
        status: "active",
      },
    });

    const userBoosts: Record<string, Record<string, FormattedActiveBoost>> = {};
    for (const boost of boosts) {
      if (!userBoosts[boost.serverId]) {
        userBoosts[boost.serverId] = {};
      }
      userBoosts[boost.serverId][boost.id] = {
        ...boost,
        appliedAt: boost.appliedAt?.getTime(),
        expiresAt: boost.expiresAt?.getTime(),
        appliedChange: {
          memory: boost.memoryDelta,
          cpu: boost.cpuDelta,
          disk: boost.diskDelta,
        },
        initialResources: parseLimits(boost.initialLimits),
      };
    }

    return userBoosts;
  }

  async applyBoost(
    userId: string,
    serverId: string,
    serverAttributes: ServerAttributesForBoost,
    boostType: string,
    duration: string,
    options: ApplyBoostOptions = {},
  ): Promise<{ boost: FormattedActiveBoost; newBalance: number }> {
    const skipCharge = options.skipCharge === true;
    try {
      const boostConfig = this.BOOST_TYPES[boostType];
      if (!boostConfig) {
        throw new BoostError("Invalid boost type", "INVALID_BOOST_TYPE");
      }

      if (!boostConfig.prices[duration]) {
        throw new BoostError("Invalid duration", "INVALID_DURATION");
      }

      const boostPrice = skipCharge ? 0 : boostConfig.prices[duration];

      if (boostPrice > 0) {
        const user = await this.db.user.findUnique({
          where: { id: userId },
          select: { coins: true },
        });
        const userCoins = user?.coins ?? 0;

        if (userCoins < boostPrice) {
          throw new BoostError("Insufficient coins", "INSUFFICIENT_COINS");
        }
      }

      const activeTypeBoost = await this.db.boost.findFirst({
        where: {
          serverId,
          boostType,
          status: "active",
        },
      });

      if (activeTypeBoost) {
        throw new BoostError("Server already has this boost type active", "BOOST_ALREADY_ACTIVE");
      }

      const initialLimits = serverAttributes.limits;
      const appliedChange: BoostLimits = {
        memory: Math.floor(initialLimits.memory * boostConfig.resourceMultiplier.ram) - initialLimits.memory,
        cpu: Math.floor(initialLimits.cpu * boostConfig.resourceMultiplier.cpu) - initialLimits.cpu,
        disk: Math.floor(initialLimits.disk * boostConfig.resourceMultiplier.disk) - initialLimits.disk,
      };

      const durationInHours = Number.parseInt(duration.replace("h", ""), 10);
      const durationMs = durationInHours * 60 * 60 * 1000;

      const newLimits: BoostLimits = {
        memory: initialLimits.memory + appliedChange.memory,
        cpu: initialLimits.cpu + appliedChange.cpu,
        disk: initialLimits.disk + appliedChange.disk,
      };

      const { nextUser: updatedUser, createdBoost: boost } = await this.db.$transaction(async (tx) => {
        if (boostPrice > 0) {
          const debited = await tx.user.updateMany({
            where: { id: userId, coins: { gte: boostPrice } },
            data: { coins: { decrement: boostPrice } },
          });
          if (debited.count !== 1) {
            throw new BoostError("Insufficient coins", "INSUFFICIENT_COINS");
          }
        }
        const nextUser = await tx.user.findUnique({
          where: { id: userId },
          select: { coins: true },
        });
        const createdBoost = await tx.boost.create({
          data: {
            userId,
            serverId,
            serverName: serverAttributes.name,
            boostType,
            duration,
            durationMs,
            price: boostConfig.prices[duration],
            status: "active",
            appliedAt: new Date(),
            expiresAt: new Date(Date.now() + durationMs),
            memoryDelta: appliedChange.memory,
            cpuDelta: appliedChange.cpu,
            diskDelta: appliedChange.disk,
            initialLimits: JSON.stringify(initialLimits),
          },
        });
        return { nextUser, createdBoost };
      });

      const success = await this.updateServerResources(serverId, newLimits);

      if (!success) {
        await this.db.$transaction([
          ...(boostPrice > 0
            ? [this.db.user.update({ where: { id: userId }, data: { coins: { increment: boostPrice } } })]
            : []),
          this.db.boost.update({ where: { id: boost.id }, data: { status: "failed" } }),
        ]);
        throw new BoostError("Failed to update server resources", "UPDATE_FAILED");
      }

      const appliedAtMs = boost.appliedAt?.getTime() ?? Date.now();
      const expiresAtMs = boost.expiresAt?.getTime() ?? Date.now() + durationMs;

      const formattedBoost: FormattedActiveBoost = {
        ...boost,
        appliedAt: appliedAtMs,
        expiresAt: expiresAtMs,
        appliedChange,
        initialResources: initialLimits,
        boostedResources: newLimits,
      };

      await this.logBoostActivity(userId, serverId, "applied", {
        boostType,
        duration,
        expiresAt: expiresAtMs,
        price: boostPrice,
        resources: appliedChange,
      });

      return {
        boost: formattedBoost,
        newBalance: updatedUser?.coins ?? 0,
      };
    } catch (err: unknown) {
      if (err instanceof BoostError) {
        throw err;
      }
      console.error("[BOOST] Error applying boost:", err);
      throw new BoostError("Failed to apply boost", "INTERNAL_ERROR");
    }
  }

  async cancelBoost(
    userId: string,
    serverId: string,
    boostId: string,
  ): Promise<{ refundAmount: number; newBalance: number }> {
    try {
      const boost = await this.db.boost.findUnique({
        where: { id: boostId },
      });

      if (!boost || boost.status !== "active" || boost.serverId !== serverId) {
        throw new BoostError("Boost not found", "BOOST_NOT_FOUND");
      }

      if (boost.userId !== userId) {
        throw new BoostError("You do not own this boost", "NOT_OWNER");
      }

      const now = Date.now();
      const appliedAt = boost.appliedAt?.getTime() ?? now;
      const elapsed = now - appliedAt;
      const total = boost.durationMs;
      const remaining = Math.max(0, total - elapsed);

      const refundPercent = total > 0 ? (remaining / total) * 0.5 : 0;
      const refundAmount = Math.floor(boost.price * refundPercent);

      // Revert server resources before committing cancellation/refund so a Skyport error keeps the boost active for retry
      const initialResources = parseLimits(boost.initialLimits);
      const clampedResources = await this.clampRevertResourcesToQuota(
        userId,
        serverId,
        initialResources,
      );
      const reverted = await this.revertServerResources(serverId, clampedResources);
      if (!reverted) {
        throw new BoostError("Failed to revert server resources", "UPDATE_FAILED");
      }

      // Atomically claim cancellation before refunding so concurrent calls cannot double-refund
      const updatedUser = await this.db.$transaction(async (tx) => {
        const claimed = await tx.boost.updateMany({
          where: { id: boostId, userId, status: "active" },
          data: { status: "cancelled" },
        });
        if (claimed.count !== 1) {
          throw new BoostError("Boost already cancelled or expired", "BOOST_NOT_FOUND");
        }
        return tx.user.update({
          where: { id: userId },
          data: { coins: { increment: refundAmount } },
        });
      });

      await this.logBoostActivity(userId, serverId, "cancelled", {
        boostType: boost.boostType,
        duration: boost.duration,
        refundAmount,
        resources: {
          memory: boost.memoryDelta,
          cpu: boost.cpuDelta,
          disk: boost.diskDelta,
        },
      });

      return {
        refundAmount,
        newBalance: updatedUser.coins,
      };
    } catch (err: unknown) {
      if (err instanceof BoostError) {
        throw err;
      }
      console.error("[BOOST] Error cancelling boost:", err);
      throw new BoostError("Failed to cancel boost", "INTERNAL_ERROR");
    }
  }

  async extendBoost(
    userId: string,
    serverId: string,
    boostId: string,
    additionalDuration: string,
  ): Promise<{ boost: FormattedActiveBoost; newBalance: number }> {
    try {
      const boost = await this.db.boost.findUnique({
        where: { id: boostId },
      });

      if (!boost || boost.status !== "active" || boost.serverId !== serverId) {
        throw new BoostError("Boost not found", "BOOST_NOT_FOUND");
      }

      if (boost.userId !== userId) {
        throw new BoostError("You do not own this boost", "NOT_OWNER");
      }

      const boostConfig = this.BOOST_TYPES[boost.boostType];
      if (!boostConfig || !boostConfig.prices[additionalDuration]) {
        throw new BoostError("Invalid extension duration", "INVALID_DURATION");
      }

      const extensionPrice = boostConfig.prices[additionalDuration];

      const durationInHours = Number.parseInt(additionalDuration.replace("h", ""), 10);
      const additionalMs = durationInHours * 60 * 60 * 1000;
      const { updatedUser, updatedBoost } = await this.db.$transaction(async (tx) => {
        const debit = await tx.user.updateMany({
          where: { id: userId, coins: { gte: extensionPrice } },
          data: { coins: { decrement: extensionPrice } },
        });
        if (debit.count !== 1) {
          throw new BoostError("Insufficient coins", "INSUFFICIENT_COINS");
        }

        const currentBoost = await tx.boost.findUnique({ where: { id: boostId } });
        if (
          !currentBoost ||
          currentBoost.status !== "active" ||
          currentBoost.serverId !== serverId ||
          currentBoost.userId !== userId
        ) {
          throw new BoostError("Boost not found", "BOOST_NOT_FOUND");
        }

        const baseExpiry = currentBoost.expiresAt?.getTime() ?? Date.now();
        const extension = await tx.boost.updateMany({
          where: {
            id: boostId,
            userId,
            serverId,
            status: "active",
            expiresAt: currentBoost.expiresAt,
          },
          data: {
            expiresAt: new Date(baseExpiry + additionalMs),
            durationMs: { increment: additionalMs },
            price: { increment: extensionPrice },
          },
        });
        if (extension.count !== 1) {
          throw new BoostError("Boost not found", "BOOST_NOT_FOUND");
        }

        await tx.transaction.create({
          data: {
            userId,
            type: "boost_extend",
            amount: -extensionPrice,
            description: `Boost Extend: ${currentBoost.boostType} (+${additionalDuration})`,
            details: JSON.stringify({
              boostType: currentBoost.boostType,
              additionalDuration,
              newExpiresAt: baseExpiry + additionalMs,
              price: extensionPrice,
            }),
          },
        });

        return {
          updatedUser: await tx.user.findUniqueOrThrow({ where: { id: userId } }),
          updatedBoost: await tx.boost.findUniqueOrThrow({ where: { id: boostId } }),
        };
      });

      const newExpiresAtMs = updatedBoost.expiresAt?.getTime();
      const formattedBoost: FormattedActiveBoost = {
        ...updatedBoost,
        appliedAt: updatedBoost.appliedAt?.getTime(),
        expiresAt: newExpiresAtMs,
        appliedChange: {
          memory: updatedBoost.memoryDelta,
          cpu: updatedBoost.cpuDelta,
          disk: updatedBoost.diskDelta,
        },
        initialResources: parseLimits(updatedBoost.initialLimits),
      };

      return {
        boost: formattedBoost,
        newBalance: updatedUser.coins,
      };
    } catch (err: unknown) {
      if (err instanceof BoostError) {
        throw err;
      }
      console.error("[BOOST] Error extending boost:", err);
      throw new BoostError("Failed to extend boost", "INTERNAL_ERROR");
    }
  }

  async scheduleBoost(
    userId: string,
    serverId: string,
    serverAttributes: ServerAttributesForBoost,
    boostType: string,
    duration: string,
    scheduledTime: number,
  ): Promise<{ scheduledBoost: FormattedScheduledBoost; newBalance: number }> {
    try {
      const boostConfig = this.BOOST_TYPES[boostType];
      if (!boostConfig) {
        throw new BoostError("Invalid boost type", "INVALID_BOOST_TYPE");
      }

      if (!boostConfig.prices[duration]) {
        throw new BoostError("Invalid duration", "INVALID_DURATION");
      }

      const now = Date.now();
      if (scheduledTime <= now) {
        throw new BoostError("Scheduled time must be in the future", "INVALID_SCHEDULED_TIME");
      }

      const user = await this.db.user.findUnique({
        where: { id: userId },
        select: { coins: true },
      });
      const userCoins = user?.coins ?? 0;
      const boostPrice = boostConfig.prices[duration];

      if (userCoins < boostPrice) {
        throw new BoostError("Insufficient coins", "INSUFFICIENT_COINS");
      }

      const durationInHours = Number.parseInt(duration.replace("h", ""), 10);
      const durationMs = durationInHours * 60 * 60 * 1000;

      const { updatedUser, boost } = await this.db.$transaction(async (tx) => {
        const debited = await tx.user.updateMany({
          where: { id: userId, coins: { gte: boostPrice } },
          data: { coins: { decrement: boostPrice } },
        });
        if (debited.count !== 1) {
          throw new BoostError("Insufficient coins", "INSUFFICIENT_COINS");
        }
        const nextUser = await tx.user.findUnique({
          where: { id: userId },
          select: { coins: true },
        });
        const createdBoost = await tx.boost.create({
          data: {
            userId,
            serverId,
            serverName: serverAttributes.name,
            boostType,
            duration,
            durationMs,
            price: boostPrice,
            status: "scheduled",
            scheduledFor: new Date(scheduledTime),
            initialLimits: JSON.stringify(serverAttributes.limits),
          },
        });
        return { updatedUser: nextUser, boost: createdBoost };
      });

      const formattedBoost: FormattedScheduledBoost = {
        ...boost,
        scheduledTime: boost.scheduledFor?.getTime() ?? scheduledTime,
        createdAt: boost.createdAt.getTime(),
      };

      await this.logBoostActivity(userId, serverId, "scheduled", {
        boostType,
        duration,
        scheduledTime,
        price: boostPrice,
      });

      return {
        scheduledBoost: formattedBoost,
        newBalance: updatedUser?.coins ?? 0,
      };
    } catch (err: unknown) {
      if (err instanceof BoostError) {
        throw err;
      }
      console.error("[BOOST] Error scheduling boost:", err);
      throw new BoostError("Failed to schedule boost", "INTERNAL_ERROR");
    }
  }

  async getScheduledBoosts(userId: string): Promise<FormattedScheduledBoost[]> {
    try {
      const boosts = await this.db.boost.findMany({
        where: {
          userId,
          status: "scheduled",
        },
      });
      return boosts.map((boost) => ({
        ...boost,
        scheduledTime: boost.scheduledFor?.getTime() ?? 0,
        createdAt: boost.createdAt.getTime(),
      }));
    } catch (err: unknown) {
      console.error("[BOOST] Error getting scheduled boosts:", err);
      throw new BoostError("Failed to get scheduled boosts", "INTERNAL_ERROR");
    }
  }

  async cancelScheduledBoost(
    userId: string,
    scheduledBoostId: string,
  ): Promise<{ refundAmount: number; newBalance: number }> {
    try {
      const boost = await this.db.boost.findUnique({
        where: { id: scheduledBoostId },
      });

      if (!boost || boost.status !== "scheduled" || boost.userId !== userId) {
        throw new BoostError("Scheduled boost not found", "BOOST_NOT_FOUND");
      }

      // Atomically claim scheduled cancellation before refunding
      const updatedUser = await this.db.$transaction(async (tx) => {
        const claimed = await tx.boost.updateMany({
          where: { id: scheduledBoostId, userId, status: "scheduled" },
          data: { status: "cancelled" },
        });
        if (claimed.count !== 1) {
          throw new BoostError("Scheduled boost already cancelled or applied", "BOOST_NOT_FOUND");
        }
        return tx.user.update({
          where: { id: userId },
          data: { coins: { increment: boost.price } },
        });
      });

      await this.logBoostActivity(userId, boost.serverId, "scheduled_cancelled", {
        boostType: boost.boostType,
        duration: boost.duration,
        scheduledTime: boost.scheduledFor?.getTime(),
        refundAmount: boost.price,
      });

      return {
        refundAmount: boost.price,
        newBalance: updatedUser.coins,
      };
    } catch (err: unknown) {
      if (err instanceof BoostError) {
        throw err;
      }
      console.error("[BOOST] Error cancelling scheduled boost:", err);
      throw new BoostError("Failed to cancel scheduled boost", "INTERNAL_ERROR");
    }
  }

  async getBoostHistory(userId: string, limit = 20) {
    try {
      const transactions = await this.db.transaction.findMany({
        where: {
          userId,
          type: { in: ["boost_purchase", "boost_extend", "boost_refund"] },
        },
        orderBy: { createdAt: "desc" },
        take: limit,
      });

      return transactions.map((txn) => ({
        id: txn.id,
        userId: txn.userId,
        type: txn.type,
        details: JSON.parse(txn.details || "{}") as Record<string, unknown>,
        amount: txn.amount,
        timestamp: txn.createdAt.getTime(),
      }));
    } catch (err: unknown) {
      console.error("[BOOST] Error getting boost history:", err);
      throw new BoostError("Failed to get boost history", "INTERNAL_ERROR");
    }
  }

  async logBoostActivity(
    userId: string,
    _serverId: string,
    type: string,
    details: BoostActivityDetails,
  ): Promise<{ success: boolean } | undefined> {
    try {
      let walletType: string | null = null;
      let walletAmount = 0;
      let walletDesc = "";

      if (type === "applied" || type === "scheduled") {
        walletType = "boost_purchase";
        walletAmount = -(details.price || 0);
        walletDesc = `Boost: ${details.boostType} (${details.duration})`;
      } else if (
        type === "cancelled" ||
        type === "scheduled_cancelled" ||
        type === "scheduled_failed"
      ) {
        walletType = "boost_refund";
        walletAmount = details.refundAmount || 0;
        walletDesc = `Boost Refund: ${details.boostType}`;
      }

      if (walletType && walletAmount !== 0) {
        await this.db.transaction.create({
          data: {
            userId,
            type: walletType,
            amount: walletAmount,
            description: walletDesc,
            details: JSON.stringify(details),
          },
        });
      }

      return { success: true };
    } catch (err: unknown) {
      console.error("[BOOST] Error logging boost activity:", err);
      return undefined;
    }
  }

  async updateServerResources(serverId: string, newLimits: BoostLimits): Promise<boolean> {
    try {
      await skyport.application.servers.updateResources(serverId, {
        memory_mib: newLimits.memory,
        disk_mib: newLimits.disk,
        cpu_limit: newLimits.cpu,
      });
      return true;
    } catch (err: unknown) {
      const parsed = extractSkyportError(err);
      console.error("[BOOST] Error updating server resources:", parsed.message);
      return false;
    }
  }

  async clampRevertResourcesToQuota(
    userId: string,
    serverId: string,
    initialLimits: BoostLimits,
  ): Promise<BoostLimits> {
    try {
      const userRecord = await this.db.user.findUnique({
        where: { id: userId },
        select: {
          packageName: true,
          extraRam: true,
          extraDisk: true,
          extraCpu: true,
        },
      });
      if (!userRecord) return initialLimits;

      const list = getTypedSettings().api?.client?.packages?.list || {};
      const fallbackName = getTypedSettings().api?.client?.packages?.default;
      const pkg =
        (userRecord.packageName && list[userRecord.packageName]) ||
        (fallbackName && list[fallbackName]) ||
        Object.values(list)[0] || { ram: 0, disk: 0, cpu: 0 };

      const maxRam = (pkg.ram || 0) + (userRecord.extraRam || 0);
      const maxDisk = (pkg.disk || 0) + (userRecord.extraDisk || 0);
      const maxCpu = (pkg.cpu || 0) + (userRecord.extraCpu || 0);

      const pteroUser = await getPteroUser(userId, this.db);
      const servers = pteroUser?.attributes?.relationships?.servers?.data || [];

      const activeBoosts = await this.db.boost.findMany({
        where: {
          userId,
          status: "active",
          expiresAt: { gt: new Date() },
        },
        select: { serverId: true, memoryDelta: true, diskDelta: true, cpuDelta: true },
      });
      const deltaByServer = new Map<string, ResourceDeltaAccumulator>();
      for (const b of activeBoosts) {
        const key = String(b.serverId);
        const prev = deltaByServer.get(key) || { ram: 0, disk: 0, cpu: 0 };
        deltaByServer.set(key, {
          ram: prev.ram + (b.memoryDelta || 0),
          disk: prev.disk + (b.diskDelta || 0),
          cpu: prev.cpu + (b.cpuDelta || 0),
        });
      }

      const targetId = String(serverId);
      const otherUsage = servers.reduce<ResourceDeltaAccumulator>(
        (acc, s) => {
          const sId = String(s.attributes?.id ?? "");
          const sIdent = s.attributes?.identifier ? String(s.attributes.identifier) : "";
          if (sId === targetId || sIdent === targetId) return acc;
          const delta =
            deltaByServer.get(sId) ||
            (sIdent ? deltaByServer.get(sIdent) : null) || { ram: 0, disk: 0, cpu: 0 };
          const rawRam = s.attributes?.limits?.memory ?? s.attributes?.memory_mib ?? 0;
          const rawDisk = s.attributes?.limits?.disk ?? s.attributes?.disk_mib ?? 0;
          const rawCpu = s.attributes?.limits?.cpu ?? s.attributes?.cpu_limit ?? 0;
          return {
            ram: acc.ram + Math.max(0, rawRam - delta.ram),
            disk: acc.disk + Math.max(0, rawDisk - delta.disk),
            cpu: acc.cpu + Math.max(0, rawCpu - delta.cpu),
          };
        },
        { ram: 0, disk: 0, cpu: 0 },
      );

      const remRam = Math.max(0, maxRam - otherUsage.ram);
      const remDisk = Math.max(0, maxDisk - otherUsage.disk);
      const remCpu = Math.max(0, maxCpu - otherUsage.cpu);

      return {
        memory: initialLimits.memory > 0 ? Math.min(initialLimits.memory, remRam) : initialLimits.memory,
        disk: initialLimits.disk > 0 ? Math.min(initialLimits.disk, remDisk) : initialLimits.disk,
        cpu: initialLimits.cpu > 0 ? Math.min(initialLimits.cpu, remCpu) : initialLimits.cpu,
      };
    } catch (err: unknown) {
      console.error("[BOOST] Error clamping revert resources to quota:", err);
      return initialLimits;
    }
  }

  async revertServerResources(serverId: string, initialLimits: BoostLimits): Promise<boolean> {
    try {
      return await this.updateServerResources(serverId, {
        memory: initialLimits.memory,
        cpu: initialLimits.cpu,
        disk: initialLimits.disk,
      });
    } catch (err: unknown) {
      console.error("[BOOST] Error reverting server resources:", err);
      return false;
    }
  }
}

export function load(app: Application, db: PrismaClient): void {
  const boostManager = new BoostManager(db);
  const authz = createAuthz(db);

  function boostsEnabled(_req: Request, res: Response, next: NextFunction) {
    if (getTypedSettings().api?.client?.coins?.boosts?.enabled === false) {
      return res.status(403).json({ error: "Server boosts are currently disabled" });
    }
    next();
  }

  // Get available boost types
  app.get(
    "/api/boosts/types",
    validate(schemas.emptyPayload, "query"),
    boostsEnabled,
    async (_req: Request, res: Response) => {
      try {
        const boostTypes = await boostManager.getAvailableBoosts();
        res.json(boostTypes);
      } catch (error: unknown) {
        console.error("[BOOST] Error getting boost types:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // Get active boosts for a server
  app.get(
    "/api/boosts/server/:serverId",
    validate(schemas.serverIdParam, "params"),
    boostsEnabled,
    async (req: Request, res: Response) => {
      try {
        const authReq = req as unknown as AuthzRequest;
        if (!authz.hasUserSession(authReq)) {
          return res.status(401).json({ error: "Unauthorized" });
        }

        const serverId = String(req.params.serverId);
        const activeBoosts = await boostManager.getServerActiveBoosts(serverId);
        const sessionUser = authz.getSessionUser(authReq);
        const sessionUserId = sessionUser?.id ? String(sessionUser.id) : "";

        const userBoosts: Record<string, FormattedActiveBoost> = {};
        for (const [boostId, boost] of Object.entries(activeBoosts)) {
          if (boost.userId === sessionUserId) {
            userBoosts[boostId] = boost;
          }
        }

        res.json(userBoosts);
      } catch (error: unknown) {
        console.error("[BOOST] Error getting server boosts:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // Get all active boosts for the user
  app.get(
    "/api/boosts/active",
    validate(schemas.emptyPayload, "query"),
    boostsEnabled,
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
        const activeBoosts = await boostManager.getUserActiveBoosts(String(sessionUser.id));

        res.json(activeBoosts);
      } catch (error: unknown) {
        console.error("[BOOST] Error getting user boosts:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // Get scheduled boosts
  app.get(
    "/api/boosts/scheduled",
    validate(schemas.emptyPayload, "query"),
    boostsEnabled,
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
        const scheduledBoosts = await boostManager.getScheduledBoosts(String(sessionUser.id));

        res.json(scheduledBoosts);
      } catch (error: unknown) {
        console.error("[BOOST] Error getting scheduled boosts:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // Get boost history
  app.get(
    "/api/boosts/history",
    validate(schemas.boostHistoryQuery, "query"),
    boostsEnabled,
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
        const limit = req.query.limit ? Number(req.query.limit) : 20;

        const history = await boostManager.getBoostHistory(String(sessionUser.id), limit);

        res.json(history);
      } catch (error: unknown) {
        console.error("[BOOST] Error getting boost history:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // Apply boost to a server
  app.post(
    "/api/boosts/apply",
    boostsEnabled,
    validate(schemas.boostApply),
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
        const userId = String(sessionUser.id);
        const { serverId, boostType, duration } = req.body as {
          serverId: string;
          boostType: string;
          duration: string;
        };

        try {
          const rawServer = await skyport.application.servers.get(serverId);
          const serverInfo = adaptApplicationServer(rawServer);

          const user = await db.user.findUnique({
            where: { id: userId },
            select: { skyportId: true },
          });

          if (serverInfo.attributes.user_id !== user?.skyportId) {
            return res.status(403).json({ error: "You do not own this server", code: "NOT_OWNER" });
          }

          const result = await boostManager.applyBoost(
            userId,
            String(serverInfo.attributes.id),
            serverInfo.attributes,
            boostType,
            duration,
          );

          res.json({
            success: true,
            boost: result.boost,
            newBalance: result.newBalance,
          });
        } catch (error: unknown) {
          if (extractSkyportError(error).status === 404) {
            return res.status(404).json({ error: "Server not found", code: "SERVER_NOT_FOUND" });
          }
          throw error;
        }
      } catch (error: unknown) {
        if (error instanceof BoostError) {
          return res.status(400).json({ error: error.message, code: error.code });
        }
        console.error("[BOOST] Error applying boost:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // Cancel an active boost
  app.post(
    "/api/boosts/cancel",
    boostsEnabled,
    validate(schemas.boostCancel),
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
        const { serverId, boostId } = req.body as { serverId: string; boostId: string };

        const result = await boostManager.cancelBoost(String(sessionUser.id), serverId, boostId);

        res.json({
          success: true,
          refundAmount: result.refundAmount,
          newBalance: result.newBalance,
        });
      } catch (error: unknown) {
        if (error instanceof BoostError) {
          return res.status(400).json({ error: error.message, code: error.code });
        }
        console.error("[BOOST] Error cancelling boost:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // Extend an active boost
  app.post(
    "/api/boosts/extend",
    boostsEnabled,
    validate(schemas.boostExtend),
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
        const { serverId, boostId, additionalDuration } = req.body as {
          serverId: string;
          boostId: string;
          additionalDuration: string;
        };

        const result = await boostManager.extendBoost(
          String(sessionUser.id),
          serverId,
          boostId,
          additionalDuration,
        );

        res.json({
          success: true,
          boost: result.boost,
          newBalance: result.newBalance,
        });
      } catch (error: unknown) {
        if (error instanceof BoostError) {
          return res.status(400).json({ error: error.message, code: error.code });
        }
        console.error("[BOOST] Error extending boost:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // Schedule a boost for the future
  app.post(
    "/api/boosts/schedule",
    boostsEnabled,
    validate(schemas.boostSchedule),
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
        const userId = String(sessionUser.id);
        const { serverId, boostType, duration, startTime } = req.body as {
          serverId: string;
          boostType: string;
          duration: string;
          startTime: number;
        };

        try {
          const rawServer = await skyport.application.servers.get(serverId);
          const serverInfo = adaptApplicationServer(rawServer);

          const user = await db.user.findUnique({
            where: { id: userId },
            select: { skyportId: true },
          });

          if (serverInfo.attributes.user_id !== user?.skyportId) {
            return res.status(403).json({ error: "You do not own this server", code: "NOT_OWNER" });
          }

          const result = await boostManager.scheduleBoost(
            userId,
            String(serverInfo.attributes.id),
            serverInfo.attributes,
            boostType,
            duration,
            startTime,
          );

          res.json({
            success: true,
            scheduledBoost: result.scheduledBoost,
            newBalance: result.newBalance,
          });
        } catch (error: unknown) {
          if (extractSkyportError(error).status === 404) {
            return res.status(404).json({ error: "Server not found", code: "SERVER_NOT_FOUND" });
          }
          throw error;
        }
      } catch (error: unknown) {
        if (error instanceof BoostError) {
          return res.status(400).json({ error: error.message, code: error.code });
        }
        console.error("[BOOST] Error scheduling boost:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // Cancel a scheduled boost
  app.post(
    "/api/boosts/cancel-scheduled",
    boostsEnabled,
    validate(schemas.boostCancelScheduled),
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
        const { scheduledBoostId } = req.body as { scheduledBoostId: string };

        const result = await boostManager.cancelScheduledBoost(
          String(sessionUser.id),
          scheduledBoostId,
        );

        res.json({
          success: true,
          refundAmount: result.refundAmount,
          newBalance: result.newBalance,
        });
      } catch (error: unknown) {
        if (error instanceof BoostError) {
          return res.status(400).json({ error: error.message, code: error.code });
        }
        console.error("[BOOST] Error cancelling scheduled boost:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // Initialize the scheduled boost processor
  let isProcessingScheduledBoosts = false;
  const processScheduledBoosts = async () => {
    if (isProcessingScheduledBoosts) return;
    isProcessingScheduledBoosts = true;
    try {
      const dueBoosts = await db.boost.findMany({
        where: {
          status: "scheduled",
          scheduledFor: { lte: new Date() },
        },
      });

      if (dueBoosts.length > 0) {
        for (const boost of dueBoosts) {
          let claimedForProcessing = false;
          try {
            const claim = await db.boost.updateMany({
              where: { id: boost.id, status: "scheduled" },
              data: { status: "processing" },
            });
            if (claim.count !== 1) continue;
            claimedForProcessing = true;

            const rawServer = await skyport.application.servers.get(boost.serverId);
            const serverInfo = adaptApplicationServer(rawServer);

            // Apply the boost without charging a second time (paid at schedule time)
            await boostManager.applyBoost(
              boost.userId,
              boost.serverId,
              serverInfo.attributes,
              boost.boostType,
              boost.duration,
              { skipCharge: true },
            );

            await db.boost.update({
              where: { id: boost.id },
              data: { status: "applied" },
            });

            await boostManager.logBoostActivity(boost.userId, boost.serverId, "scheduled_applied", {
              scheduledTime: boost.scheduledFor?.getTime(),
              appliedTime: Date.now(),
              ...boost,
              initialLimits: parseLimits(boost.initialLimits),
            });
          } catch (err: unknown) {
            console.error(`[BOOST] Error applying scheduled boost:`, err);

            if (claimedForProcessing) {
              // Refund the user inside a transaction only for the row claimed by this run
              await db.$transaction(async (tx) => {
                const failedClaim = await tx.boost.updateMany({
                  where: { id: boost.id, status: "processing" },
                  data: { status: "failed" },
                });
                if (failedClaim.count === 1) {
                  await tx.user.update({
                    where: { id: boost.userId },
                    data: { coins: { increment: boost.price } },
                  });
                }
              });
            }

            const errMessage = err instanceof Error ? err.message : "Unknown error";
            await boostManager.logBoostActivity(boost.userId, boost.serverId, "scheduled_failed", {
              reason: errMessage || "Unknown error",
              refundAmount: claimedForProcessing ? boost.price : 0,
              ...boost,
              initialLimits: parseLimits(boost.initialLimits),
            });
          }
        }
      }
    } catch (err: unknown) {
      console.error("[BOOST] Error processing scheduled boosts:", err);
    } finally {
      isProcessingScheduledBoosts = false;
    }
  };

  setInterval(() => {
    void processScheduledBoosts();
  }, 60 * 1000).unref();

  setTimeout(() => {
    void processScheduledBoosts();
  }, 10000).unref();
}
