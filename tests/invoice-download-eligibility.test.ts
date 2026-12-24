import assert from "node:assert/strict";
import { mock } from "node:test";
import { once } from "node:events";
import express from "express";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import loadConfig, { closeConfigWatchers } from "../handlers/config.ts";
import { load as loadBilling } from "../modules/billing.ts";
import InvoiceGenerator from "../modules/invoice.ts";

interface Row {
  id: string;
  userId: string;
  type: string;
  amount: number;
  description: string;
  details: string | null;
  createdAt: Date;
}

function row(id: string, type: string, amount: number, details: object | null, userId = "bob"): Row {
  return {
    id,
    userId,
    type,
    amount,
    description: `Row ${id}`,
    details: details ? JSON.stringify(details) : null,
    createdAt: new Date("2026-12-13T12:00:00Z"),
  };
}

const purchases = [
  row("tx-coins", "purchase", 500, { package_amount: 500, price_eur: 4.99, currency: "EUR" }),
  row("tx-credit-eur", "purchase", 1200, { amount_eur: 12, currency: "EUR" }),
  row("tx-credit-usd", "purchase", 1300, { amount_usd: 13, currency: "USD" }),
  row("tx-bundle", "purchase", 999, { bundle: "god_pack", price_eur: 9.99, currency: "EUR" }),
];
const nonInvoices = [
  row("tx-transfer-in", "transfer_in", 4200, null),
  row("tx-transfer-out", "transfer_out", -4200, null),
  row("tx-resource", "resource_purchase", -300, { resource: "ram", amount: 2 }),
  row("tx-untyped-purchase", "purchase", 4200, {}),
];
const foreign = row("tx-foreign", "purchase", 1200, { amount_eur: 12, currency: "EUR" }, "alice");
const rows = [...purchases, ...nonInvoices, foreign];

const db = {
  transaction: {
    async findUnique({ where }: { where: { id: string } }) {
      return rows.find((r) => r.id === where.id) ?? null;
    },
    async findMany({ where }: { where: { userId: string } }) {
      return rows.filter((r) => r.userId === where.userId);
    },
  },
  user: {
    async findUnique({ where }: { where: { id: string } }) {
      return { id: where.id, username: where.id, email: `${where.id}@example.com` };
    },
  },
} as unknown as PrismaClient;

loadConfig("./config.toml").logging = { status: false };

// Return the rendered HTML in place of the PDF so no browser is needed.
const renderer = InvoiceGenerator.prototype as unknown as { _htmlToPdf(html: string): Promise<Buffer> };
const render = mock.method(renderer, "_htmlToPdf", async (html: string) => Buffer.from(html));

const app = express();
app.use((req, _res, next) => {
  Object.assign(req, { session: { userinfo: { id: "bob" } } });
  next();
});
await loadBilling(app, db);
const server = app.listen(0, "127.0.0.1");

try {
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}/api/v5/billing/invoices`;

  const list = (await (await fetch(base)).json()) as { invoices: { id: string }[] };
  assert.deepEqual(list.invoices.map((i) => i.id), purchases.map((r) => r.id));

  for (const { id } of nonInvoices) {
    const response = await fetch(`${base}/${id}/download`);
    assert.equal(response.status, 404, `${id} must not produce an invoice`);
    assert.deepEqual(await response.json(), { error: "Invoice not found" });
  }
  assert.equal(render.mock.callCount(), 0);
  console.log("PASS: coin transfers and other non-invoice transactions return 404");

  const totals = new Map([
    ["tx-coins", "4.99 EUR"],
    ["tx-credit-eur", "12.00 EUR"],
    ["tx-credit-usd", "13.00 USD"],
    ["tx-bundle", "9.99 EUR"],
  ]);
  for (const { id } of list.invoices) {
    const response = await fetch(`${base}/${id}/download`);
    assert.equal(response.status, 200, `${id} is listed and must download`);
    assert.equal(response.headers.get("content-type"), "application/pdf");
    const total = totals.get(id);
    assert.ok(total);
    assert.ok((await response.text()).includes(`<span>${total}</span>`), `${id} total`);
  }
  assert.equal((await fetch(`${base}/${foreign.id}/download`)).status, 403);
  assert.equal((await fetch(`${base}/tx-missing/download`)).status, 404);
  console.log("PASS: every listed invoice downloads with its paid total; ownership is still enforced");

  const generator = new InvoiceGenerator();
  const bob = { username: "bob", email: "bob@example.com" };
  for (const transaction of nonInvoices) {
    await assert.rejects(generator.generateInvoice(transaction, bob), /not an invoiceable purchase/);
  }
  console.log("PASS: the generator refuses transactions that carry no monetary purchase");
} finally {
  server.close();
  await once(server, "close");
  mock.restoreAll();
  await closeConfigWatchers();
}
