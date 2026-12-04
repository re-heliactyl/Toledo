"use strict";

const loadConfig = require("../handlers/config.js");
const settings = loadConfig("./config.toml");
const { validate, schemas } = require("../handlers/validate");
const createAuthz = require("../handlers/authz");
const { verifyStepUp } = require("../handlers/stepUp");
const {
  skyport,
  generateStrongPassword,
  extractSkyportError,
} = require("../handlers/skyportRuntime");

const HeliactylModule = {
  name: "Extras",
  version: "1.2.0",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Panel password & redirect utilities integrated with Skyport Panel v1",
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

module.exports.HeliactylModule = HeliactylModule;
module.exports.load = async function (app, db) {
  const authz = createAuthz(db);

  async function updatePassword(panelUserInfo, heliactylUserId, newPassword) {
    await skyport.application.users.update(panelUserInfo.id, {
      password: newPassword,
    });

    await db.user.update({
      where: { id: heliactylUserId },
      data: { sftpPassword: newPassword },
    });
  }

  function isSameOrigin(req) {
    const secFetchSite = req.headers?.["sec-fetch-site"];
    if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
      return false;
    }

    const origin = req.headers?.origin;
    if (origin) {
      try {
        const expectedOrigin = settings.website?.domain
          ? new URL(settings.website.domain).origin
          : null;
        const requestOrigin = new URL(origin).origin;
        const hostOrigin = req.headers?.host ? `${req.protocol || "http"}://${req.headers.host}` : null;
        if (
          requestOrigin !== expectedOrigin &&
          requestOrigin !== hostOrigin
        ) {
          return false;
        }
      } catch {
        return false;
      }
    }

    return true;
  }

  app.get("/api/password", validate(schemas.emptyPayload, "query"), async (req, res) => {
    if (!authz.hasUserSession(req)) return res.status(401).json({ error: "Not authenticated" });
    const sessionUser = authz.getSessionUser(req);

    const user = await db.user.findUnique({
      where: { id: sessionUser.id },
      select: { sftpPassword: true },
    });

    if (user?.sftpPassword) {
      return res.json({ password: user.sftpPassword });
    }

    return res.json({ password: null, initialized: false });
  });

  app.post("/api/password/init", validate(schemas.emptyPayload), async (req, res) => {
    if (!authz.hasUserSession(req)) return res.status(401).json({ error: "Not authenticated" });
    if (!isSameOrigin(req)) return res.status(403).json({ error: "Cross-origin request rejected" });
    const sessionUser = authz.getSessionUser(req);
    const panelUser = authz.getPanelUser(req);

    const user = await db.user.findUnique({
      where: { id: sessionUser.id },
      select: { sftpPassword: true },
    });

    if (user?.sftpPassword) {
      return res.json({ password: user.sftpPassword });
    }

    if (!panelUser?.id) {
      return res.status(401).json({ error: "Panel session not initialized" });
    }

    try {
      const newPassword = generateStrongPassword(
        settings.api?.client?.passwordgenerator?.length || 24,
      );
      await updatePassword(panelUser, sessionUser.id, newPassword);
      return res.json({ password: newPassword });
    } catch (error) {
      const err = extractSkyportError(error);
      console.error("[Skyport] Failed to generate panel password:", err.message);
      return res.status(err.status >= 400 && err.status < 500 ? err.status : 500).json({
        error: err.message || "Failed to generate panel password",
      });
    }
  });

  app.get("/panel", validate(schemas.emptyPayload, "query"), async (req, res) => {
    const domain = skyport.getConfig().domain;
    if (!domain) {
      return res.status(503).json({ error: "Skyport panel URL is not configured" });
    }
    res.redirect(domain);
  });

  const handleRegen = async (req, res) => {
    if (!authz.hasPanelSession(req) || !authz.hasUserSession(req)) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    if (!isSameOrigin(req)) {
      return res.status(403).json({ error: "Cross-origin request rejected" });
    }
    if (settings.api?.client?.allow?.regen !== true) {
      return res.status(403).json({ error: "You cannot regenerate your password currently." });
    }

    const panelUser = authz.getPanelUser(req);
    const sessionUser = authz.getSessionUser(req);

    const stepUp = await verifyStepUp(req, db, sessionUser.id, {
      requirePassword: true,
      requireMfa: false,
    });
    if (!stepUp.ok) {
      return res.status(stepUp.status).json({ error: stepUp.error });
    }

    try {
      const newPassword = generateStrongPassword(
        settings.api?.client?.passwordgenerator?.length || 24,
      );
      req.session.password = newPassword;

      await updatePassword(panelUser, sessionUser.id, newPassword);
      if (req.path === "/api/password/regen" || req.headers?.accept?.includes("application/json")) {
        return res.json({ success: true, password: newPassword });
      }
      return res.redirect("/security");
    } catch (error) {
      const err = extractSkyportError(error);
      console.error("[Skyport] Password regeneration error:", err.message);
      return res.status(500).json({ error: "Failed to regenerate password" });
    }
  };

  app.post("/regen", validate(schemas.stepUpBody), handleRegen);
  app.post("/api/password/regen", validate(schemas.stepUpBody), handleRegen);

  app.post("/api/password/change", validate(schemas.passwordChangeDirect), async (req, res) => {
    if (!authz.hasPanelSession(req) || !authz.hasUserSession(req)) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    if (!isSameOrigin(req)) {
      return res.status(403).json({ error: "Cross-origin request rejected" });
    }
    if (!settings.api?.client?.allow?.regen) {
      return res.status(403).json({ error: "Password changes are not allowed" });
    }

    const panelUser = authz.getPanelUser(req);
    const sessionUser = authz.getSessionUser(req);
    const { password } = req.body;

    try {
      await updatePassword(panelUser, sessionUser.id, password);
      res.json({ success: true, message: "Password updated successfully" });
    } catch (error) {
      const err = extractSkyportError(error);
      console.error("[Skyport] Password update error:", err.message);
      const status = err.status === 422 || err.status === 403 ? err.status : 500;
      res.status(status).json({
        error:
          err.status === 422
            ? err.message ||
              "Password must be at least 12 characters and include uppercase, lowercase, numbers, and symbols."
            : "Failed to update password",
      });
    }
  });
};
