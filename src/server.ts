import { cliCommand, defineCli, PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";

import { rpcContract, type Status } from "./contract.js";
import { Engine, releaseKey, type HistoryEntry } from "./engine.js";
import { SelfUpdate } from "./self-update.js";
import { parseIds, SETTINGS, type Settings } from "./settings.js";

const TICK_MS = 30_000;
const JSON_OPTION = { type: "boolean", description: "Print machine-readable JSON" } as const;
const TARGETS = ["plugins", "clis", "self"] as const;

function when(at: number | null): string {
  return at === null ? "never" : new Date(at).toISOString().replace(/\.\d+Z$/u, "Z");
}

function historyLine(entry: HistoryEntry): string {
  return `${when(entry.at)}  ${entry.outcome}  ${entry.name} ${entry.from} -> ${entry.to}${entry.detail === null ? "" : `: ${entry.detail}`}`;
}

function statusText(status: Status): string {
  const lines = [
    `Plugins:      ${status.plugins}`,
    `CLIs:         ${status.clis ? "on" : "off"}`,
    `This plugin:  ${!status.self.on ? "off" : status.self.automationId === null ? "on, but its automation is missing" : `on (automation ${status.self.automationId}${status.self.enabled ? "" : ", paused"})`}`,
    `Last check:   ${when(status.lastCheckAt)}`,
    `Threads:      ${status.runningThreads > 0 ? `${status.runningThreads} running` : `idle for ${Math.floor(status.idleForMs / 60_000)} min`}; updates install after ${status.idleMinutes} idle min`,
  ];
  if (status.self.problem !== null) lines.push(`Problem:      ${status.self.problem}`);
  for (const problem of status.problems) lines.push(`Problem:      ${problem}`);
  if (status.installing !== null) lines.push(`Installing:   ${status.installing.name} ${status.installing.from} -> ${status.installing.to}`);
  for (const update of status.pending) lines.push(`Waiting:      ${update.name} ${update.from} -> ${update.to}`);
  for (const update of status.held) lines.push(`Not updating: ${update.name} ${update.from} -> ${update.to} (${update.reason})`);
  return lines.join("\n");
}

export default async function plugin(bb: BbPluginApi): Promise<void> {
  const settings = bb.settings.define(SETTINGS);
  const getSettings = (): Promise<Settings> => settings.get();
  const selfUpdate = new SelfUpdate(bb);
  let wake = (): void => {};
  let selfSynced = false;
  const engine = new Engine({ bb, getSettings, onChange: () => bb.realtime.publish("changed", null) });

  async function status(): Promise<Status> {
    const [current, snapshot] = await Promise.all([getSettings(), engine.snapshot()]);
    const self = await selfUpdate.status(current.selfUpdate);
    return {
      plugins: current.pluginUpdates === "listed" ? `listed (${parseIds(current.pluginIds).join(", ") || "none listed"})` : current.pluginUpdates,
      clis: current.cliUpdates,
      self: { on: current.selfUpdate, ...self },
      idleMinutes: current.idleMinutes,
      ...snapshot,
    };
  }

  settings.onChange((next, previous) => {
    if (next.selfUpdate !== previous.selfUpdate || next.allowMajor !== previous.allowMajor) selfSynced = false;
    engine.settingsChanged();
    bb.realtime.publish("changed", null);
    wake();
  });

  bb.events.on("thread.active", () => engine.noteActivity());
  bb.events.on("thread.idle", () => engine.noteActivity());
  bb.events.on("thread.failed", () => engine.noteActivity());
  bb.experimental_hooks.on("message.dispatch", () => {
    if (engine.holding) {
      engine.noteHeld();
      return { action: "wait", reason: "Installing updates", recheckAt: Date.now() + TICK_MS };
    }
    engine.noteDispatch();
    return { action: "proceed" };
  });

  bb.background.service("updater", {
    async start(signal) {
      // bb allows a service five seconds to stop, so an abort does not wait for a running call.
      const orAbort = (work: Promise<void>) =>
        new Promise<void>((resolve) => {
          if (signal.aborted) return resolve();
          const done = () => {
            signal.removeEventListener("abort", done);
            resolve();
          };
          signal.addEventListener("abort", done);
          void work.then(done);
        });
      const run = async (work: () => Promise<void>) => {
        try {
          await work();
        } catch (error) {
          if (!signal.aborted) bb.log.warn(`Update run failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      };
      const step = async () => {
        // Automations can be missing for a while, so a failed sync is retried.
        if (!selfSynced) {
          selfSynced = true;
          const synced = await selfUpdate.sync(getSettings);
          if (!synced) selfSynced = false;
          bb.realtime.publish("changed", null);
        }
        if (!signal.aborted) await engine.tick();
      };
      await orAbort(run(() => engine.recover(signal)));
      while (!signal.aborted) {
        let timer: NodeJS.Timeout | undefined;
        const woken = new Promise<void>((resolve) => {
          wake = resolve;
          timer = setTimeout(resolve, TICK_MS);
        });
        await orAbort(run(step));
        await orAbort(woken);
        clearTimeout(timer);
      }
    },
  });

  bb.rpc.register(rpcContract, {
    async status() {
      return { status: await status(), history: (await engine.history()).slice(0, 20) };
    },
    async check() {
      await engine.check();
      return { ok: true as const };
    },
    async install({ versions }) {
      // Only what the user saw; a version found since then waits for the idle time.
      const seen = new Set(versions);
      engine.requestInstall((await engine.snapshot()).pending.filter((update) => seen.has(releaseKey(update))), false);
      wake();
      return { ok: true as const };
    },
  });

  bb.cli.register(
    defineCli({
      name: "auto-update",
      summary: "Automatic updates for plugins, Codex and Claude Code",
      commands: {
        status: cliCommand({
          summary: "Show what updates automatically, what is waiting and what is held back",
          options: { json: JSON_OPTION },
          async run({ options }) {
            const current = await status();
            return { exitCode: 0, stdout: options.json ? JSON.stringify(current, null, 2) : statusText(current) };
          },
        }),
        run: cliCommand({
          summary: "Check now and install without the idle wait, once no thread is running",
          options: {
            force: { type: "boolean", description: "Install even while threads run, and retry versions that failed before" },
            json: JSON_OPTION,
          },
          async run({ options }) {
            const current = await getSettings();
            if (current.pluginUpdates === "off" && !current.cliUpdates) {
              throw new PluginCliError("automatic updates are off", { code: "updates_off", hint: "Run `bb auto-update on clis` or `bb auto-update on plugins`." });
            }
            const snapshot = await engine.check({ retryFailed: options.force === true });
            engine.requestInstall(snapshot.pending, options.force === true);
            wake();
            const next = options.force === true ? "Installing now." : "Installing as soon as no thread is running.";
            const text = snapshot.pending.length === 0 ? "Nothing to install." : next;
            const current2 = await status();
            return { exitCode: 0, stdout: options.json ? JSON.stringify(current2, null, 2) : `${text}\n${statusText(current2)}` };
          },
        }),
        "self-update": cliCommand({
          summary: "Used by the self-update script: update this plugin if it is on and bb is idle, or say why not",
          options: { json: JSON_OPTION },
          async run({ options }) {
            const { update, reason } = await engine.startSelfUpdate();
            const text = update === null ? (reason ?? "Up to date.") : reason === null ? `Updating to ${update.to}.` : `Not updating to ${update.to}: ${reason}`;
            return { exitCode: 0, stdout: options.json ? JSON.stringify({ update, reason }) : text };
          },
        }),
        history: cliCommand({
          summary: "List installed and failed updates, newest first",
          options: { json: JSON_OPTION },
          async run({ options }) {
            const history = await engine.history();
            return { exitCode: 0, stdout: options.json ? JSON.stringify(history, null, 2) : history.map(historyLine).join("\n") || "No updates yet." };
          },
        }),
        on: cliCommand({
          summary: "Turn on automatic updates for plugins, clis or self",
          positionals: [{ name: "target", description: TARGETS.join(", "), required: true }],
          options: {
            ids: { type: "string", description: "Plugin IDs to update, comma-separated (plugins only)" },
            all: { type: "boolean", description: "Update every plugin (plugins only)" },
          },
          async run({ positionals, options }) {
            const target = parseTarget(positionals.target);
            if (target === "clis") await settings.experimental_set({ cliUpdates: true });
            else if (target === "self") await settings.experimental_set({ selfUpdate: true });
            else if (options.all) await settings.experimental_set({ pluginUpdates: "all" });
            else {
              const pluginIds = options.ids ?? (await getSettings()).pluginIds;
              if (parseIds(pluginIds).length === 0) {
                throw new PluginCliError("no plugins are listed", { code: "no_plugins", hint: "Pass --ids <id,id> or --all." });
              }
              await settings.experimental_set({ pluginUpdates: "listed", pluginIds });
            }
            return { exitCode: 0, stdout: `Automatic updates for ${target} are on.` };
          },
        }),
        off: cliCommand({
          summary: "Turn off automatic updates for plugins, clis or self",
          positionals: [{ name: "target", description: TARGETS.join(", "), required: true }],
          async run({ positionals }) {
            const target = parseTarget(positionals.target);
            if (target === "clis") await settings.experimental_set({ cliUpdates: false });
            else if (target === "self") await settings.experimental_set({ selfUpdate: false });
            else await settings.experimental_set({ pluginUpdates: "off" });
            return { exitCode: 0, stdout: `Automatic updates for ${target} are off.` };
          },
        }),
      },
    }),
  );
}

function parseTarget(value: string): (typeof TARGETS)[number] {
  const target = TARGETS.find((candidate) => candidate === value);
  if (target === undefined) {
    throw new PluginCliError(`unknown target "${value}"`, { code: "invalid_value", hint: `Use one of: ${TARGETS.join(", ")}.` });
  }
  return target;
}
