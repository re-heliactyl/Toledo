import axios from "axios";
import type { Application, Request, Response } from "express";
import type { Prisma, PrismaClient } from "../generated/sqlite-client/index.js";
import loadConfig, { type ToledoSettings } from "../handlers/config.ts";
import { paginate, getPaginationParams } from "../handlers/pagination.ts";
import { validate, schemas } from "../handlers/validate.ts";
import createAuthz, { type AuthzDb, type AuthzRequest } from "../handlers/authz.ts";
import log from "../handlers/log.ts";
import { skyport } from "../handlers/skyportRuntime.ts";
import { getSuspendedServerIdSet, type SuspensionDb } from "../handlers/suspensions.ts";
import { adminWriteRateLimit } from "../handlers/rateLimit.ts";
import { getTicketsConfig, setTicketsConfig, isTicketsEnabled } from "../handlers/ticketsConfig.ts";
import { sendTicketReplyDM } from "./auth_discord.ts";

const settings = loadConfig("./config.toml");

interface TicketMessageRecord {
  id: string;
  ticketId: string;
  userId: string;
  content: string;
  isStaff: boolean;
  isSystem: boolean;
  createdAt: Date;
}

interface TicketWithMessages {
  id: string;
  userId: string;
  subject: string;
  description: string;
  priority: string;
  category: string;
  status: string;
  createdAt: Date;
  updatedAt: Date;
  messages?: TicketMessageRecord[];
}

interface FormattedTicketMessage {
  id: string;
  content: string;
  timestamp: number;
  timeAgo: string;
  isStaff: boolean;
  isSystem: boolean;
  userId: string;
}

interface TicketCustomerInfo {
  id: string;
  skyportId: number | null;
  pterodactylId: number | null;
  username: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  rootAdmin: boolean;
  createdAt: Date | string | null;
  coins: number;
  packageName: string | null;
  packageRAM: number;
  packageDisk: number;
  packageCpu: number;
  packageServers: number;
  extraRAM: number;
  extraDisk: number;
  extraCpu: number;
  extraServers: number;
  totalRAM: number;
  totalDisk: number;
  totalCpu: number;
  totalServers: number;
}

interface TicketOwnedServer {
  id: number;
  name: string;
  identifier: string;
  uuid: string;
  suspended: boolean;
  limits: {
    memory: number;
    disk: number;
    cpu: number;
  };
  node: string;
  status: string;
  internalId: number;
}

interface FormattedTicket {
  id: string;
  subject: string;
  description: string;
  status: string;
  priority: string;
  category: string;
  created: number;
  updated: number;
  displayId: string;
  timeAgo: string;
  userId: string;
  messages?: FormattedTicketMessage[];
  customer?: TicketCustomerInfo;
  ownedServers?: TicketOwnedServer[];
}

interface PackageResources {
  ram?: number;
  disk?: number;
  cpu?: number;
  servers?: number;
}

interface PackagesConfig {
  default?: string;
  list?: Record<string, PackageResources>;
}

interface SupportAppLocals {
  invalidatePublicSettingsCache?: () => void;
}

/**
 * Send a ticket notification to the dedicated ticket webhook if configured,
 * otherwise fall back to the main logging webhook.
 */
function logTicket(action: string, message: string): void {
  const loggingConfig = settings.logging as
    | (ToledoSettings["logging"] & { ticket_webhook?: string })
    | undefined;
  const ticketWebhook = loggingConfig?.ticket_webhook;
  if (ticketWebhook && ticketWebhook.trim() !== "") {
    axios
      .post(ticketWebhook, {
        embeds: [
          {
            color: 0x5865f2,
            title: `Ticket: \`${action}\``,
            description: message,
            author: {
              name: "Matt James",
              email: "me@ether.pizza",
              url: "https://ether.pizza",
            },
            contributors: [
              {
                name: "aachul123",
                email: "ludo@overnode.fr",
                url: "https://achul123.pages.dev/",
              },
            ],
            thumbnail: { url: settings.website?.logo || "" },
          },
        ],
      })
      .catch(() => {});
  } else {
    log(action, message);
  }
}

/* Ensure platform release target is met */
export const HeliactylModule = {
  name: "Support Tickets",
  version: "1.2.1",
  api_level: 4,
  target_platform: "11.0.0",
  description: "Support ticket system integrated with Skyport Panel v1",
  author: {
    name: "Matt James",
    email: "me@ether.pizza",
    url: "https://ether.pizza",
  },
  contributors: [{ name: "achul123", email: "achul123@users.noreply.github.com", url: "https://github.com/achul123" }],
  dependencies: [],
  permissions: [],
  routes: [],
  config: {},
  hooks: [],
  tags: ["core"],
  license: "MIT",
};

function getPackagesConfig(): PackagesConfig {
  const clientConfig = settings.api?.client as { packages?: PackagesConfig } | undefined;
  return clientConfig?.packages || {};
}

export async function load(app: Application, db: PrismaClient): Promise<void> {
  const authz = createAuthz(db as unknown as AuthzDb);

  // Middleware to check admin status
  async function checkAdmin(
    req: Request,
    _res: Response,
    _settings: ToledoSettings,
    _db: PrismaClient,
  ): Promise<boolean> {
    return authz.getAdminStatus(req as unknown as AuthzRequest);
  }

  function sendTicketsDisabled(res: Response): Response {
    return res.status(403).json({
      error: "Support tickets are currently disabled by the administrator",
      code: "TICKETS_DISABLED",
    });
  }

  // Get tickets config and counts (admin only)
  app.get(
    "/api/admin/tickets/config",
    validate(schemas.emptyPayload, "query"),
    async (req: Request, res: Response) => {
      try {
        const authReq = req as unknown as AuthzRequest;
        if (!(await authz.hasPermission(authReq, "admin.settings.manage"))) {
          return res.status(403).json({ error: "Forbidden" });
        }

        const [config, tickets] = await Promise.all([
          getTicketsConfig(db),
          db.ticket.findMany({ select: { status: true } }),
        ]);

        const openTicketsCount = tickets.filter((t) => t.status === "open").length;
        const closedTicketsCount = tickets.filter((t) => t.status === "closed").length;

        return res.json({
          enabled: config.enabled,
          openTicketsCount,
          closedTicketsCount,
          totalTicketsCount: tickets.length,
        });
      } catch (error: unknown) {
        console.error("Error fetching tickets config:", error);
        return res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // Enable/disable support tickets (admin only)
  app.patch(
    "/api/admin/tickets/config",
    adminWriteRateLimit,
    validate(schemas.ticketsConfigUpdate),
    async (req: Request, res: Response) => {
      try {
        const authReq = req as unknown as AuthzRequest;
        if (!(await authz.hasPermission(authReq, "admin.settings.manage"))) {
          return res.status(403).json({ error: "Forbidden" });
        }

        const { enabled } = req.body as { enabled: boolean };
        const previous = await getTicketsConfig(db);
        const updatedConfig = await setTicketsConfig(db, { enabled });

        const locals = app.locals as SupportAppLocals | undefined;
        if (typeof locals?.invalidatePublicSettingsCache === "function") {
          locals.invalidatePublicSettingsCache();
        }

        if (previous.enabled !== updatedConfig.enabled) {
          const actor = authz.getSessionUser(authReq)?.username || "Admin";
          if (updatedConfig.enabled) {
            log("tickets enabled", `${actor} enabled the support ticket system.`);
          } else {
            log("tickets disabled", `${actor} disabled the support ticket system.`);
          }
        }

        return res.json({
          success: true,
          enabled: updatedConfig.enabled,
          config: updatedConfig,
        });
      } catch (error: unknown) {
        console.error("Error updating tickets config:", error);
        return res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // Get ticket statistics (admin only)
  app.get(
    "/api/tickets/stats",
    validate(schemas.emptyPayload, "query"),
    async (req: Request, res: Response) => {
      if (!(await checkAdmin(req, res, settings, db))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const tickets = await db.ticket.findMany({ include: { messages: true } });

        const stats = {
          total: tickets.length,
          open: tickets.filter((t) => t.status === "open").length,
          closed: tickets.filter((t) => t.status === "closed").length,
          priorities: {
            low: tickets.filter((t) => t.priority === "low").length,
            medium: tickets.filter((t) => t.priority === "medium").length,
            high: tickets.filter((t) => t.priority === "high").length,
            urgent: tickets.filter((t) => t.priority === "urgent").length,
          },
          categories: {
            technical: tickets.filter((t) => t.category === "technical").length,
            billing: tickets.filter((t) => t.category === "billing").length,
            general: tickets.filter((t) => t.category === "general").length,
            abuse: tickets.filter((t) => t.category === "abuse").length,
          },
          averageResponseTime: calculateAverageResponseTime(tickets),
          ticketsLastWeek: tickets.filter(
            (t) => t.createdAt.getTime() > Date.now() - 7 * 24 * 60 * 60 * 1000,
          ).length,
        };

        res.json(stats);
      } catch (error) {
        console.error("Error fetching ticket statistics:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // Get ticket count for user
  app.get(
    "/api/tickets/count",
    validate(schemas.emptyPayload, "query"),
    async (req: Request, res: Response) => {
      const authReq = req as unknown as AuthzRequest;
      if (!authz.hasUserSession(authReq)) return res.status(401).json({ error: "Unauthorized" });
      const sessionUser = authz.getSessionUser(authReq);
      if (!sessionUser) return res.status(401).json({ error: "Unauthorized" });

      if (!(await isTicketsEnabled(db)) && !(await checkAdmin(req, res, settings, db))) {
        return sendTicketsDisabled(res);
      }

      try {
        const userTickets = await db.ticket.findMany({
          where: { userId: String(sessionUser.id) },
        });

        const counts = {
          total: userTickets.length,
          open: userTickets.filter((t) => t.status === "open").length,
          closed: userTickets.filter((t) => t.status === "closed").length,
        };

        res.json(counts);
      } catch (error) {
        console.error("Error fetching ticket counts:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // Get recent activity for admin dashboard
  app.get(
    "/api/tickets/activity",
    validate(schemas.emptyPayload, "query"),
    async (req: Request, res: Response) => {
      if (!(await checkAdmin(req, res, settings, db))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const tickets = await db.ticket.findMany({ include: { messages: true } });
        const activity: Array<{
          type: string;
          ticketId: string;
          subject: string;
          timestamp: number;
          isStaff: boolean;
          content: string;
        }> = [];

        // Get recent messages from all tickets
        tickets.forEach((ticket) => {
          ticket.messages.forEach((message) => {
            activity.push({
              type: "message",
              ticketId: ticket.id,
              subject: ticket.subject,
              timestamp: message.createdAt.getTime(),
              isStaff: message.isStaff,
              content: message.content,
            });
          });
        });

        // Sort by timestamp descending and limit to 50 items
        activity.sort((a, b) => b.timestamp - a.timestamp);
        const recentActivity = activity.slice(0, 50);

        res.json(recentActivity);
      } catch (error) {
        console.error("Error fetching ticket activity:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // Search tickets (admin only) with pagination
  app.get(
    "/api/tickets/search",
    validate(schemas.emptyPayload, "query"),
    async (req: Request, res: Response) => {
      if (!(await checkAdmin(req, res, settings, db))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const queryObj = req.query as Record<string, unknown>;
        const query = typeof queryObj.query === "string" ? queryObj.query : undefined;
        const status = typeof queryObj.status === "string" ? queryObj.status : undefined;
        const priority = typeof queryObj.priority === "string" ? queryObj.priority : undefined;
        const category = typeof queryObj.category === "string" ? queryObj.category : undefined;

        const where: Prisma.TicketWhereInput = {};
        if (status) where.status = status;
        if (priority) where.priority = priority;
        if (category) where.category = category;

        if (query) {
          where.OR = [
            { subject: { contains: query } },
            { messages: { some: { content: { contains: query } } } },
          ];
        }

        const tickets = await db.ticket.findMany({
          where,
          include: { messages: true },
          orderBy: { createdAt: "desc" },
        });

        // Format tickets for display
        const formattedTickets = tickets.map((ticket) => formatTicketForDisplay(ticket, false));

        // Paginate results
        const { page, perPage } = getPaginationParams(queryObj);
        const paginatedResult = paginate(formattedTickets, page, perPage);

        res.json(paginatedResult);
      } catch (error) {
        console.error("Error searching tickets:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // Export tickets to CSV (admin only)
  app.get(
    "/api/tickets/export",
    validate(schemas.emptyPayload, "query"),
    async (req: Request, res: Response) => {
      if (!(await checkAdmin(req, res, settings, db))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const tickets = await db.ticket.findMany({ include: { messages: true } });
        let csv = "Ticket ID,Subject,Status,Priority,Category,Created,Updated,Messages\n";

        tickets.forEach((ticket) => {
          csv += `${ticket.id},${escapeCsvField(ticket.subject)},${ticket.status},${ticket.priority},${ticket.category},${ticket.createdAt.toISOString()},${ticket.updatedAt.toISOString()},${ticket.messages.length}\n`;
        });

        res.setHeader("Content-Type", "text/csv");
        res.setHeader("Content-Disposition", "attachment; filename=tickets.csv");
        res.send(csv);
      } catch (error) {
        console.error("Error exporting tickets:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // Helper function to escape CSV fields
  function escapeCsvField(field: unknown): string {
    if (typeof field !== "string") return String(field ?? "");
    return `"${field.replace(/"/g, '""')}"`;
  }

  // Create a new ticket
  app.post("/api/tickets", validate(schemas.ticketCreate), async (req: Request, res: Response) => {
    const authReq = req as unknown as AuthzRequest;
    if (!authz.hasUserSession(authReq)) return res.status(401).json({ error: "Unauthorized" });
    const sessionUser = authz.getSessionUser(authReq);
    if (!sessionUser) return res.status(401).json({ error: "Unauthorized" });
    const userId = String(sessionUser.id);

    if (!(await isTicketsEnabled(db))) {
      return sendTicketsDisabled(res);
    }

    try {
      const { subject, description, priority, category } = req.body as {
        subject: string;
        description: string;
        priority: string;
        category: string;
      };

      const ticket = await db.ticket.create({
        data: {
          userId,
          subject,
          description,
          priority,
          category,
          status: "open",
        },
        include: { messages: true },
      });

      const message = await db.ticketMessage.create({
        data: {
          ticketId: ticket.id,
          userId,
          content: description,
          isStaff: false,
        },
      });

      ticket.messages = [message];

      // Create user notification
      await db.notification.create({
        data: {
          userId,
          action: "ticket_created",
          name: `Ticket #${ticket.id.slice(0, 8)} has been created`,
        },
      });

      // Webhook log for ticket creation
      logTicket(
        "ticket_created",
        `**${sessionUser.username || sessionUser.email || "User"}** created ticket **#${ticket.id.slice(0, 8).toUpperCase()}**\n**Subject:** ${subject}\n**Priority:** ${priority}\n**Category:** ${category}`,
      );

      res.status(201).json(ticket);
    } catch (error) {
      console.error("Error creating ticket:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Get all tickets (admin only) with pagination
  app.get(
    "/api/tickets/all",
    validate(schemas.ticketListQuery, "query"),
    async (req: Request, res: Response) => {
      if (!(await checkAdmin(req, res, settings, db))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      try {
        const queryObj = req.query as Record<string, unknown>;
        const { page, perPage } = getPaginationParams(queryObj);
        const query = typeof queryObj.query === "string" ? queryObj.query : undefined;
        const status = typeof queryObj.status === "string" ? queryObj.status : undefined;
        const priority = typeof queryObj.priority === "string" ? queryObj.priority : undefined;
        const category = typeof queryObj.category === "string" ? queryObj.category : undefined;

        const where: Prisma.TicketWhereInput = {};
        if (status) where.status = status;
        if (priority) where.priority = priority;
        if (category) where.category = category;
        if (query) {
          where.OR = [
            { subject: { contains: query } },
            { messages: { some: { content: { contains: query } } } },
          ];
        }

        const tickets = await db.ticket.findMany({
          where,
          include: {
            messages: true,
            user: {
              select: {
                username: true,
                email: true,
              },
            },
          },
          orderBy: { createdAt: "desc" },
        });

        const formattedTickets = tickets.map((ticket) => {
          const formatted = formatTicketForDisplay(ticket, false);
          return {
            ...formatted,
            user: ticket.user || { username: "Unknown", email: "unknown@example.com" },
          };
        });

        // Paginate results
        const paginatedResult = paginate(formattedTickets, page, perPage);
        res.json(paginatedResult);
      } catch (error) {
        console.error("Error fetching tickets:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // Get user's tickets with pagination
  app.get(
    "/api/tickets",
    validate(schemas.ticketListQuery, "query"),
    async (req: Request, res: Response) => {
      const authReq = req as unknown as AuthzRequest;
      if (!authz.hasUserSession(authReq)) return res.status(401).json({ error: "Unauthorized" });
      const sessionUser = authz.getSessionUser(authReq);
      if (!sessionUser) return res.status(401).json({ error: "Unauthorized" });

      if (!(await isTicketsEnabled(db)) && !(await checkAdmin(req, res, settings, db))) {
        return sendTicketsDisabled(res);
      }

      try {
        const { page, perPage } = getPaginationParams(req.query as Record<string, unknown>);
        const userTickets = await db.ticket.findMany({
          where: { userId: String(sessionUser.id) },
          include: { messages: true },
          orderBy: { createdAt: "desc" },
        });

        // Paginate results
        const paginatedResult = paginate(
          userTickets.map((t) => formatTicketForDisplay(t)),
          page,
          perPage,
        );
        res.json(paginatedResult);
      } catch (error) {
        console.error("Error fetching user tickets:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // Get specific ticket
  app.get(
    "/api/tickets/:id",
    validate(schemas.stringIdParam, "params"),
    async (req: Request, res: Response) => {
      const authReq = req as unknown as AuthzRequest;
      if (!authz.hasUserSession(authReq)) return res.status(401).json({ error: "Unauthorized" });
      const sessionUser = authz.getSessionUser(authReq);
      if (!sessionUser) return res.status(401).json({ error: "Unauthorized" });

      try {
        const isAdmin = await checkAdmin(req, res, settings, db);
        if (!(await isTicketsEnabled(db)) && !isAdmin) {
          return sendTicketsDisabled(res);
        }

        const ticket = await db.ticket.findUnique({
          where: { id: String(req.params.id) },
          include: { messages: { orderBy: { createdAt: "asc" } } },
        });

        if (!ticket) {
          return res.status(404).json({ error: "Ticket not found" });
        }

        // Check if user owns ticket or is admin
        if (ticket.userId !== String(sessionUser.id) && !isAdmin) {
          return res.status(403).json({ error: "Unauthorized" });
        }

        const formattedTicket = formatTicketForDisplay(ticket);

        // Add admin-only data if requester is admin
        if (isAdmin) {
          const adminData = await getAdminTicketData(ticket.userId, db);
          formattedTicket.customer = adminData.customer;
          formattedTicket.ownedServers = adminData.ownedServers;
        }

        res.json(formattedTicket);
      } catch (error) {
        console.error("Error fetching ticket:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // Add message to ticket
  app.post(
    "/api/tickets/:id/messages",
    validate(schemas.ticketMessage),
    async (req: Request, res: Response) => {
      const authReq = req as unknown as AuthzRequest;
      if (!authz.hasUserSession(authReq)) return res.status(401).json({ error: "Unauthorized" });
      const sessionUser = authz.getSessionUser(authReq);
      if (!sessionUser) return res.status(401).json({ error: "Unauthorized" });
      const sessionUserId = String(sessionUser.id);

      try {
        const isAdmin = await checkAdmin(req, res, settings, db);
        if (!(await isTicketsEnabled(db)) && !isAdmin) {
          return sendTicketsDisabled(res);
        }

        const { content } = req.body as { content: string };

        const ticket = await db.ticket.findUnique({
          where: { id: String(req.params.id) },
        });

        if (!ticket) {
          return res.status(404).json({ error: "Ticket not found" });
        }

        // Check if user owns ticket or is admin
        if (ticket.userId !== sessionUserId && !isAdmin) {
          return res.status(403).json({ error: "Unauthorized" });
        }

        const message = await db.ticketMessage.create({
          data: {
            ticketId: ticket.id,
            userId: sessionUserId,
            content,
            isStaff: isAdmin,
          },
        });

        await db.ticket.update({
          where: { id: ticket.id },
          data: { status: "open" },
        });

        // Create notification for the other party
        let notifyUserId: string | null = null;
        if (isAdmin) {
          notifyUserId = ticket.userId;
        } else {
          const adminNotifRecord = await db.heliactyl.findUnique({
            where: { key: "admin-notifications" },
          });
          if (adminNotifRecord) {
            try {
              const parsed: unknown = JSON.parse(adminNotifRecord.value);
              notifyUserId = typeof parsed === "string" ? parsed : String(parsed);
            } catch {
              notifyUserId = adminNotifRecord.value;
            }
          }
        }

        if (notifyUserId) {
          await db.notification.create({
            data: {
              userId: notifyUserId,
              action: "ticket_reply",
              name: `New reply on ticket #${ticket.id.slice(0, 8)}`,
            },
          });
        }

        // Send Discord DM to ticket owner if admin replied
        if (isAdmin) {
          try {
            const ticketOwner = await db.user.findUnique({
              where: { id: ticket.userId },
              select: { discordId: true },
            });

            if (ticketOwner?.discordId) {
              const ticketDisplayId = ticket.id.slice(0, 8).toUpperCase();
              void sendTicketReplyDM(
                ticketOwner.discordId,
                ticketDisplayId,
                ticket.subject,
                settings.website?.domain || "",
              );
            }
          } catch (dmError) {
            const errMsg = dmError instanceof Error ? dmError.message : String(dmError);
            console.error("Failed to send Discord DM notification:", errMsg);
          }
        }

        // Webhook log for ticket reply
        const sender = isAdmin ? "Staff" : sessionUser.username || sessionUser.email || "User";
        logTicket(
          "ticket_reply",
          `**${sender}** replied to ticket **#${ticket.id.slice(0, 8).toUpperCase()}**\n**Subject:** ${ticket.subject}\n**Message:** ${content.length > 200 ? `${content.slice(0, 200)}...` : content}`,
        );

        res.json({
          ...message,
          timestamp: message.createdAt.getTime(),
          timeAgo: getTimeAgo(message.createdAt),
        });
      } catch (error) {
        console.error("Error adding message:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // Update ticket status (open/closed)
  app.patch(
    "/api/tickets/:id/status",
    validate(schemas.ticketStatus),
    async (req: Request, res: Response) => {
      const authReq = req as unknown as AuthzRequest;
      if (!authz.hasUserSession(authReq)) return res.status(401).json({ error: "Unauthorized" });
      const sessionUser = authz.getSessionUser(authReq);
      if (!sessionUser) return res.status(401).json({ error: "Unauthorized" });
      const sessionUserId = String(sessionUser.id);

      try {
        const isAdmin = await checkAdmin(req, res, settings, db);
        if (!(await isTicketsEnabled(db)) && !isAdmin) {
          return sendTicketsDisabled(res);
        }

        const { status } = req.body as { status: string };

        const ticket = await db.ticket.findUnique({
          where: { id: String(req.params.id) },
        });

        if (!ticket) {
          return res.status(404).json({ error: "Ticket not found" });
        }

        // Check if user owns ticket or is admin
        if (ticket.userId !== sessionUserId && !isAdmin) {
          return res.status(403).json({ error: "Unauthorized" });
        }

        await db.ticket.update({
          where: { id: ticket.id },
          data: { status },
        });

        // Add system message about status change
        await db.ticketMessage.create({
          data: {
            ticketId: ticket.id,
            userId: sessionUserId,
            content: `Ticket ${status} by ${isAdmin ? "staff" : "user"}`,
            isSystem: true,
          },
        });

        // Create notification for the other party
        let notifyUserId: string | null = null;
        if (isAdmin) {
          notifyUserId = ticket.userId;
        } else {
          const adminNotifRecord = await db.heliactyl.findUnique({
            where: { key: "admin-notifications" },
          });
          if (adminNotifRecord) {
            try {
              const parsed: unknown = JSON.parse(adminNotifRecord.value);
              notifyUserId = typeof parsed === "string" ? parsed : String(parsed);
            } catch {
              notifyUserId = adminNotifRecord.value;
            }
          }
        }

        if (notifyUserId) {
          await db.notification.create({
            data: {
              userId: notifyUserId,
              action: "ticket_status",
              name: `Ticket #${ticket.id.slice(0, 8)} has been ${status}`,
            },
          });
        }

        const updatedTicket = await db.ticket.findUnique({
          where: { id: ticket.id },
          include: { messages: true },
        });

        if (!updatedTicket) {
          return res.status(404).json({ error: "Ticket not found" });
        }

        res.json(formatTicketForDisplay(updatedTicket));
      } catch (error) {
        console.error("Error updating ticket status:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // Update ticket priority (admin only)
  app.patch(
    "/api/tickets/:id/priority",
    validate(schemas.ticketPriority),
    async (req: Request, res: Response) => {
      if (!(await checkAdmin(req, res, settings, db))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      const sessionUser = authz.getSessionUser(req as unknown as AuthzRequest);
      if (!sessionUser) return res.status(401).json({ error: "Unauthorized" });

      try {
        const { priority } = req.body as { priority: string };

        const ticket = await db.ticket.findUnique({
          where: { id: String(req.params.id) },
        });

        if (!ticket) {
          return res.status(404).json({ error: "Ticket not found" });
        }

        await db.ticket.update({
          where: { id: ticket.id },
          data: { priority },
        });

        // Add system message about priority change
        await db.ticketMessage.create({
          data: {
            ticketId: ticket.id,
            userId: String(sessionUser.id),
            content: `Ticket priority changed to ${priority}`,
            isSystem: true,
          },
        });

        // Notify user of priority change
        await db.notification.create({
          data: {
            userId: ticket.userId,
            action: "ticket_priority",
            name: `Ticket #${ticket.id.slice(0, 8)} priority changed to ${priority}`,
          },
        });

        const updatedTicket = await db.ticket.findUnique({
          where: { id: ticket.id },
          include: { messages: true },
        });

        if (!updatedTicket) {
          return res.status(404).json({ error: "Ticket not found" });
        }

        res.json(formatTicketForDisplay(updatedTicket));
      } catch (error) {
        console.error("Error updating ticket priority:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );

  // Archive a ticket
  app.post(
    "/api/tickets/:id/archive",
    validate(schemas.stringIdParam, "params"),
    async (req: Request, res: Response) => {
      if (!(await checkAdmin(req, res, settings, db))) {
        return res.status(403).json({ error: "Unauthorized" });
      }

      const sessionUser = authz.getSessionUser(req as unknown as AuthzRequest);
      if (!sessionUser) return res.status(401).json({ error: "Unauthorized" });

      try {
        const ticket = await db.ticket.findUnique({
          where: { id: String(req.params.id) },
        });

        if (!ticket) {
          return res.status(404).json({ error: "Ticket not found" });
        }

        await db.ticket.update({
          where: { id: ticket.id },
          data: { status: "archived" },
        });

        // Add system message about archiving
        await db.ticketMessage.create({
          data: {
            ticketId: ticket.id,
            userId: String(sessionUser.id),
            content: "Ticket archived by staff",
            isSystem: true,
          },
        });

        const updatedTicket = await db.ticket.findUnique({
          where: { id: ticket.id },
          include: { messages: true },
        });

        if (!updatedTicket) {
          return res.status(404).json({ error: "Ticket not found" });
        }

        res.json(formatTicketForDisplay(updatedTicket));
      } catch (error) {
        console.error("Error archiving ticket:", error);
        res.status(500).json({ error: "Internal server error" });
      }
    },
  );
}

// Helper function to calculate average response time
function calculateAverageResponseTime(tickets: readonly TicketWithMessages[]): number {
  let totalResponseTime = 0;
  let responsesCount = 0;

  tickets.forEach((ticket) => {
    const messages = ticket.messages || [];
    if (messages.length > 1) {
      for (let i = 1; i < messages.length; i++) {
        const currentMessage = messages[i];
        const previousMessage = messages[i - 1];

        // Only count response time if messages are from different users
        if (currentMessage.userId !== previousMessage.userId) {
          totalResponseTime +=
            currentMessage.createdAt.getTime() - previousMessage.createdAt.getTime();
          responsesCount++;
        }
      }
    }
  });

  return responsesCount > 0 ? Math.floor(totalResponseTime / responsesCount) : 0;
}

// Helper function to format tickets for display
function formatTicketForDisplay(
  ticket: TicketWithMessages,
  includeMessages = true,
): FormattedTicket {
  const displayTicket: FormattedTicket = {
    id: ticket.id,
    subject: ticket.subject,
    description: ticket.description,
    status: ticket.status,
    priority: ticket.priority,
    category: ticket.category,
    created: ticket.createdAt.getTime(),
    updated: ticket.updatedAt.getTime(),
    displayId: ticket.id.slice(0, 8).toUpperCase(),
    timeAgo: getTimeAgo(ticket.updatedAt),
    userId: ticket.userId,
  };

  if (includeMessages && ticket.messages) {
    displayTicket.messages = ticket.messages.map((msg) => ({
      id: msg.id,
      content: msg.content,
      timestamp: msg.createdAt.getTime(),
      timeAgo: getTimeAgo(msg.createdAt),
      isStaff: msg.isStaff,
      isSystem: msg.isSystem,
      userId: msg.userId,
    }));
  }

  return displayTicket;
}

// Helper function to get time ago string
function getTimeAgo(timestamp: Date | string | number): string {
  const date = new Date(timestamp);
  const seconds = Math.floor((Date.now() - date.getTime()) / 1000);

  const intervals: Record<string, number> = {
    year: 31536000,
    month: 2592000,
    week: 604800,
    day: 86400,
    hour: 3600,
    minute: 60,
  };

  for (const [unit, secondsInUnit] of Object.entries(intervals)) {
    const interval = Math.floor(seconds / secondsInUnit);
    if (interval >= 1) {
      return interval === 1 ? `1 ${unit} ago` : `${interval} ${unit}s ago`;
    }
  }

  return "just now";
}

// Helper function to get admin ticket data (customer info and owned servers)
async function getAdminTicketData(
  userId: string,
  db: PrismaClient,
): Promise<{ customer: TicketCustomerInfo; ownedServers: TicketOwnedServer[] }> {
  const fallbackCustomer: TicketCustomerInfo = {
    id: userId,
    skyportId: null,
    pterodactylId: null,
    username: "Unknown",
    email: "unknown@example.com",
    firstName: null,
    lastName: null,
    rootAdmin: false,
    createdAt: null,
    coins: 0,
    packageName: null,
    packageRAM: 0,
    packageDisk: 0,
    packageCpu: 0,
    packageServers: 0,
    extraRAM: 0,
    extraDisk: 0,
    extraCpu: 0,
    extraServers: 0,
    totalRAM: 0,
    totalDisk: 0,
    totalCpu: 0,
    totalServers: 0,
  };

  const fallbackServers: TicketOwnedServer[] = [];

  try {
    const dbUser = await db.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        username: true,
        email: true,
        skyportId: true,
        coins: true,
        packageName: true,
        extraRam: true,
        extraDisk: true,
        extraCpu: true,
        extraServers: true,
        createdAt: true,
      },
    });

    if (!dbUser) {
      return { customer: fallbackCustomer, ownedServers: fallbackServers };
    }

    const packagesConfig = getPackagesConfig();
    const defaultPackage = packagesConfig.default || "free";
    const userPackage = packagesConfig.list?.[dbUser.packageName || defaultPackage] || {};
    const packageRAM = userPackage.ram || 0;
    const packageDisk = userPackage.disk || 0;
    const packageCpu = userPackage.cpu || 0;
    const packageServers = userPackage.servers || 0;

    let panelUsername = dbUser.username || "Unknown";
    let panelEmail = dbUser.email || "unknown@example.com";
    let panelFirstName: string | null = null;
    let panelLastName: string | null = null;
    let panelIsAdmin = false;
    let panelCreatedAt: Date | string | null = dbUser.createdAt;
    let ownedServers: TicketOwnedServer[] = [];

    if (dbUser.skyportId) {
      try {
        const [userRes, userServers] = await Promise.all([
          skyport.application.users.get(dbUser.skyportId),
          skyport.application.servers.listByUser(dbUser.skyportId, "node,cargo,allocation"),
        ]);

        const panelUser = userRes?.attributes;
        if (panelUser) {
          panelUsername = panelUser.name || panelUsername;
          panelEmail = panelUser.email || panelEmail;
          const nameParts = String(panelUser.name || "")
            .trim()
            .split(/\s+/);
          panelFirstName = nameParts[0] || null;
          panelLastName = nameParts.slice(1).join(" ") || null;
          panelIsAdmin = Boolean(panelUser.is_admin);
          panelCreatedAt = panelUser.created_at || panelCreatedAt;
        }

        const suspendedSet = await getSuspendedServerIdSet(
          db as unknown as SuspensionDb,
          userServers.map((s) => String(s.attributes.id)),
        );

        ownedServers = userServers.map((server) => {
          const attrs = server.attributes;
          return {
            id: attrs.id,
            name: attrs.name,
            identifier: String(attrs.id),
            uuid: String(attrs.id),
            suspended: suspendedSet.has(String(attrs.id)),
            limits: {
              memory: attrs.memory_mib || 0,
              disk: attrs.disk_mib || 0,
              cpu: attrs.cpu_limit || 0,
            },
            node: attrs.node?.name || "Unknown",
            status: attrs.status,
            internalId: attrs.id,
          };
        });
      } catch (skyportError) {
        const message =
          skyportError instanceof Error ? skyportError.message : String(skyportError);
        console.warn("Could not fetch Skyport user or servers:", message);
      }
    }

    const customer: TicketCustomerInfo = {
      id: dbUser.id,
      skyportId: dbUser.skyportId,
      pterodactylId: dbUser.skyportId,
      username: panelUsername,
      email: panelEmail,
      firstName: panelFirstName,
      lastName: panelLastName,
      rootAdmin: panelIsAdmin,
      createdAt: panelCreatedAt,
      coins: dbUser.coins || 0,
      packageName: dbUser.packageName || defaultPackage,
      packageRAM,
      packageDisk,
      packageCpu,
      packageServers,
      extraRAM: dbUser.extraRam || 0,
      extraDisk: dbUser.extraDisk || 0,
      extraCpu: dbUser.extraCpu || 0,
      extraServers: dbUser.extraServers || 0,
      totalRAM: packageRAM + (dbUser.extraRam || 0),
      totalDisk: packageDisk + (dbUser.extraDisk || 0),
      totalCpu: packageCpu + (dbUser.extraCpu || 0),
      totalServers: packageServers + (dbUser.extraServers || 0),
    };

    return { customer, ownedServers };
  } catch (error) {
    console.error("Error fetching admin ticket data:", error);
    return { customer: fallbackCustomer, ownedServers: fallbackServers };
  }
}

export default { HeliactylModule, load };
