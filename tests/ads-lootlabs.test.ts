import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import expressWs from "express-ws";
import WebSocket from "ws";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import { getAdsConfig, sanitizeScriptUrl, toPublicAdsConfig } from "../handlers/adsConfig.ts";
import { resolveUserAdStatus, type AdsExemptionDb } from "../handlers/adsExemption.ts";
import { sanitizeRequestUrlForLog } from "../handlers/console.ts";
import { hashClientIp, defaultGenerateMonetizedUrl } from "../handlers/lootlabsClient.ts";
import axios from "axios";
import { schemas } from "../handlers/validate.ts";
import * as adsModule from "../modules/ads.ts";
import * as lootlabsModule from "../modules/lootlabs.ts";
import * as storeModule from "../modules/store.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

interface MockUser {
  id: string;
  email: string;
  username: string;
  password: string;
  skyportId: number | null;
  discordId: string | null;
  isBanned: boolean;
  coins: number;
  totalCoinsEarned: number;
}

interface MockPack {
  id: string;
  userId: string;
  type: string;
  status: string;
  expiresAt: Date;
}

interface MockRole {
  id: string;
  name: string;
  permissions: string;
}

interface MockUserRole {
  userId: string;
  roleId: string;
}

interface MockTransaction {
  id: string;
  userId: string;
  type: string;
  amount: number;
  description: string;
  details: string | null;
  externalId: string | null;
  createdAt: Date;
}

interface MockRenewal {
  id: string;
  serverId: string;
  panelId: number | null;
  userId: string | null;
  expiresAt: Date;
  lastRenewedAt: Date | null;
  renewalCount: number;
  isActive: boolean;
  expiredAt: Date | null;
}

interface MockLootLabsSession {
  id: string;
  token: string;
  userId: string;
  purpose: string;
  serverId: string | null;
  rewardCoins: number;
  renewalExtensionHours: number;
  status: string;
  lootlabsUniqueId: string | null;
  postbackVerifiedAt: Date | null;
  ipHash: string | null;
  userAgentHash: string | null;
  lootlabsLinkUrl: string | null;
  expiresAt: Date;
  completedAt: Date | null;
  createdAt: Date;
}

function createInMemoryDb() {
  let seq = 1;
  const nextId = (prefix: string) => `${prefix}_${seq++}`;

  const users = new Map<string, MockUser>();
  const userPacks: MockPack[] = [];
  const roles = new Map<string, MockRole>();
  const userRoles: MockUserRole[] = [];
  const transactions: MockTransaction[] = [];
  const serverRenewals = new Map<string, MockRenewal>();
  const lootLabsSessions = new Map<string, MockLootLabsSession>();

  let txQueue: Promise<unknown> = Promise.resolve();

  const dbObj = {
    heliactyl: {
      async findUnique() {
        return null;
      },
      async upsert() {
        return {};
      },
    },
    user: {
      async create({ data }: { data: Partial<MockUser> & { id?: string; email: string; username: string } }) {
        const record: MockUser = {
          id: data.id ?? nextId("usr"),
          email: data.email,
          username: data.username,
          password: data.password ?? "x",
          skyportId: data.skyportId ?? null,
          discordId: data.discordId ?? null,
          isBanned: data.isBanned ?? false,
          coins: data.coins ?? 0,
          totalCoinsEarned: data.totalCoinsEarned ?? 0,
        };
        users.set(record.id, record);
        return record;
      },
      async createMany({ data }: { data: Array<Partial<MockUser> & { email: string; username: string }> }) {
        for (const item of data) {
          await this.create({ data: item });
        }
        return { count: data.length };
      },
      async findUnique({
        where,
        include,
      }: {
        where: { id: string };
        include?: { roles?: unknown };
        select?: Record<string, unknown>;
      }) {
        const user = users.get(where.id);
        if (!user) return null;
        if (include?.roles) {
          const assigned = userRoles
            .filter((ur) => ur.userId === user.id)
            .map((ur) => ({ role: roles.get(ur.roleId) ?? null }));
          return { ...user, roles: assigned };
        }
        const assigned = userRoles
          .filter((ur) => ur.userId === user.id)
          .map((ur) => ({ role: roles.get(ur.roleId) ?? null }));
        return { ...user, roles: assigned };
      },
      async update({
        where,
        data,
      }: {
        where: { id: string };
        data: {
          coins?: { increment?: number } | number;
          totalCoinsEarned?: { increment?: number } | number;
        };
      }) {
        const user = users.get(where.id);
        if (!user) throw new Error("User not found");
        if (typeof data.coins === "number") user.coins = data.coins;
        else if (data.coins?.increment) user.coins += data.coins.increment;
        if (typeof data.totalCoinsEarned === "number") user.totalCoinsEarned = data.totalCoinsEarned;
        else if (data.totalCoinsEarned?.increment) {
          user.totalCoinsEarned += data.totalCoinsEarned.increment;
        }
        return user;
      },
    },
    userPack: {
      async create({ data }: { data: Omit<MockPack, "id"> }) {
        const rec: MockPack = { id: nextId("pack"), ...data };
        userPacks.push(rec);
        return rec;
      },
      async createMany({ data }: { data: Array<Omit<MockPack, "id">> }) {
        for (const item of data) {
          await this.create({ data: item });
        }
        return { count: data.length };
      },
      async findFirst({
        where,
      }: {
        where: {
          userId: string;
          type: string | { in: string[] };
          status: string;
          expiresAt: { gt: Date };
        };
      }) {
        const types = typeof where.type === "string" ? [where.type] : where.type.in;
        return (
          userPacks.find(
            (p) =>
              p.userId === where.userId &&
              types.includes(p.type) &&
              p.status === where.status &&
              p.expiresAt > where.expiresAt.gt,
          ) ?? null
        );
      },
      async findMany({
        where,
      }: {
        where: {
          userId: string;
          type: { in: string[] };
          status: string;
          expiresAt: { gt: Date };
        };
      }) {
        return userPacks.filter(
          (p) =>
            p.userId === where.userId &&
            where.type.in.includes(p.type) &&
            p.status === where.status &&
            p.expiresAt > where.expiresAt.gt,
        );
      },
    },
    role: {
      async create({ data }: { data: { name: string; permissions: string } }) {
        const role: MockRole = { id: nextId("role"), ...data };
        roles.set(role.id, role);
        return role;
      },
    },
    userRole: {
      async create({ data }: { data: MockUserRole }) {
        userRoles.push(data);
        return data;
      },
    },
    transaction: {
      async create({
        data,
      }: {
        data: {
          userId: string;
          type: string;
          amount: number;
          description: string;
          details?: string | null;
          externalId?: string | null;
        };
      }) {
        if (data.externalId && transactions.some((t) => t.externalId === data.externalId)) {
          throw new Error("Unique constraint failed on externalId");
        }
        const rec: MockTransaction = {
          id: nextId("txn"),
          userId: data.userId,
          type: data.type,
          amount: data.amount,
          description: data.description,
          details: data.details ?? null,
          externalId: data.externalId ?? null,
          createdAt: new Date(),
        };
        transactions.push(rec);
        return rec;
      },
      async count({ where }: { where: { userId?: string; type?: string } }) {
        return transactions.filter(
          (t) =>
            (!where.userId || t.userId === where.userId) &&
            (!where.type || t.type === where.type),
        ).length;
      },
      async aggregate({
        where,
      }: {
        where: { userId: string; type: string; createdAt?: { gte: Date } };
      }) {
        const sum = transactions
          .filter(
            (t) =>
              t.userId === where.userId &&
              t.type === where.type &&
              (!where.createdAt?.gte || t.createdAt >= where.createdAt.gte),
          )
          .reduce((acc, t) => acc + t.amount, 0);
        return { _sum: { amount: sum } };
      },
    },
    serverRenewal: {
      async create({ data }: { data: Partial<MockRenewal> & { serverId: string; expiresAt: Date } }) {
        const rec: MockRenewal = {
          id: nextId("ren"),
          serverId: data.serverId,
          panelId: data.panelId ?? null,
          userId: data.userId ?? null,
          expiresAt: data.expiresAt,
          lastRenewedAt: data.lastRenewedAt ?? null,
          renewalCount: data.renewalCount ?? 0,
          isActive: data.isActive ?? true,
          expiredAt: data.expiredAt ?? null,
        };
        serverRenewals.set(rec.serverId, rec);
        return rec;
      },
      async findUnique({ where }: { where: { serverId: string } }) {
        return serverRenewals.get(where.serverId) ?? null;
      },
      async findFirst({
        where,
      }: {
        where: { userId?: string; OR?: Array<{ serverId?: string; panelId?: number }> };
      }) {
        for (const rec of serverRenewals.values()) {
          if (where.userId && rec.userId !== where.userId) continue;
          if (!where.OR) return rec;
          if (
            where.OR.some(
              (cond) =>
                (cond.serverId && cond.serverId === rec.serverId) ||
                (cond.panelId !== undefined && cond.panelId === rec.panelId),
            )
          ) {
            return rec;
          }
        }
        return null;
      },
      async update({
        where,
        data,
      }: {
        where: { serverId: string };
        data: Partial<Omit<MockRenewal, "renewalCount">> & {
          renewalCount?: number | { increment: number };
        };
      }) {
        const rec = serverRenewals.get(where.serverId);
        if (!rec) throw new Error("ServerRenewal not found");
        if (data.expiresAt !== undefined) rec.expiresAt = data.expiresAt;
        if (data.lastRenewedAt !== undefined) rec.lastRenewedAt = data.lastRenewedAt;
        if (data.expiredAt !== undefined) rec.expiredAt = data.expiredAt;
        if (data.isActive !== undefined) rec.isActive = data.isActive;
        if (typeof data.renewalCount === "number") rec.renewalCount = data.renewalCount;
        else if (data.renewalCount?.increment) rec.renewalCount += data.renewalCount.increment;
        return rec;
      },
    },
    lootLabsSession: {
      async create({
        data,
      }: {
        data: Omit<
          MockLootLabsSession,
          "id" | "createdAt" | "completedAt" | "lootlabsLinkUrl" | "lootlabsUniqueId" | "postbackVerifiedAt"
        > & {
          lootlabsLinkUrl?: string | null;
          lootlabsUniqueId?: string | null;
          postbackVerifiedAt?: Date | null;
          completedAt?: Date | null;
        };
      }) {
        const rec: MockLootLabsSession = {
          id: nextId("ll"),
          token: data.token,
          userId: data.userId,
          purpose: data.purpose,
          serverId: data.serverId ?? null,
          rewardCoins: data.rewardCoins,
          renewalExtensionHours: data.renewalExtensionHours,
          status: data.status ?? "pending",
          lootlabsUniqueId: data.lootlabsUniqueId ?? null,
          postbackVerifiedAt: data.postbackVerifiedAt ?? null,
          ipHash: data.ipHash ?? null,
          userAgentHash: data.userAgentHash ?? null,
          lootlabsLinkUrl: data.lootlabsLinkUrl ?? null,
          expiresAt: data.expiresAt,
          completedAt: data.completedAt ?? null,
          createdAt: new Date(),
        };
        lootLabsSessions.set(rec.token, rec);
        return rec;
      },
      async findUnique({
        where,
        include,
      }: {
        where: { id?: string; token?: string; lootlabsUniqueId?: string };
        include?: { user?: unknown };
      }) {
        const rec = where.token
          ? lootLabsSessions.get(where.token)
          : where.lootlabsUniqueId
            ? [...lootLabsSessions.values()].find((s) => s.lootlabsUniqueId === where.lootlabsUniqueId)
            : [...lootLabsSessions.values()].find((s) => s.id === where.id);
        if (!rec) return null;
        if (include?.user) {
          return { ...rec, user: users.get(rec.userId) ?? null };
        }
        return rec;
      },
      async findFirst({
        where,
      }: {
        where: { userId?: string; status?: string; completedAt?: { not: null } };
      }) {
        const list = [...lootLabsSessions.values()]
          .filter(
            (s) =>
              (!where.userId || s.userId === where.userId) &&
              (!where.status || s.status === where.status) &&
              (!where.completedAt || s.completedAt !== null),
          )
          .sort((a, b) => (b.completedAt?.getTime() ?? 0) - (a.completedAt?.getTime() ?? 0));
        return list[0] ?? null;
      },
      async count({
        where,
      }: {
        where: { userId?: string; status?: string; completedAt?: { gte: Date } };
      }) {
        return [...lootLabsSessions.values()].filter(
          (s) =>
            (!where.userId || s.userId === where.userId) &&
            (!where.status || s.status === where.status) &&
            (!where.completedAt?.gte ||
              (s.completedAt !== null && s.completedAt >= where.completedAt.gte)),
        ).length;
      },
      async update({
        where,
        data,
      }: {
        where: { id: string };
        data: Partial<MockLootLabsSession>;
      }) {
        const rec = [...lootLabsSessions.values()].find((s) => s.id === where.id);
        if (!rec) throw new Error("LootLabsSession not found");
        Object.assign(rec, data);
        return rec;
      },
      async updateMany({
        where,
        data,
      }: {
        where: {
          id?: string;
          userId?: string;
          status?: string;
          expiresAt?: { lte?: Date; gt?: Date };
        };
        data: Partial<MockLootLabsSession>;
      }) {
        let count = 0;
        for (const rec of lootLabsSessions.values()) {
          if (where.id && rec.id !== where.id) continue;
          if (where.userId && rec.userId !== where.userId) continue;
          if (where.status && rec.status !== where.status) continue;
          if (where.expiresAt?.lte && !(rec.expiresAt <= where.expiresAt.lte)) continue;
          if (where.expiresAt?.gt && !(rec.expiresAt > where.expiresAt.gt)) continue;
          Object.assign(rec, data);
          count += 1;
        }
        return { count };
      },
    },
  };

  async function runTransaction<T>(fn: (tx: typeof dbObj) => Promise<T>): Promise<T> {
    // Serialize transactions so concurrent callbacks test true atomicity.
    const run = txQueue.then(() => fn(dbObj));
    txQueue = run.catch(() => {});
    return run;
  }

  return Object.assign(dbObj, { $transaction: runTransaction });
}

function buildEnabledAdsConfig() {
  return getAdsConfig({
    website: { domain: "https://panel.example.test" },
    ads: {
      enabled: true,
      respect_dnt: true,
      label_text: "Sponsored",
      exemptions: {
        exempt_packs: ["god_pack", "upgraded_pack"],
        exempt_auto_renew: true,
        exempt_roles: ["admin", "staff"],
        exempt_user_ids: ["manual_vip"],
      },
      anti_adblock: {
        enabled: true,
        pause_afk_earning: true,
        block_lootlabs_if_adblock: false,
        show_upgrade_cta: true,
        check_interval_ms: 15000,
      },
      adsterra: {
        enabled: true,
        pause_when_tab_hidden: true,
        slots: {
          vitrine_footer: {
            enabled: true,
            type: "native",
            script_url: "https://ads.example.test/vitrine.js",
            container_id: "container-vitrine",
            min_height_px: 120,
          },
          afk_banner: {
            enabled: true,
            type: "banner",
            script_url: "https://ads.example.test/banner.js",
            at_options_key: "abc123",
            width: 728,
            height: 90,
            mobile_width: 320,
            mobile_height: 50,
          },
          afk_native: {
            enabled: true,
            type: "native",
            script_url: "https://ads.example.test/afk-native.js",
            container_id: "container-afk",
            min_height_px: 220,
          },
          dashboard_store_bottom: {
            enabled: true,
            type: "native",
            script_url: "https://ads.example.test/bottom.js",
            container_id: "container-bottom",
            min_height_px: 180,
          },
          sidebar_desktop: {
            enabled: true,
            type: "native",
            script_url: "https://ads.example.test/sidebar.js",
            container_id: "container-sidebar",
            min_height_px: 200,
            desktop_only: true,
          },
        },
      },
      lootlabs: {
        enabled: true,
        api_base_url: "https://creators.lootlabs.gg/api/public",
        callback_base_url: "https://panel.example.test",
        reward_coins: 50,
        daily_limit: 2,
        cooldown_minutes: 60,
        token_ttl_minutes: 30,
        min_completion_seconds: 0,
        require_postback_ip: true,
        require_return_ip_match: true,
        require_return_ua_match: false,
        allow_server_renewal_reward: true,
        renewal_extension_hours: 24,
      },
    },
  });
}

async function testAdsConfigDefaults(): Promise<void> {
  const defaultCfg = getAdsConfig({});
  assert.equal(defaultCfg.enabled, false);
  assert.equal(defaultCfg.enabledOnPwa, false);
  assert.equal(defaultCfg.labelText, "Sponsored");
  assert.equal(defaultCfg.antiAdblock.blockServersIfAdblock, true);
  assert.equal(defaultCfg.lootlabs.minCompletionSeconds, 20);
  assert.equal(defaultCfg.lootlabs.requirePostbackIp, true);
  assert.equal(defaultCfg.lootlabs.requireReturnIpMatch, true);
  assert.equal(defaultCfg.lootlabs.requireReturnUaMatch, false);
  assert.equal(
    sanitizeRequestUrlForLog(
      "/api/ads/lootlabs/callback?secret=topsecret&puid=tok123&unique_id=evt1&ip=203.0.113.5",
    ),
    "/api/ads/lootlabs/callback?secret=[REDACTED]&puid=[REDACTED]&unique_id=[REDACTED]&ip=[REDACTED]",
  );

  const withPwaEnabled = getAdsConfig({
    ads: {
      enabled: true,
      enabled_on_pwa: true,
    },
  });
  assert.equal(withPwaEnabled.enabledOnPwa, true);
  assert.equal(
    toPublicAdsConfig(withPwaEnabled, { adFree: false, adFreeReason: null }, { lootlabsConfigured: false }).enabledOnPwa,
    true,
  );
  assert.equal(
    toPublicAdsConfig(
      getAdsConfig({ ads: { enabled: false, enabled_on_pwa: true } }),
      { adFree: false, adFreeReason: null },
      { lootlabsConfigured: false },
    ).enabledOnPwa,
    false,
  );

  const withServersGateDisabled = getAdsConfig({
    ads: {
      enabled: true,
      anti_adblock: {
        enabled: true,
        block_servers_if_adblock: false,
      },
    },
  });
  assert.equal(withServersGateDisabled.antiAdblock.blockServersIfAdblock, false);

  const withIntrusive = getAdsConfig({
    ads: {
      enabled: true,
      adsterra: {
        enabled: true,
        slots: {
          afk_banner: {
            enabled: true,
            type: "popunder",
            script_url: "javascript:alert(1)",
          },
        },
      },
    },
  });
  assert.equal(withIntrusive.adsterra.slots.afk_banner.enabled, false);
  assert.equal(withIntrusive.adsterra.slots.afk_banner.scriptUrl, "");
  assert.equal(sanitizeScriptUrl("http://ads.example.test/ad.js"), "");
  assert.equal(sanitizeScriptUrl("https://user:pass@ads.example.test/ad.js"), "");
  assert.equal(
    sanitizeScriptUrl("//ads.example.test/ad.js"),
    "https://ads.example.test/ad.js",
  );

  const incompleteSlot = getAdsConfig({
    ads: {
      enabled: true,
      adsterra: {
        enabled: true,
        slots: {
          afk_native: {
            enabled: true,
            type: "native",
            script_url: "https://ads.example.test/native.js",
            container_id: "",
          },
        },
      },
    },
  });
  assert.equal(incompleteSlot.adsterra.slots.afk_native.enabled, false);

  const enabledCfg = buildEnabledAdsConfig();
  const publicAdFree = toPublicAdsConfig(
    enabledCfg,
    { adFree: true, adFreeReason: "god_pack" },
    { lootlabsConfigured: true },
  );
  assert.equal(publicAdFree.adFree, true);
  assert.equal(publicAdFree.adFreeReason, "god_pack");
  assert.equal(publicAdFree.adsterra.enabled, false);
  assert.equal(publicAdFree.adsterra.slots.afk_banner.enabled, false);
  assert.equal(publicAdFree.adsterra.slots.afk_banner.scriptUrl, "");
  assert.equal(publicAdFree.antiAdblock.enabled, false);
  assert.equal(publicAdFree.antiAdblock.blockServersIfAdblock, false);
  assert.equal(publicAdFree.antiAdblock.showUpgradeCta, false);
  assert.deepEqual(publicAdFree.exemptions, {
    exemptPacks: ["god_pack", "upgraded_pack"],
    exemptAutoRenew: true,
  });

  // Ensure French placeholder is no longer special-cased and English placeholder still falls back.
  const enPlaceholderCfg = getAdsConfig({
    website: { domain: "https://panel.example.test" },
    ads: { lootlabs: { callback_base_url: "https://your-domain.tld" } },
  });
  assert.equal(enPlaceholderCfg.lootlabs.callbackBaseUrl, "https://panel.example.test");

  // IPv6 /64 canonical IP hashing & callback schema contract checks
  const v6a = hashClientIp("2001:db8:abcd:1::10", "secret-key");
  const v6b = hashClientIp("2001:0db8:abcd:0001::9999", "secret-key");
  const v6Other = hashClientIp("2001:db8:abcd:2::10", "secret-key");
  assert.ok(v6a && v6b && v6Other);
  assert.equal(v6a, v6b);
  assert.notEqual(v6a, v6Other);
  assert.notEqual(hashClientIp("::1", "secret-key"), hashClientIp("::2", "secret-key"));
  assert.equal(hashClientIp("not-an-ip", "secret-key"), null);

  const parsedCallback = schemas.lootlabsCallbackQuery.parse({
    puid: "a".repeat(64),
    ip: "2001:db8:abcd:1::10",
    unknown_extra: "dropped",
  });
  assert.equal(parsedCallback.puid, "a".repeat(64));
  assert.equal(parsedCallback.ip, "2001:db8:abcd:1::10");
  assert.equal("unknown_extra" in parsedCallback, false);

  const publicDnt = toPublicAdsConfig(
    enabledCfg,
    { adFree: false, adFreeReason: null },
    { dntHeader: "1", lootlabsConfigured: true },
  );
  assert.equal(publicDnt.dntActive, true);
  assert.equal(publicDnt.adsterra.enabled, false);
  assert.equal(publicDnt.antiAdblock.enabled, false);
  assert.equal(publicDnt.antiAdblock.showUpgradeCta, false);
}

async function testAdsExemptions(): Promise<void> {
  const db = createInMemoryDb();
  const cfg = buildEnabledAdsConfig();
  const future = new Date(Date.now() + 7 * DAY_MS);
  const past = new Date(Date.now() - DAY_MS);

  await db.user.createMany({
    data: [
      { id: "free_u", email: "free@t.dev", username: "free_u", password: "x" },
      { id: "god_u", email: "god@t.dev", username: "god_u", password: "x" },
      { id: "up_u", email: "up@t.dev", username: "up_u", password: "x" },
      { id: "auto_u", email: "auto@t.dev", username: "auto_u", password: "x" },
      { id: "exp_u", email: "exp@t.dev", username: "exp_u", password: "x" },
      { id: "staff_u", email: "staff@t.dev", username: "staff_u", password: "x" },
      { id: "rbac_admin_u", email: "rbac@t.dev", username: "rbac_admin_u", password: "x" },
      { id: "member_u", email: "member@t.dev", username: "member_u", password: "x" },
      { id: "manual_vip", email: "vip@t.dev", username: "manual_vip", password: "x" },
    ],
  });

  await db.userPack.createMany({
    data: [
      { userId: "god_u", type: "auto_renew", status: "active", expiresAt: future },
      { userId: "god_u", type: "upgraded_pack", status: "active", expiresAt: future },
      { userId: "god_u", type: "god_pack", status: "active", expiresAt: future },
      { userId: "up_u", type: "upgraded_pack", status: "active", expiresAt: future },
      { userId: "auto_u", type: "auto_renew", status: "active", expiresAt: future },
      { userId: "exp_u", type: "god_pack", status: "active", expiresAt: past },
      { userId: "exp_u", type: "upgraded_pack", status: "cancelled", expiresAt: future },
    ],
  });

  const staffRole = await db.role.create({
    data: { name: "Staff", permissions: JSON.stringify(["admin.tickets.view"]) },
  });
  await db.userRole.create({ data: { userId: "staff_u", roleId: staffRole.id } });
  const modRole = await db.role.create({
    data: { name: "Moderator", permissions: JSON.stringify(["admin.servers.view"]) },
  });
  await db.userRole.create({ data: { userId: "rbac_admin_u", roleId: modRole.id } });
  const memberRole = await db.role.create({
    data: { name: "Member", permissions: JSON.stringify(["tickets.create"]) },
  });
  await db.userRole.create({ data: { userId: "member_u", roleId: memberRole.id } });

  const exDb = db as unknown as AdsExemptionDb;
  assert.deepEqual(await resolveUserAdStatus(exDb, "free_u", { config: cfg }), {
    adFree: false,
    adFreeReason: null,
  });
  assert.deepEqual(await resolveUserAdStatus(exDb, "god_u", { config: cfg }), {
    adFree: true,
    adFreeReason: "god_pack",
  });
  assert.deepEqual(await resolveUserAdStatus(exDb, "up_u", { config: cfg }), {
    adFree: true,
    adFreeReason: "upgraded_pack",
  });
  assert.deepEqual(await resolveUserAdStatus(exDb, "auto_u", { config: cfg }), {
    adFree: true,
    adFreeReason: "auto_renew",
  });
  assert.deepEqual(await resolveUserAdStatus(exDb, "exp_u", { config: cfg }), {
    adFree: false,
    adFreeReason: null,
  });
  assert.deepEqual(await resolveUserAdStatus(exDb, "staff_u", { config: cfg }), {
    adFree: true,
    adFreeReason: "role",
  });
  assert.deepEqual(await resolveUserAdStatus(exDb, "free_u", { config: cfg, isRootAdmin: true }), {
    adFree: true,
    adFreeReason: "role",
  });
  assert.deepEqual(await resolveUserAdStatus(exDb, "rbac_admin_u", { config: cfg }), {
    adFree: true,
    adFreeReason: "role",
  });
  assert.deepEqual(await resolveUserAdStatus(exDb, "member_u", { config: cfg }), {
    adFree: false,
    adFreeReason: null,
  });
  assert.deepEqual(await resolveUserAdStatus(exDb, "manual_vip", { config: cfg }), {
    adFree: true,
    adFreeReason: "manual",
  });

  // RBAC admin.* permissions match when only "admin" is listed (mirrors authz.requireAdmin).
  const adminOnlyCfg = {
    ...cfg,
    exemptions: { ...cfg.exemptions, exemptRoles: ["admin"] },
  };
  assert.deepEqual(await resolveUserAdStatus(exDb, "rbac_admin_u", { config: adminOnlyCfg }), {
    adFree: true,
    adFreeReason: "role",
  });

  // Root admin aliases ("Super Admin", "administrator") are recognized.
  const superAdminCfg = {
    ...cfg,
    exemptions: { ...cfg.exemptions, exemptRoles: ["Super Admin"] },
  };
  assert.deepEqual(
    await resolveUserAdStatus(exDb, "free_u", { config: superAdminCfg, isRootAdmin: true }),
    { adFree: true, adFreeReason: "role" },
  );
  const administratorCfg = {
    ...cfg,
    exemptions: { ...cfg.exemptions, exemptRoles: ["administrator"] },
  };
  assert.deepEqual(
    await resolveUserAdStatus(exDb, "free_u", { config: administratorCfg, isRootAdmin: true }),
    { adFree: true, adFreeReason: "role" },
  );

  // Explicit empty exempt_roles disables role-based exemption while keeping pack exemptions.
  const noRoleExemptCfg = {
    ...cfg,
    exemptions: { ...cfg.exemptions, exemptRoles: [] },
  };
  assert.deepEqual(
    await resolveUserAdStatus(exDb, "free_u", { config: noRoleExemptCfg, isRootAdmin: true }),
    { adFree: false, adFreeReason: null },
  );
  assert.deepEqual(await resolveUserAdStatus(exDb, "up_u", { config: noRoleExemptCfg }), {
    adFree: true,
    adFreeReason: "upgraded_pack",
  });
  assert.deepEqual(await resolveUserAdStatus(exDb, "god_u", { config: noRoleExemptCfg }), {
    adFree: true,
    adFreeReason: "god_pack",
  });
}

async function testLootLabsFlow(): Promise<void> {
  const db = createInMemoryDb();
  const prismaDb = db as unknown as PrismaClient;
  const app = express();
  app.use(express.json());
  app.set("trust proxy", 1);
  app.use((req, _res, next) => {
    const uid = req.headers["x-test-user"];
    (req as unknown as { session: Record<string, unknown> }).session =
      typeof uid === "string" && uid ? { userinfo: { id: uid, username: uid } } : {};
    next();
  });

  const cfg = buildEnabledAdsConfig();
  const secrets = { apiToken: "ll_api_test_token", postbackSecret: "super_secret_postback_key_123" };
  let restartedServerId: string | null = null;
  let ownershipAccepted = true;
  let generatedUrlOverride: string | null = null;
  let panelDomain = "https://panel.example.test";

  await db.user.createMany({
    data: [
      { id: "u1", email: "u1@t.dev", username: "u1", password: "x", coins: 10 },
      { id: "u2", email: "u2@t.dev", username: "u2", password: "x", coins: 0 },
      { id: "u_ban", email: "ban@t.dev", username: "u_ban", password: "x", isBanned: true },
    ],
  });

  const initialExpiry = new Date(Date.now() + 2 * HOUR_MS);
  await db.serverRenewal.create({
    data: {
      serverId: "a1b2c3d4",
      userId: "u1",
      expiresAt: initialExpiry,
      isActive: false,
      expiredAt: new Date(Date.now() - HOUR_MS),
    },
  });

  await adsModule.load(app, prismaDb);
  await lootlabsModule.load(app, prismaDb, {
    getAdsConfig: () => cfg,
    getSecrets: () => secrets,
    getPanelDomain: () => panelDomain,
    generateMonetizedUrl: async ({ token }) => {
      if (generatedUrlOverride) return generatedUrlOverride;
      return `https://loot-link.com/s?mock=1&subid=${token}`;
    },
    checkServerOwnership: async (_db, userId, _skyportId, serverId) =>
      ownershipAccepted && userId === "u1" && serverId === "a1b2c3d4"
        ? "a1b2c3d4"
        : null,
    restartServerIfStopped: async (_db, serverId) => {
      restartedServerId = serverId;
    },
  });

  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Public /api/ads/config never exposes LootLabs secrets
    const cfgRes = await fetch(`${base}/api/ads/config`);
    assert.equal(cfgRes.status, 200);
    const cfgText = await cfgRes.text();
    assert.equal(cfgText.includes(secrets.apiToken), false);
    assert.equal(cfgText.includes(secrets.postbackSecret), false);

    // 1b. Authenticated /api/ads/config resolves adFree for RBAC admin, God Pack, and Upgraded Pack
    await db.user.createMany({
      data: [
        { id: "cfg_admin", email: "ca@t.dev", username: "cfg_admin", password: "x" },
        { id: "cfg_god", email: "cg@t.dev", username: "cfg_god", password: "x" },
        { id: "cfg_up", email: "cu@t.dev", username: "cfg_up", password: "x" },
      ],
    });
    const cfgAdminRole = await db.role.create({
      data: { name: "Staff", permissions: JSON.stringify(["admin.servers.view"]) },
    });
    await db.userRole.create({ data: { userId: "cfg_admin", roleId: cfgAdminRole.id } });
    await db.userPack.createMany({
      data: [
        { userId: "cfg_god", type: "god_pack", status: "active", expiresAt: new Date(Date.now() + DAY_MS) },
        { userId: "cfg_up", type: "upgraded_pack", status: "active", expiresAt: new Date(Date.now() + DAY_MS) },
      ],
    });
    for (const [uid, expectedReason] of [
      ["cfg_admin", "role"],
      ["cfg_god", "god_pack"],
      ["cfg_up", "upgraded_pack"],
      ["u1", null],
    ] as const) {
      const res = await fetch(`${base}/api/ads/config`, {
        headers: { "x-test-user": uid },
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        adFree: boolean;
        adFreeReason: string | null;
        antiAdblock: { enabled: boolean; blockServersIfAdblock: boolean; pauseAfkEarning: boolean };
      };
      assert.equal(body.adFree, expectedReason !== null);
      assert.equal(body.adFreeReason, expectedReason);
      if (expectedReason !== null) {
        assert.equal(body.antiAdblock.enabled, false);
        assert.equal(body.antiAdblock.blockServersIfAdblock, false);
        assert.equal(body.antiAdblock.pauseAfkEarning, false);
      }
    }

    const statusRes = await fetch(`${base}/api/ads/lootlabs/status`, {
      headers: { "x-test-user": "u1" },
    });
    assert.equal(statusRes.status, 200);
    const configuredPostbackSecret = secrets.postbackSecret;
    secrets.postbackSecret = "";
    const incompleteStatusRes = await fetch(`${base}/api/ads/lootlabs/status`, {
      headers: { "x-test-user": "u1" },
    });
    assert.equal(((await incompleteStatusRes.json()) as { enabled: boolean }).enabled, false);
    secrets.postbackSecret = configuredPostbackSecret;

    // 2. Banned user rejected
    const banStart = await fetch(`${base}/api/ads/lootlabs/start`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-user": "u_ban" },
      body: JSON.stringify({ purpose: "coins" }),
    });
    assert.equal(banStart.status, 403);

    // 3. Start coins session
    const startRes = await fetch(`${base}/api/ads/lootlabs/start`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-user": "u1" },
      body: JSON.stringify({ purpose: "coins" }),
    });
    assert.equal(startRes.status, 200);
    const startBody = (await startRes.json()) as { url: string; rewardCoins: number };
    assert.equal(startBody.rewardCoins, 50);
    const token = new URL(startBody.url).searchParams.get("subid");
    assert.ok(token);

    // Additional pending links must not bypass callback-side quota checks.
    const secondStartRes = await fetch(`${base}/api/ads/lootlabs/start`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-user": "u1" },
      body: JSON.stringify({ purpose: "coins" }),
    });
    assert.equal(secondStartRes.status, 200);
    const secondStartBody = (await secondStartRes.json()) as { url: string };
    const secondToken = new URL(secondStartBody.url).searchParams.get("subid");
    assert.ok(secondToken);

    // 4. Direct callback without valid secret is rejected (anti-bypass)
    const directVisit = await fetch(`${base}/api/ads/lootlabs/callback?token=${token}&unique_id=ll_evt_0001`, {
      redirect: "manual",
    });
    assert.equal(directVisit.status, 403);
    assert.equal((await db.user.findUnique({ where: { id: "u1" } }))?.coins, 10);

    // 4b. Valid secret without a distinct LootLabs unique_id is rejected
    const missingUniqueId = await fetch(
      `${base}/api/ads/lootlabs/callback?token=${token}&secret=${secrets.postbackSecret}&format=json`,
    );
    assert.equal(missingUniqueId.status, 400);
    assert.equal(((await missingUniqueId.json()) as { code?: string }).code, "INVALID_UNIQUE_ID");
    const echoedUniqueId = await fetch(
      `${base}/api/ads/lootlabs/callback?token=${token}&unique_id=${token}&secret=${secrets.postbackSecret}&format=json`,
    );
    assert.equal(echoedUniqueId.status, 400);
    assert.equal(((await echoedUniqueId.json()) as { code?: string }).code, "INVALID_UNIQUE_ID");
    assert.equal((await db.user.findUnique({ where: { id: "u1" } }))?.coins, 10);

    // 4c. unique_id must never act as session token
    const uniqueIdAsToken = await fetch(
      `${base}/api/ads/lootlabs/callback?unique_id=ll_evt_only&secret=${secrets.postbackSecret}&ip=127.0.0.1&format=json`,
    );
    assert.equal(uniqueIdAsToken.status, 400);

    // 4d. Missing &ip={IP} is rejected when requirePostbackIp is true (session remains pending)
    const missingIp = await fetch(
      `${base}/api/ads/lootlabs/callback?token=${token}&unique_id=ll_evt_noip&secret=${secrets.postbackSecret}&format=json`,
    );
    assert.equal(missingIp.status, 403);
    assert.equal(((await missingIp.json()) as { code?: string }).code, "IP_REQUIRED");
    assert.equal(
      (await db.lootLabsSession.findUnique({ where: { token } }))?.status,
      "pending",
    );

    // 5. Valid S2S postback marks session verified WITHOUT crediting until owner returns
    const [cb1, cb2] = await Promise.all([
      fetch(
        `${base}/api/ads/lootlabs/callback?token=${token}&unique_id=ll_evt_1001&ip=127.0.0.1&secret=${secrets.postbackSecret}&format=json`,
      ),
      fetch(
        `${base}/api/ads/lootlabs/callback?token=${token}&unique_id=ll_evt_1001&ip=127.0.0.1&secret=${secrets.postbackSecret}&format=json`,
      ),
    ]);
    assert.equal(cb1.status, 200);
    assert.equal(cb2.status, 200);
    const cbBodies = await Promise.all([
      cb1.json() as Promise<{ status?: string; pendingReturn?: boolean; alreadyVerified?: boolean }>,
      cb2.json() as Promise<{ status?: string; pendingReturn?: boolean; alreadyVerified?: boolean }>,
    ]);
    assert.equal(cbBodies.every((b) => b.status === "verified"), true);
    assert.equal((await db.user.findUnique({ where: { id: "u1" } }))?.coins, 10);
    assert.equal(await db.transaction.count({ where: { userId: "u1", type: "lootlabs_reward" } }), 0);

    // Mismatched IP on an already-verified session returns 403 without destroying the valid session
    const wrongIpOnVerified = await fetch(
      `${base}/api/ads/lootlabs/callback?token=${token}&unique_id=ll_evt_1001&ip=198.51.100.99&secret=${secrets.postbackSecret}&format=json`,
    );
    assert.equal(wrongIpOnVerified.status, 403);
    assert.equal(((await wrongIpOnVerified.json()) as { code?: string }).code, "IP_MISMATCH");
    assert.equal(
      (await db.lootLabsSession.findUnique({ where: { token } }))?.status,
      "verified",
    );

    // Different unique_id on an already-verified session is rejected with 409
    const differentUniqueIdOnVerified = await fetch(
      `${base}/api/ads/lootlabs/callback?token=${token}&unique_id=ll_evt_other&ip=127.0.0.1&secret=${secrets.postbackSecret}&format=json`,
    );
    assert.equal(differentUniqueIdOnVerified.status, 409);
    assert.equal(
      ((await differentUniqueIdOnVerified.json()) as { code?: string }).code,
      "DUPLICATE_UNIQUE_ID",
    );

    // Foreign user cannot finalize or inspect another user's verified session
    const foreignCheck = await fetch(`${base}/api/ads/lootlabs/session/${token}`, {
      headers: { "x-test-user": "u2" },
    });
    assert.equal(foreignCheck.status, 404);
    assert.equal((await db.user.findUnique({ where: { id: "u1" } }))?.coins, 10);

    // Authenticated owner return with concurrent requests credits ONLY ONCE
    const [ret1, ret2] = await Promise.all([
      fetch(`${base}/api/ads/lootlabs/session/${token}`, {
        headers: { "x-test-user": "u1" },
      }),
      fetch(`${base}/api/ads/lootlabs/session/${token}`, {
        headers: { "x-test-user": "u1" },
      }),
    ]);
    assert.equal(ret1.status, 200);
    assert.equal(ret2.status, 200);
    assert.equal(((await ret1.json()) as { status?: string }).status, "completed");
    assert.equal(((await ret2.json()) as { status?: string }).status, "completed");
    const u1After = await db.user.findUnique({ where: { id: "u1" } });
    assert.equal(u1After?.coins, 60);
    const txCount = await db.transaction.count({ where: { userId: "u1", type: "lootlabs_reward" } });
    assert.equal(txCount, 1);

    // Replaying a previously used LootLabs unique_id on another session is rejected
    const duplicateUniqueId = await fetch(
      `${base}/api/ads/lootlabs/callback?token=${secondToken}&unique_id=ll_evt_1001&ip=127.0.0.1&secret=${secrets.postbackSecret}&format=json`,
    );
    assert.equal(duplicateUniqueId.status, 409);
    assert.equal(((await duplicateUniqueId.json()) as { code?: string }).code, "DUPLICATE_UNIQUE_ID");

    // A pending link cannot bypass the cooldown or daily cap on settlement.
    const secondCallback = await fetch(
      `${base}/api/ads/lootlabs/callback?token=${secondToken}&unique_id=ll_evt_1002&ip=127.0.0.1&secret=${secrets.postbackSecret}&format=json`,
    );
    assert.equal(secondCallback.status, 200);
    const secondReturn = await fetch(`${base}/api/ads/lootlabs/session/${secondToken}`, {
      headers: { "x-test-user": "u1" },
    });
    assert.equal(secondReturn.status, 200);
    assert.equal(((await secondReturn.json()) as { status?: string }).status, "rejected");
    assert.equal(
      (await db.lootLabsSession.findUnique({ where: { token: secondToken } }))?.status,
      "rejected",
    );

    const overLimitToken = "e".repeat(64);
    await db.lootLabsSession.create({
      data: {
        token: overLimitToken,
        userId: "u1",
        purpose: "coins",
        serverId: null,
        rewardCoins: 50,
        renewalExtensionHours: 0,
        status: "pending",
        ipHash: null,
        userAgentHash: null,
        expiresAt: new Date(Date.now() + HOUR_MS),
      },
    });

    const configuredCooldown = cfg.lootlabs.cooldownMinutes;
    const configuredDailyLimit = cfg.lootlabs.dailyLimit;
    cfg.lootlabs.cooldownMinutes = 0;
    cfg.lootlabs.dailyLimit = 1;
    const overLimitCallback = await fetch(
      `${base}/api/ads/lootlabs/callback?token=${overLimitToken}&unique_id=ll_evt_1003&secret=${secrets.postbackSecret}&format=json`,
    );
    assert.equal(overLimitCallback.status, 200);
    const overLimitReturn = await fetch(`${base}/api/ads/lootlabs/session/${overLimitToken}`, {
      headers: { "x-test-user": "u1" },
    });
    assert.equal(overLimitReturn.status, 200);
    assert.equal(((await overLimitReturn.json()) as { status?: string }).status, "rejected");
    assert.equal(
      (await db.lootLabsSession.findUnique({ where: { token: overLimitToken } }))?.status,
      "rejected",
    );
    cfg.lootlabs.cooldownMinutes = configuredCooldown;
    cfg.lootlabs.dailyLimit = configuredDailyLimit;
    assert.equal((await db.user.findUnique({ where: { id: "u1" } }))?.coins, 60);
    assert.equal(
      await db.transaction.count({ where: { userId: "u1", type: "lootlabs_reward" } }),
      1,
    );

    // 6. Cooldown enforces wait
    const cooldownStart = await fetch(`${base}/api/ads/lootlabs/start`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-user": "u1" },
      body: JSON.stringify({ purpose: "coins" }),
    });
    assert.equal(cooldownStart.status, 429);

    // 7. Unauthorized server renewal rejected
    const foreignStart = await fetch(`${base}/api/ads/lootlabs/start`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-user": "u2" },
      body: JSON.stringify({ purpose: "server_renewal", serverId: "a1b2c3d4" }),
    });
    assert.equal(foreignStart.status, 403);

    // 8. Server renewal session + HMAC postback extends expiresAt and triggers restart on owner return
    await db.lootLabsSession.updateMany({
      where: { userId: "u1" },
      data: { completedAt: new Date(Date.now() - 2 * HOUR_MS) },
    });
    const renewStart = await fetch(`${base}/api/ads/lootlabs/start`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-user": "u1" },
      body: JSON.stringify({ purpose: "server_renewal", serverId: "a1b2c3d4" }),
    });
    assert.equal(renewStart.status, 200);
    const renewBody = (await renewStart.json()) as { url: string };
    const renewToken = new URL(renewBody.url).searchParams.get("subid");
    assert.ok(renewToken);

    const sig = lootlabsModule.computeLootLabsHmac(renewToken, secrets.postbackSecret);
    const renewCb = await fetch(`${base}/api/ads/lootlabs/callback`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: renewToken, unique_id: "ll_evt_2001", ip: "127.0.0.1", sig }),
    });
    assert.equal(renewCb.status, 200);
    assert.equal(((await renewCb.json()) as { status?: string }).status, "verified");
    assert.equal(restartedServerId, null);

    ownershipAccepted = false;
    const rejectedRenewReturn = await fetch(`${base}/api/ads/lootlabs/session/${renewToken}`, {
      headers: { "x-test-user": "u1" },
    });
    assert.equal(rejectedRenewReturn.status, 200);
    assert.equal(((await rejectedRenewReturn.json()) as { status?: string }).status, "rejected");
    assert.equal(restartedServerId, null);
    ownershipAccepted = true;

    const acceptedRenewReturn = await fetch(`${base}/api/ads/lootlabs/session/${renewToken}`, {
      headers: { "x-test-user": "u1" },
    });
    assert.equal(acceptedRenewReturn.status, 200);
    assert.equal(((await acceptedRenewReturn.json()) as { status?: string }).status, "completed");
    const updatedRenewal = await db.serverRenewal.findUnique({ where: { serverId: "a1b2c3d4" } });
    assert.ok(updatedRenewal);
    assert.equal(updatedRenewal.isActive, true);
    assert.ok(updatedRenewal.expiresAt.getTime() >= initialExpiry.getTime() + 23 * HOUR_MS);
    assert.equal(restartedServerId, "a1b2c3d4");

    // Invalid renewal data is rejected on settlement without being marked completed.
    const invalidToken = "f".repeat(64);
    await db.lootLabsSession.create({
      data: {
        token: invalidToken,
        userId: "u1",
        purpose: "server_renewal",
        serverId: null,
        rewardCoins: 0,
        renewalExtensionHours: 24,
        status: "pending",
        ipHash: null,
        userAgentHash: null,
        expiresAt: new Date(Date.now() + HOUR_MS),
      },
    });
    const invalidRenewCb = await fetch(
      `${base}/api/ads/lootlabs/callback?token=${invalidToken}&unique_id=ll_evt_3001&secret=${secrets.postbackSecret}&format=json`,
    );
    assert.equal(invalidRenewCb.status, 200);
    const invalidRenewReturn = await fetch(`${base}/api/ads/lootlabs/session/${invalidToken}`, {
      headers: { "x-test-user": "u1" },
    });
    assert.equal(invalidRenewReturn.status, 200);
    assert.equal(((await invalidRenewReturn.json()) as { status?: string }).status, "rejected");
    const invalidSession = await db.lootLabsSession.findUnique({ where: { token: invalidToken } });
    assert.equal(invalidSession?.status, "rejected");

    // A missing configured base URL must never fall back to the Host header.
    const configuredCallbackBase = cfg.lootlabs.callbackBaseUrl;
    cfg.lootlabs.callbackBaseUrl = "";
    panelDomain = "";
    const noBaseStart = await fetch(`${base}/api/ads/lootlabs/start`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-test-user": "u1",
        host: "attacker.example",
      },
      body: JSON.stringify({ purpose: "coins" }),
    });
    assert.equal(noBaseStart.status, 503);
    cfg.lootlabs.callbackBaseUrl = configuredCallbackBase;
    panelDomain = "https://panel.example.test";

    // Custom generators cannot return an executable, arbitrary-host, or otherwise unsafe URL.
    const savedCooldown = cfg.lootlabs.cooldownMinutes;
    const savedDailyLimit = cfg.lootlabs.dailyLimit;
    const savedRedirectLink = cfg.lootlabs.redirectLinkUrl;
    cfg.lootlabs.cooldownMinutes = 0;
    cfg.lootlabs.dailyLimit = 100;
    const startWithGeneratedUrl = async (url: string) => {
      generatedUrlOverride = url;
      return fetch(`${base}/api/ads/lootlabs/start`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-user": "u1" },
        body: JSON.stringify({ purpose: "coins" }),
      });
    };
    const unsafeStart = await startWithGeneratedUrl("javascript:alert(1)");
    assert.equal(unsafeStart.status, 502);
    assert.equal((await unsafeStart.text()).includes("javascript:"), false);
    const unsafeHostStart = await startWithGeneratedUrl("https://attacker.example/task");
    assert.equal(unsafeHostStart.status, 502);
    cfg.lootlabs.redirectLinkUrl = "https://redirect.example.test/task";
    const customHostStart = await startWithGeneratedUrl("https://redirect.example.test/task");
    assert.equal(customHostStart.status, 200);
    generatedUrlOverride = null;
    cfg.lootlabs.redirectLinkUrl = savedRedirectLink;

    // 9. Anti-bypass: fast completion is rejected and burns the session
    cfg.lootlabs.minCompletionSeconds = 20;
    const fastStart = await fetch(`${base}/api/ads/lootlabs/start`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-test-user": "u2",
        "x-forwarded-for": "2001:db8:abcd:1::10",
      },
      body: JSON.stringify({ purpose: "coins" }),
    });
    assert.equal(fastStart.status, 200);
    const fastToken = new URL(((await fastStart.json()) as { url: string }).url).searchParams.get("subid");
    assert.ok(fastToken);
    const fastCb = await fetch(
      `${base}/api/ads/lootlabs/callback?click_id=${fastToken}&unique_id=ll_evt_fast&ip=2001:0db8:abcd:0001::9999&secret=${secrets.postbackSecret}&format=json`,
    );
    assert.equal(fastCb.status, 403);
    assert.equal(((await fastCb.json()) as { code?: string }).code, "COMPLETED_TOO_FAST");
    assert.equal(
      (await db.lootLabsSession.findUnique({ where: { token: fastToken } }))?.status,
      "rejected",
    );

    // 10. Anti-bypass: bypass server IP mismatch rejects and burns the pending session
    const bypassStart = await fetch(`${base}/api/ads/lootlabs/start`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-test-user": "u2",
        "x-forwarded-for": "2001:db8:abcd:1::10",
      },
      body: JSON.stringify({ purpose: "coins" }),
    });
    assert.equal(bypassStart.status, 200);
    const bypassToken = new URL(((await bypassStart.json()) as { url: string }).url).searchParams.get("subid");
    assert.ok(bypassToken);
    const bypassSession = await db.lootLabsSession.findUnique({ where: { token: bypassToken } });
    assert.ok(bypassSession);
    bypassSession.createdAt = new Date(Date.now() - 60_000);
    const bypassCb = await fetch(
      `${base}/api/ads/lootlabs/callback?click_id=${bypassToken}&unique_id=ll_evt_bypass&ip=2001:db8:abcd:2::10&secret=${secrets.postbackSecret}&format=json`,
    );
    assert.equal(bypassCb.status, 403);
    assert.equal(((await bypassCb.json()) as { code?: string }).code, "IP_MISMATCH");
    assert.equal(bypassSession.status, "rejected");

    // 11. Dual-stack IPv6 /64 match succeeds on postback, return IP mismatch rejects on claim
    const v6Start = await fetch(`${base}/api/ads/lootlabs/start`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-test-user": "u2",
        "x-forwarded-for": "2001:db8:abcd:1::10",
        "user-agent": "ToledoTestAgent/1.0",
      },
      body: JSON.stringify({ purpose: "coins" }),
    });
    assert.equal(v6Start.status, 200);
    const v6Token = new URL(((await v6Start.json()) as { url: string }).url).searchParams.get("subid");
    assert.ok(v6Token);
    const v6Session = await db.lootLabsSession.findUnique({ where: { token: v6Token } });
    assert.ok(v6Session);
    v6Session.createdAt = new Date(Date.now() - 60_000);
    const v6Cb = await fetch(
      `${base}/api/ads/lootlabs/callback?click_id=${v6Token}&unique_id=ll_evt_v6ok&ip=2001:0db8:abcd:0001::beef&secret=${secrets.postbackSecret}&format=json`,
    );
    assert.equal(v6Cb.status, 200);
    const u2BeforeMismatch = (await db.user.findUnique({ where: { id: "u2" } }))?.coins;
    const mismatchReturn = await fetch(`${base}/api/ads/lootlabs/session/${v6Token}`, {
      headers: {
        "x-test-user": "u2",
        "x-forwarded-for": "2001:db8:ffff:9::1",
        "user-agent": "ToledoTestAgent/1.0",
      },
    });
    assert.equal(mismatchReturn.status, 200);
    assert.equal(((await mismatchReturn.json()) as { status?: string }).status, "rejected");
    assert.equal((await db.user.findUnique({ where: { id: "u2" } }))?.coins, u2BeforeMismatch);

    // 12. Optional UA match check rejects mismatched browser UA when enabled
    cfg.lootlabs.requireReturnUaMatch = true;
    const uaStart = await fetch(`${base}/api/ads/lootlabs/start`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-test-user": "u2",
        "x-forwarded-for": "2001:db8:abcd:1::10",
        "user-agent": "AgentA/1.0",
      },
      body: JSON.stringify({ purpose: "coins" }),
    });
    assert.equal(uaStart.status, 200);
    const uaToken = new URL(((await uaStart.json()) as { url: string }).url).searchParams.get("subid");
    assert.ok(uaToken);
    const uaSession = await db.lootLabsSession.findUnique({ where: { token: uaToken } });
    assert.ok(uaSession);
    uaSession.createdAt = new Date(Date.now() - 60_000);
    const uaCb = await fetch(
      `${base}/api/ads/lootlabs/callback?click_id=${uaToken}&unique_id=ll_evt_ua&ip=2001:db8:abcd:1::10&secret=${secrets.postbackSecret}&format=json`,
    );
    assert.equal(uaCb.status, 200);
    const uaReturn = await fetch(`${base}/api/ads/lootlabs/session/${uaToken}`, {
      headers: {
        "x-test-user": "u2",
        "x-forwarded-for": "2001:db8:abcd:1::10",
        "user-agent": "AgentB/1.0",
      },
    });
    assert.equal(uaReturn.status, 200);
    assert.equal(((await uaReturn.json()) as { status?: string }).status, "rejected");
    cfg.lootlabs.requireReturnUaMatch = false;

    // 13. url_encryptor preserves valueless LootLabs short-link flags and omits outgoing unique_id
    const originalAxiosPost = axios.post;
    (axios as { post: typeof axios.post }).post = (async () => ({
      data: { type: "success", data: "abc+def/ghi==" },
    })) as unknown as typeof axios.post;
    try {
      const encryptedLink = await defaultGenerateMonetizedUrl({
        apiBaseUrl: "https://creators.lootlabs.gg/api/public",
        apiToken: "tok",
        title: "Reward",
        destinationUrl: "https://panel.example.test/coins/daily?lootlabs_session=123",
        token: "session_tok_123",
        tierId: 1,
        numberOfTasks: 2,
        theme: 3,
        redirectLinkUrl: "https://loot-link.com/s?ADKTQPSr",
      });
      assert.ok(encryptedLink.includes("?ADKTQPSr&"));
      assert.equal(encryptedLink.includes("?ADKTQPSr="), false);
      assert.ok(encryptedLink.includes("data=abc%2Bdef%2Fghi%3D%3D"));
      assert.ok(encryptedLink.includes("puid=session_tok_123"));
      assert.equal(encryptedLink.includes("unique_id="), false);
    } finally {
      (axios as { post: typeof axios.post }).post = originalAxiosPost;
    }

    cfg.lootlabs.minCompletionSeconds = 0;
    cfg.lootlabs.cooldownMinutes = savedCooldown;
    cfg.lootlabs.dailyLimit = savedDailyLimit;
  } finally {
    server.close();
  }
}

async function testAfkAntiAdblock(): Promise<void> {
  const db = createInMemoryDb();
  const prismaDb = db as unknown as PrismaClient;
  const app = express();
  const server = http.createServer(app);
  expressWs(app, server);
  app.use((req, _res, next) => {
    const user = req.headers["x-test-user"];
    (req as unknown as { session: Record<string, unknown> }).session =
      typeof user === "string" && user ? { userinfo: { id: user, username: user } } : {};
    next();
  });

  const cfg = buildEnabledAdsConfig();
  await db.user.createMany({
    data: [
      { id: "free_afk", email: "fa@t.dev", username: "free_afk", password: "x", coins: 0 },
      { id: "god_afk", email: "ga@t.dev", username: "god_afk", password: "x", coins: 0 },
      { id: "up_afk", email: "ua@t.dev", username: "up_afk", password: "x", coins: 0 },
      { id: "rbac_afk", email: "ra@t.dev", username: "rbac_afk", password: "x", coins: 0 },
    ],
  });
  await db.userPack.createMany({
    data: [
      {
        userId: "god_afk",
        type: "god_pack",
        status: "active",
        expiresAt: new Date(Date.now() + DAY_MS),
      },
      {
        userId: "up_afk",
        type: "upgraded_pack",
        status: "active",
        expiresAt: new Date(Date.now() + DAY_MS),
      },
    ],
  });
  const afkAdminRole = await db.role.create({
    data: { name: "Admin", permissions: JSON.stringify(["admin.overview.view"]) },
  });
  await db.userRole.create({ data: { userId: "rbac_afk", roleId: afkAdminRole.id } });

  storeModule.load(
    app as unknown as Parameters<typeof storeModule.load>[0],
    prismaDb,
    {
      getAdsConfig: () => cfg,
      resolveUserAdStatus: async (userId, isRootAdmin) =>
        resolveUserAdStatus(db as unknown as AdsExemptionDb, userId, { config: cfg, isRootAdmin }),
    },
  );

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const manager = (
    app as unknown as {
      afkManager: {
        sessions: Map<string, { ws: WebSocket; adBlockPaused: boolean }>;
        timeouts: Map<string, ReturnType<typeof setTimeout>>;
        processReward: (userId: string, ws: WebSocket) => Promise<void>;
        cleanup: (userId: string) => void;
      };
    }
  ).afkManager;

  const connectWs = (user: string) =>
    new Promise<{ ws: WebSocket; messages: Array<{ type?: string; reason?: string }> }>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws`, {
        headers: { "x-test-user": user },
      });
      const messages: Array<{ type?: string; reason?: string }> = [];
      ws.on("message", (d) =>
        messages.push(JSON.parse(d.toString()) as { type?: string; reason?: string }),
      );
      ws.on("open", () => resolve({ ws, messages }));
    });

  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  try {
    // 1. Free user without reporting ad_status gets paused and earns 0 coins
    const freeConn = await connectWs("free_afk");
    await wait(80);
    const freeSession = manager.sessions.get("free_afk");
    assert.ok(freeSession);
    await manager.processReward("free_afk", freeSession.ws);
    await wait(50);
    assert.equal((await db.user.findUnique({ where: { id: "free_afk" } }))?.coins, 0);
    assert.ok(freeConn.messages.some((m) => m.type === "afk_paused"));
    assert.equal(manager.timeouts.has("free_afk"), false);

    // 2. Free user reporting adBlockDetected: true remains paused
    freeConn.ws.send(JSON.stringify({ type: "ad_status", adBlockDetected: true }));
    await wait(50);
    await manager.processReward("free_afk", freeSession.ws);
    assert.equal((await db.user.findUnique({ where: { id: "free_afk" } }))?.coins, 0);

    // 3. Free user disabling AdBlock resumes and earns coins
    freeConn.ws.send(JSON.stringify({ type: "ad_status", adBlockDetected: false }));
    await wait(50);
    assert.equal(manager.timeouts.has("free_afk"), true);
    assert.ok(freeConn.messages.some((m) => m.type === "afk_resumed"));
    await manager.processReward("free_afk", freeSession.ws);
    assert.equal((await db.user.findUnique({ where: { id: "free_afk" } }))?.coins, 1);

    // 4. God Pack, Upgraded Pack & RBAC admin users bypass ad verification completely
    for (const exemptUserId of ["god_afk", "up_afk", "rbac_afk"]) {
      const conn = await connectWs(exemptUserId);
      await wait(80);
      const session = manager.sessions.get(exemptUserId);
      assert.ok(session);
      await manager.processReward(exemptUserId, session.ws);
      assert.ok(((await db.user.findUnique({ where: { id: exemptUserId } }))?.coins ?? 0) >= 1);
      assert.equal(conn.messages.some((m) => m.type === "afk_paused"), false);
    }

    const godSession = manager.sessions.get("god_afk");
    assert.ok(godSession);

    // Losing an exemption after connection must activate anti-adblock checks.
    const godPacks = await db.userPack.findMany({
      where: {
        userId: "god_afk",
        type: { in: ["god_pack"] },
        status: "active",
        expiresAt: { gt: new Date() },
      },
    });
    assert.equal(godPacks.length, 1);
    godPacks[0].expiresAt = new Date(Date.now() - 1000);
    const coinsBeforeExpiration = (await db.user.findUnique({ where: { id: "god_afk" } }))?.coins;
    await manager.processReward("god_afk", godSession.ws);
    assert.equal(
      (await db.user.findUnique({ where: { id: "god_afk" } }))?.coins,
      coinsBeforeExpiration,
    );
    await wait(50);
    assert.ok(
      ((await db.user.findUnique({ where: { id: "god_afk" } }))?.coins ?? 0) === coinsBeforeExpiration,
    );
    assert.equal(godSession.adBlockPaused, true);
  } finally {
    for (const uid of [...manager.sessions.keys()]) manager.cleanup(uid);
    server.close();
  }
}

async function runTests(): Promise<void> {
  console.log("--- Testing Ads, Exemptions, LootLabs & Anti-AdBlock AFK ---");
  await testAdsConfigDefaults();
  console.log("✔ adsConfig defaults, slot sanitization & secret stripping");
  await testAdsExemptions();
  console.log("✔ adsExemption resolves god_pack, upgraded_pack, auto_renew, roles & manual IDs");
  await testLootLabsFlow();
  console.log("✔ LootLabs flow enforces anti-bypass, atomic credit, limits & server renewal");
  await testAfkAntiAdblock();
  console.log("✔ AFK WebSocket enforces Anti-AdBlock pause on free users & exempts paid packs");
  console.log("All ads & LootLabs tests passed.");
}

runTests()
  .then(() => process.exit(0))
  .catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
