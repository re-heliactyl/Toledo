import { createWriteStream, promises as fs } from "fs";
import path from "path";
import https from "https";
import { exec, execFile } from "child_process";
import { promisify } from "util";
import crypto from "crypto";
import type { Express, Request, Response } from "express";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import { validate, schemas } from "../handlers/validate.ts";
import loadConfig from "../handlers/config.ts";
import createLogger from "../handlers/console.ts";
import {
  checkAdminStatus as sharedCheckAdminStatus,
  type AuthzDb,
} from "../handlers/authz.ts";
import { getErrorMessage } from "../handlers/errors.ts";

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);
const settings = loadConfig("./config.toml");
const logger = createLogger();

function checkAdminStatus(
  req: Request,
  res: Response,
  db: PrismaClient,
  requiredPerm = "admin.updater.manage",
): Promise<boolean> {
  return sharedCheckAdminStatus(req, res, db as unknown as AuthzDb, requiredPerm);
}

export const HeliactylModule = {
  name: "Updater",
  version: "2.0.1",
  api_level: 4,
  target_platform: "11.1.1",
  description:
    "Hybrid Git/Release auto-update system with pre-checks, real-time SSE streaming, backup rollback, and run history",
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
  history: "updater:history",
} as const;

const MAX_HISTORY_ENTRIES = 30;
const MAX_LOGS_PER_RUN = 200;

export type UpdaterMode = "notify_only" | "auto_apply";
export type UpdaterChannel = "auto" | "release" | "git";
export type DeploymentMode = "git" | "release";
export type ProcessRunner = "pm2" | "docker" | "native";
export type PipelineStepName =
  | "backup"
  | "fetch"
  | "dependencies"
  | "prisma"
  | "build"
  | "reload";
export type PipelineStepStatus = "pending" | "running" | "success" | "failed" | "skipped";

export const PIPELINE_STEPS: readonly PipelineStepName[] = [
  "backup",
  "fetch",
  "dependencies",
  "prisma",
  "build",
  "reload",
];

export interface UpdaterConfig {
  enabled: boolean;
  mode: UpdaterMode;
  channel: UpdaterChannel;
  branch: string;
  checkInterval: number;
  webhookSecret: string;
  maxBackups: number;
  expectedSha256?: string;
  requireDigest: boolean;
  requireSignedTag: boolean;
}

export const DEFAULT_CONFIG: UpdaterConfig = {
  enabled: true,
  mode: "notify_only",
  channel: "auto",
  branch: "main",
  checkInterval: 30,
  webhookSecret: "",
  maxBackups: 3,
  requireDigest: false,
  requireSignedTag: false,
};

export interface PendingCommit {
  sha: string;
  message: string;
  author: string;
  date: string;
}

export interface EnvironmentPreChecks {
  mode: DeploymentMode;
  gitClean: boolean | null;
  currentCommit: string | null;
  currentBranch: string | null;
  diskFreeBytes: number | null;
  pnpmAvailable: boolean;
  runner: ProcessRunner;
}

export interface CheckResult {
  currentVersion: string;
  latestVersion: string;
  currentCommit: string | null;
  latestCommit: string | null;
  upToDate: boolean;
  updateAvailable: boolean;
  mode: DeploymentMode;
  releaseUrl: string | null;
  releaseNotes: string | null;
  pendingCommits: PendingCommit[];
  checkedAt: string;
}

export interface BackupMetadata {
  id: string;
  version: string | null;
  commit: string | null;
  branch?: string | null;
  mode?: DeploymentMode;
  createdAt: string;
}

export interface BackupEntry {
  id: string;
  version: string | null;
  commit: string | null;
  createdAt: string;
  sizeBytes: number;
  hasServer: boolean;
  hasFrontend: boolean;
}

export interface UpdateStepRecord {
  name: PipelineStepName;
  status: PipelineStepStatus;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  error: string | null;
}

export interface UpdateLogEntry {
  timestamp: string;
  level: "info" | "warn" | "error";
  step: PipelineStepName | "system";
  message: string;
}

export interface UpdateRunRecord {
  id: string;
  type: "update" | "rollback";
  status: "running" | "success" | "failed";
  fromVersion: string;
  toVersion: string;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  steps: UpdateStepRecord[];
  logs: UpdateLogEntry[];
  error: string | null;
}

// Files/dirs to never overwrite during server updates
export const SERVER_EXCLUDE = new Set([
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

// Files/dirs to never overwrite during frontend updates
export const FRONTEND_EXCLUDE = new Set(["node_modules", "dist", ".git"]);

// Directories that must be merged recursively instead of wiped so database files inside are preserved
const MERGE_DIRS = new Set(["prisma"]);

export function isProtectedDbFile(filename: string): boolean {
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

export function validateDownloadUrl(rawUrl: string): string {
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

export interface ParsedSemVer {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

/**
 * Parse a SemVer 2.0.0 string (with optional leading 'v').
 * Returns null if the string is not a valid SemVer version.
 */
export function parseSemVer(version: string): ParsedSemVer | null {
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
export function compareSemVer(a: string, b: string): number | null {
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
export function isNewerVersion(candidate: string, current: string): boolean {
  return compareSemVer(candidate, current) === 1;
}

function shouldExclude(filename: string, excludeSet: Set<string>): boolean {
  if (excludeSet.has(filename)) return true;
  if (filename.startsWith("temp_update") || filename.startsWith("backup_")) return true;
  return false;
}

/**
 * Sanitize git tag/release name to prevent command injection.
 * Only allows alphanumeric characters, dots, hyphens, underscores, and 'v' prefix.
 */
export function sanitizeGitTag(tag: unknown): string {
  if (!tag || typeof tag !== "string") {
    throw new Error("Tag must be a non-empty string");
  }
  const trimmed = tag.trim();
  if (
    !trimmed ||
    trimmed.length > 128 ||
    !/^[a-zA-Z0-9._\-v]+$/.test(trimmed) ||
    trimmed.startsWith("-") ||
    trimmed.includes("..")
  ) {
    throw new Error(
      `Invalid tag name: "${tag}". Only alphanumeric, dots, hyphens, underscores, and 'v' prefix allowed`,
    );
  }
  return trimmed;
}

/**
 * Sanitize git branch name to prevent command/option injection.
 * Only allows alphanumeric characters, dots, hyphens, underscores, and slashes.
 */
export function sanitizeGitBranch(branch: unknown): string {
  if (!branch || typeof branch !== "string") {
    throw new Error("Branch must be a non-empty string");
  }
  const trimmed = branch.trim();
  if (
    !trimmed ||
    trimmed.length > 128 ||
    !/^[a-zA-Z0-9._\-/]+$/.test(trimmed) ||
    trimmed.startsWith("-") ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.includes("..") ||
    trimmed.includes("//") ||
    trimmed.endsWith(".lock")
  ) {
    throw new Error(
      `Invalid branch name: "${branch}". Only alphanumeric, dots, hyphens, underscores, and slashes allowed`,
    );
  }
  return trimmed;
}

const BACKUP_ID_REGEX = /^backup_\d{10,16}(?:_[a-zA-Z0-9._-]{1,32})?$/;

/**
 * Strictly validate a backup directory ID to prevent path traversal.
 */
export function isValidBackupId(id: unknown): id is string {
  if (typeof id !== "string") return false;
  if (id.includes("\0") || id.includes("/") || id.includes("\\") || id.includes("..")) {
    return false;
  }
  return BACKUP_ID_REGEX.test(id);
}

/**
 * Download a URL to a local file, following redirects across trusted hosts only.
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
      },
    );
    req.on("timeout", () => req.destroy(new Error("Download timed out")));
    req.on("error", reject);
  });
}

async function computeDirectorySize(dirPath: string): Promise<number> {
  let total = 0;
  let entries: string[];
  try {
    entries = await fs.readdir(dirPath);
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dirPath, entry);
    try {
      const stat = await fs.lstat(full);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        total += await computeDirectorySize(full);
      } else {
        total += stat.size;
      }
    } catch {
      // Skip unreadable entries
    }
  }
  return total;
}

function createInitialSteps(): UpdateStepRecord[] {
  return PIPELINE_STEPS.map((name) => ({
    name,
    status: "pending",
    startedAt: null,
    finishedAt: null,
    durationMs: null,
    error: null,
  }));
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
  mode?: UpdaterMode;
  channel?: UpdaterChannel;
  branch?: string;
  checkInterval?: string | number;
  webhookSecret?: string;
  maxBackups?: string | number;
  requireDigest?: boolean;
  requireSignedTag?: boolean;
}

interface RequestWithRawBody extends Request {
  rawBody?: Buffer;
}

export interface UpdateManagerOptions {
  serverDir?: string;
  frontendDir?: string;
  rootDir?: string;
  repo?: string;
  disableTimers?: boolean;
}

export class UpdateManager {
  private readonly db: PrismaClient;
  private readonly repo: string;
  private readonly githubApiUrl: string;
  private readonly serverDir: string;
  private readonly frontendDir: string;
  private readonly rootDir: string;
  private readonly disableTimers: boolean;
  private updating: boolean;
  private currentVersion: string;
  private lastCheck: CheckResult | null;
  private activeRun: UpdateRunRecord | null;
  private readonly sseClients: Set<Response>;
  private initialTimer: ReturnType<typeof setTimeout> | null;
  private intervalTimer: ReturnType<typeof setInterval> | null;

  constructor(db: PrismaClient, options: UpdateManagerOptions = {}) {
    this.db = db;
    this.repo = options.repo || "re-heliactyl/toledo";
    this.githubApiUrl = `https://api.github.com/repos/${this.repo}/releases/latest`;
    this.serverDir = options.serverDir || path.join(import.meta.dirname, "..");
    this.rootDir = options.rootDir || path.resolve(this.serverDir, "..");
    this.frontendDir = options.frontendDir || path.join(this.rootDir, "frontend");
    this.disableTimers = Boolean(options.disableTimers);
    this.updating = false;
    this.currentVersion = settings.version || "0.0.0";
    this.lastCheck = null;
    this.activeRun = null;
    this.sseClients = new Set();
    this.initialTimer = null;
    this.intervalTimer = null;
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
    logger.info(
      `Auto-updater initialized (v${this.currentVersion}, enabled: ${config.enabled}, mode: ${config.mode}, channel: ${config.channel})`,
    );

    if (!(await this.hasCommand("git"))) {
      logger.warn(
        "git not found: in-app updates will fall back to the release tarball. Install git to enable git-based updates.",
      );
    }

    if (!this.disableTimers) {
      this.rescheduleTimers(config);
    }

    this.setupRoutes(app);
  }

  private clearTimers(): void {
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
  }

  private rescheduleTimers(config: UpdaterConfig): void {
    this.clearTimers();
    if (!config.enabled) return;

    this.initialTimer = setTimeout(() => {
      void this.checkForUpdates();
    }, 10_000);
    if (typeof this.initialTimer.unref === "function") this.initialTimer.unref();

    this.intervalTimer = setInterval(
      () => {
        void this.checkForUpdates();
      },
      config.checkInterval * 60 * 1000,
    );
    if (typeof this.intervalTimer.unref === "function") this.intervalTimer.unref();
  }

  async hasCommand(command: string): Promise<boolean> {
    try {
      await execAsync(`${command} --version`, { timeout: 10_000 });
      return true;
    } catch {
      return false;
    }
  }

  async detectGitRoot(): Promise<string | null> {
    for (const candidate of [this.rootDir, this.serverDir]) {
      const hasGit = await fs
        .access(path.join(candidate, ".git"))
        .then(() => true)
        .catch(() => false);
      if (hasGit) return candidate;
    }
    return null;
  }

  async detectDeploymentMode(channel: UpdaterChannel = "auto"): Promise<DeploymentMode> {
    if (channel === "release") return "release";
    if (channel === "git") return "git";
    const gitRoot = await this.detectGitRoot();
    if (gitRoot && (await this.hasCommand("git"))) {
      return "git";
    }
    return "release";
  }

  async detectRunner(): Promise<ProcessRunner> {
    if (process.env.pm_id !== undefined || process.env.PM2_HOME !== undefined) {
      return "pm2";
    }
    const isDocker =
      process.env.DOCKER === "true" ||
      (await fs
        .access("/.dockerenv")
        .then(() => true)
        .catch(() => false));
    if (isDocker) {
      return "docker";
    }
    return "native";
  }

  async getDiskFreeBytes(): Promise<number | null> {
    try {
      const stats = await fs.statfs(this.serverDir);
      const free = Number(stats.bavail) * Number(stats.bsize);
      return Number.isFinite(free) ? free : null;
    } catch {
      return null;
    }
  }

  async getGitInfo(): Promise<{
    gitRoot: string | null;
    gitClean: boolean | null;
    currentCommit: string | null;
    currentBranch: string | null;
  }> {
    const gitRoot = await this.detectGitRoot();
    if (!gitRoot) {
      return { gitRoot: null, gitClean: null, currentCommit: null, currentBranch: null };
    }
    try {
      const [commitRes, branchRes, statusRes] = await Promise.all([
        execFileAsync("git", ["-C", gitRoot, "rev-parse", "--short", "HEAD"], { timeout: 10_000 }),
        execFileAsync("git", ["-C", gitRoot, "rev-parse", "--abbrev-ref", "HEAD"], {
          timeout: 10_000,
        }),
        execFileAsync("git", ["-C", gitRoot, "status", "--porcelain"], { timeout: 10_000 }),
      ]);
      return {
        gitRoot,
        gitClean: statusRes.stdout.trim().length === 0,
        currentCommit: commitRes.stdout.trim() || null,
        currentBranch: branchRes.stdout.trim() || null,
      };
    } catch {
      return { gitRoot, gitClean: null, currentCommit: null, currentBranch: null };
    }
  }

  async getEnvironmentPreChecks(config?: UpdaterConfig): Promise<EnvironmentPreChecks> {
    const cfg = config || (await this.getConfig());
    const [mode, gitInfo, diskFreeBytes, pnpmAvailable, runner] = await Promise.all([
      this.detectDeploymentMode(cfg.channel),
      this.getGitInfo(),
      this.getDiskFreeBytes(),
      this.hasCommand("pnpm"),
      this.detectRunner(),
    ]);

    return {
      mode,
      gitClean: gitInfo.gitClean,
      currentCommit: gitInfo.currentCommit,
      currentBranch: gitInfo.currentBranch,
      diskFreeBytes,
      pnpmAvailable,
      runner,
    };
  }

  // --- SSE Broadcasting ---

  private sendSseEvent(res: Response, event: string, data: unknown): void {
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      this.sseClients.delete(res);
    }
  }

  private broadcastSse(event: string, data: unknown): void {
    for (const client of this.sseClients) {
      this.sendSseEvent(client, event, data);
    }
  }

  private appendLog(
    run: UpdateRunRecord,
    step: PipelineStepName | "system",
    level: "info" | "warn" | "error",
    message: string,
  ): void {
    const entry: UpdateLogEntry = {
      timestamp: new Date().toISOString(),
      level,
      step,
      message,
    };
    run.logs.push(entry);
    if (run.logs.length > MAX_LOGS_PER_RUN) {
      run.logs.splice(0, run.logs.length - MAX_LOGS_PER_RUN);
    }
    if (level === "error") {
      logger.error(`[Updater:${step}] ${message}`);
    } else if (level === "warn") {
      logger.warn(`[Updater:${step}] ${message}`);
    } else {
      logger.info(`[Updater:${step}] ${message}`);
    }
    this.broadcastSse("log", {
      runId: run.id,
      step,
      level,
      message,
      timestamp: entry.timestamp,
    });
  }

  private updateStep(
    run: UpdateRunRecord,
    stepName: PipelineStepName,
    patch: Partial<UpdateStepRecord>,
  ): UpdateStepRecord {
    const step = run.steps.find((s) => s.name === stepName);
    if (!step) {
      throw new Error(`Unknown pipeline step: ${stepName}`);
    }
    Object.assign(step, patch);
    this.broadcastSse("step", {
      runId: run.id,
      step: step.name,
      status: step.status,
      startedAt: step.startedAt,
      finishedAt: step.finishedAt,
      durationMs: step.durationMs,
      error: step.error,
    });
    return step;
  }

  private async runPipelineStep<T>(
    run: UpdateRunRecord,
    stepName: PipelineStepName,
    fn: () => Promise<T>,
  ): Promise<T> {
    const startedMs = Date.now();
    this.updateStep(run, stepName, {
      status: "running",
      startedAt: new Date(startedMs).toISOString(),
      finishedAt: null,
      durationMs: null,
      error: null,
    });

    try {
      const result = await fn();
      const finishedMs = Date.now();
      this.updateStep(run, stepName, {
        status: "success",
        finishedAt: new Date(finishedMs).toISOString(),
        durationMs: finishedMs - startedMs,
        error: null,
      });
      return result;
    } catch (error: unknown) {
      const finishedMs = Date.now();
      const message = getErrorMessage(error) || "Step failed";
      this.updateStep(run, stepName, {
        status: "failed",
        finishedAt: new Date(finishedMs).toISOString(),
        durationMs: finishedMs - startedMs,
        error: message,
      });
      this.appendLog(run, stepName, "error", message);
      throw error;
    }
  }

  // --- Integrity & Download ---

  async computeFileSha256(filePath: string): Promise<string> {
    const data = await fs.readFile(filePath);
    return crypto.createHash("sha256").update(data).digest("hex").toLowerCase();
  }

  /**
   * Throws unless tagRef is an annotated tag with a valid signature that names tagName and
   * points directly at commit. The name check stops an older signed tag object from being
   * republished under a newer tag name.
   */
  private async verifySignedTag(
    repoDir: string,
    tagRef: string,
    tagName: string,
    commit: string,
  ): Promise<void> {
    await execFileAsync("git", ["-C", repoDir, "verify-tag", tagRef], { timeout: 30_000 });
    const { stdout } = await execFileAsync("git", ["-C", repoDir, "cat-file", "tag", tagRef], {
      timeout: 10_000,
    });
    const header = stdout.split("\n\n", 1)[0].split("\n");
    if (
      !header.includes(`object ${commit}`) ||
      !header.includes("type commit") ||
      !header.includes(`tag ${tagName}`)
    ) {
      throw new Error(`Signed tag ${tagName} does not match commit ${commit}`);
    }
  }

  /**
   * Find a tag on origin that points at commit and has a valid signature. Tags are fetched by
   * name because fetching a branch does not bring its tags along.
   */
  private async verifyCommitHasSignedTag(gitRoot: string, commit: string): Promise<string> {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", gitRoot, "ls-remote", "--tags", "origin"],
      { timeout: 60_000, maxBuffer: 10 * 1024 * 1024 },
    );
    let lastError = "no annotated tag points at this commit";
    for (const line of stdout.split(/\r?\n/)) {
      const match = /^([a-f0-9]+)\trefs\/tags\/(.+)\^\{\}$/.exec(line);
      if (!match || match[1] !== commit) continue;
      try {
        const tag = sanitizeGitTag(match[2]);
        await execFileAsync(
          "git",
          ["-C", gitRoot, "fetch", "--no-tags", "origin", `refs/tags/${tag}`],
          { timeout: 60_000 },
        );
        await this.verifySignedTag(gitRoot, "FETCH_HEAD", tag, commit);
        return tag;
      } catch (error: unknown) {
        lastError = getErrorMessage(error);
      }
    }
    throw new Error(`Signed tag required: refusing commit ${commit}: ${lastError}`);
  }

  async verifyTarballEntries(archivePath: string): Promise<void> {
    const { stdout } = await execFileAsync("tar", ["-tzf", archivePath], {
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

    const { stdout: verboseOut } = await execFileAsync("tar", ["-tvzf", archivePath], {
      timeout: 30_000,
      maxBuffer: 10 * 1024 * 1024,
    });
    for (const line of verboseOut.split(/\r?\n/).filter(Boolean)) {
      const typeChar = line[0];
      if (typeChar === "l" || typeChar === "h") {
        const arrowIdx = line.lastIndexOf(" -> ");
        if (arrowIdx !== -1) {
          const target = line.slice(arrowIdx + 4).trim();
          if (
            target.startsWith("/") ||
            target.startsWith("\\") ||
            target.split(/[\\/]/).includes("..")
          ) {
            throw new Error(`Unsafe link target in tarball: ${line}`);
          }
        }
      }
    }
  }

  resolveReleaseTarballInfo(
    release: GitHubRelease | null,
    config: UpdaterConfig | null,
    tag: string,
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
        !a.name.startsWith("frontend-dist") &&
        typeof a?.browser_download_url === "string",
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
    config: UpdaterConfig | null = null,
  ): Promise<void> {
    const archive = path.join(this.serverDir, `temp_update_${Date.now()}.tar.gz`);
    const { downloadUrl, expectedSha256 } = this.resolveReleaseTarballInfo(release, config, tag);
    const requireDigest = Boolean(
      config?.requireDigest || process.env.UPDATER_REQUIRE_DIGEST === "true",
    );
    if (requireDigest && !expectedSha256) {
      throw new Error(
        "Release integrity verification failed: SHA-256 digest is required but none was provided",
      );
    }

    try {
      await downloadFile(downloadUrl, archive);
      if (expectedSha256) {
        const actualSha256 = await this.computeFileSha256(archive);
        if (actualSha256 !== expectedSha256) {
          throw new Error(
            `Release tarball SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha256}`,
          );
        }
      }
      await this.verifyTarballEntries(archive);
      await execFileAsync("tar", ["-xzf", archive, "-C", destDir, "--strip-components=1"], {
        timeout: 120_000,
      });
    } finally {
      await fs.rm(archive, { force: true }).catch(() => {});
    }
  }

  resolveFrontendDistAsset(
    release: GitHubRelease | null,
  ): { downloadUrl: string; expectedSha256: string | null } | null {
    const assets = Array.isArray(release?.assets) ? release.assets : [];
    const distAsset = assets.find(
      (a) =>
        typeof a?.name === "string" &&
        a.name === "frontend-dist.tar.gz" &&
        typeof a?.browser_download_url === "string",
    );
    if (!distAsset?.browser_download_url) return null;

    let expectedSha256: string | null = null;
    if (
      typeof distAsset.digest === "string" &&
      /^sha256:[a-f0-9]{64}$/i.test(distAsset.digest.trim())
    ) {
      expectedSha256 = distAsset.digest.trim().slice(7).toLowerCase();
    }
    return { downloadUrl: distAsset.browser_download_url, expectedSha256 };
  }

  async applyPrebuiltFrontendDist(
    release: GitHubRelease | null,
    config: UpdaterConfig | null,
    run: UpdateRunRecord,
  ): Promise<boolean> {
    const asset = this.resolveFrontendDistAsset(release);
    if (!asset) return false;

    const requireDigest = Boolean(
      config?.requireDigest || process.env.UPDATER_REQUIRE_DIGEST === "true",
    );
    if (requireDigest && !asset.expectedSha256) {
      throw new Error(
        "Frontend dist integrity verification failed: SHA-256 digest is required but none was provided",
      );
    }

    const archive = path.join(this.serverDir, `temp_frontend_dist_${Date.now()}.tar.gz`);
    const stageDir = path.join(this.serverDir, `temp_frontend_stage_${Date.now()}`);
    const distDir = path.join(this.frontendDir, "dist");

    this.appendLog(run, "fetch", "info", "Downloading prebuilt frontend-dist.tar.gz asset...");
    try {
      await fs.mkdir(stageDir, { recursive: true });
      await downloadFile(asset.downloadUrl, archive);
      if (asset.expectedSha256) {
        const actualSha256 = await this.computeFileSha256(archive);
        if (actualSha256 !== asset.expectedSha256) {
          throw new Error(
            `Frontend dist SHA-256 mismatch: expected ${asset.expectedSha256}, got ${actualSha256}`,
          );
        }
      }
      await this.verifyTarballEntries(archive);
      await execFileAsync("tar", ["-xzf", archive, "-C", stageDir], { timeout: 120_000 });

      const hasIndex = await fs
        .access(path.join(stageDir, "index.html"))
        .then(() => true)
        .catch(() => false);
      if (!hasIndex) {
        throw new Error("Invalid frontend-dist.tar.gz archive: missing index.html at archive root");
      }

      await fs.mkdir(this.frontendDir, { recursive: true });
      await fs.rm(distDir, { recursive: true, force: true });
      await fs.cp(stageDir, distDir, { recursive: true });
      this.appendLog(run, "fetch", "info", "Applied prebuilt frontend dist assets");
      return true;
    } finally {
      await fs.rm(archive, { force: true }).catch(() => {});
      await fs.rm(stageDir, { recursive: true, force: true }).catch(() => {});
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

  // --- Config & History Persistence ---

  async getConfig(): Promise<UpdaterConfig> {
    try {
      const row = await this.db.heliactyl.findUnique({ where: { key: DB_KEYS.config } });
      const config = row ? (JSON.parse(row.value) as Partial<UpdaterConfig>) : null;
      return config ? { ...DEFAULT_CONFIG, ...config } : { ...DEFAULT_CONFIG };
    } catch {
      return { ...DEFAULT_CONFIG };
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
    if (!this.disableTimers) {
      this.rescheduleTimers(merged);
    }
    return merged;
  }

  private maskConfig(config: UpdaterConfig): UpdaterConfig {
    return {
      ...config,
      webhookSecret: config.webhookSecret ? "*".repeat(config.webhookSecret.length) : "",
    };
  }

  async getHistory(): Promise<UpdateRunRecord[]> {
    try {
      const row = await this.db.heliactyl.findUnique({ where: { key: DB_KEYS.history } });
      if (!row) return [];
      const parsed = JSON.parse(row.value) as unknown;
      if (!Array.isArray(parsed)) return [];
      return (parsed as UpdateRunRecord[]).slice(0, MAX_HISTORY_ENTRIES);
    } catch {
      return [];
    }
  }

  async saveRunToHistory(run: UpdateRunRecord): Promise<UpdateRunRecord[]> {
    const existing = await this.getHistory();
    const sanitizedRun: UpdateRunRecord = {
      ...run,
      logs: run.logs.slice(-MAX_LOGS_PER_RUN),
    };
    const filtered = existing.filter((item) => item.id !== run.id);
    const updated = [sanitizedRun, ...filtered].slice(0, MAX_HISTORY_ENTRIES);
    await this.db.heliactyl.upsert({
      where: { key: DB_KEYS.history },
      update: { value: JSON.stringify(updated) },
      create: { key: DB_KEYS.history, value: JSON.stringify(updated) },
    });
    return updated;
  }

  // --- Backups Management ---

  private resolveSafeBackupPath(id: string): string {
    if (!isValidBackupId(id)) {
      throw new Error(`Invalid backup ID: "${id}"`);
    }
    const base = path.resolve(this.serverDir);
    const resolved = path.resolve(base, id);
    if (!resolved.startsWith(base + path.sep)) {
      throw new Error("Backup path escapes server directory");
    }
    return resolved;
  }

  async listBackups(): Promise<BackupEntry[]> {
    let entries: string[];
    try {
      entries = await fs.readdir(this.serverDir);
    } catch {
      return [];
    }

    const backupDirs = entries.filter((entry) => isValidBackupId(entry)).sort().reverse();
    const results: BackupEntry[] = [];

    for (const id of backupDirs) {
      const fullPath = path.join(this.serverDir, id);
      try {
        const stat = await fs.stat(fullPath);
        if (!stat.isDirectory()) continue;

        let meta: Partial<BackupMetadata> = {};
        try {
          const rawMeta = await fs.readFile(path.join(fullPath, "backup.meta.json"), "utf8");
          meta = JSON.parse(rawMeta) as Partial<BackupMetadata>;
        } catch {
          // Legacy backups may not have backup.meta.json
        }

        const tsMatch = /^backup_(\d{10,16})/.exec(id);
        const fallbackCreatedAt = tsMatch
          ? new Date(Number(tsMatch[1])).toISOString()
          : stat.mtime.toISOString();

        const [hasServer, hasFrontend, sizeBytes] = await Promise.all([
          fs
            .access(path.join(fullPath, "server"))
            .then(() => true)
            .catch(() => false),
          fs
            .access(path.join(fullPath, "frontend"))
            .then(() => true)
            .catch(() => false),
          computeDirectorySize(fullPath),
        ]);

        results.push({
          id,
          version: typeof meta.version === "string" ? meta.version : null,
          commit: typeof meta.commit === "string" ? meta.commit : null,
          createdAt: typeof meta.createdAt === "string" ? meta.createdAt : fallbackCreatedAt,
          sizeBytes,
          hasServer,
          hasFrontend,
        });
      } catch {
        // Skip inaccessible backup directory
      }
    }

    return results;
  }

  async deleteBackup(id: string): Promise<void> {
    const backupPath = this.resolveSafeBackupPath(id);
    const exists = await fs
      .stat(backupPath)
      .then((s) => s.isDirectory())
      .catch(() => false);
    if (!exists) {
      throw new Error("Backup not found");
    }
    await fs.rm(backupPath, { recursive: true, force: true });
  }

  // --- Routes ---

  setupRoutes(app: Express): void {
    app.get(
      "/api/admin/updater/config",
      validate(schemas.emptyPayload, "query"),
      async (req: Request, res: Response) => {
        if (!(await checkAdminStatus(req, res, this.db))) {
          return res.status(403).json({ error: "Forbidden" });
        }
        try {
          const config = await this.getConfig();
          return res.json(this.maskConfig(config));
        } catch (error: unknown) {
          return res.status(500).json({ error: getErrorMessage(error) });
        }
      },
    );

    app.post(
      "/api/admin/updater/config",
      validate(schemas.updaterConfig),
      async (req: Request, res: Response) => {
        if (!(await checkAdminStatus(req, res, this.db))) {
          return res.status(403).json({ error: "Forbidden" });
        }
        try {
          const {
            enabled,
            mode,
            channel,
            branch,
            checkInterval,
            webhookSecret,
            maxBackups,
            requireDigest,
            requireSignedTag,
          } = req.body as UpdaterConfigBody;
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

          let sanitizedBranch = current.branch;
          if (branch !== undefined) {
            try {
              sanitizedBranch = sanitizeGitBranch(branch);
            } catch (err: unknown) {
              return res.status(400).json({ error: getErrorMessage(err) });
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
            mode: mode !== undefined ? mode : current.mode,
            channel: channel !== undefined ? channel : current.channel,
            branch: sanitizedBranch,
            checkInterval:
              checkInterval !== undefined
                ? Number.parseInt(String(checkInterval), 10)
                : current.checkInterval,
            webhookSecret: newSecret !== undefined ? newSecret : current.webhookSecret,
            maxBackups:
              maxBackups !== undefined
                ? Number.parseInt(String(maxBackups), 10)
                : current.maxBackups,
            requireDigest:
              requireDigest !== undefined ? Boolean(requireDigest) : current.requireDigest,
            requireSignedTag:
              requireSignedTag !== undefined
                ? Boolean(requireSignedTag)
                : current.requireSignedTag,
          });

          return res.json({ success: true, config: this.maskConfig(updated) });
        } catch (error: unknown) {
          return res.status(500).json({ error: getErrorMessage(error) });
        }
      },
    );

    app.post(
      "/api/admin/updater/webhook/regenerate",
      validate(schemas.emptyPayload),
      async (req: Request, res: Response) => {
        if (!(await checkAdminStatus(req, res, this.db))) {
          return res.status(403).json({ error: "Forbidden" });
        }
        try {
          const webhookSecret = crypto.randomBytes(32).toString("hex");
          await this.setConfig({ webhookSecret });
          return res.json({ webhookSecret });
        } catch (error: unknown) {
          return res.status(500).json({ error: getErrorMessage(error) });
        }
      },
    );

    app.get(
      "/api/admin/updater/status",
      validate(schemas.emptyPayload, "query"),
      async (req: Request, res: Response) => {
        if (!(await checkAdminStatus(req, res, this.db))) {
          return res.status(403).json({ error: "Forbidden" });
        }
        try {
          const config = await this.getConfig();
          const preChecks = await this.getEnvironmentPreChecks(config);
          let check = this.lastCheck;
          let checkError: string | undefined;

          if (!check) {
            try {
              check = await this.checkUpdates();
            } catch (err: unknown) {
              checkError = getErrorMessage(err) || "Could not check for updates";
            }
          }

          return res.json({
            currentVersion: this.currentVersion,
            latestVersion: check?.latestVersion ?? "unknown",
            latestCommit: check?.latestCommit ?? null,
            upToDate: check ? check.upToDate : false,
            updateAvailable: check ? check.updateAvailable : false,
            updating: this.updating,
            releaseUrl: check?.releaseUrl ?? null,
            releaseNotes: check?.releaseNotes ?? null,
            pendingCommits: check?.pendingCommits ?? [],
            lastCheckedAt: check?.checkedAt ?? null,
            activeRun: this.activeRun,
            channel: config.channel,
            branch: config.branch,
            ...preChecks,
            ...(checkError ? { error: checkError } : {}),
          });
        } catch (err: unknown) {
          return res.status(500).json({ error: getErrorMessage(err) });
        }
      },
    );

    app.post(
      "/api/admin/updater/check",
      validate(schemas.emptyPayload),
      async (req: Request, res: Response) => {
        if (!(await checkAdminStatus(req, res, this.db))) {
          return res.status(403).json({ error: "Forbidden" });
        }
        try {
          const result = await this.checkUpdates();
          return res.json(result);
        } catch (error: unknown) {
          return res.status(500).json({ error: getErrorMessage(error) });
        }
      },
    );

    const handleApply = async (req: Request, res: Response) => {
      if (!(await checkAdminStatus(req, res, this.db))) {
        return res.status(403).json({ error: "Forbidden" });
      }
      if (this.updating) {
        return res.status(409).json({ error: "Update already in progress" });
      }
      const runId = this.startApplyInBackground();
      return res.json({ status: "started", runId });
    };

    app.post("/api/admin/updater/apply", validate(schemas.emptyPayload), handleApply);
    app.post("/api/admin/updater/trigger", validate(schemas.emptyPayload), handleApply);

    app.get(
      "/api/admin/updater/stream",
      validate(schemas.emptyPayload, "query"),
      async (req: Request, res: Response) => {
        if (!(await checkAdminStatus(req, res, this.db))) {
          return res.status(403).json({ error: "Forbidden" });
        }

        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("Connection", "keep-alive");
        res.setHeader("X-Accel-Buffering", "no");
        if (typeof res.flushHeaders === "function") {
          res.flushHeaders();
        }

        this.sseClients.add(res);
        this.sendSseEvent(res, "status", {
          updating: this.updating,
          activeRun: this.activeRun,
          lastCheck: this.lastCheck,
        });

        const heartbeat = setInterval(() => {
          try {
            res.write(": ping\n\n");
          } catch {
            clearInterval(heartbeat);
            this.sseClients.delete(res);
          }
        }, 25_000);
        if (typeof heartbeat.unref === "function") heartbeat.unref();

        req.on("close", () => {
          clearInterval(heartbeat);
          this.sseClients.delete(res);
        });
        return;
      },
    );

    app.get(
      "/api/admin/updater/backups",
      validate(schemas.emptyPayload, "query"),
      async (req: Request, res: Response) => {
        if (!(await checkAdminStatus(req, res, this.db))) {
          return res.status(403).json({ error: "Forbidden" });
        }
        try {
          const backups = await this.listBackups();
          return res.json({ backups });
        } catch (error: unknown) {
          return res.status(500).json({ error: getErrorMessage(error) });
        }
      },
    );

    app.post(
      "/api/admin/updater/backups/:id/rollback",
      validate(schemas.updaterBackupIdParam, "params"),
      async (req: Request, res: Response) => {
        if (!(await checkAdminStatus(req, res, this.db))) {
          return res.status(403).json({ error: "Forbidden" });
        }
        const id = String(req.params.id ?? "");
        if (!isValidBackupId(id)) {
          return res.status(400).json({ error: "Invalid backup ID" });
        }
        if (this.updating) {
          return res.status(409).json({ error: "Update or rollback already in progress" });
        }

        let backupPath: string;
        try {
          backupPath = this.resolveSafeBackupPath(id);
        } catch (error: unknown) {
          return res.status(400).json({ error: getErrorMessage(error) });
        }

        const exists = await fs
          .stat(backupPath)
          .then((s) => s.isDirectory())
          .catch(() => false);
        if (!exists) {
          return res.status(404).json({ error: "Backup not found" });
        }

        const runId = this.startRollbackInBackground(id);
        return res.json({ status: "started", runId, backupId: id });
      },
    );

    app.delete(
      "/api/admin/updater/backups/:id",
      validate(schemas.updaterBackupIdParam, "params"),
      async (req: Request, res: Response) => {
        if (!(await checkAdminStatus(req, res, this.db))) {
          return res.status(403).json({ error: "Forbidden" });
        }
        const id = String(req.params.id ?? "");
        if (!isValidBackupId(id)) {
          return res.status(400).json({ error: "Invalid backup ID" });
        }
        try {
          await this.deleteBackup(id);
          return res.json({ success: true, deleted: id });
        } catch (error: unknown) {
          const msg = getErrorMessage(error);
          if (msg === "Backup not found") {
            return res.status(404).json({ error: msg });
          }
          return res.status(400).json({ error: msg });
        }
      },
    );

    app.get(
      "/api/admin/updater/history",
      validate(schemas.emptyPayload, "query"),
      async (req: Request, res: Response) => {
        if (!(await checkAdminStatus(req, res, this.db))) {
          return res.status(403).json({ error: "Forbidden" });
        }
        try {
          const history = await this.getHistory();
          return res.json({ history });
        } catch (error: unknown) {
          return res.status(500).json({ error: getErrorMessage(error) });
        }
      },
    );

    app.post(
      "/api/webhooks/github",
      validate(schemas.emptyPayload),
      async (req: Request, res: Response) => {
        const config = await this.getConfig();
        if (
          !config.webhookSecret ||
          typeof config.webhookSecret !== "string" ||
          config.webhookSecret.trim() === ""
        ) {
          return res.status(403).json({ error: "Webhook secret not configured" });
        }

        const signatureHeader = req.headers["x-hub-signature-256"];
        if (
          !signatureHeader ||
          typeof signatureHeader !== "string" ||
          !signatureHeader.startsWith("sha256=")
        ) {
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
        const expectedHash = crypto
          .createHmac("sha256", config.webhookSecret)
          .update(rawBody)
          .digest("hex");
        const receivedHash = signatureHeader.slice(7);

        const expectedBuffer = Buffer.from(expectedHash, "utf8");
        const receivedBuffer = Buffer.from(receivedHash, "utf8");

        if (
          expectedBuffer.length !== receivedBuffer.length ||
          !crypto.timingSafeEqual(expectedBuffer, receivedBuffer)
        ) {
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
      },
    );
  }

  // --- Update Checking ---

  async checkUpdates(): Promise<CheckResult> {
    const config = await this.getConfig();
    const mode = await this.detectDeploymentMode(config.channel);
    const checkedAt = new Date().toISOString();

    if (mode === "git") {
      const gitRoot = await this.detectGitRoot();
      if (!gitRoot) {
        throw new Error("Git repository not found for git update mode");
      }
      const branch = sanitizeGitBranch(config.branch);

      await execFileAsync("git", ["-C", gitRoot, "fetch", "origin", branch], {
        timeout: 30_000,
      });

      const [curRes, latestRes, logRes] = await Promise.all([
        execFileAsync("git", ["-C", gitRoot, "rev-parse", "--short", "HEAD"], { timeout: 10_000 }),
        execFileAsync("git", ["-C", gitRoot, "rev-parse", "--short", `origin/${branch}`], {
          timeout: 10_000,
        }),
        execFileAsync(
          "git",
          [
            "-C",
            gitRoot,
            "log",
            `HEAD..origin/${branch}`,
            "--pretty=format:%h%x1f%s%x1f%an%x1f%aI",
            "-n",
            "50",
          ],
          { timeout: 15_000 },
        ),
      ]);

      const currentCommit = curRes.stdout.trim() || null;
      const latestCommit = latestRes.stdout.trim() || null;
      const pendingCommits: PendingCommit[] = logRes.stdout
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => {
          const [sha = "", message = "", author = "", date = ""] = line.split("\x1f");
          return { sha, message, author, date };
        })
        .filter((c) => c.sha.length > 0);

      let latestVersion = this.currentVersion;
      for (const pkgPath of [`origin/${branch}:server-toledo/package.json`, `origin/${branch}:package.json`]) {
        try {
          const { stdout: pkgRaw } = await execFileAsync("git", ["-C", gitRoot, "show", pkgPath], {
            timeout: 10_000,
          });
          const pkg = JSON.parse(pkgRaw) as { version?: unknown };
          if (typeof pkg.version === "string" && pkg.version.trim()) {
            latestVersion = pkg.version.trim();
            break;
          }
        } catch {
          // Try next candidate
        }
      }

      const updateAvailable =
        pendingCommits.length > 0 ||
        (Boolean(latestCommit) && Boolean(currentCommit) && latestCommit !== currentCommit);

      const result: CheckResult = {
        currentVersion: this.currentVersion,
        latestVersion,
        currentCommit,
        latestCommit,
        upToDate: !updateAvailable,
        updateAvailable,
        mode: "git",
        releaseUrl: `https://github.com/${this.repo}/tree/${branch}`,
        releaseNotes: null,
        pendingCommits,
        checkedAt,
      };
      this.lastCheck = result;
      this.broadcastSse("status", {
        updating: this.updating,
        activeRun: this.activeRun,
        lastCheck: this.lastCheck,
      });
      return result;
    }

    // Release mode
    const release = await this.fetchLatestRelease();
    const latestVersion = release?.tag_name?.replace(/^v/i, "") || this.currentVersion;
    const updateAvailable = isNewerVersion(latestVersion, this.currentVersion);
    const gitInfo = await this.getGitInfo();
    const latestCommit =
      typeof release?.target_commitish === "string" &&
      /^[a-f0-9]{7,40}$/i.test(release.target_commitish)
        ? release.target_commitish.slice(0, 7)
        : null;

    const result: CheckResult = {
      currentVersion: this.currentVersion,
      latestVersion,
      currentCommit: gitInfo.currentCommit,
      latestCommit,
      upToDate: !updateAvailable,
      updateAvailable,
      mode: "release",
      releaseUrl: release?.html_url || null,
      releaseNotes: release?.body || null,
      pendingCommits: [],
      checkedAt,
    };
    this.lastCheck = result;
    this.broadcastSse("status", {
      updating: this.updating,
      activeRun: this.activeRun,
      lastCheck: this.lastCheck,
    });
    return result;
  }

  async checkForUpdates(): Promise<void> {
    if (this.updating) return;

    const config = await this.getConfig();
    if (!config.enabled) return;

    try {
      const result = await this.checkUpdates();
      if (result.updateAvailable) {
        if (config.mode === "auto_apply") {
          logger.info(
            `Update available (${result.currentVersion} -> ${result.latestVersion}); auto_apply enabled, starting pipeline`,
          );
          await this.performUpdatePipeline();
        } else {
          logger.info(
            `Update available (${result.currentVersion} -> ${result.latestVersion}); notify_only mode active, skipping automatic apply`,
          );
        }
      } else {
        logger.info(`Up to date (v${this.currentVersion}, mode=${result.mode})`);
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

  // --- 6-Step Update Pipeline ---

  private startApplyInBackground(): string {
    const runId = crypto.randomUUID();
    void this.performUpdatePipeline(runId).catch((err: unknown) => {
      logger.error("Background update pipeline failed:", getErrorMessage(err));
    });
    return runId;
  }

  async performUpdatePipeline(providedRunId?: string): Promise<UpdateRunRecord | null> {
    if (this.updating) return null;
    this.updating = true;

    const config = await this.getConfig();
    const mode = await this.detectDeploymentMode(config.channel);
    const gitInfo = await this.getGitInfo();
    const startedMs = Date.now();
    const runId = providedRunId || crypto.randomUUID();

    const run: UpdateRunRecord = {
      id: runId,
      type: "update",
      status: "running",
      fromVersion: this.currentVersion,
      toVersion: this.lastCheck?.latestVersion || this.currentVersion,
      startedAt: new Date(startedMs).toISOString(),
      finishedAt: null,
      durationMs: null,
      steps: createInitialSteps(),
      logs: [],
      error: null,
    };

    this.activeRun = run;
    this.broadcastSse("status", {
      updating: true,
      activeRun: run,
      lastCheck: this.lastCheck,
    });
    await this.saveRunToHistory(run).catch(() => {});

    const tempDir = path.join(this.serverDir, "temp_update");
    const backupId = `backup_${Date.now()}`;
    const backupDir = path.join(this.serverDir, backupId);
    let backupCreated = false;
    let prebuiltFrontendApplied = false;
    const requireSignedTag = Boolean(
      config.requireSignedTag || process.env.UPDATER_REQUIRE_SIGNED_TAG === "true",
    );

    try {
      // Step 1: Backup
      await this.runPipelineStep(run, "backup", async () => {
        this.appendLog(run, "backup", "info", `Creating backup ${backupId}...`);
        await fs.mkdir(backupDir, { recursive: true });
        await this.copyFiltered(this.serverDir, path.join(backupDir, "server"), SERVER_EXCLUDE);
        await this.copyFiltered(
          this.frontendDir,
          path.join(backupDir, "frontend"),
          FRONTEND_EXCLUDE,
        );
        const frontendDistDir = path.join(this.frontendDir, "dist");
        const hasFrontendDist = await fs
          .access(frontendDistDir)
          .then(() => true)
          .catch(() => false);
        if (hasFrontendDist) {
          await fs.cp(frontendDistDir, path.join(backupDir, "frontend-dist"), { recursive: true });
        }
        const meta: BackupMetadata = {
          id: backupId,
          version: this.currentVersion,
          commit: gitInfo.currentCommit,
          branch: gitInfo.currentBranch,
          mode,
          createdAt: new Date().toISOString(),
        };
        await fs.writeFile(
          path.join(backupDir, "backup.meta.json"),
          JSON.stringify(meta, null, 2),
          "utf8",
        );
        backupCreated = true;
        this.appendLog(run, "backup", "info", `Backup ${backupId} created successfully`);
      });

      // Step 2: Fetch & Apply files
      await this.runPipelineStep(run, "fetch", async () => {
        if (mode === "git") {
          const gitRoot = await this.detectGitRoot();
          if (!gitRoot) {
            throw new Error("Git repository not found");
          }
          const branch = sanitizeGitBranch(config.branch);
          this.appendLog(run, "fetch", "info", `Fetching origin/${branch}...`);
          await execFileAsync("git", ["-C", gitRoot, "fetch", "origin", branch], {
            timeout: 60_000,
          });
          // SECURITY: Merge the exact commit that was fetched and verified, never a second fetch
          const { stdout: fetchedSha } = await execFileAsync(
            "git",
            ["-C", gitRoot, "rev-parse", "--verify", "FETCH_HEAD^{commit}"],
            { timeout: 10_000 },
          );
          const commit = fetchedSha.trim();
          if (requireSignedTag) {
            const tag = await this.verifyCommitHasSignedTag(gitRoot, commit);
            this.appendLog(run, "fetch", "info", `Verified signed tag ${tag} on ${commit}`);
          }
          this.appendLog(run, "fetch", "info", `Fast-forwarding to origin/${branch}...`);
          await execFileAsync("git", ["-C", gitRoot, "merge", "--ff-only", commit], {
            timeout: 120_000,
          });
          const hasSubmodules = await fs
            .access(path.join(gitRoot, ".gitmodules"))
            .then(() => true)
            .catch(() => false);
          if (hasSubmodules) {
            this.appendLog(run, "fetch", "info", "Updating git submodules...");
            await execFileAsync("git", ["-C", gitRoot, "submodule", "update", "--init", "--recursive"], {
              timeout: 120_000,
            });
          }
          try {
            const pkgRaw = await fs.readFile(path.join(this.serverDir, "package.json"), "utf8");
            const pkg = JSON.parse(pkgRaw) as { version?: unknown };
            if (typeof pkg.version === "string" && pkg.version.trim()) {
              run.toVersion = pkg.version.trim();
            }
          } catch {
            // Keep existing toVersion
          }
        } else {
          const release = await this.fetchLatestRelease();
          const tag = sanitizeGitTag(release?.tag_name);
          const targetVersion = tag.replace(/^v/i, "");

          // SECURITY: Enforce monotonic SemVer progression
          if (!isNewerVersion(targetVersion, this.currentVersion)) {
            throw new Error(
              `Refusing non-monotonic update/downgrade from ${this.currentVersion} to ${targetVersion}`,
            );
          }
          run.toVersion = targetVersion;

          await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
          await fs.mkdir(tempDir, { recursive: true });

          this.appendLog(run, "fetch", "info", `Downloading release ${tag}...`);
          const { expectedSha256 } = this.resolveReleaseTarballInfo(release, config, tag);
          const requireDigest = Boolean(
            config.requireDigest || process.env.UPDATER_REQUIRE_DIGEST === "true",
          );
          const gitAvailable = await this.hasCommand("git");
          if (requireSignedTag && !gitAvailable) {
            throw new Error("Signed tag required: git is not available to verify the release tag");
          }

          const cloneUrl = `https://github.com/${this.repo}.git`;
          // SECURITY: Release archives carry no tag signature, so signed releases must be cloned
          if (requireSignedTag || (!expectedSha256 && !requireDigest && gitAvailable)) {
            await execFileAsync(
              "git",
              [
                "clone",
                "--depth",
                "1",
                "--recurse-submodules",
                "--shallow-submodules",
                "--branch",
                tag,
                cloneUrl,
                tempDir,
              ],
              { timeout: 180_000 },
            );
            if (requireSignedTag) {
              const { stdout: clonedSha } = await execFileAsync(
                "git",
                ["-C", tempDir, "rev-parse", "HEAD"],
                { timeout: 10_000 },
              );
              await this.verifySignedTag(tempDir, `refs/tags/${tag}`, tag, clonedSha.trim());
              this.appendLog(run, "fetch", "info", `Verified signature of tag ${tag}`);
            }
            if (
              typeof release?.target_commitish === "string" &&
              /^[a-f0-9]{40}$/i.test(release.target_commitish)
            ) {
              const { stdout: headSha } = await execFileAsync(
                "git",
                ["-C", tempDir, "rev-parse", "HEAD"],
                { timeout: 10_000 },
              );
              if (headSha.trim().toLowerCase() !== release.target_commitish.toLowerCase()) {
                throw new Error(
                  `Cloned tag ${tag} HEAD (${headSha.trim()}) does not match release target_commitish (${release.target_commitish})`,
                );
              }
            }
          } else {
            await this.downloadReleaseTarball(tag, tempDir, release, config);
          }

          const clonedServerDir = await this.resolveServerDir(tempDir);
          this.appendLog(run, "fetch", "info", "Applying server files...");
          await this.applyUpdate(clonedServerDir, this.serverDir, SERVER_EXCLUDE);
          // SECURITY: The prebuilt frontend asset is not covered by the tag signature
          prebuiltFrontendApplied =
            !requireSignedTag && (await this.applyPrebuiltFrontendDist(release, config, run));
          if (!prebuiltFrontendApplied) {
            this.appendLog(run, "fetch", "info", "Applying frontend files...");
            await this.applyUpdate(
              path.join(tempDir, "frontend"),
              this.frontendDir,
              FRONTEND_EXCLUDE,
            );
          }
          await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
        }
      });

      // Step 3: Dependencies
      const pnpmAvailable = await this.hasCommand("pnpm");
      await this.runPipelineStep(run, "dependencies", async () => {
        const installCmd = pnpmAvailable ? "pnpm install --frozen-lockfile" : "npm ci";
        this.appendLog(run, "dependencies", "info", `Installing server dependencies (${installCmd})...`);
        await execAsync(installCmd, { cwd: this.serverDir, timeout: 180_000 });

        const hasFrontend = await fs
          .access(path.join(this.frontendDir, "package.json"))
          .then(() => true)
          .catch(() => false);
        if (hasFrontend) {
          this.appendLog(
            run,
            "dependencies",
            "info",
            `Installing frontend dependencies (${installCmd})...`,
          );
          await execAsync(installCmd, { cwd: this.frontendDir, timeout: 180_000 });
        }
      });

      // Step 4: Prisma
      await this.runPipelineStep(run, "prisma", async () => {
        await this.runPrismaStep(run, pnpmAvailable);
      });

      // Step 5: Build frontend
      await this.runPipelineStep(run, "build", async () => {
        if (prebuiltFrontendApplied) {
          this.appendLog(
            run,
            "build",
            "info",
            "Prebuilt frontend-dist.tar.gz already applied; skipping local Vite build",
          );
          return;
        }
        const hasFrontend = await fs
          .access(path.join(this.frontendDir, "package.json"))
          .then(() => true)
          .catch(() => false);
        if (!hasFrontend) {
          this.appendLog(run, "build", "warn", "Frontend directory not found; skipping build");
          return;
        }
        const buildCmd = pnpmAvailable ? "pnpm run build" : "npm run build";
        this.appendLog(run, "build", "info", `Building frontend (${buildCmd})...`);
        await execAsync(buildCmd, { cwd: this.frontendDir, timeout: 300_000 });
      });

      // Step 6: Reload
      await this.runPipelineStep(run, "reload", async () => {
        if (parseSemVer(run.toVersion)) {
          await this.updateConfigVersion(run.toVersion);
        }
        await this.cleanOldBackups(config.maxBackups);
        this.appendLog(run, "reload", "info", `Update to ${run.toVersion} complete. Reloading process...`);
      });

      const finishedMs = Date.now();
      run.status = "success";
      run.finishedAt = new Date(finishedMs).toISOString();
      run.durationMs = finishedMs - startedMs;
      await this.saveRunToHistory(run);

      this.broadcastSse("done", { runId: run.id, status: "success", run });
      this.updating = false;
      this.activeRun = null;

      // Give SSE clients time to receive the final done event before exiting
      const restartTimer = setTimeout(() => {
        this.restart();
      }, 1500);
      if (typeof restartTimer.unref === "function") restartTimer.unref();

      return run;
    } catch (error: unknown) {
      const errMsg = getErrorMessage(error) || "Update failed";
      this.appendLog(run, "system", "error", `Update failed: ${errMsg}`);

      for (const step of run.steps) {
        if (step.status === "pending") {
          this.updateStep(run, step.name, { status: "skipped" });
        }
      }

      if (backupCreated) {
        const backupExists = await fs
          .access(backupDir)
          .then(() => true)
          .catch(() => false);
        if (backupExists) {
          try {
            this.appendLog(run, "system", "warn", `Auto-rolling back from ${backupId}...`);
            await this.applyUpdate(path.join(backupDir, "server"), this.serverDir, SERVER_EXCLUDE);
            await this.applyUpdate(
              path.join(backupDir, "frontend"),
              this.frontendDir,
              FRONTEND_EXCLUDE,
            );
            const backupDistDir = path.join(backupDir, "frontend-dist");
            const hasBackupDist = await fs
              .access(backupDistDir)
              .then(() => true)
              .catch(() => false);
            if (hasBackupDist) {
              const targetDistDir = path.join(this.frontendDir, "dist");
              await fs.mkdir(this.frontendDir, { recursive: true });
              await fs.rm(targetDistDir, { recursive: true, force: true });
              await fs.cp(backupDistDir, targetDistDir, { recursive: true });
            }
            this.appendLog(run, "system", "info", "Automatic rollback completed");
          } catch (rollbackErr: unknown) {
            this.appendLog(
              run,
              "system",
              "error",
              `Automatic rollback failed: ${getErrorMessage(rollbackErr)}`,
            );
          }
        }
      }

      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});

      const finishedMs = Date.now();
      run.status = "failed";
      run.finishedAt = new Date(finishedMs).toISOString();
      run.durationMs = finishedMs - startedMs;
      run.error = errMsg;
      await this.saveRunToHistory(run).catch(() => {});

      this.broadcastSse("error", { runId: run.id, error: errMsg, run });
      this.updating = false;
      this.activeRun = null;
      return run;
    }
  }

  // --- Manual Rollback Pipeline ---

  private startRollbackInBackground(backupId: string): string {
    const runId = crypto.randomUUID();
    void this.performRollbackPipeline(backupId, runId).catch((err: unknown) => {
      logger.error("Background rollback failed:", getErrorMessage(err));
    });
    return runId;
  }

  async performRollbackPipeline(
    backupId: string,
    providedRunId?: string,
  ): Promise<UpdateRunRecord | null> {
    if (this.updating) return null;
    const backupPath = this.resolveSafeBackupPath(backupId);
    this.updating = true;

    let targetVersion = "backup";
    try {
      const rawMeta = await fs.readFile(path.join(backupPath, "backup.meta.json"), "utf8");
      const meta = JSON.parse(rawMeta) as Partial<BackupMetadata>;
      if (typeof meta.version === "string" && meta.version.trim()) {
        targetVersion = meta.version.trim();
      }
    } catch {
      targetVersion = backupId;
    }

    const startedMs = Date.now();
    const run: UpdateRunRecord = {
      id: providedRunId || crypto.randomUUID(),
      type: "rollback",
      status: "running",
      fromVersion: this.currentVersion,
      toVersion: targetVersion,
      startedAt: new Date(startedMs).toISOString(),
      finishedAt: null,
      durationMs: null,
      steps: createInitialSteps(),
      logs: [],
      error: null,
    };

    this.activeRun = run;
    this.broadcastSse("status", {
      updating: true,
      activeRun: run,
      lastCheck: this.lastCheck,
    });
    await this.saveRunToHistory(run).catch(() => {});

    try {
      this.updateStep(run, "backup", { status: "skipped" });

      await this.runPipelineStep(run, "fetch", async () => {
        this.appendLog(run, "fetch", "info", `Restoring files from backup ${backupId}...`);
        await this.applyUpdate(path.join(backupPath, "server"), this.serverDir, SERVER_EXCLUDE);
        await this.applyUpdate(
          path.join(backupPath, "frontend"),
          this.frontendDir,
          FRONTEND_EXCLUDE,
        );
        const backupDistDir = path.join(backupPath, "frontend-dist");
        const hasBackupDist = await fs
          .access(backupDistDir)
          .then(() => true)
          .catch(() => false);
        if (hasBackupDist) {
          const targetDistDir = path.join(this.frontendDir, "dist");
          await fs.mkdir(this.frontendDir, { recursive: true });
          await fs.rm(targetDistDir, { recursive: true, force: true });
          await fs.cp(backupDistDir, targetDistDir, { recursive: true });
        }
        this.appendLog(run, "fetch", "info", "Backup files restored safely");
      });

      this.updateStep(run, "dependencies", { status: "skipped" });

      const pnpmAvailable = await this.hasCommand("pnpm");
      await this.runPipelineStep(run, "prisma", async () => {
        await this.runPrismaStep(run, pnpmAvailable);
      });

      this.updateStep(run, "build", { status: "skipped" });

      await this.runPipelineStep(run, "reload", async () => {
        if (parseSemVer(targetVersion)) {
          await this.updateConfigVersion(targetVersion);
        }
        this.appendLog(run, "reload", "info", `Rollback to ${targetVersion} complete. Reloading...`);
      });

      const finishedMs = Date.now();
      run.status = "success";
      run.finishedAt = new Date(finishedMs).toISOString();
      run.durationMs = finishedMs - startedMs;
      await this.saveRunToHistory(run);

      this.broadcastSse("done", { runId: run.id, status: "success", run });
      this.updating = false;
      this.activeRun = null;

      const restartTimer = setTimeout(() => {
        this.restart();
      }, 1500);
      if (typeof restartTimer.unref === "function") restartTimer.unref();

      return run;
    } catch (error: unknown) {
      const errMsg = getErrorMessage(error) || "Rollback failed";
      this.appendLog(run, "system", "error", `Rollback failed: ${errMsg}`);

      for (const step of run.steps) {
        if (step.status === "pending") {
          this.updateStep(run, step.name, { status: "skipped" });
        }
      }

      const finishedMs = Date.now();
      run.status = "failed";
      run.finishedAt = new Date(finishedMs).toISOString();
      run.durationMs = finishedMs - startedMs;
      run.error = errMsg;
      await this.saveRunToHistory(run).catch(() => {});

      this.broadcastSse("error", { runId: run.id, error: errMsg, run });
      this.updating = false;
      this.activeRun = null;
      return run;
    }
  }

  private async runPrismaStep(run: UpdateRunRecord, pnpmAvailable: boolean): Promise<void> {
    const runner = pnpmAvailable ? "pnpm run" : "npm run";
    const isMysql = (process.env.DB_PROVIDER || "").toLowerCase() === "mysql";
    const pushScript = isMysql ? "prisma:push:mysql" : "prisma:push:sqlite";

    this.appendLog(run, "prisma", "info", `Generating Prisma client (${runner} prisma:generate)...`);
    await execAsync(`${runner} prisma:generate`, { cwd: this.serverDir, timeout: 120_000 });

    this.appendLog(run, "prisma", "info", `Pushing Prisma schema (${runner} ${pushScript})...`);
    try {
      await execAsync(`${runner} ${pushScript}`, { cwd: this.serverDir, timeout: 120_000 });
    } catch {
      this.appendLog(run, "prisma", "warn", `${pushScript} failed, falling back to prisma:push...`);
      await execAsync(`${runner} prisma:push`, { cwd: this.serverDir, timeout: 120_000 });
    }
  }

  // --- File Operations ---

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
      if (isProtectedDbFile(entry)) continue;

      const srcPath = path.join(srcDir, entry);
      const destPath = path.join(destDir, entry);
      const stat = await fs.stat(srcPath);

      if (stat.isDirectory()) {
        if (MERGE_DIRS.has(entry)) {
          await this.copyFiltered(srcPath, destPath, excludeSet);
        } else {
          await fs.cp(srcPath, destPath, {
            recursive: true,
            filter: (src) => !isProtectedDbFile(path.basename(src)),
          });
        }
      } else {
        await fs.copyFile(srcPath, destPath);
      }
    }
  }

  async applyUpdate(
    srcDir: string,
    destDir: string,
    excludeSet: Set<string>,
    insideMergeDir = false,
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
      const backups = entries.filter((e) => isValidBackupId(e)).sort().reverse();

      for (const old of backups.slice(maxBackups)) {
        logger.info(`Removing old backup: ${old}`);
        await fs.rm(path.join(this.serverDir, old), { recursive: true, force: true });
      }
    } catch (error) {
      logger.error("Could not clean old backups:", error);
    }
  }

  restart(): void {
    logger.info("Killing process - process manager will restart with updated code");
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
