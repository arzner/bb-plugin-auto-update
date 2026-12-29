import { useCallback, useEffect, useRef, useState } from "react";
import { definePluginApp, useRealtime, useRealtimeConnectionState, useRpc } from "@get-bb/plugin-sdk/app";

import type { Choice, Choices, rpcContract, Status } from "./contract.js";
import { NO_CLICKS, sameSelection, toSelection, withDraft, type Draft } from "./draft.js";
import type { HistoryEntry } from "./engine.js";

const OUTCOMES: Record<HistoryEntry["outcome"], string> = {
  updated: "Updated",
  failed: "Failed",
  "rolled-back": "Rolled back",
  interrupted: "Interrupted",
};

const BUTTON =
  "h-8 rounded-md border border-input px-3 text-xs font-medium hover:bg-state-hover disabled:pointer-events-none disabled:opacity-50";

function Row({ title, detail, side }: { title: string; detail?: string | null; side: string }) {
  return (
    <li className="flex items-start justify-between gap-4 px-3 py-2 text-sm">
      <span className="min-w-0">
        <span className="block">{title}</span>
        {detail ? <span className="block break-words text-xs text-muted-foreground">{detail}</span> : null}
      </span>
      <span className="shrink-0 text-xs text-muted-foreground">{side}</span>
    </li>
  );
}

function CheckRow({ choice, disabled, onChange }: { choice: Choice; disabled: boolean; onChange: (on: boolean) => void }) {
  return (
    <li>
      <label className="flex cursor-pointer items-center gap-3 px-3 py-2 text-sm hover:bg-state-hover">
        <input type="checkbox" className="size-4 shrink-0 accent-foreground" checked={choice.on} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />
        <span className="min-w-0 flex-1 truncate">{choice.name}</span>
        <span className="shrink-0 text-xs text-muted-foreground">{choice.detail}</span>
      </label>
    </li>
  );
}

function Picker() {
  const rpc = useRpc<typeof rpcContract>();
  const connection = useRealtimeConnectionState();
  const [saved, setSaved] = useState<Choices | null>(null);
  const [draft, setDraft] = useState<Draft>(NO_CLICKS);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const latest = useRef(0);
  const load = useCallback(async () => {
    const request = ++latest.current;
    try {
      const next = await rpc.call("choices");
      if (request !== latest.current) return null;
      setSaved(next);
      setError(null);
      return next;
    } catch (cause) {
      if (request === latest.current) setError(cause instanceof Error ? cause.message : String(cause));
      return null;
    }
  }, [rpc]);
  // Also after a lost connection: bb does not repeat the signals missed meanwhile.
  useEffect(() => void load(), [load, connection]);
  useRealtime("changed", () => void load());

  if (saved === null) return <p className="text-sm text-muted-foreground">{error ?? "Loading…"}</p>;
  const shown = withDraft(saved, draft);
  const clean = sameSelection(toSelection(saved), toSelection(shown));
  // Clicks that cancel each other out must not hide a later change from elsewhere.
  if (clean && draft !== NO_CLICKS && !saving) setDraft(NO_CLICKS);
  const all: Choice = { id: "", name: "All plugins, also ones you install later", detail: "", on: shown.everyPlugin };

  async function save() {
    setSaving(true);
    try {
      await rpc.call("save", toSelection(shown));
      latest.current += 1; // An answer from before the save is outdated.
      setSaved(shown);
      setDraft(NO_CLICKS);
      await load();
    } catch (cause) {
      // Only the answer may be lost: then the server already has this choice.
      const now = await load();
      if (now === null || !sameSelection(toSelection(now), toSelection(shown))) {
        setError(`Could not confirm that the choice was saved: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-4">
      {[...shown.problems, ...(error === null ? [] : [error])].map((problem) => (
        <p key={problem} role="alert" className="break-words text-sm text-destructive">
          {problem}
        </p>
      ))}
      <div className="space-y-2">
        <h4 className="text-sm font-medium">Plugins</h4>
        <ul className="divide-y divide-border rounded-md border border-border">
          <CheckRow choice={all} disabled={saving} onChange={(on) => setDraft({ ...draft, everyPlugin: on, plugins: {} })} />
          {shown.plugins.map((plugin) => (
            <CheckRow key={plugin.id} choice={plugin} disabled={saving} onChange={(on) => setDraft({ ...draft, plugins: { ...draft.plugins, [plugin.id]: on } })} />
          ))}
        </ul>
        <p className="text-xs text-muted-foreground">
          Plugins run with full access to bb, so an automatic update installs new code without a review. Built-in plugins update with bb.
        </p>
      </div>
      <div className="space-y-2">
        <h4 className="text-sm font-medium">Command-line tools</h4>
        <ul className="divide-y divide-border rounded-md border border-border">
          {shown.clis.map((cli) => (
            <CheckRow key={cli.id} choice={cli} disabled={saving} onChange={(on) => setDraft({ ...draft, clis: { ...draft.clis, [cli.id]: on } })} />
          ))}
          {shown.clis.length === 0 ? <Row title="None found on the connected machines" side="" /> : null}
        </ul>
        <p className="text-xs text-muted-foreground">
          Runs each tool's own update command on every connected machine. A failed update is not rolled back.
        </p>
      </div>
      <div className="flex items-center gap-2">
        <button type="button" className={BUTTON} disabled={clean || saving} onClick={() => void save()}>
          {saving ? "Saving…" : "Save"}
        </button>
        <button type="button" className={BUTTON} disabled={clean || saving} onClick={() => setDraft(NO_CLICKS)}>
          Undo
        </button>
        {clean ? null : <span className="text-xs text-muted-foreground">Not saved yet</span>}
      </div>
    </div>
  );
}

function Updates() {
  const rpc = useRpc<typeof rpcContract>();
  const [data, setData] = useState<{ status: Status; history: HistoryEntry[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);

  const latest = useRef(0);
  const load = useCallback(async () => {
    const request = ++latest.current;
    try {
      const next = await rpc.call("status");
      // A slow, older answer must not replace a newer one.
      if (request !== latest.current) return;
      setData(next);
      setError(null);
    } catch (cause) {
      if (request !== latest.current) return;
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [rpc]);
  useEffect(() => void load(), [load]);
  useRealtime("changed", () => void load());

  async function act(work: () => Promise<unknown>) {
    setChecking(true);
    try {
      await work();
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setChecking(false);
    }
  }

  if (data === null) return <p className="text-sm text-muted-foreground">{error ?? "Loading…"}</p>;
  const { status, history } = data;
  const problems = [...status.problems, ...(status.self.problem === null ? [] : [status.self.problem]), ...(error === null ? [] : [error])];
  const change = (update: { name: string; from: string; to: string }) => `${update.name} ${update.from} → ${update.to}`;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={BUTTON} disabled={checking} onClick={() => void act(() => rpc.call("check"))}>
          {checking ? "Checking…" : "Check now"}
        </button>
        <button type="button" className={BUTTON} disabled={checking || status.pending.length === 0} onClick={() => void act(() => rpc.call("install", { versions: status.pending.map((update) => `${update.key}@${update.version}`) }))}>
          Install when threads finish
        </button>
        <span className="text-xs text-muted-foreground">
          {status.lastCheckAt === null ? "Not checked yet" : `Checked ${new Date(status.lastCheckAt).toLocaleString()}`}
        </span>
      </div>
      {problems.map((problem) => (
        <p key={problem} role="alert" className="break-words text-sm text-destructive">
          {problem}
        </p>
      ))}
      <ul className="divide-y divide-border rounded-md border border-border">
        {status.installing !== null ? <Row title={change(status.installing)} side="Installing" /> : null}
        {status.pending.map((update) => (
          <Row key={update.key} title={change(update)} side="Waiting" />
        ))}
        {status.held.map((update) => (
          <Row key={update.key} title={change(update)} detail={update.reason} side="Not updating" />
        ))}
        {history.map((entry) => (
          <Row
            key={`${entry.at}-${entry.name}`}
            title={change(entry)}
            detail={entry.detail}
            side={`${OUTCOMES[entry.outcome]} · ${new Date(entry.at).toLocaleString()}`}
          />
        ))}
        {status.installing === null && status.pending.length + status.held.length + history.length === 0 ? (
          <Row title="No updates yet" side="" />
        ) : null}
      </ul>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.settingsSection({ id: "picker", title: "What to update", component: Picker });
  app.slots.settingsSection({ id: "updates", title: "Updates", component: Updates });
});
