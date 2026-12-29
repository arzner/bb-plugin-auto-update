import type { PluginSettingDescriptors } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const SETTINGS = {
  allowMajor: {
    type: "boolean",
    label: "Install major plugin versions",
    description: "When off, a new major version (1.x to 2.x) waits for you to install it.",
    default: false,
  },
  selfUpdate: {
    type: "boolean",
    label: "Update this plugin",
    description: "Creates a nightly script in Automations that updates Auto Update itself. Turning this off deletes the script.",
    default: false,
  },
  idleMinutes: {
    type: "number",
    label: "Idle minutes before installing",
    description: "Updates install once no thread has run for this long.",
    experimental_schema: z.number().int().min(0).max(1440),
    default: 15,
  },
  notify: {
    type: "boolean",
    label: "Notify about results",
    description: "Sends a push notification after updates were installed or failed.",
    default: true,
  },
} satisfies PluginSettingDescriptors;

/** Saved in the "What to update" list or with `bb auto-update on|off`; bb's settings form has no list with checkboxes. */
export const selectionSchema = z.object({
  /** For every plugin without its own choice in `plugins`, also ones installed later. */
  everyPlugin: z.boolean(),
  plugins: z.record(z.string(), z.boolean()),
  /** Provider IDs. */
  clis: z.array(z.string()),
});
export type Selection = z.infer<typeof selectionSchema>;

export const NOTHING: Selection = { everyPlugin: false, plugins: {}, clis: [] };
export const DEFAULT_CLIS = ["codex", "claude-code"];

export interface Settings extends Selection {
  allowMajor: boolean;
  selfUpdate: boolean;
  idleMinutes: number;
  notify: boolean;
}

export function parseIds(value: string): string[] {
  return [...new Set(value.split(/[\s,]+/u).filter((id) => id !== ""))];
}

export function pluginSelected(selection: Selection, pluginId: string): boolean {
  return Object.hasOwn(selection.plugins, pluginId) ? selection.plugins[pluginId]! : selection.everyPlugin;
}

export function anyPluginSelected(selection: Selection): boolean {
  return selection.everyPlugin || Object.values(selection.plugins).includes(true);
}

export function cliSelected(selection: Selection, providerId: string): boolean {
  return selection.clis.includes(providerId);
}

/** Keeps only choices that differ from `everyPlugin`, in a fixed order, so equal selections compare equal. */
export function normalize({ everyPlugin, plugins, clis }: Selection): Selection {
  const exceptions = Object.entries(plugins).filter(([, on]) => on !== everyPlugin);
  return { everyPlugin, plugins: Object.fromEntries(exceptions.sort(([a], [b]) => (a < b ? -1 : 1))), clis: [...new Set(clis)].sort() };
}

export function choosePlugins(selection: Selection, ids: string[], on: boolean): Selection {
  return { ...selection, plugins: { ...selection.plugins, ...Object.fromEntries(ids.map((id) => [id, on])) } };
}

export function chooseClis(selection: Selection, ids: string[], on: boolean): Selection {
  return { ...selection, clis: [...selection.clis.filter((id) => !ids.includes(id)), ...(on ? ids : [])] };
}

export function describePlugins({ everyPlugin, plugins }: Selection): string {
  const ids = Object.keys(plugins).join(", ");
  if (everyPlugin) return ids === "" ? "all" : `all except ${ids}`;
  return ids === "" ? "off" : `listed (${ids})`;
}
