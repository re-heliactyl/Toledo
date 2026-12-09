import axios from "axios";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import loadConfig, { type ToledoSettings } from "./config.ts";
import { skyport } from "./skyportRuntime.ts";
import { getSuspendedServerIdSet, type SuspensionDb } from "./suspensions.ts";
import { errorMessage, groupBy, type PushDelivery, type PushUrgency, type VapidSettings } from "./pushDelivery.ts";

const INBOX_POLL_MS = 20_000;
const SERVER_POLL_MS = 60_000;
const BROADCAST_POLL_MS = 5 * 60_000;
// A server stopped by a person shortly before going offline is not an incident.
const MANUAL_ACTION_WINDOW_MS = 3 * 60_000;
const MANUAL_ACTIONS = [
  "server.stop",
  "server.kill",
  "server.restart",
  "settings.reinstall",
  "settings.docker_image",
  "settings.startup",
  "settings.startup_command",
  "backup.restore",
];
// Statuses a server only passes through: the watcher keeps the last settled one.
const TRANSITIONAL_STATUSES = new Set(["starting", "stopping", "installing"]);
// The desktop updater has no "web" platform: an announcement present on both
// desktop platforms is a global one.
const BROADCAST_PLATFORMS = ["darwin-arm64", "win-x64"];
// Non-urgent reward/economy inbox events use normal urgency so devices can conserve power.
const NORMAL_URGENCY_INBOX_ACTIONS = new Set(["coins:bonus", "advent:reward", "staking:disabled_refund"]);

const settings: ToledoSettings = loadConfig("./config.toml");
const activePollers = new Map<string, NodeJS.Timeout>();

/** Resolves the normalized base URL of the desktop updater service, or an empty string if unconfigured. */
export function readUpdaterBase(config: ToledoSettings = settings): string {
  const desktop = (config as { desktop_app?: { updater_url?: string } }).desktop_app;
  const trimmed = String(desktop?.updater_url ?? "")
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/api\/v1\/update$/i, "");
  return /^https?:\/\/.+/i.test(trimmed) ? trimmed : "";
}

export interface InboxPush {
  title: string;
  body: string;
  url: string;
}

/** Ends a sentence that has no punctuation yet, so pushes read as text, not log lines. */
function sentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/** Determines Web Push urgency for a given inbox notification action. */
function inboxUrgency(action: string): PushUrgency {
  return NORMAL_URGENCY_INBOX_ACTIONS.has(action) ? "normal" : "high";
}

/**
 * Turns an inbox notification into what the lock screen shows: a title naming the
 * event and a body that says what happened. `null` means it is not worth a push
 * (the person just did it themselves on this device).
 */
export function describeInbox(action: string, name: string): InboxPush | null {
  const detail = sentence(name);
  switch (action) {
    case "user:logout":
      return null;
    case "user:auth":
      return { title: "New sign-in", body: `${detail} Not you? Secure your account now.`, url: "/account" };
    case "user:session_disconnected":
      return { title: "Device signed out", body: "One of your devices was signed out of your account.", url: "/account" };
    case "user:sessions_revoked":
      return { title: "Other devices signed out", body: "Every other device was signed out of your account.", url: "/account" };
    case "user:ban":
      return { title: "Account suspended", body: detail, url: "/notifications" };
    case "user:unban":
      return { title: "Account restored", body: detail, url: "/dashboard" };
    case "security:2fa":
      return { title: "Two-factor authentication", body: detail, url: "/account" };
    case "security:passkey":
      return { title: "Passkeys", body: detail, url: "/account" };
    case "coins:bonus":
      return { title: "Coins received", body: detail, url: "/wallet" };
    case "staking:disabled_refund":
      return { title: "Saving closed", body: detail, url: "/wallet" };
    case "advent:reward":
      return { title: "Advent calendar", body: detail, url: "/rewards/advent" };
    case "ticket_created":
      return { title: "Ticket opened", body: `${detail} We'll reply here.`, url: "/support" };
    case "ticket_reply":
      return { title: "Support replied", body: `${detail} Tap to read it.`, url: "/support" };
    case "ticket_status":
    case "ticket_priority":
      return { title: "Ticket updated", body: detail, url: "/support" };
    default:
      return { title: "Account update", body: detail, url: "/notifications" };
  }
}

/** Schedules an unref'd non-overlapping polling loop that only runs when VAPID is configured. */
export function startVapidPoller(
  ms: number,
  readVapid: () => VapidSettings | null,
  task: () => Promise<void>,
): NodeJS.Timeout {
  let running = false;
  const timer = setInterval(() => {
    if (running || !readVapid()) return;
    running = true;
    task()
      .catch((error: unknown) => console.warn(`[push] ${errorMessage(error)}`))
      .finally(() => {
        running = false;
      });
  }, ms);
  timer.unref();
  return timer;
}

/** Registers a named poller handle, replacing any previous interval under the same key. */
function registerPoller(
  key: string,
  ms: number,
  readVapid: () => VapidSettings | null,
  task: () => Promise<void>,
): NodeJS.Timeout {
  const existing = activePollers.get(key);
  if (existing) clearInterval(existing);
  const timer = startVapidPoller(ms, readVapid, task);
  activePollers.set(key, timer);
  return timer;
}

/** Stops and clears all registered background WebPush pollers. */
export function stopPushPollers(): void {
  for (const timer of activePollers.values()) {
    clearInterval(timer);
  }
  activePollers.clear();
}

/** Polls newly created Notification rows and dispatches inbox push notifications. */
export function startInboxPoller(db: PrismaClient, delivery: PushDelivery): NodeJS.Timeout {
  // Inbox: every Notification row created after boot is pushed once.
  // Polling the table avoids touching every place that creates a notification.
  let inboxCursor = new Date();
  return registerPoller("inbox", INBOX_POLL_MS, delivery.readVapid, async () => {
    const rows = await db.notification.findMany({
      where: { createdAt: { gt: inboxCursor }, user: { pushSubscriptions: { some: { notifyInbox: true } } } },
      orderBy: { createdAt: "asc" },
      take: 200,
      select: { id: true, userId: true, action: true, name: true, createdAt: true },
    });
    if (rows.length === 0) {
      const latest = await db.notification.findFirst({ orderBy: { createdAt: "desc" }, select: { createdAt: true } });
      if (latest && latest.createdAt > inboxCursor) inboxCursor = latest.createdAt;
      return;
    }
    inboxCursor = rows[rows.length - 1].createdAt;

    const pushes = rows.flatMap((row) => {
      const push = describeInbox(row.action, row.name);
      return push ? [{ ...push, id: row.id, userId: row.userId, action: row.action }] : [];
    });
    const byUser = groupBy(pushes, (push) => push.userId);
    await delivery.pushToUsers([...byUser.keys()], "inbox", (userId, badge) => {
      const list = byUser.get(userId) ?? [];
      if (list.length === 0) return null;
      const last = list[list.length - 1];
      if (list.length === 1) {
        return {
          title: last.title,
          body: last.body,
          url: last.url,
          tag: `inbox-${last.id}`,
          badge,
          urgency: inboxUrgency(last.action),
        };
      }
      // Several at once: name them, newest first, instead of showing only the last one.
      const titles = [...new Set(list.map((push) => push.title).reverse())];
      const urgency: PushUrgency = list.some((item) => inboxUrgency(item.action) === "high") ? "high" : "normal";
      return {
        title: `${list.length} new notifications`,
        body: titles.join(" · "),
        url: "/notifications",
        tag: "inbox",
        badge,
        urgency,
      };
    });
  });
}

/** Polls Skyport server statuses to detect unexpected stops or crashes and notify owners. */
export function startServerCrashPoller(db: PrismaClient, delivery: PushDelivery): NodeJS.Timeout {
  // Servers: a running server that stops without anyone asking for it.
  const settledStatus = new Map<string, string>();
  let serversSeeded = false;
  return registerPoller("servers", SERVER_POLL_MS, delivery.readVapid, async () => {
    const watchers = await db.pushSubscription.findMany({
      where: { notifyServers: true, user: { skyportId: { not: null } } },
      select: { user: { select: { id: true, skyportId: true } } },
      distinct: ["userId"],
    });
    if (watchers.length === 0) {
      settledStatus.clear();
      serversSeeded = false;
      return;
    }
    const userBySkyportId = new Map<number, string>();
    for (const watcher of watchers) {
      if (watcher.user.skyportId !== null) userBySkyportId.set(watcher.user.skyportId, watcher.user.id);
    }

    const servers = await skyport.application.servers.listAll();
    const stopped: Array<{ id: string; name: string; userId: string; status: string }> = [];
    const seen = new Set<string>();
    for (const server of servers) {
      const userId = userBySkyportId.get(server.attributes.user_id);
      if (!userId) continue;
      const id = String(server.attributes.id);
      const status = String(server.attributes.status || "offline");
      seen.add(id);
      if (TRANSITIONAL_STATUSES.has(status)) continue;
      const previous = settledStatus.get(id);
      settledStatus.set(id, status);
      if (serversSeeded && previous === "running" && status !== "running") {
        stopped.push({ id, name: server.attributes.name, userId, status });
      }
    }
    for (const id of settledStatus.keys()) if (!seen.has(id)) settledStatus.delete(id);
    serversSeeded = true;
    if (stopped.length === 0) return;

    const ids = stopped.map((server) => server.id);
    const [suspended, manual] = await Promise.all([
      getSuspendedServerIdSet(db as unknown as SuspensionDb, ids),
      db.activityLog.findMany({
        where: {
          serverId: { in: ids },
          action: { in: MANUAL_ACTIONS },
          createdAt: { gte: new Date(Date.now() - MANUAL_ACTION_WINDOW_MS - SERVER_POLL_MS) },
        },
        select: { serverId: true },
      }),
    ]);
    const intended = new Set(manual.map((entry) => entry.serverId));
    const unexpected = stopped.filter((server) => !suspended.has(server.id) && !intended.has(server.id));
    if (unexpected.length === 0) return;

    const byUser = groupBy(unexpected, (server) => server.userId);
    await delivery.pushToUsers(
      [...byUser.keys()],
      "servers",
      (userId, badge) =>
        (byUser.get(userId) ?? []).map((server) => ({
          title: server.status === "crashed" ? `${server.name} crashed` : `${server.name} is offline`,
          body: "It stopped without a stop request. Open it to check the console.",
          url: `/server/${server.id}/console`,
          tag: `server-${server.id}`,
          badge,
          urgency: "high" as const,
        })),
      { urgency: "high" },
    );
  });
}

/** Polls the desktop updater broadcast feed and pushes global announcements to opted-in users. */
export function startBroadcastPoller(
  db: PrismaClient,
  delivery: PushDelivery,
  config: ToledoSettings = settings,
): NodeJS.Timeout {
  // Announcements published on the updater for every platform.
  let broadcastCursor: number | null = null;
  return registerPoller("broadcasts", BROADCAST_POLL_MS, delivery.readVapid, async () => {
    const base = readUpdaterBase(config);
    if (!base) return;
    const subscriberCount = await db.pushSubscription.count({ where: { notifyBroadcasts: true } });
    if (subscriberCount === 0) return;

    const after = broadcastCursor ?? 0;
    const lists = await Promise.all(
      BROADCAST_PLATFORMS.map(async (platform) => {
        const res = await axios.get<{ broadcasts?: Array<{ id: number; title: string; body: string }> }>(
          `${base}/api/v1/update/broadcasts`,
          { params: { platform, after }, timeout: 10_000 },
        );
        return Array.isArray(res.data?.broadcasts) ? res.data.broadcasts : [];
      }),
    );
    const newest = lists.flat().reduce((max, item) => Math.max(max, item.id), after);
    const firstRun = broadcastCursor === null;
    broadcastCursor = newest;
    // The first run only learns where the feed stands.
    if (firstRun) return;

    const [first, ...others] = lists;
    const global = first
      .filter((item) => others.every((list) => list.some((other) => other.id === item.id)))
      .sort((a, b) => a.id - b.id);
    if (global.length === 0) return;

    const recipients = await db.pushSubscription.findMany({
      where: { notifyBroadcasts: true },
      select: { userId: true },
      distinct: ["userId"],
    });
    const userIds = recipients.map((row) => row.userId);
    if (userIds.length === 0) return;

    await delivery.pushToUsers(
      userIds,
      "broadcasts",
      (_userId, badge) =>
        global.map((item) => ({
          title: item.title,
          body: item.body,
          url: "/dashboard",
          tag: `broadcast-${item.id}`,
          badge,
          urgency: "normal" as const,
        })),
      { urgency: "normal" },
    );
  });
}

/** Starts all background WebPush relay pollers unless running in test mode. */
export function startPushPollers(db: PrismaClient, delivery: PushDelivery): void {
  if (process.env.NODE_ENV === "test") return;
  if (!delivery.readVapid()) {
    console.warn("[push] [pwa] VAPID keys are missing in config.toml: web push is disabled");
  }
  startInboxPoller(db, delivery);
  startServerCrashPoller(db, delivery);
  startBroadcastPoller(db, delivery);
}
