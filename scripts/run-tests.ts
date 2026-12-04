import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const rootDir = path.resolve(import.meta.dirname, "..");
const testsDir = path.join(rootDir, "tests");
const configPath = path.join(rootDir, "config.toml");
const exampleConfigPath = path.join(rootDir, "example_config.toml");

let createdTempConfig = false;

function ensureTestConfig(): void {
  if (!fs.existsSync(configPath) && fs.existsSync(exampleConfigPath)) {
    fs.copyFileSync(exampleConfigPath, configPath);
    createdTempConfig = true;
  }
}

function cleanupTestConfig(): void {
  if (createdTempConfig && fs.existsSync(configPath)) {
    try {
      fs.unlinkSync(configPath);
    } catch {
      // Ignore cleanup errors
    }
  }
}

function main(): void {
  ensureTestConfig();

  const filterArg = process.argv.find((arg) => arg.startsWith("--filter="));
  const filter = filterArg ? filterArg.slice("--filter=".length).toLowerCase() : null;

  const testFiles = fs
    .readdirSync(testsDir)
    .filter((f) => f.endsWith(".test.ts"))
    .filter((f) => (!filter ? true : f.toLowerCase().includes(filter)))
    .sort();

  let passed = 0;
  let failed = 0;

  try {
    for (const file of testFiles) {
      const fullPath = path.join(testsDir, file);
      process.stdout.write(`Running ${file}... `);
      const result = spawnSync(process.execPath, [fullPath], {
        cwd: rootDir,
        encoding: "utf8",
        env: {
          ...process.env,
          NODE_ENV: "test",
        },
        timeout: 60_000,
      });

      if (result.status === 0) {
        console.log("PASS");
        passed += 1;
      } else {
        console.log("FAIL");
        if (result.stdout) console.error(result.stdout.trim());
        if (result.stderr) console.error(result.stderr.trim());
        failed += 1;
      }
    }
  } finally {
    cleanupTestConfig();
  }

  console.log(`\nTest Summary: ${passed} passed, ${failed} failed (${testFiles.length} total)`);
  if (failed > 0) {
    process.exit(1);
  }
}

main();
