import crypto from "crypto";
import bcrypt from "bcrypt";
import axios from "axios";
import { urlencoded, type Express, type Request, type Response } from "express";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import loadConfig, { type ToledoSettings } from "../handlers/config.ts";
import getPteroUser from "../handlers/getPteroUser.ts";
import cache from "../handlers/cache.ts";
import log from "../handlers/log.ts";
import createAuthz, {
  type AuthzDb,
  type AuthzRequest,
  type AuthzSession,
  type AuthzUserRecord,
  type PanelUserInfo,
} from "../handlers/authz.ts";
import { revokeUserSessions, type SessionPrismaLike } from "../handlers/sessionStore.ts";
import createIpCheck from "../handlers/ipCheck.ts";
import { recordDiscordReward } from "../handlers/discordRewards.ts";
import { getClientIp } from "../handlers/antiVpnAllowlist.ts";
import {
  escapeHtml,
  isSameOriginConsentRequest,
  renderAuthHandoffPage,
  renderConsentHandoffBody,
  verifyConsentNonce,
} from "../handlers/authHandoff.ts";
import { removeServerRenewal } from "./server/renewals.ts";
import { releaseUserSubdomains, removeServerSubdomains } from "./server/subdomains.ts";
import { clearServerSuspension } from "../handlers/suspensions.ts";
import { validate, schemas } from "../handlers/validate.ts";
import { isResendConfigured, sendResendEmail } from "../handlers/mailer.ts";
import { setSftpPassword } from "../handlers/sftpCredentials.ts";
import { getErrorCode, getErrorMessage } from "../handlers/errors.ts";
import { getStripe } from "../handlers/stripe.ts";
import {
  skyport,
  adaptUser,
  adaptApplicationServer,
  generateStrongPassword,
  extractSkyportError,
} from "../handlers/skyportRuntime.ts";
import type { AdaptedApplicationServer, AdaptedUserAttributes } from "../handlers/skyportAdapters.ts";
import {
  loginRateLimit,
  registerRateLimit,
  resetRequestRateLimit,
  resetConsumeRateLimit,
  magicLinkRateLimit,
  magicLoginRateLimit,
} from "../handlers/rateLimit.ts";

const settings = loadConfig("./config.toml") as ToledoSettings & {
  api?: {
    client?: {
      passwordgenerator?: { length?: number };
      resend?: { api_key?: string; from?: string; app_name?: string };
    };
  };
};

const EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;
const EMAIL_VERIFICATION_RESEND_MS = 10 * 60 * 1000;

const RESEND_API_KEY = settings.api?.client?.resend?.api_key || "";

export const HeliactylModule = {
  name: "Authentication",
  version: "1.2.0",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Core authentication module integrated with Skyport Panel v1",
  author: {
    name: "Matt James",
    email: "me@ether.pizza",
    url: "https://ether.pizza",
  },
  contributors: [
    {
      name: "aachul123",
      email: "ludo@overnode.fr",
      url: "https://achul123.pages.dev/",
    },
  ],
  dependencies: [],
  permissions: [],
  routes: [],
  config: {},
  hooks: [],
  tags: ["core"],
  license: "MIT",
};

interface MagicLoginState {
  token: string;
  nonce: string;
}

interface AuthSession extends AuthzSession {
  magicLogin?: MagicLoginState;
  sessionIp?: string | null;
  userAgent?: string;
  createdAt?: number;
}

interface RegisterBody {
  username: string;
  email: string;
  password: string;
}

interface LoginBody {
  email: string;
  password: string;
}

interface EmailBody {
  email: string;
}

interface VerifyEmailBody {
  token: string;
  password: string;
}

interface ResetPasswordBody {
  token: string;
  password: string;
}

function renderMagicLoginPage(
  user: { username: string; email: string },
  currentUser: { username?: string; email?: string } | null,
  nonce: string
): string {
  const siteName = settings.website?.name;
  const details = [{ label: "Account", value: `${user.username} (${user.email})` }];
  if (currentUser) {
    details.push({
      label: "Currently signed in as",
      value: currentUser.email || currentUser.username || "Another account",
    });
  }

  return renderAuthHandoffPage({
    siteName,
    siteLogo: settings.website?.logo,
    title: "Confirm sign-in",
    maxWidth: 440,
    bodyHtml: renderConsentHandoffBody({
      heading: `Sign in to ${escapeHtml(siteName || "Heliactyl")}`,
      description: "Continue only if you requested this link and this is your account.",
      details,
      action: "/auth/magic-login",
      nonce,
      approveLabel: "Sign in to this account",
      cancelUrl: "/auth",
    }),
    includeDetails: true,
    includeActions: true,
    includeSecondaryButton: true,
  });
}

// The page only collects the password; the token stays in the URL and is posted by the script.
function renderVerifyEmailPage(): string {
  return renderAuthHandoffPage({
    siteName: settings.website?.name,
    siteLogo: settings.website?.logo,
    title: "Confirm your email",
    bodyHtml: `<h1>Confirm your email</h1>
      <p>Enter the password you chose when registering. If you did not create this account, close this page.</p>
      <form id="verify-form">
        <input id="password-input" type="password" placeholder="Password" autocomplete="current-password" autofocus required />
        <div class="actions">
          <button id="verify-btn" class="btn-primary" type="submit">Confirm email</button>
        </div>
      </form>
      <div id="status" class="status"></div>`,
    scriptHtml: `<script>
      const form = document.getElementById('verify-form');
      const button = document.getElementById('verify-btn');
      const statusEl = document.getElementById('status');
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        button.disabled = true;
        statusEl.className = 'status';
        statusEl.textContent = '';
        try {
          const res = await fetch('/auth/verify-email', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              token: new URLSearchParams(window.location.search).get('token') || '',
              password: document.getElementById('password-input').value,
            }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || 'Verification failed.');
          statusEl.textContent = 'Email confirmed. You can now sign in.';
        } catch (err) {
          statusEl.className = 'status error';
          statusEl.textContent = (err && err.message) || 'Verification failed.';
          button.disabled = false;
        }
      });
    </script>`,
    includeInput: true,
    includeActions: true,
    includeStatus: true,
  });
}

function setPanelSession(req: Request, adaptedUserAttributes: AdaptedUserAttributes): void {
  const session = req.session as unknown as AuthSession;
  session.skyport = adaptedUserAttributes as unknown as PanelUserInfo;
  session.pterodactyl = adaptedUserAttributes as unknown as PanelUserInfo;
}

async function createSkyportAccount(
  username: string,
  email: string,
  attempt = 0
): Promise<{ id: number; password: string }> {
  if (attempt > 3) {
    throw new Error("Maximum retry attempts reached for creating Skyport account");
  }

  const length = settings.api?.client?.passwordgenerator?.length || 24;
  const password = generateStrongPassword(length);
  const displayName = String(username || "User").trim().slice(0, 255) || "User";
  const normalizedEmail = String(email || "").trim().toLowerCase();

  try {
    const created = await skyport.application.users.create({
      name: displayName,
      email: normalizedEmail,
      password,
      is_admin: false,
    });
    return {
      id: created.attributes.id,
      password,
    };
  } catch (error: unknown) {
    const err = extractSkyportError(error);
    if (err.status === 422 && attempt < 3 && normalizedEmail.includes("@")) {
      const suffix = crypto.randomBytes(2).toString("hex");
      const [localPart, domainPart] = normalizedEmail.split("@");
      return createSkyportAccount(displayName, `${localPart}+${suffix}@${domainPart}`, attempt + 1);
    }
    console.error("[Skyport] Failed to create account:", err.message);
    throw error;
  }
}

async function loadAdaptedPanelUser(skyportId: number) {
  const [skyportUser, rawServers] = await Promise.all([
    skyport.application.users.get(skyportId),
    skyport.application.servers.listByUser(skyportId, "node,cargo,allocation"),
  ]);
  const adaptedServers = rawServers.map((s) => adaptApplicationServer(s));
  return adaptUser(skyportUser, adaptedServers);
}

async function deleteOwnedServers(
  _userId: string,
  username: string,
  db: PrismaClient,
  servers: AdaptedApplicationServer[]
): Promise<{ deletedServers: string[]; failedServers: string[] }> {
  const results = await Promise.all(
    servers.map(async (server) => {
      const serverId = server.attributes.id;
      const serverName = server.attributes.name || server.attributes.identifier || `#${serverId}`;

      try {
        await skyport.application.servers.delete(serverId);
        await removeServerSubdomains(db, [server.attributes.identifier, serverId]);
        await removeServerRenewal(db, {
          identifier: server.attributes.identifier,
          panelId: serverId,
        });
        await clearServerSuspension(db, serverId);

        log("server_deleted", `User ${username} deleted server "${serverName}" during account deletion`);

        return {
          success: true,
          name: serverName,
        };
      } catch (error: unknown) {
        const err = extractSkyportError(error);
        console.error(`Failed to delete server ${serverId} during account deletion:`, err.message);

        return {
          success: false,
          name: serverName,
        };
      }
    })
  );

  return {
    deletedServers: results.filter((result) => result.success).map((result) => result.name),
    failedServers: results.filter((result) => !result.success).map((result) => result.name),
  };
}

/**
 * Cancels every Stripe subscription linked to the user's packs, whatever the local pack
 * status: a pack that expired here can still be retried by Stripe.
 * Throws if Stripe fails; subscriptions that no longer exist count as cancelled.
 */
async function cancelStripeSubscriptions(db: PrismaClient, userId: string): Promise<void> {
  const packs = await db.userPack.findMany({
    where: { userId, stripeSubscriptionId: { not: null } },
    select: { stripeSubscriptionId: true },
  });

  for (const pack of packs) {
    const subscriptionId = pack.stripeSubscriptionId?.trim();
    // God Pack extras use "<subscription>:auto_renew" and "<subscription>:upgraded_pack".
    if (!subscriptionId || subscriptionId.includes(":")) continue;

    try {
      await getStripe().subscriptions.cancel(subscriptionId);
    } catch (error: unknown) {
      if (getErrorCode(error) !== "resource_missing") throw error;
    }
  }
}

type AccountDeletionResult =
  | { ok: true }
  | { ok: false; status: number; body: { error: string; servers?: string[] } };

/**
 * Deletes a user everywhere: Stripe subscriptions, owned servers, panel account, local
 * record and sessions.
 * Set `deletedBy` for administrator deletions, which also remove suspended servers.
 * The current request's session is kept: a caller deleting its own account must destroy it.
 */
export async function deleteUserAccount(
  req: Request,
  app: Express,
  db: PrismaClient,
  user: { id: string; username: string; email: string; skyportId: number | null },
  options: { deletedBy?: string } = {}
): Promise<AccountDeletionResult> {
  let servers: AdaptedApplicationServer[] = [];

  if (user.skyportId) {
    try {
      const panelUser = await getPteroUser(user.id, db);
      servers = panelUser?.attributes?.relationships?.servers?.data || [];
    } catch (error: unknown) {
      if (getErrorMessage(error) !== "Skyport account not found!") {
        console.error("Failed to fetch Skyport account during account deletion:", error);
        return { ok: false, status: 502, body: { error: "Failed to fetch Skyport account information" } };
      }
    }
  }

  const suspendedServers = servers.filter((server) => server.attributes?.suspended === true);
  if (!options.deletedBy && suspendedServers.length > 0) {
    return {
      ok: false,
      status: 403,
      body: {
        error: "Cannot delete account with suspended servers. Please contact support.",
        servers: suspendedServers.map(
          (server) => server.attributes.name || server.attributes.identifier
        ),
      },
    };
  }

  try {
    await cancelStripeSubscriptions(db, user.id);
  } catch (error: unknown) {
    console.error("Failed to cancel Stripe subscription during account deletion:", getErrorMessage(error));
    return {
      ok: false,
      status: 502,
      body: { error: "Failed to cancel an active subscription. Please try again or contact support." },
    };
  }

  const { deletedServers, failedServers } = await deleteOwnedServers(
    user.id,
    options.deletedBy || user.username,
    db,
    servers
  );
  if (failedServers.length > 0) {
    return {
      ok: false,
      status: 502,
      body: {
        error: "Failed to delete one or more servers. Please try again or contact support.",
        servers: failedServers,
      },
    };
  }

  try {
    await releaseUserSubdomains(db, user.id);
  } catch (error: unknown) {
    console.error("Failed to release subdomains during account deletion:", getErrorMessage(error));
    return { ok: false, status: 502, body: { error: "Failed to release the account's subdomains. Please try again." } };
  }

  if (user.skyportId) {
    try {
      await skyport.application.users.delete(user.skyportId);
    } catch (error: unknown) {
      const err = extractSkyportError(error);
      if (err.status !== 404) {
        console.error("Failed to delete Skyport user during account deletion:", err.message);
        return { ok: false, status: 502, body: { error: "Failed to delete the linked Skyport account" } };
      }
    }
  }

  log(
    "user:account_deleted",
    options.deletedBy
      ? `Administrator ${options.deletedBy} deleted the account of ${user.username} (${user.email}). Deleted ${deletedServers.length} server(s).`
      : `User ${user.username} (${user.email}) deleted their account. Deleted ${deletedServers.length} server(s).`
  );

  await db.$transaction(async (tx) => {
    // Deleting the user cascades to the claim. Claims made since this record exists are
    // already stored by POST /claim; this covers the older ones.
    const referralClaim = await tx.referralClaim.findUnique({
      where: { claimedById: user.id },
      select: { id: true },
    });
    const { discordId } = await tx.user.delete({
      where: { id: user.id },
      select: { discordId: true },
    });
    // Signing up again with the same Discord identity must not pay these rewards twice.
    if (discordId) {
      await recordDiscordReward(tx, discordId, "signup_bonus");
      if (referralClaim) await recordDiscordReward(tx, discordId, "referral_claim");
    }
  });
  await revokeUserSessions(req, app, db as unknown as SessionPrismaLike, user.id, {
    excludeSid: req.sessionID,
  });
  await cache.del(`ptero:user:${user.id}:servers`);
  await cache.delPattern(`ptero:user:${user.id}:*`);

  return { ok: true };
}

export async function load(app: Express, db: PrismaClient): Promise<void> {
  const authz = createAuthz(db as unknown as AuthzDb);
  const ipCheck = createIpCheck(db);

  const setSessionUser = (
    req: Request,
    user: { id: string; username: string; email: string }
  ): void => {
    const session = req.session as unknown as AuthSession;
    session.userinfo = {
      id: user.id,
      username: user.username,
      email: user.email,
      global_name: user.username,
    } as AuthSession["userinfo"];
  };

  const getBanAwareUser = async (userId: string) => {
    return db.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        username: true,
        email: true,
        emailVerified: true,
        discordId: true,
        skyportId: true,
        twoFactorEnabled: true,
        isBanned: true,
        banReason: true,
        bannedAt: true,
        bannedByUserId: true,
        bannedByUsername: true,
      },
    });
  };

  const getBanAwareUserByEmail = async (email: string) => {
    return db.user.findUnique({
      where: { email },
      select: {
        id: true,
        username: true,
        email: true,
        emailVerified: true,
        password: true,
        discordId: true,
        skyportId: true,
        twoFactorEnabled: true,
        isBanned: true,
        banReason: true,
        bannedAt: true,
        bannedByUserId: true,
        bannedByUsername: true,
      },
    });
  };

  const sendEmail = async (to: string, subject: string, html: string): Promise<void> => {
    const response = await axios.post(
      "https://api.resend.com/emails",
      {
        from: settings.api?.client?.resend?.from,
        to,
        subject,
        html,
      },
      {
        headers: {
          Authorization: `Bearer ${RESEND_API_KEY}`,
          "Content-Type": "application/json",
        },
      }
    );

    if (response.status !== 200 && response.status !== 201) {
      throw new Error("Failed to send email");
    }
  };

  const sendVerificationEmail = async (user: { id: string; email: string }): Promise<void> => {
    try {
      const recent = await db.authToken.findFirst({
        where: {
          userId: user.id,
          type: "verify",
          usedAt: null,
          createdAt: { gt: new Date(Date.now() - EMAIL_VERIFICATION_RESEND_MS) },
        },
        select: { id: true },
      });
      if (recent) return;

      const { id, token } = await db.authToken.create({
        data: {
          userId: user.id,
          token: crypto.randomBytes(32).toString("hex"),
          type: "verify",
          expiresAt: new Date(Date.now() + EMAIL_VERIFICATION_TTL_MS),
        },
      });
      const link = `${settings.website?.domain || ""}/auth/verify-email?token=${token}`;
      const appName = settings.api?.client?.resend?.app_name || "Heliactyl";

      try {
        await sendResendEmail(
          {
            to: user.email,
            subject: `Confirm your ${appName} email`,
            html: `<h1>Confirm your email</h1><p>Click the link below and enter your password to confirm your address:</p><a href="${link}">${link}</a><p>This link will expire in 24 hours. If you did not create this account, ignore this email.</p>`,
          },
          settings,
        );
      } catch (error) {
        // Do not let an undelivered email throttle the next attempt
        await db.authToken.delete({ where: { id } });
        throw error;
      }
    } catch (error) {
      console.error("Failed to send verification email:", getErrorMessage(error));
    }
  };

  /**
   * Confirms an address through a link that proves mailbox control but not knowledge of the
   * password. Whoever registered may be someone else, so every earlier credential is replaced.
   * Accounts with 2FA stay unconfirmed: the mailbox alone does not prove who owns them.
   */
  const claimUnverifiedAccount = async (
    req: Request,
    user: { id: string; skyportId: number | null; emailVerified: boolean; twoFactorEnabled: boolean },
    passwordHash?: string
  ): Promise<void> => {
    if (user.emailVerified !== false || user.twoFactorEnabled) return;

    try {
      if (user.skyportId) {
        try {
          await setSftpPassword(
            db,
            { id: user.skyportId },
            user.id,
            generateStrongPassword(settings.api?.client?.passwordgenerator?.length || 24)
          );
        } catch (error: unknown) {
          if (extractSkyportError(error).status !== 404) throw error;
        }
      }

      const password = passwordHash ?? (await bcrypt.hash(generateStrongPassword(32), 12));
      await db.$transaction([
        db.passkey.deleteMany({ where: { userId: user.id } }),
        db.user.update({
          where: { id: user.id },
          data: { emailVerified: true, password, passkeysEnabled: false },
        }),
      ]);
      await revokeUserSessions(req, app, db as unknown as SessionPrismaLike, user.id);
    } catch (error) {
      console.error("Account left unverified after mailbox proof:", getErrorMessage(error));
    }
  };

  // Registration route
  app.post(
    "/auth/register",
    registerRateLimit,
    validate(schemas.authRegister),
    async (req: Request, res: Response) => {
      const { username, email, password } = req.body as RegisterBody;

      const existingUser = await db.user.findUnique({ where: { email } });
      if (existingUser) {
        return res.status(409).json({ error: "Email already in use" });
      }

      const existingUsername = await db.user.findUnique({ where: { username } });
      if (existingUsername) {
        return res.status(409).json({ error: "Username already taken" });
      }

      const saltRounds = 12;
      const hashedPassword = await bcrypt.hash(password, saltRounds);

      const createdUser = await db.user.create({
        data: {
          username,
          email,
          password: hashedPassword,
          emailVerified: false,
        },
      });

      // The panel account, which is what invitations look up, is created at the first login
      // after confirmation. Without a mail provider nobody could confirm, so provision now and
      // rely on the invitation checks in modules/server.
      if (isResendConfigured(settings)) {
        await sendVerificationEmail(createdUser);
        log("auth_register", `**${username}** (${email}) registered a new account`);
        return res.status(201).json({
          message: "Your account has been created. Please confirm your email address before logging in.",
        });
      }

      try {
        const account = await createSkyportAccount(username, email);
        await db.user.update({
          where: { id: createdUser.id },
          data: {
            skyportId: account.id,
            ...(account.password ? { sftpPassword: account.password } : {}),
          },
        });
      } catch (err: unknown) {
        console.error("[Skyport] Account provisioning deferred on register:", getErrorMessage(err));
        return res.status(201).json({
          message: "Your account has been created. Please log in to complete panel sync.",
        });
      }

      log("auth_register", `**${username}** (${email}) registered a new account`);

      return res.status(201).json({ message: "User registered successfully" });
    }
  );

  // Email confirmation page
  app.get("/auth/verify-email", validate(schemas.magicTokenQuery, "query"), (_req: Request, res: Response) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    return res.send(renderVerifyEmailPage());
  });

  // Email confirmation: the token proves the mailbox, the password proves the registrant.
  // Requiring both stops a victim from activating an account someone else created for them.
  app.post(
    "/auth/verify-email",
    loginRateLimit,
    validate(schemas.authVerifyEmail),
    async (req: Request, res: Response) => {
      const { token, password } = req.body as VerifyEmailBody;

      const verifyInfo = await db.authToken.findUnique({ where: { token }, include: { user: true } });
      if (
        !verifyInfo ||
        verifyInfo.type !== "verify" ||
        verifyInfo.usedAt ||
        verifyInfo.expiresAt < new Date()
      ) {
        return res.status(400).json({ error: "Invalid or expired token" });
      }

      if (!(await bcrypt.compare(password, verifyInfo.user.password))) {
        return res.status(401).json({ error: "Invalid password" });
      }

      await db.$transaction([
        db.authToken.update({ where: { token }, data: { usedAt: new Date() } }),
        db.user.update({ where: { id: verifyInfo.userId }, data: { emailVerified: true } }),
      ]);

      return res.json({ message: "Email confirmed. You can now log in." });
    }
  );

  app.post("/auth/login", loginRateLimit, validate(schemas.authLogin), async (req: Request, res: Response) => {
    const { email, password } = req.body as LoginBody;
    const clientIp = getClientIp(req);
    const authReq = req as unknown as AuthzRequest;

    const user = await getBanAwareUserByEmail(email);
    if (!user) {
      return res.status(401).json({ error: "Invalid email or password" });
    }

    const passwordMatch = await bcrypt.compare(password, user.password);
    if (!passwordMatch) {
      return res.status(401).json({ error: "Invalid email or password" });
    }

    if (user.emailVerified === false && isResendConfigured(settings)) {
      await sendVerificationEmail(user);
      // Accounts provisioned before mail was configured keep working while they confirm
      if (!user.skyportId) {
        return res.status(403).json({
          error: "Please confirm your email address before logging in. Check your inbox for the link.",
          code: "EMAIL_NOT_VERIFIED",
        });
      }
    }

    // With 2FA, /auth/2fa/verify checks the IP once the second factor is accepted
    if (
      clientIp &&
      user.discordId &&
      !user.twoFactorEnabled &&
      !authz.isUserBanned(user as unknown as AuthzUserRecord)
    ) {
      const ipCheckResult = await ipCheck.checkAndRecordIp(clientIp, user.discordId, user.id);
      if (!ipCheckResult.allowed) {
        const bannedUser = await getBanAwareUser(user.id);
        return authz.denyBannedRequest(req, res, bannedUser as unknown as AuthzUserRecord | null, {
          forceJson: true,
        });
      }
    }

    await authz.regenerateSession(authReq, ["desktopAuth"]);

    const session = req.session as unknown as AuthSession;
    if (user.twoFactorEnabled) {
      session.twoFactorPending = true;
      session.twoFactorUserId = user.id;
      session.sessionIp = clientIp;
      session.userAgent = req.headers["user-agent"] || "";
      return res.json({ requires2FA: true, twoFactorPending: true });
    }

    setSessionUser(req, user);
    session.sessionIp = clientIp;
    session.userAgent = req.headers["user-agent"] || "";
    session.createdAt = Date.now();

    if (authz.isUserBanned(user as unknown as AuthzUserRecord)) {
      return authz.denyBannedRequest(req, res, user as unknown as AuthzUserRecord, { forceJson: true });
    }

    try {
      let skyportId = user.skyportId;
      let panelUser = null;

      if (skyportId) {
        try {
          panelUser = await loadAdaptedPanelUser(skyportId);
        } catch (err: unknown) {
          if (extractSkyportError(err).status !== 404) {
            throw err;
          }
        }
      }

      if (!panelUser) {
        const account = await createSkyportAccount(user.username, user.email);
        skyportId = account.id;
        await db.user.update({
          where: { id: user.id },
          data: {
            skyportId,
            ...(account.password ? { sftpPassword: account.password } : {}),
          },
        });
        panelUser = await loadAdaptedPanelUser(skyportId);
      }

      setPanelSession(req, panelUser.attributes);

      await db.notification.create({
        data: {
          userId: user.id,
          action: "user:auth",
          name: "Sign in from new location",
        },
      });

      log(
        "auth_login",
        `**${user.username}** (${user.email}) logged in with email/password\nIP: \`${clientIp || "unknown"}\``
      );

      return res.json({ message: "Login successful" });
    } catch (error) {
      console.error("Login error:", error);
      return res.status(500).json({ error: "Failed to complete login process" });
    }
  });

  // Password reset request route
  app.post(
    "/auth/reset-password-request",
    resetRequestRateLimit,
    validate(schemas.authResetRequest),
    async (req: Request, res: Response) => {
      const { email } = req.body as EmailBody;

      const user = await db.user.findUnique({ where: { email } });
      if (!user) {
        return res.json({ message: "If the email exists, a reset link will be sent" });
      }

      const resetToken = crypto.randomBytes(32).toString("hex");
      const resetTokenExpiry = Date.now() + 3600000;

      await db.authToken.create({
        data: {
          userId: user.id,
          token: resetToken,
          type: "reset",
          expiresAt: new Date(resetTokenExpiry),
        },
      });

      const resetLink = `${settings.website?.domain || ""}/auth/reset-password?token=${resetToken}`;
      const appName = settings.api?.client?.resend?.app_name || "Heliactyl";

      try {
        await sendEmail(
          email,
          `Reset Your ${appName} Password`,
          `<h1>Reset Your Password</h1><p>Click the link below to reset your password:</p><a href="${resetLink}">${resetLink}</a><p>This link will expire in 1 hour.</p>`
        );
      } catch (error) {
        console.error("Failed to send password reset email:", error);
        return res.status(500).json({ error: "Failed to send reset email" });
      }

      return res.json({ message: "If the email exists, a reset link will be sent" });
    }
  );

  // Password reset route
  app.post(
    "/auth/reset-password",
    resetConsumeRateLimit,
    validate(schemas.authResetPassword),
    async (req: Request, res: Response) => {
      const { token, password } = req.body as ResetPasswordBody;

      const resetInfo = await db.authToken.findUnique({ where: { token } });
      if (!resetInfo || resetInfo.type !== "reset" || resetInfo.usedAt || resetInfo.expiresAt < new Date()) {
        return res.status(400).json({ error: "Invalid or expired token" });
      }

      const user = await db.user.findUnique({ where: { id: resetInfo.userId } });
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      const hashedPassword = await bcrypt.hash(password, 12);

      const consumeResult = await db.authToken.updateMany({
        where: {
          token,
          usedAt: null,
          type: "reset",
          expiresAt: { gt: new Date() },
        },
        data: { usedAt: new Date() },
      });

      if (consumeResult.count !== 1) {
        return res.status(400).json({ error: "Invalid or expired token" });
      }

      await db.user.update({
        where: { id: resetInfo.userId },
        data: { password: hashedPassword },
      });
      await claimUnverifiedAccount(req, user, hashedPassword);

      await revokeUserSessions(req, app, db as unknown as SessionPrismaLike, resetInfo.userId);

      return res.json({ message: "Password reset successful" });
    }
  );

  // Magic link login request
  app.post(
    "/auth/magic-link",
    magicLinkRateLimit,
    validate(schemas.authMagicLink),
    async (req: Request, res: Response) => {
      const { email } = req.body as EmailBody;

      const user = await db.user.findUnique({ where: { email } });
      if (!user) {
        return res.json({ message: "If the email exists, a magic link will be sent" });
      }

      const magicToken = crypto.randomBytes(32).toString("hex");
      const magicTokenExpiry = Date.now() + 600000;

      await db.authToken.create({
        data: {
          userId: user.id,
          token: magicToken,
          type: "magic",
          expiresAt: new Date(magicTokenExpiry),
        },
      });

      const magicLink = `${settings.website?.domain || ""}/auth/magic-login?token=${magicToken}`;
      const appName = settings.api?.client?.resend?.app_name || "Heliactyl";

      try {
        await sendEmail(
          email,
          `Login to ${appName}`,
          `<h1>Login to ${appName}</h1><p>Click the link below to log in:</p><a href="${magicLink}">${magicLink}</a><p>This link will expire in 10 minutes.</p>`
        );
      } catch (error) {
        console.error("Failed to send magic link email:", error);
        return res.status(500).json({ error: "Failed to send magic link email" });
      }

      return res.json({ message: "If the email exists, a magic link will be sent" });
    }
  );

  // Magic link landing page: opening the link must not consume it, record the IP or change the session user
  app.get(
    "/auth/magic-login",
    validate(schemas.magicTokenQuery, "query"),
    magicLoginRateLimit,
    async (req: Request, res: Response) => {
      const { token } = req.query as { token?: string };

      if (!token) {
        return res.status(400).json({ error: "Token is required" });
      }

      const magicInfo = await db.authToken.findUnique({ where: { token } });
      if (!magicInfo || magicInfo.type !== "magic" || magicInfo.usedAt || magicInfo.expiresAt < new Date()) {
        return res.status(400).json({ error: "Invalid or expired token" });
      }

      const user = await getBanAwareUser(magicInfo.userId);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      const nonce = crypto.randomBytes(24).toString("hex");
      (req.session as unknown as AuthSession).magicLogin = { token, nonce };

      const currentUser = authz.getSessionUser(req as unknown as AuthzRequest);
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Frame-Options", "DENY");
      return res.send(renderMagicLoginPage(user, currentUser, nonce));
    }
  );

  // Magic link sign-in, after explicit confirmation in the browser that opened the link
  // Rate limited through the GET: each attempt uses up the pending state that only the GET creates
  app.post(
    "/auth/magic-login",
    urlencoded({ extended: false, limit: "1kb", parameterLimit: 1 }),
    validate(schemas.magicLoginConsent),
    async (req: Request, res: Response) => {
      const { nonce } = req.body as { nonce: string };
      const clientIp = getClientIp(req);
      const authReq = req as unknown as AuthzRequest;
      const pendingSession = req.session as unknown as AuthSession;
      const pendingLogin = pendingSession.magicLogin;
      delete pendingSession.magicLogin;

      if (
        !pendingLogin ||
        !isSameOriginConsentRequest(req) ||
        !verifyConsentNonce(pendingLogin.nonce, nonce)
      ) {
        return res.status(403).json({ error: "Sign-in could not be confirmed. Please open the link again." });
      }

      const { token } = pendingLogin;
      const magicInfo = await db.authToken.findUnique({ where: { token } });
      if (!magicInfo) {
        return res.status(400).json({ error: "Invalid or expired token" });
      }

      const consumeResult = await db.authToken.updateMany({
        where: {
          token,
          usedAt: null,
          type: "magic",
          expiresAt: { gt: new Date() },
        },
        data: { usedAt: new Date() },
      });

      if (consumeResult.count !== 1) {
        return res.status(400).json({ error: "Invalid or expired token" });
      }

      const user = await getBanAwareUser(magicInfo.userId);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      // With 2FA, /auth/2fa/verify checks the IP once the second factor is accepted
      if (
        clientIp &&
        user.discordId &&
        !user.twoFactorEnabled &&
        !authz.isUserBanned(user as unknown as AuthzUserRecord)
      ) {
        const ipCheckResult = await ipCheck.checkAndRecordIp(clientIp, user.discordId, user.id);
        if (!ipCheckResult.allowed) {
          const bannedUser = await getBanAwareUser(user.id);
          return authz.denyBannedRequest(req, res, bannedUser as unknown as AuthzUserRecord | null);
        }
      }

      await claimUnverifiedAccount(req, user);

      await authz.regenerateSession(authReq, ["desktopAuth"]);

      const session = req.session as unknown as AuthSession;
      if (user.twoFactorEnabled) {
        session.twoFactorPending = true;
        session.twoFactorUserId = user.id;
        session.sessionIp = clientIp;
        session.userAgent = req.headers["user-agent"] || "";
        return res.redirect("/auth/2fa");
      }

      setSessionUser(req, user);
      session.sessionIp = clientIp;
      session.userAgent = req.headers["user-agent"] || "";
      session.createdAt = Date.now();

      if (authz.isUserBanned(user as unknown as AuthzUserRecord)) {
        return authz.denyBannedRequest(req, res, user as unknown as AuthzUserRecord);
      }

      try {
        let skyportId = user.skyportId;
        let panelUser = null;

        if (skyportId) {
          try {
            panelUser = await loadAdaptedPanelUser(skyportId);
          } catch (err: unknown) {
            if (extractSkyportError(err).status !== 404) {
              throw err;
            }
          }
        }

        if (!panelUser) {
          const account = await createSkyportAccount(user.username, user.email);
          skyportId = account.id;
          await db.user.update({
            where: { id: user.id },
            data: {
              skyportId,
              ...(account.password ? { sftpPassword: account.password } : {}),
            },
          });
          panelUser = await loadAdaptedPanelUser(skyportId);
        }

        setPanelSession(req, panelUser.attributes);
      } catch (err) {
        console.error("[Skyport] Failed to load panel user during magic login:", err);
        return res.status(500).json({ error: "Failed to fetch user information" });
      }

      await db.notification.create({
        data: {
          userId: user.id,
          action: "user:auth",
          name: "Sign in using magic link",
        },
      });

      return res.redirect("/dashboard");
    }
  );

  app.post("/api/user/logout", validate(schemas.emptyPayload), async (req: Request, res: Response) => {
    const authReq = req as unknown as AuthzRequest;
    if (!authz.hasUserSession(authReq)) {
      return res.status(401).json({ error: "Not logged in" });
    }

    const sessionUser = authz.getSessionUser(authReq);
    const userId = sessionUser ? String(sessionUser.id) : null;

    try {
      if (userId) {
        const existingUser = await db.user.findUnique({
          where: { id: userId },
          select: { id: true },
        });

        if (existingUser) {
          await db.notification.create({
            data: {
              userId,
              action: "user:logout",
              name: "Signed out",
            },
          });
        }
      }
    } catch (error) {
      console.error("Logout notification error:", error);
    }

    const { sessionID } = req;
    req.session.destroy(async (err: unknown) => {
      if (err) {
        console.error("Session destruction error:", err);
        return res.status(500).json({ error: "Failed to logout" });
      }

      if (userId) {
        try {
          await db.pushSubscription.deleteMany({ where: { userId, sessionId: sessionID } });
        } catch (error) {
          console.error("Failed to remove push subscriptions on logout:", error);
        }
      }

      authz.clearAdminCache(authReq);
      return res.json({ message: "Logged out successfully" });
    });
  });

  app.delete("/api/user/account", validate(schemas.emptyPayload), async (req: Request, res: Response) => {
    const authReq = req as unknown as AuthzRequest;
    if (!authz.hasUserSession(authReq)) {
      return res.status(401).json({ error: "Not authenticated" });
    }

    const sessionUser = authz.getSessionUser(authReq);
    if (!sessionUser) {
      return res.status(401).json({ error: "Not authenticated" });
    }

    try {
      const user = await db.user.findUnique({
        where: { id: String(sessionUser.id) },
        select: {
          id: true,
          username: true,
          email: true,
          skyportId: true,
        },
      });

      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      const deletion = await deleteUserAccount(req, app, db, user);
      if (!deletion.ok) {
        return res.status(deletion.status).json(deletion.body);
      }

      req.session.destroy((sessionError: unknown) => {
        if (sessionError) {
          console.error("Session destruction error after account deletion:", sessionError);
        }

        res.clearCookie("connect.sid");
        return res.json({ message: "Account deleted successfully" });
      });
    } catch (error) {
      console.error("Account deletion error:", error);
      return res.status(500).json({ error: "Failed to delete account" });
    }
  });

  const authTokenCleanup = setInterval(async () => {
    try {
      await db.authToken.deleteMany({
        where: {
          OR: [{ expiresAt: { lt: new Date() } }, { usedAt: { not: null } }],
        },
      });
    } catch (error) {
      console.error("Auth token cleanup error:", error);
    }
  }, 15 * 60 * 1000);

  authTokenCleanup.unref?.();
}

export default { HeliactylModule, load };
