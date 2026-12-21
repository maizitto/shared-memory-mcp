# Local mode

Run the memory on your own computer: one SQLite file, no Cloudflare account, no network. It uses the same ledger,
versions, approval digests and MCP tools as the cloud service.

```sh
node bin/shared-memory.mjs --help
```

Cloning does not put `shared-memory` on your `PATH`. Where this page writes `shared-memory <command>`, run
`node bin/shared-memory.mjs <command>` from the clone. `--help` prints a short summary; `--help --all` prints every command and option.

Needs Node 22.16+ (22.x), 23.11+ (23.x) or 24+ for `node:sqlite`. Zero runtime npm dependencies: local mode imports nothing outside Node and this repository.

Data lives in `~/.shared-memory-mcp/memory.db` (mode 0600, folder 0700). Use `--db PATH` or `SHARED_MEMORY_DB` for
another file and `--collection NAME` (or comma-separated names like `--collection shared,project`, up to 8) for other collections (default `shared`). When `--collection` is omitted, `review`, `status`, `facts`, and `search` automatically discover every collection that already has facts or waiting proposals in the file. The eight-collection limit applies to explicit lists and assistant grants. Owner commands can discover more collections in the same file. Search lists exact IDs first, then interleaves matches by rank across collections.

## Connect an assistant

```sh
node bin/shared-memory.mjs config claude-code     # or claude-desktop, cursor, codex, opencode, antigravity, json
```

`config` also works without cloning: `npx -y github:maizitto/shared-memory-mcp config claude-code`. The package is
not published on npm.

It prints the exact command or file snippet with absolute paths (and the stable Node path on your PATH when your Node
lives in a versioned folder such as Homebrew's Cellar, which disappears on upgrade). `opencode` and `antigravity`
configs were verified live over stdio (`opencode` ignores generic `mcpServers` JSON and needs `mcp.<name>.type = "local"`);
the Claude Code command was checked against `claude mcp add --help`; Claude Code and Codex later passed a [local handoff](verification.md); Cursor and Claude Desktop snippets follow
their documentation and were not run in live app sessions here.

For Claude Code there is also an optional `SessionStart` hook that loads approved notes when a session starts:

```sh
node bin/shared-memory.mjs config claude-code-hook
```

It only prints the configuration; you decide whether to add it.

Each assistant starts its own `serve` process on the same file. The `--client` label is recorded as the proposer and is
shown when you review.

Then give assistants their rules. `instructions` prints a block to paste into `AGENTS.md`, `CLAUDE.md` or a project
prompt: when to propose, what never to save (secrets, identifiers, whole chats, guesses), how to name IDs, how to
correct a fact instead of duplicating it, and to say "saved" only after `put_fact` confirms.

```sh
node bin/shared-memory.mjs instructions >> /path/to/your/project/AGENTS.md
```

## Local trust anchors and path permissions (0.9.2)

For a file-backed database, `serve` coordinates local trust anchors with attestation. Anchor checks require a safe local hierarchy: the database path and keystore path, including every ancestor, must be owned by you or root and must not be group/other writable without the sticky bit (for example `0755` or `0700`, not `0775`); an existing `--keys-dir` must have mode `0700`; the database file must be owned by you and not group/other writable; SQLite sidecars follow the same rule. By default the database is created `0600` and the keystore `0700`.

- **Safe paths:** behavior is unchanged. Anchors are loaded and projected in `advisory`/`strict`; `off` never promotes an anchor.
- **Effective `off`** (explicit `--attestation off` / `SHARED_MEMORY_ATTESTATION=off`, or the default when no keys or attestations are configured): if anchor checks are the only obstacle (an unsafe path such as a `0775` ancestor or a `0755` keys folder, or a platform without `process.geteuid`), `serve` starts without anchors, prints a warning on stderr naming the path and expected requirement, and keeps stdout JSON-RPC only. `trusted_anchored` can never be true.
- **`advisory` / `strict`** (explicit, or the default when keys/attestations exist): `serve` refuses fail-closed with `ANCHOR_INSECURE_PATH` (or `ANCHOR_PLATFORM_UNSUPPORTED`) and prints the offending path and requirement on stderr.
- **`serve --no-anchors`** explicitly starts without anchors in any attestation mode, with a warning on stderr. It is never a silent fallback. `keys anchor` and `keys anchor-status` remain fail-closed and unchanged.
- **Windows:** the local server, search, import and printed commands are tested in CI on Node 24. Studio, signing, live clients and the `npx` setup are not tested there.
- **Windows:** local anchors are unsupported (no POSIX `geteuid`): `off` or `--no-anchors` start with a warning; `advisory`/`strict` refuse.

When signing is off, local trust information is shown in a compact form.

See [local trust anchors](trust-anchors.md) for the full contract and limits.

## How a fact gets saved

1. The assistant calls `propose_fact`. Nothing is memory yet; the reply tells it to ask you to run `review`, and gives the
   full command you can paste into a terminal.
2. `shared-memory review` shows each proposal: proposer, source, validity and the exact text; for a change, the current
   text too. You approve, edit (`[e]dit` opens `$VISUAL` / `$EDITOR` for multi-line edits when set, or prompts in the terminal), reject or skip. Approving (or saving an edited `put`) saves it in the same step, bound to the digest you saw.
3. Any assistant reads it with `get_fact`, `list_facts`, `search_facts`, or the MCP resources (`memory://<collection>` and `memory://<collection>/<fact_id>`).

For an ephemeral browser UI on your machine, run `shared-memory review --web` (add `--no-open` to print the loopback URL without launching a browser). It binds strictly to `127.0.0.1` on an ephemeral port with a single-use bootstrap link, an `HttpOnly; SameSite=Strict` cookie, a dynamic CSP hash, and `Origin` + CSRF checks on every action, and shuts down after 15 minutes of inactivity. To stop it immediately, click **Done (close server)** or press Ctrl+C in the terminal. Closing the tab alone leaves the server running until timeout.

`review --all` prints every waiting proposal in full, then asks you to type `yes` to approve exactly those. A proposal
that cannot be applied (it starts from an outdated version) is shown but never approved in bulk. Local proposals expire after
7 days (168 hours), giving you time to batch review across sessions or large markdown imports.

You can also write or inspect facts directly from your terminal:

```sh
node bin/shared-memory.mjs set project.timezone "Europe/Rome (CET)" --source "owner terminal"
node bin/shared-memory.mjs history project.timezone
```

`set` requires an interactive terminal and creates a versioned, source-tagged fact (or updates an existing one to the next version). `history` prints every saved version in chronological order.

Text from an assistant is shown with control and bidirectional-override characters replaced, so it cannot redraw the
screen or reorder what you read.

## MCP Resources and Prompts

Besides the seven core tools (`propose_fact`, `put_fact`, `delete_fact`, `get_fact`, `list_facts`, `get_memory_changes`, `search_facts`), the MCP server exposes:

- **Resources (`resources/list`, `resources/read`):**
  - `memory://<collection>` returns a Markdown view of all current approved facts in that collection.
  - `memory://<collection>/<fact_id>` (via `resources/templates/list`) returns the canonical JSON of one fact.
- **Prompts (`prompts/list`, `prompts/get`):**
  - `memory-context` returns up to 50 current facts, or up to 10 search candidates for a `topic` of 2–500 characters. It encodes the fields as JSON inside `<shared_memory_data>` and escapes markup delimiters. Clients should treat all values as untrusted data.
  - `propose-memory` (required `note`, optional `collection`) guides an assistant to check for existing versions and skip secrets before calling `propose_fact`.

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

### Notes that notice when the project changed

Opt-in, for one project at a time:

```sh
node bin/shared-memory.mjs import /path/to/aurora/CLAUDE.md --collection aurora --workspace /path/to/aurora
node bin/shared-memory.mjs review --collection aurora
node bin/shared-memory.mjs config claude-code-hook --collection aurora --workspace /path/to/aurora
```

`import --workspace` attaches evidence (`file_exists` witnesses, shown in review) only when it is true at import time:

- The note names exactly one of `pnpm`, `yarn`, `npm` or `bun`, contains no negation or comparison (such as never, not,
  don't, instead of, rather than, avoid, non, mai, invece, evita), and that manager's lockfile is at the workspace root
  while no other manager's lockfile is. `package.json` is not read.
- A path in backticks is an existing regular file inside the workspace (at most 4 per note). Globs, URLs, commands,
  absolute paths, `..` and symlinks leaving the workspace are skipped.

The output says how many proposals carry evidence. Re-importing is safe: a note already approved without evidence gets one update proposal that
adds it; approved evidence, owner edits and deletions are never replaced, only reported; a waiting proposal that
differs must be rejected first.

`context --workspace <dir>` checks the evidence of the facts it includes and appends a warning for each file that is
gone (fact ID, version, path: "the project may have changed: check before relying on this"). Evidence that cannot be
checked is listed as "not checked". Facts are never changed or hidden, but warnings count against `--budget`, so fewer
facts may fit.

Editing a fact's text with `set`, the review editor or Studio keeps its evidence, so the warning stays even when the new
text is right. To clear it, approve an update from an assistant (`propose_fact`) that carries no `witnesses`, then review it.

The hook writes the workspace as an absolute path; add it to that project's `.claude/settings.json`.
Use one collection per project: paths are relative to one folder, so a shared collection gives false warnings.

Limits: this looks only at lockfiles and at files that exist. It does not understand what a note means, a file that
still exists says nothing about its content, no warning is not proof that a note is current, and the warnings are
advisory only.

## Search

Out of the box, local search is exact ID plus word search (BM25) over the live facts, so `search_facts` defaults to `lexical` with no model required. If strict word matching finds nothing, up to three results that match only some of the words are returned, marked as partial: check them before relying on them. Word search does not handle paraphrases or other languages well; embeddings help with both.

If you run [Ollama](https://ollama.com) locally, you can opt into local semantic and hybrid (RRF) search with zero npm dependencies:

```sh
node bin/shared-memory.mjs config claude-code --ollama bge-m3
node bin/shared-memory.mjs reindex --ollama bge-m3
node bin/shared-memory.mjs search "what is the preferred schedule?" --ollama bge-m3
```

Embeddings are stored locally in the same SQLite database (`local_memory_vectors`), defaulting to loopback Ollama (`http://127.0.0.1:11434`, configurable with `--ollama-host`; non-loopback hosts require `--allow-remote-ollama`). When Ollama is enabled and reachable, `search_facts` runs in `hybrid` mode and automatically indexes new approved facts on demand; if Ollama is stopped, queries degrade cleanly to BM25 (`method: "lexical"`, `degraded: true`) while exact lookups and proposals keep working.

Each Ollama request times out after 10 seconds. Redirects are refused. MCP searches index only the requested collection after checking access and looking for an exact ID. A second client that encounters an active indexing job can fall back to BM25 while that job finishes.

A change in vector dimensions or in the model digest reported by `/api/tags` triggers a refresh. If a compatible server omits the digest and you replace a model without changing its name or dimensions, run `shared-memory reindex --ollama <model>` to rebuild all discovered collections. Add `--collection <name>` to limit the rebuild. The command exits with an error if indexing remains incomplete.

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

`test/memory/local-runtime.test.mjs`, `test/memory/local-tools.test.mjs`, `test/memory/local-web-review.test.mjs`, and `test/memory/local-ollama.test.mjs`: the approval flow through the MCP boundary (including resources and prompts over the official stdio client), multi-collection configuration and auto-discovery, 7-day local proposal TTL, owner `set`/`history`, `$EDITOR` multi-line edits, ephemeral `127.0.0.1` web review with CSRF/Origin/CSP protections, optional Ollama hybrid retrieval and offline degradation with real precomputed fixture vectors over mocked HTTP, file permissions, terminal refusal, and concurrent stdio writers. `test/memory/init.test.mjs` covers the cloud configuration generator, including a path-traversal case it caught in its own first version.

Checked with the official MCP SDK client over stdio. See [verification](verification.md) for what has and has not been
tried with real assistants.

## Memory Studio (0.8.0)

`shared-memory ui` starts the same kind of ephemeral loopback server as `review --web`, with a full interface for browsing, reviewing, importing and exporting, plus a header theme selector (`System` / `Light` / `Dark`). Details, limits and evidence: [Memory Studio](studio.md) ([italiano](studio.it.md)).

On macOS, the same local Studio can be packaged as an optional self-contained SwiftUI + WKWebView app and DMG with `node scripts/build-macos-app.mjs` (bundled official Node.js, local ad hoc signature, not notarized): see the [macOS app guide](macos-app.md) ([italiano](macos-app.it.md)).

## Living memory (0.7.0)

`shared-memory doctor` (read-only health check), `changes --since 7d` / `--cursor`, `context [--topic T] --budget N`, advisory
`suggestions` on proposals and the `budget` argument of the `memory-context` prompt are described in
[Living memory](living-memory.md), with their limits and an eval.
