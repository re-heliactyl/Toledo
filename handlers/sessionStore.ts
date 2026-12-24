import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import Database from "better-sqlite3";
import session from "express-session";
import type { Express, Request } from "express";
import loadConfig from "./config.ts";

const settings = loadConfig("./config.toml");
const currentDir = path.dirname(fileURLToPath(import.meta.url));

export interface SessionRow {
  sid: string;
  expired?: unknown;
  sess: string | Record<string, unknown>;
}

export interface SessionStoreLike {
  db?: {
    all?: (
      sql: string,
      params: unknown[],
      cb: (err: Error | null, rows?: SessionRow[]) => void,
    ) => void;
  };
  table?: string;
  pool?: {
    query?: (sql: string, params: unknown[]) => Promise<{ rows?: SessionRow[] }>;
  };
  quotedTable?: () => string;
  tableName?: string;
  getAllActiveRows?: (now?: number) => SessionRow[];
  get?: (sid: string, cb: (err: Error | null, sess?: Record<string, unknown> | null) => void) => void;
  destroy?: (sid: string, cb: (err?: Error | null) => void) => void;
}

export interface SessionPrismaLike {
  $queryRawUnsafe?: <T = unknown>(query: string, ...values: unknown[]) => Promise<T>;
  $executeRawUnsafe?: (query: string, ...values: unknown[]) => Promise<unknown>;
  authToken: {
    updateMany: (args: {
      where: {
        userId: string;
        usedAt: null;
        OR: Array<{ type: string | { startsWith: string } }>;
      };
      data: { usedAt: Date };
    }) => Promise<unknown>;
  };
  pushSubscription: {
    deleteMany: (args: {
      where: {
        userId: string;
        OR?: Array<{ sessionId: string | { not: string } | null }>;
      };
    }) => Promise<unknown>;
  };
}

export interface RevokeSessionsOptions {
  excludeSid?: string | null;
  sessionsDbPath?: string;
}

interface ParsedSessionPayload {
  userinfo?: { id?: number | string };
  twoFactorPending?: boolean;
  twoFactorUserId?: number | string;
}

export interface BetterSqlite3SessionStoreOptions {
  dbPath: string;
  table?: string;
  cleanupIntervalMs?: number;
}

/**
 * express-session Store backed by better-sqlite3, schema-compatible with connect-sqlite3
 * (`sessions(sid TEXT PRIMARY KEY, expired INTEGER, sess TEXT)`).
 */
export class BetterSqlite3SessionStore extends session.Store {
  private readonly sqliteDb: Database.Database;
  readonly table: string;
  private readonly cleanupTimer: ReturnType<typeof setInterval> | null = null;
  /** Session objects that already have a row. If that row is gone, the session was revoked. */
  private readonly persistedSessions = new WeakSet<object>();

  constructor(options: BetterSqlite3SessionStoreOptions) {
    super();
    const tableName = options.table ?? "sessions";
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(tableName)) {
      throw new Error(`Invalid session table name: ${tableName}`);
    }
    this.table = tableName;
    fs.mkdirSync(path.dirname(options.dbPath), { recursive: true });
    this.sqliteDb = new Database(options.dbPath);
    this.sqliteDb.pragma("journal_mode = WAL");
    this.sqliteDb.exec(
      `CREATE TABLE IF NOT EXISTS ${this.table} (sid TEXT PRIMARY KEY, expired INTEGER, sess TEXT)`,
    );

    const cleanupMs = options.cleanupIntervalMs ?? 15 * 60 * 1000;
    if (cleanupMs > 0) {
      this.cleanupTimer = setInterval(() => {
        this.clearExpired();
      }, cleanupMs);
      this.cleanupTimer.unref();
    }
  }

  private computeExpiredMs(sessData: session.SessionData): number {
    const expires = sessData.cookie?.expires;
    if (expires) {
      const ms = new Date(expires).getTime();
      if (Number.isFinite(ms)) return ms;
    }
    const maxAge = sessData.cookie?.maxAge;
    if (typeof maxAge === "number" && Number.isFinite(maxAge)) {
      return Date.now() + maxAge;
    }
    return Date.now() + 86_400_000;
  }

  clearExpired(now = Date.now()): void {
    try {
      this.sqliteDb.prepare(`DELETE FROM ${this.table} WHERE expired < ?`).run(now);
    } catch {
      // Ignore periodic cleanup errors
    }
  }

  getAllActiveRows(now = Date.now()): SessionRow[] {
    return this.sqliteDb
      .prepare(`SELECT sid, expired, sess FROM ${this.table} WHERE ? <= expired`)
      .all(now) as SessionRow[];
  }

  override get(
    sid: string,
    callback: (err: unknown, session?: session.SessionData | null) => void,
  ): void {
    try {
      const row = this.sqliteDb
        .prepare(`SELECT sess FROM ${this.table} WHERE sid = ? AND ? <= expired`)
        .get(sid, Date.now()) as { sess: string } | undefined;
      if (!row) {
        callback(null, null);
        return;
      }
      const parsed = JSON.parse(row.sess) as session.SessionData;
      callback(null, parsed);
    } catch (err) {
      callback(err);
    }
  }

  override createSession(
    req: Request,
    sessData: session.SessionData,
  ): session.Session & session.SessionData {
    const loaded = super.createSession(req, sessData);
    this.persistedSessions.add(loaded);
    return loaded;
  }

  override set(
    sid: string,
    sessData: session.SessionData,
    callback?: (err?: unknown) => void,
  ): void {
    try {
      const expired = this.computeExpiredMs(sessData);
      const payload = JSON.stringify(sessData);
      if (this.persistedSessions.has(sessData)) {
        // Never re-insert: a request still open during revocation would restore the session.
        this.sqliteDb
          .prepare(`UPDATE ${this.table} SET expired = ?, sess = ? WHERE sid = ?`)
          .run(expired, payload, sid);
      } else {
        this.sqliteDb
          .prepare(`INSERT OR REPLACE INTO ${this.table} (sid, expired, sess) VALUES (?, ?, ?)`)
          .run(sid, expired, payload);
        this.persistedSessions.add(sessData);
      }
      callback?.();
    } catch (err) {
      callback?.(err);
    }
  }

  override destroy(sid: string, callback?: (err?: unknown) => void): void {
    try {
      this.sqliteDb.prepare(`DELETE FROM ${this.table} WHERE sid = ?`).run(sid);
      callback?.();
    } catch (err) {
      callback?.(err);
    }
  }

  override touch(
    sid: string,
    sessData: session.SessionData,
    callback?: (err?: unknown) => void,
  ): void {
    try {
      const expired = this.computeExpiredMs(sessData);
      this.sqliteDb
        .prepare(`UPDATE ${this.table} SET expired = ? WHERE sid = ?`)
        .run(expired, sid);
      callback?.();
    } catch (err) {
      callback?.(err);
    }
  }

  override length(callback: (err: unknown, length?: number) => void): void {
    try {
      const row = this.sqliteDb
        .prepare(`SELECT COUNT(*) AS count FROM ${this.table} WHERE ? <= expired`)
        .get(Date.now()) as { count: number } | undefined;
      callback(null, row?.count ?? 0);
    } catch (err) {
      callback(err);
    }
  }

  override clear(callback?: (err?: unknown) => void): void {
    try {
      this.sqliteDb.prepare(`DELETE FROM ${this.table}`).run();
      callback?.();
    } catch (err) {
      callback?.(err);
    }
  }

  close(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
    }
    this.sqliteDb.close();
  }
}

export function getStore(
  req?: Request | null,
  app?: Express | { get?: (key: string) => unknown } | null,
): SessionStoreLike | null {
  const reqWithStore = req as (Request & { sessionStore?: SessionStoreLike }) | null | undefined;
  return (reqWithStore?.sessionStore || app?.get?.("sessionStore") || null) as SessionStoreLike | null;
}

export function getSessionsDbPath(): string {
  const sessionDbName =
    settings.session && typeof settings.session.db === "string"
      ? settings.session.db
      : "sessions.db";
  return path.isAbsolute(sessionDbName)
    ? sessionDbName
    : path.resolve(currentDir, "..", sessionDbName);
}

export function isNonSqliteProvider(): boolean {
  const dbUrl =
    typeof settings.database === "object" && settings.database !== null
      ? settings.database.url
      : settings.database;
  return Boolean(
    (process.env.DB_PROVIDER &&
      process.env.DB_PROVIDER.toLowerCase() !== "sqlite") ||
      (typeof dbUrl === "string" &&
        (dbUrl.startsWith("postgresql://") || dbUrl.startsWith("postgres://"))),
  );
}

export async function fetchActiveSessionRows(
  store: SessionStoreLike | null,
  db: SessionPrismaLike | null,
  sessionsDbPath: string,
  now = Date.now(),
): Promise<SessionRow[]> {
  if (store && typeof store.getAllActiveRows === "function") {
    return store.getAllActiveRows(now);
  }

  if (store?.db && typeof store.db.all === "function") {
    const dbAll = store.db.all.bind(store.db);
    const table = store.table || "sessions";
    return new Promise((resolve, reject) => {
      dbAll(
        "SELECT sid, expired, sess FROM " + table + " WHERE ? <= expired",
        [now],
        (err, rows) => {
          if (err) return reject(err);
          resolve(rows || []);
        },
      );
    });
  }

  if (store?.pool && typeof store.pool.query === "function") {
    try {
      const table =
        typeof store.quotedTable === "function"
          ? store.quotedTable()
          : store.tableName
            ? '"' + store.tableName.replace(/"/g, '""') + '"'
            : '"session"';
      const result = await store.pool.query(
        "SELECT sid, expire as expired, sess FROM " +
          table +
          " WHERE expire > to_timestamp($1)",
        [now / 1000],
      );
      return result.rows || [];
    } catch (err) {
      console.error("Failed to query sessions from PG pool:", err);
    }
  }

  if (db && typeof db.$queryRawUnsafe === "function" && isNonSqliteProvider()) {
    try {
      const rows = await db.$queryRawUnsafe<SessionRow[]>(
        'SELECT sid, expire as expired, sess FROM "session" WHERE expire > NOW()',
      );
      return rows || [];
    } catch {
      // Ignore query errors on non-standard schemas
    }
  }

  if (isNonSqliteProvider()) {
    return [];
  }

  const conn = new Database(sessionsDbPath, { readonly: true });
  try {
    return conn
      .prepare("SELECT sid, expired, sess FROM sessions WHERE ? <= expired")
      .all(now) as SessionRow[];
  } finally {
    conn.close();
  }
}

export async function fetchSingleSession(
  store: SessionStoreLike | null,
  db: SessionPrismaLike | null,
  sessionsDbPath: string,
  sid: string,
): Promise<Record<string, unknown> | null> {
  if (store && typeof store.get === "function") {
    const storeGet = store.get.bind(store);
    return new Promise((resolve, reject) => {
      storeGet(sid, (err, sess) => {
        if (err) return reject(err);
        resolve(sess || null);
      });
    });
  }

  if (db && typeof db.$queryRawUnsafe === "function" && isNonSqliteProvider()) {
    try {
      const rows = await db.$queryRawUnsafe<Array<{ sess: string | Record<string, unknown> }>>(
        'SELECT sess FROM "session" WHERE sid = $1',
        sid,
      );
      const row = rows && rows[0];
      if (!row) return null;
      return typeof row.sess === "string"
        ? (JSON.parse(row.sess) as Record<string, unknown>)
        : row.sess;
    } catch {
      // Ignore query errors
    }
  }

  if (isNonSqliteProvider()) {
    return null;
  }

  const conn = new Database(sessionsDbPath, { readonly: true });
  try {
    const row = conn
      .prepare("SELECT sess FROM sessions WHERE sid = ?")
      .get(sid) as { sess: string } | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.sess) as Record<string, unknown>;
    } catch {
      return null;
    }
  } finally {
    conn.close();
  }
}

export async function deleteSessionRecord(
  store: SessionStoreLike | null,
  db: SessionPrismaLike | null,
  sessionsDbPath: string,
  sid: string,
): Promise<void> {
  if (store && typeof store.destroy === "function") {
    const storeDestroy = store.destroy.bind(store);
    return new Promise((resolve, reject) => {
      storeDestroy(sid, (err) => {
        if (err) return reject(err);
        resolve();
      });
    });
  }

  if (db && typeof db.$executeRawUnsafe === "function" && isNonSqliteProvider()) {
    try {
      await db.$executeRawUnsafe('DELETE FROM "session" WHERE sid = $1', sid);
      return;
    } catch {
      // Ignore delete errors
    }
  }

  if (isNonSqliteProvider()) {
    return;
  }

  const conn = new Database(sessionsDbPath);
  try {
    conn.prepare("DELETE FROM sessions WHERE sid = ?").run(sid);
  } finally {
    conn.close();
  }
}

/**
 * Invalidates the user's unused desktop and PWA sign-in codes. Call it after deleting sessions:
 * createHandoffToken relies on that order to catch codes created during the revocation.
 */
export async function revokeHandoffTokens(
  db: SessionPrismaLike | null,
  userId: string | number,
): Promise<void> {
  if (!db) return;
  try {
    await db.authToken.updateMany({
      where: {
        userId: String(userId),
        usedAt: null,
        OR: [{ type: { startsWith: "desktop:" } }, { type: "pwa_discord" }],
      },
      data: { usedAt: new Date() },
    });
  } catch (err) {
    console.error("Failed to revoke pending sign-in codes:", err);
  }
}

/**
 * Deletes the user's push subscriptions, limited to those matching `sessionId` when given.
 * Subscriptions with no recorded session always match, since they may belong to a revoked device.
 * Call it after deleting sessions: push registration relies on that order to catch a subscription
 * saved during the revocation.
 */
export async function revokePushSubscriptions(
  db: SessionPrismaLike | null,
  userId: string | number,
  sessionId?: string | { not: string },
): Promise<void> {
  if (!db) return;
  try {
    await db.pushSubscription.deleteMany({
      where: {
        userId: String(userId),
        ...(sessionId ? { OR: [{ sessionId: null }, { sessionId }] } : {}),
      },
    });
  } catch (err) {
    console.error("Failed to revoke push subscriptions:", err);
  }
}

/**
 * Revokes all active sessions, push subscriptions and unused sign-in handoff codes for a user.
 * Optionally excludes a single session ID (e.g. current session on MFA change).
 */
export async function revokeUserSessions(
  req: Request | null,
  app: Express | { get?: (key: string) => unknown } | null,
  db: SessionPrismaLike | null,
  userId: string | number,
  options: RevokeSessionsOptions = {},
): Promise<number> {
  if (!userId) return 0;
  const excludeSid = options.excludeSid || null;
  const store = getStore(req, app);
  const sessionsDbPath = options.sessionsDbPath || getSessionsDbPath();
  const now = Date.now();
  const revokedPushSessions = excludeSid ? { not: excludeSid } : undefined;

  let rows: SessionRow[] = [];
  try {
    rows = await fetchActiveSessionRows(store, db, sessionsDbPath, now);
  } catch (err) {
    console.error("Failed to fetch active sessions for revocation:", err);
    await revokeHandoffTokens(db, userId);
    await revokePushSubscriptions(db, userId, revokedPushSessions);
    return 0;
  }

  let revokedCount = 0;
  for (const row of rows) {
    if (excludeSid && row.sid === excludeSid) continue;
    let sess: ParsedSessionPayload;
    try {
      sess = (
        typeof row.sess === "string" ? JSON.parse(row.sess) : row.sess
      ) as ParsedSessionPayload;
    } catch {
      continue;
    }
    if (
      sess &&
      ((sess.userinfo && sess.userinfo.id === userId) ||
        (sess.twoFactorPending && sess.twoFactorUserId === userId))
    ) {
      try {
        await deleteSessionRecord(store, db, sessionsDbPath, row.sid);
        revokedCount++;
      } catch (err) {
        console.error(`Failed to delete session ${row.sid}:`, err);
      }
    }
  }

  await revokeHandoffTokens(db, userId);
  await revokePushSubscriptions(db, userId, revokedPushSessions);
  return revokedCount;
}

export default {
  getStore,
  getSessionsDbPath,
  isNonSqliteProvider,
  fetchActiveSessionRows,
  fetchSingleSession,
  deleteSessionRecord,
  revokeHandoffTokens,
  revokePushSubscriptions,
  revokeUserSessions,
};
