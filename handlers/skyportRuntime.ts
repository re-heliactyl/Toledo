import * as skyportModule from "./skyport.ts";
import type {
  SkyportApplicationServerAttributes,
  SkyportResourceEnvelope,
} from "./skyport.ts";
import * as adaptersModule from "./skyportAdapters.ts";
import type { AdaptedApplicationServer } from "./skyportAdapters.ts";
import { getSuspendedServerIdSet } from "./suspensions.ts";
import { getSftpIpMode } from "./sftp.ts";

export * from "./skyport.ts";
export * from "./skyportAdapters.ts";

/**
 * Adapts an array of Skyport application server envelopes with per-server suspension
 * status and the panel-wide SFTP IP mode resolved in parallel.
 */
export async function adaptApplicationServersWithContext(
  db: unknown,
  rawServers: Array<SkyportResourceEnvelope<SkyportApplicationServerAttributes>>,
): Promise<AdaptedApplicationServer[]> {
  if (!Array.isArray(rawServers) || rawServers.length === 0) {
    return [];
  }

  const serverIds = rawServers.map((srv) => String(srv.attributes.id));
  const [suspendedSet, sftpMode] = await Promise.all([
    getSuspendedServerIdSet(db as Parameters<typeof getSuspendedServerIdSet>[0], serverIds),
    getSftpIpMode(db as Parameters<typeof getSftpIpMode>[0]),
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
export async function adaptApplicationServerWithContext(
  db: unknown,
  rawServer: SkyportResourceEnvelope<SkyportApplicationServerAttributes> | null | undefined,
): Promise<AdaptedApplicationServer | null> {
  if (!rawServer) {
    return null;
  }

  const [adapted] = await adaptApplicationServersWithContext(db, [rawServer]);
  return adapted || null;
}

export default {
  ...skyportModule,
  ...adaptersModule,
  adaptApplicationServersWithContext,
  adaptApplicationServerWithContext,
};
