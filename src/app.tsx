import { useCallback, useEffect, useRef, useState } from "react";
import { definePluginApp, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";

import type { rpcContract, Status } from "./contract.js";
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
  app.slots.settingsSection({ id: "updates", title: "Updates", component: Updates });
});
