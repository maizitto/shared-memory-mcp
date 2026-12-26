# Shared Memory MCP

**Memory you control. Tell one assistant, approve it once, pick up where you left off in another.**

[Italiano](README.it.md) · [Quick start](#quick-start) · [Memory Studio](docs/studio.md) · [Cloud setup](docs/deployment.md) · [Changelog](CHANGELOG.md)

You tell Claude Code that Aurora uses `pnpm`. Tomorrow you open Codex in a fresh session. How does it know which command to run?

Shared Memory gives your assistants a shared notebook through the [Model Context Protocol](https://modelcontextprotocol.io/) (MCP). One assistant proposes a note. You review the exact text. Another assistant can then look up the decision and its source without needing yesterday’s conversation.

MCP clients get no approval tool; if you switch on [in-chat review](docs/local.md#in-chat-review), your client asks you in a dialog and reports the answer. In local mode, though, an agent with shell access as your user could run the review command or edit the database. [Cloud review](docs/deployment.md) gives a separate boundary.

![Illustrated example: Claude Code proposes “Aurora uses pnpm”, you approve it, and Codex looks it up to suggest pnpm test.](docs/flow.gif)

*The animation is an illustration. The same Claude Code to Codex handoff was [tested locally](docs/verification.md) with fictional data.*

## What goes in the notebook?

| What you want to remember | How it helps next time |
| --- | --- |
| **Project decisions** · “Aurora uses pnpm.” | Any connected assistant with access to Aurora can check before suggesting a command. |
| **Preferences** · “Use British English in release notes.” | Keep a preference across tools without copying it into every prompt. |
| **Changes** · “Releases move from Tuesday to Thursday.” | A correction creates a new version. You can trace the old decision, and an edit based on a stale version is refused. |

**A good fit** if you want a small set of decisions and preferences that you have read and approved, shared by all your assistants. **Not a good fit** if you want everything recorded automatically: nothing is saved here until you approve it.

You decide what lasts. In **[Memory Studio](docs/studio.md)**, review proposals in the Inbox, edit or reject them, and browse approved facts in the Library. The Health view flags possible duplicates, conflicts and outdated notes. Studio runs locally in your browser, in English or Italian.

Experimental and off by default: [preview how answers would change](docs/preview.md) before you approve a proposal.

## Quick start

You need **Node.js 22.16+ (22.x), 23.11+ (23.x) or 24+**. The local server needs no account, API key or `npm install`.

**Client status:** OpenCode (local and cloud), ChatGPT (cloud only), and Antigravity, Claude Code and Codex (local) were tested live. Claude Desktop and Cursor were not. [Verification](docs/verification.md)

**1. Connect an assistant.** In **Claude Code** (2.1.275 or later), one command installs everything:

```
/plugin install shared-memory --marketplace maizitto/shared-memory-mcp
```

In **Codex**, run these two in your terminal, then review the new hook with `/hooks`:

```sh
codex plugin marketplace add maizitto/shared-memory-mcp
codex plugin add shared-memory@maizitto
```

The [plugin](https://github.com/maizitto/shared-memory-mcp/tree/main/plugins/shared-memory) brings the memory server, instructions for the assistant and a hook that loads approved notes when a session starts. The assistant can then look things up and propose notes without being told each time. It gets no command to approve them: that stays with you. Your client may ask before the first use of each memory tool. If you already connected this memory by hand, remove that server entry and hook first. With the plugin, skip step 2.

**Another client, or no plugin?** This prints the setup without cloning first:

```sh
npx -y github:maizitto/shared-memory-mcp config claude-code
```

Run the command it prints, or paste its configuration into your client. Replace `claude-code` with `codex`, `cursor`, `claude-desktop`, `opencode`, `antigravity` or `json`. For a second client on the same machine, use the same database and collection. [Client guide](docs/clients.md)

To work from a clone instead:

```sh
git clone https://github.com/maizitto/shared-memory-mcp.git
cd shared-memory-mcp
node bin/shared-memory.mjs self-test
node bin/shared-memory.mjs config claude-code
```

The self-test uses fictional data in memory and leaves your own database alone. Cloning does not add `shared-memory` to your `PATH`. The commands below are written for the clone; without one, replace `node bin/shared-memory.mjs` with `npx -y github:maizitto/shared-memory-mcp`.

**2. Without the plugin, tell the assistant when to use memory.** Add the output of this command to your client’s instructions file:

```sh
node bin/shared-memory.mjs instructions
```

For Claude Code, Google Antigravity and Codex, `config claude-code-hook`, `config antigravity-hook` and `config codex-hook` print optional `SessionStart` hooks that load approved notes when a session starts. Codex skips a new or changed hook, with no visible warning, until you review it with `/hooks`.

**Already have a CLAUDE.md or AGENTS.md?** Turn it into proposals to review. Nothing is saved until you approve it.

```sh
node bin/shared-memory.mjs import /path/to/your/project/CLAUDE.md
```

**3. Try the handoff.** Ask the first assistant:

> Propose a memory with ID `aurora.package-manager`: “Aurora uses pnpm.” Source: project setup guide.

Open Studio from your terminal:

```sh
node bin/shared-memory.mjs ui
```

Approve the note in **Inbox**, then ask the second assistant: *“Check shared memory. How do I run Aurora’s tests, and what’s your source?”* It can now use the approved note to suggest `pnpm test`. Prefer the terminal? Use `review` instead of `ui`.

Optional, local only and off by default: `review --in-chat on` lets a client that supports dialogs ask you about a short proposal right away. The client draws the dialog and could answer it without you, so an approval there does not prove that you read the text. [When it appears and its limits](docs/local.md#in-chat-review)

## Where your memory lives

| | [Local](docs/local.md) | [Self-hosted cloud](docs/deployment.md) |
| --- | --- | --- |
| Best for | Several assistants on one computer | Multiple devices or remote clients such as ChatGPT |
| Storage | One SQLite file on your computer | Workers and D1 in your Cloudflare account |
| Connection | MCP over stdio | Remote MCP with OAuth |
| Review | Memory Studio or your terminal; optional in-chat dialog | Browser, signed in with your designated GitHub account |
| Search | ID and keywords; optional search by meaning with a local model | ID and keywords; optional Workers AI and Vectorize |

Local search matches words. If strict word matching finds nothing, it returns up to three results that match only some of the words, marked as partial. To find paraphrases and notes in other languages, switch on search by meaning:

```sh
node bin/shared-memory.mjs embeddings on
```

It asks first, downloads a multilingual model once (about 160 MB) and then works offline, with no account or API key. On our 180 fictional test questions, recall in the top three results went from 0.76 to 0.95. On an older set of 22 it went from 0.82 to 0.86. On 200 questions of the public LongMemEval-S set, the right session was in the first five for 89.5% instead of 79%; that measures search, [not answers](docs/benchmarks.md). Both kinds of search still return something for most questions that no note answers. [Details, memory use and Ollama](docs/local.md#search)

Local and cloud are separate stores. Connecting a remote client does not upload your local notes. See [access controls](docs/oauth.md) and [cloud costs](docs/costs.md).

**Desktop builds:** [macOS app and DMG](docs/macos-app.md) · [Ubuntu 24.04 amd64 package](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/docs/linux-app.md). The Ubuntu build was exercised in Docker with a virtual display. Native desktop notifications remain unverified.

## When your notebook grows

- **Find the right context.** Search by ID or keywords, switch on search by meaning for paraphrases, or [build a context block](docs/living-memory.md) within an estimated token budget.
- **Check what changed.** Inspect each note’s source and history.
- **Take your notes with you.** [Import Markdown](docs/local.md) as proposals and export readable Markdown or JSON.

## Honest limits

Assistants need to call the tools to use memory; the optional session hooks only load approved notes at session start. An MCP client can propose a change, but has no tool to approve it; with in-chat review switched on, it can report an approval of a short proposal. Pending proposals are stored for review and stay out of approved search results.

A program with shell access as your local OS user can also access your files. For a separate approval boundary, use cloud review and keep the owner’s browser session private. Treat retrieved text as data. [Security model](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/SECURITY.md)

## Advanced

You do not need any of this to get started.

- [Signed receipts and trust anchors](docs/trust-anchors.md): signing is optional. Signatures help detect changes; they cannot establish whether a note is true.
- [Signed sync](docs/evolution-0.9.md) between a local database and your cloud deployment.
- Evidence links and workspace checks with [`verify-evidence`](docs/evolution-0.9.md).
- [Encrypted recovery archives](docs/encrypted-recovery.md) that preserve verification history.

## Explore the project

[Examples](https://github.com/maizitto/shared-memory-mcp/tree/HEAD/examples) · [Architecture](docs/architecture.md) · [Verification](docs/verification.md) · [Reproduce the tests](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/REPRODUCE.md) · [Related work](docs/scope.md) · [Third-party notices](THIRD_PARTY.md) · [Apache 2.0](LICENSE)

<details>
<summary>Search benchmarks · how often does the right note turn up?</summary>

## Retrieval evals (v2)

These are retrieval tests on fictional data with precomputed embeddings, not live inference or a measure of assistant answers. [Method and limitations](docs/retrieval-evaluation.md)

<!-- local-default:start -->
**Read this first:** the default local setup runs exact ID lookup, BM25 and a partial-word fallback (no embeddings). On the 22-question v2 holdout, recall@3 is **0.82** with **0/5** no-answer abstentions (without the fallback: **0.64** and **4/5**; BM25 alone: **0.59** and **4/5**). On holdout v3, recall@3 is **0.762** with **4/52** abstentions (without the fallback: **0.215** and **44/52**). The fallback finds more, but it almost always returns something, so results marked partial can be unrelated. With the optional [built-in model](docs/retrieval-evaluation.md#local-search-with-the-built-in-model), recall@3 is **0.86** on the v2 holdout and **0.945** on holdout v3; it still rarely abstains. The highest figures in the tables below are for hybrid search with BGE-M3.
<!-- local-default:end -->

<!-- eval-results:start -->
**On the 22 answerable holdout questions, hybrid search (exact + BM25 + BGE-M3) puts the relevant fact in the top 3 for 95% of them, against 59% for BM25 alone and 91% for BGE-M3 embeddings alone.**
**On the 22 answerable holdout questions, hybrid search (exact + BM25 + MiniLM-L12) puts the relevant fact in the top 3 for 82% of them, against 59% for BM25 alone and 64% for MiniLM-L12 embeddings alone.**
No mode ever returned a deleted, expired, future, foreign-owner or obsolete fact.

Holdout questions: 27 (22 with an answer, 5 without). Similarity thresholds were chosen on the 27 development questions only.

| Mode | Recall@1 | Recall@3 | Recall@3 Wilson 95% CI | MRR@5 | No-answer abstention | Abstention Wilson 95% CI | Leaked |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Exact ID only | 0.27 | 0.27 | 0.13–0.48 | 0.27 | 5/5 | 0.57–1.00 | 0 |
| BM25 only | 0.59 | 0.59 | 0.39–0.77 | 0.59 | 4/5 | 0.38–0.96 | 0 |
| Embeddings only (BGE-M3) | 0.82 | 0.91 | 0.72–0.97 | 0.86 | 2/5 | 0.12–0.77 | 0 |
| Embeddings only (MiniLM-L12) | 0.64 | 0.64 | 0.43–0.80 | 0.64 | 3/5 | 0.23–0.88 | 0 |
| Hybrid: exact + BM25 + BGE-M3 | 0.95 | 0.95 | 0.78–0.99 | 0.95 | 2/5 | 0.12–0.77 | 0 |
| Hybrid: exact + BM25 + MiniLM-L12 | 0.82 | 0.82 | 0.61–0.93 | 0.82 | 3/5 | 0.23–0.88 | 0 |
| Hybrid, embeddings unavailable (fallback) | 0.64 | 0.64 | 0.43–0.80 | 0.64 | 4/5 | 0.38–0.96 | 0 |
| Local default: exact + BM25 + partial words | 0.77 | 0.82 | 0.61–0.93 | 0.79 | 0/5 | 0.00–0.43 | 0 |

The Wilson intervals use one trial per question. Recall@3 uses the answerable questions, each with one labelled fact. Abstention uses the questions without an answer. The intervals reflect sampling uncertainty under a binomial model for these question sets.

Recall@3 by question type, all 54 questions (development + holdout):

| Mode | Exact ID (6) | ID in question (6) | Keyword (10) | Paraphrase (12) | Italian → English (6) | Corrected fact (4) | No answer, abstained (10) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Exact ID only | 1.00 | 1.00 | 0.00 | 0.00 | 0.00 | 0.00 | 10/10 |
| BM25 only | 1.00 | 0.83 | 1.00 | 0.17 | 0.00 | 0.75 | 7/10 |
| Embeddings only (BGE-M3) | 1.00 | 0.83 | 1.00 | 0.92 | 1.00 | 1.00 | 5/10 |
| Embeddings only (MiniLM-L12) | 0.17 | 0.50 | 0.90 | 0.67 | 0.83 | 1.00 | 7/10 |
| Hybrid: exact + BM25 + BGE-M3 | 1.00 | 1.00 | 1.00 | 0.92 | 1.00 | 1.00 | 5/10 |
| Hybrid: exact + BM25 + MiniLM-L12 | 1.00 | 1.00 | 1.00 | 0.67 | 0.83 | 1.00 | 6/10 |
| Hybrid, embeddings unavailable (fallback) | 1.00 | 1.00 | 1.00 | 0.17 | 0.00 | 0.75 | 7/10 |
| Local default: exact + BM25 + partial words | 1.00 | 1.00 | 1.00 | 0.42 | 0.33 | 1.00 | 1/10 |

### Paired results for hybrid with BGE-M3

Each cell lists the IDs where that mode scored higher on the same question. Recall and reciprocal rank apply to answerable questions. Abstention wins go to the mode that returned zero results on a no-answer question. Ties are omitted.

| Baseline | Split | Metric | Hybrid wins | Baseline wins |
| --- | --- | --- | --- | --- |
| BM25 only | holdout | Recall@1 | `mention.04`, `paraphrase.02`, `paraphrase.04`, `paraphrase.06`, `paraphrase.08`, `crossling.02`, `crossling.04`, `crossling.06` | – |
| BM25 only | holdout | Recall@3 | `mention.04`, `paraphrase.02`, `paraphrase.04`, `paraphrase.06`, `paraphrase.08`, `crossling.02`, `crossling.04`, `crossling.06` | – |
| BM25 only | holdout | MRR@5 | `mention.04`, `paraphrase.02`, `paraphrase.04`, `paraphrase.06`, `paraphrase.08`, `crossling.02`, `crossling.04`, `crossling.06` | – |
| BM25 only | holdout | Abstention | – | `none.04`, `none.10` |
| BM25 only | development | Recall@1 | `paraphrase.01`, `paraphrase.03`, `paraphrase.05`, `paraphrase.07`, `paraphrase.11`, `crossling.01`, `crossling.03`, `crossling.05`, `correction.03` | – |
| BM25 only | development | Recall@3 | `paraphrase.01`, `paraphrase.03`, `paraphrase.05`, `paraphrase.07`, `paraphrase.11`, `crossling.01`, `crossling.03`, `crossling.05`, `correction.03` | – |
| BM25 only | development | MRR@5 | `paraphrase.01`, `paraphrase.03`, `paraphrase.05`, `paraphrase.07`, `paraphrase.11`, `crossling.01`, `crossling.03`, `crossling.05`, `correction.03` | – |
| BM25 only | development | Abstention | – | – |
| Embeddings only (BGE-M3) | holdout | Recall@1 | `exact.02`, `exact.04`, `mention.04` | – |
| Embeddings only (BGE-M3) | holdout | Recall@3 | `mention.04` | – |
| Embeddings only (BGE-M3) | holdout | MRR@5 | `exact.02`, `exact.04`, `mention.04` | – |
| Embeddings only (BGE-M3) | holdout | Abstention | – | – |
| Embeddings only (BGE-M3) | development | Recall@1 | – | – |
| Embeddings only (BGE-M3) | development | Recall@3 | – | – |
| Embeddings only (BGE-M3) | development | MRR@5 | – | – |
| Embeddings only (BGE-M3) | development | Abstention | – | – |

BGE-M3: `BAAI/bge-m3`, 1024 dimensions, similarity threshold 0.50; MiniLM-L12: `paraphrase-multilingual-MiniLM-L12-v2`, 384 dimensions, similarity threshold 0.45. 45 current facts plus 4 that must never be returned (deleted, future, expired, another owner); "Leaked" counts any of those, or an obsolete version, in the results. Up to 5 results per question.
<!-- eval-results:end -->

<!-- holdout-v3:start -->
## Holdout v3

The approved holdout has 180 questions on 150 new fictional facts. Of the 128 answerable questions, 12 require two facts. The 52 without an answer include 33 topical near misses. One assistant authored the set, including the final 40 questions reviewed by the owner. The labels were frozen before retrieval. Both models kept their published development thresholds (BGE-M3 0.50, MiniLM 0.45).

| Mode | Recall@1 | Recall@3 | Recall@3 95% CI | MRR@5 | Abstained | Abstention Wilson 95% CI | Leaked |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Exact ID | 0.055 | 0.055 | 0.024–0.119 | 0.055 | 52/52 | 0.931–1.000 | 0 |
| BM25 | 0.215 | 0.215 | 0.145–0.306 | 0.219 | 44/52 | 0.725–0.920 | 0 |
| BGE-M3 | 0.898 | 0.965 | 0.907–0.987 | 0.960 | 20/52 | 0.265–0.520 | 0 |
| MiniLM | 0.766 | 0.859 | 0.777–0.915 | 0.842 | 22/52 | 0.299–0.558 | 0 |
| Hybrid BGE-M3 | 0.938 | 0.996 | 0.955–0.999 | 0.991 | 20/52 | 0.265–0.520 | 0 |
| Hybrid MiniLM | 0.805 | 0.898 | 0.823–0.944 | 0.879 | 22/52 | 0.299–0.558 | 0 |
| Fallback | 0.215 | 0.215 | 0.145–0.306 | 0.219 | 44/52 | 0.725–0.920 | 0 |

Each answerable question contributes equally. Finding one of two required facts earns half credit. For these labels, mean recall equals the average of the shares of questions with any and all required facts retrieved. The recall interval averages the endpoints of two 97.5% Wilson intervals for those shares (Bonferroni, approximate joint 95% coverage). Abstention uses an ordinary two-sided Wilson interval. The interpretation assumes independent questions, a limitation for hand-written prompts on related topics.

### Paired results on the 150 facts

| Baseline | Metric | Hybrid BGE-M3 wins | Baseline wins |
| --- | --- | --- | --- |
| BGE-M3 | Recall@1 | v3.001, v3.017, v3.041, v3.065, v3.088, v3.165 | v3.025 |
| BGE-M3 | Recall@3 | v3.017, v3.041, v3.088, v3.165 | – |
| BGE-M3 | Reciprocal rank | v3.001, v3.017, v3.041, v3.065, v3.088, v3.165 | v3.025, v3.050 |
| BGE-M3 | Abstention | – | – |
| BM25 | Recall@1 | v3.002, v3.003, v3.004, v3.005, v3.006, v3.007, v3.008, v3.010, v3.011, v3.012, v3.013, v3.014, v3.015, v3.018, v3.020, v3.021, v3.022, v3.023, v3.024, v3.026, v3.027, v3.028, v3.029, v3.030, v3.031, v3.033, v3.034, v3.035, v3.036, v3.037, v3.038, v3.039, v3.040, v3.042, v3.044, v3.045, v3.046, v3.048, v3.051, v3.052, v3.053, v3.054, v3.055, v3.056, v3.057, v3.059, v3.060, v3.061, v3.063, v3.064, v3.066, v3.067, v3.068, v3.071, v3.073, v3.074, v3.075, v3.076, v3.077, v3.078, v3.079, v3.080, v3.082, v3.083, v3.085, v3.089, v3.090, v3.092, v3.093, v3.094, v3.095, v3.096, v3.097, v3.098, v3.099, v3.100, v3.141, v3.142, v3.143, v3.145, v3.146, v3.148, v3.152, v3.153, v3.154, v3.155, v3.156, v3.157, v3.158, v3.159, v3.160, v3.161, v3.162, v3.163, v3.164, v3.166, v3.167, v3.168 | – |
| BM25 | Recall@3 | v3.002, v3.003, v3.004, v3.005, v3.006, v3.007, v3.008, v3.010, v3.011, v3.012, v3.013, v3.014, v3.015, v3.018, v3.020, v3.021, v3.022, v3.023, v3.024, v3.025, v3.026, v3.027, v3.028, v3.029, v3.030, v3.031, v3.033, v3.034, v3.035, v3.036, v3.037, v3.038, v3.039, v3.040, v3.042, v3.044, v3.045, v3.046, v3.048, v3.050, v3.051, v3.052, v3.053, v3.054, v3.055, v3.056, v3.057, v3.059, v3.060, v3.061, v3.063, v3.064, v3.066, v3.067, v3.068, v3.071, v3.073, v3.074, v3.075, v3.076, v3.077, v3.078, v3.079, v3.080, v3.082, v3.083, v3.085, v3.089, v3.090, v3.091, v3.092, v3.093, v3.094, v3.095, v3.096, v3.097, v3.098, v3.099, v3.100, v3.141, v3.142, v3.143, v3.145, v3.146, v3.148, v3.152, v3.153, v3.154, v3.155, v3.156, v3.157, v3.158, v3.159, v3.160, v3.161, v3.162, v3.163, v3.164, v3.166, v3.167, v3.168 | – |
| BM25 | Reciprocal rank | v3.002, v3.003, v3.004, v3.005, v3.006, v3.007, v3.008, v3.010, v3.011, v3.012, v3.013, v3.014, v3.015, v3.018, v3.020, v3.021, v3.022, v3.023, v3.024, v3.025, v3.026, v3.027, v3.028, v3.029, v3.030, v3.031, v3.033, v3.034, v3.035, v3.036, v3.037, v3.038, v3.039, v3.040, v3.042, v3.044, v3.045, v3.046, v3.048, v3.050, v3.051, v3.052, v3.053, v3.054, v3.055, v3.056, v3.057, v3.059, v3.060, v3.061, v3.063, v3.064, v3.066, v3.067, v3.068, v3.071, v3.073, v3.074, v3.075, v3.076, v3.077, v3.078, v3.079, v3.080, v3.082, v3.083, v3.085, v3.089, v3.090, v3.092, v3.093, v3.094, v3.095, v3.096, v3.097, v3.098, v3.099, v3.100, v3.141, v3.142, v3.143, v3.145, v3.146, v3.148, v3.152, v3.153, v3.154, v3.155, v3.156, v3.157, v3.158, v3.159, v3.160, v3.161, v3.162, v3.163, v3.164, v3.166, v3.167, v3.168 | – |
| BM25 | Abstention | – | v3.101, v3.102, v3.103, v3.104, v3.105, v3.107, v3.108, v3.109, v3.111, v3.112, v3.114, v3.115, v3.117, v3.119, v3.120, v3.121, v3.122, v3.123, v3.170, v3.171, v3.173, v3.174, v3.175, v3.176 |

### Scale test with 500 synthetic distractors

Each cell shows macro recall@3 and abstentions on no-answer questions. Each pair of columns uses exactly the same questions. The original published holdout has 27 questions. The all-54 comparison also includes the development split.

| Mode | Original holdout, 45 | Original holdout, 545 | Original all, 45 | Original all, 545 | v3, 150 | v3, 650 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Exact ID | 0.273 · 5/5 | 0.273 · 5/5 | 0.273 · 10/10 | 0.273 · 10/10 | 0.055 · 52/52 | 0.055 · 52/52 |
| BM25 | 0.591 · 4/5 | 0.591 · 4/5 | 0.591 · 7/10 | 0.591 · 7/10 | 0.215 · 44/52 | 0.215 · 44/52 |
| BGE-M3 | 0.909 · 2/5 | 0.909 · 2/5 | 0.955 · 5/10 | 0.955 · 5/10 | 0.965 · 20/52 | 0.965 · 20/52 |
| MiniLM | 0.636 · 3/5 | 0.591 · 3/5 | 0.682 · 7/10 | 0.636 · 7/10 | 0.859 · 22/52 | 0.859 · 19/52 |
| Hybrid BGE-M3 | 0.955 · 2/5 | 0.955 · 2/5 | 0.977 · 5/10 | 0.977 · 5/10 | 0.996 · 20/52 | 0.996 · 20/52 |
| Hybrid MiniLM | 0.818 · 3/5 | 0.773 · 3/5 | 0.886 · 6/10 | 0.841 · 6/10 | 0.898 · 22/52 | 0.898 · 19/52 |
| Fallback | 0.636 · 4/5 | 0.636 · 4/5 | 0.614 · 7/10 | 0.614 · 7/10 | 0.215 · 44/52 | 0.215 · 44/52 |

The scale harness combines canonical reads across local SQLite shards of at most 180 facts and uses one global BM25 ranking and one global vector index per model. The same search code produced identical ranked IDs, methods and fallback flags for all 54 original questions in all seven modes when split into 15-fact shards. The service itself supports 200 live IDs per collection. Synthetic distractors repeat ten operational themes at 50 fictional sites. Authorship, topic repetition and simulated infrastructure limit generalization. Cloud capacity, latency, cost and answer generation remain unmeasured.

Repository sources: [Full statistics and paired scores](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/evals/retrieval/v3/statistics.json) · [Per-question rankings](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/evals/retrieval/v3/observations.json) · [Distractor review](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/evals/retrieval/v3/distractor-review.md) · [Reproduction](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/evals/retrieval/v3/README.md)
<!-- holdout-v3:end -->

</details>
