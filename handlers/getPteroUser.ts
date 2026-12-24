import {
  skyport,
  adaptUser,
  adaptApplicationServersWithContext,
  extractSkyportError,
  hideCargoVariables,
  type CargoDefinitionDb,
} from "./skyportRuntime.ts";
import type { AdaptedUser } from "./skyportAdapters.ts";
import type { SftpReadDb } from "./sftp.ts";
import type { SuspensionDb } from "./suspensions.ts";

export interface GetPteroUserDb extends CargoDefinitionDb {
  user: {
    findUnique: (args: {
      where: { id: string };
      select: { skyportId: true };
    }) => Promise<{ skyportId: number | null } | null>;
  };
  serverSuspension?: SuspensionDb["serverSuspension"];
  heliactyl?: SftpReadDb["heliactyl"];
}

/**
 * Fetches a Toledo user's Skyport Panel account together with all owned servers
 * using O(1) cursor pagination and adapts the result into Toledo's unified format.
 * The result is served to customers, so hidden Cargo variables are removed.
 */
export default async function getPteroUser(
  userid: string,
  db: GetPteroUserDb,
): Promise<AdaptedUser> {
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

    const adaptedServers = await hideCargoVariables(
      db,
      await adaptApplicationServersWithContext(db, rawServers),
    );

    return adaptUser(skyportUser, adaptedServers);
  } catch (error: unknown) {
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
}
