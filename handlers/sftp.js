"use strict";

const SFTP_IP_MODE_KEY = "sftp-ip-mode";
const DEFAULT_SFTP_IP_MODE = "node";
const SFTP_IP_MODES = new Set(["node", "allocation"]);

function normalizeSftpIpMode(mode) {
  if (typeof mode !== "string") {
    return DEFAULT_SFTP_IP_MODE;
  }

  return SFTP_IP_MODES.has(mode) ? mode : DEFAULT_SFTP_IP_MODE;
}

async function getSftpIpMode(db) {
  const result = await db.heliactyl.findUnique({ where: { key: SFTP_IP_MODE_KEY } });

  if (!result?.value) {
    return DEFAULT_SFTP_IP_MODE;
  }

  try {
    const parsed = JSON.parse(result.value);
    return normalizeSftpIpMode(parsed?.mode);
  } catch {
    return normalizeSftpIpMode(result.value);
  }
}

async function setSftpIpMode(db, mode) {
  const normalizedMode = normalizeSftpIpMode(mode);

  await db.heliactyl.upsert({
    where: { key: SFTP_IP_MODE_KEY },
    create: {
      key: SFTP_IP_MODE_KEY,
      value: JSON.stringify({ mode: normalizedMode }),
    },
    update: {
      value: JSON.stringify({ mode: normalizedMode }),
    },
  });

  return normalizedMode;
}

function getPrimaryAllocation(server) {
  const source =
    server?.attributes && typeof server.attributes === "object"
      ? server.attributes
      : server;

  if (source?.allocation && typeof source.allocation === "object") {
    return { attributes: source.allocation };
  }

  const allocations = source?.relationships?.allocations?.data || source?.allocations;
  if (!Array.isArray(allocations) || allocations.length === 0) {
    return null;
  }

  return (
    allocations.find((allocation) => {
      const attrs = allocation?.attributes || allocation;
      return Boolean(attrs?.is_primary || attrs?.is_default);
    }) || allocations[0]
  );
}

function resolveSftpHost(server, mode) {
  const normalizedMode = normalizeSftpIpMode(mode);
  const source =
    server?.attributes && typeof server.attributes === "object"
      ? server.attributes
      : server;

  if (normalizedMode === "allocation") {
    const allocation = getPrimaryAllocation(source);
    const attrs = allocation?.attributes || allocation;
    const allocationIp = attrs?.ip_alias || attrs?.alias || attrs?.bind_ip || attrs?.ip;

    if (allocationIp) {
      return allocationIp;
    }
  }

  return (
    source?.sftp_details?.host ||
    source?.sftp_details?.ip ||
    source?.node_details?.fqdn ||
    source?.node?.fqdn ||
    null
  );
}

function applySftpIpMode(server, mode) {
  if (!server || typeof server !== "object") {
    return server;
  }

  const normalizedMode = normalizeSftpIpMode(mode);
  const resolvedHost = resolveSftpHost(server, normalizedMode);

  if (server?.attributes && typeof server.attributes === "object") {
    return {
      ...server,
      attributes: {
        ...server.attributes,
        sftp_details: {
          ...(server.attributes.sftp_details || {}),
          ip: resolvedHost,
          host: resolvedHost,
          mode: normalizedMode,
        },
      },
    };
  }

  return {
    ...server,
    sftp_details: {
      ...(server.sftp_details || {}),
      ip: resolvedHost,
      host: resolvedHost,
      mode: normalizedMode,
    },
  };
}

module.exports = {
  SFTP_IP_MODE_KEY,
  DEFAULT_SFTP_IP_MODE,
  SFTP_IP_MODES: Array.from(SFTP_IP_MODES),
  normalizeSftpIpMode,
  getSftpIpMode,
  setSftpIpMode,
  resolveSftpHost,
  applySftpIpMode,
};
