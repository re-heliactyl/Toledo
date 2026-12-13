import "./environment.ts";
import type { PrismaClient as SqlitePrismaClient } from "./generated/sqlite-client/index.js";

const dbProvider = (process.env.DB_PROVIDER || "sqlite").toLowerCase();

interface PrismaClientOptions {
  adapter: unknown;
  log?: Array<"warn" | "error">;
}

type PrismaClientConstructor = new (options: PrismaClientOptions) => SqlitePrismaClient;

const clientModule = (
  dbProvider === "mysql"
    ? await import("./generated/mysql-client/index.js")
    : await import("./generated/sqlite-client/index.js")
) as unknown as { PrismaClient: PrismaClientConstructor };

const { PrismaClient } = clientModule;

/**
 * Prisma singleton — every module receives this same instance via `load(app, db)`.
 *
 * Usage in modules:
 *   const user = await db.user.findUnique({ where: { id } });
 *   await db.transaction.create({ data: { ... } });
 *   await db.$transaction([...]);   // atomic batches
 */

let prisma: SqlitePrismaClient | null = null;

function adjustUrlForDocker(url: string | undefined): string | undefined {
  if (!url) return url;
  if (url.startsWith("file:")) return url;

  try {
    // Find the last '@' symbol which separates credentials from host/port
    const lastAtIndex = url.lastIndexOf("@");
    if (lastAtIndex !== -1) {
      const credentialsPart = url.substring(0, lastAtIndex); // e.g. "mysql://user:pass"
      const hostPathPart = url.substring(lastAtIndex + 1); // e.g. "127.0.0.1:3306/db"

      // Parse credentialsPart
      const protocolSeparatorIndex = credentialsPart.indexOf("://");
      if (protocolSeparatorIndex !== -1) {
        const protocol = credentialsPart.substring(0, protocolSeparatorIndex);
        const userPass = credentialsPart.substring(protocolSeparatorIndex + 3);

        const colonIndex = userPass.indexOf(":");
        if (colonIndex !== -1) {
          const user = userPass.substring(0, colonIndex);
          const password = userPass.substring(colonIndex + 1);

          // Decode and re-encode password to prevent double encoding
          const decodedPassword = decodeURIComponent(password);
          const encodedPassword = encodeURIComponent(decodedPassword);

          // Adjust host inside Docker
          let adjustedHostPath = hostPathPart;
          if (process.env.IS_DOCKER === "true") {
            adjustedHostPath = hostPathPart
              .replace(/^127\.0\.0\.1/, "host.docker.internal")
              .replace(/^localhost/, "host.docker.internal");
          }

          return `${protocol}://${user}:${encodedPassword}@${adjustedHostPath}`;
        }
      }
    }
  } catch {
    // Fallback on error
  }

  // Fallback simple replace
  if (process.env.IS_DOCKER === "true") {
    return url
      .replace(/@127\.0\.0\.1/, "@host.docker.internal")
      .replace(/@localhost/, "@host.docker.internal");
  }
  return url;
}

async function createAdapter(provider: string, rawDatabaseUrl: string | undefined): Promise<unknown> {
  if (provider === "mysql") {
    const { PrismaMariaDb } = await import("@prisma/adapter-mariadb");
    const connectionUrl = adjustUrlForDocker(rawDatabaseUrl) ?? "";
    // PrismaMariaDb expects a connection string or pool config; { url } is ignored.
    return new PrismaMariaDb(connectionUrl);
  }

  const { PrismaBetterSqlite3 } = await import("@prisma/adapter-better-sqlite3");
  const sqliteUrl = rawDatabaseUrl || "file:./prisma/heliactyl.db";
  return new PrismaBetterSqlite3({ url: sqliteUrl });
}

async function getClient(): Promise<SqlitePrismaClient> {
  if (!prisma) {
    const rawDatabaseUrl =
      dbProvider === "mysql"
        ? process.env.MYSQL_DATABASE_URL || process.env.DATABASE_URL
        : process.env.SQLITE_DATABASE_URL || process.env.DATABASE_URL;

    const adapter = await createAdapter(dbProvider, rawDatabaseUrl);

    prisma = new PrismaClient({
      adapter,
      log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
    });
  }
  return prisma;
}

const db: SqlitePrismaClient = await getClient();

/**
 * Graceful shutdown — call from process exit handlers.
 */
async function disconnect(): Promise<void> {
  if (prisma) {
    await prisma.$disconnect();
    prisma = null;
  }
}

export default db;
export { disconnect };
