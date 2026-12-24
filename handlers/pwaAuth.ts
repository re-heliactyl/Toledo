import crypto from "node:crypto";
import type { Request, Response } from "express";
import loadConfig, { type ToledoSettings } from "./config.ts";
import {
  PAIRING_CODE_PATTERN,
  PKCE_CHALLENGE_PATTERN,
  escapeHtml,
  renderAuthHandoffPage,
  renderConsentHandoffBody,
  renderTwoFactorHandoffContent,
  saveSession,
  sha256Hex,
  type AuthHandoffStyleOptions,
} from "./authHandoff.ts";

export const PWA_AUTH_TTL_MS = 10 * 60 * 1000;
export const PWA_CODE_TTL_MS = 3 * 60 * 1000;
export const PWA_STATE_PREFIX = "pwa.";
const PWA_STATE_MAX_FUTURE_SKEW_MS = 60 * 1000;

export interface PwaAuthState {
  codeChallenge: string;
  pairingCode: string;
  handoff: boolean;
  consentNonce?: string;
  /**
   * Account resolved by a callback that this browser did not start. It is never a dashboard session:
   * it can only be approved on the consent page and redeemed by the app holding the PKCE verifier.
   */
  pendingUserId?: string;
  pendingTwoFactorVerified?: boolean;
  createdAt: number;
}

export interface PwaOAuthStatePayload {
  nonce: string;
  codeChallenge: string;
  pairingCode: string;
  handoff: boolean;
  issuedAt: number;
}

export interface PwaSessionCarrier {
  pwaAuth?: PwaAuthState;
}

function getWebsiteSettings(): ToledoSettings["website"] {
  const settings = loadConfig("./config.toml") as ToledoSettings;
  return settings.website;
}

function getPwaStateHmacKey(secretOverride?: string): Buffer | null {
  const website = secretOverride === undefined ? getWebsiteSettings() : undefined;
  const secret =
    secretOverride !== undefined
      ? secretOverride
      : typeof website?.secret === "string"
        ? website.secret
        : "";
  if (!secret) return null;
  return crypto.createHmac("sha256", secret).update("toledo:pwa-discord-oauth-state").digest();
}

export function generatePairingCode(): string {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
}

/**
 * One-time token hash for a PKCE challenge. Pending identities use a separate namespace so the
 * exchange knows that no login IP check has run for them yet.
 */
export function hashPwaExchangeToken(codeChallenge: string, pendingIdentity: boolean): string {
  return sha256Hex(`${pendingIdentity ? "pwa-pending" : "pwa"}:${codeChallenge}`);
}

export function isFreshPwaAuth(pwaAuth: PwaAuthState | undefined): pwaAuth is PwaAuthState {
  return Boolean(
    pwaAuth &&
      typeof pwaAuth.createdAt === "number" &&
      PKCE_CHALLENGE_PATTERN.test(pwaAuth.codeChallenge) &&
      PAIRING_CODE_PATTERN.test(pwaAuth.pairingCode) &&
      Date.now() - pwaAuth.createdAt <= PWA_AUTH_TTL_MS,
  );
}

export function signPwaOAuthState(
  payload: PwaOAuthStatePayload,
  secretOverride?: string,
): string | null {
  const key = getPwaStateHmacKey(secretOverride);
  if (!key) return null;
  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = crypto.createHmac("sha256", key).update(encodedPayload).digest("base64url");
  return `${PWA_STATE_PREFIX}${encodedPayload}.${signature}`;
}

export function verifyPwaOAuthState(
  rawState: string | undefined,
  secretOverride?: string,
): PwaOAuthStatePayload | null {
  if (!rawState || !rawState.startsWith(PWA_STATE_PREFIX)) return null;
  const key = getPwaStateHmacKey(secretOverride);
  if (!key) return null;

  const rest = rawState.slice(PWA_STATE_PREFIX.length);
  const dotIndex = rest.indexOf(".");
  if (dotIndex <= 0 || dotIndex === rest.length - 1 || rest.indexOf(".", dotIndex + 1) !== -1) {
    return null;
  }

  const encodedPayload = rest.slice(0, dotIndex);
  const providedSig = rest.slice(dotIndex + 1);
  const expectedSig = crypto.createHmac("sha256", key).update(encodedPayload).digest("base64url");
  const providedBuf = Buffer.from(providedSig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (
    providedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(providedBuf, expectedBuf)
  ) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(encodedPayload, "base64url").toString("utf8"),
    ) as Partial<PwaOAuthStatePayload>;
    if (
      typeof parsed.nonce !== "string" ||
      parsed.nonce.length < 8 ||
      parsed.nonce.length > 128 ||
      typeof parsed.codeChallenge !== "string" ||
      !PKCE_CHALLENGE_PATTERN.test(parsed.codeChallenge) ||
      typeof parsed.pairingCode !== "string" ||
      !PAIRING_CODE_PATTERN.test(parsed.pairingCode) ||
      typeof parsed.handoff !== "boolean" ||
      typeof parsed.issuedAt !== "number" ||
      !Number.isFinite(parsed.issuedAt)
    ) {
      return null;
    }

    const ageMs = Date.now() - parsed.issuedAt;
    if (ageMs > PWA_AUTH_TTL_MS || ageMs < -PWA_STATE_MAX_FUTURE_SKEW_MS) {
      return null;
    }

    return {
      nonce: parsed.nonce,
      codeChallenge: parsed.codeChallenge,
      pairingCode: parsed.pairingCode,
      handoff: parsed.handoff,
      issuedAt: parsed.issuedAt,
    };
  } catch {
    return null;
  }
}

export function getPwaErrorMessage(reason: string): string {
  switch (reason) {
    case "vpn":
      return "VPN or proxy detected. Please disable your VPN or proxy and try again from the app.";
    case "discord_session_expired":
      return "This Discord sign-in session expired. Return to the app and try again.";
    case "discord_email_in_use":
      return "This Discord email is already linked to another dashboard account. Contact support for help.";
    case "discord_email_unavailable":
      return "Discord did not provide a verified email address. Verify your email on Discord and try again.";
    case "discord_oauth_error":
      return "Discord sign-in was cancelled or rejected. Return to the app to try again.";
    case "discord_missing_code":
      return "Discord did not return a valid login code. Return to the app and try again.";
    case "user_banned":
      return "This account is suspended and cannot sign in to the app.";
    default:
      return "Discord authentication failed. Return to the app and try again.";
  }
}

export function sendPwaHtml(
  res: Response,
  statusCode: number,
  title: string,
  bodyHtml: string,
  scriptHtml = "",
  styleOptions: AuthHandoffStyleOptions = {},
): void {
  const website = getWebsiteSettings();
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.status(statusCode).send(
    renderAuthHandoffPage({
      siteName: website?.name,
      siteLogo: website?.logo,
      title,
      bodyHtml,
      scriptHtml,
      centered: true,
      cardRadius: 16,
      buttonHeight: 44,
      buttonRadius: 10,
      buttonWeight: 600,
      ...styleOptions,
    }),
  );
}

export function sendPwaErrorPage(res: Response, reason: string, statusCode = 400): void {
  const message = escapeHtml(getPwaErrorMessage(reason));
  sendPwaHtml(
    res,
    statusCode,
    "Sign-in failed",
    `<h1>Sign-in failed</h1>
     <p>${message}</p>
     <p class="hint">Tap <strong>Done</strong> or close this window to return to the app.</p>`,
    "",
    { includeHint: true },
  );
}

export function sendPwaSuccessPage(res: Response): void {
  const website = getWebsiteSettings();
  const siteName = escapeHtml(website?.name || "Heliactyl");
  sendPwaHtml(
    res,
    200,
    "Signed in",
    `<h1>You're signed in</h1>
     <p>Your ${siteName} app will finish signing in automatically as soon as you return to it.</p>
     <p class="hint">Tap <strong>Done</strong> or close this window to go back to the app.</p>`,
    "",
    { includeHint: true },
  );
}

export async function clearAndFailPwaAuth(
  req: Request,
  res: Response,
  reason: string,
  statusCode = 400,
): Promise<void> {
  const session = req.session as unknown as PwaSessionCarrier | undefined;
  if (session?.pwaAuth) {
    delete session.pwaAuth;
  }
  await saveSession(req).catch(() => undefined);
  sendPwaErrorPage(res, reason, statusCode);
}

export function renderPwaConsentBody(
  username: string,
  email: string,
  pairingCode: string,
  consentNonce: string,
): string {
  const website = getWebsiteSettings();
  const siteName = escapeHtml(website?.name || "Heliactyl");
  const accountDisplay = email ? `${username || email} (${email})` : username || "User";
  return renderConsentHandoffBody({
    heading: "Confirm app sign-in",
    description: `Approve signing in to the ${siteName} app only if you just started this sign-in and see this exact code in the app.`,
    pairingCode,
    details: [
      { label: "Account", value: accountDisplay },
      { label: "Method", value: "Discord OAuth2" },
    ],
    action: "/auth/pwa/complete",
    nonce: consentNonce,
    approveLabel: "Approve sign-in",
    hintHtml: `<p class="hint">If you did not start this sign-in, close this window now.</p>`,
  });
}

export function renderPwaTwoFactorPage(pendingIdentity: boolean): { bodyHtml: string; scriptHtml: string } {
  const website = getWebsiteSettings();
  const siteName = escapeHtml(website?.name || "Heliactyl");
  return renderTwoFactorHandoffContent({
    heading: "Two-factor authentication",
    description: `Enter your 6-digit authenticator code or backup code to continue signing in to the ${siteName} app.`,
    verifyButtonLabel: "Verify code",
    completeUrl: "/auth/pwa/complete",
    ...(pendingIdentity ? { verifyUrl: "/auth/pwa/2fa/verify" } : {}),
    hintHtml: `<p class="hint">Tap <strong>Done</strong> to cancel and return to the app.</p>`,
  });
}
