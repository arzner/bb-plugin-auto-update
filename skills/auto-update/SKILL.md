---
name: auto-update
description: "Configure and diagnose the Auto Update BB plugin (auto-update): automatic updates for installed plugins, Codex and Claude Code, its self-update automation, held-back versions, and the bb auto-update commands."
---

# Auto Update

Installs updates once no thread has run for `idleMinutes` (default 15). Everything is off until the user turns it on.

```sh
bb auto-update status [--json]
bb auto-update history [--json]
bb auto-update run [--force] [--json]
bb auto-update on plugins --ids <id,id>   # adds these; --all: every plugin, also later ones
bb auto-update on clis [--ids <id,id>]    # default: codex,claude-code
bb auto-update off <plugins|clis> [--ids <id,id>]   # after --all, --ids makes exceptions
bb auto-update <on|off> self
bb plugin config auto-update set <allowMajor|idleMinutes|notify> <value>
```

- Turn something on only when the user asks: plugins run with full access, and an automatic update installs code nobody reviewed.
- `run` checks at once and installs as soon as no thread is running. The thread you run it from counts, so the install starts after your turn. `run` covers only the versions it lists. `--force` installs while threads run and retries failed versions; use it only when the user asks.
- While an update installs, new messages wait in the queue with the reason "Installing updates".
- `Not updating` in `status` names the reason: a new major version, a disabled plugin, a version that failed three times or was rolled back, or a CLI bb cannot update.
- A plugin that fails to start is rolled back by bb. A failed CLI update is not rolled back.
- Built-in plugins update with bb itself: `bb updates app auto`.
- `on self` creates a nightly script in the Personal project of Automations. Changing its schedule or pausing it there is fine; turning the setting off deletes it.
