# Local mode

Run the memory on your own computer: one SQLite file, no Cloudflare account, no network.
It uses the same ledger, versions, approval digests and MCP tools as the cloud service.

```sh
node bin/shared-memory.mjs serve --client claude-code     # MCP over stdio
node bin/shared-memory.mjs review                         # approve or reject, in your terminal
node bin/shared-memory.mjs facts                          # list approved facts
```

Requires Node 22.13 or newer (checked on 22.22.2; the `--experimental-sqlite` flag is not needed there).
The data lives in `~/.shared-memory-mcp/memory.db` (mode 0600, directory 0700). Set `--db PATH` or
`SHARED_MEMORY_DB` to change it, `--collection NAME` for another collection (default `shared`).

## Connect an assistant

Each assistant starts its own `serve` process on the same file. Give each a different `--client` label: the
label is recorded as the proposer and shown when you review.

```sh
claude mcp add shared-memory -- node /path/to/shared-memory-mcp/bin/shared-memory.mjs serve --client claude-code
```

For clients configured with JSON:

```json
{ "mcpServers": { "shared-memory": {
  "command": "node",
  "args": ["/path/to/shared-memory-mcp/bin/shared-memory.mjs", "serve", "--client", "my-assistant"]
} } }
```

## How a fact gets saved

1. The assistant calls `propose_fact`. Nothing is stored as memory; the reply tells it to ask you to run `review`.
2. You run `shared-memory review`. For each proposal you see the exact text, its source, who proposed it and,
   for a change, the current text. You approve, reject or skip. Approving saves it in the same step.
3. Any assistant can then read it with `get_fact`, `list_facts` or `search_facts`.

Text from an assistant is shown with control characters replaced, so it cannot redraw the review screen.

## Search

Local search is exact ID plus word search (BM25) over the live facts. There is no semantic channel: it needs
embeddings and a vector index, which exist only in the Cloudflare deployment. `search_facts` defaults to
`lexical` and reports no degradation, because nothing is missing from what local mode promises.

## What this does and does not protect

The guarantee is: **a client speaking MCP cannot approve its own proposal.** The assistant's identity has no
`memory:approve` scope and the server offers no tool that approves, purges or exports.

It is **not** protection against a process that runs as you. An assistant with a shell tool (Claude Code, Codex)
can open the same SQLite file or run `shared-memory review` itself. Two things reduce accidents, neither is a
security boundary:

- `review` and `purge` refuse to run without an interactive terminal, so a shell tool normally cannot approve
  by mistake.
- Approval binds the exact digest of the text shown to you.

If your assistants run commands as you and you need the guarantee to hold against them, use the cloud service:
there the owner login is GitHub in a browser, a credential the assistant does not hold.

## Where it is tested

`test/memory/local-runtime.test.mjs`: the approval flow through the MCP boundary, the assistant's missing approval
scope, a proposal that tries terminal escape sequences, file permissions, refusal without a terminal, a reopen,
and two assistant processes writing the same file at once (the test fails if the busy timeout is removed).
It is not tested against real assistants yet.
