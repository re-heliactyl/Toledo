import assert from "node:assert";
import { schemas } from "../handlers/validate.ts";
import {
  THEME_IDS,
  DEFAULT_THEME_ID,
  THEME_SETTINGS_KEY,
  createThemeService,
  normalizeThemeSettings,
} from "../handlers/themes.ts";

interface MockUserThemeRow {
  uiTheme?: string | null;
}

interface MockPackRow {
  status: string;
  expiresAt: Date;
}

function createMockDb({
  packs = {},
  users = {},
}: {
  packs?: Record<string, MockPackRow>;
  users?: Record<string, MockUserThemeRow>;
} = {}) {
  const kv = new Map<string, string>();
  const calls = { userPackFindFirst: 0, kvFindUnique: 0 };

  return {
    calls,
    kv,
    users,
    packs,
    heliactyl: {
      async findUnique({ where }: { where: { key: string } }) {
        calls.kvFindUnique += 1;
        return kv.has(where.key) ? { key: where.key, value: kv.get(where.key) ?? "" } : null;
      },
      async upsert({
        where,
        create,
        update,
      }: {
        where: { key: string };
        create: { value: string };
        update: { value: string };
      }) {
        kv.set(where.key, kv.has(where.key) ? update.value : create.value);
        return { key: where.key, value: kv.get(where.key) ?? "" };
      },
    },
    user: {
      async findUnique({ where }: { where: { id: string } }) {
        const u = users[where.id];
        return u ? { uiTheme: u.uiTheme ?? null } : null;
      },
      async update({ where, data }: { where: { id: string }; data: MockUserThemeRow }) {
        users[where.id] = { ...(users[where.id] ?? {}), ...data };
        return users[where.id];
      },
    },
    userPack: {
      async findFirst({
        where,
      }: {
        where: { userId: string; type: string; status: string; expiresAt: { gt: Date } };
      }) {
        calls.userPackFindFirst += 1;
        const pack = packs[where.userId];
        if (!pack || where.type !== "god_pack" || pack.status !== where.status) return null;
        if (!(pack.expiresAt > where.expiresAt.gt)) return null;
        return { expiresAt: pack.expiresAt };
      },
    },
  };
}

async function runTests(): Promise<void> {
  console.log("--- Testing UI themes ---");

  // 1. Schemas only accept registry ids
  assert.deepStrictEqual(THEME_IDS.includes(DEFAULT_THEME_ID), true);
  assert.strictEqual(schemas.userThemeUpdate.parse({ theme: "skyport" }).theme, "skyport");
  assert.strictEqual(schemas.userThemeUpdate.parse({ theme: null }).theme, null);
  assert.strictEqual(schemas.userThemeUpdate.safeParse({ theme: "../evil" }).success, false);
  assert.strictEqual(schemas.userThemeUpdate.safeParse({ theme: "skyport", css: "body{}" }).success, false, "unknown keys rejected");
  assert.strictEqual(schemas.adminThemeSettingsUpdate.safeParse({}).success, false, "empty admin patch rejected");
  assert.strictEqual(schemas.adminThemeSettingsUpdate.safeParse({ defaultTheme: "nope" }).success, false);
  assert.strictEqual(schemas.adminThemeSettingsUpdate.safeParse({ allowUserThemes: "yes" }).success, false);
  assert.strictEqual(schemas.adminThemeSettingsUpdate.safeParse({ defaultTheme: "skyport" }).success, true);
  console.log("✔ Zod schemas restrict themes to the registry");

  // 2. Settings normalization tolerates corrupt storage
  assert.deepStrictEqual(normalizeThemeSettings({ defaultTheme: "x", allowUserThemes: "y" }), {
    defaultTheme: DEFAULT_THEME_ID,
    allowUserThemes: true,
  });
  type ThemeDb = Parameters<typeof createThemeService>[0];
  const corruptDb = createMockDb();
  corruptDb.kv.set(THEME_SETTINGS_KEY, "{not json");
  assert.strictEqual(
    (await createThemeService(corruptDb as unknown as ThemeDb).getSettings()).defaultTheme,
    DEFAULT_THEME_ID,
  );
  console.log("✔ Corrupt settings fall back to defaults");

  // 3. Anonymous and non-entitled users get the operator default
  const future = new Date(Date.now() + 86400000);
  const past = new Date(Date.now() - 1000);
  const db = createMockDb({
    users: {
      god: { uiTheme: "skyport" },
      expired: { uiTheme: "skyport" },
      free: { uiTheme: "skyport" },
    },
    packs: {
      god: { status: "active", expiresAt: future },
      expired: { status: "active", expiresAt: past },
    },
  });
  const service = createThemeService(db as unknown as ThemeDb);

  const anon = await service.resolveForUser(null);
  assert.strictEqual(anon.effectiveTheme, DEFAULT_THEME_ID);
  assert.strictEqual(anon.user, null);
  assert.ok(anon.themes.length >= 2);

  const god = await service.resolveForUser("god");
  assert.strictEqual(god.user?.canCustomize, true);
  assert.strictEqual(god.effectiveTheme, "skyport");

  const expired = await service.resolveForUser("expired");
  assert.strictEqual(expired.user?.canCustomize, false);
  assert.strictEqual(expired.effectiveTheme, DEFAULT_THEME_ID, "expired pack falls back to default");

  const free = await service.resolveForUser("free");
  assert.strictEqual(free.effectiveTheme, DEFAULT_THEME_ID, "stored preference ignored without God Pack");
  console.log("✔ Effective theme honours God Pack entitlement");

  // 4. Writes are gated server-side
  const denied = await service.setUserTheme("free", "toledo");
  assert.strictEqual(denied.ok, false);
  assert.strictEqual(denied.code, "GOD_PACK_REQUIRED");
  assert.strictEqual(db.users.free?.uiTheme, "skyport", "denied write must not persist");

  const invalid = await service.setUserTheme("god", "<script>");
  assert.strictEqual(invalid.ok, false);
  assert.strictEqual(invalid.code, "INVALID_THEME");

  const ok = await service.setUserTheme("god", "toledo");
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(db.users.god?.uiTheme, "toledo");
  assert.strictEqual(ok.theme?.effectiveTheme, "toledo");

  const reset = await service.setUserTheme("god", null);
  assert.strictEqual(reset.ok, true);
  assert.strictEqual(db.users.god?.uiTheme, null);
  console.log("✔ Personal theme writes require God Pack and registry ids");

  // 5. Entitlement is re-read from the DB on write even when cached as entitled
  const godPack = db.packs.god;
  assert.ok(godPack);
  godPack.status = "cancelled";
  await service.resolveForUser("god"); // may hit cache
  const afterCancel = await service.setUserTheme("god", "skyport");
  assert.strictEqual(afterCancel.ok, false, "cancelled pack cannot write despite warm cache");
  godPack.status = "active";
  console.log("✔ Writes bypass the entitlement cache");

  // 6. Admin settings: default theme + disabling user themes
  const updated = await service.updateSettings({ defaultTheme: "skyport", allowUserThemes: false });
  assert.deepStrictEqual(updated, { defaultTheme: "skyport", allowUserThemes: false });
  const godWhileDisabled = await service.resolveForUser("god");
  assert.strictEqual(godWhileDisabled.user?.canCustomize, false);
  assert.strictEqual(godWhileDisabled.effectiveTheme, "skyport");
  const disabledWrite = await service.setUserTheme("god", "toledo");
  assert.strictEqual(disabledWrite.ok, false);
  assert.strictEqual(disabledWrite.code, "USER_THEMES_DISABLED");
  console.log("✔ Admin default theme and toggle are applied");

  // 7. Caching: repeated reads do not hit the database
  const cachedDb = createMockDb({
    users: { god: {} },
    packs: { god: { status: "active", expiresAt: future } },
  });
  const cachedService = createThemeService(cachedDb as unknown as ThemeDb);
  await Promise.all(Array.from({ length: 50 }, () => cachedService.resolveForUser("god")));
  await cachedService.resolveForUser("god");
  assert.ok(cachedDb.calls.kvFindUnique <= 1, `settings read coalesced (got ${cachedDb.calls.kvFindUnique})`);
  assert.strictEqual(cachedDb.calls.userPackFindFirst, 1, "concurrent entitlement reads coalesced");
  const before = cachedDb.calls.userPackFindFirst;
  await cachedService.resolveForUser("god");
  assert.strictEqual(cachedDb.calls.userPackFindFirst, before, "warm cache avoids DB lookup");
  console.log("✔ Settings and entitlement are cached");

  console.log("All theme tests passed.");
}

runTests().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
