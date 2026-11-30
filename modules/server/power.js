"use strict";

/* --------------------------------------------- */
/* power                                         */
/* --------------------------------------------- */

const express = require("express");
const {
  isAuthenticated,
  ownsServer,
  requireServerPermission,
  expandPermissions,
  sendCommandAndGetResponse,
} = require("./core.js");
const { validate, schemas } = require("../../handlers/validate");
const { recordServerActivity } = require("../../handlers/activityLog");
const { skyport, extractSkyportError } = require("../../handlers/skyportRuntime");
const { isServerSuspended } = require("../../handlers/suspensions");

/* --------------------------------------------- */
/* Heliactyl Next Module                         */
/* --------------------------------------------- */
const HeliactylModule = {
  name: "Server -> Power",
  version: "1.1.0",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Server power control and console command dispatch via Skyport",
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
  dependencies: [{ name: "server/core", optional: false }],
  permissions: [],
  routes: [],
  config: {},
  hooks: [],
  tags: ["core"],
  license: "MIT",
};

module.exports.HeliactylModule = HeliactylModule;
module.exports.load = async function (app, db) {
  const router = express.Router();

  /**
   * Set server power state
   * POST /api/server/:id/power
   */
  router.post(
    "/server/:id/power",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    ownsServer,
    validate(schemas.serverPower),
    async (req, res) => {
      try {
        const serverId = req.serverIdentifier || req.params.id;
        const { signal } = req.body;

        const signalPerms = {
          start: ["control.start"],
          stop: ["control.stop"],
          restart: ["control.restart"],
          kill: ["control.kill", "control.stop"],
        };
        const requiredPerms = signalPerms[signal] || [];
        const expandedPerms = expandPermissions(req.serverPermissions || []);

        if (
          !req.isOwner &&
          requiredPerms.length > 0 &&
          !expandedPerms.has("*") &&
          !expandedPerms.has("admin") &&
          !requiredPerms.some((perm) => expandedPerms.has(perm))
        ) {
          return res.status(403).json({
            error: "You do not have permission to perform this power action",
            required: requiredPerms[0],
          });
        }

        if ((signal === "start" || signal === "restart") && (await isServerSuspended(db, serverId))) {
          return res.status(403).json({ error: "Server is suspended" });
        }

        await skyport.client.servers.power(serverId, signal);
        await recordServerActivity(db, req, serverId, `server.${signal}`, { signal });
        res.status(204).send();
      } catch (error) {
        console.error("Error changing power state:", error);
        const extracted = extractSkyportError(error);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  /**
   * Send command to server console
   * POST /api/server/:id/command
   */
  router.post(
    "/server/:id/command",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    requireServerPermission("control.console"),
    validate(schemas.serverCommand),
    async (req, res) => {
      try {
        const serverId = req.serverIdentifier || req.params.id;
        const { command } = req.body;

        if (await isServerSuspended(db, serverId)) {
          return res.status(403).json({ error: "Server is suspended" });
        }

        await sendCommandAndGetResponse(serverId, command, 250);
        await recordServerActivity(db, req, serverId, "server.command", { command });

        res.json({ success: true, message: "Command sent successfully" });
      } catch (error) {
        console.error("Error sending command:", error);
        const extracted = extractSkyportError(error);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  app.use("/api", router);
};
