import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import type { Application, Request, Response } from "express";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import loadConfig from "../handlers/config.ts";
import { validate, schemas } from "../handlers/validate.ts";
import { loginRateLimit } from "../handlers/rateLimit.ts";
import createAuthz, { type AuthzDb, type AuthzRequest } from "../handlers/authz.ts";
import { revokeUserSessions, type SessionPrismaLike } from "../handlers/sessionStore.ts";
import { verifyStepUp, type StepUpDb } from "../handlers/stepUp.ts";
import { getClientIp } from "../handlers/antiVpnAllowlist.ts";
import { skyport, adaptUser, adaptApplicationServer } from "../handlers/skyportRuntime.ts";

const settings = loadConfig("./config.toml");

export const HeliactylModule = {
  name: "Passkeys",
  version: "1.2.0",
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

interface PasskeyRegistrationChallenge {
  challenge: string;
  name: string;
  userId: string;
  stepUpVerified: boolean;
}

interface PasskeySessionFields {
  passkeyRegistrationChallenge?: PasskeyRegistrationChallenge;
  passkeyAuthenticationChallenge?: string;
  userinfo?: {
    id: string;
    username: string;
    email: string;
    global_name?: string;
  };
  sessionIp?: string | null;
  skyport?: unknown;
  pterodactyl?: unknown;
}

interface PasskeyRequest extends Request {
  session: Request["session"] & PasskeySessionFields;
}

function parseTransports(raw: string | null | undefined): string[] {
  if (!raw) return ["internal"];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((t): t is string => typeof t === "string")
      : ["internal"];
  } catch {
    return ["internal"];
  }
}

export async function load(app: Application, db: PrismaClient): Promise<void> {
  const authz = createAuthz(db as unknown as AuthzDb);

  // Constants
  const rpName = "Heliactyl";
  const expectedOrigin = settings.website?.domain || "http://localhost";
  const rpID = new URL(expectedOrigin).hostname;

  // Get passkey status
  app.get(
    "/api/passkey/status",
    validate(schemas.emptyPayload, "query"),
    authz.requireSession,
    async (req: Request, res: Response) => {
      try {
        const sessionUser = authz.getSessionUser(req as unknown as AuthzRequest);
        if (!sessionUser) {
          return res.status(401).json({ error: "Not authenticated" });
        }
        const userId = String(sessionUser.id);
        const user = await db.user.findUnique({
          where: { id: userId },
          select: { passkeysEnabled: true },
        });
        const passkeys = await db.passkey.findMany({
          where: { userId },
          select: { id: true, name: true, createdAt: true },
        });

        res.json({
          enabled: user?.passkeysEnabled || false,
          passkeys: passkeys || [],
        });
      } catch (error) {
        console.error("Error fetching passkey status:", error);
        res.status(500).json({ error: "Failed to fetch passkey status" });
      }
    },
  );

  // Initialize passkey registration
  app.post(
    "/api/passkey/registration-options",
    authz.requireSession,
    validate(schemas.passkeyRegistration),
    async (req: Request, res: Response) => {
      try {
        const typedReq = req as PasskeyRequest;
        const sessionUser = authz.getSessionUser(req as unknown as AuthzRequest);
        if (!sessionUser) {
          return res.status(401).json({ error: "Not authenticated" });
        }
        const userId = String(sessionUser.id);
        const username = sessionUser.username || "user";
        const { name } = req.body as { name: string };

        const stepUp = await verifyStepUp(req, db as unknown as StepUpDb, sessionUser.id, {
          requirePassword: true,
          requireMfa: true,
        });
        if (!stepUp.ok) {
          return res.status(stepUp.status).json({ error: stepUp.error });
        }

        // Get existing passkeys for this user
        const existingPasskeys = await db.passkey.findMany({
          where: { userId },
        });

        // Create user ID for WebAuthn - must be a Uint8Array/Buffer, not a string
        const userIdBuffer = new Uint8Array(Buffer.from(`user-${userId}`, "utf8"));

        // Get existing authenticator IDs
        const excludeCredentials = existingPasskeys.map((passkey) => ({
          id: passkey.credentialID,
          transports: parseTransports(passkey.transports),
        }));

        // Generate registration options
        const options = await generateRegistrationOptions({
          rpName,
          rpID,
          userID: userIdBuffer,
          userName: username,
          userDisplayName: typedReq.session.userinfo?.global_name || username,
          excludeCredentials,
          authenticatorSelection: {
            residentKey: "preferred",
            userVerification: "required",
          },
          supportedAlgorithmIDs: [-7, -257], // ES256 and RS256
        });

        // Store challenge for verification
        typedReq.session.passkeyRegistrationChallenge = {
          challenge: options.challenge,
          name,
          userId,
          stepUpVerified: true,
        };

        res.json(options);
      } catch (error) {
        console.error("Error generating passkey registration options:", error);
        res.status(500).json({ error: "Failed to generate registration options" });
      }
    },
  );

  // Verify passkey registration
  app.post(
    "/api/passkey/register",
    authz.requireSession,
    validate(schemas.passkeyRegister),
    async (req: Request, res: Response) => {
      try {
        const typedReq = req as PasskeyRequest;
        // Verify we have a registration in progress
        if (!typedReq.session.passkeyRegistrationChallenge) {
          return res.status(400).json({ error: "No passkey registration in progress" });
        }

        const { challenge, name, userId, stepUpVerified } =
          typedReq.session.passkeyRegistrationChallenge;
        const sessionUser = authz.getSessionUser(req as unknown as AuthzRequest);
        if (!sessionUser) {
          return res.status(401).json({ error: "Not authenticated" });
        }
        const sessionUserId = String(sessionUser.id);

        if (!stepUpVerified || (userId && userId !== sessionUserId)) {
          return res
            .status(403)
            .json({ error: "Invalid or unverified passkey registration session" });
        }

        // Make sure we're using the same userId from the registration process
        const registrationUserId = userId || sessionUserId;

        // Update verification parameters to match our registration options
        const verification = await verifyRegistrationResponse({
          response: req.body as RegistrationResponseJSON,
          expectedChallenge: challenge,
          expectedOrigin,
          expectedRPID: rpID,
          requireUserVerification: true,
        });

        if (!verification.verified || !verification.registrationInfo) {
          return res.status(400).json({ error: "Passkey registration failed" });
        }

        // Get the important information from the verification (v10+ API)
        const { credential } = verification.registrationInfo;

        // credential.id is already a Base64URLString in v10+
        const credentialIdBase64 = credential.id;
        // credential.publicKey is a Uint8Array
        const credentialKeyBase64 = Buffer.from(credential.publicKey).toString("base64url");

        // Reject if this credential is already registered
        const existing = await db.passkey.findUnique({
          where: { credentialID: credentialIdBase64 },
        });
        if (existing) {
          return res.status(409).json({ error: "This passkey is already registered" });
        }

        await db.passkey.create({
          data: {
            userId: registrationUserId,
            name,
            credentialID: credentialIdBase64,
            credentialPublicKey: credentialKeyBase64,
            counter: credential.counter,
            transports: JSON.stringify(credential.transports || ["internal"]),
          },
        });

        // Enable passkeys for user
        await db.user.update({
          where: { id: registrationUserId },
          data: { passkeysEnabled: true },
        });

        // Clean up session
        delete typedReq.session.passkeyRegistrationChallenge;

        await revokeUserSessions(
          req as unknown as Parameters<typeof revokeUserSessions>[0],
          app as unknown as Parameters<typeof revokeUserSessions>[1],
          db as unknown as SessionPrismaLike,
          registrationUserId,
          { excludeSid: req.sessionID },
        );

        await db.notification.create({
          data: {
            userId: registrationUserId,
            action: "security:passkey",
            name: `Passkey "${name}" registered`,
          },
        });

        const passkeys = await db.passkey.findMany({
          where: { userId: registrationUserId },
          select: { id: true, name: true, createdAt: true },
        });

        res.json({
          success: true,
          passkeys,
        });
      } catch (error) {
        console.error("Error verifying passkey registration:", error);
        res.status(500).json({ error: "Failed to verify passkey registration" });
      }
    },
  );

  // Remove a passkey
  app.delete(
    "/api/passkey/:id",
    validate(schemas.stringIdParam, "params"),
    authz.requireSession,
    validate(schemas.stepUpBody),
    async (req: Request, res: Response) => {
      try {
        const sessionUser = authz.getSessionUser(req as unknown as AuthzRequest);
        if (!sessionUser) {
          return res.status(401).json({ error: "Not authenticated" });
        }
        const userId = String(sessionUser.id);
        const passkeyId = String(req.params.id);

        const stepUp = await verifyStepUp(req, db as unknown as StepUpDb, sessionUser.id, {
          requirePassword: true,
          requireMfa: true,
        });
        if (!stepUp.ok) {
          return res.status(stepUp.status).json({ error: stepUp.error });
        }

        const passkey = await db.passkey.findUnique({
          where: { id: passkeyId },
        });

        if (!passkey || passkey.userId !== userId) {
          return res.status(404).json({ error: "Passkey not found" });
        }

        // Delete the passkey
        await db.passkey.delete({
          where: { id: passkeyId },
        });

        // Check if any passkeys left
        const remainingCount = await db.passkey.count({
          where: { userId },
        });

        if (remainingCount === 0) {
          await db.user.update({
            where: { id: userId },
            data: { passkeysEnabled: false },
          });
        }

        await revokeUserSessions(
          req as unknown as Parameters<typeof revokeUserSessions>[0],
          app as unknown as Parameters<typeof revokeUserSessions>[1],
          db as unknown as SessionPrismaLike,
          userId,
          { excludeSid: req.sessionID },
        );

        await db.notification.create({
          data: {
            userId,
            action: "security:passkey",
            name: `Passkey "${passkey.name}" removed`,
          },
        });

        const passkeys = await db.passkey.findMany({
          where: { userId },
          select: { id: true, name: true, createdAt: true },
        });

        res.json({
          success: true,
          passkeys,
        });
      } catch (error) {
        console.error("Error removing passkey:", error);
        res.status(500).json({ error: "Failed to remove passkey" });
      }
    },
  );

  // Generate authentication options (for login)
  app.get(
    "/auth/passkey/options",
    validate(schemas.emptyPayload, "query"),
    async (req: Request, res: Response) => {
      try {
        const typedReq = req as PasskeyRequest;
        // Generate authentication options with required user verification
        const options = await generateAuthenticationOptions({
          rpID,
          userVerification: "required",
          allowCredentials: [], // Allow any passkey (for discoverable credentials)
        });

        // Store challenge for verification
        typedReq.session.passkeyAuthenticationChallenge = options.challenge;

        res.json(options);
      } catch (error) {
        console.error("Error generating passkey authentication options:", error);
        res.status(500).json({ error: "Failed to generate authentication options" });
      }
    },
  );

  // Verify passkey authentication (for login)
  app.post(
    "/auth/passkey/verify",
    loginRateLimit,
    validate(schemas.passkeyAuthVerify),
    async (req: Request, res: Response) => {
      try {
        const typedReq = req as PasskeyRequest;
        // Verify we have an authentication challenge
        const expectedChallenge = typedReq.session.passkeyAuthenticationChallenge;
        if (!expectedChallenge) {
          return res.status(400).json({ error: "No passkey authentication in progress" });
        }
        delete typedReq.session.passkeyAuthenticationChallenge;

        const body = req.body as AuthenticationResponseJSON;

        // Extract credential ID from base64url
        const credentialIDBuffer = Buffer.from(body.rawId, "base64url");
        const credentialID = credentialIDBuffer.toString("base64url");

        // Search for a passkey with this credentialID
        const passkey = await db.passkey.findUnique({
          where: { credentialID },
          include: { user: true },
        });

        if (!passkey || !passkey.user) {
          return res.status(400).json({ error: "Passkey not found or not registered" });
        }

        const user = passkey.user;

        // Verify the authentication response (v10+ API uses 'credential' not 'authenticator')
        const verification = await verifyAuthenticationResponse({
          response: body,
          expectedChallenge,
          expectedOrigin,
          expectedRPID: rpID,
          requireUserVerification: true,
          credential: {
            id: passkey.credentialID,
            publicKey: new Uint8Array(Buffer.from(passkey.credentialPublicKey, "base64url")),
            counter: passkey.counter,
            transports: parseTransports(passkey.transports),
          },
        });

        if (!verification.verified) {
          return res.status(400).json({ error: "Passkey verification failed" });
        }

        // Update counter
        await db.passkey.update({
          where: { id: passkey.id },
          data: { counter: verification.authenticationInfo.newCounter },
        });

        // Regenerate session before setting authenticated principal
        await authz.regenerateSession(req as unknown as AuthzRequest, ["desktopAuth"]);

        // Set session
        typedReq.session.userinfo = {
          id: user.id,
          username: user.username,
          email: user.email,
          global_name: user.username, // User model doesn't have global_name, using username
        };
        typedReq.session.sessionIp = getClientIp(req);

        const banRecord = await authz.getFreshSessionUserRecord(req as unknown as AuthzRequest);
        if (authz.isUserBanned(banRecord)) {
          return authz.denyBannedRequest(req, res, banRecord, { forceJson: true });
        }

        // Fetch Skyport panel data
        const skyportId = user.skyportId;
        if (skyportId) {
          try {
            const [skyportUser, rawServers] = await Promise.all([
              skyport.application.users.get(skyportId),
              skyport.application.servers.listByUser(skyportId, "node,cargo,allocation"),
            ]);
            const adaptedServers = rawServers.map((s) => adaptApplicationServer(s));
            const panelUser = adaptUser(skyportUser, adaptedServers);
            typedReq.session.skyport = panelUser.attributes;
            typedReq.session.pterodactyl = panelUser.attributes;
          } catch (error) {
            console.error("Error fetching Skyport panel data:", error);
          }
        }

        await db.notification.create({
          data: {
            userId: user.id,
            action: "security:passkey",
            name: `Logged in using passkey "${passkey.name}"`,
          },
        });

        res.json({ success: true });
      } catch (error) {
        console.error("Error verifying passkey authentication:", error);
        res.status(500).json({ error: "Failed to verify passkey authentication" });
      }
    },
  );
}

export default { HeliactylModule, load };
