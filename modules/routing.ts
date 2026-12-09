import express from "express";
import type { Application, NextFunction, Request, Response } from "express";
import path from "path";
import { promises as fs } from "fs";
import chokidar from "chokidar";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import loadConfig from "../handlers/config.ts";

const settings = loadConfig("./config.toml");

export const HeliactylModule = {
  name: "Routing",
  version: "1.0.2",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Core module",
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

export async function load(app: Application, _db: PrismaClient): Promise<void> {
  const distPath = path.join(import.meta.dirname, "../../frontend/dist");
  const indexPath = path.join(distPath, "index.html");
  const devIndexPath = path.join(import.meta.dirname, "../../frontend/index.html");

  let cachedHtml: string | null = null;
  let isUsingDistBuild = false;

  const renderHtml = (html: string): string =>
    html.replace(/{{SITE_NAME}}/g, settings.website?.name || "Heliactyl");

  async function refreshHtmlCache(reason = "manual"): Promise<string> {
    try {
      const html = await fs.readFile(indexPath, "utf8");
      cachedHtml = renderHtml(html);
      isUsingDistBuild = true;
      console.log(`[ROUTING] Frontend HTML cache reloaded (${reason}) using dist build.`);
      return cachedHtml;
    } catch {
      const html = await fs.readFile(devIndexPath, "utf8");
      cachedHtml = renderHtml(html);
      isUsingDistBuild = false;
      console.log(`[ROUTING] Frontend HTML cache reloaded (${reason}) using dev source.`);
      return cachedHtml;
    }
  }

  await refreshHtmlCache("startup").catch(() => null);

  const watcher = chokidar.watch([indexPath, devIndexPath], {
    ignoreInitial: true,
    awaitWriteFinish: {
      stabilityThreshold: 150,
      pollInterval: 50,
    },
  });

  watcher.on("add", () => {
    void refreshHtmlCache("file added").catch(() => null);
  });
  watcher.on("change", () => {
    void refreshHtmlCache("file changed").catch(() => null);
  });
  watcher.on("unlink", () => {
    void refreshHtmlCache("file removed").catch(() => null);
  });

  app.get("/sw.js", (_req: Request, res: Response, next: NextFunction) => {
    // Strip global nocache() headers and allow conditional 304 Not Modified checks for SW updates.
    res.removeHeader("Surrogate-Control");
    res.removeHeader("Pragma");
    res.removeHeader("Expires");
    res.setHeader("Cache-Control", "no-cache");
    res.sendFile(
      "sw.js",
      {
        root: distPath,
        etag: true,
        lastModified: true,
        cacheControl: false,
      },
      (err) => {
        if (err && !res.headersSent) {
          res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
          next();
        }
      }
    );
  });

  app.use(
    "/",
    express.static(distPath, {
      fallthrough: true,
      index: false,
      etag: false,
      lastModified: false,
      setHeaders: (res: Response) => {
        res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      },
    })
  );

  app.get("/{*splat}", async (req: Request, res: Response, next: NextFunction) => {
    if (req.path.startsWith("/api/") || req.path.endsWith("/.websocket")) return next();

    try {
      const html = cachedHtml || (await refreshHtmlCache("request fallback"));

      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      res.setHeader("X-Frontend-Source", isUsingDistBuild ? "dist" : "dev");
      return res.send(html);
    } catch {
      return next();
    }
  });
}

export default { HeliactylModule, load };
