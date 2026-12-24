import assert from "node:assert";
import http from "node:http";
import { Readable } from "node:stream";
import axios from "axios";
import express from "express";
import { destroySkyportAgents, setSkyportConfigOverride } from "../handlers/skyportRuntime.ts";
import * as serverCore from "../modules/server/core.ts";
import * as filesWrite from "../modules/server/files_write.ts";
import * as filesTransfer from "../modules/server/files_transfer.ts";
import * as plugins from "../modules/server/plugins.ts";

const FILES = "/api/v1/client/servers/42/files";

async function listen(server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

async function runTests(): Promise<void> {
  console.log("=== Testing file.create cannot modify existing files ===");

  // Fake panel: like the real one with an admin key, it replaces files on PUT contents and upload.
  const existing: Record<string, string[]> = {
    "": ["server.properties"],
    config: ["app.yml"],
    plugins: ["Test_Plugin.jar"],
  };
  let mutations: string[] = [];
  let listingStatus = 200;
  const panel = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://panel");
    req.resume();
    req.on("end", () => {
      const reply = (status: number, body: unknown): void => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.method === "GET" && url.pathname === `${FILES}/list`) {
        const dir = url.searchParams.get("path") ?? "";
        const entries = (existing[dir] ?? []).map((name) => ({ kind: "file", name, path: name }));
        reply(listingStatus, { object: "directory_listing", attributes: { path: dir, entries } });
        return;
      }
      if (!url.pathname.endsWith("/create-folder")) {
        mutations.push(`${req.method} ${url.pathname.slice(FILES.length)}`);
      }
      reply(200, { object: "file_action", attributes: { ok: true } });
    });
  });
  setSkyportConfigOverride({
    domain: await listen(panel),
    applicationKey: "test-application-key",
    clientKey: "test-client-key",
  });

  const db = {
    activityLog: { create: async () => ({}) },
    serverSuspension: { findUnique: async () => null, findMany: async () => [] },
    installedPlugin: { upsert: async () => ({}) },
    heliactyl: { findUnique: async () => null },
  } as unknown as Parameters<typeof filesWrite.load>[1];

  let permissions: string[] = [];
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const user = { id: 8, username: "sub", email: "sub@example.com" };
    Object.assign(req, {
      session: { userinfo: { ...user, id: "sub" }, skyport: user, pterodactyl: user },
      isOwner: false,
      serverPermissions: permissions,
      serverIdentifier: "42",
    });
    next();
  });
  await serverCore.load(app, db);
  await filesWrite.load(app, db);
  await filesTransfer.load(app, db);
  await plugins.load(app, db);
  const toledo = http.createServer(app);
  const client = axios.create({ baseURL: await listen(toledo), validateStatus: () => true });

  const write = (file: string, content = "x") =>
    client.post(`/api/server/42/files/write?file=${encodeURIComponent(file)}`, content, {
      headers: { "Content-Type": "text/plain" },
    });
  const upload = (names: string[], directory = "") => {
    const form = new FormData();
    for (const name of names) form.append("files", new Blob(["x"]), name);
    return client.post(`/api/server/42/files/upload?directory=${directory}`, form);
  };
  const rename = (to: string) =>
    client.put("/api/server/42/files/rename", {
      root: "",
      files: [{ from: "server.properties", to }],
    });
  const install = () =>
    client.post("/api/plugins/install/42", { pluginId: "1", platform: "spigot" });

  const expectResult = async (
    label: string,
    request: Promise<{ status: number }>,
    status: number,
    expectedMutations: string[],
  ): Promise<void> => {
    mutations = [];
    const res = await request;
    assert.strictEqual(res.status, status, label);
    assert.deepStrictEqual(mutations, expectedMutations, `${label}: panel calls`);
    console.log(`  Passed: ${label}`);
  };

  // Plugin catalogue and download are faked: no external request is made.
  const realGet = axios.get;
  axios.get = (async (url: string) =>
    url.endsWith("/download")
      ? { data: Readable.from([Buffer.from("jar")]), headers: {} }
      : { data: { name: "Test Plugin" }, headers: {} }) as typeof axios.get;

  try {
    permissions = ["file.create"];
    await expectResult("create-only rename", rename("b.txt"), 403, []);
    await expectResult("create-only rename into folder", rename("trash/b.txt"), 403, []);
    await expectResult("create-only overwrite", write("server.properties"), 403, []);
    await expectResult("create-only truncate", write("server.properties", ""), 403, []);
    await expectResult("create-only nested overwrite", write("/config//./app.yml"), 403, []);
    await expectResult("create-only invisible prefix", write("\u200bserver.properties"), 403, []);
    await expectResult("create-only new file", write("new.txt"), 204, ["PUT /contents"]);
    await expectResult("create-only same name elsewhere", write("config/server.properties"), 204, [
      "PUT /contents",
    ]);
    await expectResult("create-only upload replace", upload(["app.yml"], "config"), 403, []);
    await expectResult("create-only mixed upload", upload(["n.txt", "server.properties"]), 403, []);
    await expectResult("create-only padded upload", upload([" server.properties "]), 403, []);
    await expectResult("create-only new upload", upload(["n.txt"]), 200, ["POST /upload"]);
    await expectResult("create-only plugin replace", install(), 403, []);
    existing.plugins = [];
    await expectResult("create-only plugin install", install(), 200, ["POST /upload"]);
    existing.plugins = ["Test_Plugin.jar"];

    listingStatus = 422;
    await expectResult("unverifiable write is refused", write("new.txt"), 422, []);

    // Holders of file.update keep every operation and never depend on the listing.
    permissions = ["file.create", "file.update"];
    await expectResult("update rename", rename("b.txt"), 204, ["PATCH /rename"]);
    await expectResult("update overwrite", write("server.properties"), 204, ["PUT /contents"]);
    await expectResult("update upload replace", upload(["server.properties"]), 200, [
      "POST /upload",
    ]);
    await expectResult("update plugin replace", install(), 200, ["POST /upload"]);
  } finally {
    axios.get = realGet;
    setSkyportConfigOverride(null);
    destroySkyportAgents();
    toledo.close();
    panel.close();
  }
  console.log("=== All subuser file overwrite tests passed ===");
}

runTests().then(
  () => process.exit(0),
  (err: unknown) => {
    console.error("Test failure:", err);
    process.exit(1);
  },
);
