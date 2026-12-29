# Changelog

## 0.2.0 (bb 0.52.0)

- Tick plugins and command-line tools in a list instead of typing their IDs.
- "All plugins" can have exceptions, also with `bb auto-update on plugins --all --except`.
- `bb auto-update on|off plugins|clis --ids` adds or removes single ones.
- After updating from 0.1.0, choose again what to update: the old choice is not carried over, so nothing updates until you do. Self-update keeps its setting.

## 0.1.0 (bb 0.52.0)

- Automatic updates for plugins, Codex and Claude Code while bb is idle.
- Optional self-update through a script in Automations.
- `bb auto-update` command and an update history in the plugin settings.
