# Agent instructions for bb-plugin-auto-update

A bb plugin (`auto-update`) that installs updates for plugins, Codex and Claude
Code while bb is idle. Read `README.md` first.

## Code

- `src/engine.ts`: hourly check, idle wait, installs, history. Never updates this plugin.
- `src/self-update.ts`: the Automations script that updates this plugin from outside.
- `src/server.ts`: settings, `bb auto-update` command, RPC, the message hold.
- `src/app.tsx`: the picker and the update list in Settings. `src/choices.ts`: what the picker offers. `src/draft.ts`: its unsaved clicks.
- `tools/livecheck.ts`: real updates in two throwaway bbs.

## Rules

- Everything is off by default. An update never installs while a thread runs, except with `run --force`.
- Automations has no public RPC contract: parse its replies loosely and report failures in `status`.
- English only in the repository and on GitHub. No private hostnames, addresses, keys or machine paths.
- One task = one branch = one pull request. The maintainer squash-merges; never push to `main`.
- No AI attribution in commits, pull requests or comments.
- Stage files by path, not with `git add -A`.
- Never install or configure the plugin in the bb that runs you (port `38886`) unless the maintainer asks. The live check refuses that port.

## Checks

```sh
npm test && npm run typecheck && npm run build
node scripts/bundle-inventory.mjs dist/server.js.map --check THIRD_PARTY_NOTICES.md
bb plugin publish --check
npm run livecheck   # tests the last commit, ports 39946-39949
```

CI runs all of them on every pull request. See `docs/RELEASE.md` for releases.
