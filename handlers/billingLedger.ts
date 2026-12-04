/**
 * Helpers that turn `purchase` transactions into invoices and decide which
 * ones represent money actually received through Stripe.
 */

export interface TransactionDiscountDetails {
  name?: string | null;
  code?: string | null;
  saved_eur?: number | string | null;
  [key: string]: unknown;
}

export interface TransactionDetails {
  amount_eur?: number | string;
  amount_usd?: number | string;
  price_eur?: number | string;
  price_usd?: number | string;
  currency?: string;
  package_amount?: unknown;
  bundle?: unknown;
  checkout_session?: unknown;
  payment_method?: string;
  discount?: TransactionDiscountDetails | null;
  [key: string]: unknown;
}

export interface LedgerTransaction {
  id: string;
  type: string;
  amount: number;
  description: string;
  details?: string | TransactionDetails | null;
  createdAt: Date | string | number;
}

export interface InvoiceAmount {
  amount: number;
  currency: string;
}

export interface InvoiceDiscount {
  name: string | null;
  code: string | null;
  saved: number;
}

export interface Invoice {
  id: string;
  date: string;
  amount: number;
  currency: string;
  description: string;
  discount: InvoiceDiscount | null;
}

export function parseDetails(transaction: Pick<LedgerTransaction, "details"> | null | undefined): TransactionDetails {
  if (!transaction?.details) return {};
  if (typeof transaction.details === "object") return transaction.details;
  try {
    const parsed: unknown = JSON.parse(transaction.details);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as TransactionDetails)
      : {};
  } catch {
    return {};
  }
}

/** Purchase transactions that produce a downloadable invoice. */
export function isInvoiceTransaction(
  transaction: LedgerTransaction,
  details: TransactionDetails = parseDetails(transaction),
): boolean {
  if (transaction.type !== "purchase") return false;
  return (
    details.amount_eur !== undefined ||
    details.amount_usd !== undefined ||
    Boolean(details.package_amount) ||
    Boolean(details.bundle)
  );
}

/** Money received from Stripe: credit top-ups and paid subscription invoices. */
export function isReceivedPayment(
  transaction: LedgerTransaction,
  details: TransactionDetails = parseDetails(transaction),
): boolean {
  if (transaction.type !== "purchase") return false;
  if (details.checkout_session) return true;
  return details.payment_method === "Stripe Subscription";
}

export function getInvoiceAmount(
  transaction: Pick<LedgerTransaction, "amount">,
  details: TransactionDetails = parseDetails(transaction as LedgerTransaction),
): InvoiceAmount {
  if (details.amount_eur !== undefined) return { amount: Number(details.amount_eur), currency: details.currency || "EUR" };
  if (details.price_eur !== undefined) return { amount: Number(details.price_eur), currency: details.currency || "EUR" };
  if (details.amount_usd !== undefined) return { amount: Number(details.amount_usd), currency: details.currency || "USD" };
  if (details.price_usd !== undefined) return { amount: Number(details.price_usd), currency: details.currency || "USD" };
  return { amount: Math.abs(transaction.amount) / 100, currency: details.currency || "EUR" };
}

export function toInvoice(transaction: LedgerTransaction): Invoice {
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

export default {
  parseDetails,
  isInvoiceTransaction,
  isReceivedPayment,
  getInvoiceAmount,
  toInvoice,
};
