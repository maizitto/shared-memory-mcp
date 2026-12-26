# Shared Memory plugin

Memory you control for your AI assistants. They look up the facts you approved and propose new ones; nothing is saved
until you approve it yourself.

One install adds three things: a local MCP server, a skill that tells the assistant when to look up and when to propose,
and a session-start hook that loads approved notes. It needs Node.js 22.16 or newer (on 23, 23.11 or newer), available
as `node` on your PATH.

## Install

Claude Code 2.1.275 or later:

    /plugin install shared-memory --marketplace maizitto/shared-memory-mcp

Codex:

    codex plugin marketplace add maizitto/shared-memory-mcp
    codex plugin add shared-memory@maizitto

Codex does not run a new hook until you review it with `/hooks`. Do review it: in our tests without the notes that the
hook loads, Codex did not look in the memory unless asked.

Antigravity, from a clone of the repository:

    agy plugin install ./plugins/shared-memory

## What it starts

The assistant's client runs `node server/bin/shared-memory.mjs serve` from the installed plugin folder, over stdio.
The session-start hook runs the same program with `context`, which only reads. The server code is a copy of the
[repository](https://github.com/maizitto/shared-memory-mcp) sources. The plugin installs no packages.

## Where data is stored

In `~/.shared-memory-mcp` on your computer (`SHARED_MEMORY_HOME` changes the folder). Every assistant that uses this
folder shares the same memory. Removing the plugin does not delete it.

## How to approve

After a proposal the assistant gives you a command. Run it in your own terminal. You can also review at any time with:

    npx -y github:maizitto/shared-memory-mcp review

The plugin gives the assistant no command that approves. Never ask it to run `review`, `set`, `confirm` or `ui`.

## Licence

Apache-2.0, see `LICENSE`, `NOTICE` and `THIRD_PARTY.md` in this folder.
