import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

interface EnvironmentScenario {
  name: string;
  file?: Record<string, string>;
  explicit?: Record<string, string>;
  provider: "sqlite" | "mysql";
  adapterOptions: string | { url: string };
  environmentFirst?: boolean;
}

const rootDir = path.resolve(import.meta.dirname, "..");
const dotenvUrl = pathToFileURL(createRequire(import.meta.url).resolve("dotenv")).href;
const environmentKeys = [
  "DB_PROVIDER",
  "MYSQL_DATABASE_URL",
  "SQLITE_DATABASE_URL",
  "DATABASE_URL",
  "IS_DOCKER",
  "NODE_ENV",
  "DATABASE_ENVIRONMENT_SECRET",
];

const scenarios: EnvironmentScenario[] = [
  {
    name: "SQLite provider and provider URL from backend .env",
    file: {
      DB_PROVIDER: "SQLITE",
      SQLITE_DATABASE_URL: "file:./prisma/environment-selected.db",
      DATABASE_URL: "file:./prisma/unused-generic.db",
      DATABASE_ENVIRONMENT_SECRET: "sqlite-fixture-secret",
    },
    provider: "sqlite",
    adapterOptions: { url: "file:./prisma/environment-selected.db" },
  },
  {
    name: "MySQL provider, password encoding and Docker host from backend .env",
    file: {
      DB_PROVIDER: "MySQL",
      MYSQL_DATABASE_URL: "mysql://fixture:secret@with:colon@127.0.0.1:3306/environment",
      DATABASE_URL: "file:./prisma/unused-generic.db",
      IS_DOCKER: "true",
      NODE_ENV: "development",
      DATABASE_ENVIRONMENT_SECRET: "mysql-fixture-secret",
    },
    provider: "mysql",
    adapterOptions: "mysql://fixture:secret%40with%3Acolon@host.docker.internal:3306/environment",
  },
  {
    name: "MySQL generic URL fallback preserves encoded credentials and host",
    file: {
      DB_PROVIDER: "mysql",
      DATABASE_URL: "mysql://fixture:already%40encoded@localhost:3307/environment?connection_limit=2",
    },
    provider: "mysql",
    adapterOptions: "mysql://fixture:already%40encoded@localhost:3307/environment?connection_limit=2",
    environmentFirst: true,
  },
  {
    name: "Explicit MySQL process environment overrides backend .env",
    file: {
      DB_PROVIDER: "sqlite",
      MYSQL_DATABASE_URL: "mysql://fixture:unused-file-secret@localhost:3306/unused",
      SQLITE_DATABASE_URL: "file:./prisma/unused-sqlite.db",
      IS_DOCKER: "true",
      DATABASE_ENVIRONMENT_SECRET: "unused-file-secret",
    },
    explicit: {
      DB_PROVIDER: "mysql",
      MYSQL_DATABASE_URL: "mysql://fixture:explicit-secret@localhost:3308/explicit",
      IS_DOCKER: "false",
      DATABASE_ENVIRONMENT_SECRET: "explicit-process-secret",
    },
    provider: "mysql",
    adapterOptions: "mysql://fixture:explicit-secret@localhost:3308/explicit",
    environmentFirst: true,
  },
  {
    name: "Explicit SQLite process environment overrides backend .env",
    file: {
      DB_PROVIDER: "mysql",
      SQLITE_DATABASE_URL: "file:./prisma/unused-file.db",
    },
    explicit: {
      DB_PROVIDER: "sqlite",
      SQLITE_DATABASE_URL: "file:./prisma/explicit-process.db",
    },
    provider: "sqlite",
    adapterOptions: { url: "file:./prisma/explicit-process.db" },
  },
  {
    name: "SQLite generic URL fallback preserves URL options",
    file: { DATABASE_URL: "file:./prisma/generic.db?connection_limit=1" },
    provider: "sqlite",
    adapterOptions: { url: "file:./prisma/generic.db?connection_limit=1" },
    environmentFirst: true,
  },
  {
    name: "Missing backend .env uses SQLite defaults instead of cwd .env",
    provider: "sqlite",
    adapterOptions: { url: "file:./prisma/heliactyl.db" },
  },
];

function serializeEnvironment(environment: Record<string, string>): string {
  return Object.entries(environment)
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
    .join("\n");
}

function createHookSource(): string {
  return `
import { registerHooks } from "node:module";

globalThis.databaseEnvironmentState = { events: [], configCalls: 0, disconnects: 0 };
const recordSource = ${JSON.stringify(`
  const record = (phase, provider) => {
    const state = globalThis.databaseEnvironmentState;
    state.events.push({
      phase,
      provider,
      configCalls: state.configCalls,
      environment: Object.fromEntries(${JSON.stringify(environmentKeys)}.map((key) => [key, process.env[key] ?? null])),
    });
  };
`)};
const sources = new Map([
  ["database-test:dotenv", \`
    import dotenv from ${JSON.stringify(dotenvUrl)};
    \${recordSource}
    export default {
      config(options) {
        globalThis.databaseEnvironmentState.configCalls += 1;
        const result = dotenv.config(options);
        record("environment");
        return result;
      },
    };
  \`],
]);

for (const provider of ["sqlite", "mysql"]) {
  sources.set("database-test:client:" + provider, \`
    \${recordSource}
    record("client-import", "\${provider}");
    export class PrismaClient {
      constructor(options) {
        record("client-construction", "\${provider}");
        this.options = options;
      }
      async $disconnect() {
        globalThis.databaseEnvironmentState.disconnects += 1;
      }
    }
  \`);
  sources.set("database-test:adapter:" + provider, \`
    \${recordSource}
    record("adapter-import", "\${provider}");
    export class \${provider === "mysql" ? "PrismaMariaDb" : "PrismaBetterSqlite3"} {
      constructor(options) {
        record("adapter-construction", "\${provider}");
        this.options = options;
      }
    }
  \`);
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    let url;
    if (specifier === "dotenv") url = "database-test:dotenv";
    if (specifier === "./generated/sqlite-client/index.js") url = "database-test:client:sqlite";
    if (specifier === "./generated/mysql-client/index.js") url = "database-test:client:mysql";
    if (specifier === "@prisma/adapter-better-sqlite3") url = "database-test:adapter:sqlite";
    if (specifier === "@prisma/adapter-mariadb") url = "database-test:adapter:mysql";
    return url ? { url, shortCircuit: true } : nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    const source = sources.get(url);
    return source === undefined ? nextLoad(url, context) : { format: "module", source, shortCircuit: true };
  },
});
`;
}

function createEntrySource(scenario: EnvironmentScenario): string {
  const expectedEnvironment = Object.fromEntries(
    environmentKeys.map((key) => [key, scenario.explicit?.[key] ?? scenario.file?.[key] ?? null]),
  );

  return `
${scenario.environmentFirst ? 'import "./environment.ts";' : ""}
import db, { disconnect } from "./db.ts";
import assert from "node:assert/strict";
import fs from "node:fs";

try {
  const state = globalThis.databaseEnvironmentState;
  assert.equal(state.configCalls, 1);
  assert.deepEqual(state.events.map((event) => event.phase), [
    "environment", "client-import", "adapter-import", "adapter-construction", "client-construction",
  ]);
  for (const event of state.events) {
    assert.equal(event.configCalls, 1);
    assert.deepEqual(event.environment, ${JSON.stringify(expectedEnvironment)});
    if (event.phase !== "environment") assert.equal(event.provider, ${JSON.stringify(scenario.provider)});
  }
  assert.deepEqual(db.options.adapter.options, ${JSON.stringify(scenario.adapterOptions)});
  assert.deepEqual(db.options.log, ${JSON.stringify(expectedEnvironment.NODE_ENV === "development" ? ["warn", "error"] : ["error"])});
  fs.writeFileSync(new URL("./.env", import.meta.url), "DB_PROVIDER=unexpected-reload\\nDATABASE_ENVIRONMENT_SECRET=reload-secret\\n");
  await import("./environment.ts");
  assert.equal((await import("./db.ts")).default, db);
  assert.equal(state.configCalls, 1);
  assert.equal(state.events.length, 5);
  await disconnect();
  assert.equal(state.disconnects, 1);
  process.stdout.write("database-environment-ok\\n");
} catch {
  process.stderr.write("Database environment assertions failed (details redacted).\\n");
  process.exitCode = 1;
}
`;
}

for (const scenario of scenarios) {
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "toledo-database-environment-"));
  try {
    const backendDir = path.join(fixtureDir, "backend");
    const cwdDir = path.join(fixtureDir, "other-working-directory");
    fs.mkdirSync(backendDir);
    fs.mkdirSync(cwdDir);
    fs.writeFileSync(path.join(backendDir, "package.json"), '{"type":"module"}');
    for (const file of ["db.ts", "environment.ts"]) {
      fs.copyFileSync(path.join(rootDir, file), path.join(backendDir, file));
    }
    if (scenario.file) {
      fs.writeFileSync(path.join(backendDir, ".env"), serializeEnvironment(scenario.file));
    }
    fs.writeFileSync(
      path.join(cwdDir, ".env"),
      serializeEnvironment({
        DB_PROVIDER: "mysql",
        MYSQL_DATABASE_URL: "mysql://wrong:cwd-secret@invalid.example:3306/wrong",
        DATABASE_ENVIRONMENT_SECRET: "cwd-secret",
      }),
    );
    fs.writeFileSync(path.join(backendDir, "hooks.mjs"), createHookSource());
    fs.writeFileSync(path.join(backendDir, "entry.mjs"), createEntrySource(scenario));

    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of environmentKeys) delete env[key];
    for (const key of Object.keys(env)) {
      if (key.startsWith("DOTENV_") || key === "NODE_OPTIONS") delete env[key];
    }
    Object.assign(env, scenario.explicit);
    const result = spawnSync(
      process.execPath,
      ["--import", pathToFileURL(path.join(backendDir, "hooks.mjs")).href, path.join(backendDir, "entry.mjs")],
      { cwd: cwdDir, env, encoding: "utf8", timeout: 10_000 },
    );

    assert.ok(result.status === 0, `${scenario.name}: subprocess failed (output redacted)`);
    assert.ok(result.stdout === "database-environment-ok\n", `${scenario.name}: unexpected stdout (redacted)`);
    assert.ok(result.stderr === "", `${scenario.name}: unexpected stderr (redacted)`);
    console.log(`PASS: ${scenario.name}`);
  } finally {
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
}
