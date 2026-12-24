import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaClient } from "../generated/sqlite-client/index.js";
import { closeConfigWatchers } from "../handlers/config.ts";
import {
  parseConfigBoolean,
  getPromoBannersConfig,
  getReferralConfig,
  getAccountAgeDays,
  getRecommendedRenewalPack,
} from "../handlers/promoConfig.ts";
import {
  applyDiscount,
  canUseOnStripeCheckout,
  checkEligibility,
  resolveDiscount,
  type DiscountDb,
} from "../handlers/discounts.ts";
import {
  buildReferralMilestoneEmail,
  isResendConfigured,
} from "../handlers/mailer.ts";
import {
  migrateLegacyReferralClaims,
  maybeGrantReferralMilestone,
} from "../modules/referrals.ts";
import { BundleManager } from "../modules/bundles.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

async function createTempDb() {
  const dir = await mkdtemp(path.join(tmpdir(), "promo-referrals-"));
  const dbPath = path.join(dir, "test.db");
  const adapter = new PrismaBetterSqlite3({ url: `file:${dbPath}` });
  const db = new PrismaClient({ adapter });

  const ddlStatements = [
    `CREATE TABLE "User" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "email" TEXT NOT NULL UNIQUE,
      "username" TEXT NOT NULL UNIQUE,
      "password" TEXT NOT NULL,
      "emailVerified" BOOLEAN NOT NULL DEFAULT 1,
      "skyportId" INTEGER UNIQUE,
      "discordId" TEXT UNIQUE,
      "panelUsername" TEXT,
      "discordAccessToken" TEXT,
      "discordRefreshToken" TEXT,
      "passkeysEnabled" BOOLEAN NOT NULL DEFAULT 0,
      "uiTheme" TEXT,
      "isBanned" BOOLEAN NOT NULL DEFAULT 0,
      "banReason" TEXT,
      "bannedAt" DATETIME,
      "bannedByUserId" TEXT,
      "bannedByUsername" TEXT,
      "coins" INTEGER NOT NULL DEFAULT 0,
      "creditUsd" REAL NOT NULL DEFAULT 0,
      "packageName" TEXT NOT NULL DEFAULT 'default',
      "sftpPassword" TEXT,
      "extraRam" INTEGER NOT NULL DEFAULT 0,
      "extraDisk" INTEGER NOT NULL DEFAULT 0,
      "extraCpu" INTEGER NOT NULL DEFAULT 0,
      "extraServers" INTEGER NOT NULL DEFAULT 0,
      "currentStreak" INTEGER NOT NULL DEFAULT 0,
      "longestStreak" INTEGER NOT NULL DEFAULT 0,
      "lastClaimDate" TEXT,
      "totalClaimed" INTEGER NOT NULL DEFAULT 0,
      "totalCoinsEarned" INTEGER NOT NULL DEFAULT 0,
      "streakProtection" INTEGER NOT NULL DEFAULT 0,
      "twoFactorEnabled" BOOLEAN NOT NULL DEFAULT 0,
      "twoFactorSecret" TEXT,
      "backupCodes" TEXT,
      "twoFactorAt" DATETIME,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE "Referral" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "code" TEXT NOT NULL UNIQUE,
      "userId" TEXT NOT NULL UNIQUE,
      "claimedById" TEXT UNIQUE,
      "claimedAt" DATETIME,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE "ReferralClaim" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "referralId" TEXT NOT NULL,
      "referrerId" TEXT NOT NULL,
      "claimedById" TEXT NOT NULL UNIQUE,
      "claimedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE "ReferralMilestoneReward" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "userId" TEXT NOT NULL UNIQUE,
      "referralsRequired" INTEGER NOT NULL,
      "trialDays" INTEGER NOT NULL,
      "trialExpiresAt" DATETIME NOT NULL,
      "discountId" TEXT,
      "promoCode" TEXT,
      "discountPercent" REAL NOT NULL,
      "grantedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE "UserPack" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "userId" TEXT NOT NULL,
      "type" TEXT NOT NULL,
      "status" TEXT NOT NULL DEFAULT 'active',
      "stripeSubscriptionId" TEXT UNIQUE,
      "stripeCustomerId" TEXT,
      "startedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "expiresAt" DATETIME NOT NULL,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE "Discount" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "name" TEXT NOT NULL,
      "description" TEXT,
      "code" TEXT UNIQUE,
      "type" TEXT NOT NULL DEFAULT 'percent',
      "value" REAL NOT NULL,
      "targets" TEXT NOT NULL,
      "maxUses" INTEGER,
      "usedCount" INTEGER NOT NULL DEFAULT 0,
      "newUsersOnly" BOOLEAN NOT NULL DEFAULT 0,
      "showPublicly" BOOLEAN NOT NULL DEFAULT 1,
      "isActive" BOOLEAN NOT NULL DEFAULT 1,
      "startsAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "expiresAt" DATETIME,
      "stripeCouponId" TEXT,
      "stripeCheckout" BOOLEAN NOT NULL DEFAULT 0,
      "stripePromotionCodeId" TEXT,
      "createdById" TEXT,
      "restrictedUserId" TEXT,
      "deletedAt" DATETIME,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE "DiscountRedemption" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "discountId" TEXT NOT NULL,
      "userId" TEXT NOT NULL,
      "target" TEXT NOT NULL,
      "originalCents" INTEGER NOT NULL,
      "savedCents" INTEGER NOT NULL,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE ("discountId", "userId")
    )`,
    `CREATE TABLE "Transaction" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "userId" TEXT NOT NULL,
      "type" TEXT NOT NULL,
      "amount" INTEGER NOT NULL,
      "description" TEXT NOT NULL,
      "details" TEXT,
      "externalId" TEXT UNIQUE,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE "Notification" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "userId" TEXT NOT NULL,
      "action" TEXT NOT NULL,
      "name" TEXT NOT NULL,
      "read" BOOLEAN NOT NULL DEFAULT 0,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
  ];
  for (const stmt of ddlStatements) {
    await db.$executeRawUnsafe(stmt);
  }

  return {
    db,
    async cleanup() {
      await db.$disconnect();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("promoConfig parses defaults, yes/no toggles, clamping, and renewal pack tenure logic", () => {
  assert.equal(parseConfigBoolean(true, false), true);
  assert.equal(parseConfigBoolean("yes", false), true);
  assert.equal(parseConfigBoolean("YES", false), true);
  assert.equal(parseConfigBoolean("no", true), false);
  assert.equal(parseConfigBoolean("false", true), false);
  assert.equal(parseConfigBoolean(undefined, true), true);

  const defaultBanners = getPromoBannersConfig({});
  assert.deepEqual(defaultBanners, {
    enabled: true,
    ramWarningEnabled: true,
    ramThresholdPercent: 70,
    renewalPromptEnabled: true,
    veteranAccountDays: 30,
  });

  const customBanners = getPromoBannersConfig({
    promotions: {
      banners: {
        enabled: "yes",
        ram_warning_enabled: true,
        ram_threshold_percent: 85,
        renewal_prompt_enabled: "no",
        veteran_account_days: 45,
      },
    },
  });
  assert.equal(customBanners.enabled, true);
  assert.equal(customBanners.ramThresholdPercent, 85);
  assert.equal(customBanners.renewalPromptEnabled, false);
  assert.equal(customBanners.veteranAccountDays, 45);

  const now = new Date("2026-12-17T12:00:00Z");
  const recentUser = new Date(now.getTime() - 10 * DAY_MS);
  const boundaryUser = new Date(now.getTime() - 30 * DAY_MS);
  const veteranUser = new Date(now.getTime() - 120 * DAY_MS);

  assert.equal(getAccountAgeDays(recentUser, now), 10);
  assert.equal(getRecommendedRenewalPack(recentUser, 30, now), "auto_renew");
  assert.equal(getRecommendedRenewalPack(boundaryUser, 30, now), "god_pack");
  assert.equal(getRecommendedRenewalPack(veteranUser, 30, now), "god_pack");

  const refDefaults = getReferralConfig({});
  assert.equal(refDefaults.enabled, true);
  assert.equal(refDefaults.godPackReward.enabled, false);
  assert.equal(refDefaults.godPackReward.requiredReferrals, 3);
  assert.equal(refDefaults.godPackReward.trialDays, 7);
  assert.equal(refDefaults.godPackReward.discountPercent, 15);

  const refCustom = getReferralConfig({
    referrals: {
      enabled: "yes",
      referrer_coins: 100,
      claimer_coins: 300,
      god_pack_reward: {
        enabled: "yes",
        required_referrals: 5,
        trial_days: 14,
        discount_percent: 25,
        promo_code_valid_days: 60,
        send_email: false,
      },
    },
  });
  assert.equal(refCustom.referrerCoins, 100);
  assert.equal(refCustom.claimerCoins, 300);
  assert.equal(refCustom.godPackReward.enabled, true);
  assert.equal(refCustom.godPackReward.requiredReferrals, 5);
  assert.equal(refCustom.godPackReward.trialDays, 14);
  assert.equal(refCustom.godPackReward.discountPercent, 25);
  assert.equal(refCustom.godPackReward.promoCodeValidDays, 60);
  assert.equal(refCustom.godPackReward.sendEmail, false);
});

test("mailer detects placeholder keys and formats referral milestone emails cleanly", () => {
  assert.equal(
    isResendConfigured({
      api: { client: { resend: { api_key: "re_xxxxxxxx_placeholder", from: "a@b.com" } } },
    }),
    false,
  );
  assert.equal(
    isResendConfigured({
      api: { client: { resend: { api_key: "re_live_12345", from: "noreply@example.com" } } },
    }),
    true,
  );

  const email = buildReferralMilestoneEmail({
    siteName: "Toledo",
    username: "alice",
    requiredReferrals: 3,
    trialDays: 7,
    trialExpiresAt: new Date("2026-12-24T12:00:00Z"),
    promoCode: "REFGOD-ABCD1234",
    discountPercent: 15,
    promoExpiresAt: new Date("2027-01-16T12:00:00Z"),
    storeUrl: "https://panel.example.com/coins/store?highlight=god_pack&promo=REFGOD-ABCD1234",
  });
  assert.ok(email.subject.includes("7-day God Pack trial"));
  assert.ok(email.html.includes("REFGOD-ABCD1234"));
  assert.ok(email.html.includes("15%"));
});

test("legacy referral migration, 3-referral God Pack trial + personal promo code, and user-scoped discount enforcement", async () => {
  const { db, cleanup } = await createTempDb();
  try {
    // Seed referrer and 3 referred users
    for (const u of ["owner", "ref1", "ref2", "ref3", "stranger"]) {
      await db.user.create({
        data: {
          id: u,
          username: u,
          email: `${u}@example.com`,
          password: "hash",
        },
      });
    }

    // Legacy single-claim referral row (1st referral)
    const referral = await db.referral.create({
      data: {
        code: "OWNERCODE",
        userId: "owner",
        claimedById: "ref1",
        claimedAt: new Date(),
      },
    });

    await migrateLegacyReferralClaims(db);
    // Idempotent second run
    await migrateLegacyReferralClaims(db);

    const claimsAfterMigration = await db.referralClaim.count({ where: { referrerId: "owner" } });
    assert.equal(claimsAfterMigration, 1);

    // 2nd referral claim
    await db.referralClaim.create({
      data: { referralId: referral.id, referrerId: "owner", claimedById: "ref2" },
    });

    const enabledConfig = {
      referrals: {
        enabled: true,
        god_pack_reward: {
          enabled: "yes",
          required_referrals: 3,
          trial_days: 10,
          discount_percent: 20,
          promo_code_valid_days: 30,
          send_email: false,
        },
      },
    };

    // Not unlocked at 2 referrals
    const beforeThreshold = await maybeGrantReferralMilestone(db, null, "owner", enabledConfig);
    assert.equal(beforeThreshold, null);

    // 3rd referral claim
    await db.referralClaim.create({
      data: { referralId: referral.id, referrerId: "owner", claimedById: "ref3" },
    });

    // Disabled config must NOT grant
    const whileDisabled = await maybeGrantReferralMilestone(db, null, "owner", {
      referrals: { god_pack_reward: { enabled: false } },
    });
    assert.equal(whileDisabled, null);

    // Enabled config grants 10-day God Pack trial + 20% personal promo code
    const grant = await maybeGrantReferralMilestone(db, null, "owner", enabledConfig);
    assert.ok(grant);
    assert.equal(grant.newlyGranted, true);
    assert.equal(grant.trialDays, 10);
    assert.equal(grant.discountPercent, 20);
    assert.ok(grant.promoCode && grant.promoCode.startsWith("REFGOD-"));

    // Idempotent: second call returns existing grant without creating duplicate packs or codes
    const secondCall = await maybeGrantReferralMilestone(db, null, "owner", enabledConfig);
    assert.ok(secondCall);
    assert.equal(secondCall.newlyGranted, false);
    assert.equal(secondCall.promoCode, grant.promoCode);

    // Verify God Pack + subsidiary trial packs exist without Stripe IDs
    const packs = await db.userPack.findMany({ where: { userId: "owner", status: "active" } });
    assert.equal(packs.length, 3);
    assert.deepEqual(
      packs.map((p) => p.type).sort(),
      ["auto_renew", "god_pack", "upgraded_pack"],
    );
    for (const p of packs) {
      assert.equal(p.stripeSubscriptionId, null);
      const diffDays = Math.round((p.expiresAt.getTime() - p.startedAt.getTime()) / DAY_MS);
      assert.equal(diffDays, 10);
    }

    // Verify BundleManager sees active perks AND allows converting free trial to paid subscription
    const bundleMgr = new BundleManager(db);
    assert.equal(await bundleMgr.hasActivePack("owner", "god_pack"), true);
    assert.equal(await bundleMgr.hasAutoRenew("owner"), true);
    assert.equal(await bundleMgr.hasUpgradedPack("owner"), true);
    assert.equal(await bundleMgr.hasActivePaidPack("owner", "god_pack"), false);

    // Verify personal promo code eligibility & scoping
    const discount = await db.discount.findUnique({ where: { code: grant.promoCode } });
    assert.ok(discount);
    assert.equal(discount.showPublicly, false);
    assert.equal(discount.restrictedUserId, "owner");
    assert.equal(discount.maxUses, 1);
    assert.equal(canUseOnStripeCheckout(discount), false);

    // Owner is eligible on god_pack
    const resolved = await resolveDiscount(db as unknown as DiscountDb, {
      userId: "owner",
      target: "god_pack",
      code: grant.promoCode,
      priceEur: 5.49,
    });
    assert.ok(resolved);
    const pricing = applyDiscount(resolved, 5.49);
    assert.equal(pricing.finalPrice, 4.39); // 20% off 5.49 => 1.10 saved => 4.39

    // Owner is NOT eligible on upgraded_pack
    const wrongTargetErr = await checkEligibility(
      db as unknown as DiscountDb,
      discount,
      "owner",
      "upgraded_pack",
    );
    assert.ok(wrongTargetErr);
    assert.equal(wrongTargetErr.code, "DISCOUNT_NOT_APPLICABLE");

    // Another user is BLOCKED from using owner's personal referral promo code
    const strangerErr = await checkEligibility(
      db as unknown as DiscountDb,
      discount,
      "stranger",
      "god_pack",
    );
    assert.ok(strangerErr);
    assert.equal(strangerErr.code, "DISCOUNT_RESTRICTED");
    assert.equal(strangerErr.status, 403);

    // Notification and audit transaction were created
    const notifications = await db.notification.findMany({
      where: { userId: "owner", action: "referral:milestone" },
    });
    assert.equal(notifications.length, 1);
    assert.ok(notifications[0].name.includes(grant.promoCode));
  } finally {
    await cleanup();
  }
});

test.after(async () => {
  await closeConfigWatchers();
});
