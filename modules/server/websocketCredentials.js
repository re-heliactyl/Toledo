"use strict";

const { skyport } = require("../../handlers/skyportRuntime");

const HeliactylModule = {
  name: "WebSocket Credentials",
  version: "1.1.0",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Skyport WebSocket credential caching and request deduplication",
  author: {
    name: "aachul123",
    email: "ludo@overnode.fr",
    url: "https://achul123.pages.dev/",
  },
  dependencies: [],
  permissions: [],
  routes: [],
  config: {},
  hooks: [],
  tags: ["server", "websocket"],
  license: "MIT",
};

const MAX_WEBSOCKET_CREDENTIAL_TTL_MS = 9 * 60 * 1000;
const MIN_WEBSOCKET_CREDENTIAL_TTL_MS = 15 * 1000;
const EXPIRY_SAFETY_BUFFER_MS = 60 * 1000;

const websocketCredentialCache = new Map();
const websocketCredentialRequests = new Map();

function computeCacheTtlMs(expiresAtIso) {
  if (expiresAtIso) {
    const parsedExpiry = Date.parse(expiresAtIso);
    if (Number.isFinite(parsedExpiry)) {
      const remaining = parsedExpiry - Date.now() - EXPIRY_SAFETY_BUFFER_MS;
      if (remaining < MIN_WEBSOCKET_CREDENTIAL_TTL_MS) {
        return 0;
      }
      return Math.min(MAX_WEBSOCKET_CREDENTIAL_TTL_MS, remaining);
    }
  }
  return MAX_WEBSOCKET_CREDENTIAL_TTL_MS;
}

function getCachedWebSocketCredentials(serverId) {
  const key = String(serverId);
  const cachedEntry = websocketCredentialCache.get(key);

  if (!cachedEntry) {
    return null;
  }

  if (cachedEntry.expiresAt <= Date.now()) {
    websocketCredentialCache.delete(key);
    return null;
  }

  return cachedEntry.data;
}

function invalidateWebSocketCredentials(serverId) {
  const key = String(serverId);
  websocketCredentialCache.delete(key);
  websocketCredentialRequests.delete(key);
}

async function fetchWebSocketCredentials({ serverId }) {
  const key = String(serverId);
  const cachedCredentials = getCachedWebSocketCredentials(key);
  if (cachedCredentials) {
    return cachedCredentials;
  }

  const inFlightRequest = websocketCredentialRequests.get(key);
  if (inFlightRequest) {
    return inFlightRequest;
  }

  let requestPromise;
  requestPromise = skyport.client.servers
    .websocket(key)
    .then((envelope) => {
      const attrs = envelope?.attributes || {};
      const credentials = {
        socket: attrs.socket,
        token: attrs.token,
        expires_at: attrs.expires_at || null,
      };

      const payload = {
        object: "websocket_credentials",
        data: credentials,
        attributes: credentials,
      };

      // Only write cache if this attempt was not invalidated while in flight.
      if (websocketCredentialRequests.get(key) === requestPromise) {
        const ttlMs = computeCacheTtlMs(attrs.expires_at);
        if (ttlMs > 0) {
          websocketCredentialCache.set(key, {
            data: payload,
            expiresAt: Date.now() + ttlMs,
          });
        }
      }

      return payload;
    })
    .finally(() => {
      if (websocketCredentialRequests.get(key) === requestPromise) {
        websocketCredentialRequests.delete(key);
      }
    });

  websocketCredentialRequests.set(key, requestPromise);

  return requestPromise;
}

module.exports = {
  HeliactylModule,
  load: async function () {},
  fetchWebSocketCredentials,
  invalidateWebSocketCredentials,
};
