"use strict";

const {
  skyport,
  adaptUser,
  adaptApplicationServer,
  extractSkyportError,
} = require("./skyportRuntime");
const { getSuspendedServerIdSet } = require("./suspensions");

/**
 * Fetches a Toledo user's Skyport Panel account together with all owned servers
 * using O(1) cursor pagination and adapts the result into Toledo's unified format.
 */
module.exports = async (userid, db) => {
  const user = await db.user.findUnique({
    where: { id: userid },
    select: { skyportId: true },
  });
  const skyportId = user?.skyportId;

  if (!skyportId) {
    throw new Error("Skyport account not linked! Please contact an administrator.");
  }

  try {
    const [skyportUser, rawServers] = await Promise.all([
      skyport.application.users.get(skyportId),
      skyport.application.servers.listByUser(skyportId, "node,cargo,allocation"),
    ]);

    const serverIds = rawServers.map((s) => String(s.attributes.id));
    const suspendedSet = await getSuspendedServerIdSet(db, serverIds);

    const adaptedServers = rawServers.map((srv) =>
      adaptApplicationServer(srv, {
        suspended: suspendedSet.has(String(srv.attributes.id)),
      }),
    );

    return adaptUser(skyportUser, adaptedServers);
  } catch (error) {
    const err = extractSkyportError(error);
    if (err.status === 404) {
      throw new Error("Skyport account not found!");
    }
    if (err.status === 401 || err.status === 403) {
      console.error(`[Skyport] ${err.status} Authentication/Permission error: ${err.message}`);
      throw new Error("Skyport API authentication failed. Please check your API key configuration.");
    }
    throw error;
  }
};
