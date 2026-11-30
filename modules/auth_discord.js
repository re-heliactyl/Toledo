"use strict";

const { validate, schemas } = require("../handlers/validate");
const vpnCheck = require("../handlers/vpnCheck.js");
const crypto = require("crypto");
const bcrypt = require("bcrypt");
const axios = require("axios");
const {
  Client,
  GatewayIntentBits,
  Partials,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
} = require("discord.js");
const loadConfig = require("../handlers/config.js");
const settings = loadConfig("./config.toml");
const log = require("../handlers/log.js");
const createAuthz = require("../handlers/authz");
const createIpCheck = require("../handlers/ipCheck");
const { getClientIp, isUserAllowlisted } = require("../handlers/antiVpnAllowlist");
const { canBypassVpn } = require("../handlers/packPerks");
const {
  skyport,
  adaptUser,
  adaptApplicationServer,
  generateStrongPassword,
  extractSkyportError,
} = require("../handlers/skyportRuntime");

const HeliactylModule = {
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
const DISCORD_REDIRECT_URI = `${settings.website.domain}/auth/discord/callback`;
const DISCORD_SIGNUP_BONUS = 100;

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildPresences,
  ],
  partials: [Partials.User, Partials.GuildMember],
});

let discordReady = false;

async function createSkyportAccount(accountId, username, email, retryCount = 0) {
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
  } catch (error) {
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

async function verifySkyportAccount(skyportId) {
  try {
    await skyport.application.users.get(skyportId);
    return true;
  } catch (err) {
    if (err?.status === 404 || err?.response?.status === 404) {
      return false;
    }
    throw err;
  }
}

async function fetchSkyportPanelData(skyportId) {
  const [skyportUser, rawServers] = await Promise.all([
    skyport.application.users.get(skyportId),
    skyport.application.servers.listByUser(skyportId, "node,cargo,allocation"),
  ]);
  const adaptedServers = rawServers.map((s) => adaptApplicationServer(s));
  return adaptUser(skyportUser, adaptedServers);
}

async function addDiscordServerMember(userId, accessToken, username) {
  if (!discordReady || !DISCORD_SERVER_ID) {
    return false;
  }
  try {
    const guild = await client.guilds.fetch(DISCORD_SERVER_ID);
    if (!guild) {
      return false;
    }

    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member) {
      await guild.members.add(userId, {
        accessToken,
        nick: username,
      });
    }
    return true;
  } catch {
    return false;
  }
}

client.once("ready", () => {
  discordReady = true;
});

client.on("error", () => {
  discordReady = false;
});

if (DISCORD_BOT_TOKEN && DISCORD_BOT_TOKEN !== ".GP589Y." && DISCORD_BOT_TOKEN.length > 20) {
  client.login(DISCORD_BOT_TOKEN).catch((error) => {
    console.warn("[Discord] Bot login failed (Discord DM/role sync disabled):", error.message);
  });
} else {
  console.warn("[Discord] Bot token not configured; Discord bot features disabled.");
}

async function sendTicketReplyDM(discordUserId, ticketDisplayId, ticketSubject, websiteDomain) {
  if (!discordReady) {
    return;
  }
  try {
    const user = await client.users.fetch(discordUserId);
    const siteName = settings.website?.name || "Toledo";

    const embed = new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle("Ticket Reply Received")
      .setDescription("An administrator has responded to your support ticket.")
      .addFields(
        { name: "Ticket", value: `#${ticketDisplayId}`, inline: true },
        {
          name: "Subject",
          value: ticketSubject.length > 50 ? ticketSubject.slice(0, 50) + "..." : ticketSubject,
          inline: true,
        },
        { name: "Status", value: "Open", inline: true },
      )
      .setTimestamp()
      .setFooter({ text: `${siteName} Support` });

    const button = new ButtonBuilder()
      .setLabel("View Ticket")
      .setStyle(ButtonStyle.Link)
      .setURL(`${websiteDomain}/support`);

    const row = new ActionRowBuilder().addComponents(button);

    await user.send({ embeds: [embed], components: [row] });
  } catch (error) {
    if (error.code === 50007) {
      return;
    }
    console.error("Failed to send ticket reply DM:", error.message);
  }
}

module.exports.HeliactylModule = HeliactylModule;
module.exports.sendTicketReplyDM = sendTicketReplyDM;
module.exports.load = async function (app, db) {
  const authz = createAuthz(db);
  const ipCheck = createIpCheck(db);

  app.get("/auth/discord/login", validate(schemas.emptyPayload, "query"), (req, res) => {
    const state = crypto.randomUUID();
    req.session.oauthState = state;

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
    async (req, res) => {
      const { code, state } = req.query;

      const redirectAuthError = (reason = "discord_auth_failed") => {
        const params = new URLSearchParams({ error: reason });
        return res.redirect(`/auth?${params.toString()}`);
      };

      if (!code) {
        return redirectAuthError("discord_missing_code");
      }

      if (!state || !req.session.oauthState || state !== req.session.oauthState) {
        return redirectAuthError("discord_session_expired");
      }

      delete req.session.oauthState;

      const clientIp = getClientIp(req);

      try {
        const tokenResponse = await axios.post(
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
          },
        );

        const tokenData = tokenResponse.data;

        const userResponse = await axios.get("https://discord.com/api/v10/users/@me", {
          headers: {
            Authorization: `Bearer ${tokenData.access_token}`,
          },
        });

        const userData = userResponse.data;

        if (!userData.email || userData.verified !== true) {
          return redirectAuthError("discord_email_unavailable");
        }

        let user = await db.user.findUnique({ where: { discordId: userData.id } });
        let skyportId = user?.skyportId;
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
              const vpnResult = await vpnCheck(null, db, clientIp);
              if (vpnResult.blocked) {
                // New accounts can never hold a pack, so sign-ups through a VPN stay blocked.
                if (isNewUser || !(await canBypassVpn(db, user.id))) {
                  return res.redirect("/auth?error=vpn");
                }
                vpnAllowedByPack = true;
                log("vpn_bypass", `**${user.username}** signed in through a VPN/proxy (God Pack perk)\nDiscord: \`${userData.id}\`\nIP: \`${vpnResult.ip || clientIp}\``);
              }
            }
          }
        }

        let provisionedPassword = null;
        if (!isNewUser && (!skyportId || !(await verifySkyportAccount(skyportId)))) {
          const panelAccount = await createSkyportAccount(user.id, userData.username, userData.email);
          skyportId = panelAccount.id;
          provisionedPassword = panelAccount.password;
        }

        if (isNewUser) {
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
          const isBypassed = bypassIds.includes(userData.id) && user?.twoFactorEnabled === true;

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
                },
              });

              req.session.userinfo = {
                id: user.id,
                username: user.username,
                email: user.email,
                global_name: userData.global_name || userData.username,
              };
              req.session.sessionIp = clientIp;
              req.session.userAgent = req.headers["user-agent"] || "";
              req.session.createdAt = Date.now();

              return authz.denyBannedRequest(req, res, bannedUser);
            }
          }
        }

        if (user.twoFactorEnabled) {
          req.session.twoFactorPending = true;
          req.session.twoFactorUserId = user.id;
          req.session.tempUserInfo = {
            id: user.id,
            username: user.username,
            email: user.email,
          };
          return res.redirect("/auth/2fa");
        }

        req.session.userinfo = {
          id: user.id,
          username: user.username,
          email: user.email,
          global_name: userData.global_name || userData.username,
        };
        req.session.sessionIp = clientIp;
        req.session.userAgent = req.headers["user-agent"] || "";
        req.session.createdAt = Date.now();

        const banRecord = await authz.getFreshSessionUserRecord(req);
        if (authz.isUserBanned(banRecord)) {
          return authz.denyBannedRequest(req, res, banRecord);
        }

        const panelData = await fetchSkyportPanelData(skyportId);
        req.session.skyport = panelData.attributes;
        req.session.pterodactyl = panelData.attributes;

        await addDiscordServerMember(userData.id, tokenData.access_token, userData.username);

        await db.notification.create({
          data: { userId: user.id, action: "user:auth", name: "Sign in with Discord" },
        });

        log(
          "auth_discord",
          `**${user.username}** (${user.email}) logged in with Discord${isNewUser ? " (new account)" : ""}\nDiscord: \`${userData.username}\` (\`${userData.id}\`)\nIP: \`${clientIp || "unknown"}\``,
        );

        res.redirect("/dashboard");
      } catch (error) {
        console.error("Discord authentication failed:", error);

        if (error?.code === "P2002") {
          return redirectAuthError("discord_email_in_use");
        }

        if (error.response?.status === 400 || error.response?.status === 401) {
          return redirectAuthError("discord_oauth_error");
        }

        return redirectAuthError("discord_auth_failed");
      }
    },
  );

  app.post("/auth/discord/refresh", validate(schemas.emptyPayload), async (req, res) => {
    if (!authz.hasUserSession(req)) {
      return res.status(401).json({ error: "Not authenticated" });
    }

    const userId = authz.getSessionUser(req).id;
    const user = await db.user.findUnique({ where: { id: userId } });

    if (!user?.discordRefreshToken) {
      return res.status(400).json({ error: "No refresh token available" });
    }

    try {
      const response = await axios.post(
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
        },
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

      res.json({ message: "Token refreshed successfully" });
    } catch {
      res.status(500).json({ error: "Failed to refresh token" });
    }
  });
};
