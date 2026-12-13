import assert from "node:assert/strict";
import { mock } from "node:test";
import { once } from "node:events";
import express from "express";
import type { Request } from "express";
import type Stripe from "stripe";
import type { PrismaClient, Transaction } from "../generated/sqlite-client/index.js";
import loadConfig, { closeConfigWatchers } from "../handlers/config.ts";
import { getStripe } from "../handlers/stripe.ts";
import { CreditFulfillmentError, fulfillCreditPurchase } from "../handlers/creditFulfillment.ts";
import { load as loadBundles } from "../modules/bundles.ts";
import { load as loadBilling } from "../modules/billing.ts";

type NewTransaction = Omit<Transaction, "id" | "createdAt">;

function createDatabase() {
  const records = new Map<string, Transaction>();
  const balances = new Map([["user-1", 0], ["user-2", 0]]);
  let queue = Promise.resolve();
  let duplicateAttempts = 0;
  let failUpdate = false;
  let conflicts = 0;
  const db = {
    transaction: {
      async findUnique({ where }: { where: { externalId: string } }) {
        return records.get(where.externalId) || null;
      },
    },
    async $transaction<T>(callback: (tx: {
      transaction: { create(args: { data: NewTransaction }): Promise<Transaction> };
      user: { update(args: { where: { id: string }; data: { creditUsd: { increment: number } } }): Promise<void> };
    }) => Promise<T>): Promise<T> {
      const previous = queue;
      let release = () => {};
      queue = new Promise<void>((resolve) => { release = resolve; });
      await previous;
      let pending: Transaction | undefined;
      let balance: { userId: string; value: number } | undefined;
      try {
        if (conflicts > 0) {
          conflicts -= 1;
          throw Object.assign(new Error("Serialization conflict"), { code: "P2034" });
        }
        const result = await callback({
          transaction: {
            async create({ data }) {
              assert.ok(data.externalId);
              if (records.has(data.externalId)) {
                duplicateAttempts += 1;
                throw Object.assign(new Error("Unique externalId"), { code: "P2002" });
              }
              pending = { ...data, id: `tx-${records.size}`, createdAt: new Date("2026-12-13T12:00:00Z") };
              return pending;
            },
          },
          user: {
            async update({ where, data }) {
              if (failUpdate || !balances.has(where.id)) throw new Error("User update failed");
              balance = { userId: where.id, value: (balances.get(where.id) || 0) + data.creditUsd.increment };
            },
          },
        });
        if (pending?.externalId) records.set(pending.externalId, pending);
        if (balance) balances.set(balance.userId, balance.value);
        return result;
      } finally {
        release();
      }
    },
  };
  return {
    db: db as unknown as PrismaClient,
    records,
    balances,
    get duplicateAttempts() { return duplicateAttempts; },
    failUpdate(value: boolean) { failUpdate = value; },
    conflictOnce() { conflicts = 1; },
  };
}

function checkout(id: string, overrides: Partial<Stripe.Checkout.Session> = {}): Stripe.Checkout.Session {
  return {
    id,
    object: "checkout.session",
    mode: "payment",
    payment_status: "paid",
    amount_total: 1234,
    currency: "eur",
    metadata: { type: "credit_purchase", userId: "user-1", amount_eur: "12.34", amount: "12.34", currency: "EUR" },
    payment_intent: "pi-credit",
    customer_details: { name: "Alex Example" },
    ...overrides,
  } as Stripe.Checkout.Session;
}

async function main() {
  const stripe = getStripe();
  const sessions = new Map<string, Stripe.Checkout.Session>();
  const secret = "whsec_credit_fulfillment_test";
  const settings = loadConfig("./config.toml");
  const stripeConfig = settings.api?.client?.stripe as { webhook_secret: string };
  const previousSecret = stripeConfig.webhook_secret;
  stripeConfig.webhook_secret = secret;
  settings.logging = { status: false };
  mock.method(stripe.checkout.sessions, "retrieve", async (id: string) => {
    const session = sessions.get(id);
    assert.ok(session);
    return session;
  });
  mock.method(stripe.paymentIntents, "retrieve", async () => ({
    payment_method: { type: "card", card: { brand: "visa", wallet: { type: "apple_pay" } } },
  }));

  const database = createDatabase();
  const app = express();
  app.use(express.json({ verify(req, _res, buffer) { (req as Request & { rawBody: Buffer }).rawBody = buffer; } }));
  app.use((req, _res, next) => {
    if (req.headers["x-test-user"]) {
      Object.assign(req, { session: { userinfo: { id: req.headers["x-test-user"] } } });
    }
    next();
  });
  loadBundles(app, database.db);
  await loadBilling(app, database.db);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;

  const webhook = async (session: Stripe.Checkout.Session, type = "checkout.session.completed", validSignature = true) => {
    const payload = JSON.stringify({ id: `evt-${session.id}`, object: "event", type, data: { object: session } });
    return fetch(`${base}/api/bundles/stripe-webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "stripe-signature": stripe.webhooks.generateTestHeaderString({ payload, secret: validSignature ? secret : "wrong-secret" }),
      },
      body: payload,
    });
  };
  const fallback = async (session: Stripe.Checkout.Session, userId = "user-1") => {
    sessions.set(session.id, session);
    return fetch(`${base}/api/v5/billing/verify-checkout?session_id=${session.id}`, { headers: { "x-test-user": userId } });
  };

  try {
    const session = checkout("cs-no-browser-return");
    assert.equal((await webhook(session, "checkout.session.completed", false)).status, 400);
    assert.equal(database.records.size, 0);
    assert.equal((await webhook(session)).status, 200);
    assert.equal(database.balances.get("user-1"), 12.34);
    assert.equal(database.records.size, 1);
    const details: unknown = JSON.parse(database.records.get(session.id)?.details || "{}");
    assert.deepEqual(details, {
      checkout_session: session.id, amount_eur: 12.34, amount: 12.34, currency: "EUR",
      first_name: "Alex", last_name: "Example", payment_method: "Apple Pay", item_type: "credit", quantity: 1, unit_price: 12.34,
    });
    assert.equal((await webhook(session)).status, 200);
    assert.equal((await webhook(session, "checkout.session.async_payment_succeeded")).status, 200);
    const firstReturn = await fallback(session);
    assert.equal(firstReturn.status, 200);
    assert.deepEqual(await firstReturn.json(), {
      success: true,
      transaction: { id: session.id, amount_eur: 12.34, currency: "EUR", date: "2026-12-13T12:00:00.000Z", status: "completed", method: "Apple Pay" },
    });
    assert.equal((await fallback(session)).status, 200);
    assert.equal((await fallback(session, "user-2")).status, 403);
    assert.equal(database.records.size, 1);
    assert.equal(database.balances.get("user-1"), 12.34);
    console.log("PASS: signed webhook credits without browser return; retries and browser returns succeed once; ownership remains enforced");

    const delayed = checkout("cs-delayed", { payment_status: "unpaid" });
    assert.equal((await webhook(delayed)).status, 200);
    assert.equal(database.records.size, 1);
    assert.equal((await webhook({ ...delayed, payment_status: "paid" }, "checkout.session.async_payment_succeeded")).status, 200);
    assert.equal(database.records.size, 2);

    const concurrent = checkout("cs-concurrent");
    const results = await Promise.all([webhook(concurrent), fallback(concurrent), fallback(concurrent)]);
    assert.deepEqual(results.map((result) => result.status), [200, 200, 200]);
    assert.equal(database.records.size, 3);
    assert.ok(Math.abs((database.balances.get("user-1") || 0) - 37.02) < 0.000001);

    const raced = createDatabase();
    const racedResults = await Promise.all([
      fulfillCreditPurchase(raced.db, concurrent),
      fulfillCreditPurchase(raced.db, concurrent, "user-1"),
    ]);
    assert.equal(racedResults.filter((result) => result.credited).length, 1);
    assert.equal(raced.duplicateAttempts, 1);
    assert.equal(raced.balances.get("user-1"), 12.34);
    console.log("PASS: delayed payment and concurrent webhook/browser fallback credit once through unique-key conflict handling");

    const invalid: Array<Partial<Stripe.Checkout.Session>> = [
      { payment_status: "unpaid" }, { payment_status: "no_payment_required" }, { mode: "subscription" },
      { metadata: { ...session.metadata, type: "bundle_purchase" } },
      { metadata: { ...session.metadata, userId: "" } },
      { metadata: { ...session.metadata, currency: "USD" } },
      { metadata: { ...session.metadata, amount: "12.34junk" } },
      { metadata: { ...session.metadata, amount_eur: "999" } },
      { metadata: { ...session.metadata, amount_usd: "12.34" } },
      { amount_total: null }, { amount_total: 0 }, { amount_total: -1 }, { amount_total: 12.34 },
      { amount_total: Number.MAX_SAFE_INTEGER + 1 }, { amount_total: 1235 },
      { currency: null }, { currency: "jpy" },
    ];
    for (const [index, overrides] of invalid.entries()) {
      const bad = checkout(`cs-invalid-${index}`, overrides);
      await assert.rejects(fulfillCreditPurchase(database.db, bad), CreditFulfillmentError);
      assert.equal((await fallback(bad)).status, bad.metadata?.userId === "user-1" ? 400 : 403);
    }
    assert.equal((await webhook(checkout("cs-wrong-type", { metadata: { type: "something_else" } }))).status, 200);
    assert.equal((await webhook(checkout("cs-bad-total", { amount_total: 9000 }))).status, 400);
    assert.equal(database.records.size, 3);
    assert.equal(database.balances.get("user-2"), 0);
    console.log("PASS: unpaid, wrong type, user, currency, malformed amount and mismatched paid totals never credit");

    const browserFirst = checkout("cs-browser-first");
    assert.equal((await fallback(browserFirst)).status, 200);
    assert.equal((await webhook(browserFirst)).status, 200);
    assert.equal(database.records.size, 4);
    assert.ok(Math.abs((database.balances.get("user-1") || 0) - 49.36) < 0.000001);
    const tos = await fetch(`${base}/api/v5/billing/checkout`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-user": "user-1" },
      body: JSON.stringify({ amount_eur: 12.34 }),
    });
    assert.equal(tos.status, 400);
    assert.deepEqual(await tos.json(), {
      error: "Terms of Service acceptance is required before making a purchase", code: "TOS_NOT_ACCEPTED",
    });
    console.log("PASS: browser-first fallback remains supported and checkout ToS gate remains mandatory");

    const atomic = createDatabase();
    const atomicSession = checkout("cs-atomic");
    atomic.failUpdate(true);
    await assert.rejects(fulfillCreditPurchase(atomic.db, atomicSession), /User update failed/);
    assert.equal(atomic.records.size, 0);
    assert.equal(atomic.balances.get("user-1"), 0);
    atomic.failUpdate(false);
    atomic.conflictOnce();
    assert.equal((await fulfillCreditPurchase(atomic.db, atomicSession)).credited, true);
    assert.equal(atomic.records.size, 1);
    const usd = checkout("cs-usd", {
      currency: "usd", metadata: { userId: "user-1", type: "credit_purchase", amount_usd: "12.34", currency: "USD" },
    });
    assert.equal((await fulfillCreditPurchase(atomic.db, usd)).transaction.amount_usd, 12.34);
    assert.equal(atomic.records.get(usd.id)?.description, "Credit Top-up ($12.34)");
    const unknownUser = checkout("cs-unknown-user", { metadata: { ...session.metadata, userId: "missing-user" } });
    await assert.rejects(fulfillCreditPurchase(atomic.db, unknownUser), /User update failed/);
    assert.equal(atomic.records.has(unknownUser.id), false);
    console.log("PASS: failed balance update rolls back ledger; serialization conflict retries; USD receipt fields preserved");
  } finally {
    server.close();
    await once(server, "close");
    stripeConfig.webhook_secret = previousSecret;
    mock.restoreAll();
    await closeConfigWatchers();
  }
}

await main();
