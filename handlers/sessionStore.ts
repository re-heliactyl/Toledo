import path from "path";
import { fileURLToPath } from "url";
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
  get?: (sid: string, cb: (err: Error | null, sess?: Record<string, unknown> | null) => void) => void;
  destroy?: (sid: string, cb: (err?: Error | null) => void) => void;
}

export interface SessionPrismaLike {
  $queryRawUnsafe?: <T = unknown>(query: string, ...values: unknown[]) => Promise<T>;
  $executeRawUnsafe?: (query: string, ...values: unknown[]) => Promise<unknown>;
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

async function loadSqlite3() {
  const mod = await import("sqlite3");
  return mod.default ?? mod;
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

  const sqlite3 = await loadSqlite3();
  return new Promise((resolve, reject) => {
    const conn = new sqlite3.Database(
      sessionsDbPath,
      sqlite3.OPEN_READONLY,
      (err: Error | null) => {
        if (err) return reject(err);
        conn.all(
          "SELECT sid, expired, sess FROM sessions WHERE ? <= expired",
          [now],
          (qErr: Error | null, rows: SessionRow[]) => {
            conn.close();
            if (qErr) return reject(qErr);
            resolve(rows || []);
          },
        );
      },
    );
  });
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

  const sqlite3 = await loadSqlite3();
  return new Promise((resolve, reject) => {
    const conn = new sqlite3.Database(
      sessionsDbPath,
      sqlite3.OPEN_READONLY,
      (err: Error | null) => {
        if (err) return reject(err);
        conn.get(
          "SELECT sess FROM sessions WHERE sid = ?",
          [sid],
          (qErr: Error | null, row: { sess: string } | undefined) => {
            conn.close();
            if (qErr) return reject(qErr);
            if (!row) return resolve(null);
            try {
              resolve(JSON.parse(row.sess) as Record<string, unknown>);
            } catch {
              resolve(null);
            }
          },
        );
      },
    );
  });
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

  const sqlite3 = await loadSqlite3();
  return new Promise((resolve, reject) => {
    const conn = new sqlite3.Database(
      sessionsDbPath,
      sqlite3.OPEN_READWRITE,
      (err: Error | null) => {
        if (err) return reject(err);
        conn.run("DELETE FROM sessions WHERE sid = ?", [sid], (qErr: Error | null) => {
          conn.close();
          if (qErr) return reject(qErr);
          resolve();
        });
      },
    );
  });
}

/**
 * Revokes all active sessions for a user in the session store.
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

  let rows: SessionRow[] = [];
  try {
    rows = await fetchActiveSessionRows(store, db, sessionsDbPath, now);
  } catch (err) {
    console.error("Failed to fetch active sessions for revocation:", err);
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

  return revokedCount;
}

export default {
  getStore,
  getSessionsDbPath,
  isNonSqliteProvider,
  fetchActiveSessionRows,
  fetchSingleSession,
  deleteSessionRecord,
  revokeUserSessions,
};
