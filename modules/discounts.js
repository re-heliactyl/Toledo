const crypto = require("crypto");
const Stripe = require("stripe");
const loadConfig = require("../handlers/config");
const settings = loadConfig("./config.toml");
const log = require("../handlers/log");
const { validate, schemas } = require("../handlers/validate");
const { adminWriteRateLimit } = require("../handlers/rateLimit");
const createAuthz = require("../handlers/authz");
const {
  DISCOUNT_TARGETS,
  DiscountError,
  normalizeCode,
  liveWhere,
  getDiscountState,
  applyDiscount,
  checkEligibility,
  resolveDiscount,
  serializePublicDiscount,
  serializeAdminDiscount,
  parseTargets,
  canUseOnStripeCheckout,
  syncStripePromotionCode,
  onRedemptionChange,
} = require("../handlers/discounts");
const {
  parseDetails,
  isInvoiceTransaction,
  isReceivedPayment,
  getInvoiceAmount,
  toInvoice,
} = require("../handlers/billingLedger");
const InvoiceGenerator = require("./invoice");
const { COIN_PURCHASE_OPTIONS } = require("./billing");

const HeliactylModule = {
  name: "Discounts",
  version: "1.0.0",
  api_level: 4,
  target_platform: "10.0.0",
  description: "Admin billing overview (revenue, invoices, subscribers) and discount / promo code management",
  author: {
    name: "Pandev22",
    email: "matheus@overnode.fr",
    url: "https://github.com/Pandev22",
  },
  dependencies: [],
  permissions: [],
  routes: [],
  config: {},
  hooks: [],
  tags: ["core", "billing"],
  license: "MIT",
};

const DAY_MS = 24 * 60 * 60 * 1000;
const BUNDLE_TARGETS = ["auto_renew", "upgraded_pack", "god_pack"];

const userSummarySelect = { id: true, username: true, email: true };
const STRIPE_RECONCILE_MS = 10 * 60 * 1000;

let stripeKey = settings?.api?.client?.stripe?.secret_key;
let stripeInstance = new Stripe(stripeKey || "sk_test_mock_key");
function getStripe() {
  const k = settings?.api?.client?.stripe?.secret_key;
  if (k !== stripeKey) { stripeKey = k; stripeInstance = new Stripe(k || "sk_test_mock_key"); }
  return stripeInstance;
}

function roundEur(value) {
  return Math.round(value * 100) / 100;
}

/** Stripe-received payments, newest first. */
async function loadReceivedPayments(db) {
  const rows = await db.transaction.findMany({
    where: {
      type: "purchase",
      OR: [
        { details: { contains: '"checkout_session"' } },
        { details: { contains: '"payment_method":"Stripe Subscription"' } },
      ],
    },
    orderBy: { createdAt: "desc" },
    include: { user: { select: userSummarySelect } },
  });
  return rows.filter((t) => isReceivedPayment(t));
}

async function loadActivePacks(db) {
  return db.userPack.findMany({
    where: { status: "active", expiresAt: { gt: new Date() } },
    include: { user: { select: userSummarySelect } },
    orderBy: { startedAt: "asc" },
  });
}

async function buildOverview(db) {
  const now = Date.now();
  const [payments, packs, discounts, savedAgg] = await Promise.all([
    loadReceivedPayments(db),
    loadActivePacks(db),
    db.discount.findMany({ where: liveWhere() }),
    db.discountRedemption.aggregate({ _sum: { savedCents: true }, _count: { _all: true } }),
  ]);

  let totalCents = 0;
  let last30Cents = 0;
  for (const t of payments) {
    const { amount, currency } = getInvoiceAmount(t);
    if (currency !== "EUR") continue;
    const cents = Math.round(amount * 100);
    totalCents += cents;
    if (now - new Date(t.createdAt).getTime() <= 30 * DAY_MS) last30Cents += cents;
  }

  const last = payments[0];
  const lastAmount = last ? getInvoiceAmount(last) : null;

  const customers = new Set();
  const packCounts = { auto_renew: 0, upgraded_pack: 0, god_pack: 0 };
  for (const p of packs) {
    customers.add(p.userId);
    // God Pack grants subsidiary packs without a subscription id; count only purchased packs.
    const isSubsidiary = !p.stripeSubscriptionId && p.type !== "god_pack" &&
      packs.some((g) => g.userId === p.userId && g.type === "god_pack");
    if (!isSubsidiary && packCounts[p.type] !== undefined) packCounts[p.type] += 1;
  }

  return {
    currency: "EUR",
    totalReceived: totalCents / 100,
    receivedLast30Days: last30Cents / 100,
    paymentsCount: payments.length,
    lastPayment: last
      ? {
          id: last.id,
          amount: lastAmount.amount,
          currency: lastAmount.currency,
          description: last.description,
          date: new Date(last.createdAt).toISOString(),
          user: last.user ? { id: last.user.id, username: last.user.username } : null,
        }
      : null,
    activeCustomers: customers.size,
    activeSubscriptions: packCounts,
    activeDiscounts: discounts.filter((d) => getDiscountState(d) === "active").length,
    redemptions: savedAgg._count._all,
    totalDiscounted: (savedAgg._sum.savedCents || 0) / 100,
  };
}

async function listAdminDiscounts(db, onlyActive = false) {
  const [discounts, savings] = await Promise.all([
    db.discount.findMany({ where: onlyActive ? liveWhere() : { deletedAt: null }, orderBy: { createdAt: "desc" } }),
    db.discountRedemption.groupBy({ by: ["discountId"], _sum: { savedCents: true } }),
  ]);
  const savedById = new Map(savings.map((s) => [s.discountId, s._sum.savedCents || 0]));
  return discounts
    .map((d) => serializeAdminDiscount({ ...d, totalSavedCents: savedById.get(d.id) || 0 }))
    .filter((d) => !onlyActive || d.state === "active");
}

function getBundlePrices(app) {
  return app.bundleManager?.getPrices?.() || {};
}

/** Pricing of every product a discount applies to. */
function priceTargets(app, discount) {
  const bundlePrices = getBundlePrices(app);
  const pricing = {};
  for (const target of parseTargets(discount.targets)) {
    if (target === "coins") {
      pricing.coins = COIN_PURCHASE_OPTIONS.map((pkg) => {
        const p = applyDiscount(discount, pkg.price_eur);
        return { amount: pkg.amount, price: p.originalPrice, finalPrice: p.finalPrice };
      });
    } else if (bundlePrices[target]) {
      const p = applyDiscount(discount, bundlePrices[target]);
      pricing[target] = { price: p.originalPrice, finalPrice: p.finalPrice };
    }
  }
  return pricing;
}

function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

function parseDateOrNull(value) {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  return new Date(value);
}

module.exports.HeliactylModule = HeliactylModule;
module.exports.load = async function (app, db) {
  const authz = createAuthz(db);

  const requireBilling = (perm) => async (req, res, next) => {
    if (!authz.hasUserSession(req)) return res.status(401).json({ error: "Not authenticated" });
    if (!(await authz.hasPermission(req, perm))) return res.status(403).json({ error: "Unauthorized" });
    next();
  };

  const authenticateApiKey = (req, res, next) => {
    const apiKey = settings.api?.client?.api?.code || "YOUR_API_KEY";
    const header = req.headers.authorization;
    if (!header || !header.startsWith("Bearer ")) {
      return res.status(401).json({ error: "Unauthorized: Missing API Key" });
    }
    if (apiKey === "YOUR_API_KEY" || !safeEqual(header.slice(7), apiKey)) {
      return res.status(403).json({ error: "Forbidden: Invalid API Key" });
    }
    next();
  };

  /**
   * Mirrors a discount to the Stripe Checkout promo code field.
   * Returns an error message instead of throwing so admin changes still succeed.
   */
  const syncStripe = async (discount, opts = {}) => {
    if (!discount.stripeCheckout && !discount.stripePromotionCodeId) return null;
    try {
      const productIds = app.bundleManager ? await app.bundleManager.getStripeProductIds() : {};
      const missing = parseTargets(discount.targets).filter((t) => BUNDLE_TARGETS.includes(t) && !productIds[t]);
      if (discount.stripeCheckout && missing.length > 0) {
        throw new Error("Stripe products are not available; check the Stripe secret key");
      }
      await syncStripePromotionCode(getStripe(), db, discount, productIds, opts);
      return null;
    } catch (err) {
      console.error(`[DISCOUNTS] Stripe promo code sync failed for ${discount.id}:`, err.message);
      return err.message || "Stripe sync failed";
    }
  };

  // Keeps Stripe promo codes in line with scheduled starts, expiry and usage limits.
  const reconcileStripe = async () => {
    const discounts = await db.discount.findMany({
      where: { deletedAt: null, OR: [{ stripeCheckout: true }, { stripePromotionCodeId: { not: null } }] },
    });
    for (const d of discounts) await syncStripe(d);
  };
  setInterval(() => { reconcileStripe().catch(() => {}); }, STRIPE_RECONCILE_MS).unref();

  // Dashboard redemptions shrink the remaining uses, so replace the Stripe promo code
  // (its max_redemptions cannot be edited) or deactivate it once exhausted.
  onRedemptionChange(async (discountId) => {
    const discount = await db.discount.findUnique({ where: { id: discountId } });
    if (!discount || discount.deletedAt) return;
    await syncStripe(discount, { recreate: discount.maxUses !== null });
  });

  const sendDiscountError = (res, err, fallback) => {
    if (err instanceof DiscountError) return res.status(err.status).json({ error: err.message, code: err.code });
    console.error(`[DISCOUNTS] ${fallback}:`, err);
    return res.status(500).json({ error: fallback });
  };

  // ── Admin: billing overview ───────────────────────────────────────────

  app.get("/api/admin/billing/overview", requireBilling("admin.billing.view"), validate(schemas.emptyPayload, "query"), async (req, res) => {
    try {
      res.json(await buildOverview(db));
    } catch (err) {
      sendDiscountError(res, err, "Failed to load billing overview");
    }
  });

  app.get("/api/admin/billing/invoices", requireBilling("admin.billing.view"), validate(schemas.adminInvoicesQuery, "query"), async (req, res) => {
    try {
      // Express 5 exposes req.query as a getter, so read the coerced values from the schema.
      const { page, perPage, search } = schemas.adminInvoicesQuery.parse(req.query);
      // Same keys isInvoiceTransaction checks, filtered and paginated in the database.
      const where = {
        type: "purchase",
        OR: [
          { details: { contains: '"amount_eur"' } },
          { details: { contains: '"amount_usd"' } },
          { details: { contains: '"package_amount"' } },
          { details: { contains: '"bundle"' } },
        ],
      };
      if (search) {
        where.AND = [{
          OR: [
            { id: { contains: search } },
            { description: { contains: search } },
            { user: { username: { contains: search } } },
            { user: { email: { contains: search } } },
          ],
        }];
      }
      const [total, rows] = await Promise.all([
        db.transaction.count({ where }),
        db.transaction.findMany({
          where,
          orderBy: { createdAt: "desc" },
          skip: (page - 1) * perPage,
          take: perPage,
          include: { user: { select: userSummarySelect } },
        }),
      ]);
      const invoices = rows
        .filter((t) => isInvoiceTransaction(t))
        .map((t) => ({
          ...toInvoice(t),
          paymentMethod: parseDetails(t).payment_method || null,
          received: isReceivedPayment(t),
          user: t.user ? { id: t.user.id, username: t.user.username, email: t.user.email } : null,
        }));
      res.json({
        invoices,
        pagination: { page, perPage, total, totalPages: Math.max(1, Math.ceil(total / perPage)) },
      });
    } catch (err) {
      sendDiscountError(res, err, "Failed to load invoices");
    }
  });

  app.get("/api/admin/billing/invoices/:transactionId/download", requireBilling("admin.billing.view"), validate(schemas.transactionIdParam, "params"), async (req, res) => {
    try {
      const transaction = await db.transaction.findUnique({ where: { id: String(req.params.transactionId) } });
      if (!transaction || !isInvoiceTransaction(transaction)) return res.status(404).json({ error: "Invoice not found" });
      const user = await db.user.findUnique({ where: { id: transaction.userId } });
      if (!user) return res.status(404).json({ error: "User not found" });

      const pdf = Buffer.from(await new InvoiceGenerator().generateInvoice(transaction, user));
      const invoiceId = transaction.id.substring(0, 13).toUpperCase();
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="invoice-${invoiceId}.pdf"`);
      res.setHeader("Content-Length", pdf.length);
      res.send(pdf);
    } catch (err) {
      sendDiscountError(res, err, "Failed to generate invoice");
    }
  });

  app.get("/api/admin/billing/subscribers", requireBilling("admin.billing.view"), validate(schemas.emptyPayload, "query"), async (req, res) => {
    try {
      const [packs, payments] = await Promise.all([loadActivePacks(db), loadReceivedPayments(db)]);
      const spentByUser = new Map();
      for (const t of payments) {
        const { amount, currency } = getInvoiceAmount(t);
        if (currency === "EUR") spentByUser.set(t.userId, (spentByUser.get(t.userId) || 0) + amount);
      }
      const byUser = new Map();
      for (const p of packs) {
        if (!p.user) continue;
        const entry = byUser.get(p.userId) || {
          user: { id: p.user.id, username: p.user.username, email: p.user.email },
          packs: [],
          since: p.startedAt,
          nextRenewal: p.expiresAt,
        };
        const hasGod = packs.some((g) => g.userId === p.userId && g.type === "god_pack");
        if (!(hasGod && p.type !== "god_pack" && !p.stripeSubscriptionId)) {
          entry.packs.push({ type: p.type, expiresAt: p.expiresAt.toISOString(), autoRenewing: Boolean(p.stripeSubscriptionId) });
        }
        if (p.startedAt < entry.since) entry.since = p.startedAt;
        if (p.expiresAt < entry.nextRenewal) entry.nextRenewal = p.expiresAt;
        byUser.set(p.userId, entry);
      }
      const subscribers = [...byUser.values()]
        .map((s) => ({
          ...s,
          since: s.since.toISOString(),
          nextRenewal: s.nextRenewal.toISOString(),
          totalSpent: roundEur(spentByUser.get(s.user.id) || 0),
        }))
        .sort((a, b) => b.totalSpent - a.totalSpent);
      res.json({ subscribers });
    } catch (err) {
      sendDiscountError(res, err, "Failed to load subscribers");
    }
  });

  // ── Admin: discounts CRUD ─────────────────────────────────────────────

  app.get("/api/admin/billing/discounts", requireBilling("admin.billing.view"), validate(schemas.emptyPayload, "query"), async (req, res) => {
    try {
      res.json({ discounts: await listAdminDiscounts(db) });
    } catch (err) {
      sendDiscountError(res, err, "Failed to load discounts");
    }
  });

  app.post("/api/admin/billing/discounts", adminWriteRateLimit, requireBilling("admin.billing.manage"), validate(schemas.discountCreate), async (req, res) => {
    try {
      const body = req.body;
      const code = normalizeCode(body.code);
      const startsAt = parseDateOrNull(body.startsAt) || new Date();
      const expiresAt = parseDateOrNull(body.expiresAt) || null;
      if (expiresAt && expiresAt <= startsAt) {
        return res.status(400).json({ error: "The end date must be after the start date", code: "INVALID_DATES" });
      }
      if (code && (await db.discount.findUnique({ where: { code } }))) {
        return res.status(409).json({ error: "This promo code already exists", code: "DISCOUNT_CODE_TAKEN" });
      }
      const actor = authz.getSessionUser(req);
      const discount = await db.discount.create({
        data: {
          name: body.name,
          description: body.description || null,
          code,
          type: body.type,
          value: body.value,
          targets: JSON.stringify([...new Set(body.targets)].filter((t) => DISCOUNT_TARGETS.includes(t))),
          maxUses: body.maxUses ?? null,
          newUsersOnly: body.newUsersOnly,
          showPublicly: body.showPublicly,
          stripeCheckout: body.stripeCheckout,
          startsAt,
          expiresAt,
          createdById: actor?.id || null,
        },
      });
      log("discount_created", `**${actor?.username || "admin"}** created discount **${discount.name}**${code ? ` (code \`${code}\`)` : " (automatic)"}`);
      const stripeSyncError = await syncStripe(discount);
      res.status(201).json({ discount: serializeAdminDiscount({ ...discount, totalSavedCents: 0 }), stripeSyncError });
    } catch (err) {
      sendDiscountError(res, err, "Failed to create discount");
    }
  });

  app.patch("/api/admin/billing/discounts/:id", adminWriteRateLimit, requireBilling("admin.billing.manage"), validate(schemas.discountIdParam, "params"), validate(schemas.discountUpdate), async (req, res) => {
    try {
      const existing = await db.discount.findUnique({ where: { id: req.params.id } });
      if (!existing || existing.deletedAt) return res.status(404).json({ error: "Discount not found" });

      const data = {};
      for (const key of ["name", "description", "maxUses", "newUsersOnly", "showPublicly", "isActive", "stripeCheckout"]) {
        if (req.body[key] !== undefined) data[key] = req.body[key];
      }
      const expiresAt = parseDateOrNull(req.body.expiresAt);
      if (expiresAt !== undefined) {
        if (expiresAt && expiresAt <= existing.startsAt) {
          return res.status(400).json({ error: "The end date must be after the start date", code: "INVALID_DATES" });
        }
        data.expiresAt = expiresAt;
      }
      if (data.maxUses !== undefined && data.maxUses !== null && data.maxUses < existing.usedCount) {
        return res.status(400).json({ error: `Usage limit cannot be lower than current uses (${existing.usedCount})`, code: "INVALID_MAX_USES" });
      }
      if ((data.stripeCheckout ?? existing.stripeCheckout) && !canUseOnStripeCheckout({ ...existing, ...data })) {
        return res.status(400).json({ error: "Only promo codes for subscription packs that are open to all customers can be used on the Stripe payment page", code: "STRIPE_CHECKOUT_UNSUPPORTED" });
      }
      const updateWhere = {
        id: existing.id,
        ...(data.maxUses !== undefined && data.maxUses !== null ? { usedCount: { lte: data.maxUses } } : {}),
      };
      const updated = await db.discount.updateMany({ where: updateWhere, data });
      if (updated.count !== 1) {
        const latest = await db.discount.findUnique({ where: { id: existing.id } });
        return res.status(409).json({
          error: `Usage limit cannot be lower than current uses (${latest?.usedCount ?? existing.usedCount})`,
          code: "INVALID_MAX_USES",
        });
      }
      const discount = await db.discount.findUnique({ where: { id: existing.id } });
      // Stripe cannot edit the end date or usage limit of a promo code, so replace it.
      const recreate = (data.expiresAt !== undefined && String(data.expiresAt) !== String(existing.expiresAt)) ||
        (data.maxUses !== undefined && data.maxUses !== existing.maxUses);
      const stripeSyncError = await syncStripe(discount, { recreate });
      const saved = await db.discountRedemption.aggregate({ where: { discountId: discount.id }, _sum: { savedCents: true } });
      res.json({ discount: serializeAdminDiscount({ ...discount, totalSavedCents: saved._sum.savedCents || 0 }), stripeSyncError });
    } catch (err) {
      sendDiscountError(res, err, "Failed to update discount");
    }
  });

  app.delete("/api/admin/billing/discounts/:id", adminWriteRateLimit, requireBilling("admin.billing.manage"), validate(schemas.discountIdParam, "params"), async (req, res) => {
    try {
      const existing = await db.discount.findUnique({ where: { id: req.params.id } });
      if (!existing || existing.deletedAt) return res.status(404).json({ error: "Discount not found" });
      if (existing.stripePromotionCodeId) {
        const stripeSyncError = await syncStripe({ ...existing, stripeCheckout: false });
        if (stripeSyncError) {
          return res.status(502).json({ error: `Could not disable the Stripe promo code: ${stripeSyncError}`, code: "STRIPE_SYNC_FAILED" });
        }
      }
      // Soft delete: redemption history stays for revenue figures and new-customer checks.
      // The code is freed so it can be reused by a new discount.
      await db.discount.update({
        where: { id: existing.id },
        data: { deletedAt: new Date(), isActive: false, stripeCheckout: false, code: null },
      });
      if (existing.stripeCouponId) {
        // Stops open checkout sessions from redeeming the coupon; applied discounts are unaffected.
        try { await getStripe().coupons.del(existing.stripeCouponId); } catch (e) {
          console.error(`[DISCOUNTS] Could not delete Stripe coupon ${existing.stripeCouponId}:`, e.message);
        }
      }
      const actor = authz.getSessionUser(req);
      log("discount_deleted", `**${actor?.username || "admin"}** deleted discount **${existing.name}**`);
      res.json({ success: true });
    } catch (err) {
      sendDiscountError(res, err, "Failed to delete discount");
    }
  });

  // ── Customers: public promotions and promo code quotes ────────────────

  app.get("/api/v5/promotions", validate(schemas.emptyPayload, "query"), async (req, res) => {
    try {
      const userId = authz.getSessionUser(req)?.id || null;
      const live = await db.discount.findMany({ where: { ...liveWhere(), showPublicly: true }, orderBy: { createdAt: "desc" } });
      const eligibility = {};
      const promotions = [];
      for (const d of live) {
        if (getDiscountState(d) !== "active") continue;
        const err = await checkEligibility(db, d, userId, null, eligibility);
        promotions.push({
          ...serializePublicDiscount(d),
          eligible: !err,
          ineligibleReason: err ? err.code : null,
          pricing: priceTargets(app, d),
        });
      }

      // Best automatic promotion per bundle for the current visitor.
      const bundlePrices = getBundlePrices(app);
      const bundles = {};
      for (const target of BUNDLE_TARGETS) {
        const price = bundlePrices[target];
        if (!price) continue;
        const discount = await resolveDiscount(db, { userId, target, priceEur: price });
        const pricing = discount ? applyDiscount(discount, price) : null;
        bundles[target] = {
          price,
          finalPrice: pricing ? pricing.finalPrice : price,
          discount: discount ? serializePublicDiscount(discount) : null,
        };
      }

      res.json({ promotions, bundles });
    } catch (err) {
      sendDiscountError(res, err, "Failed to load promotions");
    }
  });

  app.post("/api/v5/discounts/quote", validate(schemas.discountQuote), async (req, res) => {
    try {
      if (!authz.hasUserSession(req)) return res.status(401).json({ error: "Not authenticated" });
      const userId = authz.getSessionUser(req).id;
      const code = normalizeCode(req.body.code);
      const discount = await db.discount.findUnique({ where: { code } });
      if (!discount) throw new DiscountError("Invalid promo code", "DISCOUNT_NOT_FOUND", 404);
      const err = await checkEligibility(db, discount, userId, null);
      if (err) throw err;
      res.json({ valid: true, discount: serializePublicDiscount(discount), pricing: priceTargets(app, discount) });
    } catch (err) {
      sendDiscountError(res, err, "Failed to check promo code");
    }
  });

  // ── API v5 (Bearer API key) ───────────────────────────────────────────

  app.post("/api/v5/discounts/list", authenticateApiKey, validate(schemas.apiV5DiscountList), async (req, res) => {
    try {
      const onlyActive = req.body?.status === "active";
      res.json({ discounts: await listAdminDiscounts(db, onlyActive) });
    } catch (err) {
      sendDiscountError(res, err, "Failed to load discounts");
    }
  });

  app.post("/api/v5/finance/overview", authenticateApiKey, validate(schemas.emptyPayload), async (req, res) => {
    try {
      const overview = await buildOverview(db);
      res.json({ ...overview, discounts: await listAdminDiscounts(db, true) });
    } catch (err) {
      sendDiscountError(res, err, "Failed to load billing overview");
    }
  });
};
