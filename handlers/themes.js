"use strict";

/**
 * UI theme service.
 *
 * Themes are a closed, code-defined registry: the frontend ships the matching
 * stylesheets and the backend only ever stores and returns registry ids. No
 * operator- or user-supplied CSS is accepted, which removes any style or
 * script injection surface.
 *
 * Storage:
 *  - Global settings (default theme, user selection toggle) live in the
 *    `heliactyl` key/value table under THEME_SETTINGS_KEY.
 *  - The per-user preference lives in `User.uiTheme` (nullable = follow default).
 *
 * Entitlement:
 *  - Only users with an active, non-expired God Pack may pick their own theme.
 *  - Entitlement is evaluated on every read, so an expired or cancelled pack
 *    silently falls back to the operator default without touching user rows.
 *
 * Caching (per process, short TTL so multiple instances converge quickly):
 *  - Global settings: 15 s.
 *  - Per-user entitlement + preference: 60 s, invalidated locally on writes.
 */

const LRU = require("lru-cache");

const THEME_REGISTRY = Object.freeze([
  Object.freeze({
    id: "toledo",
    name: "Toledo",
    description: "The original Toledo look: deep blue-black surfaces and slate accents.",
    preview: Object.freeze({ layout: "classic", background: "#08090c", surface: "#202229", border: "#2e3337", accent: "#ffffff", muted: "#95a1ad" }),
  }),
  Object.freeze({
    id: "skyport",
    name: "Skyport",
    description: "Neutral graphite palette, red brand accent and inset content shell inspired by Skyport Panel v1.",
    preview: Object.freeze({ layout: "inset", background: "#0a0a0a", surface: "#171717", border: "#2a2a2a", accent: "#d92400", muted: "#a1a1a1" }),
  }),
]);

const THEME_IDS = Object.freeze(THEME_REGISTRY.map((theme) => theme.id));
const THEME_ID_SET = new Set(THEME_IDS);
const DEFAULT_THEME_ID = "toledo";
const THEME_SETTINGS_KEY = "ui-theme-settings";
const USER_THEME_REQUIREMENT = "god_pack";

const DEFAULT_THEME_SETTINGS = Object.freeze({
  defaultTheme: DEFAULT_THEME_ID,
  allowUserThemes: true,
});

function isThemeId(value) {
  return typeof value === "string" && THEME_ID_SET.has(value);
}

function normalizeThemeSettings(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  return {
    defaultTheme: isThemeId(source.defaultTheme) ? source.defaultTheme : DEFAULT_THEME_SETTINGS.defaultTheme,
    allowUserThemes:
      typeof source.allowUserThemes === "boolean" ? source.allowUserThemes : DEFAULT_THEME_SETTINGS.allowUserThemes,
  };
}

function listThemes() {
  return THEME_REGISTRY.map((theme) => ({
    id: theme.id,
    name: theme.name,
    description: theme.description,
    preview: { ...theme.preview },
  }));
}

function createThemeService(db, options = {}) {
  const settingsTtlMs = options.settingsTtlMs ?? 15 * 1000;
  const userTtlMs = options.userTtlMs ?? 60 * 1000;
  const now = options.now ?? (() => new Date());

  const settingsCache = new LRU({ max: 1, ttl: settingsTtlMs });
  const userCache = new LRU({ max: options.userCacheSize ?? 10000, ttl: userTtlMs });
  const pendingUserReads = new Map();
  let pendingSettingsRead = null;

  async function readSettingsFromDb() {
    const row = await db.heliactyl.findUnique({ where: { key: THEME_SETTINGS_KEY } });
    if (!row?.value) {
      return { ...DEFAULT_THEME_SETTINGS };
    }

    try {
      return normalizeThemeSettings(JSON.parse(row.value));
    } catch {
      return { ...DEFAULT_THEME_SETTINGS };
    }
  }

  async function getSettings() {
    const cached = settingsCache.get("settings");
    if (cached) return cached;

    // Coalesce concurrent cache misses into a single DB read.
    if (!pendingSettingsRead) {
      const readPromise = readSettingsFromDb()
        .then((value) => {
          if (pendingSettingsRead === readPromise) {
            settingsCache.set("settings", value);
          }
          return value;
        })
        .finally(() => {
          if (pendingSettingsRead === readPromise) {
            pendingSettingsRead = null;
          }
        });
      pendingSettingsRead = readPromise;
    }

    return pendingSettingsRead;
  }

  async function updateSettings(patch) {
    const current = await readSettingsFromDb();
    const next = normalizeThemeSettings({ ...current, ...patch });
    const value = JSON.stringify(next);

    await db.heliactyl.upsert({
      where: { key: THEME_SETTINGS_KEY },
      create: { key: THEME_SETTINGS_KEY, value },
      update: { value },
    });

    pendingSettingsRead = null;
    settingsCache.set("settings", next);
    return next;
  }

  async function readUserState(userId) {
    const [user, godPack] = await Promise.all([
      db.user.findUnique({ where: { id: userId }, select: { uiTheme: true } }),
      db.userPack.findFirst({
        where: { userId, type: USER_THEME_REQUIREMENT, status: "active", expiresAt: { gt: now() } },
        select: { expiresAt: true },
      }),
    ]);

    return {
      selectedTheme: isThemeId(user?.uiTheme) ? user.uiTheme : null,
      hasRequiredPack: Boolean(godPack),
      // Never cache entitlement past the pack expiry.
      entitlementExpiresAt: godPack?.expiresAt ? new Date(godPack.expiresAt).getTime() : null,
    };
  }

  async function getUserState(userId) {
    const cached = userCache.get(userId);
    if (cached && (!cached.entitlementExpiresAt || cached.entitlementExpiresAt > now().getTime())) {
      return cached;
    }

    // Coalesce concurrent misses for the same user into a single DB round trip.
    let pending = pendingUserReads.get(userId);
    if (!pending) {
      pending = readUserState(userId)
        .then((state) => {
          // Skip caching if a write invalidated this user while we were reading.
          if (pendingUserReads.get(userId) === pending) {
            userCache.set(userId, state);
          }
          return state;
        })
        .finally(() => {
          if (pendingUserReads.get(userId) === pending) {
            pendingUserReads.delete(userId);
          }
        });
      pendingUserReads.set(userId, pending);
    }

    return pending;
  }

  function invalidateUser(userId) {
    userCache.delete(userId);
    pendingUserReads.delete(userId);
  }

  /**
   * Resolves the theme payload for a request. `userId` may be null for
   * anonymous visitors.
   */
  async function resolveForUser(userId) {
    const settings = await getSettings();
    const base = {
      themes: listThemes(),
      defaultTheme: settings.defaultTheme,
      allowUserThemes: settings.allowUserThemes,
      effectiveTheme: settings.defaultTheme,
      user: null,
    };

    if (!userId) return base;

    const state = await getUserState(userId);
    const canCustomize = settings.allowUserThemes && state.hasRequiredPack;
    const selectedTheme = state.selectedTheme;

    return {
      ...base,
      effectiveTheme: canCustomize && selectedTheme ? selectedTheme : settings.defaultTheme,
      user: {
        selectedTheme,
        canCustomize,
        requirement: USER_THEME_REQUIREMENT,
      },
    };
  }

  /**
   * Persists the user's preference. Callers must have validated `theme`
   * against the registry; entitlement is re-checked here from the database
   * (bypassing the cache) so a stale cache can never grant access.
   */
  async function setUserTheme(userId, theme) {
    if (theme !== null && !isThemeId(theme)) {
      return { ok: false, status: 400, code: "INVALID_THEME", error: "Unknown theme" };
    }

    const settings = await getSettings();
    if (!settings.allowUserThemes) {
      return { ok: false, status: 403, code: "USER_THEMES_DISABLED", error: "Theme customization is disabled by the administrator" };
    }

    invalidateUser(userId);
    const state = await readUserState(userId);
    if (!state.hasRequiredPack) {
      return { ok: false, status: 403, code: "GOD_PACK_REQUIRED", error: "Theme customization requires an active God Pack" };
    }

    await db.user.update({ where: { id: userId }, data: { uiTheme: theme } });
    invalidateUser(userId);

    return { ok: true, theme: await resolveForUser(userId) };
  }

  return {
    getSettings,
    updateSettings,
    resolveForUser,
    setUserTheme,
    invalidateUser,
  };
}

module.exports = {
  THEME_IDS,
  DEFAULT_THEME_ID,
  THEME_SETTINGS_KEY,
  USER_THEME_REQUIREMENT,
  isThemeId,
  listThemes,
  normalizeThemeSettings,
  createThemeService,
};
