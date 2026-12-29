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

/** Keeps only choices that differ from `everyPlugin`, in a fixed order, so equal selections compare equal. */
export function normalize({ everyPlugin, plugins, clis }: Selection): Selection {
  const exceptions = Object.entries(plugins).filter(([, on]) => on !== everyPlugin);
  return { everyPlugin, plugins: Object.fromEntries(exceptions.sort(([a], [b]) => (a < b ? -1 : 1))), clis: [...new Set(clis)].sort() };
}

export const sameSelection = (one: Selection, other: Selection): boolean => JSON.stringify(normalize(one)) === JSON.stringify(normalize(other));

/** A row that went away after the click stays, or the click would be lost. */
function apply(rows: Choice[], clicks: Record<string, boolean>, all: boolean | null): Choice[] {
  const gone = Object.keys(clicks).filter((id) => !rows.some((row) => row.id === id));
  return [...rows, ...gone.map((id) => ({ id, name: id, detail: "no longer found", on: false }))].map((row) => ({
    ...row,
    on: Object.hasOwn(clicks, row.id) ? clicks[row.id]! : (all ?? row.on),
  }));
}

/** What the list shows. A click on "All plugins" sets every plugin; later clicks make exceptions. */
export function withDraft(saved: Choices, draft: Draft): Choices {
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
