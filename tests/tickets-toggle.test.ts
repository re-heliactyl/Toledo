import assert from "node:assert/strict";
import express from "express";
import { schemas } from "../handlers/validate.ts";
import {
  TICKETS_CONFIG_KEY,
  getTicketsConfig,
  setTicketsConfig,
  isTicketsEnabled,
} from "../handlers/ticketsConfig.ts";
import * as supportModule from "../modules/support.ts";

interface MockTicketMessage {
  id: string;
  ticketId: string;
  userId: string;
  content: string;
  isStaff: boolean;
  isSystem: boolean;
  createdAt: Date;
}

interface MockTicket {
  id: string;
  userId: string;
  subject: string;
  description: string;
  priority: string;
  category: string;
  status: string;
  createdAt: Date;
  updatedAt: Date;
  messages: MockTicketMessage[];
  user?: { username: string; email: string };
}

interface MockRequest {
  body?: Record<string, unknown>;
  query?: Record<string, unknown>;
  params?: Record<string, string>;
  headers?: Record<string, string>;
  session: Record<string, unknown>;
  ip?: string;
  app?: express.Application;
}

interface MockResponse {
  status(code: number): this;
  json(payload: unknown): this;
  set(): this;
}

type RouteHandler = (req: MockRequest, res: MockResponse, next: () => void) => Promise<unknown> | unknown;

interface RouterLayer {
  route?: {
    path: string;
    methods: Record<string, boolean>;
    stack: Array<{ handle: RouteHandler }>;
  };
}

function createMockDb(initialTickets: MockTicket[] = []) {
  const kvMap = new Map<string, string>();
  const tickets: MockTicket[] = initialTickets.map((t) => ({
    ...t,
    messages: [...t.messages],
  }));
  const notifications: Array<Record<string, unknown>> = [];

  return {
    kvMap,
    tickets,
    notifications,
    heliactyl: {
      async findUnique({ where }: { where: { key: string } }) {
        return kvMap.has(where.key) ? { key: where.key, value: kvMap.get(where.key) ?? "" } : null;
      },
      async upsert({
        where,
        create,
        update,
      }: {
        where: { key: string };
        create: { key: string; value: string };
        update: { value: string };
      }) {
        kvMap.set(where.key, kvMap.has(where.key) ? update.value : create.value);
        return { key: where.key, value: kvMap.get(where.key) ?? "" };
      },
    },
    ticket: {
      async findMany({ where }: { where?: { userId?: string } } = {}) {
        return tickets.filter((t) => (!where?.userId || t.userId === where.userId));
      },
      async findUnique({ where }: { where: { id: string } }) {
        return tickets.find((t) => t.id === where.id) ?? null;
      },
      async create({ data }: { data: { userId: string; subject: string; description: string; priority: string; category: string; status: string } }) {
        const created: MockTicket = {
          id: `ticket_${tickets.length + 1}`,
          userId: data.userId,
          subject: data.subject,
          description: data.description,
          priority: data.priority,
          category: data.category,
          status: data.status,
          createdAt: new Date(),
          updatedAt: new Date(),
          messages: [],
        };
        tickets.push(created);
        return created;
      },
      async update({ where, data }: { where: { id: string }; data: Partial<MockTicket> }) {
        const ticket = tickets.find((t) => t.id === where.id);
        if (!ticket) throw new Error("Ticket not found");
        Object.assign(ticket, data, { updatedAt: new Date() });
        return ticket;
      },
    },
    ticketMessage: {
      async create({ data }: { data: { ticketId: string; userId: string; content: string; isStaff?: boolean; isSystem?: boolean } }) {
        const msg: MockTicketMessage = {
          id: `msg_${Date.now()}_${Math.random()}`,
          ticketId: data.ticketId,
          userId: data.userId,
          content: data.content,
          isStaff: Boolean(data.isStaff),
          isSystem: Boolean(data.isSystem),
          createdAt: new Date(),
        };
        const ticket = tickets.find((t) => t.id === data.ticketId);
        if (ticket) {
          ticket.messages.push(msg);
        }
        return msg;
      },
    },
    user: {
      async findUnique() {
        return null;
      },
    },
    notification: {
      async create({ data }: { data: Record<string, unknown> }) {
        notifications.push(data);
        return data;
      },
    },
  };
}

function getRouteHandler(app: express.Application, method: string, routePath: string): RouteHandler[] {
  const appWithRouter = app as unknown as {
    _router?: { stack: RouterLayer[] };
    router?: { stack: RouterLayer[] };
  };
  const router = appWithRouter._router ?? appWithRouter.router;
  assert.ok(router, "Express router must exist");
  const layer = router.stack.find(
    (entry) => entry.route && entry.route.path === routePath && entry.route.methods[method],
  );
  if (!layer || !layer.route) throw new Error(`Route not found: ${method.toUpperCase()} ${routePath}`);
  return layer.route.stack.map((s) => s.handle);
}

async function invokeChain(
  handlers: RouteHandler[],
  req: MockRequest,
): Promise<{ statusCode: number; body: Record<string, unknown> | null }> {
  let statusCode = 200;
  let body: Record<string, unknown> | null = null;
  const res: MockResponse = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(payload: unknown) {
      body = payload as Record<string, unknown>;
      return this;
    },
    set() {
      return this;
    },
  };

  for (const handler of handlers) {
    let nextCalled = false;
    await handler(req, res, () => {
      nextCalled = true;
    });
    if (!nextCalled && body !== null) {
      break;
    }
  }
  return { statusCode, body };
}

async function runTests(): Promise<void> {
  console.log("--- Testing tickets toggle & enforcement ---");

  assert.equal(schemas.ticketsConfigUpdate.safeParse({ enabled: true }).success, true);
  assert.equal(schemas.ticketsConfigUpdate.safeParse({ enabled: false }).success, true);
  assert.equal(schemas.ticketsConfigUpdate.safeParse({}).success, false);
  assert.equal(schemas.ticketsConfigUpdate.safeParse({ enabled: "false" }).success, false);
  assert.equal(
    schemas.ticketsConfigResponse.safeParse({
      enabled: true,
      openTicketsCount: 1,
      closedTicketsCount: 1,
      totalTicketsCount: 2,
    }).success,
    true,
  );
  assert.equal(
    schemas.ticketsConfigUpdateResponse.safeParse({
      success: true,
      enabled: false,
      config: { enabled: false },
    }).success,
    true,
  );
  console.log("✔ Zod schemas validate tickets config request & responses");

  const db = createMockDb([
    {
      id: "t1",
      userId: "u2",
      subject: "Need help",
      description: "Server not starting",
      priority: "medium",
      category: "technical",
      status: "open",
      createdAt: new Date(),
      updatedAt: new Date(),
      messages: [],
      user: { username: "bob", email: "bob@example.test" },
    },
    {
      id: "t2",
      userId: "u2",
      subject: "Old issue",
      description: "Resolved",
      priority: "low",
      category: "general",
      status: "closed",
      createdAt: new Date(),
      updatedAt: new Date(),
      messages: [],
      user: { username: "bob", email: "bob@example.test" },
    },
  ]);

  type TicketsConfigDb = Parameters<typeof getTicketsConfig>[0];
  assert.deepEqual(await getTicketsConfig(db as unknown as TicketsConfigDb), { enabled: true });
  assert.equal(await isTicketsEnabled(db as unknown as TicketsConfigDb), true);

  await setTicketsConfig(db as unknown as TicketsConfigDb, { enabled: false });
  assert.equal(await isTicketsEnabled(db as unknown as TicketsConfigDb), false);
  assert.equal(JSON.parse(db.kvMap.get(TICKETS_CONFIG_KEY) ?? "{}").enabled, false);
  await setTicketsConfig(db as unknown as TicketsConfigDb, { enabled: true });
  console.log("✔ ticketsConfig persists toggle state in db.heliactyl");

  const app = express();
  let cacheInvalidations = 0;
  app.locals.invalidatePublicSettingsCache = (): void => {
    cacheInvalidations += 1;
  };
  await supportModule.load(
    app,
    db as unknown as Parameters<typeof supportModule.load>[1],
  );

  const userSession = {
    userinfo: { id: "u2", username: "bob", email: "bob@example.test" },
    skyport: { id: 2, is_admin: false },
    adminStatusCache: { isAdmin: false, source: "skyport", userId: "u2", timestamp: Date.now() },
  };
  const adminSession = {
    userinfo: { id: "u1", username: "alice", email: "alice@example.test" },
    skyport: { id: 1, is_admin: true },
    pterodactyl: { id: 1, root_admin: true, attributes: { is_admin: true } },
    adminStatusCache: { isAdmin: true, source: "skyport", userId: "u1", timestamp: Date.now() },
  };

  const getConfigHandlers = getRouteHandler(app, "get", "/api/admin/tickets/config");
  const patchConfigHandlers = getRouteHandler(app, "patch", "/api/admin/tickets/config");

  // Non-admin blocked from admin config endpoints
  const userGetConfig = await invokeChain(getConfigHandlers, { query: {}, session: userSession, app });
  assert.equal(userGetConfig.statusCode, 403);
  const userPatchConfig = await invokeChain(patchConfigHandlers, {
    body: { enabled: false },
    headers: {},
    session: userSession,
    ip: "127.0.0.1",
    app,
  });
  assert.equal(userPatchConfig.statusCode, 403);

  // Admin can read config & counts
  const adminGetConfig = await invokeChain(getConfigHandlers, { query: {}, session: adminSession, app });
  assert.equal(adminGetConfig.statusCode, 200);
  assert.deepEqual(adminGetConfig.body, {
    enabled: true,
    openTicketsCount: 1,
    closedTicketsCount: 1,
    totalTicketsCount: 2,
  });

  // Admin disables tickets
  const disableRes = await invokeChain(patchConfigHandlers, {
    body: { enabled: false },
    headers: {},
    session: adminSession,
    ip: "127.0.0.1",
    app,
  });
  assert.equal(disableRes.statusCode, 200);
  assert.deepEqual(disableRes.body, {
    success: true,
    enabled: false,
    config: { enabled: false },
  });
  assert.equal(cacheInvalidations, 1);
  console.log("✔ Admin can disable tickets and public settings cache is invalidated");

  // User ticket endpoints blocked with 403 TICKETS_DISABLED
  const createHandlers = getRouteHandler(app, "post", "/api/tickets");
  const listHandlers = getRouteHandler(app, "get", "/api/tickets");
  const countHandlers = getRouteHandler(app, "get", "/api/tickets/count");
  const detailHandlers = getRouteHandler(app, "get", "/api/tickets/:id");
  const messageHandlers = getRouteHandler(app, "post", "/api/tickets/:id/messages");
  const statusHandlers = getRouteHandler(app, "patch", "/api/tickets/:id/status");

  const userCreate = await invokeChain(createHandlers, {
    body: { subject: "Blocked ticket", description: "Should fail because disabled", priority: "low", category: "general" },
    session: userSession,
  });
  assert.equal(userCreate.statusCode, 403);
  assert.equal(userCreate.body?.code, "TICKETS_DISABLED");

  const adminCreate = await invokeChain(createHandlers, {
    body: { subject: "Admin blocked too", description: "No new tickets while disabled", priority: "low", category: "general" },
    session: adminSession,
  });
  assert.equal(adminCreate.statusCode, 403);
  assert.equal(adminCreate.body?.code, "TICKETS_DISABLED");

  const userList = await invokeChain(listHandlers, { query: {}, session: userSession });
  assert.equal(userList.statusCode, 403);
  assert.equal(userList.body?.code, "TICKETS_DISABLED");

  const userCount = await invokeChain(countHandlers, { query: {}, session: userSession });
  assert.equal(userCount.statusCode, 403);
  assert.equal(userCount.body?.code, "TICKETS_DISABLED");

  const userDetail = await invokeChain(detailHandlers, { params: { id: "t1" }, session: userSession });
  assert.equal(userDetail.statusCode, 403);
  assert.equal(userDetail.body?.code, "TICKETS_DISABLED");

  const userMsg = await invokeChain(messageHandlers, {
    params: { id: "t1" },
    body: { content: "Can I reply?" },
    session: userSession,
  });
  assert.equal(userMsg.statusCode, 403);
  assert.equal(userMsg.body?.code, "TICKETS_DISABLED");

  const userStatus = await invokeChain(statusHandlers, {
    params: { id: "t1" },
    body: { status: "closed" },
    session: userSession,
  });
  assert.equal(userStatus.statusCode, 403);
  assert.equal(userStatus.body?.code, "TICKETS_DISABLED");
  console.log("✔ User ticket routes return 403 TICKETS_DISABLED while disabled");

  // Admin retains management access to existing tickets
  const adminAllHandlers = getRouteHandler(app, "get", "/api/tickets/all");
  const adminAll = await invokeChain(adminAllHandlers, { query: {}, session: adminSession });
  assert.equal(adminAll.statusCode, 200);

  const adminDetail = await invokeChain(detailHandlers, { params: { id: "t1" }, session: adminSession });
  assert.equal(adminDetail.statusCode, 200);

  const adminReply = await invokeChain(messageHandlers, {
    params: { id: "t1" },
    body: { content: "Staff update while tickets are disabled" },
    session: adminSession,
  });
  assert.equal(adminReply.statusCode, 200);

  const adminClose = await invokeChain(statusHandlers, {
    params: { id: "t1" },
    body: { status: "closed" },
    session: adminSession,
  });
  assert.equal(adminClose.statusCode, 200);
  console.log("✔ Admin retains access to view, reply, and close existing tickets while disabled");

  // Re-enabling restores user access
  const enableRes = await invokeChain(patchConfigHandlers, {
    body: { enabled: true },
    headers: {},
    session: adminSession,
    ip: "127.0.0.1",
    app,
  });
  assert.equal(enableRes.statusCode, 200);
  assert.equal(enableRes.body?.enabled, true);
  assert.equal(cacheInvalidations, 2);

  const userListAfterEnable = await invokeChain(listHandlers, { query: {}, session: userSession });
  assert.equal(userListAfterEnable.statusCode, 200);

  const userCountAfterEnable = await invokeChain(countHandlers, { query: {}, session: userSession });
  assert.equal(userCountAfterEnable.statusCode, 200);
  console.log("✔ Re-enabling tickets restores user access");

  process.exit(0);
}

runTests().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
