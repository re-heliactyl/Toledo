import assert from "node:assert";
import * as notificationsModule from "../modules/notifications.ts";

interface NotificationRecord {
  id: string;
  userId: string;
  action: string;
  name: string;
  read: boolean;
  createdAt: Date;
}

interface MockRequest {
  session: { userinfo: { id: string } };
  query: Record<string, string>;
  params: Record<string, string>;
}

interface NotificationsListResponse {
  data: NotificationRecord[];
  unreadCount: number;
  pagination: { total: number; page: number; limit: number };
}

interface MockResponse {
  statusCode: number;
  jsonBody: unknown;
  status(code: number): this;
  json(data: unknown): this;
}

type RouteHandler = (req: MockRequest, res: MockResponse) => Promise<unknown> | unknown;

interface RegisteredRoute {
  middleware: unknown[];
  handler: RouteHandler;
}

// Validate HeliactylModule manifest
assert.strictEqual(notificationsModule.HeliactylModule.name, "Notifications");
assert.strictEqual(typeof notificationsModule.load, "function");

console.log("✔ Manifest validation passed");

// Mock Express app and db
const routes: Record<string, RegisteredRoute> = {};
const mockApp = {
  get(path: string, ...handlers: RouteHandler[]): void {
    const handler = handlers.at(-1);
    if (handler) routes["GET " + path] = { middleware: handlers.slice(0, -1), handler };
  },
  post(path: string, ...handlers: RouteHandler[]): void {
    const handler = handlers.at(-1);
    if (handler) routes["POST " + path] = { middleware: handlers.slice(0, -1), handler };
  },
  delete(path: string, ...handlers: RouteHandler[]): void {
    const handler = handlers.at(-1);
    if (handler) routes["DELETE " + path] = { middleware: handlers.slice(0, -1), handler };
  },
};

let notificationsStore: NotificationRecord[] = [
  { id: "notif-1", userId: "user-1", action: "ticket:reply", name: "Staff replied to ticket #1", read: false, createdAt: new Date("2026-10-05T10:00:00Z") },
  { id: "notif-2", userId: "user-1", action: "security:2fa", name: "2FA enabled", read: true, createdAt: new Date("2026-10-05T09:00:00Z") },
  { id: "notif-3", userId: "user-1", action: "coins:bonus", name: "Daily bonus", read: false, createdAt: new Date("2026-10-05T08:00:00Z") },
  { id: "notif-4", userId: "user-2", action: "ticket:create", name: "Ticket created", read: false, createdAt: new Date("2026-10-05T07:00:00Z") },
];

const mockDb = {
  notification: {
    async findMany(args: {
      where: { userId: string; read?: boolean };
      skip?: number;
      take?: number;
    }): Promise<NotificationRecord[]> {
      const filtered = notificationsStore.filter((n) => {
        if (n.userId !== args.where.userId) return false;
        if (args.where.read !== undefined && n.read !== args.where.read) return false;
        return true;
      });
      filtered.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      const skip = args.skip ?? 0;
      const take = args.take ?? filtered.length;
      return filtered.slice(skip, skip + take);
    },
    async count(args: { where: { userId: string; read?: boolean } }): Promise<number> {
      const filtered = notificationsStore.filter((n) => {
        if (n.userId !== args.where.userId) return false;
        if (args.where.read !== undefined && n.read !== args.where.read) return false;
        return true;
      });
      return filtered.length;
    },
    async updateMany(args: {
      where: { id?: string; userId: string; read?: boolean };
      data: Partial<NotificationRecord>;
    }): Promise<{ count: number }> {
      let count = 0;
      for (const n of notificationsStore) {
        if (args.where.id && n.id !== args.where.id) continue;
        if (n.userId !== args.where.userId) continue;
        if (args.where.read !== undefined && n.read !== args.where.read) continue;
        Object.assign(n, args.data);
        count++;
      }
      return { count };
    },
    async deleteMany(args: { where: { id?: string; userId: string } }): Promise<{ count: number }> {
      const initialLen = notificationsStore.length;
      notificationsStore = notificationsStore.filter((n) => {
        if (args.where.id && n.id === args.where.id && n.userId === args.where.userId) return false;
        return true;
      });
      return { count: initialLen - notificationsStore.length };
    },
  },
};

(async () => {
  await notificationsModule.load(
    mockApp as unknown as Parameters<typeof notificationsModule.load>[0],
    mockDb as unknown as Parameters<typeof notificationsModule.load>[1],
  );

  const getNotifications = routes["GET /api/v5/notifications"];
  const postRead = routes["POST /api/v5/notifications/:id/read"];
  const postReadAll = routes["POST /api/v5/notifications/read-all"];
  const deleteNotif = routes["DELETE /api/v5/notifications/:id"];

  assert(getNotifications, "GET /api/v5/notifications route should be registered");
  assert(postRead, "POST /api/v5/notifications/:id/read should be registered");
  assert(postReadAll, "POST /api/v5/notifications/read-all should be registered");
  assert(deleteNotif, "DELETE /api/v5/notifications/:id should be registered");

  console.log("✔ Routes registration passed");

  function createReq(
    userId: string,
    query: Record<string, string> = {},
    params: Record<string, string> = {},
  ): MockRequest {
    return {
      session: { userinfo: { id: userId } },
      query,
      params,
    };
  }

  function createRes(): MockResponse {
    return {
      statusCode: 200,
      jsonBody: null,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(data: unknown) {
        this.jsonBody = data;
        return this;
      },
    };
  }

  // Test 1: GET /api/v5/notifications default
  {
    const req = createReq("user-1", {});
    const res = createRes();
    await getNotifications.handler(req, res);

    assert.strictEqual(res.statusCode, 200);
    const body = res.jsonBody as NotificationsListResponse;
    assert.strictEqual(body.data.length, 3);
    assert.strictEqual(body.unreadCount, 2);
    assert.strictEqual(body.pagination.total, 3);
    assert.strictEqual(body.pagination.page, 1);
    assert.strictEqual(body.pagination.limit, 20);
    console.log("✔ Test 1: GET /api/v5/notifications default passed");
  }

  // Test 2: GET /api/v5/notifications unreadOnly=true
  {
    const req = createReq("user-1", { unreadOnly: "true" });
    const res = createRes();
    await getNotifications.handler(req, res);

    assert.strictEqual(res.statusCode, 200);
    const body = res.jsonBody as NotificationsListResponse;
    assert.strictEqual(body.data.length, 2);
    assert.strictEqual(body.unreadCount, 2);
    assert.strictEqual(body.pagination.total, 2);
    console.log("✔ Test 2: GET unreadOnly passed");
  }

  // Test 3: POST /api/v5/notifications/:id/read
  {
    const req = createReq("user-1", {}, { id: "notif-1" });
    const res = createRes();
    await postRead.handler(req, res);

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.jsonBody, { success: true });
    const item = notificationsStore.find((n) => n.id === "notif-1");
    assert.strictEqual(item?.read, true);
    console.log("✔ Test 3: POST :id/read passed");
  }

  // Test 4: POST /api/v5/notifications/read-all
  {
    const req = createReq("user-1");
    const res = createRes();
    await postReadAll.handler(req, res);

    assert.strictEqual(res.statusCode, 200);
    const body = res.jsonBody as { success: boolean; updatedCount: number };
    assert.strictEqual(body.success, true);
    assert.strictEqual(body.updatedCount, 1); // Only notif-3 was still unread for user-1
    const unread = notificationsStore.filter((n) => n.userId === "user-1" && !n.read);
    assert.strictEqual(unread.length, 0);
    console.log("✔ Test 4: POST read-all passed");
  }

  // Test 5: DELETE /api/v5/notifications/:id
  {
    const req = createReq("user-1", {}, { id: "notif-1" });
    const res = createRes();
    await deleteNotif.handler(req, res);

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.jsonBody, { success: true });
    const item = notificationsStore.find((n) => n.id === "notif-1");
    assert.strictEqual(item, undefined);
    console.log("✔ Test 5: DELETE :id passed");
  }

  console.log("🎉 All notification tests passed successfully!");
})();
