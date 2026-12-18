import type { Application, Request, Response } from "express";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import createAuthz, { type AuthzDb, type AuthzRequest } from "../handlers/authz.ts";
import { validate, schemas } from "../handlers/validate.ts";
import { getAdsConfig, toPublicAdsConfig } from "../handlers/adsConfig.ts";
import { resolveUserAdStatus, type AdsExemptionDb } from "../handlers/adsExemption.ts";

export const HeliactylModule = {
  name: "Ads",
  version: "1.0.0",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Public monetization configuration and user ad-free exemption resolver",
  author: {
    name: "pan_dev",
    email: "matheus@overnode.fr",
    url: "https://github.com/re-heliactyl",
  },
  dependencies: [],
  permissions: [],
  routes: [
    {
      path: "/api/ads/config",
      method: "GET",
      description: "Get public ads configuration and ad-free exemption status",
    },
  ],
  config: {},
  hooks: [],
  tags: ["ads", "monetization"],
  license: "MIT",
};

export async function load(app: Application, db: PrismaClient): Promise<void> {
  const authz = createAuthz(db as unknown as AuthzDb);

  app.get(
    "/api/ads/config",
    validate(schemas.emptyPayload, "query"),
    async (req: Request, res: Response) => {
      try {
        const adsConfig = getAdsConfig();
        const authReq = req as unknown as AuthzRequest;
        const sessionUser = authz.getSessionUser(authReq);
        const twoFactorPending = Boolean(authReq.session?.twoFactorPending);

        let adStatus = { adFree: false, adFreeReason: null } as Awaited<
          ReturnType<typeof resolveUserAdStatus>
        >;

        if (sessionUser?.id && !twoFactorPending) {
          const isRootAdmin = await authz.getAdminStatus(authReq);
          adStatus = await resolveUserAdStatus(
            db as unknown as AdsExemptionDb,
            String(sessionUser.id),
            {
              config: adsConfig,
              isRootAdmin,
            },
          );
        }

        const payload = toPublicAdsConfig(adsConfig, adStatus, {
          dntHeader: req.get("dnt") ?? null,
        });

        res.setHeader("Cache-Control", "private, no-store");
        return res.json(payload);
      } catch (error: unknown) {
        console.error("[ADS] Failed to resolve /api/ads/config:", error);
        return res.status(500).json({ error: "Internal server error" });
      }
    },
  );
}

export default { HeliactylModule, load };
