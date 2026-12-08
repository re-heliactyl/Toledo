import axios from "axios";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import loadConfig, { type ToledoSettings } from "./config.ts";
import { skyport } from "./skyportRuntime.ts";
import { getSuspendedServerIdSet, type SuspensionDb } from "./suspensions.ts";
import { errorMessage, groupBy, type PushDelivery, type VapidSettings } from "./pushDelivery.ts";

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

const settings: ToledoSettings = loadConfig("./config.toml");

/** Resolves the normalized base URL of the desktop updater service, or an empty string if unconfigured. */
export function readUpdaterBase(config: ToledoSettings = settings): string {
  const desktop = (config as { desktop_app?: { updater_url?: string } }).desktop_app;
  const trimmed = String(desktop?.updater_url ?? "")
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/api\/v1\/update$/i, "");
  return /^https?:\/\/.+/i.test(trimmed) ? trimmed : "";
}

/** Maps a notification action prefix to a human-readable push title and target route. */
export function inboxTarget(action: string): { title: string; url: string } {
  switch (action.split(":")[0]) {
    case "security":
      return { title: "Security", url: "/notifications" };
    case "support":
    case "ticket":
      return { title: "Support", url: "/support" };
    case "advent":
      return { title: "Rewards", url: "/rewards" };
    case "coins":
    case "staking":
    case "billing":
      return { title: "Wallet", url: "/wallet" };
    default:
      return { title: "Account", url: "/notifications" };
  }
}

/** Schedules an unref'd non-overlapping polling loop that only runs when VAPID is configured. */
export function startVapidPoller(
  ms: number,
  readVapid: () => VapidSettings | null,
  task: () => Promise<void>,
): void {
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
}

/** Polls newly created Notification rows and dispatches inbox push notifications. */
export function startInboxPoller(db: PrismaClient, delivery: PushDelivery): void {
  // Inbox: every Notification row created after boot is pushed once.
  // Polling the table avoids touching every place that creates a notification.
  let inboxCursor = new Date();
  startVapidPoller(INBOX_POLL_MS, delivery.readVapid, async () => {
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

    const byUser = groupBy(rows, (row) => row.userId);
    await delivery.pushToUsers([...byUser.keys()], "inbox", async (userId) => {
      const list = byUser.get(userId) ?? [];
      const last = list[list.length - 1];
      const target = inboxTarget(last.action);
      const grouped = list.length > 1;
      return {
        title: grouped ? `${list.length} new notifications` : target.title,
        body: last.name,
        url: grouped ? "/notifications" : target.url,
        tag: grouped ? "inbox" : `inbox-${last.id}`,
        badge: await delivery.unreadCount(userId),
      };
    });
  });
}

/** Polls Skyport server statuses to detect unexpected stops or crashes and notify owners. */
export function startServerCrashPoller(db: PrismaClient, delivery: PushDelivery): void {
  // Servers: a running server that stops without anyone asking for it.
  const settledStatus = new Map<string, string>();
  let serversSeeded = false;
  startVapidPoller(SERVER_POLL_MS, delivery.readVapid, async () => {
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
      const id = String(server.attributes.id);
      const status = String(server.attributes.status || "offline");
      seen.add(id);
      if (TRANSITIONAL_STATUSES.has(status)) continue;
      const previous = settledStatus.get(id);
      settledStatus.set(id, status);
      const userId = userBySkyportId.get(server.attributes.user_id);
      if (serversSeeded && userId && previous === "running" && status !== "running") {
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

    for (const server of stopped) {
      if (suspended.has(server.id) || intended.has(server.id)) continue;
      await delivery.pushToUsers([server.userId], "servers", async (userId) => ({
        title: server.status === "crashed" ? `${server.name} crashed` : `${server.name} is offline`,
        body: "It stopped without a stop request. Open it to check the console.",
        url: `/server/${server.id}/console`,
        tag: `server-${server.id}`,
        badge: await delivery.unreadCount(userId),
      }));
    }
  });
}

/** Polls the desktop updater broadcast feed and pushes global announcements to opted-in users. */
export function startBroadcastPoller(
  db: PrismaClient,
  delivery: PushDelivery,
  config: ToledoSettings = settings,
): void {
  // Announcements published on the updater for every platform.
  let broadcastCursor: number | null = null;
  startVapidPoller(BROADCAST_POLL_MS, delivery.readVapid, async () => {
    const base = readUpdaterBase(config);
    if (!base) return;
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
    for (const item of global) {
      await delivery.pushToUsers(userIds, "broadcasts", async (userId) => ({
        title: item.title,
        body: item.body,
        url: "/dashboard",
        tag: `broadcast-${item.id}`,
        badge: await delivery.unreadCount(userId),
      }));
    }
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
