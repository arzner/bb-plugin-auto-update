// The plugin cannot rescue itself from a release that loads but no longer
// updates, so its own updates run outside it: a script in bb's Automations
// that calls the bb CLI once a day.
//
// Automations publishes no RPC contract. These methods are the ones its own
// page calls, so every reply is parsed loosely and a failure is reported in
// `bb auto-update status` instead of breaking the plugin.

import { createHash } from "node:crypto";

import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const PROJECT_ID = "proj_personal";
const AUTOMATION_NAME = "Update the Auto Update plugin";
const ERROR_KEY = "self-update-error";

/** Runs with node as a module or a script, so it uses neither import nor require. */
export const SELF_UPDATE_SCRIPT = `// Created by the Auto Update plugin. Turn off "Update this plugin" in its settings to remove it.
const { execFileSync } = process.getBuiltinModule("node:child_process");
const id = process.env.AUTO_UPDATE_PLUGIN_ID;
const bb = (...args) =>
  execFileSync(process.env.BB_CLI || "bb", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
// An update of the plugin would cut off an install it is running. A broken plugin cannot answer and is updated.
const installing = () => {
  try {
    return JSON.parse(bb("auto-update", "status", "--json")).installing !== null;
  } catch {
    return false;
  }
};
const major = (label) => Number(/^v?(\\d+)\\./.exec(label)?.[1] ?? 0);

const plugin = JSON.parse(bb("plugin", "list", "--json")).plugins.find((entry) => entry.id === id);
if (!plugin) {
  console.log(id + " is no longer installed; deleting this automation.");
  bb("automation", "delete", process.env.BB_AUTOMATION_ID, "--project", process.env.BB_PROJECT_ID, "--yes");
} else if (plugin.enabled) {
  const checked = JSON.parse(bb("plugin", "outdated", "--json"));
  const entry = (Array.isArray(checked) ? checked : checked.results).find((result) => result.id === id);
  const next = entry?.outcome === "update-available" ? entry.candidate : undefined;
  const failedBefore = next && plugin.updateState?.lastFailure?.version === next.version;
  const heldMajor = next && process.env.AUTO_UPDATE_ALLOW_MAJOR !== "1" && major(next.label) > major(entry.installed.label);
  if (next && !failedBefore && !heldMajor && !installing()) console.log(bb("plugin", "update", id, "--yes").trim());
}
`;

const automationSchema = z.looseObject({
  id: z.string(),
  enabled: z.boolean().optional(),
  lastRunStatus: z.string().nullable().optional(),
  lastError: z.string().nullable().optional(),
  execution: z.looseObject({ env: z.record(z.string(), z.string()).optional() }).optional(),
});
type Automation = z.infer<typeof automationSchema>;

export interface SelfUpdateStatus {
  automationId: string | null;
  enabled: boolean;
  problem: string | null;
}

export class SelfUpdate {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly bb: BbPluginApi) {}

  /** Makes Automations match the setting. Never throws: returns false and keeps the problem for `status`. */
  sync(settings: { selfUpdate: boolean; allowMajor: boolean }): Promise<boolean> {
    const run = this.queue.then(async () => {
      try {
        await this.apply(settings);
        await this.bb.storage.kv.delete(ERROR_KEY);
        return true;
      } catch (error) {
        const problem = error instanceof Error ? error.message : String(error);
        this.bb.log.warn(`Could not update the self-update automation: ${problem}`);
        await this.bb.storage.kv.set(ERROR_KEY, problem);
        return false;
      }
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  async status(): Promise<SelfUpdateStatus> {
    const problem = (await this.bb.storage.kv.get<string>(ERROR_KEY)) ?? null;
    try {
      const automation = (await this.find())[0];
      return {
        automationId: automation?.id ?? null,
        enabled: automation?.enabled ?? false,
        problem: problem ?? automation?.lastError ?? null,
      };
    } catch (error) {
      return { automationId: null, enabled: false, problem: problem ?? (error instanceof Error ? error.message : String(error)) };
    }
  }

  private async apply(settings: { selfUpdate: boolean; allowMajor: boolean }): Promise<void> {
    const [current, ...extra] = await this.find();
    for (const automation of settings.selfUpdate ? extra : [current, ...extra]) {
      if (automation === undefined) continue;
      await this.call("automations_delete", { projectId: PROJECT_ID, automationId: automation.id }, z.unknown());
    }
    if (!settings.selfUpdate) return;

    const env = {
      AUTO_UPDATE_PLUGIN_ID: this.bb.pluginId,
      AUTO_UPDATE_ALLOW_MAJOR: settings.allowMajor ? "1" : "0",
      AUTO_UPDATE_SCRIPT: createHash("sha256").update(SELF_UPDATE_SCRIPT).digest("hex").slice(0, 16),
    };
    const script = { script: SELF_UPDATE_SCRIPT, interpreter: "node", timeoutMs: 10 * 60_000, env };
    if (current === undefined) {
      await this.call(
        "automations_create",
        {
          projectId: PROJECT_ID,
          name: AUTOMATION_NAME,
          enabled: true,
          trigger: { triggerType: "schedule", cron: "23 4 * * *", timezone: Intl.DateTimeFormat().resolvedOptions().timeZone },
          execution: { mode: "script", ...script, workingDirectory: { type: "automation-storage" } },
          origin: "app",
        },
        automationSchema,
      );
      return;
    }
    // The schedule and the paused state stay as the user left them.
    const stored = current.execution?.env ?? {};
    if (Object.entries(env).some(([name, value]) => stored[name] !== value)) {
      await this.call("automations_update", { projectId: PROJECT_ID, automationId: current.id, script }, automationSchema);
    }
  }

  private async find(): Promise<Automation[]> {
    const listed = await this.call(
      "automations_list",
      { projectId: PROJECT_ID },
      z.union([z.array(automationSchema), z.looseObject({ automations: z.array(automationSchema) })]),
    );
    const automations = Array.isArray(listed) ? listed : listed.automations;
    return automations.filter((automation) => automation.execution?.env?.AUTO_UPDATE_PLUGIN_ID === this.bb.pluginId);
  }

  private call<T>(method: string, input: Parameters<BbPluginApi["sdk"]["plugins"]["callRpc"]>[0]["input"], outputSchema: z.ZodType<T>): Promise<T> {
    return this.bb.sdk.plugins.callRpc({ pluginId: "automations", method, input, outputSchema });
  }
}
