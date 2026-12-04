import { skyport, adaptApplicationServersWithContext } from "./skyportRuntime.ts";
import type { AdaptedApplicationServer } from "./skyportAdapters.ts";
import type { SftpReadDb } from "./sftp.ts";
import type { SuspensionDb } from "./suspensions.ts";

export interface GetServersDb {
  serverSuspension?: SuspensionDb["serverSuspension"];
  heliactyl?: SftpReadDb["heliactyl"];
}

/**
 * Retrieves all servers from Skyport Panel using O(1) cursor pagination.
 */
export default async function getServers(
  db: GetServersDb | null = null,
): Promise<AdaptedApplicationServer[]> {
  const rawServers = await skyport.application.servers.listAll({
    include: "user,node,cargo,allocation",
  });

  return adaptApplicationServersWithContext(db, rawServers);
}
