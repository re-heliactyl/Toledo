import type Stripe from "stripe";
import type { PrismaClient, Transaction } from "../generated/sqlite-client/index.js";
import { getStripe } from "./stripe.ts";
import log from "./log.ts";

export class CreditFulfillmentError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

export async function fulfillCreditPurchase(
  db: PrismaClient,
  session: Stripe.Checkout.Session,
  expectedUserId?: string,
) {
  if (session.payment_status !== "paid") {
    throw new CreditFulfillmentError("Payment not completed");
  }
  if (session.mode !== "payment" || session.metadata?.type !== "credit_purchase") {
    throw new CreditFulfillmentError("Invalid checkout session type");
  }
  const userId = session.metadata.userId;
  if (expectedUserId !== undefined && userId !== expectedUserId) {
    throw new CreditFulfillmentError("Unauthorized payment session", 403);
  }
  if (!session.id || !userId || userId.trim() !== userId) {
    throw new CreditFulfillmentError("Invalid checkout session user");
  }
  const currency = session.currency?.toUpperCase();
  if (
    (currency !== "EUR" && currency !== "USD") ||
    (session.metadata.currency && session.metadata.currency.toUpperCase() !== currency) ||
    (currency === "EUR" && session.metadata.amount_usd) ||
    (currency === "USD" && session.metadata.amount_eur)
  ) {
    throw new CreditFulfillmentError("Invalid checkout session currency");
  }
  const cents = session.amount_total;
  const amounts = [
    session.metadata.amount,
    session.metadata[currency === "EUR" ? "amount_eur" : "amount_usd"],
  ].filter((amount): amount is string => Boolean(amount));
  if (
    typeof cents !== "number" ||
    !Number.isSafeInteger(cents) ||
    cents <= 0 ||
    cents > 2_147_483_647 ||
    amounts.length === 0 ||
    amounts.some((amount) => !/^\d+(?:\.\d+)?$/.test(amount) || Math.round(Number(amount) * 100) !== cents)
  ) {
    throw new CreditFulfillmentError("Invalid checkout session amount");
  }
  const amount = cents / 100;

  const response = (record: Transaction, credited: boolean) => {
    const details: unknown = record.details ? JSON.parse(record.details) : null;
    if (
      record.userId !== userId ||
      record.type !== "purchase" ||
      record.amount !== cents ||
      typeof details !== "object" ||
      details === null ||
      !("checkout_session" in details) ||
      details.checkout_session !== session.id ||
      !("item_type" in details) ||
      details.item_type !== "credit" ||
      !("currency" in details) ||
      details.currency !== currency
    ) {
      throw new CreditFulfillmentError("Invalid checkout session transaction");
    }
    return {
      credited,
      transaction: {
        id: session.id,
        amount_eur: currency === "EUR" ? amount : undefined,
        amount_usd: currency === "USD" ? amount : undefined,
        currency,
        date: record.createdAt.toISOString(),
        status: "completed",
        method:
          "payment_method" in details && typeof details.payment_method === "string"
            ? details.payment_method
            : "Card",
      },
    };
  };

  const existing = await db.transaction.findUnique({ where: { externalId: session.id } });
  if (existing) return response(existing, false);

  let method = "Card";
  const nameParts = session.customer_details?.name?.trim().split(/\s+/) || [];
  const paymentIntentId =
    typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id;
  if (paymentIntentId) {
    try {
      const intent = await getStripe().paymentIntents.retrieve(paymentIntentId, {
        expand: ["payment_method"],
      });
      const pm = intent.payment_method;
      if (pm && typeof pm === "object") {
        if (pm.type === "card") {
          const brand = pm.card?.brand;
          if (pm.card?.wallet?.type === "apple_pay") {
            method = "Apple Pay";
          } else if (brand) {
            method = `Card ${brand.charAt(0).toUpperCase() + brand.slice(1)}`;
          }
        } else {
          method = pm.type;
        }
      }
    } catch (error: unknown) {
      console.error("Failed to retrieve payment details from Stripe:", error);
    }
  }

  for (let attempt = 0; ; attempt += 1) {
    try {
      const record = await db.$transaction(async (tx) => {
        const transaction = await tx.transaction.create({
          data: {
            userId,
            type: "purchase",
            amount: cents,
            description:
              currency === "USD"
                ? `Credit Top-up ($${amount.toFixed(2)})`
                : `Credit Top-up (${amount.toFixed(2)} €)`,
            details: JSON.stringify({
              checkout_session: session.id,
              amount_eur: currency === "EUR" ? amount : undefined,
              amount_usd: currency === "USD" ? amount : undefined,
              amount,
              currency,
              first_name: nameParts[0] || "",
              last_name: nameParts.slice(1).join(" "),
              payment_method: method,
              item_type: "credit",
              quantity: 1,
              unit_price: amount,
            }),
            externalId: session.id,
          },
        });
        await tx.user.update({ where: { id: userId }, data: { creditUsd: { increment: amount } } });
        return transaction;
      });
      log(
        "payment_success",
        `User ${userId} added ${amount.toFixed(2)} ${currency} credit balance via Stripe Checkout (${method})`,
      );
      return response(record, true);
    } catch (error: unknown) {
      const code = errorCode(error);
      if (code === "P2002" || code === "P2034") {
        const processed = await db.transaction.findUnique({ where: { externalId: session.id } });
        if (processed) return response(processed, false);
        if (code === "P2034" && attempt < 2) continue;
      }
      throw error;
    }
  }
}
