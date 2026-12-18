/**
 * THE TWELVE FLEET COMMAND CONTRACTS (POD-384; ADR 3 D1, POD-311's L1/L3 split).
 *
 * `machines.rename · machines.share · machines.unshare · machines.revoke · machines.pairingCode ·
 *  repos.add · repos.addMany · repos.remove · repos.setPrefix · repos.setDefaultParentBranch ·
 *  discovery.refreshRepos · discovery.scanFolder · discovery.scanMachine`
 *
 * L1 DATA ONLY. Every handler lives with the fleet feature in `apps/server`
 * (`modules/fleet/handlers.ts`) and is joined to its contract at
 * `modules/fleet/registry.ts`; `modules/fleet/trpc.ts` derives the wire surface
 * from the joined table and `router.ts` spreads it.
 *
 * ---------------------------------------------------------------------------
 * ONE VISIBILITY CLASS, READ OFF ADR 1's MATRIX AND NOT CHOSEN HERE
 * ---------------------------------------------------------------------------
 *
 * Eleven of the twelve write (or execute against) `owned-compute`, and the remaining one
 * writes a `secret`. Neither is a judgement call made in this file:
 *
 *  - `ROW.machine` — "Machine (fleet row / `machines`)" — is `owned-compute`,
 *    `offline: 'online-only'`.
 *  - `ROW.repoPrefix` — "Repo / prefix (`repos`, `repo_prefixes`)" — is
 *    `owned-compute` and inherits its owner FROM the machine (Amendment 1
 *    D13.5: per-machine facts carry no owner of their own).
 *  - `ROW.pairingToken` — "Pairing token / client session token" — is `secret`,
 *    `offline: 'never-enqueue'`, `secret: 'secret-value'`.
 *
 * `contracts.test.ts` asserts each of those three against `visibilityClassOf()`
 * per row, so a reclassification by POD-1071 turns these contracts RED instead
 * of leaving them quietly disagreeing with the row they mirror.
 *
 * THE CLASS THAT WOULD HAVE BEEN WRONG IS `personal`. A repo registration, a
 * prefix, a discovered worktree and a host's directory listing are all
 * per-machine FACTS, and ADR 9 D3 rule 3 gives them the machine's scoping
 * rather than their own. Keying them to the caller would make one person's
 * registered repo invisible to the machine's owner — and would put a
 * code-execution boundary (D6 M2) behind a privacy toggle.
 *
 * ---------------------------------------------------------------------------
 * `manage` VERSUS `use`, DECIDED PER COMMAND AND NOT PER ROUTER
 * ---------------------------------------------------------------------------
 *
 * ADR 9 D6 M1's table is the authority: `manage` is "rename, unpair, rotate
 * pairing token, remove from fleet"; `use` is "spawn, reattach, attach a PTY,
 * execute harness commands, read/write files, take a worktree".
 *
 *  - `machines.rename` / `machines.revoke` are M1's `manage` verbatim.
 *  - The four `repos.*` writes are fleet INVENTORY edits: which paths this
 *    machine has registered. Nothing executes on the target machine —
 *    `RepoRegistry.add`'s origin capture reads `<path>/.git` on the SERVER's
 *    own disk, which is why it silently yields nothing for a remote path — so
 *    `use` would overstate the act and would read as if registering a path were
 *    the dangerous one. `manage`.
 *  - The three `discovery.*` commands DO place work on the target machine: each
 *    sends a `scanRepos` / discovery request to THAT machine's daemon, which
 *    walks its filesystem. That is M1's "read/write files" and M2's
 *    code-execution boundary. `use` — with everything `use` drags in: they may
 *    not be `offline-eligible` (Amendment 1 D18.3) and they must keep
 *    unauthorized distinguishable from unreachable (M5).
 *
 * The precedent for splitting these was `workflows.profileSave` (removed with
 * the execution profiles, POD-6114), which named a machine and declared NO
 * `machineVerb` because it pinned compute rather than running on it. Same
 * question, asked twelve times.
 *
 * ---------------------------------------------------------------------------
 * THE ROLE FLOOR, AND THE ONE PLACE ADR 9 READS TWO WAYS
 * ---------------------------------------------------------------------------
 *
 * ADR 9 D1.4 says the account role "is what makes an action *admin-grade*
 * (secrets per ADR 1 D6, deployment-substrate `manage` per D3, machine `manage`
 * per D6)". ADR 9 D6 M1 says the default holder of machine `manage` is "Owner +
 * admins". Those disagree about a MEMBER who owns the machine.
 *
 * Resolved by what `roleFloor` IS: per `contract.ts`, "a floor on which commands
 * you may ATTEMPT; it never decides which ROWS you may touch." A floor of
 * `admin` on `machines.rename` makes D6 M1's owner column unreachable — the
 * owning member is refused before any row is read. A floor of `member` keeps
 * BOTH readings satisfiable: the floor admits the owner, and the per-row
 * owner/grant check (POD-1079) is what refuses a member who is neither owner nor
 * admin. So machine `manage` and the repo/discovery family are `member`.
 *
 * THE ACTION FOLLOWS THE FLOOR (POD-6417). `policy.action` is ADR 3 D2's
 * issue-role vocabulary, and the sync write entry point's coarse check reads it
 * that way: `manage` is admin-only. So a `member`-floor machine command declares
 * `write`, or the owning member would be refused before the machine verb is
 * asked; the verb (`machineVerb: 'manage'`) and the owner/grant check decide
 * the row. The admin-floor commands keep `manage`.
 *
 * `machines.pairingCode` is the exception, and the asymmetry is the argument
 * rather than an inconsistency: it mints a credential for a machine that does
 * not exist yet, so there is NO row to own and no ownership check that could
 * ever admit a member. The floor is the only gate there is, and ADR 9 D3 rule 5
 * ("secret management becomes admin-grade once there is more than one human")
 * plus D1.4's `secrets` clause decide it. `admin`.
 *
 * DECLARED, NOT ENFORCED — said plainly because POD-389 established the habit.
 * Nothing in this migration reads `roleFloor`, `machineVerb` or `confirmation`
 * at runtime; the shipped gates are unchanged (the hub role gate below is the
 * one exception and it IS enforced). POD-1079 owns machine ownership and the
 * see/use/manage grants; these contracts are what it will enforce against.
 *
 * ---------------------------------------------------------------------------
 * EXPOSURE IS DEFAULT-CLOSED AND MEASURED
 * ---------------------------------------------------------------------------
 *
 * Every one of the twelve declares `['trpc']` and nothing else, because tRPC is
 * what serves them: `RELAY_ALLOWED` (`modules/issues/relay-gate.ts`) grants the
 * `repos` router exactly `inferFromPath` — a QUERY — and does not list
 * `machines` or `discovery` at all, so no relayed agent can reach any of these;
 * no CLI verb and no MCP tool reaches them either. Naming `relay` would not open
 * them, but it would make the field a decoration, and ADR 3 D3's whole content
 * is that a transport is served because a contract NAMES it.
 */

import { MachineIdField, MachineServiceAssignment, UserIdField } from '@podium/model'
import { z } from 'zod'
import type {
  AttributionPolicy,
  CommandContract,
  CommandPolicy,
  DeliveryPolicy,
  RedactionPolicy,
  TransportTag,
} from '../contract'

// ---------------------------------------------------------------------------
// The fleet-specific column: which SERVER ROLE serves the command
// ---------------------------------------------------------------------------

/**
 * WHICH ROLE OF THE SERVER (`roles.ts`) SERVES THIS COMMAND — the fleet family's
 * one extra column, in the same shape `WorkflowCommandContract` uses for its
 * `advance` declaration.
 *
 * This is NOT a principal fact and does not belong in `policy`: `policy` answers
 * "may this caller do this", and this answers "does this process serve this
 * surface at all". A node that does not run the hub role does not have a fleet
 * admin surface to be refused FROM — the procedure is absent, and the shipped
 * behaviour is `NOT_FOUND` (HTTP 404) rather than `FORBIDDEN`, deliberately
 * (`hubRoleGuard`, `router.ts`). Preserving that shape is this issue's
 * acceptance criterion, so it is declared here and DERIVED at the transport
 * rather than restated as a middleware someone must remember to attach.
 *
 * REQUIRED and total, for `contract.ts`'s reason: `core` must be WRITTEN, never
 * reached by leaving the field off, or "I forgot" and "this is core" look alike.
 */
export type FleetServerRole = 'core' | 'hub'

export interface FleetCommandContract<In extends z.ZodTypeAny = z.ZodTypeAny, Out = unknown>
  extends CommandContract<In, Out> {
  readonly policy: CommandPolicy & {
    readonly machineSharingAuthority?: 'owner-or-admin'
    readonly machineOwnerPrecondition?: 'unowned'
  }
  readonly serverRole: FleetServerRole
}

// ---------------------------------------------------------------------------
// Shared input pieces — the SAME schemas the shipped surface validates with, so
// the cutover is a move and not a re-specification.
// ---------------------------------------------------------------------------

/** The optional machine selector every repo and discovery command carries.
 *  Absent means "the default machine" — resolved in the handler, exactly as the
 *  shipped procedures resolve it (`machines.defaultMachine()`). */
const machineSelector = MachineIdField.optional()

export const machineApplyUpdateInput = z.object({ id: z.string().max(4096) })
export const machineUnshareInput = z.object({
  id: z.string().max(4096),
  grantee: z.string().min(1).max(4096),
  verb: z.enum(['see', 'use', 'manage']),
})

/** Sharing `use` with someone other than the machine's custodian puts their
 *  agents under the same OS account as the custodian's (POD-6300, Q1), so the
 *  grantor acknowledges that warning; there is no accept step for the grantee. */
export const machineShareInput = machineUnshareInput.extend({
  acknowledgeSharedMachine: z.boolean().optional(),
})

export const machineRevokeInput = z.object({ id: z.string().max(4096) })
export const machineUninstallInput = z.object({
  id: z.string().max(4096),
  force: z.boolean().optional(),
})
/** Move the server to one of the workspace's machines. */
export const machineMoveServerToMachineInput = z.object({
  targetMachineId: z.string().min(1).max(4096).pipe(MachineIdField),
  publicUrl: z.string().min(1).max(2048),
  bindHost: z.enum(['127.0.0.1', '0.0.0.0']),
  port: z.number().int().min(1).max(65535).optional(),
  confirmation: z.literal('TRANSFER SERVER'),
})

/**
 * Move the workspace to Podium Cloud (POD-9041): the hosted origin and the one-time import grant
 * the account page showed. The grant is a SECRET: the route holds it sealed and replaces it by
 * its SHA-256 before any record is written ({@link serverMoveEffectInput}).
 */
export const machineMoveServerToCloudInput = z.object({
  hosted: z
    .object({
      origin: z.string().min(1).max(2048),
      grant: z.string().min(16).max(4096),
    })
    .strict(),
  confirmation: z.literal('MOVE TO PODIUM CLOUD'),
})

export const machineMoveServerInput = z.union([
  machineMoveServerToMachineInput,
  machineMoveServerToCloudInput,
])

/** The `server.move` effect's input: the route's, with a hosted grant named by its SHA-256. */
export const serverMoveEffectInput = z.union([
  machineMoveServerToMachineInput,
  z.object({
    hosted: z
      .object({
        origin: z.string().min(1).max(2048),
        grantSha256: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .max(64),
      })
      .strict(),
    confirmation: z.literal('MOVE TO PODIUM CLOUD'),
  }),
])

/** WHO the machine goes to is a payload field; WHO IS ASKING is not, and never
 *  appears here — that identity comes from the authenticated transport (ADR 3
 *  D7), so a frame claiming to act for the owner is inert. */
export const machineTransferOwnershipInput = z.object({
  id: z.string().max(4096),
  newOwnerUserId: UserIdField,
})

/** Adoption's input is SHAPED IDENTICALLY to transfer's and means something
 *  different, which is the point: the adopter names a recipient (possibly
 *  themselves) and never names themselves as the authority. Who is asking comes
 *  from the authenticated transport (ADR 3 D7); an `adoptedBy` field would be a
 *  second answer to that question and is deliberately absent. */
export const machineAdoptInput = z.object({
  id: z.string().max(4096),
  newOwnerUserId: UserIdField.optional(),
})

export const machineSupersedeInput = z.object({
  id: MachineIdField,
  replacementId: MachineIdField,
})

export const machinePairingCodeInput = z
  .object({
    copyAgentCredentials: z.boolean().optional(),
    podiumManaged: z.boolean().optional(),
    replaceMachineId: z.string().max(4096).optional(),
    clientRegistration: z
      .object({ machineId: MachineIdField, publicKey: z.string().max(4096).optional() })
      .optional(),
  })
  .refine(
    (input) => !input.clientRegistration || !input.replaceMachineId,
    'choose client registration or explicit replacement',
  )
  .optional()

export const repoAddInput = z.object({
  path: z.string().max(4096),
  machineId: machineSelector,
  /** Optional nice-id prefix override (#474); derived from the repo name when absent. */
  prefix: z.string().max(4096).optional(),
})

export const repoAddManyInput = z.object({
  paths: z.array(z.string().max(4096)).max(4096),
  machineId: machineSelector,
})

export const repoRemoveInput = z.object({ path: z.string().max(4096), machineId: machineSelector })

export const repoSetPrefixInput = z.object({
  path: z.string().max(4096),
  prefix: z.string().max(4096),
  machineId: machineSelector,
})

/** `branch: null` clears the repo's base branch back to the instance default. */
export const repoSetDefaultParentBranchInput = z.object({
  path: z.string().max(4096),
  branch: z.string().max(4096).nullable(),
  machineId: machineSelector,
})

/**
 * The picker's write ops (POD-1295) take a PARENT and a SEGMENT, never a
 * composed path — the daemon does the joining after it has resolved the parent
 * (see `apps/daemon/src/dir-ops.ts`). The schema says so rather than leaving it
 * to the handler: a `name` that could contain a separator would make every
 * containment argument downstream a matter of convention.
 */
const folderSegment = z.string().min(1).max(255)

export const repoCreateFolderInput = z.object({
  machineId: MachineIdField,
  parentPath: z.string().min(1).max(4096),
  name: folderSegment,
})

export const repoCreateRepoInput = repoCreateFolderInput

export const repoRenameFolderInput = z.object({
  machineId: MachineIdField,
  parentPath: z.string().min(1).max(4096),
  /** The folder's current name inside `parentPath`. */
  currentName: folderSegment,
  name: folderSegment,
})

export const repoCloneGithubInput = z.object({
  machineId: MachineIdField,
  repository: z
    .string()
    .max(4096)
    .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u),
  destination: z.string().min(1).max(4096),
})

/** The shipped `discovery.refreshRepos` takes no input at all. `z.void()` is how
 *  that is SAID rather than left off — the contract must carry a schema, and a
 *  permissive one would accept a payload the command has never read. */
export const discoveryRefreshReposInput = z.void()

export const discoveryScanFolderInput = z.object({
  path: z.string().max(4096),
  maxDepth: z.number().int().positive().optional(),
  machineId: machineSelector,
})

export const discoveryScanMachineInput = z.object({
  machineId: MachineIdField,
  deep: z.boolean().optional(),
  /** The folder the user is browsing — scanned as an extra root ("scan here",
   *  POD-855) alongside the always-on known-repo tiers. */
  atPath: z.string().max(4096).optional(),
})

// ---------------------------------------------------------------------------
// Shared policy cells, so a repeated rule cannot drift between contracts.
// ---------------------------------------------------------------------------

/** See the header: what is WIRED, measured against `RELAY_ALLOWED` and the CLI
 *  table, not what a class would have permitted. */
const SERVED_ON: readonly TransportTag[] = ['trpc']

/**
 * ADR 3 D8 / Amendment 1 D16 and ADR 9 D5 A1 — one sentence on every contract
 * because it is one rule. The half that is easy to leave out is what the SENDER
 * is told: a delegation that no longer resolves must deny the way an unknown id
 * denies, or the refusal itself reports that the machine exists.
 */
const REAUTHORIZATION =
  'Re-authorized at every apply against the delegation resolved LIVE (ADR 9 D5 A1): the agent’s own ' +
  'scope intersected with its human’s CURRENT rights, never a capability frozen at spawn. A machine ' +
  'grant revoked between enqueue and apply denies the apply, and — outside the `use` family below — ' +
  'the denial is byte-identical to an unknown machine id (Amendment 1 D20.2) so the refusal is not ' +
  'itself an existence oracle.'

/**
 * The whole family is `online-only`, and it is a MEASUREMENT of ADR 1's matrix
 * rather than a preference: `ROW.machine` and `ROW.repoPrefix` both declare
 * `offline: 'online-only'`.
 *
 * The reasoning underneath it is worth keeping because it is not the usual
 * "someone else might edit this too": these commands are addressed to a SERVER
 * ROLE and to a live daemon. A queued rename replayed against a process that
 * does not run the hub role does not conflict — the surface is not there at all
 * (`serverRole`), and the reply would be a 404 for a command the sender believed
 * had been accepted.
 */
const FLEET_DELIVERY: DeliveryPolicy = {
  class: 'online-only',
  outboxReconciliation:
    'Never enters the client Outbox. ADR 1’s matrix declares `offline: "online-only"` for both the ' +
    'machine row and the repo/prefix row, and the addressing is why: a fleet write is addressed to a ' +
    'server ROLE (see `serverRole`) and, for the discovery family, to a live daemon. Replaying one ' +
    'from a queue would apply an instruction about a machine that may have been revoked, or send it ' +
    'to a process whose fleet surface does not exist. ADR 3 D3 rule 2 keeps this honest at the other ' +
    'end: nothing here names `outbox`, and it could not.',
  applyTimeReauthorization: REAUTHORIZATION,
}

/**
 * The pairing mint's own class. `secret` visibility FORCES `online-sensitive`
 * (ADR 3 D4 rule 1, checked by `classificationErrors`), and ADR 1's matrix says
 * the same thing in its own vocabulary: `ROW.pairingToken` is
 * `offline: 'never-enqueue'`, `replication: 'none'`.
 */
const PAIRING_DELIVERY: DeliveryPolicy = {
  class: 'online-sensitive',
  outboxReconciliation:
    'Never queued, never replicated, never persisted client-side (ADR 1 D6, ADR 9 D3 rule 5). The ' +
    'mint RETURNS credential material; a queue entry for it would be a bearer token at rest on a ' +
    'client, and a replay would mint a SECOND live code nobody asked for. `ROW.pairingToken` declares ' +
    '`never-enqueue` and this is that row’s command.',
  applyTimeReauthorization: REAUTHORIZATION,
}

/**
 * ADR 9 D5 A3 / Amendment 1 D17. Both halves from the transport principal and
 * never from payload — which for this family is load-bearing rather than
 * ceremonial: ADR 9 D6 M3 makes the human a pairing is performed ON BEHALF OF
 * the future OWNER of the machine that joins, so an attribution pair read from
 * the payload would let the caller choose who owns the compute.
 */
const FLEET_ATTRIBUTION: AttributionPolicy = {
  actor: 'from-capability',
  onBehalfOf: 'from-delegation',
  wirePlacement: 'separate-field',
  reservedWireKeys: ['actor', 'onBehalfOf'],
  rationale:
    'Stamped from the transport principal on both halves. ADR 9 D6 M3 — "pairing runs from that ' +
    'person’s laptop with their join code, so they are the owner" — makes the on-behalf-of human of ' +
    'a mint the future owner of the machine that joins, and ADR 1’s machine row records the pairer. ' +
    'A payload-supplied pair would therefore be a way to assign someone else’s compute to yourself; ' +
    'ADR 3 D7 already declares payload identity inert and this family is the sharpest case for it.',
}

/** Nothing in the machine/repo family carries sensitive input or output. Stated
 *  once, reviewed once — and NOT reused for the pairing mint, which does. */
const PUBLIC_REDACTION: RedactionPolicy = {
  reviewed: true,
  inputPaths: [],
  outputPaths: [],
  note:
    'Public fields only. `ROW.machine` declares `secret: "public"` for id, name, hostname, lastSeen ' +
    'and inventory, and `ROW.repoPrefix` the same for paths and prefixes. A repo PATH is a filesystem ' +
    'fact about a machine, disclosed to whoever may `see` that machine (ADR 9 D3 rule 3) — it is ' +
    'scoped by the machine, not redacted. The pairing token is a different row and has its own cell.',
}

/** ADR 9 D5 A4 with the per-machine-fact refinement, shared by the four writes
 *  that register rows keyed to a machine. */
const REPO_ROW_OWNERSHIP = (note: string) =>
  ({
    creates: ['repo registration (`repos` row)', 'repo prefix (`repo_prefixes` row)'],
    owner: 'on-behalf-of-human',
    visibility: 'owned-compute',
    inheritanceOnCreate: 'parent',
    note,
  }) as const

/** The parent-inheritance sentence, which is the whole content of ADR 1
 *  Amendment 1 D13.5 for this family and is identical on all four. */
const REPO_ROW_NOTE =
  'INHERITS the machine, and does not carry an owner of its own — ADR 1 Amendment 1 D13.5, which ' +
  '`ROW.repoPrefix` states as `owner: { kind: "inherits", from: ROW.machine }`. Owning a repo row ' +
  'separately from its machine would produce incoherent states (a repo visible to someone with no ' +
  '`see` on the machine it lives on), so `inheritanceOnCreate: "parent"` is the operative field here ' +
  'and ADR 9 D5 A4’s on-behalf-of default is what the parent chain bottoms out in.'

// ---------------------------------------------------------------------------
// machines.* — the hub-role fleet admin surface
// ---------------------------------------------------------------------------

/** The cells every desired-state edit of a machine row shares (once the
 *  rename's; renames are generic `machine` record edits since POD-6644). */
const MACHINE_ROW_EDIT = {
  version: 1,
  visibility: 'owned-compute',
  policy: {
    action: 'write',
    roleFloor: 'member',
    resource: 'machine',
    machineVerb: 'manage',
    confirmation: 'none',
    rationale:
      'ADR 9 D6 M1 lists "rename" as the first `manage` act, held by "Owner + admins". The floor is ' +
      '`member` so the OWNER can reach it (see the header on D1.4 vs D6 M1); which rows a member may ' +
      'touch is the per-machine owner/grant check POD-1079 lands, not a role question. `manage` is ' +
      'not `use`: renaming writes a server-held row and runs nothing on the machine, so it stays ' +
      'available while the machine is offline.',
  },
  exposure: SERVED_ON,
  delivery: FLEET_DELIVERY,
  redaction: PUBLIC_REDACTION,
  ownership: {
    creates: [],
    note: 'Creates nothing: the machine row exists (the pair handshake created it) and this edits its name.',
  },
  attribution: FLEET_ATTRIBUTION,
  errorConsistency: {
    callerSuppliedTargetId: true,
    invisibleFailsAs: 'nonexistent',
    distinguishesUnauthorizedFromUnreachable: false,
    note:
      'A machine the caller cannot `see` fails exactly as an unknown id does (Amendment 1 D20.2). M5’s ' +
      'unauthorized-versus-unreachable carve-out deliberately does NOT apply: it exists for PLACEMENT, ' +
      'where "denied" and "offline" otherwise produce the same empty machine list. A rename does not ' +
      'reach the machine at all, so there is no unreachable state to distinguish and reporting one ' +
      'would leak liveness about a row the caller may not see.',
  },
  serverRole: 'hub',
  conflict: 'cmd',
  conflictRule:
    'Owner-or-admin edit of the name field alone; no precondition, and two concurrent renames resolve to the later Authority commit',
} as const

const machineSetAssignmentInput = z.object({
  id: MachineIdField,
  assignment: MachineServiceAssignment,
  requestId: z.string().min(1).max(4096),
})
export const machineSetAssignmentContract = {
  ...MACHINE_ROW_EDIT,
  name: 'machines.setAssignment',
  input: machineSetAssignmentInput,
  policy: {
    ...MACHINE_ROW_EDIT.policy,
    roleFloor: 'admin',
    rationale:
      'Only an administrator changes desired services; availability is observed independently.',
  },
  cli: { summary: 'Assign or remove agent execution on a machine' },
  ownership: { creates: [], note: 'Replaces desired assignment on an enrolled machine.' },
  conflictRule:
    'Idempotent replacement; moving the server uses the generation-fenced transfer transition.',
} as const satisfies FleetCommandContract<typeof machineSetAssignmentInput>

/** Apply the selected trusted target to exactly one managed machine. */
export const machineApplyUpdateContract = {
  name: 'machines.applyUpdate',
  version: 1,
  visibility: 'owned-compute',
  input: machineApplyUpdateInput,
  policy: {
    action: 'write',
    roleFloor: 'member',
    resource: 'machine',
    machineVerb: 'manage',
    confirmation: 'none',
    rationale:
      'Applying a target changes the managed daemon installation and is authorized per machine. ' +
      'It never widens into a fleet wave and cannot proceed without a resolved trusted target.',
  },
  exposure: SERVED_ON,
  delivery: FLEET_DELIVERY,
  redaction: PUBLIC_REDACTION,
  ownership: { creates: [], note: 'Creates no row; it issues one scoped convergence grant.' },
  attribution: FLEET_ATTRIBUTION,
  errorConsistency: {
    callerSuppliedTargetId: true,
    invisibleFailsAs: 'nonexistent',
    distinguishesUnauthorizedFromUnreachable: false,
    note:
      'An invisible machine and an unknown id share one refusal. Offline and unavailable target ' +
      'states remain explicit in the returned machine read model.',
  },
  serverRole: 'hub',
  cli: { summary: 'Apply a managed machine update target' },
  conflict: 'cmd',
  conflictRule:
    'Idempotent while the same target is in flight; the grant is scoped to this machine and its selected authority',
} as const satisfies FleetCommandContract<typeof machineApplyUpdateInput>

/** Share one machine verb. Owners and admins may change the audience. */
export const machineShareContract = {
  name: 'machines.share',
  version: 1,
  visibility: 'owned-compute',
  input: machineShareInput,
  policy: {
    action: 'write',
    roleFloor: 'member',
    resource: 'machine',
    machineVerb: 'manage',
    machineSharingAuthority: 'owner-or-admin',
    confirmation: 'none',
    rationale:
      'Sharing widens who may see, use, or manage someone’s compute. The member floor keeps the owner reachable, the manage check hides invisible rows, and owner-or-admin authority permits administrative custody while refusing a delegated manage grantee.',
  },
  exposure: SERVED_ON,
  delivery: FLEET_DELIVERY,
  redaction: PUBLIC_REDACTION,
  ownership: {
    creates: ['machine grant edge'],
    owner: 'on-behalf-of-human',
    visibility: 'owned-compute',
    inheritanceOnCreate: 'parent',
    note: 'The edge is subordinate to the machine and records the authenticated human as grantor.',
  },
  attribution: FLEET_ATTRIBUTION,
  errorConsistency: {
    callerSuppliedTargetId: true,
    invisibleFailsAs: 'nonexistent',
    distinguishesUnauthorizedFromUnreachable: false,
    note: 'An invisible machine and an unknown id share one refusal; a visible non-owner is told sharing requires the owner or an admin.',
  },
  serverRole: 'hub',
  cli: { summary: 'Share machine access with a user' },
  conflict: 'cmd',
  conflictRule:
    'Grant edge upsert on ROW.grantEdge, idempotent per (machine, grantee, verb); re-sharing an existing edge is a no-op rather than a duplicate',
} as const satisfies FleetCommandContract<typeof machineShareInput>

/** Revoke exactly one machine grant. The same owner-or-admin authority applies. */
export const machineUnshareContract = {
  name: 'machines.unshare',
  version: 1,
  visibility: 'owned-compute',
  input: machineUnshareInput,
  policy: {
    action: 'write',
    roleFloor: 'member',
    resource: 'machine',
    machineVerb: 'manage',
    machineSharingAuthority: 'owner-or-admin',
    confirmation: 'none',
    rationale:
      'Revocation changes the machine audience and is reserved to the direct owner or an admin for the same reason as sharing; a delegated manage grant is not authority to rewrite delegation.',
  },
  exposure: SERVED_ON,
  delivery: FLEET_DELIVERY,
  redaction: PUBLIC_REDACTION,
  ownership: { creates: [], note: 'Removes one machine grant edge; creates nothing.' },
  attribution: FLEET_ATTRIBUTION,
  errorConsistency: {
    callerSuppliedTargetId: true,
    invisibleFailsAs: 'nonexistent',
    distinguishesUnauthorizedFromUnreachable: false,
    note: 'The same visibility and owner-or-admin refusal shape as machines.share.',
  },
  serverRole: 'hub',
  cli: { summary: 'Remove a user’s machine access' },
  conflict: 'cmd',
  conflictRule:
    'Grant edge removal on ROW.grantEdge, idempotent; unsharing an absent edge is a no-op rather than a rejection',
} as const satisfies FleetCommandContract<typeof machineUnshareInput>

/** Transfer custody explicitly. An admin transferring to themselves is an audited takeover.
 * Role-based manage never itself grants use; transfer changes the personal grantee. */
export const machineTransferOwnershipContract = {
  name: 'machines.transferOwnership',
  version: 1,
  visibility: 'owned-compute',
  input: machineTransferOwnershipInput,
  policy: {
    action: 'write',
    roleFloor: 'member',
    resource: 'machine',
    machineVerb: 'manage',
    machineSharingAuthority: 'owner-or-admin',
    confirmation: 'none',
    rationale:
      'Transfer moves the root of a machine’s access graph to another person: the new owner gains see, use and manage by default and the old owner keeps none of them. The member floor keeps ordinary owners able to hand over their own hardware, the manage check keeps an invisible machine invisible, and owner-or-admin authority permits an audited admin takeover while excluding a delegated manage grantee.',
  },
  exposure: SERVED_ON,
  delivery: FLEET_DELIVERY,
  redaction: PUBLIC_REDACTION,
  ownership: {
    creates: ['machine custody audit event'],
    owner: 'on-behalf-of-human',
    visibility: 'owned-compute',
    inheritanceOnCreate: 'parent',
    note: 'Changes the database personal grantee, removes existing grant edges and appends an audit event atomically. Admin transfer to self records takeover.',
  },
  attribution: FLEET_ATTRIBUTION,
  errorConsistency: {
    callerSuppliedTargetId: true,
    invisibleFailsAs: 'nonexistent',
    distinguishesUnauthorizedFromUnreachable: false,
    note: 'An invisible machine and an unknown id share one refusal; a visible non-owner is told transfer requires the owner or an admin. The recipient id is caller-supplied too, and an unknown recipient is refused rather than silently quarantining the machine.',
  },
  serverRole: 'hub',
  cli: { summary: 'Transfer machine ownership to another user' },
  conflict: 'cmd',
  conflictRule:
    'One write transaction reads the machine under the workspace write lock and orders custody, grant removal and audit together',
} as const satisfies FleetCommandContract<typeof machineTransferOwnershipInput>

/** Adopt an explicitly unowned machine. Existing custody changes through transfer. */
export const machineAdoptContract = {
  name: 'machines.adopt',
  version: 1,
  visibility: 'owned-compute',
  input: machineAdoptInput,
  policy: {
    action: 'manage',
    roleFloor: 'admin',
    resource: 'machine',
    machineVerb: 'manage',
    machineOwnerPrecondition: 'unowned',
    confirmation: 'none',
    rationale:
      'An admin may explicitly adopt an unowned machine. Role grants manage and see, never use; the unowned precondition prevents adoption from taking an existing personal grant.',
  },
  exposure: SERVED_ON,
  delivery: FLEET_DELIVERY,
  redaction: PUBLIC_REDACTION,
  ownership: {
    creates: ['machine custody audit event'],
    owner: 'on-behalf-of-human',
    visibility: 'owned-compute',
    inheritanceOnCreate: 'parent',
    note: 'An admin explicitly names the recipient or adopts to themselves. The database transaction changes custody, removes surviving grants and records the audit event together.',
  },
  attribution: FLEET_ATTRIBUTION,
  errorConsistency: {
    callerSuppliedTargetId: true,
    invisibleFailsAs: 'nonexistent',
    distinguishesUnauthorizedFromUnreachable: false,
    note: 'Non-admins are refused before the machine is read. Admins see every existing machine, but adoption refuses an existing personal grantee. Unknown machine ids remain nonexistent; unknown recipients are refused.',
  },
  serverRole: 'hub',
  cli: { summary: 'Give an owner to an unowned machine' },
  conflict: 'cmd',
  conflictRule:
    'As machines.transferOwnership, with an unowned precondition inside the database transaction',
} as const satisfies FleetCommandContract<typeof machineAdoptInput>

/** Explicit identity retirement. Names are display data, never transition evidence. */
export const machineSupersedeContract = {
  ...machineAdoptContract,
  name: 'machines.supersede',
  input: machineSupersedeInput,
  policy: {
    action: 'manage',
    roleFloor: 'admin',
    resource: 'machine',
    machineVerb: 'manage',
    confirmation: 'none',
    rationale:
      'An admin explicitly identifies both machines and must manage both. Supersession cancels the old grants and queued work; replacement authority is unchanged.',
  },
  ownership: {
    ...machineAdoptContract.ownership,
    creates: ['machine supersession audit event'],
    note: 'Retain the old row with an explicit replacement id and revoked credential; remove grants and cancel queued work without inferring identity or changing replacement custody.',
  },
  errorConsistency: {
    ...machineAdoptContract.errorConsistency,
    note: 'Admin and manage gates apply to both supplied ids. Unknown or invisible targets share a refusal; self replacement and retired replacements are rejected.',
  },
  cli: { summary: 'Supersede an old machine identity with an explicitly named replacement' },
  conflictRule:
    'One write transaction reads both machines under the workspace write lock, retires the old credential, cancels grants and appends the audit',
} as const satisfies FleetCommandContract<typeof machineSupersedeInput>

/**
 * Remove a machine from the fleet. M1's `manage` again ("unpair", "remove from
 * fleet"), and the one command in the family that is destructive.
 */
export const machineRevokeContract = {
  name: 'machines.revoke',
  version: 1,
  visibility: 'owned-compute',
  input: machineRevokeInput,
  policy: {
    action: 'write',
    roleFloor: 'member',
    resource: 'machine',
    machineVerb: 'manage',
    confirmation: 'confirm',
    rationale:
      'ADR 9 D6 M1 `manage` — "unpair … remove from fleet". `confirm` because it is the destructive ' +
      'member of the family: ADR 1’s machine row is `tombstone: "soft-delete"` and revoking rotates ' +
      'the secret, so the fleet identity survives — but every session, repo registration and worktree ' +
      'that inherits this machine’s scoping goes with it, which is not recoverable by re-pairing.',
  },
  exposure: SERVED_ON,
  delivery: FLEET_DELIVERY,
  redaction: PUBLIC_REDACTION,
  ownership: { creates: [], note: 'Removes a machine row; creates nothing.' },
  attribution: FLEET_ATTRIBUTION,
  errorConsistency: {
    callerSuppliedTargetId: true,
    invisibleFailsAs: 'nonexistent',
    distinguishesUnauthorizedFromUnreachable: false,
    note: 'Same as `machines.rename`: D20.2 applies and M5’s placement carve-out does not — revoking never reaches the machine.',
  },
  serverRole: 'hub',
  cli: { summary: 'Remove a machine from the fleet' },
  conflict: 'cmd',
  conflictRule:
    'Removes the machine row and every surviving grant edge in one Authority commit; a second revoke of an already-revoked machine is a no-op',
} as const satisfies FleetCommandContract<typeof machineRevokeInput>

/**
 * Uninstall Podium from a machine, then remove it (managed installs §12 item
 * 14): the machine menu's "Uninstall Podium", an adapter over the machine
 * command `machine.uninstall` (POD-8116). The machine's daemon undoes Podium's
 * edits in the person's harness folders and removes Podium's services and
 * files; once it has reported, the background worker revokes the machine as
 * `machines.revoke` does.
 */
export const machineUninstallContract = {
  name: 'machines.uninstall',
  version: 1,
  visibility: 'owned-compute',
  input: machineUninstallInput,
  policy: {
    action: 'write',
    roleFloor: 'member',
    resource: 'machine',
    machineVerb: 'manage',
    confirmation: 'confirm',
    rationale:
      '`manage`, as `machines.revoke`, which it ends with. `confirm` because it is more destructive ' +
      'still: it deletes Podium’s state on the machine (managed releases, Podium homes and their ' +
      'sign-ins), which no re-pairing brings back.',
  },
  exposure: SERVED_ON,
  delivery: FLEET_DELIVERY,
  redaction: PUBLIC_REDACTION,
  ownership: {
    creates: [],
    note: 'Removes Podium from the machine and then the machine row; creates nothing.',
  },
  attribution: FLEET_ATTRIBUTION,
  errorConsistency: {
    callerSuppliedTargetId: true,
    invisibleFailsAs: 'nonexistent',
    distinguishesUnauthorizedFromUnreachable: true,
    note: 'An invisible machine and an unknown id share one refusal. Inside the caller’s visible set, the server’s own machine is refused by name (`hosts-server`); an offline machine is waited for.',
  },
  serverRole: 'hub',
  cli: { summary: 'Uninstall Podium from a machine and remove it' },
  conflict: 'cmd',
  conflictRule:
    'One machine command and its record per request; the machine is revoked by a background job only after its daemon reported success, and a second request for a revoked machine is refused as not found',
} as const satisfies FleetCommandContract<typeof machineUninstallInput>

/** Move the server authority and portable state to an already-paired machine. */
export const machineMoveServerContract = {
  name: 'machines.moveServer',
  version: 1,
  visibility: 'owned-compute',
  input: machineMoveServerInput,
  policy: {
    action: 'manage',
    roleFloor: 'admin',
    resource: 'machine',
    machineVerb: 'manage',
    confirmation: 'confirm',
    rationale:
      'Transfers every user, credential, secret, and enrollment authority to an online paired machine. It is instance-admin grade, reauthorizes the target at every apply phase, and requires candidate and serving proofs before authority moves.',
  },
  exposure: SERVED_ON,
  delivery: FLEET_DELIVERY,
  redaction: PUBLIC_REDACTION,
  ownership: {
    creates: [],
    note: 'Moves existing server state; machine identity, daemon credentials, and target-local configuration remain on the target.',
  },
  attribution: FLEET_ATTRIBUTION,
  errorConsistency: {
    callerSuppliedTargetId: true,
    invisibleFailsAs: 'nonexistent',
    distinguishesUnauthorizedFromUnreachable: true,
    note: 'An invisible target is absent-shaped. Inside the caller’s visible set, revoked authorization and an offline daemon remain distinct and every apply phase checks both again.',
  },
  serverRole: 'hub',
  cli: { summary: 'Move server authority to another machine' },
  conflict: 'cmd',
  conflictRule:
    'One durable source journal and one source lock serialize transfers; promotion is idempotent, while an uncertain commit requires operator recovery rather than rollback.',
} as const satisfies FleetCommandContract<typeof machineMoveServerInput>
/**
 * Mint a short-lived pairing code — THE ONE CONTRACT IN THIS FAMILY THAT IS NOT
 * `owned-compute`, and the classification the brief flagged as costly to guess.
 *
 * What it WRITES is a pairing token preimage. ADR 9 D3's `secrets` row names
 * "pairing token preimages" in as many words, and ADR 1's matrix carries it as
 * `ROW.pairingToken`: `visibility: 'secret'`, `secret: 'secret-value'`,
 * `replication: 'none'`, `offline: 'never-enqueue'`, `owner: { kind: 'none',
 * reason: 'secret' }`. So `visibility: 'secret'` — which FORCES
 * `online-sensitive` through `classificationErrors`, and the matrix's
 * `never-enqueue` says the same thing from the other side.
 *
 * IT IS NOT `owned-compute`, even though the code's PURPOSE is admitting a
 * machine, and the distinction is POD-731's in mirror image: that issue declined
 * `secret` for a row carrying `secret-presence`, because "is it paired?" is a
 * different column from the token. Here the command writes the token itself, and
 * classifying it as owned compute would put credential material in a class whose
 * whole content is that it is grantable and replicated to grantees.
 *
 * `policy.resource` is `secret` and NOT `machine`, which is why this contract
 * carries no `machineVerb`: there is no machine yet. The row this mint creates
 * belongs to whatever machine later presents the code, and admitting it is the
 * `pair` handshake's act (`hub/pairing.ts`), not this command's.
 */
export const machinePairingCodeContract = {
  name: 'machines.pairingCode',
  version: 1,
  visibility: 'secret',
  input: machinePairingCodeInput,
  policy: {
    // `write`, not `manage`: the coarse check reads `manage` as admin-only, and a
    // retained machine's member grantee may mint its replacement code. Who may
    // mint which code is the fleet gate's (POD-6593), as the rationale says.
    action: 'write',
    roleFloor: 'member',
    resource: 'secret',
    confirmation: 'confirm',
    rationale:
      'New enrollment is any signed-in member’s, never an agent’s, at the fleet gate and handler; ' +
      'the code is bound to the minter, whose custody and `use` the machine gets, and redeem refuses it ' +
      'once the minter is disabled, removed or re-roled (POD-6883). An explicit ' +
      'replacement may also be authorized by the retained machine personal grantee; the code ' +
      'is scoped to that machine id, and active-id collisions are refused before redemption. ' +
      'Client recovery requires a current administrator login and binds authority to the retained public identity.',
  },
  exposure: SERVED_ON,
  delivery: PAIRING_DELIVERY,
  redaction: {
    reviewed: true,
    inputPaths: [],
    outputPaths: ['code', 'joinCommand'],
    note:
      'THE OUTPUT IS THE SECRET. `code` is the bearer credential and `joinCommand` embeds it verbatim ' +
      '(`buildJoinCommand`), so redacting one and not the other would be theatre. They are returned to ' +
      'the minting principal — that is the command’s only purpose — and must not be logged, echoed ' +
      'into an event or included in any error. Native enrollment keeps the code only in the selected private ' +
      'config until supervisor acknowledgement. The input flags and retained public identity carry no secret material.',
  },
  ownership: {
    creates: [],
    note:
      'Deliberately EMPTY, and the emptiness is a decision. The pairing token it mints is `ROW.pairingToken`, ' +
      'whose owner ADR 1 records as `{ kind: "none", reason: "secret" }` with `inheritanceOnCreate: ' +
      '"not-applicable"` — a secret has no owner and no grants to inherit (D15). Listing it under `creates` ' +
      'would force this contract to declare `owner: "on-behalf-of-human"` for a row the matrix says has none, ' +
      'which is exactly the well-typed lie POD-1075 refused. The MACHINE that eventually joins does get an ' +
      'owner — the pairer, ADR 9 D6 M3 — but it is created by the `pair` handshake, not by this command.',
  },
  attribution: FLEET_ATTRIBUTION,
  errorConsistency: {
    callerSuppliedTargetId: true,
    invisibleFailsAs: 'nonexistent',
    distinguishesUnauthorizedFromUnreachable: false,
    note: 'Optional registration and replacement requests name a machine. Current administrators may see its recovery decision; unauthenticated machine handshakes retain the uniform denial.',
  },
  serverRole: 'hub',
  cli: { summary: 'Mint a pairing code for a new machine' },
  conflict: 'n/a',
} as const satisfies FleetCommandContract<typeof machinePairingCodeInput>

// ---------------------------------------------------------------------------
// repos.* — per-machine facts, inheriting the machine's scoping
// ---------------------------------------------------------------------------

export const repoAddContract = {
  name: 'repos.add',
  version: 1,
  visibility: 'owned-compute',
  input: repoAddInput,
  policy: {
    action: 'write',
    roleFloor: 'member',
    resource: 'machine',
    machineVerb: 'manage',
    confirmation: 'none',
    rationale:
      'Registers a path against a machine. `resource: "machine"` because ADR 1 Amendment 1 D13.5 gives ' +
      'the repo row no owner of its own — the machine’s grants are the only ones it has, and ' +
      '`classificationErrors` enforces that coupling from the `owned-compute` side. `manage` rather ' +
      'than `use`: this edits the machine’s inventory and executes nothing on it (the origin capture ' +
      'reads `<path>/.git` on the SERVER’s disk, which is why a remote path simply yields no origin).',
  },
  exposure: SERVED_ON,
  delivery: FLEET_DELIVERY,
  redaction: PUBLIC_REDACTION,
  ownership: REPO_ROW_OWNERSHIP(REPO_ROW_NOTE),
  attribution: FLEET_ATTRIBUTION,
  errorConsistency: {
    callerSuppliedTargetId: true,
    invisibleFailsAs: 'nonexistent',
    distinguishesUnauthorizedFromUnreachable: false,
    note:
      'The caller-supplied id is `machineId`. A machine outside the caller’s `see` set fails as a ' +
      'nonexistent one (D20.2). M5’s carve-out does not apply: registering a path never contacts the ' +
      'machine, so "unreachable" is not a state this command can be in. Note that the PATH is not a ' +
      'target id in D20’s sense — an unregistered path is not a hidden entity — and validation ' +
      'failures (empty, non-absolute, duplicate prefix) surface as BAD_REQUEST exactly as they ship.',
  },
  serverRole: 'core',
  cli: { summary: 'Register a repository path on a machine' },
  conflict: 'cmd',
  conflictRule:
    'Idempotent registration keyed by (machineId, path); a concurrent duplicate registration collapses to one row rather than two',
} as const satisfies FleetCommandContract<typeof repoAddInput>

/**
 * The scan-and-select flow's batch write. Each path is added independently so
 * one bad entry does not drop the rest, and the failures come BACK rather than
 * being swallowed — a shipped behaviour this migration preserves exactly,
 * because the selection screen renders them.
 */
export const repoAddManyContract = {
  name: 'repos.addMany',
  version: 1,
  visibility: 'owned-compute',
  input: repoAddManyInput,
  policy: {
    action: 'write',
    roleFloor: 'member',
    resource: 'machine',
    machineVerb: 'manage',
    confirmation: 'none',
    rationale:
      'Identical to `repos.add` in every policy dimension — it IS `repos.add` over a list. Kept as a ' +
      'separate command rather than folded in because its RESULT shape differs (it reports per-path ' +
      'failures instead of throwing on the first one), and collapsing two commands whose failure ' +
      'semantics differ is how a batch write silently becomes all-or-nothing.',
  },
  exposure: SERVED_ON,
  delivery: FLEET_DELIVERY,
  redaction: PUBLIC_REDACTION,
  ownership: REPO_ROW_OWNERSHIP(REPO_ROW_NOTE),
  attribution: FLEET_ATTRIBUTION,
  errorConsistency: {
    callerSuppliedTargetId: true,
    invisibleFailsAs: 'nonexistent',
    distinguishesUnauthorizedFromUnreachable: false,
    note: 'As `repos.add`. Per-path failures are RETURNED (`failed[]`) rather than thrown; they describe paths the caller supplied, never entities it may not see.',
  },
  serverRole: 'core',
  cli: { summary: 'Register several repository paths at once' },
  conflict: 'cmd',
  conflictRule:
    'As repos.add, applied per path; the batch is not atomic across paths and a path already registered is skipped rather than failing the batch',
} as const satisfies FleetCommandContract<typeof repoAddManyInput>

export const repoRemoveContract = {
  name: 'repos.remove',
  version: 1,
  visibility: 'owned-compute',
  input: repoRemoveInput,
  policy: {
    action: 'write',
    roleFloor: 'member',
    resource: 'machine',
    machineVerb: 'manage',
    confirmation: 'confirm',
    rationale:
      'Deregisters a path. `confirm` because ADR 1’s repo row is `tombstone: "remove"` — a hard drop, ' +
      'not a soft one — and the nice-id prefix goes with it, so previously written refs stop ' +
      'resolving. Nothing on the machine’s disk is touched, which is why this is `manage` and not ' +
      '`use`, and why the act is recoverable by re-registering even though the row is not.',
  },
  exposure: SERVED_ON,
  delivery: FLEET_DELIVERY,
  redaction: PUBLIC_REDACTION,
  ownership: { creates: [], note: 'Removes a repo row; creates nothing.' },
  attribution: FLEET_ATTRIBUTION,
  errorConsistency: {
    callerSuppliedTargetId: true,
    invisibleFailsAs: 'nonexistent',
    distinguishesUnauthorizedFromUnreachable: false,
    note: 'As `repos.add`: `machineId` follows D20.2, and removing never contacts the machine so M5 has no unreachable state to report.',
  },
  serverRole: 'core',
  cli: { summary: 'Deregister a repository path' },
  conflict: 'cmd',
  conflictRule:
    'Idempotent deregistration keyed by (machineId, path); removing an already-removed row is a no-op',
} as const satisfies FleetCommandContract<typeof repoRemoveInput>

export const repoSetPrefixContract = {
  name: 'repos.setPrefix',
  version: 1,
  visibility: 'owned-compute',
  input: repoSetPrefixInput,
  policy: {
    action: 'write',
    roleFloor: 'member',
    resource: 'machine',
    machineVerb: 'manage',
    confirmation: 'none',
    rationale:
      'Changes a repo’s human-facing nice-id prefix (#474). The prefix lives on `ROW.repoPrefix` — the ' +
      'same `owned-compute` row as the registration, `conflict: "exp-rev"` on a prefix rename — so it ' +
      'authorizes against the machine like its neighbours. Validation (`^[A-Z]{2,5}$`, server-wide ' +
      'uniqueness) stays in the STORE, where it already is, and surfaces as BAD_REQUEST.',
  },
  exposure: SERVED_ON,
  delivery: FLEET_DELIVERY,
  redaction: PUBLIC_REDACTION,
  ownership: { creates: [], note: 'Edits an existing prefix row; the registration created it.' },
  attribution: FLEET_ATTRIBUTION,
  errorConsistency: {
    callerSuppliedTargetId: true,
    invisibleFailsAs: 'nonexistent',
    distinguishesUnauthorizedFromUnreachable: false,
    note: 'As `repos.add`. A prefix COLLISION is reported as a collision — server-wide uniqueness is a stated property of the namespace, so the refusal discloses nothing D20.2 protects.',
  },
  serverRole: 'core',
  cli: { summary: 'Set a repository’s nice-id prefix' },
  conflict: 'cmd',
  conflictRule:
    'Server-wide uniqueness is the arbitration: a concurrent claim of the same prefix is REFUSED as a collision rather than merged, and the refusal is reported as one',
} as const satisfies FleetCommandContract<typeof repoSetPrefixInput>

export const repoSetDefaultParentBranchContract = {
  name: 'repos.setDefaultParentBranch',
  version: 1,
  visibility: 'owned-compute',
  input: repoSetDefaultParentBranchInput,
  policy: {
    action: 'write',
    roleFloor: 'member',
    resource: 'machine',
    machineVerb: 'manage',
    confirmation: 'none',
    rationale:
      'Sets the branch new issues in a repo are cut from and land on (POD-2065). It lives on ' +
      '`ROW.repoPrefix` beside the prefix — the same `owned-compute` row as the registration — so it ' +
      'authorizes against the machine like `repos.setPrefix`. The branch must exist in the checkout; a ' +
      'missing one surfaces as BAD_REQUEST. Existing issues keep their parent, so no confirmation.',
  },
  exposure: SERVED_ON,
  delivery: FLEET_DELIVERY,
  redaction: PUBLIC_REDACTION,
  ownership: { creates: [], note: 'Edits the existing prefix row; the registration created it.' },
  attribution: FLEET_ATTRIBUTION,
  errorConsistency: {
    callerSuppliedTargetId: true,
    invisibleFailsAs: 'nonexistent',
    distinguishesUnauthorizedFromUnreachable: false,
    note: 'As `repos.setPrefix`. A missing branch is reported as missing; the caller already holds the checkout it names.',
  },
  serverRole: 'core',
  conflict: 'cmd',
  conflictRule:
    'Last write wins: the value is one branch name per logical repo, and neither write depends on the other',
} as const satisfies FleetCommandContract<typeof repoSetDefaultParentBranchInput>

// ---------------------------------------------------------------------------
// discovery.* — the `use` family: work placed on someone else's hardware
// ---------------------------------------------------------------------------

/**
 * The three discovery commands share every cell that follows from `use`, and the
 * cells are written here ONCE because the reasoning is literally the same
 * sentence three times — `contracts.test.ts` asserts the partition (exactly
 * these three carry `machineVerb: 'use'`) so "forgot to declare it" and "this is
 * not a `use` command" cannot look alike.
 */
const USE_ERRORS = {
  callerSuppliedTargetId: true,
  invisibleFailsAs: 'nonexistent',
  distinguishesUnauthorizedFromUnreachable: true,
  note:
    'THE ONE PLACE IN THIS FAMILY WHERE M5 OVERRIDES D20.2, and `classificationErrors` requires it: a ' +
    '`use` command that could not distinguish unauthorized from unreachable would answer "no repos" ' +
    'identically for a denied grant and a dead daemon, and readiness §3.1.4 M5 says in as many words ' +
    'that those produce the same empty list and the same support ticket. The boundary is D18.5’s: the ' +
    'distinction holds INSIDE the caller’s `see` set, where existence is already disclosed. A machine ' +
    'it cannot see is absent and fails as a nonexistent id, which is why `invisibleFailsAs` is still ' +
    '`nonexistent` — the two rules are decided separately and both apply, in that order.',
} as const

/** Clone through the selected machine's existing GitHub CLI authentication. */
export const repoCloneGithubContract = {
  name: 'repos.cloneGithub',
  version: 1,
  visibility: 'owned-compute',
  input: repoCloneGithubInput,
  policy: {
    action: 'write',
    roleFloor: 'member',
    resource: 'machine',
    machineVerb: 'use',
    confirmation: 'none',
    rationale:
      'Runs `gh repo clone` on the named machine and registers the resulting checkout. This both ' +
      'executes on owned compute and writes its filesystem, so `use` is the operative machine verb; ' +
      'the registered repository inherits that machine’s scope.',
  },
  exposure: SERVED_ON,
  delivery: FLEET_DELIVERY,
  redaction: PUBLIC_REDACTION,
  ownership: REPO_ROW_OWNERSHIP(`Registers the cloned checkout. ${REPO_ROW_NOTE}`),
  attribution: FLEET_ATTRIBUTION,
  errorConsistency: USE_ERRORS,
  serverRole: 'core',
  cli: { summary: 'Clone a GitHub repository on a machine' },
  conflict: 'cmd',
  conflictRule:
    'The destination path is the arbitration key; GitHub CLI refuses an occupied checkout and registration is idempotent per (machineId, path)',
} as const satisfies FleetCommandContract<typeof repoCloneGithubInput>

/**
 * ---------------------------------------------------------------------------
 * THE PICKER'S WRITE OPS (POD-1295)
 * ---------------------------------------------------------------------------
 *
 * All three run on the named machine's filesystem, so all three are `use` and
 * not `manage` — ADR 9 D6 M1 puts "read/write files" in `use`, which is the same
 * line `repos.cloneGithub` sits on and the reason `repos.add` sits on the other
 * one (it edits inventory and executes nothing).
 *
 * They are three commands rather than one with flags because what they WRITE
 * differs, and the ownership cell is where that shows: `createRepo` registers a
 * repo row, the other two touch no row at all. Folding them together would force
 * one contract to declare a creation that two thirds of its calls do not make.
 */
export const repoCreateFolderContract = {
  name: 'repos.createFolder',
  version: 1,
  visibility: 'owned-compute',
  input: repoCreateFolderInput,
  policy: {
    action: 'write',
    roleFloor: 'member',
    resource: 'machine',
    machineVerb: 'use',
    confirmation: 'none',
    rationale:
      'Creates one directory on the named machine’s disk. Unambiguously `use` — ADR 9 D6 M1’s ' +
      '"read/write files", the write half — and `owned-compute` because what it changes is a ' +
      'per-machine fact that inherits that machine’s scoping (ADR 9 D3 rule 3). It registers ' +
      'nothing: a folder is not a repository, and Podium learns about it only if the user goes on ' +
      'to add one.',
  },
  exposure: SERVED_ON,
  delivery: FLEET_DELIVERY,
  redaction: PUBLIC_REDACTION,
  ownership: {
    creates: [],
    note: 'Creates a directory, not a row. `repos.createRepo` is the one that registers.',
  },
  attribution: FLEET_ATTRIBUTION,
  errorConsistency: USE_ERRORS,
  serverRole: 'core',
  cli: { summary: 'Create a folder on a machine' },
  conflict: 'cmd',
  conflictRule:
    'The target path is the arbitration key; a concurrent create of the same name loses on mkdir EEXIST and is reported as "already here" rather than overwriting',
} as const satisfies FleetCommandContract<typeof repoCreateFolderInput>

/** Make a folder and make it usable: `git init` plus the seed commit that
 *  `git worktree add -b` needs, then register it. */
export const repoCreateRepoContract = {
  name: 'repos.createRepo',
  version: 1,
  visibility: 'owned-compute',
  input: repoCreateRepoInput,
  policy: {
    action: 'write',
    roleFloor: 'member',
    resource: 'machine',
    machineVerb: 'use',
    confirmation: 'none',
    rationale:
      'Creates a directory, runs `git init` and a seed commit on the named machine, then registers ' +
      'the result. Executes on owned compute AND writes its filesystem, so `use` is the operative ' +
      'verb — the same reading as `repos.cloneGithub`, which this is the local-origin twin of. The ' +
      'registered repository inherits that machine’s scope.',
  },
  exposure: SERVED_ON,
  delivery: FLEET_DELIVERY,
  redaction: PUBLIC_REDACTION,
  ownership: REPO_ROW_OWNERSHIP(`Registers the newly initialised checkout. ${REPO_ROW_NOTE}`),
  attribution: FLEET_ATTRIBUTION,
  errorConsistency: USE_ERRORS,
  serverRole: 'core',
  cli: { summary: 'Create and register a new repository on a machine' },
  conflict: 'cmd',
  conflictRule:
    'The target path is the arbitration key; the create loses on mkdir EEXIST before any git runs, and registration is idempotent per (machineId, path)',
} as const satisfies FleetCommandContract<typeof repoCreateRepoInput>

/**
 * Rename refuses on a REGISTERED root, and the refusal is the feature. Repo rows
 * are keyed `(machine_id, path)`, so renaming a registered checkout — or any
 * folder above one — would leave rows pointing at a path that no longer exists,
 * with no event to tell anyone. The check lives in the handler because only the
 * server holds the registry; the daemon cannot see it.
 */
export const repoRenameFolderContract = {
  name: 'repos.renameFolder',
  version: 1,
  visibility: 'owned-compute',
  input: repoRenameFolderInput,
  policy: {
    action: 'write',
    roleFloor: 'member',
    resource: 'machine',
    machineVerb: 'use',
    confirmation: 'none',
    rationale:
      'Renames one directory on the named machine’s disk — "read/write files" again, so `use`. It ' +
      'writes no row, and is REFUSED outright when the folder (or anything under it) is a registered ' +
      'repo root, because a rename Podium cannot follow would silently strand those rows.',
  },
  exposure: SERVED_ON,
  delivery: FLEET_DELIVERY,
  redaction: PUBLIC_REDACTION,
  ownership: {
    creates: [],
    note: 'Renames a directory; registered roots are refused rather than re-registered.',
  },
  attribution: FLEET_ATTRIBUTION,
  errorConsistency: USE_ERRORS,
  serverRole: 'core',
  cli: { summary: 'Rename a folder on a machine' },
  conflict: 'cmd',
  conflictRule:
    'The destination path is the arbitration key; a name already taken is reported as "already here" and the rename does not run',
} as const satisfies FleetCommandContract<typeof repoRenameFolderInput>

export const discoveryRefreshReposContract = {
  name: 'discovery.refreshRepos',
  version: 1,
  visibility: 'owned-compute',
  input: discoveryRefreshReposInput,
  policy: {
    action: 'write',
    roleFloor: 'member',
    resource: 'machine',
    machineVerb: 'use',
    confirmation: 'none',
    rationale:
      'Fans a `scanRepos` request out to every ONLINE machine and asks each to inspect its own ' +
      'registered roots. That is work executed on owned compute — ADR 9 D6 M1’s "read/write files" — ' +
      'so `use`, with M2’s code-execution boundary behind it, even though the walk is bounded ' +
      '(`maxDepth: 0`, no home sweep). What it writes back is the scan-reported origin on registered ' +
      'repo rows, which is the same `owned-compute` row the rest of this family writes.',
  },
  exposure: SERVED_ON,
  delivery: FLEET_DELIVERY,
  redaction: PUBLIC_REDACTION,
  ownership: {
    creates: [],
    note: 'Enriches existing repo rows with scan-reported origins; registers nothing new.',
  },
  attribution: FLEET_ATTRIBUTION,
  errorConsistency: {
    callerSuppliedTargetId: false,
    note:
      'The only command in the family with NO input at all: the machine set is derived server-side ' +
      'from who is online, never named by the caller. So D20 has no target id to govern — and M5’s ' +
      'distinction is carried by the per-machine `diagnostics[]` in the result, which is where an ' +
      'offline daemon is already reported ("no daemons online") rather than being silently absent.',
  },
  serverRole: 'core',
  cli: { summary: 'Re-scan registered repositories on every online machine' },
  conflict: 'single-writer',
} as const satisfies FleetCommandContract<typeof discoveryRefreshReposInput>

export const discoveryScanFolderContract = {
  name: 'discovery.scanFolder',
  version: 1,
  visibility: 'owned-compute',
  input: discoveryScanFolderInput,
  policy: {
    action: 'write',
    roleFloor: 'member',
    resource: 'machine',
    machineVerb: 'use',
    confirmation: 'none',
    rationale:
      'Walks a user-picked folder on the TARGET machine to a bounded depth. Unambiguously `use`: it ' +
      'reads that machine’s filesystem outside anything already registered, which is precisely the ' +
      'blast radius M2 describes. It persists nothing — and it is still classified `owned-compute` ' +
      'rather than left unclassified, because what it DISCLOSES is a per-machine fact and ADR 9 D3 ' +
      'rule 3 scopes those to the machine. Classifying it `personal` would key one machine’s directory ' +
      'listing to whoever happened to ask for it.',
  },
  exposure: SERVED_ON,
  delivery: FLEET_DELIVERY,
  redaction: PUBLIC_REDACTION,
  ownership: {
    creates: [],
    note: 'Returns candidates for the selection screen; registers nothing — `repos.addMany` is what persists a selection.',
  },
  attribution: FLEET_ATTRIBUTION,
  errorConsistency: USE_ERRORS,
  serverRole: 'core',
  cli: { summary: 'Scan a folder on a machine for repositories' },
  conflict: 'n/a',
} as const satisfies FleetCommandContract<typeof discoveryScanFolderInput>

export const discoveryScanMachineContract = {
  name: 'discovery.scanMachine',
  version: 1,
  visibility: 'owned-compute',
  input: discoveryScanMachineInput,
  policy: {
    action: 'write',
    roleFloor: 'member',
    resource: 'machine',
    machineVerb: 'use',
    confirmation: 'none',
    rationale:
      'The tiered per-machine discovery (POD-787): probes of known paths, shallow walks around known ' +
      'repos, and with `deep` a bounded $HOME sweep — all on the named machine. `use`, and the widest ' +
      '`use` in this family. Unlike `scanFolder` it WRITES: origin matches are auto-registered as repo ' +
      'rows, which is why its ownership cell names what it creates.',
  },
  exposure: SERVED_ON,
  delivery: FLEET_DELIVERY,
  redaction: PUBLIC_REDACTION,
  ownership: REPO_ROW_OWNERSHIP(`Auto-registers origin matches. ${REPO_ROW_NOTE}`),
  attribution: FLEET_ATTRIBUTION,
  errorConsistency: USE_ERRORS,
  serverRole: 'core',
  cli: { summary: 'Discover repositories on a machine' },
  conflict: 'cmd',
  conflictRule:
    'Auto-registers origin matches as repo rows, idempotent per (machineId, path) exactly as repos.add; a rescan of the same machine re-reports rather than duplicates',
} as const satisfies FleetCommandContract<typeof discoveryScanMachineInput>

// ---------------------------------------------------------------------------
// The table
// ---------------------------------------------------------------------------

export const FLEET_CONTRACTS = {
  'machines.setAssignment': machineSetAssignmentContract,
  'machines.share': machineShareContract,
  'machines.unshare': machineUnshareContract,
  'machines.transferOwnership': machineTransferOwnershipContract,
  'machines.adopt': machineAdoptContract,
  'machines.supersede': machineSupersedeContract,
  'machines.applyUpdate': machineApplyUpdateContract,
  'machines.revoke': machineRevokeContract,
  'machines.uninstall': machineUninstallContract,
  'machines.moveServer': machineMoveServerContract,
  'machines.pairingCode': machinePairingCodeContract,
  'repos.add': repoAddContract,
  'repos.addMany': repoAddManyContract,
  'repos.remove': repoRemoveContract,
  'repos.setPrefix': repoSetPrefixContract,
  'repos.setDefaultParentBranch': repoSetDefaultParentBranchContract,
  'repos.cloneGithub': repoCloneGithubContract,
  'repos.createFolder': repoCreateFolderContract,
  'repos.createRepo': repoCreateRepoContract,
  'repos.renameFolder': repoRenameFolderContract,
  'discovery.refreshRepos': discoveryRefreshReposContract,
  'discovery.scanFolder': discoveryScanFolderContract,
  'discovery.scanMachine': discoveryScanMachineContract,
} as const satisfies Record<string, FleetCommandContract>

export type FleetContractName = keyof typeof FLEET_CONTRACTS

/** Every fleet contract, erased — what the classification lint takes. */
export const FLEET_CONTRACT_LIST = Object.values(FLEET_CONTRACTS)

/** The dotted names, in table order. */
export const FLEET_COMMAND_NAMES = Object.keys(FLEET_CONTRACTS) as readonly FleetContractName[]

/**
 * The server role that serves `name`, default-closed on an unknown name: a typo
 * resolves to the HUB role, which is the smaller surface, rather than to `core`
 * (which would silently widen where a command is served).
 *
 * `Object.hasOwn`, not `in` — and the difference is not hypothetical here. `in`
 * walks the prototype chain, so `fleetServerRoleOf('constructor')` took the
 * "known command" branch and returned `undefined`, which is neither role and
 * would have flowed into the transport as a falsy "no hub gate". The same
 * own-key rule `RELAY_ALLOWED` already carries, for the same reason.
 */
export const fleetServerRoleOf = (name: string): FleetServerRole =>
  Object.hasOwn(FLEET_CONTRACTS, name)
    ? FLEET_CONTRACTS[name as FleetContractName].serverRole
    : 'hub'
