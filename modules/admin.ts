import express from "express";
import type { Express, Request, Response } from "express";
import { spawn, exec } from "child_process";
import axios from "axios";
import path from "path";
import { promises as fs } from "fs";
import dns from "dns";
import net from "net";
import TOML from "@iarna/toml";
import type { PrismaClient } from "../generated/sqlite-client/index.js";
import log from "../handlers/log.ts";
import cache from "../handlers/cache.ts";
import loadConfig, { type ToledoSettings } from "../handlers/config.ts";
import {
  validate,
  validateMultiple,
  schemas,
  isSafeRadarHost,
  isBlockedIp,
} from "../handlers/validate.ts";
import { adminWriteRateLimit } from "../handlers/rateLimit.ts";
import createAuthz, { type AuthzDb, type AuthzRequest } from "../handlers/authz.ts";
import { getErrorCode, getErrorMessage } from "../handlers/errors.ts";
import { getSftpIpMode, setSftpIpMode } from "../handlers/sftp.ts";
import { deleteUserAccount } from "./auth.ts";
import { removeServerSubdomains } from "./server/subdomains.ts";
import { getClientIp, normalizeIp } from "../handlers/antiVpnAllowlist.ts";
import {
  AltResolutionError,
  inspectAltConflict,
  resolveAltConflict,
} from "../handlers/altResolution.ts";
import {
  markServerSuspended,
  clearServerSuspension,
  markServerOverLimit,
  clearOverLimitSuspension,
} from "../handlers/suspensions.ts";
import {
  skyport,
  adaptApplicationServersWithContext,
  adaptApplicationServerWithContext,
  adaptUser,
  adaptNode,
  extractSkyportError,
} from "../handlers/skyportRuntime.ts";
import type { UpdateUserPayload } from "../handlers/skyport.ts";

const dnsPromises = dns.promises;

export interface AdminPackageConfig {
  ram: number;
  disk: number;
  cpu: number;
  servers: number;
}

export interface AdminSettings extends ToledoSettings {
  api?: {
    client?: {
      allow?: {
        overresourcessuspend?: boolean;
      };
      packages?: {
        default?: string;
        list?: Record<string, AdminPackageConfig>;
      };
      discord?: {
        vpn_bypass_ids?: Array<string | number>;
      };
    };
  };
}

const settings = loadConfig("./config.toml") as AdminSettings;

export const HeliactylModule = {
  name: "Admin",
  version: "1.2.3",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Administrative API module integrated with Skyport Panel v1",
  author: {
    name: "Matt James",
    email: "me@ether.pizza",
    url: "https://ether.pizza",
  },
  contributors: [
    { name: "achul123", email: "achul123@users.noreply.github.com", url: "https://github.com/achul123" },
    {
      name: "aachul123",
      email: "ludo@overnode.fr",
      url: "https://achul123.pages.dev/",
    },
  ],
  dependencies: [],
  permissions: [],
  routes: [],
  config: {},
  hooks: [],
  tags: ["core"],
  license: "MIT",
};

interface BanUserSummary {
  id: string;
  username: string;
  email: string;
  discordId: string | null;
  skyportId: number | null;
  isBanned: boolean;
  banReason: string | null;
  bannedAt: Date | null;
  bannedByUserId: string | null;
  bannedByUsername: string | null;
}

interface AllowlistLinkRow {
  userId: string;
  createdAt: Date;
  user?: {
    id: string;
    username: string;
    email: string | null;
    skyportId: number | null;
  } | null;
}

interface AllowlistAuditRow {
  id: string;
  action: string;
  actorUserId: string | null;
  actorUsername: string | null;
  actorIpAddress: string | null;
  oldValue: string | null;
  newValue: string | null;
  createdAt: Date;
}

interface AllowlistEntryRow {
  id: string;
  ipAddress: string;
  reason: string;
  createdByUserId: string | null;
  createdByUsername: string | null;
  createdAt: Date;
  updatedAt: Date;
  users?: AllowlistLinkRow[];
  audits?: AllowlistAuditRow[];
}

interface RadarNode {
  id: string;
  name: string;
  fqdn: string;
  port: number | string;
  webhookUrl?: string;
  createdAt?: string;
}

interface RadarStatsResponse {
  total_detections?: number;
  recent_detections?: number;
  detection_types?: Record<string, number>;
  [key: string]: unknown;
}

interface ParsedTomlConfig {
  website?: {
    name?: string;
    logo?: string;
    domain?: string;
    [key: string]: unknown;
  };
  skyport?: {
    domain?: string;
    application_key?: string;
    key?: string;
    [key: string]: unknown;
  };
  pterodactyl?: {
    domain?: string;
    key?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

interface ExpressWithAfk extends Express {
  afkManager?: {
    disconnectUser: (userId: string, reason: string) => void;
  };
}

/* Module */
export async function load(app: Express, db: PrismaClient): Promise<void> {
  let configNeedsReboot = false;
  const authz = createAuthz(db as unknown as AuthzDb);
  const checkAdmin = (req: Request, requiredPerm?: string): Promise<boolean> => {
    return authz.hasPermission(req as unknown as AuthzRequest, requiredPerm || "admin.access");
  };
  const banUserSelect = {
    id: true,
    username: true,
    email: true,
    discordId: true,
    skyportId: true,
    isBanned: true,
    banReason: true,
    bannedAt: true,
    bannedByUserId: true,
    bannedByUsername: true,
  } as const;

  const serializeBanState = (user: BanUserSummary | null | undefined) => ({
    isBanned: user?.isBanned === true,
    reason: user?.banReason || null,
    bannedAt: user?.bannedAt || null,
    bannedByUserId: user?.bannedByUserId || null,
    bannedByUsername: user?.bannedByUsername || null,
  });

  const resolveLocalUser = async (userIdParam: string): Promise<BanUserSummary | null> => {
    const parsedSkyportId = Number.parseInt(userIdParam, 10);

    return db.user.findFirst({
      where: Number.isNaN(parsedSkyportId)
        ? { id: userIdParam }
        : {
            OR: [{ id: userIdParam }, { skyportId: parsedSkyportId }],
          },
      select: banUserSelect,
    });
  };

  /**
   * Only root admins may ban or unban a root admin account. Returns the refusal message, or null when
   * the caller may proceed. Fails closed when the panel cannot confirm the target's status.
   */
  const getRootTargetBanDenial = async (
    req: Request,
    targetSkyportId: number | null,
  ): Promise<string | null> => {
    if (!targetSkyportId || (await authz.getAdminStatus(req as unknown as AuthzRequest))) {
      return null;
    }

    try {
      const targetUser = await skyport.application.users.get(targetSkyportId);
      return targetUser.attributes.is_admin === true
        ? "Only root admins may ban or unban root admin accounts"
        : null;
    } catch (error: unknown) {
      return extractSkyportError(error).status === 404
        ? null
        : "Unable to verify target user admin status";
    }
  };

  const serializeAntiVpnAllowlistEntry = (entry: AllowlistEntryRow) => ({
    id: entry.id,
    ipAddress: entry.ipAddress,
    reason: entry.reason,
    createdByUserId: entry.createdByUserId,
    createdByUsername: entry.createdByUsername,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    users: (entry.users || []).map((link) => ({
      id: link.user?.id || link.userId,
      username: link.user?.username || "Unknown",
      email: link.user?.email || null,
      skyportId: link.user?.skyportId || null,
      pterodactylId: link.user?.skyportId || null,
      linkedAt: link.createdAt,
    })),
    audits: (entry.audits || []).map((audit) => ({
      id: audit.id,
      action: audit.action,
      actorUserId: audit.actorUserId,
      actorUsername: audit.actorUsername,
      actorIpAddress: audit.actorIpAddress,
      oldValue: audit.oldValue ? (JSON.parse(audit.oldValue) as unknown) : null,
      newValue: audit.newValue ? (JSON.parse(audit.newValue) as unknown) : null,
      createdAt: audit.createdAt,
    })),
  });

  // New /api/admin endpoint
  app.get("/api/admin", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    const userPerms = await authz.getUserPermissions(req as unknown as AuthzRequest);
    const hasAdmin = await checkAdmin(req);
    res.json({
      admin: hasAdmin,
      isRootAdmin: userPerms.isRootAdmin,
      permissions: userPerms.permissions,
      roles: userPerms.roles,
    });
  });

  // Update dashboard name
  app.patch("/api/config/name", validate(schemas.configName), async (req: Request, res: Response) => {
    if (!(await checkAdmin(req, "admin.settings.manage"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const { name } = req.body as { name: string };

      const configPath = path.join(process.cwd(), "config.toml");
      const configContent = await fs.readFile(configPath, "utf8");
      const parsedConfig = TOML.parse(configContent) as ParsedTomlConfig;

      parsedConfig.website = parsedConfig.website || {};
      parsedConfig.website.name = name;

      const updatedConfigContent = TOML.stringify(parsedConfig as TOML.JsonMap);
      await fs.writeFile(configPath, updatedConfigContent, "utf8");

      configNeedsReboot = true;

      const actor = authz.getSessionUser(req as unknown as AuthzRequest)?.username || "Admin";
      log("config updated", `${actor} updated the dashboard name to "${name}".`);

      return res.json({
        success: true,
        message: "Dashboard name updated successfully",
      });
    } catch (error) {
      console.error("Error updating dashboard name:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // Update dashboard logo
  app.patch("/api/config/logo", validate(schemas.configLogo), async (req: Request, res: Response) => {
    if (!(await checkAdmin(req, "admin.settings.manage"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const { logo } = req.body as { logo: string };

      const configPath = path.join(process.cwd(), "config.toml");
      const configContent = await fs.readFile(configPath, "utf8");
      const parsedConfig = TOML.parse(configContent) as ParsedTomlConfig;

      parsedConfig.website = parsedConfig.website || {};
      parsedConfig.website.logo = logo;

      const updatedConfigContent = TOML.stringify(parsedConfig as TOML.JsonMap);
      await fs.writeFile(configPath, updatedConfigContent, "utf8");

      configNeedsReboot = true;

      const actor = authz.getSessionUser(req as unknown as AuthzRequest)?.username || "Admin";
      log("config updated", `${actor} updated the dashboard logo.`);

      return res.json({
        success: true,
        message: "Dashboard logo updated successfully",
      });
    } catch (error) {
      console.error("Error updating dashboard logo:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // Rebuild panel
  app.post("/api/panel/rebuild", validate(schemas.emptyPayload), async (req: Request, res: Response) => {
    if (!(await checkAdmin(req, "admin.settings.manage"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const panelPath = path.join(process.cwd(), "..", "panel");
      const actor = authz.getSessionUser(req as unknown as AuthzRequest)?.username || "Admin";

      res.json({
        success: true,
        message: "Panel rebuild initiated",
      });

      exec("npm run build", { cwd: panelPath }, (error, _stdout, stderr) => {
        if (error) {
          console.error(`Panel rebuild error: ${error.message}`);
          log("panel rebuild failed", `${actor} attempted to rebuild the panel but encountered an error.`);
          return;
        }

        log("panel rebuilt", `${actor} successfully rebuilt the panel.`);
        if (stderr) console.error(`Panel rebuild stderr: ${stderr}`);
      });
      return;
    } catch (error) {
      console.error("Error initiating panel rebuild:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // Get config backups
  app.get("/api/config/backups", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    if (!(await authz.getAdminStatus(req as unknown as AuthzRequest))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const backupsDir = path.join(process.cwd(), "backups");
      await fs.mkdir(backupsDir, { recursive: true });

      const files = await fs.readdir(backupsDir);
      const backups = files
        .filter((file) => file.startsWith("config-") && file.endsWith(".toml"))
        .map((file) => ({
          name: file,
          timestamp: Number.parseInt(file.replace("config-", "").replace(".toml", ""), 10),
          path: path.join("backups", file),
        }))
        .sort((a, b) => b.timestamp - a.timestamp);

      return res.json(backups);
    } catch (error) {
      console.error("Error getting backups:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.get("/api/config", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    if (!(await authz.getAdminStatus(req as unknown as AuthzRequest))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const config = loadConfig("./config.toml");
      return res.json(config);
    } catch (error) {
      console.error("Error fetching config:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.get("/api/settings/sftp", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    if (!(await checkAdmin(req, "admin.settings.manage"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const mode = await getSftpIpMode(db);
      return res.json({ mode });
    } catch (error) {
      console.error("Error fetching SFTP settings:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.patch(
    "/api/settings/sftp",
    adminWriteRateLimit,
    validate(schemas.configSftpMode),
    async (req: Request, res: Response) => {
      if (!(await checkAdmin(req, "admin.settings.manage"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const { mode: requestedMode } = req.body as { mode: string };
        const mode = await setSftpIpMode(db, requestedMode);
        await cache.invalidateAllUserServers();

        const actor = authz.getSessionUser(req as unknown as AuthzRequest)?.username || "Admin";
        log("sftp config updated", `${actor} updated the SFTP IP mode to "${mode}".`);

        return res.json({
          success: true,
          mode,
        });
      } catch (error) {
        console.error("Error updating SFTP settings:", error);
        return res.status(500).json({ error: "Internal server error" });
      }
    }
  );

  // Get specific backup
  app.get("/api/config/backups/:file", validate(schemas.fileParam, "params"), async (req: Request, res: Response) => {
    if (!(await authz.getAdminStatus(req as unknown as AuthzRequest))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const fileName = path.basename(String(req.params.file || ""));
      if (!/^config-\d+\.toml$/.test(fileName)) {
        return res.status(400).json({ error: "Invalid backup filename" });
      }
      const backupPath = path.join(process.cwd(), "backups", fileName);

      const content = await fs.readFile(backupPath, "utf8");
      return res.type("text/plain").send(content);
    } catch (error: unknown) {
      if (getErrorCode(error) === "ENOENT") {
        return res.status(404).json({ error: "Backup file not found" });
      }
      console.error("Error reading backup:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // Restore from backup
  app.post(
    "/api/config/backups/:file/restore",
    validate(schemas.fileParam, "params"),
    async (req: Request, res: Response) => {
      if (!(await authz.getAdminStatus(req as unknown as AuthzRequest))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const fileName = path.basename(String(req.params.file || ""));
        if (!/^config-\d+\.toml$/.test(fileName)) {
          return res.status(400).json({ error: "Invalid backup filename" });
        }
        const backupPath = path.join(process.cwd(), "backups", fileName);
        const configPath = path.join(process.cwd(), "config.toml");

        const backupContent = await fs.readFile(backupPath, "utf8");
        try {
          TOML.parse(backupContent);
        } catch {
          return res.status(400).json({ error: "Invalid TOML in backup file" });
        }

        const newBackupPath = path.join(process.cwd(), "backups", `config-${Date.now()}.toml`);
        await fs.copyFile(configPath, newBackupPath);
        await fs.copyFile(backupPath, configPath);

        configNeedsReboot = true;

        const actor = authz.getSessionUser(req as unknown as AuthzRequest)?.username || "Admin";
        log("config restored", `${actor} restored the dashboard configuration from backup: ${fileName}`);

        return res.json({
          success: true,
          message: "Configuration restored successfully",
          newBackup: newBackupPath,
        });
      } catch (error: unknown) {
        if (getErrorCode(error) === "ENOENT") {
          return res.status(404).json({ error: "Backup file not found" });
        }
        console.error("Error restoring backup:", error);
        return res.status(500).json({ error: "Internal server error" });
      }
    }
  );

  // Delete backup
  app.delete(
    "/api/config/backups/:file",
    validate(schemas.fileParam, "params"),
    async (req: Request, res: Response) => {
      if (!(await authz.getAdminStatus(req as unknown as AuthzRequest))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const fileName = path.basename(String(req.params.file || ""));
        if (!/^config-\d+\.toml$/.test(fileName)) {
          return res.status(400).json({ error: "Invalid backup filename" });
        }
        const backupPath = path.join(process.cwd(), "backups", fileName);

        try {
          await fs.access(backupPath);
        } catch {
          return res.status(404).json({ error: "Backup file not found" });
        }

        await fs.unlink(backupPath);

        const actor = authz.getSessionUser(req as unknown as AuthzRequest)?.username || "Admin";
        log("backup deleted", `${actor} deleted a configuration backup: ${fileName}`);

        return res.json({
          success: true,
          message: "Backup deleted successfully",
        });
      } catch (error) {
        console.error("Error deleting backup:", error);
        return res.status(500).json({ error: "Internal server error" });
      }
    }
  );

  // Check if reboot is needed
  app.get("/api/reboot/status", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    if (!(await checkAdmin(req, "admin.settings.manage"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      return res.json({
        needsReboot: configNeedsReboot,
      });
    } catch (error) {
      console.error("Error checking reboot status:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // Improved reboot endpoint
  app.post("/api/reboot", validate(schemas.emptyPayload), async (req: Request, res: Response) => {
    if (!(await checkAdmin(req, "admin.settings.manage"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const actor = authz.getSessionUser(req as unknown as AuthzRequest)?.username || "Admin";
      log("dashboard reboot", `${actor} initiated a dashboard reboot.`);

      res.json({ success: true, message: "Initiating dashboard reboot" });

      configNeedsReboot = false;

      setTimeout(() => {
        const g = globalThis as typeof globalThis & {
          tailwindProcess?: { kill: () => void };
        };
        if (g.tailwindProcess) {
          g.tailwindProcess.kill();
        }

        const closableDb = db as unknown as { close?: () => void };
        if (closableDb && typeof closableDb.close === "function") {
          closableDb.close();
        }

        if (globalThis.server) {
          globalThis.server.close();
        }

        const oldPid = process.pid;
        const scriptPath = path.join(process.cwd(), "app.ts");
        const child = spawn("node", ["--no-deprecation", scriptPath], {
          detached: true,
          stdio: "inherit",
          env: { ...process.env, REBOOT_OLD_PID: String(oldPid) },
        });

        child.unref();
        process.kill(oldPid);
      }, 1000);
      return;
    } catch (error) {
      console.error("Error initiating reboot:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  async function assertSafeRadarTarget(fqdn: string, port: number | string): Promise<string> {
    const trimmedHost = typeof fqdn === "string" ? fqdn.trim() : "";
    const parsedPort = Number(port);
    if (!isSafeRadarHost(trimmedHost)) {
      throw new Error("Invalid or disallowed Radar node FQDN");
    }
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      throw new Error("Invalid Radar node port");
    }
    if (net.isIP(trimmedHost) === 0) {
      const addresses = await dnsPromises.lookup(trimmedHost, { all: true });
      if (!addresses || addresses.length === 0 || addresses.some((a) => isBlockedIp(a.address))) {
        throw new Error("Radar node FQDN resolves to a disallowed IP address");
      }
    }
    const formattedHost = net.isIPv6(trimmedHost) ? `[${trimmedHost}]` : trimmedHost;
    return `http://${formattedHost}:${parsedPort}`;
  }

  async function fetchRadarNode(node: RadarNode, endpointPath: string) {
    const baseUrl = await assertSafeRadarTarget(node.fqdn, node.port);
    return axios.get<RadarStatsResponse>(`${baseUrl}${endpointPath}`, {
      timeout: 5000,
      maxRedirects: 0,
    });
  }

  app.get("/api/radar/nodes", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    if (!(await checkAdmin(req, "admin.nodes.view"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const result = await db.heliactyl.findUnique({ where: { key: "radar-nodes" } });
      const nodes = JSON.parse(result?.value || "[]") as RadarNode[];

      const nodesWithStatus = await Promise.all(
        nodes.map(async (node) => {
          try {
            const response = await fetchRadarNode(node, "/api/stats");
            return {
              ...node,
              status: "online",
              stats: response.data,
            };
          } catch {
            return {
              ...node,
              status: "offline",
              stats: null,
            };
          }
        })
      );

      return res.json(nodesWithStatus);
    } catch (error) {
      console.error("Error fetching radar nodes:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // Get specific radar node
  app.get("/api/radar/nodes/:id", validate(schemas.stringIdParam, "params"), async (req: Request, res: Response) => {
    if (!(await checkAdmin(req, "admin.nodes.view"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const result = await db.heliactyl.findUnique({ where: { key: "radar-nodes" } });
      const nodes = JSON.parse(result?.value || "[]") as RadarNode[];
      const targetId = String(req.params.id);
      const node = nodes.find((n) => n.id === targetId);

      if (!node) return res.status(404).json({ error: "Node not found" });

      try {
        const response = await fetchRadarNode(node, "/api/stats");
        return res.json({
          ...node,
          status: "online",
          stats: response.data,
        });
      } catch {
        return res.json({
          ...node,
          status: "offline",
          stats: null,
        });
      }
    } catch (error) {
      console.error("Error fetching radar node:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // Add new radar node
  app.post("/api/radar/nodes", validate(schemas.nodeCreate), async (req: Request, res: Response) => {
    if (!(await checkAdmin(req, "admin.nodes.manage"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const { name, fqdn, port, webhookUrl } = req.body as {
        name: string;
        fqdn: string;
        port: number | string;
        webhookUrl?: string;
      };

      try {
        await assertSafeRadarTarget(fqdn, port);
      } catch (ssrfErr: unknown) {
        return res.status(400).json({ error: getErrorMessage(ssrfErr) });
      }

      const result = await db.heliactyl.findUnique({ where: { key: "radar-nodes" } });
      const nodes = JSON.parse(result?.value || "[]") as RadarNode[];
      const id = Math.random().toString(36).substring(2, 15);

      const newNode: RadarNode = {
        id,
        name,
        fqdn,
        port,
        webhookUrl,
        createdAt: new Date().toISOString(),
      };

      nodes.push(newNode);
      await db.heliactyl.upsert({
        where: { key: "radar-nodes" },
        create: { key: "radar-nodes", value: JSON.stringify(nodes) },
        update: { value: JSON.stringify(nodes) },
      });

      const actor = authz.getSessionUser(req as unknown as AuthzRequest)?.username || "Admin";
      log("radar node added", `${actor} added a new Radar node: ${name} (${fqdn}:${port})`);

      return res.status(201).json(newNode);
    } catch (error) {
      console.error("Error adding radar node:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // Update radar node
  app.patch(
    "/api/radar/nodes/:id",
    validateMultiple({ params: schemas.stringIdParam, body: schemas.nodeUpdate }),
    async (req: Request, res: Response) => {
      if (!(await checkAdmin(req, "admin.nodes.manage"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const result = await db.heliactyl.findUnique({ where: { key: "radar-nodes" } });
        const nodes = JSON.parse(result?.value || "[]") as RadarNode[];
        const targetId = String(req.params.id);
        const nodeIndex = nodes.findIndex((n) => n.id === targetId);

        if (nodeIndex === -1) return res.status(404).json({ error: "Node not found" });

        const body = req.body as Partial<RadarNode>;
        const existingNode = nodes[nodeIndex];
        const updatedNode: RadarNode = {
          ...existingNode,
          ...body,
          id: existingNode.id,
        };

        try {
          await assertSafeRadarTarget(updatedNode.fqdn, updatedNode.port);
        } catch (ssrfErr: unknown) {
          return res.status(400).json({ error: getErrorMessage(ssrfErr) });
        }

        nodes[nodeIndex] = updatedNode;
        await db.heliactyl.upsert({
          where: { key: "radar-nodes" },
          create: { key: "radar-nodes", value: JSON.stringify(nodes) },
          update: { value: JSON.stringify(nodes) },
        });

        const actor = authz.getSessionUser(req as unknown as AuthzRequest)?.username || "Admin";
        log("radar node updated", `${actor} updated Radar node: ${updatedNode.name}`);

        return res.json(updatedNode);
      } catch (error) {
        console.error("Error updating radar node:", error);
        return res.status(500).json({ error: "Internal server error" });
      }
    }
  );

  // Delete radar node
  app.delete("/api/radar/nodes/:id", validate(schemas.stringIdParam, "params"), async (req: Request, res: Response) => {
    if (!(await checkAdmin(req, "admin.nodes.manage"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const result = await db.heliactyl.findUnique({ where: { key: "radar-nodes" } });
      const nodes = JSON.parse(result?.value || "[]") as RadarNode[];
      const targetId = String(req.params.id);
      const nodeIndex = nodes.findIndex((n) => n.id === targetId);

      if (nodeIndex === -1) return res.status(404).json({ error: "Node not found" });

      const deletedNode = nodes[nodeIndex];
      nodes.splice(nodeIndex, 1);
      await db.heliactyl.upsert({
        where: { key: "radar-nodes" },
        create: { key: "radar-nodes", value: JSON.stringify(nodes) },
        update: { value: JSON.stringify(nodes) },
      });

      const actor = authz.getSessionUser(req as unknown as AuthzRequest)?.username || "Admin";
      log("radar node deleted", `${actor} deleted Radar node: ${deletedNode.name}`);

      return res.status(204).send();
    } catch (error) {
      console.error("Error deleting radar node:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // Get analytics across all nodes
  app.get("/api/radar/analytics", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    if (!(await checkAdmin(req, "admin.nodes.view"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const result = await db.heliactyl.findUnique({ where: { key: "radar-nodes" } });
      const nodes = JSON.parse(result?.value || "[]") as RadarNode[];

      const nodeStats = await Promise.all(
        nodes.map(async (node) => {
          try {
            const response = await fetchRadarNode(node, "/api/stats");
            return {
              node: node.name,
              status: "online" as const,
              stats: response.data,
            };
          } catch {
            return {
              node: node.name,
              status: "offline" as const,
              stats: null,
            };
          }
        })
      );

      const detectionsByType: Record<string, number> = {};
      const analytics = {
        total_nodes: nodes.length,
        online_nodes: nodeStats.filter((n) => n.status === "online").length,
        total_detections: nodeStats.reduce((acc, n) => acc + (n.stats?.total_detections || 0), 0),
        detections_by_type: detectionsByType,
        detections_by_node: {} as Record<string, number>,
        recent_detections: nodeStats.reduce((acc, n) => acc + (n.stats?.recent_detections || 0), 0),
      };

      nodeStats.forEach((nodeStat) => {
        if (nodeStat.stats?.detection_types) {
          Object.entries(nodeStat.stats.detection_types).forEach(([type, count]) => {
            detectionsByType[type] = (detectionsByType[type] || 0) + count;
          });
        }
      });

      return res.json(analytics);
    } catch (error) {
      console.error("Error fetching radar analytics:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // Get detections from a specific node
  app.get(
    "/api/radar/nodes/:id/detections",
    validate(schemas.stringIdParam, "params"),
    async (req: Request, res: Response) => {
      if (!(await checkAdmin(req, "admin.nodes.view"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const result = await db.heliactyl.findUnique({ where: { key: "radar-nodes" } });
        const nodes = JSON.parse(result?.value || "[]") as RadarNode[];
        const targetId = String(req.params.id);
        const node = nodes.find((n) => n.id === targetId);

        if (!node) return res.status(404).json({ error: "Node not found" });

        try {
          const response = await fetchRadarNode(node, "/api/detections");
          return res.json(response.data);
        } catch {
          return res.status(502).json({ error: "Unable to connect to Radar node" });
        }
      } catch (error) {
        console.error("Error fetching node detections:", error);
        return res.status(500).json({ error: "Internal server error" });
      }
    }
  );

  app.get("/api/servers", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    if (!(await checkAdmin(req, "admin.servers.view"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const rawServers = await skyport.application.servers.listAll({
        include: "user,node,cargo,allocation",
      });
      const adaptedServers = await adaptApplicationServersWithContext(db, rawServers);

      return res.json({
        object: "list",
        data: adaptedServers,
        meta: {
          pagination: {
            total: adaptedServers.length,
            count: adaptedServers.length,
            per_page: adaptedServers.length || 25,
            current_page: 1,
            total_pages: 1,
          },
        },
      });
    } catch (error) {
      console.error("Error fetching servers from Skyport:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.get("/api/servers/:id", validate(schemas.serverIdParam, "params"), async (req: Request, res: Response) => {
    if (!(await checkAdmin(req, "admin.servers.view"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const rawServer = await skyport.application.servers.get(String(req.params.id));
      return res.json(await adaptApplicationServerWithContext(db, rawServer));
    } catch (error: unknown) {
      if (extractSkyportError(error).status === 404) {
        return res.status(404).json({ error: "Server not found" });
      }
      console.error("Error fetching server:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.post(
    "/api/servers/:id/suspend",
    validateMultiple({ params: schemas.serverIdParam, body: schemas.serverSuspend }),
    async (req: Request, res: Response) => {
      if (!(await checkAdmin(req, "admin.servers.manage"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const server = await skyport.application.servers.get(String(req.params.id));
        const serverId = String(server.attributes.id);
        const actor = authz.getSessionUser(req as unknown as AuthzRequest);
        const body = (req.body as { reason?: string } | undefined) || {};
        await markServerSuspended(db, serverId, {
          reason: body.reason || "Suspended by administrator",
          suspendedBy: actor?.username || null,
        });

        await skyport.client.servers.power(serverId, "stop").catch(() => {});

        return res.json({ success: true });
      } catch (error: unknown) {
        if (extractSkyportError(error).status === 404) {
          return res.status(404).json({ error: "Server not found" });
        }
        console.error("Error suspending server:", error);
        return res.status(500).json({ error: "Internal server error" });
      }
    }
  );

  app.post("/api/servers/:id/unsuspend", validate(schemas.serverIdParam, "params"), async (req: Request, res: Response) => {
    if (!(await checkAdmin(req, "admin.servers.manage"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      let serverId = String(req.params.id);
      try {
        const server = await skyport.application.servers.get(serverId);
        serverId = String(server.attributes.id);
      } catch (err: unknown) {
        if (extractSkyportError(err).status === 404) {
          await clearServerSuspension(db, serverId);
          return res.json({ success: true });
        }
        throw err;
      }
      await clearServerSuspension(db, serverId);
      return res.json({ success: true });
    } catch (error) {
      console.error("Error unsuspending server:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.get("/api/servers/:id/transfer", validate(schemas.serverIdParam, "params"), async (req: Request, res: Response) => {
    if (!(await checkAdmin(req, "admin.servers.view"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const server = await skyport.application.servers.get(String(req.params.id));
      const activeTransfer = server.attributes.active_transfer ?? null;
      return res.json({
        transferring: Boolean(activeTransfer) || server.attributes.status === "transferring",
        transfer: activeTransfer,
        status: server.attributes.status,
      });
    } catch (error: unknown) {
      const extracted = extractSkyportError(error);
      if (extracted.status === 404) {
        return res.status(404).json({ error: "Server not found" });
      }
      console.error("Error fetching server transfer status:", error);
      return res.status(500).json({ error: extracted.message || "Internal server error" });
    }
  });

  app.post(
    "/api/servers/:id/transfer",
    validateMultiple({ params: schemas.serverIdParam, body: schemas.serverTransfer }),
    async (req: Request, res: Response) => {
      if (!(await checkAdmin(req, "admin.servers.manage"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const body = req.body as { target_node_id: number; target_allocation_id: number };
        const result = await skyport.application.servers.transfer(String(req.params.id), {
          target_node_id: body.target_node_id,
          target_allocation_id: body.target_allocation_id,
        });
        return res.status(202).json(result);
      } catch (error: unknown) {
        const extracted = extractSkyportError(error);
        if (extracted.status >= 400 && extracted.status < 500) {
          return res.status(extracted.status).json({
            error: extracted.message || "Failed to start server transfer",
          });
        }
        console.error("Error starting server transfer:", error);
        return res.status(500).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  app.post("/api/servers/:id/transfer/cancel", validate(schemas.serverIdParam, "params"), async (req: Request, res: Response) => {
    if (!(await checkAdmin(req, "admin.servers.manage"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const result = await skyport.application.servers.cancelTransfer(String(req.params.id));
      return res.json(result);
    } catch (error: unknown) {
      const extracted = extractSkyportError(error);
      if (extracted.status >= 400 && extracted.status < 500) {
        return res.status(extracted.status).json({
          error: extracted.message || "Failed to cancel server transfer",
        });
      }
      console.error("Error cancelling server transfer:", error);
      return res.status(500).json({ error: extracted.message || "Internal server error" });
    }
  });

  app.delete("/api/servers/:id", validate(schemas.serverIdParam, "params"), async (req: Request, res: Response) => {
    if (!(await checkAdmin(req, "admin.servers.delete"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      let serverId = String(req.params.id);
      let skyportOwnerId: number | null = null;
      try {
        const srv = await skyport.application.servers.get(serverId);
        serverId = String(srv.attributes.id);
        skyportOwnerId = srv.attributes.user_id ?? null;
      } catch {
        // Proceed with delete attempt if pre-lookup fails
      }

      await skyport.application.servers.delete(serverId);
      await clearServerSuspension(db, serverId).catch(() => {});

      try {
        await removeServerSubdomains(db, serverId);
      } catch (subdomainError) {
        console.error("Failed to remove server subdomains:", subdomainError);
      }

      await db.serverRenewal.deleteMany({ where: { serverId } }).catch(() => {});
      await db.installedPlugin.deleteMany({ where: { serverId } }).catch(() => {});
      await db.boost.deleteMany({ where: { serverId } }).catch(() => {});

      if (skyportOwnerId) {
        const localOwner = await db.user
          .findUnique({
            where: { skyportId: Number(skyportOwnerId) },
            select: { id: true },
          })
          .catch(() => null);
        if (localOwner) {
          await cache.del(`ptero:user:${localOwner.id}:servers`).catch(() => {});
        }
      }

      return res.json({ success: true });
    } catch (error: unknown) {
      if (extractSkyportError(error).status === 404) {
        return res.status(404).json({ error: "Server not found" });
      }
      console.error("Error deleting server:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // Cargo / Nests endpoints
  app.get("/api/cargo", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    if (!(await checkAdmin(req, "admin.eggs.view"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const cargos = await skyport.application.cargo.listAll({ include_definition: true });
      return res.json({
        object: "list",
        data: cargos,
        meta: {
          pagination: {
            total: cargos.length,
            count: cargos.length,
            per_page: cargos.length || 25,
            current_page: 1,
            total_pages: 1,
          },
        },
      });
    } catch (error) {
      console.error("Error fetching Skyport cargos:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.get("/api/nests", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    if (!(await checkAdmin(req, "admin.eggs.view"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const cargos = await skyport.application.cargo.listAll({ include_definition: false });
      return res.json({
        object: "list",
        data: [
          {
            object: "nest",
            attributes: {
              id: 1,
              name: "Skyport Cargos",
              description: "Flat Skyport Cargo catalog",
              cargo_count: cargos.length,
            },
          },
        ],
        meta: {
          pagination: { total: 1, count: 1, per_page: 25, current_page: 1, total_pages: 1 },
        },
      });
    } catch (error) {
      console.error("Error fetching cargos/nests:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.get("/api/nests/:id/eggs", validate(schemas.idParam, "params"), async (req: Request, res: Response) => {
    if (!(await checkAdmin(req, "admin.eggs.view"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const cargos = await skyport.application.cargo.listAll({ include_definition: true });
      return res.json({
        object: "list",
        data: cargos,
        meta: {
          pagination: {
            total: cargos.length,
            count: cargos.length,
            per_page: cargos.length || 25,
            current_page: 1,
            total_pages: 1,
          },
        },
      });
    } catch (error) {
      console.error("Error fetching cargos:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // Users endpoints
  app.get("/api/users", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    if (!(await checkAdmin(req, "admin.users.view"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const rawUsers = await skyport.application.users.listAll();
      const adapted = rawUsers.map((u) => adaptUser(u));
      return res.json({
        object: "list",
        data: adapted,
        meta: {
          pagination: {
            total: adapted.length,
            count: adapted.length,
            per_page: adapted.length || 25,
            current_page: 1,
            total_pages: 1,
          },
        },
      });
    } catch (error) {
      console.error("Error fetching users:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.get("/api/users/:id", validate(schemas.userIdParam, "params"), async (req: Request, res: Response) => {
    if (!(await checkAdmin(req, "admin.users.view"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const targetUserId = String(req.params.id);
      const [rawUser, rawServers] = await Promise.all([
        skyport.application.users.get(targetUserId),
        skyport.application.servers.listByUser(targetUserId, "node,cargo,allocation"),
      ]);
      const adaptedServers = await adaptApplicationServersWithContext(db, rawServers);
      return res.json(adaptUser(rawUser, adaptedServers));
    } catch (error: unknown) {
      if (extractSkyportError(error).status === 404) {
        return res.status(404).json({ error: "User not found" });
      }
      console.error("Error fetching user:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.post("/api/users", validate(schemas.adminCreateUser), async (req: Request, res: Response) => {
    if (!(await checkAdmin(req, "admin.users.manage"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const { email, name, username, first_name, last_name, password } = req.body as {
        email: string;
        name?: string;
        username?: string;
        first_name?: string;
        last_name?: string;
        password: string;
      };
      const resolvedName =
        (name && String(name).trim()) ||
        [first_name, last_name].filter(Boolean).join(" ").trim() ||
        username ||
        email.split("@")[0];

      const created = await skyport.application.users.create({
        email,
        name: resolvedName,
        password,
        is_admin: false,
      });

      return res.status(201).json(adaptUser(created));
    } catch (error: unknown) {
      const err = extractSkyportError(error);
      if (err.status >= 400 && err.status < 500) {
        return res.status(err.status).json({ error: err.message, message: err.message });
      }
      console.error("Error creating user:", err.message);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.patch(
    "/api/users/:id",
    validateMultiple({ params: schemas.userIdParam, body: schemas.adminUpdateUser }),
    async (req: Request, res: Response) => {
      if (!(await checkAdmin(req, "admin.users.manage"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const authReq = req as unknown as AuthzRequest;
        const targetUserId = String(req.params.id);
        const isCallerRootAdmin = await authz.getAdminStatus(authReq);
        if (!isCallerRootAdmin) {
          const targetUser = await skyport.application.users.get(targetUserId);
          if (targetUser?.attributes?.is_admin === true) {
            return res.status(403).json({ error: "Only root admins may modify root admin accounts" });
          }
        }

        const { email, name, username, first_name, last_name, password, is_admin, root_admin } = req.body as {
          email?: string;
          name?: string;
          username?: string;
          first_name?: string;
          last_name?: string;
          password?: string;
          is_admin?: boolean;
          root_admin?: boolean;
        };
        const payload: UpdateUserPayload = {};
        const composedName =
          (name && String(name).trim()) ||
          [first_name, last_name].filter(Boolean).join(" ").trim() ||
          (username && String(username).trim());

        if (composedName) payload.name = composedName;
        if (email) payload.email = email;
        if (password) payload.password = password;
        if (typeof is_admin === "boolean" || typeof root_admin === "boolean") {
          if (!isCallerRootAdmin) {
            return res.status(403).json({ error: "Only root admins may modify platform admin status" });
          }
          payload.is_admin = typeof is_admin === "boolean" ? is_admin : root_admin;
        }

        const updated = await skyport.application.users.update(targetUserId, payload);
        if (typeof payload.is_admin === "boolean" && authReq.session?.adminStatusCache) {
          delete authReq.session.adminStatusCache;
        }
        return res.json(adaptUser(updated));
      } catch (error: unknown) {
        const err = extractSkyportError(error);
        if (err.status === 404) {
          return res.status(404).json({ error: "User not found" });
        }
        if (err.status >= 400 && err.status < 500) {
          return res.status(err.status).json({ error: err.message, message: err.message });
        }
        console.error("Error updating user:", err.message);
        return res.status(500).json({ error: "Internal server error" });
      }
    }
  );

  app.delete("/api/users/:id", validate(schemas.userIdParam, "params"), async (req: Request, res: Response) => {
    if (!(await checkAdmin(req, "admin.users.manage"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const targetUserId = String(req.params.id);
      const isCallerRootAdmin = await authz.getAdminStatus(req as unknown as AuthzRequest);
      if (!isCallerRootAdmin) {
        const targetUser = await skyport.application.users.get(targetUserId);
        if (targetUser?.attributes?.is_admin === true) {
          return res.status(403).json({ error: "Only root admins may delete root admin accounts" });
        }
      }

      const skyportId = Number(targetUserId);
      const localUser = Number.isSafeInteger(skyportId)
        ? await db.user.findUnique({
            where: { skyportId },
            select: { id: true, username: true, email: true, skyportId: true },
          })
        : null;

      if (!localUser) {
        await skyport.application.users.delete(targetUserId);
        return res.status(204).send();
      }

      const actor = authz.getSessionUser(req as unknown as AuthzRequest);
      const deletion = await deleteUserAccount(req, app, db, localUser, {
        deletedBy: actor?.username || "Unknown",
      });
      if (!deletion.ok) {
        return res.status(deletion.status).json(deletion.body);
      }

      if (actor?.id === localUser.id) {
        req.session.destroy((sessionError: unknown) => {
          if (sessionError) {
            console.error("Session destruction error after account deletion:", sessionError);
          }
          res.clearCookie("connect.sid");
          return res.status(204).send();
        });
        return;
      }

      return res.status(204).send();
    } catch (error: unknown) {
      const err = extractSkyportError(error);
      if (err.status === 404) {
        return res.status(404).json({ error: "User not found" });
      }
      if (err.status >= 400 && err.status < 500) {
        return res.status(err.status).json({ error: err.message, message: err.message });
      }
      console.error("Error deleting user:", err.message);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.get("/api/users/:id/anti-vpn-allowlist", validate(schemas.userIdParam, "params"), async (req: Request, res: Response) => {
    if (!(await checkAdmin(req, "admin.settings.manage"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const user = await resolveLocalUser(String(req.params.id));
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      const entries = await db.antiVpnAllowlist.findMany({
        where: {
          users: {
            some: { userId: user.id },
          },
        },
        include: {
          users: {
            include: {
              user: {
                select: { id: true, username: true, email: true, skyportId: true },
              },
            },
            orderBy: { createdAt: "asc" },
          },
          audits: {
            orderBy: { createdAt: "desc" },
            take: 50,
          },
        },
        orderBy: { updatedAt: "desc" },
      });

      return res.json({ user, entries: entries.map(serializeAntiVpnAllowlistEntry) });
    } catch (error) {
      console.error("Error fetching anti-VPN allowlist:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.post(
    "/api/users/:id/anti-vpn-allowlist",
    adminWriteRateLimit,
    validateMultiple({ params: schemas.userIdParam, body: schemas.adminAntiVpnAllowlistCreate }),
    async (req: Request, res: Response) => {
      if (!(await checkAdmin(req, "admin.settings.manage"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const user = await resolveLocalUser(String(req.params.id));
        if (!user) {
          return res.status(404).json({ error: "User not found" });
        }

        const body = req.body as { ipAddress: string; reason: string };
        const actor = authz.getSessionUser(req as unknown as AuthzRequest);
        const actorIp = getClientIp(req);
        const ipAddress = normalizeIp(body.ipAddress);
        if (!ipAddress) {
          return res.status(400).json({ error: "IP address must be a valid IPv4 or IPv6 address" });
        }

        const entry = await db.$transaction(async (tx) => {
          const existingEntry = await tx.antiVpnAllowlist.findUnique({
            where: { ipAddress },
            include: {
              users: true,
            },
          });

          const allowlist = await tx.antiVpnAllowlist.upsert({
            where: { ipAddress },
            update: {
              reason: body.reason,
            },
            create: {
              ipAddress,
              reason: body.reason,
              createdByUserId: actor?.id || null,
              createdByUsername: actor?.username || null,
            },
          });

          await tx.antiVpnAllowlistUser.upsert({
            where: {
              allowlistId_userId: {
                allowlistId: allowlist.id,
                userId: user.id,
              },
            },
            update: {},
            create: {
              allowlistId: allowlist.id,
              userId: user.id,
            },
          });

          const alreadyLinked = existingEntry?.users?.some((link) => link.userId === user.id) === true;
          await tx.antiVpnAllowlistAudit.create({
            data: {
              allowlistId: allowlist.id,
              action: existingEntry ? (alreadyLinked ? "update" : "link") : "create",
              actorUserId: actor?.id || null,
              actorUsername: actor?.username || null,
              actorIpAddress: actorIp,
              oldValue: existingEntry
                ? JSON.stringify({
                    ipAddress: existingEntry.ipAddress,
                    reason: existingEntry.reason,
                    linkedUserIds: existingEntry.users.map((link) => link.userId),
                  })
                : null,
              newValue: JSON.stringify({
                ipAddress,
                reason: body.reason,
                linkedUserId: user.id,
              }),
            },
          });

          return tx.antiVpnAllowlist.findUnique({
            where: { id: allowlist.id },
            include: {
              users: {
                include: {
                  user: {
                    select: { id: true, username: true, email: true, skyportId: true },
                  },
                },
                orderBy: { createdAt: "asc" },
              },
              audits: {
                orderBy: { createdAt: "desc" },
                take: 50,
              },
            },
          });
        });

        log(
          "anti-vpn allowlist updated",
          `${actor?.username || "staff"} allowed IP ${ipAddress} for ${user.username}: ${body.reason}`
        );

        return res.status(201).json({
          entry: entry ? serializeAntiVpnAllowlistEntry(entry) : null,
        });
      } catch (error) {
        console.error("Error updating anti-VPN allowlist:", error);
        return res.status(500).json({ error: "Internal server error" });
      }
    }
  );

  app.delete(
    "/api/users/:id/anti-vpn-allowlist/:entryId",
    validate(schemas.userAllowlistParam, "params"),
    adminWriteRateLimit,
    async (req: Request, res: Response) => {
      if (!(await checkAdmin(req, "admin.settings.manage"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const user = await resolveLocalUser(String(req.params.id));
        if (!user) {
          return res.status(404).json({ error: "User not found" });
        }

        const actor = authz.getSessionUser(req as unknown as AuthzRequest);
        const actorIp = getClientIp(req);
        const entry = await db.antiVpnAllowlist.findUnique({
          where: { id: String(req.params.entryId) },
          include: { users: true },
        });

        if (!entry || !entry.users.some((link) => link.userId === user.id)) {
          return res.status(404).json({ error: "Allowlist entry not found for this user" });
        }

        await db.$transaction([
          db.antiVpnAllowlistUser.deleteMany({
            where: {
              allowlistId: entry.id,
              userId: user.id,
            },
          }),
          db.antiVpnAllowlistAudit.create({
            data: {
              allowlistId: entry.id,
              action: "unlink",
              actorUserId: actor?.id || null,
              actorUsername: actor?.username || null,
              actorIpAddress: actorIp,
              oldValue: JSON.stringify({
                ipAddress: entry.ipAddress,
                reason: entry.reason,
                linkedUserIds: entry.users.map((link) => link.userId),
              }),
              newValue: JSON.stringify({
                ipAddress: entry.ipAddress,
                unlinkedUserId: user.id,
              }),
            },
          }),
        ]);

        log(
          "anti-vpn allowlist removed",
          `${actor?.username || "staff"} removed IP ${entry.ipAddress} from ${user.username}`
        );

        return res.json({ success: true });
      } catch (error) {
        console.error("Error removing anti-VPN allowlist entry:", error);
        return res.status(500).json({ error: "Internal server error" });
      }
    }
  );

  // Nodes endpoints
  app.get("/api/nodes", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    if (!(await checkAdmin(req, "admin.nodes.view"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const nodes = await skyport.application.nodes.listAll({ include: "location" });
      const adapted = nodes.map((n) => adaptNode(n));
      return res.json({
        object: "list",
        data: adapted,
        meta: {
          pagination: {
            total: adapted.length,
            count: adapted.length,
            per_page: adapted.length || 25,
            current_page: 1,
            total_pages: 1,
          },
        },
      });
    } catch (error) {
      console.error("Error fetching nodes:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.get("/api/nodes/:id", validate(schemas.idParam, "params"), async (req: Request, res: Response) => {
    if (!(await checkAdmin(req, "admin.nodes.view"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const node = await skyport.application.nodes.get(String(req.params.id), "location,allocations");
      return res.json(adaptNode(node));
    } catch (error: unknown) {
      if (extractSkyportError(error).status === 404) {
        return res.status(404).json({ error: "Node not found" });
      }
      console.error("Error fetching node:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // Generate node enrollment configuration token via Skyport Application API
  app.get("/api/nodes/:id/configuration", validate(schemas.idParam, "params"), async (req: Request, res: Response) => {
    if (!(await checkAdmin(req, "admin.nodes.manage"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const tokenRes = await skyport.application.nodes.configurationToken(String(req.params.id));
      return res.json(tokenRes);
    } catch (error: unknown) {
      if (extractSkyportError(error).status === 404) {
        return res.status(404).json({ error: "Node not found" });
      }
      console.error("Error generating node configuration token:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // Get multiple users' coins in bulk (MUST be before /api/users/:id/coins)
  app.get("/api/users/bulk/coins", validate(schemas.bulkUserQuery, "query"), async (req: Request, res: Response) => {
    if (!(await authz.getAdminStatus(req as unknown as AuthzRequest))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const ids = typeof req.query.ids === "string" ? req.query.ids : "";
      if (!ids) {
        return res.status(400).json({ error: "Missing ids parameter" });
      }

      const skyportIds = ids
        .split(",")
        .map((id) => id.trim())
        .filter((id) => id)
        .map((id) => Number.parseInt(id, 10))
        .filter((id) => !Number.isNaN(id));
      if (skyportIds.length === 0) {
        return res.status(400).json({ error: "Invalid ids parameter" });
      }

      const users = await db.user.findMany({
        where: { skyportId: { in: skyportIds } },
        select: { skyportId: true, coins: true },
      });

      const results: Record<number, number> = {};
      for (const user of users) {
        if (user.skyportId !== null) {
          results[user.skyportId] = user.coins;
        }
      }

      return res.json(results);
    } catch (error) {
      console.error("Error fetching bulk user coins:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // Get multiple users' resources in bulk (MUST be before /api/users/:id/resources)
  app.get("/api/users/bulk/resources", validate(schemas.bulkUserQuery, "query"), async (req: Request, res: Response) => {
    if (!(await authz.getAdminStatus(req as unknown as AuthzRequest))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const ids = typeof req.query.ids === "string" ? req.query.ids : "";
      if (!ids) {
        return res.status(400).json({ error: "Missing ids parameter" });
      }

      const skyportIds = ids
        .split(",")
        .map((id) => id.trim())
        .filter((id) => id)
        .map((id) => Number.parseInt(id, 10))
        .filter((id) => !Number.isNaN(id));
      if (skyportIds.length === 0) {
        return res.status(400).json({ error: "Invalid ids parameter" });
      }

      const users = await db.user.findMany({
        where: { skyportId: { in: skyportIds } },
        select: { skyportId: true, extraRam: true, extraDisk: true, extraCpu: true, extraServers: true },
      });

      const results: Record<number, { ram: number; disk: number; cpu: number; servers: number }> = {};
      for (const user of users) {
        if (user.skyportId !== null) {
          results[user.skyportId] = {
            ram: user.extraRam,
            disk: user.extraDisk,
            cpu: user.extraCpu,
            servers: user.extraServers,
          };
        }
      }

      return res.json(results);
    } catch (error) {
      console.error("Error fetching bulk user resources:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.get("/api/users/bulk/ban-status", validate(schemas.bulkUserQuery, "query"), async (req: Request, res: Response) => {
    if (!(await authz.getAdminStatus(req as unknown as AuthzRequest))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const ids = typeof req.query.ids === "string" ? req.query.ids : "";
      if (!ids) {
        return res.status(400).json({ error: "Missing ids parameter" });
      }

      const skyportIds = ids
        .split(",")
        .map((id) => id.trim())
        .filter((id) => id)
        .map((id) => Number.parseInt(id, 10))
        .filter((id) => !Number.isNaN(id));

      if (skyportIds.length === 0) {
        return res.status(400).json({ error: "Invalid ids parameter" });
      }

      const users = await db.user.findMany({
        where: { skyportId: { in: skyportIds } },
        select: banUserSelect,
      });

      const results: Record<number, ReturnType<typeof serializeBanState>> = {};
      for (const skyportId of skyportIds) {
        results[skyportId] = serializeBanState(null);
      }

      for (const user of users) {
        if (user.skyportId != null) {
          results[user.skyportId] = serializeBanState(user);
        }
      }

      return res.json(results);
    } catch (error) {
      console.error("Error fetching bulk ban status:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // Get discord ID map for all users (used for admin search by discord ID)
  app.get("/api/users/bulk/discord-ids", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    if (!(await authz.getAdminStatus(req as unknown as AuthzRequest))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const users = await db.user.findMany({
        where: { discordId: { not: null }, skyportId: { not: null } },
        select: { skyportId: true, discordId: true },
      });

      const results: Record<number, string | null> = {};
      for (const user of users) {
        if (user.skyportId !== null) {
          results[user.skyportId] = user.discordId;
        }
      }

      return res.json(results);
    } catch (error) {
      console.error("Error fetching bulk discord IDs:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.get(
    "/api/users/alt-conflict/inspect",
    validate(schemas.adminAltConflictInspectQuery, "query"),
    async (req: Request, res: Response) => {
      if (!(await checkAdmin(req, "admin.users.view"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const { query, altQuery } = req.query as { query: string; altQuery?: string };
        const result = await inspectAltConflict(db, query, altQuery);
        return res.json(result);
      } catch (error) {
        console.error("Error inspecting alt conflict:", error);
        return res.status(500).json({ error: "Internal server error" });
      }
    }
  );

  app.post(
    "/api/users/alt-conflict/resolve",
    adminWriteRateLimit,
    validate(schemas.adminResolveAltConflict),
    async (req: Request, res: Response) => {
      if (!(await authz.hasPermission(req as unknown as AuthzRequest, "admin.users.ban"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const body = req.body as {
          keepIdentifier: string;
          banIdentifier: string;
          banReason?: string;
          clearIpHistory?: boolean;
          allowlistIp?: boolean;
          ipAddress?: string;
        };

        if (
          body.allowlistIp === true &&
          !(await checkAdmin(req, "admin.settings.manage"))
        ) {
          return res.status(403).json({
            error: "Modifying anti-VPN allowlist requires admin.settings.manage permission",
          });
        }

        const actor = authz.getSessionUser(req as unknown as AuthzRequest);
        const actorIp = getClientIp(req);

        const result = await resolveAltConflict(db, {
          keepIdentifier: body.keepIdentifier,
          banIdentifier: body.banIdentifier,
          banReason: body.banReason,
          clearIpHistory: body.clearIpHistory,
          allowlistIp: body.allowlistIp,
          ipAddress: body.ipAddress,
          actor,
          actorIp,
          authorizeTarget: async (user) => {
            const banDenial = await getRootTargetBanDenial(req, user.skyportId);
            if (banDenial) {
              throw new AltResolutionError(403, banDenial);
            }
          },
        });

        if (result.bannedUser.skyportId) {
          await skyport.application.users
            .suspend(result.bannedUser.skyportId)
            .catch((err: unknown) => {
              console.warn(
                `[Skyport] Could not suspend alt user #${result.bannedUser.skyportId} on alt resolution:`,
                extractSkyportError(err).message
              );
            });
        }

        if (result.keptUser.skyportId) {
          await skyport.application.users
            .unsuspend(result.keptUser.skyportId)
            .catch((err: unknown) => {
              console.warn(
                `[Skyport] Could not unsuspend kept user #${result.keptUser.skyportId} on alt resolution:`,
                extractSkyportError(err).message
              );
            });
        }

        const appWithAfk = app as ExpressWithAfk;
        if (appWithAfk.afkManager) {
          appWithAfk.afkManager.disconnectUser(result.bannedUser.id, "banned");
        }

        log(
          "alt conflict resolved",
          `${actor?.username || "staff"} kept ${result.keptUser.username} (${result.keptUser.id}) unbanned, banned alt ${result.bannedUser.username} (${result.bannedUser.id}), cleared ${result.clearedIpCount} IP row(s), transferred ${result.transferredIps.length} IP(s)`
        );

        return res.json({
          success: true,
          keptUser: {
            id: result.keptUser.id,
            username: result.keptUser.username,
            email: result.keptUser.email,
            discordId: result.keptUser.discordId,
            skyportId: result.keptUser.skyportId,
            ...serializeBanState(result.keptUser),
          },
          bannedUser: {
            id: result.bannedUser.id,
            username: result.bannedUser.username,
            email: result.bannedUser.email,
            discordId: result.bannedUser.discordId,
            skyportId: result.bannedUser.skyportId,
            ...serializeBanState(result.bannedUser),
          },
          clearedIpCount: result.clearedIpCount,
          transferredIps: result.transferredIps,
          allowlistedIp: result.allowlistedIp,
        });
      } catch (error: unknown) {
        if (error instanceof AltResolutionError) {
          return res.status(error.status).json({ error: error.message });
        }
        console.error("Error resolving alt conflict:", error);
        return res.status(500).json({ error: "Internal server error" });
      }
    }
  );

  app.get("/api/users/:id/ban", validate(schemas.userIdParam, "params"), async (req: Request, res: Response) => {
    if (!(await authz.getAdminStatus(req as unknown as AuthzRequest))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const user = await resolveLocalUser(String(req.params.id));
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      return res.json({
        userId: user.id,
        username: user.username,
        ...serializeBanState(user),
      });
    } catch (error) {
      console.error("Error fetching user ban state:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.post(
    "/api/users/:id/ban",
    adminWriteRateLimit,
    validateMultiple({ params: schemas.userIdParam, body: schemas.adminBanUser }),
    async (req: Request, res: Response) => {
      if (!(await authz.hasPermission(req as unknown as AuthzRequest, "admin.users.ban"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const actor = authz.getSessionUser(req as unknown as AuthzRequest);
        const user = await resolveLocalUser(String(req.params.id));
        if (!user) {
          return res.status(404).json({ error: "User not found" });
        }

        if (user.id === actor?.id) {
          return res.status(400).json({ error: "You cannot ban your own account" });
        }

        const banDenial = await getRootTargetBanDenial(req, user.skyportId);
        if (banDenial) {
          return res.status(403).json({ error: banDenial });
        }

        const body = req.body as { reason: string };
        const updatedUser = await db.user.update({
          where: { id: user.id },
          data: {
            isBanned: true,
            banReason: body.reason,
            bannedAt: new Date(),
            bannedByUserId: actor?.id || null,
            bannedByUsername: actor?.username || null,
          },
          select: banUserSelect,
        });

        if (user.skyportId) {
          await skyport.application.users.suspend(user.skyportId).catch((err: unknown) => {
            console.warn(
              `[Skyport] Could not suspend user #${user.skyportId} on ban:`,
              extractSkyportError(err).message
            );
          });
        }

        await db.notification.create({
          data: {
            userId: user.id,
            action: "user:ban",
            name: `Account banned by ${actor?.username || "staff"}`,
          },
        });

        log("user banned", `${actor?.username || "staff"} banned ${updatedUser.username}: ${body.reason}`);

        const appWithAfk = app as ExpressWithAfk;
        if (appWithAfk.afkManager) {
          appWithAfk.afkManager.disconnectUser(user.id, "banned");
        }

        return res.json({
          success: true,
          userId: updatedUser.id,
          username: updatedUser.username,
          ...serializeBanState(updatedUser),
        });
      } catch (error) {
        console.error("Error banning user:", error);
        return res.status(500).json({ error: "Internal server error" });
      }
    }
  );

  app.delete(
    "/api/users/:id/ban",
    validate(schemas.userIdParam, "params"),
    adminWriteRateLimit,
    async (req: Request, res: Response) => {
      if (!(await authz.hasPermission(req as unknown as AuthzRequest, "admin.users.ban"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const actor = authz.getSessionUser(req as unknown as AuthzRequest);
        const user = await resolveLocalUser(String(req.params.id));
        if (!user) {
          return res.status(404).json({ error: "User not found" });
        }

        const banDenial = await getRootTargetBanDenial(req, user.skyportId);
        if (banDenial) {
          return res.status(403).json({ error: banDenial });
        }

        const updatedUser = await db.user.update({
          where: { id: user.id },
          data: {
            isBanned: false,
            banReason: null,
            bannedAt: null,
            bannedByUserId: null,
            bannedByUsername: null,
          },
          select: banUserSelect,
        });

        if (user.skyportId) {
          await skyport.application.users.unsuspend(user.skyportId).catch((err: unknown) => {
            console.warn(
              `[Skyport] Could not unsuspend user #${user.skyportId} on unban:`,
              extractSkyportError(err).message
            );
          });
        }

        // Clear the unbanned user's own IP history to prevent immediate self-conflicts
        await db.ipHistory.deleteMany({
          where: user.discordId
            ? { OR: [{ userId: user.id }, { discordId: user.discordId }] }
            : { userId: user.id },
        });

        await db.notification.create({
          data: {
            userId: user.id,
            action: "user:unban",
            name: `Account unbanned by ${actor?.username || "staff"}`,
          },
        });

        log("user unbanned", `${actor?.username || "staff"} unbanned ${updatedUser.username}`);

        return res.json({
          success: true,
          userId: updatedUser.id,
          username: updatedUser.username,
          ...serializeBanState(updatedUser),
        });
      } catch (error) {
        console.error("Error unbanning user:", error);
        return res.status(500).json({ error: "Internal server error" });
      }
    }
  );

  // Get user coins
  app.get("/api/users/:id/coins", validate(schemas.userIdParam, "params"), async (req: Request, res: Response) => {
    if (!(await authz.getAdminStatus(req as unknown as AuthzRequest))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const targetId = String(req.params.id);
      const parsedId = Number.parseInt(targetId, 10);
      const user = await db.user.findFirst({
        where: Number.isNaN(parsedId)
          ? { id: targetId }
          : { OR: [{ id: targetId }, { skyportId: parsedId }] },
        select: { coins: true },
      });

      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      return res.json({ coins: user.coins });
    } catch (error) {
      console.error("Error fetching user coins:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  // Get user resources
  app.get("/api/users/:id/resources", validate(schemas.userIdParam, "params"), async (req: Request, res: Response) => {
    if (!(await authz.getAdminStatus(req as unknown as AuthzRequest))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const targetId = String(req.params.id);
      const parsedId = Number.parseInt(targetId, 10);
      const user = await db.user.findFirst({
        where: Number.isNaN(parsedId)
          ? { id: targetId }
          : { OR: [{ id: targetId }, { skyportId: parsedId }] },
        select: { extraRam: true, extraDisk: true, extraCpu: true, extraServers: true },
      });

      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      return res.json({
        ram: user.extraRam,
        disk: user.extraDisk,
        cpu: user.extraCpu,
        servers: user.extraServers,
      });
    } catch (error) {
      console.error("Error fetching user resources:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.post(
    "/api/users/:id/addcoins/:coins",
    validateMultiple({ params: schemas.userAddCoinsParam, body: schemas.emptyPayload }),
    adminWriteRateLimit,
    async (req: Request, res: Response) => {
      if (!(await authz.hasPermission(req as unknown as AuthzRequest, "admin.users.manage"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const targetId = String(req.params.id);
        const parsedId = Number.parseInt(targetId, 10);
        const user = await db.user.findFirst({
          where: Number.isNaN(parsedId)
            ? { id: targetId }
            : { OR: [{ id: targetId }, { skyportId: parsedId }] },
        });

        if (!user) {
          return res.status(404).json({ error: "User not found" });
        }

        const coinsToAdd = Number.parseInt(String(req.params.coins), 10);
        if (Number.isNaN(coinsToAdd) || coinsToAdd < 0 || coinsToAdd > 999999999999999) {
          return res.status(400).json({ error: "Invalid coin amount" });
        }

        const updatedUser = await db.user.update({
          where: { id: user.id },
          data: { coins: { increment: coinsToAdd } },
        });

        return res.json({ success: true, coins: updatedUser.coins });
      } catch (error) {
        console.error("Error updating user coins:", error);
        return res.status(500).json({ error: "Internal server error" });
      }
    }
  );

  // Update user coins
  app.patch(
    "/api/users/:id/coins",
    adminWriteRateLimit,
    validateMultiple({ params: schemas.userIdParam, body: schemas.adminSetCoins }),
    async (req: Request, res: Response) => {
      if (!(await authz.hasPermission(req as unknown as AuthzRequest, "admin.users.manage"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const targetId = String(req.params.id);
        const parsedId = Number.parseInt(targetId, 10);
        const user = await db.user.findFirst({
          where: Number.isNaN(parsedId)
            ? { id: targetId }
            : { OR: [{ id: targetId }, { skyportId: parsedId }] },
        });

        if (!user) {
          return res.status(404).json({ error: "User not found" });
        }

        const { coins } = req.body as { coins: number };
        await db.user.update({
          where: { id: user.id },
          data: { coins },
        });

        const actor = authz.getSessionUser(req as unknown as AuthzRequest)?.username || "Admin";
        log("coins updated", `${actor} updated coins to ${coins} for user ID ${user.id}`);

        return res.json({ success: true, coins });
      } catch (error) {
        console.error("Error updating user coins:", error);
        return res.status(500).json({ error: "Internal server error" });
      }
    }
  );

  // Update user resources
  app.patch(
    "/api/users/:id/resources",
    adminWriteRateLimit,
    validateMultiple({ params: schemas.userIdParam, body: schemas.adminSetResources }),
    async (req: Request, res: Response) => {
      if (!(await authz.hasPermission(req as unknown as AuthzRequest, "admin.users.manage"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const targetId = String(req.params.id);
        const parsedId = Number.parseInt(targetId, 10);
        const user = await db.user.findFirst({
          where: Number.isNaN(parsedId)
            ? { id: targetId }
            : { OR: [{ id: targetId }, { skyportId: parsedId }] },
        });

        if (!user) {
          return res.status(404).json({ error: "User not found" });
        }

        const resources = req.body as {
          ram: number;
          disk: number;
          cpu: number;
          servers: number;
        };
        await db.user.update({
          where: { id: user.id },
          data: {
            extraRam: resources.ram,
            extraDisk: resources.disk,
            extraCpu: resources.cpu,
            extraServers: resources.servers,
          },
        });

        await suspendIfNeeded(user.id, settings, db);

        const actor = authz.getSessionUser(req as unknown as AuthzRequest)?.username || "Admin";
        log("resources updated", `${actor} updated resources for user ID ${user.id}`);

        return res.json({ success: true, ...resources });
      } catch (error) {
        console.error("Error updating user resources:", error);
        return res.status(500).json({ error: "Internal server error" });
      }
    }
  );

  // Config management endpoints
  app.get("/api/config/raw", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    if (!(await authz.getAdminStatus(req as unknown as AuthzRequest))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const configPath = path.join(process.cwd(), "config.toml");
      const configContent = await fs.readFile(configPath, "utf8");
      return res.type("text/plain").send(configContent);
    } catch (error) {
      console.error("Error reading config:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.post(
    "/api/config/raw",
    express.text({ limit: "5mb", type: "*/*" }),
    validate(schemas.rawConfigText),
    async (req: Request, res: Response) => {
      if (!(await authz.getAdminStatus(req as unknown as AuthzRequest))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const rawText = typeof req.body === "string" ? req.body : String(req.body ?? "");
        let parsedConfig: ParsedTomlConfig;
        try {
          parsedConfig = TOML.parse(rawText) as ParsedTomlConfig;
        } catch (parseError: unknown) {
          const errObj = parseError as { message?: string; line?: number; column?: number };
          return res.status(400).json({
            error: "Invalid TOML syntax",
            details: errObj.message || getErrorMessage(parseError),
            line: errObj.line,
            column: errObj.column,
          });
        }

        const hasWebsiteDomain = Boolean(parsedConfig?.website?.domain);
        const hasPanelDomain = Boolean(
          parsedConfig?.skyport?.domain || parsedConfig?.pterodactyl?.domain
        );
        const hasPanelKey = Boolean(
          parsedConfig?.skyport?.application_key ||
            parsedConfig?.skyport?.key ||
            parsedConfig?.pterodactyl?.key
        );

        if (!hasWebsiteDomain) {
          return res.status(400).json({
            error: "Missing required configuration",
            details: "Required key 'website.domain' is missing or empty",
          });
        }
        if (!hasPanelDomain) {
          return res.status(400).json({
            error: "Missing required configuration",
            details: "Required key 'skyport.domain' is missing or empty",
          });
        }
        if (!hasPanelKey) {
          return res.status(400).json({
            error: "Missing required configuration",
            details: "Required key 'skyport.application_key' is missing or empty",
          });
        }

        const configPath = path.join(process.cwd(), "config.toml");
        const backupPath = path.join(process.cwd(), "backups", `config-${Date.now()}.toml`);

        await fs.mkdir(path.join(process.cwd(), "backups"), { recursive: true });
        await fs.copyFile(configPath, backupPath);
        await fs.writeFile(configPath, rawText, "utf8");

        configNeedsReboot = true;

        const actor = authz.getSessionUser(req as unknown as AuthzRequest)?.username || "Admin";
        log("config updated", `${actor} updated dashboard configuration`);

        return res.json({ success: true, backup: backupPath });
      } catch (error) {
        console.error("Error updating config:", error);
        return res.status(500).json({ error: "Internal server error" });
      }
    }
  );

  // Platform Statistics endpoint - accessible to all authenticated users
  app.get("/api/stats", validate(schemas.emptyPayload, "query"), async (req: Request, res: Response) => {
    if (!authz.hasPanelSession(req as unknown as AuthzRequest)) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    try {
      const [overviewRes, enabledLocations] = await Promise.all([
        skyport.application.overview(),
        db.locationConfig.count({ where: { enabled: true } }),
      ]);

      const counts = overviewRes?.attributes?.counts || {
        users: 0,
        servers: 0,
        nodes: 0,
        locations: 0,
      };
      return res.json({
        totalUsers: counts.users || 0,
        totalServers: counts.servers || 0,
        totalNodes: counts.nodes || 0,
        totalLocations: enabledLocations || counts.locations || 0,
      });
    } catch (error) {
      console.error("Error fetching platform stats:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });
}

// Utility function to check and handle over-resource server suspension
export async function suspendIfNeeded(
  userId: string,
  adminSettings: AdminSettings,
  db: PrismaClient
): Promise<void> {
  if (!adminSettings?.api?.client?.allow?.overresourcessuspend) {
    return;
  }

  const user = await db.user.findUnique({
    where: { id: userId },
    select: {
      skyportId: true,
      packageName: true,
      extraRam: true,
      extraDisk: true,
      extraCpu: true,
      extraServers: true,
    },
  });

  if (!user || !user.skyportId) return;

  try {
    const servers = await skyport.application.servers.listByUser(user.skyportId);

    const usage = servers.reduce(
      (acc, server) => ({
        ram: acc.ram + (server.attributes.memory_mib || 0),
        disk: acc.disk + (server.attributes.disk_mib || 0),
        cpu: acc.cpu + (server.attributes.cpu_limit || 0),
      }),
      { ram: 0, disk: 0, cpu: 0 }
    );

    const packageKey = user.packageName || adminSettings.api?.client?.packages?.default || "default";
    const pkg = adminSettings.api?.client?.packages?.list?.[packageKey];
    if (!pkg) return;

    const extra = {
      ram: user.extraRam,
      disk: user.extraDisk,
      cpu: user.extraCpu,
      servers: user.extraServers,
    };

    const isOverLimit =
      usage.ram > pkg.ram + extra.ram ||
      usage.disk > pkg.disk + extra.disk ||
      usage.cpu > pkg.cpu + extra.cpu ||
      servers.length > pkg.servers + extra.servers;

    for (const server of servers) {
      const serverId = String(server.attributes.id);
      if (isOverLimit) {
        await markServerOverLimit(db, serverId);
        await skyport.client.servers.power(serverId, "stop").catch(() => {});
      } else {
        await clearOverLimitSuspension(db, serverId);
      }
    }
  } catch (error) {
    console.error("Error in suspendIfNeeded:", error);
  }
}

export { suspendIfNeeded as suspend };
export default { HeliactylModule, load, suspend: suspendIfNeeded };
