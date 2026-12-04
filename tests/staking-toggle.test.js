"use strict";

const assert = require("assert");
const express = require("express");
const { schemas } = require("../handlers/validate");
const {
  STAKING_CONFIG_KEY,
  getStakingConfig,
  setStakingConfig,
  isStakingEnabled,
} = require("../handlers/stakingConfig");

function createMockDb({ users = [], stakes = [], kv = {} } = {}) {
  const kvMap = new Map(Object.entries(kv));
  const userList = users.map((u) => ({ ...u }));
  const stakeList = stakes.map((s) => ({ ...s }));
  const transactions = [];
  const notifications = [];

  const db = {
    kvMap,
    userList,
    stakeList,
    transactions,
    notifications,
    heliactyl: {
      async findUnique({ where }) {
        return kvMap.has(where.key) ? { key: where.key, value: kvMap.get(where.key) } : null;
      },
      async upsert({ where, create, update }) {
        kvMap.set(where.key, kvMap.has(where.key) ? update.value : create.value);
        return { key: where.key, value: kvMap.get(where.key) };
      },
    },
    user: {
      async findUnique({ where }) {
        return userList.find((u) => u.id === where.id) || null;
      },
      async update({ where, data }) {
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
      async findMany({ where } = {}) {
        return stakeList.filter((s) => {
          if (where?.status && s.status !== where.status) return false;
          if (where?.userId && s.userId !== where.userId) return false;
          return true;
        });
      },
      async updateMany({ where, data }) {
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
      async create({ data }) {
        const record = { id: `txn_${transactions.length + 1}`, createdAt: new Date(), ...data };
        transactions.push(record);
        return record;
      },
    },
    notification: {
      async create({ data }) {
        const record = { id: `notif_${notifications.length + 1}`, createdAt: new Date(), ...data };
        notifications.push(record);
        return record;
      },
    },
    async $transaction(fn) {
      return fn(db);
    },
  };

  return db;
}

function getRouteHandler(app, method, routePath) {
  const router = app._router || app.router;
  const layer = router.stack.find(
    (entry) => entry.route && entry.route.path === routePath && entry.route.methods[method]
  );
  if (!layer) throw new Error(`Route not found: ${method.toUpperCase()} ${routePath}`);
  return layer.route.stack.map((s) => s.handle);
}

async function invokeChain(handlers, req) {
  let statusCode = 200;
  let body = null;
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    json(payload) {
      body = payload;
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

async function runTests() {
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

  // Default enabled
  assert.deepStrictEqual(await getStakingConfig(db), { enabled: true });
  assert.strictEqual(await isStakingEnabled(db), true);

  await setStakingConfig(db, { enabled: false });
  assert.strictEqual(await isStakingEnabled(db), false);
  assert.strictEqual(JSON.parse(db.kvMap.get(STAKING_CONFIG_KEY)).enabled, false);
  await setStakingConfig(db, { enabled: true });
  console.log("✔ stakingConfig persists toggle state in db.heliactyl");

  // Wire staking module with Express
  const app = express();
  let cacheInvalidated = false;
  app.locals.invalidatePublicSettingsCache = () => {
    cacheInvalidated = true;
  };
  const stakingModule = require("../modules/staking");
  stakingModule.load(app, db);

  // Admin disables saving -> refunds active stakes without penalty
  const adminPostHandlers = getRouteHandler(app, "post", "/api/admin/staking/config");

  const nonAdminReq = {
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

  const adminReq = {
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
  assert.strictEqual(disableRes.body.success, true);
  assert.strictEqual(disableRes.body.config.enabled, false);
  assert.strictEqual(cacheInvalidated, true);
  assert.deepStrictEqual(disableRes.body.refundSummary, {
    refundedStakesCount: 2,
    refundedUsersCount: 2,
    totalPrincipalRefunded: 3500,
    totalRewardsRefunded: 25,
    totalCoinsRefunded: 3525,
  });

  // User balances incremented (no penalty!)
  assert.strictEqual(db.userList.find((u) => u.id === "u1").coins, 100 + 1025);
  assert.strictEqual(db.userList.find((u) => u.id === "u2").coins, 50 + 2500);
  // Stakes marked cancelled with penalty 0; completed stake untouched
  const s1 = db.stakeList.find((s) => s.id === "s1");
  const s2 = db.stakeList.find((s) => s.id === "s2");
  const s3 = db.stakeList.find((s) => s.id === "s3");
  assert.strictEqual(s1.status, "cancelled");
  assert.strictEqual(s1.penalty, 0);
  assert.strictEqual(s1.returnedAmount, 1025);
  assert.strictEqual(s2.status, "cancelled");
  assert.strictEqual(s2.returnedAmount, 2500);
  assert.strictEqual(s3.status, "completed");
  assert.strictEqual(db.transactions.filter((t) => t.type === "stake_refund").length, 2);
  assert.strictEqual(db.notifications.filter((n) => n.action === "staking:disabled_refund").length, 2);
  console.log("✔ Disabling Saving refunds all active stakes (principal + rewards, zero penalty)");

  // Creating a stake while disabled returns 403 STAKING_DISABLED
  const createHandlers = getRouteHandler(app, "post", "/api/staking/stakes");
  const createRes = await invokeChain(createHandlers, {
    body: { planId: "flexible", amount: 100 },
    session: { userinfo: { id: "u1", username: "alice" } },
  });
  assert.strictEqual(createRes.statusCode, 403);
  assert.strictEqual(createRes.body.code, "STAKING_DISABLED");
  console.log("✔ New stake creation blocked with 403 STAKING_DISABLED while disabled");

  // Re-enabling works cleanly
  const enableRes = await invokeChain(adminPostHandlers, {
    ...adminReq,
    body: { enabled: true },
  });
  assert.strictEqual(enableRes.statusCode, 200);
  assert.strictEqual(enableRes.body.config.enabled, true);
  assert.strictEqual(enableRes.body.refundSummary, null);
  console.log("✔ Re-enabling Saving restores enabled: true");

  process.exit(0);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
