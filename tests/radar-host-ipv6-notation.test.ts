import assert from "node:assert";
import { isBlockedIp, isSafeRadarHost, schemas } from "../handlers/validate.ts";

const blockedHosts = [
  // Loopback and unspecified
  "::1",
  "::",
  "0:0:0:0:0:0:0:1",
  "0000:0000:0000:0000:0000:0000:0000:0001",
  "0::1",
  "::0:1",
  "::0.0.0.1",
  "0:0:0:0:0:0:0:0",
  "0:0:0:0:0:0:0:1%lo",
  // IPv4-mapped loopback, private, link-local and CGNAT
  "::ffff:127.0.0.1",
  "::FFFF:127.0.0.1",
  "::ffff:7f00:1",
  "0:0:0:0:0:ffff:127.0.0.1",
  "0:0:0:0:0:ffff:7f00:1",
  "0000:0000:0000:0000:0000:ffff:7f00:0001",
  "0::ffff:10.0.0.1",
  "0:0:0:0:0:ffff:a9fe:a9fe",
  "0:0:0:0:0:FFFF:C0A8:0101",
  "0::ffff:6440:1",
  // Link-local, unique local and multicast
  "fe80::1",
  "fe80::1%eth0",
  "FE80:0:0:0:0:0:0:1",
  "fd00:0:0:0:0:0:0:1",
  "ff02:0:0:0:0:0:0:1",
];

const publicHosts = [
  "8.8.8.8",
  "2001:4860:4860::8888",
  "2001:4860:4860:0:0:0:0:8888",
  "::ffff:8.8.8.8",
  "0:0:0:0:0:ffff:808:808",
];

function nodeCreateAccepts(fqdn: string): boolean {
  return schemas.nodeCreate.safeParse({ name: "Radar", fqdn, port: 8080 }).success;
}

console.log("=== Testing Radar host filter across IPv6 notations ===");

for (const host of blockedHosts) {
  assert.strictEqual(isBlockedIp(host), true, `isBlockedIp must block ${host}`);
  assert.strictEqual(isSafeRadarHost(host), false, `isSafeRadarHost must refuse ${host}`);
  assert.strictEqual(nodeCreateAccepts(host), false, `nodeCreate must refuse ${host}`);
}
console.log("  Passed: internal addresses are refused in every notation");

for (const host of publicHosts) {
  assert.strictEqual(isBlockedIp(host), false, `isBlockedIp must allow ${host}`);
  assert.strictEqual(isSafeRadarHost(host), true, `isSafeRadarHost must allow ${host}`);
  assert.strictEqual(nodeCreateAccepts(host), true, `nodeCreate must allow ${host}`);
}
console.log("  Passed: public addresses are still accepted");
