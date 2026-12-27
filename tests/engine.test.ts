import { afterEach, describe, expect, it, vi } from "vitest";

import { Engine, isMajorUpdate } from "../src/engine.js";
import type { Settings } from "../src/settings.js";
import { codex, pluginUpdate, start } from "./helpers.js";

const MINUTE = 60_000;
const BASE: Settings = {
  pluginUpdates: "off", pluginIds: "", allowMajor: false, cliUpdates: false,
  cliProviders: "codex, claude-code", selfUpdate: false, idleMinutes: 15, notify: true,
};

/** An engine on the fake world with a hand-moved clock. */
async function engineFor(settings: Partial<Settings>, world: Parameters<typeof start>[1], sdk?: Parameters<typeof start>[2]) {
  const { bb, state, harness } = await start({}, world, sdk);
  let now = 1_000_000;
  const current = { ...BASE, ...settings };
  const engine = new Engine({ bb, getSettings: async () => current, onChange: () => {}, now: () => now });
  return { bb, harness, state, settings: current, engine, advance: (ms: number) => (now += ms) };
}

afterEach(() => vi.restoreAllMocks());

describe("what is updated", () => {
  it("updates only listed plugins and never itself", async () => {
    const updates = [pluginUpdate("auto-update", "1.0.0", "1.1.0"), pluginUpdate("one", "1.0.0", "1.1.0"), pluginUpdate("two", "1.0.0", "1.1.0")];
    const listed = await engineFor({ pluginUpdates: "listed", pluginIds: "one" }, { updates });
    expect((await listed.engine.check()).pending.map((update) => update.id)).toEqual(["one"]);
    const all = await engineFor({ pluginUpdates: "all" }, { updates });
    expect((await all.engine.check()).pending.map((update) => update.id)).toEqual(["one", "two"]);
  });

  it("holds back major versions, disabled plugins and versions bb rolled back", async () => {
    const plugin = (id: string, extra: object = {}) => ({ id, name: id, version: "1.0.0", enabled: true, updateState: {}, ...extra });
    const { engine, settings } = await engineFor(
      { pluginUpdates: "all" },
      {
        plugins: [plugin("major"), plugin("disabled", { enabled: false }), plugin("broken", { updateState: { lastFailure: { version: "commit-1.1.0" } } })],
        updates: [pluginUpdate("major", "1.9.0", "2.0.0"), pluginUpdate("disabled", "1.0.0", "1.1.0"), pluginUpdate("broken", "1.0.0", "1.1.0")],
      },
    );
    const checked = await engine.check();
    expect(checked.pending).toEqual([]);
    expect(checked.held.map((update) => update.id)).toEqual(["major", "disabled", "broken"]);
    settings.allowMajor = true;
    expect((await engine.check()).pending.map((update) => update.id)).toEqual(["major"]);
  });

  it("says when it was installed in a way that cannot update itself", async () => {
    const own = (outcome: string) => ({ id: "auto-update", outcome, installed: { label: "0.1.0", version: "0.1.0", display: "path:/x" } });
    const pinned = await engineFor({ selfUpdate: true }, { updates: [own("pinned")] });
    expect((await pinned.engine.check()).problems).toEqual([expect.stringContaining("cannot update itself")]);
    const current = await engineFor({ selfUpdate: true }, { updates: [own("current"), pluginUpdate("one", "1.0.0", "1.1.0")] });
    expect(await current.engine.check()).toMatchObject({ problems: [], pending: [], held: [] });
  });

  it("reports a CLI that bb cannot update", async () => {
    const { engine } = await engineFor({ cliUpdates: true }, { cli: { codex: codex("0.180.0", "0.181.0", null) } });
    const checked = await engine.check();
    expect(checked.pending).toEqual([]);
    expect(checked.held[0]?.reason).toContain("bb cannot update");
  });

  it("compares versions by major number only when both have one", () => {
    expect(isMajorUpdate("1.9.0", "v2.0.0")).toBe(true);
    expect(isMajorUpdate("0.2.0", "0.12.0")).toBe(false);
    expect(isMajorUpdate("main@abc", "2.0.0")).toBe(false);
  });
});

describe("when updates install", () => {
  it("waits until no thread has run for the idle time", async () => {
    const { engine, state, advance } = await engineFor({ cliUpdates: true }, { cli: { codex: codex("0.180.0", "0.181.0") }, running: [{ id: "t", hostId: null }] });
    advance(60 * MINUTE);
    await engine.tick();
    expect(await engine.history()).toEqual([]);
    state.running = [];
    advance(14 * MINUTE);
    await engine.tick();
    expect(await engine.history()).toEqual([]);
    advance(MINUTE);
    await engine.tick();
    expect(await engine.history()).toMatchObject([{ outcome: "updated", from: "0.180.0", to: "0.181.0" }]);
    expect(state.notifications).toHaveLength(1);
  });

  it("a requested install skips the idle time but still waits for running threads", async () => {
    const { engine, state } = await engineFor({ cliUpdates: true }, { cli: { codex: codex("0.180.0", "0.181.0") }, running: [{ id: "t", hostId: null }] });
    await engine.check();
    engine.requestInstall(false);
    await engine.tick();
    expect(await engine.history()).toEqual([]);
    state.running = [];
    await engine.tick();
    expect(await engine.history()).toHaveLength(1);
  });

  it("holds new messages during an install and releases them afterwards, also on failure", async () => {
    let held: boolean | null = null;
    const world = await engineFor({ pluginUpdates: "all" }, { updates: [pluginUpdate("one", "1.0.0", "1.1.0")] }, {
      plugins: { applyUpdate: async () => { held = world.engine.holding; throw new Error("network down"); } },
    });
    await world.engine.check();
    world.engine.requestInstall(false);
    await world.engine.tick();
    expect(held).toBe(true);
    expect(world.engine.holding).toBe(false);
  });

  it("does not install what was turned off after the check", async () => {
    const { engine, settings, advance } = await engineFor({ pluginUpdates: "all" }, { updates: [pluginUpdate("one", "1.0.0", "1.1.0")] });
    await engine.check();
    settings.pluginUpdates = "listed";
    advance(15 * MINUTE);
    await engine.tick();
    expect(await engine.history()).toEqual([]);
    expect((await engine.snapshot()).pending).toEqual([]);
  });
});

describe("failures", () => {
  it("tries a failing version three times, then waits for a newer one", async () => {
    const { engine, state, advance } = await engineFor({ pluginUpdates: "all" }, { updates: [pluginUpdate("one", "1.0.0", "1.1.0")] }, {
      plugins: { applyUpdate: async () => { throw new Error("network down"); } },
    });
    for (let hour = 0; hour < 5; hour += 1) {
      advance(61 * MINUTE);
      await engine.tick();
    }
    expect(await engine.history()).toHaveLength(3);
    expect((await engine.snapshot()).held).toHaveLength(1);
    state.updates = [pluginUpdate("one", "1.0.0", "1.2.0")];
    expect((await engine.check()).pending).toHaveLength(1);
  });

  it("does not retry a rolled-back version", async () => {
    const { engine, advance } = await engineFor({ pluginUpdates: "all" }, { updates: [pluginUpdate("one", "1.0.0", "1.1.0")] }, {
      plugins: { applyUpdate: async () => ({ applied: false, outcome: "rolled-back", detail: "boom" }) },
    });
    for (let hour = 0; hour < 3; hour += 1) {
      advance(61 * MINUTE);
      await engine.tick();
    }
    expect(await engine.history()).toMatchObject([{ outcome: "rolled-back", detail: "boom" }]);
  });

  it("does not call an update done when the CLI version did not change", async () => {
    const { engine, advance } = await engineFor({ cliUpdates: true }, { cli: { codex: codex("0.180.0", "0.181.0") } }, {
      hosts: { installProviderCli: async () => [{ type: "completed", provider: "codex", exitCode: 0, signal: null, success: true }] },
    });
    advance(60 * MINUTE);
    await engine.tick();
    expect(await engine.history()).toMatchObject([{ outcome: "failed", detail: expect.stringContaining("still installed") }]);
  });

  it("records an update that a restart interrupted", async () => {
    const { engine, bb } = await engineFor({}, {});
    const inFlight = { key: "plugin:one", kind: "plugin", id: "one", hostId: null, name: "one", from: "1.0.0", to: "1.1.0", version: "c" };
    await bb.storage.kv.set("state", { inFlight });
    await engine.recover();
    expect(await engine.history()).toMatchObject([{ outcome: "interrupted" }]);
    expect((await engine.snapshot()).installing).toBeNull();
  });
});

