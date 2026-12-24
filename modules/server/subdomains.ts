/* --------------------------------------------- */
/* subdomains                                    */
/* --------------------------------------------- */

import express from "express";
import type { Application, Request, Response } from "express";
import type { Prisma, PrismaClient } from "../../generated/sqlite-client/index.js";
import axios from "axios";
import { validate, schemas } from "../../handlers/validate.ts";
import loadConfig from "../../handlers/config.ts";
import createAuthz from "../../handlers/authz.ts";
import { ownsServer, requireServerPermission } from "./core.ts";
import { recordServerActivity } from "../../handlers/activityLog.ts";
import { skyport, extractSkyportError } from "../../handlers/skyportRuntime.ts";
import { isServerSuspended } from "../../handlers/suspensions.ts";

interface CloudflareDomainConfig {
  name: string;
  domain: string;
  zone_id: string;
  enabled?: boolean;
  is_default?: boolean;
}

interface CloudflareSettings {
  cloudflare?: {
    api_token?: string;
    max_subdomains_per_server?: number;
    domains?: CloudflareDomainConfig[];
  };
}

interface CloudflareDnsResponse {
  success?: boolean;
  errors?: unknown[];
  result?: {
    id?: string;
  };
}

const settings = loadConfig("./config.toml") as CloudflareSettings;

const CF_API_URL = "https://api.cloudflare.com/client/v4";
const CF_CREATE_TIMEOUT_MS = 30_000;

const subdomainCreationQueues = new Map<string, Promise<void>>();

/**
 * Runs `handler` for one request at a time per server, so that the limit check sees the row
 * of every earlier creation. Place it after the middleware that sets `req.serverIdentifier`.
 */
function serializeByServer(handler: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response): Promise<unknown> => {
    const key = req.serverIdentifier || String(req.params.id);
    const previous = subdomainCreationQueues.get(key) ?? Promise.resolve();
    const result = previous.then(() => handler(req, res));
    const settled = result.then(() => {}, () => {}).finally(() => {
      if (subdomainCreationQueues.get(key) === settled) subdomainCreationQueues.delete(key);
    });
    subdomainCreationQueues.set(key, settled);
    return result;
  };
}

export const HeliactylModule = {
  name: "Server -> Subdomains",
  version: "1.1.0",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Cloudflare DNS subdomain management for Skyport game servers",
  author: {
    name: "aachul123",
    email: "ludo@overnode.fr",
    url: "https://achul123.pages.dev/",
  },
  dependencies: [{ name: "server/core", optional: false }],
  permissions: [],
  routes: [],
  config: {},
  hooks: [],
  tags: ["core"],
  license: "MIT",
};

async function createCloudflareRecord(
  zoneId: string,
  recordData: Record<string, unknown>,
): Promise<CloudflareDnsResponse> {
  const response = await axios.post<CloudflareDnsResponse>(
    `${CF_API_URL}/zones/${zoneId}/dns_records`,
    recordData,
    {
      // A stalled call would otherwise block the server's creation queue.
      timeout: CF_CREATE_TIMEOUT_MS,
      headers: {
        Authorization: `Bearer ${settings.cloudflare?.api_token}`,
        "Content-Type": "application/json",
      },
    },
  );
  return response.data;
}

async function deleteCloudflareRecord(zoneId: string, recordId: string): Promise<void> {
  await axios.delete(`${CF_API_URL}/zones/${zoneId}/dns_records/${recordId}`, {
    headers: {
      Authorization: `Bearer ${settings.cloudflare?.api_token}`,
      "Content-Type": "application/json",
    },
  });
}

async function getServerAllocation(
  serverId: string,
): Promise<{ ip: string | undefined; port: number }> {
  const serverEnvelope = await skyport.client.servers.get(serverId, "allocation,allocations");
  const attrs = serverEnvelope.attributes || {};
  const primaryAllocation =
    attrs.allocation ||
    (Array.isArray(attrs.allocations)
      ? attrs.allocations.find((a) => a.is_primary) || attrs.allocations[0]
      : null);

  if (!primaryAllocation) {
    throw new Error("No allocation found for server");
  }

  return {
    ip: primaryAllocation.ip_alias || primaryAllocation.bind_ip,
    port: primaryAllocation.port,
  };
}

function isValidSubdomainName(name: string): boolean {
  return /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(name);
}

async function removeSubdomains(
  db: PrismaClient,
  where: Prisma.ServerSubdomainWhereInput,
): Promise<void> {
  const subdomains = await db.serverSubdomain.findMany({ where });

  for (const subdomain of subdomains) {
    try {
      await deleteCloudflareRecord(subdomain.zoneId, subdomain.recordId);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(`Failed to delete Cloudflare record ${subdomain.recordId}:`, msg);
    }
  }

  await db.serverSubdomain.deleteMany({ where });
}

export async function removeServerSubdomains(
  db: PrismaClient,
  serverId: string | number | Array<string | number>,
): Promise<void> {
  const serverIds = Array.isArray(serverId) ? serverId.map(String) : [String(serverId)];
  await removeSubdomains(db, { serverId: { in: serverIds } });
}

/**
 * Detaches a user from the subdomains they created, so that deleting the user does not
 * cascade to rows whose DNS record is still live. Call it once their own servers are deleted.
 * Subdomains of another user's server move to that owner; the others are removed with their record.
 */
export async function releaseUserSubdomains(db: PrismaClient, userId: string): Promise<void> {
  const subdomains = await db.serverSubdomain.findMany({
    where: { userId },
    select: { id: true, serverId: true },
  });

  for (const { id, serverId } of subdomains) {
    let ownerSkyportId: number | null = null;
    try {
      ownerSkyportId = (await skyport.application.servers.get(serverId)).attributes.user_id ?? null;
    } catch (error) {
      if (extractSkyportError(error).status !== 404) throw error;
    }

    const owner = ownerSkyportId
      ? await db.user.findUnique({ where: { skyportId: ownerSkyportId }, select: { id: true } })
      : null;

    if (owner && owner.id !== userId) {
      await db.serverSubdomain.updateMany({ where: { id }, data: { userId: owner.id } });
    } else {
      await removeSubdomains(db, { id });
    }
  }
}

export async function load(app: Application, db: PrismaClient): Promise<void> {
  const router = express.Router();
  const authz = createAuthz(db);

  router.get(
    "/subdomains/domains",
    validate(schemas.emptyPayload, "query"),
    async (_req: Request, res: Response) => {
      try {
        const domains = (settings.cloudflare?.domains || [])
          .filter((d) => d.enabled)
          .map((d) => ({
            name: d.name,
            domain: d.domain,
            isDefault: d.is_default || false,
          }));

        res.json(domains);
      } catch (error) {
        console.error("Error fetching domains:", error);
        res.status(500).json({ error: "Failed to fetch domains" });
      }
    },
  );

  router.get(
    "/server/:id/subdomains",
    validate(schemas.serverIdParam, "params"),
    authz.requirePanelSession,
    ownsServer,
    async (req: Request, res: Response) => {
      try {
        const serverId = req.serverIdentifier || String(req.params.id);
        const subdomains = await db.serverSubdomain.findMany({
          where: { serverId },
        });

        res.json(subdomains);
      } catch (error) {
        console.error("Error fetching subdomains:", error);
        res.status(500).json({ error: "Failed to fetch subdomains" });
      }
    },
  );

  router.post(
    "/server/:id/subdomains",
    validate(schemas.serverIdParam, "params"),
    authz.requirePanelSession,
    requireServerPermission(["network.update", "subdomain.manage"]),
    validate(schemas.subdomainCreate),
    serializeByServer(async (req: Request, res: Response) => {
      try {
        const sessionUser = authz.getSessionUser(req);
        if (!sessionUser?.id) {
          return res.status(401).json({ error: "Unauthorized" });
        }
        const serverId = req.serverIdentifier || String(req.params.id);
        if (
          await isServerSuspended(db, [
            serverId,
            req.serverNumericId ?? req.matchedServer?.attributes?.id,
          ])
        ) {
          return res.status(403).json({ error: "Server is suspended" });
        }
        const { subdomain, domainName } = req.body as {
          subdomain?: string;
          domainName?: string;
        };

        if (!subdomain) {
          return res.status(400).json({ error: "Subdomain name is required" });
        }

        if (!isValidSubdomainName(subdomain)) {
          return res.status(400).json({
            error:
              "Invalid subdomain format. Must be 1-63 characters, lowercase alphanumeric, cannot start or end with hyphen",
          });
        }

        const maxSubdomains = settings.cloudflare?.max_subdomains_per_server || 2;
        const existingCount = await db.serverSubdomain.count({
          where: { serverId },
        });

        if (existingCount >= maxSubdomains) {
          return res.status(400).json({
            error: `Maximum number of subdomains (${maxSubdomains}) reached for this server`,
          });
        }

        const availableDomains = (settings.cloudflare?.domains || []).filter((d) => d.enabled);
        let selectedDomain = availableDomains.find((d) => d.domain === domainName);

        if (!selectedDomain && domainName) {
          return res.status(400).json({ error: "Invalid domain specified" });
        }

        if (!selectedDomain) {
          selectedDomain = availableDomains.find((d) => d.is_default) || availableDomains[0];
        }

        if (!selectedDomain) {
          return res.status(400).json({ error: "No available domains configured" });
        }

        const existingSubdomain = await db.serverSubdomain.findFirst({
          where: {
            name: subdomain,
            domain: selectedDomain.domain,
          },
        });

        if (existingSubdomain) {
          return res.status(400).json({ error: "This subdomain already exists" });
        }

        const allocation = await getServerAllocation(serverId);

        const zoneId = selectedDomain.zone_id;
        const recordName = `_minecraft._tcp.${subdomain}.${selectedDomain.domain}`;

        const cfRecord = await createCloudflareRecord(zoneId, {
          type: "SRV",
          name: recordName,
          ttl: 1,
          proxied: false,
          data: {
            service: "_minecraft",
            proto: "_tcp",
            name: subdomain,
            priority: 0,
            weight: 5,
            port: allocation.port,
            target: allocation.ip,
          },
          comment: `Toledo - Server ${serverId}`,
        });

        if (!cfRecord?.success || !cfRecord.result?.id) {
          return res.status(400).json({
            error: "Failed to create DNS record",
            details: cfRecord?.errors,
          });
        }

        const recordId = cfRecord.result.id;

        const newSubdomain = await db.serverSubdomain.create({
          data: {
            serverId,
            userId: sessionUser.id,
            name: subdomain,
            domain: selectedDomain.domain,
            zoneId,
            recordId,
          },
        });

        await recordServerActivity(db, req, serverId, "subdomain_created", {
          subdomain: `${subdomain}.${selectedDomain.domain}`,
          domain: selectedDomain.domain,
        });

        res.status(201).json(newSubdomain);
      } catch (error) {
        console.error("Error creating subdomain:", error);
        if (axios.isAxiosError(error) && error.response) {
          return res.status(400).json({
            error: "Failed to create subdomain",
            details: error.response.data,
          });
        }
        res.status(500).json({ error: "Failed to create subdomain" });
      }
    }),
  );

  router.delete(
    "/server/:id/subdomains/:subdomainId",
    validate(schemas.subdomainIdParam, "params"),
    authz.requirePanelSession,
    requireServerPermission(["network.update", "subdomain.manage"]),
    async (req: Request, res: Response) => {
      try {
        const serverId = req.serverIdentifier || String(req.params.id);
        if (
          await isServerSuspended(db, [
            serverId,
            req.serverNumericId ?? req.matchedServer?.attributes?.id,
          ])
        ) {
          return res.status(403).json({ error: "Server is suspended" });
        }
        const subdomainId = String(req.params.subdomainId);

        const subdomain = await db.serverSubdomain.findFirst({
          where: {
            id: subdomainId,
            serverId,
          },
        });

        if (!subdomain) {
          return res.status(404).json({ error: "Subdomain not found" });
        }

        try {
          await deleteCloudflareRecord(subdomain.zoneId, subdomain.recordId);
        } catch (cfError) {
          const msg = cfError instanceof Error ? cfError.message : String(cfError);
          console.error("Failed to delete Cloudflare record:", msg);
        }

        await db.serverSubdomain.delete({
          where: { id: subdomainId },
        });

        await recordServerActivity(db, req, serverId, "subdomain_deleted", {
          subdomain: `${subdomain.name}.${subdomain.domain}`,
          domain: subdomain.domain,
        });

        res.status(204).send();
      } catch (error) {
        console.error("Error deleting subdomain:", error);
        res.status(500).json({ error: "Failed to delete subdomain" });
      }
    },
  );

  app.use("/api/v5/", router);
}

export default { HeliactylModule, load, removeServerSubdomains };
