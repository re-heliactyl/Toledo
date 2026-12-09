import { sendNotification, WebPushError, type Urgency } from "web-push";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import loadConfig, { type ToledoSettings } from "./config.ts";

export type PushPreferenceCategory = "inbox" | "servers" | "broadcasts";
export type PushUrgency = Urgency;

export interface PushPayload {
  title: string;
  body: string;
  url: string;
  tag?: string;
  badge?: number;
  urgency?: PushUrgency;
}

export interface PushDeliveryOptions {
  urgency?: PushUrgency;
  ttlSeconds?: number;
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

export type PushPayloadBuilder = (
  userId: string,
  unread: number,
) => Promise<PushPayload | PushPayload[] | null> | PushPayload | PushPayload[] | null;

export interface PushDelivery {
  readVapid: () => VapidSettings | null;
  unreadCount: (userId: string) => Promise<number>;
  unreadCounts: (userIds: string[]) => Promise<Map<string, number>>;
  deliver: (
    sub: StoredSubscription,
    payload: PushPayload,
    vapid: VapidSettings,
    options?: PushDeliveryOptions,
  ) => Promise<boolean>;
  pushToUsers: (
    userIds: string[],
    category: PushPreferenceCategory,
    build: PushPayloadBuilder,
    options?: PushDeliveryOptions,
  ) => Promise<void>;
}

const PUSH_TTL_SECONDS = 24 * 60 * 60;
const PUSH_TIMEOUT_MS = 10_000;
const PUSH_MAX_CONCURRENCY = 20;
const PUSH_MAX_RETRIES = 2;
const PUSH_RETRY_BASE_MS = 300;
const PUSH_RETRY_MAX_MS = 3_000;
const MAX_TITLE_CHARS = 120;
const MAX_BODY_CHARS = 400;
const MAX_URL_CHARS = 512;
const MAX_PAYLOAD_BYTES = 3_800;
const DB_BATCH_CHUNK_SIZE = 500;

const settings: ToledoSettings = loadConfig("./config.toml");

type DeliveryOutcome = "delivered" | "gone" | "failed";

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

/** Truncates text to at most `maxChars` Unicode code points, appending an ellipsis if shortened. */
export function truncateText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (maxChars <= 0) return "";
  const chars = Array.from(trimmed);
  if (chars.length <= maxChars) return trimmed;
  if (maxChars === 1) return "…";
  return `${chars.slice(0, maxChars - 1).join("").trimEnd()}…`;
}

/** Serializes a push payload with bounded field lengths so it stays safely under the RFC 8291 4 KB limit. */
export function serializePushPayload(payload: PushPayload): string {
  const title = truncateText(payload.title, MAX_TITLE_CHARS);
  let body = truncateText(payload.body, MAX_BODY_CHARS);
  const url = payload.url.trim().slice(0, MAX_URL_CHARS);
  const tag = payload.tag ? payload.tag.trim().slice(0, 64) : undefined;

  const buildJson = (currentBody: string): string =>
    JSON.stringify({
      title,
      body: currentBody,
      url,
      ...(tag ? { tag } : {}),
      ...(payload.badge !== undefined ? { badge: payload.badge } : {}),
    });

  let json = buildJson(body);
  while (Buffer.byteLength(json, "utf8") > MAX_PAYLOAD_BYTES && body.length > 0) {
    body = truncateText(body, Math.floor(Array.from(body).length * 0.75));
    json = buildJson(body);
  }
  return json;
}

/** Maps a push notification category to its PushSubscription boolean column. */
export function categoryColumn(
  category: PushPreferenceCategory,
): "notifyInbox" | "notifyServers" | "notifyBroadcasts" {
  if (category === "inbox") return "notifyInbox";
  if (category === "servers") return "notifyServers";
  return "notifyBroadcasts";
}

/** Default urgency for a push notification category. */
function defaultCategoryUrgency(category: PushPreferenceCategory): PushUrgency {
  if (category === "broadcasts") return "normal";
  return "high";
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

function isRetryableStatus(statusCode: number): boolean {
  return statusCode === 429 || (statusCode >= 500 && statusCode < 600);
}

function parseRetryDelayMs(error: WebPushError, attempt: number): number {
  const retryAfter = error.headers?.["retry-after"] ?? error.headers?.["Retry-After"];
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(Math.round(seconds * 1000), PUSH_RETRY_MAX_MS);
    }
    const dateMs = Date.parse(retryAfter);
    if (Number.isFinite(dateMs)) {
      const delta = dateMs - Date.now();
      if (delta > 0) return Math.min(delta, PUSH_RETRY_MAX_MS);
    }
  }
  return Math.min(PUSH_RETRY_BASE_MS * 2 ** attempt, PUSH_RETRY_MAX_MS);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

function chunkIds(ids: readonly string[], size: number): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += size) {
    chunks.push(ids.slice(i, i + size));
  }
  return chunks;
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const concurrency = Math.max(1, Math.min(limit, items.length));
  let index = 0;
  const workers = Array.from({ length: concurrency }, async () => {
    while (index < items.length) {
      const current = index;
      index += 1;
      await worker(items[current]);
    }
  });
  await Promise.all(workers);
}

/** Creates a WebPush delivery service bound to a Prisma client and live config. */
export function createPushDelivery(db: PrismaClient, config: ToledoSettings = settings): PushDelivery {
  function getVapid(): VapidSettings | null {
    return readVapid(config);
  }

  function unreadCount(userId: string): Promise<number> {
    return db.notification.count({ where: { userId, read: false } });
  }

  /** Fetches unread notification counts for a batch of users in a single grouped query. */
  async function unreadCounts(userIds: string[]): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    const unique = [...new Set(userIds)];
    if (unique.length === 0) return counts;
    const rows = await db.notification.groupBy({
      by: ["userId"],
      where: { userId: { in: unique }, read: false },
      _count: { _all: true },
    });
    for (const row of rows) {
      counts.set(row.userId, row._count._all);
    }
    return counts;
  }

  async function sendWithRetry(
    sub: StoredSubscription,
    payload: PushPayload,
    vapid: VapidSettings,
    options?: PushDeliveryOptions,
  ): Promise<DeliveryOutcome> {
    const body = serializePushPayload(payload);
    const urgency: PushUrgency = payload.urgency ?? options?.urgency ?? "high";
    const ttl = options?.ttlSeconds ?? PUSH_TTL_SECONDS;
    const topic = payload.tag ? payload.tag.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) : "";

    for (let attempt = 0; attempt <= PUSH_MAX_RETRIES; attempt += 1) {
      try {
        await sendNotification(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          body,
          {
            vapidDetails: vapid,
            TTL: ttl,
            timeout: PUSH_TIMEOUT_MS,
            urgency,
            ...(topic ? { topic } : {}),
          },
        );
        return "delivered";
      } catch (error) {
        if (error instanceof WebPushError) {
          if (error.statusCode === 404 || error.statusCode === 410) {
            return "gone";
          }
          if (isRetryableStatus(error.statusCode) && attempt < PUSH_MAX_RETRIES) {
            await sleep(parseRetryDelayMs(error, attempt));
            continue;
          }
        }
        console.warn(`[push] Delivery failed: ${errorMessage(error)}`);
        return "failed";
      }
    }
    return "failed";
  }

  /** Delivers one payload; prunes subscriptions the push service no longer knows. */
  async function deliver(
    sub: StoredSubscription,
    payload: PushPayload,
    vapid: VapidSettings,
    options?: PushDeliveryOptions,
  ): Promise<boolean> {
    const outcome = await sendWithRetry(sub, payload, vapid, options);
    if (outcome === "delivered") {
      await db.pushSubscription
        .updateMany({ where: { id: sub.id }, data: { lastSuccessAt: new Date() } })
        .catch(() => {});
      return true;
    }
    if (outcome === "gone") {
      await db.pushSubscription.deleteMany({ where: { id: sub.id } }).catch(() => {});
    }
    return false;
  }

  /** Sends category-filtered push notifications to all matching subscriptions of `userIds`. */
  async function pushToUsers(
    userIds: string[],
    category: PushPreferenceCategory,
    build: PushPayloadBuilder,
    options?: PushDeliveryOptions,
  ): Promise<void> {
    const vapid = getVapid();
    const uniqueUserIds = [...new Set(userIds)];
    if (!vapid || uniqueUserIds.length === 0) return;

    const subs = await db.pushSubscription.findMany({
      where: { userId: { in: uniqueUserIds }, [categoryColumn(category)]: true },
      select: { id: true, userId: true, endpoint: true, p256dh: true, auth: true },
    });
    if (subs.length === 0) return;

    const byUser = groupBy(subs, (sub) => sub.userId);
    const subscribedUserIds = [...byUser.keys()];
    const unreadByUser = await unreadCounts(subscribedUserIds);

    const deliveryOptions: PushDeliveryOptions = {
      urgency: options?.urgency ?? defaultCategoryUrgency(category),
      ttlSeconds: options?.ttlSeconds,
    };

    const jobs: Array<{ sub: StoredSubscription; payload: PushPayload }> = [];
    for (const [userId, list] of byUser.entries()) {
      const built = await build(userId, unreadByUser.get(userId) ?? 0);
      if (!built) continue;
      const payloads = Array.isArray(built) ? built : [built];
      for (const payload of payloads) {
        for (const sub of list) {
          jobs.push({ sub, payload });
        }
      }
    }
    if (jobs.length === 0) return;

    const deliveredIds = new Set<string>();
    const goneIds = new Set<string>();

    await runWithConcurrency(jobs, PUSH_MAX_CONCURRENCY, async ({ sub, payload }) => {
      if (goneIds.has(sub.id)) return;
      const outcome = await sendWithRetry(sub, payload, vapid, deliveryOptions);
      if (outcome === "delivered") {
        deliveredIds.add(sub.id);
      } else if (outcome === "gone") {
        goneIds.add(sub.id);
      }
    });

    const succeededIds = [...deliveredIds].filter((id) => !goneIds.has(id));
    const staleIds = [...goneIds];
    const now = new Date();

    await Promise.all([
      ...chunkIds(succeededIds, DB_BATCH_CHUNK_SIZE).map((ids) =>
        db.pushSubscription.updateMany({ where: { id: { in: ids } }, data: { lastSuccessAt: now } }).catch(() => {}),
      ),
      ...chunkIds(staleIds, DB_BATCH_CHUNK_SIZE).map((ids) =>
        db.pushSubscription.deleteMany({ where: { id: { in: ids } } }).catch(() => {}),
      ),
    ]);
  }

  return {
    readVapid: getVapid,
    unreadCount,
    unreadCounts,
    deliver,
    pushToUsers,
  };
}
