import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

import { anyPluginSelected, cliSelected, pluginSelected, type Settings } from "./settings.js";

export const CHECK_INTERVAL_MS = 60 * 60_000;
export const FIRST_CHECK_MS = 30_000;
/** Attempts per version when an update fails without a rollback, for example on a network error. */
export const MAX_ATTEMPTS = 3;
/** An install that takes longer keeps the next ones waiting, but no longer holds messages. */
const MAX_HOLD_MS = 20 * 60_000;
/**
 * After our hook lets a message pass, hooks of other plugins can still delay
 * it, up to ten seconds each, before its thread counts as running.
 */
const DISPATCH_SETTLE_MS = 60_000;
/** How long a CLI update may still finish after bb lost track of it. */
const MACHINE_WAIT_MS = 2 * 60_000;
const DETAIL_LIMIT = 500;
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
  inFlight: (Update & { jobId?: string; startedAt?: number; holdUntil?: number }) | null;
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

/** A manual install covers exactly the versions that were waiting when it was asked for. */
interface Request {
  updates: Set<string>;
  force: boolean;
}

type PluginEntry = Awaited<ReturnType<BbPluginApi["sdk"]["plugins"]["list"]>>["plugins"][number];

export interface EngineOptions {
  bb: BbPluginApi;
  getSettings: () => Promise<Settings>;
  onChange: () => void;
  now?: () => number;
  /** Time between two looks at a running install. */
  pollMs?: number;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function httpStatus(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
}

export function majorOf(version: string): number | null {
  const match = /^v?(\d+)\.\d+\.\d+/u.exec(version);
  return match === null ? null : Number(match[1]);
}

export function isMajorUpdate(from: string, to: string): boolean {
  const [before, after] = [majorOf(from), majorOf(to)];
  return before !== null && after !== null && after > before;
}

function pluginBlock(settings: Settings, plugin: PluginEntry | undefined, update: Update, retry: boolean): string {
  if (plugin === undefined) return "the plugin is not installed";
  if (!plugin.enabled) return "the plugin is disabled";
  if (!settings.allowMajor && isMajorUpdate(update.from, update.to)) return "new major version; install it yourself";
  if (!retry && plugin.updateState?.lastFailure?.version === update.version) return "this version failed to start and was rolled back";
  return "";
}

function failureBlock(failure: Failure | undefined, update: Update, retry: boolean): string {
  if (retry || failure === undefined || failure.version !== update.version || !failure.final) return "";
  return "this version failed to install; waiting for a newer one";
}

/** Stricter than for other plugins: a version without a readable major is held back too. */
function selfBlock(settings: Settings, plugin: PluginEntry | undefined, update: Update, failure: Failure | undefined): string {
  if (!settings.allowMajor && (majorOf(update.from) === null || majorOf(update.to) === null)) return "it may be a new major version; install it yourself";
  return pluginBlock(settings, plugin, update, false) || failureBlock(failure, update, false);
}

type PluginJob = Awaited<ReturnType<BbPluginApi["sdk"]["plugins"]["experimental_updateJobs"]["get"]>>;
type CliJob = Awaited<ReturnType<BbPluginApi["sdk"]["hosts"]["experimental_providerCliInstallJobs"]["get"]>>;

/** app.tsx builds the same key; it cannot import this module at runtime. */
export const releaseKey = (update: Update): string => `${update.key}@${update.version}`;

export class Engine {
  private readonly bb: BbPluginApi;
  private readonly now: () => number;
  /** Like bb's own updater, a fresh start counts as activity. */
  private lastBusyAt: number;
  private nextCheckAt: number;
  private holdUntil = 0;
  private heldMessages = false;
  private activity = 0;
  private lastDispatchAt = -Infinity;
  private request: Request | null = null;
  /** Counts settings changes; a list of updates is only valid for the settings it was checked with. */
  settingsVersion = 0;
  private checkedVersion = -1;
  private signal: AbortSignal | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: EngineOptions) {
    this.bb = options.bb;
    this.now = options.now ?? Date.now;
    this.lastBusyAt = this.now();
    this.nextCheckAt = this.now() + FIRST_CHECK_MS;
  }

  noteActivity(): void {
    this.activity += 1;
    this.lastBusyAt = this.now();
  }

  /** True while an update installs; new turns wait so they never start on a half-replaced CLI. */
  get holding(): boolean {
    return this.now() < this.holdUntil;
  }

  noteHeld(): void {
    this.heldMessages = true;
  }

  /**
   * The self-update script asks for this. bb gets the exact version that was
   * checked. The answer comes as soon as the install has started, because it
   * reloads this plugin; `recover` in the new instance records the result.
   */
  startSelfUpdate(): Promise<{ update: Update | null; reason: string | null }> {
    return new Promise((resolve, reject) => {
      this.serialize(async () => {
        let result: HistoryEntry | null = null;
        try {
          const settingsVersion = this.settingsVersion;
          const settings = await this.options.getSettings();
          if (!settings.selfUpdate) return resolve({ update: null, reason: "self-update is turned off" });
          const entry = (await this.bb.sdk.plugins.checkUpdates({ pluginId: this.bb.pluginId })).find(({ id }) => id === this.bb.pluginId);
          if (entry?.outcome === "unavailable") throw new Error(entry.detail ?? "could not check for updates");
          if (entry?.outcome !== "update-available" || entry.candidate === undefined) return resolve({ update: null, reason: null });
          const own = (await this.bb.sdk.plugins.list()).plugins.find((plugin) => plugin.id === this.bb.pluginId);
          const update: Update = {
            key: `plugin:${this.bb.pluginId}`,
            kind: "plugin",
            id: this.bb.pluginId,
            hostId: null,
            name: own?.name ?? this.bb.pluginId,
            from: entry.installed.label,
            to: entry.candidate.label,
            version: entry.candidate.version,
          };
          const wait = (reason: string) => resolve({ update, reason });
          const state = await this.read();
          const blocked = selfBlock(settings, own, update, state.failures[update.key]);
          if (blocked !== "") return wait(blocked);

          if (!(await this.isIdle())) return wait("bb is in use");
          this.hold();
          const activity = this.activity;
          if (this.isSettling || !(await this.isIdle()) || !(await this.claim(update, state, state, settingsVersion, activity))) {
            return wait("bb is in use or the settings changed");
          }
          result = await this.attempt(update, async () => {
            const jobId = await this.startJob(update);
            resolve({ update, reason: null });
            if (!this.stopped) await this.noteJob(update, jobId);
            return jobId;
          });
          if (this.stopped) return;
          await this.finish(update, result);
          if (result?.outcome === "failed") reject(new Error(result.detail ?? "the update failed"));
        } finally {
          await this.release();
        }
        if (result !== null) await this.notify([result]);
      }).catch(reject);
    });
  }

  /**
   * Notes the install before it starts, for `recover`. False, with `before`
   * restored, when something happened since `activity` was read. Read it before
   * the last look at the threads: that answer can be older than an event. Null
   * ignores threads.
   */
  private async claim(update: Update, before: State, after: State, settingsVersion: number, activity: number | null): Promise<boolean> {
    await this.write({ ...after, inFlight: { ...update, startedAt: this.now(), holdUntil: this.holdUntil } });
    if ((activity === null || activity === this.activity) && settingsVersion === this.settingsVersion && !this.stopped) return true;
    await this.write(before);
    return false;
  }

  private async noteJob(update: Update, jobId: string): Promise<void> {
    const state = await this.read();
    await this.write({ ...state, inFlight: { ...update, startedAt: state.inFlight?.startedAt, jobId, holdUntil: this.holdUntil } });
  }

  private hold(): void {
    this.holdUntil = this.now() + MAX_HOLD_MS;
  }

  /** A message that just passed the hook may still start a turn. */
  private get isSettling(): boolean {
    return this.now() - this.lastDispatchAt < DISPATCH_SETTLE_MS;
  }

  /** A message passed the hook, so a turn is about to start. */
  noteDispatch(): void {
    this.lastDispatchAt = this.now();
    this.noteActivity();
  }

  /** The list of updates and a manual request belong to the old settings. */
  settingsChanged(): void {
    this.settingsVersion += 1;
    this.request = null;
    this.nextCheckAt = this.now();
  }

  /** Install these updates without the idle wait; with `force`, also while threads run. */
  requestInstall(updates: Update[], force: boolean): void {
    this.request = updates.length === 0 ? null : { updates: new Set(updates.map(releaseKey)), force };
  }

  async history(): Promise<HistoryEntry[]> {
    return (await this.bb.storage.kv.get<HistoryEntry[]>(HISTORY_KEY)) ?? [];
  }

  async snapshot(): Promise<Snapshot> {
    const runningThreads = await this.countRunning();
    const version = this.settingsVersion;
    const wasCurrent = this.listIsCurrent;
    const state = await this.read();
    const current = wasCurrent && version === this.settingsVersion;
    return {
      lastCheckAt: state.lastCheckAt,
      problems: current ? state.problems : [],
      pending: current ? state.pending : [],
      held: current ? state.held : [],
      installing: state.inFlight,
      runningThreads,
      idleForMs: runningThreads > 0 ? 0 : Math.max(0, this.now() - this.lastBusyAt),
    };
  }

  private get listIsCurrent(): boolean {
    return this.checkedVersion === this.settingsVersion;
  }

  private get stopped(): boolean {
    return this.signal?.aborted === true;
  }

  /** bb finishes an install even when this plugin or its connection goes away, so look what became of it. */
  recover(signal: AbortSignal): Promise<void> {
    this.signal = signal;
    return this.serialize(async () => {
      const update = (await this.read()).inFlight;
      if (update === null) return;
      let result: HistoryEntry | null = null;
      try {
        this.holdUntil = update.holdUntil ?? this.now() + MAX_HOLD_MS;
        result = await this.attempt(update, async () => update.jobId ?? (await this.findJob(update)));
        if (this.stopped) return;
        await this.finish(update, result);
      } finally {
        await this.release();
      }
      if (result !== null) await this.notify([result]);
    });
  }

  /** Null only when bb answered that no such install runs. */
  private async findJob(update: Update): Promise<string | null> {
    if (update.kind === "plugin") {
      const jobs = await this.untilAnswered(() => this.bb.sdk.plugins.experimental_updateJobs.list());
      return jobs.find((job) => job.pluginId === update.id && (job.state === "queued" || job.state === "running"))?.id ?? null;
    }
    const jobs = await this.untilAnswered(() => this.bb.sdk.hosts.experimental_providerCliInstallJobs.list({ hostId: update.hostId! }));
    return jobs.find((job) => job.provider === update.id && job.state === "running")?.id ?? null;
  }

  /** Repeats a request while the connection or the server fails: an install may still be running. */
  private async untilAnswered<T>(ask: () => Promise<T>): Promise<T> {
    const deadline = this.now() + MAX_HOLD_MS;
    for (;;) {
      try {
        return await ask();
      } catch (error) {
        if ((httpStatus(error) ?? 500) < 500 || this.stopped || this.now() > deadline) throw error;
        await this.pause();
      }
    }
  }

  private pause(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, this.options.pollMs ?? 1000));
  }

  private async cliVersion(update: Update, signal?: AbortSignal): Promise<string | null> {
    return (await this.bb.sdk.hosts.providerCliStatus({ hostId: update.hostId!, refresh: true, ...(signal && { signal }) }))[update.id]?.currentVersion ?? null;
  }

  /** Its update command may still run on a machine that bb lost for a moment. */
  private async cliArrives(update: Update): Promise<boolean> {
    const deadline = this.now() + MACHINE_WAIT_MS;
    while (!this.stopped && this.now() < deadline) {
      const signal = AbortSignal.timeout(Math.max(1, deadline - this.now()));
      if ((await this.cliVersion(update, signal).catch(() => null)) === update.version) return true;
      await this.pause();
    }
    return false;
  }

  private async isInstalled(update: Update): Promise<boolean> {
    const checked = await this.bb.sdk.plugins.checkUpdates({ pluginId: update.id });
    return checked.find((entry) => entry.id === update.id)?.installed.version === update.version;
  }

  async tick(): Promise<void> {
    const before = await this.options.getSettings();
    // Looked up even when everything is off: it keeps the idle time right.
    await this.countRunning();
    if (!anyPluginSelected(before) && before.clis.length === 0 && !before.selfUpdate) return;
    if (this.now() >= this.nextCheckAt) await this.check();
    if (!this.listIsCurrent || this.stopped) return;
    const { pending } = await this.read();
    const request = this.request;
    if (request !== null && !pending.some((update) => request.updates.has(releaseKey(update)))) this.request = null;
    if (pending.length === 0) return;
    if ((await this.isIdle()) || this.request !== null) await this.install();
  }

  check(options: { retryFailed?: boolean } = {}): Promise<Snapshot> {
    return this.serialize(async () => {
      this.nextCheckAt = this.now() + CHECK_INTERVAL_MS;
      const settingsVersion = this.settingsVersion;
      const retry = options.retryFailed === true;
      const settings = await this.options.getSettings();
      const state = await this.read();
      const found: Held[] = [];
      const problems: string[] = [];
      let ownVersion = state.ownVersion;

      const installed = (await this.bb.sdk.plugins.list()).plugins;
      const own = installed.find((plugin) => plugin.id === this.bb.pluginId);
      if (own !== undefined) {
        if (ownVersion !== null && ownVersion !== own.version) {
          await this.record({ at: this.now(), kind: "self", name: own.name ?? own.id, from: ownVersion, to: own.version, outcome: "updated", detail: null });
        }
        ownVersion = own.version;
      }

      if (anyPluginSelected(settings) || settings.selfUpdate) {
        try {
          for (const entry of await this.bb.sdk.plugins.checkUpdates()) {
            if (settings.selfUpdate && entry.id === this.bb.pluginId && entry.outcome === "pinned") {
              problems.push("This plugin cannot update itself: it was installed from a local folder or pinned to one version");
            }
            if (settings.selfUpdate && entry.id === this.bb.pluginId && entry.outcome === "unavailable") {
              problems.push(`This plugin: ${entry.detail ?? "could not check for updates"}`);
            }
            const plugin = installed.find((candidate) => candidate.id === entry.id);
            const isOwn = entry.id === this.bb.pluginId;
            if (plugin === undefined || !(isOwn ? settings.selfUpdate : pluginSelected(settings, entry.id))) continue;
            if (!isOwn && entry.outcome === "unavailable") {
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
            if (isOwn) {
              // Its script installs it; the list only says when it does not.
              const reason = selfBlock(settings, plugin, update, state.failures[update.key]);
              if (reason !== "") found.push({ ...update, reason });
              continue;
            }
            found.push({ ...update, reason: pluginBlock(settings, plugin, update, retry) });
          }
        } catch (error) {
          problems.push(`Plugins: ${message(error)}`);
        }
      }

      if (settings.clis.length > 0) {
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
        const why = reason !== "" ? reason : failureBlock(state.failures[update.key], update, retry);
        if (why === "") pending.push(update);
        else held.push({ ...update, reason: why });
      }
      if (!this.stopped) {
        await this.write({ ...state, lastCheckAt: this.now(), problems, pending, held, ownVersion });
        this.checkedVersion = settingsVersion;
      }
      return this.snapshot();
    });
  }

  private async isIdle(): Promise<boolean> {
    const { idleMinutes } = await this.options.getSettings();
    return (await this.countRunning()) === 0 && this.now() - this.lastBusyAt >= idleMinutes * 60_000;
  }

  /** When bb is idle, everything that waits installs. Otherwise only what was asked for. */
  private install(): Promise<void> {
    return this.serialize(async () => {
      const results: HistoryEntry[] = [];
      try {
        for (const update of (await this.read()).pending) {
          const requested = this.request?.updates.has(releaseKey(update)) === true;
          const force = requested && this.request!.force;
          if (!requested && !(await this.isIdle())) continue;
          // Hold new messages first, then look again.
          this.hold();
          const busy = async () => !force && (this.isSettling || (requested ? (await this.countRunning()) > 0 : !(await this.isIdle())));
          if (await busy()) break;
          const blocked = await this.recheck(update, force).catch((error: unknown) => `could not check it again: ${message(error)}`);
          if (!this.listIsCurrent || this.stopped) break;
          const state = await this.read();
          const pending = state.pending.filter((other) => other.key !== update.key);
          if (blocked !== null) {
            await this.write({ ...state, pending, held: blocked === "" ? state.held : [...state.held, { ...update, reason: blocked }] });
            continue;
          }
          // The recheck can take a while, and "Send now" skips the hold: look once more, right before the start.
          const activity = force ? null : this.activity;
          if ((await busy()) || !(await this.claim(update, state, { ...state, pending }, this.checkedVersion, activity))) break;
          // One request, one attempt.
          this.request?.updates.delete(releaseKey(update));
          this.bb.log.info(`Updating ${update.name} ${update.from} -> ${update.to}`);
          const result = await this.attempt(update, async () => {
            const jobId = await this.startJob(update);
            await this.noteJob(update, jobId);
            return jobId;
          });
          // After a reload the new instance finds out what became of it (`recover`).
          if (this.stopped) return;
          await this.finish(update, result);
          if (result !== null) results.push(result);
        }
      } finally {
        await this.release();
      }
      await this.notify(results);
    });
  }

  /** Things can change between the check and the install. Null: install it; "": drop it; else the reason to hold it. */
  private async recheck(update: Update, retry: boolean): Promise<string | null> {
    const settings = await this.options.getSettings();
    const failed = failureBlock((await this.read()).failures[update.key], update, retry);
    if (failed !== "") return failed;
    if (update.kind === "plugin") {
      if (!pluginSelected(settings, update.id)) return "";
      const plugin = (await this.bb.sdk.plugins.list()).plugins.find((candidate) => candidate.id === update.id);
      return pluginBlock(settings, plugin, update, retry) || null;
    }
    if (!cliSelected(settings, update.id)) return "";
    // The CLI install takes no version, so a newer release goes through a new check.
    const cli = (await this.bb.sdk.hosts.providerCliStatus({ hostId: update.hostId!, refresh: true }))[update.id];
    if (cli?.needsUpdate === true && cli.latestVersion === update.version) return null;
    if (cli?.needsUpdate === true) this.nextCheckAt = this.now();
    return "";
  }

  private async finish(update: Update, result: HistoryEntry | null): Promise<void> {
    const state = await this.read();
    const failures = { ...state.failures };
    const previous = failures[update.key];
    let held = state.held;
    if (result?.outcome === "failed" || result?.outcome === "rolled-back") {
      const attempts = (previous?.version === update.version ? previous.attempts : 0) + 1;
      const failure = { version: update.version, attempts, final: result.outcome === "rolled-back" || attempts >= MAX_ATTEMPTS };
      failures[update.key] = failure;
      if (failure.final) held = [...held, { ...update, reason: failureBlock(failure, update, false) }];
    }
    // A self-update is recorded here; the next check must not record it again.
    const ownVersion = update.id === this.bb.pluginId && result?.outcome === "updated" ? null : state.ownVersion;
    await this.write({ ...state, held, failures, ownVersion, inFlight: null });
    if (result !== null) await this.record(result);
  }

  private async release(): Promise<void> {
    this.holdUntil = 0;
    // Only when messages wait: a recheck also re-asks for those that other plugins hold.
    if (this.stopped || !this.heldMessages) return;
    this.heldMessages = false;
    await this.bb.experimental_hooks.recheck("message.dispatch");
  }

  private async startJob(update: Update): Promise<string> {
    try {
      const job =
        update.kind === "plugin"
          ? await this.bb.sdk.plugins.experimental_startUpdate({ pluginId: update.id, expectedVersion: update.version })
          : await this.bb.sdk.hosts.experimental_startProviderCliInstall({ hostId: update.hostId!, provider: update.id, actionKind: "update" });
      return job.id;
    } catch (error) {
      // Without a clear refusal the install may have started and only the answer got lost.
      if ((httpStatus(error) ?? 500) < 500) throw error;
      const started = await this.findJob(update);
      if (started === null) throw error;
      return started;
    }
  }

  /** Waits for the install and says how it ended; null when there was nothing to do any more. */
  private async attempt(update: Update, jobId: () => Promise<string | null>): Promise<HistoryEntry | null> {
    try {
      const id = await jobId();
      if (update.kind === "plugin") {
        const job = id === null ? null : await this.follow(() => this.bb.sdk.plugins.experimental_updateJobs.get({ jobId: id }));
        return job === null ? await this.lookUp(update) : this.pluginResult(update, job);
      }
      const job =
        id === null ? null : await this.follow(() => this.bb.sdk.hosts.experimental_providerCliInstallJobs.get({ hostId: update.hostId!, jobId: id }));
      return job === null ? await this.lookUp(update) : await this.cliResult(update, job);
    } catch (error) {
      if (!this.stopped) this.bb.log.warn(`Updating ${update.name} to ${update.to} failed: ${message(error)}`);
      return this.entry(update, "failed", message(error));
    }
  }

  /** Polls a job until it ends. Null when bb no longer knows it or this plugin stops. */
  private async follow<T extends { state: string }>(get: () => Promise<T>): Promise<T | null> {
    while (!this.stopped) {
      try {
        const job = await this.untilAnswered(get);
        if (job.state !== "queued" && job.state !== "running") return job;
      } catch (error) {
        if (httpStatus(error) === 404 || this.stopped) return null;
        throw error;
      }
      await this.pause();
    }
    return null;
  }

  /** The job is gone, so only the installed version can tell. */
  private async lookUp(update: Update & { startedAt?: number }): Promise<HistoryEntry> {
    if (update.kind === "cli" ? await this.cliArrives(update) : await this.isInstalled(update).catch(() => false)) {
      return this.entry(update, "updated", null);
    }
    if (update.kind === "plugin") {
      const listed = await this.bb.sdk.plugins.list().catch(() => null);
      const failure = listed?.plugins.find((plugin) => plugin.id === update.id)?.updateState?.lastFailure;
      // An older rollback of the same version says nothing about this attempt.
      if (failure?.version === update.version && failure.at >= (update.startedAt ?? 0)) return this.entry(update, "rolled-back", failure.detail ?? null);
    }
    return this.entry(update, "interrupted", "bb or this plugin restarted during the update; the next check looks again");
  }

  private pluginResult(update: Update, job: PluginJob): HistoryEntry | null {
    if (job.state === "failed") throw new Error(job.error);
    if (job.state !== "completed") throw new Error("the update did not finish");
    const { outcome, detail, to } = job.result;
    if (outcome === "current") return null;
    // bb joins an update that the user started, possibly to another version.
    if (to !== undefined && to.version !== update.version) {
      this.nextCheckAt = this.now();
      return outcome === "updated" ? this.entry({ ...update, to: to.label }, "updated", null) : null;
    }
    return this.entry(update, outcome, outcome === "rolled-back" ? (detail ?? null) : null);
  }

  private async cliResult(update: Update, job: CliJob): Promise<HistoryEntry> {
    if (job.state === "failed") {
      // bb lost the machine, so its update command may have finished or still
      // run. Give it time before anything else installs.
      if (await this.cliArrives(update)) return this.entry(update, "updated", null);
      throw new Error(job.error);
    }
    const events = job.state === "completed" ? job.events : [];
    const last = events.at(-1);
    if (last?.type === "error") throw new Error(last.message);
    if (last?.type !== "completed" || !last.success) {
      const output = events.map((event) => (event.type === "output" ? event.text : "")).join("");
      throw new Error(output.trim().split("\n").slice(-3).join(" ") || "the update command failed");
    }
    // The command can succeed without changing the CLI that bb runs.
    const version = await this.cliVersion(update);
    if (version === null) throw new Error("the CLI does not start after the update");
    if (version === update.from) throw new Error(`the update command finished, but ${update.from} is still installed`);
    return this.entry({ ...update, to: version }, "updated", null);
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
    return { at: this.now(), kind: update.id === this.bb.pluginId ? "self" : update.kind, name: update.name, from: update.from, to: update.to, outcome, detail: detail?.slice(0, DETAIL_LIMIT) ?? null };
  }

  private async record(entry: HistoryEntry): Promise<void> {
    const history = [entry, ...(await this.history())].slice(0, HISTORY_LIMIT);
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
