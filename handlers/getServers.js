"use strict";

const { skyport, adaptApplicationServer } = require("./skyportRuntime");
const { getSuspendedServerIdSet } = require("./suspensions");

/**
 * Retrieves all servers from Skyport Panel using O(1) cursor pagination.
 */
module.exports = async (db = null) => {
  const rawServers = await skyport.application.servers.listAll({
    include: "user,node,cargo,allocation",
  });

  const suspendedSet = db
    ? await getSuspendedServerIdSet(db, rawServers.map((s) => String(s.attributes.id)))
    : new Set();

  return rawServers.map((srv) =>
    adaptApplicationServer(srv, {
      suspended: suspendedSet.has(String(srv.attributes.id)),
    }),
  );
};
