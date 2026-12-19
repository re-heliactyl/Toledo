import assert from "node:assert/strict";
import { schemas } from "../handlers/validate.ts";
import { generateOpenApiSpec } from "../handlers/openapi.ts";

const settings = {
  name: "Toledo",
  logo: "/logo.svg",
  skyport: "https://panel.example.test",
  panelUrl: "https://panel.example.test",
  pterodactyl: "https://panel.example.test",
  features: {
    coinTransfer: true,
    boosts: true,
    staking: false,
    tickets: true,
    desktopApp: false,
    christmasEffects: false,
    adventCalendar: false,
    godPackVpnAccess: false,
  },
  desktopApp: { enabled: false, updaterUrl: "" },
};

assert.deepEqual(schemas.publicSettingsResponse.parse(settings), settings);
const extended = {
  ...settings,
  console: "/dashboard",
  tos: "/terms",
  features: { ...settings.features, futureFeature: false },
  desktopApp: { ...settings.desktopApp, channel: "stable" },
};
assert.deepEqual(schemas.publicSettingsResponse.parse(extended), extended);

for (const key of ["name", "logo", "skyport", "panelUrl", "pterodactyl", "features", "desktopApp"]) {
  const incomplete: Record<string, unknown> = { ...settings };
  delete incomplete[key];
  assert.equal(schemas.publicSettingsResponse.safeParse(incomplete).success, false, `Missing ${key}`);
}
for (const invalid of [
  { ...settings, name: null },
  { ...settings, features: { ...settings.features, staking: "false" } },
  { ...settings, features: { ...settings.features, futureFeature: "true" } },
  { ...settings, desktopApp: { enabled: false } },
  { ...settings, domain: 1 },
]) {
  assert.equal(schemas.publicSettingsResponse.safeParse(invalid).success, false);
}

const spec = generateOpenApiSpec({ website: { name: "Toledo" } });
const response = spec.paths?.["/api/v5/settings"]?.get?.responses?.[200];
assert.ok(response && "content" in response);
const schema = spec.components?.schemas?.publicSettingsResponse;
assert.ok(schema && "required" in schema);
assert.deepEqual(response.content?.["application/json"].schema, schema);
assert.ok(schema.required?.includes("features"));
assert.ok(schema.required?.includes("desktopApp"));
