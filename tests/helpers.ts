import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";

import plugin from "../src/server.js";

export interface World {
  plugins: { id: string; name: string; version: string; enabled: boolean; updateState: object }[];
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

export async function start(settings: Record<string, string | number | boolean>, world: Partial<World> = {}, sdk: Record<string, object> = {}) {
  const state: World = {
    plugins: ["auto-update", "one", "two"].map((id) => ({ id, name: id, version: "1.0.0", enabled: true, updateState: {} })),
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
  const { bb, harness } = createFakePluginHost({
    pluginId: "auto-update",
    settings,
    sdk: {
      threads: { listRunning: async () => state.running, ...sdk.threads },
      plugins: {
        list: async () => ({ plugins: state.plugins }),
        checkUpdates: async () => state.updates,
        experimental_updateJobs: { list: async () => [] },
        applyUpdate: async ({ pluginId }: { pluginId: string }) => {
          state.updates = state.updates.filter((entry) => (entry as { id: string }).id !== pluginId);
          return { applied: true, outcome: "updated" };
        },
        callRpc: async ({ pluginId, method, input, outputSchema }: any) => {
          if (pluginId === "automations" && state.automationsAway) throw new Error("automations is away");
          return outputSchema.parse(await rpc[method]!(input));
        },
        ...sdk.plugins,
      },
      hosts: {
        list: async () => [{ id: "host_1", name: "machine", status: "connected" }],
        providerCliStatus: async () => state.cli,
        experimental_providerCliInstallJobs: { list: async () => [] },
        installProviderCli: async () => {
          state.cli = { codex: codex("0.181.0", "0.181.0") };
          return [{ type: "completed", provider: "codex", exitCode: 0, signal: null, success: true }];
        },
        ...sdk.hosts,
      },
    } as never,
  });
  await plugin(bb);
  const cli = async (...argv: string[]) => {
    const result = await harness.behavior.runCli(argv);
    return { ...result, json: () => JSON.parse(result.stdout ?? "") };
  };
  return { bb, harness, state, cli, status: async () => (await cli("status", "--json")).json(), history: async () => (await cli("history", "--json")).json() };
}
