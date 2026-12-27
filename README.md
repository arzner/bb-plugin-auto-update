# Auto Update for bb

Installs updates for your plugins, Codex and Claude Code while bb is idle, the way bb updates itself. Everything is off until you turn it on.

## How it works

1. Checks for updates every hour.
2. Waits until no thread has run for 15 minutes (configurable).
3. Installs the updates one by one. New messages wait in the queue meanwhile.
4. Records each result and sends a push notification.

## Settings

| Setting | Default | |
| --- | --- | --- |
| Update plugins | Off | Off, only listed plugins, or all plugins |
| Plugins to update | empty | Comma-separated plugin IDs |
| Install major plugin versions | Off | 1.x to 2.x waits for you |
| Update Codex and Claude Code | Off | On every connected machine |
| CLIs to update | `codex, claude-code` | Provider IDs |
| Update this plugin | Off | Adds a daily script to Automations |
| Idle minutes before installing | 15 | 0 to 1440 |
| Notify about results | On | Uses the Push notifications plugin |

## Commands

```sh
bb auto-update status
bb auto-update on plugins --ids my-plugin,other-plugin
bb auto-update on clis
bb auto-update on self
bb auto-update off <plugins|clis|self>
bb auto-update run [--force]
bb auto-update history
```

## Limits

- Plugins run with full access to bb. An automatic update installs code nobody reviewed, so list only plugins you trust.
- bb rolls back a plugin that fails to start. A failed Codex or Claude Code update is not rolled back.
- A version that was rolled back, or failed three times, is skipped until a newer one is released.
- Plugins below 1.0 have no major versions to hold back, so 0.1 to 0.2 installs automatically.
- Built-in plugins update with bb. Turn that on with `bb updates app auto on`.
- The self-update script uses the RPC methods of bb's Automations plugin, which bb does not document. If they change, `bb auto-update status` shows the problem.

## Development

```sh
npm install
npm test
npm run typecheck
npm run build
```

Test in a throwaway bb with its own data directory and ports, not in the bb you work in.
