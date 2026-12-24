import * as skyportModule from "./skyport.ts";
import type {
  SkyportApplicationServerAttributes,
  SkyportCargoVariable,
  SkyportResourceEnvelope,
} from "./skyport.ts";
import * as adaptersModule from "./skyportAdapters.ts";
import type { AdaptedApplicationServer } from "./skyportAdapters.ts";
import { getSuspendedServerIdSet } from "./suspensions.ts";
import { getSftpIpMode } from "./sftp.ts";

export * from "./skyport.ts";
export * from "./skyportAdapters.ts";

export interface CargoDefinitionDb {
  eggConfig: {
    findMany: (args: {
      where: { skyportCargoId: { in: number[] } };
      select: { skyportCargoId: true; variables: true };
    }) => Promise<Array<{ skyportCargoId: number; variables: string }>>;
  };
}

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

/**
 * Removes hidden Cargo variables from server objects before they reach a customer.
 * Fails closed: without a readable synced definition, no variable value is exposed.
 */
export async function hideCargoVariables(
  db: CargoDefinitionDb,
  servers: AdaptedApplicationServer[],
): Promise<AdaptedApplicationServer[]> {
  if (servers.length === 0) {
    return [];
  }

  const definitions = new Map<number, SkyportCargoVariable[]>();
  try {
    const cargoIds = [...new Set(servers.map((server) => server.attributes.cargo_id))];
    const rows = await db.eggConfig.findMany({
      where: { skyportCargoId: { in: cargoIds } },
      select: { skyportCargoId: true, variables: true },
    });
    for (const row of rows) {
      definitions.set(row.skyportCargoId, JSON.parse(row.variables) as SkyportCargoVariable[]);
    }
  } catch (error: unknown) {
    console.error(
      "[Skyport] Failed to load Cargo variable definitions:",
      error instanceof Error ? error.message : String(error),
    );
  }

  return servers.map((server) => {
    const { attributes } = server;
    const variables = adaptersModule.filterViewableEnvironment(
      attributes.variables,
      definitions.get(attributes.cargo_id) ?? [],
    );
    return {
      ...server,
      attributes: {
        ...attributes,
        variables,
        container: { ...attributes.container, environment: variables },
      },
    };
  });
}

export default {
  ...skyportModule,
  ...adaptersModule,
  adaptApplicationServersWithContext,
  adaptApplicationServerWithContext,
  hideCargoVariables,
};
