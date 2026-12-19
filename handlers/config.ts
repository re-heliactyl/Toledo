import fs from "fs";
import toml from "@iarna/toml";
import path from "path";
import chokidar from "chokidar";

export interface ToledoSettings {
  version?: string;
  website?: {
    name?: string;
    domain?: string;
    logo?: string;
    [key: string]: unknown;
  };
  logging?: {
    status?: boolean;
    webhook?: string;
    actions?: {
      user?: Record<string, boolean>;
      admin?: Record<string, boolean>;
    };
    [key: string]: unknown;
  };
  redis?: {
    enabled?: boolean;
    host?: string;
    port?: number;
    password?: string;
    db?: number;
    [key: string]: unknown;
  };
  session?: {
    db?: string;
    secret?: string;
    [key: string]: unknown;
  };
  database?: string | { url?: string; [key: string]: unknown };
  skyport?: {
    domain?: string;
    application_key?: string;
    key?: string;
    client_key?: string;
    timeout_ms?: number;
    max_retries?: number;
    [key: string]: unknown;
  };
  pterodactyl?: {
    domain?: string;
    key?: string;
    client_key?: string;
    [key: string]: unknown;
  };
  api?: {
    client?: {
      discord?: {
        vpn_bypass_ids?: Array<string | number>;
        [key: string]: unknown;
      };
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
  ads?: {
    enabled?: unknown;
    respect_dnt?: unknown;
    label_text?: unknown;
    exemptions?: Record<string, unknown>;
    anti_adblock?: Record<string, unknown>;
    adsterra?: Record<string, unknown>;
    lootlabs?: Record<string, unknown>;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

interface ConfigWatcher {
  close: () => Promise<void> | void;
}

interface ConfigEntry {
  data: ToledoSettings;
  watcher: ConfigWatcher;
}

/**
 * Global cache for configuration objects and their watchers.
 * key: absolute path
 * value: { data: Object, watcher: ChokidarWatcher }
 */
const configStore = new Map<string, ConfigEntry>();

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

/**
 * Deeply updates a target object with properties from a source object
 * while maintaining the target object's reference.
 */
function updateObjectInPlace(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
): void {
  // Remove keys that no longer exist in source
  Object.keys(target).forEach((key) => {
    if (!(key in source)) {
      delete target[key];
    }
  });

  // Update or add keys from source
  Object.keys(source).forEach((key) => {
    const value = source[key];
    const existing = target[key];

    // If both are objects (and not null), recurse
    if (isPlainRecord(value) && isPlainRecord(existing)) {
      updateObjectInPlace(existing, value);
    } else {
      target[key] = value;
    }
  });
}

/**
 * Loads and parses a TOML file and returns a "live" JSON object.
 * This object's reference remains the same, but its properties update automatically
 * when the source file changes.
 */
export function loadConfig(filePath = "config.toml"): ToledoSettings {
  const fullPath = path.resolve(filePath);

  // Return existing live object if already watching
  const existing = configStore.get(fullPath);
  if (existing) {
    return existing.data;
  }

  try {
    // Initial load
    if (!fs.existsSync(fullPath)) {
      throw new Error(`Config file not found: ${fullPath}`);
    }

    const tomlString = fs.readFileSync(fullPath, "utf8");
    const configData = toml.parse(tomlString) as ToledoSettings;

    // Setup chokidar watcher (non-persistent in test env so test processes exit cleanly)
    const watcher = chokidar.watch(fullPath, {
      persistent: process.env.NODE_ENV !== "test",
      ignoreInitial: true,
      awaitWriteFinish: {
        stabilityThreshold: 100,
        pollInterval: 100,
      },
    });

    watcher.on("change", () => {
      try {
        const updatedTomlString = fs.readFileSync(fullPath, "utf8");
        const updatedConfig = toml.parse(updatedTomlString) as Record<string, unknown>;

        // Update the cached object in place so all modules referencing it see the change
        updateObjectInPlace(configData, updatedConfig);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(
          `\x1b[31m[CONFIG] Hot-reload failed for ${path.basename(fullPath)}: ${message}\x1b[0m`,
        );
      }
    });

    watcher.on("error", (error: unknown) => {
      console.error(`[CONFIG] Watcher error for ${fullPath}:`, error);
    });

    // Store the reference and watcher
    configStore.set(fullPath, {
      data: configData,
      watcher,
    });

    return configData;
  } catch (err) {
    console.error(`[CONFIG] Initial load failed for ${fullPath}:`, err);
    throw err;
  }
}

/**
 * Closes all active config file watchers and clears the config store.
 */
export async function closeConfigWatchers(): Promise<void> {
  const entries = Array.from(configStore.values());
  configStore.clear();
  await Promise.allSettled(entries.map((entry) => Promise.resolve(entry.watcher.close())));
}

export default loadConfig;
