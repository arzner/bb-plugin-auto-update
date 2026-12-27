import type { PluginSettingDescriptors } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const SETTINGS = {
  pluginUpdates: {
    type: "select",
    label: "Update plugins",
    description:
      "Plugins run with full access to bb, so an automatic update installs new code without a review. Built-in plugins update with bb.",
    options: ["off", "listed", "all"],
    experimental_optionLabels: { off: "Off", listed: "Only the plugins listed below", all: "All plugins" },
    default: "off",
  },
  pluginIds: {
    type: "string",
    label: "Plugins to update",
    description: "Comma-separated plugin IDs, used with “Only the plugins listed below”.",
    default: "",
  },
  allowMajor: {
    type: "boolean",
    label: "Install major plugin versions",
    description: "When off, a new major version (1.x to 2.x) waits for you to install it.",
    default: false,
  },
  cliUpdates: {
    type: "boolean",
    label: "Update Codex and Claude Code",
    description: "Runs each CLI's own update command on every connected machine. A failed CLI update is not rolled back.",
    default: false,
  },
  cliProviders: {
    type: "string",
    label: "CLIs to update",
    description: "Comma-separated provider IDs.",
    default: "codex, claude-code",
  },
  selfUpdate: {
    type: "boolean",
    label: "Update this plugin",
    description: "Creates a daily script in Automations that updates Auto Update itself. Turning this off deletes the script.",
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

export interface Settings {
  pluginUpdates: string;
  pluginIds: string;
  allowMajor: boolean;
  cliUpdates: boolean;
  cliProviders: string;
  selfUpdate: boolean;
  idleMinutes: number;
  notify: boolean;
}

export function parseIds(value: string): string[] {
  return [...new Set(value.split(/[\s,]+/u).filter((id) => id !== ""))];
}

export function pluginSelected(settings: Settings, pluginId: string): boolean {
  if (settings.pluginUpdates === "all") return true;
  return settings.pluginUpdates === "listed" && parseIds(settings.pluginIds).includes(pluginId);
}

export function cliSelected(settings: Settings, providerId: string): boolean {
  return settings.cliUpdates && parseIds(settings.cliProviders).includes(providerId);
}
