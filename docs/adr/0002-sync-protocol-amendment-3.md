# ADR 2 — Amendment 3: the catch-up may collapse at read time

Status: accepted, 2026-12-07. Issue: POD-7981, under POD-7978. Design:
`docs/architecture/catch-up-after-absence.md` §7.

A delta (`GET /sync/delta`) may answer a range `(from, through]` with fewer rows than the
log holds in it: for each record, its last change in the range, plus every row that must
survive on its own. This is a reading of the retained log, at first chosen per request behind
the `sync-delta-collapse` switch. It is not a change to what the log keeps.

**Unconditional since POD-7987 (2026-12-07).** The collapsed delta, with the gap cutoff at
socket resume, is the only catch-up; the `sync-delta-collapse` and `sync-delta-gap-cutoff`
switches are gone, and no settings row is read for it. The uncollapsed replay stays in the
code only as an emergency fallback, chosen once at server start by `config.json`
`sync.deltaCatchUp: "replay"`, until 2027-04, when it is removed with that setting.

**What survives.** A record's last change in the range. Every change carrying command
provenance (`causationId` or `mutationId`). Every change of a record kind declared as steps
(`changes: 'steps'` in `@podium/model`; none today). Every derived row a visibility edge
produces, evaluated on every row of the range, superseded ones included. Survivors are sent
in seq order, so a record may appear more than once.

**D5 stands.** Head-only pruning and the contiguity argument rest on the stored log, and the
stored log is untouched: collapse deletes nothing, and the answer still certifies the whole
range it was asked for, frame by frame, as Amendment 1 D13 requires. A cursor below the floor
is refused as before.

**D8 stands.** The client retires its optimistic overlay from the provenance on a change's
envelope, which the feed carries once, and from a cursor reaching the command's receipt
(ADR 12). Every provenance row survives, in the frame whose range holds it, so both
retirements happen when they would have without collapse, and the record shows the
command's write no later than its overlay entry retires.

**D7 and Amendment 1 D14 stand.** Rescope is decided per page of the range, as for the full
delta, before the first byte; an access move is reported on the frame whose range holds it.
The outbox is untouched.

**Why the end state is the same.** An upsert carries the whole record value and a remove
none, so a record's state after its rows is its last row's. Visibility is decided against the
snapshot's current state, so all of a record's rows are visible or none. Rows that survive
keep their original relative order. A client that ignored an intermediate state of a record
holds the same members of every instance at the end; it may differ only in records that
matched a held instance in an intermediate state and no longer do.

**No wire change.** Collapsed frames are rows sparse inside a certified range with
non-decreasing seqs, which every client already accepts because scoping drops rows.
