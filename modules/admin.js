const express = require("express");
const { spawn } = require("child_process");
const { exec } = require("child_process");
const axios = require("axios");
const path = require("path");
const fs = require("fs").promises;
const dns = require("dns").promises;
const net = require("net");
const TOML = require("@iarna/toml");
const log = require("../handlers/log.js");
const cache = require("../handlers/cache.js");
const loadConfig = require("../handlers/config.js");
const settings = loadConfig("./config.toml");
const {
  validate,
  validateMultiple,
  schemas,
  isSafeRadarHost,
  isBlockedIp,
} = require("../handlers/validate");
const { adminWriteRateLimit } = require("../handlers/rateLimit");
const createAuthz = require("../handlers/authz");
const { getSftpIpMode, setSftpIpMode } = require("../handlers/sftp");
const { removeServerSubdomains } = require("./server/subdomains.js");
const { getClientIp, normalizeIp } = require("../handlers/antiVpnAllowlist");
const {
  markServerSuspended,
  clearServerSuspension,
} = require("../handlers/suspensions");
const {
  skyport,
  adaptApplicationServersWithContext,
  adaptApplicationServerWithContext,
  adaptUser,
  adaptNode,
  extractSkyportError,
} = require("../handlers/skyportRuntime");

const HeliactylModule = {
  name: "Admin",
  version: "1.2.1",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Administrative API module integrated with Skyport Panel v1",
  author: {
    name: "Matt James",
    email: "me@ether.pizza",
    url: "https://ether.pizza",
  },
  contributors: [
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

/* Module */
module.exports.HeliactylModule = HeliactylModule;
module.exports.load = async function (app, db) {
  let configNeedsReboot = false;
  const authz = createAuthz(db);
  const checkAdmin = (req, requiredPerm) => {
    return authz.hasPermission(req, requiredPerm || "admin.access");
  };
  const banUserSelect = {
    id: true,
    username: true,
    email: true,
    skyportId: true,
    isBanned: true,
    banReason: true,
    bannedAt: true,
    bannedByUserId: true,
    bannedByUsername: true,
  };

  const serializeBanState = (user) => ({
    isBanned: user?.isBanned === true,
    reason: user?.banReason || null,
    bannedAt: user?.bannedAt || null,
    bannedByUserId: user?.bannedByUserId || null,
    bannedByUsername: user?.bannedByUsername || null,
  });

  const resolveLocalUser = async (userIdParam) => {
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

  const serializeAntiVpnAllowlistEntry = (entry) => ({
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
      oldValue: audit.oldValue ? JSON.parse(audit.oldValue) : null,
      newValue: audit.newValue ? JSON.parse(audit.newValue) : null,
      createdAt: audit.createdAt,
    })),
  });

  // New /api/admin endpoint
  app.get("/api/admin", validate(schemas.emptyPayload, "query"), async (req, res) => {
    const userPerms = await authz.getUserPermissions(req);
    const hasAdmin = await checkAdmin(req);
    res.json({
      admin: hasAdmin,
      isRootAdmin: userPerms.isRootAdmin,
      permissions: userPerms.permissions,
      roles: userPerms.roles
    });
  });

  // Update dashboard name
  app.patch("/api/config/name", validate(schemas.configName), async (req, res) => {
    if (!await checkAdmin(req, 'admin.settings.manage')) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const { name } = req.body;

      // Read the current config
      const configPath = path.join(process.cwd(), 'config.toml');
      const configContent = await fs.readFile(configPath, 'utf8');

      // Parse TOML
      const parsedConfig = TOML.parse(configContent);

      // Update name
      parsedConfig.website = parsedConfig.website || {};
      parsedConfig.website.name = name;

      // Convert back to TOML and write
      const updatedConfigContent = TOML.stringify(parsedConfig);
      await fs.writeFile(configPath, updatedConfigContent, 'utf8');

      // Mark that config needs reboot
      configNeedsReboot = true;

      log(
        "config updated",
        `${req.session.userinfo.username} updated the dashboard name to "${name}".`
      );

      res.json({
        success: true,
        message: "Dashboard name updated successfully"
      });
    } catch (error) {
      console.error("Error updating dashboard name:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Update dashboard logo
  app.patch("/api/config/logo", validate(schemas.configLogo), async (req, res) => {
    if (!await checkAdmin(req, 'admin.settings.manage')) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const { logo } = req.body;

      // Read the current config
      const configPath = path.join(process.cwd(), 'config.toml');
      const configContent = await fs.readFile(configPath, 'utf8');

      // Parse TOML
      const parsedConfig = TOML.parse(configContent);

      // Update logo
      parsedConfig.website = parsedConfig.website || {};
      parsedConfig.website.logo = logo;

      // Convert back to TOML and write
      const updatedConfigContent = TOML.stringify(parsedConfig);
      await fs.writeFile(configPath, updatedConfigContent, 'utf8');

      // Mark that config needs reboot
      configNeedsReboot = true;

      log(
        "config updated",
        `${req.session.userinfo.username} updated the dashboard logo.`
      );

      res.json({
        success: true,
        message: "Dashboard logo updated successfully"
      });
    } catch (error) {
      console.error("Error updating dashboard logo:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Rebuild panel
  app.post("/api/panel/rebuild", validate(schemas.emptyPayload), async (req, res) => {
    if (!await checkAdmin(req, 'admin.settings.manage')) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {

      // Path to the panel directory
      const panelPath = path.join(process.cwd(), '..', 'panel');

      // Send immediate response
      res.json({
        success: true,
        message: "Panel rebuild initiated"
      });

      // Execute rebuild in a child process
      const buildProcess = exec('npm run build', {
        cwd: panelPath
      }, (error, stdout, stderr) => {
        if (error) {
          console.error(`Panel rebuild error: ${error}`);
          log(
            "panel rebuild failed",
            `${req.session.userinfo.username} attempted to rebuild the panel but encountered an error.`
          );
          return;
        }

        log(
          "panel rebuilt",
          `${req.session.userinfo.username} successfully rebuilt the panel.`
        );
        if (stderr) console.error(`Panel rebuild stderr: ${stderr}`);
      });
    } catch (error) {
      console.error("Error initiating panel rebuild:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Get config backups
  app.get("/api/config/backups", validate(schemas.emptyPayload, "query"), async (req, res) => {
    if (!(await authz.getAdminStatus(req))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const backupsDir = path.join(process.cwd(), 'backups');
      await fs.mkdir(backupsDir, { recursive: true });

      const files = await fs.readdir(backupsDir);
      const backups = files
        .filter(file => file.startsWith('config-') && file.endsWith('.toml'))
        .map(file => ({
          name: file,
          timestamp: parseInt(file.replace('config-', '').replace('.toml', '')),
          path: path.join('backups', file)
        }))
        .sort((a, b) => b.timestamp - a.timestamp);

      res.json(backups);
    } catch (error) {
      console.error("Error getting backups:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.get("/api/config", validate(schemas.emptyPayload, "query"), async (req, res) => {
    if (!(await authz.getAdminStatus(req))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const config = await loadConfig("./config.toml");
      res.json(config);
    } catch (error) {
      console.error("Error fetching config:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.get("/api/settings/sftp", validate(schemas.emptyPayload, "query"), async (req, res) => {
    if (!await checkAdmin(req, 'admin.settings.manage')) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const mode = await getSftpIpMode(db);
      res.json({ mode });
    } catch (error) {
      console.error("Error fetching SFTP settings:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.patch("/api/settings/sftp", adminWriteRateLimit, validate(schemas.configSftpMode), async (req, res) => {
    if (!await checkAdmin(req, 'admin.settings.manage')) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const mode = await setSftpIpMode(db, req.body.mode);
      await cache.invalidateAllUserServers();

      log(
        "sftp config updated",
        `${req.session.userinfo.username} updated the SFTP IP mode to "${mode}".`
      );

      res.json({
        success: true,
        mode,
      });
    } catch (error) {
      console.error("Error updating SFTP settings:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Get specific backup
  app.get("/api/config/backups/:file", validate(schemas.fileParam, "params"), async (req, res) => {
    if (!(await authz.getAdminStatus(req))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const fileName = path.basename(String(req.params.file || ''));
      if (!/^config-\d+\.toml$/.test(fileName)) {
        return res.status(400).json({ error: "Invalid backup filename" });
      }
      const backupPath = path.join(process.cwd(), 'backups', fileName);

      const content = await fs.readFile(backupPath, 'utf8');
      res.type('text/plain').send(content);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return res.status(404).json({ error: "Backup file not found" });
      }
      console.error("Error reading backup:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Restore from backup
  app.post("/api/config/backups/:file/restore", validate(schemas.fileParam, 'params'), async (req, res) => {
    if (!(await authz.getAdminStatus(req))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const fileName = path.basename(String(req.params.file || ''));
      if (!/^config-\d+\.toml$/.test(fileName)) {
        return res.status(400).json({ error: "Invalid backup filename" });
      }
      const backupPath = path.join(process.cwd(), 'backups', fileName);
      const configPath = path.join(process.cwd(), 'config.toml');

      // Verify backup exists and is valid TOML
      const backupContent = await fs.readFile(backupPath, 'utf8');
      try {
        TOML.parse(backupContent);
      } catch (e) {
        return res.status(400).json({ error: "Invalid TOML in backup file" });
      }

      // Create backup of current config before restore
      const newBackupPath = path.join(process.cwd(), 'backups', `config-${Date.now()}.toml`);
      await fs.copyFile(configPath, newBackupPath);

      // Restore from backup
      await fs.copyFile(backupPath, configPath);

      // Mark that config needs reboot
      configNeedsReboot = true;

      log(
        "config restored",
        `${req.session.userinfo.username} restored the dashboard configuration from backup: ${fileName}`
      );

      res.json({
        success: true,
        message: "Configuration restored successfully",
        newBackup: newBackupPath
      });
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return res.status(404).json({ error: "Backup file not found" });
      }
      console.error("Error restoring backup:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Delete backup
  app.delete("/api/config/backups/:file", validate(schemas.fileParam, 'params'), async (req, res) => {
    if (!(await authz.getAdminStatus(req))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const fileName = path.basename(String(req.params.file || ''));
      if (!/^config-\d+\.toml$/.test(fileName)) {
        return res.status(400).json({ error: "Invalid backup filename" });
      }
      const backupPath = path.join(process.cwd(), 'backups', fileName);

      // Verify backup exists
      try {
        await fs.access(backupPath);
      } catch (e) {
        return res.status(404).json({ error: "Backup file not found" });
      }

      // Delete backup
      await fs.unlink(backupPath);

      log(
        "backup deleted",
        `${req.session.userinfo.username} deleted a configuration backup: ${fileName}`
      );

      res.json({
        success: true,
        message: "Backup deleted successfully"
      });
    } catch (error) {
      console.error("Error deleting backup:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Check if reboot is needed
  app.get("/api/reboot/status", validate(schemas.emptyPayload, "query"), async (req, res) => {
    if (!(await checkAdmin(req, 'admin.settings.manage'))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      res.json({
        needsReboot: configNeedsReboot
      });
    } catch (error) {
      console.error("Error checking reboot status:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Improved reboot endpoint
  app.post("/api/reboot", validate(schemas.emptyPayload), async (req, res) => {
    if (!(await checkAdmin(req, 'admin.settings.manage'))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      log(
        "dashboard reboot",
        `${req.session.userinfo.username} initiated a dashboard reboot.`
      );

      // Send response before reboot
      res.json({ success: true, message: "Initiating dashboard reboot" });

      // Reset the reboot flag
      configNeedsReboot = false;

      // Schedule the restart after response is sent
      setTimeout(() => {
        // Kill all child processes
        if (global.tailwindProcess) {
          global.tailwindProcess.kill();
        }

        // Close the database connection
        if (db && typeof db.close === 'function') {
          db.close();
        }

        // Close the Express server
        if (global.server) {
          global.server.close();
        }

        // Get the current process's PID
        const oldPid = process.pid;

        // Spawn a new process
        const scriptPath = path.join(process.cwd(), 'app.js');
        const child = spawn('bun', [scriptPath], {
          detached: true,
          stdio: 'inherit',
          env: { ...process.env, REBOOT_OLD_PID: oldPid }
        });

        // Unref child to allow old process to exit
        child.unref();

        // Kill the old process and any remaining children
        process.kill(oldPid);
      }, 1000);

    } catch (error) {
      console.error("Error initiating reboot:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  async function assertSafeRadarTarget(fqdn, port) {
    const trimmedHost = typeof fqdn === "string" ? fqdn.trim() : "";
    const parsedPort = Number(port);
    if (!isSafeRadarHost(trimmedHost)) {
      throw new Error("Invalid or disallowed Radar node FQDN");
    }
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      throw new Error("Invalid Radar node port");
    }
    if (net.isIP(trimmedHost) === 0) {
      const addresses = await dns.lookup(trimmedHost, { all: true });
      if (!addresses || addresses.length === 0 || addresses.some((a) => isBlockedIp(a.address))) {
        throw new Error("Radar node FQDN resolves to a disallowed IP address");
      }
    }
    const formattedHost = net.isIPv6(trimmedHost) ? `[${trimmedHost}]` : trimmedHost;
    return `http://${formattedHost}:${parsedPort}`;
  }

  async function fetchRadarNode(node, endpointPath) {
    const baseUrl = await assertSafeRadarTarget(node.fqdn, node.port);
    return axios.get(`${baseUrl}${endpointPath}`, {
      timeout: 5000,
      maxRedirects: 0,
    });
  }

  app.get("/api/radar/nodes", validate(schemas.emptyPayload, "query"), async (req, res) => {
    if (!(await checkAdmin(req, "admin.nodes.view"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const result = await db.heliactyl.findUnique({ where: { key: "radar-nodes" } });
      const nodes = JSON.parse(result?.value || "[]");

      // Check status of each node
      const nodesWithStatus = await Promise.all(nodes.map(async (node) => {
        try {
          const response = await fetchRadarNode(node, "/api/stats");
          return {
            ...node,
            status: "online",
            stats: response.data
          };
        } catch (error) {
          return {
            ...node,
            status: "offline",
            stats: null
          };
        }
      }));

      res.json(nodesWithStatus);
    } catch (error) {
      console.error("Error fetching radar nodes:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Get specific radar node
  app.get("/api/radar/nodes/:id", validate(schemas.stringIdParam, "params"), async (req, res) => {
    if (!(await checkAdmin(req, "admin.nodes.view"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const result = await db.heliactyl.findUnique({ where: { key: "radar-nodes" } });
      const nodes = JSON.parse(result?.value || "[]");
      const node = nodes.find(n => n.id === req.params.id);

      if (!node) return res.status(404).json({ error: "Node not found" });

      try {
        const response = await fetchRadarNode(node, "/api/stats");
        res.json({
          ...node,
          status: "online",
          stats: response.data
        });
      } catch (error) {
        res.json({
          ...node,
          status: "offline",
          stats: null
        });
      }
    } catch (error) {
      console.error("Error fetching radar node:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Add new radar node
  app.post("/api/radar/nodes", validate(schemas.nodeCreate), async (req, res) => {
    if (!(await checkAdmin(req, "admin.nodes.manage"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const { name, fqdn, port, webhookUrl } = req.body;

      try {
        await assertSafeRadarTarget(fqdn, port);
      } catch (ssrfErr) {
        return res.status(400).json({ error: ssrfErr.message });
      }

      const result = await db.heliactyl.findUnique({ where: { key: "radar-nodes" } });
      const nodes = JSON.parse(result?.value || "[]");
      const id = Math.random().toString(36).substring(2, 15);

      const newNode = {
        id,
        name,
        fqdn,
        port,
        webhookUrl,
        createdAt: new Date().toISOString()
      };

      nodes.push(newNode);
      await db.heliactyl.upsert({ where: { key: "radar-nodes" }, create: { key: "radar-nodes", value: JSON.stringify(nodes) }, update: { value: JSON.stringify(nodes) } });

      log(
        "radar node added",
        `${req.session.userinfo.username} added a new Radar node: ${name} (${fqdn}:${port})`
      );

      res.status(201).json(newNode);
    } catch (error) {
      console.error("Error adding radar node:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Update radar node
  app.patch(
    "/api/radar/nodes/:id",
    validateMultiple({ params: schemas.stringIdParam, body: schemas.nodeUpdate }),
    async (req, res) => {
    if (!(await checkAdmin(req, "admin.nodes.manage"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const result = await db.heliactyl.findUnique({ where: { key: "radar-nodes" } });
      const nodes = JSON.parse(result?.value || "[]");
      const nodeIndex = nodes.findIndex(n => n.id === req.params.id);

      if (nodeIndex === -1) return res.status(404).json({ error: "Node not found" });

      const updatedNode = {
        ...nodes[nodeIndex],
        ...req.body,
        id: nodes[nodeIndex].id // Prevent ID from being changed
      };

      try {
        await assertSafeRadarTarget(updatedNode.fqdn, updatedNode.port);
      } catch (ssrfErr) {
        return res.status(400).json({ error: ssrfErr.message });
      }

      nodes[nodeIndex] = updatedNode;
      await db.heliactyl.upsert({ where: { key: "radar-nodes" }, create: { key: "radar-nodes", value: JSON.stringify(nodes) }, update: { value: JSON.stringify(nodes) } });

      log(
        "radar node updated",
        `${req.session.userinfo.username} updated Radar node: ${updatedNode.name}`
      );

      res.json(updatedNode);
    } catch (error) {
      console.error("Error updating radar node:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Delete radar node
  app.delete("/api/radar/nodes/:id", validate(schemas.stringIdParam, 'params'), async (req, res) => {
    if (!(await checkAdmin(req, "admin.nodes.manage"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const result = await db.heliactyl.findUnique({ where: { key: "radar-nodes" } });
      const nodes = JSON.parse(result?.value || "[]");
      const nodeIndex = nodes.findIndex(n => n.id === req.params.id);

      if (nodeIndex === -1) return res.status(404).json({ error: "Node not found" });

      const deletedNode = nodes[nodeIndex];
      nodes.splice(nodeIndex, 1);
      await db.heliactyl.upsert({ where: { key: "radar-nodes" }, create: { key: "radar-nodes", value: JSON.stringify(nodes) }, update: { value: JSON.stringify(nodes) } });

      log(
        "radar node deleted",
        `${req.session.userinfo.username} deleted Radar node: ${deletedNode.name}`
      );

      res.status(204).send();
    } catch (error) {
      console.error("Error deleting radar node:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Get analytics across all nodes
  app.get("/api/radar/analytics", validate(schemas.emptyPayload, "query"), async (req, res) => {
    if (!(await checkAdmin(req, "admin.nodes.view"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const result = await db.heliactyl.findUnique({ where: { key: "radar-nodes" } });
      const nodes = JSON.parse(result?.value || "[]");

      // Collect stats from all online nodes
      const nodeStats = await Promise.all(nodes.map(async (node) => {
        try {
          const response = await fetchRadarNode(node, "/api/stats");
          return {
            node: node.name,
            status: "online",
            stats: response.data
          };
        } catch (error) {
          return {
            node: node.name,
            status: "offline",
            stats: null
          };
        }
      }));

      // Aggregate statistics
      const analytics = {
        total_nodes: nodes.length,
        online_nodes: nodeStats.filter(n => n.status === "online").length,
        total_detections: nodeStats.reduce((acc, n) =>
          acc + (n.stats?.total_detections || 0), 0),
        detections_by_type: {},
        detections_by_node: {},
        recent_detections: nodeStats.reduce((acc, n) =>
          acc + (n.stats?.recent_detections || 0), 0)
      };

      // Combine detection types across nodes
      nodeStats.forEach(nodeStat => {
        if (nodeStat.stats?.detection_types) {
          Object.entries(nodeStat.stats.detection_types).forEach(([type, count]) => {
            analytics.detections_by_type[type] = (analytics.detections_by_type[type] || 0) + count;
          });
        }
      });

      res.json(analytics);
    } catch (error) {
      console.error("Error fetching radar analytics:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Get detections from a specific node
  app.get("/api/radar/nodes/:id/detections", validate(schemas.stringIdParam, "params"), async (req, res) => {
    if (!(await checkAdmin(req, "admin.nodes.view"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const result = await db.heliactyl.findUnique({ where: { key: "radar-nodes" } });
      const nodes = JSON.parse(result?.value || "[]");
      const node = nodes.find(n => n.id === req.params.id);

      if (!node) return res.status(404).json({ error: "Node not found" });

      try {
        const response = await fetchRadarNode(node, "/api/detections");
        res.json(response.data);
      } catch (error) {
        res.status(502).json({ error: "Unable to connect to Radar node" });
      }
    } catch (error) {
      console.error("Error fetching node detections:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.get("/api/servers", validate(schemas.emptyPayload, "query"), async (req, res) => {
    if (!(await checkAdmin(req, "admin.servers.view"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const rawServers = await skyport.application.servers.listAll({
        include: "user,node,cargo,allocation",
      });
      const adaptedServers = await adaptApplicationServersWithContext(db, rawServers);

      res.json({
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
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.get("/api/servers/:id", validate(schemas.serverIdParam, "params"), async (req, res) => {
    if (!(await checkAdmin(req, "admin.servers.view"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const rawServer = await skyport.application.servers.get(req.params.id);
      res.json(await adaptApplicationServerWithContext(db, rawServer));
    } catch (error) {
      if (extractSkyportError(error).status === 404) {
        return res.status(404).json({ error: "Server not found" });
      }
      console.error("Error fetching server:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.post(
    "/api/servers/:id/suspend",
    validateMultiple({ params: schemas.serverIdParam, body: schemas.serverSuspend }),
    async (req, res) => {
    if (!(await checkAdmin(req, "admin.servers.manage"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const server = await skyport.application.servers.get(req.params.id);
      const serverId = String(server.attributes.id);
      const actor = authz.getSessionUser(req);
      await markServerSuspended(db, serverId, {
        reason: req.body?.reason || "Suspended by administrator",
        suspendedBy: actor?.username || null,
      });

      // Best-effort stop signal via Skyport Client API so the container halts immediately
      await skyport.client.servers.power(serverId, "stop").catch(() => {});

      res.json({ success: true });
    } catch (error) {
      if (extractSkyportError(error).status === 404) {
        return res.status(404).json({ error: "Server not found" });
      }
      console.error("Error suspending server:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.post("/api/servers/:id/unsuspend", validate(schemas.serverIdParam, "params"), async (req, res) => {
    if (!(await checkAdmin(req, "admin.servers.manage"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      let serverId = String(req.params.id);
      try {
        const server = await skyport.application.servers.get(serverId);
        serverId = String(server.attributes.id);
      } catch (err) {
        if (extractSkyportError(err).status === 404) {
          await clearServerSuspension(db, serverId);
          return res.json({ success: true });
        }
        throw err;
      }
      await clearServerSuspension(db, serverId);
      res.json({ success: true });
    } catch (error) {
      console.error("Error unsuspending server:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.delete("/api/servers/:id", validate(schemas.serverIdParam, "params"), async (req, res) => {
    if (!(await checkAdmin(req, "admin.servers.delete"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      let serverId = String(req.params.id);
      let skyportOwnerId = null;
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

      await db.serverRenewal.deleteMany({ where: { serverIdentifier: serverId } }).catch(() => {});
      await db.installedPlugin.deleteMany({ where: { serverId } }).catch(() => {});
      await db.boost.deleteMany({ where: { serverId } }).catch(() => {});

      if (skyportOwnerId) {
        const localOwner = await db.user.findUnique({
          where: { skyportId: Number(skyportOwnerId) },
          select: { id: true },
        }).catch(() => null);
        if (localOwner) {
          await cache.del(`ptero:user:${localOwner.id}:servers`).catch(() => {});
        }
      }

      res.json({ success: true });
    } catch (error) {
      if (extractSkyportError(error).status === 404) {
        return res.status(404).json({ error: "Server not found" });
      }
      console.error("Error deleting server:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Cargo / Nests endpoints (Skyport uses flat Cargo templates; /api/nests kept for compatibility)
  app.get("/api/cargo", validate(schemas.emptyPayload, "query"), async (req, res) => {
    if (!(await checkAdmin(req, "admin.eggs.view"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const cargos = await skyport.application.cargo.listAll({ include_definition: true });
      res.json({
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
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.get("/api/nests", validate(schemas.emptyPayload, "query"), async (req, res) => {
    if (!(await checkAdmin(req, "admin.eggs.view"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const cargos = await skyport.application.cargo.listAll({ include_definition: false });
      res.json({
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
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.get("/api/nests/:id/eggs", validate(schemas.idParam, "params"), async (req, res) => {
    if (!(await checkAdmin(req, "admin.eggs.view"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const cargos = await skyport.application.cargo.listAll({ include_definition: true });
      res.json({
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
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Users endpoints
  app.get("/api/users", validate(schemas.emptyPayload, "query"), async (req, res) => {
    if (!(await checkAdmin(req, "admin.users.view"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const rawUsers = await skyport.application.users.listAll();
      const adapted = rawUsers.map((u) => adaptUser(u));
      res.json({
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
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.get("/api/users/:id", validate(schemas.userIdParam, "params"), async (req, res) => {
    if (!(await checkAdmin(req, "admin.users.view"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const [rawUser, rawServers] = await Promise.all([
        skyport.application.users.get(req.params.id),
        skyport.application.servers.listByUser(req.params.id, "node,cargo,allocation"),
      ]);
      const adaptedServers = await adaptApplicationServersWithContext(db, rawServers);
      res.json(adaptUser(rawUser, adaptedServers));
    } catch (error) {
      if (extractSkyportError(error).status === 404) {
        return res.status(404).json({ error: "User not found" });
      }
      console.error("Error fetching user:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.post("/api/users", validate(schemas.adminCreateUser), async (req, res) => {
    if (!(await checkAdmin(req, "admin.users.manage"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const { email, name, username, first_name, last_name, password } = req.body;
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

      res.status(201).json(adaptUser(created));
    } catch (error) {
      const err = extractSkyportError(error);
      if (err.status >= 400 && err.status < 500) {
        return res.status(err.status).json({ error: err.message, message: err.message });
      }
      console.error("Error creating user:", err.message);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.patch(
    "/api/users/:id",
    validateMultiple({ params: schemas.userIdParam, body: schemas.adminUpdateUser }),
    async (req, res) => {
    if (!(await checkAdmin(req, "admin.users.manage"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const isCallerRootAdmin = await authz.getAdminStatus(req);
      if (!isCallerRootAdmin) {
        const targetUser = await skyport.application.users.get(req.params.id);
        if (targetUser?.attributes?.is_admin === true) {
          return res.status(403).json({ error: "Only root admins may modify root admin accounts" });
        }
      }

      const { email, name, username, first_name, last_name, password, is_admin, root_admin } =
        req.body;
      const payload = {};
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

      const updated = await skyport.application.users.update(req.params.id, payload);
      if (typeof payload.is_admin === "boolean" && req.session?.adminStatusCache) {
        delete req.session.adminStatusCache;
      }
      res.json(adaptUser(updated));
    } catch (error) {
      const err = extractSkyportError(error);
      if (err.status === 404) {
        return res.status(404).json({ error: "User not found" });
      }
      if (err.status >= 400 && err.status < 500) {
        return res.status(err.status).json({ error: err.message, message: err.message });
      }
      console.error("Error updating user:", err.message);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.delete("/api/users/:id", validate(schemas.userIdParam, "params"), async (req, res) => {
    if (!(await checkAdmin(req, "admin.users.manage"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const isCallerRootAdmin = await authz.getAdminStatus(req);
      if (!isCallerRootAdmin) {
        const targetUser = await skyport.application.users.get(req.params.id);
        if (targetUser?.attributes?.is_admin === true) {
          return res.status(403).json({ error: "Only root admins may delete root admin accounts" });
        }
      }

      await skyport.application.users.delete(req.params.id);
      res.status(204).send();
    } catch (error) {
      const err = extractSkyportError(error);
      if (err.status === 404) {
        return res.status(404).json({ error: "User not found" });
      }
      if (err.status >= 400 && err.status < 500) {
        return res.status(err.status).json({ error: err.message, message: err.message });
      }
      console.error("Error deleting user:", err.message);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.get("/api/users/:id/anti-vpn-allowlist", validate(schemas.userIdParam, "params"), async (req, res) => {
    if (!(await checkAdmin(req, "admin.settings.manage"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const user = await resolveLocalUser(req.params.id);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      const entries = await db.antiVpnAllowlist.findMany({
        where: {
          users: {
            some: { userId: user.id }
          }
        },
        include: {
          users: {
            include: {
              user: {
                select: { id: true, username: true, email: true, skyportId: true }
              }
            },
            orderBy: { createdAt: 'asc' }
          },
          audits: {
            orderBy: { createdAt: 'desc' },
            take: 50
          }
        },
        orderBy: { updatedAt: 'desc' }
      });

      res.json({ user, entries: entries.map(serializeAntiVpnAllowlistEntry) });
    } catch (error) {
      console.error("Error fetching anti-VPN allowlist:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.post(
    "/api/users/:id/anti-vpn-allowlist",
    adminWriteRateLimit,
    validateMultiple({ params: schemas.userIdParam, body: schemas.adminAntiVpnAllowlistCreate }),
    async (req, res) => {
    if (!(await checkAdmin(req, "admin.settings.manage"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const user = await resolveLocalUser(req.params.id);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      const actor = authz.getSessionUser(req);
      const actorIp = getClientIp(req);
      const ipAddress = normalizeIp(req.body.ipAddress);
      if (!ipAddress) {
        return res.status(400).json({ error: "IP address must be a valid IPv4 or IPv6 address" });
      }

      const entry = await db.$transaction(async (tx) => {
        const existingEntry = await tx.antiVpnAllowlist.findUnique({
          where: { ipAddress },
          include: {
            users: true
          }
        });

        const allowlist = await tx.antiVpnAllowlist.upsert({
          where: { ipAddress },
          update: {
            reason: req.body.reason
          },
          create: {
            ipAddress,
            reason: req.body.reason,
            createdByUserId: actor?.id || null,
            createdByUsername: actor?.username || null
          }
        });

        await tx.antiVpnAllowlistUser.upsert({
          where: {
            allowlistId_userId: {
              allowlistId: allowlist.id,
              userId: user.id
            }
          },
          update: {},
          create: {
            allowlistId: allowlist.id,
            userId: user.id
          }
        });

        const alreadyLinked = existingEntry?.users?.some((link) => link.userId === user.id) === true;
        await tx.antiVpnAllowlistAudit.create({
          data: {
            allowlistId: allowlist.id,
            action: existingEntry ? (alreadyLinked ? 'update' : 'link') : 'create',
            actorUserId: actor?.id || null,
            actorUsername: actor?.username || null,
            actorIpAddress: actorIp,
            oldValue: existingEntry ? JSON.stringify({
              ipAddress: existingEntry.ipAddress,
              reason: existingEntry.reason,
              linkedUserIds: existingEntry.users.map((link) => link.userId)
            }) : null,
            newValue: JSON.stringify({
              ipAddress,
              reason: req.body.reason,
              linkedUserId: user.id
            })
          }
        });

        return tx.antiVpnAllowlist.findUnique({
          where: { id: allowlist.id },
          include: {
            users: {
              include: {
                user: {
                  select: { id: true, username: true, email: true, skyportId: true }
                }
              },
              orderBy: { createdAt: 'asc' }
            },
            audits: {
              orderBy: { createdAt: 'desc' },
              take: 50
            }
          }
        });
      });

      log(
        "anti-vpn allowlist updated",
        `${actor?.username || 'staff'} allowed IP ${ipAddress} for ${user.username}: ${req.body.reason}`
      );

      res.status(201).json({ entry: serializeAntiVpnAllowlistEntry(entry) });
    } catch (error) {
      console.error("Error updating anti-VPN allowlist:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.delete("/api/users/:id/anti-vpn-allowlist/:entryId", validate(schemas.userAllowlistParam, 'params'), adminWriteRateLimit, async (req, res) => {
    if (!(await checkAdmin(req, "admin.settings.manage"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const user = await resolveLocalUser(req.params.id);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      const actor = authz.getSessionUser(req);
      const actorIp = getClientIp(req);
      const entry = await db.antiVpnAllowlist.findUnique({
        where: { id: req.params.entryId },
        include: { users: true }
      });

      if (!entry || !entry.users.some((link) => link.userId === user.id)) {
        return res.status(404).json({ error: "Allowlist entry not found for this user" });
      }

      await db.$transaction([
        db.antiVpnAllowlistUser.deleteMany({
          where: {
            allowlistId: entry.id,
            userId: user.id
          }
        }),
        db.antiVpnAllowlistAudit.create({
          data: {
            allowlistId: entry.id,
            action: 'unlink',
            actorUserId: actor?.id || null,
            actorUsername: actor?.username || null,
            actorIpAddress: actorIp,
            oldValue: JSON.stringify({
              ipAddress: entry.ipAddress,
              reason: entry.reason,
              linkedUserIds: entry.users.map((link) => link.userId)
            }),
            newValue: JSON.stringify({
              ipAddress: entry.ipAddress,
              unlinkedUserId: user.id
            })
          }
        })
      ]);

      log(
        "anti-vpn allowlist removed",
        `${actor?.username || 'staff'} removed IP ${entry.ipAddress} from ${user.username}`
      );

      res.json({ success: true });
    } catch (error) {
      console.error("Error removing anti-VPN allowlist entry:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Nodes endpoints
  app.get("/api/nodes", validate(schemas.emptyPayload, "query"), async (req, res) => {
    if (!(await checkAdmin(req, "admin.nodes.view"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const nodes = await skyport.application.nodes.listAll({ include: "location" });
      const adapted = nodes.map((n) => adaptNode(n));
      res.json({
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
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.get("/api/nodes/:id", validate(schemas.idParam, "params"), async (req, res) => {
    if (!(await checkAdmin(req, "admin.nodes.view"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const node = await skyport.application.nodes.get(req.params.id, "location,allocations");
      res.json(adaptNode(node));
    } catch (error) {
      if (extractSkyportError(error).status === 404) {
        return res.status(404).json({ error: "Node not found" });
      }
      console.error("Error fetching node:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Generate node enrollment configuration token via Skyport Application API
  app.get("/api/nodes/:id/configuration", validate(schemas.idParam, "params"), async (req, res) => {
    if (!(await checkAdmin(req, "admin.nodes.manage"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const tokenRes = await skyport.application.nodes.configurationToken(req.params.id);
      res.json(tokenRes);
    } catch (error) {
      if (extractSkyportError(error).status === 404) {
        return res.status(404).json({ error: "Node not found" });
      }
      console.error("Error generating node configuration token:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Get multiple users' coins in bulk (MUST be before /api/users/:id/coins)
  app.get("/api/users/bulk/coins", validate(schemas.emptyPayload, "query"), async (req, res) => {
    if (!(await authz.getAdminStatus(req))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const ids = req.query.ids;
      if (!ids) {
        return res.status(400).json({ error: "Missing ids parameter" });
      }

      const skyportIds = ids
        .split(",")
        .map((id) => id.trim())
        .filter((id) => id)
        .map((id) => parseInt(id, 10))
        .filter((id) => !Number.isNaN(id));
      if (skyportIds.length === 0) {
        return res.status(400).json({ error: "Invalid ids parameter" });
      }

      const users = await db.user.findMany({
        where: { skyportId: { in: skyportIds } },
        select: { skyportId: true, coins: true },
      });

      const results = {};
      for (const user of users) {
        results[user.skyportId] = user.coins;
      }

      res.json(results);
    } catch (error) {
      console.error("Error fetching bulk user coins:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Get multiple users' resources in bulk (MUST be before /api/users/:id/resources)
  app.get("/api/users/bulk/resources", validate(schemas.emptyPayload, "query"), async (req, res) => {
    if (!(await authz.getAdminStatus(req))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const ids = req.query.ids;
      if (!ids) {
        return res.status(400).json({ error: "Missing ids parameter" });
      }

      const skyportIds = ids
        .split(",")
        .map((id) => id.trim())
        .filter((id) => id)
        .map((id) => parseInt(id, 10))
        .filter((id) => !Number.isNaN(id));
      if (skyportIds.length === 0) {
        return res.status(400).json({ error: "Invalid ids parameter" });
      }

      const users = await db.user.findMany({
        where: { skyportId: { in: skyportIds } },
        select: { skyportId: true, extraRam: true, extraDisk: true, extraCpu: true, extraServers: true },
      });

      const results = {};
      for (const user of users) {
        results[user.skyportId] = {
          ram: user.extraRam,
          disk: user.extraDisk,
          cpu: user.extraCpu,
          servers: user.extraServers,
        };
      }

      res.json(results);
    } catch (error) {
      console.error("Error fetching bulk user resources:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.get("/api/users/bulk/ban-status", validate(schemas.emptyPayload, "query"), async (req, res) => {
    if (!(await authz.getAdminStatus(req))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const ids = req.query.ids;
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

      const results = {};
      for (const skyportId of skyportIds) {
        results[skyportId] = serializeBanState(null);
      }

      for (const user of users) {
        if (user.skyportId != null) {
          results[user.skyportId] = serializeBanState(user);
        }
      }

      res.json(results);
    } catch (error) {
      console.error("Error fetching bulk ban status:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Get discord ID map for all users (used for admin search by discord ID)
  app.get("/api/users/bulk/discord-ids", validate(schemas.emptyPayload, "query"), async (req, res) => {
    if (!(await authz.getAdminStatus(req))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const users = await db.user.findMany({
        where: { discordId: { not: null }, skyportId: { not: null } },
        select: { skyportId: true, discordId: true },
      });

      const results = {};
      for (const user of users) {
        results[user.skyportId] = user.discordId;
      }

      res.json(results);
    } catch (error) {
      console.error("Error fetching bulk discord IDs:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.get("/api/users/:id/ban", validate(schemas.userIdParam, "params"), async (req, res) => {
    if (!(await authz.getAdminStatus(req))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const user = await resolveLocalUser(req.params.id);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      res.json({
        userId: user.id,
        username: user.username,
        ...serializeBanState(user),
      });
    } catch (error) {
      console.error("Error fetching user ban state:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.post(
    "/api/users/:id/ban",
    adminWriteRateLimit,
    validateMultiple({ params: schemas.userIdParam, body: schemas.adminBanUser }),
    async (req, res) => {
    if (!(await authz.hasPermission(req, "admin.users.ban"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const actor = authz.getSessionUser(req);
      const user = await resolveLocalUser(req.params.id);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
      }

      if (user.id === actor?.id) {
        return res.status(400).json({ error: "You cannot ban your own account" });
      }

      const updatedUser = await db.user.update({
        where: { id: user.id },
        data: {
          isBanned: true,
          banReason: req.body.reason,
          bannedAt: new Date(),
          bannedByUserId: actor?.id || null,
          bannedByUsername: actor?.username || null,
        },
        select: banUserSelect,
      });

      if (user.skyportId) {
        await skyport.application.users.suspend(user.skyportId).catch((err) => {
          console.warn(
            `[Skyport] Could not suspend user #${user.skyportId} on ban:`,
            extractSkyportError(err).message,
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

      log(
        "user banned",
        `${actor?.username || "staff"} banned ${updatedUser.username}: ${req.body.reason}`,
      );

      if (app.afkManager) {
        app.afkManager.disconnectUser(user.id, "banned");
      }

      res.json({
        success: true,
        userId: updatedUser.id,
        username: updatedUser.username,
        ...serializeBanState(updatedUser),
      });
    } catch (error) {
      console.error("Error banning user:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.delete("/api/users/:id/ban", validate(schemas.userIdParam, "params"), adminWriteRateLimit, async (req, res) => {
    if (!(await authz.hasPermission(req, "admin.users.ban"))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const actor = authz.getSessionUser(req);
      const user = await resolveLocalUser(req.params.id);
      if (!user) {
        return res.status(404).json({ error: "User not found" });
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
        await skyport.application.users.unsuspend(user.skyportId).catch((err) => {
          console.warn(
            `[Skyport] Could not unsuspend user #${user.skyportId} on unban:`,
            extractSkyportError(err).message,
          );
        });
      }

      await db.notification.create({
        data: {
          userId: user.id,
          action: "user:unban",
          name: `Account unbanned by ${actor?.username || "staff"}`,
        },
      });

      log("user unbanned", `${actor?.username || "staff"} unbanned ${updatedUser.username}`);

      res.json({
        success: true,
        userId: updatedUser.id,
        username: updatedUser.username,
        ...serializeBanState(updatedUser),
      });
    } catch (error) {
      console.error("Error unbanning user:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Get user coins
  app.get("/api/users/:id/coins", validate(schemas.userIdParam, "params"), async (req, res) => {
    if (!(await authz.getAdminStatus(req))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const targetId = req.params.id;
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

      res.json({ coins: user.coins });
    } catch (error) {
      console.error("Error fetching user coins:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Get user resources
  app.get("/api/users/:id/resources", validate(schemas.userIdParam, "params"), async (req, res) => {
    if (!(await authz.getAdminStatus(req))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const targetId = req.params.id;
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

      res.json({
        ram: user.extraRam,
        disk: user.extraDisk,
        cpu: user.extraCpu,
        servers: user.extraServers,
      });
    } catch (error) {
      console.error("Error fetching user resources:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.post(
    "/api/users/:id/addcoins/:coins",
    validateMultiple({ params: schemas.userAddCoinsParam, body: schemas.emptyPayload }),
    adminWriteRateLimit,
    async (req, res) => {
      if (!(await authz.hasPermission(req, "admin.users.manage"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const targetId = req.params.id;
        const parsedId = Number.parseInt(targetId, 10);
        const user = await db.user.findFirst({
          where: Number.isNaN(parsedId)
            ? { id: targetId }
            : { OR: [{ id: targetId }, { skyportId: parsedId }] },
        });

        if (!user) {
          return res.status(404).json({ error: "User not found" });
        }

        const coinsToAdd = parseInt(req.params.coins, 10);
        if (isNaN(coinsToAdd) || coinsToAdd < 0 || coinsToAdd > 999999999999999) {
          return res.status(400).json({ error: "Invalid coin amount" });
        }

        const updatedUser = await db.user.update({
          where: { id: user.id },
          data: { coins: { increment: coinsToAdd } },
        });

        res.json({ success: true, coins: updatedUser.coins });
      } catch (error) {
        console.error("Error updating user coins:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // Update user coins
  app.patch(
    "/api/users/:id/coins",
    adminWriteRateLimit,
    validateMultiple({ params: schemas.userIdParam, body: schemas.adminSetCoins }),
    async (req, res) => {
      if (!(await authz.hasPermission(req, "admin.users.manage"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const targetId = req.params.id;
        const parsedId = Number.parseInt(targetId, 10);
        const user = await db.user.findFirst({
          where: Number.isNaN(parsedId)
            ? { id: targetId }
            : { OR: [{ id: targetId }, { skyportId: parsedId }] },
        });

        if (!user) {
          return res.status(404).json({ error: "User not found" });
        }

        const { coins } = req.body;
        await db.user.update({
          where: { id: user.id },
          data: { coins },
        });

        log(
          "coins updated",
          `${req.session.userinfo.username} updated coins to ${coins} for user ID ${user.id}`,
        );

        res.json({ success: true, coins });
      } catch (error) {
        console.error("Error updating user coins:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // Update user resources
  app.patch(
    "/api/users/:id/resources",
    adminWriteRateLimit,
    validateMultiple({ params: schemas.userIdParam, body: schemas.adminSetResources }),
    async (req, res) => {
      if (!(await authz.hasPermission(req, "admin.users.manage"))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const targetId = req.params.id;
        const parsedId = Number.parseInt(targetId, 10);
        const user = await db.user.findFirst({
          where: Number.isNaN(parsedId)
            ? { id: targetId }
            : { OR: [{ id: targetId }, { skyportId: parsedId }] },
        });

        if (!user) {
          return res.status(404).json({ error: "User not found" });
        }

        const resources = req.body;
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

        log(
          "resources updated",
          `${req.session.userinfo.username} updated resources for user ID ${user.id}`,
        );

        res.json({ success: true, ...resources });
      } catch (error) {
        console.error("Error updating user resources:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // Config management endpoints
  app.get("/api/config/raw", validate(schemas.emptyPayload, "query"), async (req, res) => {
    if (!(await authz.getAdminStatus(req))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      const configPath = path.join(process.cwd(), "config.toml");
      const configContent = await fs.readFile(configPath, "utf8");
      res.type("text/plain").send(configContent);
    } catch (error) {
      console.error("Error reading config:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  app.post(
    "/api/config/raw",
    express.text({ limit: "5mb", type: "*/*" }),
    validate(schemas.rawConfigText),
    async (req, res) => {
    if (!(await authz.getAdminStatus(req))) {
      return res.status(403).json({ error: "Unauthorized" });
    }

    try {
      let parsedConfig;
      try {
        parsedConfig = TOML.parse(req.body);
      } catch (parseError) {
        return res.status(400).json({
          error: "Invalid TOML syntax",
          details: parseError.message,
          line: parseError.line,
          column: parseError.column,
        });
      }

      const hasWebsiteDomain = Boolean(parsedConfig?.website?.domain);
      const hasPanelDomain = Boolean(
        parsedConfig?.skyport?.domain || parsedConfig?.pterodactyl?.domain,
      );
      const hasPanelKey = Boolean(
        parsedConfig?.skyport?.application_key ||
          parsedConfig?.skyport?.key ||
          parsedConfig?.pterodactyl?.key,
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
      await fs.writeFile(configPath, req.body, "utf8");

      configNeedsReboot = true;

      log("config updated", `${req.session.userinfo.username} updated dashboard configuration`);

      res.json({ success: true, backup: backupPath });
    } catch (error) {
      console.error("Error updating config:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Platform Statistics endpoint - accessible to all authenticated users
  app.get("/api/stats", validate(schemas.emptyPayload, "query"), async (req, res) => {
    if (!authz.hasPanelSession(req)) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    try {
      const [overviewRes, enabledLocations] = await Promise.all([
        skyport.application.overview(),
        db.locationConfig.count({ where: { enabled: true } }),
      ]);

      const counts = overviewRes?.attributes?.counts || {};
      res.json({
        totalUsers: counts.users || 0,
        totalServers: counts.servers || 0,
        totalNodes: counts.nodes || 0,
        totalLocations: enabledLocations || counts.locations || 0,
      });
    } catch (error) {
      console.error("Error fetching platform stats:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });
};

// Utility function to check and handle over-resource server suspension
async function suspendIfNeeded(userId, settings, db) {
  if (!settings?.api?.client?.allow?.overresourcessuspend) {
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
      { ram: 0, disk: 0, cpu: 0 },
    );

    const pkg =
      settings.api.client.packages.list[user.packageName || settings.api.client.packages.default];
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
        await markServerSuspended(db, serverId, { reason: "Account exceeds resource limits" });
        await skyport.client.servers.power(serverId, "stop").catch(() => {});
      } else {
        await clearServerSuspension(db, serverId);
      }
    }
  } catch (error) {
    console.error("Error in suspendIfNeeded:", error);
  }
}

module.exports.suspend = suspendIfNeeded;
