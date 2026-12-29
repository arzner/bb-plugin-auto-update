import type { Choice, Choices } from "./contract.js";
import type { Selection } from "./settings.js";

/** Clicks that are not saved yet, on top of what the server last sent. */
export interface Draft {
  /** Null: not clicked. */
  everyPlugin: boolean | null;
  plugins: Record<string, boolean>;
  clis: Record<string, boolean>;
}
export const NO_CLICKS: Draft = { everyPlugin: null, plugins: {}, clis: {} };

export const isClean = (draft: Draft): boolean =>
  draft.everyPlugin === null && Object.keys(draft.plugins).length + Object.keys(draft.clis).length === 0;

/** What the list shows. A click on "All plugins" sets every plugin; later clicks make exceptions. */
export function withDraft(saved: Choices, draft: Draft): Choices {
  const apply = (rows: Choice[], clicks: Record<string, boolean>, all: boolean | null) => rows.map((row) => ({ ...row, on: clicks[row.id] ?? all ?? row.on }));
  return {
    ...saved,
    everyPlugin: draft.everyPlugin ?? saved.everyPlugin,
    plugins: apply(saved.plugins, draft.plugins, draft.everyPlugin),
    clis: apply(saved.clis, draft.clis, null),
  };
}

export function toSelection(shown: Choices): Selection {
  return {
    everyPlugin: shown.everyPlugin,
    plugins: Object.fromEntries(shown.plugins.map((row) => [row.id, row.on])),
    clis: shown.clis.filter((row) => row.on).map((row) => row.id),
  };
}
