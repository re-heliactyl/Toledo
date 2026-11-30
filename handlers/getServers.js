"use strict";

const { skyport, adaptApplicationServersWithContext } = require("./skyportRuntime");

/**
 * Retrieves all servers from Skyport Panel using O(1) cursor pagination.
 */
module.exports = async (db = null) => {
  const rawServers = await skyport.application.servers.listAll({
    include: "user,node,cargo,allocation",
  });

  return adaptApplicationServersWithContext(db, rawServers);
};
