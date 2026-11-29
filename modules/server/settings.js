"use strict";

/* --------------------------------------------- */
/* settings                                      */
/* --------------------------------------------- */

const express = require("express");
const { validate, schemas } = require("../../handlers/validate");
const { isAuthenticated, isServerOwner, requireServerPermission } = require("./core");
const { recordServerActivity } = require("../../handlers/activityLog");
const { skyport, extractSkyportError } = require("../../handlers/skyportRuntime");

const HeliactylModule = {
  name: "Server -> Settings",
  version: "1.1.0",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Server reinstall, rename, and Cargo Docker image selection via Skyport",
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

  // POST /api/server/:id/reinstall - Reinstall server via Skyport Application API
  router.post(
    "/server/:id/reinstall",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    isServerOwner,
    async (req, res) => {
      try {
        const serverId = req.serverIdentifier || req.params.id;
        await skyport.application.servers.reinstall(serverId);
        await recordServerActivity(db, req, serverId, "settings.reinstall", {});
        res.status(204).send();
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error reinstalling server:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  // POST /api/server/:id/rename - Rename server via Skyport Client API
  router.post(
    "/server/:id/rename",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    requireServerPermission("settings.rename"),
    validate(schemas.serverRename),
    async (req, res) => {
      try {
        const serverId = req.serverIdentifier || req.params.id;
        const { name } = req.body;

        await skyport.client.settings.updateGeneral(serverId, name);
        await recordServerActivity(db, req, serverId, "settings.rename", { name });
        res.status(204).send();
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error renaming server:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  // PATCH /api/server/:id/docker-image - Select a Cargo-approved Docker image via Skyport Client API
  router.patch(
    "/server/:id/docker-image",
    validate(schemas.serverIdParam, "params"),
    isAuthenticated,
    isServerOwner,
    validate(schemas.dockerImageUpdate),
    async (req, res) => {
      try {
        const serverId = req.serverIdentifier || req.params.id;
        const { docker_image } = req.body;

        const updated = await skyport.client.settings.updateStartup(serverId, docker_image);
        await recordServerActivity(db, req, serverId, "settings.docker_image", {
          docker_image,
        });

        res.json({
          object: "server_startup",
          attributes: updated.attributes,
        });
      } catch (error) {
        const extracted = extractSkyportError(error);
        console.error("Error updating Docker image:", extracted.message);
        const status = extracted.status >= 400 && extracted.status < 500 ? extracted.status : 500;
        res.status(status).json({ error: extracted.message || "Internal server error" });
      }
    },
  );

  app.use("/api", router);
};
