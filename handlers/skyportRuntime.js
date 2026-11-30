"use strict";

// Ensure TypeScript CommonJS loader is registered even in standalone test scripts
if (!require.extensions[".ts"]) {
  require("tsx/cjs");
}

const skyportModule = require("./skyport.ts");
const adaptersModule = require("./skyportAdapters.ts");
const { getSuspendedServerIdSet } = require("./suspensions");
const { getSftpIpMode } = require("./sftp");

/**
 * Adapts an array of Skyport application server envelopes with per-server suspension
 * status and the panel-wide SFTP IP mode resolved in parallel.
 */
async function adaptApplicationServersWithContext(db, rawServers) {
  if (!Array.isArray(rawServers) || rawServers.length === 0) {
    return [];
  }

  const serverIds = rawServers.map((srv) => String(srv.attributes.id));
  const [suspendedSet, sftpMode] = await Promise.all([
    getSuspendedServerIdSet(db, serverIds),
    getSftpIpMode(db),
  ]);

  return rawServers.map((srv) =>
    adaptersModule.adaptApplicationServer(srv, {
      suspended: suspendedSet.has(String(srv.attributes.id)),
      sftpMode,
    }),
  );
}

/**
 * Adapts a single Skyport application server envelope with suspension status and SFTP IP mode.
 */
async function adaptApplicationServerWithContext(db, rawServer) {
  if (!rawServer) {
    return null;
  }

  const [adapted] = await adaptApplicationServersWithContext(db, [rawServer]);
  return adapted || null;
}

module.exports = {
  ...skyportModule,
  ...adaptersModule,
  adaptApplicationServersWithContext,
  adaptApplicationServerWithContext,
};
