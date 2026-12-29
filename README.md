# Auto Update for bb

Installs updates for your plugins, Codex and Claude Code while bb is idle, the way bb updates itself. Everything is off until you turn it on.

![Update list with installed, held back and rolled back updates](docs/hero.png)

## Install

```sh
bb plugin install auto-update
```

Then tick what to update in Settings → Auto Update, or use the commands below.

## How it works

1. Checks for updates every hour.
2. Waits until no thread has run for 15 minutes (configurable).
3. Installs the updates one by one. New messages wait in the queue meanwhile.
4. Records each result and sends a push notification.

## What to update

The list in the settings shows every installed plugin that bb does not update itself, and every command-line tool found on your machines. Tick single ones, or tick "All plugins, also ones you install later" and untick the exceptions. Nothing changes until you press **Save**.

## Settings

| Setting | Default | |
| --- | --- | --- |
| Install major plugin versions | Off | 1.x to 2.x waits for you |
| Update this plugin | Off | Adds a nightly script to Automations |
| Idle minutes before installing | 15 | 0 to 1440 |
| Notify about results | On | Uses the Push notifications plugin |

## Screenshots

| Settings | Self-update |
| --- | --- |
| ![Settings](screenshots/settings.png) | ![Automation](screenshots/self-update.png) |

## Commands

```sh
bb auto-update status
bb auto-update on plugins --ids my-plugin,other-plugin
bb auto-update on plugins --all [--except my-plugin]
bb auto-update on clis [--ids codex]
bb auto-update on self
bb auto-update off <plugins|clis> [--ids my-plugin]
bb auto-update off self
bb auto-update run [--force]
bb auto-update history
```

## Limits

- Plugins run with full access to bb. An automatic update installs code nobody reviewed, so tick only plugins you trust.
- Messages sent with **Send now**, edited messages and compaction skip the queue, so they can start a turn during an install. So can a message that other plugins delay for more than a minute, if you set the idle time to 0.
- Messages wait for at most 20 minutes per install, even if it takes longer.
- While bb swaps this plugin for its own new version, nothing holds messages for a moment.
- If the connection to a machine drops during a Codex or Claude Code update, this plugin waits two minutes for the new version, then counts the update as failed.
- bb rolls back a plugin that fails to start. A failed Codex or Claude Code update is not rolled back.
- A version that was rolled back, or failed three times, is skipped until a newer one is released.
- Plugins update within the version range they were installed with. For newer releases outside it, see [Plugin Updates](https://getbb.app/marketplace/plugin-updates).
- Plugins below 1.0 have no major versions to hold back, so 0.1 to 0.2 installs automatically if the range allows it.
- Built-in plugins update with bb. Turn that on with `bb updates app auto on`.
- This plugin can update itself only when it was installed from the marketplace or a git version range, not from a local folder.
- If this plugin runs but no longer answers, its script does not update it. Use `bb plugin update auto-update`.
- The self-update script uses the RPC methods of bb's Automations plugin, which bb does not document. If they change, `bb auto-update status` shows the problem.

## Development

```sh
npm install
npm test
npm run typecheck
npm run build
npm run livecheck
```

`npm run livecheck` runs real updates in two throwaway bbs with their own data directories and ports. See [docs/RELEASE.md](docs/RELEASE.md) for releases and screenshots.
