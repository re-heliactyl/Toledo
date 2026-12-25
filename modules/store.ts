import WebSocket from "ws";
import type { Application, Request, Response } from "express";
import type { Prisma, PrismaClient } from "../generated/sqlite-client/index.js";
import loadConfig from "../handlers/config.ts";
import log from "../handlers/log.ts";
import { validate, schemas, requireTosAcceptance } from "../handlers/validate.ts";
import createAuthz, { type AuthzRequest } from "../handlers/authz.ts";
import { getClientIp, type ClientIpRequest } from "../handlers/antiVpnAllowlist.ts";
import {
  canUseAppAfk,
  getPerkFlags,
  PACKS_WITH_APP_AFK,
  type PerkFlags,
} from "../handlers/packPerks.ts";
import { getAdsConfig, type AdsConfig, type UserAdStatus } from "../handlers/adsConfig.ts";
import {
  resolveUserAdStatus as resolveUserAdStatusHelper,
  type AdsExemptionDb,
} from "../handlers/adsExemption.ts";

const settings = loadConfig("./config.toml");

export const HeliactylModule = {
  name: "Store",
  version: "1.4.1",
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
    {
      name: "Pandev22",
      email: "matheus@overnode.fr",
      url: "https://github.com/pandev22",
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

interface StoreSettings {
  api?: {
    client?: {
      coins?: {
        store?: {
          ram?: { cost?: number };
          disk?: { cost?: number };
          cpu?: { cost?: number };
          servers?: { cost?: number };
        };
      };
    };
  };
}

interface AfkConfig {
  enabled: boolean;
  dailyCap: number;
}

type AfkSource = "web" | "app";

interface AfkSession {
  clusterId: string;
  ws: WebSocket;
  source: AfkSource;
  requiresPack: boolean;
  requiresAdVerification: boolean;
  isRootAdmin: boolean;
  getIsRootAdmin?: () => Promise<boolean>;
  adBlockPaused: boolean;
  hasReportedAdStatus: boolean;
  lastAdClearAt: number;
  lastReward: number;
  lastUpdate: number;
  lastClientPing: number;
  /** Silence allowed before the session is dropped, once heartbeats are being watched. */
  heartbeatTimeoutMs: number;
  startTime: number;
  coinsEarned: number;
  rewardCarry?: number;
}

interface CreateSessionOptions {
  source?: AfkSource;
  requiresPack?: boolean;
  requiresAdVerification?: boolean;
  isRootAdmin?: boolean;
  getIsRootAdmin?: () => Promise<boolean>;
}

type ResourceType = "ram" | "disk" | "cpu" | "servers";
type ResourceField = "extraRam" | "extraDisk" | "extraCpu" | "extraServers";

interface StoreSessionRequest extends Request {
  session: Request["session"] & {
    twoFactorPending?: boolean;
    [key: string]: unknown;
  };
}

interface StoreApplication extends Application {
  afkManager?: AFKRewardsManager;
  ws?: (path: string, callback: (ws: WebSocket, req: Request) => void | Promise<void>) => unknown;
}

function getTypedSettings(): StoreSettings {
  return settings as unknown as StoreSettings;
}

const AFK_DB_KEYS = {
  config: "afk:config",
} as const;

const DEFAULT_AFK_CONFIG: AfkConfig = {
  enabled: true,
  dailyCap: 45,
};

// Client-app AFK sessions must prove they are alive: the client sends
// {"type":"ping"} at least every APP_HEARTBEAT_INTERVAL_MS and is dropped
// after APP_HEARTBEAT_TIMEOUT_MS of silence.
const APP_HEARTBEAT_INTERVAL_MS = 30000;
const APP_HEARTBEAT_TIMEOUT_MS = 75000;
const APP_HEARTBEAT_CHECK_MS = 15000;
// Browser sessions are not required to ping (the classic dashboard never does),
// but a browser that starts pinging opts into a tighter watch: the installed web
// app pings every 10s while it is on screen, so a phone that locks or leaves the
// app stops earning within this window instead of while its socket lingers.
const WEB_HEARTBEAT_TIMEOUT_MS = 30000;
const WEB_HEARTBEAT_CHECK_MS = 5000;
const APP_MESSAGE_MAX_BYTES = 256;

const AFK_CLOSE_CODES = Object.freeze({
  unauthorized: 4001,
  alreadyConnected: 4002,
  disabled: 4003,
  dailyCapReached: 4004,
  banned: 4005,
  packRequired: 4006,
  heartbeatTimeout: 4008,
  setupFailed: 4000,
});

class AFKRewardsManager {
  private readonly db: PrismaClient;
  private readonly resolvePerkFlags: () => PerkFlags;
  private readonly resolveAdsConfig: () => AdsConfig;
  private readonly resolveUserAdStatus: (
    userId: string,
    isRootAdmin: boolean,
  ) => Promise<UserAdStatus>;
  readonly BASE_COINS_PER_MINUTE: number;
  readonly INTERVAL_MS: number;
  private readonly timeouts: Map<string, ReturnType<typeof setTimeout>>;
  private readonly stateTimeouts: Map<string, ReturnType<typeof setTimeout>>;
  private readonly heartbeatTimers: Map<string, ReturnType<typeof setInterval>>;
  readonly sessions: Map<string, AfkSession>;

  constructor(
    db: PrismaClient,
    resolvePerkFlags: () => PerkFlags = () => getPerkFlags(),
    resolveAdsConfig: () => AdsConfig = () => getAdsConfig(),
    resolveUserAdStatus?: (userId: string, isRootAdmin: boolean) => Promise<UserAdStatus>,
  ) {
    this.db = db;
    this.resolvePerkFlags = resolvePerkFlags;
    this.resolveAdsConfig = resolveAdsConfig;
    this.resolveUserAdStatus =
      resolveUserAdStatus ??
      ((userId: string, isRootAdmin: boolean) =>
        resolveUserAdStatusHelper(db as unknown as AdsExemptionDb, userId, {
          config: this.resolveAdsConfig(),
          isRootAdmin,
        }));
    this.BASE_COINS_PER_MINUTE = 1;
    this.INTERVAL_MS = 60000;
    this.timeouts = new Map();
    this.stateTimeouts = new Map();
    this.heartbeatTimers = new Map();
    this.sessions = new Map();
  }

  async getConfig(): Promise<AfkConfig> {
    try {
      const row = await this.db.heliactyl.findUnique({ where: { key: AFK_DB_KEYS.config } });
      const config = row ? (JSON.parse(row.value) as Partial<AfkConfig>) : null;
      return config ? { ...DEFAULT_AFK_CONFIG, ...config } : DEFAULT_AFK_CONFIG;
    } catch {
      return DEFAULT_AFK_CONFIG;
    }
  }

  async setConfig(newConfig: Partial<AfkConfig>): Promise<AfkConfig> {
    const current = await this.getConfig();
    const merged: AfkConfig = { ...current, ...newConfig };

    await this.db.heliactyl.upsert({
      where: { key: AFK_DB_KEYS.config },
      update: { value: JSON.stringify(merged) },
      create: { key: AFK_DB_KEYS.config, value: JSON.stringify(merged) },
    });

    return merged;
  }

  async getCoinsPerMinute(userId: string): Promise<number> {
    try {
      const hasPack = await this.db.userPack.findFirst({
        where: {
          userId,
          type: { in: ["upgraded_pack", "god_pack"] },
          status: "active",
          expiresAt: { gt: new Date() },
        },
      });
      return hasPack ? this.BASE_COINS_PER_MINUTE * 1.5 : this.BASE_COINS_PER_MINUTE;
    } catch {
      return this.BASE_COINS_PER_MINUTE;
    }
  }

  getStartOfToday(): Date {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate());
  }

  async getTodayAfkTotal(userId: string): Promise<number> {
    const todayStart = this.getStartOfToday();
    const summary = await this.db.transaction.aggregate({
      where: {
        userId,
        type: "afk",
        createdAt: { gte: todayStart },
      },
      _sum: {
        amount: true,
      },
    });

    return summary._sum.amount || 0;
  }

  // One AFK session per user across web and app clients: a session counts as
  // active for as long as its socket is open.
  hasActiveSession(userId: string): boolean {
    const session = this.sessions.get(userId);
    return Boolean(session?.ws && session.ws.readyState === WebSocket.OPEN);
  }

  // True only while this exact socket is open and owns the user's session.
  private isLiveSession(userId: string, ws: WebSocket): boolean {
    return this.sessions.get(userId)?.ws === ws && ws.readyState === WebSocket.OPEN;
  }

  createSession(
    userId: string,
    clusterId: string,
    ws: WebSocket,
    {
      source = "web",
      requiresPack = false,
      requiresAdVerification = false,
      isRootAdmin = false,
      getIsRootAdmin,
    }: CreateSessionOptions = {},
  ): void {
    // The previous socket may still be closing: stop its timers before they are
    // overwritten, because its own close handler no longer owns the session.
    this.cleanup(userId);
    this.sessions.set(userId, {
      clusterId,
      ws,
      source,
      requiresPack,
      requiresAdVerification,
      isRootAdmin,
      getIsRootAdmin,
      adBlockPaused: false,
      hasReportedAdStatus: false,
      lastAdClearAt: 0,
      lastReward: Date.now(),
      lastUpdate: Date.now(),
      lastClientPing: Date.now(),
      heartbeatTimeoutMs: APP_HEARTBEAT_TIMEOUT_MS,
      startTime: Date.now(),
      coinsEarned: 0,
    });
  }

  async isAdVerificationRequired(userId: string, isRootAdmin = false): Promise<boolean> {
    const adsConfig = this.resolveAdsConfig();
    if (
      !adsConfig.enabled ||
      !adsConfig.antiAdblock.enabled ||
      !adsConfig.antiAdblock.pauseAfkEarning
    ) {
      return false;
    }

    const adStatus = await this.resolveUserAdStatus(userId, isRootAdmin).catch(() => ({
      adFree: false,
      adFreeReason: null,
    }));
    return !adStatus.adFree;
  }

  handleAdStatus(userId: string, ws: WebSocket, adBlockDetected: boolean): void {
    const session = this.sessions.get(userId);
    if (!session || session.ws !== ws) return;
    session.hasReportedAdStatus = true;

    if (!session.requiresAdVerification) {
      return;
    }

    if (adBlockDetected) {
      const wasPaused = session.adBlockPaused;
      session.adBlockPaused = true;
      this.clearRewardTimer(userId);
      if (!wasPaused) {
        try {
          ws.send(JSON.stringify({ type: "afk_paused", reason: "adblock" }));
        } catch {}
        this.sendState(userId, ws).catch(() => {});
      }
      return;
    }

    session.lastAdClearAt = Date.now();
    if (session.adBlockPaused) {
      session.adBlockPaused = false;
      session.lastReward = Date.now();
      try {
        ws.send(JSON.stringify({ type: "afk_resumed" }));
      } catch {}
      this.sendState(userId, ws).catch(() => {});
      if (!this.timeouts.has(userId)) {
        this.scheduleNextReward(userId, ws);
      }
    }
  }

  recordClientPing(userId: string, ws: WebSocket): void {
    const session = this.sessions.get(userId);
    if (session && session.ws === ws) {
      session.lastClientPing = Date.now();
    }
  }

  // Returns false once the session is gone or has been closed for silence.
  checkHeartbeat(userId: string, ws: WebSocket, now = Date.now()): boolean {
    const session = this.sessions.get(userId);
    if (!session || session.ws !== ws) return false;
    if (now - session.lastClientPing <= session.heartbeatTimeoutMs) return true;

    this.cleanup(userId);
    try {
      ws.close(AFK_CLOSE_CODES.heartbeatTimeout, "Heartbeat timeout");
    } catch {}
    return false;
  }

  startHeartbeatWatch(
    userId: string,
    ws: WebSocket,
    { timeoutMs = APP_HEARTBEAT_TIMEOUT_MS, checkMs = APP_HEARTBEAT_CHECK_MS } = {},
  ): void {
    if (this.heartbeatTimers.has(userId)) return;
    const session = this.sessions.get(userId);
    if (session && session.ws === ws) session.heartbeatTimeoutMs = timeoutMs;
    const timer = setInterval(() => {
      if (!this.checkHeartbeat(userId, ws)) clearInterval(timer);
    }, checkMs);
    this.heartbeatTimers.set(userId, timer);
  }

  updateSession(userId: string): void {
    const session = this.sessions.get(userId);
    if (session) {
      session.lastReward = Date.now();
      session.lastUpdate = Date.now();
    }
  }

  removeSession(userId: string): void {
    this.sessions.delete(userId);
  }

  disconnectUser(userId: string, reason?: string): boolean {
    const session = this.sessions.get(userId);
    if (!session) return false;

    try {
      if (session.ws && session.ws.readyState === 1) {
        session.ws.close(4005, reason || "banned");
      }
    } catch {}

    this.cleanup(userId);
    return true;
  }

  async processReward(userId: string, ws: WebSocket): Promise<void> {
    // The socket can close or be replaced during any await below, so ownership is
    // checked again before every step that pays, reschedules or cleans up.
    const activeSession = this.sessions.get(userId);
    if (!activeSession || !this.isLiveSession(userId, ws)) return;

    try {
      const config = await this.getConfig();
      if (!this.isLiveSession(userId, ws)) return;
      if (!config.enabled) {
        this.cleanup(userId);
        ws.close(4003, "AFK disabled");
        return;
      }

      const currentUser = await this.db.user.findUnique({
        where: { id: userId },
        select: { isBanned: true },
      });
      if (!this.isLiveSession(userId, ws)) return;
      if (currentUser?.isBanned) {
        this.cleanup(userId);
        ws.close(AFK_CLOSE_CODES.banned, "Banned");
        return;
      }

      // App sessions are a pack perk: re-check every minute so a lapsed or
      // cancelled pack stops earning immediately.
      if (
        activeSession.requiresPack &&
        !(await canUseAppAfk(this.db, userId, this.resolvePerkFlags()))
      ) {
        try {
          ws.send(JSON.stringify({ type: "access_revoked", reason: "pack_required" }));
        } catch {}
        if (this.sessions.get(userId) === activeSession) {
          this.cleanup(userId);
        }
        ws.close(AFK_CLOSE_CODES.packRequired, "Pack required");
        return;
      }

      if (activeSession.source === "web") {
        const currentIsRootAdmin = activeSession.getIsRootAdmin
          ? await activeSession.getIsRootAdmin().catch(() => false)
          : activeSession.isRootAdmin;
        activeSession.isRootAdmin = currentIsRootAdmin;

        const wasRequired = activeSession.requiresAdVerification;
        const stillRequired = await this.isAdVerificationRequired(
          userId,
          currentIsRootAdmin,
        );
        if (!this.isLiveSession(userId, ws)) return;

        if (!stillRequired) {
          activeSession.requiresAdVerification = false;
          activeSession.adBlockPaused = false;
          activeSession.hasReportedAdStatus = false;
          activeSession.lastAdClearAt = 0;
        } else {
          if (!wasRequired) {
            // A newly lost exemption must provide a fresh ad status before
            // earning again; never reuse a previous ad-free session's state.
            activeSession.hasReportedAdStatus = false;
            activeSession.lastAdClearAt = 0;
            activeSession.adBlockPaused = true;
            this.clearRewardTimer(userId);
          }

          activeSession.requiresAdVerification = true;
          const adsConfig = this.resolveAdsConfig();
          const maxStaleMs = Math.max(90_000, adsConfig.antiAdblock.checkIntervalMs * 4);
          const isStale =
            !activeSession.hasReportedAdStatus ||
            !activeSession.lastAdClearAt ||
            Date.now() - activeSession.lastAdClearAt > maxStaleMs;
          if (activeSession.adBlockPaused || isStale) {
            this.clearRewardTimer(userId);
            activeSession.adBlockPaused = true;
            try {
              ws.send(
                JSON.stringify({
                  type: "afk_paused",
                  reason: activeSession.hasReportedAdStatus ? "adblock" : "adblock_unverified",
                }),
              );
            } catch {}
            await this.sendState(userId, ws);
            return;
          }
        }
      }

      const coinsPerMinute = await this.getCoinsPerMinute(userId);
      let integerReward = Math.floor(coinsPerMinute);
      const frac = coinsPerMinute - integerReward;
      if (frac > 0) {
        activeSession.rewardCarry = (activeSession.rewardCarry || 0) + frac;
        if (activeSession.rewardCarry >= 1 - 1e-9) {
          integerReward += 1;
          activeSession.rewardCarry -= 1;
        }
      }
      const todayTotal = await this.getTodayAfkTotal(userId);
      if (!this.isLiveSession(userId, ws)) return;
      const remainingToday = Math.max(0, config.dailyCap - todayTotal);
      const rewardAmount = Math.min(integerReward, remainingToday);

      if (remainingToday <= 0) {
        try {
          ws.send(JSON.stringify({ type: "daily_cap_reached", dailyCap: config.dailyCap }));
        } catch {}
        this.cleanup(userId);
        ws.close(4004, "Daily cap reached");
        return;
      }

      if (rewardAmount > 0) {
        await this.db.$transaction(async (tx) => {
          await tx.user.update({
            where: { id: userId },
            data: {
              coins: { increment: rewardAmount },
              totalCoinsEarned: { increment: rewardAmount },
            },
          });

          const sessionMinutes = Math.round((Date.now() - activeSession.startTime) / 60000);

          await tx.transaction.create({
            data: {
              userId,
              type: "afk",
              amount: rewardAmount,
              description: "AFK Rewards",
              details: JSON.stringify({ sessionDuration: sessionMinutes }),
            },
          });
        });

        activeSession.coinsEarned += rewardAmount;
        // Clients cannot infer the payout from afk_state: the timer is reset by the time
        // the next state goes out, and fractional rates carry over between minutes.
        try {
          ws.send(
            JSON.stringify({ type: "afk_reward", amount: rewardAmount, sessionEarned: activeSession.coinsEarned }),
          );
        } catch {}
      }
      if (!this.isLiveSession(userId, ws)) return;
      this.updateSession(userId);
      await this.sendState(userId, ws);
      if (!this.isLiveSession(userId, ws)) return;
      this.scheduleNextReward(userId, ws);
    } catch (error: unknown) {
      console.error(`[ERROR] Failed to process reward for ${userId}:`, error);
      if (!this.isLiveSession(userId, ws)) return;
      this.cleanup(userId);
      ws.close(4000, "Failed to process reward");
    }
  }

  scheduleNextReward(userId: string, ws: WebSocket): void {
    this.clearRewardTimer(userId);
    const timeout = setTimeout(() => {
      void this.processReward(userId, ws);
    }, this.INTERVAL_MS);

    this.timeouts.set(userId, timeout);
  }

  private clearRewardTimer(userId: string): void {
    const timeout = this.timeouts.get(userId);
    if (timeout) {
      clearTimeout(timeout);
      this.timeouts.delete(userId);
    }
  }

  getLastReward(userId: string): number {
    return this.sessions.get(userId)?.lastReward || Date.now();
  }

  async sendState(userId: string, ws: WebSocket): Promise<void> {
    const session = this.sessions.get(userId);
    const lastRewardTime = this.getLastReward(userId);
    const nextRewardIn = session?.adBlockPaused
      ? this.INTERVAL_MS
      : Math.max(0, this.INTERVAL_MS - (Date.now() - lastRewardTime));
    const coinsPerMinute = await this.getCoinsPerMinute(userId);

    ws.send(
      JSON.stringify({
        type: "afk_state",
        coinsPerMinute,
        nextRewardIn,
        sessionEarned: session?.coinsEarned ?? 0,
        paused: Boolean(session?.adBlockPaused),
        pauseReason: session?.adBlockPaused ? "adblock" : null,
        timestamp: Date.now(),
      }),
    );
  }

  startStateUpdates(userId: string, ws: WebSocket): void {
    const updateState = () => {
      this.sendState(userId, ws).catch(() => {});
      const timeout = setTimeout(updateState, 1000);
      this.stateTimeouts.set(userId, timeout);
    };
    updateState();
  }

  cleanup(userId: string): void {
    this.clearRewardTimer(userId);

    const stateTimeout = this.stateTimeouts.get(userId);
    if (stateTimeout) {
      clearTimeout(stateTimeout);
      this.stateTimeouts.delete(userId);
    }

    const heartbeatTimer = this.heartbeatTimers.get(userId);
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      this.heartbeatTimers.delete(userId);
    }

    this.removeSession(userId);
  }
}

const storeConfig = getTypedSettings().api?.client?.coins?.store;
const RESOURCE_PRICES: Record<ResourceType, number> = {
  ram: storeConfig?.ram?.cost || 600,
  disk: storeConfig?.disk?.cost || 400,
  cpu: storeConfig?.cpu?.cost || 500,
  servers: storeConfig?.servers?.cost || 200,
};

const RESOURCE_MULTIPLIERS: Record<ResourceType, number> = {
  ram: 1024,
  disk: 5120,
  cpu: 100,
  servers: 1,
};

const MAX_RESOURCE_LIMITS: Record<ResourceType, number> = {
  ram: 96,
  disk: 200,
  cpu: 36,
  servers: 20,
};

const RESOURCE_FIELD_MAP: Record<ResourceType, ResourceField> = {
  ram: "extraRam",
  disk: "extraDisk",
  cpu: "extraCpu",
  servers: "extraServers",
};

function buildResourceWhere(
  userId: string,
  cost: number,
  field: ResourceField,
  maxAllowedCurrent: number,
): Prisma.UserWhereInput {
  switch (field) {
    case "extraRam":
      return { id: userId, coins: { gte: cost }, extraRam: { lte: maxAllowedCurrent } };
    case "extraDisk":
      return { id: userId, coins: { gte: cost }, extraDisk: { lte: maxAllowedCurrent } };
    case "extraCpu":
      return { id: userId, coins: { gte: cost }, extraCpu: { lte: maxAllowedCurrent } };
    case "extraServers":
      return { id: userId, coins: { gte: cost }, extraServers: { lte: maxAllowedCurrent } };
  }
}

function buildResourceUpdateData(
  cost: number,
  field: ResourceField,
  actualAmount: number,
): Prisma.UserUpdateManyMutationInput {
  switch (field) {
    case "extraRam":
      return { coins: { decrement: cost }, extraRam: { increment: actualAmount } };
    case "extraDisk":
      return { coins: { decrement: cost }, extraDisk: { increment: actualAmount } };
    case "extraCpu":
      return { coins: { decrement: cost }, extraCpu: { increment: actualAmount } };
    case "extraServers":
      return { coins: { decrement: cost }, extraServers: { increment: actualAmount } };
  }
}

function buildResourceIncrementData(
  field: ResourceField,
  actualAmount: number,
): Prisma.UserUpdateInput {
  switch (field) {
    case "extraRam":
      return { extraRam: { increment: actualAmount } };
    case "extraDisk":
      return { extraDisk: { increment: actualAmount } };
    case "extraCpu":
      return { extraCpu: { increment: actualAmount } };
    case "extraServers":
      return { extraServers: { increment: actualAmount } };
  }
}

function isResourceType(value: string): value is ResourceType {
  return value === "ram" || value === "disk" || value === "cpu" || value === "servers";
}

class StoreError extends Error {
  readonly code: string;

  constructor(message: string, code: string) {
    super(message);
    this.name = "StoreError";
    this.code = code;
  }
}

class Store {
  private readonly db: PrismaClient;

  constructor(db: PrismaClient) {
    this.db = db;
  }

  validateResourceAmount(resourceType: string, amount: number): boolean {
    if (!isResourceType(resourceType)) {
      throw new StoreError("Invalid resource type", "INVALID_RESOURCE");
    }
    if (!Number.isInteger(amount) || amount < 1) {
      throw new StoreError("Amount must be a positive integer", "INVALID_AMOUNT");
    }
    return true;
  }

  async updateResourceLimits(userId: string, resourceType: ResourceType, amount: number) {
    const field = RESOURCE_FIELD_MAP[resourceType];
    const actualAmount = amount * RESOURCE_MULTIPLIERS[resourceType];

    const user = await this.db.user.findUnique({
      where: { id: userId },
      select: { extraRam: true, extraDisk: true, extraCpu: true, extraServers: true },
    });

    const currentAmount = user?.[field] ?? 0;
    const newAmount = currentAmount + actualAmount;

    const maxLimit = MAX_RESOURCE_LIMITS[resourceType] * RESOURCE_MULTIPLIERS[resourceType];
    if (newAmount > maxLimit) {
      throw new StoreError("Resource limit exceeded", "RESOURCE_LIMIT_EXCEEDED");
    }

    const updatedUser = await this.db.user.update({
      where: { id: userId },
      data: buildResourceIncrementData(field, actualAmount),
    });

    return {
      ram: updatedUser.extraRam,
      disk: updatedUser.extraDisk,
      cpu: updatedUser.extraCpu,
      servers: updatedUser.extraServers,
    };
  }

  async logPurchase(userId: string, resourceType: ResourceType, amount: number, cost: number) {
    return await this.db.transaction.create({
      data: {
        userId,
        type: "store_purchase",
        amount: -cost,
        description: `Bought ${amount} ${resourceType}`,
        details: JSON.stringify({
          resource: resourceType,
          amount,
          cost,
        }),
      },
    });
  }
}

export interface StoreLoadOptions {
  getPerkFlags?: () => PerkFlags;
  getAdsConfig?: () => AdsConfig;
  resolveUserAdStatus?: (userId: string, isRootAdmin: boolean) => Promise<UserAdStatus>;
}

export function load(
  app: Application,
  db: PrismaClient,
  options: StoreLoadOptions = {},
): void {
  const resolvePerkFlags = options.getPerkFlags ?? (() => getPerkFlags());
  const resolveAdsConfig = options.getAdsConfig ?? (() => getAdsConfig());
  const afkManager = new AFKRewardsManager(
    db,
    resolvePerkFlags,
    resolveAdsConfig,
    options.resolveUserAdStatus,
  );
  const clusterId =
    process.env.CLUSTER_ID || `cluster-${Math.random().toString(36).substring(7)}`;
  const store = new Store(db);
  const authz = createAuthz(db);

  const storeApp = app as StoreApplication;
  storeApp.afkManager = afkManager;

  // Shared AFK session bootstrap for browser (/ws) and client apps (/ws/app/afk).
  async function startAfkSession(
    ws: WebSocket,
    req: Request,
    { source }: { source: AfkSource },
  ): Promise<void> {
    const isApp = source === "app";
    const authReq = req as unknown as AuthzRequest;
    const sessionUser = authz.getSessionUser(authReq);
    if (!sessionUser?.id) {
      ws.close(AFK_CLOSE_CODES.unauthorized, "Unauthorized");
      return;
    }
    const userId = String(sessionUser.id);

    try {
      const afkConfig = await afkManager.getConfig();
      if (!afkConfig.enabled) {
        ws.close(AFK_CLOSE_CODES.disabled, "AFK disabled");
        return;
      }

      const user = await db.user.findUnique({
        where: { id: userId },
        select: { email: true, discordId: true, isBanned: true },
      });
      if (!user || user.isBanned) {
        ws.close(AFK_CLOSE_CODES.banned, "banned");
        return;
      }

      if (isApp && !(await canUseAppAfk(db, userId, resolvePerkFlags()))) {
        ws.close(AFK_CLOSE_CODES.packRequired, "Pack required");
        return;
      }

      const todayTotal = await afkManager.getTodayAfkTotal(userId);
      if (todayTotal >= afkConfig.dailyCap) {
        try {
          ws.send(JSON.stringify({ type: "daily_cap_reached", dailyCap: afkConfig.dailyCap }));
        } catch {}
        ws.close(AFK_CLOSE_CODES.dailyCapReached, "Daily cap reached");
        return;
      }

      // No await between the check and the registration, so two concurrent
      // connections (e.g. web + app) can never both start a session.
      let requiresAdVerification = false;
      let isRootAdmin = false;
      if (!isApp) {
        const adsConfig = resolveAdsConfig();
        if (
          adsConfig.enabled &&
          adsConfig.antiAdblock.enabled &&
          adsConfig.antiAdblock.pauseAfkEarning
        ) {
          isRootAdmin = await authz.getAdminStatus(authReq).catch(() => false);
          requiresAdVerification = await afkManager.isAdVerificationRequired(userId, isRootAdmin);
        }
      }

      // A socket that closed during the checks above has already emitted "close",
      // so nothing would ever stop the timers of a session created for it.
      if (ws.readyState !== WebSocket.OPEN) return;

      if (afkManager.hasActiveSession(userId)) {
        ws.close(AFK_CLOSE_CODES.alreadyConnected, "Already connected");
        return;
      }

      afkManager.createSession(userId, clusterId, ws, {
        source,
        requiresPack: isApp,
        requiresAdVerification,
        isRootAdmin,
        getIsRootAdmin: () => authz.getAdminStatus(authReq).catch(() => false),
      });

      ws.on("close", () => {
        const session = afkManager.sessions.get(userId);
        // A rejected or replaced socket must not tear down another live session.
        if (!session || session.ws !== ws) return;

        const duration = Math.round((Date.now() - session.startTime) / 60000);
        const earned = session.coinsEarned;

        if (duration > 0 && earned > 0) {
          log(
            "afk_disconnect",
            `**${sessionUser.username}** ended AFK session (${source})\nDuration: **${duration} min**\nCoins earned: **${earned}**`,
          );
        }

        afkManager.cleanup(userId);
      });

      afkManager.scheduleNextReward(userId, ws);
      afkManager.startStateUpdates(userId, ws);

      if (isApp) afkManager.startHeartbeatWatch(userId, ws);
      {
        let lastPingAt = 0;
        let lastAdMsgAt = 0;
        let lastAdReported: boolean | null = null;
        ws.on("message", (data: WebSocket.RawData) => {
          const size =
            typeof data === "string"
              ? Buffer.byteLength(data)
              : Buffer.isBuffer(data)
                ? data.length
                : Array.isArray(data)
                  ? data.reduce((sum, buf) => sum + buf.length, 0)
                  : data.byteLength;
          if (size > APP_MESSAGE_MAX_BYTES) {
            ws.close(1009, "Message too large");
            return;
          }
          let message: unknown;
          try {
            message = JSON.parse(data.toString());
          } catch {
            return;
          }
          if (typeof message !== "object" || message === null) {
            return;
          }
          const msgObj = message as { type?: unknown; adBlockDetected?: unknown };

          if (msgObj.type === "ad_status" && !isApp) {
            if (typeof msgObj.adBlockDetected !== "boolean") return;
            const now = Date.now();
            if (lastAdReported === msgObj.adBlockDetected && now - lastAdMsgAt < 500) return;
            if (now - lastAdMsgAt < 50) return;
            lastAdMsgAt = now;
            lastAdReported = msgObj.adBlockDetected;
            afkManager.handleAdStatus(userId, ws, msgObj.adBlockDetected);
            return;
          }

          if (msgObj.type !== "ping") {
            return;
          }
          // Ignore ping floods: at most one accepted ping per second.
          const now = Date.now();
          if (now - lastPingAt < 1000) return;
          lastPingAt = now;
          afkManager.recordClientPing(userId, ws);
          if (!isApp) {
            afkManager.startHeartbeatWatch(userId, ws, {
              timeoutMs: WEB_HEARTBEAT_TIMEOUT_MS,
              checkMs: WEB_HEARTBEAT_CHECK_MS,
            });
          }
          try {
            ws.send(JSON.stringify({ type: "pong", timestamp: now }));
          } catch {}
        });
      }

      const clientIp = getClientIp(req as unknown as ClientIpRequest);
      log(
        "afk_connect",
        `**${sessionUser.username}** started an AFK session (${source})\nEmail: \`${user.email || "unknown"}\`\nDiscord: \`${user.discordId || "none"}\`\nIP: \`${clientIp || "unknown"}\``,
      );
    } catch (error: unknown) {
      console.error(`[ERROR] Failed to setup AFK session for ${userId}:`, error);
      ws.close(AFK_CLOSE_CODES.setupFailed, "Failed to setup AFK session");
    }
  }

  storeApp.ws?.("/ws", async function (ws: WebSocket, req: Request) {
    const authReq = req as unknown as AuthzRequest;
    const sessReq = req as StoreSessionRequest;
    if (!authz.hasUserSession(authReq) || sessReq.session?.twoFactorPending) {
      ws.close(AFK_CLOSE_CODES.unauthorized, "Unauthorized");
      return;
    }
    await startAfkSession(ws, req, { source: "web" });
  });

  // AFK for client apps (desktop/mobile). Same session cookie auth as the web
  // dashboard; reserved to Upgraded Pack / God Pack members when enabled in
  // config.toml (`[api.client.bundles] app_afk_access`).
  storeApp.ws?.("/ws/app/afk", async function (ws: WebSocket, req: Request) {
    const authReq = req as unknown as AuthzRequest;
    const sessReq = req as StoreSessionRequest;
    if (!authz.hasUserSession(authReq) || sessReq.session?.twoFactorPending) {
      ws.close(AFK_CLOSE_CODES.unauthorized, "Unauthorized");
      return;
    }
    if (!resolvePerkFlags().appAfkAccess) {
      ws.close(AFK_CLOSE_CODES.disabled, "App AFK disabled");
      return;
    }
    await startAfkSession(ws, req, { source: "app" });
  });

  // Lets a client app decide whether to offer AFK and how to connect.
  // Deliberately not under /api/v5/app/*: that prefix bypasses ban and
  // session-IP enforcement.
  app.get("/api/v5/afk/app", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    const authReq = req as unknown as AuthzRequest;
    const sessReq = req as StoreSessionRequest;
    if (!authz.hasUserSession(authReq) || sessReq.session?.twoFactorPending) {
      return res.status(401).json({ error: "Not authenticated" });
    }

    try {
      const sessionUser = authz.getSessionUser(authReq);
      if (!sessionUser?.id) return res.status(401).json({ error: "Not authenticated" });
      const userId = String(sessionUser.id);
      const flags = resolvePerkFlags();
      const [config, eligible, earnedToday, coinsPerMinute] = await Promise.all([
        afkManager.getConfig(),
        canUseAppAfk(db, userId, flags),
        afkManager.getTodayAfkTotal(userId),
        afkManager.getCoinsPerMinute(userId),
      ]);

      res.set("Cache-Control", "private, no-store");
      res.json({
        enabled: config.enabled && flags.appAfkAccess,
        eligible,
        requiredPacks: [...PACKS_WITH_APP_AFK],
        dailyCap: config.dailyCap,
        earnedToday,
        coinsPerMinute,
        activeSession: afkManager.hasActiveSession(userId),
        websocket: {
          path: "/ws/app/afk",
          heartbeatIntervalSeconds: APP_HEARTBEAT_INTERVAL_MS / 1000,
          heartbeatTimeoutSeconds: APP_HEARTBEAT_TIMEOUT_MS / 1000,
          closeCodes: AFK_CLOSE_CODES,
        },
      });
    } catch (error: unknown) {
      console.error("[AFK] Failed to resolve app AFK status:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.get("/api/store/config", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    try {
      const authReq = req as unknown as AuthzRequest;
      if (!authz.hasUserSession(authReq)) {
        return res.status(401).json({ error: "Unauthorized" });
      }

      const sessionUser = authz.getSessionUser(authReq);
      if (!sessionUser?.id) return res.status(401).json({ error: "Unauthorized" });
      const user = await db.user.findUnique({
        where: { id: String(sessionUser.id) },
        select: { coins: true },
      });
      const userCoins = user?.coins ?? 0;

      res.json({
        prices: {
          resources: RESOURCE_PRICES,
        },
        multipliers: RESOURCE_MULTIPLIERS,
        limits: MAX_RESOURCE_LIMITS,
        userBalance: userCoins,
        canAfford: {
          ram: userCoins >= RESOURCE_PRICES.ram,
          disk: userCoins >= RESOURCE_PRICES.disk,
          cpu: userCoins >= RESOURCE_PRICES.cpu,
          servers: userCoins >= RESOURCE_PRICES.servers,
        },
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      const stack = error instanceof Error ? error.stack : undefined;
      res.status(500).json({
        error: "Internal server error",
        message,
        stack: process.env.NODE_ENV === "development" ? stack : undefined,
      });
    }
  });

  app.get("/api/afk/config", validate(schemas.emptyPayload, "query"), async (_req: Request, res: Response) => {
    try {
      const config = await afkManager.getConfig();
      res.json(config);
    } catch {
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.get("/api/admin/afk/config", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    const authReq = req as unknown as AuthzRequest;
    if (!(await authz.getAdminStatus(authReq))) {
      return res.status(403).json({ error: "Forbidden" });
    }

    try {
      const config = await afkManager.getConfig();
      res.json(config);
    } catch {
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.post("/api/admin/afk/config", validate(schemas.afkConfigUpdate), async (req: Request, res: Response) => {
    const authReq = req as unknown as AuthzRequest;
    if (!(await authz.getAdminStatus(authReq))) {
      return res.status(403).json({ error: "Forbidden" });
    }

    try {
      const currentConfig = await afkManager.getConfig();
      const body = req.body as { enabled?: unknown; dailyCap?: unknown };
      const nextConfig: Partial<AfkConfig> = {};

      if (body.enabled !== undefined) {
        if (typeof body.enabled !== "boolean") {
          return res.status(400).json({ error: "Enabled must be a boolean" });
        }

        nextConfig.enabled = body.enabled;
      }

      if (body.dailyCap !== undefined) {
        const parsedCap = Number.parseInt(String(body.dailyCap), 10);
        if (Number.isNaN(parsedCap) || parsedCap < 1) {
          return res
            .status(400)
            .json({ error: "Daily cap must be an integer greater than or equal to 1" });
        }

        nextConfig.dailyCap = parsedCap;
      }

      const updatedConfig = await afkManager.setConfig({
        enabled: nextConfig.enabled ?? currentConfig.enabled,
        dailyCap: nextConfig.dailyCap ?? currentConfig.dailyCap,
      });

      res.json({ success: true, config: updatedConfig });
    } catch {
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.post(
    "/api/store/buy",
    authz.requireSession,
    requireTosAcceptance,
    validate(schemas.storeBuy),
    async (req: Request, res: Response) => {
    try {
      const authReq = req as unknown as AuthzRequest;
      if (!authz.hasUserSession(authReq)) {
        return res.status(401).json({ error: "Unauthorized" });
      }

      const sessionUser = authz.getSessionUser(authReq);
      if (!sessionUser?.id) return res.status(401).json({ error: "Unauthorized" });
      const userId = String(sessionUser.id);
      const { resourceType, amount } = req.body as { resourceType: string; amount: number };

      if (!isResourceType(resourceType)) {
        return res.status(400).json({ error: "Invalid resource type", code: "INVALID_RESOURCE" });
      }

      const cost = RESOURCE_PRICES[resourceType] * amount;
      const field = RESOURCE_FIELD_MAP[resourceType];
      const actualAmount = amount * RESOURCE_MULTIPLIERS[resourceType];
      const maxLimit = MAX_RESOURCE_LIMITS[resourceType] * RESOURCE_MULTIPLIERS[resourceType];

      type StoreTxResult =
        | {
            ok: true;
            updatedUser: {
              coins: number;
              extraRam: number;
              extraDisk: number;
              extraCpu: number;
              extraServers: number;
            };
          }
        | { ok: false; status: number; body: Record<string, unknown> };

      const txResult: StoreTxResult = await db.$transaction(async (tx) => {
        const updated = await tx.user.updateMany({
          where: buildResourceWhere(userId, cost, field, maxLimit - actualAmount),
          data: buildResourceUpdateData(cost, field, actualAmount),
        });

        if (updated.count === 1) {
          const updatedUser = await tx.user.findUnique({
            where: { id: userId },
            select: { coins: true, extraRam: true, extraDisk: true, extraCpu: true, extraServers: true },
          });
          if (!updatedUser) {
            return { ok: false, status: 404, body: { error: "User not found" } };
          }
          return { ok: true, updatedUser };
        }

        const current = await tx.user.findUnique({
          where: { id: userId },
          select: { coins: true },
        });
        const userCoins = current?.coins ?? 0;
        if (userCoins < cost) {
          return {
            ok: false,
            status: 402,
            body: { error: "Insufficient funds", required: cost, balance: userCoins },
          };
        }
        return {
          ok: false,
          status: 400,
          body: { error: "Resource limit exceeded", code: "RESOURCE_LIMIT_EXCEEDED" },
        };
      });

      if (!txResult.ok) {
        return res.status(txResult.status).json(txResult.body);
      }

      const updatedUser = txResult.updatedUser;

      const purchase = await store.logPurchase(userId, resourceType, amount, cost);

      res.json({
        success: true,
        purchase,
        resources: {
          ram: updatedUser.extraRam,
          disk: updatedUser.extraDisk,
          cpu: updatedUser.extraCpu,
          servers: updatedUser.extraServers,
        },
        remainingCoins: updatedUser.coins,
      });
    } catch (error: unknown) {
      if (error instanceof StoreError) {
        return res.status(400).json({ error: error.message, code: error.code });
      }
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.get("/api/store/history", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    try {
      const authReq = req as unknown as AuthzRequest;
      if (!authz.hasUserSession(authReq)) {
        return res.status(401).json({ error: "Unauthorized" });
      }
      const sessionUser = authz.getSessionUser(authReq);
      if (!sessionUser?.id) return res.status(401).json({ error: "Unauthorized" });
      const history = await db.transaction.findMany({
        where: { userId: String(sessionUser.id), type: "store_purchase" },
        orderBy: { createdAt: "desc" },
      });
      res.json(
        history.map((h) => ({
          ...h,
          ...(JSON.parse(h.details || "{}") as Record<string, unknown>),
        })),
      );
    } catch {
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.get("/api/store/resources", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    try {
      const authReq = req as unknown as AuthzRequest;
      if (!authz.hasUserSession(authReq)) {
        return res.status(401).json({ error: "Unauthorized" });
      }
      const sessionUser = authz.getSessionUser(authReq);
      if (!sessionUser?.id) return res.status(401).json({ error: "Unauthorized" });
      const user = await db.user.findUnique({
        where: { id: String(sessionUser.id) },
        select: { extraRam: true, extraDisk: true, extraCpu: true, extraServers: true },
      });
      res.json({
        ram: user?.extraRam ?? 0,
        disk: user?.extraDisk ?? 0,
        cpu: user?.extraCpu ?? 0,
        servers: user?.extraServers ?? 0,
      });
    } catch {
      res.status(500).json({ error: "Internal server error" });
    }
  });
}
