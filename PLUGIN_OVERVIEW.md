## What you get

- **Plugins** update by themselves: all of them, or only the ones you tick in a list.
- **Codex and Claude Code** update on every connected machine, with their own update commands.
- **Auto Update itself** can update through a nightly script in Automations.
- A list of what was installed, what is waiting and what is held back, with the reason.
- A push notification after updates.

Everything is off until you turn it on.

## How it works

It checks every hour and installs once no thread has run for 15 minutes. New messages wait in the queue during an install.

New major versions wait for you. bb rolls back a plugin version that fails to start, and Auto Update does not try that version again.

## Before you turn it on

- Plugins run with full access to bb. An automatic update installs code nobody reviewed, so choose only plugins you trust.
- A failed Codex or Claude Code update is not rolled back.
- Plugins update within the version range they were installed with. Below 1.0 there are no major versions to hold back.
- Requires bb 0.52 or newer.

Source and settings: https://github.com/arzner/bb-plugin-auto-update
