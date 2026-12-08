import fs from "node:fs";
import path from "node:path";
import loadConfig, { closeConfigWatchers } from "../handlers/config.ts";
import { generateOpenApiSpec, type ToledoConfig } from "../handlers/openapi.ts";

console.log("Generating OpenAPI 3.1 specification from Zod schemas and routes...");
// Load universal defaults from example_config.toml so local config.toml branding never leaks into committed specs.
const exampleConfigPath = path.join(import.meta.dirname, "..", "example_config.toml");
const exampleConfig = loadConfig(exampleConfigPath);
const rawDomain = exampleConfig.website?.domain?.trim() ?? "";
const isLocalDomain = /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?(\/|$)/i.test(rawDomain);
const universalConfig: ToledoConfig = {
  version: exampleConfig.version,
  website: {
    name: exampleConfig.website?.name,
    domain: isLocalDomain ? "" : rawDomain,
  },
};

const spec = generateOpenApiSpec(universalConfig);
await closeConfigWatchers();
const json = JSON.stringify(spec, null, 2);

// 1. Save in server-toledo/openapi.json
const serverOutputPath = path.join(import.meta.dirname, "..", "openapi.json");
fs.writeFileSync(serverOutputPath, json, "utf8");
console.log("✓ Saved: " + serverOutputPath);

// 2. Save in root toledo/openapi.json
const rootOutputPath = path.join(import.meta.dirname, "..", "..", "openapi.json");
fs.writeFileSync(rootOutputPath, json, "utf8");
console.log("✓ Saved: " + rootOutputPath);

console.log("Summary:");
console.log("  OpenAPI Version: " + spec.openapi);
console.log("  Total Endpoints: " + Object.keys(spec.paths ?? {}).length);
console.log("  Total Schemas:   " + Object.keys(spec.components?.schemas ?? {}).length);
console.log("OpenAPI 3.1 specification successfully generated!");
process.exit(0);
