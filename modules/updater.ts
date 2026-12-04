import { createWriteStream, promises as fs } from "fs";
import path from "path";
import https from "https";
import { exec } from "child_process";
import { promisify } from "util";
import crypto from "crypto";
import type { Express, Request, Response } from "express";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import { validate, schemas } from "../handlers/validate.ts";
import loadConfig from "../handlers/config.ts";
import createLogger from "../handlers/console.ts";
import createAuthz, { type AuthzDb, type AuthzRequest } from "../handlers/authz.ts";

const execAsync = promisify(exec);
const settings = loadConfig("./config.toml");
const logger = createLogger();

// Check admin status utility function
async function checkAdminStatus(
  req: Request,
  _res: Response,
  db: PrismaClient,
  requiredPerm = "admin.updater.manage"
): Promise<boolean> {
  const authz = createAuthz(db as unknown as AuthzDb);
  return authz.hasPermission(req as unknown as AuthzRequest, requiredPerm);
}

export const HeliactylModule = {
  name: "Updater",
  version: "1.2.2",
  api_level: 4,
  target_platform: "10.0.0",
  description: "Auto-update system - DB-based config, admin UI, release checking & automated updates",
  author: {
    name: "aachul123",
    email: "ludo@overnode.fr",
    url: "https://achul123.pages.dev/",
  },
  dependencies: [],
  permissions: [],
  routes: [],
  config: {},
  hooks: [],
  tags: ["core"],
  license: "MIT",
};

// DB keys
const DB_KEYS = {
  config: "updater:config",
};

interface UpdaterConfig {
  enabled: boolean;
  checkInterval: number;
  webhookSecret: string;
  maxBackups: number;
  expectedSha256?: string;
  requireDigest?: boolean;
  requireSignedTag?: boolean;
}

// Default config (stored in DB, editable via admin UI)
const DEFAULT_CONFIG: UpdaterConfig = {
  enabled: true,
  checkInterval: 30,
  webhookSecret: "",
  maxBackups: 3,
};

// Files/dirs to never overwrite during server updates
const SERVER_EXCLUDE = new Set([
  "config.toml",
  "config_local.toml",
  ".env",
  "sessions",
  "heliactyl.db",
  "heliactyl.db-shm",
  "heliactyl.db-wal",
  "sessions.db",
  "node_modules",
  "logs",
  "backups",
  "public",
  ".git",
]);

// Directories that must be merged recursively instead of wiped so database files inside are preserved
const MERGE_DIRS = new Set(["prisma"]);

function isProtectedDbFile(filename: string): boolean {
  return /\.(db|db-.+)$/i.test(filename);
}

const ALLOWED_DOWNLOAD_HOSTS = new Set([
  "github.com",
  "codeload.github.com",
  "api.github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "codeload.githubusercontent.com",
]);

function validateDownloadUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid download URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`Blocked non-HTTPS download URL: ${parsed.protocol}`);
  }
  if (!ALLOWED_DOWNLOAD_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`Blocked untrusted download host: ${parsed.hostname}`);
  }
  return parsed.toString();
}

interface ParsedSemVer {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

/**
 * Parse a SemVer 2.0.0 string (with optional leading 'v').
 * Returns null if the string is not a valid SemVer version.
 */
function parseSemVer(version: string): ParsedSemVer | null {
  if (!version || typeof version !== "string") return null;
  const cleaned = version.trim().replace(/^v/i, "");
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(cleaned);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

/**
 * Compare two SemVer strings: returns 1 if a > b, -1 if a < b, 0 if equal, or null if either is invalid.
 */
function compareSemVer(a: string, b: string): number | null {
  const pa = parseSemVer(a);
  const pb = parseSemVer(b);
  if (!pa || !pb) return null;

  for (const key of ["major", "minor", "patch"] as const) {
    if (pa[key] !== pb[key]) return pa[key] > pb[key] ? 1 : -1;
  }

  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;

  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i++) {
    const idA = pa.prerelease[i];
    const idB = pb.prerelease[i];
    if (idA === undefined) return -1;
    if (idB === undefined) return 1;
    const numA = /^\d+$/.test(idA) ? Number(idA) : null;
    const numB = /^\d+$/.test(idB) ? Number(idB) : null;
    if (numA !== null && numB !== null) {
      if (numA !== numB) return numA > numB ? 1 : -1;
    } else if (numA !== null) {
      return -1;
    } else if (numB !== null) {
      return 1;
    } else if (idA !== idB) {
      return idA > idB ? 1 : -1;
    }
  }
  return 0;
}

/**
 * Returns true strictly when candidate is a valid SemVer newer than current.
 */
function isNewerVersion(candidate: string, current: string): boolean {
  return compareSemVer(candidate, current) === 1;
}

// Files/dirs to never overwrite during frontend updates
const FRONTEND_EXCLUDE = new Set(["node_modules", "dist", ".git"]);

function shouldExclude(filename: string, excludeSet: Set<string>): boolean {
  if (excludeSet.has(filename)) return true;
  if (filename.startsWith("temp_update") || filename.startsWith("backup_")) return true;
  return false;
}

/**
 * Sanitize git tag/release name to prevent command injection.
 * Only allows alphanumeric characters, dots, hyphens, and underscores.
 */
function sanitizeGitTag(tag: unknown): string {
  if (!tag || typeof tag !== "string") {
    throw new Error("Tag must be a non-empty string");
  }

  if (!/^[a-zA-Z0-9._\-v]+$/.test(tag)) {
    throw new Error(
      `Invalid tag name: "${tag}". Only alphanumeric, dots, hyphens, underscores, and 'v' prefix allowed`
    );
  }

  return tag;
}

/**
 * Download a URL to a local file, following redirects.
 */
function downloadFile(url: string, destPath: string, redirects = 5): Promise<string> {
  return new Promise((resolve, reject) => {
    let safeUrl: string;
    try {
      safeUrl = validateDownloadUrl(url);
    } catch (err) {
      reject(err);
      return;
    }

    const req = https.get(
      safeUrl,
      { headers: { "User-Agent": "Heliactyl-Updater" }, timeout: 60_000 },
      (res) => {
        if (
          res.statusCode !== undefined &&
          [301, 302, 303, 307, 308].includes(res.statusCode) &&
          res.headers.location &&
          redirects > 0
        ) {
          res.resume();
          let nextUrl: string;
          try {
            nextUrl = validateDownloadUrl(new URL(res.headers.location, safeUrl).toString());
          } catch (err) {
            reject(err);
            return;
          }
          resolve(downloadFile(nextUrl, destPath, redirects - 1));
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`Download failed with status code ${res.statusCode}`));
          return;
        }
        const file = createWriteStream(destPath);
        res.on("error", reject);
        res.pipe(file);
        file.on("finish", () => file.close((err) => (err ? reject(err) : resolve(destPath))));
        file.on("error", reject);
      }
    );
    req.on("timeout", () => req.destroy(new Error("Download timed out")));
    req.on("error", reject);
  });
}

interface GitHubReleaseAsset {
  name?: string;
  browser_download_url?: string;
  digest?: string;
}

interface GitHubRelease {
  tag_name?: string;
  html_url?: string | null;
  body?: string | null;
  expectedSha256?: string;
  target_commitish?: string;
  assets?: GitHubReleaseAsset[];
}

interface UpdaterConfigBody {
  enabled?: boolean;
  checkInterval?: string | number;
  webhookSecret?: string;
  maxBackups?: string | number;
}

interface RequestWithRawBody extends Request {
  rawBody?: Buffer;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

class UpdateManager {
  private readonly db: PrismaClient;
  private readonly repo: string;
  private readonly githubApiUrl: string;
  private readonly serverDir: string;
  private readonly frontendDir: string;
  private updating: boolean;
  private currentVersion: string;

  constructor(db: PrismaClient) {
    this.db = db;
    this.repo = "re-heliactyl/toledo";
    this.githubApiUrl = `https://api.github.com/repos/${this.repo}/releases/latest`;
    this.serverDir = path.join(import.meta.dirname, "..");
    this.frontendDir = path.join(import.meta.dirname, "..", "..", "frontend");
    this.updating = false;
    this.currentVersion = settings.version || "0.0.0";
  }

  async init(app: Express): Promise<void> {
    try {
      const appModule = (await import("../app.ts")) as { VERSION?: string };
      if (appModule.VERSION) {
        this.currentVersion = appModule.VERSION;
      }
    } catch {
      // Fall back to settings.version
    }

    // RELIABILITY: Clean up leftover directories from crashed/failed updates
    try {
      const tempDir = path.join(this.serverDir, "temp_update");
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
      logger.info("Cleaned up leftover temp_update directory");
    } catch (error: unknown) {
      logger.warn("Could not clean temp_update directory:", { error: getErrorMessage(error) });
    }

    const config = await this.getConfig();
    logger.info(`Auto-updater initialized (v${this.currentVersion}, enabled: ${config.enabled})`);

    if (!(await this.hasCommand("git"))) {
      logger.warn(
        "git not found: in-app updates will fall back to the release tarball. Install git to enable submodule updates."
      );
    }

    if (config.enabled) {
      const initialTimer = setTimeout(() => {
        void this.checkForUpdates();
      }, 10_000);
      if (typeof initialTimer.unref === "function") initialTimer.unref();

      const intervalTimer = setInterval(() => {
        void this.checkForUpdates();
      }, config.checkInterval * 60 * 1000);
      if (typeof intervalTimer.unref === "function") intervalTimer.unref();
    }

    this.setupRoutes(app);
  }

  async hasCommand(command: string): Promise<boolean> {
    try {
      await execAsync(`${command} --version`, { timeout: 10_000 });
      return true;
    } catch {
      return false;
    }
  }

  async computeFileSha256(filePath: string): Promise<string> {
    const data = await fs.readFile(filePath);
    return crypto.createHash("sha256").update(data).digest("hex").toLowerCase();
  }

  async verifyTarballEntries(archivePath: string): Promise<void> {
    const { stdout } = await execAsync(`tar -tzf "${archivePath}"`, {
      timeout: 30_000,
      maxBuffer: 10 * 1024 * 1024,
    });
    const entries = stdout.split(/\r?\n/).filter(Boolean);
    if (entries.length === 0) {
      throw new Error("Release tarball is empty");
    }
    for (const entry of entries) {
      if (
        entry.includes("\0") ||
        entry.startsWith("/") ||
        entry.startsWith("\\") ||
        /^[a-zA-Z]:/.test(entry)
      ) {
        throw new Error(`Unsafe absolute path in tarball: ${entry}`);
      }
      const segments = entry.split(/[\\/]/);
      if (segments.includes("..")) {
        throw new Error(`Path traversal entry in tarball: ${entry}`);
      }
    }

    const { stdout: verboseOut } = await execAsync(`tar -tvzf "${archivePath}"`, {
      timeout: 30_000,
      maxBuffer: 10 * 1024 * 1024,
    });
    for (const line of verboseOut.split(/\r?\n/).filter(Boolean)) {
      const typeChar = line[0];
      if (typeChar === "l" || typeChar === "h") {
        const arrowIdx = line.lastIndexOf(" -> ");
        if (arrowIdx !== -1) {
          const target = line.slice(arrowIdx + 4).trim();
          if (target.startsWith("/") || target.startsWith("\\") || target.split(/[\\/]/).includes("..")) {
            throw new Error(`Unsafe link target in tarball: ${line}`);
          }
        }
      }
    }
  }

  resolveReleaseTarballInfo(
    release: GitHubRelease | null,
    config: UpdaterConfig | null,
    tag: string
  ): { downloadUrl: string; expectedSha256: string | null } {
    const configuredSha = (
      release?.expectedSha256 ||
      config?.expectedSha256 ||
      process.env.UPDATER_EXPECTED_SHA256 ||
      ""
    )
      .trim()
      .replace(/^sha256:/i, "")
      .toLowerCase();
    if (configuredSha && !/^[a-f0-9]{64}$/.test(configuredSha)) {
      throw new Error("Invalid expected SHA-256 digest configuration");
    }

    const assets = Array.isArray(release?.assets) ? release.assets : [];
    const tarballAsset = assets.find(
      (a) =>
        typeof a?.name === "string" &&
        a.name.endsWith(".tar.gz") &&
        typeof a?.browser_download_url === "string"
    );

    let assetSha = "";
    if (
      tarballAsset &&
      typeof tarballAsset.digest === "string" &&
      /^sha256:[a-f0-9]{64}$/i.test(tarballAsset.digest.trim())
    ) {
      assetSha = tarballAsset.digest.trim().slice(7).toLowerCase();
    }

    const expectedSha256 = configuredSha || assetSha || null;
    const downloadUrl =
      tarballAsset?.browser_download_url ||
      `https://codeload.github.com/${this.repo}/tar.gz/refs/tags/${tag}`;
    return { downloadUrl, expectedSha256 };
  }

  async downloadReleaseTarball(
    tag: string,
    destDir: string,
    release: GitHubRelease | null = null,
    config: UpdaterConfig | null = null
  ): Promise<void> {
    const archive = path.join(this.serverDir, `temp_update_${Date.now()}.tar.gz`);
    const { downloadUrl, expectedSha256 } = this.resolveReleaseTarballInfo(release, config, tag);
    const requireDigest = Boolean(config?.requireDigest || process.env.UPDATER_REQUIRE_DIGEST === "true");
    if (requireDigest && !expectedSha256) {
      throw new Error("Release integrity verification failed: SHA-256 digest is required but none was provided");
    }

    try {
      await downloadFile(downloadUrl, archive);
      if (expectedSha256) {
        const actualSha256 = await this.computeFileSha256(archive);
        if (actualSha256 !== expectedSha256) {
          throw new Error(
            `Release tarball SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha256}`
          );
        }
      }
      await this.verifyTarballEntries(archive);
      await execAsync(`tar -xzf "${archive}" -C "${destDir}" --strip-components=1`, { timeout: 120_000 });
    } finally {
      await fs.rm(archive, { force: true }).catch(() => {});
    }
  }

  async resolveServerDir(rootDir: string): Promise<string> {
    const candidates = [path.join(rootDir, "server-toledo"), path.join(rootDir, "server"), rootDir];
    for (const candidate of candidates) {
      const isServer = await fs
        .access(path.join(candidate, "app.ts"))
        .then(() => true)
        .catch(() => false);
      if (isServer) return candidate;
    }
    throw new Error("Could not locate the server directory in the downloaded release");
  }

  async getConfig(): Promise<UpdaterConfig> {
    try {
      const row = await this.db.heliactyl.findUnique({ where: { key: DB_KEYS.config } });
      const config = row ? (JSON.parse(row.value) as Partial<UpdaterConfig>) : null;
      return config ? { ...DEFAULT_CONFIG, ...config } : DEFAULT_CONFIG;
    } catch {
      return DEFAULT_CONFIG;
    }
  }

  async setConfig(newConfig: Partial<UpdaterConfig>): Promise<UpdaterConfig> {
    const current = await this.getConfig();
    const merged: UpdaterConfig = { ...current, ...newConfig };
    await this.db.heliactyl.upsert({
      where: { key: DB_KEYS.config },
      update: { value: JSON.stringify(merged) },
      create: { key: DB_KEYS.config, value: JSON.stringify(merged) },
    });
    return merged;
  }

  setupRoutes(app: Express): void {
    app.get("/api/admin/updater/config", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
      if (!(await checkAdminStatus(req, res, this.db))) return res.status(403).json({ error: "Forbidden" });
      try {
        const config = await this.getConfig();
        const masked = config.webhookSecret ? "*".repeat(config.webhookSecret.length) : "";
        return res.json({ ...config, webhookSecret: masked });
      } catch (error: unknown) {
        return res.status(500).json({ error: getErrorMessage(error) });
      }
    });

    app.post("/api/admin/updater/config", validate(schemas.updaterConfig), async (req: Request, res: Response) => {
      if (!(await checkAdminStatus(req, res, this.db))) return res.status(403).json({ error: "Forbidden" });
      try {
        const { enabled, checkInterval, webhookSecret, maxBackups } = req.body as UpdaterConfigBody;
        const current = await this.getConfig();

        if (checkInterval !== undefined) {
          const interval = Number.parseInt(String(checkInterval), 10);
          if (Number.isNaN(interval) || interval < 5) {
            return res.status(400).json({ error: "Check interval must be at least 5 minutes" });
          }
        }

        if (maxBackups !== undefined) {
          const backups = Number.parseInt(String(maxBackups), 10);
          if (Number.isNaN(backups) || backups < 1) {
            return res.status(400).json({ error: "Max backups must be at least 1" });
          }
        }

        let newSecret: string | undefined;
        if (webhookSecret === "") {
          newSecret = "";
        } else if (webhookSecret && /^\*+$/.test(webhookSecret)) {
          newSecret = current.webhookSecret;
        } else {
          newSecret = webhookSecret;
        }

        const updated = await this.setConfig({
          enabled: enabled !== undefined ? enabled : current.enabled,
          checkInterval:
            checkInterval !== undefined ? Number.parseInt(String(checkInterval), 10) : current.checkInterval,
          webhookSecret: newSecret !== undefined ? newSecret : current.webhookSecret,
          maxBackups:
            maxBackups !== undefined ? Number.parseInt(String(maxBackups), 10) : current.maxBackups,
        });

        return res.json({ success: true, config: updated });
      } catch (error: unknown) {
        return res.status(500).json({ error: getErrorMessage(error) });
      }
    });

    app.get("/api/admin/updater/status", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
      if (!(await checkAdminStatus(req, res, this.db))) return res.status(403).json({ error: "Forbidden" });
      try {
        const release = await this.fetchLatestRelease();
        const latest = release?.tag_name?.replace(/^v/, "") || "unknown";
        const updateAvailable = isNewerVersion(latest, this.currentVersion);
        return res.json({
          currentVersion: this.currentVersion,
          latestVersion: latest,
          upToDate: !updateAvailable,
          updateAvailable,
          updating: this.updating,
          releaseUrl: release?.html_url || null,
          releaseNotes: release?.body || null,
        });
      } catch (err: unknown) {
        return res.json({
          currentVersion: this.currentVersion,
          latestVersion: "unknown",
          upToDate: false,
          updating: this.updating,
          error: getErrorMessage(err) || "Could not reach GitHub",
        });
      }
    });

    app.post("/api/admin/updater/trigger", validate(schemas.emptyPayload), async (req: Request, res: Response) => {
      if (!(await checkAdminStatus(req, res, this.db))) return res.status(403).json({ error: "Forbidden" });
      if (this.updating) return res.status(409).json({ error: "Update already in progress" });
      res.json({ status: "checking" });
      void this.checkForUpdates();
      return;
    });

    app.post("/api/webhooks/github", validate(schemas.emptyPayload), async (req: Request, res: Response) => {
      const config = await this.getConfig();
      if (!config.webhookSecret || typeof config.webhookSecret !== "string" || config.webhookSecret.trim() === "") {
        return res.status(403).json({ error: "Webhook secret not configured" });
      }

      const signatureHeader = req.headers["x-hub-signature-256"];
      if (!signatureHeader || typeof signatureHeader !== "string" || !signatureHeader.startsWith("sha256=")) {
        return res.status(401).json({ error: "Missing or invalid signature header" });
      }

      const rawReq = req as RequestWithRawBody;
      const rawBody =
        rawReq.rawBody ||
        (req.body
          ? typeof req.body === "string"
            ? Buffer.from(req.body)
            : Buffer.from(JSON.stringify(req.body))
          : Buffer.alloc(0));
      const expectedHash = crypto.createHmac("sha256", config.webhookSecret).update(rawBody).digest("hex");
      const receivedHash = signatureHeader.slice(7);

      const expectedBuffer = Buffer.from(expectedHash, "utf8");
      const receivedBuffer = Buffer.from(receivedHash, "utf8");

      if (expectedBuffer.length !== receivedBuffer.length || !crypto.timingSafeEqual(expectedBuffer, receivedBuffer)) {
        return res.status(403).json({ error: "Invalid webhook signature" });
      }

      const event = req.headers["x-github-event"];
      const bodyAction =
        typeof req.body === "object" && req.body !== null
          ? (req.body as { action?: unknown }).action
          : undefined;
      if (event === "release" && bodyAction === "published") {
        logger.info("GitHub webhook: new release published");
        res.json({ status: "updating" });
        void this.checkForUpdates();
        return;
      }
      if (event === "push") {
        logger.info("GitHub webhook: push event received");
        res.json({ status: "updating" });
        void this.checkForUpdates();
        return;
      }
      return res.json({ status: "ignored", event });
    });
  }

  async checkForUpdates(): Promise<void> {
    if (this.updating) return;

    const config = await this.getConfig();
    if (!config.enabled) return;

    try {
      const release = await this.fetchLatestRelease();
      if (!release?.tag_name) {
        logger.error("Could not fetch latest release info from GitHub");
        return;
      }

      const latestVersion = release.tag_name.replace(/^v/i, "");

      if (isNewerVersion(latestVersion, this.currentVersion)) {
        logger.info(`Update available: ${this.currentVersion} -> ${latestVersion}`);
        await this.performUpdate(release);
      } else {
        logger.info(`Up to date (v${this.currentVersion}, latest=${latestVersion})`);
      }
    } catch (error: unknown) {
      logger.error("Update check failed:", getErrorMessage(error) || error);
    }
  }

  fetchLatestRelease(): Promise<GitHubRelease> {
    return new Promise((resolve, reject) => {
      const headers = {
        "User-Agent": "Heliactyl-Updater",
        Accept: "application/vnd.github.v3+json",
      };

      const req = https.get(this.githubApiUrl, { headers, timeout: 15_000 }, (res) => {
        if (res.statusCode === 404) {
          resolve({
            tag_name: this.currentVersion,
            html_url: null,
            body: "No releases published yet.",
          });
          return;
        }
        if (res.statusCode !== 200) {
          reject(new Error(`GitHub API responded with status code ${res.statusCode}`));
          return;
        }
        let data = "";
        res.on("data", (chunk: Buffer | string) => {
          data += chunk;
        });
        res.on("end", () => {
          try {
            resolve(JSON.parse(data) as GitHubRelease);
          } catch (e) {
            reject(e);
          }
        });
      });

      req.on("timeout", () => {
        req.destroy();
        reject(new Error("GitHub API request timed out"));
      });
      req.on("error", reject);
    });
  }

  async performUpdate(release: GitHubRelease): Promise<void> {
    if (this.updating) return;
    this.updating = true;

    const config = await this.getConfig();

    // SECURITY: Sanitize tag to prevent git command injection
    let tag: string;
    try {
      tag = sanitizeGitTag(release?.tag_name);
    } catch (error: unknown) {
      logger.error("Invalid release tag:", getErrorMessage(error));
      this.updating = false;
      throw error;
    }

    // SECURITY: Enforce monotonic SemVer progression (reject equal/older versions or downgrades)
    const targetVersion = tag.replace(/^v/i, "");
    if (!isNewerVersion(targetVersion, this.currentVersion)) {
      const err = new Error(
        `Refusing non-monotonic update/downgrade from ${this.currentVersion} to ${targetVersion}`
      );
      logger.error(err.message);
      this.updating = false;
      throw err;
    }

    const tempDir = path.join(this.serverDir, "temp_update");
    const backupDir = path.join(this.serverDir, `backup_${Date.now()}`);

    try {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
      await fs.mkdir(tempDir, { recursive: true });

      logger.info(`Downloading ${tag}...`);
      const { expectedSha256 } = this.resolveReleaseTarballInfo(release, config, tag);
      const requireDigest = Boolean(config?.requireDigest || process.env.UPDATER_REQUIRE_DIGEST === "true");
      const requireSignedTag = Boolean(
        config?.requireSignedTag || process.env.UPDATER_REQUIRE_SIGNED_TAG === "true"
      );

      const cloneUrl = `https://github.com/${this.repo}.git`;
      if (!expectedSha256 && !requireDigest && (await this.hasCommand("git"))) {
        await execAsync(
          `git clone --depth 1 --recurse-submodules --shallow-submodules --branch ${tag} ${cloneUrl} "${tempDir}"`,
          { timeout: 180_000 }
        );
        if (requireSignedTag) {
          await execAsync(`git -C "${tempDir}" tag -v "${tag}"`, { timeout: 30_000 });
        }
        if (typeof release?.target_commitish === "string" && /^[a-f0-9]{40}$/i.test(release.target_commitish)) {
          const { stdout: headSha } = await execAsync(`git -C "${tempDir}" rev-parse HEAD`, {
            timeout: 10_000,
          });
          if (headSha.trim().toLowerCase() !== release.target_commitish.toLowerCase()) {
            throw new Error(
              `Cloned tag ${tag} HEAD (${headSha.trim()}) does not match release target_commitish (${release.target_commitish})`
            );
          }
        }
      } else {
        if (!expectedSha256 && !requireDigest) {
          logger.warn("git not found, falling back to release tarball download");
        }
        try {
          await this.downloadReleaseTarball(tag, tempDir, release, config);
        } catch (error: unknown) {
          throw new Error(`Release tarball download/verification failed: ${getErrorMessage(error)}`);
        }
      }

      logger.info("Backing up current files...");
      await fs.mkdir(backupDir, { recursive: true });
      await this.copyFiltered(this.serverDir, path.join(backupDir, "server"), SERVER_EXCLUDE);
      await this.copyFiltered(this.frontendDir, path.join(backupDir, "frontend"), FRONTEND_EXCLUDE);

      const clonedServerDir = await this.resolveServerDir(tempDir);

      logger.info("Applying server update...");
      await this.applyUpdate(clonedServerDir, this.serverDir, SERVER_EXCLUDE);

      logger.info("Applying frontend update...");
      await this.applyUpdate(path.join(tempDir, "frontend"), this.frontendDir, FRONTEND_EXCLUDE);

      await fs.rm(tempDir, { recursive: true, force: true });

      logger.info("Installing server dependencies & running Prisma migrations...");
      const serverInstallCmd =
        "if command -v pnpm >/dev/null 2>&1; then pnpm install --frozen-lockfile; else npm ci; fi";
      await execAsync(serverInstallCmd, { cwd: this.serverDir, timeout: 120_000 });
      const isMysql = (process.env.DB_PROVIDER || "").toLowerCase() === "mysql";
      const pushCommand = isMysql ? "npm run prisma:push:mysql" : "npm run prisma:push:sqlite";
      await execAsync(`npm run prisma:generate && (${pushCommand} || npm run prisma:push)`, {
        cwd: this.serverDir,
        timeout: 120_000,
      });

      logger.info("Installing frontend dependencies & building...");
      const frontendCmd =
        "if command -v pnpm >/dev/null 2>&1; then pnpm install --frozen-lockfile && pnpm build; else npm ci && npm run build; fi";
      await execAsync(frontendCmd, { cwd: this.frontendDir, timeout: 300_000 });

      await this.updateConfigVersion(tag.replace(/^v/, ""));
      await this.cleanOldBackups(config.maxBackups);

      logger.info(`Update to ${tag} complete! Restarting...`);
      this.restart();
    } catch (error) {
      logger.error("Update failed:", error);
      this.updating = false;

      const backupExists = await fs
        .access(backupDir)
        .then(() => true)
        .catch(() => false);
      if (backupExists) {
        try {
          logger.info("Rolling back...");
          const emptySet = new Set<string>();
          await this.applyUpdate(path.join(backupDir, "server"), this.serverDir, emptySet);
          await this.applyUpdate(path.join(backupDir, "frontend"), this.frontendDir, emptySet);
          logger.info("Rollback completed");
        } catch (rollbackErr) {
          logger.error("Rollback failed:", rollbackErr);
        }
      }

      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async copyFiltered(srcDir: string, destDir: string, excludeSet: Set<string>): Promise<void> {
    try {
      await fs.access(srcDir);
    } catch {
      return;
    }

    await fs.mkdir(destDir, { recursive: true });
    const entries = await fs.readdir(srcDir);

    for (const entry of entries) {
      if (shouldExclude(entry, excludeSet)) continue;

      const srcPath = path.join(srcDir, entry);
      const destPath = path.join(destDir, entry);
      const stat = await fs.stat(srcPath);

      if (stat.isDirectory()) {
        await fs.cp(srcPath, destPath, { recursive: true });
      } else {
        await fs.copyFile(srcPath, destPath);
      }
    }
  }

  async applyUpdate(
    srcDir: string,
    destDir: string,
    excludeSet: Set<string>,
    insideMergeDir = false
  ): Promise<void> {
    try {
      await fs.access(srcDir);
    } catch {
      return;
    }

    await fs.mkdir(destDir, { recursive: true });
    const entries = await fs.readdir(srcDir);

    for (const entry of entries) {
      if (shouldExclude(entry, excludeSet)) continue;
      if (isProtectedDbFile(entry)) continue;

      const srcPath = path.join(srcDir, entry);
      const destPath = path.join(destDir, entry);
      const stat = await fs.stat(srcPath);

      if (stat.isDirectory()) {
        if (MERGE_DIRS.has(entry) || insideMergeDir) {
          await this.applyUpdate(srcPath, destPath, excludeSet, true);
        } else {
          await fs.rm(destPath, { recursive: true, force: true });
          await fs.cp(srcPath, destPath, { recursive: true });
        }
      } else {
        await fs.copyFile(srcPath, destPath);
      }
    }
  }

  async updateConfigVersion(newVersion: string): Promise<void> {
    try {
      const configPath = path.join(this.serverDir, "config.toml");
      const content = await fs.readFile(configPath, "utf8");
      const updated = content.replace(/^version\s*=\s*"[^"]*"/m, `version = "${newVersion}"`);
      await fs.writeFile(configPath, updated, "utf8");
    } catch (error) {
      logger.error("Could not update config version:", error);
    }
  }

  async cleanOldBackups(maxBackups: number): Promise<void> {
    try {
      const entries = await fs.readdir(this.serverDir);
      const backups = entries
        .filter((e) => e.startsWith("backup_"))
        .sort()
        .reverse();

      for (const old of backups.slice(maxBackups)) {
        logger.info(`Removing old backup: ${old}`);
        await fs.rm(path.join(this.serverDir, old), { recursive: true, force: true });
      }
    } catch (error) {
      logger.error("Could not clean old backups:", error);
    }
  }

  restart(): void {
    logger.info("Killing process - PM2 will restart with updated code");
    if (globalThis.server) {
      globalThis.server.close(() => process.exit(0));
    } else {
      process.exit(0);
    }
  }
}

export async function load(app: Express, db: PrismaClient): Promise<void> {
  const updater = new UpdateManager(db);
  await updater.init(app);
}

export default { HeliactylModule, load };
