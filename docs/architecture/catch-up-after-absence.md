# Catch-up after absence: design

Status: accepted for implementation, 2026-12-07. Parent issue: POD-7978. Integration branch `issue/7978-catch-up`, cut from `dev/mw` at `719c575519`; lands on `dev/mw`.
Tasks: POD-7979 (gap cutoff), POD-7980 (measurement), POD-7981 (collapsed delta), POD-7982 (held-data catch-up, conditional), POD-7983 (screen-first refresh, parked).

## 1. Summary

A client that reconnects inside the 30-day retention window replays every change it missed, one row per change, including changes to records it does not hold. On the live instance a handful of long replays carry most of the catch-up load, and the largest read twelve times the bytes of a full reload.

This design changes catch-up in three steps, each behind a server-side switch that is off by default:

1. **Gap cutoff.** Past a threshold the server refuses the replay and the client reloads, using the path it already has.
2. **Collapsed delta.** The replay sends each changed record once, in its latest state. It stays a delta and works with today's clients unchanged.
3. **Held-data catch-up.** The device asks only about the collections it holds. Built only if measurement shows the discarded share is large.

A fourth idea, refreshing only the visible screen after a long absence, is parked: the existing reload already does most of it.

Nothing here changes what the retained change log contains, the retention window, or the outbox. The cutoff adds one refusal reason and bumps the wire version for it.

## 2. How catch-up works today

All paths below were read on `dev/mw` at `b9d0db1fd5`.

**Code moved after that read.** Between `b9d0db1fd5` and `719c575519` (the integration base) about 70 sync and gateway files changed. The live socket now follows the log through a per-workspace tail (`apps/server/src/gateway/feed-tail.ts`); feed identity, retention floor and access-move answers moved to `apps/server/src/gateway/feed-position.ts`; `apps/server/src/gateway/sync-pipe.ts` and `record-sources.ts` changed. Each task verifies every path and claim below against the integration branch before relying on it. Section 6.4 in particular is open again: the tail starts at the position of the socket that started it, which for a resuming socket is its own cursor, so the first socket of a workspace in a process may receive the gap over the socket.

### 2.1 The three transfers

| Transfer | Route | What it sends |
|---|---|---|
| Delta | `GET /sync/delta` | Every change row in `(cursor, head]` that the viewer may see, 500 rows per frame |
| Partial reload | `POST /sync/collections` | Current rows of the named collection instances |
| Full reload | `GET /sync/bootstrap` | Current rows of the policy's collections, plus the visible view |

Routes: `apps/server/src/sync/routes.ts`. All three are produced in a worker by `apps/server/src/sync-worker/producer.ts` inside one read snapshot stamped with the feed head.

### 2.2 Reconnect

1. The socket resumes if the client's cursor is on this feed and epoch, not in the future, and not below the retention floor (`FeedServing.resumeRefusal`, `apps/server/src/gateway/feed-serving.ts`). The server sends one small `feedResume` frame and positions the live publisher at the client's own cursor.
2. The client heals the gap over `/sync/delta` (`Replica.startHeal`, `packages/sync/src/replica/replica.ts`).
3. The delta producer pages the change log through `scopeChangesRange` (`packages/sync/src/authority/scoping.ts`). Each page of 500 stored rows becomes one frame certifying a covered range `(fromSeq, throughSeq]`.
4. If the delta is refused (`compacted-or-unknown`, `feed-identity-mismatch`, `rescope`, `future-cursor`), the client reloads through `Replica.rebootstrap`.

### 2.3 What a delta row is

- A stored change is `upsert` with the record's value as payload, or `remove` with none (`packages/sync/src/authority/change-lifecycle.ts`).
- Per viewer, scoping decides visibility against current state and may add derived rows: `evict` ("this left your view") or an `upsert` carrying the current value of a record whose visibility moved. These derived rows share the seq of the change that caused them.
- A page whose derived rows exceed `FEED_RESCOPE_THRESHOLD` (2,000) is answered as `rescope`, which reloads.
- Nothing collapses repeated changes to one record.
- The filter is visibility, not holdings. The client applies a feed-apply decision per change and ignores rows for records it does not hold.

### 2.4 What a frame must satisfy on the client

`validateFrame` and `applyCertified` in `replica.ts` require:

- `fromSeq` equals the client's cursor; the frame certifies `(fromSeq, seq]`.
- Every row's seq lies inside that range and seqs do not decrease.
- An upsert has a payload; a remove or evict has none.

Rows may be sparse inside the range. This is already the normal case, because scoping drops rows the viewer may not see. It is what makes a collapsed delta acceptable to today's clients.

### 2.5 The reload is already partial and screen-first

The full reload is not the whole world. `firstDownload` in `apps/server/src/sync/policy.ts` sends the policy's steps in order: always and live, the visible view, recent (30 days on browser and desktop, 7 on phone), sidebar, issue stubs. The policy lives on the server and rides the load header, so its numbers change without a client release.

The wire order does not make the screen usable early. On an empty device the facade withholds each row slice until the load is installed (POD-7122), and `Replica.finishLoad` reports the load installed only once every policy collection and its companions are present. An existing device keeps showing its old rows during the reload. So the first paint of a cold start waits for the whole policy set, not for the view step.

During any reload the old rows stay readable, completeness markers are withdrawn, rows not confirmed are swept only when every policy collection has its marker, and the outbox is untouched.

### 2.6 Partial reload already skips unchanged rows

When the device sends `rowsHeld` (the seq at which it held an instance's rows), the server reads the ids that changed since then with `changeRefsInRange`, an index-only read, and sends only those members. The range is capped at `ROWS_HELD_MAX_RANGE` = 20,000 changes; past it the whole instance is sent.

### 2.7 Existing bounds that already force a reload

| Bound | Value | Where |
|---|---|---|
| Retention | 30 days or 500,000 rows | ADR 2 Amendment 2 |
| Live frame backlog on the client | 256 queued frames | `FEED_DELTA_RESYNC_QUEUE_DEPTH`, `socket-hub.ts` |
| Buffered frames during a heal | `DRAIN_BUFFER_LIMIT` | `replica.ts` |
| Derived visibility rows per page | 2,000 | `FEED_RESCOPE_THRESHOLD` |
| Rows owed to a connection | 10,000 | `OWED_CHANGE_LIMIT`, `feed-serving.ts` |

None of them bounds the length of the HTTP delta walk.

## 3. Measurements

Source: 4,988 "sync transfer finished" lines from the live server, 2026-12-01 to 2026-12-06, one user, several client versions. Server-side figures only.

| Transfer | Count | Rows, median | Rows, p99 | Rows, max | Raw bytes, max | Time, max |
|---|---|---|---|---|---|---|
| Delta | 2,723 | 5 | 8,378 | 214,230 | 406 MB | 85 s |
| Partial reload | 2,172 | 1 | 3,281 | 33,240 | 32 MB | 45 s |
| Full reload | 46 | 35,115 | 36,362 | 36,362 | 35 MB | 71 s |

| Rows in the delta | Count | Share of all delta rows | Median time |
|---|---|---|---|
| under 100 | 2,382 | 1.7% | under 0.1 s |
| 100 to 999 | 243 | 6.7% | 0.2 s |
| 1,000 to 4,999 | 61 | 10.0% | 0.9 s |
| 5,000 to 19,999 | 24 | 18.5% | 3.9 s |
| 20,000 and more | 13 | 63.1% | 7.7 s |

- A full reload is about 35,000 rows, 33 MB raw, 4.6 MB compressed, 12 s at the median.
- A delta row averages 1.9 KB raw, a reload row 0.93 KB. By bytes a delta passes a full reload at about 17,000 rows.
- Full reload causes in the sample: cold start 26, client backlog bound 18, feed identity 8, access change 3.

Not yet measured, and owned by POD-7980:

- Distinct records per gap (the saving from collapse).
- Share of delta rows the device ignores (the saving from scoping to holdings).
- Rows per policy step in the full reload.
- Client apply time.
- Whether any feed kind is a step and not a state.

## 4. Goals and non-goals

Goals:

- Catch-up cost is bounded by the amount of data, not by the length of history.
- Short gaps stay as cheap as today.
- Every behaviour change can be turned on and off on the server without a client release, and compared from logs.
- Today's clients keep working against a server with any switch on.

Non-goals:

- Smaller change rows and fewer writes at the source. Both were set aside for now.
- Any change to retention, to the retained log, or to the live socket's framing.
- A snapshot cache. ADR 2 Amendment 2 deliberately has none.

## 5. Design overview

Catch-up has two independent axes:

| | Every change in the gap | One row per changed record |
|---|---|---|
| **Everything the viewer may see** | today's delta | collapsed delta (POD-7981) |
| **Only what the device holds** | not planned | held-data catch-up (POD-7982) |

The gap cutoff (POD-7979) is orthogonal: it decides when the delta route is not worth using at all.

### 5.1 Two sources of rows

There are two different things a catch-up can read, and the plan uses both:

| Source | What a row is | Used by | Can answer when |
|---|---|---|---|
| The change log | The last stored change to a record inside the gap | Collapsed delta (POD-7981) | The gap is inside retention and under the scan bound |
| The model tables | The record as it is now | Full reload (exists), partial reload (exists), held-data catch-up (POD-7982) | Always |

They differ in what the answer certifies:

- A change-log answer is a delta. It says "this is everything that happened to what you may see, up to this point", so the device stays current for everything visible and its completeness markers stay valid.
- A model-table answer is a reload. It says "this is what these collections contain now". Removals appear as absence and are swept; markers are withdrawn and re-certified per collection.

The partial reload already combines the two: it reads the change log's names to find which members changed, then reads those members from the model tables. Held-data catch-up extends that.

Path selection on reconnect with all switches on:

| Condition | Path |
|---|---|
| Cursor unusable (identity, future, below retention) | reload, as today |
| Access moved in the gap beyond the rescope bound | rescope reload, as today |
| Gap above the scan bound | reload |
| Otherwise | collapsed delta |
| Held-data catch-up on, and the client supports it | held-data catch-up instead of the delta |

## 6. Gap cutoff (POD-7979)

### 6.1 Behaviour

Before the delta producer writes `syncMeta`, it knows the head and the requested `from`. If `target - from` exceeds the threshold, it refuses with a bootstrap-required answer. No change row is read to decide.

The gap counts every change in the feed, not only the visible ones. It is an upper bound on the work, which is what a bound should be, and it costs nothing to compute.

### 6.2 Threshold

Default 17,000 for the uncollapsed delta, from the byte crossover in section 3. With the collapsed delta on, the cutoff becomes the scan bound and should be much higher; POD-7980's scan timings set it. The two values are separate settings.

### 6.3 Refusal reason

A new reason, `gap-too-large`, is sent on the wire, so both the server and the client can tell a cutoff from retention.

`SyncBootstrapRequired` is a closed enum (`packages/protocol/src/messages/sync-stream.ts`) and the client treats an unknown value as corrupt content, so this is a wire change. The operator has allowed a wire version bump for this work (2026-12-07):

- Clients on the new version receive `gap-too-large` and reload under their own cause.
- A client one version behind receives `compacted-or-unknown`, which it already handles by reloading.

### 6.4 The socket path

On resume the live publisher is positioned at the client's own cursor (`serveResume`). On `b9d0db1fd5`, `emitTo` in `packages/sync/src/feed/publisher.ts` carried only newly appended rows, so the socket did not replay the gap. On the integration base the socket is fed by the log tail (`feed-tail.ts`), which starts at the position of the socket that started it; a resuming socket that is the first for its workspace in that process therefore may be handed the rows after its own cursor, page by page, over the socket. POD-7979 establishes with a test which of the two holds now.

An earlier draft of this document said the socket could replay up to 10,000 owed changes. That was wrong: `OWED_CHANGE_LIMIT` bounds the recovery of a failed publication, not the gap.

If the socket can carry the gap, the cutoff must also apply at resume admission (`resumeRefusal` answers with the resync frame), or the bound is bypassed. If it cannot, applying it at admission is only an optional saving. POD-7979 decides from the test.

### 6.5 Client

No change is required for correctness. Optional: a distinct cause and note in `rebootstrap` so client telemetry separates it from retention.

## 7. Collapsed delta (POD-7981)

### 7.1 Behaviour

With the switch on, the delta answers `(from, target]` with at most one row per record, carrying that record's last change in the range. It is still a delta: it is driven by the change log, covers everything the viewer may see, advances the cursor, and carries removals and visibility events.

### 7.2 Algorithm

Two passes inside the one read snapshot the producer already holds.

**Pass 1, names only.** Page `changeRefsInRange(from, target)`; no payloads are read.

- Keep, per `(entity, entityId)`, the last seq in the range.
- Evaluate visibility edges page by page exactly as today. `visibilityEdges` takes `{entity, entityId, seq}`; for machine and machine-access rows it reads the stored payloads itself, and that read stays. Every row is evaluated, including superseded ones: a grant followed by an unrelated edit of the same row must still move visibility.
- A page whose derived rows exceed `FEED_RESCOPE_THRESHOLD` ends the answer as `rescope`, as today. Evaluating per page keeps the rescope decision identical to the uncollapsed path.
- Keep, per derived subject, the last causing seq and the last outcome (evict, or upsert with current value).
- Keep the seqs at which this viewer's access moved.

**Pass 2, rows.** Sort the surviving keys by last seq. In batches of 500:

- Read the stored rows for those seqs (one statement per batch).
- Run the ordinary `decide` and shaping on them, as today.
- Merge the derived rows whose causing seq falls in the batch's range.
- Emit one frame certifying `(previous, throughSeq]`, where `throughSeq` is the last seq in the batch. The final frame runs through `target`.
- Set `access: true` on the frame whose range contains an access-move seq.

Memory is one map entry per changed record and per derived subject, bounded by the scan bound.

### 7.3 Why the stored change, not the current model row

The client never names a target, so the answer runs to the head of the producer's read snapshot. Inside that snapshot a record's model row and its last stored change describe the same state, so either could supply the value. The stored change is used because:

- It carries the envelope: command provenance and origin (7.4a).
- It carries removes; a removed record has no model row.
- It needs no record source per kind.

If a caller ever names a target below the head, the model row would also be newer than the certified range.

### 7.4a Rows that must survive

Collapse may drop a row only if nothing depends on that row individually. Known dependants:

- **Command provenance.** The client retires its optimistic overlay from `causationId` and `mutationId` on the change envelope, and that envelope appears in the feed once (`retirementsOf`, ADR 2 D8). A dropped row would leave an overlay entry that never retires. Every row carrying provenance is therefore kept and sent in seq order, so a record can appear more than once.
- **Step kinds** (7.6).

POD-7980 enumerates any other dependant before the switch is used. The names read must expose whether a row carries provenance.

### 7.4 Correctness

**Final state.** For each record, the uncollapsed delta applies changes c1…cn in order and the client ends at cn. The collapsed delta applies cn, plus any earlier rows kept under 7.4a, in order. An upsert carries the whole record value and a remove carries nothing, so the end state does not depend on c1…cn-1. This holds only for kinds whose rows are states; see 7.6.

**Order across records.** Rows are applied in last-seq order, which is a subsequence of the original order. Any two rows that both survive are applied in their original relative order.

**Interrupted stream.** After frame k commits, the cursor is s_k. Every record whose last change is at or before s_k has been delivered in its final state. Every other record has a change in `(s_k, target]`, so any continuation from s_k, by a retry or by live frames, delivers it. The client converges.

In between, a record may be older than the cursor claims: its early change was skipped because a later one is coming. This is visible only while the client is healing or stale, where data is already marked as not current.

**Created and removed inside the range.** The last change is a remove. It is sent; a client that never held the record ignores it. Omitting it is a possible optimization, not taken in the first version.

**Left and re-entered the viewer's slice.** The last derived outcome per subject wins, and the ordinary rows are decided against current state, as today. The equivalence test in 7.8 covers evict then readmit and the reverse.

**Access moves.** The flag is attached to the frame covering the move's seq, so a retry from a mid-stream cursor still sees it if and only if the move lies in the remaining range.

**The retained log.** Collapse happens at read time. Nothing is deleted, so ADR 2 D5's argument, which depends on head-only pruning of the stored log, is untouched. The answer still certifies the whole range.

### 7.5 Compatibility

The frames satisfy every rule in section 2.4: sparse rows inside the covered range, non-decreasing seqs, payload rules unchanged. A current client needs no change, and the collapse itself needs no wire change. POD-7981 must confirm this with an unmodified client on a live test instance before the switch is used.

### 7.6 Kinds that are steps

A kind whose rows are steps of a document, not states, cannot be collapsed. ADR 2 Amendment 1 D16 reserves such kinds and requires them to be materialized as a state plus a bounded tail. Whether any exists in the feed today is not yet established.

The exemption is a declared property of the record kind in `@podium/model`, read by the producer. Exempt kinds are sent in full and in order. POD-7980 produces the list; POD-7981 implements the property.

### 7.7 Cost

| | Today | Collapsed |
|---|---|---|
| Rows read with payload | every change in the gap | one per changed record, plus kept rows and the edge port's own reads |
| Names read without payload | none | every change in the gap |
| Rows sent | every visible change | at most one per visible record, plus exempt kinds |
| Upper bound on rows sent | none inside retention | number of visible records |

The names scan still grows with the gap, which is why the cutoff stays as a scan bound. If the cutoff switch is off, the collapsed path applies its own internal bound and refuses beyond it.

Statement counts are bounded and tested as `docs/agents/server-data.md` requires: pages of names plus one payload statement per 500 rows sent, independent of changes per record.

### 7.8 Proof obligations

- Equivalence test: two replicas from the same start, one fed the uncollapsed delta and one the collapsed, across upsert, remove, re-create, evict, readmit and access-move sequences. Final entity state, cursor, holdings, markers, optimistic overlay and outbox must be identical.
- Cut the stream after every frame and retry; the final state must equal the uninterrupted run.
- Bench: 200,000 changes over 5,000 records returns at most 5,000 rows plus exempt kinds.

### 7.9 Later, not in this task

A client whose live backlog passes 256 frames goes straight to a full reload today (18 of 46 reloads in the sample). With the collapsed delta it could heal first. That is only cheaper when the collapse switch is on, so the client must read the switch from `welcome`. It is left as a later task.

## 8. Held-data catch-up (POD-7982, conditional)

Built only if POD-7980 shows that the share of rows the device ignores is large after collapse.

### 8.1 Behaviour

On reconnect the client sends its held collection instances, each with the seq at which it held them. The server answers, in one snapshot, the current rows of members that changed since, with a completion marker per instance. This is the existing partial reload made into the catch-up path.

### 8.2 What differs from a delta

| | Delta | Held-data catch-up |
|---|---|---|
| Driven by | the change log | collection membership |
| Scope | everything visible | held instances |
| Removals | explicit rows | absence, swept on completion |
| After it, the device is current for | everything visible | held instances only |

### 8.3 Questions the design note must settle before code

- **Overlay retirement.** A model row carries no envelope, so entries whose change fell in the gap need another way to retire.
- **Cursor meaning.** After a held-only catch-up the device is not current for records outside its holdings. What the cursor and the completeness markers then certify, and how a later live frame for an unheld record is treated.
- **Membership moves.** A record that entered a held instance must arrive; one that left must go. Sweeps run only when an instance completes, and for paged instances only inside the held range.
- **Shared membership.** Records held through several instances, stubs against whole records, and comes-with members.
- **The 20,000 cap.** Raise it, tie it to the scan bound, or fall back to a whole-instance answer.
- **Request size.** The reload's view is capped at 50 instances; a device may hold more.
- **Access moves.** They still force the rescope path.
- **Order with the collapsed delta.** Which path a reconnect takes when both switches are on.

### 8.4 Switch transport

This path needs client code. Feature states already ride `welcome`, so the client reads the switch there. An older client ignores it and keeps today's behaviour.

## 9. Screen-first refresh (POD-7983, parked)

The idea was to reload only the visible view after a long absence and mark the rest stale. Section 2.5 shows the reload already sends a partial set, in view-first order, but the client shows nothing on an empty device until the whole policy set is installed. Two gains remain: not downloading the recent, sidebar and stubs steps until needed, and installing the view step before the rest so the first paint does not wait for them. POD-7980 measures the first; the second is a client change whose benefit is not yet measured.

POD-7980 reports rows per policy step. If those three steps are a small share of the 35,000 rows, the task is closed as not worth building.

## 10. Switches

| Switch | Default | Effect when on | Needs client code |
|---|---|---|---|
| `sync-held-catch-up` | off | Server advertises held-data catch-up | yes |
| `sync-screen-first-refresh` | off | Parked | yes |

The gap cutoff (POD-7979) and the collapsed delta (POD-7981) were switches,
`sync-delta-gap-cutoff` and `sync-delta-collapse`, until POD-7987 (2026-12-07) made them
unconditional: `GET /sync/delta` always collapses, bounded by `sync.deltaCollapseScanBound`,
and a socket resume past `sync.deltaGapCutoff` and inside the scan bound is framed from the
head and heals over HTTP. Both feature entries are removed; a `features` override that still
names either is ignored. The thresholds are read from the cached `config.json`, never a
settings row. The uncollapsed replay stays only as an emergency fallback, chosen once at
server start by `config.json` `sync.deltaCatchUp: "replay"`, until 2027-04, when it is
removed with that setting (`docs/configuration.md`, "The replay fallback").

Rules for the remaining switches:

- Off means the response is byte for byte what it is today.
- The switch is an entry in the feature registry (`FEATURES`, `packages/protocol/src/features.ts`), visibility `hidden`. It is settable by the `features` override in `config.json` and by the operator's toggle, and its state rides `welcome` to every client. The route resolves it per request through the server's gate (`isFeatureEnabled`, `apps/server/src/features.ts`) and passes it to the worker in the job, because the producer runs in a worker and must not read settings itself.
- Thresholds are settings next to the switch, documented in `docs/configuration.md`.

## 11. Observability

The "sync transfer finished" line gains:

- `gap`: `target - from` for every delta, served or refused.
- `collapsed`: whether the answer was collapsed.
- `scanned`: names read in pass 1.
- `rows`: rows sent, as today.
- The distinct recovery reason for a cutoff refusal.

With these, one day of logs with a switch on and one with it off give rows, bytes and time per gap size for both behaviours.

## 12. Rollout

1. Land the cutoff, off. Turn it on for the live instance; watch reload counts and time to current.
2. Run POD-7980 in parallel.
3. Land the collapsed delta, off. Turn it on with the cutoff raised to the scan bound. Compare against the logs from step 1.
4. Decide on held-data catch-up and the screen-first refresh from POD-7980's report.

Turning any switch off restores today's behaviour at the next request.

## 13. Relation to the ADRs

| Decision | Effect |
|---|---|
| ADR 2 D5, head-only pruning | Unchanged. Collapse is at read time; the stored log keeps every row. |
| ADR 2 D5, "re-bootstrap is correct and cheap" | The cutoff uses exactly that path, earlier. |
| ADR 2 D7, healing ladder | Unchanged. A cutoff refusal is rung 2. |
| ADR 2 D7, outbox survives every rung | Unchanged; asserted again in each task's criteria. |
| Amendment 1 D13, covered ranges | The collapsed delta relies on them; frames stay contiguous and non-overlapping. |
| Amendment 1 D14, evict and rescope | Preserved; rescope decided per page as today. |
| Amendment 1 D16, op streams | Step kinds are exempt from collapse. |
| ADR 2 D8, provenance on the envelope | Rows carrying provenance survive collapse. |
| Amendment 2, no snapshot cache | None is added. |

The collapsed delta needs a short amendment to ADR 2 recording that read-time collapse is permitted and why it does not conflict with D5.

## 14. Precedent

The hybrid of "load current state, then stay live, and fall back to a reload when too far behind" is the common design.

| System | What it does | Source |
|---|---|---|
| Linear | A reconnecting client sends the id of the last change it applied and receives the sync actions after it, filtered by access and subscriptions. Its largest workspaces produce close to a million actions a day, so a client offline for hours can be hundreds of thousands behind. Linear rebuilt the read path so that only names are scanned and payloads are fetched for the surviving actions ("late enrichment"). | Linear's engineering post |
| Replicache | The pull is always a state diff. The server keeps a record of what each client has and returns the difference to current state, never an operation log. If the record is unknown it rebuilds the client's view from scratch. | Replicache docs, row-version and reset strategies |
| Firestore | A reconnecting listener sends a resume token and receives only documents changed since. A count mismatch makes the client re-run the whole query. | Firestore API reference |
| ElectricSQL | A client whose position the server can no longer serve gets a must-refetch answer, discards its rows and syncs the shape again. | Electric troubleshooting guide and client source |
| Matrix | A sync after a gap may return a truncated ("limited") timeline together with the state that changed, not every missed event. | Matrix spec source |
| Discord | A client resumes a gateway session, and when the session cannot be resumed it starts a new one and receives a fresh ready state. | Discord gateway docs |
| Slack | Clients boot from a slimmed startup payload and load more on demand; reconnect storms were a stated reason for the design. | Slack engineering posts |

Two points from this research bear on the design:

- Linear's "scan names, fetch payloads late" is the same shape as pass 1 and pass 2 here. Their post does not describe collapsing repeated changes to one record, so the collapse itself is closer to Replicache's state diff.
- Replicache and Electric both keep a "reset" answer as the fallback for a client the server cannot diff. The cutoff is that answer.

Not confirmed by the sources found: how long a Firestore resume token stays valid, and whether Discord replays missed events on resume. Neither claim is used above.

Sources:

- https://linear.app/now/rebuilding-delta-sync-read-path
- https://github.com/wzhudev/reverse-linear-sync-engine (third-party study of Linear's client)
- https://doc.replicache.dev/strategies/row-version
- https://doc.replicache.dev/strategies/reset
- https://docs.cloud.google.com/dotnet/docs/reference/Google.Cloud.Firestore.V1/latest/Google.Cloud.Firestore.V1.ExistenceFilter
- https://electric-sql.com/docs/guides/troubleshooting
- https://spec.matrix.org (the `/sync` definition; read from a mirror of the spec source)
- https://docs.discord.com/developers/events/gateway
- https://slack.engineering/flannel-an-application-level-edge-cache-to-make-slack-scale
- https://slack.engineering/making-slack-faster-by-being-lazy/

## 15. Alternatives considered

| Alternative | Why not |
|---|---|
| A time-based cutoff ("away longer than N hours") | Cost follows the number of changes, not the clock. A quiet instance after two weeks is a cheap replay; a busy one after two hours is not. |
| Collapse by sending the current model row | The row may be newer than the certified range. |
| Install the collapsed delta atomically, like a reload | Loses resumability and holds the whole answer in memory on the client. |
| Compact the stored log | Breaks ADR 2 D5's contiguity argument and needs its own ADR. |
| A cached snapshot per viewer | Rejected by ADR 2 Amendment 2; visibility is per viewer, so the cache would be too. |
| A "changed since" mode on the full reload | The only case where it is computable is the one the collapsed delta already serves. |
| Scope the delta to holdings without collapse | Most of the saving comes from collapse; scoping alone keeps the long history. |

## 16. Risks and open questions

| Risk or question | Handling |
|---|---|
| A step kind exists in the feed and is collapsed | Declared per-kind exemption; POD-7980 lists the kinds before the switch is used. |
| An upsert payload is not the whole record for some kind | The equivalence test runs per kind; POD-7980 checks the stored payloads. |
| The cutoff causes a reload storm after a server outage | Reloads are already paced and admission-limited; watch reload counts in step 1 of the rollout. |
| Collapse drops a row something depends on | Provenance rows and step kinds are kept (7.4a); POD-7980 enumerates other dependants; the equivalence test includes the overlay and outbox. |
| Pass 1 holds the read snapshot before the first byte | Time to first byte measured at the bound against the worker deadline (POD-7981). |
| The names scan is slow on a 200,000-change gap | POD-7980 times it; the scan bound is set from that. |
| Partial progress leaves a record older than the cursor says | Only while healing or stale; converges on continuation (7.4). |
| Old clients fail to parse a new refusal reason | Wire version bump; a client one version behind gets `compacted-or-unknown` (6.3). |
| Held-data catch-up changes what the cursor means | Design note required before code (8.3). |
| Client apply time dominates and none of this helps it | Not measured yet; POD-7980 may add it. Collapse reduces rows applied, which should help, but that is an expectation, not a result. |
