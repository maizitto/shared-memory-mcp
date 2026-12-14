# Plan — Shared Memory MCP 0.6.0

Tracked checklist on branch `0.6.0`. Each milestone is checked off only after its implementation and tests pass.

- [x] 1. Fix `docs/demo.svg` right-edge clipping and move to zero runtime dependencies (version 0.6.0)
- [x] 2. Add MCP Resources (`memory://<collection>`, `memory://<collection>/<id>`) and MCP Prompts (`memory-context`, `propose-memory`)
- [ ] 3. Add multi-collection local support (`--collection shared,project`) with auto-discovery in `review`/`status` and 7-day local proposal TTL
- [ ] 4. Add human CLI commands (`set`, `history`), multi-line `$EDITOR` editing in `review`, and local web review (`review --web` in `masitto-style`)
- [ ] 5. Add optional zero-dependency local semantic and hybrid search via Ollama (`--ollama <model>`, `reindex`)
- [ ] 6. Update documentation, 0.6.0 release notes, and pass full verification suite
