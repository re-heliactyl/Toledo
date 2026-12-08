import { sendNotification, WebPushError } from "web-push";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import loadConfig, { type ToledoSettings } from "./config.ts";

export type PushPreferenceCategory = "inbox" | "servers" | "broadcasts";

export interface PushPayload {
  title: string;
  body: string;
  url: string;
  tag?: string;
  badge?: number;
}

export interface VapidSettings {
  publicKey: string;
  privateKey: string;
  subject: string;
}

export interface PushConfigSection {
  vapid_public_key?: string;
  vapid_private_key?: string;
  vapid_subject?: string;
}

export interface StoredSubscription {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface PushDelivery {
  readVapid: () => VapidSettings | null;
  unreadCount: (userId: string) => Promise<number>;
  deliver: (sub: StoredSubscription, payload: PushPayload, vapid: VapidSettings) => Promise<boolean>;
  pushToUsers: (
    userIds: string[],
    category: PushPreferenceCategory,
    build: (userId: string) => Promise<PushPayload>,
  ) => Promise<void>;
}

const PUSH_TTL_SECONDS = 24 * 60 * 60;
const settings: ToledoSettings = loadConfig("./config.toml");

/** Formats an unknown thrown value into a concise log message. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Groups items into a Map keyed by `keyFn`. */
export function groupBy<T>(items: Iterable<T>, keyFn: (item: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const key = keyFn(item);
    const list = map.get(key);
    if (list) {
      list.push(item);
    } else {
      map.set(key, [item]);
    }
  }
  return map;
}

/** Maps a push notification category to its PushSubscription boolean column. */
export function categoryColumn(
  category: PushPreferenceCategory,
): "notifyInbox" | "notifyServers" | "notifyBroadcasts" {
  if (category === "inbox") return "notifyInbox";
  if (category === "servers") return "notifyServers";
  return "notifyBroadcasts";
}

/** Reads and validates VAPID credentials from the live configuration object. */
export function readVapid(config: ToledoSettings = settings): VapidSettings | null {
  const section = (config as { pwa?: PushConfigSection }).pwa ?? {};
  const publicKey = String(section.vapid_public_key ?? "").trim();
  const privateKey = String(section.vapid_private_key ?? "").trim();
  const subject = String(section.vapid_subject ?? "").trim();
  if (!publicKey || !privateKey || !/^(mailto:|https:\/\/)/.test(subject)) return null;
  return { publicKey, privateKey, subject };
}

/** Creates a WebPush delivery service bound to a Prisma client and live config. */
export function createPushDelivery(db: PrismaClient, config: ToledoSettings = settings): PushDelivery {
  function getVapid(): VapidSettings | null {
    return readVapid(config);
  }

  function unreadCount(userId: string): Promise<number> {
    return db.notification.count({ where: { userId, read: false } });
  }

  /** Delivers one payload; prunes subscriptions the push service no longer knows. */
  async function deliver(sub: StoredSubscription, payload: PushPayload, vapid: VapidSettings): Promise<boolean> {
    try {
      await sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        JSON.stringify(payload),
        {
          vapidDetails: vapid,
          TTL: PUSH_TTL_SECONDS,
          urgency: "high",
          ...(payload.tag ? { topic: payload.tag.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) } : {}),
        },
      );
      await db.pushSubscription.update({ where: { id: sub.id }, data: { lastSuccessAt: new Date() } }).catch(() => {});
      return true;
    } catch (error) {
      if (error instanceof WebPushError && (error.statusCode === 404 || error.statusCode === 410)) {
        await db.pushSubscription.delete({ where: { id: sub.id } }).catch(() => {});
      } else {
        console.warn(`[push] Delivery failed: ${errorMessage(error)}`);
      }
      return false;
    }
  }

  /** Sends a category-filtered push notification to all matching subscriptions of `userIds`. */
  async function pushToUsers(
    userIds: string[],
    category: PushPreferenceCategory,
    build: (userId: string) => Promise<PushPayload>,
  ): Promise<void> {
    const vapid = getVapid();
    if (!vapid || userIds.length === 0) return;
    const subs = await db.pushSubscription.findMany({
      where: { userId: { in: userIds }, [categoryColumn(category)]: true },
      select: { id: true, userId: true, endpoint: true, p256dh: true, auth: true },
    });
    const byUser = groupBy(subs, (sub) => sub.userId);
    await Promise.all(
      [...byUser.entries()].map(async ([userId, list]) => {
        const payload = await build(userId);
        await Promise.all(list.map((sub) => deliver(sub, payload, vapid)));
      }),
    );
  }

  return {
    readVapid: getVapid,
    unreadCount,
    deliver,
    pushToUsers,
  };
}
