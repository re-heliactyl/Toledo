import { promises as fs } from "fs";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import type { Express } from "express";
import createLogger, { type RustStyleLogger } from "./console.ts";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const logger = createLogger();

export interface ModuleDependency {
  name: string;
  optional?: boolean;
}

export interface HeliactylManifest {
  name: string;
  version: string;
  api_level: number;
  target_platform: string;
  description?: string;
  author?: string;
  dependencies?: ModuleDependency[];
  [key: string]: unknown;
}

export interface HeliactylModuleExports {
  HeliactylModule: HeliactylManifest;
  load: (app: Express, db: unknown) => Promise<void> | void;
}

export interface DiscoveredModule {
  id: string;
  path: string;
}

export interface RegisteredModule {
  id: string;
  path: string;
  exports: HeliactylModuleExports;
  manifest: HeliactylManifest;
}

export interface LoadedModuleInfo {
  id: string;
  name: string;
  version: string;
  apiLevel: number;
  description: string;
  author: string;
}

/**
 * Parse a semver version into [major, minor, patch] array
 */
function parseVersion(version: string): [number, number, number] {
  const parts = version.replace(/^v/, "").split(".").map(Number);
  return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
}

/**
 * Check if a version satisfies a semver range
 * Supports: ^x.y.z, ~x.y.z, >=x.y.z, <=x.y.z, >x.y.z, <x.y.z, x.y.z, *
 */
function satisfies(version: string, range: string): boolean {
  if (range === "*") return true;

  const v = parseVersion(version);

  // ^x.y.z — compatible with minor/patch updates
  if (range.startsWith("^")) {
    const r = parseVersion(range.slice(1));
    if (v[0] !== r[0]) return false;
    if (v[0] === 0) {
      // ^0.y.z — only patch updates
      return v[1] === r[1] && v[2] >= r[2];
    }
    return v[1] > r[1] || (v[1] === r[1] && v[2] >= r[2]);
  }

  // ~x.y.z — compatible with patch updates only
  if (range.startsWith("~")) {
    const r = parseVersion(range.slice(1));
    return v[0] === r[0] && v[1] === r[1] && v[2] >= r[2];
  }

  // >=x.y.z
  if (range.startsWith(">=")) {
    const r = parseVersion(range.slice(2));
    if (v[0] < r[0]) return false;
    if (v[0] === r[0] && v[1] < r[1]) return false;
    if (v[0] === r[0] && v[1] === r[1] && v[2] < r[2]) return false;
    return true;
  }

  // <=x.y.z
  if (range.startsWith("<=")) {
    const r = parseVersion(range.slice(2));
    if (v[0] > r[0]) return false;
    if (v[0] === r[0] && v[1] > r[1]) return false;
    if (v[0] === r[0] && v[1] === r[1] && v[2] > r[2]) return false;
    return true;
  }

  // >x.y.z
  if (range.startsWith(">")) {
    const r = parseVersion(range.slice(1));
    if (v[0] > r[0]) return true;
    if (v[0] === r[0] && v[1] > r[1]) return true;
    if (v[0] === r[0] && v[1] === r[1] && v[2] > r[2]) return true;
    return false;
  }

  // <x.y.z
  if (range.startsWith("<")) {
    const r = parseVersion(range.slice(1));
    if (v[0] < r[0]) return true;
    if (v[0] === r[0] && v[1] < r[1]) return true;
    if (v[0] === r[0] && v[1] === r[1] && v[2] < r[2]) return true;
    return false;
  }

  // Bare version string treated as minimum compatible platform version (>=x.y.z)
  const r = parseVersion(range);
  if (v[0] < r[0]) return false;
  if (v[0] === r[0] && v[1] < r[1]) return false;
  if (v[0] === r[0] && v[1] === r[1] && v[2] < r[2]) return false;
  return true;
}

export class ModuleLoader {
  private readonly app: Express;
  private readonly db: unknown;
  private readonly platformVersion: string;
  private readonly apiLevel: number;
  private readonly logger: RustStyleLogger;
  public readonly loadedModules: Map<string, RegisteredModule>;
  public readonly moduleRegistry: Map<string, RegisteredModule>;
  private readonly modulesDir: string;

  constructor(app: Express, db: unknown, platformVersion: string, apiLevel: number) {
    this.app = app;
    this.db = db;
    this.platformVersion = platformVersion;
    this.apiLevel = apiLevel;
    this.logger = logger;
    this.loadedModules = new Map();
    this.moduleRegistry = new Map();
    this.modulesDir = path.join(currentDir, "..", "modules");
  }

  /**
   * Validates a module manifest against the schema
   */
  validateManifest(manifest: HeliactylManifest | undefined, moduleId: string): boolean {
    if (!manifest) {
      this.logger.error(`Module ${moduleId} is missing a manifest`);
      return false;
    }

    // Required fields
    const requiredFields: Array<keyof HeliactylManifest> = [
      "name",
      "version",
      "api_level",
      "target_platform",
    ];
    for (const field of requiredFields) {
      if (!manifest[field]) {
        this.logger.error(
          `Module ${moduleId} is missing required manifest field: ${String(field)}`,
        );
        return false;
      }
    }

    // API level check
    if (manifest.api_level > this.apiLevel) {
      this.logger.error(
        `Module ${moduleId} requires API level ${manifest.api_level}, but platform only supports ${this.apiLevel}`,
      );
      return false;
    }

    // Platform version check
    if (!satisfies(this.platformVersion, manifest.target_platform)) {
      this.logger.error(
        `Module ${moduleId} targets platform ${manifest.target_platform}, but current platform is ${this.platformVersion}`,
      );
      return false;
    }

    return true;
  }

  /**
   * Recursively discovers modules in the modules directory and subdirectories
   */
  async discoverModules(): Promise<DiscoveredModule[]> {
    const modules: DiscoveredModule[] = [];

    const scanDirectory = async (dir: string, baseDir: string): Promise<void> => {
      try {
        const entries = await fs.readdir(dir, { withFileTypes: true });

        for (const entry of entries) {
          const fullPath = path.join(dir, entry.name);

          if (entry.isDirectory()) {
            // Recursively scan subdirectory
            await scanDirectory(fullPath, baseDir);
          } else if (
            entry.isFile() &&
            entry.name.endsWith(".ts") &&
            !entry.name.endsWith(".d.ts")
          ) {
            // Calculate the module ID relative to the base modules directory
            const relativePath = path.relative(baseDir, fullPath);
            const ext = path.extname(relativePath);
            const moduleId =
              path.dirname(relativePath) === "."
                ? path.basename(relativePath, ext)
                : path.dirname(relativePath) + "/" + path.basename(relativePath, ext);

            modules.push({
              id: moduleId,
              path: fullPath,
            });
          }
        }
      } catch (error) {
        this.logger.error(`Error scanning directory ${dir}:`, error);
      }
    };

    await scanDirectory(this.modulesDir, this.modulesDir);
    return modules;
  }

  /**
   * Sorts modules based on dependencies
   */
  sortModulesByDependency(moduleMap: Map<string, RegisteredModule>): string[] {
    const visited = new Set<string>();
    const visiting = new Set<string>();
    const sorted: string[] = [];

    const visit = (moduleId: string): void => {
      if (visited.has(moduleId)) return;
      if (visiting.has(moduleId)) {
        this.logger.error(`Circular dependency detected involving module ${moduleId}`);
        return;
      }

      visiting.add(moduleId);

      const mod = moduleMap.get(moduleId);
      if (mod && mod.manifest.dependencies) {
        for (const dep of mod.manifest.dependencies) {
          if (!moduleMap.has(dep.name)) {
            if (dep.optional) {
              this.logger.warn(
                `Optional dependency ${dep.name} for module ${moduleId} not found`,
              );
            } else {
              this.logger.error(
                `Required dependency ${dep.name} for module ${moduleId} not found`,
              );
            }
            continue;
          }

          visit(dep.name);
        }
      }

      visiting.delete(moduleId);
      visited.add(moduleId);
      sorted.push(moduleId);
    };

    for (const moduleId of moduleMap.keys()) {
      visit(moduleId);
    }

    return sorted;
  }

  /**
   * Loads a single module
   */
  async loadModule(moduleId: string, modulePath: string): Promise<boolean> {
    try {
      const imported = (await import(
        `${pathToFileURL(modulePath).href}?t=${Date.now()}`
      )) as Record<string, unknown>;
      const moduleExports = (
        imported.HeliactylModule
          ? imported
          : imported.default && typeof imported.default === "object"
            ? imported.default
            : imported
      ) as Partial<HeliactylModuleExports>;

      if (!moduleExports.HeliactylModule) {
        this.logger.error(`Module ${moduleId} is missing HeliactylModule manifest`);
        return false;
      }

      if (!this.validateManifest(moduleExports.HeliactylModule, moduleId)) {
        return false;
      }

      if (!moduleExports.load || typeof moduleExports.load !== "function") {
        return false;
      }

      // Store in registry for dependency resolution
      this.moduleRegistry.set(moduleId, {
        id: moduleId,
        path: modulePath,
        exports: moduleExports as HeliactylModuleExports,
        manifest: moduleExports.HeliactylModule,
      });

      return true;
    } catch (error) {
      this.logger.error(`Error loading module ${moduleId}:`, error);
      return false;
    }
  }

  /**
   * Initializes a single module by calling its load function
   */
  async initializeModule(moduleId: string): Promise<boolean> {
    const mod = this.moduleRegistry.get(moduleId);
    if (!mod) return false;

    try {
      await mod.exports.load(this.app, this.db);
      this.loadedModules.set(moduleId, mod);
      return true;
    } catch (error) {
      this.logger.error(`Error initializing module ${moduleId}:`, error);
      return false;
    }
  }

  /**
   * Loads all modules from the modules directory and subdirectories
   */
  async loadAllModules(): Promise<Map<string, RegisteredModule>> {
    const discoveredModules = await this.discoverModules();

    // Load module definitions
    for (const { id, path: modPath } of discoveredModules) {
      await this.loadModule(id, modPath);
    }

    // Sort modules by dependency
    const sortedModuleIds = this.sortModulesByDependency(this.moduleRegistry);

    // Initialize modules in order
    for (const moduleId of sortedModuleIds) {
      await this.initializeModule(moduleId);
    }

    return this.loadedModules;
  }

  /**
   * Gets information about all loaded modules
   */
  getLoadedModuleInfo(): LoadedModuleInfo[] {
    const moduleInfo: LoadedModuleInfo[] = [];
    for (const [id, mod] of this.loadedModules.entries()) {
      moduleInfo.push({
        id,
        name: mod.manifest.name,
        version: mod.manifest.version,
        apiLevel: mod.manifest.api_level,
        description: mod.manifest.description || "No description",
        author: mod.manifest.author || "Unknown",
      });
    }
    return moduleInfo;
  }
}

export default ModuleLoader;
