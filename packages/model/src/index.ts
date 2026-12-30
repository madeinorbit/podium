/**
 * @podium/model — the L0 zero-dependency root: every entity defined once.
 *
 * Imports NOTHING but `zod`. That constraint is what makes this the one
 * authoritative definition site rather than another layer that happens to hold
 * some types (Phase 1, POD-288).
 *
 * The directory layout is a decision, not an accident — see README.md. Reserved
 * homes that are intentionally empty today:
 *   - `annotations/` per-field ownership / visibility annotations (POD-304)
 *   - `user-state/`  the per-user state family keyed `(userId, entityId)` (POD-1076)
 * and `identity/` is where POD-1075's `User`/account aggregate lands, beside the
 * identity predicates already there — its `UserId` brand is already in `ids/`.
 */

// The CANONICAL R1 AGGREGATES (POD-365) — the one definition of what a session
// and an issue ARE, composed from the field groups above plus Ownership and
// Attribution. NOT one universal record: the storage row, the live class, the
// wire projections and the narrow ports stay DISTINCT types that Pick from the
// same vocabulary (ADR 4 D1). `registry.ts` carries the default-closed
// classification obligation, with a fixture aggregate proving it fails.
export * from './aggregates/issue'
export * from './aggregates/registry'
export * from './aggregates/session'
// The ownership matrix as DATA (POD-304): the vocabulary, one fully annotated
// row per replicated aggregate / field group, and the Authority-only arbitration
// surface. `annotations/arbitration-direction.test.ts` fails when replica-side
// code imports the arbitration reads — ADR 1 D1's direction, enforced.
export * from './annotations/arbitration'
// POD-643: the no-capability-snapshot audit (ADR 9 D5 A1). Exported because the
// obligation is not handoff's alone — POD-368's audit runs it over every
// retained representation.
export * from './annotations/capability-snapshot'
export * from './annotations/matrix'
export * from './annotations/ownership'
export * from './annotations/resolution'
export * from './artifact-upload'
export * from './authz/issue-actions'
// Authorization policy — the single enforcement function.
export * from './authz/issue-authz'
export * from './authz/issue-execution'
// The one clock representation and its edge adapters (POD-299); the totality guard.
export * from './clock'
export * from './context'
// Credential types and what each consumer accepts (credential management spec §5).
export * from './credentials'
// Pure derivations over entity shapes.
export * from './dead-letter'
// Entity aggregates, their vocabularies, and their read projections (POD-300 —
// relocated out of @podium/protocol, which now imports them from here and keeps
// only frames). Byte-identical to the pre-move wire; the golden fixtures in
// packages/protocol/src/messages/wire-golden.json are the proof.
export * from './entities/agent'
// Named agent setups (flight deck D3/D4): the shared resolver and the .md shape.
export * from './entities/agent-profile'
export * from './entities/agent-state'
export * from './entities/automation'
export * from './entities/cloud-machine'
// The Concertmaster's curated conversation (POD-7211).
export * from './entities/concertmaster'
export * from './entities/conversation'
// The issue DEPENDENCY EDGE and the LOGICAL REPO as first-class entities
// (POD-822; decided POD-1254, ported from main at the POD-1246 catch-up). Each
// carries R1, its R4 projection and one mapping pair. First-class because
// `blocked` and `displayRef` move to the REPLICA under D7.3 and a replica can
// only join over rows it has been SENT — not because "a kind on the feed is an
// entity", which reaches the right answer for the wrong reason. `Repo` here is
// the LOGICAL repo keyed by `RepoId`; `GitRepositoryWire` in `./machine` is the
// per-checkout machine fact and a different grain of the same English word.
// What a task cost (POD-1858): the read path's wire shapes plus the rules that
// decide what a figure MEANS — the four states, the floor mark, the rollup walk.
// In the model because the server produces them and both clients read them, and
// because the states are the contract the UI slices are written against.
export * from './entities/cost'
export * from './entities/credential'
export * from './entities/draft-doc'
// The message delivery lifecycle, declared as a forward-only machine (POD-4765).
export * from './entities/effect'
export * from './entities/handoff'
export * from './entities/issue'
export * from './entities/issue-dep'
export * from './entities/issue-git-state'
export * from './entities/issue-panel-records'
// The flat STATUS vocabulary (POD-1074): `stage` and `closedReason` joined into
// the one list every picker renders, plus the legacy `wontfix` → `cancelled`
// canonicalization. A leaf module beside `label-color`, for the same reason.
export * from './entities/issue-status'
export * from './entities/label-color'
// What one process's event loop did, per second and per minute. Rides on the
// host metrics frame below and on `perf.snapshot` — see the file header for why
// the schemas are here rather than in @podium/protocol.
export * from './entities/loop'
// The per-machine fact group: MachineWire, inventory, host metrics + memory,
// usage + quota, and the repo/worktree/directory wires. One named group because
// everything that is a fact ABOUT a machine inherits that machine's scoping
// (docs/multi-user-readiness.md §3.1.1/§3.1.4) — see the file header.
export * from './entities/machine'
export * from './entities/machine-models'
export * from './entities/machine-projection'
// Person memory: facts about the person and the fading numbers (POD-7745).
export * from './entities/memory-fact'
export * from './entities/memory-fading'
export * from './entities/message-delivery'
export { MessageLedgerWire } from './entities/message-ledger'
export * from './entities/message-record'
export * from './entities/message-record-row'
// The per-person notice inbox (credential management spec §13, POD-6881).
export * from './entities/notice'
export * from './entities/pending-interaction-row'
export * from './entities/repo'
export * from './entities/session'
export * from './entities/settings-records'
// Automation trigger subscriptions and workflows as synced records (POD-6676).
export * from './entities/subscription'
export * from './entities/transcript'
export * from './entities/transcript-image'
export * from './entities/transcript-local-sources'
export * from './entities/transcript-output'
// The wire-INPUT aliases: the unbranded side of the branded-id boundary, so a
// producer of plain strings has a name for where it stands (POD-361; POD-362 /
// POD-363 retire the uses).
export * from './entities/wire-input'
export * from './entities/workflow'
export * from './exhaustive'
export * from './fields/attribution'
// The legacy-attribution sweep (POD-1075): every device-level / role-level
// attribution field readiness §3.2 names, with its decided shape and a totality
// check that each names the ONE shared Attribution schema instance.
export * from './fields/attribution-legacy'
// The change-lifecycle vocabulary (POD-305, 2.1). A change exists in three
// distinct phases — staged spec, stored row, sequenced wire delta — and they stay
// distinct TYPES composing one field vocabulary, rather than three restatements
// of one field list. See the file header for why collapsing them is the wrong fix.
export * from './fields/change'
export * from './fields/issue'
// POD-6921: an issue's brief and description as synced records of their own.
export * from './fields/issue-body'
// The two vocabularies the POD-822 entities compose from — the dep edge's
// `(id, fromId, toId, type)` and the logical repo's `(id, prefix)`.
export * from './fields/issue-dep'
export * from './fields/op-stream'
export * from './fields/ownership'
export * from './fields/per-user-key'
export * from './fields/primitives'
export * from './fields/repo'
export * from './fields/session'
export * from './git-state-probe'
export * from './git-worktree'
// Identity: of repos, worktrees and sessions — and, from POD-1075, of PEOPLE.
// The User/account aggregate with credential material held in a separate,
// never-replicated shape; the grant edge; the per-user client session; and the
// agent-delegation shape, which defines `(agentIdentity, onBehalfOf, scope)`
// and deliberately carries NO serializable effective capability (ADR 9 D5 A1).
export * from './identity/client-session'
export * from './identity/delegation'
export * from './identity/first-admin'
export * from './identity/git-identity'
export * from './identity/grant'
export * from './identity/presence'
export * from './identity/session-identity'
export * from './identity/user'
export * from './identity/worktree'
// Branded entity ids and the composite-key helpers (POD-361) — re-homed from
// @podium/protocol's ids.ts and planes/principal.ts, both of which named this
// package as their destination. THE single definition site for a brand.
export * from './ids'
export * from './machine-path'
// The block the server types in front of a message, and how a reader finds it (POD-7777).
export * from './message-context'
export { addressLimitKey } from './net/address'
export * from './net/cidr'
export * from './predicates/activity-sample'
export * from './predicates/agent-state-from-runtime'
export * from './predicates/issue-landing'
export { isClosed, isExcluded, isFinished } from './predicates/issue-lifecycle'
export * from './predicates/issue-stage'
export * from './predicates/machine-capability'
export * from './predicates/machine-handoff'
export * from './predicates/machine-presence'
export * from './predicates/machine-selection'
export * from './predicates/mobile-entry'
export * from './predicates/placement'
export * from './predicates/runtime-turn'
export * from './predicates/seat-attention'
export * from './predicates/server-readiness'
export * from './predicates/session-priority'
export * from './predicates/session-reconnecting'
export * from './predicates/shell-lifetime'
export * from './predicates/snooze'
export * from './predicates/sort-key'
export * from './predicates/state-word'
export * from './predicates/stopped-send'
export * from './predicates/unaddressable-send'
// POD-6767: the synced issue record, without its body fields.
export * from './projections/issue-bodies'
export * from './projections/issue-deck'
// Read projections (ADR 4 R4) that more than one workspace must name. Home for
// the shapes the CLI used to hand-copy because `apps/cli` cannot import
// `apps/server` (POD-366). Distinct from the aggregates above by role, not by
// accident — ADR 4 D1 keeps storage / live / wire / read models apart.
// The NORMALIZED issue feed payload (POD-796/POD-822) — R4 derived from
// `IssueAggregate` under `shape.ts`'s wire convention, carrying no derived field
// at all. `protocol/messages/sync.ts` names it on the `issueProjection` arm.
export * from './projections/issue-projection'
export * from './projections/issue-read'
export * from './projections/session-read'
// Replica provenance: how a row reached THIS replica (ADR 4 D3.8). Deliberately
// NOT the home for owner / visibility / actor / on-behalf-of — those are durable
// entity truth and must not be droppable at a boundary.
export * from './provenance/envelope'
// Folding quota SAMPLES into window INSTANCES. Lives beside the wires because
// both the server (live sampling) and the daemon-side backfill importer run the
// identical identity rule — two copies of it would be two answers to "is this the
// same window?", and the whole ledger rests on that answer.
export * from './quota-history-fold'
// The interaction contract (POD-2020) lives in `./entities/pending-interaction`,
// moved from `@podium/protocol` so its record is declared with the others. It is
// served from the `@podium/model/pending-interaction` subpath, not this barrel:
// protocol re-exports it from there, and its wire fixtures stay in protocol's
// `runtime` family.
// Every synced record type, declared once (POD-7084): fields and parts, links,
// what a record comes with, and the collections over it.
export * from './records'
// THE RETAINED-REPRESENTATION REGISTRY (POD-368, closing POD-302) — one entry per
// representation ADR 4 D1 keeps as a distinct type, each carrying its purpose,
// why its semantics differ from the canonical aggregate, what it composes, and a
// declared ADR 9 D3 visibility class checked against ADR 1's matrix. The audit
// items live in `checks.ts` and every one of them FIRES on a planted fixture:
// unclassified, undocumented, per-user singleton, capability snapshot, instance
// partition. `scripts/rearch-audit.ts` closes the loop over the tree.
export * from './representations/checks'
export * from './representations/registry'
// SETTINGS, SPLIT BY MATRIX ROW (POD-418): the per-user preference aggregate,
// the deployment-substrate one, and the server-owned secrets — which are a keyed
// store whose wire projection is built INDEPENDENTLY and carries presence plus an
// opaque fingerprint, never material. `classification.ts` derives a TOTAL
// path→tier table by walking those shapes, so a leaf that belongs to no tier is
// a missing classification rather than a silent default. `packages/runtime`
// COMPOSES the blob from these bindings and redeclares none of them.
export * from './settings/classification'
export * from './settings/instance-record'
export * from './settings/path-tiers'
export * from './settings/preferences'
export * from './settings/scrub'
export * from './settings/secrets'
// The SHARED FIELD SCHEMAS (POD-365, 1.4b) — one vocabulary, composed by the
// canonical aggregates and by every representation, never restated. See
// `fields/README.md` for the four rules that keep them useful, in particular
// rule 2: leave room for principal-dependent projection, do not build it.
export * from './shape'
// The declared state-machine helper every persisted lifecycle builds on (POD-4765).
export * from './state-machine'
// The per-user state family itself (POD-1076). Keyed `(userId, entityId)` over
// POD-365's one fragment; `user-state/family.ts` is the totality list and records
// which of inventory §7.1's facts have no server row, and why.
export * from './user-state/family'
export * from './user-state/issue-state'
export * from './user-state/layout-state'
// The personal preference half (POD-1213) — the member POD-1076 recorded as
// absent because its storage was still the instance-wide settings blob.
export * from './user-state/preference-state'
// The event-stream read cursor (POD-1380) — the key POD-403's routing table
// could not classify, because it had no server row to be per-user in.

export * from './user-state/session-state'
export * from './user-state/synced-records'
// Caps that refuse an oversized wire array or record before it is walked, and the
// pre-authentication value budget (POD-8679).
export * from './wire-bounds'
