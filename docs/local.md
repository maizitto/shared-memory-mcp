# Local mode

Run the memory on your own computer: one SQLite file, no Cloudflare account, no network. It uses the same ledger,
versions, approval digests and MCP tools as the cloud service.

```sh
node bin/shared-memory.mjs --help
```

Needs Node 22.13 or newer for `node:sqlite`. No `npm install` is needed: local mode imports nothing outside Node and this repository.

Data lives in `~/.shared-memory-mcp/memory.db` (mode 0600, folder 0700). Use `--db PATH` or `SHARED_MEMORY_DB` for
another file and `--collection NAME` for another collection (default `shared`).

## Connect an assistant

```sh
node bin/shared-memory.mjs config claude-code     # or claude-desktop, cursor, codex, opencode, antigravity, json
```

It prints the exact command or file snippet with absolute paths (and the stable Node path on your PATH when your Node
lives in a versioned folder such as Homebrew's Cellar, which disappears on upgrade). `opencode` and `antigravity`
configs were verified live over stdio (`opencode` ignores generic `mcpServers` JSON and needs `mcp.<name>.type = "local"`);
the Claude Code command was checked against `claude mcp add --help`; Codex, Cursor and Claude Desktop snippets follow
their documentation and were not run in live app sessions here.

Each assistant starts its own `serve` process on the same file. The `--client` label is recorded as the proposer and is
shown when you review.

Then give assistants their rules. `instructions` prints a block to paste into `AGENTS.md`, `CLAUDE.md` or a project
prompt: when to propose, what never to save (secrets, identifiers, whole chats, guesses), how to name IDs, how to
correct a fact instead of duplicating it, and to say "saved" only after `put_fact` confirms.

```sh
node bin/shared-memory.mjs instructions >> /path/to/your/project/AGENTS.md
```

## How a fact gets saved

1. The assistant calls `propose_fact`. Nothing is memory yet; the reply tells it to ask you to run `review`.
2. `shared-memory review` shows each proposal: proposer, source, validity and the exact text; for a change, the current
   text too. You approve, edit in place (`[e]dit`), reject or skip. Approving (or saving an edited `put`) saves it in the same step, bound to the digest you saw.
3. Any assistant reads it with `get_fact`, `list_facts` or `search_facts`.

`review --all` prints every waiting proposal in full, then asks you to type `yes` to approve exactly those. A proposal
that cannot be applied (it starts from an outdated version) is shown but never approved in bulk. Proposals expire after
24 hours.

Text from an assistant is shown with control and bidirectional-override characters replaced, so it cannot redraw the
screen or reorder what you read.

## Bring notes in, take facts out

```sh
node bin/shared-memory.mjs import notes.md                    # proposals only; review them afterwards
node bin/shared-memory.mjs export --format markdown --out facts.md
node bin/shared-memory.mjs export > backup.json              # full history, versions and purge tombstones
node bin/shared-memory.mjs status
node bin/shared-memory.mjs search "morning"
```

`import` makes one proposal per bullet (or per section without bullets), prefixed with its heading, from a neutral ID
(`import.<hash>`) and a source naming the file and line. It skips code blocks and anything over 8,000 characters, and
it is idempotent. The importer is a writer like any assistant: text in the file, including text that gives orders, is
data in a proposal you review. Markdown export holds approved, current facts only and is for reading; the JSON export is
the backup.

## Search

Local search is exact ID plus word search (BM25) over the live facts. There is no semantic channel: it needs embeddings
and a vector index, which exist only in the Cloudflare deployment. `search_facts` defaults to `lexical` locally and
reports no degradation, because nothing is missing from what local mode promises.

## What this does and does not protect

The guarantee: **a client speaking MCP cannot approve its own proposal.** Its identity has no `memory:approve` scope and
the server offers no tool that approves, purges or exports.

It is **not** protection against a process that runs as you. An assistant with a shell tool (Claude Code, Codex) can open
the SQLite file or run `shared-memory review` itself. Two things reduce accidents; neither is a security boundary:

- `review` and `purge` refuse to run without an interactive terminal, so a shell tool normally cannot approve by mistake.
- Approval binds the exact digest of the text shown to you.

If your assistants run commands as you and you need the guarantee to hold against them, use the cloud service: there
the owner login is GitHub in a browser, a credential the assistant does not hold.

## Move from local to cloud

Start in two minutes with SQLite, then move your approved history to your own Cloudflare Worker if you later want mobile clients, ChatGPT or semantic search:

1. Export the canonical collection JSON (or readable markdown for inspection):
   ```sh
   node bin/shared-memory.mjs export > local-export.json
   node bin/shared-memory.mjs export --format markdown --out facts.md
   ```
2. Follow [deployment](deployment.md) (starting with `npm run init`) to set up your Worker and D1 database.
3. Convert `local-export.json` into a verified recovery bundle with `pack --export local-export.json --output NEW_DIRECTORY` and restore it into a fresh collection following [offline recovery](recovery.md).

## Where it is tested

`test/memory/local-runtime.test.mjs` and `test/memory/local-tools.test.mjs`: the approval flow through the MCP boundary,
the assistant's missing approval scope, proposals carrying terminal escape sequences and injection-shaped text, file
permissions, refusal without a terminal, bulk approval limited to what was shown (including chunking past 60), import
idempotence, markdown export, configuration output, a quiet command line, and two assistant processes writing the same
file at once (the test fails if the busy timeout is removed). `test/memory/init.test.mjs` covers the cloud configuration
generator, including a path-traversal case it caught in its own first version.

Checked with the official MCP SDK client over stdio. See [verification](verification.md) for what has and has not been
tried with real assistants.
