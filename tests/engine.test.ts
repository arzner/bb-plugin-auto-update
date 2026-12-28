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
  const engine = new Engine({ bb, getSettings: async () => ({ ...current }), onChange: () => {}, now: () => now, pollMs: 1 });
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
    engine.requestInstall((await engine.snapshot()).pending, false);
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
    world.engine.requestInstall((await world.engine.snapshot()).pending, false);
    await world.engine.tick();
    expect(held).toBe(true);
    expect(world.engine.holding).toBe(false);
  });

  it("does not install what was turned off after the check", async () => {
    const { engine, settings, advance } = await engineFor({ pluginUpdates: "all" }, { updates: [pluginUpdate("one", "1.0.0", "1.1.0")] });
    await engine.check();
    settings.pluginUpdates = "listed";
    engine.settingsChanged();
    advance(15 * MINUTE);
    await engine.tick();
    expect(await engine.history()).toEqual([]);
    expect((await engine.snapshot()).pending).toEqual([]);
  });
});

describe("an install never surprises", () => {
  const two = [pluginUpdate("one", "1.0.0", "1.1.0"), pluginUpdate("two", "1.0.0", "2.0.0")];

  it("waits when a message passed the hook just before", async () => {
    const { engine, advance } = await engineFor({ pluginUpdates: "all", idleMinutes: 0 }, { updates: [two[0]!] });
    await engine.check();
    engine.noteDispatch();
    await engine.tick();
    expect(await engine.history()).toEqual([]);
    expect(engine.holding).toBe(false);
    advance(61_000);
    await engine.tick();
    expect(await engine.history()).toHaveLength(1);
  });

  it("a forced run covers only what it listed and ends when settings change", async () => {
    const { engine, state, settings } = await engineFor({ pluginUpdates: "all" }, { updates: [two[0]!], running: [{ id: "t", hostId: null }] });
    engine.requestInstall((await engine.check()).pending, true);
    state.updates = [pluginUpdate("one", "1.0.0", "1.2.0")];
    await engine.check();
    await engine.tick();
    expect(await engine.history()).toEqual([]);
    engine.requestInstall((await engine.snapshot()).pending, true);
    settings.cliUpdates = true;
    engine.settingsChanged();
    await engine.tick();
    expect(await engine.history()).toEqual([]);
  });

  it("a forced run is one attempt", async () => {
    const { engine } = await engineFor({ pluginUpdates: "all" }, { updates: [two[0]!], running: [{ id: "t", hostId: null }] }, {
      plugins: { applyUpdate: async () => { throw new Error("network down"); } },
    });
    engine.requestInstall((await engine.check()).pending, true);
    await engine.tick();
    await engine.check();
    await engine.tick();
    expect(await engine.history()).toHaveLength(1);
  });

  it("looks at the idle time again after waiting for a check", async () => {
    let checks = 0;
    const world = await engineFor({ pluginUpdates: "all" }, {}, {
      plugins: { checkUpdates: async () => { if (++checks === 2) world.engine.noteActivity(); return [two[0]!]; } },
    });
    await world.engine.check();
    world.advance(15 * MINUTE);
    await Promise.all([world.engine.tick(), world.engine.check()]);
    expect(await world.engine.history()).toEqual([]);
  });

  it("one machine that is gone does not block the other updates", async () => {
    let gone = false;
    const { engine } = await engineFor({ cliUpdates: true, pluginUpdates: "all", idleMinutes: 0 }, { updates: [two[0]!] }, {
      hosts: { providerCliStatus: async () => { if (gone) throw new Error("no such machine"); return { codex: codex("0.180.0", "0.181.0") }; } },
      plugins: { checkUpdates: async () => [two[0]!] },
    });
    await engine.check();
    gone = true;
    await engine.tick();
    expect((await engine.history()).map((entry) => entry.name)).toEqual(["one"]);
    expect((await engine.snapshot()).held[0]?.reason).toContain("no such machine");
  });

  it("keeps holding while bb does not answer, also when the start was not confirmed", async () => {
    const answers: (() => object)[] = [
      () => { throw new Error("connection lost"); },
      () => ({ id: "j", pluginId: "one", state: "running" }),
      () => { throw Object.assign(new Error("restarting"), { status: 503 }); },
      () => ({ id: "j", state: "completed", result: { outcome: "updated", to: { version: "commit-1.1.0", label: "1.1.0" } } }),
    ];
    const holding: boolean[] = [];
    const next = async () => { holding.push(world.engine.holding); return answers.shift()!(); };
    const world = await engineFor({ pluginUpdates: "all", idleMinutes: 0 }, { updates: [two[0]!] }, {
      plugins: {
        experimental_startUpdate: async () => { throw new Error("connection lost"); },
        experimental_updateJobs: { list: async () => [await next()], get: next },
      },
    });
    await world.engine.check();
    await world.engine.tick();
    expect(holding).toEqual([true, true, true, true]);
    expect(await world.engine.history()).toMatchObject([{ outcome: "updated" }]);
  });

  it("does not blame its version for an update to another one, nor forget its failures", async () => {
    const { engine, bb } = await engineFor({ pluginUpdates: "all", idleMinutes: 0 }, { updates: [two[0]!] }, {
      plugins: { applyUpdate: async () => ({ outcome: "rolled-back", to: { version: "commit-2.0.0", label: "2.0.0" } }) },
    });
    const failures = { "plugin:one": { version: "commit-1.1.0", attempts: 2, final: false } };
    await bb.storage.kv.set("state", { failures });
    await engine.check();
    await engine.tick();
    expect(await engine.history()).toEqual([]);
    expect(await bb.storage.kv.get("state")).toMatchObject({ failures });
    expect((await engine.check()).pending).toHaveLength(1);
  });

  it("a thread event counts more than an older answer without threads", async () => {
    let armed = false;
    const world = await engineFor({ pluginUpdates: "all", selfUpdate: true, idleMinutes: 0 }, { updates: [two[0]!, own] }, {
      // The event arrives while the empty answer is on its way.
      threads: { listRunning: async () => { if (armed && world.engine.holding) world.engine.noteActivity(); return []; } },
    });
    world.engine.requestInstall((await world.engine.check()).pending, false);
    armed = true;
    await world.engine.tick();
    expect((await world.engine.startSelfUpdate()).reason).toContain("in use");
    expect(await world.engine.history()).toEqual([]);
    expect(await world.engine.snapshot()).toMatchObject({ installing: null, pending: [{ id: "one" }] });
  });

  it("an error in the last look at the threads leaves no install behind", async () => {
    let armed = false;
    const { engine } = await engineFor({ pluginUpdates: "all", idleMinutes: 0 }, { updates: [two[0]!] }, {
      threads: { listRunning: async () => { if (armed && engine.holding) throw new Error("bb is gone"); return []; } },
    });
    await engine.check();
    armed = true;
    await expect(engine.tick()).rejects.toThrow("bb is gone");
    expect(await engine.snapshot()).toMatchObject({ installing: null, pending: [{ id: "one" }] });
  });

  it("asks bb to look at waiting messages only when it held some", async () => {
    const { engine, bb } = await engineFor({ pluginUpdates: "all", idleMinutes: 0 }, { updates: [two[0]!] });
    const recheck = vi.spyOn(bb.experimental_hooks, "recheck");
    await engine.check();
    engine.noteDispatch();
    await engine.tick();
    expect(recheck).not.toHaveBeenCalled();
  });

  const own = pluginUpdate("auto-update", "0.1.0", "0.2.0");

  it("updates itself only when allowed and idle, to the version it checked", async () => {
    const started = vi.fn(async (_input: object) => ({ applied: true, outcome: "updated" }));
    const { engine, settings, state, advance } = await engineFor({ selfUpdate: true }, { updates: [own] }, { plugins: { applyUpdate: started } });
    const reason = async () => (await engine.startSelfUpdate()).reason;
    expect(await reason()).toContain("in use");
    advance(15 * MINUTE);
    for (const to of ["1.0.0", "next"]) {
      state.updates = [pluginUpdate("auto-update", "0.1.0", to)];
      expect(await reason()).toContain("major");
    }
    state.updates = [own];
    state.running = [{ id: "t", hostId: null }];
    expect(await reason()).toContain("in use");
    state.running = [];
    settings.selfUpdate = false;
    advance(15 * MINUTE);
    expect(await reason()).toContain("off");
    settings.selfUpdate = true;
    expect(engine.holding).toBe(false);
    expect(started).not.toHaveBeenCalled();
    expect(await engine.startSelfUpdate()).toMatchObject({ reason: null, update: { to: "0.2.0" } });
    expect(started).toHaveBeenCalledWith({ pluginId: "auto-update", expectedVersion: "commit-0.2.0" });
    await vi.waitFor(async () => expect(await engine.history()).toMatchObject([{ kind: "self", outcome: "updated" }]));
    expect(state.notifications).toHaveLength(1);
    state.updates = [];
    expect(await engine.startSelfUpdate()).toEqual({ update: null, reason: null });
  });

  it("does not update itself when the setting is turned off meanwhile, nor hold messages after an error", async () => {
    let onList = () => {};
    const world = await engineFor({ selfUpdate: true, idleMinutes: 0 }, { updates: [own] }, { threads: { listRunning: async () => { onList(); return []; } } });
    onList = () => { if (world.engine.holding) { world.settings.selfUpdate = false; world.engine.settingsChanged(); } };
    expect((await world.engine.startSelfUpdate()).reason).toContain("settings changed");
    world.settings.selfUpdate = true;
    onList = () => { if (world.engine.holding) throw new Error("bb is gone"); };
    await expect(world.engine.startSelfUpdate()).rejects.toThrow("bb is gone");
    await vi.waitFor(() => expect(world.engine.holding).toBe(false));
    onList = () => {};
    expect(await world.engine.history()).toEqual([]);
  });

  it("the reloaded plugin holds messages and records a self-update that was rolled back", async () => {
    const holding: boolean[] = [];
    const job = { id: "j", pluginId: "auto-update" };
    const { bb, engine, state } = await engineFor({ selfUpdate: true }, {}, {
      plugins: {
        experimental_updateJobs: {
          list: async () => [],
          get: async () => {
            holding.push(engine.holding);
            return holding.length < 3 ? { ...job, state: "running" } : { ...job, state: "completed", result: { outcome: "rolled-back", detail: "boom", to: { version: "c", label: "0.2.0" } } };
          },
        },
      },
    });
    const inFlight = { key: "plugin:auto-update", kind: "plugin", id: "auto-update", hostId: null, name: "Auto Update", from: "0.1.0", to: "0.2.0", version: "c", jobId: "j" };
    await bb.storage.kv.set("state", { inFlight });
    await engine.recover(new AbortController().signal);
    expect(holding).toEqual([true, true, true]);
    expect(engine.holding).toBe(false);
    expect(await engine.history()).toMatchObject([{ kind: "self", outcome: "rolled-back" }]);
    expect(state.notifications).toHaveLength(1);
  });

  it("does not install when a thread starts during the last look at the CLI", async () => {
    let looks = 0;
    const world = await engineFor({ cliUpdates: true, idleMinutes: 0 }, {}, {
      hosts: {
        providerCliStatus: async () => {
          if (++looks === 2) world.state.running = [{ id: "t", hostId: null }];
          return { codex: codex("0.180.0", "0.181.0") };
        },
      },
    });
    await world.engine.check();
    await world.engine.tick();
    expect(looks).toBe(2);
    expect(await world.engine.history()).toEqual([]);
    expect(await world.engine.snapshot()).toMatchObject({ installing: null, pending: [{ id: "codex" }] });
  });

  it("looks at the installed version when bb lost the machine during a CLI update", async () => {
    const lost = async (after: string) => {
      let current = "0.180.0";
      let away = false;
      let looks = 0;
      let lostIt = false;
      const { engine, advance } = await engineFor({ cliUpdates: true, idleMinutes: 0 }, {}, {
        hosts: {
          providerCliStatus: async () => {
            if (away) { away = false; throw Object.assign(new Error("Host is not connected"), { status: 502 }); }
            if (lostIt && ++looks === 3) current = after;
            if (lostIt) { expect(engine.holding).toBe(true); advance(MINUTE / 2); }
            return { codex: codex(current, "0.181.0") };
          },
          installProviderCli: async () => { away = true; lostIt = true; throw new Error("connection lost"); },
        },
      });
      await engine.check();
      await engine.tick();
      return (await engine.history())[0];
    };
    expect(await lost("0.181.0")).toMatchObject({ outcome: "updated" });
    expect(await lost("0.180.0")).toMatchObject({ outcome: "failed", detail: "connection lost" });
  });

  it("applies a setting that changes during a check or between two installs", async () => {
    const world = await engineFor({ pluginUpdates: "all", allowMajor: true, idleMinutes: 0 }, { updates: two }, {
      plugins: { applyUpdate: async () => { world.settings.allowMajor = false; world.engine.settingsChanged(); return { applied: true, outcome: "updated" }; } },
    });
    await world.engine.check();
    await world.engine.tick();
    expect((await world.engine.history()).map((entry) => entry.name)).toEqual(["one"]);
    expect((await world.engine.check()).held.map((update) => update.id)).toEqual(["two"]);
  });

  it("does not use a list from before a restart, nor a plugin that was disabled since the check", async () => {
    const { engine, bb, state } = await engineFor({ pluginUpdates: "all", idleMinutes: 0 }, { updates: [two[0]!] });
    await engine.check();
    const restarted = new Engine({ bb, getSettings: async () => ({ ...BASE, pluginUpdates: "all", idleMinutes: 0 }), onChange: () => {}, now: () => 1_000_000 });
    await restarted.tick();
    expect(await restarted.history()).toEqual([]);
    state.plugins[1]!.enabled = false;
    await engine.tick();
    expect(await engine.history()).toEqual([]);
    expect((await engine.snapshot()).held[0]?.reason).toContain("disabled");
  });

  it("does not start an install after the plugin was stopped", async () => {
    const stop = new AbortController();
    const applied: string[] = [];
    let armed = false;
    const { engine } = await engineFor({ pluginUpdates: "all", idleMinutes: 0 }, { updates: [two[0]!] }, {
      threads: { listRunning: async () => { if (armed && engine.holding) stop.abort(); return []; } },
      plugins: { applyUpdate: async ({ pluginId }: { pluginId: string }) => { applied.push(pluginId); return { applied: true, outcome: "updated" }; } },
    });
    await engine.recover(stop.signal);
    await engine.check();
    armed = true;
    await engine.tick();
    expect(stop.signal.aborted).toBe(true);
    expect(applied).toEqual([]);
  });

  it("does not record an update that somebody else installed first", async () => {
    const { engine, state } = await engineFor({ pluginUpdates: "all", idleMinutes: 0 }, { updates: [two[0]!] }, {
      plugins: { applyUpdate: async () => ({ applied: false, outcome: "current" }) },
    });
    await engine.check();
    await engine.tick();
    expect(await engine.history()).toEqual([]);
    expect(state.notifications).toEqual([]);
  });

  it("checks again when the CLI has a newer release than the one it found", async () => {
    const { engine, state } = await engineFor({ cliUpdates: true, idleMinutes: 0 }, { cli: { codex: codex("0.180.0", "0.181.0") } });
    await engine.check();
    state.cli = { codex: codex("0.180.0", "0.182.0") };
    await engine.tick();
    expect(await engine.history()).toEqual([]);
    await engine.tick();
    expect(await engine.history()).toHaveLength(1);
  });
});

describe("failures", () => {
  it("run --force keeps the memory of failures", async () => {
    const { engine } = await engineFor({ pluginUpdates: "all" }, { updates: [pluginUpdate("one", "1.0.0", "1.1.0")] }, {
      plugins: { applyUpdate: async () => ({ applied: false, outcome: "rolled-back", detail: "x".repeat(5000) }) },
    });
    engine.requestInstall((await engine.check()).pending, false);
    await engine.tick();
    expect((await engine.history())[0]?.detail).toHaveLength(500);
    expect((await engine.snapshot()).held).toHaveLength(1);
    expect((await engine.check({ retryFailed: true })).pending).toHaveLength(1);
    expect((await engine.check()).pending).toEqual([]);
  });

  it("finds out after a restart how the install ended", async () => {
    const inFlight = { key: "plugin:one", kind: "plugin", id: "one", hostId: null, name: "one", from: "0.9.0", to: "1.0.0", version: "c", jobId: "j" };
    const recovered = async (job: object | null, failures = {}) => {
      const answers = [{ state: "running" }, job];
      const get = async () => {
        const next = answers.length > 1 ? answers.shift() : answers[0];
        if (next === null) throw Object.assign(new Error("unknown job"), { status: 404 });
        return next;
      };
      const { engine, bb } = await engineFor({}, {}, {
        plugins: { experimental_updateJobs: { get, list: async () => [] }, checkUpdates: async () => [{ id: "one", outcome: "current", installed: { version: "c" } }] },
      });
      await bb.storage.kv.set("state", { inFlight, failures });
      await engine.recover(new AbortController().signal);
      return { entry: (await engine.history())[0], state: await bb.storage.kv.get<{ failures: object; inFlight: unknown }>("state") };
    };
    expect((await recovered({ state: "completed", result: { outcome: "updated", to: { version: "c", label: "1.0.0" } } })).entry).toMatchObject({ outcome: "updated" });
    expect((await recovered(null)).entry).toMatchObject({ outcome: "updated" });
    const twice = { "plugin:one": { version: "c", attempts: 2, final: false } };
    const failed = await recovered({ state: "failed", error: "no network" }, twice);
    expect(failed.entry).toMatchObject({ outcome: "failed" });
    expect(failed.state).toMatchObject({ inFlight: null, failures: { "plugin:one": { attempts: 3, final: true } } });
  });

  it("finds a rollback after bb restarted, and keeps the first deadline for messages", async () => {
    const lastFailure = { version: "c", detail: "boom", at: 500 };
    const plugins = [{ id: "one", name: "one", version: "0.9.0", enabled: true, updateState: { lastFailure } }];
    const holding: boolean[] = [];
    const { engine, bb } = await engineFor({}, { plugins }, {
      plugins: { experimental_updateJobs: { list: async () => [], get: async () => { holding.push(engine.holding); throw Object.assign(new Error("unknown job"), { status: 404 }); } } },
    });
    const inFlight = { key: "plugin:one", kind: "plugin", id: "one", hostId: null, name: "one", from: "0.9.0", to: "1.0.0", version: "c", jobId: "j", startedAt: 400, holdUntil: 1 };
    await bb.storage.kv.set("state", { inFlight });
    await engine.recover(new AbortController().signal);
    expect(await engine.history()).toMatchObject([{ outcome: "rolled-back", detail: "boom" }]);
    expect(holding).toEqual([false]);
    await bb.storage.kv.set("state", { inFlight: { ...inFlight, startedAt: 600 } });
    await engine.recover(new AbortController().signal);
    expect((await engine.history())[0]).toMatchObject({ outcome: "interrupted" });
  });

  it("says why it does not update itself", async () => {
    const { engine, bb } = await engineFor({ selfUpdate: true }, { updates: [pluginUpdate("auto-update", "0.1.0", "0.2.0")] });
    expect(await engine.check()).toMatchObject({ pending: [], held: [] });
    await bb.storage.kv.set("state", { failures: { "plugin:auto-update": { version: "commit-0.2.0", attempts: 3, final: true } } });
    expect(await engine.check()).toMatchObject({ pending: [], held: [{ id: "auto-update", reason: expect.stringContaining("failed to install") }] });
  });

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
    await engine.recover(new AbortController().signal);
    expect(await engine.history()).toMatchObject([{ outcome: "interrupted" }]);
    expect((await engine.snapshot()).installing).toBeNull();
  });
});

