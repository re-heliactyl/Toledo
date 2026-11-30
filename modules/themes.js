const { validate, schemas } = require("../handlers/validate");
const { adminWriteRateLimit, preferenceWriteRateLimit } = require("../handlers/rateLimit");
const createAuthz = require("../handlers/authz");
const log = require("../handlers/log.js");
const { createThemeService, listThemes } = require("../handlers/themes");

const HeliactylModule = {
  name: "Themes",
  version: "1.0.0",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Dashboard UI themes: operator default theme and God Pack personal theme selection",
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
  tags: ["core"],
  license: "MIT",
};

/* Module */
module.exports.HeliactylModule = HeliactylModule;
module.exports.load = async function (app, db) {
  const authz = createAuthz(db);
  const themes = createThemeService(db);

  // A session waiting for 2FA is not yet an authenticated user.
  function getVerifiedUserId(req) {
    if (!authz.hasUserSession(req) || req.session?.twoFactorPending) {
      return null;
    }
    return authz.getSessionUser(req)?.id || null;
  }

  app.get("/api/v5/theme", validate(schemas.emptyPayload, "query"), async (req, res) => {
    try {
      const payload = await themes.resolveForUser(getVerifiedUserId(req));
      res.set("Cache-Control", "private, no-store");
      res.json(payload);
    } catch (error) {
      console.error("[THEMES] Failed to resolve theme:", error);
      res.status(500).json({ error: "Failed to resolve theme" });
    }
  });

  app.put(
    "/api/v5/account/theme",
    preferenceWriteRateLimit,
    validate(schemas.userThemeUpdate),
    async (req, res) => {
      const userId = getVerifiedUserId(req);
      if (!userId) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      try {
        const result = await themes.setUserTheme(userId, req.body.theme);
        if (!result.ok) {
          return res.status(result.status).json({ error: result.error, code: result.code });
        }

        res.json({ success: true, ...result.theme });
      } catch (error) {
        console.error("[THEMES] Failed to update user theme:", error);
        res.status(500).json({ error: "Failed to update theme" });
      }
    }
  );

  app.get("/api/admin/themes", validate(schemas.emptyPayload, "query"), async (req, res) => {
    if (!(await authz.hasPermission(req, "admin.settings.manage"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const settings = await themes.getSettings();
      res.json({ themes: listThemes(), ...settings });
    } catch (error) {
      console.error("[THEMES] Failed to read theme settings:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.patch(
    "/api/admin/themes",
    adminWriteRateLimit,
    validate(schemas.adminThemeSettingsUpdate),
    async (req, res) => {
      if (!(await authz.hasPermission(req, "admin.settings.manage"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const settings = await themes.updateSettings(req.body);
        log(
          "theme settings updated",
          `${req.session.userinfo.username} set the default theme to "${settings.defaultTheme}" and ${settings.allowUserThemes ? "enabled" : "disabled"} God Pack theme selection.`
        );
        res.json({ success: true, themes: listThemes(), ...settings });
      } catch (error) {
        console.error("[THEMES] Failed to update theme settings:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    }
  );
};
