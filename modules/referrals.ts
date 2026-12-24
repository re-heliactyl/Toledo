import crypto from "node:crypto";
import type { Application, Request, Response } from "express";
import type { Prisma, PrismaClient } from "../generated/sqlite-client/index.js";
import { validate, schemas } from "../handlers/validate.ts";
import createAuthz, { type AuthzDb, type AuthzRequest } from "../handlers/authz.ts";
import loadConfig, { type ToledoSettings } from "../handlers/config.ts";
import { getReferralConfig, type PromoConfigSource } from "../handlers/promoConfig.ts";
import {
  buildReferralMilestoneEmail,
  sendResendEmail,
} from "../handlers/mailer.ts";
import log from "../handlers/log.ts";
import { hasReceivedDiscordReward, recordDiscordReward } from "../handlers/discordRewards.ts";

const settings = loadConfig("./config.toml");

export const HeliactylModule = {
  name: "Referrals",
  version: "1.2.0",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Referral codes with multi-claim tracking and configurable God Pack milestone rewards",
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

const DAY_MS = 24 * 60 * 60 * 1000;

interface ReferralCodePayload {
  code?: string;
}

interface AppWithBundleManager extends Application {
  bundleManager?: {
    assignDiscordRole?: (userId: string) => Promise<unknown>;
  };
}

type ClaimResult =
  | { error: string }
  | { success: true; referrerId: string; referrerCoins: number; claimerCoins: number };

export interface MilestoneGrantResult {
  newlyGranted: boolean;
  referralsRequired: number;
  trialDays: number;
  trialExpiresAt: Date;
  discountId: string | null;
  promoCode: string | null;
  discountPercent: number;
  grantedAt: Date;
}

function getPrismaErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function generatePromoCode(): string {
  return `REFGOD-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
}

/**
 * Grants or extends non-Stripe God Pack trial rows (`god_pack`, `auto_renew`,
 * `upgraded_pack`) without interfering with any Stripe-managed subscriptions.
 */
async function grantGodPackTrialTx(
  tx: Prisma.TransactionClient,
  userId: string,
  days: number,
  now: Date,
): Promise<Date> {
  const packTypes = ["god_pack", "auto_renew", "upgraded_pack"] as const;
  let godPackExpiresAt = new Date(now.getTime() + days * DAY_MS);

  for (const packType of packTypes) {
    const latest = await tx.userPack.findFirst({
      where: {
        userId,
        type: packType,
        status: "active",
        expiresAt: { gt: now },
        stripeSubscriptionId: null,
        stripeCustomerId: null,
      },
      orderBy: { expiresAt: "desc" },
    });

    const base = latest ? latest.expiresAt : now;
    const expiresAt = new Date(base.getTime() + days * DAY_MS);
    if (packType === "god_pack") {
      godPackExpiresAt = expiresAt;
    }

    if (latest) {
      await tx.userPack.update({
        where: { id: latest.id },
        data: { expiresAt },
      });
    } else {
      await tx.userPack.create({
        data: {
          userId,
          type: packType,
          status: "active",
          startedAt: now,
          expiresAt,
          stripeSubscriptionId: null,
          stripeCustomerId: null,
        },
      });
    }
  }

  return godPackExpiresAt;
}

/**
 * Migrates legacy single-claim rows (`Referral.claimedById`) into `ReferralClaim`
 * so existing referrals count toward referral milestones. Idempotent.
 */
export async function migrateLegacyReferralClaims(db: PrismaClient): Promise<void> {
  try {
    const legacyRows = await db.referral.findMany({
      where: { claimedById: { not: null } },
      select: { id: true, userId: true, claimedById: true, claimedAt: true },
    });

    for (const row of legacyRows) {
      if (!row.claimedById) continue;
      const existing = await db.referralClaim.findUnique({
        where: { claimedById: row.claimedById },
        select: { id: true },
      });
      if (existing) continue;

      try {
        await db.referralClaim.create({
          data: {
            referralId: row.id,
            referrerId: row.userId,
            claimedById: row.claimedById,
            claimedAt: row.claimedAt ?? new Date(),
          },
        });
      } catch (err) {
        if (getPrismaErrorCode(err) !== "P2002") {
          console.error(`[REFERRALS] Failed migrating legacy claim ${row.id}:`, err);
        }
      }
    }
  } catch (err) {
    console.error("[REFERRALS] Legacy referral migration error:", err);
  }
}

/**
 * Checks whether `userId` has reached the configured referral milestone and,
 * if enabled and not yet granted, atomically grants the free God Pack trial
 * and personal first-month renewal promo code.
 */
export async function maybeGrantReferralMilestone(
  db: PrismaClient,
  app: Application | null,
  userId: string,
  configOverride?: PromoConfigSource | ToledoSettings | null,
): Promise<MilestoneGrantResult | null> {
  const refCfg = getReferralConfig(configOverride);
  const rewardCfg = refCfg.godPackReward;
  if (!rewardCfg.enabled) {
    return null;
  }

  const existingGrant = await db.referralMilestoneReward.findUnique({
    where: { userId },
  });
  if (existingGrant) {
    return {
      newlyGranted: false,
      referralsRequired: existingGrant.referralsRequired,
      trialDays: existingGrant.trialDays,
      trialExpiresAt: existingGrant.trialExpiresAt,
      discountId: existingGrant.discountId,
      promoCode: existingGrant.promoCode,
      discountPercent: existingGrant.discountPercent,
      grantedAt: existingGrant.grantedAt,
    };
  }

  const referralCount = await db.referralClaim.count({
    where: { referrerId: userId },
  });
  if (referralCount < rewardCfg.requiredReferrals) {
    return null;
  }

  const now = new Date();
  const promoExpiresAt =
    rewardCfg.promoCodeValidDays > 0
      ? new Date(now.getTime() + rewardCfg.promoCodeValidDays * DAY_MS)
      : null;

  let granted: MilestoneGrantResult | null = null;
  try {
    granted = await db.$transaction(async (tx) => {
      const already = await tx.referralMilestoneReward.findUnique({
        where: { userId },
      });
      if (already) {
        return {
          newlyGranted: false,
          referralsRequired: already.referralsRequired,
          trialDays: already.trialDays,
          trialExpiresAt: already.trialExpiresAt,
          discountId: already.discountId,
          promoCode: already.promoCode,
          discountPercent: already.discountPercent,
          grantedAt: already.grantedAt,
        };
      }

      let promoCode = generatePromoCode();
      for (let attempt = 0; attempt < 5; attempt++) {
        const collision = await tx.discount.findUnique({
          where: { code: promoCode },
          select: { id: true },
        });
        if (!collision) break;
        promoCode = generatePromoCode();
      }

      const discount = await tx.discount.create({
        data: {
          name: "Referral God Pack Renewal",
          description: `Personal ${rewardCfg.discountPercent}% off promo code for renewing God Pack (1st month) after referring ${rewardCfg.requiredReferrals} users`,
          code: promoCode,
          type: "percent",
          value: rewardCfg.discountPercent,
          targets: JSON.stringify(["god_pack"]),
          maxUses: 1,
          usedCount: 0,
          newUsersOnly: false,
          showPublicly: false,
          isActive: true,
          startsAt: now,
          expiresAt: promoExpiresAt,
          stripeCheckout: false,
          restrictedUserId: userId,
        },
      });

      const trialExpiresAt = await grantGodPackTrialTx(tx, userId, rewardCfg.trialDays, now);

      const milestone = await tx.referralMilestoneReward.create({
        data: {
          userId,
          referralsRequired: rewardCfg.requiredReferrals,
          trialDays: rewardCfg.trialDays,
          trialExpiresAt,
          discountId: discount.id,
          promoCode: discount.code,
          discountPercent: rewardCfg.discountPercent,
          grantedAt: now,
        },
      });

      await tx.transaction.create({
        data: {
          userId,
          type: "referral_reward",
          amount: 0,
          description: `Referral milestone: ${rewardCfg.trialDays}-day God Pack trial + ${rewardCfg.discountPercent}% off promo code`,
          details: JSON.stringify({
            referrals_required: rewardCfg.requiredReferrals,
            trial_days: rewardCfg.trialDays,
            trial_expires_at: trialExpiresAt.toISOString(),
            discount_id: discount.id,
            promo_code: discount.code,
            discount_percent: rewardCfg.discountPercent,
          }),
        },
      });

      await tx.notification.create({
        data: {
          userId,
          action: "referral:milestone",
          name: `You unlocked a ${rewardCfg.trialDays}-day God Pack free trial and promo code ${promoCode} (-${rewardCfg.discountPercent}% on your 1st renewal month)!`,
        },
      });

      return {
        newlyGranted: true,
        referralsRequired: milestone.referralsRequired,
        trialDays: milestone.trialDays,
        trialExpiresAt: milestone.trialExpiresAt,
        discountId: milestone.discountId,
        promoCode: milestone.promoCode,
        discountPercent: milestone.discountPercent,
        grantedAt: milestone.grantedAt,
      };
    });
  } catch (err) {
    if (getPrismaErrorCode(err) === "P2002") {
      const existing = await db.referralMilestoneReward.findUnique({ where: { userId } });
      if (existing) {
        return {
          newlyGranted: false,
          referralsRequired: existing.referralsRequired,
          trialDays: existing.trialDays,
          trialExpiresAt: existing.trialExpiresAt,
          discountId: existing.discountId,
          promoCode: existing.promoCode,
          discountPercent: existing.discountPercent,
          grantedAt: existing.grantedAt,
        };
      }
    }
    throw err;
  }

  if (granted?.newlyGranted) {
    const appWithBundle = app as AppWithBundleManager | null;
    try {
      await appWithBundle?.bundleManager?.assignDiscordRole?.(userId);
    } catch {
      // Ignore Discord role sync failures
    }

    log(
      "referral_milestone",
      `User ${userId} unlocked ${granted.trialDays}-day God Pack trial and ${granted.discountPercent}% promo code (${granted.promoCode ?? "n/a"})`,
    );

    if (rewardCfg.sendEmail && granted.promoCode) {
      void (async () => {
        const user = await db.user.findUnique({
          where: { id: userId },
          select: { email: true, username: true },
        });
        if (!user?.email) return;

        const effectiveSettings =
          configOverride && typeof configOverride === "object"
            ? (configOverride as ToledoSettings)
            : settings;
        const domain =
          typeof effectiveSettings.website?.domain === "string"
            ? effectiveSettings.website.domain.replace(/\/+$/, "")
            : "";
        const siteName =
          typeof effectiveSettings.website?.name === "string"
            ? effectiveSettings.website.name
            : "Heliactyl";
        const storeUrl = domain
          ? `${domain}/coins/store?highlight=god_pack&promo=${encodeURIComponent(granted.promoCode || "")}`
          : "";

        const emailPayload = buildReferralMilestoneEmail({
          siteName,
          username: user.username,
          requiredReferrals: granted.referralsRequired,
          trialDays: granted.trialDays,
          trialExpiresAt: granted.trialExpiresAt,
          promoCode: granted.promoCode || "",
          discountPercent: granted.discountPercent,
          promoExpiresAt,
          storeUrl,
        });

        await sendResendEmail(
          { to: user.email, subject: emailPayload.subject, html: emailPayload.html },
          effectiveSettings,
        );
      })().catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[REFERRALS] Failed to send milestone email to ${userId}:`, msg);
      });
    }
  }

  return granted;
}

/* Module */
export async function load(app: Application, db: PrismaClient): Promise<void> {
  const authz = createAuthz(db as unknown as AuthzDb);

  await migrateLegacyReferralClaims(db);

  app.get(
    "/api/referrals/status",
    validate(schemas.emptyPayload, "query"),
    async (req: Request, res: Response) => {
      try {
        const authReq = req as AuthzRequest;
        if (!authz.hasUserSession(authReq)) {
          return res.status(401).json({ error: "Not authenticated" });
        }
        const sessionUser = authz.getSessionUser(authReq);
        if (!sessionUser?.id) {
          return res.status(401).json({ error: "Not authenticated" });
        }

        const userId = String(sessionUser.id);
        const cfg = getReferralConfig();

        // Lazily grant milestone if operator enabled it after the user already reached the threshold
        if (cfg.enabled && cfg.godPackReward.enabled) {
          try {
            await maybeGrantReferralMilestone(db, app, userId);
          } catch (milestoneErr) {
            console.error(`[REFERRALS] Lazy milestone check failed for ${userId}:`, milestoneErr);
          }
        }

        const [ownedReferral, claimsReceived, claimMade, legacyClaimMade, milestoneGrant] =
          await Promise.all([
            db.referral.findUnique({
              where: { userId },
              select: { id: true, code: true, createdAt: true },
            }),
            db.referralClaim.findMany({
              where: { referrerId: userId },
              orderBy: { claimedAt: "desc" },
              include: {
                claimedBy: { select: { username: true } },
              },
            }),
            db.referralClaim.findUnique({
              where: { claimedById: userId },
              include: {
                referral: { select: { code: true } },
              },
            }),
            db.referral.findFirst({
              where: { claimedById: userId },
              select: { code: true, claimedAt: true },
            }),
            db.referralMilestoneReward.findUnique({
              where: { userId },
            }),
          ]);

        const linkedDiscount = milestoneGrant?.discountId
          ? await db.discount.findUnique({
              where: { id: milestoneGrant.discountId },
              select: {
                code: true,
                usedCount: true,
                maxUses: true,
                isActive: true,
                expiresAt: true,
                deletedAt: true,
              },
            })
          : null;

        const referralCount = claimsReceived.length;
        const now = new Date();
        const promoUsed = Boolean(
          linkedDiscount &&
            linkedDiscount.maxUses !== null &&
            linkedDiscount.usedCount >= linkedDiscount.maxUses,
        );
        const promoExpired = Boolean(
          linkedDiscount?.expiresAt && linkedDiscount.expiresAt <= now,
        );
        const promoActive = Boolean(
          linkedDiscount &&
            linkedDiscount.isActive &&
            !linkedDiscount.deletedAt &&
            !promoUsed &&
            !promoExpired,
        );

        return res.json({
          enabled: cfg.enabled,
          code: ownedReferral?.code ?? null,
          createdAt: ownedReferral?.createdAt?.toISOString() ?? null,
          referralCount,
          hasClaimedCode: Boolean(claimMade || legacyClaimMade),
          claimedCode: claimMade?.referral?.code ?? legacyClaimMade?.code ?? null,
          rewards: {
            referrerCoins: cfg.referrerCoins,
            claimerCoins: cfg.claimerCoins,
          },
          milestone: {
            enabled: cfg.godPackReward.enabled,
            requiredReferrals: cfg.godPackReward.requiredReferrals,
            trialDays: cfg.godPackReward.trialDays,
            discountPercent: cfg.godPackReward.discountPercent,
            promoCodeValidDays: cfg.godPackReward.promoCodeValidDays,
            progress: Math.min(referralCount, cfg.godPackReward.requiredReferrals),
            unlocked: Boolean(milestoneGrant),
            grant: milestoneGrant
              ? {
                  grantedAt: milestoneGrant.grantedAt.toISOString(),
                  trialDays: milestoneGrant.trialDays,
                  trialExpiresAt: milestoneGrant.trialExpiresAt.toISOString(),
                  trialActive: milestoneGrant.trialExpiresAt > now,
                  promoCode: linkedDiscount?.code ?? milestoneGrant.promoCode ?? null,
                  discountPercent: milestoneGrant.discountPercent,
                  promoExpiresAt: linkedDiscount?.expiresAt?.toISOString() ?? null,
                  promoUsed,
                  promoActive,
                }
              : null,
          },
          recentReferrals: claimsReceived.slice(0, 10).map((c) => ({
            username: c.claimedBy?.username || "User",
            claimedAt: c.claimedAt.toISOString(),
          })),
        });
      } catch (error) {
        console.error("[REFERRALS] Failed to load referral status:", error);
        return res.status(500).json({ error: "Failed to load referral status" });
      }
    },
  );

  app.post("/generate", validate(schemas.referralGenerate), async (req: Request, res: Response) => {
    const authReq = req as AuthzRequest;
    if (!authz.hasUserSession(authReq)) return res.redirect("/login");
    if (!authz.hasPanelSession(authReq)) return res.redirect("/login");
    const sessionUser = authz.getSessionUser(authReq);
    if (!sessionUser) return res.redirect("/login");

    const cfg = getReferralConfig();
    if (!cfg.enabled) {
      return res.json({ error: "Referral system is currently disabled" });
    }

    const freshUser = await db.user.findUnique({
      where: { id: sessionUser.id },
      select: { isBanned: true },
    });
    if (freshUser?.isBanned) return res.json({ error: "Your account is banned" });

    const body = (req.body as ReferralCodePayload | undefined) || {};
    const query = req.query as ReferralCodePayload | undefined;
    const code = body.code || (typeof query?.code === "string" ? query.code : undefined);
    if (!code) {
      return res.json({ error: "No code provided" });
    }

    const referralCode = code;
    // check if the referral code is less than 16 characters and has no spaces
    if (referralCode.length > 15 || referralCode.includes(" ")) {
      return res.json({ error: "Invalid code" });
    }

    // check if the referral code already exists
    const existing = await db.referral.findUnique({
      where: { code: referralCode },
    });

    if (existing) {
      return res.json({ error: "Code already exists" });
    }

    // Check if user already has a referral code
    const userReferral = await db.referral.findUnique({
      where: { userId: sessionUser.id },
    });

    if (userReferral) {
      return res.json({ error: `You already have a referral code [${userReferral.code}]` });
    }

    // Save the referral code
    await db.referral.create({
      data: {
        code: referralCode,
        userId: sessionUser.id,
        createdAt: new Date(),
      },
    });

    return res.json({ success: "Referral code created", code: referralCode });
  });

  app.post("/claim", validate(schemas.referralClaim), async (req: Request, res: Response) => {
    const authReq = req as AuthzRequest;
    if (!authz.hasUserSession(authReq)) return res.redirect("/login");
    if (!authz.hasPanelSession(authReq)) return res.redirect("/login");
    const sessionUser = authz.getSessionUser(authReq);
    if (!sessionUser) return res.redirect("/login");

    const cfg = getReferralConfig();
    if (!cfg.enabled) {
      return res.json({ error: "Referral system is currently disabled" });
    }

    const freshUser = await db.user.findUnique({
      where: { id: sessionUser.id },
      select: { isBanned: true, discordId: true },
    });
    if (freshUser?.isBanned) return res.json({ error: "Your account is banned" });

    // The anti-alt IP check only covers Discord-linked accounts, so rewarding any other
    // account would let one person farm coins and milestones with throwaway sign-ups.
    if (!freshUser?.discordId) {
      return res.json({
        error: "Referral codes can only be claimed by accounts created with Discord",
      });
    }

    // Claims are deleted with the account, so also check the record kept for the Discord identity.
    const discordId = freshUser.discordId;
    if (await hasReceivedDiscordReward(db, discordId, "referral_claim")) {
      return res.json({
        error: "You have already claimed a referral code. Each Discord account can only use one referral code.",
      });
    }

    const body = (req.body as ReferralCodePayload | undefined) || {};
    const query = req.query as ReferralCodePayload | undefined;
    const code = body.code || (typeof query?.code === "string" ? query.code : undefined);
    if (!code) {
      return res.json({ error: "No code provided" });
    }

    const referralCode = code;

    try {
      const claimResult: ClaimResult = await db.$transaction(async (tx) => {
        const referral = await tx.referral.findUnique({
          where: { code: referralCode },
          select: {
            id: true,
            userId: true,
          },
        });

        if (!referral) {
          return { error: "Invalid referral code" };
        }

        if (referral.userId === sessionUser.id) {
          return { error: "You cannot claim your own referral code" };
        }

        const [alreadyClaimedV2, alreadyClaimedLegacy] = await Promise.all([
          tx.referralClaim.findUnique({
            where: { claimedById: sessionUser.id },
            select: { id: true },
          }),
          tx.referral.findFirst({
            where: { claimedById: sessionUser.id },
            select: { id: true },
          }),
        ]);

        if (alreadyClaimedV2 || alreadyClaimedLegacy) {
          return {
            error: "You have already claimed a referral code. Each account can only use one referral code.",
          };
        }

        // Verify referral owner still exists and is not banned
        const owner = await tx.user.findUnique({
          where: { id: referral.userId },
          select: { id: true, isBanned: true },
        });

        if (!owner) {
          return { error: "The referral code owner's account no longer exists" };
        }

        if (owner.isBanned) {
          return { error: "This referral code is no longer valid" };
        }

        // Record the claim atomically (unique on claimedById prevents double-claim races)
        await tx.referralClaim.create({
          data: {
            referralId: referral.id,
            referrerId: referral.userId,
            claimedById: sessionUser.id,
            claimedAt: new Date(),
          },
        });
        if (discordId) await recordDiscordReward(tx, discordId, "referral_claim");

        // Award the owner
        if (cfg.referrerCoins > 0) {
          await tx.user.update({
            where: { id: referral.userId },
            data: { coins: { increment: cfg.referrerCoins } },
          });

          await tx.transaction.create({
            data: {
              userId: referral.userId,
              type: "earn",
              amount: cfg.referrerCoins,
              description: `Referral bonus from claimer ${sessionUser.id}`,
            },
          });
        }

        // Award the claimer
        if (cfg.claimerCoins > 0) {
          await tx.user.update({
            where: { id: sessionUser.id },
            data: { coins: { increment: cfg.claimerCoins } },
          });

          await tx.transaction.create({
            data: {
              userId: sessionUser.id,
              type: "earn",
              amount: cfg.claimerCoins,
              description: `Claimed referral code: ${referralCode}`,
            },
          });
        }

        return {
          success: true,
          referrerId: referral.userId,
          referrerCoins: cfg.referrerCoins,
          claimerCoins: cfg.claimerCoins,
        };
      });

      if ("error" in claimResult) {
        console.warn(
          `Referral claim rejected: user=${sessionUser.id} code=${referralCode} reason="${claimResult.error}"`,
        );
        return res.json({ error: claimResult.error });
      }

      // Check and grant referral milestone reward for the code owner (e.g. 3 referrals -> God Pack trial + promo code)
      try {
        await maybeGrantReferralMilestone(db, app, claimResult.referrerId);
      } catch (milestoneErr) {
        console.error(
          `[REFERRALS] Milestone grant failed for referrer=${claimResult.referrerId}:`,
          milestoneErr,
        );
      }

      console.log(`Referral claimed: user=${sessionUser.id} code=${referralCode}`);
      return res.json({
        success: "Referral code claimed",
        coinsAwarded: claimResult.claimerCoins,
      });
    } catch (error: unknown) {
      if (getPrismaErrorCode(error) === "P2002") {
        console.warn(`Referral claim P2002 conflict: user=${sessionUser.id} code=${referralCode}`);
        return res.json({
          error: "You have already claimed a referral code. Each account can only use one referral code.",
        });
      }

      console.error(`Referral claim error: user=${sessionUser.id} code=${referralCode}`, error);
      return res.json({ error: "Failed to claim referral code. Please try again." });
    }
  });
}

export default {
  HeliactylModule,
  load,
  migrateLegacyReferralClaims,
  maybeGrantReferralMilestone,
};
