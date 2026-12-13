# Frozen one-row builder evidence

`one-row-oracles.json` captures the pre-generation builders, capture sources and kind-token
algorithm from commit `1d8ba77d9fe9a1c446c1736236d82218691f2dfd`. It was exported once on the
shared SQLite corpus by temporary test instrumentation in `6bc87e4c26`; the instrumentation
and all three executable `.before.ts` oracles were then deleted.

The capture compared old and new stream/build bytes for every one of the 18 row kinds and
proved that deliberately wrong new answers fail. It also compared all 207 capture trigger
statements, captured insert/update/delete identities and all 38 shape tokens before writing
the data. The capture log is attached to the issue.

The JSON contains the relevant raw SQLite input rows (with foreign-key parents), the clock,
the served effect kinds and the token generations. This keeps generated IDs and timestamps
fixed without normalizing or ignoring record fields. No server secrets or unrelated metadata
are included: only `meta['settings']` is needed. Tests replay the inputs in a fresh SQLite store
and compare record bytes and capture identities directly to the frozen outputs. They also
retain the wrong-answer mutation check. The original trigger text and tokens remain historical
evidence; current SQL and tokens have separate goldens below. The original fixture has no
automatic snapshot-update path.

`capture-triggers.json` pins the exact current SQLite capture SQL for every declared kind,
including joined kinds and kinds added after the original oracle. The comparison does not
filter kinds or normalize SQL. It renders with `NO_CAPTURE_COLUMNS`, since reaction imports
decide the named `changed` columns independently; the capture oracle covers that form on both
engines. Mutation checks require the golden to reject removed row or joined sources and changes
to watched columns, keys, row filters, derived values and operations. Regenerate it with
`bun --conditions=@podium/source apps/server/scripts/update-capture-trigger-fixture.ts`, then
review every SQL change against the declarations. This command leaves the original oracle
and the token golden intact.

`kind-tokens.json` separately pins every current token, using the original generations
and served effect kinds. Collection predicates became fingerprint inputs in `73a902e8a2`,
so an unchanged-token comparison with the original oracle is no longer valid. Harness
enums, credential schemas and the new record kinds have also changed since that capture.
Regenerate this golden with
`bun --conditions=@podium/source apps/server/scripts/update-kind-token-fixture.ts`, then
review the schema, code-input and collection-rule changes behind the token diff. This
does not rewrite the frozen record bytes or capture evidence.
