# Local mode

Run the memory on your own computer: one SQLite file, no Cloudflare account, no network in use. It uses the same ledger,
versions, approval digests and MCP tools as the cloud service. The one download is optional: the
[built-in model](#search-by-meaning-with-the-built-in-model) for search by meaning.

```sh
node bin/shared-memory.mjs --help
```

Cloning does not put `shared-memory` on your `PATH`. Where this page writes `shared-memory <command>`, run
`node bin/shared-memory.mjs <command>` from the clone. `--help` prints a short summary; `--help --all` prints every command and option.

Needs Node 22.16+ (22.x), 23.11+ (23.x) or 24+ for `node:sqlite`. Zero runtime npm dependencies: local mode imports nothing outside Node and this repository, unless you switch on the
built-in model, which adds three pinned runtime files (and two model files) that it downloads itself.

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

For Google Antigravity (`agy`), `config antigravity-hook` prints a `SessionStart` snippet in the JSON format Antigravity reads (handlers run `context --hook antigravity`, wrapping stdout in one `{"injectSteps":[{"systemMessage":{"systemMessage":"..."}}]}` line):

```sh
node bin/shared-memory.mjs config antigravity-hook
```

Paste it into `~/.gemini/config/hooks.json` (all projects) or `.agents/hooks.json` (one project), merging the `"shared-memory"` key if other hooks are already there.

For Codex CLI, `config codex-hook` prints a `SessionStart` snippet for `~/.codex/hooks.json` (all projects) or `.codex/hooks.json` in a trusted project (handlers run `context --hook codex`, which wraps stdout in one JSON line with `hookSpecificOutput.additionalContext`):

```sh
node bin/shared-memory.mjs config codex-hook
```

Codex skips a new or changed hook, with no visible warning, until you review it with `/hooks` in Codex.

All three commands only print the configuration; you decide whether to add it.

Limits for the Antigravity hook: resuming a conversation does not reload it; start a new conversation to see newer facts. Hook failures are logged and ignored by Antigravity.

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

With [in-chat review](#in-chat-review) switched on, a short proposal can also be approved or rejected in a dialog of
the MCP client, without step 2.

For an ephemeral browser UI on your machine, run `shared-memory review --web` (add `--no-open` to print the loopback URL without launching a browser). It binds strictly to `127.0.0.1` on an ephemeral port with a single-use bootstrap link, an `HttpOnly; SameSite=Strict` cookie, a dynamic CSP hash, and `Origin` + CSRF checks on every action, and shuts down after 15 minutes of inactivity. To stop it immediately, click **Done (close server)** or press Ctrl+C in the terminal. Closing the tab alone leaves the server running until timeout.

`review --all` prints every waiting proposal in full, then asks you to type `yes` to approve exactly those. A proposal
that cannot be applied (it starts from an outdated version) is shown but never approved in bulk. Local proposals expire after
7 days (168 hours), giving you time to batch review across sessions or large markdown imports.

### In-chat review

Off by default, local only. Switch it on or off for one database (all its collections) from a terminal:

```sh
node bin/shared-memory.mjs review --in-chat on     # explains the limits and asks you to type yes
node bin/shared-memory.mjs review --in-chat off
```

When an assistant then proposes a short fact and its MCP client supports elicitation forms (MCP 2025-06-18), the
client shows a dialog with the fact ID, collection, version, text, the text it replaces, the source and the proposer.
Dates are not shown. You approve, reject (with an optional reason of up to 300 characters) or leave it. The assistant
gets the result with the answer to `propose_fact`.

Anything other than a clear choice saves and rejects nothing, and the proposal waits for the normal review. That
includes closing the dialog, leaving it for 5 minutes, or approving with text in the reason box. If the fact changed
while the dialog was open, nothing is saved either; the normal review may then show that the proposal can no longer be
applied. If the write itself fails after you approve (for example, the collection is full), the proposal is removed
and has to be proposed again.

No dialog appears, and you review as before, when:

- the proposal is a deletion;
- the text is long or has a line break. The whole message, including the ID and source lines, must fit in four lines
  of 70 columns: about two short lines for a new fact, about one each for the old and new text of an update. Letters
  other than Latin, Greek and Cyrillic, and symbols outside Latin-1 (common dashes and quotes aside), count as two
  columns;
- the text, source or proposer name has unusual characters: double spaces, right-to-left or invisible characters, or
  letters outside the Latin, Greek, Cyrillic, Chinese, Japanese and Korean scripts;
- the proposal has links to other facts, evidence checks or an expiry, or the assistant chose its dates; or it updates
  a fact that has links, evidence checks or an expiry;
- it resembles or conflicts with a saved fact, matches a previously rejected proposal or a waiting one, or another
  proposal is open for the same fact ID;
- it repeats an earlier request instead of creating a new proposal;
- signing is configured for the database or keys directory, or attestation is not `off`. `--in-chat on` is refused
  then, and keys added later stop the dialogs (`status` then shows in-chat review as
  `on, but inactive`);
- the same server process already has a dialog open, or a dialog was dismissed, left unanswered or unclear, or a save
  from one failed, less than 10 minutes ago.

Limits:

- Any program running as you, including an assistant with shell access, can also start this server and answer its own
  dialog, so while this is on, short facts can be saved without you.
- The client draws the dialog. A client, or a hook configured in it (Claude Code has an `Elicitation` hook), can
  answer without a person. An approval here records that the client reported a choice, not proof that you read the
  text. It is stored with the approver `local-owner:review:in-chat`.
- For stronger evidence set up signing keys, which turn in-chat review off.
- In a narrow window (under about 76 columns) the client may hide part of the message.
- See [verification](verification.md) for which clients were tried.

### Review outcomes and reminders

When you reject a proposal in `shared-memory review`, Memory Studio, `review --web` or the in-chat dialog, you can add
an optional one-line reason (up to 300 characters; newlines and control or bidi characters are removed). Pressing
Enter in the terminal skips the reason; interrupting the prompt (Ctrl-D, Ctrl-C or a closed terminal) leaves the
proposal waiting and stops the review loop. Rejecting a proposal that can no longer be applied, without a reason, is
not recorded as a rejection of its text. When you edit a proposal before saving, the original proposal ID is recorded
as edited with the saved version. Only a SHA-256 hash of the text (same text, ignoring only repeated spaces and a
final full stop) is stored for exact-match detection; the proposed text itself is deleted on rejection as before.

Records are ignored after 180 days and deleted the next time a decision is recorded. `shared-memory purge <id>` erases
them even for an ID that was never saved. For such an ID it also erases the proposals not yet saved, printing
`{"status":"waiting_proposals_erased",...}` (or `rejection_record_erased` when only records existed) and, when
something was erased, exiting 0 without requiring a signing key. This removes the rows from the database; it does not
guarantee that the bytes are gone from the disk. If the ID is saved while such a purge runs, it says that the ID was
NOT erased and exits 1; run `purge` again.

When an assistant later checks or repeats a proposal in local mode:

- `put_fact` and `delete_fact` return `proposal_outcome` on `NOT_FOUND` or `APPROVAL_REQUIRED` with a specific hint:
  `edited` (points to the saved fact ID and version), `rejected` (date and optional reason as data), or `expired`
  (unreviewed past 7 days, still present before cleanup).
- A pending `propose_fact` may include advisory `previously_rejected` (same text, ignoring only repeated spaces and
  a final full stop, or same fact ID within 180 days; ignored after a later save for that rejected fact ID) and
  `already_waiting` (other pending proposals sharing the fact ID or lexically similar, showing only `fact_id` and
  whether it is the same ID or a similar proposal; it does not say whether the text is identical or conflicting, and
  never includes text, similarity scores or other proposal IDs). Both require `memory:read` and never block or
  change the digest.
- Without `--topic`, `shared-memory context` starts with one line for the assistant: propose lasting decisions when the owner
  states them, never secrets, and look up what is not listed. It is outside the `--budget` estimate.
- `shared-memory context` (used by the `SessionStart` hook) appends a short reminder after the context block when
  unexpired proposals are waiting for that collection: count, oldest expiry date, the review command and the
  owner-only rule, with no fact IDs or text. This reminder is printed outside the `--budget` estimate. Nothing is
  printed when no proposals are waiting, and a missing database still creates nothing.

Limits: local only (the cloud review page and Worker are unchanged); reworded text under a new fact ID is not
detected as a prior rejection; every assistant connected to that collection can read the rejection reason; an
assistant connected to the collection that proposes exactly the rejected text also learns that it was rejected,
under which ID, and the reason; every attempt stays visible to the owner as a waiting proposal.

You can also write or inspect facts directly from your terminal:

```sh
node bin/shared-memory.mjs set project.timezone "Europe/Rome (CET)" --source "owner terminal"
node bin/shared-memory.mjs set project.release "Freeze ends Friday." --expires 2026-12-31
node bin/shared-memory.mjs confirm project.timezone
node bin/shared-memory.mjs history project.timezone
```

`set` requires an interactive terminal and creates a versioned, source-tagged fact (or updates an existing one to the next version). When updating an existing fact without `--expires`, a future expiry is kept and printed (`expires <YYYY-MM-DD>`); a past expiry is not kept and `set` prints a notice. `--expires <date>` sets an expiry accepted by the ledger (ISO 8601), and `--expires never` saves without an expiry.

`confirm <fact-id> [--collection <name>]` requires an interactive terminal. It shows the current text, version, source, last-confirmed date and expiry, then asks `Still true? [y]es, [n]o > `. Only `y` saves: it writes a new version with today's UTC date as last confirmed and keeps the text, source, validity dates, links and witnesses unchanged. Confirming twice on the same UTC day saves nothing. It passes the displayed version as `expected_version`, refuses expired or not-yet-valid facts, and does not extend an expiry. Because confirming creates a new version, a proposal already waiting for that fact can no longer be applied and must be proposed again, a fact recording a specific version of it as evidence is reported as changed, and previous rejections stay in effect.

`history` prints every saved version in chronological order.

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

The hook writes the workspace as an absolute path; add it to that project's `.claude/settings.json`. For Antigravity, use
`config antigravity-hook --collection aurora --workspace /path/to/aurora` and merge it into `.agents/hooks.json`; for
Codex, use `config codex-hook` with the same options and merge it into that project's `.codex/hooks.json`.
Use one collection per project: paths are relative to one folder, so a shared collection gives false warnings.

Limits: this looks only at lockfiles and at files that exist. It does not understand what a note means, a file that
still exists says nothing about its content, no warning is not proof that a note is current, and the warnings are
advisory only.

## Search

Out of the box, local search is exact ID plus word search (BM25) over the live facts, so `search_facts` defaults to `lexical` with no model required. If strict word matching finds nothing, up to three results that match only some of the words are returned, marked as partial: check them before relying on them. `query_words` lists the question's content words and each partial result's `retrieval.matched_words` shows which it contains; ranking is unchanged. Word search does not handle paraphrases or other languages well; embeddings help with both. There are two ways to get
them: the built-in model, or your own Ollama.

### Search by meaning with the built-in model

One command, with no account, no Ollama and no npm packages:

```sh
node bin/shared-memory.mjs embeddings on        # asks first; --yes without a terminal
node bin/shared-memory.mjs embeddings status
node bin/shared-memory.mjs embeddings off       # --delete-files also removes the download
```

`on` downloads about 162 MB and keeps 142 MB in `models/` under `~/.shared-memory-mcp` (or `SHARED_MEMORY_HOME`):
`onnxruntime-web` 1.31.1 (MIT) and `@huggingface/tokenizers` 0.3.0 (Apache-2.0) from `registry.npmjs.org`, and
`paraphrase-multilingual-MiniLM-L12-v2` (Apache-2.0) from `huggingface.co` and the download servers it redirects to.
Each file is pinned by size and SHA-256. It then indexes the approved facts. If the download fails, the setting does not
change and the files already finished are kept for the next try. The network is used only during `on`, and the model sends your facts nowhere. (Assistants that read facts still pass them
to their own provider, as with any search.)

The setting belongs to one database. A server that is already running reads it at its next search, so connected
assistants need no new configuration. Search is then hybrid (words and meaning, minimum similarity 0.35), in
`search_facts`, `search`, `context --topic` and Memory Studio. Session hooks and `context` without a topic never start
the model. If the files are missing or damaged, search uses words, and `status` and Studio Settings say so.
Studio Inspector is the exception: it starts with words only, and its hybrid mode reads what is already indexed without
ever updating the index.

A search first indexes the facts that changed, for about 8 seconds at most, then answers with what is indexed;
`pending_current_facts` counts the rest. `embeddings on` and `reindex` have no such limit, and name what could not be
indexed. Searching can update this index, never a fact. In Studio it does not while signing is locked or blocked.

Measured on a fictional corpus of 180 questions, through hybrid search at the 0.35 threshold: recall@3 rose from 0.762
(words only) to 0.945. That is one small corpus, not a promise for your facts;
on an older set of 22 questions the gain was smaller (0.818 to 0.864). [Method and per-question results](retrieval-evaluation.md#local-search-with-the-built-in-model).

Limits:

- Abstention remains weak: of 52 questions that have no answer, 3 returned nothing. Read results as candidates.
- Some paraphrases stay under the threshold and are not found.
- The model runs in a separate process that uses about 900 MB of memory and is stopped after a minute without requests.
  The first search after a pause is about 1–1.5 s slower. Each connected assistant runs its own `serve`, so several can
  use that memory at the same time.
- Only the first 128 tokens of each window of about 320 characters are read.
- While `--ollama` or `SHARED_MEMORY_OLLAMA_MODEL` is set, Ollama is used instead. Switching between the two indexes the
  facts again. An empty value (`--ollama ""`) switches off both: search uses words, and `status` says so.

### Search by meaning with Ollama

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

The guarantee, with [in-chat review](#in-chat-review) off (the default): **a client speaking MCP cannot approve its own
proposal.** Its identity has no `memory:approve` scope and the server offers no tool that approves, purges or exports.

With in-chat review on there is still no such tool, but the server saves what the client reports from the dialog, so a
client, or a hook in it, can approve a short proposal without a person. The guarantee then does not hold against the
client.

It is **not** protection against a process that runs as you. An assistant with a shell tool (Claude Code, Codex) can open
the SQLite file or run `shared-memory review` itself. Two things reduce accidents; neither is a security boundary:

- `review` and `purge` refuse to run without an interactive terminal, so a shell tool normally cannot approve by mistake.
  With [in-chat review](#in-chat-review) switched on this no longer holds for short facts.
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

`test/memory/local-runtime.test.mjs`, `test/memory/local-tools.test.mjs`, `test/memory/local-web-review.test.mjs`, and `test/memory/local-ollama.test.mjs`: the approval flow through the MCP boundary (including resources and prompts over the official stdio client), multi-collection configuration and auto-discovery, 7-day local proposal TTL, owner `set`/`history`, `$EDITOR` multi-line edits, ephemeral `127.0.0.1` web review with CSRF/Origin/CSP protections, optional Ollama hybrid retrieval and offline degradation with real precomputed fixture vectors over mocked HTTP, the
built-in model's download, process and fallback with fictional files and a fake model process (`test/memory/embeddings-*.test.mjs`;
one test runs the real model only when `SHARED_MEMORY_TEST_MODEL_DIR` is set), file permissions, terminal refusal, and concurrent stdio writers. `test/memory/init.test.mjs` covers the cloud configuration generator, including a path-traversal case it caught in its own first version.

Checked with the official MCP SDK client over stdio. See [verification](verification.md) for what has and has not been
tried with real assistants.

## Memory Studio (0.8.0)

`shared-memory ui` starts the same kind of ephemeral loopback server as `review --web`, with a full interface for browsing, reviewing, importing and exporting, plus a header theme selector (`System` / `Light` / `Dark`). Details, limits and evidence: [Memory Studio](studio.md) ([italiano](studio.it.md)).

On macOS, the same local Studio can be packaged as an optional self-contained SwiftUI + WKWebView app and DMG with `node scripts/build-macos-app.mjs` (bundled official Node.js, local ad hoc signature, not notarized): see the [macOS app guide](macos-app.md) ([italiano](macos-app.it.md)).

## Living memory (0.7.0)

`shared-memory doctor` (read-only health check), `changes --since 7d` / `--cursor`, `context [--topic T] --budget N`, advisory
`suggestions` on proposals and the `budget` argument of the `memory-context` prompt are described in
[Living memory](living-memory.md), with their limits and an eval.
