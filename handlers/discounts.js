"use strict";

/**
 * Discount engine shared by billing (coins), bundles (subscriptions),
 * the admin billing area and the public promotions API.
 *
 * A discount is either a promo code (`code` set, the customer must enter it)
 * or an automatic promotion (`code` null, applied to every eligible purchase).
 * Each customer can redeem a given discount once; `maxUses` caps the number
 * of distinct customers.
 */

const DISCOUNT_TARGETS = ["auto_renew", "upgraded_pack", "god_pack", "coins"];
const SUBSCRIPTION_TARGETS = ["auto_renew", "upgraded_pack", "god_pack"];

const TARGET_LABELS = {
  auto_renew: "Auto Renew",
  upgraded_pack: "Upgraded Pack",
  god_pack: "God Pack",
  coins: "Coins",
};

class DiscountError extends Error {
  constructor(message, code, status = 400) {
    super(message);
    this.name = "DiscountError";
    this.code = code;
    this.status = status;
  }
}

function normalizeCode(code) {
  if (typeof code !== "string") return null;
  const trimmed = code.trim().toUpperCase();
  return trimmed ? trimmed : null;
}

function parseTargets(raw) {
  if (Array.isArray(raw)) return raw.filter((t) => DISCOUNT_TARGETS.includes(t));
  try {
    const parsed = JSON.parse(raw || "[]");
    return Array.isArray(parsed) ? parsed.filter((t) => DISCOUNT_TARGETS.includes(t)) : [];
  } catch {
    return [];
  }
}

function toCents(eur) {
  return Math.round(Number(eur) * 100);
}

/** Returns the discounted price for `priceEur`, rounded to the cent and never negative. */
function applyDiscount(discount, priceEur) {
  const originalCents = toCents(priceEur);
  let savedCents;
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

function getDiscountState(discount, now = new Date()) {
  if (!discount.isActive) return "disabled";
  if (discount.startsAt && new Date(discount.startsAt) > now) return "scheduled";
  if (discount.expiresAt && new Date(discount.expiresAt) <= now) return "expired";
  if (discount.maxUses !== null && discount.maxUses !== undefined && discount.usedCount >= discount.maxUses) {
    return "exhausted";
  }
  return "active";
}

/** Prisma `where` clause matching discounts that are live right now (usage cap checked separately). */
function liveWhere(now = new Date()) {
  return {
    isActive: true,
    deletedAt: null,
    startsAt: { lte: now },
    OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
  };
}

function describeValue(discount) {
  return discount.type === "fixed"
    ? `${Number(discount.value).toFixed(2)} € off`
    : `${Number(discount.value)}% off`;
}

/** Public shape: safe for customers and unauthenticated visitors. */
function serializePublicDiscount(discount) {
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
function serializeAdminDiscount(discount) {
  return {
    ...serializePublicDiscount(discount),
    maxUses: discount.maxUses ?? null,
    usedCount: discount.usedCount,
    showPublicly: discount.showPublicly,
    stripeCheckout: discount.stripeCheckout === true,
    stripePromotionCodeLive: Boolean(discount.stripePromotionCodeId) && discount.stripeCheckout === true && getDiscountState(discount) === "active",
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
async function isNewCustomer(db, userId) {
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

async function hasRedeemed(db, discountId, userId) {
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
async function checkEligibility(db, discount, userId, target, cache = {}) {
  const state = getDiscountState(discount);
  if (state === "expired") return new DiscountError("This promotion has expired", "DISCOUNT_EXPIRED");
  if (state === "exhausted") return new DiscountError("This promotion has reached its usage limit", "DISCOUNT_EXHAUSTED");
  if (state !== "active") return new DiscountError("This promotion is not active", "DISCOUNT_INACTIVE");
  if (target && !parseTargets(discount.targets).includes(target)) {
    return new DiscountError(`This promotion does not apply to ${TARGET_LABELS[target] || target}`, "DISCOUNT_NOT_APPLICABLE");
  }
  if (!userId) return null;
  if (discount.newUsersOnly) {
    if (cache.isNew === undefined) cache.isNew = await isNewCustomer(db, userId);
    if (!cache.isNew) return new DiscountError("This promotion is reserved for new customers", "DISCOUNT_NEW_USERS_ONLY");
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
async function resolveDiscount(db, { userId, target, code, priceEur }) {
  const normalized = normalizeCode(code);
  if (normalized) {
    const discount = await db.discount.findUnique({ where: { code: normalized } });
    if (!discount) throw new DiscountError("Invalid promo code", "DISCOUNT_NOT_FOUND", 404);
    const err = await checkEligibility(db, discount, userId, target);
    if (err) throw err;
    return discount;
  }

  const candidates = await db.discount.findMany({ where: { ...liveWhere(), code: null } });
  const cache = {};
  let best = null;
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
 * Records a redemption inside a Prisma transaction. The usage counter is
 * incremented atomically and the (discountId, userId) unique key guarantees
 * one use per customer. Returns false if the redemption already existed.
 */
async function recordRedemption(tx, { discount, userId, target, pricing }) {
  const existing = await tx.discountRedemption.findUnique({
    where: { discountId_userId: { discountId: discount.id, userId } },
    select: { id: true },
  });
  if (existing) return false;

  await tx.discountRedemption.create({
    data: {
      discountId: discount.id,
      userId,
      target,
      originalCents: pricing.originalCents,
      savedCents: pricing.savedCents,
    },
  });
  await tx.discount.update({
    where: { id: discount.id },
    data: { usedCount: { increment: 1 } },
  });
  return true;
}

/**
 * Like recordRedemption, but enforces the usage cap atomically.
 * Throws DISCOUNT_EXHAUSTED when the last slot was taken concurrently.
 */
async function claimRedemption(tx, { discount, userId, target, pricing }) {
  const fresh = await tx.discount.findUnique({ where: { id: discount.id } });
  const claimNow = new Date();
  if (!fresh || fresh.deletedAt || !fresh.isActive) {
    throw new DiscountError("This promotion is not active", "DISCOUNT_INACTIVE");
  }
  if (fresh.startsAt && fresh.startsAt > claimNow) {
    throw new DiscountError("This promotion is not active", "DISCOUNT_INACTIVE");
  }
  if (fresh.expiresAt && fresh.expiresAt <= claimNow) {
    throw new DiscountError("This promotion has expired", "DISCOUNT_EXPIRED");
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
  } catch (err) {
    if (err && err.code === "P2002") {
      throw new DiscountError("You have already used this promotion", "DISCOUNT_ALREADY_USED");
    }
    throw err;
  }
}

let redemptionListener = null;

/** Registers the callback run after a redemption is claimed or released (used to resync Stripe promo codes). */
function onRedemptionChange(listener) {
  redemptionListener = listener;
}

/** Call after the database transaction that claimed or released a redemption has committed. */
function notifyRedemption(discount) {
  if (!redemptionListener || !discount?.stripePromotionCodeId) return;
  Promise.resolve()
    .then(() => redemptionListener(discount.id))
    .catch((err) => console.error(`[DISCOUNTS] Redemption sync failed for ${discount.id}:`, err.message));
}

/**
 * Returns (creating once if needed) a single-use Stripe coupon mirroring the
 * discount, so the first subscription invoice is reduced and renewals are not.
 * `productIds` maps subscription targets to Stripe product ids; when given, the
 * coupon is restricted to the discount's subscription products.
 */
async function getStripeCouponId(stripe, db, discount, productIds = {}) {
  if (discount.stripeCouponId) return discount.stripeCouponId;
  const params = {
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
  const products = parseTargets(discount.targets).map((t) => productIds[t]).filter(Boolean);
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
function canUseOnStripeCheckout(discount) {
  return Boolean(discount.code) &&
    !discount.newUsersOnly &&
    parseTargets(discount.targets).some((t) => SUBSCRIPTION_TARGETS.includes(t));
}

/**
 * Mirrors a code discount as a Stripe promotion code so customers can type it
 * on the Stripe Checkout page. Creates, reactivates or deactivates it so Stripe
 * matches the discount's current state. Pass `recreate` after changing a field
 * Stripe cannot update (end date, usage limit).
 */
async function syncStripePromotionCode(stripe, db, discount, productIds = {}, { recreate = false } = {}) {
  const shouldBeLive = discount.stripeCheckout === true &&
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
      const params = { promotion: { type: "coupon", coupon }, code: discount.code, metadata: { discountId: discount.id } };
      if (discount.maxUses !== null && discount.maxUses !== undefined) {
        params.max_redemptions = Math.max(1, discount.maxUses - discount.usedCount);
      }
      if (discount.expiresAt) params.expires_at = Math.floor(new Date(discount.expiresAt).getTime() / 1000);
      const promotionCode = await stripe.promotionCodes.create(params);
      promotionCodeId = promotionCode.id;
    }
  }

  if (promotionCodeId !== (discount.stripePromotionCodeId || null)) {
    await db.discount.update({ where: { id: discount.id }, data: { stripePromotionCodeId: promotionCodeId } });
    discount.stripePromotionCodeId = promotionCodeId;
  }
  return shouldBeLive;
}

module.exports = {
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
