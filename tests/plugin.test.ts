import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { NO_CLICKS, sameSelection, toSelection, withDraft } from "../src/draft.js";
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
    expect(await status()).toMatchObject({ plugins: "listed (one, two)", clis: true, selection: { clis: ["claude-code", "codex"] } });
    await cli("off", "plugins");
    await cli("off", "clis");
    expect(await status()).toMatchObject({ plugins: "off", clis: false });
    expect((await cli("on", "everything")).exitCode).not.toBe(0);
  });

  it("adds and removes single plugins and CLIs", async () => {
    const { status, cli } = await start({});
    await cli("on", "plugins", "--ids", "one");
    await cli("on", "plugins", "--ids", "two");
    await cli("off", "plugins", "--ids", "one");
    expect((await status()).plugins).toBe("listed (two)");
    await cli("on", "plugins", "--all");
    expect((await status()).plugins).toBe("all");
    await cli("off", "plugins", "--ids", "one");
    expect((await status()).plugins).toBe("all except one");
    await cli("on", "clis");
    await cli("off", "clis", "--ids", "codex");
    expect((await status()).selection.clis).toEqual(["claude-code"]);
    await cli("on", "plugins", "--all", "--except", "two");
    expect((await status()).plugins).toBe("all except two");
    for (const argv of [["on", "clis", "--all"], ["on", "self", "--ids", "x"], ["off", "plugins", "--ids", ","], ["on", "plugins", "--all", "--ids", "one"], ["on", "plugins", "--except", "one"], ["off", "plugins", "--ids", "auto-update"], ["on", "plugins", "--all", "--except", "One"], ["off", "plugins", "--ids", "typo"], ["off", "clis", "--ids", "Codex"]]) {
      expect((await cli(...argv)).exitCode).not.toBe(0);
    }
  });

  it("applies commands in the order they came, also when a machine is slow", async () => {
    let answer = () => {};
    const providerCliStatus = () => new Promise((resolve) => (answer = () => resolve({ pi: codex("1.0.0", "1.0.0") })));
    const { status, cli } = await start({}, {}, { hosts: { providerCliStatus } });
    const on = cli("on", "clis", "--ids", "pi");
    const off = cli("off", "clis");
    await new Promise((resolve) => setTimeout(resolve, 10));
    answer();
    expect((await on).exitCode).toBe(0);
    await off;
    expect((await status()).selection.clis).toEqual([]);
  });

  it("run --force installs while a thread runs", async () => {
    const { harness, cli, history } = await start(
      { clis: ["codex"] },
      { cli: { codex: codex("0.180.0", "0.181.0") }, running: [{ id: "t", hostId: null }] },
    );
    const service = harness.behavior.runService("updater");
    expect((await cli("run", "--force")).stdout).toContain("Installing now");
    await vi.waitFor(async () => expect(await history()).toHaveLength(1));
    service.controller.abort();
    await service.done;
  });
});

describe("the picker", () => {
  const plugin = (id: string, source: string, extra: object = {}) => ({ id, name: id, source, version: "1.0.0", enabled: true, updateState: {}, ...extra });

  it("lists plugins that bb does not update itself, and the CLIs", async () => {
    const plugins = [
      plugin("two", "git:x", { enabled: false }), plugin("one", "path:/x", { updateState: { outcome: "pinned" } }),
      plugin("tasks", "builtin:tasks"), plugin("auto-update", "git:y"),
    ];
    const { harness } = await start({ plugins: { two: true }, clis: ["gone"] }, { plugins, cli: { codex: codex("0.180.0", "0.181.0"), pi: { ...codex("1.0.0", "1.0.0"), installed: false } } });
    expect(await harness.behavior.callRpc("choices", null)).toEqual({
      everyPlugin: false,
      plugins: [
        { id: "one", name: "one", detail: "1.0.0 · pinned, gets no updates", on: false },
        { id: "two", name: "two", detail: "1.0.0 · disabled", on: true },
      ],
      clis: [
        { id: "codex", name: "Codex", detail: "0.180.0", on: false },
        { id: "gone", name: "gone", detail: "not found on a connected machine", on: true },
      ],
      problems: [],
    });
  });

  it("still shows the plugins when a machine does not answer", async () => {
    const { harness } = await start({}, { plugins: [plugin("one", "git:x")] }, { hosts: { providerCliStatus: async () => { throw new Error("timeout"); } } });
    expect(await harness.behavior.callRpc("choices", null)).toMatchObject({ plugins: [{ id: "one" }], clis: [], problems: ["machine: timeout"] });
  });

  it("shows a removed plugin that is still chosen, and a CLI without a version", async () => {
    const { harness } = await start({ plugins: { gone: true } }, { plugins: [], cli: { codex: { ...codex("1", "1"), currentVersion: null } } });
    expect(await harness.behavior.callRpc("choices", null)).toMatchObject({
      plugins: [{ id: "gone", detail: "not installed", on: true }],
      clis: [{ id: "codex", detail: "unknown version" }],
    });
  });

  it("tells rows with the same name apart and works without the machine list", async () => {
    const same = [plugin("notes", "git:x", { name: "Notes" }), plugin("notes-fork", "git:y", { name: "Notes" }), plugin("tasks", "builtin:tasks")];
    const { harness, cli } = await start({ clis: ["codex"] }, { plugins: same }, { hosts: { list: async () => { throw new Error("offline"); } } });
    expect(await harness.behavior.callRpc("choices", null)).toMatchObject({
      plugins: [{ name: "Notes (notes-fork)" }, { name: "Notes (notes)" }],
      clis: [{ id: "codex", on: true }],
      problems: ["Machines: offline"],
    });
    await harness.behavior.callRpc("check", null);
    expect((await cli("on", "plugins", "--all", "--except", "tasks")).exitCode).not.toBe(0);
  });

  it("status never shows the list of an older choice", async () => {
    let release = () => {};
    let slow = false;
    const listRunning = () => (slow ? new Promise<never[]>((resolve) => (release = () => resolve([]))) : Promise.resolve([]));
    const { harness, status } = await start({ plugins: { one: true } }, { updates: [pluginUpdate("one", "1.0.0", "1.1.0")] }, { threads: { listRunning } });
    await harness.behavior.callRpc("check", null);
    expect((await status()).pending).toHaveLength(1);
    slow = true;
    const reading = status();
    await new Promise((resolve) => setTimeout(resolve, 10));
    slow = false;
    await harness.behavior.callRpc("save", { everyPlugin: false, plugins: { two: true }, clis: [] });
    await harness.behavior.callRpc("check", null);
    release();
    expect(await reading).toMatchObject({ plugins: "listed (two)", pending: [] });
  });

  it("clicks stay a draft, also when the server sends a new list", () => {
    const row = (id: string, on: boolean) => ({ id, name: id, detail: "", on });
    const saved = { everyPlugin: false, plugins: [row("one", true), row("two", false)], clis: [row("codex", false)], problems: [] };
    expect(toSelection(withDraft(saved, NO_CLICKS))).toEqual({ everyPlugin: false, plugins: { one: true, two: false }, clis: [] });
    const draft = { everyPlugin: true, plugins: { one: false }, clis: { codex: true } };
    const newer = { ...saved, plugins: [...saved.plugins, row("three", false)] };
    expect(toSelection(withDraft(newer, draft))).toEqual({ everyPlugin: true, plugins: { one: false, two: true, three: true }, clis: ["codex"] });
  });

  it("keeps clicks on rows that went away, and IDs named like object members", () => {
    const row = (id: string) => ({ id, name: id, detail: "", on: false });
    const saved = { everyPlugin: false, plugins: [row("constructor")], clis: [row("constructor")], problems: [] };
    expect(toSelection(withDraft(saved, NO_CLICKS))).toEqual({ everyPlugin: false, plugins: Object.fromEntries([["constructor", false]]), clis: [] });
    const draft = { everyPlugin: true, plugins: { gone: false }, clis: { away: true } };
    const shown = toSelection(withDraft(saved, draft));
    expect(sameSelection(shown, { everyPlugin: true, plugins: { gone: false }, clis: ["away"] })).toBe(true);
    expect(sameSelection(shown, { everyPlugin: true, plugins: {}, clis: ["away"] })).toBe(false);
  });

  it("Check now makes the machines look again even when no CLI is picked", async () => {
    const providerCliStatus = vi.fn(async () => ({}));
    const { harness } = await start({}, {}, { hosts: { providerCliStatus } });
    await harness.behavior.callRpc("check", null);
    expect(providerCliStatus).toHaveBeenCalledWith({ hostId: "host_1", refresh: true });
  });

  it("saves the whole list at once", async () => {
    const { harness, status } = await start({});
    await harness.behavior.callRpc("save", { everyPlugin: true, plugins: { one: false, two: true }, clis: ["codex"] });
    expect(await status()).toMatchObject({ plugins: "all except one", selection: { everyPlugin: true, plugins: { one: false }, clis: ["codex"] } });
  });

  it("a choice that changes nothing keeps a requested install", async () => {
    const { harness, state, cli, history } = await start({ plugins: { one: true } }, { updates: [pluginUpdate("one", "1.0.0", "1.1.0")], running: [{ id: "t", hostId: null }] });
    await cli("run");
    await cli("off", "plugins", "--ids", "two");
    state.running = [];
    const service = harness.behavior.runService("updater");
    await vi.waitFor(async () => expect(await history()).toHaveLength(1));
    service.controller.abort();
    await service.done;
  });

  it("an unticked plugin that was waiting is not installed", async () => {
    const { harness, history } = await start({ everyPlugin: true, idleMinutes: 0 }, { updates: [pluginUpdate("one", "1.0.0", "1.1.0"), pluginUpdate("two", "1.0.0", "1.1.0")] });
    await harness.behavior.callRpc("check", null);
    await harness.behavior.callRpc("save", { everyPlugin: true, plugins: { one: false }, clis: [] });
    const service = harness.behavior.runService("updater");
    await vi.waitFor(async () => expect(await history()).toMatchObject([{ name: "two" }]));
    service.controller.abort();
    await service.done;
    expect(await history()).toHaveLength(1);
  });
});

it("the Install button covers only the versions that were on screen", async () => {
  const { harness, state, history } = await start({ everyPlugin: true }, { updates: [pluginUpdate("one", "1.0.0", "1.1.0")] });
  await harness.behavior.callRpc("check", null);
  state.updates = [pluginUpdate("one", "1.0.0", "1.2.0"), pluginUpdate("two", "1.0.0", "1.1.0")];
  await harness.behavior.callRpc("check", null);
  await harness.behavior.callRpc("install", { versions: ["plugin:one@commit-1.1.0", "plugin:two@commit-1.1.0"] });
  const service = harness.behavior.runService("updater");
  await vi.waitFor(async () => expect(await history()).toMatchObject([{ name: "two" }]));
  service.controller.abort();
  await service.done;
  expect(await history()).toHaveLength(1);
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

  it("leaves an automation alone that the user turned into something else", async () => {
    const { harness, state, cli } = await start(on);
    const service = harness.behavior.runService("updater");
    await vi.waitFor(() => expect(state.automations).toHaveLength(1));
    const theirs = { id: "auto_1", name: "My report", enabled: true, execution: { mode: "agent" } as never };
    state.automations = [theirs];
    await cli("off", "self");
    await harness.behavior.setSettings({ idleMinutes: 5 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(state.automations).toEqual([theirs]);
    service.controller.abort();
    await service.done;
  });

  it("the service stops at once, also during a slow check", async () => {
    const { harness } = await start({ clis: ["codex"] }, {}, { threads: { listRunning: () => new Promise(() => {}) } });
    const service = harness.behavior.runService("updater");
    await new Promise((resolve) => setTimeout(resolve, 20));
    service.controller.abort();
    await service.done;
  });

  /** Runs the real script against a stand-in `bb` that logs its calls. */
  function runScript(options: { listed?: object[]; status?: string; lastFailure?: object; entry?: object; allowMajor?: string; running?: number; answer?: object | string; updateFails?: boolean; owner?: string; attempts?: number }) {
    const dir = mkdtempSync(join(tmpdir(), "self-update-"));
    const log = join(dir, "calls");
    const bb = join(dir, "bb");
    const plugin = { id: "auto-update", enabled: true, status: options.status ?? "running", updateState: { lastFailure: options.lastFailure } };
    const replies: Record<string, string> = {
      "plugin list --json": JSON.stringify({ plugins: options.listed ?? [plugin] }),
      "plugin outdated --json": JSON.stringify([options.entry ?? {}]),
      "updates status --json": JSON.stringify({ appUpdate: { runningThreadCount: options.running ?? 0 } }),
      "auto-update self-update --json": typeof options.answer === "string" ? options.answer : JSON.stringify(options.answer ?? { update: null, reason: null }),
      ...(options.updateFails ? {} : { "plugin update auto-update --yes": "updated" }),
      "automation delete auto_1 --project proj_personal --yes": "deleted",
    };
    writeFileSync(log, "");
    mkdirSync(join(dir, "auto-update-plugin"));
    if (options.attempts) writeFileSync(join(dir, "auto-update-plugin/attempts.json"), JSON.stringify({ version: "commit-0.2.0", attempts: options.attempts }));
    writeFileSync(
      bb,
      `#!${process.execPath}\nconst args = process.argv.slice(2).join(" ");\nrequire("fs").appendFileSync(${JSON.stringify(log)}, args + "\\n");\n` +
        `const reply = ${JSON.stringify(replies)}[args];\nif (reply === undefined) process.exit(1);\nconsole.log(reply);\n`,
    );
    chmodSync(bb, 0o755);
    const { stdout, stderr, status: exitCode } = spawnSync(process.execPath, ["-e", SELF_UPDATE_SCRIPT], {
      cwd: dir,
      encoding: "utf8",
      env: { BB_CLI: bb, BB_AUTOMATION_ID: "auto_1", BB_PROJECT_ID: "proj_personal", AUTO_UPDATE_PLUGIN_ID: options.owner ?? "auto-update", AUTO_UPDATE_ALLOW_MAJOR: options.allowMajor ?? "0" },
    });
    const calls = readFileSync(log, "utf8");
    const file = join(dir, "auto-update-plugin/attempts.json");
    const attempts = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
    return { stdout, stderr, exitCode, calls, attempts, updated: calls.includes("plugin update") };
  }
  const entry = pluginUpdate("auto-update", "0.1.0", "0.2.0");

  it("the script leaves everything to the plugin while it runs", () => {
    expect(runScript({ entry })).toMatchObject({ stdout: "", exitCode: 0, updated: false });
    expect(runScript({ entry, answer: { update: { to: "0.2.0" }, reason: null } })).toMatchObject({ stdout: expect.stringContaining("Updating to 0.2.0"), updated: false });
    expect(runScript({ entry, answer: { update: { to: "0.2.0" }, reason: "bb is in use" } })).toMatchObject({ stdout: expect.stringContaining("in use"), updated: false });
    for (const answer of [{}, "not json"]) {
      const result = runScript({ entry, answer });
      expect(result.updated).toBe(false);
      expect(result.exitCode).not.toBe(0);
    }
  });

  it("the script updates by itself only when bb could not start the plugin", () => {
    for (const status of ["error", "incompatible"]) expect(runScript({ entry, status }).updated).toBe(true);
    for (const status of ["starting", "degraded", "something new"]) expect(runScript({ entry, status }).updated).toBe(false);
    const status = "error";
    expect(runScript({ entry, status, running: 1 }).updated).toBe(false);
    expect(runScript({ entry, status, lastFailure: { version: "commit-0.2.0" } }).updated).toBe(false);
    const failed = runScript({ entry, status, updateFails: true, attempts: 2 });
    expect(failed.exitCode).not.toBe(0);
    expect(failed.attempts).toEqual({ version: "commit-0.2.0", attempts: 3 });
    expect(runScript({ entry, status, attempts: 3 }).updated).toBe(false);
    expect(runScript({ entry: pluginUpdate("auto-update", "0.1.0", "0.3.0"), status, attempts: 3 }).updated).toBe(true);
    const major = pluginUpdate("auto-update", "0.9.0", "1.0.0");
    expect(runScript({ entry: major, status }).updated).toBe(false);
    expect(runScript({ entry: major, status, allowMajor: "1" }).updated).toBe(true);
    expect(runScript({ entry: pluginUpdate("auto-update", "0.9.0", "next"), status }).updated).toBe(false);
  });

  it("the script does nothing without our marker", () => {
    for (const owner of ["", "other"]) expect(runScript({ listed: [{ id: "third" }], owner }).calls).toBe("");
  });

  it("the script deletes its automation after an uninstall", () => {
    expect(runScript({ listed: [{ id: "other" }] }).calls).toContain("automation delete auto_1 --project proj_personal --yes");
    expect(runScript({ listed: [{ name: "auto-update" }] }).calls).not.toContain("delete");
  });
});
