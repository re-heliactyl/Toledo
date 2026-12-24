import crypto from "node:crypto";
import type { Request } from "express";

export const PRESERVED_AUTH_FLOW_SESSION_KEYS = ["desktopAuth", "pwaAuth"] as const;

export const PKCE_BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
export const PKCE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43,128}$/;
export const PAIRING_CODE_PATTERN = /^\d{6}$/;

export function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export function sha256Base64Url(value: string): string {
  return crypto.createHash("sha256").update(value).digest("base64url");
}

export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function formatPairingCode(code: string): string {
  return code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
}

export function saveSession(req: Request): Promise<void> {
  return new Promise((resolve, reject) => {
    const session = req.session as { save?: (cb: (err?: unknown) => void) => void } | undefined;
    if (session && typeof session.save === "function") {
      session.save((err?: unknown) => (err ? reject(err) : resolve()));
      return;
    }
    resolve();
  });
}

export function isSameOriginConsentRequest(req: Request): boolean {
  const secFetchSite = req.headers?.["sec-fetch-site"];
  return !secFetchSite || secFetchSite === "same-origin" || secFetchSite === "none";
}

export function verifyConsentNonce(
  expectedNonce: string | undefined,
  submittedNonce: string | undefined,
): boolean {
  const expected = String(expectedNonce || "");
  const submitted = String(submittedNonce || "");
  if (!expected) {
    return false;
  }
  const expectedBuf = Buffer.from(expected, "utf8");
  const submittedBuf = Buffer.from(submitted, "utf8");
  return expectedBuf.length === submittedBuf.length && crypto.timingSafeEqual(expectedBuf, submittedBuf);
}

export interface AuthHandoffStyleOptions {
  maxWidth?: number;
  centered?: boolean;
  includeDetails?: boolean;
  includeCode?: boolean;
  includeInput?: boolean;
  includeActions?: boolean;
  includeSecondaryButton?: boolean;
  includeStatus?: boolean;
  includeStatusInfo?: boolean;
  includeHint?: boolean;
  buttonRadius?: number;
  buttonHeight?: number;
  buttonWeight?: number;
  buttonTransition?: boolean;
  cardRadius?: number;
}

export interface RenderAuthHandoffPageOptions extends AuthHandoffStyleOptions {
  siteName?: string;
  siteLogo?: string;
  title: string;
  bodyHtml: string;
  scriptHtml?: string;
}

export function renderAuthHandoffPage(options: RenderAuthHandoffPageOptions): string {
  const safeName = escapeHtml(options.siteName || "Heliactyl");
  const safeLogo = escapeHtml(options.siteLogo || "");
  const maxWidth = options.maxWidth ?? 420;
  const cardRadius = options.cardRadius ?? 14;
  const buttonHeight = options.buttonHeight ?? 42;
  const buttonRadius = options.buttonRadius ?? 8;
  const buttonWeight = options.buttonWeight ?? 500;

  const extraCssParts: string[] = [];

  if (options.includeDetails) {
    extraCssParts.push(`.details {
      background: #0b0d13;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
      font-size: 13px;
      margin-bottom: 18px;
      line-height: 1.6;
      text-align: left;
    }`);
  }

  if (options.includeCode) {
    extraCssParts.push(`.code {
      display: inline-block;
      margin: 4px 0 16px;
      padding: 10px 18px;
      border-radius: 10px;
      border: 1px solid var(--border);
      background: #0b0d13;
      font-size: 26px;
      font-weight: 700;
      letter-spacing: 0.14em;
      font-variant-numeric: tabular-nums;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    }`);
  }

  if (options.includeInput) {
    extraCssParts.push(`input {
      width: 100%;
      height: 44px;
      padding: 0 14px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: #0b0d13;
      color: var(--text);
      font-size: 16px;
      letter-spacing: 0.2em;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      margin-bottom: 14px;${options.centered ? "\n      text-align: center;" : ""}
    }`);
  }

  if (options.includeActions) {
    extraCssParts.push(`.actions { display: flex; flex-direction: column; gap: 10px; }
    button {
      width: 100%;
      height: ${buttonHeight}px;
      border-radius: ${buttonRadius}px;
      font-size: 14px;
      font-weight: ${buttonWeight};
      cursor: pointer;
      border: 1px solid transparent;${options.buttonTransition ? "\n      transition: opacity 0.15s ease;" : ""}
    }
    button:disabled { opacity: 0.6; cursor: not-allowed; }
    .btn-primary { background: #ffffff; color: #090a0e; }`);
  }

  if (options.includeSecondaryButton) {
    extraCssParts.push(`.btn-secondary { background: transparent; color: var(--muted); border-color: var(--border); }`);
  }

  if (options.includeStatus) {
    extraCssParts.push(`.status {
      margin-top: 14px;
      padding: 10px 12px;
      border-radius: 8px;
      font-size: 13px;
      display: none;
      text-align: left;
    }
    .status.error {
      display: block;
      background: rgba(239, 68, 68, 0.12);
      border: 1px solid rgba(239, 68, 68, 0.25);
      color: #fca5a5;
    }`);
  }

  if (options.includeStatusInfo) {
    extraCssParts.push(`.status.info {
      display: block;
      background: rgba(99, 102, 241, 0.12);
      border: 1px solid rgba(99, 102, 241, 0.25);
      color: #c7d2fe;
    }`);
  }

  if (options.includeHint) {
    extraCssParts.push(`.hint { margin: 14px 0 0; font-size: 12px; color: var(--muted); }`);
  }

  const extraCss = extraCssParts.length > 0 ? `\n    ${extraCssParts.join("\n    ")}` : "";

  return `<!DOCTYPE html>
<html lang="en" class="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(options.title)} - ${safeName}</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #090a0e;
      --card: #11131a;
      --border: #242936;
      --text: #f5f7fa;
      --muted: #8e98a8;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
      padding: 24px;
    }
    .card {
      width: 100%;
      max-width: ${maxWidth}px;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: ${cardRadius}px;
      padding: 28px;${options.centered ? "\n      text-align: center;" : ""}
    }
    .logo { height: 34px; width: auto; margin-bottom: 16px; border-radius: 6px; }
    h1 { margin: 0 0 8px; font-size: 20px; font-weight: 600; }
    p { margin: 0 0 18px; font-size: 14px; line-height: 1.5; color: var(--muted); }${extraCss}
  </style>
</head>
<body>
  <div class="card">
    ${safeLogo ? `<img class="logo" src="${safeLogo}" alt="${safeName}" />` : ""}
    ${options.bodyHtml}
  </div>
  ${options.scriptHtml ?? ""}
</body>
</html>`;
}

export interface RenderTwoFactorHandoffOptions {
  heading: string;
  description: string;
  verifyButtonLabel: string;
  completeUrl: string;
  verifyUrl?: string;
  cancelUrl?: string;
  bannedRedirectUrl?: string;
  hintHtml?: string;
}

export function renderTwoFactorHandoffContent(options: RenderTwoFactorHandoffOptions): {
  bodyHtml: string;
  scriptHtml: string;
} {
  const cancelButtonHtml = options.cancelUrl
    ? `\n          <button id="cancel-btn" class="btn-secondary" type="button">Cancel</button>`
    : "";
  const hintHtml = options.hintHtml ? `\n      ${options.hintHtml}` : "";
  const bannedBlock = options.bannedRedirectUrl
    ? `\n          if (data.code === 'USER_BANNED') {\n            window.location.href = ${JSON.stringify(options.bannedRedirectUrl)};\n            return;\n          }`
    : "";
  const cancelScript = options.cancelUrl
    ? `\n      const cancelBtn = document.getElementById('cancel-btn');\n      cancelBtn.addEventListener('click', () => {\n        window.location.href = ${JSON.stringify(options.cancelUrl)};\n      });`
    : "";

  return {
    bodyHtml: `<h1>${escapeHtml(options.heading)}</h1>
      <p>${options.description}</p>
      <form id="twofa-form">
        <input id="code-input" type="text" placeholder="000000" autocomplete="one-time-code" inputmode="numeric" autofocus required />
        <div class="actions">
          <button id="verify-btn" class="btn-primary" type="submit">${escapeHtml(options.verifyButtonLabel)}</button>${cancelButtonHtml}
        </div>
      </form>
      <div id="status" class="status"></div>${hintHtml}`,
    scriptHtml: `<script>
      const form = document.getElementById('twofa-form');
      const codeInput = document.getElementById('code-input');
      const verifyBtn = document.getElementById('verify-btn');
      const statusEl = document.getElementById('status');

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const code = codeInput.value.trim();
        if (!code) return;
        verifyBtn.disabled = true;
        statusEl.className = 'status';
        statusEl.textContent = '';
        try {
          const res = await fetch(${JSON.stringify(options.verifyUrl ?? "/auth/2fa/verify")}, {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {${bannedBlock}
            throw new Error(data.error || 'Invalid verification code.');
          }
          window.location.href = ${JSON.stringify(options.completeUrl)};
        } catch (err) {
          statusEl.className = 'status error';
          statusEl.textContent = (err && err.message) || 'Verification failed.';
          verifyBtn.disabled = false;
        }
      });${cancelScript}
    </script>`,
  };
}

export interface RenderConsentHandoffOptions {
  heading: string;
  description: string;
  pairingCode?: string;
  details: Array<{ label: string; value: string }>;
  action: string;
  nonce: string;
  approveLabel: string;
  cancelUrl?: string;
  hintHtml?: string;
}

export function renderConsentHandoffBody(options: RenderConsentHandoffOptions): string {
  const codeHtml = options.pairingCode
    ? `\n    <div class="code">${escapeHtml(formatPairingCode(options.pairingCode))}</div>`
    : "";
  const detailRows = options.details
    .map((item) => `<div><strong>${escapeHtml(item.label)}:</strong> ${escapeHtml(item.value)}</div>`)
    .join("\n      ");
  const cancelButtonHtml = options.cancelUrl
    ? `\n        <button class="btn-secondary" type="button" onclick="window.location.href='${escapeHtml(options.cancelUrl)}'">Cancel</button>`
    : "";
  const hintHtml = options.hintHtml ? `\n    ${options.hintHtml}` : "";

  return `<h1>${options.heading}</h1>
    <p>${options.description}</p>${codeHtml}
    <div class="details">
      ${detailRows}
    </div>
    <form method="POST" action="${escapeHtml(options.action)}">
      <input type="hidden" name="nonce" value="${escapeHtml(options.nonce)}" />
      <div class="actions">
        <button class="btn-primary" type="submit">${escapeHtml(options.approveLabel)}</button>${cancelButtonHtml}
      </div>
    </form>${hintHtml}`;
}
