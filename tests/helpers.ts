import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";

import plugin from "../src/server.js";
import { NOTHING, type Settings } from "../src/settings.js";

export interface World {
  plugins: { id: string; name: string; version: string; enabled: boolean; updateState: object; source?: string }[];
  updates: object[];
  cli: Record<string, object>;
  running: { id: string; hostId: string | null }[];
  automations: { id: string; name: string; enabled: boolean; execution: { env: Record<string, string>; script: string } }[];
  notifications: { title: string; body: string }[];
  automationsAway: boolean;
}

export function pluginUpdate(id: string, from: string, to: string) {
  return {
    id,
    outcome: "update-available",
    installed: { label: from, version: `commit-${from}`, display: from },
    candidate: { label: to, version: `commit-${to}`, display: to },
  };
}

export function codex(currentVersion: string, latestVersion: string, action: object | null = { kind: "update", label: "Update", command: "codex update" }) {
  return { displayName: "Codex", installed: true, currentVersion, latestVersion, needsUpdate: currentVersion !== latestVersion, installAction: action };
}

export async function start({ everyPlugin, plugins, clis, ...settings }: Partial<Settings>, world: Partial<World> = {}, sdk: Record<string, object> = {}) {
  const state: World = {
    plugins: ["auto-update", "one", "two"].map((id) => ({ id, name: id, version: "1.0.0", enabled: true, updateState: {}, source: `git:${id}` })),
    updates: [],
    cli: {},
    running: [],
    automations: [],
    notifications: [],
    automationsAway: false,
    ...world,
  };
  const rpc: Record<string, (input: any) => unknown> = {
    automations_list: () => state.automations,
    automations_create: (input) => {
      const created = { id: `auto_${state.automations.length + 1}`, name: input.name, enabled: true, execution: input.execution };
      state.automations.push(created);
      return created;
    },
    automations_update: (input) => {
      const found = state.automations.find((automation) => automation.id === input.automationId)!;
      Object.assign(found.execution, input.script);
      return found;
    },
    automations_delete: (input) => {
      state.automations = state.automations.filter((automation) => automation.id !== input.automationId);
      return { ok: true };
    },
    "notifications.send": (input) => {
      state.notifications.push(input);
      return { ok: true, channels: ["web"] };
    },
  };
  /** Runs the fake install at once; the job reports how it ended. */
  const jobs = new Map<string, object>();
  const job = (work: Promise<object>, base: object) => {
    const id = `job_${jobs.size + 1}`;
    jobs.set(id, { id, ...base, state: "running" });
    void work.then(
      (done) => jobs.set(id, { id, ...base, state: "completed", ...done }),
      (error: Error) => jobs.set(id, { id, ...base, state: "failed", error: error.message, events: [{ type: "error", message: error.message }] }),
    );
    return { id, ...base, state: "running" };
  };
  const jobArea = {
    list: async () => [...jobs.values()],
    get: async ({ jobId }: { jobId: string }) => {
      const found = jobs.get(jobId);
      if (found === undefined) throw Object.assign(new Error("unknown job"), { status: 404 });
      return found;
    },
  };
  const applyUpdate = async (input: { pluginId: string }) => {
    const custom = (sdk.plugins as { applyUpdate?: (input: object) => Promise<object> } | undefined)?.applyUpdate;
    if (custom !== undefined) return custom(input);
    state.updates = state.updates.filter((entry) => (entry as { id: string }).id !== input.pluginId);
    return { applied: true, outcome: "updated" };
  };
  const installCli = async () => {
    const custom = (sdk.hosts as { installProviderCli?: () => Promise<object[]> } | undefined)?.installProviderCli;
    if (custom !== undefined) return custom();
    state.cli = { codex: codex("0.181.0", "0.181.0") };
    return [{ type: "completed", provider: "codex", exitCode: 0, signal: null, success: true }];
  };
  const { bb, harness } = createFakePluginHost({
    pluginId: "auto-update",
    settings,
    sdk: {
      threads: { listRunning: async () => state.running, ...sdk.threads },
      plugins: {
        list: async () => ({ plugins: state.plugins }),
        checkUpdates: async () => state.updates,
        experimental_updateJobs: jobArea,
        experimental_startUpdate: async (input: { pluginId: string }) =>
          job(applyUpdate(input).then((result) => ({ result })), { pluginId: input.pluginId }),
        callRpc: async ({ pluginId, method, input, outputSchema }: any) => {
          if (pluginId === "automations" && state.automationsAway) throw new Error("automations is away");
          return outputSchema.parse(await rpc[method]!(input));
        },
        ...sdk.plugins,
      },
      hosts: {
        list: async () => [{ id: "host_1", name: "machine", status: "connected" }],
        providerCliStatus: async () => state.cli,
        experimental_providerCliInstallJobs: jobArea,
        experimental_startProviderCliInstall: async () => job(installCli().then((events) => ({ events })), { provider: "codex" }),
        ...sdk.hosts,
      },
    } as never,
  });
  if (everyPlugin || plugins || clis) await bb.storage.kv.set("selection", { ...NOTHING, ...(everyPlugin && { everyPlugin }), ...(plugins && { plugins }), ...(clis && { clis }) });
  await plugin(bb);
  const cli = async (...argv: string[]) => {
    const result = await harness.behavior.runCli(argv);
    return { ...result, json: () => JSON.parse(result.stdout ?? "") };
  };
  return { bb, harness, state, cli, status: async () => (await cli("status", "--json")).json(), history: async () => (await cli("history", "--json")).json() };
}
