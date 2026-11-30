"use strict";

/**
 * Helpers that turn `purchase` transactions into invoices and decide which
 * ones represent money actually received through Stripe.
 */

function parseDetails(transaction) {
  if (!transaction?.details) return {};
  if (typeof transaction.details === "object") return transaction.details;
  try {
    return JSON.parse(transaction.details) || {};
  } catch {
    return {};
  }
}

/** Purchase transactions that produce a downloadable invoice. */
function isInvoiceTransaction(transaction, details = parseDetails(transaction)) {
  if (transaction.type !== "purchase") return false;
  return (
    details.amount_eur !== undefined ||
    details.amount_usd !== undefined ||
    Boolean(details.package_amount) ||
    Boolean(details.bundle)
  );
}

/** Money received from Stripe: credit top-ups and paid subscription invoices. */
function isReceivedPayment(transaction, details = parseDetails(transaction)) {
  if (transaction.type !== "purchase") return false;
  if (details.checkout_session) return true;
  return details.payment_method === "Stripe Subscription";
}

function getInvoiceAmount(transaction, details = parseDetails(transaction)) {
  if (details.amount_eur !== undefined) return { amount: Number(details.amount_eur), currency: details.currency || "EUR" };
  if (details.price_eur !== undefined) return { amount: Number(details.price_eur), currency: details.currency || "EUR" };
  if (details.amount_usd !== undefined) return { amount: Number(details.amount_usd), currency: details.currency || "USD" };
  if (details.price_usd !== undefined) return { amount: Number(details.price_usd), currency: details.currency || "USD" };
  return { amount: Math.abs(transaction.amount) / 100, currency: details.currency || "EUR" };
}

function toInvoice(transaction) {
  const details = parseDetails(transaction);
  const { amount, currency } = getInvoiceAmount(transaction, details);
  return {
    id: transaction.id,
    date: new Date(transaction.createdAt).toISOString(),
    amount,
    currency: currency || "EUR",
    description: transaction.description,
    discount: details.discount
      ? {
          name: details.discount.name || null,
          code: details.discount.code || null,
          saved: Number(details.discount.saved_eur) || 0,
        }
      : null,
  };
}

module.exports = {
  parseDetails,
  isInvoiceTransaction,
  isReceivedPayment,
  getInvoiceAmount,
  toInvoice,
};
