import type { Application, Request, Response } from "express";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import { validate, schemas } from "../handlers/validate.ts";
import { adminWriteRateLimit, preferenceWriteRateLimit } from "../handlers/rateLimit.ts";
import createAuthz, { type AuthzDb, type AuthzRequest } from "../handlers/authz.ts";
import log from "../handlers/log.ts";
import { createThemeService, listThemes } from "../handlers/themes.ts";

export const HeliactylModule = {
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

interface ThemeUpdateBody {
  theme: string | null;
}

interface AdminThemeSettingsBody {
  defaultTheme?: string;
  allowUserThemes?: boolean;
}

/* Module */
export async function load(app: Application, db: PrismaClient): Promise<void> {
  const authz = createAuthz(db as unknown as AuthzDb);
  const themes = createThemeService(db);

  // A session waiting for 2FA is not yet an authenticated user.
  function getVerifiedUserId(req: AuthzRequest): string | null {
    if (!authz.hasUserSession(req) || req.session?.twoFactorPending) {
      return null;
    }
    return authz.getSessionUser(req)?.id || null;
  }

  app.get("/api/v5/theme", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    try {
      const payload = await themes.resolveForUser(getVerifiedUserId(req as AuthzRequest));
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
    async (req: Request, res: Response) => {
      const userId = getVerifiedUserId(req as AuthzRequest);
      if (!userId) {
        return res.status(401).json({ error: "Not authenticated" });
      }

      try {
        const body = req.body as ThemeUpdateBody;
        const result = await themes.setUserTheme(userId, body.theme);
        if (!result.ok) {
          return res.status(result.status).json({ error: result.error, code: result.code });
        }

        return res.json({ success: true, ...result.theme });
      } catch (error) {
        console.error("[THEMES] Failed to update user theme:", error);
        return res.status(500).json({ error: "Failed to update theme" });
      }
    }
  );

  app.get("/api/admin/themes", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    if (!(await authz.hasPermission(req as AuthzRequest, "admin.settings.manage"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const settings = await themes.getSettings();
      return res.json({ themes: listThemes(), ...settings });
    } catch (error) {
      console.error("[THEMES] Failed to read theme settings:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.patch(
    "/api/admin/themes",
    adminWriteRateLimit,
    validate(schemas.adminThemeSettingsUpdate),
    async (req: Request, res: Response) => {
      const authReq = req as AuthzRequest;
      if (!(await authz.hasPermission(authReq, "admin.settings.manage"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const body = req.body as AdminThemeSettingsBody;
        const settings = await themes.updateSettings(body);
        const actor = authz.getSessionUser(authReq)?.username || "Admin";
        log(
          "theme settings updated",
          `${actor} set the default theme to "${settings.defaultTheme}" and ${settings.allowUserThemes ? "enabled" : "disabled"} God Pack theme selection.`
        );
        return res.json({ success: true, themes: listThemes(), ...settings });
      } catch (error) {
        console.error("[THEMES] Failed to update theme settings:", error);
        return res.status(500).json({ error: "Internal server error" });
      }
    }
  );
}

export default { HeliactylModule, load };
