// The plugin cannot rescue itself from a release that loads but no longer
// updates, so its own updates run outside it: a script in bb's Automations
// that calls the bb CLI at night.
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
const ID_KEY = "self-update-automation";

/**
 * Runs with node as a module or a script, so it uses neither import nor
 * require. When it cannot tell, it does nothing and says why. `bb plugin
 * update` takes no expected version, so a release that appears between the
 * check and the update is installed instead.
 */
export const SELF_UPDATE_SCRIPT = `// Created by the Auto Update plugin. Turn off "Update this plugin" in its settings to remove it.
const { execFileSync } = process.getBuiltinModule("node:child_process");
const fs = process.getBuiltinModule("node:fs");
const id = process.env.AUTO_UPDATE_PLUGIN_ID;
const bb = (...args) =>
  execFileSync(process.env.BB_CLI || "bb", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
const json = (...args) => JSON.parse(bb(...args, "--json"));
const removeAutomation = () => bb("automation", "delete", process.env.BB_AUTOMATION_ID, "--project", process.env.BB_PROJECT_ID, "--yes");
const major = (label) => Number(/^v?(\\d+)\\.\\d+\\.\\d+/.exec(label)?.[1] ?? NaN);
// One attempt per version and day. All script automations share the working directory, hence the own folder.
const DIR = "auto-update-plugin";
const FILE = DIR + "/attempts.json";
const readAttempts = (version) => {
  try {
    const attempts = JSON.parse(fs.readFileSync(FILE, "utf8"));
    if (attempts.version === version) return attempts;
  } catch {}
  return { version, days: [], error: null };
};
const writeAttempts = (attempts) => {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(attempts));
};

/** Why the update has to wait, or null. The plugin decides and holds new messages, unless it does not run at all. */
function waitFor(plugin, from, to) {
  if (plugin.status === "running") {
    const answer = json("auto-update", "prepare-self-update", "--from", from, "--to", to);
    if (answer.ready === true) return null;
    return typeof answer.reason === "string" ? answer.reason : "unexpected answer from the plugin";
  }
  const running = json("updates", "status").appUpdate?.runningThreadCount;
  if (typeof running !== "number") return "bb did not say how many threads run";
  return running > 0 ? running + " thread(s) running" : null;
}

function main() {
  const plugins = json("plugin", "list").plugins;
  if (!Array.isArray(plugins) || plugins.length === 0 || !plugins.every((entry) => typeof entry.id === "string")) throw new Error("unexpected plugin list from bb");
  const plugin = plugins.find((entry) => entry.id === id);
  if (!plugin) {
    console.log(id + " is no longer installed; deleting this automation.");
    return removeAutomation();
  }
  if (!plugin.enabled) return;
  const checked = json("plugin", "outdated");
  const entry = (Array.isArray(checked) ? checked : checked.results).find((result) => result.id === id);
  if (entry?.outcome === "unavailable") throw new Error(entry.detail ?? "could not check for updates");
  if (entry?.outcome !== "update-available") return;
  const next = entry.candidate;
  if (plugin.updateState?.lastFailure?.version === next.version) return;
  if (process.env.AUTO_UPDATE_ALLOW_MAJOR !== "1" && !(major(next.label) <= major(entry.installed.label))) return console.log("Not updating to " + next.label + ": new major version");
  const attempts = readAttempts(next.version);
  const today = new Date().toISOString().slice(0, 10);
  if (attempts.days.includes(today) || attempts.days.length >= 3) {
    // Failing again keeps the reason visible in Automations and in the plugin's status.
    if (attempts.error) throw new Error("Update to " + next.label + " failed: " + attempts.error);
    return console.log("Not updating to " + next.label + ": already tried");
  }
  const reason = waitFor(plugin, entry.installed.label, next.label);
  if (reason !== null) return console.log("Not updating now: " + reason);
  attempts.days.push(today);
  writeAttempts(attempts);
  try {
    console.log(bb("plugin", "update", id, "--yes").trim());
  } catch (error) {
    attempts.error = String(error.stderr || error.message).trim().slice(-500);
    writeAttempts(attempts);
    throw error;
  }
}
main();
`;

const automationSchema = z.looseObject({
  id: z.string(),
  name: z.string().optional(),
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
  sync(getSettings: () => Promise<{ selfUpdate: boolean; allowMajor: boolean }>): Promise<boolean> {
    const run = this.queue.then(async () => {
      try {
        await this.apply(await getSettings());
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

  /** With the setting off, only a failed removal is worth telling. */
  async status(on: boolean): Promise<SelfUpdateStatus> {
    const problem = (await this.bb.storage.kv.get<string>(ERROR_KEY)) ?? null;
    if (!on) return { automationId: null, enabled: false, problem };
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
    if (!settings.selfUpdate) {
      await this.bb.storage.kv.delete(ID_KEY);
      return;
    }

    const env = {
      AUTO_UPDATE_PLUGIN_ID: this.bb.pluginId,
      AUTO_UPDATE_ALLOW_MAJOR: settings.allowMajor ? "1" : "0",
      AUTO_UPDATE_SCRIPT: createHash("sha256").update(SELF_UPDATE_SCRIPT).digest("hex").slice(0, 16),
    };
    const script = { script: SELF_UPDATE_SCRIPT, interpreter: "node", timeoutMs: 10 * 60_000, env };
    if (current === undefined) {
      const created = await this.call(
        "automations_create",
        {
          projectId: PROJECT_ID,
          name: AUTOMATION_NAME,
          enabled: true,
          trigger: { triggerType: "schedule", cron: "23 2-6 * * *", timezone: Intl.DateTimeFormat().resolvedOptions().timeZone },
          execution: { mode: "script", ...script, workingDirectory: { type: "automation-storage" } },
          origin: "app",
        },
        automationSchema,
      );
      await this.bb.storage.kv.set(ID_KEY, created.id);
      return;
    }
    await this.bb.storage.kv.set(ID_KEY, current.id);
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
    const known = await this.bb.storage.kv.get<string>(ID_KEY);
    const named = automations.filter((automation) => automation.id !== known && automation.name === AUTOMATION_NAME);
    // Without the marker it is unclear whose script this is: neither delete it nor add another.
    if (named.some((automation) => automation.execution?.env === undefined)) {
      throw new Error(`Automations did not say who created "${AUTOMATION_NAME}"; check it on the Automations page`);
    }
    return [
      ...automations.filter((automation) => automation.id === known),
      ...named.filter((automation) => automation.execution?.env?.AUTO_UPDATE_PLUGIN_ID === this.bb.pluginId),
    ];
  }

  private call<T>(method: string, input: Parameters<BbPluginApi["sdk"]["plugins"]["callRpc"]>[0]["input"], outputSchema: z.ZodType<T>): Promise<T> {
    return this.bb.sdk.plugins.callRpc({ pluginId: "automations", method, input, outputSchema });
  }
}
