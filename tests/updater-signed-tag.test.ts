import assert from "node:assert";
import { execFileSync } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { UpdateManager, type UpdateRunRecord, type UpdaterConfig } from "../modules/updater.ts";

// Everything runs against throwaway local repositories. Git is pointed at a temporary global
// config, so the host's git, SSH and GPG configuration is neither read nor changed.
const REPO = "example/upstream";
const OLD = "// old\n";
const UNSIGNED = "// unsigned\n";
const SIGNED = "// signed\n";
const DIGEST = `sha256:${"a".repeat(64)}`;

type Release = Awaited<ReturnType<UpdateManager["fetchLatestRelease"]>>;

async function runTests(): Promise<void> {
  console.log("=== Testing updater signed tag enforcement ===");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "toledo-signed-tag-"));
  const slash = (p: string): string => p.replaceAll("\\", "/");
  const upstream = path.join(root, "upstream");
  const key = path.join(root, "key");
  const gitConfig = path.join(root, "gitconfig");
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" }).trim();

  // The updater must not reach the network
  const originalGet = https.get;
  https.get = (() => {
    throw new Error("Unexpected network request");
  }) as typeof https.get;

  try {
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "test", "-f", key]);
    const publicKey = await fs.readFile(`${key}.pub`, "utf8");
    await fs.writeFile(path.join(root, "allowed"), `test@example.com ${publicKey}`);
    await fs.writeFile(
      gitConfig,
      [
        "[user]",
        "  name = Test",
        "  email = test@example.com",
        `  signingkey = ${slash(key)}.pub`,
        "[init]",
        "  defaultBranch = main",
        "[core]",
        "  autocrlf = false",
        "[gpg]",
        "  format = ssh",
        '[gpg "ssh"]',
        `  allowedSignersFile = ${slash(path.join(root, "allowed"))}`,
        `[url "file:///${slash(upstream).replace(/^\//, "")}"]`,
        `  insteadOf = https://github.com/${REPO}.git`,
        "",
      ].join("\n"),
    );
    process.env.GIT_CONFIG_GLOBAL = gitConfig;
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    delete process.env.UPDATER_REQUIRE_SIGNED_TAG;
    delete process.env.UPDATER_REQUIRE_DIGEST;
    delete process.env.UPDATER_EXPECTED_SHA256;

    // Stub package managers so dependency, Prisma and build steps are no-ops
    const bin = path.join(root, "bin");
    await fs.mkdir(bin);
    for (const name of ["pnpm", "npm"]) {
      await fs.writeFile(path.join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      await fs.writeFile(path.join(bin, `${name}.cmd`), "@exit /b 0\r\n");
    }
    const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
    process.env[pathKey] = `${bin}${path.delimiter}${process.env[pathKey] ?? ""}`;

    const commitUpstream = async (content: string): Promise<string> => {
      await fs.writeFile(path.join(upstream, "server-toledo", "app.ts"), content);
      git(upstream, "commit", "-qam", content.trim());
      return git(upstream, "rev-parse", "HEAD");
    };

    await fs.mkdir(path.join(upstream, "server-toledo"), { recursive: true });
    await fs.mkdir(path.join(upstream, "frontend"));
    await fs.writeFile(path.join(upstream, "server-toledo", "app.ts"), OLD);
    await fs.writeFile(path.join(upstream, "server-toledo", "package.json"), "{}\n");
    await fs.writeFile(path.join(upstream, "frontend", "package.json"), "{}\n");
    // The updater writes backups and its temporary clone inside the server directory
    await fs.writeFile(path.join(upstream, ".gitignore"), "backup_*\ntemp_update*\n");
    git(root, "init", "-q", upstream);
    git(upstream, "add", ".");
    git(upstream, "commit", "-qm", "old");
    const oldCommit = git(upstream, "rev-parse", "HEAD");
    const unsignedCommit = await commitUpstream(UNSIGNED);
    git(upstream, "tag", "-a", "-m", "unsigned", "v900.0.0");
    const signedCommit = await commitUpstream(SIGNED);
    git(upstream, "tag", "-s", "-m", "signed", "v901.0.0");
    // A valid signed tag object republished under a newer name
    git(upstream, "update-ref", "refs/tags/v902.0.0", git(upstream, "rev-parse", "v901.0.0"));
    // A branch that shadows a signed tag's name but holds other code
    git(upstream, "tag", "-s", "-m", "shadowed", "v903.0.0", signedCommit);
    git(upstream, "branch", "v903.0.0", unsignedCommit);

    let count = 0;
    const update = async (options: {
      config: Partial<UpdaterConfig>;
      release?: Release;
      noGit?: boolean;
    }): Promise<{ run: UpdateRunRecord; code: string; distApplied: boolean }> => {
      const install = path.join(root, `install-${++count}`);
      git(root, "clone", "-q", "--no-tags", `https://github.com/${REPO}.git`, install);
      git(install, "reset", "-q", "--hard", oldCommit);
      const store = new Map([["updater:config", JSON.stringify(options.config)]]);
      const db = {
        heliactyl: {
          findUnique: async ({ where }: { where: { key: string } }) => {
            const value = store.get(where.key);
            return value === undefined ? null : { value };
          },
          upsert: async (args: { where: { key: string }; update: { value: string } }) => {
            store.set(args.where.key, args.update.value);
            return args.update;
          },
        },
      };
      const manager = new UpdateManager(
        db as unknown as ConstructorParameters<typeof UpdateManager>[0],
        { rootDir: install, serverDir: path.join(install, "server-toledo"), repo: REPO, disableTimers: true },
      );
      manager.restart = () => {};
      manager.fetchLatestRelease = async () => options.release ?? {};
      manager.downloadReleaseTarball = async (_tag, destDir) => {
        await fs.mkdir(path.join(destDir, "server-toledo"), { recursive: true });
        await fs.writeFile(path.join(destDir, "server-toledo", "app.ts"), UNSIGNED);
      };
      let distApplied = false;
      manager.applyPrebuiltFrontendDist = async () => {
        distApplied = true;
        return true;
      };
      if (options.noGit) {
        const hasCommand = manager.hasCommand.bind(manager);
        manager.hasCommand = async (command) => command !== "git" && hasCommand(command);
      }
      const run = await manager.performUpdatePipeline();
      assert.ok(run);
      const code = await fs.readFile(path.join(install, "server-toledo", "app.ts"), "utf8");
      assert.ok(!existsSync(path.join(install, "server-toledo", "temp_update")));
      return { run, code, distApplied };
    };
    type Result = Awaited<ReturnType<typeof update>>;
    const assertRefused = ({ run, code, distApplied }: Result, reason: RegExp): void => {
      const fetchStep = run.steps.find((step) => step.name === "fetch");
      assert.strictEqual(run.status, "failed");
      assert.strictEqual(fetchStep?.status, "failed", "must be refused before later steps run");
      assert.match(run.error ?? "", reason);
      assert.strictEqual(code, OLD);
      assert.strictEqual(distApplied, false);
    };
    const assertInstalled = ({ run, code }: Result, expected: string): void => {
      assert.strictEqual(run.error, null);
      assert.strictEqual(run.status, "success");
      assert.strictEqual(code, expected);
    };

    const signed = { channel: "release", requireSignedTag: true } as const;
    const asset = (name: string) => ({
      name,
      digest: DIGEST,
      browser_download_url: `https://github.com/${REPO}/releases/download/x/${name}`,
    });
    const assets = [asset("toledo.tar.gz"), asset("frontend-dist.tar.gz")];

    console.log("Test 1: release tarball paths refuse an unsigned tag");
    const badRelease: Release = { tag_name: "v900.0.0", assets };
    assertRefused(await update({ config: signed, release: badRelease }), /verify-tag/);
    assertRefused(
      await update({ config: { ...signed, requireDigest: true }, release: badRelease }),
      /verify-tag/,
    );
    process.env.UPDATER_REQUIRE_SIGNED_TAG = "true";
    assertRefused(
      await update({ config: { channel: "release" }, release: badRelease }),
      /verify-tag/,
    );
    delete process.env.UPDATER_REQUIRE_SIGNED_TAG;

    console.log("Test 2: a release is refused when git is unavailable");
    assertRefused(
      await update({ config: signed, release: { tag_name: "v901.0.0" }, noGit: true }),
      /git is not available/,
    );

    console.log("Test 3: a signature for another tag name or commit is refused");
    assertRefused(
      await update({ config: signed, release: { tag_name: "v902.0.0" } }),
      /does not match commit/,
    );
    assertRefused(await update({ config: signed, release: { tag_name: "v903.0.0" } }), /v903/);

    console.log("Test 4: a signed release installs from the clone, without the dist asset");
    const good = await update({ config: signed, release: { tag_name: "v901.0.0", assets } });
    assertInstalled(good, SIGNED);
    assert.strictEqual(good.distApplied, false);

    console.log("Test 5: git mode only fast-forwards to a commit with a signed tag");
    const gitSigned = { channel: "auto", branch: "main", requireSignedTag: true } as const;
    assertInstalled(await update({ config: gitSigned }), SIGNED);
    git(upstream, "branch", "unsigned-tag", unsignedCommit);
    assertRefused(await update({ config: { ...gitSigned, branch: "unsigned-tag" } }), /verify-tag/);
    await commitUpstream(UNSIGNED);
    assertRefused(await update({ config: gitSigned }), /no annotated tag/);

    console.log("Test 6: with the option off, both modes still update");
    assertInstalled(await update({ config: { ...gitSigned, requireSignedTag: false } }), UNSIGNED);
    const off = await update({ config: { channel: "release" }, release: badRelease });
    assertInstalled(off, UNSIGNED);
    assert.strictEqual(off.distApplied, true);
  } finally {
    https.get = originalGet;
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  }
  console.log("All signed tag tests passed");
}

runTests()
  .then(() => process.exit(0))
  .catch((err: unknown) => {
    console.error("Test failed:", err);
    process.exit(1);
  });
