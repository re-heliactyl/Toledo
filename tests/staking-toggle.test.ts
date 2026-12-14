import assert from "node:assert";
import express from "express";
import { schemas } from "../handlers/validate.ts";
import {
  STAKING_CONFIG_KEY,
  getStakingConfig,
  setStakingConfig,
  isStakingEnabled,
} from "../handlers/stakingConfig.ts";
import * as stakingModule from "../modules/staking.ts";

interface MockUser {
  id: string;
  username: string;
  coins: number;
  isBanned: boolean;
}

interface MockStake {
  id: string;
  userId: string;
  planId: string;
  amount: number;
  accruedRewards: number;
  lastRewardAt: Date;
  status: string;
  createdAt: Date;
  penalty?: number;
  returnedAmount?: number;
}

interface MockTransaction {
  id: string;
  type?: string;
  createdAt: Date;
  [key: string]: unknown;
}

interface MockNotification {
  id: string;
  action?: string;
  createdAt: Date;
  [key: string]: unknown;
}

interface MockRequest {
  body: Record<string, unknown>;
  headers?: Record<string, string>;
  session: Record<string, unknown>;
  ip?: string;
  app?: express.Application;
}

interface MockResponse {
  status(code: number): this;
  json(payload: unknown): this;
  set(): this;
}

type RouteHandler = (req: MockRequest, res: MockResponse, next: () => void) => Promise<unknown> | unknown;

interface RouterLayer {
  route?: {
    path: string;
    methods: Record<string, boolean>;
    stack: Array<{ handle: RouteHandler }>;
  };
}

function createMockDb({
  users = [],
  stakes = [],
  kv = {},
}: {
  users?: MockUser[];
  stakes?: MockStake[];
  kv?: Record<string, string>;
} = {}) {
  const kvMap = new Map<string, string>(Object.entries(kv));
  const userList: MockUser[] = users.map((u) => ({ ...u }));
  const stakeList: MockStake[] = stakes.map((s) => ({ ...s }));
  const transactions: MockTransaction[] = [];
  const notifications: MockNotification[] = [];

  const db: {
    kvMap: Map<string, string>;
    userList: MockUser[];
    stakeList: MockStake[];
    transactions: MockTransaction[];
    notifications: MockNotification[];
    heliactyl: {
      findUnique(args: { where: { key: string } }): Promise<{ key: string; value: string } | null>;
      upsert(args: {
        where: { key: string };
        create: { value: string };
        update: { value: string };
      }): Promise<{ key: string; value: string }>;
    };
    user: {
      findUnique(args: { where: { id: string } }): Promise<MockUser | null>;
      update(args: {
        where: { id: string };
        data: { coins?: { increment?: number } };
      }): Promise<MockUser>;
    };
    userPack: {
      findMany(): Promise<unknown[]>;
      findFirst(): Promise<null>;
    };
    stake: {
      findMany(args?: { where?: { status?: string; userId?: string } }): Promise<MockStake[]>;
      updateMany(args: {
        where: { id: string; status?: string };
        data: Partial<MockStake>;
      }): Promise<{ count: number }>;
    };
    transaction: {
      create(args: { data: Record<string, unknown> }): Promise<MockTransaction>;
    };
    notification: {
      create(args: { data: Record<string, unknown> }): Promise<MockNotification>;
    };
    $transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T>;
  } = {
    kvMap,
    userList,
    stakeList,
    transactions,
    notifications,
    heliactyl: {
      async findUnique({ where }: { where: { key: string } }) {
        return kvMap.has(where.key) ? { key: where.key, value: kvMap.get(where.key) ?? "" } : null;
      },
      async upsert({
        where,
        create,
        update,
      }: {
        where: { key: string };
        create: { value: string };
        update: { value: string };
      }) {
        kvMap.set(where.key, kvMap.has(where.key) ? update.value : create.value);
        return { key: where.key, value: kvMap.get(where.key) ?? "" };
      },
    },
    user: {
      async findUnique({ where }: { where: { id: string } }) {
        return userList.find((u) => u.id === where.id) ?? null;
      },
      async update({
        where,
        data,
      }: {
        where: { id: string };
        data: { coins?: { increment?: number } };
      }) {
        const user = userList.find((u) => u.id === where.id);
        if (!user) throw new Error("User not found");
        if (data.coins?.increment !== undefined) {
          user.coins += data.coins.increment;
        }
        return user;
      },
    },
    userPack: {
      async findMany() {
        return [];
      },
      async findFirst() {
        return null;
      },
    },
    stake: {
      async findMany({ where }: { where?: { status?: string; userId?: string } } = {}) {
        return stakeList.filter((s) => {
          if (where?.status && s.status !== where.status) return false;
          if (where?.userId && s.userId !== where.userId) return false;
          return true;
        });
      },
      async updateMany({
        where,
        data,
      }: {
        where: { id: string; status?: string };
        data: Partial<MockStake>;
      }) {
        let count = 0;
        for (const s of stakeList) {
          if (s.id === where.id && (!where.status || s.status === where.status)) {
            Object.assign(s, data);
            count += 1;
          }
        }
        return { count };
      },
    },
    transaction: {
      async create({ data }: { data: Record<string, unknown> }) {
        const record: MockTransaction = {
          id: `txn_${transactions.length + 1}`,
          createdAt: new Date(),
          ...data,
        };
        transactions.push(record);
        return record;
      },
    },
    notification: {
      async create({ data }: { data: Record<string, unknown> }) {
        const record: MockNotification = {
          id: `notif_${notifications.length + 1}`,
          createdAt: new Date(),
          ...data,
        };
        notifications.push(record);
        return record;
      },
    },
    async $transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      return fn(db);
    },
  };

  return db;
}

function getRouteHandler(app: express.Application, method: string, routePath: string): RouteHandler[] {
  const appWithRouter = app as unknown as {
    _router?: { stack: RouterLayer[] };
    router?: { stack: RouterLayer[] };
  };
  const router = appWithRouter._router ?? appWithRouter.router;
  assert.ok(router, "Express router must exist");
  const layer = router.stack.find(
    (entry) => entry.route && entry.route.path === routePath && entry.route.methods[method],
  );
  if (!layer || !layer.route) throw new Error(`Route not found: ${method.toUpperCase()} ${routePath}`);
  return layer.route.stack.map((s) => s.handle);
}

async function invokeChain(
  handlers: RouteHandler[],
  req: MockRequest,
): Promise<{ statusCode: number; body: Record<string, unknown> | null }> {
  let statusCode = 200;
  let body: Record<string, unknown> | null = null;
  const res: MockResponse = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(payload: unknown) {
      body = payload as Record<string, unknown>;
      return this;
    },
    set() {
      return this;
    },
  };

  for (const handler of handlers) {
    let nextCalled = false;
    await handler(req, res, () => {
      nextCalled = true;
    });
    if (!nextCalled && body !== null) {
      break;
    }
  }
  return { statusCode, body };
}

async function runTests(): Promise<void> {
  console.log("--- Testing staking toggle & refund ---");

  assert.strictEqual(schemas.stakingConfigUpdate.safeParse({ enabled: true }).success, true);
  assert.strictEqual(schemas.stakingConfigUpdate.safeParse({ enabled: false }).success, true);
  assert.strictEqual(schemas.stakingConfigUpdate.safeParse({}).success, false);
  assert.strictEqual(schemas.stakingConfigUpdate.safeParse({ enabled: "false" }).success, false);
  console.log("✔ Zod schema validates stakingConfigUpdate");

  const db = createMockDb({
    users: [
      { id: "u1", username: "alice", coins: 100, isBanned: false },
      { id: "u2", username: "bob", coins: 50, isBanned: false },
    ],
    stakes: [
      {
        id: "s1",
        userId: "u1",
        planId: "gold",
        amount: 1000,
        accruedRewards: 25.9,
        lastRewardAt: new Date(),
        status: "active",
        createdAt: new Date(),
      },
      {
        id: "s2",
        userId: "u2",
        planId: "platinum",
        amount: 2500,
        accruedRewards: 0,
        lastRewardAt: new Date(),
        status: "active",
        createdAt: new Date(),
      },
      {
        id: "s3",
        userId: "u1",
        planId: "flexible",
        amount: 200,
        accruedRewards: 10,
        lastRewardAt: new Date(),
        status: "completed",
        createdAt: new Date(),
      },
    ],
  });

  type StakingConfigDb = Parameters<typeof getStakingConfig>[0];
  // Default enabled
  assert.deepStrictEqual(await getStakingConfig(db as unknown as StakingConfigDb), { enabled: true });
  assert.strictEqual(await isStakingEnabled(db as unknown as StakingConfigDb), true);

  await setStakingConfig(db as unknown as StakingConfigDb, { enabled: false });
  assert.strictEqual(await isStakingEnabled(db as unknown as StakingConfigDb), false);
  assert.strictEqual(JSON.parse(db.kvMap.get(STAKING_CONFIG_KEY) ?? "{}").enabled, false);
  await setStakingConfig(db as unknown as StakingConfigDb, { enabled: true });
  console.log("✔ stakingConfig persists toggle state in db.heliactyl");

  // Wire staking module with Express
  const app = express();
  let cacheInvalidated = false;
  app.locals.invalidatePublicSettingsCache = (): void => {
    cacheInvalidated = true;
  };
  stakingModule.load(
    app,
    db as unknown as Parameters<typeof stakingModule.load>[1],
  );

  // Admin disables saving -> refunds active stakes without penalty
  const adminPostHandlers = getRouteHandler(app, "post", "/api/admin/staking/config");

  const nonAdminReq: MockRequest = {
    body: { enabled: false },
    headers: {},
    session: {
      userinfo: { id: "u2", username: "bob" },
      skyport: { id: 2, is_admin: false },
      adminStatusCache: { isAdmin: false, source: "skyport", userId: "u2", timestamp: Date.now() },
    },
    ip: "127.0.0.1",
    app,
  };
  const forbiddenRes = await invokeChain(adminPostHandlers, nonAdminReq);
  assert.strictEqual(forbiddenRes.statusCode, 403);

  const adminReq: MockRequest = {
    body: { enabled: false },
    headers: {},
    session: {
      userinfo: { id: "u1", username: "alice" },
      skyport: { id: 1, is_admin: true },
      pterodactyl: { id: 1, root_admin: true, attributes: { is_admin: true } },
      adminStatusCache: { isAdmin: true, source: "skyport", userId: "u1", timestamp: Date.now() },
    },
    ip: "127.0.0.1",
    app,
  };

  const disableRes = await invokeChain(adminPostHandlers, adminReq);
  assert.strictEqual(disableRes.statusCode, 200);
  assert.ok(disableRes.body);
  assert.strictEqual(disableRes.body.success, true);
  assert.strictEqual((disableRes.body.config as { enabled?: boolean }).enabled, false);
  assert.strictEqual(cacheInvalidated, true);
  assert.deepStrictEqual(disableRes.body.refundSummary, {
    refundedStakesCount: 2,
    refundedUsersCount: 2,
    totalPrincipalRefunded: 3500,
    totalRewardsRefunded: 25,
    totalCoinsRefunded: 3525,
  });

  // User balances incremented (no penalty!)
  assert.strictEqual(db.userList.find((u) => u.id === "u1")?.coins, 100 + 1025);
  assert.strictEqual(db.userList.find((u) => u.id === "u2")?.coins, 50 + 2500);
  // Stakes marked cancelled with penalty 0; completed stake untouched
  const s1 = db.stakeList.find((s) => s.id === "s1");
  const s2 = db.stakeList.find((s) => s.id === "s2");
  const s3 = db.stakeList.find((s) => s.id === "s3");
  assert.strictEqual(s1?.status, "cancelled");
  assert.strictEqual(s1?.penalty, 0);
  assert.strictEqual(s1?.returnedAmount, 1025);
  assert.strictEqual(s2?.status, "cancelled");
  assert.strictEqual(s2?.returnedAmount, 2500);
  assert.strictEqual(s3?.status, "completed");
  assert.strictEqual(db.transactions.filter((t) => t.type === "stake_refund").length, 2);
  assert.strictEqual(db.notifications.filter((n) => n.action === "staking:disabled_refund").length, 2);
  console.log("✔ Disabling Saving refunds all active stakes (principal + rewards, zero penalty)");

  // Creating a stake while disabled returns 403 STAKING_DISABLED
  const createHandlers = getRouteHandler(app, "post", "/api/staking/stakes");
  const createRes = await invokeChain(createHandlers, {
    body: { planId: "flexible", amount: 100, tosAccepted: true },
    session: { userinfo: { id: "u1", username: "alice" } },
  });
  assert.strictEqual(createRes.statusCode, 403);
  assert.strictEqual(createRes.body?.code, "STAKING_DISABLED");
  console.log("✔ New stake creation blocked with 403 STAKING_DISABLED while disabled");

  // Re-enabling works cleanly
  const enableRes = await invokeChain(adminPostHandlers, {
    ...adminReq,
    body: { enabled: true },
  });
  assert.strictEqual(enableRes.statusCode, 200);
  assert.ok(enableRes.body);
  assert.strictEqual((enableRes.body.config as { enabled?: boolean }).enabled, true);
  assert.strictEqual(enableRes.body.refundSummary, null);
  console.log("✔ Re-enabling Saving restores enabled: true");

  process.exit(0);
}

runTests().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
