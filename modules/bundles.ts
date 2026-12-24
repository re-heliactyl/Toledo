import express from "express";
import type { Application, NextFunction, Request, Response } from "express";
import type { Prisma, PrismaClient, UserPack } from "../generated/sqlite-client/index.js";
import axios from "axios";
import type Stripe from "stripe";
import loadConfig from "../handlers/config.ts";
import { getStripe } from "../handlers/stripe.ts";
import { fulfillCreditPurchase } from "../handlers/creditFulfillment.ts";
import log from "../handlers/log.ts";
import createAuthz, { type AuthzRequest } from "../handlers/authz.ts";
import { validate, schemas, requireTosAcceptance } from "../handlers/validate.ts";
import { getPerkFlags } from "../handlers/packPerks.ts";
import {
  getPromoBannersConfig,
  getAccountAgeDays,
  getRecommendedRenewalPack,
} from "../handlers/promoConfig.ts";
import { skyport, extractSkyportError } from "../handlers/skyportRuntime.ts";
import { withResourceLock } from "../handlers/resourceLock.ts";
import { BoostManager } from "./boosts.ts";
import {
  resolveDiscount,
  applyDiscount,
  claimRedemption,
  recordRedemption,
  getStripeCouponId,
  syncStripePromotionCode,
  notifyRedemption,
  DiscountError,
  type DiscountDb,
  type DiscountTx,
} from "../handlers/discounts.ts";

const settings = loadConfig("./config.toml");

export const HeliactylModule = {
  name: "Bundles",
  version: "1.3.1",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Bundle subscriptions (Auto Renew, Upgraded Pack, God Pack)",
  author: {
    name: "aachul123",
    email: "ludo@overnode.fr",
    url: "https://achul123.pages.dev/",
  },
  dependencies: [],
  permissions: [],
  routes: [],
  config: {},
  hooks: [],
  tags: ["core"],
  license: "MIT",
};

type BundleType = "auto_renew" | "upgraded_pack" | "god_pack";

interface BundlesConfigSettings {
  website?: {
    domain?: string;
  };
  api?: {
    client?: {
      stripe?: {
        secret_key?: string;
        webhook_secret?: string;
      };
      discord?: {
        bot_token?: string;
        server_id?: string;
      };
      bundles?: {
        auto_renew_price?: string | number;
        upgraded_pack_price?: string | number;
        god_pack_price?: string | number;
        god_pack_role_id?: string | number;
        subscription_days?: string | number;
        mantle_bundle_card?: boolean;
        retry_grace_days?: string | number;
      };
      packages?: {
        default?: string;
        list?: Record<string, { ram?: number; disk?: number }>;
      };
    };
  };
}

interface BundleConfig {
  autoRenewPrice: number;
  upgradedPackPrice: number;
  godPackPrice: number;
  godPackRoleId: string;
  subscriptionDays: number;
  mantleBundleCard: boolean;
  retryGraceDays: number;
}

interface BundleProductInfo {
  name: string;
  description: string;
}

interface ActivatePackOptions {
  amountPaidEur?: number;
  walletCredit?: boolean;
  discountId?: string | null;
  discountReserved?: boolean;
}

interface CheckoutReservationMetadata {
  userId?: string;
  bundleType?: string;
  usedWalletCredit?: string;
  currency?: string;
  discountId?: string;
  redemptionId?: string;
  walletTxId?: string;
  walletDebitEur?: string;
  discountReserved?: string;
  [key: string]: string | undefined;
}

interface LegacyInvoiceWithSubscription extends Stripe.Invoice {
  subscription?: string | Stripe.Subscription | null;
}

interface LegacySubscriptionWithPeriodEnd extends Stripe.Subscription {
  current_period_end?: number;
}

interface LegacyStripeDiscount extends Stripe.Discount {
  coupon?: string | Stripe.Coupon | null;
}

interface WebhookRequest extends Request {
  rawBody?: Buffer;
}

interface BundleApplication extends Application {
  bundleManager?: BundleManager;
}

function getTypedSettings(): BundlesConfigSettings {
  return settings as unknown as BundlesConfigSettings;
}

const SUBSCRIPTION_DAYS = Number(getTypedSettings().api?.client?.bundles?.subscription_days) || 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const RESOURCE_PACK_TYPES = ["god_pack", "upgraded_pack"];
/** Packs that ended while the servers still have to be capped, mapped to their final status. */
const PENDING_DOWNGRADE_STATUSES: ReadonlyMap<string, string> = new Map([
  ["expiring", "expired"],
  ["cancelling", "cancelled"],
]);

function getBundleConfig(): BundleConfig {
  const b = getTypedSettings().api?.client?.bundles || {};
  return {
    autoRenewPrice: Number.parseFloat(String(b.auto_renew_price ?? "")) || 2.99,
    upgradedPackPrice: Number.parseFloat(String(b.upgraded_pack_price ?? "")) || 3.99,
    godPackPrice: Number.parseFloat(String(b.god_pack_price ?? "")) || 5.49,
    godPackRoleId: String(b.god_pack_role_id || "000000000000000000"),
    subscriptionDays: Number.parseInt(String(b.subscription_days ?? ""), 10) || 30,
    mantleBundleCard: b.mantle_bundle_card !== false,
    retryGraceDays: Number.parseInt(String(b.retry_grace_days ?? ""), 10) || 3,
  };
}

// Product descriptions reflect the perks enabled in config.toml.
function getBundleProducts(): Record<BundleType, BundleProductInfo> {
  const perks = getPerkFlags();
  const upgradedExtras = perks.appAfkAccess ? " + AFK from client apps" : "";
  const godExtras = [
    "custom dashboard themes",
    perks.godPackVpnAccess ? "VPN sign-in" : null,
  ]
    .filter((entry): entry is string => Boolean(entry))
    .join(" + ");
  return {
    auto_renew: { name: "Auto Renew", description: "Automatic server renewal for 30 days" },
    upgraded_pack: {
      name: "Upgraded Pack",
      description: `1.5x AFK coins and resource limits + ad-free experience${upgradedExtras} for 30 days`,
    },
    god_pack: {
      name: "God Pack",
      description: `Everything in Auto Renew + Upgraded Pack + ad-free experience + exclusive custom games (FiveM, PocketMine-MP, GMod, etc.) + dedicated high-performance nodes & network + Discord role + priority support + Desktop App customization + ${godExtras}`,
    },
  };
}

function getInvoiceSubscriptionId(invoice: Stripe.Invoice): string | null {
  const legacy = (invoice as LegacyInvoiceWithSubscription).subscription;
  const raw = legacy ?? invoice.parent?.subscription_details?.subscription ?? null;
  if (!raw) return null;
  return typeof raw === "string" ? raw : raw.id;
}

function getSubscriptionPeriodEnd(sub: Stripe.Subscription): number | null {
  const legacyEnd = (sub as LegacySubscriptionWithPeriodEnd).current_period_end;
  if (typeof legacyEnd === "number") return legacyEnd;
  const itemEnd = sub.items?.data?.[0]?.current_period_end;
  return typeof itemEnd === "number" ? itemEnd : null;
}

function extractStripeErrorStatus(err: unknown): number | undefined {
  if (typeof err === "object" && err !== null && "response" in err) {
    const resp = (err as { response?: { status?: unknown } }).response;
    if (typeof resp?.status === "number") return resp.status;
  }
  if (typeof err === "object" && err !== null && "statusCode" in err) {
    const code = (err as { statusCode?: unknown }).statusCode;
    if (typeof code === "number") return code;
  }
  return undefined;
}

class BundleError extends Error {
  readonly code: string;

  constructor(msg: string, code: string) {
    super(msg);
    this.name = "BundleError";
    this.code = code;
  }
}

function subscriptionSubsidiaryWhere(
  userId: string,
  stripeSubscriptionId: string,
  stripeCustomerId?: string | null,
) {
  const subsidiaryIds = [`${stripeSubscriptionId}:auto_renew`, `${stripeSubscriptionId}:upgraded_pack`];
  return stripeCustomerId
    ? {
        OR: [
          { userId, stripeSubscriptionId: { in: subsidiaryIds } },
          {
            userId,
            type: { in: ["auto_renew", "upgraded_pack"] },
            stripeSubscriptionId: null,
            stripeCustomerId,
          },
        ],
      }
    : { userId, stripeSubscriptionId: { in: subsidiaryIds } };
}

export class BundleManager {
  private readonly db: PrismaClient;
  private readonly boostManager: BoostManager;
  private stripePrices: Partial<Record<BundleType, string>>;
  private stripeProducts: Partial<Record<BundleType, string>>;
  private productsInitialized: boolean;

  constructor(db: PrismaClient) {
    this.db = db;
    this.boostManager = new BoostManager(db, { startChecker: false });
    this.stripePrices = {};
    this.stripeProducts = {};
    this.productsInitialized = false;
    this.initializeExpiryChecker();
  }

  async ensureStripeProducts(): Promise<void> {
    if (this.productsInitialized) return;
    try {
      const cfg = getBundleConfig();
      const pm: Partial<Record<BundleType, string>> = {};
      const products: Partial<Record<BundleType, string>> = {};
      const existing = await getStripe().products.list({ active: true, limit: 100 });
      const bundleProducts = getBundleProducts();

      for (const key of Object.keys(bundleProducts) as BundleType[]) {
        const info = bundleProducts[key];
        const match = existing.data.find((p) => p.name === info.name);
        const targetEur =
          key === "auto_renew"
            ? cfg.autoRenewPrice
            : key === "upgraded_pack"
              ? cfg.upgradedPackPrice
              : cfg.godPackPrice;
        const targetAmount = Math.round(targetEur * 100);
        let pid: string | undefined;
        let prodId: string;

        if (match) {
          prodId = match.id;
          const pr = await getStripe().prices.list({ product: match.id, active: true, limit: 20 });
          const matchingPrice = pr.data.find(
            (p) =>
              p.currency === "eur" &&
              p.unit_amount === targetAmount &&
              p.recurring?.interval === "month",
          );
          if (matchingPrice) {
            pid = matchingPrice.id;
          }
        } else {
          const prod = await getStripe().products.create({
            name: info.name,
            description: info.description,
          });
          prodId = prod.id;
        }
        if (!pid) {
          const pr = await getStripe().prices.create({
            product: prodId,
            unit_amount: targetAmount,
            currency: "eur",
            recurring: { interval: "month" },
          });
          pid = pr.id;
        }
        pm[key] = pid;
        products[key] = prodId;
      }
      this.stripePrices = pm;
      this.stripeProducts = products;
      this.productsInitialized = true;
      console.log("[BUNDLES] Stripe products ready (EUR)");
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : String(e);
      console.error("[BUNDLES] Stripe setup error:", message);
    }
  }

  /** Stripe product id per subscription type, used to restrict discount coupons. */
  async getStripeProductIds(): Promise<Partial<Record<BundleType, string>>> {
    await this.ensureStripeProducts();
    return this.stripeProducts;
  }

  getPrices(): Record<BundleType, number> {
    const c = getBundleConfig();
    return {
      auto_renew: c.autoRenewPrice,
      upgraded_pack: c.upgradedPackPrice,
      god_pack: c.godPackPrice,
    };
  }

  async hasActivePack(uid: string, type: string): Promise<boolean> {
    return Boolean(
      await this.db.userPack.findFirst({
        where: { userId: uid, type, status: "active", expiresAt: { gt: new Date() } },
      }),
    );
  }

  async hasActivePaidPack(uid: string, type: string): Promise<boolean> {
    return Boolean(
      await this.db.userPack.findFirst({
        where: {
          userId: uid,
          type,
          status: "active",
          expiresAt: { gt: new Date() },
          stripeSubscriptionId: { not: null },
        },
      }),
    );
  }

  async hasAutoRenew(uid: string): Promise<boolean> {
    return (await this.hasActivePack(uid, "auto_renew")) || (await this.hasActivePack(uid, "god_pack"));
  }

  async hasUpgradedPack(uid: string): Promise<boolean> {
    return (
      (await this.hasActivePack(uid, "upgraded_pack")) || (await this.hasActivePack(uid, "god_pack"))
    );
  }

  async getUserPacks(uid: string): Promise<UserPack[]> {
    return this.db.userPack.findMany({
      where: { userId: uid, status: "active", expiresAt: { gt: new Date() } },
      orderBy: { createdAt: "desc" },
    });
  }

  async getUserPackHistory(uid: string): Promise<UserPack[]> {
    return this.db.userPack.findMany({
      where: { userId: uid },
      orderBy: { createdAt: "desc" },
    });
  }

  async activatePack(
    uid: string,
    type: string,
    subId: string | null = null,
    custId: string | null = null,
    opts: ActivatePackOptions = {},
  ): Promise<{ type: string; expiresAt: string }> {
    const subscriptionId = typeof subId === "string" && subId.trim() ? subId.trim() : null;
    const customerId = typeof custId === "string" && custId.trim() ? custId.trim() : null;
    const cfg = getBundleConfig();
    const prices = this.getPrices();
    const listPrice = prices[type as BundleType] || 0;
    const price = typeof opts.amountPaidEur === "number" ? opts.amountPaidEur : listPrice;
    const exp = new Date(Date.now() + cfg.subscriptionDays * DAY_MS);
    const discount =
      opts.discountId && !opts.walletCredit
        ? await this.db.discount.findUnique({ where: { id: opts.discountId } })
        : null;
    const pricing = discount ? applyDiscount(discount, listPrice) : null;

    if (subscriptionId) {
      const existingPack = await this.db.userPack.findFirst({
        where: { stripeSubscriptionId: subscriptionId, userId: uid },
      });
      if (existingPack) {
        return { type: existingPack.type, expiresAt: existingPack.expiresAt.toISOString() };
      }
    }

    await this.db.$transaction(async (tx) => {
      if (type === "god_pack") {
        // Only the main god_pack record gets stripeSubscriptionId (unique constraint).
        // Subsidiary entries use null so they don't conflict.
        await tx.userPack.createMany({
          data: [
            {
              userId: uid,
              type: "god_pack",
              status: "active",
              expiresAt: exp,
              stripeSubscriptionId: subscriptionId,
              stripeCustomerId: customerId,
            },
            {
              userId: uid,
              type: "auto_renew",
              status: "active",
              expiresAt: exp,
              stripeSubscriptionId: subscriptionId ? `${subscriptionId}:auto_renew` : null,
              stripeCustomerId: customerId,
            },
            {
              userId: uid,
              type: "upgraded_pack",
              status: "active",
              expiresAt: exp,
              stripeSubscriptionId: subscriptionId ? `${subscriptionId}:upgraded_pack` : null,
              stripeCustomerId: customerId,
            },
          ],
        });
      } else {
        await tx.userPack.create({
          data: {
            userId: uid,
            type,
            status: "active",
            expiresAt: exp,
            stripeSubscriptionId: subscriptionId,
            stripeCustomerId: customerId,
          },
        });
      }

      if (discount && pricing && !opts.discountReserved) {
        await recordRedemption(tx as unknown as DiscountTx, {
          discount,
          userId: uid,
          target: type,
          pricing,
        });
      }

      // Wallet-credit purchases were already invoiced when the checkout was created.
      if (opts.walletCredit) return;

      await tx.transaction.create({
        data: {
          userId: uid,
          type: "purchase",
          amount: Math.round(price * 100),
          description: `Bundle: ${type.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())}`,
          details: JSON.stringify({
            bundle_type: type,
            bundle: type,
            price_eur: price,
            currency: "EUR",
            payment_method: subscriptionId ? "Stripe Subscription" : "Wallet Credit",
            item_type: "subscription",
            quantity: 1,
            unit_price: price,
            subscription_days: cfg.subscriptionDays,
            discount: discount
              ? {
                  id: discount.id,
                  name: discount.name,
                  code: discount.code || null,
                  original_price_eur: listPrice,
                  saved_eur: Math.max(0, Math.round((listPrice - price) * 100) / 100),
                }
              : undefined,
          }),
        },
      });
    });

    if (type === "god_pack") {
      try {
        await this.assignDiscordRole(uid);
      } catch {}
    }
    log("payment_success", `User ${uid} activated ${type} via Stripe (€${price})`);
    return { type, expiresAt: exp.toISOString() };
  }

  async createCheckoutSession(
    uid: string,
    type: BundleType,
    email: string | undefined,
    discountCode: string | null = null,
  ): Promise<{ url: string | null; sessionId: string }> {
    const prices = this.getPrices();
    const listPrice = prices[type];
    if (!listPrice) throw new BundleError("Invalid type", "INVALID_TYPE");
    if (type === "auto_renew" && (await this.hasAutoRenew(uid))) {
      throw new BundleError("Already active", "ALREADY_ACTIVE");
    }
    if (type === "upgraded_pack" && (await this.hasUpgradedPack(uid))) {
      throw new BundleError("Already active", "ALREADY_ACTIVE");
    }
    if (type === "god_pack") {
      if (await this.hasActivePaidPack(uid, "god_pack")) {
        throw new BundleError("God Pack already active", "ALREADY_ACTIVE");
      }
      if (await this.hasActivePaidPack(uid, "auto_renew")) {
        throw new BundleError("Cannot buy God Pack while Auto Renew is active", "CONFLICT");
      }
      if (await this.hasActivePaidPack(uid, "upgraded_pack")) {
        throw new BundleError("Cannot buy God Pack while Upgraded Pack is active", "CONFLICT");
      }
    }

    await this.ensureStripeProducts();
    const priceId = this.stripePrices[type];
    if (!priceId) throw new BundleError("Stripe config error", "STRIPE_CONFIG_ERROR");

    const discount = await resolveDiscount(this.db as unknown as DiscountDb, {
      userId: uid,
      target: type,
      code: discountCode,
      priceEur: listPrice,
    });
    const pricing = discount ? applyDiscount(discount, listPrice) : null;
    const price = pricing ? pricing.finalPrice : listPrice;
    const discountDetails =
      discount && pricing
        ? {
            id: discount.id,
            name: discount.name,
            code: discount.code || null,
            original_price_eur: pricing.originalPrice,
            saved_eur: pricing.savedAmount,
          }
        : undefined;

    const user = await this.db.user.findUnique({ where: { id: uid }, select: { creditUsd: true } });
    const hasCredit = (user?.creditUsd || 0) >= price;

    const metadata: Record<string, string> = {
      userId: uid,
      bundleType: type,
      usedWalletCredit: hasCredit ? "true" : "false",
      currency: "EUR",
    };
    if (discount) metadata.discountId = discount.id;

    const domain = getTypedSettings().website?.domain || "";
    const params: Stripe.Checkout.SessionCreateParams = {
      mode: "subscription",
      customer_email: email,
      line_items: [{ price: priceId, quantity: 1 }],
      metadata,
      success_url: `${domain}/billing/subscription-success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${domain}/coins/store`,
    };

    if (hasCredit) {
      params.subscription_data = {
        trial_period_days: SUBSCRIPTION_DAYS,
        metadata: { userId: uid, bundleType: type, walletCreditUsed: "true", currency: "EUR" },
      };
      await this.db.$transaction(async (tx) => {
        const debited = await tx.user.updateMany({
          where: { id: uid, creditUsd: { gte: price } },
          data: { creditUsd: { decrement: price } },
        });
        if (debited.count === 0) {
          throw new BundleError("Insufficient credit balance", "INSUFFICIENT_CREDIT");
        }
        if (discount && pricing) {
          const redemption = await claimRedemption(tx as unknown as DiscountTx, {
            discount,
            userId: uid,
            target: type,
            pricing,
          });
          if (
            typeof redemption === "object" &&
            redemption !== null &&
            "id" in redemption &&
            typeof (redemption as { id?: unknown }).id === "string"
          ) {
            metadata.redemptionId = (redemption as { id: string }).id;
          }
        }
        const walletTx = await tx.transaction.create({
          data: {
            userId: uid,
            type: "purchase",
            amount: Math.round(price * 100),
            description: `Bundle: ${type.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())}`,
            details: JSON.stringify({
              bundle_type: type,
              bundle: type,
              price_eur: price,
              currency: "EUR",
              payment_method: "Wallet Credit (Stripe Trial)",
              item_type: "subscription",
              quantity: 1,
              unit_price: price,
              subscription_days: SUBSCRIPTION_DAYS,
              discount: discountDetails,
            }),
          },
        });
        metadata.walletTxId = walletTx.id;
        metadata.walletDebitEur = String(price);
        if (discount) metadata.discountReserved = "true";
      });
    } else {
      params.subscription_data = {
        metadata: { userId: uid, bundleType: type, walletCreditUsed: "false", currency: "EUR" },
      };
      if (discount && pricing && pricing.savedCents > 0) {
        const coupon = await getStripeCouponId(
          getStripe(),
          this.db as unknown as DiscountDb,
          discount,
          this.stripeProducts,
        );
        // Reserve the redemption now so the usage cap and one-use-per-customer hold;
        // it is released if the session expires unpaid.
        const redemption = await this.db.$transaction((tx) =>
          claimRedemption(tx as unknown as DiscountTx, {
            discount,
            userId: uid,
            target: type,
            pricing,
          }),
        );
        if (
          typeof redemption === "object" &&
          redemption !== null &&
          "id" in redemption &&
          typeof (redemption as { id?: unknown }).id === "string"
        ) {
          metadata.redemptionId = (redemption as { id: string }).id;
        }
        metadata.discountReserved = "true";
        params.discounts = [{ coupon }];
      }
    }

    if (metadata.walletTxId || metadata.discountReserved) {
      // Allow latency buffer above Stripe's strict 30-minute expires_at minimum.
      params.expires_at = Math.floor(Date.now() / 1000) + 31 * 60;
      if (metadata.discountReserved) notifyRedemption(discount);
    }

    let session: Stripe.Checkout.Session;
    try {
      session = await getStripe().checkout.sessions.create(params);
    } catch (e: unknown) {
      await this.releaseCheckoutReservation(metadata);
      throw e;
    }
    return { url: session.url, sessionId: session.id };
  }

  /** Returns the wallet credit and promo reservation of a checkout that was never completed. Idempotent. */
  async releaseCheckoutReservation(meta: CheckoutReservationMetadata = {}): Promise<void> {
    const uid = meta.userId;
    if (!uid || (!meta.walletTxId && meta.discountReserved !== "true")) return;
    let released = false;
    await this.db.$transaction(async (tx) => {
      if (meta.walletTxId) {
        const removed = await tx.transaction.deleteMany({
          where: { id: meta.walletTxId, userId: uid },
        });
        if (removed.count > 0) {
          await tx.user.update({
            where: { id: uid },
            data: { creditUsd: { increment: Number(meta.walletDebitEur) || 0 } },
          });
        }
      }
      if (meta.discountReserved === "true" && meta.discountId) {
        const whereClause = meta.redemptionId
          ? { id: meta.redemptionId, discountId: meta.discountId, userId: uid }
          : { discountId: meta.discountId, userId: uid };
        const removed = await tx.discountRedemption.deleteMany({ where: whereClause });
        if (removed.count > 0) {
          await tx.discount.updateMany({
            where: { id: meta.discountId, usedCount: { gt: 0 } },
            data: { usedCount: { decrement: 1 } },
          });
          released = true;
        }
      }
    });
    if (released && meta.discountId) {
      const discount = await this.db.discount.findUnique({ where: { id: meta.discountId } });
      notifyRedemption(discount);
    }
  }

  /** Finds our discount behind a promo code the customer typed on the Stripe Checkout page. */
  async findStripeCheckoutDiscountId(session: Stripe.Checkout.Session): Promise<string | null> {
    for (const entry of session.total_details?.breakdown?.discounts || []) {
      const d = entry.discount as LegacyStripeDiscount | undefined;
      if (!d) continue;
      const promoId =
        typeof d.promotion_code === "string" ? d.promotion_code : d.promotion_code?.id;
      if (promoId) {
        const match = await this.db.discount.findFirst({
          where: { stripePromotionCodeId: promoId },
          select: { id: true },
        });
        if (match) return match.id;
      }
      const coupon = d.coupon || d.source?.coupon;
      const metaId = typeof coupon === "object" && coupon !== null ? coupon.metadata?.discountId : null;
      if (metaId) return metaId;
      const couponId = typeof coupon === "string" ? coupon : coupon?.id;
      if (couponId) {
        const match = await this.db.discount.findFirst({
          where: { stripeCouponId: couponId },
          select: { id: true },
        });
        if (match) return match.id;
      }
    }
    return null;
  }

  async verifyCheckoutSession(
    sessionId: string,
    expectedUserId: string | null = null,
  ): Promise<{ type: string; expiresAt: string }> {
    const session = await getStripe().checkout.sessions.retrieve(sessionId, {
      expand: ["subscription", "total_details.breakdown"],
    });
    if (session.mode !== "subscription") throw new BundleError("Not a subscription", "INVALID_SESSION");
    if (expectedUserId && session.metadata?.userId !== expectedUserId) {
      throw new BundleError("Session does not belong to current user", "FORBIDDEN");
    }
    if (session.payment_status !== "paid" && session.payment_status !== "no_payment_required") {
      throw new BundleError("Payment not completed", "PAYMENT_NOT_COMPLETE");
    }
    const userId = session.metadata?.userId;
    const bundleType = session.metadata?.bundleType;
    if (!userId || !bundleType) {
      throw new BundleError("Missing checkout metadata", "INVALID_SESSION");
    }
    const discountId =
      session.metadata?.discountId || (await this.findStripeCheckoutDiscountId(session));
    const subId =
      typeof session.subscription === "string"
        ? session.subscription
        : session.subscription?.id || null;
    const custId =
      typeof session.customer === "string"
        ? session.customer
        : session.customer?.id || null;

    const result = await this.activatePack(userId, bundleType, subId, custId, {
      amountPaidEur: typeof session.amount_total === "number" ? session.amount_total / 100 : undefined,
      walletCredit: session.metadata?.usedWalletCredit === "true",
      discountId,
      discountReserved: session.metadata?.discountReserved === "true",
    });
    if (discountId) {
      // Deactivate the Stripe promo code once the usage limit is reached.
      try {
        const discount = await this.db.discount.findUnique({ where: { id: discountId } });
        if (discount?.stripePromotionCodeId) {
          await syncStripePromotionCode(
            getStripe(),
            this.db as unknown as DiscountDb,
            discount,
            this.stripeProducts,
          );
        }
      } catch (e: unknown) {
        const message = e instanceof Error ? e.message : String(e);
        console.error("[BUNDLES] Promo code sync error:", message);
      }
    }
    return result;
  }

  async handleWebhookEvent(event: Stripe.Event): Promise<void> {
    switch (event.type) {
      case "invoice.payment_succeeded": {
        const invoice = event.data.object as Stripe.Invoice;
        const subId = getInvoiceSubscriptionId(invoice);
        if (!subId) break;

        const pack = await this.db.userPack.findFirst({
          where: { stripeSubscriptionId: subId },
        });
        if (!pack) {
          // First invoices normally arrive before the checkout event creates the pack.
          if (invoice.billing_reason !== "subscription_create" && invoice.amount_paid > 0) {
            console.warn(
              `[BUNDLES] Invoice ${invoice.id} was paid for unknown subscription ${subId}: no account owns it. Cancel and refund it in Stripe.`,
            );
          }
          break;
        }

        const c = getBundleConfig();
        const prices = this.getPrices();
        const price = prices[pack.type as BundleType] || 0;

        const linePeriodEnd = invoice.lines?.data?.[0]?.period?.end;
        const periodEnd = linePeriodEnd
          ? new Date(linePeriodEnd * 1000)
          : new Date(Date.now() + c.subscriptionDays * DAY_MS);

        await this.db.userPack.updateMany({
          where: { stripeSubscriptionId: subId },
          data: { status: "active", expiresAt: periodEnd },
        });

        if (pack.type === "god_pack") {
          await this.db.userPack.updateMany({
            where: subscriptionSubsidiaryWhere(pack.userId, subId, pack.stripeCustomerId),
            data: { status: "active", expiresAt: periodEnd },
          });
          try {
            await this.assignDiscordRole(pack.userId);
          } catch {}
        }

        const paidCents = invoice.amount_paid ?? Math.round(price * 100);
        const chargedAmount = paidCents / 100;
        const currency = (invoice.currency || "eur").toUpperCase();
        const renewalTxId = "renewal_" + invoice.id;
        const existingTx = await this.db.transaction.findUnique({
          where: { externalId: renewalTxId },
        });
        if (!existingTx && invoice.billing_reason !== "subscription_create") {
          await this.db.transaction.create({
            data: {
              userId: pack.userId,
              type: "purchase",
              amount: paidCents,
              description:
                "Renewal: " + pack.type.replace(/_/g, " ").replace(/\b\w/g, (l) => l.toUpperCase()),
              details: JSON.stringify({
                bundle_type: pack.type,
                bundle: pack.type,
                price_eur: currency === "EUR" ? chargedAmount : undefined,
                price_usd: currency === "USD" ? chargedAmount : undefined,
                amount: chargedAmount,
                currency,
                payment_method: "Stripe Subscription",
                item_type: "subscription_renewal",
                quantity: 1,
                unit_price: chargedAmount,
                stripe_invoice_id: invoice.id,
                renewal: true,
              }),
              externalId: renewalTxId,
            },
          });
        }

        console.log(
          "[BUNDLES] Renewal payment succeeded: invoice " +
            invoice.id +
            " for user " +
            pack.userId +
            ": " +
            chargedAmount +
            " " +
            currency +
            " - extended to " +
            periodEnd.toISOString(),
        );
        break;
      }
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded": {
        const s = event.data.object as Stripe.Checkout.Session;
        if (
          s.mode === "payment" &&
          s.metadata?.type === "credit_purchase" &&
          s.payment_status === "paid"
        ) {
          await fulfillCreditPurchase(this.db, s);
        }
        if (
          s.mode === "subscription" &&
          s.metadata?.bundleType &&
          ["paid", "no_payment_required"].includes(s.payment_status)
        ) {
          await this.verifyCheckoutSession(s.id, s.metadata?.userId || null);
        }
        break;
      }
      case "checkout.session.expired": {
        const s = event.data.object as Stripe.Checkout.Session;
        if (s.mode === "subscription" && s.metadata?.bundleType) {
          await this.releaseCheckoutReservation(s.metadata);
        }
        break;
      }
      case "invoice.payment_failed": {
        const invoice = event.data.object as Stripe.Invoice;
        const subId = getInvoiceSubscriptionId(invoice);
        if (!subId) break;

        const pack = await this.db.userPack.findFirst({
          where: { stripeSubscriptionId: subId },
        });
        if (pack) {
          console.warn(
            "[BUNDLES] Renewal invoice " +
              invoice.id +
              " payment failed for user " +
              pack.userId +
              "; waiting for Stripe retries",
          );
        }
        break;
      }
      case "customer.subscription.deleted": {
        const s = event.data.object as Stripe.Subscription;
        const pack = await this.db.userPack.findFirst({
          where: { stripeSubscriptionId: s.id },
        });
        if (pack) {
          await this.cancelSubscriptionPacks(
            s.id,
            pack.userId,
            pack.type === "god_pack",
            pack.type === "upgraded_pack" || pack.type === "god_pack",
          );
          console.log(
            `[BUNDLES] Subscription ${s.id} deleted: cancelled all perks for user ${pack.userId}`,
          );
        }
        break;
      }
      case "customer.subscription.updated": {
        const s = event.data.object as Stripe.Subscription;
        const pack = await this.db.userPack.findFirst({
          where: { stripeSubscriptionId: s.id },
        });
        if (!pack) break;

        const periodEndSec = getSubscriptionPeriodEnd(s);
        if (["canceled", "incomplete_expired", "unpaid"].includes(s.status)) {
          await this.cancelSubscriptionPacks(
            s.id,
            pack.userId,
            pack.type === "god_pack",
            pack.type === "upgraded_pack" || pack.type === "god_pack",
          );
          console.log(
            `[BUNDLES] Subscription ${s.id} updated to ${s.status}: cancelled perks for user ${pack.userId}`,
          );
        } else if (["active", "trialing"].includes(s.status) && periodEndSec) {
          const periodEnd = new Date(periodEndSec * 1000);
          if (periodEnd > new Date()) {
            await this.db.userPack.updateMany({
              where: { stripeSubscriptionId: s.id },
              data: { status: "active", expiresAt: periodEnd },
            });
            if (pack.type === "god_pack") {
              await this.db.userPack.updateMany({
                where: subscriptionSubsidiaryWhere(pack.userId, s.id, pack.stripeCustomerId),
                data: { status: "active", expiresAt: periodEnd },
              });
              try {
                await this.assignDiscordRole(pack.userId);
              } catch {}
            }
          }
        }
        break;
      }
    }
  }

  async assignDiscordRole(uid: string): Promise<void> {
    const c = getBundleConfig();
    if (c.godPackRoleId === "000000000000000000") return;
    const u = await this.db.user.findUnique({ where: { id: uid }, select: { discordId: true } });
    if (!u?.discordId) return;
    const bt = getTypedSettings().api?.client?.discord?.bot_token;
    const sid = getTypedSettings().api?.client?.discord?.server_id;
    if (!bt || !sid) return;
    try {
      await axios.put(
        `https://discord.com/api/guilds/${sid}/members/${u.discordId}/roles/${c.godPackRoleId}`,
        {},
        { headers: { Authorization: `Bot ${bt}`, "Content-Type": "application/json" } },
      );
    } catch (e: unknown) {
      const detail = axios.isAxiosError(e)
        ? e.response?.data || e.message
        : e instanceof Error
          ? e.message
          : String(e);
      console.error("[BUNDLES] Failed assign role:", detail);
    }
  }

  async removeDiscordRole(uid: string): Promise<void> {
    const c = getBundleConfig();
    if (c.godPackRoleId === "000000000000000000") return;
    const u = await this.db.user.findUnique({ where: { id: uid }, select: { discordId: true } });
    if (!u?.discordId) return;
    const bt = getTypedSettings().api?.client?.discord?.bot_token;
    const sid = getTypedSettings().api?.client?.discord?.server_id;
    if (!bt || !sid) return;
    try {
      await axios.delete(
        `https://discord.com/api/guilds/${sid}/members/${u.discordId}/roles/${c.godPackRoleId}`,
        { headers: { Authorization: `Bot ${bt}`, "Content-Type": "application/json" } },
      );
    } catch (e: unknown) {
      if (axios.isAxiosError(e) && e.response?.status === 404) return;
      const detail = axios.isAxiosError(e)
        ? e.response?.data || e.message
        : e instanceof Error
          ? e.message
          : String(e);
      console.error("[BUNDLES] Failed remove role:", detail);
    }
  }

  /**
   * Cancel all packs for a user linked to a Stripe subscription.
   * For god_pack, also cleans up subsidiary auto_renew/upgraded_pack entries.
   */
  async cancelSubscriptionPacks(
    stripeSubscriptionId: string,
    userId: string,
    isGodPack: boolean,
    hadResourceBoost = false,
  ): Promise<void> {
    const mainPack = await this.db.userPack.findFirst({
      where: { stripeSubscriptionId },
      select: { stripeCustomerId: true },
    });

    const cancelActivePacks = async (where: Prisma.UserPackWhereInput): Promise<void> => {
      await this.db.userPack.updateMany({
        where: { ...where, status: "active", type: { in: RESOURCE_PACK_TYPES } },
        data: { status: "cancelling" },
      });
      await this.db.userPack.updateMany({
        where: { ...where, status: "active" },
        data: { status: "cancelled" },
      });
    };

    await cancelActivePacks({ stripeSubscriptionId });

    if (isGodPack) {
      await cancelActivePacks(
        subscriptionSubsidiaryWhere(userId, stripeSubscriptionId, mainPack?.stripeCustomerId),
      );
      const remainingGod = await this.db.userPack.findFirst({
        where: { userId, type: "god_pack", status: "active", expiresAt: { gt: new Date() } },
      });
      if (!remainingGod) {
        try {
          await this.removeDiscordRole(userId);
        } catch {}
      }
    }

    if (hadResourceBoost || isGodPack) await this.finishPendingDowngrades(userId);
  }

  /**
   * Caps the servers of users whose resource pack ended, then gives those packs their
   * final status. On failure they stay pending, and the expiry checker calls this again.
   */
  private async finishPendingDowngrades(onlyUserId?: string): Promise<void> {
    const pending = await this.db.userPack.findMany({
      where: { userId: onlyUserId, status: { in: [...PENDING_DOWNGRADE_STATUSES.keys()] } },
    });
    for (const userId of new Set(pending.map((pack) => pack.userId))) {
      try {
        // An active pack keeps its limits, even past its expiry (Stripe grace period);
        // the servers are capped when that pack ends.
        const remaining = await this.db.userPack.findFirst({
          where: { userId, type: { in: RESOURCE_PACK_TYPES }, status: "active" },
        });
        if (!remaining) await this.downgradeUserServerResources(userId);

        const ids = pending.filter((pack) => pack.userId === userId).map((pack) => pack.id);
        for (const [status, finalStatus] of PENDING_DOWNGRADE_STATUSES) {
          await this.db.userPack.updateMany({
            where: { id: { in: ids }, status },
            data: { status: finalStatus },
          });
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[BUNDLES] Downgrade for user ${userId} will be retried:`, message);
      }
    }
  }

  /**
   * When Upgraded Pack / God Pack expires, cap server resources
   * back to the egg's configured maximum limits. Takes the user's resource
   * lock, which is not re-entrant: never call this while holding it.
   * Throws if any server could not be capped; calling it again is safe.
   */
  async downgradeUserServerResources(userId: string): Promise<void> {
    return withResourceLock(`user:${userId}`, () => this.downgradeUserServerResourcesUnlocked(userId));
  }

  private async downgradeUserServerResourcesUnlocked(userId: string): Promise<void> {
    const user = await this.db.user.findUnique({
      where: { id: userId },
      select: { skyportId: true, packageName: true },
    });
    if (!user?.skyportId) return;

    const servers = await skyport.application.servers.listByUser(user.skyportId);
    const failed: number[] = [];

    for (const server of servers) {
      const attr = server.attributes;

      const eggConfig = await this.db.eggConfig.findFirst({
        where: { skyportCargoId: attr.cargo_id },
      });

      let maxRam: number | undefined;
      let maxDisk: number | undefined;

      if (eggConfig?.maximum) {
        try {
          const max = (
            typeof eggConfig.maximum === "string"
              ? JSON.parse(eggConfig.maximum)
              : eggConfig.maximum
          ) as { ram?: number; disk?: number };
          maxRam = max.ram;
          maxDisk = max.disk;
        } catch {}
      }

      if (!maxRam && !maxDisk) {
        const packages = getTypedSettings().api?.client?.packages;
        const pkg = packages?.list?.[user.packageName || packages?.default || ""];
        if (pkg) {
          maxRam = pkg.ram || 0;
          maxDisk = pkg.disk || 0;
        }
      }

      if (!maxRam && !maxDisk) continue;

      // A boost restores its saved base limits when it ends, so cap those instead of the panel limits.
      try {
        const capped = await this.boostManager.capBaseLimits(String(attr.id), { ram: maxRam, disk: maxDisk });
        if (capped === false) failed.push(attr.id);
        if (capped !== null) continue;
      } catch (err: unknown) {
        failed.push(attr.id);
        console.error(`[BUNDLES] Failed to cap boosted server #${attr.id}:`, err);
        continue;
      }

      const newRam = maxRam && attr.memory_mib > maxRam ? maxRam : attr.memory_mib;
      const newDisk = maxDisk && attr.disk_mib > maxDisk ? maxDisk : attr.disk_mib;

      if (newRam === attr.memory_mib && newDisk === attr.disk_mib) continue;

      try {
        await skyport.application.servers.updateResources(attr.id, {
          memory_mib: newRam,
          disk_mib: newDisk,
          cpu_limit: attr.cpu_limit,
        });
        console.log(
          `[BUNDLES] Capped server #${attr.id}: RAM ${attr.memory_mib}->${newRam}, Disk ${attr.disk_mib}->${newDisk}`,
        );
      } catch (err: unknown) {
        failed.push(attr.id);
        console.error(
          `[BUNDLES] Failed to cap server #${attr.id}:`,
          extractSkyportError(err).message,
        );
      }
    }

    if (failed.length) throw new Error(`Could not cap servers: ${failed.join(", ")}`);
  }

  async checkExpiredPacks(): Promise<void> {
    try {
      const expired = await this.db.userPack.findMany({
        where: { status: "active", expiresAt: { lte: new Date() } },
      });
      for (const p of expired) {
        const freshPack = await this.db.userPack.findUnique({ where: { id: p.id } });
        if (!freshPack || freshPack.status !== "active" || freshPack.expiresAt > new Date()) {
          continue;
        }

        // If subsidiary entry of an active God Pack subscription, sync expiry instead of expiring
        const isSubsidiary =
          (typeof freshPack.stripeSubscriptionId === "string" &&
            (freshPack.stripeSubscriptionId.endsWith(":auto_renew") ||
              freshPack.stripeSubscriptionId.endsWith(":upgraded_pack"))) ||
          (!freshPack.stripeSubscriptionId && Boolean(freshPack.stripeCustomerId));
        if (isSubsidiary && ["auto_renew", "upgraded_pack"].includes(freshPack.type)) {
          const parentSubId = freshPack.stripeSubscriptionId?.replace(/:(auto_renew|upgraded_pack)$/, "");
          const userGodPack = await this.db.userPack.findFirst({
            where: parentSubId
              ? { userId: freshPack.userId, type: "god_pack", status: "active", stripeSubscriptionId: parentSubId }
              : { userId: freshPack.userId, type: "god_pack", status: "active" },
          });
          if (userGodPack && userGodPack.expiresAt > new Date()) {
            await this.db.userPack.update({
              where: { id: freshPack.id },
              data: { expiresAt: userGodPack.expiresAt },
            });
            continue;
          }
        }

        const subId =
          typeof freshPack.stripeSubscriptionId === "string"
            ? freshPack.stripeSubscriptionId.trim()
            : "";
        if (subId) {
          try {
            const sub = await getStripe().subscriptions.retrieve(subId);
            const periodEndSec = getSubscriptionPeriodEnd(sub);
            if (["active", "trialing"].includes(sub.status) && periodEndSec) {
              const newExp = new Date(periodEndSec * 1000);
              if (newExp > new Date()) {
                await this.db.userPack.update({
                  where: { id: freshPack.id },
                  data: { expiresAt: newExp },
                });
                if (freshPack.type === "god_pack") {
                  await this.db.userPack.updateMany({
                    where: subscriptionSubsidiaryWhere(
                      freshPack.userId,
                      subId,
                      freshPack.stripeCustomerId,
                    ),
                    data: { status: "active", expiresAt: newExp },
                  });
                  try {
                    await this.assignDiscordRole(freshPack.userId);
                  } catch {}
                }
                console.log(
                  "[BUNDLES] Pack " + freshPack.id + " renewed via Stripe until " + newExp.toISOString(),
                );
                continue;
              }
            } else if (sub.status === "past_due") {
              const cfg = getBundleConfig();
              const graceMs = (cfg.retryGraceDays || 3) * DAY_MS;
              const periodEndMs = periodEndSec
                ? periodEndSec * 1000
                : new Date(freshPack.expiresAt).getTime();
              const graceDeadline = new Date(periodEndMs + graceMs);
              if (graceDeadline > new Date()) {
                console.log(
                  "[BUNDLES] Pack " +
                    freshPack.id +
                    " is past_due: preserving perks within grace period until " +
                    graceDeadline.toISOString(),
                );
                continue;
              }
            }
          } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            console.error("[BUNDLES] Error checking Stripe renewal for " + subId + ":", message);
          }
        }

        const isGod = freshPack.type === "god_pack";

        if (isGod) {
          try {
            await this.removeDiscordRole(freshPack.userId);
          } catch {}
          await this.db.userPack.updateMany({
            where: {
              userId: freshPack.userId,
              status: "active",
              type: { in: ["auto_renew", "upgraded_pack"] },
              expiresAt: { lte: new Date() },
            },
            data: { status: "expired" },
          });
        }

        await this.db.userPack.update({
          where: { id: freshPack.id },
          data: { status: RESOURCE_PACK_TYPES.includes(freshPack.type) ? "expiring" : "expired" },
        });
      }
    } catch (e: unknown) {
      console.error("[BUNDLES] Expiry check error:", e);
    }
    await this.finishPendingDowngrades();
  }

  /**
   * Verify with Stripe that all active subscriptions are still valid.
   */
  async verifyStripeSubscriptions(): Promise<void> {
    try {
      const activePacks = await this.db.userPack.findMany({
        where: { status: "active", stripeSubscriptionId: { not: null } },
        select: { id: true, userId: true, type: true, stripeSubscriptionId: true, stripeCustomerId: true },
      });

      const seen = new Set<string>();
      const unique: Array<{
        id: string;
        userId: string;
        type: string;
        stripeSubscriptionId: string;
        stripeCustomerId: string | null;
      }> = [];
      for (const p of activePacks) {
        const subId =
          typeof p.stripeSubscriptionId === "string" ? p.stripeSubscriptionId.trim() : "";
        if (!subId || subId.includes(":") || seen.has(subId)) continue;
        seen.add(subId);
        unique.push({ ...p, stripeSubscriptionId: subId });
      }

      for (const pack of unique) {
        try {
          const sub = await getStripe().subscriptions.retrieve(pack.stripeSubscriptionId);
          const status = sub.status;
          const periodEndSec = getSubscriptionPeriodEnd(sub);

          if (["canceled", "incomplete_expired", "unpaid"].includes(status)) {
            await this.cancelSubscriptionPacks(
              pack.stripeSubscriptionId,
              pack.userId,
              pack.type === "god_pack",
              pack.type === "upgraded_pack" || pack.type === "god_pack",
            );
            console.log(
              `[BUNDLES] Stripe verification: sub ${pack.stripeSubscriptionId} (${status}) -> cancelled`,
            );
          } else if (status === "past_due") {
            const cfg = getBundleConfig();
            const graceMs = (cfg.retryGraceDays || 3) * DAY_MS;
            const periodEndMs = periodEndSec ? periodEndSec * 1000 : Date.now();
            if (Date.now() > periodEndMs + graceMs) {
              await this.cancelSubscriptionPacks(
                pack.stripeSubscriptionId,
                pack.userId,
                pack.type === "god_pack",
                pack.type === "upgraded_pack" || pack.type === "god_pack",
              );
              console.log(
                `[BUNDLES] Stripe verification: sub ${pack.stripeSubscriptionId} past_due and exceeded grace window -> cancelled`,
              );
            }
          } else if (["active", "trialing"].includes(status) && periodEndSec) {
            const periodEnd = new Date(periodEndSec * 1000);
            if (periodEnd > new Date()) {
              await this.db.userPack.updateMany({
                where: { stripeSubscriptionId: pack.stripeSubscriptionId },
                data: { status: "active", expiresAt: periodEnd },
              });
              if (pack.type === "god_pack") {
                await this.db.userPack.updateMany({
                  where: subscriptionSubsidiaryWhere(
                    pack.userId,
                    pack.stripeSubscriptionId,
                    pack.stripeCustomerId,
                  ),
                  data: { status: "active", expiresAt: periodEnd },
                });
                try {
                  await this.assignDiscordRole(pack.userId);
                } catch {}
              }
            }
          }
        } catch (err: unknown) {
          if (extractStripeErrorStatus(err) === 404) {
            await this.cancelSubscriptionPacks(
              pack.stripeSubscriptionId,
              pack.userId,
              pack.type === "god_pack",
              pack.type === "upgraded_pack" || pack.type === "god_pack",
            );
            console.log(
              `[BUNDLES] Stripe verification: sub ${pack.stripeSubscriptionId} not found (deleted) -> cancelled`,
            );
          } else {
            const message = err instanceof Error ? err.message : String(err);
            console.error(
              `[BUNDLES] Stripe verification error for ${pack.stripeSubscriptionId}:`,
              message,
            );
          }
        }
      }
    } catch (e: unknown) {
      console.error("[BUNDLES] Stripe verification error:", e);
    }
  }

  initializeExpiryChecker(): void {
    setInterval(() => {
      this.checkExpiredPacks().catch(() => {});
    }, 5 * 60 * 1000).unref();
    setTimeout(() => {
      this.checkExpiredPacks().catch(() => {});
    }, 15_000).unref();

    setInterval(() => {
      this.verifyStripeSubscriptions().catch(() => {});
    }, 30 * 60 * 1000).unref();
    setTimeout(() => {
      this.verifyStripeSubscriptions().catch(() => {});
    }, 60_000).unref();
  }
}

interface PackStatusView {
  id: string;
  type: string;
  status: string;
  startedAt: string;
  expiresAt: string;
  daysRemaining: number;
  hasStripeSubscription: boolean;
}

export function load(app: Application, db: PrismaClient): void {
  const mgr = new BundleManager(db);
  const authz = createAuthz(db);
  (app as BundleApplication).bundleManager = mgr;

  app.get("/api/bundles/status", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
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
      const [active, userRecord] = await Promise.all([
        mgr.getUserPacks(userId),
        db.user.findUnique({ where: { id: userId }, select: { createdAt: true } }),
      ]);
      const pk: Record<string, PackStatusView> = {};
      for (const p of active) {
        const hasSub = Boolean(p.stripeSubscriptionId);
        const existing = pk[p.type];
        if (!existing) {
          pk[p.type] = {
            id: p.id,
            type: p.type,
            status: p.status,
            startedAt: p.startedAt.toISOString(),
            expiresAt: p.expiresAt.toISOString(),
            daysRemaining: Math.max(0, Math.ceil((new Date(p.expiresAt).getTime() - Date.now()) / DAY_MS)),
            hasStripeSubscription: hasSub,
          };
        } else {
          const latestExp =
            p.expiresAt.getTime() > new Date(existing.expiresAt).getTime()
              ? p.expiresAt
              : new Date(existing.expiresAt);
          existing.expiresAt = latestExp.toISOString();
          existing.daysRemaining = Math.max(0, Math.ceil((latestExp.getTime() - Date.now()) / DAY_MS));
          existing.hasStripeSubscription = existing.hasStripeSubscription || hasSub;
        }
      }
      const cfg = getBundleConfig();
      const bannerCfg = getPromoBannersConfig(settings);
      const accountAgeDays = getAccountAgeDays(userRecord?.createdAt);
      res.json({
        prices: mgr.getPrices(),
        subscriptionDays: cfg.subscriptionDays,
        activePacks: pk,
        hasAutoRenew: Boolean(pk.auto_renew || pk.god_pack),
        hasUpgradedPack: Boolean(pk.upgraded_pack || pk.god_pack),
        hasGodPack: Boolean(pk.god_pack),
        hasPaidGodPack: Boolean(pk.god_pack?.hasStripeSubscription),
        mantleBundleCard: cfg.mantleBundleCard !== false,
        perks: getPerkFlags(),
        accountCreatedAt: userRecord?.createdAt ? userRecord.createdAt.toISOString() : null,
        accountAgeDays,
        recommendedRenewalPack: getRecommendedRenewalPack(
          userRecord?.createdAt,
          bannerCfg.veteranAccountDays,
        ),
        promoBanners: bannerCfg,
      });
    } catch {
      res.status(500).json({ error: "Internal server error" });
    }
  });

  const requireSessionAndTos = (req: Request, res: Response, next: NextFunction) => {
    const authReq = req as unknown as AuthzRequest;
    if (!authz.hasUserSession(authReq)) return res.status(401).json({ error: "Unauthorized" });
    return requireTosAcceptance(req, res, next);
  };

  app.post(
    "/api/bundles/create-checkout",
    requireSessionAndTos,
    validate(schemas.bundleCheckout),
    async (req: Request, res: Response) => {
      try {
        const authReq = req as unknown as AuthzRequest;
        const su = authz.getSessionUser(authReq);
        if (!su?.id) return res.status(401).json({ error: "Unauthorized" });
        const { type, discount_code } = req.body as { type: string; discount_code?: string };
        if (type !== "auto_renew" && type !== "upgraded_pack" && type !== "god_pack") {
          return res.status(400).json({ error: "Invalid type", code: "INVALID_TYPE" });
        }
        const r = await mgr.createCheckoutSession(
          String(su.id),
          type,
          su.email,
          discount_code || null,
        );
        res.json({ url: r.url, sessionId: r.sessionId });
      } catch (e: unknown) {
        if (e instanceof BundleError) {
          return res.status(400).json({ error: e.message, code: e.code });
        }
        if (e instanceof DiscountError) {
          return res.status(e.status).json({ error: e.message, code: e.code });
        }
        console.error("[BUNDLES] Checkout error:", e);
        res.status(500).json({ error: "Failed to create checkout" });
      }
    },
  );

  app.get(
    "/api/bundles/verify-checkout",
    validate(schemas.checkoutSessionQuery, "query"),
    async (req: Request, res: Response) => {
      try {
        const authReq = req as unknown as AuthzRequest;
        if (!authz.hasUserSession(authReq)) {
          return res.status(401).json({ error: "Unauthorized" });
        }
        const sessionId = typeof req.query.session_id === "string" ? req.query.session_id : "";
        if (!sessionId) return res.status(400).json({ error: "Missing session_id" });
        const sessionUser = authz.getSessionUser(authReq);
        if (!sessionUser?.id) return res.status(401).json({ error: "Unauthorized" });
        const r = await mgr.verifyCheckoutSession(sessionId, String(sessionUser.id));
        res.json({ success: true, type: r.type, expiresAt: r.expiresAt });
      } catch (e: unknown) {
        if (e instanceof BundleError) {
          return res.status(e.code === "FORBIDDEN" ? 403 : 400).json({ error: e.message, code: e.code });
        }
        console.error("[BUNDLES] Verify error:", e);
        res.status(500).json({ error: "Failed to verify checkout" });
      }
    },
  );

  // GET /api/bundles/portal - Stripe Customer Portal for managing subscriptions
  app.get("/api/bundles/portal", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    try {
      const authReq = req as unknown as AuthzRequest;
      if (!authz.hasUserSession(authReq)) {
        return res.status(401).json({ error: "Unauthorized" });
      }

      const sessionUser = authz.getSessionUser(authReq);
      if (!sessionUser?.id) return res.status(401).json({ error: "Unauthorized" });
      const userId = String(sessionUser.id);
      const activePack = await db.userPack.findFirst({
        where: { userId, status: "active", stripeCustomerId: { not: null } },
        orderBy: { createdAt: "desc" },
      });

      if (!activePack?.stripeCustomerId) {
        return res.status(404).json({ error: "No active subscription found", code: "NO_SUBSCRIPTION" });
      }

      const domain = getTypedSettings().website?.domain || "";
      const session = await getStripe().billingPortal.sessions.create({
        customer: activePack.stripeCustomerId,
        return_url: `${domain}/wallet`,
      });

      res.json({ url: session.url });
    } catch (error: unknown) {
      console.error("[BUNDLES] Portal error:", error);
      res.status(500).json({ error: "Failed to create portal session" });
    }
  });

  app.post(
    "/api/bundles/stripe-webhook",
    validate(schemas.emptyPayload),
    express.raw({ type: "application/json" }),
    async (req: Request, res: Response) => {
      try {
        const whSecret = getTypedSettings().api?.client?.stripe?.webhook_secret;
        if (!whSecret || typeof whSecret !== "string" || whSecret.trim() === "") {
          console.error("[BUNDLES] Stripe webhook rejected: webhook_secret is not configured");
          return res.status(400).json({ error: "Webhook secret is not configured" });
        }

        const sig = req.headers["stripe-signature"];
        if (!sig) {
          return res.status(400).json({ error: "Missing stripe-signature header" });
        }

        const rawReq = req as WebhookRequest;
        const payload = rawReq.rawBody ?? (Buffer.isBuffer(req.body) ? req.body : JSON.stringify(req.body));
        const event = getStripe().webhooks.constructEvent(payload, sig, whSecret);
        await mgr.handleWebhookEvent(event);
        res.json({ received: true });
      } catch (e: unknown) {
        const message = e instanceof Error ? e.message : String(e);
        console.error("[BUNDLES] Webhook error:", message);
        res.status(400).json({ error: message });
      }
    },
  );
}
