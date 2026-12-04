import express from "express";
import type { Application, NextFunction, Request, Response } from "express";
import Stripe from "stripe";
import loadConfig from "../handlers/config.ts";
import log from "../handlers/log.ts";
import { validate, schemas } from "../handlers/validate.ts";
import createAuthz, { type AuthzRequest } from "../handlers/authz.ts";
import { financialRateLimit } from "../handlers/rateLimit.ts";
import InvoiceGenerator from "./invoice.ts";
import {
  DiscountError,
  resolveDiscount,
  applyDiscount,
  claimRedemption,
  notifyRedemption,
  serializePublicDiscount,
  type DiscountDb,
  type DiscountRecord,
  type DiscountTx,
} from "../handlers/discounts.ts";
import { isInvoiceTransaction, toInvoice } from "../handlers/billingLedger.ts";
import type { PrismaClient, Transaction } from "../generated/sqlite-client/index.js";

const settings = loadConfig("./config.toml");

export const HeliactylModule = {
  name: "Billing",
  version: "1.1.2",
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

interface BillingSettings {
  website?: {
    domain?: string;
  };
  api?: {
    client?: {
      stripe?: {
        secret_key?: string;
      };
      coins?: {
        transfer?: {
          enabled?: boolean;
        };
      };
    };
  };
}

export interface CoinPurchaseOption {
  amount: number;
  price_eur: number;
}

interface BundleResources {
  ram: number;
  disk: number;
  cpu: number;
  servers: number;
  coins: number;
}

interface BundleDefinition {
  name: string;
  price_eur: number;
  resources: BundleResources;
}

interface TransactionDetailsInput {
  description?: string;
  name?: string;
  [key: string]: unknown;
}

interface BillingSessionUser {
  id: string;
  email?: string;
  username?: string;
}

interface BillingSession {
  userinfo?: BillingSessionUser;
  [key: string]: unknown;
}

interface BillingRequest extends Request {
  session: Request["session"] & BillingSession;
}

function getTypedSettings(): BillingSettings {
  return settings as unknown as BillingSettings;
}

// Helper to get fresh Stripe instance if key changes
let currentStripeKey = getTypedSettings().api?.client?.stripe?.secret_key;
let stripeInstance = new Stripe(currentStripeKey || "sk_test_mock_key");

function getStripe(): Stripe {
  const latestKey = getTypedSettings().api?.client?.stripe?.secret_key;
  if (latestKey !== currentStripeKey) {
    currentStripeKey = latestKey;
    stripeInstance = new Stripe(latestKey || "sk_test_mock_key");
  }
  return stripeInstance;
}

export const COIN_PURCHASE_OPTIONS: CoinPurchaseOption[] = [
  { amount: 1000, price_eur: 1.79 },
  { amount: 2500, price_eur: 3.99 },
  { amount: 5000, price_eur: 5.99 },
  { amount: 10000, price_eur: 9.99 },
  { amount: 25000, price_eur: 19.99 },
];

const BUNDLES: Record<string, BundleDefinition> = {
  starter: {
    name: "Explorer",
    price_eur: 7.99,
    resources: {
      ram: 16384, // 16 GB
      disk: 102400, // 100 GB
      cpu: 300, // 300%
      servers: 2,
      coins: 1000,
    },
  },
  network: {
    name: "Network",
    price_eur: 37.99,
    resources: {
      ram: 65536, // 64 GB
      disk: 409600, // 400 GB
      cpu: 1200, // 1200%
      servers: 8,
      coins: 3500,
    },
  },
  enterprise: {
    name: "Unlimited",
    price_eur: 99.99,
    resources: {
      ram: 163840, // 160 GB
      disk: 1024000, // 1000 GB
      cpu: 2400, // 2400%
      servers: 20,
      coins: 10000,
    },
  },
};

function getSessionUserInfo(
  req: Request,
  authz: ReturnType<typeof createAuthz>,
): { id: string; email?: string; username?: string } {
  const authReq = req as unknown as AuthzRequest;
  const sessionUser = authz.getSessionUser(authReq);
  if (sessionUser?.id) {
    return {
      id: String(sessionUser.id),
      email: sessionUser.email,
      username: sessionUser.username,
    };
  }
  const billingReq = req as BillingRequest;
  const info = billingReq.session?.userinfo;
  return {
    id: info?.id ? String(info.id) : "",
    email: info?.email,
    username: info?.username,
  };
}

class BillingManager {
  private readonly db: PrismaClient;

  constructor(db: PrismaClient) {
    this.db = db;
  }

  async isSessionProcessed(sessionId: string): Promise<Transaction | null> {
    return await this.db.transaction.findUnique({
      where: { externalId: sessionId },
    });
  }

  async getCreditBalance(userId: string): Promise<number> {
    const user = await this.db.user.findUnique({
      where: { id: userId },
      select: { creditUsd: true },
    });
    return user?.creditUsd ?? 0;
  }

  async addCreditBalance(userId: string, amount: number | string): Promise<number> {
    const numericAmount = typeof amount === "number" ? amount : Number.parseFloat(amount);
    const user = await this.db.user.update({
      where: { id: userId },
      data: { creditUsd: { increment: numericAmount } },
    });
    return user.creditUsd;
  }

  async getCoinBalance(userId: string): Promise<number> {
    const user = await this.db.user.findUnique({
      where: { id: userId },
      select: { coins: true },
    });
    return user?.coins ?? 0;
  }

  async addCoins(userId: string, amount: number | string): Promise<number> {
    const numericAmount = typeof amount === "number" ? Math.trunc(amount) : Number.parseInt(amount, 10);
    const user = await this.db.user.update({
      where: { id: userId },
      data: { coins: { increment: numericAmount } },
    });
    return user.coins;
  }

  async removeCoins(userId: string, amount: number | string): Promise<number> {
    const numericAmount = typeof amount === "number" ? Math.trunc(amount) : Number.parseInt(amount, 10);
    const user = await this.db.user.findUnique({
      where: { id: userId },
      select: { coins: true },
    });
    if (!user || user.coins < numericAmount) throw new Error("Insufficient funds");

    const updatedUser = await this.db.user.update({
      where: { id: userId },
      data: { coins: { decrement: numericAmount } },
    });
    return updatedUser.coins;
  }

  async getTransactionHistory(userId: string): Promise<Transaction[]> {
    return await this.db.transaction.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
    });
  }

  async logTransaction(
    userId: string,
    type: string,
    details: TransactionDetailsInput,
    amount: number,
    externalId: string | null = null,
  ): Promise<Transaction> {
    const amountVal =
      type === "credit_purchase" || type === "credit_spend"
        ? Math.round(amount * 100)
        : Math.round(amount);

    return await this.db.transaction.create({
      data: {
        userId,
        type,
        amount: amountVal,
        description: details.description || details.name || type,
        details: JSON.stringify(details),
        externalId,
      },
    });
  }

  async addResources(userId: string, resources: Partial<BundleResources>) {
    const user = await this.db.user.update({
      where: { id: userId },
      data: {
        extraRam: { increment: resources.ram || 0 },
        extraDisk: { increment: resources.disk || 0 },
        extraCpu: { increment: resources.cpu || 0 },
        extraServers: { increment: resources.servers || 0 },
      },
    });

    return {
      ram: user.extraRam,
      disk: user.extraDisk,
      cpu: user.extraCpu,
      servers: user.extraServers,
    };
  }

  async applyBundle(userId: string, bundleId: string): Promise<boolean> {
    const bundle = BUNDLES[bundleId];
    if (!bundle) throw new Error("Invalid bundle ID");

    await this.db.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: userId },
        data: {
          extraRam: { increment: bundle.resources.ram || 0 },
          extraDisk: { increment: bundle.resources.disk || 0 },
          extraCpu: { increment: bundle.resources.cpu || 0 },
          extraServers: { increment: bundle.resources.servers || 0 },
          coins: { increment: bundle.resources.coins || 0 },
        },
      });

      await tx.transaction.create({
        data: {
          userId,
          type: "purchase",
          amount: Math.round(bundle.price_eur * 100),
          description: `Bundle ${bundle.name}`,
          details: JSON.stringify({
            bundle: bundleId,
            name: bundle.name,
            price_eur: bundle.price_eur,
            resources: bundle.resources,
            currency: "EUR",
            payment_method: "Internal Credit",
            item_type: "bundle",
            quantity: 1,
            unit_price: bundle.price_eur,
          }),
        },
      });
    });

    return true;
  }

  async createCheckoutSession(
    userId: string,
    amount: number | string,
    userEmail: string | undefined,
    currency = "eur",
  ): Promise<Stripe.Checkout.Session> {
    const amountVal = typeof amount === "number" ? amount : Number.parseFloat(amount);
    const curr = (currency || "eur").toLowerCase();
    const isEur = curr === "eur";
    const desc = isEur
      ? "Add " + amountVal.toFixed(2) + " € credit to your account"
      : "Add $" + amountVal.toFixed(2) + " credit to your account";
    const domain = getTypedSettings().website?.domain || "";

    const session = await getStripe().checkout.sessions.create({
      customer_email: userEmail,
      payment_method_types: ["card", "link", "paypal"],
      line_items: [
        {
          price_data: {
            currency: curr,
            product_data: {
              name: "Credit Balance",
              description: desc,
            },
            unit_amount: Math.round(amountVal * 100),
          },
          quantity: 1,
        },
      ],
      mode: "payment",
      success_url: `${domain}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${domain}/billing`,
      metadata: {
        userId,
        type: "credit_purchase",
        amount_eur: isEur ? String(amountVal) : "",
        amount_usd: !isEur ? String(amountVal) : "",
        amount: String(amountVal),
        currency: curr.toUpperCase(),
      },
    });

    return session;
  }
}

export async function load(app: Application, db: PrismaClient): Promise<void> {
  const router = express.Router();
  const billingManager = new BillingManager(db);
  const authz = createAuthz(db);

  // Every billing route lives under /billing; scoping the session check keeps
  // other /api/v5 routes (public or API-key) registered after this router reachable.
  router.use("/billing", authz.requireSession);

  // Get user's balances and purchase options
  router.get("/billing/info", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    try {
      const userId = getSessionUserInfo(req, authz).id;
      const creditBalance = await billingManager.getCreditBalance(userId);
      const coinBalance = await billingManager.getCoinBalance(userId);

      // Annotate coin packages with the best automatic promotion for this user.
      const coinPackages = await Promise.all(
        COIN_PURCHASE_OPTIONS.map(async (pkg) => {
          const discount = await resolveDiscount(db as unknown as DiscountDb, {
            userId,
            target: "coins",
            priceEur: pkg.price_eur,
          });
          if (!discount) return { ...pkg, discounted_price_eur: pkg.price_eur, discount: null };
          const pricing = applyDiscount(discount, pkg.price_eur);
          return {
            ...pkg,
            discounted_price_eur: pricing.finalPrice,
            discount: serializePublicDiscount(discount),
          };
        }),
      );

      res.json({
        balances: {
          credit_eur: creditBalance,
          credit_usd: creditBalance,
          coins: coinBalance,
        },
        currency: "EUR",
        coin_packages: coinPackages,
        bundles: BUNDLES,
      });
    } catch (error: unknown) {
      console.error("Error fetching billing info:", error);
      res.status(500).json({ error: "Failed to fetch billing information" });
    }
  });

  const requireTosAcceptance = (req: Request, res: Response, next: NextFunction) => {
    const body = req.body as { tosAccepted?: unknown } | undefined;
    if (body?.tosAccepted !== true) {
      return res.status(400).json({
        error: "Terms of Service acceptance is required before making a purchase",
        code: "TOS_NOT_ACCEPTED",
      });
    }
    next();
  };

  // Create checkout session for adding credit
  router.post(
    "/billing/checkout",
    requireTosAcceptance,
    validate(schemas.billingCheckout),
    async (req: Request, res: Response) => {
      try {
        const body = req.body as { amount_eur?: number | string; amount_usd?: number | string };
        const amount = body.amount_eur !== undefined ? body.amount_eur : body.amount_usd;
        if (amount === undefined) {
          return res.status(400).json({ error: "Amount is required" });
        }
        const currency =
          body.amount_usd !== undefined && body.amount_eur === undefined ? "usd" : "eur";
        const sessionUser = getSessionUserInfo(req, authz);

        const session = await billingManager.createCheckoutSession(
          sessionUser.id,
          amount,
          sessionUser.email,
          currency,
        );

        res.json({
          sessionId: session.id,
          url: session.url,
        });
      } catch (error: unknown) {
        console.error("Error creating checkout session:", error);
        res.status(500).json({ error: "Failed to create checkout session" });
      }
    },
  );

  router.get(
    "/billing/verify-checkout",
    validate(schemas.checkoutSessionQuery, "query"),
    async (req: Request, res: Response) => {
      try {
        const sessionId = typeof req.query.session_id === "string" ? req.query.session_id : "";
        if (!sessionId) {
          return res.status(400).json({ error: "Missing session_id" });
        }

        const userId = getSessionUserInfo(req, authz).id;

        const isProcessed = await billingManager.isSessionProcessed(sessionId);
        if (isProcessed) {
          return res.status(400).json({ error: "This payment has already been processed" });
        }

        const session = await getStripe().checkout.sessions.retrieve(sessionId);

        if (session.payment_status !== "paid") {
          return res.status(400).json({ error: "Payment not completed" });
        }

        if (session.mode !== "payment" || session.metadata?.type !== "credit_purchase") {
          return res.status(400).json({ error: "Invalid checkout session type" });
        }

        if (session.metadata?.userId !== userId) {
          return res.status(403).json({ error: "Unauthorized payment session" });
        }

        const currency = (
          session.metadata.currency || (session.metadata.amount_usd ? "USD" : "EUR")
        ).toUpperCase();
        const rawAmount =
          session.metadata.amount_eur || session.metadata.amount_usd || session.metadata.amount || "";
        const amountVal = Number.parseFloat(rawAmount);
        if (!Number.isFinite(amountVal) || amountVal <= 0) {
          return res.status(400).json({ error: "Invalid checkout session amount" });
        }

        // --- Capture payment method & customer details from Stripe ---
        let paymentMethodLabel = "Card";
        let firstName = "";
        let lastName = "";

        try {
          const customerDetails = session.customer_details;
          if (customerDetails?.name) {
            const nameParts = customerDetails.name.trim().split(/\s+/);
            firstName = nameParts[0] || "";
            lastName = nameParts.slice(1).join(" ") || "";
          }

          const paymentIntentId =
            typeof session.payment_intent === "string"
              ? session.payment_intent
              : session.payment_intent?.id;
          if (paymentIntentId) {
            const paymentIntent = await getStripe().paymentIntents.retrieve(paymentIntentId, {
              expand: ["payment_method"],
            });

            const pm = paymentIntent.payment_method;
            if (pm && typeof pm === "object") {
              if (pm.type === "card") {
                const wallet = pm.card?.wallet?.type;
                if (wallet === "apple_pay") {
                  paymentMethodLabel = "Apple Pay";
                } else {
                  const brand = pm.card?.brand;
                  paymentMethodLabel = brand
                    ? `Card ${brand.charAt(0).toUpperCase() + brand.slice(1)}`
                    : "Card";
                }
              } else if (pm.type) {
                paymentMethodLabel = pm.type;
              }
            }
          }
        } catch (err: unknown) {
          console.error("Failed to retrieve payment details from Stripe:", err);
        }

        const transactionDetails = {
          checkout_session: sessionId,
          amount_eur: currency === "EUR" ? amountVal : undefined,
          amount_usd: currency === "USD" ? amountVal : undefined,
          amount: amountVal,
          currency,
          first_name: firstName,
          last_name: lastName,
          payment_method: paymentMethodLabel,
          item_type: "credit",
          quantity: 1,
          unit_price: amountVal,
        };

        await db.$transaction(async (tx) => {
          const alreadyProcessed = await tx.transaction.findUnique({
            where: { externalId: sessionId },
          });
          if (alreadyProcessed) throw new Error("ALREADY_PROCESSED");

          await tx.user.update({
            where: { id: userId },
            data: { creditUsd: { increment: amountVal } },
          });

          await tx.transaction.create({
            data: {
              userId,
              type: "purchase",
              amount: Math.round(amountVal * 100),
              description:
                currency === "USD"
                  ? "Credit Top-up ($" + amountVal.toFixed(2) + ")"
                  : "Credit Top-up (" + amountVal.toFixed(2) + " €)",
              details: JSON.stringify(transactionDetails),
              externalId: sessionId,
            },
          });
        });

        log(
          "payment_success",
          `User ${userId} added ${amountVal.toFixed(2)} ${currency} credit balance via Stripe Checkout (${paymentMethodLabel})`,
        );

        res.json({
          success: true,
          transaction: {
            id: sessionId,
            amount_eur: currency === "EUR" ? amountVal : undefined,
            amount_usd: currency === "USD" ? amountVal : undefined,
            currency,
            date: new Date().toISOString(),
            status: "completed",
            method: paymentMethodLabel,
          },
        });
      } catch (error: unknown) {
        if (error instanceof Error && error.message === "ALREADY_PROCESSED") {
          return res.status(400).json({ error: "This payment has already been processed" });
        }
        console.error("Error verifying checkout:", error);
        res.status(500).json({ error: "Failed to verify checkout" });
      }
    },
  );

  // Purchase coins with credit balance
  router.post(
    "/billing/purchase-coins",
    requireTosAcceptance,
    validate(schemas.purchaseCoins),
    async (req: Request, res: Response) => {
      try {
        const { package_id, discount_code } = req.body as {
          package_id: number;
          discount_code?: string;
        };
        const userId = getSessionUserInfo(req, authz).id;

        const pkg = COIN_PURCHASE_OPTIONS.find((p) => p.amount === package_id);
        if (!pkg) {
          return res.status(400).json({ error: "Invalid package selected" });
        }

        const buy = async (discount: DiscountRecord | null) => {
          const pricing = discount ? applyDiscount(discount, pkg.price_eur) : null;
          const price = pricing ? pricing.finalPrice : pkg.price_eur;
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

          const creditBalance = await billingManager.getCreditBalance(userId);
          if (creditBalance < price) {
            throw new Error("INSUFFICIENT_CREDIT");
          }

          let transaction: Transaction | undefined;
          await db.$transaction(async (tx) => {
            const updateResult = await tx.user.updateMany({
              where: {
                id: userId,
                creditUsd: { gte: price },
              },
              data: {
                creditUsd: { decrement: price },
                coins: { increment: pkg.amount },
              },
            });

            if (updateResult.count === 0) {
              throw new Error("INSUFFICIENT_CREDIT");
            }

            if (discount && pricing) {
              await claimRedemption(tx as unknown as DiscountTx, {
                discount,
                userId,
                target: "coins",
                pricing,
              });
            }

            await tx.transaction.create({
              data: {
                userId,
                type: "spend",
                amount: Math.round(price * 100),
                description: `Bought ${pkg.amount} Coins`,
                details: JSON.stringify({
                  description: `Bought ${pkg.amount} Coins`,
                  price_eur: price,
                  currency: "EUR",
                  discount: discountDetails,
                }),
              },
            });

            transaction = await tx.transaction.create({
              data: {
                userId,
                type: "purchase",
                amount: pkg.amount,
                description: `Purchase of ${pkg.amount} Coins`,
                details: JSON.stringify({
                  package_amount: pkg.amount,
                  price_eur: price,
                  currency: "EUR",
                  payment_method: "Internal Credit",
                  item_type: "coins",
                  quantity: pkg.amount,
                  unit_price: price / pkg.amount,
                  discount: discountDetails,
                }),
              },
            });
          });
          notifyRedemption(discount);
          return { transaction, price, discountDetails };
        };

        const discount = await resolveDiscount(db as unknown as DiscountDb, {
          userId,
          target: "coins",
          code: discount_code,
          priceEur: pkg.price_eur,
        });
        let result;
        try {
          result = await buy(discount);
        } catch (error: unknown) {
          // An automatic promotion can run out between quoting and claiming: fall back to the list price.
          if (!(error instanceof DiscountError) || !discount || discount_code) throw error;
          result = await buy(null);
        }
        const { transaction, price, discountDetails } = result;

        res.json({
          success: true,
          transaction,
          price_eur: price,
          discount: discountDetails || null,
          new_credit_balance: await billingManager.getCreditBalance(userId),
          new_coin_balance: await billingManager.getCoinBalance(userId),
        });
      } catch (error: unknown) {
        if (error instanceof Error && error.message === "INSUFFICIENT_CREDIT") {
          return res.status(402).json({ error: "Insufficient credit balance" });
        }
        if (error instanceof DiscountError) {
          return res.status(error.status).json({ error: error.message, code: error.code });
        }
        console.error("Error purchasing coins:", error);
        res.status(500).json({ error: "Failed to purchase coins" });
      }
    },
  );

  // Transfer coins to another user
  router.post(
    "/billing/transfer-coins",
    financialRateLimit,
    validate(schemas.coinTransfer),
    async (req: Request, res: Response) => {
      try {
        if (getTypedSettings().api?.client?.coins?.transfer?.enabled === false) {
          return res.status(403).json({ error: "Coin transfers are currently disabled" });
        }
        const { recipientEmail, amount } = req.body as { recipientEmail: string; amount: number };
        const userId = getSessionUserInfo(req, authz).id;

        const senderCoins = await billingManager.getCoinBalance(userId);
        if (senderCoins < amount) {
          return res.status(402).json({ error: "Insufficient coin balance" });
        }

        const recipient = recipientEmail.includes("@")
          ? await db.user.findUnique({ where: { email: recipientEmail } })
          : await db.user.findUnique({ where: { id: recipientEmail } });

        if (!recipient) {
          return res.status(404).json({ error: "Recipient not found" });
        }

        const recipientId = recipient.id;

        if (recipientId === userId) {
          return res.status(400).json({ error: "You cannot transfer coins to yourself" });
        }

        await db.$transaction(async (tx) => {
          const debited = await tx.user.updateMany({
            where: { id: userId, coins: { gte: amount } },
            data: { coins: { decrement: amount } },
          });
          if (debited.count !== 1) throw new Error("INSUFFICIENT_FUNDS");

          await tx.user.update({ where: { id: recipientId }, data: { coins: { increment: amount } } });

          await tx.transaction.create({
            data: {
              userId,
              type: "transfer_out",
              amount: -amount,
              description: `Transfer to ${recipientId}`,
            },
          });
          await tx.transaction.create({
            data: {
              userId: recipientId,
              type: "transfer_in",
              amount,
              description: `Transfer from ${userId}`,
            },
          });
        });

        res.json({
          success: true,
          new_balance: await billingManager.getCoinBalance(userId),
        });
      } catch (error: unknown) {
        if (error instanceof Error && error.message === "INSUFFICIENT_FUNDS") {
          return res.status(402).json({ error: "Insufficient coin balance" });
        }
        const message = error instanceof Error ? error.message : "Failed to transfer coins";
        console.error("Error transferring coins:", error);
        res.status(500).json({ error: message || "Failed to transfer coins" });
      }
    },
  );

  // Purchase bundle with credit balance
  router.post(
    "/billing/purchase-bundle",
    requireTosAcceptance,
    validate(schemas.bundlePurchase),
    async (req: Request, res: Response) => {
      try {
        const { bundle_id } = req.body as { bundle_id: string };
        const userId = getSessionUserInfo(req, authz).id;

        const bundle = BUNDLES[bundle_id];
        if (!bundle) return res.status(400).json({ error: "Invalid bundle" });

        const creditBalance = await billingManager.getCreditBalance(userId);
        if (creditBalance < bundle.price_eur) {
          return res.status(402).json({ error: "Insufficient credit balance" });
        }

        await db.$transaction(async (tx) => {
          const updateResult = await tx.user.updateMany({
            where: {
              id: userId,
              creditUsd: { gte: bundle.price_eur },
            },
            data: {
              creditUsd: { decrement: bundle.price_eur },
              extraRam: { increment: bundle.resources.ram || 0 },
              extraDisk: { increment: bundle.resources.disk || 0 },
              extraCpu: { increment: bundle.resources.cpu || 0 },
              extraServers: { increment: bundle.resources.servers || 0 },
              coins: { increment: bundle.resources.coins || 0 },
            },
          });

          if (updateResult.count === 0) {
            throw new Error("INSUFFICIENT_CREDIT");
          }

          await tx.transaction.create({
            data: {
              userId,
              type: "purchase",
              amount: Math.round(bundle.price_eur * 100),
              description: `Bundle ${bundle.name}`,
              details: JSON.stringify({
                bundle: bundle_id,
                name: bundle.name,
                price_eur: bundle.price_eur,
                resources: bundle.resources,
                currency: "EUR",
                payment_method: "Internal Credit",
                item_type: "bundle",
                quantity: 1,
                unit_price: bundle.price_eur,
              }),
            },
          });
        });

        const user = await db.user.findUnique({
          where: { id: userId },
          select: { extraRam: true, extraDisk: true, extraCpu: true, extraServers: true },
        });

        res.json({
          success: true,
          new_credit_balance: await billingManager.getCreditBalance(userId),
          new_resources: {
            ram: user?.extraRam ?? 0,
            disk: user?.extraDisk ?? 0,
            cpu: user?.extraCpu ?? 0,
            servers: user?.extraServers ?? 0,
          },
          new_coin_balance: await billingManager.getCoinBalance(userId),
        });
      } catch (error: unknown) {
        if (error instanceof Error && error.message === "INSUFFICIENT_CREDIT") {
          return res.status(402).json({ error: "Insufficient credit balance" });
        }
        console.error("Error purchasing bundle:", error);
        res.status(500).json({ error: "Failed to purchase bundle" });
      }
    },
  );

  // Get transaction history
  router.get(
    "/billing/transactions",
    validate(schemas.emptyPayload, "query"),
    async (req: Request, res: Response) => {
      try {
        const userId = getSessionUserInfo(req, authz).id;
        const transactions = await billingManager.getTransactionHistory(userId);

        res.json({
          transactions: transactions.map((t) => ({
            ...t,
            timestamp: t.createdAt.toISOString(),
            details: JSON.parse(t.details || "{}") as Record<string, unknown>,
          })),
        });
      } catch (error: unknown) {
        console.error("Error fetching transactions:", error);
        res.status(500).json({ error: "Failed to fetch transaction history" });
      }
    },
  );

  // Get invoices (all 'purchase' type transactions)
  router.get(
    "/billing/invoices",
    validate(schemas.emptyPayload, "query"),
    async (req: Request, res: Response) => {
      try {
        const userId = getSessionUserInfo(req, authz).id;
        const transactions = await billingManager.getTransactionHistory(userId);

        const invoices = transactions.filter((t) => isInvoiceTransaction(t)).map(toInvoice);

        res.json({ invoices });
      } catch (error: unknown) {
        console.error("Error fetching invoices:", error);
        res.status(500).json({ error: "Failed to fetch invoices" });
      }
    },
  );

  // Download invoice as PDF
  router.get(
    "/billing/invoices/:transactionId/download",
    validate(schemas.transactionIdParam, "params"),
    async (req: Request, res: Response) => {
      try {
        const userId = getSessionUserInfo(req, authz).id;
        const transactionId = String(req.params.transactionId);

        const transaction = await db.transaction.findUnique({
          where: { id: transactionId },
        });

        if (!transaction) {
          return res.status(404).json({ error: "Transaction not found" });
        }

        if (transaction.userId !== userId) {
          return res.status(403).json({ error: "Unauthorized" });
        }

        const user = await db.user.findUnique({
          where: { id: userId },
        });

        if (!user) {
          return res.status(404).json({ error: "User not found" });
        }

        const invoiceGen = new InvoiceGenerator();
        const raw = await invoiceGen.generateInvoice(transaction, user);
        const pdfBuffer = Buffer.from(raw);

        const invoiceId = transaction.id.substring(0, 13).toUpperCase();
        res.setHeader("Content-Type", "application/pdf");
        res.setHeader("Content-Disposition", `attachment; filename="invoice-${invoiceId}.pdf"`);
        res.setHeader("Content-Length", pdfBuffer.length);
        res.send(pdfBuffer);
      } catch (error: unknown) {
        console.error("Error generating invoice:", error);
        res.status(500).json({ error: "Failed to generate invoice" });
      }
    },
  );

  // Get coin leaderboard
  router.get(
    "/billing/leaderboard",
    validate(schemas.emptyPayload, "query"),
    async (req: Request, res: Response) => {
      try {
        const userId = getSessionUserInfo(req, authz).id;

        const topUsers = await db.user.findMany({
          where: { isBanned: false },
          orderBy: { coins: "desc" },
          take: 25,
          select: { id: true, username: true, coins: true },
        });

        const currentUser = await db.user.findUnique({
          where: { id: userId },
          select: { coins: true, username: true },
        });

        const currentCoins = currentUser?.coins ?? 0;
        const higherRankCount = await db.user.count({
          where: { coins: { gt: currentCoins }, isBanned: false },
        });
        const userRank = higherRankCount + 1;

        const inTop = topUsers.some((u) => u.id === userId);

        const leaderboard = topUsers.map((user, index) => ({
          rank: index + 1,
          username: user.username,
          coins: user.coins,
        }));

        res.json({
          leaderboard,
          userRank: {
            rank: userRank,
            username: currentUser?.username ?? "",
            coins: currentCoins,
            inTop,
          },
        });
      } catch (error: unknown) {
        console.error("Error fetching leaderboard:", error);
        res.status(500).json({ error: "Failed to fetch leaderboard" });
      }
    },
  );

  app.use("/api/v5", router);
}
