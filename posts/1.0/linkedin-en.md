# LinkedIn — Shared Memory MCP v1.0.0

[Copy the launch post](linkedin-en.txt) · Publish once the v1.0.0 release is live. Upload the four images in numbered order.

## Post (English)

Shared Memory MCP v1.0.0 is out.

I started building it because I kept repeating the same decisions every time I switched AI assistants.

In the cloud setup, OpenCode can propose a change. Once I approve it, other connected assistants like ChatGPT or Claude can look up the same fact, its source and version.

Since v0.8, I've added checks for conflicting facts and changes in source files, and a way to see what was on record before a correction.

Approval receipts can now be signed to verify their integrity later. I also tested signing with Touch ID on my Mac, using a Secure Enclave key in a separate development build.

Memory Studio is available in English and Italian. The memory runs on SQLite locally or on your own Cloudflare account, with optional signed sync between the two.

Code and release notes
https://github.com/maizitto/shared-memory-mcp/releases/tag/v1.0.0

#MCP #SQLite #OpenSource

## Images and alt text

### 01 — Shared memory

![Shared memory](01-shared-memory.png)

OpenCode proposes “We deploy on Thursdays.” After approval, ChatGPT answers “On Thursdays” and cites deploy.day v2, sourced from deploy.json.

### 02 — Memory Studio

![Memory Studio](02-memory-studio.png)

The dark-mode Library shows deploy.day v2 and its source, deploy.json, alongside a second example about release notes. The local browser UI and macOS app support English and Italian.

### 03 — Signed on Mac

![Signed on Mac](03-secure-enclave.png)

An orange fingerprint illustrates the Mac hardware test. Cancelling leaves the proposal pending. One Touch ID prompt authorizes one signed receipt. The private key stays in the Secure Enclave. Trust Center verifies signatures.

### 04 — Inside 1.0

![Inside 1.0](04-inside-1.0.png)

Memory Studio, signed approval receipts, version history, checks for conflicting or outdated facts, and signed sync between SQLite and Cloudflare D1. Git review, context budgets and Markdown export are also available.
