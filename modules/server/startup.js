"use strict";

/* --------------------------------------------- */
/* startup                                       */
/* --------------------------------------------- */

const express = require("express");
const { isAuthenticated, isServerOwner } = require("./core.js");
const { validate, schemas } = require("../../handlers/validate");
const { recordServerActivity } = require("../../handlers/activityLog");
const {
  skyport,
  adaptApplicationServer,
  extractSkyportError,
} = require("../../handlers/skyportRuntime");

/* --------------------------------------------- */
/* Heliactyl Next Module                         */
/* --------------------------------------------- */
const HeliactylModule = {
  name: "Server -> Startup",
  version: "1.1.0",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Owner-only startup environment configuration via Skyport Application API",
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

  // PUT /api/server/:serverId/startup - Update startup environment variables (owner only)
  // Strictly binds startup command and Docker image to server defaults; arbitrary overrides are rejected by schema.
  router.put(
    "/server/:serverId/startup",
    isAuthenticated,
    isServerOwner,
    validate(schemas.serverStartup),
    async (req, res) => {
      try {
        const serverId = req.serverIdentifier || req.params.serverId;
        const { environment, skip_scripts } = req.body;

        const currentServer = await skyport.application.servers.get(serverId);
        const existingVars = currentServer.attributes?.variables || {};
        const mergedVariables = environment
          ? { ...existingVars, ...environment }
          : existingVars;

        // updateStartup preserves existing startup_command_override & docker_image_override strictly
        const updated = await skyport.application.servers.updateStartup(serverId, {
          variables: mergedVariables,
        });

        await recordServerActivity(db, req, serverId, "settings.startup", {
          skip_scripts: skip_scripts !== undefined ? skip_scripts : false,
          environmentKeys: Object.keys(mergedVariables),
        });

        res.json(adaptApplicationServer(updated));
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error updating server startup:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  app.use("/api", router);
};
