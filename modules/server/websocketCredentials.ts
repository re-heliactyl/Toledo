import { skyport } from "../../handlers/skyportRuntime.ts";
import type { Application } from "express";
import type { PrismaClient } from "../../generated/sqlite-client/index.js";

export const HeliactylModule = {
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

export interface WebSocketCredentialsData {
  socket: string;
  token: string;
  expires_at: string | null;
}

export interface WebSocketCredentialsPayload {
  object: string;
  data: WebSocketCredentialsData;
  attributes: WebSocketCredentialsData;
}

interface CachedWebSocketEntry {
  data: WebSocketCredentialsPayload;
  expiresAt: number;
}

const MAX_WEBSOCKET_CREDENTIAL_TTL_MS = 9 * 60 * 1000;
const MIN_WEBSOCKET_CREDENTIAL_TTL_MS = 15 * 1000;
const EXPIRY_SAFETY_BUFFER_MS = 60 * 1000;

const websocketCredentialCache = new Map<string, CachedWebSocketEntry>();
const websocketCredentialRequests = new Map<string, Promise<WebSocketCredentialsPayload>>();

function computeCacheTtlMs(expiresAtIso: string | null | undefined): number {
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

function getCachedWebSocketCredentials(serverId: string | number): WebSocketCredentialsPayload | null {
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

export function invalidateWebSocketCredentials(serverId: string | number): void {
  const key = String(serverId);
  websocketCredentialCache.delete(key);
  websocketCredentialRequests.delete(key);
}

export async function fetchWebSocketCredentials({
  serverId,
}: {
  serverId: string | number;
}): Promise<WebSocketCredentialsPayload> {
  const key = String(serverId);
  const cachedCredentials = getCachedWebSocketCredentials(key);
  if (cachedCredentials) {
    return cachedCredentials;
  }

  const inFlightRequest = websocketCredentialRequests.get(key);
  if (inFlightRequest) {
    return inFlightRequest;
  }

  let requestPromise: Promise<WebSocketCredentialsPayload>;
  requestPromise = skyport.client.servers
    .websocket(key)
    .then((envelope) => {
      const attrs = envelope?.attributes ?? { socket: "", token: "", expires_at: null };
      const credentials: WebSocketCredentialsData = {
        socket: attrs.socket,
        token: attrs.token,
        expires_at: attrs.expires_at ?? null,
      };

      const payload: WebSocketCredentialsPayload = {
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

export async function load(_app?: Application, _db?: PrismaClient): Promise<void> {}

export default {
  HeliactylModule,
  load,
  fetchWebSocketCredentials,
  invalidateWebSocketCredentials,
};
