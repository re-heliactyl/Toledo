import assert from "node:assert/strict";
import { once } from "node:events";
import bcrypt from "bcrypt";
import express from "express";
import session from "express-session";
import speakeasy from "speakeasy";
import { closeConfigWatchers } from "../handlers/config.ts";
import { load } from "../modules/2fa.ts";

const currentPassword = "correct horse battery staple";
const secret = speakeasy.generateSecret({ length: 20 }).base32;
const enrolledUser = {
  id: "2fa-disable-user",
  username: "twofa_user",
  email: "twofa@example.com",
  password: await bcrypt.hash(currentPassword, 4),
  isBanned: false,
  twoFactorEnabled: true,
  twoFactorSecret: secret as string | null,
  backupCodes: JSON.stringify(["AAAA-1111", "BBBB-2222"]) as string | null,
  twoFactorAt: new Date() as Date | null,
};
let user = { ...enrolledUser };

const db = {
  user: {
    async findUnique() {
      return { ...user };
    },
    async update({ data }: { data: Partial<typeof enrolledUser> }) {
      user = { ...user, ...data };
      return { ...user };
    },
  },
  notification: {
    async create() {
      return {};
    },
  },
};

const app = express();
app.use(express.json());
app.use(session({ secret: "2fa-disable-test", resave: false, saveUninitialized: false }));
app.use((req, _res, next) => {
  Object.assign(req.session, {
    userinfo: { id: user.id, username: user.username, email: user.email },
  });
  Object.assign(req.sessionStore, { getAllActiveRows: async () => [] });
  next();
});

await load(app, db as unknown as Parameters<typeof load>[1]);
const server = app.listen(0, "127.0.0.1");

try {
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  async function post(route: string, body: Record<string, string>) {
    const response = await fetch(`${baseUrl}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, text: await response.text() };
  }

  async function assertRefused(body: Record<string, string>, status: number, message: RegExp) {
    const result = await post("/api/2fa/disable", body);
    assert.equal(result.status, status, result.text);
    assert.match(result.text, message);
    assert.deepEqual(user, enrolledUser, "a refused request must not change the account");
  }

  async function assertDisabled(body: Record<string, string>) {
    const result = await post("/api/2fa/disable", body);
    assert.equal(result.status, 200, result.text);
    assert.equal(user.twoFactorEnabled, false);
    assert.equal(user.twoFactorSecret, null);
    assert.equal(user.backupCodes, null);
    user = { ...enrolledUser };
  }

  const totpCode = () => speakeasy.totp({ secret, encoding: "base32" });
  const accepted = new Set(
    [-2, -1, 0, 1, 2].map((offset) =>
      speakeasy.totp({ secret, encoding: "base32", time: Date.now() / 1000 + offset * 30 }),
    ),
  );
  const wrongTotp = ["000000", "000001", "000002", "000003", "000004", "000005"].find(
    (code) => !accepted.has(code),
  );
  assert.ok(wrongTotp);

  // The login rate limiter allows 10 disable requests per run.
  await assertRefused({ currentPassword }, 400, /Two-factor authentication code is required/);
  await assertRefused({ currentPassword, totpCode: wrongTotp }, 401, /Invalid two-factor/);
  await assertRefused({ currentPassword, backupCode: "ZZZZ-9999" }, 401, /Invalid backup code/);
  await assertRefused({ currentPassword: "wrong", totpCode: totpCode() }, 401, /password is incorrect/);
  await assertRefused({ currentPassword: "wrong", backupCode: "AAAA-1111" }, 401, /password is incorrect/);
  await assertRefused({ totpCode: totpCode() }, 400, /Current password is required/);

  await assertDisabled({ currentPassword, totpCode: totpCode() });
  await assertDisabled({ currentPassword, backupCode: " BBBB-2222 " });

  // Backup codes are a recovery path for disabling 2FA only, not for other step-ups.
  const regenerate = await post("/api/2fa/backup-codes", { currentPassword, backupCode: "AAAA-1111" });
  assert.equal(regenerate.status, 400, regenerate.text);
  assert.deepEqual(user, enrolledUser);

  console.log("PASS: disabling 2FA requires the password and a second factor");
} finally {
  server.close();
  await closeConfigWatchers();
}
