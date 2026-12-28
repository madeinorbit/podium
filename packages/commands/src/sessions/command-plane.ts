/**
 * COMMAND-PLANE SESSION CONTRACTS (POD-381, under POD-312).
 *
 * The session writes that COMMAND A PROCESS — create · resume · kill ·
 * hibernate · resurrect · interrupt · sendText · resumeAndSend · answerAskUserQuestion ·
 * continue — as contracts: name, input schema, and the ADR 3 facets POD-380
 * landed on `CommandDef` (policy · exposure · offline · redaction) plus ADR 1's
 * conflict class. No handler code and no service imports: contracts are L1,
 * handlers are L3, and the join is the composition root's (POD-311 finding 1).
 *
 * The session-state class is POD-380's, in `session-commands.ts`. `sessions.handoff`
 * is POD-642's and is deliberately absent from both — its multi-leg
 * choreography across two machines earns its own contract.
 *
 * ## What makes this one class
 *
 * Every command here causes EXECUTION on a live daemon, and that single fact
 * decides two facets with nothing left to taste:
 *
 *  - `policy.machineVerb: 'use'`. Spawning, reattaching, typing into a PTY and
 *    killing a process are all the `use` verb (ADR 9 D6 M1) — a code-execution
 *    boundary on someone's hardware with THEIR ssh keys, git identity, dotfiles
 *    and private checkouts, never an ordinary visibility bit (M2). The session's
 *    own owner-or-grant gate still runs; ADR 3 Am1 D15.2 says neither
 *    substitutes for the other, which is why the verb is a second axis on the
 *    policy and not `resource: 'machine'`.
 *  - `offline: 'online-only'` follows from the verb by D18.3 — a queued
 *    execution command is a rights snapshot with a delayed fuse. With TWO
 *    documented exceptions, the chat sends; see `resumeAndSend` and `sendText`.
 *
 * ## The exceptions, and why the oracle beat the brief
 *
 * POD-381's brief says the command class is "never offline-enqueued". The
 * client oracle disagrees, and it is tagged must-not-change:
 * `packages/client-core/src/engine/outbox-coverage.oracle.test.ts` pins
 * `sessions.resumeAndSend` INSIDE the covered set — and, since POD-4762,
 * `sessions.sendText` beside it: every chat send goes through the outbox under
 * a give-up window of minutes (see `sendText`'s decision).
 *
 * The oracle is also right on the merits rather than merely older. D18.3's
 * hazard is a queued command minting a NEW process on hardware whose grant was
 * revoked — which is a spawn. `resumeAndSend` wakes an EXISTING session and
 * carries a stable `mutationId` the authority dedupes (ADR 3 D11.7); the
 * double-type hazard ADR 2 D11 names is bounded by D10/D11's inequality
 * (14d outbox age + ≥2d skew < 30d receipt retention), not by the delivery
 * class. And flipping it to `direct-only` would poison-drop entries a user
 * authored offline, which D9 invariant 1 forbids. Reported to the coordinator
 * as a brief error rather than resolved silently in either direction.
 *
 * `sendText` is the same argument with a tighter bound: it types into an
 * EXISTING session, under the message id the composer minted, and its outbox
 * entry gives up after minutes rather than days.
 */

import {
  AgentKind,
  CloudPlace,
  ConversationIdField,
  CredentialIdField,
  IssueIdField,
  MachineIdField,
  MessageId,
  PlacementField,
  ResumeRef,
  SessionIdField,
} from '@podium/model'
import { RuntimeAttachmentRef } from '@podium/protocol/daemon'
import { z } from 'zod'
import type { CommandDef } from '../framework'
import { defineCommands } from '../framework'
import { senderFocus } from './sender-focus'
import { sessionSwitchCredentialInput, switchCredential } from './switch-credential'

/**
 * `mutationId` — the client Outbox stamps a stable one per entry and replays it
 * verbatim. It stays on the contract because it is part of the WIRE, but it is
 * NOT the handler's business: POD-312 makes idempotency framework-owned, and
 * `max(128)` matches the router's shipped bound exactly.
 */
const mutationId = z.string().max(128).optional()

/** Every existing-target lifecycle command takes exactly this. */
const targetInput = z.object({ sessionId: SessionIdField })

/** Stop may also name the exact queued chat message that prompted it. */
const interruptInput = targetInput.extend({ messageId: z.string().max(128).optional() })

/** Both chat sends take this shape. A staged attachment may be the whole turn,
 * so emptiness is checked across text + refs rather than on text alone. */
const sendInput = z
  .object({
    sessionId: SessionIdField,
    text: z.string().max(32_768),
    attachments: z.array(RuntimeAttachmentRef).min(1).max(20).optional(),
    /** A chat send's mutationId IS the message's id (POD-4763): the server
     * stores the message under it and the daemon types it under it, so it is
     * checked for a message id's shape here, where it enters. */
    mutationId: MessageId.optional(),
    /** Explicit wake overrides only; refused if this send will not respawn. */
    model: z.string().min(1).max(4096).optional(),
    effort: z.string().min(1).max(4096).optional(),
    forceUnknownModel: z.boolean().optional(),
    /** What the sender has on screen, and a session attached to this one
     * message (POD-7777). Kept on the message until its context is composed,
     * and handed to the message context providers then. Any session. */
    focus: senderFocus.optional(),
  })
  .superRefine((input, ctx) => {
    if (input.text.length > 0 || input.attachments?.length) return
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'text or an attachment is required' })
  })

/**
 * The harness a session runs, and the durable conversation pointer — THE MODEL'S
 * INSTANCES, imported, not re-declared.
 *
 * Both were local copies here until POD-380's wire regeneration exposed the same
 * defect in its own contracts, and the class is worth naming because a copy is
 * invisible in every gate that would normally catch a schema change: enum
 * membership is compile-time, so a forked `z.enum` with identical members
 * parses, encodes and passes every golden case identically. Only instance
 * identity sees it, which is why `session-command-plane.test.ts` asserts these
 * with `toBe` against `@podium/model` rather than comparing accepted values.
 *
 * It also matters behaviourally here: the router previously validated
 * `sessions.create` with the model's `AgentKind`, so a local copy would have
 * been a silent second definition of what the tRPC surface accepts.
 */
const agentKind = AgentKind
const resumeRef = ResumeRef

/**
 * Every command in this file is an execution request against the session's
 * machine AND a write on the session itself.
 */
const executes: NonNullable<CommandDef['policy']> = {
  resource: 'session',
  scope: 'owner-or-grant',
  action: 'write',
  machineVerb: 'use',
}

/**
 * Spawn-shaped commands have no existing session target; the row gate is the
 * MACHINE's. `scope: 'owner-or-grant'` still names whose the RESULT is — a
 * created session is owned by the delegating human, or inherits its parent
 * issue's owner (ADR 9 D5 A4; readiness §3.1.2's inheritance-on-create item,
 * declared per class and this is the class).
 */
const spawns: NonNullable<CommandDef['policy']> = {
  resource: 'machine',
  scope: 'owner-or-grant',
  action: 'write',
  machineVerb: 'use',
}

/**
 * VISIBILITY CLASS, DECLARED PER CONTRACT (POD-382; ADR 9 D3/D4).
 *
 * Every command here writes SESSION state, which is the `personal` class — private
 * to the session's owner, shareable by grant. That is true even for the two
 * spawn-shaped commands whose `policy.resource` is the MACHINE: the machine is what
 * authorizes the request (`use`, owned compute), the session is what the command
 * writes, and readiness §3.1.4 M2 is the reason those must not be collapsed into
 * one bit. The audit checks the pair (`personal` state gated by a `machine`
 * resource is the declared shape for this whole class), so a command that ever
 * writes owned-compute state has to say so and be reviewed.
 */
const PERSONAL = 'personal' as const

/** The human seams: web + CLI over tRPC, plus the trusted in-process MCP. */
const OPERATOR: CommandDef['exposure'] = ['trpc', 'mcp']

/** Plus the daemon agent relay, for what agents may do to a peer session. */
const AGENT: CommandDef['exposure'] = ['trpc', 'mcp', 'relay', 'cli']

const PLACEMENT_DECISION =
  'Placement fails closed (§3.1.4 M5): an explicit machineId is gated BEFORE prepareSessionTarget, which may clone a repo onto the target — a side effect a denied principal must never cause. The IMPLICIT pick is gated too, by threading the principal’s use decision into MachinesService so agentCapabilityRejection refuses a denied machine in the same branch as an offline one. Unauthorized stays distinguishable from unreachable inside the see set (D18.5); outside it the machine is absent and reads exactly like a never-paired id.'

export const draftIssueArtifactInput = z.object({
  /** Stable browser-side identity. It makes two same-named uploads distinct. */
  id: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9._-]+$/),
  filename: z.string().min(1).max(255),
  mimeType: z.string().max(100),
  /** Browser bytes go straight to permanent issue storage, never a workspace. */
  dataBase64: z.string().max(10 * 1024 * 1024),
})
export type DraftIssueArtifactInput = z.infer<typeof draftIssueArtifactInput>

const createInput = z.object({
  agentKind: agentKind.optional(),
  cwd: z.string().max(4096),
  title: z.string().max(4096).optional(),
  /** Where it runs: a machine's id, or `cloud` (docs/design/cloud-sandboxes.md 3.2). */
  machineId: PlacementField.optional(),
  /** With `cloud`: which sandbox, its size, its provider. */
  cloud: CloudPlace.optional(),
  issueId: IssueIdField.optional(),
  workflowRevisionId: z.string().max(4096).optional(),
  /** First user prompt for a fresh session. Argv-capable harnesses (claude/codex/
   *  grok) receive it on the launch command; others seed the composer draft.
   *  Mobile/web spawn must send this — resumeAndSend PTY type-in is not a
   *  substitute for Grok's first turn (POD-549). */
  initialPrompt: z
    .string()
    .max(256 * 1024)
    .optional(),
  /** Per-spawn model/effort. Same vocabulary as issues.start (`auto` = no
   *  override). Validated against the live catalog at createSession. */
  model: z.string().min(1).max(4096).optional(),
  effort: z.string().min(1).max(4096).optional(),
  forceUnknownModel: z.boolean().optional(),
  /** uuid-bounded: it feeds durableLabel → the systemd-run scope name. The uuid
   *  check is KEPT and the shared `SessionIdField` is piped in after it (POD-362):
   *  swapping `SessionIdField` for a bare `.brand<'SessionId'>()` here would be
   *  byte-identical and invisible to every fixture, so the shared instance has to
   *  be the one in the chain. */
  sessionId: z.string().max(36).uuid().pipe(SessionIdField).optional(),
  draftIssue: z
    .object({ repoPath: z.string().max(4096), issueId: IssueIdField.optional() })
    .optional(),
  // LEGACY(remove-after: 2027-01): browser bytes for a new draft issue, sent by
  // web clients cached before chat uploads (POD-2148); removing it drops their
  // new-task attachments until they reload.
  /** User-provided files for a newly-created draft issue. The create handler
   *  snapshots these before the agent starts, so its prime sees the artifacts. */
  draftArtifacts: z.array(draftIssueArtifactInput).max(20).optional(),
  /** Files uploaded for this task with `uploadImage({ pending: true })`
   *  (POD-2148). Create claims them into the session's issue and the first
   *  prompt carries them, so the agent is handed them like any chat message. */
  attachments: z.array(RuntimeAttachmentRef).min(1).max(20).optional(),
  /**
   * THE PER-SPAWN AGENT-RUNTIME OVERRIDE (POD-1761 W5; spec §9 phase 3,
   * renamed POD-4426).
   *
   * A DRIVER ID names the engine for this spawn explicitly, which is how a
   * single opencode session runs on `opencode-server` while every other
   * session on the same daemon stays terminal. Absent is the manifest's
   * headed terminal default and changes nothing; the daemon binds a driver
   * for every profiled agent unconditionally. The old `true` spelling (delegate
   * to the manifest policy) is gone because it named the default the field's
   * absence already means.
   *
   * ADDED BECAUSE ITS ABSENCE MADE THE WHOLE FEATURE UNREACHABLE (POD-2113,
   * found by POD-2086 driving a real instance). Every layer below this was
   * written and tested — the daemon resolves it, refuses an unknown id by name,
   * degrades an unavailable one — and zod stripped the field here, so none of it
   * ever ran. The tell was that spawning with a deliberately bogus driver id
   * returned 200 and started a healthy PTY session, when the registry is
   * documented to refuse exactly that. A schema is a boundary in both
   * directions: what it does not name, it deletes.
   */
  requestedDriverId: z.string().min(1).max(4096).optional(),
  /** The credential the session runs on (credential management §9): an id
   *  the person may use, or `null` for the harness's own login. Absent: the
   *  person's default for the harness, then none. Refused before anything is
   *  created when it names nothing the person may use. */
  credentialId: CredentialIdField.nullable().optional(),
  mutationId,
})

const create: CommandDef = {
  input: createInput,
  action: 'write',
  policy: spawns,
  visibility: PERSONAL,
  exposure: OPERATOR,
  offline: 'online-only',
  redaction: {
    fields: ['draftArtifacts'],
    note: 'Draft artifact bytes are user content and must never reach command logs. The whole array is redacted because this contract redacts top-level fields.',
  },
  conflict: 'cmd',
  decision: `${PLACEMENT_DECISION} Ownership on create is resolved from the principal, not the transport: an agent-created session is owned by its onBehalfOf HUMAN with the agent as actor (A4), and the task it is started on changes nothing: a session is private to the person who started it, or for whom an agent started it (POD-6283, design §2.3). The draftIssue vessel resolves the same owner, so the low-friction start path produces an OWNED draft. No relay exposure: agents spawn through messages.spawnAgent, which carries its own budget and parent-scope rules.`,
}

/**
 * NO `runtimeContract` HERE, AND THAT IS THE POINT (POD-2113).
 *
 * Adding it would have been one line and would have reproduced the very bug
 * this issue is about, one layer deeper. `resumeSession` has no such parameter
 * — not on the revival service, not on the frame it sends — so the field would
 * pass the schema, be spread into a call that ignores it, and produce the same
 * healthy-session-that-obeyed-nothing an operator cannot tell from success.
 *
 * The semantics are also not the create ones. A resume USUALLY lands on an
 * existing row, which it reuses or resurrects; that session's driver was chosen
 * at its spawn and a reattach cannot re-choose it. Only the fresh-spawn fallback
 * could honour a driver id, and a field honoured on one of three outcomes is a
 * worse contract than a field that is not offered. Wiring resume means deciding
 * what an override MEANS for a session that already has a driver, which is a
 * design question and not a schema key.
 */
const resumeInput = z.object({
  agentKind,
  cwd: z.string().max(4096),
  resume: resumeRef,
  conversationId: ConversationIdField,
  title: z.string().max(4096).optional(),
  machineId: MachineIdField.optional(),
})

const resume: CommandDef = {
  input: resumeInput,
  action: 'write',
  policy: spawns,
  visibility: PERSONAL,
  exposure: OPERATOR,
  offline: 'online-only',
  redaction: { fields: [] },
  conflict: 'cmd',
  decision: `${PLACEMENT_DECISION} A resume that lands on an EXISTING row keeps that row's original provenance and owner — a resume never rewrites who created a session — so the attribution stamped here is the fresh-spawn fallback only.`,
}

const kill: CommandDef = {
  input: targetInput,
  action: 'write',
  policy: executes,
  visibility: PERSONAL,
  exposure: OPERATOR,
  offline: 'online-only',
  redaction: { fields: [] },
  conflict: 'cmd',
  decision:
    'Tombstones the row and signals ONLY the owning daemon. Not offline-eligible in either direction: the oracle has no outbox executor for it, and a queued kill would end a process the user has since resumed.',
}

const hibernate: CommandDef = {
  input: targetInput,
  action: 'write',
  policy: executes,
  visibility: PERSONAL,
  exposure: OPERATOR,
  offline: 'online-only',
  redaction: { fields: [] },
  conflict: 'cmd',
  decision:
    'Refuses with a RETURNED reason rather than a throw (no resume ref, agent working, not running, unknown session) — POD-379 pins all four shapes, and the unknown-session one is what an INVISIBLE session must also produce once visibility is real.',
}

const resurrect: CommandDef = {
  input: targetInput,
  action: 'write',
  policy: executes,
  visibility: PERSONAL,
  exposure: OPERATOR,
  offline: 'online-only',
  redaction: { fields: [] },
  conflict: 'cmd',
}

const interrupt: CommandDef = {
  input: interruptInput,
  action: 'write',
  policy: executes,
  visibility: PERSONAL,
  exposure: OPERATOR,
  offline: 'online-only',
  redaction: { fields: [] },
  conflict: 'cmd',
  decision:
    "Stops the running turn without injecting a replacement prompt. This is an explicit operator act from transcript chat, matching sendText's controller-independent path; it is never queued because an interrupt applied after the active turn ended would target the wrong work. TWO DELIVERIES, because there are two kinds of session (POD-2792). A terminal-family session is sent the native CLI interrupt key, and WHICH key is the harness manifest's answer rather than a constant (POD-1214): the current Codex, Claude Code and Grok manifests use Esc, and each manifest separately records whether its key exits the CLI when no turn is running — a harness whose key does is REFUSED with a reason rather than sent the key, so a stop can never be the thing that kills the session. A server-family session has no terminal to type into — the daemon discards `input` bytes for a session with no bridge — so its stop goes through the runtime contract to the driver's own `interrupt()`, and the driver's refusal comes back as the reason. An optional messageId retracts the exact queued chat send associated with this stop. WHAT `ok` MEANS EITHER WAY: the interrupt was REQUESTED, and `requested` names which delivery carried it. It never means the turn stopped — the fence is a provider-confirmed terminal turn event that arrives later on the causal stream, and reporting acceptance as a stop is the defect this wording exists to prevent.",
}

const sendText: CommandDef = {
  input: sendInput,
  action: 'write',
  policy: executes,
  visibility: PERSONAL,
  exposure: AGENT,
  // The second offline-eligible member of this class (POD-4762); see its decision.
  offline: 'eligible',
  redaction: {
    fields: [],
    note: 'the body is user-authored content already durable in the ledger and the transcript; redacting it here would hide it from the receipt that dedupes it',
  },
  conflict: 'cmd',
  decision:
    'OUTBOXED, UNDER A GIVE-UP WINDOW OF MINUTES (POD-4762, user decision 2026-09-28). It used to be direct-only — "live chat must fail fast rather than silently queue" — and that left a live-session message held only in memory: lost on reload, never retried when only its answer was lost, and re-sent under a NEW id by the retry button, which is a second message. Every chat send now goes through the client outbox keyed by the message id the composer minted, so one mechanism keeps it on the device, retries it with growing pauses under that id (the authority answers a repeat with its first answer), and gives up visibly — "not sent — retry" — after `CHAT_SEND_MAX_AGE_MS` (client-core wiring), minutes, not days. The fail-fast intent survives as that window: a message never arrives hours late into a conversation that moved on, and the user’s retry re-issues the SAME entry. Offline queueing is a later change of that number, not of this class. D18.3’s hazard is a queued command minting a NEW process on revoked hardware; this types into an EXISTING session and is re-authorized live at apply like every other outboxed write. Routes AROUND controller gating on purpose — a chat send is an explicit user act, not a competing keyboard — and this contract does not change that: the gate it adds is `use` on the machine, never the controller. Identity on controllerId and take-control policy stay POD-1081’s.',
}

const resumeAndSend: CommandDef = {
  input: sendInput,
  action: 'write',
  policy: executes,
  visibility: PERSONAL,
  exposure: AGENT,
  // See the file header: the ONE offline-eligible member of this class.
  offline: 'eligible',
  redaction: { fields: [] },
  conflict: 'cmd',
  decision:
    'OFFLINE-ELIGIBLE, against this issue’s brief and against a literal reading of ADR 3 Am1 D18.3, because the outbox oracle pins it in the covered set as must-not-change. D18.3 argues from a queued command minting a NEW process after a revoked grant — that is a spawn. This wakes an EXISTING session, carries a stable mutationId the authority dedupes (D11.7), and is bounded by D10/D11’s inequality rather than by its delivery class; making it direct-only would poison-drop user-authored work (D9 invariant 1). Escalated to the coordinator as a brief error rather than resolved silently.',
}

/**
 * One answer to one AskUserQuestion question.
 *
 * Claude's native menu always appends an Other entry after the agent-supplied
 * options (agents are told not to include Other themselves). Selecting it is
 * the free-text escape: type Other's digit (1-based `otherIndex` =
 * optionCount+1) to focus the free-text field, then the text, then Enter.
 * `optionIndices` is the existing digit path for listed options.
 *
 * `multiSelect` and `previewLayout` are the QUESTION's shape rather than the
 * answer's, and they ride along because the menu cannot be driven without them:
 * a multi-select's digits only toggle, so it takes a Tab to move on where a
 * single-select advances itself, and the server cannot tell the two apart from
 * one pick (POD-609). `previewLayout` says the question drew the side-by-side
 * preview dialog, which has no Other row and whose digits only move a cursor —
 * driving it with the list script silently answers option 1 (POD-770).
 */
const answerChoice = z.union([
  z.object({
    optionIndices: z.array(z.number().int().min(1).max(9)).max(4096).min(1),
    multiSelect: z.boolean().optional(),
    previewLayout: z.boolean().optional(),
  }),
  z.object({
    freeText: z
      .string()
      .regex(/^[^\r\n]*$/, 'Free-text answers must be a single line')
      .trim()
      .min(1)
      .max(4_000),
    /** 1-based index of the native Other entry (= agent option count + 1).
     *  Unused under `previewLayout`, which reaches free text with `n`. */
    otherIndex: z.number().int().min(1).max(9),
    multiSelect: z.boolean().optional(),
    previewLayout: z.boolean().optional(),
  }),
])

/**
 * Answer or skip a live AskUserQuestion menu.
 *
 * - `choices`: one entry per question, in order — either listed-option indices
 *   or free text via the native Other entry.
 * - `skip: true`: Esc, which cancels the whole dialog ("User declined to
 *   answer questions"). Mutually exclusive with `choices`.
 *
 * WHICH HUMAN answered stays unrepresentable on the wire (§3.1.3 A3).
 */
const answerInput = z
  .object({
    sessionId: SessionIdField,
    interactionId: z.string().min(1).max(4096).optional(),
    skip: z.literal(true).optional(),
    choices: z.array(answerChoice).max(4096).min(1).optional(),
  })
  .superRefine((val, ctx) => {
    if (val.skip === true) {
      if (val.choices !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'skip cannot be combined with choices',
          path: ['choices'],
        })
      }
      return
    }
    if (val.choices === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'choices required unless skip is true',
        path: ['choices'],
      })
    }
  })

const answerAskUserQuestion: CommandDef = {
  input: answerInput,
  action: 'write',
  policy: executes,
  visibility: PERSONAL,
  exposure: OPERATOR,
  offline: 'online-only',
  redaction: { fields: [] },
  conflict: 'cmd',
  decision:
    'WHICH HUMAN answered is server-authoritative (§3.1.3 A3): the input schema carries no identity field at all, so a payload-supplied answerer is not merely ignored — it is unrepresentable, and D7.1’s "payload identity is inert" holds by construction rather than by a check someone could delete. Typing into a live menu is the `use` verb even though it mutates nothing durable. Free-text rides the native Other entry (digit → text → Enter); skip is Esc — both are still keystrokes into a live PTY, never free text layered on top of an open menu.',
}

const continueSession: CommandDef = {
  input: targetInput,
  action: 'write',
  policy: executes,
  visibility: PERSONAL,
  exposure: AGENT,
  offline: 'online-only',
  redaction: { fields: [] },
  conflict: 'cmd',
  decision:
    'Types the retry only when the agent phase is errored and the session is live; a parked target refuses, because a dead PTY would swallow it.',
}

/**
 * CLEAN END — stop the process, free the worktree, keep the branch.
 *
 * MIGRATED BY POD-382 FOR THE OPERATOR PATH ONLY, and the boundary is deliberate.
 * `sessions.stop` had two hand-written implementations that differed in ways
 * nobody chose: the tRPC procedure (no authorization of any kind beyond the
 * cookie, `force` discards a dirty tree, returns its refusal) and a ~50-line relay
 * arm (target taken from the CAPABILITY when no id is given — self-stop — an
 * issue-access gate, an issueless parent/`--outside-scope` rule, and a THROW on
 * refusal). This contract adopts the tRPC one, which is what the router served and
 * what POD-379 pinned for that transport, and adds the machine `use` gate that
 * path never had.
 *
 * The relay arm is therefore NOT exposed here and NOT deleted: its target
 * resolution, its gate and its error shape are three separate pinned behaviours,
 * and folding them in is the rest of POD-381's cutover, not this issue's. Because
 * `exposure` is default-closed and lists `trpc`/`mcp` only, the surviving arm is
 * visible as a residue the session-surface audit counts and names, rather than as
 * an exposure this contract silently claims to cover.
 */
/**
 * CHANGE A RUNNING SESSION'S MODEL OR EFFORT (POD-3081).
 *
 * A PATCH, and both fields are optional for that reason: changing the effort
 * must not restate — and thereby reset — a model the caller was not asked about.
 * At least one is required, and the refinement says so here rather than letting
 * an empty request travel two hops to be refused by a driver: this is the layer
 * that knows the request is malformed without knowing anything about harnesses.
 */
const configureInput = z
  .object({
    sessionId: SessionIdField,
    model: z.string().min(1).max(200).optional(),
    effort: z.string().min(1).max(64).optional(),
  })
  .refine((value) => value.model !== undefined || value.effort !== undefined, {
    message: 'name a model or an effort to change',
  })

const configure: CommandDef = {
  input: configureInput,
  action: 'write',
  policy: executes,
  visibility: PERSONAL,
  exposure: OPERATOR,
  offline: 'online-only',
  redaction: { fields: [], note: 'a model name and an effort tier are not secrets' },
  conflict: 'cmd',
  decision:
    "Sticky model/effort on a session that is ALREADY RUNNING, routed through the runtime contract to the driver's own configure() (POD-3081). It is DIRECT-ONLY and never queued, like interrupt and for a sharper version of the same reason: a setting change applied later would land on a different turn than the operator was looking at when they chose it. WHAT `ok` MEANS: the DRIVER accepted the change and said WHEN it takes effect — `next-turn` for the three headless drivers, which carry the session's policy on every request they construct, and `immediate` where a harness has a real RPC. It never means the session is answering as the new model already, and the reply carries `effective` so a caller can say which of the two it has instead of guessing. A REFUSAL IS AN OUTCOME, not an error, and the typed reason is the whole point: `unsupported` is a terminal session whose model is an argv fact and whose caller should stop offering the control, while `invalid_value` is a real control given a value this harness cannot take and whose caller should offer another one. `permissionMode` is deliberately NOT in this input even though the contract's ConfigureRequest carries it: a permission mode is sourced from the session's authorization, and letting a settings command rewrite it would put an escalation behind a picker. OPERATOR exposure only — an agent changing its own model mid-run is a different decision with a different authorization story, and is not this contract's to grant.",
}

const stopInput = z.object({ sessionId: SessionIdField, force: z.boolean().optional() })

const stop: CommandDef = {
  input: stopInput,
  action: 'write',
  policy: executes,
  visibility: PERSONAL,
  exposure: OPERATOR,
  offline: 'online-only',
  redaction: { fields: [], note: 'a session id and a force flag are not secrets' },
  conflict: 'cmd',
  decision:
    'Adopts the OPERATOR path (router.ts): `force` discards a dirty tree and a refusal comes back as `{ok:false, reason}` rather than as a throw — both POD-379-pinned for tRPC. The agent/relay arm keeps its self-stop target resolution and its throwing refusal and is left in place as a named residue; it is the remainder of POD-381’s cutover. The `use` gate is NEW on this path: stopping a process is execution on the machine it runs on, and the tRPC route had no machine check at all.',
}

/**
 * PASTE AN IMAGE INTO A PROMPT — the daemon writes it under
 * `~/.podium/uploads/<sessionId>/` on the session's machine and hands back the
 * absolute path, because harnesses read images by path.
 *
 * A WRITE ON SOMEONE'S DISK, so it is the `use` verb and not a read: it is the
 * clearest small case of readiness §3.1.4 M2 — the bytes land on the machine
 * owner's filesystem, with their quota and their backups, and a principal who may
 * see a session on a machine it may not use must not be able to put files there.
 */
const uploadImageInput = z.object({
  sessionId: SessionIdField,
  filename: z.string().max(255),
  mimeType: z.string().max(100),
  /** ~7.5 MB decoded — the router's shipped bound, kept exactly. */
  dataBase64: z.string().max(10 * 1024 * 1024),
  /**
   * WHERE TO PUT THE BYTES WHEN THERE IS NO SESSION TO ASK (POD-1203).
   *
   * Routing normally reads the machine off the session, and that stays the rule:
   * when the session is known this field is IGNORED, so a caller cannot redirect
   * a live session's upload onto a machine of its choosing. It answers the one
   * case the session cannot — the home composer, where the operator attaches a
   * screenshot to a mission whose session does not exist yet but whose machine
   * they have already picked. Without it that upload lands on the DEFAULT
   * machine (POD-379's pinned unknown-session behaviour) and the absolute path
   * that comes back is a path on the wrong disk.
   *
   * The `use` gate applies to whichever machine is actually written to, so an
   * explicit target is gated exactly as a session-derived one is.
   */
  machineId: MachineIdField.optional(),
  /**
   * HOLD THE BYTES ON THE SERVER for a session that does not exist yet
   * (POD-2148): the new-task composer's case. The answer is a ref with no
   * path, which `sessions.create` claims into the new task's issue. A known
   * agent session's upload is always held this way; a headless one's is staged
   * at once, and a shell's goes to its machine as before.
   */
  pending: z.literal(true).optional(),
})

const uploadImage: CommandDef = {
  input: uploadImageInput,
  action: 'write',
  policy: executes,
  visibility: PERSONAL,
  exposure: ['trpc'],
  offline: 'online-only',
  redaction: {
    fields: ['dataBase64'],
    note: 'THE ONLY REDACTED FIELD IN THE SESSION FAMILY. A pasted screenshot is user content whose bytes must never reach a log line, an error message or a persisted outbox record — and at up to 10 MB of base64 it would also be the largest thing this instance ever logged. filename and mimeType stay: a redacted path is unsupportable.',
  },
  conflict: 'cmd',
  decision:
    'trpc ONLY. No relay exposure: an agent writes files on its own machine directly. Shell uploads stage bytes and create an upload.place machine command; the route waits on the saved status and answers a path or an attachment refusal with detail.',
}

/**
 * `sessions.ask` — THE SEANCE — IS NOT IN THIS TABLE, and the absence is a decision.
 *
 * POD-382 briefly declared it here, because the tRPC procedure was still
 * hand-written and this issue had to delete it. While that work was in flight
 * POD-729 cut the whole agent-mail surface over to `@podium/commands` INCLUDING
 * `ask`, for the reason its own commit gives: `ask` reaches DELIVERY, so leaving it
 * out would have left a live send path no contract governs.
 *
 * Two contracts for one command is a vocabulary fork — the thing this programme
 * exists to end — so the duplicate was deleted rather than reconciled. `ask` is a
 * MESSAGES command, its contract is the mail table's, its schema is that
 * contract's instance, and the sessions router serves it through the mail
 * derivation (`mailMutation('ask')`). The session-surface manifest records it with
 * source `mail`, so the audit still sees it and still refuses a hand-written one.
 *
 * The one thing the merge did NOT carry over: POD-382's contract declared
 * `machineVerb: 'use'`, because a question is delivered at `lifecycle: 'wake'` and
 * waking a parked session starts a process on someone's machine. The mail contract
 * makes no such declaration. Reported to the coordinator rather than resolved here —
 * it is the mail family's call, and adding a gate to another issue's contract during
 * a merge is exactly how a policy change gets made by accident.
 */

/** `sessions.*` — the command plane (POD-381). Presence is POD-380's table. */
export const sessionCommandPlane = defineCommands('sessions', {
  answerAskUserQuestion,
  configure,
  continue: continueSession,
  create,
  hibernate,
  interrupt,
  kill,
  resume,
  resumeAndSend,
  resurrect,
  sendText,
  stop,
  switchCredential,
  uploadImage,
})

/** Every `sessions.<key>` in the command plane. */
export function commandPlaneNames(): string[] {
  return Object.keys(sessionCommandPlane.defs).map((key) => `sessions.${key}`)
}

/** Look one contract up by its bare def key; undefined when not in this class. */
export function commandPlaneContract(key: string): CommandDef | undefined {
  return (sessionCommandPlane.defs as Record<string, CommandDef>)[key]
}

/**
 * The input schemas, at their PRECISE types.
 *
 * `CommandDef.input` is a widened `ZodTypeAny`, which is right for a
 * heterogeneous table and useless for a tRPC procedure — a router built on the
 * widened field would infer `any` for every client call site. So the schemas are
 * exported here and the defs above reference these same INSTANCES.
 *
 * `session-command-plane.test.ts` asserts that identity with `toBe`, not with a
 * deep-equality check. A field swapped for a fresh `z.object({...})` with the
 * same keys is byte-identical on the wire and passes every value assertion; only
 * instance identity sees the drift.
 */
export const sessionCommandPlaneInputs = {
  answerAskUserQuestion: answerInput,
  configure: configureInput,
  continue: targetInput,
  create: createInput,
  hibernate: targetInput,
  interrupt: interruptInput,
  kill: targetInput,
  resume: resumeInput,
  resumeAndSend: sendInput,
  resurrect: targetInput,
  sendText: sendInput,
  stop: stopInput,
  switchCredential: sessionSwitchCredentialInput,
  uploadImage: uploadImageInput,
} as const
