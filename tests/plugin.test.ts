import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { SELF_UPDATE_SCRIPT } from "../src/self-update.js";
import { codex, pluginUpdate, start } from "./helpers.js";

describe("the command", () => {
  it("everything is off by default", async () => {
    const { status, cli } = await start({});
    expect(await status()).toMatchObject({ plugins: "off", clis: false, self: { on: false }, idleMinutes: 15 });
    expect((await cli("run")).exitCode).not.toBe(0);
  });

  it("turns each target on and off", async () => {
    const { status, cli } = await start({});
    expect((await cli("on", "plugins")).exitCode).not.toBe(0);
    await cli("on", "plugins", "--ids", "one,two");
    await cli("on", "clis");
    expect(await status()).toMatchObject({ plugins: "listed (one, two)", clis: true });
    await cli("off", "plugins");
    await cli("off", "clis");
    expect(await status()).toMatchObject({ plugins: "off", clis: false });
    expect((await cli("on", "everything")).exitCode).not.toBe(0);
  });

  it("run --force installs while a thread runs", async () => {
    const { harness, cli, history } = await start(
      { cliUpdates: true },
      { cli: { codex: codex("0.180.0", "0.181.0") }, running: [{ id: "t", hostId: null }] },
    );
    const service = harness.behavior.runService("updater");
    expect((await cli("run", "--force")).stdout).toContain("Installing now");
    await vi.waitFor(async () => expect(await history()).toHaveLength(1));
    service.controller.abort();
    await service.done;
  });
});

describe("the self-update automation", () => {
  const on = { selfUpdate: true };

  it("exists exactly while the setting is on", async () => {
    const { harness, state, cli, status } = await start({});
    await cli("on", "self");
    await vi.waitFor(() => expect(state.automations).toHaveLength(1));
    expect((await status()).self).toMatchObject({ on: true, automationId: "auto_1", problem: null });
    await harness.behavior.setSettings({ allowMajor: true });
    await vi.waitFor(() => expect(state.automations[0]!.execution.env.AUTO_UPDATE_ALLOW_MAJOR).toBe("1"));
    expect(state.automations).toHaveLength(1);
    await cli("off", "self");
    await vi.waitFor(() => expect(state.automations).toHaveLength(0));
  });

  it("reports a problem with Automations without breaking the plugin", async () => {
    const { harness, status } = await start(on, {}, { plugins: { callRpc: async () => { throw new Error("automations is disabled"); } } });
    const service = harness.behavior.runService("updater");
    await vi.waitFor(async () => expect((await status()).self.problem).toContain("disabled"));
    service.controller.abort();
    await service.done;
  });

  /** Runs the real script against a stand-in `bb` that logs its calls. */
  function runScript(options: { listed?: object[]; entry?: object; allowMajor?: string; installing?: object | null }) {
    const dir = mkdtempSync(join(tmpdir(), "self-update-"));
    const log = join(dir, "calls");
    const bb = join(dir, "bb");
    const listed = options.listed ?? [{ id: "auto-update", enabled: true, updateState: {} }];
    writeFileSync(log, "");
    writeFileSync(
      bb,
      `#!${process.execPath}\nconst args = process.argv.slice(2).join(" ");\nrequire("fs").appendFileSync(${JSON.stringify(log)}, args + "\\n");\n` +
        `if (args === "plugin list --json") console.log(${JSON.stringify(JSON.stringify({ plugins: listed }))});\n` +
        `if (args === "plugin outdated --json") console.log(${JSON.stringify(JSON.stringify([options.entry ?? {}]))});\n` +
        `if (args === "auto-update status --json") ${options.installing === undefined ? "process.exit(1)" : `console.log(${JSON.stringify(JSON.stringify({ installing: options.installing }))})`};\n` +
        `if (args.startsWith("plugin update")) console.log("updated");\n`,
    );
    chmodSync(bb, 0o755);
    const stdout = execFileSync(process.execPath, ["-e", SELF_UPDATE_SCRIPT], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: { BB_CLI: bb, BB_AUTOMATION_ID: "auto_1", BB_PROJECT_ID: "proj_personal", AUTO_UPDATE_PLUGIN_ID: "auto-update", AUTO_UPDATE_ALLOW_MAJOR: options.allowMajor ?? "0" },
    });
    return { stdout, calls: readFileSync(log, "utf8") };
  }

  it("the script updates the plugin and stays silent when there is nothing to do", () => {
    expect(runScript({ entry: pluginUpdate("auto-update", "0.1.0", "0.2.0") }).calls).toContain("plugin update auto-update --yes");
    expect(runScript({ entry: { id: "auto-update", outcome: "current" } }).stdout).toBe("");
  });

  it("the script skips major versions and versions that were rolled back", () => {
    const major = pluginUpdate("auto-update", "0.9.0", "1.0.0");
    expect(runScript({ entry: major }).calls).not.toContain("plugin update");
    expect(runScript({ entry: major, allowMajor: "1" }).calls).toContain("plugin update");
    const failed = [{ id: "auto-update", enabled: true, updateState: { lastFailure: { version: "commit-0.2.0" } } }];
    expect(runScript({ listed: failed, entry: pluginUpdate("auto-update", "0.1.0", "0.2.0") }).calls).not.toContain("plugin update");
  });

  it("the script waits for a running install, but not for a plugin that does not answer", () => {
    const entry = pluginUpdate("auto-update", "0.1.0", "0.2.0");
    expect(runScript({ entry, installing: { id: "codex" } }).calls).not.toContain("plugin update");
    expect(runScript({ entry, installing: null }).calls).toContain("plugin update");
    expect(runScript({ entry }).calls).toContain("plugin update");
  });

  it("the script deletes its automation after an uninstall", () => {
    expect(runScript({ listed: [] }).calls).toContain("automation delete auto_1 --project proj_personal --yes");
  });
});
