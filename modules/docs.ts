/* --------------------------------------------- */
/* API Documentation (OpenAPI 3.1 / Swagger UI)  */
/* --------------------------------------------- */

import swaggerUi from "swagger-ui-express";
import type { Application, NextFunction, Request, Response } from "express";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import loadConfig from "../handlers/config.ts";
import { generateOpenApiSpec } from "../handlers/openapi.ts";

export const HeliactylModule = {
  name: "API Documentation",
  version: "1.0.0",
  api_level: 4,
  target_platform: "10.0.0",
  description: "Interactive OpenAPI 3.1 & Swagger UI documentation",
  author: {
    name: "aachul123",
    email: "ludo@overnode.fr",
    url: "https://achul123.pages.dev/",
  },
  dependencies: [],
  permissions: [],
  routes: [
    { path: "/api/docs", method: "GET" },
    { path: "/api/docs/openapi.json", method: "GET" },
  ],
  config: {},
  hooks: [],
  tags: ["core", "docs", "api"],
  license: "MIT",
};

export async function load(app: Application, _db: PrismaClient): Promise<void> {
  let cachedSpec: ReturnType<typeof generateOpenApiSpec> | null = null;

  function getSpec(): ReturnType<typeof generateOpenApiSpec> {
    if (!cachedSpec) {
      cachedSpec = generateOpenApiSpec();
    }
    return cachedSpec;
  }

  // Raw OpenAPI 3.1 JSON Specification
  app.get("/api/docs/openapi.json", (_req: Request, res: Response) => {
    res.json(getSpec());
  });

  // Interactive Swagger UI
  app.use("/api/docs", swaggerUi.serve, (req: Request, res: Response, next: NextFunction) => {
    let customSiteTitle = "Toledo API Documentation";
    try {
      const cfg = loadConfig("./config.toml");
      const rawName = cfg.website?.name?.trim() || "Toledo";
      const appName =
        rawName.toLowerCase() === "heliactyl"
          ? "Heliactyl Next"
          : rawName.charAt(0).toUpperCase() + rawName.slice(1);
      customSiteTitle = `${appName} API Documentation`;
    } catch {
      customSiteTitle = "Toledo API Documentation";
    }

    swaggerUi.setup(getSpec(), {
      customSiteTitle,
      customCss: ".swagger-ui .topbar { display: none }",
      swaggerOptions: {
        persistAuthorization: true,
      },
    })(req, res, next);
  });
}

export default { HeliactylModule, load };
