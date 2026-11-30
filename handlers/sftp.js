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
  if (!db?.heliactyl || typeof db.heliactyl.findUnique !== "function") {
    return DEFAULT_SFTP_IP_MODE;
  }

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

module.exports = {
  SFTP_IP_MODE_KEY,
  DEFAULT_SFTP_IP_MODE,
  SFTP_IP_MODES: Array.from(SFTP_IP_MODES),
  normalizeSftpIpMode,
  getSftpIpMode,
  setSftpIpMode,
};
