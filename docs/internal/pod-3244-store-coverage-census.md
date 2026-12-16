# POD-3244 — store coverage census

Measured coverage of every public method on every repository class under the store, so each Stage A conversion brief can carry its repository's unguarded methods. Measured, not grepped: the "named in a test file" column is kept beside the measurement so the two can be compared.

**It is historical evidence, not a live gate.** The first edition of this document was measured once and edited by hand, and by the time POD-3292 recounted it, seven current members had no row at all (POD-3360) — never classified as executed, indirectly guarded or unguarded, so a brief generated from it would have skipped them and nothing would have said so. The inventory, the naming column and every table below were derived by `scripts/store-coverage-census.ts`, and `bun run audit:store-census` once failed when the committed document stopped describing the tree. That live-tree gate was retired with coordinator approval (commit fd1d5f96d2): the Stage A conversion is complete and the repository has moved on, so this document is no longer expected to describe today's tree. The scanner and drift counterexamples remain exercised against explicit fixtures in `scripts/store-coverage-census.test.ts`.

## What was measured, and how

- **Files.** 40 repository files, 39 of which declare a public member: `apps/server/src/store/*.ts` (excluding `helpers.ts`, `types.ts` and `issue-storage.ts`, which hold free functions and Zod schemas rather than a repository class), `apps/server/src/store/conversations/*.ts`, `apps/server/src/modules/operations/store.ts`, and `packages/sync/src/adapters/sqlite/sync-repository.ts`. `store/issue-revision.ts` is the fortieth: an exported error class whose only member is its constructor.
- **Methods.** 511 public members that carry a function body, taken from the TypeScript AST (methods, accessors and arrow-function properties on exported classes; constructors, `private`/`protected` and `#private` members excluded). Eight members landed after the last six-lane measurement and are inventoried unmeasured (`**no**`) until the next `generate`.
- **Lanes.** All five `@podium/server` shards (`store`, `services`, `boundary`, `contracts`, `normalized-wire`) plus the `@podium/sync` package lane, each run once with coverage. Service and boundary tests are in scope deliberately: they are what actually exercise several repositories (locks through `LockService`), which is the whole reason the naming heuristic overstates thinness.
- **Provider: istanbul, not v8.** These lanes run under Bun (`bun --bun .../vitest.mjs`), and Bun has no inspector coverage API — `@vitest/coverage-v8` dies with `Coverage APIs are not supported` before a single test runs. `@vitest/coverage-istanbul` instruments at transform time and works unchanged in the lane's normal runner.
- **Attribution.** A method is mapped to its istanbul `fnMap` entry by declaration line. As a check on that mapping, function-hit and statement-hit are computed independently for all 503 methods and agree on every one (0 disagreements). A member no lane instrumented at all is refused rather than recorded: it would otherwise read as "never executed", which is the most consequential verdict here.

## Reproducing it

Re-running the census is two things: a measurement, which needs the lanes, and a derivation, which does not.

**The derivation tool.** `bun scripts/store-coverage-census.ts check` re-derives the inventory and the naming column from the current tree and reports what the committed document no longer describes. It fails on membership — a member with no row, a row with no member — and on a member that has LOST its last naming test. It does not fail on a line number that moved (`bun scripts/store-coverage-census.ts sync-lines` rewrites those) or on a member that has GAINED a naming test, because that direction only makes this document pessimistic. This is a manual comparison tool, not a CI gate: the live-tree gate is retired (see above), and the drift counterexamples run against explicit fixtures in `scripts/store-coverage-census.test.ts`.

**The measurement.** Install `@vitest/coverage-istanbul` (deliberately not a repository dependency — install it into `node_modules` and remove it afterwards so `package.json` and `bun.lock` stay untouched) and run each lane once:

```
cd apps/server && bun ../../scripts/validation-admission.ts focused --label census:<lane> -- \
  bun --bun ../../node_modules/vitest/vitest.mjs run --config vitest.<lane>.config.ts \
  --coverage.enabled --coverage.provider=istanbul --coverage.all=true --coverage.reportOnFailure=true \
  --coverage.include=apps/server/src/store/** \
  --coverage.include=apps/server/src/modules/operations/store.ts \
  --coverage.include=packages/sync/src/adapters/sqlite/sync-repository.ts \
  --coverage.reporter=json --coverage.reportsDirectory=<dir>/<lane>
```

Then `bun scripts/store-coverage-census.ts generate <dir>` rewrites every table below from those reports. The per-test-file column comes from the same command run once per file of the `server:store` shard, into `<dir>/per-file/<slug>/` beside a `test-file.txt` naming the file.

`--coverage.reportOnFailure=true` is not optional here: Vitest writes no coverage report at all when a lane ends red, and some of these lanes do end red (below).

`PODIUM_TEST_WORKERS=1` was set in the session that produced these numbers, and the host was under heavy concurrent load from the other epic worktrees (load average around 18 on 8 cores). Neither changes which methods execute.

## Some lanes are red, and what that does to the numbers

34 test files failed across the lanes at this edition's commit: `server:services` 10, `server:boundary` 21, `server:contracts` 3. `server:store`, `server:normalized-wire` and `@podium/sync` were green.

Every one of those files was re-run WITHOUT coverage, same lane, same commit, and all 34 fail identically — they are the branch, not the instrumentation:

| Lane | Failing files with coverage | Failing files without coverage |
| --- | ---: | ---: |
| `server:store` | 0 | 0 |
| `server:services` | 10 | 10 |
| `server:boundary` | 21 | 21 |
| `server:contracts` | 3 | 3 |
| `server:normalized-wire` | 0 | 0 |
| `@podium/sync` | 0 | 0 |

The first edition saw one extra failure that this one does not, and it is worth keeping written down because it will come back. A shard that splits into a *reused* project asserts after every file that nothing was left on `globalThis`, because the runner is handed to the next file; istanbul's counters live exactly there, so the guard reports `globalThis.__VITEST_COVERAGE__ was added` and fails the file while all its tests pass. Read that one as the guard doing its job, not as a red test — its coverage still counts.

The direction matters and it is the safe one: a test that fails runs *less* code than a test that passes, never more. So a red lane can only make the never-executed list LONGER than the truth — every method listed as covered really was executed. As a check on the other side, none of the 14 never-executed methods is named in any of the 34 failing files (`upsert` matches five of them by name only, on unrelated objects).

## Headline

<!-- census:headline -->
| | Methods | Share |
| --- | ---: | ---: |
| Never executed by any test in any lane | **14** | 2.8% |
| Executed, but never named in any test file | 154 | 30.6% |
| Executed and named in at least one test file | 335 | 66.6% |
| **Total public repository methods** | **503** | |
<!-- /census:headline -->

The brief's starting estimate — "about 131 of roughly 455 public repository methods are never named in any test file" — was right about the direction and wrong about the consequence. Counting the same way but with the store-accessor spelling (`.<accessor>.<method>(`) or a direct `new <Class>(` construction in the same file, **168** of 503 methods are never named in a test file. Measured coverage says only **14** are never *executed*. The gap of 154 is the "locks via LockService" effect at scale: most repository methods reach a test through a service, a router or a fixture, not through a test that spells them.

So for a conversion brief there are two different lists, and they mean different things:

- **Never executed (14)** — a conversion here is completely unguarded. A golden test against the synchronous code comes first (method section 3, checklist item 10).
- **Executed but never named (154)** — a conversion here is guarded only indirectly. The test that would go red does not mention the method, so a reviewer reading the diff cannot see which test protects it. These are the methods where an incidental behaviour change (row order, `undefined` vs `null`, a silently dropped column) can pass.

## Never executed — the whole list

<!-- census:never-executed -->
| Repository file | Class | Method | Line | Named in a test file |
| --- | --- | --- | ---: | --- |
| `apps/server/src/store/events.ts` | EventsRepository | `listKindSubjectSinceWithPrior` | 386 | — |
| `apps/server/src/store/issues.ts` | IssuesRepository | `purgeIssueUserState` | 1181 | — |
| `apps/server/src/store/messages.ts` | MessagesRepository | `listPendingSenders` | 342 | — |
| `apps/server/src/store/read-watermarks.ts` | ReadWatermarksRepository | `getRecapWatermark` | 20 | — |
| `apps/server/src/store/read-watermarks.ts` | ReadWatermarksRepository | `setRecapWatermark` | 27 | — |
| `apps/server/src/store/transcript-costs.ts` | TranscriptCostsRepository | `costedSessionIds` | 191 | — |
<!-- /census:never-executed -->

### Do the never-executed methods have a caller at all?

<!-- census:no-caller -->
3 of the 14 are not thin tests, they are unused code — nothing outside the repository file names them anywhere in `apps`, `packages`, `scripts`, `tests` or `services`:

| Method | Named outside its own file |
| --- | --- |
| `EventsRepository.listKindSubjectSinceWithPrior` | `apps/server/src/modules/sessions/activity-history.test.ts`, `apps/server/src/modules/sessions/activity-history.ts` |
| `IssuesRepository.purgeIssueUserState` | **none** — the declaration is the only occurrence in the tree |
| `MessagesRepository.listPendingSenders` | **none** — the declaration is the only occurrence in the tree |
| `ReadWatermarksRepository.getRecapWatermark` | `apps/server/src/modules/sessions/deterministic-status.test.ts`, `apps/server/src/modules/sessions/read-toolkit.test.ts` +1 |
| `ReadWatermarksRepository.setRecapWatermark` | `apps/server/src/modules/sessions/deterministic-status.test.ts`, `apps/server/src/modules/sessions/read-toolkit.test.ts` +1 |
| `TranscriptCostsRepository.costedSessionIds` | **none** — the declaration is the only occurrence in the tree |
<!-- /census:no-caller -->


Converting a member with no caller and no test would be work spent on nothing. Those are worth deleting before the wave that owns their file rather than porting; filed separately so the epic does not have to decide it inline.

## Per repository

<!-- census:per-repository -->
| Repository file | Public methods | Never executed | Executed, never named |
| --- | ---: | ---: | ---: |
| `apps/server/src/store/issues.ts` | 42 | 1 | 10 |
| `apps/server/src/store/messages.ts` | 40 | 1 | 21 |
| `apps/server/src/store/sessions.ts` | 39 | 0 | 8 |
| `apps/server/src/store/events.ts` | 27 | 1 | 5 |
| `apps/server/src/store/workflows.ts` | 26 | 0 | 15 |
| `packages/sync/src/adapters/sqlite/sync-repository.ts` | 21 | 0 | 1 |
| `apps/server/src/store/repos.ts` | 17 | 0 | 6 |
| `apps/server/src/store/notification-facts.ts` | 14 | 0 | 9 |
| `apps/server/src/store/automations.ts` | 13 | 0 | 7 |
| `apps/server/src/store/machines.ts` | 13 | 0 | 0 |
| `apps/server/src/store/interactions.ts` | 12 | 0 | 4 |
| `apps/server/src/store/locks.ts` | 12 | 0 | 11 |
| `apps/server/src/store/observation-checkpoints.ts` | 12 | 0 | 4 |
| `apps/server/src/store/conversations/registry.ts` | 11 | 0 | 6 |
| `apps/server/src/store/conversations/mirror.ts` | 10 | 0 | 0 |
| `apps/server/src/store/conversations/transcript-index.ts` | 10 | 0 | 5 |
| `apps/server/src/store/server-secrets.ts` | 10 | 0 | 1 |
| `apps/server/src/store/grants.ts` | 9 | 0 | 3 |
| `apps/server/src/modules/operations/store.ts` | 8 | 0 | 1 |
| `apps/server/src/store/conversations/index.ts` | 8 | 0 | 3 |
| `apps/server/src/store/settings.ts` | 8 | 0 | 0 |
| `apps/server/src/store/user-layout.ts` | 7 | 0 | 1 |
| `apps/server/src/store/users.ts` | 8 | 0 | 2 |
| `apps/server/src/store/transcript-costs.ts` | 6 | 1 | 3 |
| `apps/server/src/store/approvals.ts` | 5 | 0 | 3 |
| `apps/server/src/store/maintenance.ts` | 5 | 0 | 3 |
| `apps/server/src/store/quota-history.ts` | 5 | 0 | 0 |
| `apps/server/src/store/user-preferences.ts` | 5 | 0 | 1 |
| `apps/server/src/store/accounts.ts` | 4 | 0 | 0 |
| `apps/server/src/store/messaging-topics.ts` | 4 | 4 | 0 |
| `apps/server/src/store/read-watermarks.ts` | 2 | 2 | 0 |
| `apps/server/src/store/settings-audit.ts` | 2 | 0 | 0 |
| `apps/server/src/store/table-writes.ts` | 2 | 0 | 1 |
| `apps/server/src/store/conversations.ts` | 1 | 0 | 1 |
<!-- /census:per-repository -->

### Repositories no test file mentions at all

Every method in these files is reached only through a caller. There is no test that names the repository, so nothing in the test tree describes what these methods are supposed to return — the conversion has to read the SQL and the caller to know what it may not change:

<!-- census:unnamed-repositories -->
- `apps/server/src/store/conversations.ts` — 1 method, 0 of them never executed
- `apps/server/src/store/messaging-topics.ts` — 4 methods, 4 of them never executed
- `apps/server/src/store/read-watermarks.ts` — 2 methods, 2 of them never executed
<!-- /census:unnamed-repositories -->

### The five large repositories

<!-- census:largest-repositories -->
**`apps/server/src/store/issues.ts`** — 42 public methods; 1 never executed; 10 executed but never named.

- Never executed: `purgeIssueUserState`
- Executed, never named: `listIssueCwdRows`, `listIssueParentEdges`, `assignRepoIdToIssuesUnder`, `issuesMissingRepoId`, `listIssueLabelsByIssue`, `listAllIssueDeps`, `countIssueComments`, `countIssueCommentsByIssue`, `searchIssueComments`, `deleteIssueMessagesForIssue`

**`apps/server/src/store/messages.ts`** — 40 public methods; 1 never executed; 21 executed but never named.

- Never executed: `listPendingSenders`
- Executed, never named: `queuedPositionForSession`, `pendingForPage`, `pendingHighWater`, `latestPendingOperatorForSession`, `pendingSummary`, `countQueued`, `existingMessageIds`, `selfSentIds`, `pendingSummaryForSession`, `alreadyCommunicated`, `retractOptimisticDelivery`, `markSendRefused`, `markCancelled`, `markDeliveredByPull`, `markRead`, `markDeadLetter`, `clearInjected`, `recordWakeCooldown`, `listDeliveredUnacked`, `listSettleNotifiable`, `markReminded`

**`apps/server/src/store/sessions.ts`** — 39 public methods; 0 never executed; 8 executed but never named.

- Never executed: *none*
- Executed, never named: `getSessions`, `findSessionsByResumeValues`, `listSessionsByResumeValues`, `findSessionsByIssueIds`, `clearAllReadAt`, `hasAnySnooze`, `clearAllSnoozes`, `setDraftDoc`

**`apps/server/src/store/events.ts`** — 27 public methods; 1 never executed; 5 executed but never named.

- Never executed: `listKindSubjectSinceWithPrior`
- Executed, never named: `saveRuntimeEventCheckpoint`, `listRuntimeEventsAfter`, `saveRuntimeEventProjectionCursor`, `announceEvent`, `activateJanitorSteward`
<!-- /census:largest-repositories -->

## Full table

`Covered` is measured. `Covering test file(s) / lane(s)` names exact test files where a separate per-test-file coverage run was made — all 68 files of the `server:store` shard, run one at a time. For everything else the column names the lane: per-test-file attribution across `services`, `boundary` and `contracts` would have meant 342 further instrumented runs on a shared host, and the census does not need it to answer what it was asked. A method whose row names a lane rather than a file is still measured as executed; only the pointer to the exact test is coarser.

<!-- census:full-table -->
| Repository file | Class | Method | Line | Covered | Covering test file(s) / lane(s) | Named in a test file |
| --- | --- | --- | ---: | :-: | --- | --- |
| `apps/server/src/modules/operations/store.ts` | OperationStore | `insert` |  354 | yes | `apps/server/src/modules/operations/engine.test.ts`, `apps/server/src/modules/operations/store.test.ts` — also server:services, server:boundary | `apps/server/src/modules/operations/engine.test.ts`, `apps/server/src/modules/operations/store.test.ts` |
| `apps/server/src/modules/operations/store.ts` | OperationStore | `update` |  392 | yes | `apps/server/src/modules/operations/engine.test.ts`, `apps/server/src/modules/operations/store.test.ts` — also server:services, server:boundary | `apps/server/src/modules/operations/store.test.ts`, `apps/server/src/modules/operations/trpc.test.ts` +1 |
| `apps/server/src/modules/operations/store.ts` | OperationStore | `markTerminal` |  421 | yes | `apps/server/src/modules/operations/engine.test.ts` | — |
| `apps/server/src/modules/operations/store.ts` | OperationStore | `get` |  428 | yes | `apps/server/src/modules/operations/engine.test.ts`, `apps/server/src/modules/operations/store.test.ts` — also server:services, server:boundary | `apps/server/src/modules/operations/engine.test.ts`, `apps/server/src/modules/operations/store.test.ts` +1 |
| `apps/server/src/modules/operations/store.ts` | OperationStore | `activeByGroup` |  441 | yes | `apps/server/src/modules/operations/engine.test.ts`, `apps/server/src/modules/operations/store.test.ts`, `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary | `apps/server/src/modules/operations/engine.test.ts`, `apps/server/src/modules/operations/store.test.ts` |
| `apps/server/src/modules/operations/store.ts` | OperationStore | `claimGroup` |  372 | **no** | — | `apps/server/src/modules/operations/store.test.ts` |
| `apps/server/src/modules/operations/store.ts` | OperationStore | `active` |  454 | yes | `apps/server/src/modules/operations/engine.test.ts` — also server:services, server:boundary | `apps/server/src/modules/operations/engine.test.ts`, `apps/server/src/modules/operations/trpc.test.ts` +2 |
| `apps/server/src/modules/operations/store.ts` | OperationStore | `history` |  477 | yes | `apps/server/src/modules/operations/engine.test.ts`, `apps/server/src/modules/operations/store.test.ts` — also server:services, server:boundary | `apps/server/src/modules/operations/engine.test.ts`, `apps/server/src/modules/operations/store.test.ts` +3 |
| `apps/server/src/modules/operations/store.ts` | OperationStore | `sweepRetention` |  517 | yes | `apps/server/src/modules/operations/engine.test.ts`, `apps/server/src/modules/operations/store.test.ts` — also server:services, server:boundary | `apps/server/src/modules/operations/store.test.ts` |
| `apps/server/src/modules/operations/store.ts` | OperationStore | `pendingCleanup` |  460 | **no** | — | — |
| `apps/server/src/modules/operations/store.ts` | OperationStore | `approvedTarget` |  492 | **no** | — | `apps/server/src/modules/operations/store.test.ts` |
| `apps/server/src/store/accounts.ts` | AccountsRepository | `list` | 55 | yes | `apps/server/src/store/accounts.test.ts` — also server:boundary | `apps/server/src/store/accounts.test.ts` |
| `apps/server/src/store/accounts.ts` | AccountsRepository | `get` | 60 | yes | `apps/server/src/modules/sessions/account-env.test.ts`, `apps/server/src/store/accounts.test.ts` — also server:services | `apps/server/src/store/accounts.test.ts`, `scripts/managed-account-spawn.integration.test.ts` |
| `apps/server/src/store/accounts.ts` | AccountsRepository | `upsert` | 65 | yes | `apps/server/src/modules/sessions/account-env.test.ts`, `apps/server/src/store/accounts.test.ts` — also server:services, server:boundary | `apps/server/src/accounts.test.ts`, `apps/server/src/modules/sessions/account-env.test.ts` +3 |
| `apps/server/src/store/accounts.ts` | AccountsRepository | `remove` | 74 | yes | `apps/server/src/store/accounts.test.ts` | `apps/server/src/accounts.test.ts`, `apps/server/src/store/accounts.test.ts` |
| `apps/server/src/store/approvals.ts` | ApprovalsRepository | `insert` | 42 | yes | `apps/server/src/modules/approvals/service.single-flight.test.ts`, `apps/server/src/modules/approvals/service.test.ts` | — |
| `apps/server/src/store/approvals.ts` | ApprovalsRepository | `get` | 58 | yes | `apps/server/src/modules/approvals/service.single-flight.test.ts`, `apps/server/src/modules/approvals/service.test.ts` | `apps/server/src/modules/approvals/service.single-flight.test.ts`, `apps/server/src/modules/approvals/service.test.ts` |
| `apps/server/src/store/approvals.ts` | ApprovalsRepository | `listPending` | 65 | yes | `apps/server/src/modules/approvals/service.single-flight.test.ts`, `apps/server/src/modules/approvals/service.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/server/src/approvals-relay-e2e.test.ts`, `apps/server/src/modules/approvals/service.test.ts` |
| `apps/server/src/store/approvals.ts` | ApprovalsRepository | `listExecuting` | 77 | yes | `apps/server/src/modules/approvals/service.single-flight.test.ts`, `apps/server/src/modules/approvals/service.test.ts` — also server:services, server:boundary | — |
| `apps/server/src/store/approvals.ts` | ApprovalsRepository | `transition` | 87 | yes | `apps/server/src/modules/approvals/service.single-flight.test.ts`, `apps/server/src/modules/approvals/service.test.ts` | — |
| `apps/server/src/store/automations.ts` | AutomationsRepository | `list` |  472 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/server/src/approvals-relay-e2e.test.ts`, `apps/server/src/automation-removal-scoping.test.ts` +3 |
| `apps/server/src/store/automations.ts` | AutomationsRepository | `get` |  476 | yes | server:services, server:boundary | `apps/server/src/modules/automations/scheduler.test.ts` |
| `apps/server/src/store/automations.ts` | AutomationsRepository | `ownerOf` |  500 | yes | server:boundary | — |
| `apps/server/src/store/automations.ts` | AutomationsRepository | `runOwnerOf` |  506 | yes | server:boundary | — |
| `apps/server/src/store/automations.ts` | AutomationsRepository | `insert` |  565 | yes | server:services, server:boundary | — |
| `apps/server/src/store/automations.ts` | AutomationsRepository | `update` |  577 | yes | server:services, server:boundary | `apps/server/src/modules/automations/scheduler.test.ts`, `apps/server/src/router.test.ts` |
| `apps/server/src/store/automations.ts` | AutomationsRepository | `remove` |  595 | yes | server:services, server:boundary | `apps/server/src/automation-removal-scoping.test.ts`, `apps/server/src/router.test.ts` |
| `apps/server/src/store/automations.ts` | AutomationsRepository | `addRun` |  608 | yes | server:services, server:boundary | `apps/server/src/automation-removal-scoping.test.ts`, `apps/server/src/modules/automations/scheduler.test.ts` |
| `apps/server/src/store/automations.ts` | AutomationsRepository | `getRun` |  621 | yes | server:services, server:boundary | `apps/server/src/modules/automations/scheduler.test.ts` |
| `apps/server/src/store/automations.ts` | AutomationsRepository | `updateRun` |  628 | yes | server:services, server:boundary | — |
| `apps/server/src/store/automations.ts` | AutomationsRepository | `listRuns` |  642 | yes | server:services, server:boundary | — |
| `apps/server/src/store/automations.ts` | AutomationsRepository | `listAllRuns` |  647 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire | — |
| `apps/server/src/store/automations.ts` | AutomationsRepository | `lastSpawnedSessions` |  657 | yes | server:services, server:boundary | — |
| `apps/server/src/store/conversations.ts` | ConversationsRepository | `ensureFts` |  47 | yes | `apps/server/src/migrations/change-provenance-upgrade.test.ts`, `apps/server/src/migrations/convergence.test.ts`, `apps/server/src/migrations/integrity.test.ts` +11 more — also server:services, server:boundary, server:normalized-wire | — |
| `apps/server/src/store/conversations/index.ts` | ConversationIndexRepository | `enableFts` |  527 | yes | server:services, server:boundary | — |
| `apps/server/src/store/conversations/index.ts` | ConversationIndexRepository | `disableFts` |  565 | yes | `apps/server/src/migrations/change-provenance-upgrade.test.ts`, `apps/server/src/migrations/convergence.test.ts`, `apps/server/src/migrations/integrity.test.ts` +11 more — also server:services, server:boundary, server:normalized-wire | — |
| `apps/server/src/store/conversations/index.ts` | ConversationIndexRepository | `upsert` |  590 | yes | server:boundary | `apps/server/src/conversations.ledger.test.ts`, `apps/server/src/search.test.ts` +4 |
| `apps/server/src/store/conversations/index.ts` | ConversationIndexRepository | `delete` |  629 | yes | server:boundary | `apps/server/src/conversations.ledger.test.ts`, `apps/server/src/store.test.ts` |
| `apps/server/src/store/conversations/index.ts` | ConversationIndexRepository | `curatedMeta` | 130 | yes | server:boundary | — |
| `apps/server/src/store/conversations/index.ts` | ConversationIndexRepository | `setMeta` |  664 | yes | server:boundary | `apps/server/src/store.test.ts` |
| `apps/server/src/store/conversations/index.ts` | ConversationIndexRepository | `searchCandidates` |  694 | yes | server:boundary | `apps/server/src/store.conversation-idle-writes.test.ts`, `apps/server/src/store.search-index.test.ts` |
| `apps/server/src/store/conversations/index.ts` | ConversationIndexRepository | `search` |  756 | yes | server:boundary | `apps/server/src/conversations.ledger.test.ts`, `apps/server/src/store.test.ts` |
| `apps/server/src/store/conversations/mirror.ts` | TranscriptMirrorRepository | `segmentsToMirror` |  338 | yes | server:boundary | `apps/server/src/store.mirror.test.ts` |
| `apps/server/src/store/conversations/mirror.ts` | TranscriptMirrorRepository | `segmentsToMirrorDirty` |  344 | yes | server:services, server:boundary | `apps/server/src/modules/memory/lake.test.ts`, `apps/server/src/store.mirror.test.ts` +1 |
| `apps/server/src/store/conversations/mirror.ts` | TranscriptMirrorRepository | `setReportedBytes` |  371 | yes | server:services, server:boundary | `apps/server/src/relay.lake-read.test.ts`, `apps/server/src/store.mirror.test.ts` +1 |
| `apps/server/src/store/conversations/mirror.ts` | TranscriptMirrorRepository | `reportedBytes` |  375 | yes | server:boundary | `apps/server/src/store.mirror.test.ts` |
| `apps/server/src/store/conversations/mirror.ts` | TranscriptMirrorRepository | `mirrorCursor` |  380 | yes | server:services, server:boundary | `apps/server/src/modules/memory/lake.test.ts`, `apps/server/src/relay.lake-read.test.ts` +2 |
| `apps/server/src/store/conversations/mirror.ts` | TranscriptMirrorRepository | `setMirrorCursor` |  390 | yes | server:services, server:boundary | `apps/server/src/modules/memory/lake.test.ts`, `apps/server/src/relay.lake-read.test.ts` +2 |
| `apps/server/src/store/conversations/mirror.ts` | TranscriptMirrorRepository | `activeIncarnation` |  407 | yes | server:boundary | `apps/server/src/relay.lake-read.test.ts` |
| `apps/server/src/store/conversations/mirror.ts` | TranscriptMirrorRepository | `startIncarnation` |  415 | yes | server:boundary | `apps/server/src/relay.lake-read.test.ts`, `apps/server/src/store.mirror.test.ts` |
| `apps/server/src/store/conversations/mirror.ts` | TranscriptMirrorRepository | `rotateIncarnation` |  439 | yes | server:boundary | `apps/server/src/relay.lake-read.test.ts`, `apps/server/src/store.mirror.test.ts` |
| `apps/server/src/store/conversations/mirror.ts` | TranscriptMirrorRepository | `incarnations` |  471 | yes | server:boundary | `apps/server/src/relay.lake-read.test.ts`, `apps/server/src/store.mirror.test.ts` |
| `apps/server/src/store/conversations/registry.ts` | ConversationRegistryRepository | `repairSubagentSegmentPaths` | 9 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire | — |
| `apps/server/src/store/conversations/registry.ts` | ConversationRegistryRepository | `podiumId` |  421 | yes | server:services, server:boundary | `apps/server/src/causal-observation-gate.test.ts`, `apps/server/src/modules/cost/service.test.ts` +1 |
| `apps/server/src/store/conversations/registry.ts` | ConversationRegistryRepository | `segmentsByPaths` |  434 | yes | server:services | — |
| `apps/server/src/store/conversations/registry.ts` | ConversationRegistryRepository | `parentPodiumIds` |  467 | yes | server:services | — |
| `apps/server/src/store/conversations/registry.ts` | ConversationRegistryRepository | `nativeIdsByPodiumIds` |  483 | yes | server:services | — |
| `apps/server/src/store/conversations/registry.ts` | ConversationRegistryRepository | `pathsByNativeIds` |  506 | yes | server:services | — |
| `apps/server/src/store/conversations/registry.ts` | ConversationRegistryRepository | `segmentPath` |  521 | yes | server:services, server:boundary | `apps/server/src/store.conversation-idle-writes.test.ts`, `apps/server/src/store.conversation-registry.test.ts` |
| `apps/server/src/store/conversations/registry.ts` | ConversationRegistryRepository | `ensure` |  526 | yes | server:services, server:boundary | `apps/server/src/modules/cost/service.test.ts`, `apps/server/src/modules/memory/lake.test.ts` +6 |
| `apps/server/src/store/conversations/registry.ts` | ConversationRegistryRepository | `linkSegment` |  698 | yes | server:boundary | `apps/server/src/store.conversation-registry.test.ts` |
| `apps/server/src/store/conversations/registry.ts` | ConversationRegistryRepository | `podiumIds` |  738 | yes | server:boundary | `apps/server/src/store.conversation-registry.test.ts` |
| `apps/server/src/store/conversations/registry.ts` | ConversationRegistryRepository | `siblingSegments` |  756 | yes | server:boundary | — |
| `apps/server/src/store/conversations/transcript-index.ts` | TranscriptIndexRepository | `enableFts` |  393 | yes | server:services, server:boundary | — |
| `apps/server/src/store/conversations/transcript-index.ts` | TranscriptIndexRepository | `disableFts` |  429 | yes | `apps/server/src/migrations/change-provenance-upgrade.test.ts`, `apps/server/src/migrations/convergence.test.ts`, `apps/server/src/migrations/integrity.test.ts` +11 more — also server:services, server:boundary, server:normalized-wire | — |
| `apps/server/src/store/conversations/transcript-index.ts` | TranscriptIndexRepository | `isAvailable` |  438 | yes | server:services, server:boundary | — |
| `apps/server/src/store/conversations/transcript-index.ts` | TranscriptIndexRepository | `segmentsToIndex` |  442 | yes | server:boundary | `apps/server/src/relay.lake-read.test.ts`, `apps/server/src/transcript-indexer.test.ts` |
| `apps/server/src/store/conversations/transcript-index.ts` | TranscriptIndexRepository | `indexedCursor` |  448 | yes | server:services, server:boundary | `apps/server/src/modules/memory/lake.test.ts`, `apps/server/src/transcript-indexer.test.ts` |
| `apps/server/src/store/conversations/transcript-index.ts` | TranscriptIndexRepository | `append` |  458 | yes | server:services, server:boundary | `apps/server/src/search.test.ts`, `apps/server/src/store.search-index.test.ts` +1 |
| `apps/server/src/store/conversations/transcript-index.ts` | TranscriptIndexRepository | `resetMissingLake` |  496 | yes | server:boundary | — |
| `apps/server/src/store/conversations/transcript-index.ts` | TranscriptIndexRepository | `rows` |  515 | yes | server:boundary | `apps/server/src/relay.lake-read.test.ts`, `apps/server/src/store.search-index.test.ts` +1 |
| `apps/server/src/store/conversations/transcript-index.ts` | TranscriptIndexRepository | `searchCandidates` |  532 | yes | server:services, server:boundary | `apps/server/src/modules/memory/lake.test.ts`, `apps/server/src/store.search-index.test.ts` |
| `apps/server/src/store/conversations/transcript-index.ts` | TranscriptIndexRepository | `drop` |  560 | yes | server:boundary | — |
| `apps/server/src/store/events.ts` | EventsRepository | `onAppend` | 99 | yes | `apps/server/src/store/executor/span-side-effects.test.ts`, `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/server/src/issues.test.ts`, `apps/server/src/store/executor/span-side-effects.test.ts` |
| `apps/server/src/store/events.ts` | EventsRepository | `runtimeEventCheckpoint` |  1074 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary | `apps/server/src/store/runtime-events.test.ts` |
| `apps/server/src/store/events.ts` | EventsRepository | `saveRuntimeEventCheckpoint` |  1096 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:boundary | — |
| `apps/server/src/store/events.ts` | EventsRepository | `listRuntimeEvents` |  1107 | yes | `apps/server/src/store/runtime-events.test.ts` | `apps/daemon/src/runtime-event-reconnect.integration.test.ts`, `apps/server/src/store/runtime-events.test.ts` |
| `apps/server/src/store/events.ts` | EventsRepository | `listRuntimeTranscriptEvents` |  1141 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/server/src/store/runtime-events.test.ts` |
| `apps/server/src/store/events.ts` | EventsRepository | `hasCausalTurnFailure` |  1175 | yes | `apps/server/src/store/runtime-events.test.ts` | `apps/server/src/store/runtime-events.test.ts` |
| `apps/server/src/store/events.ts` | EventsRepository | `listRuntimeEventsAfter` |  1190 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire | — |
| `apps/server/src/store/events.ts` | EventsRepository | `runtimeEventProjectionCursor` |  1222 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/server/src/store/runtime-events.test.ts` |
| `apps/server/src/store/events.ts` | EventsRepository | `saveRuntimeEventProjectionCursor` |  1227 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:boundary | — |
| `apps/server/src/store/events.ts` | EventsRepository | `appendEvent` |  1239 | yes | `apps/server/src/store/executor/span-side-effects.test.ts`, `apps/server/src/store/json-column-corruption-oracle.test.ts`, `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/server/src/event-log.test.ts`, `apps/server/src/modules/maintenance/service.test.ts` +4 |
| `apps/server/src/store/events.ts` | EventsRepository | `announceEvent` | 303 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary | — |
| `apps/server/src/store/events.ts` | EventsRepository | `listEventsSince` |  1371 | yes | `apps/server/src/store/json-column-corruption-oracle.test.ts` — also server:services, server:boundary | `apps/server/src/causal-observation-gate.test.ts`, `apps/server/src/characterization.test.ts` +18 |
| `apps/server/src/store/events.ts` | EventsRepository | `listKindSinceWithPrior` | 361 | yes | server:boundary | `apps/server/src/event-log.test.ts` |
| `apps/server/src/store/events.ts` | EventsRepository | `listKindSubjectSinceWithPrior` |  1444 | **no** | — | — |
| `apps/server/src/store/events.ts` | EventsRepository | `maxEventId` |  1456 | yes | `apps/server/src/store/executor/span-side-effects.test.ts` — also server:boundary | `apps/server/src/event-log.test.ts`, `apps/server/src/steward.test.ts` +1 |
| `apps/server/src/store/events.ts` | EventsRepository | `planEventPrune` |  1474 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary | `apps/server/src/event-log.test.ts`, `apps/server/src/modules/maintenance/service.test.ts` +1 |
| `apps/server/src/store/events.ts` | EventsRepository | `pruneEventBatch` |  1502 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary | `apps/server/src/event-log.test.ts`, `apps/server/src/store/runtime-events.test.ts` |
| `apps/server/src/store/events.ts` | EventsRepository | `getStewardState` |  1527 | yes | server:boundary | `apps/server/src/steward.test.ts` |
| `apps/server/src/store/events.ts` | EventsRepository | `setStewardState` |  1532 | yes | server:boundary | `apps/server/src/steward.single-flight.test.ts`, `apps/server/src/steward.test.ts` |
| `apps/server/src/store/events.ts` | EventsRepository | `activateJanitorSteward` | 497 | yes | server:boundary | — |
| `apps/server/src/store/events.ts` | EventsRepository | `addSubscription` |  1568 | yes | server:boundary | `apps/server/src/steward.test.ts`, `apps/server/src/store.issues.test.ts` |
| `apps/server/src/store/events.ts` | EventsRepository | `removeSubscription` |  1584 | yes | server:boundary | `apps/server/src/store.issues.test.ts` |
| `apps/server/src/store/events.ts` | EventsRepository | `listSubscriptions` |  1590 | yes | server:boundary | `apps/server/src/store.issues.test.ts` |
| `apps/server/src/store/events.ts` | EventsRepository | `setSubscriptionEnabled` |  1650 | yes | server:boundary | `apps/server/src/store.issues.test.ts` |
| `apps/server/src/store/events.ts` | EventsRepository | `getSubscription` |  1670 | yes | server:boundary | `apps/server/src/store.issues.test.ts` |
| `apps/server/src/store/events.ts` | EventsRepository | `listEnabledSubscriptions` | 567 | yes | server:boundary | `apps/server/src/store.issues.test.ts` |
| `apps/server/src/store/events.ts` | EventsRepository | `markDelivered` |  1715 | yes | server:boundary | `apps/server/src/store.issues.test.ts` |
| `apps/server/src/store/grants.ts` | GrantsRepository | `visibilityRevision` |  431 | yes | `apps/server/src/store/grants.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/server/src/store/grants.test.ts` |
| `apps/server/src/store/grants.ts` | GrantsRepository | `visibilityAudienceFor` | 103 | yes | server:services, server:boundary, server:normalized-wire | — |
| `apps/server/src/store/grants.ts` | GrantsRepository | `visibilityAudienceResourceIds` | 118 | yes | server:boundary | — |
| `apps/server/src/store/grants.ts` | GrantsRepository | `listForResource` |  498 | yes | `apps/server/src/store/grants.test.ts`, `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/server/src/enrollment-durability.test.ts`, `apps/server/src/modules/fleet/authz.test.ts` +1 |
| `apps/server/src/store/grants.ts` | GrantsRepository | `listForResources` |  520 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire | — |
| `apps/server/src/store/grants.ts` | GrantsRepository | `listForKind` | 204 | yes | `apps/server/src/store/grants.test.ts` | `apps/server/src/store/grants.test.ts` |
| `apps/server/src/store/grants.ts` | GrantsRepository | `upsert` |  679 | yes | `apps/server/src/store/grants.test.ts` — also server:services, server:boundary | `apps/server/src/browser-open.test.ts`, `apps/server/src/enrollment-durability.test.ts` +6 |
| `apps/server/src/store/grants.ts` | GrantsRepository | `remove` |  712 | yes | `apps/server/src/store/grants.test.ts` — also server:services | `apps/server/src/modules/fleet/authz.test.ts`, `apps/server/src/store/grants.test.ts` |
| `apps/server/src/store/grants.ts` | GrantsRepository | `removeAllForResource` |  945 | yes | `apps/server/src/store/grants.test.ts` — also server:services, server:boundary | `apps/server/src/enrollment-durability.test.ts`, `apps/server/src/store/grants.test.ts` |
| `apps/server/src/store/interactions.ts` | InteractionsRepository | `insert` |  469 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary | `apps/server/src/modules/interactions/service.test.ts` |
| `apps/server/src/store/interactions.ts` | InteractionsRepository | `get` |  503 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary | `apps/server/src/modules/interactions/service.test.ts`, `apps/server/src/modules/interactions/structured.test.ts` |
| `apps/server/src/store/interactions.ts` | InteractionsRepository | `openByFingerprint` |  508 | yes | server:services | — |
| `apps/server/src/store/interactions.ts` | InteractionsRepository | `listOpen` |  517 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary | `apps/server/src/modules/interactions/service.test.ts`, `apps/server/src/modules/interactions/structured.test.ts` |
| `apps/server/src/store/interactions.ts` | InteractionsRepository | `listForSession` |  554 | yes | server:services | `apps/server/src/modules/interactions/service.test.ts` |
| `apps/server/src/store/interactions.ts` | InteractionsRepository | `answer` |  564 | yes | server:services | `apps/server/src/modules/interactions/service.test.ts`, `apps/server/src/modules/interactions/structured.test.ts` |
| `apps/server/src/store/interactions.ts` | InteractionsRepository | `recordDelivery` |  596 | yes | server:services | `apps/server/src/modules/interactions/service.test.ts` |
| `apps/server/src/store/interactions.ts` | InteractionsRepository | `reopen` |  632 | yes | server:services | — |
| `apps/server/src/store/interactions.ts` | InteractionsRepository | `retireClaimed` |  652 | yes | server:services | — |
| `apps/server/src/store/interactions.ts` | InteractionsRepository | `close` |  673 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary | `apps/server/src/modules/interactions/service.test.ts` |
| `apps/server/src/store/interactions.ts` | InteractionsRepository | `closeSession` |  681 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary | — |
| `apps/server/src/store/interactions.ts` | InteractionsRepository | `pruneResolvedBefore` |  695 | yes | server:services | `apps/server/src/modules/interactions/service.test.ts` |
| `apps/server/src/store/issues.ts` | IssuesRepository | `upsertIssue` |  1804 | yes | `apps/server/src/migrations/integrity.test.ts`, `apps/server/src/store/json-column-corruption-oracle.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/server/src/issues.ledger.test.ts`, `apps/server/src/issues.normalized-wire.bench.test.ts` +13 |
| `apps/server/src/store/issues.ts` | IssuesRepository | `getIssue` |  2099 | yes | `apps/server/src/migrations/integrity.test.ts`, `apps/server/src/store/json-column-corruption-oracle.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/server/src/characterization.test.ts`, `apps/server/src/event-log.test.ts` +15 |
| `apps/server/src/store/issues.ts` | IssuesRepository | `listIssueCwdRows` | 456 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary | — |
| `apps/server/src/store/issues.ts` | IssuesRepository | `closedIssueIds` | 504 | yes | server:boundary | `apps/server/src/store-issues.test.ts` |
| `apps/server/src/store/issues.ts` | IssuesRepository | `getIssues` |  2500 | yes | server:services, server:boundary, server:normalized-wire | `apps/server/src/store-issues-frame-cache.test.ts` |
| `apps/server/src/store/issues.ts` | IssuesRepository | `listIssueParentEdges` |  2558 | yes | server:services | — |
| `apps/server/src/store/issues.ts` | IssuesRepository | `listIssueRows` |  2566 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/server/src/issues.ledger.test.ts`, `apps/server/src/search.test.ts` +1 |
| `apps/server/src/store/issues.ts` | IssuesRepository | `deleteIssue` |  2693 | yes | `apps/server/src/migrations/integrity.test.ts` — also server:services, server:boundary | `apps/server/src/migrations/integrity.test.ts`, `apps/server/src/relay.draft-reap.test.ts` +2 |
| `apps/server/src/store/issues.ts` | IssuesRepository | `pruneOrphanRefLetters` |  2727 | yes | `apps/server/src/migrations/change-provenance-upgrade.test.ts`, `apps/server/src/migrations/convergence.test.ts`, `apps/server/src/migrations/integrity.test.ts` +11 more — also server:services, server:boundary, server:normalized-wire | `apps/server/src/relay.draft-reap.test.ts` |
| `apps/server/src/store/issues.ts` | IssuesRepository | `nextIssueSeq` |  2737 | yes | server:services, server:boundary | `apps/server/src/store-issues.test.ts` |
| `apps/server/src/store/issues.ts` | IssuesRepository | `renumberCollidingIssueSeqs` |  2755 | yes | `apps/server/src/migrations/change-provenance-upgrade.test.ts`, `apps/server/src/migrations/convergence.test.ts`, `apps/server/src/migrations/integrity.test.ts` +11 more — also server:services, server:boundary, server:normalized-wire | `apps/server/src/store-issues.test.ts` |
| `apps/server/src/store/issues.ts` | IssuesRepository | `assignRepoIdToIssuesUnder` |  2821 | yes | server:boundary | — |
| `apps/server/src/store/issues.ts` | IssuesRepository | `allocateSessionLetter` |  2878 | yes | server:services, server:boundary, server:normalized-wire | `apps/server/src/relay.draft-reap.test.ts`, `apps/server/src/store.refs.test.ts` |
| `apps/server/src/store/issues.ts` | IssuesRepository | `issuesMissingRepoId` |  2890 | yes | `apps/server/src/migrations/change-provenance-upgrade.test.ts`, `apps/server/src/migrations/convergence.test.ts`, `apps/server/src/migrations/integrity.test.ts` +11 more — also server:services, server:boundary, server:normalized-wire | — |
| `apps/server/src/store/issues.ts` | IssuesRepository | `setIssueLabels` |  3012 | yes | `apps/server/src/migrations/integrity.test.ts` — also server:services, server:boundary | `apps/server/src/migrations/integrity.test.ts`, `apps/server/src/store.issues.test.ts` |
| `apps/server/src/store/issues.ts` | IssuesRepository | `getIssueLabels` |  3034 | yes | `apps/server/src/migrations/integrity.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/server/src/issues.ledger.test.ts`, `apps/server/src/migrations/integrity.test.ts` +1 |
| `apps/server/src/store/issues.ts` | IssuesRepository | `listIssueLabelsByIssue` | 854 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire | — |
| `apps/server/src/store/issues.ts` | IssuesRepository | `listAllLabels` | 867 | yes | server:boundary | `apps/server/src/store.issues.test.ts` |
| `apps/server/src/store/issues.ts` | IssuesRepository | `addIssueDep` |  3040 | yes | `apps/server/src/migrations/integrity.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/server/src/issues.test.ts`, `apps/server/src/migrations/integrity.test.ts` +1 |
| `apps/server/src/store/issues.ts` | IssuesRepository | `removeIssueDep` |  3051 | yes | server:services, server:boundary | `apps/server/src/store.issues.test.ts` |
| `apps/server/src/store/issues.ts` | IssuesRepository | `listIssueDeps` |  3062 | yes | `apps/server/src/migrations/integrity.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/server/src/issues.test.ts`, `apps/server/src/migrations/integrity.test.ts` +1 |
| `apps/server/src/store/issues.ts` | IssuesRepository | `listAllIssueDeps` |  3070 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire | — |
| `apps/server/src/store/issues.ts` | IssuesRepository | `listDependents` |  3074 | yes | server:services, server:boundary, server:normalized-wire | `apps/server/src/store.issues.test.ts` |
| `apps/server/src/store/issues.ts` | IssuesRepository | `addIssueComment` |  3080 | yes | `apps/server/src/migrations/integrity.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/server/src/migrations/integrity.test.ts`, `apps/server/src/store.issues.test.ts` |
| `apps/server/src/store/issues.ts` | IssuesRepository | `listIssueComments` |  3093 | yes | `apps/server/src/migrations/integrity.test.ts` — also server:services, server:boundary | `apps/server/src/characterization.test.ts`, `apps/server/src/issues.test.ts` +5 |
| `apps/server/src/store/issues.ts` | IssuesRepository | `countIssueComments` |  3152 | yes | server:services, server:boundary, server:normalized-wire | — |
| `apps/server/src/store/issues.ts` | IssuesRepository | `countIssueCommentsByIssue` |  3161 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire | — |
| `apps/server/src/store/issues.ts` | IssuesRepository | `searchIssueComments` |  3168 | yes | server:boundary | — |
| `apps/server/src/store/issues.ts` | IssuesRepository | `backfillLegacyWorktreeMachineIds` |  2900 | **no** | — | `apps/server/src/store.legacy-worktree-machine.test.ts` |
| `apps/server/src/store/issues.ts` | IssuesRepository | `addIssueMessage` |  3213 | yes | `apps/server/src/migrations/integrity.test.ts` — also server:services, server:boundary | `apps/server/src/issues.test.ts`, `apps/server/src/migrations/integrity.test.ts` +2 |
| `apps/server/src/store/issues.ts` | IssuesRepository | `getIssueMessage` |  3226 | yes | server:services, server:boundary | `apps/server/src/modules/messages/authz.test.ts`, `apps/server/src/modules/messages/multi-user.test.ts` +1 |
| `apps/server/src/store/issues.ts` | IssuesRepository | `listIssueMessages` |  3231 | yes | `apps/server/src/migrations/integrity.test.ts` — also server:services, server:boundary | `apps/server/src/migrations/integrity.test.ts`, `apps/server/src/modules/messages/multi-user.test.ts` +1 |
| `apps/server/src/store/issues.ts` | IssuesRepository | `legacyWorktreeContradictionSql` |  2943 | **no** | — | `apps/server/src/store.legacy-worktree-machine.test.ts` |
| `apps/server/src/store/issues.ts` | IssuesRepository | `countUnreadIssueMessages` |  3241 | yes | server:services, server:boundary | `apps/server/src/issues.test.ts`, `apps/server/src/modules/messages/characterization.delivery.test.ts` +2 |
| `apps/server/src/store/issues.ts` | IssuesRepository | `markIssueMessagesRead` |  3257 | yes | server:services, server:boundary | `apps/server/src/modules/messages/service.test.ts`, `apps/server/src/store.issues.test.ts` |
| `apps/server/src/store/issues.ts` | IssuesRepository | `listIssueMessageReadAt` |  3276 | yes | server:boundary | `apps/server/src/store.issues.test.ts` |
| `apps/server/src/store/issues.ts` | IssuesRepository | `listIssueUserState` | 1109 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/server/src/store.issues.test.ts` |
| `apps/server/src/store/issues.ts` | IssuesRepository | `getIssueUserState` |  3338 | yes | server:boundary | `apps/server/src/issues.test.ts`, `apps/server/src/store.issues.test.ts` +1 |
| `apps/server/src/store/issues.ts` | IssuesRepository | `setIssueUserState` |  3355 | yes | server:boundary | `apps/server/src/issues.test.ts`, `apps/server/src/store.issues.test.ts` +1 |
| `apps/server/src/store/issues.ts` | IssuesRepository | `purgeIssueUserState` |  3392 | **no** | — | — |
| `apps/server/src/store/issues.ts` | IssuesRepository | `claimIssueMessage` |  3399 | yes | server:boundary | `apps/server/src/store.issues.test.ts` |
| `apps/server/src/store/issues.ts` | IssuesRepository | `deleteIssueMessagesForIssue` |  3404 | yes | server:boundary | — |
| `apps/server/src/store/issues.ts` | IssuesRepository | `deleteIssueChildRows` |  3408 | yes | server:boundary | `apps/server/src/store.issues.test.ts` |
| `apps/server/src/store/locks.ts` | LocksRepository | `getLock` |  320 | yes | server:services | — |
| `apps/server/src/store/locks.ts` | LocksRepository | `listLocks` |  324 | yes | server:services | — |
| `apps/server/src/store/locks.ts` | LocksRepository | `listExpiredLocks` |  329 | yes | server:services | — |
| `apps/server/src/store/locks.ts` | LocksRepository | `listLocksHeldBySession` |  335 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary | — |
| `apps/server/src/store/locks.ts` | LocksRepository | `upsertLock` |  341 | yes | server:services | — |
| `apps/server/src/store/locks.ts` | LocksRepository | `renewLock` |  357 | yes | server:services | — |
| `apps/server/src/store/locks.ts` | LocksRepository | `deleteLock` |  368 | yes | server:services | — |
| `apps/server/src/store/locks.ts` | LocksRepository | `listWaiters` |  373 | yes | server:services | `apps/server/src/modules/lock/service.test.ts` |
| `apps/server/src/store/locks.ts` | LocksRepository | `enqueueWaiter` |  380 | yes | server:services | — |
| `apps/server/src/store/locks.ts` | LocksRepository | `removeWaiter` |  393 | yes | server:services | — |
| `apps/server/src/store/locks.ts` | LocksRepository | `removeWaiterBySession` |  397 | yes | server:services | — |
| `apps/server/src/store/locks.ts` | LocksRepository | `listWaitsBySession` |  410 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary | — |
| `apps/server/src/store/machines.ts` | MachinesRepository | `legacyMachineSentinelSites` |  1010 | yes | `apps/server/src/migrations/change-provenance-upgrade.test.ts`, `apps/server/src/migrations/convergence.test.ts`, `apps/server/src/migrations/integrity.test.ts` +11 more — also server:services, server:boundary, server:normalized-wire | `apps/server/src/machine-identity.test.ts` |
| `apps/server/src/store/machines.ts` | MachinesRepository | `upsertMachine` |  1025 | yes | `apps/server/src/store/grants.test.ts`, `apps/server/src/store/machines.build.test.ts`, `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/server/src/browser-open.test.ts`, `apps/server/src/enrollment-durability.test.ts` +28 |
| `apps/server/src/store/machines.ts` | MachinesRepository | `listMachines` |  1065 | yes | `apps/server/src/store/grants.test.ts`, `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/daemon/src/grant-apply.e2e.test.ts`, `apps/daemon/test/build-report-compiled.bun.test.ts` +18 |
| `apps/server/src/store/machines.ts` | MachinesRepository | `getMachine` |  1087 | yes | `apps/server/src/store/grants.test.ts`, `apps/server/src/store/machines.build.test.ts`, `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/server/src/enrollment-durability.test.ts`, `apps/server/src/gateway/peer-handshake.build.test.ts` +8 |
| `apps/server/src/store/machines.ts` | MachinesRepository | `addMachineComponent` |  1150 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/server/src/modules/sessions/stop.test.ts` |
| `apps/server/src/store/machines.ts` | MachinesRepository | `setMachineInventory` |  1220 | yes | server:services, server:boundary | `apps/server/src/browser-open.test.ts`, `apps/server/src/modules/machines/login-propagation.test.ts` +6 |
| `apps/server/src/store/machines.ts` | MachinesRepository | `setMachineBuild` |  1281 | yes | `apps/server/src/store/machines.build.test.ts` — also server:services, server:boundary | `apps/server/src/modules/machines/version-state.test.ts`, `apps/server/src/router.updates.test.ts` +1 |
| `apps/server/src/store/machines.ts` | MachinesRepository | `getMachineByToken` |  1403 | yes | server:services, server:boundary | `apps/server/src/enrollment-durability.test.ts`, `apps/server/src/store.machines.test.ts` |
| `apps/server/src/store/machines.ts` | MachinesRepository | `setUpdateChannel` |  1531 | yes | server:boundary | `apps/daemon/src/grant-apply.e2e.test.ts`, `apps/server/src/router.updates.test.ts` |
| `apps/server/src/store/machines.ts` | MachinesRepository | `renameMachine` |  1544 | yes | server:services, server:boundary | `apps/server/src/relay.bind-storm.test.ts`, `apps/server/src/sessions.ledger.test.ts` +1 |
| `apps/server/src/store/machines.ts` | MachinesRepository | `setMachineOwner` |  1570 | yes | server:services, server:boundary | `apps/server/src/modules/machines/service.test.ts` |
| `apps/server/src/store/machines.ts` | MachinesRepository | `deleteMachine` |  1700 | yes | server:boundary | `apps/server/src/enrollment-durability.test.ts`, `apps/server/src/store.machines.test.ts` |
| `apps/server/src/store/machines.ts` | MachinesRepository | `touchMachine` |  1714 | yes | server:services, server:boundary | `apps/server/src/modules/machines/service.test.ts`, `apps/server/src/store.machines.test.ts` |
| `apps/server/src/store/machines.ts` | MachinesRepository | `setSupervisorPresence` |  1306 | **no** | — | `apps/server/src/store/machines.build.test.ts` |
| `apps/server/src/store/machines.ts` | MachinesRepository | `setServiceAssignment` |  1330 | **no** | — | — |
| `apps/server/src/store/machines.ts` | MachinesRepository | `setPresenceSource` |  1394 | **no** | — | — |
| `apps/server/src/store/maintenance.ts` | MaintenanceRepository | `getLease` | 35 | yes | server:services | — |
| `apps/server/src/store/maintenance.ts` | MaintenanceRepository | `putLease` | 42 | yes | server:services | — |
| `apps/server/src/store/maintenance.ts` | MaintenanceRepository | `getCommand` |  90 | yes | server:services | `apps/server/src/modules/maintenance/service.test.ts` |
| `apps/server/src/store/maintenance.ts` | MaintenanceRepository | `recordCommand` |  99 | yes | server:services | `apps/server/src/modules/maintenance/service.test.ts` |
| `apps/server/src/store/maintenance.ts` | MaintenanceRepository | `pruneCommandsBatch` |  117 | yes | server:services | — |
| `apps/server/src/store/messages.ts` | MessagesRepository | `addMessage` |  1865 | yes | server:services, server:boundary | `apps/server/src/issues.test.ts`, `apps/server/src/modules/issues/service/mail-pending.test.ts` +10 |
| `apps/server/src/store/messages.ts` | MessagesRepository | `getMessage` |  1941 | yes | server:services, server:boundary | `apps/daemon/src/queue-drain-reconnect.integration.test.ts`, `apps/server/src/issues.test.ts` +8 |
| `apps/server/src/store/messages.ts` | MessagesRepository | `listMessagesFor` |  1983 | yes | server:services, server:boundary | `apps/server/src/modules/messages/characterization.delivery.refusals.test.ts`, `apps/server/src/modules/messages/service.test.ts` +1 |
| `apps/server/src/store/messages.ts` | MessagesRepository | `pendingForSessionProof` | 210 | yes | server:boundary | `apps/server/src/terminal-hibernation-proof.test.ts` |
| `apps/server/src/store/messages.ts` | MessagesRepository | `listLedger` |  1995 | yes | server:services, server:boundary | `apps/server/src/modules/sessions/oracle-ask-upload.test.ts`, `apps/server/src/relay.test.ts` |
| `apps/server/src/store/messages.ts` | MessagesRepository | `queuedPositionForSession` |  2028 | yes | server:services, server:boundary | — |
| `apps/server/src/store/messages.ts` | MessagesRepository | `pendingForPage` | 283 | yes | server:services, server:boundary | — |
| `apps/server/src/store/messages.ts` | MessagesRepository | `pendingHighWater` | 312 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary | — |
| `apps/server/src/store/messages.ts` | MessagesRepository | `latestPendingOperatorForSession` |  2178 | yes | server:services | — |
| `apps/server/src/store/messages.ts` | MessagesRepository | `listPendingSenders` |  2184 | **no** | — | — |
| `apps/server/src/store/messages.ts` | MessagesRepository | `pendingSummary` |  2189 | yes | server:boundary | — |
| `apps/server/src/store/messages.ts` | MessagesRepository | `countQueued` | 376 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire | — |
| `apps/server/src/store/messages.ts` | MessagesRepository | `countPending` |  2193 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/server/src/issues.test.ts`, `apps/server/src/modules/messages/characterization.delivery.refusals.test.ts` +2 |
| `apps/server/src/store/messages.ts` | MessagesRepository | `recordRead` |  2207 | yes | server:services, server:boundary | `apps/server/src/modules/issues/service/mail-pending.test.ts` |
| `apps/server/src/store/messages.ts` | MessagesRepository | `existingMessageIds` |  2222 | yes | server:services, server:boundary | — |
| `apps/server/src/store/messages.ts` | MessagesRepository | `readReceipts` |  2237 | yes | server:services, server:boundary | `apps/server/src/issues.test.ts`, `apps/server/src/modules/messages/characterization.delivery.refusals.test.ts` |
| `apps/server/src/store/messages.ts` | MessagesRepository | `selfSentIds` |  2248 | yes | server:services, server:boundary | — |
| `apps/server/src/store/messages.ts` | MessagesRepository | `pendingSummaryForSession` |  2258 | yes | server:services, server:boundary | — |
| `apps/server/src/store/messages.ts` | MessagesRepository | `countPendingForSession` |  2292 | yes | server:services | `apps/server/src/modules/issues/service/mail-pending.test.ts`, `apps/server/src/modules/messages/service.test.ts` |
| `apps/server/src/store/messages.ts` | MessagesRepository | `listPendingSendersForSession` |  2297 | yes | server:services | `apps/server/src/modules/issues/service/mail-pending.test.ts` |
| `apps/server/src/store/messages.ts` | MessagesRepository | `alreadyCommunicated` |  2310 | yes | server:boundary | — |
| `apps/server/src/store/messages.ts` | MessagesRepository | `markInjected` | 577 | yes | server:services, server:boundary | `apps/server/src/issues.test.ts`, `apps/server/src/modules/messages/service.test.ts` |
| `apps/server/src/store/messages.ts` | MessagesRepository | `markDeliveryAbandoned` |  2475 | yes | server:services, server:boundary | `apps/server/src/modules/messages/service.test.ts` |
| `apps/server/src/store/messages.ts` | MessagesRepository | `retractOptimisticDelivery` | 649 | yes | server:services | — |
| `apps/server/src/store/messages.ts` | MessagesRepository | `markSendRefused` | 709 | yes | server:services | — |
| `apps/server/src/store/messages.ts` | MessagesRepository | `markDelivered` |  2513 | yes | server:services, server:boundary | `apps/server/src/modules/messages/service.test.ts` |
| `apps/server/src/store/messages.ts` | MessagesRepository | `markCancelled` |  2611 | yes | server:services | — |
| `apps/server/src/store/messages.ts` | MessagesRepository | `markDeliveredByPull` |  2671 | yes | server:services, server:boundary | — |
| `apps/server/src/store/messages.ts` | MessagesRepository | `markRead` |  2694 | yes | server:services | — |
| `apps/server/src/store/messages.ts` | MessagesRepository | `markDeadLetter` |  2728 | yes | server:services, server:boundary | — |
| `apps/server/src/store/messages.ts` | MessagesRepository | `clearInjected` | 820 | yes | server:services | — |
| `apps/server/src/store/messages.ts` | MessagesRepository | `listQueued` | 828 | yes | server:services, server:boundary | `apps/server/src/modules/messages/service.test.ts`, `apps/server/src/queue-drain-abandonment.test.ts` +1 |
| `apps/server/src/store/messages.ts` | MessagesRepository | `listQueuedPage` | 833 | yes | server:services, server:boundary | `apps/server/src/modules/messages/service.test.ts` |
| `apps/server/src/store/messages.ts` | MessagesRepository | `recordWakeCooldown` |  2834 | yes | server:services | — |
| `apps/server/src/store/messages.ts` | MessagesRepository | `getWakeCooldown` |  2838 | yes | server:services, server:boundary | `apps/server/src/modules/messages/authz.test.ts`, `apps/server/src/modules/messages/service.test.ts` |
| `apps/server/src/store/messages.ts` | MessagesRepository | `expireObserved` |  2917 | yes | server:services | `apps/server/src/modules/messages/service.test.ts` |
| `apps/server/src/store/messages.ts` | MessagesRepository | `markAcked` |  2945 | yes | server:services | `apps/server/src/modules/messages/service.test.ts` |
| `apps/server/src/store/messages.ts` | MessagesRepository | `listDeliveredUnacked` |  2961 | yes | server:services, server:boundary | — |
| `apps/server/src/store/messages.ts` | MessagesRepository | `listSettleNotifiable` |  2975 | yes | server:services | — |
| `apps/server/src/store/messages.ts` | MessagesRepository | `markReminded` |  2980 | yes | server:services | — |
| `apps/server/src/store/notification-facts.ts` | NotificationFactsRepository | `claim` |  183 | yes | server:services, server:boundary | `apps/server/src/modules/messages/gate-agent.test.ts` |
| `apps/server/src/store/notification-facts.ts` | NotificationFactsRepository | `hasActive` |  196 | yes | server:boundary | `apps/server/src/restart-notification-storm.integration.test.ts` |
| `apps/server/src/store/notification-facts.ts` | NotificationFactsRepository | `retire` |  201 | yes | server:services, server:boundary | `apps/server/src/modules/messages/gate-agent.test.ts` |
| `apps/server/src/store/notification-facts.ts` | NotificationFactsRepository | `retireFactKey` |  207 | yes | server:boundary | — |
| `apps/server/src/store/notification-facts.ts` | NotificationFactsRepository | `retireFactKeyPrefix` |  217 | yes | server:boundary | — |
| `apps/server/src/store/notification-facts.ts` | NotificationFactsRepository | `retireByIssue` |  226 | yes | server:boundary | — |
| `apps/server/src/store/notification-facts.ts` | NotificationFactsRepository | `retireExpired` |  230 | yes | server:boundary | — |
| `apps/server/src/store/notification-facts.ts` | NotificationArbiter | `claim` |  246 | yes | server:services, server:boundary | `apps/server/src/modules/messages/service.test.ts`, `apps/server/src/steward.test.ts` |
| `apps/server/src/store/notification-facts.ts` | NotificationArbiter | `isClaimed` |  263 | yes | server:boundary | — |
| `apps/server/src/store/notification-facts.ts` | NotificationArbiter | `retire` |  267 | yes | server:services, server:boundary | `apps/server/src/steward.test.ts` |
| `apps/server/src/store/notification-facts.ts` | NotificationArbiter | `retireFactKey` |  272 | yes | server:boundary | — |
| `apps/server/src/store/notification-facts.ts` | NotificationArbiter | `retireFactKeyPrefix` |  277 | yes | server:boundary | — |
| `apps/server/src/store/notification-facts.ts` | NotificationArbiter | `retireByIssue` |  281 | yes | server:boundary | — |
| `apps/server/src/store/notification-facts.ts` | NotificationArbiter | `retireExpired` |  285 | yes | server:boundary | — |
| `apps/server/src/store/observation-checkpoints.ts` | ObservationCheckpointsRepository | `loadAll` | 142 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire | — |
| `apps/server/src/store/observation-checkpoints.ts` | ObservationCheckpointsRepository | `get` |  470 | yes | `apps/server/src/store/json-column-corruption-oracle.test.ts`, `apps/server/src/store/observation-checkpoints.test.ts`, `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary | `apps/server/src/causal-observation-gate.test.ts`, `apps/server/src/modules/sessions/oracle-commands.test.ts` +6 |
| `apps/server/src/store/observation-checkpoints.ts` | ObservationCheckpointsRepository | `advanceGeneration` |  496 | yes | `apps/server/src/store/json-column-corruption-oracle.test.ts`, `apps/server/src/store/observation-checkpoints.test.ts`, `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary | `apps/server/src/causal-observation-gate.test.ts`, `apps/server/src/store/json-column-corruption-oracle.test.ts` +2 |
| `apps/server/src/store/observation-checkpoints.ts` | ObservationCheckpointsRepository | `rebindExact` |  664 | yes | `apps/server/src/store/observation-checkpoints.test.ts` — also server:boundary | `apps/server/src/store/observation-checkpoints.test.ts` |
| `apps/server/src/store/observation-checkpoints.ts` | ObservationCheckpointsRepository | `save` | 331 | yes | `apps/server/src/store/json-column-corruption-oracle.test.ts`, `apps/server/src/store/observation-checkpoints.test.ts` — also server:boundary | `apps/server/src/store/json-column-corruption-oracle.test.ts`, `apps/server/src/store/observation-checkpoints.test.ts` |
| `apps/server/src/store/observation-checkpoints.ts` | ObservationCheckpointsRepository | `getTerminalCandidate` | 359 | yes | `apps/server/src/store/json-column-corruption-oracle.test.ts`, `apps/server/src/store/observation-checkpoints.test.ts`, `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary | `apps/server/src/restart-notification-storm.integration.test.ts`, `apps/server/src/store/json-column-corruption-oracle.test.ts` +1 |
| `apps/server/src/store/observation-checkpoints.ts` | ObservationCheckpointsRepository | `recordTerminalCandidate` | 385 | yes | `apps/server/src/store/json-column-corruption-oracle.test.ts` — also server:boundary | `apps/server/src/store/json-column-corruption-oracle.test.ts` |
| `apps/server/src/store/observation-checkpoints.ts` | ObservationCheckpointsRepository | `confirmTerminalCandidate` | 444 | yes | server:boundary | `apps/server/src/terminal-hibernation-proof.test.ts` |
| `apps/server/src/store/observation-checkpoints.ts` | ObservationCheckpointsRepository | `renewTerminalCandidate` | 493 | yes | server:boundary | — |
| `apps/server/src/store/observation-checkpoints.ts` | ObservationCheckpointsRepository | `consumeTerminalCandidate` | 538 | yes | server:boundary | — |
| `apps/server/src/store/observation-checkpoints.ts` | ObservationCheckpointsRepository | `cancelTerminalCandidate` | 564 | yes | `apps/server/src/store/observation-checkpoints.test.ts` — also server:services, server:boundary | — |
| `apps/server/src/store/observation-checkpoints.ts` | ObservationCheckpointsRepository | `purge` |  780 | yes | `apps/server/src/store/observation-checkpoints.test.ts` — also server:boundary | `apps/server/src/relay.test.ts` |
| `apps/server/src/store/quota-history.ts` | QuotaHistoryRepository | `record` |  501 | yes | `apps/server/src/store/quota-history.test.ts` | `apps/server/src/store/quota-history.test.ts` |
| `apps/server/src/store/quota-history.ts` | QuotaHistoryRepository | `list` |  581 | yes | `apps/server/src/store/quota-history.test.ts` | `apps/server/src/store/quota-history.test.ts` |
| `apps/server/src/store/quota-history.ts` | QuotaHistoryRepository | `trail` |  597 | yes | `apps/server/src/store/quota-history.test.ts` | `apps/server/src/store/quota-history.test.ts` |
| `apps/server/src/store/quota-history.ts` | QuotaHistoryRepository | `prune` |  611 | yes | `apps/server/src/store/quota-history.test.ts` — also server:services, server:boundary | `apps/server/src/store/quota-history.test.ts` |
| `apps/server/src/store/quota-history.ts` | QuotaHistoryRepository | `countAll` |  620 | yes | `apps/server/src/store/quota-history.test.ts` | `apps/server/src/store/quota-history.test.ts` |
| `apps/server/src/store/read-watermarks.ts` | ReadWatermarksRepository | `getRecapWatermark` |  74 | **no** | — | — |
| `apps/server/src/store/read-watermarks.ts` | ReadWatermarksRepository | `setRecapWatermark` |  89 | **no** | — | — |
| `apps/server/src/store/repos.ts` | ReposRepository | `invalidateRegistry` |  388 | yes | `apps/server/src/migrations/pre-migrated-fixture.test.ts`, `apps/server/src/store/repos-read-cost.test.ts` — also server:services, server:boundary, server:normalized-wire | — |
| `apps/server/src/store/repos.ts` | ReposRepository | `listRepoPaths` |  393 | yes | `apps/server/src/migrations/pre-migrated-fixture.test.ts`, `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/server/src/machine-capability-guard.test.ts`, `apps/server/src/migrations/pre-migrated-fixture.test.ts` +3 |
| `apps/server/src/store/repos.ts` | ReposRepository | `listRepos` |  429 | yes | `apps/server/src/migrations/integrity.test.ts`, `apps/server/src/migrations/pre-migrated-fixture.test.ts`, `apps/server/src/store/json-column-corruption-oracle.test.ts` +2 more — also server:services, server:boundary, server:normalized-wire | `apps/server/src/machine-identity.test.ts`, `apps/server/src/modules/sessions/find-repo-on-machine.test.ts` +9 |
| `apps/server/src/store/repos.ts` | ReposRepository | `isPrefixTaken` |  468 | yes | `apps/server/src/migrations/pre-migrated-fixture.test.ts`, `apps/server/src/store/repos-read-cost.test.ts` — also server:services, server:boundary, server:normalized-wire | — |
| `apps/server/src/store/repos.ts` | ReposRepository | `derivePrefixFor` |  473 | yes | `apps/server/src/migrations/pre-migrated-fixture.test.ts` — also server:services, server:boundary, server:normalized-wire | — |
| `apps/server/src/store/repos.ts` | ReposRepository | `prefixForRepoId` |  479 | yes | `apps/server/src/migrations/pre-migrated-fixture.test.ts`, `apps/server/src/store/repos-read-cost.test.ts`, `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/server/src/machine-identity.test.ts` |
| `apps/server/src/store/repos.ts` | ReposRepository | `prefixForPath` |  488 | yes | `apps/server/src/store/repos-read-cost.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/server/src/issues.test.ts`, `apps/server/src/store.refs.test.ts` +1 |
| `apps/server/src/store/repos.ts` | ReposRepository | `repoForPrefix` |  504 | yes | server:boundary | `apps/server/src/store.refs.test.ts` |
| `apps/server/src/store/repos.ts` | ReposRepository | `ensurePrefixForRepoId` |  513 | yes | `apps/server/src/migrations/pre-migrated-fixture.test.ts` — also server:services, server:boundary, server:normalized-wire | — |
| `apps/server/src/store/repos.ts` | ReposRepository | `setRepoPrefix` |  549 | yes | `apps/server/src/store/repos-read-cost.test.ts` — also server:boundary | `apps/server/src/store.refs.test.ts`, `apps/server/src/store/repos-read-cost.test.ts` |
| `apps/server/src/store/repos.ts` | ReposRepository | `nextDraftSeq` |  668 | yes | server:services, server:boundary | `apps/server/src/store.refs.test.ts` |
| `apps/server/src/store/repos.ts` | ReposRepository | `addRepo` |  692 | yes | `apps/server/src/migrations/pre-migrated-fixture.test.ts`, `apps/server/src/store/repos-read-cost.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/server/src/issues.attach.test.ts`, `apps/server/src/issues.normalized-wire.test.ts` +20 |
| `apps/server/src/store/repos.ts` | ReposRepository | `updateRepoOrigin` |  807 | yes | server:boundary | `apps/server/src/store.repo-id.test.ts`, `apps/server/src/store.test.ts` |
| `apps/server/src/store/repos.ts` | ReposRepository | `resolveRepoIdForPath` |  997 | yes | `apps/server/src/migrations/integrity.test.ts`, `apps/server/src/store/json-column-corruption-oracle.test.ts`, `apps/server/src/store/repos-read-cost.test.ts` +1 more — also server:services, server:boundary, server:normalized-wire | `apps/server/src/store-issues.test.ts`, `apps/server/src/store.repo-id.test.ts` +2 |
| `apps/server/src/store/repos.ts` | ReposRepository | `repoIdResolver` |  1031 | yes | `apps/server/src/migrations/integrity.test.ts`, `apps/server/src/store/json-column-corruption-oracle.test.ts`, `apps/server/src/store/repos-read-cost.test.ts` +1 more — also server:services, server:boundary, server:normalized-wire | — |
| `apps/server/src/store/repos.ts` | ReposRepository | `removeRepo` |  1178 | yes | `apps/server/src/store/repos-read-cost.test.ts` — also server:boundary | `apps/server/src/store.machines.test.ts`, `apps/server/src/store.test.ts` +1 |
| `apps/server/src/store/repos.ts` | ReposRepository | `legacyRepoResidue` |  1216 | yes | `apps/server/src/migrations/change-provenance-upgrade.test.ts`, `apps/server/src/migrations/convergence.test.ts`, `apps/server/src/migrations/integrity.test.ts` +11 more — also server:services, server:boundary, server:normalized-wire | — |
| `apps/server/src/store/server-secrets.ts` | ServerSecretsRepository | `putNativeLoginTransfer` | 73 | yes | `apps/server/src/store/server-secrets.test.ts` — also server:services | `apps/server/src/store/server-secrets.test.ts` |
| `apps/server/src/store/server-secrets.ts` | ServerSecretsRepository | `getNativeLoginTransfer` | 83 | yes | `apps/server/src/store/server-secrets.test.ts` — also server:services | `apps/server/src/modules/machines/login-propagation.test.ts`, `apps/server/src/store/server-secrets.test.ts` |
| `apps/server/src/store/server-secrets.ts` | ServerSecretsRepository | `clearNativeLoginTransfer` | 99 | yes | `apps/server/src/store/server-secrets.test.ts` — also server:services | `apps/server/src/store/server-secrets.test.ts` |
| `apps/server/src/store/server-secrets.ts` | ServerSecretsRepository | `get` |  376 | yes | `apps/server/src/migrations/server-secret-store.test.ts` — also server:services, server:boundary | `apps/server/src/migrations/server-secret-store.test.ts`, `scripts/audit-client-secrets.test.ts` |
| `apps/server/src/store/server-secrets.ts` | ServerSecretsRepository | `getOrEmpty` |  465 | yes | `apps/server/src/migrations/server-secret-store.test.ts` — also server:services, server:boundary | `apps/server/src/migrations/server-secret-store.test.ts`, `apps/server/src/modules/settings/wiring.test.ts` +1 |
| `apps/server/src/store/server-secrets.ts` | ServerSecretsRepository | `set` |  477 | yes | `apps/server/src/migrations/server-secret-store.test.ts` — also server:services, server:boundary | `apps/server/src/migrations/server-secret-store.test.ts`, `apps/server/src/relay.test.ts` |
| `apps/server/src/store/server-secrets.ts` | ServerSecretsRepository | `apiKeyFor` | 167 | yes | server:boundary | — |
| `apps/server/src/store/server-secrets.ts` | ServerSecretsRepository | `clear` |  486 | yes | `apps/server/src/migrations/server-secret-store.test.ts` — also server:services | `apps/server/src/migrations/server-secret-store.test.ts` |
| `apps/server/src/store/server-secrets.ts` | ServerSecretsRepository | `updatedAt` |  491 | yes | `apps/server/src/migrations/server-secret-store.test.ts` | `apps/server/src/migrations/server-secret-store.test.ts` |
| `apps/server/src/store/server-secrets.ts` | ServerSecretsRepository | `presence` |  505 | yes | `apps/server/src/migrations/server-secret-store.test.ts`, `apps/server/src/store/server-secrets.test.ts` — also server:services | `apps/server/src/migrations/server-secret-store.test.ts`, `apps/server/src/modules/machines/login-propagation.test.ts` +2 |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `loadSessions` |  1823 | yes | `apps/server/src/store/runtime-events.test.ts`, `apps/server/src/store/session-by-resume-value.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/server/src/characterization.test.ts`, `apps/server/src/feed-bootstrap-scaling.test.ts` +24 |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `getSession` |  1857 | yes | `apps/server/src/store/runtime-events.test.ts`, `apps/server/src/store/session-attribution.test.ts`, `apps/server/src/store/session-oom-death.test.ts` +1 more — also server:services, server:boundary | `apps/server/src/machine-identity.test.ts`, `apps/server/src/modules/sessions/session-requested-model-reload.test.ts` +7 |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `findSessionByResumeValue` |  1903 | yes | `apps/server/src/store/session-by-resume-value.test.ts` | `apps/server/src/store/session-by-resume-value.test.ts` |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `getSessions` |  1914 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire | — |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `findSessionsByResumeValues` |  1932 | yes | server:boundary | — |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `listSessionsByResumeValues` |  1959 | yes | server:services | — |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `findSessionsByIssueIds` |  1990 | yes | server:services, server:boundary | — |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `loadDeletedSessions` |  2196 | yes | server:services, server:boundary | `apps/server/src/modules/sessions/oracle-attribution.test.ts`, `apps/server/src/modules/sessions/oracle-commands.test.ts` +4 |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `loadDeletedSessionsForIssue` |  2201 | yes | server:boundary | `apps/server/src/relay.issue-session-delete.test.ts`, `apps/server/src/store.test.ts` |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `upsertSession` | 325 | yes | `apps/server/src/store/runtime-events.test.ts`, `apps/server/src/store/session-attribution.test.ts`, `apps/server/src/store/session-by-resume-value.test.ts` +2 more — also server:services, server:boundary, server:normalized-wire | `apps/server/src/issues.attach.test.ts`, `apps/server/src/issues.normalized-wire.bench.test.ts` +17 |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `softDeleteSessions` |  2291 | yes | `apps/server/src/store/session-by-resume-value.test.ts` — also server:services, server:boundary | `apps/server/src/relay.draft-reap.test.ts`, `apps/server/src/store.test.ts` +1 |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `softDeleteForIssue` |  2308 | yes | server:boundary | `apps/server/src/store.test.ts` |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `restoreDeletedForIssue` |  2318 | yes | server:boundary | `apps/server/src/store.test.ts` |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `detachTombstonesFromIssue` |  2348 | yes | server:services, server:boundary | `apps/server/src/relay.draft-reap.test.ts` |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `detachDanglingIssueReferences` |  2365 | yes | `apps/server/src/migrations/change-provenance-upgrade.test.ts`, `apps/server/src/migrations/convergence.test.ts`, `apps/server/src/migrations/integrity.test.ts` +11 more — also server:services, server:boundary, server:normalized-wire | `apps/server/src/relay.draft-reap.test.ts` |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `purgeSession` |  2372 | yes | `apps/server/src/store/observation-checkpoints.test.ts` — also server:boundary | `apps/server/src/relay.draft-reap.test.ts`, `apps/server/src/sessions.refs.test.ts` +2 |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `listPins` | 603 | yes | server:services, server:boundary | `apps/server/src/modules/sessions/oracle-decomposition.test.ts`, `apps/server/src/modules/sessions/oracle-session-state.test.ts` +2 |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `setPin` | 619 | yes | server:services, server:boundary | `apps/server/src/store.test.ts` |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `listReadAt` |  2554 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/server/src/modules/sessions/oracle-commands.test.ts`, `apps/server/src/modules/sessions/oracle-decomposition.test.ts` +1 |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `getReadAt` |  2593 | yes | server:services, server:boundary | `apps/server/src/modules/sessions/oracle-session-state.test.ts`, `apps/server/src/session-cutover.audit.test.ts` +2 |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `markSessionRead` |  2602 | yes | server:services, server:boundary | `apps/server/src/modules/sessions/archive-park.test.ts`, `apps/server/src/modules/sessions/auto-archive-observed.test.ts` +4 |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `markSessionUnread` |  2617 | yes | server:services, server:boundary | `apps/server/src/modules/sessions/auto-archive-observed.test.ts`, `apps/server/src/relay.test.ts` +1 |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `clearAllReadAt` |  2631 | yes | server:services, server:boundary | — |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `listSnoozes` |  2644 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/server/src/modules/sessions/oracle-decomposition.test.ts`, `apps/server/src/modules/sessions/oracle-errors.test.ts` +6 |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `setSnooze` |  2674 | yes | server:services, server:boundary | `apps/server/src/relay.outbox.test.ts`, `apps/server/src/relay.test.ts` +3 |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `clearSnooze` |  2692 | yes | server:services, server:boundary | `apps/server/src/relay.test.ts`, `apps/server/src/store.test.ts` |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `hasAnySnooze` |  2696 | yes | server:services, server:boundary | — |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `clearAllSnoozes` |  2703 | yes | server:boundary | — |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `listOffers` |  2713 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/server/src/store.test.ts` |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `setOffer` |  2737 | yes | server:services, server:boundary | `apps/server/src/modules/sessions/oracle-idempotency.test.ts`, `apps/server/src/offer.test.ts` +2 |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `offerCreatedAt` |  2754 | yes | server:services, server:boundary | `apps/server/src/offer.test.ts` |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `clearOffer` |  2768 | yes | server:services, server:boundary | `apps/server/src/offer.test.ts`, `apps/server/src/store.test.ts` |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `listTabOrders` | 839 | yes | server:services, server:boundary | `apps/server/src/modules/sessions/oracle-decomposition.test.ts`, `apps/server/src/modules/sessions/oracle-errors.test.ts` +3 |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `setTabOrder` |  2792 | yes | server:services, server:boundary | `apps/server/src/store.test.ts` |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `loadDrafts` |  2833 | yes | server:services, server:boundary | `apps/server/src/modules/sessions/oracle-session-state.test.ts`, `apps/server/src/modules/sessions/session-start.test.ts` +2 |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `loadDraftTimes` | 927 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/server/src/store.test.ts` |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `setDraft` | 940 | yes | server:boundary | `apps/server/src/relay.test.ts`, `apps/server/src/store.test.ts` |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `loadDraftDocs` |  2876 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/server/src/relay.test.ts` |
| `apps/server/src/store/sessions.ts` | SessionsRepository | `setDraftDoc` |  2901 | yes | server:services, server:boundary | — |
| `apps/server/src/store/settings-audit.ts` | SettingsAuditRepository | `append` |  247 | yes | `apps/server/src/store/json-column-corruption-oracle.test.ts` — also server:services, server:boundary | `apps/server/src/modules/settings/wiring.test.ts`, `apps/server/src/store/json-column-corruption-oracle.test.ts` |
| `apps/server/src/store/settings-audit.ts` | SettingsAuditRepository | `list` |  293 | yes | `apps/server/src/store/json-column-corruption-oracle.test.ts` — also server:services | `apps/server/src/modules/settings/wiring.test.ts`, `apps/server/src/store/json-column-corruption-oracle.test.ts` |
| `apps/server/src/store/settings.ts` | SettingsRepository | `getSettings` |  418 | yes | `apps/server/src/migrations/change-provenance-upgrade.test.ts`, `apps/server/src/migrations/convergence.test.ts`, `apps/server/src/migrations/integrity.test.ts` +12 more — also server:services, server:boundary, server:normalized-wire | `apps/server/src/approvals-relay-e2e.test.ts`, `apps/server/src/modules/sessions/session-state/registry.test.ts` +9 |
| `apps/server/src/store/settings.ts` | SettingsRepository | `setSettings` |  445 | yes | `apps/server/src/store/user-preferences.test.ts` — also server:services, server:boundary | `apps/server/src/modules/sessions/session-state/registry.test.ts`, `apps/server/src/modules/sessions/spawn-account-env.test.ts` +5 |
| `apps/server/src/store/settings.ts` | SettingsRepository | `getSettingsFor` |  510 | yes | `apps/server/src/store/runtime-events.test.ts`, `apps/server/src/store/user-preferences.test.ts` — also server:services, server:boundary | `apps/server/src/modules/settings/service.commands.test.ts`, `apps/server/src/store/user-preferences.test.ts` |
| `apps/server/src/store/settings.ts` | SettingsRepository | `setSettingsFor` |  565 | yes | `apps/server/src/store/user-preferences.test.ts` — also server:services, server:boundary | `apps/server/src/approvals-relay-e2e.test.ts`, `apps/server/src/modules/settings/service.commands.test.ts` +4 |
| `apps/server/src/store/settings.ts` | SettingsRepository | `applyPreferencePatch` |  628 | yes | `apps/server/src/store/user-preferences.test.ts` — also server:services, server:boundary | `apps/server/src/store/user-preferences.test.ts` |
| `apps/server/src/store/settings.ts` | SettingsRepository | `preferenceFor` |  664 | yes | `apps/server/src/store/user-preferences.test.ts` | `apps/server/src/store/user-preferences.test.ts` |
| `apps/server/src/store/settings.ts` | SettingsRepository | `getModelCatalog` |  670 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary | `apps/server/src/relay.model-catalog.test.ts` |
| `apps/server/src/store/settings.ts` | SettingsRepository | `setModelCatalog` |  700 | yes | server:services, server:boundary | `apps/server/src/issues.test.ts`, `apps/server/src/modules/sessions/model-validation-wiring.test.ts` |
| `apps/server/src/store/table-writes.ts` | TableWrites | `subscribe` |  71 | yes | `apps/server/src/migrations/change-provenance-upgrade.test.ts`, `apps/server/src/migrations/convergence.test.ts`, `apps/server/src/migrations/integrity.test.ts` +12 more — also server:services, server:boundary, server:normalized-wire | — |
| `apps/server/src/store/table-writes.ts` | TableWrites | `wrote` |  78 | yes | `apps/server/src/store/repos-read-cost.test.ts` | `apps/server/src/store/repos-read-cost.test.ts` |
| `apps/server/src/store/transcript-costs.ts` | TranscriptCostsRepository | `record` |  266 | yes | server:services | `apps/server/src/modules/cost/service.test.ts` |
| `apps/server/src/store/transcript-costs.ts` | TranscriptCostsRepository | `forIssues` |  291 | yes | server:services | — |
| `apps/server/src/store/transcript-costs.ts` | TranscriptCostsRepository | `allAttributed` |  298 | yes | server:services | — |
| `apps/server/src/store/transcript-costs.ts` | TranscriptCostsRepository | `costedSessionIds` |  310 | **no** | — | — |
| `apps/server/src/store/transcript-costs.ts` | TranscriptCostsRepository | `latestWindowSinceMs` |  323 | yes | server:services | — |
| `apps/server/src/store/transcript-costs.ts` | TranscriptCostsRepository | `countAll` |  328 | yes | server:services | `apps/server/src/modules/cost/service.test.ts` |
| `apps/server/src/store/user-layout.ts` | UserLayoutRepository | `getSnapshot` |  234 | yes | `apps/server/src/modules/layout/service.test.ts`, `apps/server/src/store/user-layout.test.ts` — also server:services | `apps/server/src/modules/layout/authz.test.ts`, `apps/server/src/modules/layout/service.test.ts` +1 |
| `apps/server/src/store/user-layout.ts` | UserLayoutRepository | `get` |  275 | yes | `apps/server/src/store/user-layout.test.ts` | `apps/server/src/store/user-layout.test.ts` |
| `apps/server/src/store/user-layout.ts` | UserLayoutRepository | `set` |  294 | yes | `apps/server/src/store/user-layout.test.ts` | `apps/server/src/modules/layout/authz.test.ts`, `apps/server/src/modules/layout/service.test.ts` +1 |
| `apps/server/src/store/user-layout.ts` | UserLayoutRepository | `setMany` |  310 | yes | `apps/server/src/modules/layout/service.test.ts`, `apps/server/src/store/user-layout.test.ts` — also server:services | `apps/server/src/store/user-layout.test.ts` |
| `apps/server/src/store/user-layout.ts` | UserLayoutRepository | `clear` |  348 | yes | `apps/server/src/store/user-layout.test.ts` | `apps/server/src/modules/layout/service.test.ts`, `apps/server/src/store/user-layout.test.ts` |
| `apps/server/src/store/user-layout.ts` | UserLayoutRepository | `clearMany` |  352 | yes | `apps/server/src/modules/layout/service.test.ts` | — |
| `apps/server/src/store/user-layout.ts` | UserLayoutRepository | `keysFor` |  358 | yes | `apps/server/src/store/user-layout.test.ts` | `apps/server/src/store/user-layout.test.ts` |
| `apps/server/src/store/user-layout.ts` | UserDockShellRepository | `get` |  425 | yes | `apps/server/src/store/user-dock-shell.test.ts` | `apps/server/src/store/user-dock-shell.test.ts`, `apps/server/src/modules/shells/service.test.ts` |
| `apps/server/src/store/user-layout.ts` | UserDockShellRepository | `listForUser` |  433 | yes | `apps/server/src/store/user-dock-shell.test.ts` | `apps/server/src/store/user-dock-shell.test.ts`, `apps/server/src/modules/shells/service.test.ts` |
| `apps/server/src/store/user-layout.ts` | UserDockShellRepository | `tryClaim` |  446 | yes | `apps/server/src/store/user-dock-shell.test.ts` | `apps/server/src/store/user-dock-shell.test.ts`, `apps/server/src/modules/shells/service.test.ts` |
| `apps/server/src/store/user-layout.ts` | UserDockShellRepository | `set` |  462 | yes | `apps/server/src/store/user-dock-shell.test.ts` | `apps/server/src/store/user-dock-shell.test.ts`, `apps/server/src/modules/shells/service.test.ts` |
| `apps/server/src/store/user-layout.ts` | UserDockShellRepository | `remove` |  473 | yes | `apps/server/src/store/user-dock-shell.test.ts` | `apps/server/src/store/user-dock-shell.test.ts` |
| `apps/server/src/store/user-layout.ts` | UserDockShellRepository | `removeByWorktree` |  484 | yes | `apps/server/src/store/user-dock-shell.test.ts` | `apps/server/src/store/user-dock-shell.test.ts`, `apps/server/src/modules/shells/worktree-free.test.ts` |
| `apps/server/src/store/user-layout.ts` | UserDockShellRepository | `removeBySession` |  493 | yes | `apps/server/src/store/user-dock-shell.test.ts` | `apps/server/src/store/user-dock-shell.test.ts`, `apps/server/src/modules/shells/service.test.ts` |
| `apps/server/src/store/user-layout.ts` | UserDockShellRepository | `worktreeForSession` |  503 | yes | `apps/server/src/store/user-dock-shell.test.ts` | `apps/server/src/store/user-dock-shell.test.ts`, `apps/server/src/modules/shells/worktree-free.test.ts` |
| `apps/server/src/store/user-preferences.ts` | UserPreferencesRepository | `getFor` |  202 | yes | `apps/server/src/store/runtime-events.test.ts`, `apps/server/src/store/user-preferences.test.ts` — also server:services, server:boundary | — |
| `apps/server/src/store/user-preferences.ts` | UserPreferencesRepository | `get` |  219 | yes | `apps/server/src/migrations/personal-preference-store.test.ts`, `apps/server/src/store/user-preferences.test.ts` | `apps/server/src/migrations/personal-preference-store.test.ts`, `apps/server/src/store/user-preferences.test.ts` |
| `apps/server/src/store/user-preferences.ts` | UserPreferencesRepository | `set` |  239 | yes | `apps/server/src/store/user-preferences.test.ts` — also server:services, server:boundary | `apps/server/src/store/user-preferences.test.ts` |
| `apps/server/src/store/user-preferences.ts` | UserPreferencesRepository | `clear` |  267 | yes | `apps/server/src/store/user-preferences.test.ts` | `apps/server/src/store/user-preferences.test.ts` |
| `apps/server/src/store/user-preferences.ts` | UserPreferencesRepository | `keysFor` |  305 | yes | `apps/server/src/store/user-preferences.test.ts` | `apps/server/src/store/user-preferences.test.ts` |
| `apps/server/src/store/users.ts` | UsersRepository | `get` |  564 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/server/src/enrollment-durability.test.ts`, `apps/server/src/modules/sessions/oracle-decomposition.test.ts` +1 |
| `apps/server/src/store/users.ts` | UsersRepository | `roleOf` |  597 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/server/src/store-users-frame-cache.test.ts` |
| `apps/server/src/store/users.ts` | UsersRepository | `earliestAdmin` |  624 | yes | server:services, server:boundary | `apps/server/src/store/users-earliest-admin.test.ts`, `apps/server/src/server.open-mode.test.ts` |
| `apps/server/src/store/users.ts` | UsersRepository | `list` |  680 | yes | server:services, server:boundary | — |
| `apps/server/src/store/users.ts` | UsersRepository | `credentialFor` | 143 | yes | server:boundary | `apps/server/src/router.setup.test.ts` |
| `apps/server/src/store/users.ts` | UsersRepository | `hasPerUserCredentials` | 162 | yes | server:boundary | — |
| `apps/server/src/store/users.ts` | UsersRepository | `create` | 171 | yes | server:services, server:boundary | `apps/server/src/enrollment-durability.test.ts`, `apps/server/src/modules/fleet/authz.test.ts` +1 |
| `apps/server/src/store/users.ts` | UsersRepository | `setPasswordHash` | 196 | yes | server:boundary | `apps/server/src/auth-route.test.ts`, `apps/server/src/router.setup.test.ts` |
| `apps/server/src/store/workflows.ts` | WorkflowsRepository | `ownerOf` |  898 | yes | server:boundary | — |
| `apps/server/src/store/workflows.ts` | WorkflowsRepository | `listWorkflows` |  917 | yes | server:services | — |
| `apps/server/src/store/workflows.ts` | WorkflowsRepository | `getWorkflow` |  1086 | yes | server:services, server:boundary | — |
| `apps/server/src/store/workflows.ts` | WorkflowsRepository | `insertWorkflow` |  1091 | yes | `apps/server/src/store/json-column-corruption-oracle.test.ts` — also server:services, server:boundary | `apps/server/src/store/json-column-corruption-oracle.test.ts` |
| `apps/server/src/store/workflows.ts` | WorkflowsRepository | `listRevisions` |  1114 | yes | server:services | `apps/server/src/modules/workflows/engine.test.ts` |
| `apps/server/src/store/workflows.ts` | WorkflowsRepository | `getRevision` |  1118 | yes | `apps/server/src/store/json-column-corruption-oracle.test.ts` — also server:services, server:boundary | `apps/server/src/modules/workflows/engine.test.ts`, `apps/server/src/modules/workflows/service.test.ts` +1 |
| `apps/server/src/store/workflows.ts` | WorkflowsRepository | `insertRevision` |  1123 | yes | `apps/server/src/store/json-column-corruption-oracle.test.ts` — also server:services, server:boundary | `apps/server/src/store/json-column-corruption-oracle.test.ts` |
| `apps/server/src/store/workflows.ts` | WorkflowsRepository | `publishRevision` |  1157 | yes | server:services, server:boundary | — |
| `apps/server/src/store/workflows.ts` | WorkflowsRepository | `getBinding` |  1161 | yes | server:services, server:boundary | `apps/server/src/modules/workflows/engine.test.ts` |
| `apps/server/src/store/workflows.ts` | WorkflowsRepository | `listBindings` |  1169 | yes | server:services | `apps/server/src/modules/workflows/engine.test.ts` |
| `apps/server/src/store/workflows.ts` | WorkflowsRepository | `setBinding` |  1173 | yes | server:services, server:boundary | — |
| `apps/server/src/store/workflows.ts` | WorkflowsRepository | `listProfiles` | 380 | yes | server:services | — |
| `apps/server/src/store/workflows.ts` | WorkflowsRepository | `getProfile` | 388 | yes | server:services | — |
| `apps/server/src/store/workflows.ts` | WorkflowsRepository | `upsertProfile` | 395 | yes | server:services | — |
| `apps/server/src/store/workflows.ts` | WorkflowsRepository | `listRuns` |  1197 | yes | server:services, server:boundary | `apps/server/src/modules/workflows/engine.test.ts` |
| `apps/server/src/store/workflows.ts` | WorkflowsRepository | `getRun` |  1216 | yes | server:services, server:boundary | `apps/server/src/modules/workflows/engine.test.ts`, `apps/server/src/modules/workflows/service.test.ts` |
| `apps/server/src/store/workflows.ts` | WorkflowsRepository | `getRunSteps` |  1221 | yes | `apps/server/src/store/json-column-corruption-oracle.test.ts` — also server:services, server:boundary | `apps/server/src/modules/workflows/engine.test.ts`, `apps/server/src/modules/workflows/multi-user.test.ts` +1 |
| `apps/server/src/store/workflows.ts` | WorkflowsRepository | `listRunEvents` |  1239 | yes | server:services, server:boundary | — |
| `apps/server/src/store/workflows.ts` | WorkflowsRepository | `findLiveRun` |  1251 | yes | server:services, server:boundary | — |
| `apps/server/src/store/workflows.ts` | WorkflowsRepository | `findLiveRunForSession` |  1259 | yes | server:services | — |
| `apps/server/src/store/workflows.ts` | WorkflowsRepository | `insertRun` |  1264 | yes | `apps/server/src/store/json-column-corruption-oracle.test.ts` — also server:services, server:boundary | `apps/server/src/store/json-column-corruption-oracle.test.ts` |
| `apps/server/src/store/workflows.ts` | WorkflowsRepository | `updateRunStatus` |  1299 | yes | server:services, server:boundary | — |
| `apps/server/src/store/workflows.ts` | WorkflowsRepository | `updateStep` |  1307 | yes | server:services, server:boundary | — |
| `apps/server/src/store/workflows.ts` | WorkflowsRepository | `assignStep` |  1333 | yes | server:services, server:boundary | — |
| `apps/server/src/store/workflows.ts` | WorkflowsRepository | `resetStep` |  1337 | yes | server:services | — |
| `apps/server/src/store/workflows.ts` | WorkflowsRepository | `appendEvent` |  1350 | yes | `apps/server/src/store/json-column-corruption-oracle.test.ts` — also server:services, server:boundary | `apps/server/src/store/json-column-corruption-oracle.test.ts` |
| `packages/sync/src/adapters/sqlite/sync-repository.ts` | SyncRepository | `appendChanges` |  1064 | yes | `apps/server/src/migrations/restore.test.ts`, `apps/server/src/store/executor/span-side-effects.test.ts`, `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire, @podium/sync | `apps/server/src/characterization.test.ts`, `apps/server/src/feed-bootstrap-scaling.test.ts` +3 |
| `packages/sync/src/adapters/sqlite/sync-repository.ts` | SyncRepository | `latestChangeStatesGeneration` | 189 | yes | server:boundary | `apps/server/src/store.changes.test.ts` |
| `packages/sync/src/adapters/sqlite/sync-repository.ts` | SyncRepository | `maxChangeSeq` |  1168 | yes | `apps/server/src/migrations/restore.test.ts`, `apps/server/src/store/executor/span-side-effects.test.ts` — also server:services, server:boundary, server:normalized-wire, @podium/sync | `apps/server/src/characterization.test.ts`, `apps/server/src/feed-bootstrap-scaling.test.ts` +3 |
| `packages/sync/src/adapters/sqlite/sync-repository.ts` | SyncRepository | `minChangeSeq` |  1183 | yes | server:services, server:boundary, server:normalized-wire, @podium/sync | `apps/server/src/store.changes.test.ts`, `packages/sync/src/ledger.test.ts` |
| `packages/sync/src/adapters/sqlite/sync-repository.ts` | SyncRepository | `changesSince` |  1193 | yes | server:services, server:boundary, server:normalized-wire, @podium/sync | `apps/server/src/characterization.test.ts`, `apps/server/src/migrations/restore.test.ts` +2 |
| `packages/sync/src/adapters/sqlite/sync-repository.ts` | SyncRepository | `planChangePrune` |  1251 | yes | server:services, server:boundary, @podium/sync | `apps/server/src/characterization.test.ts`, `apps/server/src/modules/maintenance/service.test.ts` +2 |
| `packages/sync/src/adapters/sqlite/sync-repository.ts` | SyncRepository | `pruneChangeBatch` |  1277 | yes | server:services, server:boundary, @podium/sync | `apps/server/src/characterization.test.ts`, `apps/server/src/store.changes.test.ts` +1 |
| `packages/sync/src/adapters/sqlite/sync-repository.ts` | SyncRepository | `latestChangeStates` | 284 | yes | `apps/server/src/migrations/restore.test.ts`, `apps/server/src/store/executor/span-side-effects.test.ts`, `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire, @podium/sync | `apps/server/src/characterization.test.ts`, `apps/server/src/store.changes.test.ts` |
| `packages/sync/src/adapters/sqlite/sync-repository.ts` | SyncRepository | `getAppliedMutation` |  1338 | yes | server:services, server:boundary | `apps/server/src/characterization.test.ts`, `apps/server/src/modules/sessions/oracle-idempotency.test.ts` +3 |
| `packages/sync/src/adapters/sqlite/sync-repository.ts` | SyncRepository | `recordAppliedMutation` |  1354 | yes | server:services, server:boundary | `apps/server/src/store.outbox.test.ts` |
| `packages/sync/src/adapters/sqlite/sync-repository.ts` | SyncRepository | `pruneAppliedMutations` | 321 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/server/src/store.outbox.test.ts` |
| `packages/sync/src/adapters/sqlite/sync-repository.ts` | SyncRepository | `enqueueMessage` |  1382 | yes | server:services, server:boundary | `apps/server/src/characterization.test.ts`, `apps/server/src/store.outbox.test.ts` |
| `packages/sync/src/adapters/sqlite/sync-repository.ts` | SyncRepository | `listQueuedMessages` |  1436 | yes | server:services, server:boundary | `apps/server/src/characterization.test.ts`, `apps/server/src/modules/sessions/oracle-commands.test.ts` +5 |
| `packages/sync/src/adapters/sqlite/sync-repository.ts` | SyncRepository | `queuedMessageCounts` |  1465 | yes | `apps/server/src/store/runtime-events.test.ts` — also server:services, server:boundary, server:normalized-wire | `apps/server/src/store.outbox.test.ts` |
| `packages/sync/src/adapters/sqlite/sync-repository.ts` | SyncRepository | `deleteQueuedMessage` |  1490 | yes | server:services, server:boundary | `apps/server/src/store.outbox.test.ts` |
| `packages/sync/src/adapters/sqlite/sync-repository.ts` | SyncRepository | `bumpQueuedAttempts` |  1533 | yes | server:services, server:boundary | `apps/server/src/store.outbox.test.ts` |
| `packages/sync/src/adapters/sqlite/sync-repository.ts` | SyncRepository | `resetQueuedAttempts` |  1539 | yes | server:services, server:boundary | — |
| `packages/sync/src/adapters/sqlite/sync-repository.ts` | SyncRepository | `deleteQueuedMessagesForSession` |  1544 | yes | server:services, server:boundary | `apps/server/src/store.outbox.test.ts` |
| `packages/sync/src/adapters/sqlite/sync-repository.ts` | SyncRepository | `listParkedUpstreamMutations` |  1576 | yes | server:boundary, @podium/sync | `packages/sync/src/adapters/sqlite/parked-upstream.test.ts` |
| `packages/sync/src/adapters/sqlite/sync-repository.ts` | SyncRepository | `readFeedIdentity` |  1706 | yes | `apps/server/src/migrations/dead-sync-feed.test.ts`, `apps/server/src/migrations/restore.test.ts` — also server:services, server:boundary, server:normalized-wire, @podium/sync | `apps/server/src/migrations/restore.test.ts`, `packages/sync/src/adapters/sqlite/schema.test.ts` |
| `packages/sync/src/adapters/sqlite/sync-repository.ts` | SyncRepository | `writeFeedIdentity` |  1717 | yes | `apps/server/src/migrations/dead-sync-feed.test.ts`, `apps/server/src/migrations/restore.test.ts` — also server:services, server:boundary, server:normalized-wire, @podium/sync | `apps/server/src/migrations/restore.test.ts`, `packages/sync/src/adapters/sqlite/schema.test.ts` +1 |
<!-- /census:full-table -->
