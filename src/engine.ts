import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

import { cliSelected, pluginSelected, type Settings } from "./settings.js";

export const CHECK_INTERVAL_MS = 60 * 60_000;
export const FIRST_CHECK_MS = 30_000;
/** Attempts per version when an update fails without a rollback, for example on a network error. */
export const MAX_ATTEMPTS = 3;
/** bb stops a CLI install after 15 minutes; messages are never held longer than this per update. */
const INSTALL_TIMEOUT_MS = 16 * 60_000;
const HISTORY_LIMIT = 100;
const STATE_KEY = "state";
const HISTORY_KEY = "history";

export const updateSchema = z.object({
  /** `plugin:<id>` or `cli:<hostId>:<providerId>`. */
  key: z.string(),
  kind: z.enum(["plugin", "cli"]),
  id: z.string(),
  hostId: z.string().nullable(),
  name: z.string(),
  from: z.string(),
  to: z.string(),
  /** Identity of the release; a commit for git plugins, where `to` is the readable version. */
  version: z.string(),
});
export type Update = z.infer<typeof updateSchema>;

export const heldSchema = updateSchema.extend({ reason: z.string() });
export type Held = z.infer<typeof heldSchema>;

export const historySchema = z.object({
  at: z.number(),
  kind: z.enum(["plugin", "cli", "self"]),
  name: z.string(),
  from: z.string(),
  to: z.string(),
  outcome: z.enum(["updated", "failed", "rolled-back", "interrupted"]),
  detail: z.string().nullable(),
});
export type HistoryEntry = z.infer<typeof historySchema>;

interface Failure {
  version: string;
  attempts: number;
  final: boolean;
}

interface State {
  lastCheckAt: number | null;
  problems: string[];
  pending: Update[];
  held: Held[];
  failures: Record<string, Failure>;
  inFlight: Update | null;
  ownVersion: string | null;
}

const EMPTY: State = {
  lastCheckAt: null,
  problems: [],
  pending: [],
  held: [],
  failures: {},
  inFlight: null,
  ownVersion: null,
};

export interface Snapshot {
  lastCheckAt: number | null;
  problems: string[];
  pending: Update[];
  held: Held[];
  installing: Update | null;
  runningThreads: number;
  idleForMs: number;
}

export interface EngineOptions {
  bb: BbPluginApi;
  getSettings: () => Promise<Settings>;
  onChange: () => void;
  now?: () => number;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function majorOf(version: string): number | null {
  const match = /^v?(\d+)\.\d+\.\d+/u.exec(version);
  return match === null ? null : Number(match[1]);
}

export function isMajorUpdate(from: string, to: string): boolean {
  const [before, after] = [majorOf(from), majorOf(to)];
  return before !== null && after !== null && after > before;
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no result after ${Math.round(ms / 60_000)} minutes`)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

export class Engine {
  private readonly bb: BbPluginApi;
  private readonly now: () => number;
  /** Like bb's own updater, a fresh start counts as activity. */
  private lastBusyAt: number;
  private nextCheckAt: number;
  private holdUntil = 0;
  private skipIdleWait = false;
  private ignoreThreads = false;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: EngineOptions) {
    this.bb = options.bb;
    this.now = options.now ?? Date.now;
    this.lastBusyAt = this.now();
    this.nextCheckAt = this.now() + FIRST_CHECK_MS;
  }

  noteActivity(): void {
    this.lastBusyAt = this.now();
  }

  /** True while an update installs; new turns wait so they never start on a half-replaced CLI. */
  get holding(): boolean {
    return this.now() < this.holdUntil;
  }

  requestCheck(): void {
    this.nextCheckAt = this.now();
  }

  /** Install without the idle wait; with `force`, also while threads run. */
  requestInstall(force: boolean): void {
    this.skipIdleWait = true;
    this.ignoreThreads = force;
  }

  async history(): Promise<HistoryEntry[]> {
    return (await this.bb.storage.kv.get<HistoryEntry[]>(HISTORY_KEY)) ?? [];
  }

  async snapshot(): Promise<Snapshot> {
    const state = await this.read();
    const runningThreads = await this.countRunning();
    return {
      lastCheckAt: state.lastCheckAt,
      problems: state.problems,
      pending: state.pending,
      held: state.held,
      installing: state.inFlight,
      runningThreads,
      idleForMs: runningThreads > 0 ? 0 : Math.max(0, this.now() - this.lastBusyAt),
    };
  }

  /** An update that was running when this plugin or bb stopped has an unknown outcome. */
  async recover(): Promise<void> {
    const state = await this.read();
    if (state.inFlight === null) return;
    await this.record([
      this.entry(state.inFlight, "interrupted", "bb or this plugin restarted during the update; the next check looks again"),
    ]);
    await this.write({ ...state, inFlight: null });
  }

  async tick(signal?: AbortSignal): Promise<void> {
    const running = await this.countRunning();
    const settings = await this.options.getSettings();
    if (settings.pluginUpdates === "off" && !settings.cliUpdates && !settings.selfUpdate) return;
    if (this.now() >= this.nextCheckAt) await this.check();
    const { pending } = await this.read();
    if (pending.length === 0) {
      this.skipIdleWait = false;
      this.ignoreThreads = false;
      return;
    }
    const idle = this.now() - this.lastBusyAt >= settings.idleMinutes * 60_000;
    if (this.ignoreThreads || (running === 0 && (idle || this.skipIdleWait))) await this.install(signal);
  }

  check(options: { retryFailed?: boolean } = {}): Promise<Snapshot> {
    return this.serialize(async () => {
      this.nextCheckAt = this.now() + CHECK_INTERVAL_MS;
      const settings = await this.options.getSettings();
      const state = await this.read();
      const failures = options.retryFailed === true ? {} : state.failures;
      const found: Held[] = [];
      const problems: string[] = [];
      let ownVersion = state.ownVersion;

      const installed = (await this.bb.sdk.plugins.list()).plugins;
      const own = installed.find((plugin) => plugin.id === this.bb.pluginId);
      if (own !== undefined) {
        if (ownVersion !== null && ownVersion !== own.version) {
          await this.record([
            { at: this.now(), kind: "self", name: own.name ?? own.id, from: ownVersion, to: own.version, outcome: "updated", detail: null },
          ]);
        }
        ownVersion = own.version;
      }

      if (settings.pluginUpdates !== "off" || settings.selfUpdate) {
        try {
          for (const entry of await this.bb.sdk.plugins.checkUpdates()) {
            if (settings.selfUpdate && entry.id === this.bb.pluginId && entry.outcome === "pinned") {
              problems.push("This plugin cannot update itself: it was installed from a local folder or pinned to one version");
            }
            const plugin = installed.find((candidate) => candidate.id === entry.id);
            if (entry.id === this.bb.pluginId || plugin === undefined || !pluginSelected(settings, entry.id)) continue;
            if (entry.outcome === "unavailable") {
              problems.push(`${plugin.name ?? entry.id}: ${entry.detail ?? "could not check for updates"}`);
            }
            if (entry.outcome !== "update-available" || entry.candidate === undefined) continue;
            const update: Update = {
              key: `plugin:${entry.id}`,
              kind: "plugin",
              id: entry.id,
              hostId: null,
              name: plugin.name ?? entry.id,
              from: entry.installed.label,
              to: entry.candidate.label,
              version: entry.candidate.version,
            };
            let reason = "";
            if (!plugin.enabled) reason = "the plugin is disabled";
            else if (!settings.allowMajor && isMajorUpdate(update.from, update.to)) reason = "new major version; install it yourself";
            else if (options.retryFailed !== true && plugin.updateState?.lastFailure?.version === update.version) {
              reason = "this version failed to start and was rolled back";
            }
            found.push({ ...update, reason });
          }
        } catch (error) {
          problems.push(`Plugins: ${message(error)}`);
        }
      }

      if (settings.cliUpdates) {
        try {
          const hosts = (await this.bb.sdk.hosts.list()).filter((host) => host.status === "connected");
          const results = await Promise.allSettled(
            hosts.map((host) => this.bb.sdk.hosts.providerCliStatus({ hostId: host.id, refresh: true })),
          );
          results.forEach((result, index) => {
            const host = hosts[index]!;
            if (result.status === "rejected") {
              problems.push(`${host.name}: ${message(result.reason)}`);
              return;
            }
            for (const [providerId, cli] of Object.entries(result.value)) {
              if (!cliSelected(settings, providerId) || !cli.installed || !cli.needsUpdate || cli.latestVersion === null) continue;
              found.push({
                key: `cli:${host.id}:${providerId}`,
                kind: "cli",
                id: providerId,
                hostId: host.id,
                name: hosts.length > 1 ? `${cli.displayName} on ${host.name}` : cli.displayName,
                from: cli.currentVersion ?? "unknown",
                to: cli.latestVersion,
                version: cli.latestVersion,
                reason: cli.installAction?.kind === "update" ? "" : "bb cannot update this installation; update it yourself",
              });
            }
          });
        } catch (error) {
          problems.push(`CLIs: ${message(error)}`);
        }
      }

      const pending: Update[] = [];
      const held: Held[] = [];
      for (const { reason, ...update } of found) {
        const failure = failures[update.key];
        const failed = failure !== undefined && failure.version === update.version && failure.final;
        const why = reason !== "" ? reason : failed ? "this version failed to install; waiting for a newer one" : "";
        if (why === "") pending.push(update);
        else held.push({ ...update, reason: why });
      }
      await this.write({ ...state, lastCheckAt: this.now(), problems, pending, held, failures, ownVersion });
      return this.snapshot();
    });
  }

  private install(signal?: AbortSignal): Promise<void> {
    return this.serialize(async () => {
      const force = this.ignoreThreads;
      const results: HistoryEntry[] = [];
      try {
        for (const update of (await this.read()).pending) {
          if (signal?.aborted === true) break;
          // Hold new turns first, then look again: nothing can start in between.
          this.holdUntil = this.now() + INSTALL_TIMEOUT_MS;
          if (!force && (await this.countRunning()) > 0) break;
          const settings = await this.options.getSettings();
          const selected = update.kind === "plugin" ? pluginSelected(settings, update.id) : cliSelected(settings, update.id);
          await this.write({
            ...(await this.read()),
            pending: (await this.read()).pending.filter((other) => other.key !== update.key),
            inFlight: selected ? update : null,
          });
          if (!selected) continue;
          const result = await this.apply(update);
          const state = await this.read();
          const { [update.key]: previous, ...failures } = state.failures;
          if (result.outcome !== "updated") {
            const attempts = (previous?.version === update.version ? previous.attempts : 0) + 1;
            failures[update.key] = {
              version: update.version,
              attempts,
              final: result.outcome === "rolled-back" || attempts >= MAX_ATTEMPTS,
            };
          }
          await this.write({ ...state, failures, inFlight: null });
          await this.record([result]);
          results.push(result);
        }
      } finally {
        this.holdUntil = 0;
        if ((await this.read()).pending.length === 0) {
          this.skipIdleWait = false;
          this.ignoreThreads = false;
        }
        await this.bb.experimental_hooks.recheck("message.dispatch");
      }
      await this.notify(results);
    });
  }

  private async apply(update: Update): Promise<HistoryEntry> {
    this.bb.log.info(`Updating ${update.name} ${update.from} -> ${update.to}`);
    try {
      return update.kind === "plugin" ? await this.applyPlugin(update) : await this.applyCli(update);
    } catch (error) {
      this.bb.log.warn(`Updating ${update.name} to ${update.to} failed: ${message(error)}`);
      return this.entry(update, "failed", message(error));
    }
  }

  private async applyPlugin(update: Update): Promise<HistoryEntry> {
    const result = await withTimeout(
      this.bb.sdk.plugins.applyUpdate({ pluginId: update.id, expectedVersion: update.version }),
      INSTALL_TIMEOUT_MS,
    );
    if (result.outcome === "rolled-back") return this.entry(update, "rolled-back", result.detail ?? null);
    return this.entry(update, "updated", null);
  }

  private async applyCli(update: Update): Promise<HistoryEntry> {
    const hostId = update.hostId!;
    const events = await withTimeout(
      this.bb.sdk.hosts.installProviderCli({ hostId, provider: update.id, actionKind: "update" }),
      INSTALL_TIMEOUT_MS,
    );
    const last = events.at(-1);
    if (last?.type === "error") throw new Error(last.message);
    if (last?.type !== "completed" || !last.success) {
      const output = events.map((event) => (event.type === "output" ? event.text : "")).join("");
      throw new Error(output.trim().split("\n").slice(-3).join(" ").slice(0, 500) || "the update command failed");
    }
    // The command can succeed without changing the CLI that bb runs.
    const cli = (await this.bb.sdk.hosts.providerCliStatus({ hostId, refresh: true }))[update.id];
    if (cli === undefined || cli.currentVersion === null) throw new Error("the CLI does not start after the update");
    if (cli.currentVersion === update.from) throw new Error(`the update command finished, but ${update.from} is still installed`);
    return this.entry({ ...update, to: cli.currentVersion }, "updated", null);
  }

  private async notify(results: HistoryEntry[]): Promise<void> {
    if (results.length === 0 || !(await this.options.getSettings()).notify) return;
    const failed = results.filter((result) => result.outcome !== "updated");
    const describe = (result: HistoryEntry) =>
      result.outcome === "updated" ? `${result.name} ${result.to}` : `${result.name} ${result.to} failed`;
    try {
      await this.bb.sdk.plugins.callRpc({
        pluginId: "push-notifications",
        method: "notifications.send",
        input: {
          title: failed.length === 0 ? "Updates installed" : "Some updates failed",
          body: results.map(describe).join(", ").slice(0, 180),
        },
        outputSchema: z.object({ channels: z.array(z.string()) }),
      });
    } catch (error) {
      this.bb.log.debug(`Could not send a notification: ${message(error)}`);
    }
  }

  private async countRunning(): Promise<number> {
    const running = (await this.bb.sdk.threads.listRunning()).length;
    if (running > 0) this.noteActivity();
    return running;
  }

  private entry(update: Update, outcome: HistoryEntry["outcome"], detail: string | null): HistoryEntry {
    return { at: this.now(), kind: update.kind, name: update.name, from: update.from, to: update.to, outcome, detail };
  }

  private async record(entries: HistoryEntry[]): Promise<void> {
    const history = [...entries.reverse(), ...(await this.history())].slice(0, HISTORY_LIMIT);
    await this.bb.storage.kv.set(HISTORY_KEY, history);
    this.options.onChange();
  }

  private async read(): Promise<State> {
    return { ...EMPTY, ...(await this.bb.storage.kv.get<Partial<State>>(STATE_KEY)) };
  }

  private async write(state: State): Promise<void> {
    await this.bb.storage.kv.set(STATE_KEY, state);
    this.options.onChange();
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }
}
