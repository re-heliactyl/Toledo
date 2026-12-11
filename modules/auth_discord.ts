import crypto from "crypto";
import bcrypt from "bcrypt";
import axios from "axios";
import type { Express, Request, Response } from "express";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import { validate, schemas } from "../handlers/validate.ts";
import vpnCheck, { type VpnCheckDb } from "../handlers/vpnCheck.ts";
import loadConfig, { type ToledoSettings } from "../handlers/config.ts";
import log from "../handlers/log.ts";
import createAuthz, {
  type AuthzDb,
  type AuthzRequest,
  type AuthzSession,
  type PanelUserInfo,
} from "../handlers/authz.ts";
import createIpCheck from "../handlers/ipCheck.ts";
import { getClientIp, isUserAllowlisted } from "../handlers/antiVpnAllowlist.ts";
import { canBypassVpn } from "../handlers/packPerks.ts";
import {
  skyport,
  adaptUser,
  adaptApplicationServer,
  generateStrongPassword,
  extractSkyportError,
} from "../handlers/skyportRuntime.ts";

const settings = loadConfig("./config.toml") as ToledoSettings & {
  api?: {
    client?: {
      discord?: {
        client_id?: string;
        client_secret?: string;
        bot_token?: string;
        server_id?: string;
        vpn_bypass_ids?: Array<string | number>;
      };
    };
  };
};

export const HeliactylModule = {
  name: "Discord OAuth2",
  version: "1.3.0",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Discord OAuth2 authentication integrated with Skyport Panel v1",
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

const DISCORD_CLIENT_ID = settings.api?.client?.discord?.client_id || "";
const DISCORD_CLIENT_SECRET = settings.api?.client?.discord?.client_secret || "";
const DISCORD_BOT_TOKEN = settings.api?.client?.discord?.bot_token || "";
const DISCORD_SERVER_ID = settings.api?.client?.discord?.server_id || "";
const DISCORD_REDIRECT_URI = `${settings.website?.domain || ""}/auth/discord/callback`;
const DISCORD_SIGNUP_BONUS = 100;

const DISCORD_API_BASE = "https://discord.com/api/v10";
const hasDiscordBotToken = Boolean(
  DISCORD_BOT_TOKEN && DISCORD_BOT_TOKEN !== ".GP589Y." && DISCORD_BOT_TOKEN.length > 20
);

if (!hasDiscordBotToken) {
  console.warn("[Discord] Bot token not configured; Discord bot features disabled.");
}

interface SkyportAccountProvisionResult {
  id: number;
  name: string;
  email: string;
  password: string | null;
}

interface DiscordTokenResponse {
  access_token: string;
  refresh_token?: string;
}

interface DiscordUserResponse {
  id: string;
  username: string;
  email?: string;
  verified?: boolean;
  global_name?: string | null;
}

interface DiscordSession extends AuthzSession {
  oauthState?: string;
  sessionIp?: string | null;
  userAgent?: string;
  createdAt?: number;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function getErrorCode(error: unknown): unknown {
  if (typeof error === "object" && error !== null && "code" in error) {
    return (error as { code?: unknown }).code;
  }
  return undefined;
}

function getErrorResponseStatus(error: unknown): number | undefined {
  if (typeof error === "object" && error !== null) {
    const errObj = error as { status?: unknown; response?: { status?: unknown } };
    if (typeof errObj.status === "number") return errObj.status;
    if (typeof errObj.response?.status === "number") return errObj.response.status;
  }
  return undefined;
}

async function createSkyportAccount(
  accountId: string,
  username: string,
  email: string,
  retryCount = 0
): Promise<SkyportAccountProvisionResult> {
  if (retryCount > 3) {
    throw new Error("Maximum retry attempts reached for creating Skyport account");
  }

  const password = generateStrongPassword(24);
  const emailDomain = (email && email.includes("@") ? email.split("@")[1] : "users.local").toLowerCase();
  const panelEmail = retryCount
    ? `discord_${accountId}+${retryCount}@${emailDomain}`
    : `discord_${accountId}@${emailDomain}`;
  const displayName = String(username || "Discord User").trim().slice(0, 255) || "Discord User";

  try {
    const response = await skyport.application.users.create({
      email: panelEmail,
      name: displayName,
      password,
      is_admin: false,
    });

    return {
      id: response.attributes.id,
      name: response.attributes.name,
      email: response.attributes.email,
      password,
    };
  } catch (error: unknown) {
    const err = extractSkyportError(error);
    if (err.status === 422) {
      const existing = await skyport.application.users.findByEmail(panelEmail).catch(() => null);
      if (existing) {
        return {
          id: existing.attributes.id,
          name: existing.attributes.name,
          email: existing.attributes.email,
          password: null,
        };
      }
      if (retryCount < 3) {
        return createSkyportAccount(accountId, username, email, retryCount + 1);
      }
    }

    console.error("[Skyport] Failed to provision Discord user:", {
      message: err.message,
      accountId,
      retryCount,
    });
    throw error;
  }
}

async function verifySkyportAccount(skyportId: number): Promise<boolean> {
  try {
    await skyport.application.users.get(skyportId);
    return true;
  } catch (err: unknown) {
    if (getErrorResponseStatus(err) === 404 || extractSkyportError(err).status === 404) {
      return false;
    }
    throw err;
  }
}

async function fetchSkyportPanelData(skyportId: number) {
  const [skyportUser, rawServers] = await Promise.all([
    skyport.application.users.get(skyportId),
    skyport.application.servers.listByUser(skyportId, "node,cargo,allocation"),
  ]);
  const adaptedServers = rawServers.map((s) => adaptApplicationServer(s));
  return adaptUser(skyportUser, adaptedServers);
}

async function addDiscordServerMember(
  userId: string,
  accessToken: string,
  username: string
): Promise<boolean> {
  if (!hasDiscordBotToken || !DISCORD_SERVER_ID) {
    return false;
  }
  try {
    const response = await fetch(
      `${DISCORD_API_BASE}/guilds/${encodeURIComponent(DISCORD_SERVER_ID)}/members/${encodeURIComponent(userId)}`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bot ${DISCORD_BOT_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          access_token: accessToken,
          nick: username.slice(0, 32),
        }),
      }
    );
    return response.ok;
  } catch {
    return false;
  }
}

interface DiscordApiErrorBody {
  code?: number;
  message?: string;
}

interface DiscordDmChannelResponse {
  id?: string;
}

export async function sendTicketReplyDM(
  discordUserId: string,
  ticketDisplayId: string | number,
  ticketSubject: string,
  websiteDomain: string
): Promise<void> {
  if (!hasDiscordBotToken) {
    return;
  }
  try {
    const dmChannelRes = await fetch(`${DISCORD_API_BASE}/users/@me/channels`, {
      method: "POST",
      headers: {
        Authorization: `Bot ${DISCORD_BOT_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ recipient_id: discordUserId }),
    });

    if (!dmChannelRes.ok) {
      const errBody = (await dmChannelRes.json().catch(() => null)) as DiscordApiErrorBody | null;
      if (errBody?.code === 50007) {
        return;
      }
      console.error(
        "Failed to open ticket reply DM channel:",
        errBody?.message || `HTTP ${dmChannelRes.status}`
      );
      return;
    }

    const dmChannel = (await dmChannelRes.json()) as DiscordDmChannelResponse;
    if (!dmChannel.id) {
      return;
    }

    const siteName = settings.website?.name || "Toledo";
    const truncatedSubject =
      ticketSubject.length > 50 ? `${ticketSubject.slice(0, 50)}...` : ticketSubject;

    const messageRes = await fetch(
      `${DISCORD_API_BASE}/channels/${encodeURIComponent(dmChannel.id)}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: `Bot ${DISCORD_BOT_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          embeds: [
            {
              color: 0x5865f2,
              title: "Ticket Reply Received",
              description: "An administrator has responded to your support ticket.",
              fields: [
                { name: "Ticket", value: `#${ticketDisplayId}`, inline: true },
                { name: "Subject", value: truncatedSubject, inline: true },
                { name: "Status", value: "Open", inline: true },
              ],
              timestamp: new Date().toISOString(),
              footer: { text: `${siteName} Support` },
            },
          ],
          components: [
            {
              type: 1,
              components: [
                {
                  type: 2,
                  style: 5,
                  label: "View Ticket",
                  url: `${websiteDomain}/support`,
                },
              ],
            },
          ],
        }),
      }
    );

    if (!messageRes.ok) {
      const errBody = (await messageRes.json().catch(() => null)) as DiscordApiErrorBody | null;
      if (errBody?.code === 50007) {
        return;
      }
      console.error(
        "Failed to send ticket reply DM:",
        errBody?.message || `HTTP ${messageRes.status}`
      );
    }
  } catch (error: unknown) {
    if (getErrorCode(error) === 50007) {
      return;
    }
    console.error("Failed to send ticket reply DM:", getErrorMessage(error));
  }
}

export async function load(app: Express, db: PrismaClient): Promise<void> {
  const authz = createAuthz(db as unknown as AuthzDb);
  const ipCheck = createIpCheck(db);

  app.get("/auth/discord/login", validate(schemas.emptyPayload, "query"), (req: Request, res: Response) => {
    const state = crypto.randomUUID();
    const session = req.session as unknown as DiscordSession;
    session.oauthState = state;

    const params = new URLSearchParams({
      client_id: DISCORD_CLIENT_ID,
      redirect_uri: DISCORD_REDIRECT_URI,
      response_type: "code",
      scope: "identify email guilds.join",
      state,
    });

    res.redirect(`https://discord.com/api/oauth2/authorize?${params}`);
  });

  app.get(
    "/auth/discord/callback",
    validate(schemas.discordCallbackQuery, "query"),
    async (req: Request, res: Response) => {
      const { code, state } = req.query as { code?: string; state?: string };
      const authReq = req as unknown as AuthzRequest;
      const session = req.session as unknown as DiscordSession;

      const redirectAuthError = (reason = "discord_auth_failed") => {
        const params = new URLSearchParams({ error: reason });
        return res.redirect(`/auth?${params.toString()}`);
      };

      if (!code) {
        return redirectAuthError("discord_missing_code");
      }

      if (!state || !session.oauthState || state !== session.oauthState) {
        return redirectAuthError("discord_session_expired");
      }

      delete session.oauthState;

      const clientIp = getClientIp(req);

      try {
        const tokenResponse = await axios.post<DiscordTokenResponse>(
          "https://discord.com/api/oauth2/token",
          new URLSearchParams({
            client_id: DISCORD_CLIENT_ID,
            client_secret: DISCORD_CLIENT_SECRET,
            grant_type: "authorization_code",
            code,
            redirect_uri: DISCORD_REDIRECT_URI,
          }),
          {
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
            },
          }
        );

        const tokenData = tokenResponse.data;

        const userResponse = await axios.get<DiscordUserResponse>("https://discord.com/api/v10/users/@me", {
          headers: {
            Authorization: `Bearer ${tokenData.access_token}`,
          },
        });

        const userData = userResponse.data;

        if (!userData.email || userData.verified !== true) {
          return redirectAuthError("discord_email_unavailable");
        }

        let user = await db.user.findUnique({ where: { discordId: userData.id } });
        let skyportId = user?.skyportId ?? null;
        const isNewUser = !user;

        if (isNewUser) {
          const existingEmailUser = await db.user.findUnique({
            where: { email: userData.email },
            select: { id: true },
          });

          if (existingEmailUser) {
            return redirectAuthError("discord_email_in_use");
          }
        }

        // Set when an existing God Pack member signs in from a detected VPN/proxy.
        // Such shared exit IPs must not feed the anti-alt IP history, otherwise
        // unrelated users of the same VPN would be auto-banned (and vice versa).
        let vpnAllowedByPack = false;

        if (clientIp) {
          const bypassIds = (settings.api?.client?.discord?.vpn_bypass_ids || []).map(String);
          const isBypassed = bypassIds.includes(userData.id) && user?.twoFactorEnabled === true;

          if (!isBypassed) {
            const allowlisted = user?.id ? await isUserAllowlisted(db, clientIp, user.id) : false;
            if (!allowlisted) {
              const vpnResult = await vpnCheck(null, db as unknown as VpnCheckDb, clientIp);
              if (vpnResult.blocked) {
                // New accounts can never hold a pack, so sign-ups through a VPN stay blocked.
                if (isNewUser || !user || !(await canBypassVpn(db, user.id))) {
                  return res.redirect("/auth?error=vpn");
                }
                vpnAllowedByPack = true;
                log(
                  "vpn_bypass",
                  `**${user.username}** signed in through a VPN/proxy (God Pack perk)\nDiscord: \`${userData.id}\`\nIP: \`${vpnResult.ip || clientIp}\``
                );
              }
            }
          }
        }

        let provisionedPassword: string | null = null;
        if (user && (!skyportId || !(await verifySkyportAccount(skyportId)))) {
          const panelAccount = await createSkyportAccount(user.id, userData.username, userData.email);
          skyportId = panelAccount.id;
          provisionedPassword = panelAccount.password;
        }

        if (!user) {
          const localPasswordHash = await bcrypt.hash(generateStrongPassword(32), 12);

          user = await db.user.create({
            data: {
              discordId: userData.id,
              username: userData.username,
              email: userData.email,
              password: localPasswordHash,
              discordAccessToken: tokenData.access_token,
              discordRefreshToken: tokenData.refresh_token,
              coins: DISCORD_SIGNUP_BONUS,
            },
          });

          try {
            const panelAccount = await createSkyportAccount(user.id, userData.username, userData.email);
            skyportId = panelAccount.id;

            user = await db.user.update({
              where: { id: user.id },
              data: {
                skyportId,
                panelUsername: panelAccount.email,
                ...(panelAccount.password ? { sftpPassword: panelAccount.password } : {}),
              },
            });
          } catch (error) {
            await db.user.delete({ where: { id: user.id } });
            throw error;
          }

          await db.notification.create({
            data: {
              userId: user.id,
              action: "coins:bonus",
              name: `Discord Signup Bonus: +${DISCORD_SIGNUP_BONUS} coins`,
            },
          });
        } else {
          user = await db.user.update({
            where: { id: user.id },
            data: {
              username: userData.username,
              email: userData.email,
              skyportId,
              ...(provisionedPassword ? { sftpPassword: provisionedPassword } : {}),
              discordAccessToken: tokenData.access_token,
              discordRefreshToken: tokenData.refresh_token,
              updatedAt: new Date(),
            },
          });
        }

        if (clientIp && !vpnAllowedByPack) {
          const bypassIds = (settings.api?.client?.discord?.vpn_bypass_ids || []).map(String);
          const isBypassed = bypassIds.includes(userData.id) && user.twoFactorEnabled === true;

          if (!isBypassed) {
            const ipCheckResult = await ipCheck.checkAndRecordIp(clientIp, userData.id, user.id);
            if (!ipCheckResult.allowed) {
              const bannedUser = await db.user.findUnique({
                where: { id: user.id },
                select: {
                  id: true,
                  username: true,
                  email: true,
                  isBanned: true,
                  banReason: true,
                  bannedAt: true,
                  bannedByUserId: true,
                  bannedByUsername: true,
                  twoFactorEnabled: true,
                  skyportId: true,
                },
              });

              return authz.denyBannedRequest(req, res, bannedUser as Parameters<typeof authz.denyBannedRequest>[2]);
            }
          }
        }

        await authz.regenerateSession(authReq, ["desktopAuth"]);

        const currentSession = req.session as unknown as DiscordSession;
        if (user.twoFactorEnabled) {
          currentSession.twoFactorPending = true;
          currentSession.twoFactorUserId = user.id;
          currentSession.tempUserInfo = {
            id: user.id,
            username: user.username,
            email: user.email,
          };
          return res.redirect("/auth/2fa");
        }

        currentSession.userinfo = {
          id: user.id,
          username: user.username,
          email: user.email,
          ...(userData.global_name ? { global_name: userData.global_name } : { global_name: userData.username }),
        } as DiscordSession["userinfo"];
        currentSession.sessionIp = clientIp;
        currentSession.userAgent = req.headers["user-agent"] || "";
        currentSession.createdAt = Date.now();

        const banRecord = await authz.getFreshSessionUserRecord(authReq);
        if (authz.isUserBanned(banRecord)) {
          return authz.denyBannedRequest(req, res, banRecord);
        }

        if (!skyportId) {
          throw new Error("Skyport account not provisioned");
        }

        const panelData = await fetchSkyportPanelData(skyportId);
        currentSession.skyport = panelData.attributes as unknown as PanelUserInfo;
        currentSession.pterodactyl = panelData.attributes as unknown as PanelUserInfo;

        await addDiscordServerMember(userData.id, tokenData.access_token, userData.username);

        await db.notification.create({
          data: { userId: user.id, action: "user:auth", name: "Sign in with Discord" },
        });

        log(
          "auth_discord",
          `**${user.username}** (${user.email}) logged in with Discord${isNewUser ? " (new account)" : ""}\nDiscord: \`${userData.username}\` (\`${userData.id}\`)\nIP: \`${clientIp || "unknown"}\``
        );

        return res.redirect("/dashboard");
      } catch (error: unknown) {
        console.error("Discord authentication failed:", error);

        if (getErrorCode(error) === "P2002") {
          return redirectAuthError("discord_email_in_use");
        }

        const status = getErrorResponseStatus(error);
        if (status === 400 || status === 401) {
          return redirectAuthError("discord_oauth_error");
        }

        return redirectAuthError("discord_auth_failed");
      }
    }
  );

  app.post("/auth/discord/refresh", validate(schemas.emptyPayload), async (req: Request, res: Response) => {
    const authReq = req as unknown as AuthzRequest;
    if (!authz.hasUserSession(authReq)) {
      return res.status(401).json({ error: "Not authenticated" });
    }

    const sessionUser = authz.getSessionUser(authReq);
    if (!sessionUser) {
      return res.status(401).json({ error: "Not authenticated" });
    }

    const userId = String(sessionUser.id);
    const user = await db.user.findUnique({ where: { id: userId } });

    if (!user?.discordRefreshToken) {
      return res.status(400).json({ error: "No refresh token available" });
    }

    try {
      const response = await axios.post<DiscordTokenResponse>(
        "https://discord.com/api/v10/oauth2/token",
        new URLSearchParams({
          client_id: DISCORD_CLIENT_ID,
          client_secret: DISCORD_CLIENT_SECRET,
          grant_type: "refresh_token",
          refresh_token: user.discordRefreshToken,
        }),
        {
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
          },
        }
      );

      const tokenData = response.data;

      await db.user.update({
        where: { id: user.id },
        data: {
          discordAccessToken: tokenData.access_token,
          discordRefreshToken: tokenData.refresh_token,
          updatedAt: new Date(),
        },
      });

      return res.json({ message: "Token refreshed successfully" });
    } catch {
      return res.status(500).json({ error: "Failed to refresh token" });
    }
  });
}

export default { HeliactylModule, sendTicketReplyDM, load };
