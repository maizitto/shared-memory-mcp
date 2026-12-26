# Contributing

Start with a small reproducer using fictional text. For changes to ledger,
identity or search, explain the invariant, failure case and verification.

```sh
npm ci --ignore-scripts
npm test
npm run test:workerd
npm run demo
npm run demo:scenarios
npm run eval -- --check
npm run build
npm run check
```

`plugins/shared-memory` is generated. After a change in `bin/`, `local/`, `src/` or the version, run `npm run build:plugin` and
commit the result; `npm run check` fails when it is out of date. Clients update an installed plugin only when its version
changes.

A change that moves retrieval results needs `npm run eval -- --write` and the
resulting table diff in the same commit. Never edit the eval labels to match a
new result; add new questions instead and say so.

Keep credentials, personal deployments and memory exports outside the repository.
Changes to the fresh-install schema require `npm run schema`; existing installed
databases need an explicit incremental migration rather than replaying bootstrap.

Include attribution when adding code or data, and review changes before submitting.

## npm release checks

`package.json` names the public docs individually. Keep user guides and their
supporting files available offline; link to examples, test evidence, research
reports and other source-only material in the repository instead. Repository
links follow its default branch, not an assumed published tag; for material
that has not landed there yet, use the matching source checkout.

From the reviewed release checkout, run `npm run check:package` in addition
to the usual gates. It requires the docs allowlist to match real Git-tracked
regular files, then runs `npm pack --offline --ignore-scripts` in a temporary
output directory, inspects the extracted archive and its local links, and
smoke-tests the extracted CLI. The check needs npm and tar and does not
publish. The usual `check` gate applies the same checks.

An untracked guide explicitly listed in `package.json` can be included by
plain `npm pack` but **fails release provenance**. Before those guides are
tracked, an isolated candidate with only the approved additions can be tested
with `node --test --test-name-pattern='actual offline archive' test/memory/package-inventory.test.mjs`.
This checks archive contents, links and smoke behavior only; it is not a
substitute for the Git-backed release gate.
