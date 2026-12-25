import type { Application, Request, Response } from "express";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import { validate, schemas } from "../handlers/validate.ts";
import { createAuthRateLimit, preferenceWriteRateLimit } from "../handlers/rateLimit.ts";
import createAuthz, { type AuthzDb, type AuthzRequest } from "../handlers/authz.ts";
import { isSessionStored } from "../handlers/authExchange.ts";
import { createPushDelivery } from "../handlers/pushDelivery.ts";
import { startPushPollers } from "../handlers/pushPollers.ts";

export const MAX_PUSH_SUBSCRIPTIONS_PER_USER = 15;

const pushReadRateLimit = createAuthRateLimit({ windowMs: 15 * 60 * 1000, limit: 60 });
const pushWriteRateLimit = preferenceWriteRateLimit;
const pushTestRateLimit = createAuthRateLimit({ windowMs: 15 * 60 * 1000, limit: 5 });

export const HeliactylModule = {
  name: "Push",
  version: "1.0.2",
  api_level: 4,
  target_platform: "11.0.0",
  description:
    "Web push for the installable app: inbox notifications, servers going offline unexpectedly and global announcements",
  author: {
    name: "Pandev22",
    email: "matheus@overnode.fr",
    url: "https://github.com/Pandev22",
  },
  dependencies: [],
  permissions: [],
  routes: [
    { path: "/api/v5/push/config", method: "GET" },
    { path: "/api/v5/push/subscriptions/current", method: "GET" },
    { path: "/api/v5/push/subscriptions", method: "POST" },
    { path: "/api/v5/push/subscriptions", method: "PATCH" },
    { path: "/api/v5/push/subscriptions", method: "DELETE" },
    { path: "/api/v5/push/test", method: "POST" },
  ],
  config: {},
  hooks: [],
  tags: ["core", "notifications", "pwa"],
  license: "MIT",
};

/** Registers WebPush subscription routes and starts background notification pollers. */
export async function load(app: Application, db: PrismaClient): Promise<void> {
  const authz = createAuthz(db as unknown as AuthzDb);
  const delivery = createPushDelivery(db);

  /** Resolves the authenticated session user ID or responds with 401. */
  function withSessionUser(
    handler: (req: Request, res: Response, userId: string) => Promise<unknown> | unknown,
  ): (req: Request, res: Response) => Promise<unknown> | unknown {
    return (req: Request, res: Response) => {
      const user = authz.getSessionUser(req as AuthzRequest);
      if (!user?.id) return res.status(401).json({ error: "Unauthorized" });
      return handler(req, res, String(user.id));
    };
  }

  /* Routes */

  app.get(
    "/api/v5/push/config",
    authz.requireSession,
    pushReadRateLimit,
    validate(schemas.emptyPayload, "query"),
    (_req: Request, res: Response) => {
      const vapid = delivery.readVapid();
      res.json({ enabled: Boolean(vapid), publicKey: vapid?.publicKey ?? null });
    },
  );

  app.get(
    "/api/v5/push/subscriptions/current",
    authz.requireSession,
    pushReadRateLimit,
    validate(schemas.pushEndpointQuery, "query"),
    withSessionUser(async (req, res, userId) => {
      try {
        const sub = await db.pushSubscription.findUnique({
          where: { endpoint: String(req.query.endpoint) },
          select: { userId: true, notifyInbox: true, notifyServers: true, notifyBroadcasts: true },
        });
        if (!sub || sub.userId !== userId) return res.json({ subscribed: false });
        return res.json({
          subscribed: true,
          preferences: {
            notifyInbox: sub.notifyInbox,
            notifyServers: sub.notifyServers,
            notifyBroadcasts: sub.notifyBroadcasts,
          },
        });
      } catch {
        return res.status(500).json({ error: "Could not read the push subscription" });
      }
    }),
  );

  app.post(
    "/api/v5/push/subscriptions",
    authz.requireSession,
    pushWriteRateLimit,
    validate(schemas.pushSubscriptionCreate),
    withSessionUser(async (req, res, userId) => {
      if (!delivery.readVapid()) return res.status(503).json({ error: "Push notifications are not configured" });

      const body = req.body as {
        endpoint: string;
        keys: { p256dh: string; auth: string };
        preferences?: { notifyInbox?: boolean; notifyServers?: boolean; notifyBroadcasts?: boolean };
      };
      const userAgent = String(req.get("user-agent") ?? "").slice(0, 512) || null;
      const fields = {
        userId,
        p256dh: body.keys.p256dh,
        auth: body.keys.auth,
        sessionId: req.sessionID,
        userAgent,
        ...body.preferences,
      };
      try {
        // A device signing into another account takes its subscription along.
        const sub = await db.pushSubscription.upsert({
          where: { endpoint: body.endpoint },
          create: { endpoint: body.endpoint, ...fields },
          update: fields,
          select: { id: true, notifyInbox: true, notifyServers: true, notifyBroadcasts: true },
        });

        // The session may have been revoked while this request was open.
        if (!(await isSessionStored(req))) {
          await db.pushSubscription.deleteMany({ where: { id: sub.id, sessionId: req.sessionID } });
          return res.status(401).json({ error: "Unauthorized" });
        }

        // Cap active subscriptions per user by evicting oldest rows beyond the limit.
        const overflow = await db.pushSubscription.findMany({
          where: { userId, id: { not: sub.id } },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          skip: MAX_PUSH_SUBSCRIPTIONS_PER_USER - 1,
          select: { id: true },
        });
        if (overflow.length > 0) {
          await db.pushSubscription.deleteMany({
            where: { userId, id: { in: overflow.map((row) => row.id) } },
          });
        }

        return res.status(201).json({
          subscribed: true,
          preferences: {
            notifyInbox: sub.notifyInbox,
            notifyServers: sub.notifyServers,
            notifyBroadcasts: sub.notifyBroadcasts,
          },
        });
      } catch {
        return res.status(500).json({ error: "Could not save the push subscription" });
      }
    }),
  );

  app.patch(
    "/api/v5/push/subscriptions",
    authz.requireSession,
    pushWriteRateLimit,
    validate(schemas.pushSubscriptionUpdate),
    withSessionUser(async (req, res, userId) => {
      const { endpoint, ...preferences } = req.body as {
        endpoint: string;
        notifyInbox?: boolean;
        notifyServers?: boolean;
        notifyBroadcasts?: boolean;
      };
      try {
        const result = await db.pushSubscription.updateMany({ where: { endpoint, userId }, data: preferences });
        if (result.count === 0) return res.status(404).json({ error: "This device is not registered" });
        const sub = await db.pushSubscription.findUnique({
          where: { endpoint },
          select: { notifyInbox: true, notifyServers: true, notifyBroadcasts: true },
        });
        return res.json({ subscribed: true, preferences: sub });
      } catch {
        return res.status(500).json({ error: "Could not update the push subscription" });
      }
    }),
  );

  app.delete(
    "/api/v5/push/subscriptions",
    authz.requireSession,
    pushWriteRateLimit,
    validate(schemas.pushEndpointBody),
    withSessionUser(async (req, res, userId) => {
      const { endpoint } = req.body as { endpoint: string };
      try {
        await db.pushSubscription.deleteMany({ where: { endpoint, userId } });
        return res.json({ subscribed: false });
      } catch {
        return res.status(500).json({ error: "Could not remove the push subscription" });
      }
    }),
  );

  app.post(
    "/api/v5/push/test",
    authz.requireSession,
    pushTestRateLimit,
    validate(schemas.pushEndpointBody),
    withSessionUser(async (req, res, userId) => {
      const vapid = delivery.readVapid();
      if (!vapid) return res.status(503).json({ error: "Push notifications are not configured" });
      const { endpoint } = req.body as { endpoint: string };
      try {
        const sub = await db.pushSubscription.findUnique({ where: { endpoint } });
        if (!sub || sub.userId !== userId) return res.status(404).json({ error: "This device is not registered" });
        const delivered = await delivery.deliver(
          sub,
          {
            title: "Notifications are on",
            body: "This device will be notified about your account and servers.",
            url: "/account/notifications",
            tag: "test",
            badge: await delivery.unreadCount(userId),
          },
          vapid,
        );
        if (!delivered) return res.status(502).json({ error: "The push service refused the notification" });
        return res.json({ delivered: true });
      } catch {
        return res.status(500).json({ error: "Could not send the test notification" });
      }
    }),
  );

  /* Background relays */
  startPushPollers(db, delivery);
}

export default { HeliactylModule, load };
