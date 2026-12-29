import type { BbPluginApi } from "@get-bb/plugin-sdk";

import type { Choice, Choices } from "./contract.js";
import { cliSelected, pluginSelected, type Selection } from "./settings.js";

const byName = (a: Choice, b: Choice) => a.name.localeCompare(b.name);

/** Everything the user can pick, with its current choice. */
export async function listChoices(bb: BbPluginApi, selection: Selection): Promise<Choices> {
  const [plugins, { clis, problems }] = await Promise.all([listPlugins(bb, selection), listClis(bb, selection)]);
  return { everyPlugin: selection.everyPlugin, plugins, clis, problems };
}

async function listPlugins(bb: BbPluginApi, selection: Selection): Promise<Choice[]> {
  const { plugins } = await bb.sdk.plugins.list();
  return plugins
    // Built-in plugins update with bb, and this one has its own setting.
    .filter((plugin) => !plugin.source.startsWith("builtin:") && plugin.id !== bb.pluginId)
    .map((plugin) => {
      const notes = [plugin.version, ...(plugin.enabled ? [] : ["disabled"]), ...(plugin.updateState?.outcome === "pinned" ? ["pinned, gets no updates"] : [])];
      return { id: plugin.id, name: plugin.name ?? plugin.id, detail: notes.join(" · "), on: pluginSelected(selection, plugin.id) };
    })
    .sort(byName);
}

async function listClis(bb: BbPluginApi, selection: Selection): Promise<{ clis: Choice[]; problems: string[] }> {
  const found = new Map<string, { name: string; versions: Set<string> }>();
  const problems: string[] = [];
  const hosts = (await bb.sdk.hosts.list()).filter((host) => host.status === "connected");
  const results = await Promise.allSettled(hosts.map((host) => bb.sdk.hosts.providerCliStatus({ hostId: host.id })));
  results.forEach((result, index) => {
    if (result.status === "rejected") {
      problems.push(`${hosts[index]!.name}: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`);
      return;
    }
    for (const [id, cli] of Object.entries(result.value)) {
      if (!cli.installed) continue;
      const entry = found.get(id) ?? { name: cli.displayName, versions: new Set() };
      if (cli.currentVersion !== null) entry.versions.add(cli.currentVersion);
      found.set(id, entry);
    }
  });
  // A picked CLI stays visible while its machine is away, so it can be unpicked.
  for (const id of selection.clis) if (!found.has(id)) found.set(id, { name: id, versions: new Set() });
  const clis = [...found].map(([id, { name, versions }]) => ({
    id,
    name,
    detail: [...versions].join(", ") || "not found on a connected machine",
    on: cliSelected(selection, id),
  }));
  return { clis: clis.sort(byName), problems };
}
