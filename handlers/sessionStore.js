"use strict";

const path = require("path");
const loadConfig = require("./config");
const settings = loadConfig("./config.toml");

function getSqlite3() {
  return require("sqlite3");
}

function getStore(req, app) {
  return req?.sessionStore || app?.get?.("sessionStore") || null;
}

function getSessionsDbPath() {
  const sessionDbName =
    settings.session && typeof settings.session.db === "string"
      ? settings.session.db
      : "sessions.db";
  return path.isAbsolute(sessionDbName)
    ? sessionDbName
    : path.resolve(__dirname, "..", sessionDbName);
}

function isNonSqliteProvider() {
  const dbUrl =
    typeof settings.database === "object"
      ? settings.database.url
      : settings.database;
  return Boolean(
    (process.env.DB_PROVIDER &&
      process.env.DB_PROVIDER.toLowerCase() !== "sqlite") ||
      (typeof dbUrl === "string" &&
        (dbUrl.startsWith("postgresql://") || dbUrl.startsWith("postgres://"))),
  );
}

async function fetchActiveSessionRows(store, db, sessionsDbPath, now = Date.now()) {
  if (store && store.db && typeof store.db.all === "function") {
    const table = store.table || "sessions";
    return new Promise((resolve, reject) => {
      store.db.all(
        "SELECT sid, expired, sess FROM " + table + " WHERE ? <= expired",
        [now],
        (err, rows) => {
          if (err) return reject(err);
          resolve(rows || []);
        },
      );
    });
  }

  if (store && store.pool && typeof store.pool.query === "function") {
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
      const rows = await db.$queryRawUnsafe(
        'SELECT sid, expire as expired, sess FROM "session" WHERE expire > NOW()',
      );
      return rows || [];
    } catch {}
  }

  if (isNonSqliteProvider()) {
    return [];
  }

  return new Promise((resolve, reject) => {
    const sqlite3 = getSqlite3();
    const conn = new sqlite3.Database(
      sessionsDbPath,
      sqlite3.OPEN_READONLY,
      (err) => {
        if (err) return reject(err);
        conn.all(
          "SELECT sid, expired, sess FROM sessions WHERE ? <= expired",
          [now],
          (qErr, rows) => {
            conn.close();
            if (qErr) return reject(qErr);
            resolve(rows || []);
          },
        );
      },
    );
  });
}

async function fetchSingleSession(store, db, sessionsDbPath, sid) {
  if (store && typeof store.get === "function") {
    return new Promise((resolve, reject) => {
      store.get(sid, (err, sess) => {
        if (err) return reject(err);
        resolve(sess || null);
      });
    });
  }

  if (db && typeof db.$queryRawUnsafe === "function" && isNonSqliteProvider()) {
    try {
      const rows = await db.$queryRawUnsafe(
        'SELECT sess FROM "session" WHERE sid = $1',
        sid,
      );
      const row = rows && rows[0];
      if (!row) return null;
      return typeof row.sess === "string" ? JSON.parse(row.sess) : row.sess;
    } catch {}
  }

  if (isNonSqliteProvider()) {
    return null;
  }

  return new Promise((resolve, reject) => {
    const sqlite3 = getSqlite3();
    const conn = new sqlite3.Database(
      sessionsDbPath,
      sqlite3.OPEN_READONLY,
      (err) => {
        if (err) return reject(err);
        conn.get(
          "SELECT sess FROM sessions WHERE sid = ?",
          [sid],
          (qErr, row) => {
            conn.close();
            if (qErr) return reject(qErr);
            if (!row) return resolve(null);
            try {
              resolve(JSON.parse(row.sess));
            } catch {
              resolve(null);
            }
          },
        );
      },
    );
  });
}

async function deleteSessionRecord(store, db, sessionsDbPath, sid) {
  if (store && typeof store.destroy === "function") {
    return new Promise((resolve, reject) => {
      store.destroy(sid, (err) => {
        if (err) return reject(err);
        resolve();
      });
    });
  }

  if (db && typeof db.$executeRawUnsafe === "function" && isNonSqliteProvider()) {
    try {
      await db.$executeRawUnsafe('DELETE FROM "session" WHERE sid = $1', sid);
      return;
    } catch {}
  }

  if (isNonSqliteProvider()) {
    return;
  }

  return new Promise((resolve, reject) => {
    const sqlite3 = getSqlite3();
    const conn = new sqlite3.Database(
      sessionsDbPath,
      sqlite3.OPEN_READWRITE,
      (err) => {
        if (err) return reject(err);
        conn.run("DELETE FROM sessions WHERE sid = ?", [sid], (qErr) => {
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
async function revokeUserSessions(req, app, db, userId, options = {}) {
  if (!userId) return 0;
  const excludeSid = options.excludeSid || null;
  const store = getStore(req, app);
  const sessionsDbPath = options.sessionsDbPath || getSessionsDbPath();
  const now = Date.now();

  let rows = [];
  try {
    rows = await fetchActiveSessionRows(store, db, sessionsDbPath, now);
  } catch (err) {
    console.error("Failed to fetch active sessions for revocation:", err);
    return 0;
  }

  let revokedCount = 0;
  for (const row of rows) {
    if (excludeSid && row.sid === excludeSid) continue;
    let sess;
    try {
      sess = typeof row.sess === "string" ? JSON.parse(row.sess) : row.sess;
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

module.exports = {
  getStore,
  getSessionsDbPath,
  isNonSqliteProvider,
  fetchActiveSessionRows,
  fetchSingleSession,
  deleteSessionRecord,
  revokeUserSessions,
};
