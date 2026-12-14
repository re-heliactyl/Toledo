import "./environment.ts";
import path from "node:path";
import { pathToFileURL } from "node:url";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import session from "express-session";
import compression from "compression";
import cookieParser from "cookie-parser";
import expressWs from "express-ws";

import chalk from "./handlers/colors.ts";
import createLogger from "./handlers/console.ts";
import loadConfig from "./handlers/config.ts";
import createAuthz from "./handlers/authz.ts";
import db, { disconnect } from "./db.ts";
import ModuleLoader from "./handlers/modules.ts";
import createSessionIpCheck from "./handlers/sessionIpCheck.ts";
import { BetterSqlite3SessionStore } from "./handlers/sessionStore.ts";

const startTime = process.hrtime();

interface AppSettings {
  database?: string | { url?: string };
  session?: { db?: string };
  website: {
    secret: string;
    domain?: string;
    host?: string;
    port: number;
  };
}

interface IncomingMessageWithRawBody {
  rawBody?: Buffer;
}

interface PgSessionStore extends session.Store {
  pool?: unknown;
}

declare global {
  var __rootdir: string | undefined;
  var moduleInfo: unknown;
  var server: ReturnType<Express["listen"]> | undefined;
}

const VERSION = "11.1.1";
const PLATFORM_CODENAME = "Toledo";
const API_LEVEL = 4;

const settings = loadConfig("./config.toml") as unknown as AppSettings;
const logger = createLogger();
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
const wsInstance = expressWs(app);

wsInstance.getWss().on("connection", logger.wsRequestLogger.bind(logger));

app.use(logger.requestLogger());
app.use(compression({ threshold: 1024 }));
app.use(cookieParser());
app.use(
  express.json({
    limit: "500kb",
    verify: (req, _res, buf) => {
      (req as IncomingMessageWithRawBody).rawBody = buf;
    },
  }),
);
app.use(express.text({ limit: "5mb", type: "text/plain" }));

const configuredOrigin = (() => {
  const domain = settings.website?.domain;
  if (!domain) return null;
  try {
    return new URL(domain).origin;
  } catch {
    return null;
  }
})();
const DEV_LOCAL_ORIGIN_PATTERN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

app.use((req: Request, res: Response, next: NextFunction) => {
  const origin = req.headers.origin;
  const isAllowedOrigin =
    typeof origin === "string" &&
    ((configuredOrigin !== null && origin === configuredOrigin) ||
      (process.env.NODE_ENV !== "production" && DEV_LOCAL_ORIGIN_PATTERN.test(origin)));

  if (isAllowedOrigin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Credentials", "true");
  }
  next();
});

app.use("/assets", express.static(path.join(import.meta.dirname, "public"), { maxAge: "7d" }));
app.use("/api", (req: Request, res: Response, next: NextFunction) => {
  if (req.path !== "/v5/pwa" && !req.path.startsWith("/v5/pwa/")) {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  }
  next();
});

const dbUrl = typeof settings.database === "object" ? settings.database.url : settings.database;
const isPostgres =
  typeof dbUrl === "string" &&
  (dbUrl.startsWith("postgresql://") || dbUrl.startsWith("postgres://"));

let sessionStore: session.Store;
if (isPostgres) {
  const pgModule = await import("pg");
  const { Pool } = pgModule.default;
  const pool = new Pool({ connectionString: dbUrl });
  pool.on("error", (err: Error) => console.error("PG session store pool error:", err));
  const connectPgSimple = (await import("connect-pg-simple")).default;
  const PgStore = connectPgSimple(session);
  const pgStore = new PgStore({
    pool,
    tableName: "session",
    createTableIfMissing: true,
  }) as unknown as PgSessionStore;
  pgStore.pool = pool;
  sessionStore = pgStore;
} else {
  let sessionDb = "sessions.db";
  if (settings.session && typeof settings.session.db === "string") {
    sessionDb = settings.session.db;
  }
  const resolvedSessionDb = path.isAbsolute(sessionDb)
    ? sessionDb
    : path.resolve(import.meta.dirname, sessionDb);
  sessionStore = new BetterSqlite3SessionStore({ dbPath: resolvedSessionDb });
}
app.set("sessionStore", sessionStore);

app.use(
  session({
    store: sessionStore,
    secret: settings.website.secret,
    resave: false,
    saveUninitialized: false,
    cookie: {
      secure: process.env.NODE_ENV === "production",
      httpOnly: true,
      sameSite: "lax",
      maxAge: 1000 * 60 * 60 * 24 * 7,
    },
    proxy: true,
  }),
);

app.use((req: Request, res: Response, next: NextFunction) => {
  if (!req.session) {
    logger.error("Session store error occurred");
    return res.status(500).send("Internal Server Error");
  }
  next();
});

const authz = createAuthz(db);
app.use(authz.enforceBanPolicy);

app.use(createSessionIpCheck());

const moduleExports = { app, db, VERSION, PLATFORM_CODENAME, API_LEVEL };
globalThis.__rootdir = import.meta.dirname;

const isMain =
  typeof process.argv[1] === "string" &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  (async () => {
    try {
      const moduleLoader = new ModuleLoader(app, db, VERSION, API_LEVEL);
      await moduleLoader.loadAllModules();
      globalThis.moduleInfo = moduleLoader.getLoadedModuleInfo();

      const host = settings.website?.host || "0.0.0.0";
      const server = app.listen(settings.website.port, host, () => {
        const bootTime = process.hrtime(startTime);
        const bootTimeMsNum = bootTime[0] * 1000 + bootTime[1] / 1000000;
        const bootTimeMs = bootTimeMsNum.toFixed(2);
        const duration =
          bootTimeMsNum > 1000 ? `${(bootTimeMsNum / 1000).toFixed(2)}s` : `${bootTimeMs}ms`;
        logger.info(
          `${chalk.red("https server")} listening on ` +
            chalk.cyan(
              `${host}:${settings.website.port} ` +
                chalk.gray(`(app@${VERSION} / ${PLATFORM_CODENAME}, ${duration})`),
            ),
          {},
        );
      });

      globalThis.server = server;
    } catch (error: unknown) {
      logger.error("Failed to start Heliactyl", error);
      process.exit(1);
    }
  })();
}

process.on("uncaughtException", (error: Error) => logger.error("Uncaught exception", error));
process.on("unhandledRejection", (error: unknown) => logger.error("Unhandled rejection", error));

// Graceful Prisma shutdown
const gracefulShutdown = async (): Promise<void> => {
  await disconnect();
  process.exit(0);
};
process.on("SIGTERM", gracefulShutdown);
process.on("SIGINT", gracefulShutdown);

export { app, db, VERSION, PLATFORM_CODENAME, API_LEVEL };
export default moduleExports;
