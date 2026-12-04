"use strict";

/* --------------------------------------------- */
/* firewall (Skyport Native)                     */
/* --------------------------------------------- */

const express = require("express");
const { validate, schemas } = require("../../handlers/validate");
const { isAuthenticated, requireServerPermission } = require("./core.js");
const { recordServerActivity } = require("../../handlers/activityLog");
const { isServerSuspended } = require("../../handlers/suspensions");
const { skyport, extractSkyportError } = require("../../handlers/skyportRuntime");

const HeliactylModule = {
  name: "Server -> Firewall",
  version: "1.0.0",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Server firewall rule management via Skyport Client API",
  author: {
    name: "aachul123",
    email: "ludo@overnode.fr",
    url: "https://achul123.pages.dev/",
  },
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

  // GET /api/server/:id/firewall - List firewall rules
  router.get(
    "/server/:id/firewall",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    requireServerPermission("firewall.read"),
    async (req, res) => {
      try {
        const serverId = req.serverIdentifier || req.params.id;
        const response = await skyport.client.firewall.list(serverId, { per_page: 100 });
        res.json(response);
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error listing firewall rules:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Failed to fetch firewall rules" });
      }
    },
  );

  // POST /api/server/:id/firewall - Create a firewall rule
  router.post(
    "/server/:id/firewall",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    requireServerPermission("firewall.create"),
    validate(schemas.firewallRuleCreate),
    async (req, res) => {
      try {
        const serverId = req.serverIdentifier || req.params.id;
        if (await isServerSuspended(db, [serverId, req.serverNumericId ?? req.matchedServer?.attributes?.id])) {
          return res.status(403).json({ error: "Server is suspended" });
        }
        const { direction, action, protocol, source, port_start, port_end, notes } = req.body;

        const created = await skyport.client.firewall.create(serverId, {
          direction,
          action,
          protocol,
          source,
          port_start: port_start ?? null,
          port_end: port_end ?? null,
          notes: notes ?? null,
        });

        await recordServerActivity(db, req, serverId, "firewall.create", {
          direction,
          action,
          protocol,
          source,
        });

        res.status(201).json(created);
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error creating firewall rule:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Failed to create firewall rule" });
      }
    },
  );

  // DELETE /api/server/:id/firewall/:ruleId - Delete a firewall rule
  router.delete(
    "/server/:id/firewall/:ruleId",
    validate(schemas.firewallRuleIdParam, "params"),
    isAuthenticated,
    requireServerPermission("firewall.delete"),
    async (req, res) => {
      try {
        const serverId = req.serverIdentifier || req.params.id;
        if (await isServerSuspended(db, [serverId, req.serverNumericId ?? req.matchedServer?.attributes?.id])) {
          return res.status(403).json({ error: "Server is suspended" });
        }
        const { ruleId } = req.params;

        await skyport.client.firewall.delete(serverId, ruleId);

        await recordServerActivity(db, req, serverId, "firewall.delete", { ruleId });
        res.status(204).send();
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error deleting firewall rule:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Failed to delete firewall rule" });
      }
    },
  );

  app.use("/api", router);
};
