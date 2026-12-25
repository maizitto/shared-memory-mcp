# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Primary user: a developer who works with several AI assistants (for example Claude Code, Codex, Cursor or OpenCode) on the same computer and is comfortable in a terminal. They open Memory Studio to review what assistants proposed, correct or reject it, and find out what was decided earlier and why.

The initial scope is one owner and the clients they authorize.

## Product Purpose

Shared Memory MCP gives AI assistants a shared notebook over the Model Context Protocol. One assistant proposes a fact, the owner reviews the exact text, and another assistant can then read the decision and its source without the earlier conversation.

Success means the owner can tell an assistant something once, approve it once, and continue in a different assistant.

## Positioning

Memory the owner controls: nothing becomes memory until the owner approves the exact text. It is meant for a small set of trusted facts, not for recording everything automatically; say so. MCP clients get no approval tool (with in-chat review, which the owner must switch on in a terminal and which signing keys turn off, the client's own dialog reports the owner's choice on short proposals; that is not proof a person read it), each approval is bound to a digest and a version, and an edit based on a stale version is refused.

Persistent agent memory, semantic retrieval and MCP are existing categories. Do not claim otherwise, and do not claim that alternatives lack particular features (see [scope](docs/scope.md)).

## Operating Context

- Memory Studio is a server-rendered web UI on `127.0.0.1`, started with the `ui` command. The macOS app wraps the same UI.
- Main workflow: an assistant proposes, the owner reviews in Inbox, the fact appears in Library, another assistant reads it. Health, Activity, Context, Inspector and Trust support checking and tracing.
- The terminal `review` command is an alternative to Studio. Self-hosted cloud mode has its own separate browser review page.
- Storage is one local SQLite file, or Workers and D1 in the owner's own Cloudflare account.

## Capabilities and Constraints

- The owner can approve, edit before saving, reject, search, correct with a new version, inspect history, delete, permanently erase, import and export.
- In Studio, approve, reject, edit, delete and erase always need a button. Keyboard shortcuts only navigate, focus search or open help. Optional local in-chat review (off by default) takes approve or reject from the MCP client's dialog instead.
- Studio works without an account, an API key or `npm install`. Core reading and approval must not depend on client-side script.
- The UI loads no remote resources: fonts and assets are self-hosted. Optional search by meaning runs a pinned model on the same computer after `embeddings on` downloads it, or uses an Ollama host configured by the owner.
- The content security policy excludes inline styles and scripts.
- Text from facts, assistants and files is shown as data, never as instructions.
- Limits must stay honest: in local mode, an agent with shell access as the same user could run the review command or edit the database. Lexical hints are not verdicts, and an unsigned or unchecked record is never presented as verified.
- Terms used in the UI: proposal, fact, collection, version, source, digest, receipt.

## Brand Commitments

- Names: Shared Memory MCP for the project, Memory Studio for the UI.
- The current masitto visual identity is binding: paper, ink and one orange accent, Inter Tight and IBM Plex Mono. The tokens in `local/studio/assets/studio.css` are the reference.
- Every new visible string in Studio ships in English and Italian together. Runtime text that exists only in English is marked with `lang="en"` on Italian pages.
- Voice: short, direct and literal, with limits stated next to the capability.

## Evidence on Hand

- Client compatibility and test evidence: [verification](docs/verification.md).
- Retrieval measurements on a fictional corpus: [retrieval evaluation](docs/retrieval-evaluation.md). They do not describe results on real data.
- Illustrations: `docs/flow.gif`, `docs/flow.it.gif` and `docs/demo.svg`.
- There are no testimonials, customer case studies or usage figures here. Do not invent them. Examples use fictional data only.

## Product Principles

1. **The owner decides.** When control and speed conflict, control wins.
2. **Show exactly what is being approved.** Text, source, version and validity stay visible before the approval button.
3. **Advice is not a decision.** Duplicates, conflicts and health findings are hints that change nothing by themselves.
4. **Every fact can be traced.** Source, version and history stay reachable, and nothing is overwritten silently.
5. **Say what was not checked.** Unknown, unsigned and unverified states are named as such.

## Accessibility & Inclusion

Target: WCAG 2.2 AA for contrast, focus, keyboard use, names and target size, in light and dark themes and in both languages. This is a working target, not a certified conformance claim.
