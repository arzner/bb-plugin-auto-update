// Live check: real updates in two throwaway bbs that run side by side
// (tools/livecheck/throwaway-bb.ts), installed from the committed tree.
//
//   updates  a plugin and a stand-in Codex are updated, a broken release is
//            rolled back and not tried again, a major version is held back
//   self     the automation updates Auto Update itself and is deleted again
//
//   npm run livecheck [-- --out <dir>] [--port <n>] [--images]
//
// --out     writes report.md there (CI posts it as a pull-request comment)
// --port    first of four consecutive ports (default 39946)
// --images  also captures screenshots/ and docs/*.png with Chrome
//           ($CHROME_PATH or /usr/bin/google-chrome); see docs/RELEASE.md
//
// bb installs plugins only from network git URLs, so git rewrites the test
// address https://plugins.example.invalid/ to local repositories.

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import type { Status } from "../src/contract.js";
import type { HistoryEntry } from "../src/engine.js";
import { allowListed, checkPort, DEFAULT_PORT, run, stopChildren, ThrowawayBb } from "./livecheck/throwaway-bb.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TEST_HOST = "https://plugins.example.invalid/";
const PERSONAL = ["--project", "proj_personal"];

const { values } = parseArgs({
  options: {
    out: { type: "string" },
    port: { type: "string", default: String(DEFAULT_PORT) },
    images: { type: "boolean", default: false },
  },
});
const firstPort = checkPort(values.port);
checkPort(String(firstPort + 2));
const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string; engines: { bb: string } };
const bbVersion = manifest.engines.bb.replace(/^\D*/u, "");

const started = Date.now();
const log = (line: string) => console.log(`[${((Date.now() - started) / 1000).toFixed(0).padStart(3)}s] ${line}`);

interface Check {
  name: string;
  ok: boolean;
}
const checks: Check[] = [];

function check(name: string, ok: boolean): void {
  checks.push({ name, ok });
  log(`${ok ? "OK  " : "FAIL"} ${name}`);
  if (!ok) throw new Error(name);
}

/** The report names checks only: no paths, no error text. */
function writeReport(finished: boolean): void {
  if (values.out === undefined) return;
  mkdirSync(values.out, { recursive: true });
  const passed = finished && checks.length > 0 && checks.every((entry) => entry.ok);
  const lines = [
    "## Live check",
    "",
    `**${passed ? "Passed" : "Failed"}**: Auto Update ${manifest.version} on throwaway bb ${bbVersion}`,
    "",
    "| Check | Result |",
    "| --- | --- |",
    ...checks.map((entry) => `| ${entry.name} | ${entry.ok ? "passed" : "**failed**"} |`),
  ];
  writeFileSync(join(values.out, "report.md"), `${lines.join("\n")}\n`);
}

const STAND_INS = { codex: "0.170.0", "claude-code": "0.0.1" };

/** A bb with its own local plugin repositories and stand-ins for both CLIs on PATH. */
class World {
  private constructor(
    readonly dir: string,
    readonly bb: ThrowawayBb,
  ) {}

  static async create(port: number): Promise<World> {
    const dir = mkdtempSync(join(tmpdir(), "bb-auto-update-world-"));
    try {
      return await World.setUp(dir, port);
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }

  private static async setUp(dir: string, port: number): Promise<World> {
    const bin = join(dir, "bin");
    const version = join(dir, "codex-version");
    mkdirSync(bin);
    writeFileSync(version, `${STAND_INS.codex}\n`);
    // Updates to the version bb looks up on npm, as the real CLI does.
    writeFileSync(
      join(bin, "codex"),
      `#!/bin/sh\nif [ "$1" = "update" ]; then npm view @openai/codex version > "${version}"; exit 0; fi\necho "codex-cli $(cat "${version}")"\n`,
    );
    writeFileSync(join(bin, "claude"), `#!/bin/sh\n[ "$1" = "update" ] && exit 1\necho "${STAND_INS["claude-code"]} (Claude Code)"\n`);
    for (const name of ["codex", "claude"]) chmodSync(join(bin, name), 0o755);
    // bb asks the login shell for PATH, and a system profile could put real CLIs first: this one reads no profile.
    const shell = join(dir, "shell");
    mkdirSync(shell);
    writeFileSync(join(shell, "sh"), '#!/bin/sh\nfor last; do :; done\nexec /bin/sh -c "$last"\n');
    chmodSync(join(shell, "sh"), 0o755);
    // Where they cannot run (noexec, or a path that PATH cannot hold), bb would fall back to the real ones.
    for (const [file, args] of [[join(bin, "codex"), ["--version"]], [join(bin, "claude"), ["--version"]], [join(shell, "sh"), ["-lc", "true"]]] as const) {
      if (file.includes(delimiter) || (await run(file, [...args], allowListed(process.env), 10_000)).code !== 0) throw new Error("the temporary directory cannot hold programs; set TMPDIR to another one");
    }
    // ~/.local/bin holds the real CLIs on a developer's machine.
    const path = (allowListed(process.env).PATH ?? "").split(delimiter).filter((entry) => !entry.endsWith("/.local/bin"));
    const bb = await ThrowawayBb.prepare({
      port,
      version: bbVersion,
      log,
      serverEnv: {
        PATH: [bin, ...path].join(delimiter),
        SHELL: join(shell, "sh"),
        BB_SKIP_ONBOARDING: "1",
        BB_TELEMETRY: "0",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: `url.file://${dir}/.insteadOf`,
        GIT_CONFIG_VALUE_0: TEST_HOST,
      },
    });
    return new World(dir, bb);
  }

  async git(repo: string, ...args: string[]): Promise<void> {
    const identity = ["-c", "user.name=bb live check", "-c", "user.email=livecheck@example.invalid", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false"];
    const result = await run("git", ["-C", join(this.dir, repo), ...identity, ...args], this.bb.env(), 30_000);
    if (result.code !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr}`);
  }

  /** Commits the repository's files and tags them `v<version>`. */
  async release(repo: string, version: string, server?: string): Promise<void> {
    const file = join(this.dir, repo, "package.json");
    writeFileSync(file, JSON.stringify({ ...(JSON.parse(readFileSync(file, "utf8")) as object), version }, null, 2));
    if (server !== undefined) writeFileSync(join(this.dir, repo, "src", "server.ts"), server);
    await this.git(repo, "add", ".");
    await this.git(repo, "commit", "-q", "--allow-empty", "-m", version);
    await this.git(repo, "tag", `v${version}`);
  }

  async demoPlugin(id: string, name: string, version: string): Promise<void> {
    const repo = `bb-plugin-${id}`;
    mkdirSync(join(this.dir, repo, "src"), { recursive: true });
    writeFileSync(
      join(this.dir, repo, "package.json"),
      JSON.stringify({
        name: repo,
        type: "module",
        engines: { bb: `>=${bbVersion}` },
        bb: { name, description: `${name} demo.`, branding: { icon: "Zap" }, server: "./src/server.ts" },
      }),
    );
    writeFileSync(join(this.dir, repo, "src", "server.ts"), "export default function plugin() {}\n");
    await this.git(repo, "init", "-q", "-b", "main");
    await this.release(repo, version);
    await this.install(repo);
  }

  /** Installs this checkout's HEAD the way a user does: from a git tag, with bb's own npm flags. */
  async installAutoUpdate(): Promise<void> {
    const repo = "bb-plugin-auto-update";
    mkdirSync(join(this.dir, repo));
    const archive = join(this.dir, "head.tar");
    for (const [command, args] of [
      ["git", ["-C", ROOT, "archive", "--format=tar", "-o", archive, "HEAD"]],
      ["tar", ["-xf", archive, "-C", join(this.dir, repo)]],
    ] as const) {
      const result = await run(command, [...args], this.bb.env(), 30_000);
      if (result.code !== 0) throw new Error(`${command} failed: ${result.stderr}`);
    }
    await this.git(repo, "init", "-q", "-b", "main");
    await this.release(repo, manifest.version);
    await this.install(repo);
  }

  private async install(repo: string): Promise<void> {
    await this.cli("plugin", "install", `git:${TEST_HOST}${repo}@semver:>=0.1.0`, "--yes");
  }

  async cli(...args: string[]): Promise<string> {
    const result = await this.bb.cli(args);
    if (result.code !== 0) throw new Error(`bb ${args.join(" ")} failed (${result.code}): ${(result.stderr || result.stdout).trim()}`);
    return result.stdout;
  }

  async json<T>(...args: string[]): Promise<T> {
    return JSON.parse(await this.cli(...args, "--json")) as T;
  }

  /** Throws unless bb sees the stand-ins: a real CLI of this machine must never be updated. */
  async requireStandIns(): Promise<void> {
    type Cli = { executablePath: string | null; currentVersion: string | null };
    const look = async () => (await this.json<{ machines: { providerStatus?: Record<string, Cli> }[] }>("updates", "status")).machines;
    const found = (machines: Awaited<ReturnType<typeof look>>, provider: string) => machines[0]?.providerStatus?.[provider];
    let machines = await look();
    // Right after the start the machine is not connected yet.
    for (let tries = 0; tries < 30 && Object.keys(STAND_INS).some((provider) => !found(machines, provider)?.executablePath); tries += 1) {
      await sleep(1000);
      machines = await look();
    }
    for (const [provider, version] of Object.entries(STAND_INS)) {
      const cli = found(machines, provider);
      if (machines.length !== 1 || cli?.currentVersion !== version || !cli.executablePath?.startsWith(join(this.dir, "bin"))) {
        throw new Error(`the throwaway bb does not use the stand-in for ${provider}; no CLI was updated`);
      }
    }
  }

  codexVersion = () => readFileSync(join(this.dir, "codex-version"), "utf8").trim();
  history = () => this.json<HistoryEntry[]>("auto-update", "history");
  status = () => this.json<Status>("auto-update", "status");

  async versionOf(id: string): Promise<string | undefined> {
    const { plugins } = await this.json<{ plugins: { id: string; version: string }[] }>("plugin", "list");
    return plugins.find((plugin) => plugin.id === id)?.version;
  }

  /** Polls until `test` holds; a bb command may fail while a plugin reloads. */
  async until(name: string, test: () => Promise<boolean>, timeoutMs = 90_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let ok = false;
    while (!ok && Date.now() < deadline) {
      ok = await test().catch(() => false);
      if (!ok) await sleep(500);
    }
    check(name, ok);
  }

  async close(): Promise<void> {
    await this.bb.stop();
    this.bb.remove();
    rmSync(this.dir, { recursive: true, force: true });
  }
}

async function updates(world: World): Promise<void> {
  await world.bb.launch();
  await world.requireStandIns();
  await world.installAutoUpdate();
  await world.demoPlugin("notes", "Notes", "0.1.0");
  await world.demoPlugin("kanban", "Kanban", "1.4.0");
  await world.release("bb-plugin-notes", "0.1.1");
  await world.release("bb-plugin-kanban", "2.0.0");

  check("Everything is off after the install", (await world.status()).plugins === "off");
  await world.cli("auto-update", "on", "plugins", "--ids", "notes,kanban");
  await world.requireStandIns();
  await world.cli("plugin", "config", "auto-update", "set", "cliProviders", "codex");
  await world.cli("auto-update", "on", "clis");
  await world.cli("auto-update", "run");
  await world.until("A plugin is updated from its git tag", async () => (await world.versionOf("notes")) === "0.1.1");
  await world.until("Codex is updated by its own command", async () => world.codexVersion() !== STAND_INS.codex && (await world.history()).some((entry) => entry.name === "Codex" && entry.outcome === "updated"));
  check("A major version is held back", (await world.status()).held.some((held) => held.id === "kanban") && (await world.versionOf("kanban")) === "1.4.0");

  await world.release("bb-plugin-notes", "0.1.2", "export default function plugin() { throw new Error('broken release'); }\n");
  await world.cli("auto-update", "run");
  await world.until("A broken release is rolled back", async () => (await world.history())[0]?.outcome === "rolled-back" && (await world.versionOf("notes")) === "0.1.1");
  await world.cli("auto-update", "run");
  const after = await world.status();
  check("The broken release is not tried again", after.pending.length === 0 && after.held.some((held) => held.id === "notes"));
}

async function self(world: World): Promise<void> {
  await world.bb.launch();
  await world.requireStandIns();
  await world.installAutoUpdate();
  const [major, minor, patch] = manifest.version.split(".").map(Number);
  const next = `${major}.${minor}.${patch! + 1}`;
  await world.release("bb-plugin-auto-update", next);
  await world.cli("auto-update", "on", "self");
  await world.until("Turning self-update on creates an automation", async () => (await world.status()).self.automationId !== null);
  const id = (await world.status()).self.automationId!;
  await world.cli("plugin", "config", "auto-update", "set", "idleMinutes", "0");
  await world.cli("automation", "run", id, ...PERSONAL);
  await world.until("The automation updates Auto Update itself", async () => (await world.versionOf("auto-update")) === next);
  await world.until("The self-update is in the history", async () => (await world.history()).some((entry) => entry.kind === "self" && entry.outcome === "updated" && entry.to === next));
  await world.until("Its run succeeds", async () => (await world.json<{ runs: { status: string }[] }>("automation", "runs", id, ...PERSONAL)).runs[0]?.status === "succeeded");
  if (values.images) return;
  await world.cli("auto-update", "off", "self");
  await world.until("Turning self-update off deletes the automation", async () => !(await world.cli("automation", "list", ...PERSONAL)).includes(id));
}

const worlds: World[] = [];
let cleaning: Promise<void> | null = null;
const cleanup = () => (cleaning ??= Promise.all(worlds.map((world) => world.close())).then(() => stopChildren()));
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
  process.once(signal, () => void cleanup().finally(() => process.exit(code)));
}

writeReport(false);
let failed = false;
try {
  // One after the other: both may have to download the same bb first.
  for (const port of [firstPort, firstPort + 2]) worlds.push(await World.create(port));
  const results = await Promise.allSettled([updates(worlds[0]!), self(worlds[1]!)]);
  const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason as unknown] : []));
  if (errors.length > 0) throw new AggregateError(errors, errors.map(String).join("\n"));
  if (values.images) {
    const { captureImages } = await import("./livecheck/images.js");
    await captureImages({ root: ROOT, updates: worlds[0]!.bb.base, self: worlds[1]!.bb.base, cli: (...args) => worlds[0]!.cli(...args), log });
  }
} catch (error) {
  failed = true;
  log(`failed: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  await cleanup();
}
writeReport(!failed);
process.exit(failed ? 1 : 0);
