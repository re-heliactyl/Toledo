import type { Application, Request, Response } from "express";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import loadConfig from "../handlers/config.ts";
import { validate, schemas } from "../handlers/validate.ts";

export const HeliactylModule = {
  name: "PWA",
  version: "1.0.1",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Web app manifest and home screen icon for the installable (standalone) dashboard",
  author: {
    name: "pandev",
    email: "matheus@overnode.fr",
    url: "https://github.com/pandev22",
  },
  dependencies: [],
  permissions: [],
  routes: [
    { path: "/api/v5/pwa/manifest.webmanifest", method: "GET" },
    { path: "/api/v5/pwa/icon", method: "GET" },
  ],
  config: {},
  hooks: [],
  tags: ["core"],
  license: "MIT",
};

interface PwaSettings {
  enabled?: boolean;
  name?: string;
  short_name?: string;
  icon?: string;
}

// Matches the standalone app canvas so the splash screen and status bar blend in.
const APP_BACKGROUND = "#0a0a0a";
const PWA_CACHE_CONTROL = "public, max-age=3600, stale-while-revalidate=86400";

function setPwaCacheHeaders(res: Response): void {
  // Strip headers added by global nocache() so browsers and CDNs can cache PWA assets.
  res.removeHeader("Surrogate-Control");
  res.removeHeader("Pragma");
  res.removeHeader("Expires");
  res.setHeader("Cache-Control", PWA_CACHE_CONTROL);
}

function readPwaSettings(): { enabled: boolean; name: string; shortName: string; icon: string } {
  const settings = loadConfig("./config.toml");
  const pwa = ((settings as unknown as { pwa?: PwaSettings }).pwa ?? {});
  const name = pwa.name || settings.website?.name || "Heliactyl";
  return {
    enabled: pwa.enabled !== false,
    name,
    shortName: pwa.short_name || name,
    icon: pwa.icon || settings.website?.logo || "",
  };
}

function iconMimeType(url: string): string {
  const clean = url.split("?")[0].toLowerCase();
  if (clean.endsWith(".svg")) return "image/svg+xml";
  if (clean.endsWith(".webp")) return "image/webp";
  if (clean.endsWith(".jpg") || clean.endsWith(".jpeg")) return "image/jpeg";
  return "image/png";
}

/* Module */
export async function load(app: Application, _db: PrismaClient): Promise<void> {
  // Served under /api/ so the SPA catch-all in the routing module never shadows it.
  app.get("/api/v5/pwa/manifest.webmanifest", validate(schemas.emptyPayload, "query"), (_req: Request, res: Response) => {
    const pwa = readPwaSettings();
    if (!pwa.enabled) {
      res.status(404).json({ error: "The installable app is disabled" });
      return;
    }

    res.set("Content-Type", "application/manifest+json; charset=utf-8");
    setPwaCacheHeaders(res);
    res.send(
      JSON.stringify({
        id: "/",
        name: pwa.name,
        short_name: pwa.shortName,
        start_url: "/dashboard",
        scope: "/",
        display: "standalone",
        orientation: "portrait",
        background_color: APP_BACKGROUND,
        theme_color: APP_BACKGROUND,
        icons: pwa.icon
          ? [
              { src: pwa.icon, sizes: "512x512", type: iconMimeType(pwa.icon), purpose: "any" },
              { src: pwa.icon, sizes: "192x192", type: iconMimeType(pwa.icon), purpose: "any" },
            ]
          : [],
      })
    );
  });

  // iOS reads the home screen icon from <link rel="apple-touch-icon">, not the manifest.
  app.get("/api/v5/pwa/icon", validate(schemas.emptyPayload, "query"), (_req: Request, res: Response) => {
    const pwa = readPwaSettings();
    if (!pwa.enabled || !pwa.icon) {
      res.status(404).end();
      return;
    }
    setPwaCacheHeaders(res);
    res.redirect(302, pwa.icon);
  });
}

export default { HeliactylModule, load };
