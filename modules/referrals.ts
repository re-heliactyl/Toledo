import type { Application, Request, Response } from "express";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import { validate, schemas } from "../handlers/validate.ts";
import createAuthz, { type AuthzDb, type AuthzRequest } from "../handlers/authz.ts";

export const HeliactylModule = {
  name: "Referrals",
  version: "1.1.1",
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

interface ReferralCodePayload {
  code?: string;
}

type ClaimResult = { error: string } | { success: true };

/* Module */
export async function load(app: Application, db: PrismaClient): Promise<void> {
  const authz = createAuthz(db as unknown as AuthzDb);

  app.post("/generate", validate(schemas.referralGenerate), async (req: Request, res: Response) => {
    const authReq = req as AuthzRequest;
    if (!authz.hasUserSession(authReq)) return res.redirect("/login");
    if (!authz.hasPanelSession(authReq)) return res.redirect("/login");
    const sessionUser = authz.getSessionUser(authReq);
    if (!sessionUser) return res.redirect("/login");

    const freshUser = await db.user.findUnique({
      where: { id: sessionUser.id },
      select: { isBanned: true },
    });
    if (freshUser?.isBanned) return res.json({ error: "Your account is banned" });

    const body = (req.body as ReferralCodePayload | undefined) || {};
    const query = req.query as ReferralCodePayload | undefined;
    const code = body.code || (typeof query?.code === "string" ? query.code : undefined);
    if (!code) {
      return res.json({ error: "No code provided" });
    }

    const referralCode = code;
    // check if the referral code is less than 16 characters and has no spaces
    if (referralCode.length > 15 || referralCode.includes(" ")) {
      return res.json({ error: "Invalid code" });
    }

    // check if the referral code already exists
    const existing = await db.referral.findUnique({
      where: { code: referralCode },
    });

    if (existing) {
      return res.json({ error: "Code already exists" });
    }

    // Check if user already has a referral code
    const userReferral = await db.referral.findUnique({
      where: { userId: sessionUser.id },
    });

    if (userReferral) {
      return res.json({ error: `You already have a referral code [${userReferral.code}]` });
    }

    // Save the referral code
    await db.referral.create({
      data: {
        code: referralCode,
        userId: sessionUser.id,
        createdAt: new Date(),
      },
    });

    return res.json({ success: "Referral code created" });
  });

  app.post("/claim", validate(schemas.referralClaim), async (req: Request, res: Response) => {
    const authReq = req as AuthzRequest;
    if (!authz.hasUserSession(authReq)) return res.redirect("/login");
    if (!authz.hasPanelSession(authReq)) return res.redirect("/login");
    const sessionUser = authz.getSessionUser(authReq);
    if (!sessionUser) return res.redirect("/login");

    const freshUser = await db.user.findUnique({
      where: { id: sessionUser.id },
      select: { isBanned: true },
    });
    if (freshUser?.isBanned) return res.json({ error: "Your account is banned" });

    const body = (req.body as ReferralCodePayload | undefined) || {};
    const query = req.query as ReferralCodePayload | undefined;
    const code = body.code || (typeof query?.code === "string" ? query.code : undefined);
    if (!code) {
      return res.json({ error: "No code provided" });
    }

    const referralCode = code;

    try {
      const claimResult: ClaimResult = await db.$transaction(async (tx) => {
        const referral = await tx.referral.findUnique({
          where: { code: referralCode },
          select: {
            id: true,
            userId: true,
            claimedById: true,
          },
        });

        if (!referral) {
          return { error: "Invalid referral code" };
        }

        if (referral.userId === sessionUser.id) {
          return { error: "You cannot claim your own referral code" };
        }

        if (referral.claimedById) {
          return { error: "This referral code has already been used by someone else" };
        }

        const alreadyClaimed = await tx.referral.findFirst({
          where: { claimedById: sessionUser.id },
          select: { id: true },
        });

        if (alreadyClaimed) {
          return {
            error: "You have already claimed a referral code. Each account can only use one referral code.",
          };
        }

        // Verify referral owner still exists and is not banned
        const owner = await tx.user.findUnique({
          where: { id: referral.userId },
          select: { id: true, isBanned: true },
        });

        if (!owner) {
          return { error: "The referral code owner's account no longer exists" };
        }

        if (owner.isBanned) {
          return { error: "This referral code is no longer valid" };
        }

        // Mark code as claimed atomically first so concurrent requests cannot double-claim
        const claimed = await tx.referral.updateMany({
          where: { id: referral.id, claimedById: null },
          data: {
            claimedById: sessionUser.id,
            claimedAt: new Date(),
          },
        });
        if (claimed.count !== 1) {
          return { error: "This referral code has already been used by someone else" };
        }

        // Award the owner
        await tx.user.update({
          where: { id: referral.userId },
          data: { coins: { increment: 80 } },
        });

        await tx.transaction.create({
          data: {
            userId: referral.userId,
            type: "earn",
            amount: 80,
            description: `Referral bonus from claimer ${sessionUser.id}`,
          },
        });

        // Award the claimer
        await tx.user.update({
          where: { id: sessionUser.id },
          data: { coins: { increment: 250 } },
        });

        await tx.transaction.create({
          data: {
            userId: sessionUser.id,
            type: "earn",
            amount: 250,
            description: `Claimed referral code: ${referralCode}`,
          },
        });

        return { success: true };
      });

      if ("error" in claimResult) {
        console.warn(
          `Referral claim rejected: user=${sessionUser.id} code=${referralCode} reason="${claimResult.error}"`
        );
        return res.json({ error: claimResult.error });
      }

      console.log(`Referral claimed: user=${sessionUser.id} code=${referralCode}`);
      return res.json({ success: "Referral code claimed" });
    } catch (error: unknown) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as { code?: unknown }).code === "P2002"
      ) {
        console.warn(`Referral claim P2002 conflict: user=${sessionUser.id} code=${referralCode}`);
        return res.json({
          error: "You have already claimed a referral code. Each account can only use one referral code.",
        });
      }

      console.error(`Referral claim error: user=${sessionUser.id} code=${referralCode}`, error);
      return res.json({ error: "Failed to claim referral code. Please try again." });
    }
  });
}

export default { HeliactylModule, load };
