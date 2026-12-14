import assert from "node:assert/strict";
import { schemas } from "../handlers/validate.ts";
import { generateOpenApiSpec } from "../handlers/openapi.ts";

const spec = generateOpenApiSpec({ website: { name: "Toledo" } });

function queryNames(path: string): string[] {
  return (spec.paths?.[path]?.get?.parameters ?? []).flatMap((parameter) =>
    "in" in parameter && parameter.in === "query" ? [parameter.name] : [],
  );
}

for (const path of ["/api/tickets", "/api/tickets/all"]) {
  assert.ok(queryNames(path).includes("page"));
  assert.ok(queryNames(path).includes("per_page"));
}
assert.ok(queryNames("/api/tickets/all").includes("status"));
assert.ok(queryNames("/api/server/{id}/logs").includes("limit"));
assert.ok(queryNames("/api/plugins/categories").includes("platform"));
assert.ok(queryNames("/api/plugins/details/{pluginId}").includes("platform"));
for (const suffix of ["coins", "resources", "ban-status"]) {
  assert.deepEqual(queryNames(`/api/users/bulk/${suffix}`), ["ids"]);
}
// Global Discord search must remain callable without an IDs filter.
assert.deepEqual(queryNames("/api/users/bulk/discord-ids"), []);

const contentResponse = spec.paths?.["/api/server/{id}/files/contents"]?.get?.responses?.[200];
assert.ok(contentResponse && "content" in contentResponse);
assert.ok(contentResponse.content?.["text/plain"]);
assert.equal(contentResponse.content?.["application/json"], undefined);

assert.deepEqual(schemas.serverLogsQuery.parse({}), { page: 1, limit: 20 });
assert.deepEqual(schemas.serverLogsQuery.parse({ page: "2", limit: "50" }), { page: 2, limit: 50 });
for (const query of [{ page: "-1" }, { limit: "0" }, { limit: "101" }, { page: "invalid" }]) {
  assert.equal(schemas.serverLogsQuery.safeParse(query).success, false);
}
assert.equal(schemas.bulkUserQuery.safeParse({}).success, false);
assert.equal(schemas.bulkUserQuery.safeParse({ ids: ["1", "2"] }).success, false);
assert.deepEqual(schemas.bulkUserQuery.parse({ ids: "1,2" }), { ids: "1,2" });
assert.equal(schemas.ticketListQuery.safeParse({ status: ["open"] }).success, false);
assert.equal(schemas.pluginPlatformQuery.safeParse({ platform: ["spigot"] }).success, false);
