import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
    const service = harness.behavior.runService("updater");
    await cli("on", "self");
    await vi.waitFor(() => expect(state.automations).toHaveLength(1));
    expect((await status()).self).toMatchObject({ on: true, automationId: "auto_1", problem: null });
    await harness.behavior.setSettings({ allowMajor: true });
    await vi.waitFor(() => expect(state.automations[0]!.execution.env.AUTO_UPDATE_ALLOW_MAJOR).toBe("1"));
    expect(state.automations).toHaveLength(1);
    await cli("off", "self");
    await vi.waitFor(() => expect(state.automations).toHaveLength(0));
    service.controller.abort();
    await service.done;
  });

  it("reports a problem with Automations without breaking the plugin", async () => {
    const { harness, status } = await start(on, {}, { plugins: { callRpc: async () => { throw new Error("automations is disabled"); } } });
    const service = harness.behavior.runService("updater");
    await vi.waitFor(async () => expect((await status()).self.problem).toContain("disabled"));
    service.controller.abort();
    await service.done;
  });

  it("retries a failed removal and shows it meanwhile", async () => {
    const { state, cli, status, harness } = await start(on);
    const service = harness.behavior.runService("updater");
    await vi.waitFor(() => expect(state.automations).toHaveLength(1));
    state.automationsAway = true;
    await cli("off", "self");
    await vi.waitFor(async () => expect((await status()).self).toMatchObject({ on: false, problem: expect.stringContaining("away") }));
    state.automationsAway = false;
    await harness.behavior.setSettings({ idleMinutes: 5 });
    await vi.waitFor(() => expect(state.automations).toHaveLength(0));
    expect((await status()).self.problem).toBeNull();
    service.controller.abort();
    await service.done;
  });

  it("neither adds nor deletes a script when Automations does not say whose it is", async () => {
    const foreign = { id: "x", name: "Update the Auto Update plugin", enabled: true, execution: undefined as never };
    const { harness, state, status } = await start(on, { automations: [foreign] });
    const service = harness.behavior.runService("updater");
    await vi.waitFor(async () => expect((await status()).self.problem).toContain("did not say"));
    expect(state.automations).toEqual([foreign]);
    service.controller.abort();
    await service.done;
  });

  it("the service stops at once, also during a slow check", async () => {
    const { harness } = await start({ cliUpdates: true }, {}, { threads: { listRunning: () => new Promise(() => {}) } });
    const service = harness.behavior.runService("updater");
    await new Promise((resolve) => setTimeout(resolve, 20));
    service.controller.abort();
    await service.done;
  });

  /** Runs the real script against a stand-in `bb` that logs its calls. */
  function runScript(options: { listed?: object[]; entry?: object; allowMajor?: string; running?: number; answer?: object | string; updateFails?: boolean; days?: string[]; error?: string }) {
    const dir = mkdtempSync(join(tmpdir(), "self-update-"));
    const log = join(dir, "calls");
    const bb = join(dir, "bb");
    const replies: Record<string, string> = {
      "plugin list --json": JSON.stringify({ plugins: options.listed ?? [{ id: "auto-update", enabled: true, status: "running", updateState: {} }] }),
      "plugin outdated --json": JSON.stringify([options.entry ?? {}]),
      "updates status --json": JSON.stringify({ appUpdate: { runningThreadCount: options.running ?? 0 } }),
      ...(options.entry && "candidate" in options.entry
        ? { [`auto-update prepare-self-update --from ${(options.entry as any).installed.label} --to ${(options.entry as any).candidate.label} --json`]:
            typeof options.answer === "string" ? options.answer : JSON.stringify(options.answer ?? { ready: true, reason: null }) }
        : {}),
      ...(options.updateFails ? {} : { "plugin update auto-update --yes": "updated" }),
      "automation delete auto_1 --project proj_personal --yes": "deleted",
    };
    writeFileSync(log, "");
    mkdirSync(join(dir, "auto-update-plugin"));
    if (options.days) writeFileSync(join(dir, "auto-update-plugin/attempts.json"), JSON.stringify({ version: "commit-0.2.0", days: options.days, error: options.error ?? null }));
    writeFileSync(
      bb,
      `#!${process.execPath}\nconst args = process.argv.slice(2).join(" ");\nrequire("fs").appendFileSync(${JSON.stringify(log)}, args + "\\n");\n` +
        `const reply = ${JSON.stringify(replies)}[args];\nif (reply === undefined) process.exit(1);\nconsole.log(reply);\n`,
    );
    chmodSync(bb, 0o755);
    const { stdout, stderr, status: exitCode } = spawnSync(process.execPath, ["-e", SELF_UPDATE_SCRIPT], {
      cwd: dir,
      encoding: "utf8",
      env: { BB_CLI: bb, BB_AUTOMATION_ID: "auto_1", BB_PROJECT_ID: "proj_personal", AUTO_UPDATE_PLUGIN_ID: "auto-update", AUTO_UPDATE_ALLOW_MAJOR: options.allowMajor ?? "0" },
    });
    const calls = readFileSync(log, "utf8");
    return { stdout, stderr, exitCode, calls, updated: calls.includes("plugin update"), failed: () => JSON.parse(readFileSync(join(dir, "auto-update-plugin/attempts.json"), "utf8")) };
  }
  const entry = pluginUpdate("auto-update", "0.1.0", "0.2.0");

  it("the script updates the plugin and stays silent when there is nothing to do", () => {
    expect(runScript({ entry }).updated).toBe(true);
    expect(runScript({ entry: { id: "auto-update", outcome: "current" } })).toMatchObject({ stdout: "", exitCode: 0 });
    expect(runScript({ entry: { id: "auto-update", outcome: "unavailable", detail: "no tag" } }).exitCode).not.toBe(0);
  });

  it("the script skips major versions, unreadable versions and versions that were rolled back", () => {
    const major = pluginUpdate("auto-update", "0.9.0", "1.0.0");
    expect(runScript({ entry: major }).updated).toBe(false);
    expect(runScript({ entry: major, allowMajor: "1" }).updated).toBe(true);
    expect(runScript({ entry: pluginUpdate("auto-update", "0.9.0", "next") }).updated).toBe(false);
    const listed = [{ id: "auto-update", enabled: true, updateState: { lastFailure: { version: "commit-0.2.0" } } }];
    expect(runScript({ listed, entry }).updated).toBe(false);
  });

  it("the script asks the plugin first, and threads only when the plugin does not run", () => {
    expect(runScript({ entry, answer: { ready: false, reason: "bb is in use" } })).toMatchObject({ updated: false, stdout: expect.stringContaining("in use") });
    expect(runScript({ entry, answer: {} }).updated).toBe(false);
    expect(runScript({ entry, answer: "not json" }).updated).toBe(false);
    const listed = [{ id: "auto-update", enabled: true, status: "error", updateState: {} }];
    expect(runScript({ listed, entry, answer: "not json" }).updated).toBe(true);
    expect(runScript({ listed, entry, running: 1 }).updated).toBe(false);
  });

  it("the script tries a version once a day, on three days, and keeps the reason", () => {
    const first = runScript({ entry, updateFails: true });
    expect(first.exitCode).not.toBe(0);
    expect(first.failed()).toMatchObject({ version: "commit-0.2.0", days: [expect.any(String)], error: expect.any(String) });
    const again = runScript({ entry, days: [new Date().toISOString().slice(0, 10)], error: "no network" });
    expect(again).toMatchObject({ updated: false, stderr: expect.stringContaining("no network") });
    const days = ["2020-01-01", "2020-01-02", "2020-01-03"];
    expect(runScript({ entry, days }).updated).toBe(false);
    expect(runScript({ entry: pluginUpdate("auto-update", "0.1.0", "0.3.0"), days }).updated).toBe(true);
  });

  it("the script deletes its automation after an uninstall", () => {
    expect(runScript({ listed: [{ id: "other" }] }).calls).toContain("automation delete auto_1 --project proj_personal --yes");
    expect(runScript({ listed: [{ name: "auto-update" }] }).calls).not.toContain("delete");
  });
});
