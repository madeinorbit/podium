/**
 * Shared harness for the agent-mail CHARACTERIZATION suites (POD-727, step 1 of
 * the POD-640 mini-epic). These suites pin the CURRENT behaviour of the mail
 * vertical so POD-728 (mail contracts + handlers) and POD-729 (cutover and
 * deletion) can be proven behaviour-preserving instead of merely compiling.
 *
 * Design rules for this harness — they are what makes the suites an oracle
 * rather than a restatement of the implementation:
 *
 *  - REAL collaborators wherever a behaviour depends on them. The IssueService,
 *    SessionStore (messages repo, events, issue_messages mirror), the
 *    MessageDeliveryService, MessageGate and the spawn-on-wake wiring are all
 *    the production objects. In particular the real `IssueService.resolveRef` is
 *    what makes the unknown-id vs out-of-scope-id error divergence observable —
 *    a hand-written fake that throws on an unknown ref would hide it.
 *  - The ONLY fakes are the two things a unit test cannot have: the PTY
 *    transport (sendText/queueText/interruptText, recorded verbatim so bodies
 *    can be asserted BYTE-FOR-BYTE) and the session inventory.
 *  - The clock is injected and advanced explicitly. No test in these suites may
 *    sleep before an assertion (POD-757): a fixed sleep before an assertion is
 *    itself a bug, so waits are driven by advancing this clock or by a
 *    predicate-driven `sleep` seam.
 */

import { type HumanCeiling, placementDecision } from '@podium/commands'
import {
  type AgentPhase,
  asIssueId,
  asSessionId,
  DEFAULT_HARNESS_AGENT,
  firstAdminMemberId,
  type IssueId,
  type MachineId,
  type SessionId,
  type SessionMeta,
  spawnedByParentSessionId,
  type UserId,
} from '@podium/model'
import type { TurnReceipt } from '@podium/protocol/daemon'
import { normalizeSettings } from '@podium/runtime'
import { resolvePrincipalAsync } from '../../command-principal'
import type { Capability } from '../../issue-authz'
import { isMemberCwd, sessionsForIssue } from '../../issue-util'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import type { SessionStore } from '../../store'
import { fixtureNow } from '../../test-support/agent-state-body'
import { TEST_MACHINE_ID } from '../../test-support/machine-id'
import { runDeliveryJobs } from '../../test-support/message-delivery-jobs'
import { messageTestWriter, messageTestWriters } from '../../test-support/message-writer'
import { openTestStore } from '../../test-support/open-test-store'
import {
  type FixtureSession,
  metaAsFacts,
  sessionReadPorts,
} from '../../test-support/session-facts'
import { type IssueDeps, IssueService } from '../issues/service'
import { issueTestPlumbing } from '../issues/service/test-plumbing'
import { readMessageRecords } from '../message-feed/records'
import { MessageGate, type MessageGateDeps } from './gate'
import type { MachineAccess } from './handlers/context'
import { type MessageDeliveryDeps, MessageDeliveryService } from './service'
import { makeSpawnOnWake } from './spawn'

/** One recorded push at the PTY transport seam. `text` is captured verbatim —
 *  byte-fidelity assertions read it with no normalisation whatsoever. */
export interface Push {
  fn: 'sendText' | 'queueText' | 'interruptText'
  sessionId: SessionId
  text: string
  inputOrigin?: string
}

export interface TransportBehaviour {
  ok?: boolean
  queued?: boolean
  reason?: string
  /** Restrict a configured failure to these session ids (default: all). Needed
   *  to characterize the unresumable-wake path, where the push to the DEAD
   *  session must fail while the push to the freshly spawned child succeeds. */
  failSessions?: string[]
}

/**
 * THE RECEIPT-SHAPED TRANSPORT (POD-1761 W4), beside the push seam above.
 *
 * The push seam records WHAT WAS SENT and answers in the legacy vocabulary. This
 * one records the same sends and additionally answers with a `TurnReceipt`,
 * which is the whole difference the migration makes: the flag-off suites keep
 * asserting on `pushes`, byte for byte and untouched, while the flag-on variants
 * assert on what the driver said afterwards.
 *
 * Absent = flag off. A harness that does not configure this wires no
 * `receiptSend` at all, so delivery takes the legacy branch — which is what
 * makes "flag off is byte-identical" a property of the harness rather than a
 * promise about it.
 */
export interface ReceiptBehaviour {
  /** Sessions the daemon reports a driver for. Absent = every session in the
   *  fixture, which is the common flag-on variant. */
  onContract?: SessionId[]
  /** What the seam answers for a given send. Absent = the durable queue's
   *  `queued`, because every agent send is one durable row (POD-4795) and a
   *  variant should have to ASK for a refusal. */
  answer?: (
    via: 'now' | 'queue' | 'interrupt',
    input: { sessionId: SessionId; text: string },
  ) => TurnReceipt
  /**
   * Hold every receipt until `settleReceipts()` is called.
   *
   * This is how a variant models the verification window WITHOUT SLEEPING — the
   * harness rule that makes these suites an oracle (POD-757). Deferred, the
   * assertions between the send and the settle are exactly the state a real
   * caller is in while the driver is still deciding.
   */
  defer?: boolean
}

export interface SessionFixture {
  sessionId: SessionId
  /** Whose session it is (POD-6283: only its owner's mail reaches it).
   *  Default: the first admin, the human every `agentCap` acts for. */
  ownerUserId?: UserId
  status?: SessionMeta['status']
  phase?: AgentPhase
  cwd?: string
  issueId?: IssueId
  spawnedBy?: string
  agentKind?: string
  finalActivityAt?: string
  queuedMessageCount?: number
  machineId?: MachineId
  busy?: boolean
  title?: string
  /** A parked session with a resume reference (POD-4846's automation resume). */
  resumable?: boolean
}

/** A minimal, well-typed agentState for a phase — used when a test moves a live
 *  session's phase mid-scenario (a turn ending, a child blocking). */
export function phaseState(phase: AgentPhase): NonNullable<FixtureSession['agentState']> {
  return { phase, since: '2026-07-20T12:00:00.000Z', nativeSubagentCount: 0 }
}

/** A SessionMeta good enough for every code path the mail vertical exercises. */
export function session(f: SessionFixture): SessionMeta {
  const meta = {
    sessionId: f.sessionId,
    agentKind: (f.agentKind ?? DEFAULT_HARNESS_AGENT) as SessionMeta['agentKind'],
    title: f.title ?? f.sessionId,
    cwd: f.cwd ?? '/repo',
    status: f.status ?? 'live',
    createdAt: '2026-07-01T00:00:00.000Z',
    finalActivityAt: f.finalActivityAt ?? '2026-07-01T00:00:00.000Z',
    origin: { kind: 'spawn' as const },
    archived: false,
    readAt: null,
    unread: false,
    ...(f.phase ? { agentState: { phase: f.phase } } : {}),
    ...(f.busy !== undefined ? { busy: f.busy } : {}),
    ...(f.resumable !== undefined ? { resumable: f.resumable } : {}),
    ...(f.issueId ? { issueId: f.issueId } : {}),
    ...(f.spawnedBy ? { spawnedBy: f.spawnedBy } : {}),
    ...(f.queuedMessageCount !== undefined ? { queuedMessageCount: f.queuedMessageCount } : {}),
    ...(f.machineId ? { machineId: f.machineId } : {}),
  }
  return meta as unknown as SessionMeta
}

export interface HarnessOptions {
  /** Fixed start of the injected clock. */
  startedAt?: string
  /** The store to deliver over (an imported workspace's, POD-9039); default a fresh test store. */
  store?: SessionStore
  /** Gate spawn seam override — e.g. to characterize an unreachable machine. */
  spawnSession?: MessageGateDeps['spawnSession']
  resolveWorkflowStepLaunch?: MessageGateDeps['resolveWorkflowStepLaunch']
  /** A session's own owner (POD-2143, POD-6284); absent = no session end admits anyone. */
  sessionOwnerUserId?: MessageGateDeps['sessionOwnerUserId']
  /** Omit the wake-spawn seam entirely (the unwired-server arm). */
  omitSpawnOnWake?: boolean
  /** Flag-on variant: wire the receipt-shaped transport (POD-1761 W4). Absent =
   *  flag off, and the legacy push seam is the only one delivery can find. */
  receipts?: ReceiptBehaviour
  /** Whether the target is an agent session taking the driver path. Kept
   *  separate from `receipts` so tests can preserve the old optimistic caller
   *  behavior or exercise the receipt-aware blocking path explicitly. */
  /** Poll interval handed to the gate's blocking-send / await seams. */
  awaitPollMs?: number
  /**
   * Called on every poll of a bounded wait (the injected `sleep` seam), with the
   * 1-based poll number. This is how a test drives a state change DURING a
   * blocking wait without ever sleeping on the wall clock (POD-757: a fixed
   * sleep before an assertion is itself a bug).
   */
  onPoll?(poll: number): void | Promise<void>
  /**
   * ADDITIVE, POD-728. The multi-user seams the mail vertical now consults, so a
   * test can exercise them without a second harness. Every default is exactly
   * today's single-user behaviour, so no existing characterization changes:
   * the ceiling is at its maximum, every machine is usable and reachable, and
   * the apply-time gate allows. NO ASSERTION IN ANY POD-727 SUITE WAS TOUCHED BY
   * ADDING THESE.
   */
  ceiling?: HumanCeiling
  machines?: MachineAccess
  authorizeAtApply?: MessageDeliveryDeps['authorizeAtApply']
  /** Override wake placement; default wires from `machines` when provided. */
  placementAtWake?: MessageDeliveryDeps['placementAtWake']
}

export interface MailHarness {
  store: SessionStore
  issues: IssueService
  svc: MessageDeliveryService
  gate: MessageGate
  /** Run every delivery job row once (POD-7917): what the safety net, a cooldown's end and
   *  the 30-minute re-check run later. `due` runs only the rows a trigger made due now. */
  runDelivery(which?: 'due' | 'all'): Promise<void>
  /** Live session inventory — mutate in place to change delivery-time state. */
  sessions: SessionMeta[]
  /** Every push at the transport seam, in order, bodies verbatim. */
  pushes: Push[]
  /** Every receipt the driver answered with, in order (POD-1761 W4). Empty
   *  whenever `receipts` was not configured — flag off produces none. */
  receiptsSeen: { via: string; sessionId: SessionId; receipt: TurnReceipt }[]
  /** Release the receipts held by `receipts.defer`, returning how many fired —
   *  the verification window closing, with no wall-clock sleep. */
  settleReceipts(): Promise<number>
  /** Re-deliver every receipt that already fired — the at-least-once replay,
   *  returning how many. */
  replayReceipts(): Promise<number>
  /** Wake-spawn createSession calls (the spawn-on-wake seam). */
  wakeSpawns: Record<string, unknown>[]
  /** Gate spawnAgent calls (the direct `podium agent spawn` seam). */
  gateSpawns: Record<string, unknown>[]
  /** Next transport outcome; set to make a push fail. */
  transport: TransportBehaviour
  now(): string
  advance(ms: number): void
  setNow(iso: string): void
  /** Create an issue and return its row-ish metadata. */
  createIssue(input: { title: string; repoPath?: string; parentId?: IssueId }): Promise<{
    id: IssueId
    seq: number
  }>
  /** Attach a worktree path to an issue (issue-membership by cwd). Goes through
   *  the IssueService, not the raw store: the service holds the authoritative
   *  in-memory rows and a direct store write is invisible to it. */
  setWorktree(issueId: IssueId, worktreePath: string): Promise<void>
  archive(issueId: IssueId): Promise<void>
  put(...fixtures: SessionFixture[]): SessionMeta[]
  /** A capability for an agent bound to an issue subtree. */
  agentCap(issueId: IssueId, sessionId?: SessionId): Capability
  events(kinds?: string[]): Promise<{ kind: string; subject: string; payload: unknown }[]>
}

// THE operator capability, re-exported (POD-335). This used to be a
// byte-identical second declaration — same role, same scope, same two attribution
// fields — which is a copy that passes every test right up until the day the real
// one gains a field. `feature-single-home` fails the build on the copy.
//
// The single home MOVED: POD-335 pointed this at `@podium/model`, and POD-333
// then retired `OPERATOR` from the model (it is a test capability, not model
// vocabulary). Neither change is wrong alone; together they broke the build,
// which is why this now names the home POD-333 gave it.
export { OPERATOR } from '../../test-support/capabilities'

export async function mailHarness(opts?: HarnessOptions): Promise<MailHarness> {
  const store = opts?.store ?? (await openTestStore(':memory:', TEST_MACHINE_ID))
  // Issues are placed on a machine that reported their repo (2b803efb5 refuses
  // implicit placement), so the fixture's repo is reported by its explicit machine.
  // A reported repo carries a prefix (`REP`), so issue labels read `REP-<seq>`.
  await store.repos.addRepo('/repo', TEST_MACHINE_ID)
  const sessions: SessionMeta[] = []
  const owners = new Map<string, UserId>()
  const pushes: Push[] = []
  const wakeSpawns: Record<string, unknown>[] = []
  const gateSpawns: Record<string, unknown>[] = []
  const transport: TransportBehaviour = {}
  let nowMs = Date.parse(opts?.startedAt ?? '2026-07-20T12:00:00.000Z')
  let polls = 0
  const now = (): string => new Date(nowMs).toISOString()

  const factReads = sessionReadPorts(() => sessions)
  const issueDeps: IssueDeps = {
    store,
    readSessionFacts: factReads.readSessionFacts,
    readSessionSeatFacts: factReads.readSessionSeatFacts,
    readSessionFactsById: factReads.readSessionFactsById,
    readSessionFactsByIssue: factReads.readSessionFactsByIssue,
    readSessionFactsByIssues: factReads.readSessionFactsByIssues,
    sessionById: async (sessionId) => sessions.find((s) => s.sessionId === sessionId),
    listSessionsForIssue: async (worktreePath, issueId) =>
      sessionsForIssue(worktreePath, sessions, issueId),
    sessionsById: async (sessionIds) => {
      const wanted = new Set(sessionIds)
      return sessions.filter((s) => wanted.has(s.sessionId))
    },
    getSettings: async () =>
      normalizeSettings({
        gitWorkflow: {
          defaultParentBranch: 'main',
          autoRebaseBeforeMerge: true,
        },
        sessionDefaults: { agent: DEFAULT_HARNESS_AGENT },
      }),
    spawnSession: async () => ({ sessionId: asSessionId('unused'), machine: 'machine-under-test' }),
    readRepo: async () => ({ ok: true, output: '' }),
    resolveMachine: async () => TEST_MACHINE_ID,
    ...issueTestPlumbing(undefined, { store }),
    now,
  }
  const issues = await IssueService.create(issueDeps)
  // The tests' message writers commit without a ledger; the person's last-sent time is a
  // synced record, which only a ledger commit may write (`last-sent.test.ts` reads it).
  issues.attention.recordSent = async (_scope, issueId, user, at) => {
    await issues.reports.store.serverWriter.commit({
      write: async (scope) => await store.issues.noteIssueSent(scope, user, issueId, at),
    })
  }

  const record =
    (fn: Push['fn']) =>
    async (i: { sessionId: SessionId; text: string; inputOrigin?: string; writer?: unknown }) => {
      // What was pushed, not whose write it was (POD-6602: every push carries
      // its delivering write's writer).
      const { writer: _writer, ...pushed } = i
      pushes.push({ fn, ...pushed })
      const fails =
        transport.ok === false &&
        (transport.failSessions === undefined || transport.failSessions.includes(i.sessionId))
      if (fails) {
        return { ok: false, ...(transport.reason ? { reason: transport.reason } : {}) }
      }
      return { ok: true, ...(transport.queued !== undefined ? { queued: transport.queued } : {}) }
    }

  // THE RECEIPT SEAM. Built only when a variant asks for it, so an unconfigured
  // harness has no `receiptSend` to find and delivery takes the legacy branch.
  const receiptsSeen: { via: string; sessionId: SessionId; receipt: TurnReceipt }[] = []
  const held: (() => Promise<void>)[] = []
  /** Receipts that have actually been delivered — the replay set. */
  const fired: (() => Promise<void>)[] = []
  const receiptOpts = opts?.receipts
  const legacyOf = { now: 'sendText', queue: 'queueText', interrupt: 'interruptText' } as const
  const receiptSend: NonNullable<MessageDeliveryDeps['sessions']['receiptSend']> = async (
    via,
    input,
    onReceipt,
  ) => {
    // The SAME push record the legacy verbs write. A flag-on variant must be
    // able to assert the bytes did not change while the evidence did — if these
    // two seams recorded differently, "same decisions, new evidence" would be
    // unfalsifiable.
    const legacy = await record(legacyOf[via])(input)
    const onContract = receiptOpts?.onContract?.includes(input.sessionId) ?? true
    if (!onContract) return legacy
    // As the real seam does (POD-4795): an agent send is one durable row, and
    // its receipt is the queue's own answer, given at once.
    const receipt: TurnReceipt = receiptOpts?.answer?.(via, input) ?? {
      outcome: 'queued',
      position: 1,
      deliveredAs: 'queue',
      at: now(),
    }
    const fire = async () => {
      receiptsSeen.push({ via, sessionId: input.sessionId, receipt })
      await onReceipt?.(receipt)
    }
    if (receiptOpts?.defer) held.push(fire)
    else {
      fired.push(fire)
      await fire()
    }
    if (receipt.outcome === 'refused') {
      return { ok: false, reason: receipt.refusal.detail ?? receipt.refusal.reason }
    }
    return legacy.ok ? { ...legacy, queued: true, position: 1 } : legacy
  }

  const svc = new MessageDeliveryService({
    soleActiveMember: async () => (await store.users.soleActiveMember())?.id as never,
    legacyRowOwner: () => firstAdminMemberId(store),
    messages: store.messages,
    notificationFacts: store.notificationFacts,
    events: store.events,
    transact: store.transact.bind(store),
    issues,
    sessions: {
      readSessionFactsByIssue: async (worktreePath, issueId) =>
        sessionsForIssue(worktreePath, sessions.map(metaAsFacts), issueId),
      readSessionFactsByWorktree: async (worktreePath) =>
        worktreePath
          ? sessions.map(metaAsFacts).filter((s) => isMemberCwd(worktreePath, s.cwd))
          : [],
      sessionById: async (sessionId) => sessions.find((s) => s.sessionId === sessionId),
      listSessionsForIssue: async (worktreePath, issueId) =>
        sessionsForIssue(worktreePath, sessions, issueId),
      sendText: record('sendText'),
      queueText: record('queueText'),
      interruptText: record('interruptText'),
      ...(receiptOpts ? { receiptSend } : {}),
      // The queue as a session no daemon has picked up yet: a retract finds
      // the row still the server's, withdraws it and says so (POD-4776).
      retractQueuedMessage: async (_sessionId, sourceMessageId) => {
        await svc.onQueuedInputWithdrawn(sourceMessageId)
        return 'cancelled'
      },
    },
    // Production wires both legacy-mirror seams; the #463 regression class and
    // the read-consumption semantics both run through them.
    mirrorIssueMail: async (row) => await store.issues.addIssueMessage(row),
    mirrorMarkIssueMailRead: async (issueId, ids, reader) =>
      await store.issues.markIssueMessagesRead(
        reader ? ((await store.sessions.getSession(reader))?.ownerUserId ?? null) : null,
        issueId,
        ids,
        now(),
      ),
    ...(opts?.authorizeAtApply ? { authorizeAtApply: opts.authorizeAtApply } : {}),
    // POD-1193: when a test supplies machines (or an explicit port), the wake
    // path consults the same placementDecision the gate uses for spawnAgent.
    ...(opts?.placementAtWake
      ? { placementAtWake: opts.placementAtWake }
      : opts?.machines
        ? {
            placementAtWake: (_message, machineId) => placementDecision(machineId, opts.machines!),
          }
        : {}),
    writers: messageTestWriters(store),
    ...(opts?.omitSpawnOnWake
      ? {}
      : {
          spawnOnWake: makeSpawnOnWake({
            issues,
            // The spawn's launch record, with its run's session row stood in at once.
            launch: async (_writer, input) => {
              wakeSpawns.push(input as unknown as Record<string, unknown>)
              const sessionId = asSessionId(`woken${wakeSpawns.length}`)
              sessions.push(
                session({
                  sessionId,
                  status: 'starting',
                  ...(input.issueId ? { issueId: asIssueId(input.issueId) } : {}),
                  ...(input.spawnedBy ? { spawnedBy: input.spawnedBy } : {}),
                }),
              )
              return { sessionId }
            },
          }),
        }),
    now,
  })

  const fixtureOwner =
    opts?.sessionOwnerUserId ??
    (async (id: SessionId) =>
      sessions.some((s) => s.sessionId === id)
        ? (owners.get(id) ?? firstAdminMemberId())
        : undefined)
  const gate = new MessageGate(
    {
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      messages: svc,
      directWriter: messageTestWriter(),
      issues,
      sessionById: async (sessionId) => sessions.find((s) => s.sessionId === sessionId),
      sessionNow: async (sessionId) => fixtureNow(sessions.find((s) => s.sessionId === sessionId)),
      messageRecords: async (userId, ids, transcriptSessionId) =>
        await readMessageRecords(
          { messages: store.messages, sessions: store.sessions, queued: store.sync },
          userId,
          ids,
          transcriptSessionId,
        ),
      spawnSession:
        opts?.spawnSession ??
        (async (input) => {
          gateSpawns.push(input as unknown as Record<string, unknown>)
          const sessionId = asSessionId(`child${gateSpawns.length}`)
          sessions.push(
            session({
              sessionId,
              status: 'starting',
              ...(input.issueId ? { issueId: input.issueId } : {}),
              ...(input.spawnedBy ? { spawnedBy: input.spawnedBy } : {}),
            }),
          )
          return { sessionId }
        }),
      ...(opts?.resolveWorkflowStepLaunch
        ? { resolveWorkflowStepLaunch: opts.resolveWorkflowStepLaunch }
        : {}),
      // The session's owner, as the session's row answers it: a test's own
      // port, else the seeded fixture's owner (POD-6283).
      sessionOwnerUserId: fixtureOwner,
      // A PERMISSIVE resolver, deliberately (POD-7558). The workspace check is
      // the served gate's. The rest is weaker than production, because this
      // harness has no session or member rows for most of what it names: an
      // agent session acts for the human its capability names unless it was
      // put with an owner (the on-behalf-of fallback production removed), and
      // every person is a member. These mail tests therefore prove nothing
      // about delegation or membership; capability-workspace.test.ts does,
      // through the served resolver, mail send included.
      principalFor: async (capability) =>
        await resolvePrincipalAsync(SELF_HOSTED_WORKSPACE_ID, capability, {
          parentSessionOf: async (id) =>
            spawnedByParentSessionId(sessions.find((s) => s.sessionId === id)?.spawnedBy),
          onBehalfOfFor: async (id) =>
            (opts?.sessionOwnerUserId ? await opts.sessionOwnerUserId(id) : undefined) ??
            owners.get(id) ??
            capability.onBehalfOf,
          isMember: () => true,
        }),
      createIssue: async (writer, input) =>
        await issues.crud.create(writer, { ...input, startNow: false }),
      appendEvent: async (e) => {
        await store.events.appendEvent(e)
      },
      // Deterministic poll seam (POD-757: never sleep before an assertion). A
      // "sleep" advances the INJECTED clock by exactly the requested amount and
      // returns immediately, so a bounded wait converges through its real polling
      // loop with zero wall-clock time. `onPoll` lets a test flip state mid-wait.
      sleep: async (ms: number) => {
        nowMs += ms
        polls += 1
        await opts?.onPoll?.(polls)
        return await Promise.resolve()
      },
      awaitPollMs: opts?.awaitPollMs ?? 500,
      now,
      retireNotificationFact: async (factKey, target) =>
        await store.notificationFacts.retire(factKey, target, now()),
    },
    {
      ...(opts?.ceiling ? { ceiling: opts.ceiling } : {}),
      ...(opts?.machines ? { machines: opts.machines } : {}),
    },
  )

  return {
    store,
    issues,
    svc,
    gate,
    runDelivery: async (which = 'all') => {
      await runDeliveryJobs(store, svc, { which })
    },
    sessions,
    pushes,
    /** Every receipt the driver answered with, in order (POD-1761 W4). */
    receiptsSeen,
    /** Release the receipts held by `receipts.defer` — the verification window
     *  closing, with no wall-clock sleep. */
    settleReceipts: async () => {
      const pending = held.splice(0, held.length)
      for (const fire of pending) {
        fired.push(fire)
        await fire()
      }
      return pending.length
    },
    /** Deliver every receipt this harness has ALREADY delivered, again — the
     *  at-least-once replay the runtime frames promise, made available to a test
     *  that has to show a consumer is idempotent under it [POD-2298]. Only
     *  receipts that actually fired replay; one still held by `defer` has not
     *  happened yet and `settleReceipts` is what makes it happen. */
    replayReceipts: async () => {
      for (const fire of [...fired]) await fire()
      return fired.length
    },
    wakeSpawns,
    gateSpawns,
    transport,
    now,
    advance: (ms) => {
      nowMs += ms
    },
    setNow: (iso) => {
      nowMs = Date.parse(iso)
    },
    createIssue: async (input) => {
      const wire = await issues.crud.create(issues.reports.store.serverWriter, {
        repoPath: input.repoPath ?? '/repo',
        title: input.title,
        ...(input.parentId ? { parentId: input.parentId } : {}),
        startNow: false,
      })
      return { id: wire.id, seq: wire.seq }
    },
    setWorktree: async (issueId, worktreePath) => {
      await issues.crud.update(issues.reports.store.serverWriter, issueId, { worktreePath })
    },
    archive: async (issueId) => {
      await issues.crud.update(issues.reports.store.serverWriter, issueId, { archived: true })
    },
    put: (...fixtures) => {
      for (const f of fixtures) if (f.ownerUserId) owners.set(f.sessionId, f.ownerUserId)
      const created = fixtures.map(session)
      sessions.push(...created)
      return created
    },
    agentCap: (issueId, sessionId) => ({
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      role: 'worker',
      scope: { kind: 'subtree', rootId: issueId },
      ...(sessionId ? { actorSessionId: sessionId } : {}),
      onBehalfOf: firstAdminMemberId(),
    }),
    events: async (kinds) =>
      (await store.events.listEventsSince(0, kinds ? { kinds, limit: 5000 } : { limit: 5000 })).map(
        (e) => ({ kind: e.kind, subject: e.subject, payload: e.payload }),
      ),
  }
}
