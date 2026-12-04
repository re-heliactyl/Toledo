import fs from "node:fs";
import path from "node:path";
import type { Application } from "express";
import type { Browser, HTTPRequest } from "puppeteer-core";
import loadConfig from "../handlers/config.ts";
import type { PrismaClient } from "../generated/sqlite-client/index.js";

const settings = loadConfig("./config.toml");

export const HeliactylModule = {
  name: "Invoice Generator",
  version: "1.1.1",
  api_level: 4,
  target_platform: "11.0.0",
  description: "PDF invoice generation for billing module",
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
  tags: ["billing", "invoices"],
  license: "MIT",
};

export interface InvoiceDiscountDetails {
  name?: string | null;
  code?: string | null;
  saved_eur?: number | string | null;
  [key: string]: unknown;
}

export interface InvoiceTransactionDetails {
  currency?: string;
  amount_eur?: number | string;
  amount_usd?: number | string;
  price_eur?: number | string;
  price_usd?: number | string;
  package_amount?: number;
  bundle?: string;
  name?: string;
  resource?: string;
  amount?: number;
  payment_method?: string;
  first_name?: string;
  last_name?: string;
  discount?: InvoiceDiscountDetails | null;
  [key: string]: unknown;
}

export interface InvoiceTransactionInput {
  id: string;
  amount: number;
  description?: string | null;
  details?: string | InvoiceTransactionDetails | null;
  createdAt: Date | string | number;
}

export interface InvoiceUserInput {
  username?: string | null;
  email: string;
}

interface SellerConfig {
  business_name?: string;
  address?: string;
  postal_code?: string;
  city?: string;
  country?: string;
  phone?: string;
  vat_number?: string;
  siret_number?: string;
}

interface BillingSettings {
  seller?: SellerConfig;
  vat_rate?: number;
}

interface ItemInfo {
  description: string;
  quantity: number;
  paidAmount: number;
  itemType: "coins" | "credit" | "resource" | "bundle";
  currency: string;
}

interface BuildHtmlParams {
  seller: SellerConfig;
  logo: string;
  vatRate: number;
  firstName: string;
  lastName: string;
  email: string;
  invoiceId: string;
  invoiceDate: Date;
  paymentMethod: string;
  description: string;
  quantity: number;
  unitPrice: number;
  subtotal: number;
  vatAmount: number;
  total: number;
  itemType: ItemInfo["itemType"];
  fmt: (n: number) => string;
  currency?: string;
}

type PuppeteerModule = typeof import("puppeteer-core");

let puppeteerMod: PuppeteerModule | null = null;

async function getPuppeteer(): Promise<PuppeteerModule> {
  if (!puppeteerMod) {
    puppeteerMod = await import("puppeteer-core");
  }
  return puppeteerMod;
}

function resolveBrowserExecutablePath(): string {
  const envPath =
    process.env.CHROME_PATH?.trim() || process.env.PUPPETEER_EXECUTABLE_PATH?.trim();

  if (envPath) {
    if (fs.existsSync(envPath)) {
      return envPath;
    }
    throw new Error(
      `Configured browser executable not found at "${envPath}" (from CHROME_PATH / PUPPETEER_EXECUTABLE_PATH). ` +
        "Install Chrome/Chromium or update the environment variable for PDF invoice generation.",
    );
  }

  const candidates: string[] = [];

  if (process.platform === "linux") {
    candidates.push(
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/snap/bin/chromium",
      "/usr/bin/microsoft-edge",
      "/usr/bin/microsoft-edge-stable",
    );
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    );
  } else if (process.platform === "win32") {
    const roots = [
      process.env.PROGRAMFILES,
      process.env["PROGRAMFILES(X86)"],
      process.env.LOCALAPPDATA,
    ].filter((dir): dir is string => Boolean(dir));

    for (const root of roots) {
      candidates.push(
        path.join(root, "Google", "Chrome", "Application", "chrome.exe"),
        path.join(root, "Chromium", "Application", "chrome.exe"),
        path.join(root, "Microsoft", "Edge", "Application", "msedge.exe"),
        path.join(root, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      );
    }
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    "No Chrome/Chromium/Edge executable found for PDF invoice generation. " +
      "Install system Chromium/Chrome or set CHROME_PATH or PUPPETEER_EXECUTABLE_PATH.",
  );
}

export async function load(_app?: Application, _db?: PrismaClient): Promise<void> {}

class InvoiceGenerator {
  static HeliactylModule = HeliactylModule;
  static load = load;

  /**
   * Generate a PDF invoice for a given transaction.
   */
  async generateInvoice(
    transaction: InvoiceTransactionInput,
    user: InvoiceUserInput,
  ): Promise<Buffer> {
    const details: InvoiceTransactionDetails =
      typeof transaction.details === "string"
        ? (JSON.parse(transaction.details) as InvoiceTransactionDetails)
        : transaction.details || {};

    const billingCfg = settings.billing as BillingSettings | undefined;
    const seller: SellerConfig = billingCfg?.seller || {};
    const vatRate = billingCfg?.vat_rate ?? 20.0;
    const logo = typeof settings.website?.logo === "string" ? settings.website.logo : "";

    // Determine what was purchased and what the customer actually paid
    const { description, quantity, paidAmount, itemType, currency } = this._getItemInfo(
      transaction,
      details,
    );

    // The paid amount is the total including VAT (EU B2C norm)
    const vatFactor = 1 + vatRate / 100;
    const total = paidAmount;
    const subtotal = itemType === "resource" ? 0 : vatFactor > 0 ? total / vatFactor : total;
    const vatAmount = itemType === "resource" ? 0 : total - subtotal;
    const unitPrice = quantity > 0 ? subtotal / quantity : subtotal;

    // Payment method
    const paymentMethod = details.payment_method || "Credit card";

    // User name
    const firstName = details.first_name || user.username || "";
    const lastName = details.last_name || "";

    // Invoice date = transaction creation date
    const invoiceDate = new Date(transaction.createdAt);
    const invoiceId = transaction.id.substring(0, 13).toUpperCase();

    // Format numbers
    const fmt = (n: number): string => n.toFixed(2);

    const html = this._buildHtml({
      seller,
      logo,
      vatRate,
      firstName,
      lastName,
      email: user.email,
      invoiceId,
      invoiceDate,
      paymentMethod,
      description,
      quantity,
      unitPrice,
      subtotal,
      vatAmount,
      total,
      itemType,
      fmt,
      currency,
    });

    return await this._htmlToPdf(html);
  }

  private _getItemInfo(
    transaction: InvoiceTransactionInput,
    details: InvoiceTransactionDetails,
  ): ItemInfo {
    let description = transaction.description || "Purchase";
    let quantity = 1;
    let paidAmount = 0;
    let itemType: ItemInfo["itemType"] = "credit";
    const currency = (
      details.currency ||
      (details.amount_usd !== undefined || details.price_usd !== undefined ? "USD" : "EUR")
    ).toUpperCase();

    if (details.package_amount) {
      // Coin purchase — details.price_eur is the total paid (incl. VAT)
      quantity = details.package_amount;
      paidAmount =
        details.price_eur !== undefined
          ? Number(details.price_eur)
          : details.price_usd !== undefined
            ? Number(details.price_usd)
            : 0;
      description = `Purchase of ${details.package_amount} Coins`;
      itemType = "coins";
    } else if (details.amount_eur !== undefined || details.amount_usd !== undefined) {
      // Credit top-up — details.amount_eur is the total paid (incl. VAT)
      quantity = 1;
      paidAmount =
        details.amount_eur !== undefined
          ? Number(details.amount_eur)
          : Number(details.amount_usd);
      description =
        currency === "USD"
          ? "Credit Top-up ($" + paidAmount + ")"
          : "Credit Top-up (" + paidAmount + " €)";
      itemType = "credit";
    } else if (details.resource) {
      // Store purchase with coins — no real money, no VAT
      quantity = details.amount || 1;
      paidAmount = 0;
      description = `Resource Purchase: ${details.resource} x${quantity}`;
      itemType = "resource";
    } else if (details.bundle) {
      // Bundle purchase — price_eur is the total paid (incl. VAT)
      quantity = 1;
      paidAmount =
        details.price_eur !== undefined
          ? Number(details.price_eur)
          : details.price_usd !== undefined
            ? Number(details.price_usd)
            : Math.abs(transaction.amount) / 100;
      description = `Bundle ${details.name || details.bundle}`;
      itemType = "bundle";
    } else {
      // Generic: use the transaction amount (in cents) as total paid (incl. VAT)
      paidAmount = Math.abs(transaction.amount) / 100;
      quantity = 1;
      description = transaction.description || "Purchase";
    }

    if (details.discount && Number(details.discount.saved_eur) > 0) {
      const label = details.discount.code || details.discount.name || "Promotion";
      description += ` (${label}: -${Number(details.discount.saved_eur).toFixed(2)} €)`;
    }

    return { description, quantity, paidAmount, itemType, currency };
  }

  private _escapeHtml(str: unknown): string {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  private _buildHtml({
    seller,
    logo,
    vatRate,
    firstName,
    lastName,
    email,
    invoiceId,
    invoiceDate,
    paymentMethod,
    description,
    quantity,
    unitPrice,
    subtotal,
    vatAmount,
    total,
    itemType,
    fmt,
    currency = "EUR",
  }: BuildHtmlParams): string {
    const e = (v: unknown): string => this._escapeHtml(v);
    const safeLogo =
      typeof logo === "string" && /^(data:image\/(png|jpeg|webp);base64,|https?:\/\/)/i.test(logo)
        ? e(logo)
        : "";
    const dateStr = invoiceDate.toLocaleDateString("en-US", {
      year: "numeric",
      month: "long",
      day: "numeric",
    });

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<style>
  @page { margin: 0; }
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Helvetica Neue', Arial, sans-serif;
    background: #ffffff;
    color: #1a1a2e;
    padding: 0;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  .invoice-container {
    max-width: 800px;
    margin: 0 auto;
    padding: 48px;
    background: #ffffff;
    min-height: 100vh;
    position: relative;
  }
  /* Top bar */
  .top-bar {
    width: 100%;
    height: 4px;
    background: #1e3a5f;
    margin-bottom: 36px;
  }
  /* Header */
  .header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    margin-bottom: 40px;
  }
  .logo-section {
    display: flex;
    align-items: center;
    gap: 14px;
  }
  .logo {
    width: 44px;
    height: 44px;
    border-radius: 8px;
    object-fit: contain;
  }
  .brand-name {
    font-size: 20px;
    font-weight: 700;
    color: #1a1a2e;
    letter-spacing: -0.3px;
  }
  .invoice-badge {
    display: inline-block;
    background: #1e3a5f;
    color: #ffffff;
    font-size: 13px;
    font-weight: 700;
    letter-spacing: 1.2px;
    padding: 5px 18px;
    text-align: center;
  }
  .invoice-id {
    font-size: 11px;
    color: #6b7280;
    letter-spacing: 0.3px;
    margin-top: 6px;
    text-align: right;
  }
  /* Info Grid */
  .info-grid {
    display: flex;
    gap: 40px;
    margin-bottom: 40px;
  }
  .info-block {
    flex: 1;
  }
  .info-block-title {
    font-size: 9px;
    font-weight: 700;
    color: #6b7280;
    text-transform: uppercase;
    letter-spacing: 1.2px;
    margin-bottom: 8px;
  }
  .info-block p {
    font-size: 12.5px;
    line-height: 1.7;
    color: #374151;
  }
  .info-block .label {
    color: #9ca3af;
    font-size: 10px;
    display: block;
    margin-bottom: 1px;
  }
  .info-block .value {
    color: #1a1a2e;
    font-weight: 500;
  }
  /* Divider */
  .divider {
    height: 1px;
    background: #e5e7eb;
    margin-bottom: 28px;
  }
  /* Items table */
  .items-table {
    width: 100%;
    border-collapse: collapse;
    margin-bottom: 24px;
  }
  .items-table thead th {
    background: #f8f9fa;
    padding: 10px 14px;
    font-size: 10px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.8px;
    color: #6b7280;
    text-align: left;
    border-bottom: 1px solid #e5e7eb;
  }
  .items-table thead th:last-child { text-align: right; }
  .items-table thead th:nth-child(2) { text-align: center; }
  .items-table thead th:nth-child(3) { text-align: right; }
  .items-table tbody td {
    padding: 12px 14px;
    font-size: 13px;
    color: #374151;
    border-bottom: 1px solid #f3f4f6;
  }
  .items-table tbody tr:last-child td { border-bottom: none; }
  .items-table tbody td:last-child { text-align: right; font-weight: 600; color: #1a1a2e; }
  .items-table tbody td:nth-child(2) { text-align: center; color: #6b7280; }
  .items-table tbody td:nth-child(3) { text-align: right; }
  /* Totals */
  .totals {
    display: flex;
    justify-content: flex-end;
    margin-bottom: 28px;
  }
  .totals-inner {
    width: 280px;
  }
  .total-row {
    display: flex;
    justify-content: space-between;
    padding: 5px 0;
    font-size: 13px;
    color: #6b7280;
  }
  .total-row.sub {
    border-bottom: 1px solid #e5e7eb;
    padding-bottom: 8px;
    margin-bottom: 4px;
  }
  .total-row.grand {
    border-top: 1px solid #e5e7eb;
    margin-top: 4px;
    padding-top: 8px;
    font-size: 16px;
    font-weight: 700;
    color: #1a1a2e;
  }
  /* Payment info */
  .payment-info {
    display: flex;
    gap: 32px;
    padding: 14px 0;
    border-top: 1px solid #e5e7eb;
    margin-bottom: 28px;
  }
  .payment-info-item {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .payment-info-item .label {
    font-size: 9px;
    color: #9ca3af;
    text-transform: uppercase;
    letter-spacing: 0.8px;
    font-weight: 600;
  }
  .payment-info-item .value {
    font-size: 13px;
    color: #1a1a2e;
    font-weight: 500;
  }
  /* Footer */
  .footer {
    text-align: center;
    padding-top: 20px;
    border-top: 1px solid #e5e7eb;
    font-size: 10px;
    color: #9ca3af;
    line-height: 1.6;
  }
  @media print {
    body { background: #ffffff; }
    .invoice-container { box-shadow: none; }
  }
</style>
</head>
<body>
<div class="invoice-container">
  <div class="top-bar"></div>

  <!-- Header -->
  <div class="header">
    <div class="logo-section">
      ${safeLogo ? `<img class="logo" src="${safeLogo}" alt="Logo" />` : ""}
      <div>
        <div class="brand-name">${e(seller.business_name || settings.website?.name || "Business")}</div>
      </div>
    </div>
    <div>
      <div class="invoice-badge">INVOICE</div>
      <div class="invoice-id">${e(invoiceId)}</div>
    </div>
  </div>

  <!-- Info Grid -->
  <div class="info-grid">
    <div class="info-block">
      <div class="info-block-title">From</div>
      <p>
        <strong>${e(seller.business_name || "")}</strong><br>
        ${e(seller.address || "")}<br>
        ${e(seller.postal_code || "")} ${e(seller.city || "")}<br>
        ${e(seller.country || "")}<br>
        ${seller.phone ? `Tel: ${e(seller.phone)}` : ""}
      </p>
      ${seller.vat_number ? `<p style="margin-top:6px;padding-top:6px;border-top:1px solid #e5e7eb"><span style="color:#6b7280">VAT:</span> ${e(seller.vat_number)}</p>` : ""}
      ${seller.siret_number ? `<p><span style="color:#6b7280">SIRET:</span> ${e(seller.siret_number)}</p>` : ""}
    </div>
    <div class="info-block">
      <div class="info-block-title">Bill To</div>
      <p>
        ${firstName || lastName ? `<strong>${e(firstName)} ${e(lastName)}</strong><br>` : ""}
        ${e(email)}
      </p>
    </div>
    <div class="info-block" style="text-align:right">
      <div class="info-block-title">Invoice Details</div>
      <p>
        <span class="label">Invoice No.</span>
        <span class="value">${e(invoiceId)}</span><br><br>
        <span class="label">Issue Date</span>
        <span class="value">${e(dateStr)}</span>
      </p>
    </div>
  </div>

  <div class="divider"></div>

  <!-- Items Table -->
  <table class="items-table">
    <thead>
      <tr>
        <th>Description</th>
        <th>Qty</th>
        <th>Unit Price</th>
        <th>Total</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td style="font-weight:500">${e(description)}</td>
        <td>${e(quantity)}</td>
        <td>${e(fmt(unitPrice))} ${e(currency)}</td>
        <td>${e(fmt(subtotal))} ${e(currency)}</td>
      </tr>
    </tbody>
  </table>

  <!-- Totals -->
  <div class="totals">
    <div class="totals-inner">
      <div class="total-row sub">
        <span>Subtotal</span>
        <span>${e(fmt(subtotal))} ${e(currency)}</span>
      </div>
      <div class="total-row">
        <span>VAT (${e(vatRate)}%)</span>
        <span>${e(fmt(vatAmount))} ${e(currency)}</span>
      </div>
      <div class="total-row grand">
        <span>Total (incl. VAT)</span>
        <span>${e(fmt(total))} ${e(currency)}</span>
      </div>
    </div>
  </div>

  <!-- Payment Info -->
  <div class="payment-info">
    <div class="payment-info-item">
      <span class="label">Payment Method</span>
      <span class="value">${e(paymentMethod)}</span>
    </div>
    <div class="payment-info-item">
      <span class="label">Status</span>
      <span class="value" style="color:#059669">Paid</span>
    </div>
    <div class="payment-info-item">
      <span class="label">Type</span>
      <span class="value">${itemType === "coins" ? "Coin Purchase" : itemType === "credit" ? "Credit Top-up" : itemType === "bundle" ? "Bundle" : "Purchase"}</span>
    </div>
  </div>

  <!-- Footer -->
  <div class="footer">
    ${e(seller.business_name || "")} &mdash; ${seller.address ? e(seller.address) + ", " : ""}${e(seller.postal_code || "")} ${e(seller.city || "")} ${e(seller.country || "")}<br>
    ${seller.vat_number ? `VAT: ${e(seller.vat_number)}` : ""} ${seller.siret_number ? `&mdash; SIRET: ${e(seller.siret_number)}` : ""}
  </div>
</div>
</body>
</html>`;
  }

  private async _htmlToPdf(html: string): Promise<Buffer> {
    const puppeteer = await getPuppeteer();
    const executablePath = resolveBrowserExecutablePath();

    let browser: Browser;
    try {
      browser = await puppeteer.launch({
        executablePath,
        headless: true,
        args: [
          "--no-sandbox",
          "--disable-setuid-sandbox",
          "--disable-dev-shm-usage",
          "--disable-gpu",
        ],
      });
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Failed to launch browser at "${executablePath}" for PDF invoice generation (${reason}). ` +
          "Ensure system Chromium/Chrome is installed or set CHROME_PATH / PUPPETEER_EXECUTABLE_PATH.",
        { cause: error },
      );
    }

    try {
      const page = await browser.newPage();
      await page.setRequestInterception(true);
      page.on("request", (req: HTTPRequest) => {
        const url = req.url();
        if (url.startsWith("data:") || url === "about:blank") {
          void req.continue();
        } else {
          void req.abort();
        }
      });
      await page.setContent(html, { waitUntil: "load" });
      await page.setViewport({ width: 800, height: 600 });

      const pdfBuffer = await page.pdf({
        format: "A4",
        margin: { top: "0px", right: "0px", bottom: "0px", left: "0px" },
        printBackground: true,
        displayHeaderFooter: false,
      });

      return Buffer.from(pdfBuffer);
    } finally {
      await browser.close();
    }
  }
}

export { InvoiceGenerator };
export default InvoiceGenerator;
