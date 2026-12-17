/**
 * Discount engine shared by billing (coins), bundles (subscriptions),
 * the admin billing area and the public promotions API.
 *
 * A discount is either a promo code (`code` set, the customer must enter it)
 * or an automatic promotion (`code` null, applied to every eligible purchase).
 * Each customer can redeem a given discount once; `maxUses` caps the number
 * of distinct customers.
 */

import type Stripe from "stripe";

export const DISCOUNT_TARGETS = ["auto_renew", "upgraded_pack", "god_pack", "coins"] as const;
export type DiscountTarget = (typeof DISCOUNT_TARGETS)[number];
export type SubscriptionTarget = "auto_renew" | "upgraded_pack" | "god_pack";

const SUBSCRIPTION_TARGETS: readonly SubscriptionTarget[] = [
  "auto_renew",
  "upgraded_pack",
  "god_pack",
];

const TARGET_LABELS: Record<DiscountTarget, string> = {
  auto_renew: "Auto Renew",
  upgraded_pack: "Upgraded Pack",
  god_pack: "God Pack",
  coins: "Coins",
};

export type DiscountState = "disabled" | "scheduled" | "expired" | "exhausted" | "active";

export interface DiscountRecord {
  id: string;
  name: string;
  description?: string | null;
  code?: string | null;
  type: string;
  value: number;
  targets: string | readonly string[];
  maxUses?: number | null;
  usedCount: number;
  newUsersOnly: boolean;
  showPublicly: boolean;
  isActive: boolean;
  startsAt?: Date | string | null;
  expiresAt?: Date | string | null;
  stripeCouponId?: string | null;
  stripeCheckout?: boolean;
  stripePromotionCodeId?: string | null;
  createdById?: string | null;
  restrictedUserId?: string | null;
  deletedAt?: Date | string | null;
  totalSavedCents?: number;
  createdAt: Date | string;
  updatedAt: Date | string;
}

export interface DiscountPricing {
  originalPrice: number;
  finalPrice: number;
  savedAmount: number;
  originalCents: number;
  finalCents: number;
  savedCents: number;
}

export interface PublicDiscount {
  id: string;
  name: string;
  description: string | null;
  code: string | null;
  requiresCode: boolean;
  type: string;
  value: number;
  label: string;
  targets: DiscountTarget[];
  newUsersOnly: boolean;
  startsAt: string | null;
  expiresAt: string | null;
  remainingUses: number | null;
}

export interface AdminDiscount extends PublicDiscount {
  maxUses: number | null;
  usedCount: number;
  showPublicly: boolean;
  stripeCheckout: boolean;
  stripePromotionCodeLive: boolean;
  isActive: boolean;
  state: DiscountState;
  totalSaved: number | undefined;
  createdById: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EligibilityCache {
  isNew?: boolean;
}

export interface LiveDiscountWhere {
  isActive: true;
  deletedAt: null;
  startsAt: { lte: Date };
  OR: Array<{ expiresAt: null } | { expiresAt: { gt: Date } }>;
}

export interface DiscountDb {
  userPack: {
    count: (args: { where: { userId: string } }) => Promise<number>;
  };
  transaction: {
    count: (args: {
      where: {
        userId: string;
        type: string;
        OR: Array<{ details: { contains: string } }>;
      };
    }) => Promise<number>;
  };
  discountRedemption: {
    count: (args: { where: { userId: string } }) => Promise<number>;
    findUnique: (args: {
      where: { discountId_userId: { discountId: string; userId: string } };
      select: { id: true };
    }) => Promise<{ id: string } | null>;
    create?: (args: {
      data: {
        discountId: string;
        userId: string;
        target: string;
        originalCents: number;
        savedCents: number;
      };
    }) => Promise<unknown>;
  };
  discount: {
    findUnique: (args: { where: { code?: string; id?: string } }) => Promise<DiscountRecord | null>;
    findMany: (args: {
      where: LiveDiscountWhere & { code: null };
    }) => Promise<DiscountRecord[]>;
    update: (args: {
      where: { id: string };
      data: { stripeCouponId?: string; stripePromotionCodeId?: string | null };
    }) => Promise<unknown>;
  };
}

export interface DiscountTx {
  userPack: DiscountDb["userPack"];
  transaction: DiscountDb["transaction"];
  discountRedemption: DiscountDb["discountRedemption"] & {
    create: (args: {
      data: {
        discountId: string;
        userId: string;
        target: string;
        originalCents: number;
        savedCents: number;
      };
    }) => Promise<unknown>;
  };
  discount: {
    findUnique: (args: { where: { id: string } }) => Promise<DiscountRecord | null>;
    updateMany: (args: {
      where: {
        id: string;
        isActive: boolean;
        deletedAt: null;
        maxUses: number | null;
        usedCount?: { lt: number };
      };
      data: { usedCount: { increment: number } };
    }) => Promise<{ count: number }>;
  };
}

export interface ResolveDiscountInput {
  userId?: string | null;
  target?: DiscountTarget | string | null;
  code?: string | null;
  priceEur: number;
}

export interface ClaimRedemptionInput {
  discount: Pick<DiscountRecord, "id">;
  userId: string;
  target: string;
  pricing: Pick<DiscountPricing, "originalCents" | "savedCents">;
}

export type StripeProductIds = Partial<Record<DiscountTarget | string, string>>;

export class DiscountError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(message: string, code: string, status = 400) {
    super(message);
    this.name = "DiscountError";
    this.code = code;
    this.status = status;
  }
}

export function normalizeCode(code: unknown): string | null {
  if (typeof code !== "string") return null;
  const trimmed = code.trim().toUpperCase();
  return trimmed ? trimmed : null;
}

function isDiscountTarget(value: unknown): value is DiscountTarget {
  return typeof value === "string" && (DISCOUNT_TARGETS as readonly string[]).includes(value);
}

export function parseTargets(raw: unknown): DiscountTarget[] {
  if (Array.isArray(raw)) return raw.filter(isDiscountTarget);
  if (typeof raw !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(raw || "[]");
    return Array.isArray(parsed) ? parsed.filter(isDiscountTarget) : [];
  } catch {
    return [];
  }
}

function toCents(eur: number): number {
  return Math.round(Number(eur) * 100);
}

/** Returns the discounted price for `priceEur`, rounded to the cent and never negative. */
export function applyDiscount(
  discount: Pick<DiscountRecord, "type" | "value">,
  priceEur: number,
): DiscountPricing {
  const originalCents = toCents(priceEur);
  let savedCents: number;
  if (discount.type === "fixed") {
    savedCents = toCents(discount.value);
  } else {
    savedCents = Math.round((originalCents * Math.min(100, Math.max(0, discount.value))) / 100);
  }
  savedCents = Math.min(originalCents, Math.max(0, savedCents));
  const finalCents = originalCents - savedCents;
  return {
    originalPrice: originalCents / 100,
    finalPrice: finalCents / 100,
    savedAmount: savedCents / 100,
    originalCents,
    finalCents,
    savedCents,
  };
}

export function getDiscountState(
  discount: Pick<DiscountRecord, "isActive" | "startsAt" | "expiresAt" | "maxUses" | "usedCount">,
  now: Date = new Date(),
): DiscountState {
  if (!discount.isActive) return "disabled";
  if (discount.startsAt && new Date(discount.startsAt) > now) return "scheduled";
  if (discount.expiresAt && new Date(discount.expiresAt) <= now) return "expired";
  if (
    discount.maxUses !== null &&
    discount.maxUses !== undefined &&
    discount.usedCount >= discount.maxUses
  ) {
    return "exhausted";
  }
  return "active";
}

/** Prisma `where` clause matching discounts that are live right now (usage cap checked separately). */
export function liveWhere(now: Date = new Date()): LiveDiscountWhere {
  return {
    isActive: true,
    deletedAt: null,
    startsAt: { lte: now },
    OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
  };
}

function describeValue(discount: Pick<DiscountRecord, "type" | "value">): string {
  return discount.type === "fixed"
    ? `${Number(discount.value).toFixed(2)} € off`
    : `${Number(discount.value)}% off`;
}

/** Public shape: safe for customers and unauthenticated visitors. */
export function serializePublicDiscount(discount: DiscountRecord): PublicDiscount {
  const remaining =
    discount.maxUses === null || discount.maxUses === undefined
      ? null
      : Math.max(0, discount.maxUses - discount.usedCount);
  return {
    id: discount.id,
    name: discount.name,
    description: discount.description || null,
    code: discount.code || null,
    requiresCode: Boolean(discount.code),
    type: discount.type,
    value: discount.value,
    label: describeValue(discount),
    targets: parseTargets(discount.targets),
    newUsersOnly: discount.newUsersOnly,
    startsAt: discount.startsAt ? new Date(discount.startsAt).toISOString() : null,
    expiresAt: discount.expiresAt ? new Date(discount.expiresAt).toISOString() : null,
    remainingUses: remaining,
  };
}

/** Admin / API-key shape: includes usage and lifecycle fields. */
export function serializeAdminDiscount(discount: DiscountRecord): AdminDiscount {
  return {
    ...serializePublicDiscount(discount),
    maxUses: discount.maxUses ?? null,
    usedCount: discount.usedCount,
    showPublicly: discount.showPublicly,
    stripeCheckout: discount.stripeCheckout === true,
    stripePromotionCodeLive:
      Boolean(discount.stripePromotionCodeId) &&
      discount.stripeCheckout === true &&
      getDiscountState(discount) === "active",
    isActive: discount.isActive,
    state: getDiscountState(discount),
    totalSaved:
      typeof discount.totalSavedCents === "number" ? discount.totalSavedCents / 100 : undefined,
    createdById: discount.createdById || null,
    createdAt: new Date(discount.createdAt).toISOString(),
    updatedAt: new Date(discount.updatedAt).toISOString(),
  };
}

/**
 * A "new customer" has never bought a subscription pack or a coin package.
 * Credit top-ups alone do not count, so customers can top up to use a welcome code.
 */
async function isNewCustomer(
  db: Pick<DiscountDb, "userPack" | "transaction" | "discountRedemption">,
  userId: string,
): Promise<boolean> {
  const [packCount, purchaseCount, redemptionCount] = await Promise.all([
    db.userPack.count({ where: { userId } }),
    db.transaction.count({
      where: {
        userId,
        type: "purchase",
        OR: [
          { details: { contains: '"item_type":"subscription"' } },
          { details: { contains: '"item_type":"coins"' } },
        ],
      },
    }),
    db.discountRedemption.count({ where: { userId } }),
  ]);
  return packCount === 0 && purchaseCount === 0 && redemptionCount === 0;
}

async function hasRedeemed(
  db: Pick<DiscountDb, "discountRedemption">,
  discountId: string,
  userId: string,
): Promise<boolean> {
  const existing = await db.discountRedemption.findUnique({
    where: { discountId_userId: { discountId, userId } },
    select: { id: true },
  });
  return Boolean(existing);
}

/**
 * Checks whether `userId` may use `discount` on `target`.
 * Returns null when eligible, otherwise a DiscountError.
 */
export async function checkEligibility(
  db: Pick<DiscountDb, "userPack" | "transaction" | "discountRedemption">,
  discount: DiscountRecord,
  userId: string | null | undefined,
  target: DiscountTarget | string | null | undefined,
  cache: EligibilityCache = {},
): Promise<DiscountError | null> {
  const state = getDiscountState(discount);
  if (state === "expired") return new DiscountError("This promotion has expired", "DISCOUNT_EXPIRED");
  if (state === "exhausted") {
    return new DiscountError("This promotion has reached its usage limit", "DISCOUNT_EXHAUSTED");
  }
  if (state !== "active") return new DiscountError("This promotion is not active", "DISCOUNT_INACTIVE");
  if (target && !parseTargets(discount.targets).includes(target as DiscountTarget)) {
    const label = isDiscountTarget(target) ? TARGET_LABELS[target] : target;
    return new DiscountError(`This promotion does not apply to ${label}`, "DISCOUNT_NOT_APPLICABLE");
  }
  if (discount.restrictedUserId && (!userId || discount.restrictedUserId !== userId)) {
    return new DiscountError(
      "This promotion is reserved for another account",
      "DISCOUNT_RESTRICTED",
      403,
    );
  }
  if (!userId) return null;
  if (discount.newUsersOnly) {
    if (cache.isNew === undefined) cache.isNew = await isNewCustomer(db, userId);
    if (!cache.isNew) {
      return new DiscountError("This promotion is reserved for new customers", "DISCOUNT_NEW_USERS_ONLY");
    }
  }
  if (await hasRedeemed(db, discount.id, userId)) {
    return new DiscountError("You have already used this promotion", "DISCOUNT_ALREADY_USED");
  }
  return null;
}

/**
 * Resolves the discount to apply to a purchase.
 * - With a code: the code must exist and be valid, otherwise a DiscountError is thrown.
 * - Without a code: the best automatic promotion the user is eligible for, or null.
 */
export async function resolveDiscount(
  db: DiscountDb,
  { userId, target, code, priceEur }: ResolveDiscountInput,
): Promise<DiscountRecord | null> {
  const normalized = normalizeCode(code);
  if (normalized) {
    const discount = await db.discount.findUnique({ where: { code: normalized } });
    if (!discount) throw new DiscountError("Invalid promo code", "DISCOUNT_NOT_FOUND", 404);
    const err = await checkEligibility(db, discount, userId, target);
    if (err) throw err;
    return discount;
  }

  const candidates = await db.discount.findMany({ where: { ...liveWhere(), code: null } });
  const cache: EligibilityCache = {};
  let best: DiscountRecord | null = null;
  let bestSaved = -1;
  for (const candidate of candidates) {
    const err = await checkEligibility(db, candidate, userId, target, cache);
    if (err) continue;
    const { savedCents } = applyDiscount(candidate, priceEur);
    if (savedCents > bestSaved) {
      best = candidate;
      bestSaved = savedCents;
    }
  }
  return best;
}

/**
 * Records a redemption inside a Prisma transaction. Delegates to claimRedemption
 * so active/expiry/new-user checks, global maxUses caps, and per-user
 * single-use enforcement are always applied atomically.
 */
export async function recordRedemption(
  tx: DiscountTx,
  input: ClaimRedemptionInput,
): Promise<unknown> {
  return claimRedemption(tx, input);
}

/**
 * Like recordRedemption, but enforces the usage cap atomically.
 * Throws DISCOUNT_EXHAUSTED when the last slot was taken concurrently.
 */
export async function claimRedemption(
  tx: DiscountTx,
  { discount, userId, target, pricing }: ClaimRedemptionInput,
): Promise<unknown> {
  const fresh = await tx.discount.findUnique({ where: { id: discount.id } });
  const claimNow = new Date();
  if (!fresh || fresh.deletedAt || !fresh.isActive) {
    throw new DiscountError("This promotion is not active", "DISCOUNT_INACTIVE");
  }
  if (fresh.startsAt && new Date(fresh.startsAt) > claimNow) {
    throw new DiscountError("This promotion is not active", "DISCOUNT_INACTIVE");
  }
  if (fresh.expiresAt && new Date(fresh.expiresAt) <= claimNow) {
    throw new DiscountError("This promotion has expired", "DISCOUNT_EXPIRED");
  }
  if (fresh.restrictedUserId && fresh.restrictedUserId !== userId) {
    throw new DiscountError(
      "This promotion is reserved for another account",
      "DISCOUNT_RESTRICTED",
      403,
    );
  }
  if (fresh.newUsersOnly && !(await isNewCustomer(tx, userId))) {
    throw new DiscountError("This promotion is reserved for new customers", "DISCOUNT_NEW_USERS_ONLY");
  }

  if (fresh.maxUses !== null && fresh.maxUses !== undefined) {
    const updated = await tx.discount.updateMany({
      where: {
        id: fresh.id,
        isActive: true,
        deletedAt: null,
        maxUses: fresh.maxUses,
        usedCount: { lt: fresh.maxUses },
      },
      data: { usedCount: { increment: 1 } },
    });
    if (updated.count === 0) {
      throw new DiscountError("This promotion has reached its usage limit", "DISCOUNT_EXHAUSTED");
    }
  } else {
    const updated = await tx.discount.updateMany({
      where: {
        id: fresh.id,
        isActive: true,
        deletedAt: null,
        maxUses: null,
      },
      data: { usedCount: { increment: 1 } },
    });
    if (updated.count === 0) {
      throw new DiscountError("This promotion has reached its usage limit", "DISCOUNT_EXHAUSTED");
    }
  }
  try {
    return await tx.discountRedemption.create({
      data: {
        discountId: fresh.id,
        userId,
        target,
        originalCents: pricing.originalCents,
        savedCents: pricing.savedCents,
      },
    });
  } catch (err: unknown) {
    const errCode =
      typeof err === "object" && err !== null && "code" in err
        ? (err as { code?: unknown }).code
        : undefined;
    if (errCode === "P2002") {
      throw new DiscountError("You have already used this promotion", "DISCOUNT_ALREADY_USED");
    }
    throw err;
  }
}

export type RedemptionListener = (discountId: string) => unknown;

let redemptionListener: RedemptionListener | null = null;

/** Registers the callback run after a redemption is claimed or released (used to resync Stripe promo codes). */
export function onRedemptionChange(listener: RedemptionListener | null): void {
  redemptionListener = listener;
}

/** Call after the database transaction that claimed or released a redemption has committed. */
export function notifyRedemption(
  discount: Pick<DiscountRecord, "id" | "stripePromotionCodeId"> | null | undefined,
): void {
  if (!redemptionListener || !discount?.stripePromotionCodeId) return;
  const listener = redemptionListener;
  Promise.resolve()
    .then(() => listener(discount.id))
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[DISCOUNTS] Redemption sync failed for ${discount.id}:`, message);
    });
}

/**
 * Returns (creating once if needed) a single-use Stripe coupon mirroring the
 * discount, so the first subscription invoice is reduced and renewals are not.
 * `productIds` maps subscription targets to Stripe product ids; when given, the
 * coupon is restricted to the discount's subscription products.
 */
export async function getStripeCouponId(
  stripe: Stripe,
  db: Pick<DiscountDb, "discount">,
  discount: DiscountRecord,
  productIds: StripeProductIds = {},
): Promise<string> {
  if (discount.stripeCouponId) return discount.stripeCouponId;
  const params: Stripe.CouponCreateParams = {
    duration: "once",
    name: discount.name.slice(0, 40),
    metadata: { discountId: discount.id },
  };
  if (discount.type === "fixed") {
    params.amount_off = toCents(discount.value);
    params.currency = "eur";
  } else {
    params.percent_off = Math.min(100, Math.max(0.01, Number(discount.value)));
  }
  const products = parseTargets(discount.targets)
    .map((t) => productIds[t])
    .filter((id): id is string => Boolean(id));
  if (products.length > 0) params.applies_to = { products };
  const coupon = await stripe.coupons.create(params);
  await db.discount.update({ where: { id: discount.id }, data: { stripeCouponId: coupon.id } });
  discount.stripeCouponId = coupon.id;
  return coupon.id;
}

/**
 * Whether a discount can be offered in the Stripe Checkout promo code field.
 * Stripe enforces expiry, total uses and products, but not "new customers only",
 * so those codes stay limited to the dashboard field.
 */
export function canUseOnStripeCheckout(
  discount: Pick<DiscountRecord, "code" | "newUsersOnly" | "targets" | "restrictedUserId">,
): boolean {
  return (
    Boolean(discount.code) &&
    !discount.newUsersOnly &&
    !discount.restrictedUserId &&
    parseTargets(discount.targets).some((t) =>
      (SUBSCRIPTION_TARGETS as readonly string[]).includes(t),
    )
  );
}

/**
 * Mirrors a code discount as a Stripe promotion code so customers can type it
 * on the Stripe Checkout page. Creates, reactivates or deactivates it so Stripe
 * matches the discount's current state. Pass `recreate` after changing a field
 * Stripe cannot update (end date, usage limit).
 */
export async function syncStripePromotionCode(
  stripe: Stripe,
  db: Pick<DiscountDb, "discount">,
  discount: DiscountRecord,
  productIds: StripeProductIds = {},
  { recreate = false }: { recreate?: boolean } = {},
): Promise<boolean> {
  const shouldBeLive =
    discount.stripeCheckout === true &&
    canUseOnStripeCheckout(discount) &&
    getDiscountState(discount) === "active";

  let promotionCodeId = discount.stripePromotionCodeId || null;
  if (promotionCodeId && (recreate || !shouldBeLive)) {
    await stripe.promotionCodes.update(promotionCodeId, { active: false });
    if (recreate) promotionCodeId = null;
  }

  if (shouldBeLive) {
    if (promotionCodeId) {
      await stripe.promotionCodes.update(promotionCodeId, { active: true });
    } else {
      const coupon = await getStripeCouponId(stripe, db, discount, productIds);
      const params: Stripe.PromotionCodeCreateParams = {
        promotion: { type: "coupon", coupon },
        code: discount.code || undefined,
        metadata: { discountId: discount.id },
      };
      if (discount.maxUses !== null && discount.maxUses !== undefined) {
        params.max_redemptions = Math.max(1, discount.maxUses - discount.usedCount);
      }
      if (discount.expiresAt) {
        params.expires_at = Math.floor(new Date(discount.expiresAt).getTime() / 1000);
      }
      const promotionCode = await stripe.promotionCodes.create(params);
      promotionCodeId = promotionCode.id;
    }
  }

  if (promotionCodeId !== (discount.stripePromotionCodeId || null)) {
    await db.discount.update({
      where: { id: discount.id },
      data: { stripePromotionCodeId: promotionCodeId },
    });
    discount.stripePromotionCodeId = promotionCodeId;
  }
  return shouldBeLive;
}

export default {
  DISCOUNT_TARGETS,
  DiscountError,
  normalizeCode,
  parseTargets,
  applyDiscount,
  getDiscountState,
  liveWhere,
  serializePublicDiscount,
  serializeAdminDiscount,
  checkEligibility,
  resolveDiscount,
  recordRedemption,
  claimRedemption,
  onRedemptionChange,
  notifyRedemption,
  getStripeCouponId,
  canUseOnStripeCheckout,
  syncStripePromotionCode,
};
