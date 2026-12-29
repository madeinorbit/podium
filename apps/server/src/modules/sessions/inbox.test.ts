import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type Attribution,
  actorAgent,
  asAgentIdentityId,
  asMutationId,
  asSessionId,
  asUserId,
  type SessionId,
} from '@podium/model'
import { asDelegationRef } from '@podium/protocol'
import { sessionRunStatus } from '@podium/protocol/command-status'
import { loadConfig } from '@podium/runtime/config'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ClientConn } from '../../gateway/client-registry'
import { harnessInterrupt } from '../../harness-manifest'
import { spawnPromptMessageId } from '../../message-ids'
import { captureLogs } from '../../test-support/capture-logs'
import { testClientPrincipal } from '../../test-support/client-principal'
import { messageTestWriter } from '../../test-support/message-writer'
import {
  type InboxEnqueueRow,
  type InboxPrincipalReference,
  isInitialPromptRow,
  MESSAGE_ENDED_REASON,
  NOT_ACCEPTING_INPUT_RETRY_MS,
  NOT_ACCEPTING_INPUT_WAIT,
  type QueuedInboxMessage,
  type QueuedWake,
  SessionInbox,
} from './inbox'
import type { Session, SessionDurableState } from './session'

const SID = asSessionId('session-target')
const ALICE = asUserId('user:alice')
const AGENT = asSessionId('session-agent')

const agentPrincipal = (): InboxPrincipalReference => ({
  kind: 'agent',
  principalRef: AGENT,
  delegation: asDelegationRef(AGENT),
  attribution: {
    actor: actorAgent(asAgentIdentityId(AGENT)),
    onBehalfOf: ALICE,
  },
})

function harness(
  options: {
    authorizeAtDrain?: () => Promise<import('./inbox').InboxAuthorizationDecision>
    /** The ledger's answer to a hand-off (POD-4776); omitted = no ledger. */
    handingOn?: (input: { sourceMessageId: string; sessionId: SessionId }) => Promise<boolean>
    prepareSend?: () => Promise<void>
    owner?: typeof ALICE | null
    ownerOf?: () => Promise<typeof ALICE | null | undefined>
    status?: string
    agentKind?: 'codex' | 'opencode' | 'grok' | 'claude-code' | 'shell'
    /** The harness's observed phase — what the interrupt's idle guard reads, and
     *  what a queued send meets: `working` is WHY the send was queued (POD-1242). */
    archived?: boolean
    resumable?: boolean
    neverBound?: boolean
    condition?: 'logged-out'
    phase?: string
    interruptQuitsWhenIdle?: boolean
    userTurns?: number
    /** Whether the session already carries transcript history — what the
     *  starting-hold keys off: a starting session WITH history is rebinding
     *  after a restart and holds rows until live (POD-4360). */
    transcriptAvailable?: boolean
    /** Exact live runtime binding facts reported by the daemon bind. */
    hasBoundDriver?: boolean
    driverId?: string
    /** No deliveries port: an agent's rows are never asked for (the bare-fixture shape). */
    noDeliveries?: boolean
    /** What the fake driver-answer port answers. Omitted means ABSENT, and an
     *  answer without an authoritative interaction id fails closed (POD-4279). */
    contractAnswer?: { ok: true } | { ok: false; reason?: string }
    /** The ledger's answer to "how does the program hold this message"
     *  (POD-4886); omitted = the port is absent. */
    held?: (input: { sourceMessageId: string }) => Promise<'memory' | 'durable' | undefined>
  } = {},
) {
  const rows: Array<QueuedInboxMessage & { sessionId: SessionId; queuedAt: number }> = []
  const contractCalls: unknown[] = []
  // The deliveries port (POD-8062): which sessions asked for their next `session.deliver`, and a
  // withdraw that deletes a row no machine holds and leaves a held one to a `session.retract`.
  const ensured: SessionId[] = []
  const withdraw = vi.fn(
    async (_session: Session, row: QueuedInboxMessage): Promise<'cancelled' | 'waiting'> => {
      if (row.deliveryOwner === 'daemon') return 'waiting'
      const index = rows.findIndex((candidate) => candidate.id === row.id)
      if (index >= 0) rows.splice(index, 1)
      return 'cancelled'
    },
  )
  const persist = vi.fn(async () => {})
  // The draft seam [POD-3330]. A real `persistDraft` commits the draft and then
  // installs it on the session, so a fixture reproduces the pair: the write is
  // observable, and what it wrote is on the session afterwards.
  const persistDraft = vi.fn(
    async (_writer: unknown, target: Session, draft: SessionDurableState) => {
      Object.assign(target, draft)
    },
  )
  const broadcast = vi.fn()
  const resurrections: Array<{ sessionId: SessionId; principal: InboxPrincipalReference }> = []
  const rejected: unknown[] = []
  const answered: unknown[] = []
  const promptFailed = vi.fn()
  const attentionStateChanged = vi.fn()
  let draft: string | undefined
  const setSessionDraft = vi.fn(async ({ text }: { sessionId: SessionId; text: string }) => {
    draft = text || undefined
  })
  let authorized = true
  const applied = vi.fn(async () => {})
  const injected = vi.fn(async () => {})
  const resurrect = vi.fn(
    async (sessionId: SessionId, principal: InboxPrincipalReference): Promise<QueuedWake> => {
      resurrections.push({ sessionId, principal })
      return 'requested'
    },
  )
  const onWakeUnavailable = vi.fn(async (_sessionId: SessionId, _reason: string) => {})
  const interrupted = vi.fn(async () => {})
  const typing = vi.fn(async (_input: { sourceMessageId: string; sessionId: SessionId }) => {})
  const interruptedPending = vi.fn(async () => {})
  const unconfirmed = vi.fn(
    async (_input: { sourceMessageId: string; sessionId: SessionId; reason: string }) => {},
  )
  const provenLate = vi.fn(async (_input: { messageId: string; sessionId: SessionId }) => {})
  const disprovenLate = vi.fn(
    async (_input: {
      messageId: string
      sessionId: SessionId
      reason: string
      cause: string
    }) => {},
  )
  const accepted = vi.fn(
    async (_input: {
      sourceMessageId: string
      sessionId: SessionId
      held: 'memory' | 'durable'
    }) => {},
  )
  const named = vi.fn(
    async (_input: {
      messageId: string
      sessionId: SessionId
      transcriptItem: { id: string }
    }) => {},
  )
  const idMatched = vi.fn(
    async (_input: {
      messageId: string
      sessionId: SessionId
      transcriptItem: { id: string }
      harnessRef: { kind: string; id: string }[]
    }) => {},
  )
  const harnessIds = vi.fn(
    async (_input: {
      messageId: string
      sessionId: SessionId
      harnessRef: readonly { kind: string; id: string }[]
    }) => {},
  )
  const handleInput = vi.fn()
  // The real terminal takes PTY input as BYTES and keeps `handleInput` as the
  // base64 spelling of the same call (terminal.ts). This fixture records the
  // base64 one, so the bytes entry point has to fold back onto it — otherwise
  // every test whose path reaches it dies on the TypeError this fixture's
  // comment below predicts, rather than on anything it meant to assert.
  const handleInputBytes = vi.fn(
    (clientId: string, bytes: Uint8Array, attribution?: unknown): void => {
      handleInput(clientId, Buffer.from(bytes).toString('base64'), attribution)
    },
  )
  const transcript: Array<{ id: string; role: 'user' | 'assistant'; text: string }> = Array.from(
    { length: options.userTurns ?? 0 },
    (_, index) => ({ id: `u${index}`, role: 'user' as const, text: `turn ${index}` }),
  )
  const session = {
    sessionId: SID,
    machineId: 'machine-1',
    archived: options.archived ?? false,
    condition: options.condition,
    status: options.status ?? 'live',
    agentKind: options.agentKind ?? 'codex',
    neverBound: options.neverBound,
    resume: options.resumable === false ? undefined : { kind: 'codex', value: 'resume-1' },
    hasBoundDriver: options.hasBoundDriver ?? false,
    driverId: options.driverId,
    transcriptAvailable: options.transcriptAvailable ?? false,
    agentState: {
      phase: options.phase ?? 'idle',
      since: '2026-08-15T00:00:00.000Z',
    },
    model: 'gpt-5-codex',
    terminal: {
      controllerId: 'client-1',
      transcriptItems: () => transcript,
      // POD-1081 added a live last-input attribution call on the real terminal
      // (terminal.ts). This fixture is `as unknown as Session`, so the compiler
      // cannot see the gap — the drift surfaces only as a runtime TypeError on
      // whichever line happens to be exercised. See POD-1459.
      noteInputAttribution: vi.fn(),
      handleInput,
      handleInputBytes,
      requestControl: vi.fn(),
      handleResize: vi.fn(),
      reconcileGeometry: vi.fn(),
    },
  } as unknown as Session
  const getSession = vi.fn((id: SessionId) => (id === SID ? session : undefined))
  const failureReported = new Set<string>()
  const waitedForInput: string[] = []
  const listQueue = vi.fn(async (id: SessionId) =>
    rows.filter((row) => row.sessionId === id).sort((a, b) => a.queuedAt - b.queuedAt),
  )
  const enqueue = async (row: InboxEnqueueRow) => {
    if (rows.some((existing) => existing.id === row.id)) return false
    rows.push({ ...row, attempts: 0 })
    return true
  }
  const inbox = new SessionInbox({
    getSession,
    queue: {
      enqueue,
      list: listQueue,
      count: async (id: SessionId) => rows.filter((row) => row.sessionId === id).length,
      delete: async (id) => {
        const index = rows.findIndex((row) => row.id === id)
        if (index >= 0) rows.splice(index, 1)
      },
      // The saved marks (POD-7911): in memory here, one winner per row as in the store.
      claim: async (id: string) => {
        const index = rows.findIndex((row) => row.id === id)
        return index < 0 ? undefined : rows.splice(index, 1)[0]
      },
      markFailureReported: async (id: string) => {
        const row = rows.find((candidate) => candidate.id === id)
        if (!row || failureReported.has(id)) return false
        failureReported.add(id)
        row.failureReportedAt = Date.now()
        return true
      },
      waitForInput: async (id: string) => {
        const row = rows.find((candidate) => candidate.id === id)
        if (!row) return
        row.deliveryOwner = null
        row.deliveryWaitingReason = NOT_ACCEPTING_INPUT_WAIT
        waitedForInput.push(id)
      },
    },
    authorization: {
      authorizeAtDrain:
        options.authorizeAtDrain ??
        (async () =>
          authorized ? ({ ok: true } as const) : ({ ok: false, reason: 'revoked' } as const)),
      ...(options.handingOn ? { handingOn: options.handingOn } : {}),
      applied,
      injected,
      interrupted,
      typing,
      interruptedPending,
      unconfirmed,
      provenLate,
      disprovenLate,
      accepted,
      ...(options.held ? { held: options.held } : {}),
      named,
      idMatched,
      harnessIds,
      rejected: async (input) => {
        rejected.push(input)
      },
    },
    attention: {
      stateChanged: attentionStateChanged,
      promptFailed,
    },
    now: () => Date.now(),
    transact: async <T>(fn: () => Promise<T>): Promise<T> => await fn(),
    afterCommit: (step: () => void | Promise<void>) => {
      void step()
    },
    persist,
    draft: (session) => ({ ...session }) as never,
    persistDraft,
    broadcast,
    // Which key aborts which CLI is the fact under test, and a stubbed table
    // would let the manifests drift from it.
    harnessInterrupt: (kind) => {
      const interrupt = harnessInterrupt(kind)
      return {
        ...interrupt,
        quitsWhenIdle: options.interruptQuitsWhenIdle ?? interrupt.quitsWhenIdle,
      }
    },
    prepareSend: options.prepareSend ?? vi.fn(async () => {}),
    ownerOf: options.ownerOf ?? (async () => (options.owner === undefined ? ALICE : options.owner)),
    clearDraftIfText: async ({ text, sessionId }) => {
      if (draft === text) await setSessionDraft({ sessionId, text: '' })
    },
    restoreDraftIfEmpty: async (input) => {
      if (!draft) await setSessionDraft(input)
    },
    enqueueWithWake: async (row, principal) => ({
      inserted: await enqueue(row),
      wake: await resurrect(row.sessionId, principal),
    }),
    onWakeUnavailable,
    ...(options.contractAnswer
      ? {
          contractAnswer: (input: {
            sessionId: SessionId
            interactionId?: string
            choices?: unknown
            skip?: boolean
            principal: InboxPrincipalReference
          }) => {
            contractCalls.push(input)
            answered.push({
              ownerUserId: ALICE,
              sessionId: input.sessionId,
              attribution: input.principal.attribution,
            })
            return Promise.resolve(options.contractAnswer as never)
          },
        }
      : {}),
    ...(options.noDeliveries
      ? {}
      : {
          deliveries: {
            ensure: async (sessionId: SessionId) => {
              ensured.push(sessionId)
            },
            withdraw,
          },
        }),
  })
  return {
    inbox,
    getSession,
    listQueue,
    session,
    rows,
    waitedForInput,
    contractCalls,
    ensured,
    withdraw,
    persist,
    persistDraft,
    broadcast,
    resurrections,
    onWakeUnavailable,
    rejected,
    answered,
    promptFailed,
    attentionStateChanged,
    setSessionDraft,
    getDraft: () => draft,
    applied,
    injected,
    interrupted,
    typing,
    interruptedPending,
    unconfirmed,
    provenLate,
    disprovenLate,
    accepted,
    named,
    idMatched,
    harnessIds,
    handleInput,
    handleInputBytes,
    transcript,
    resurrect,
    revoke: () => {
      authorized = false
    },
    /** The CLI accepted a prompt: it becomes the transcript's last user turn. */
    landTurn: (text: string) => {
      transcript.push({ id: `u${transcript.length}`, role: 'user', text })
    },
    setStatus: (status: string) => {
      ;(session as unknown as { status: string }).status = status
    },
    /** The harness starting or finishing a turn. */
    setPhase: (phase: string) => {
      ;(session as unknown as { agentState: Record<string, unknown> }).agentState.phase = phase
    },
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('SessionInbox persistence completion', () => {
  function barrier() {
    let release!: () => void
    const promise = new Promise<void>((resolve) => {
      release = resolve
    })
    return { promise, release }
  }

  it('waits for the queued row session commit before returning or broadcasting', async () => {
    vi.useFakeTimers()
    const h = harness()
    const pending = barrier()
    h.persist.mockImplementationOnce(async () => {
      await pending.promise
    })
    let finished = false
    const operation = h.inbox
      .queueText({
        writer: messageTestWriter(),
        sessionId: SID,
        text: 'queued',
        principal: agentPrincipal(),
      })
      .then(() => {
        finished = true
      })
    await vi.advanceTimersByTimeAsync(0)
    expect(h.persist).toHaveBeenCalledOnce()
    expect(h.persist).toHaveBeenCalledWith(expect.anything(), h.session)
    expect(h.rows).toHaveLength(1)
    expect(h.broadcast).not.toHaveBeenCalled()
    expect(finished).toBe(false)
    pending.release()
    await operation
    expect(h.broadcast).toHaveBeenCalledOnce()
  })

  it('returns a queued row session commit rejection to the caller', async () => {
    const h = harness()
    const error = new Error('session commit failed')
    h.persist.mockRejectedValueOnce(error)
    await expect(
      h.inbox.queueText({
        writer: messageTestWriter(),
        sessionId: SID,
        text: 'queued',
        principal: agentPrincipal(),
      }),
    ).rejects.toBe(error)
    expect(h.broadcast).not.toHaveBeenCalled()
  })
})

describe('SessionInbox: a stored errored phase holds nothing (POD-4775)', () => {
  // The server's `errored` phase is its copy of the agent's state. It used to
  // refuse new sends and stop forwarding queued rows; whether the agent can
  // take input now is the daemon's to answer when it types.
  const erred = (h: ReturnType<typeof harness>) =>
    Object.assign(h.session, {
      agentState: {
        phase: 'errored',
        since: '2026-08-22T10:00:00.000Z',
        error: { class: 'usage_limit', retryable: false, detail: 'API quota exhausted' },
      },
    })

  it('an agent send reaches the daemon at once while the session reads errored', async () => {
    vi.useFakeTimers()
    const h = harness()
    erred(h)
    expect(
      await h.inbox.sendText({
        writer: messageTestWriter(),
        sessionId: SID,
        text: 'third message',
        principal: agentPrincipal(),
      }),
    ).toEqual({ ok: true, queued: true })
    await vi.advanceTimersByTimeAsync(0)
    // The row is queued and its next delivery asked for: the machine judges the agent's state.
    expect(h.rows.map((row) => row.text)).toEqual(['third message'])
    expect(h.ensured).toContain(SID)
  })

  it('a shell row is queued for its delivery while the session reads errored', async () => {
    vi.useFakeTimers()
    const h = harness({ agentKind: 'shell' })
    erred(h)
    await h.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text: 'still typed',
      principal: agentPrincipal(),
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(h.rows.map((row) => row.text)).toEqual(['still typed'])
    expect(h.ensured).toContain(SID)
    expect(h.promptFailed).not.toHaveBeenCalled()
  })
})

describe('SessionInbox archived boundary', () => {
  it('refuses direct and resumable sends before enqueue or resurrection', async () => {
    const h = harness({ status: 'hibernated', archived: true })

    expect(
      await h.inbox.sendText({
        writer: messageTestWriter(),
        sessionId: SID,
        text: 'do not revive',
      }),
    ).toEqual({
      ok: false,
      reason: sessionRunStatus.reasons['session-archived'],
    })
    expect(
      await h.inbox.queueText({
        writer: messageTestWriter(),
        sessionId: SID,
        text: 'do not queue',
      }),
    ).toEqual({
      ok: false,
      reason: sessionRunStatus.reasons['session-archived'],
    })
    expect(
      await h.inbox.resumeAndSend({
        writer: messageTestWriter(),
        sessionId: SID,
        text: 'do not resume',
      }),
    ).toEqual({
      ok: false,
      reason: sessionRunStatus.reasons['session-archived'],
    })
    expect(h.rows).toEqual([])
  })
})

describe('SessionInbox authorization and identity', () => {
  // POD-4687: the deleted transcript witness settled any row whose text (or
  // its first 80 characters) matched a recent user turn, so a deliberate
  // repeat — "yes", "continue", re-asking the same question — vanished as
  // `delivered` without ever reaching the daemon. The server never settles a
  // row on what the transcript seems to say; duplicate custody is the daemon's
  // to absorb by row id. Both rows below stay queued for delivery.
  it('queues the same text twice within five minutes instead of settling the repeat', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2026-09-24T10:15:00.000Z'))
    const h = harness()
    const text =
      'What is 3 times 3? Reply with only the number followed by the word BEE in capitals.'
    await h.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text,
      mutationId: asMutationId('repeat-first'),
      principal: agentPrincipal(),
    })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(h.rows.map((row) => row.id)).toEqual(['repeat-first'])
    // The agent answered: the first prompt is a user turn in the transcript.
    h.transcript.push({
      id: 'u-first',
      role: 'user',
      text,
      ts: '2026-09-24T10:15:05.000Z',
    } as never)
    await h.inbox.deliveryOutcome(SID, { rowId: 'repeat-first', outcome: 'delivered' })
    expect(h.rows).toEqual([])

    // Within five minutes the operator sends the exact same text again.
    vi.setSystemTime(Date.parse('2026-09-24T10:16:00.000Z'))
    await h.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text,
      mutationId: asMutationId('repeat-second'),
      principal: agentPrincipal(),
    })
    await vi.advanceTimersByTimeAsync(1_000)

    // The repeat is its own row, asked for as every row is: nothing settled it as delivered.
    expect(h.rows.map((row) => row.id)).toEqual(['repeat-second'])
    expect(h.ensured.length).toBeGreaterThanOrEqual(2)
    expect(h.rejected).toEqual([])
    expect(h.promptFailed).not.toHaveBeenCalled()
  })

  // POD-4687: the witness matched on a PREFIX (the first 80 normalized
  // characters), so a long templated prompt sharing its head with an earlier
  // turn was dropped even when the rest differed. Sharing a prefix is not
  // identity: different row ids must both stay queued for delivery.
  it('queues a message sharing its first 80 characters with a recent turn', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2026-09-24T10:20:00.000Z'))
    const h = harness()
    const head =
      'Write the numbers from 1 to 200 in order, separated by commas, with no other text. '
    const first = `${head}(run 40-41)`
    const second = `${head}(run 65-43)`
    expect(head.length).toBeGreaterThan(80)
    await h.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text: first,
      mutationId: asMutationId('prefix-first'),
      principal: agentPrincipal(),
    })
    await vi.advanceTimersByTimeAsync(1_000)
    h.transcript.push({
      id: 'u-prefix',
      role: 'user',
      text: first,
      ts: '2026-09-24T10:20:05.000Z',
    } as never)
    await h.inbox.deliveryOutcome(SID, { rowId: 'prefix-first', outcome: 'delivered' })

    vi.setSystemTime(Date.parse('2026-09-24T10:24:00.000Z'))
    await h.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text: second,
      mutationId: asMutationId('prefix-second'),
      principal: agentPrincipal(),
    })
    await vi.advanceTimersByTimeAsync(1_000)

    expect(h.rows.map((row) => row.id)).toEqual(['prefix-second'])
    expect(h.promptFailed).not.toHaveBeenCalled()
  })

  // POD-8062: an agent's row is authorized at its delivery's hand-over (`deliver-command.ts`
  // `prepare` calls `admitForDelivery`), the boundary immediately before the machine.
  it('authorizes an agent row at its hand-over, never at admission', async () => {
    let resolve!: (decision: import('./inbox').InboxAuthorizationDecision) => void
    const pending = new Promise<import('./inbox').InboxAuthorizationDecision>((done) => {
      resolve = done
    })
    const authorizeAtDrain = vi.fn(() => pending)
    const h = harness({ authorizeAtDrain })
    await h.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text: 'authorized later',
      principal: agentPrincipal(),
    })
    expect(h.rows).toHaveLength(1)
    expect(authorizeAtDrain).not.toHaveBeenCalled()
    const row = h.rows[0]!
    const admitted = h.inbox.admitForDelivery(SID, row)
    expect(authorizeAtDrain).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: SID, principal: row.principal, queuedAt: row.queuedAt }),
    )
    resolve({ ok: true })
    expect(await admitted).toEqual({ ok: true })
    expect(h.rows).toHaveLength(1)
    expect(h.rejected).toEqual([])
  })

  it('a sender refused at the hand-over is told, and the row is deleted', async () => {
    const h = harness({ authorizeAtDrain: async () => ({ ok: false, reason: 'revoked' }) })
    await h.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text: 'refused at the hand-over',
      mutationId: asMutationId('refused-row'),
      principal: agentPrincipal(),
    })
    expect(await h.inbox.admitForDelivery(SID, h.rows[0]!)).toEqual({
      ok: false,
      reason: 'revoked',
    })
    expect(h.rows).toEqual([])
    expect(h.rejected).toEqual([
      expect.objectContaining({ queueId: 'refused-row', reason: 'revoked' }),
    ])
  })

  // POD-4776: a retract that finds no row cancels the held message; a push that
  // read it as held a moment earlier must then write nothing the daemon types.
  it.each([
    ['an agent queue row', 'codex', 'queueText'],
    ['a shell row', 'shell', 'sendText'],
  ] as const)('a message that ended before the hand-off gets no input: %s', async (_label, agentKind, verb) => {
    const handingOn = vi.fn(async () => false)
    const h = harness({ agentKind, handingOn })

    const r = await h.inbox[verb]({
      writer: messageTestWriter(),
      sessionId: SID,
      text: 'retracted meanwhile',
      sourceMessageId: 'msg_retracted',
      principal: agentPrincipal(),
    })

    expect(handingOn).toHaveBeenCalledWith({
      sourceMessageId: 'msg_retracted',
      sessionId: SID,
      writer: expect.anything(),
    })
    expect(r).toEqual({ ok: false, reason: MESSAGE_ENDED_REASON })
    expect(h.rows).toEqual([])
    expect(h.contractCalls).toEqual([])
  })

  // POD-6602: the inbox has no writer of its own. Its admission, the queued
  // row's session write and the message's hand-off are the send's own write.
  it("writes with the send's writer: admission, the row's session write and the hand-off", async () => {
    const writer = messageTestWriter()
    const prepareSend = vi.fn(async () => {})
    const handingOn = vi.fn(async () => true)
    const h = harness({ agentKind: 'codex', prepareSend, handingOn })

    const r = await h.inbox.queueText({
      writer,
      sessionId: SID,
      text: 'with its writer',
      sourceMessageId: 'msg_written',
      principal: agentPrincipal(),
    })

    expect(r).toMatchObject({ ok: true, queued: true })
    expect(prepareSend).toHaveBeenCalledWith(writer, SID, expect.anything(), 'text', 'controller')
    expect(handingOn).toHaveBeenCalledWith({
      sourceMessageId: 'msg_written',
      sessionId: SID,
      writer,
    })
    expect(h.persist).toHaveBeenCalledWith(writer, h.session)
  })

  it('the hand-off is recorded before the queue row exists', async () => {
    let rowsAtHandOff: number | undefined
    const h = harness({
      handingOn: async () => {
        rowsAtHandOff = h.rows.length
        return true
      },
    })

    await h.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text: 'on its way',
      sourceMessageId: 'msg_handed',
      principal: agentPrincipal(),
    })

    expect(rowsAtHandOff).toBe(0)
    expect(h.rows.map((row) => row.id)).toEqual(['msg_handed'])
  })

  it('queues a first Grok send while the TUI is still starting', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const h = harness({ agentKind: 'grok', status: 'starting' })
    expect(
      await h.inbox.sendText({ writer: messageTestWriter(), sessionId: SID, text: 'too early' }),
    ).toEqual({
      ok: true,
      queued: true,
    })
    expect(h.rows).toHaveLength(1)
  })

  /**
   * THE COMPOSER-READINESS CLASS, PINNED AT BOTH EDGES (POD-2823).
   *
   * The line these replace read `agentKind === 'claude-code' &&
   * needsSubmitVerification(agentKind)`, and the literal was load-bearing:
   * grok declares `submitVerification: true` too, so the obvious relocation —
   * drop the name, keep the capability — would have put every post-first-turn
   * grok send behind a readiness proof it does not need.
   *
   * One test naming the harness that IS in the class is half a guard. What
   * catches a widening is the harness that shares the OTHER capability and is
   * still out, which is what the second row is for.
   */
  it('queues a first Claude send after a bind, because agent sends always queue to the contract', async () => {
    vi.useFakeTimers()
    const h = harness({ agentKind: 'claude-code' })
    // `live` says nothing about whether the composer is mounted, so the first
    // send goes through the durable queue and settles on the daemon's delivery
    // event — never on what the server thinks the transcript says (POD-4687).
    expect(
      await h.inbox.sendText({ writer: messageTestWriter(), sessionId: SID, text: 'first' }),
    ).toEqual({ ok: true, queued: true })
    expect(h.rows).toHaveLength(1)
  })

  /**
   * THE READINESS QUEUE MUST NOT SWALLOW A REFUSAL (POD-2828), AND #473 IS WHY
   * THAT IS A SAFETY PROPERTY RATHER THAN A SHAPE ONE.
   *
   * A submitting CR typed at a live AskUserQuestion menu ANSWERS THE
   * HIGHLIGHTED DEFAULT — it picks an option on the human's behalf. `typeText`
   * refuses that outright and the design is that the human resends once the
   * menu resolves. Once the readiness rework diverted the send to the queue
   * BEFORE that guard, the same send came back `{ok: true, queued: true}`:
   * accepted, held, and then typed when the menu cleared — a message the caller
   * was told was fine, delivered into a conversation that had moved on.
   *
   * "Not yet" and "no" are not the same answer, and the queue is only ever the
   * first one.
   */
  it('refuses a Claude send to a session that has exited rather than queueing it', async () => {
    vi.useFakeTimers()
    const h = harness({ agentKind: 'claude-code', status: 'exited' })

    expect(
      await h.inbox.sendText({ writer: messageTestWriter(), sessionId: SID, text: 'hello?' }),
    ).toEqual({ ok: false })
    expect(h.rows).toHaveLength(0)
  })

  it('re-requests a delegated wake for a durable row admitted before exit', async () => {
    vi.useFakeTimers()
    try {
      const h = harness({
        agentKind: 'grok',
        hasBoundDriver: true,
        driverId: 'grok-acp',
      })
      const principal = agentPrincipal()
      expect(
        await h.inbox.queueText({
          writer: messageTestWriter(),
          sessionId: SID,
          text: 'survive the dead-child race',
          principal,
        }),
      ).toEqual({ ok: true, queued: true })
      expect(h.resurrections).toEqual([])

      h.setStatus('exited')
      expect(await h.inbox.recoverQueuedAfterExit(SID)).toBe(true)

      expect(h.resurrections).toEqual([{ sessionId: SID, principal }])
      expect(h.rows).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not request exit recovery without every durable recovery guard', async () => {
    vi.useFakeTimers()

    const exactGrok = () =>
      harness({
        agentKind: 'grok',
        hasBoundDriver: true,
        driverId: 'grok-acp',
      })

    const noRow = exactGrok()
    noRow.setStatus('exited')
    expect(await noRow.inbox.recoverQueuedAfterExit(SID)).toBe(false)

    const archived = exactGrok()
    await archived.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text: 'retired target',
    })
    archived.setStatus('exited')
    ;(archived.session as unknown as { archived: boolean }).archived = true
    expect(await archived.inbox.recoverQueuedAfterExit(SID)).toBe(false)

    const unboundAgent = exactGrok()
    await unboundAgent.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text: 'no conversation to resume',
    })
    unboundAgent.setStatus('exited')
    ;(unboundAgent.session as unknown as { resume?: unknown }).resume = undefined
    expect(await unboundAgent.inbox.recoverQueuedAfterExit(SID)).toBe(false)

    expect(noRow.resurrections).toEqual([])
    expect(archived.resurrections).toEqual([])
    expect(unboundAgent.resurrections).toEqual([])
  })

  it.each([
    [
      'terminal Grok',
      { agentKind: 'grok' as const, hasBoundDriver: false, driverId: 'generic-pty' },
    ],
    [
      'fallback Grok',
      { agentKind: 'grok' as const, hasBoundDriver: true, driverId: 'generic-pty' },
    ],
    ['Codex', { agentKind: 'codex' as const, hasBoundDriver: true, driverId: 'codex-app-server' }],
    [
      'OpenCode',
      { agentKind: 'opencode' as const, hasBoundDriver: true, driverId: 'opencode-server' },
    ],
    ['shell', { agentKind: 'shell' as const, hasBoundDriver: false, driverId: 'generic-pty' }],
  ])('does not auto-spawn %s after exit', async (_label, identity) => {
    vi.useFakeTimers()
    // The row's delivery is only asked for, so the row is still queued at exit.
    const h = harness(identity)
    void h.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text: 'keep explicit recovery semantics',
    })
    await vi.advanceTimersByTimeAsync(0)
    h.setStatus('exited')

    expect(await h.inbox.recoverQueuedAfterExit(SID)).toBe(false)
    expect(h.resurrections).toEqual([])
    expect(h.rows).toHaveLength(1)
  })

  /**
   * THE EDGE THAT KEEPS THE REFUSAL FROM BECOMING A BAN. A menu is a reason to
   * refuse a send; it is not a reason to stop queueing generally. Once the
   * phase leaves needs_user the same send queues as it did before.
   */
  it('queues a Claude send again once the menu has resolved', async () => {
    vi.useFakeTimers()
    const h = harness({ agentKind: 'claude-code', phase: 'idle' })

    expect(
      await h.inbox.sendText({ writer: messageTestWriter(), sessionId: SID, text: 'now ok' }),
    ).toEqual({
      ok: true,
      queued: true,
    })
    expect(h.rows).toHaveLength(1)
  })

  /**
   * A SHORT SEND IS STILL A SEND (POD-2828).
   *
   * The 12-character floor on a confirmation needle exists because a short
   * needle used with `includes` matches too much of a transcript to be evidence
   * of anything. A row that must be witnessed is compared EXACTLY against the
   * whole tail user turn instead, which is unambiguous at any length — so the
   * floor was refusing short sends for a weakness the exact comparison does not
   * have. "quick one" is nine characters, and it was dead-lettered as "too
   * short to witness in the transcript" rather than delivered.
   */
  it('carries the browser principal through controller gating into PTY attribution', async () => {
    const h = harness({ agentKind: 'shell' })
    const principal = testClientPrincipal('browser-1')
    const client = { id: 'client-1' } as ClientConn

    // Real base64: this path decodes to bytes now, and 'x' on its own is not a
    // decodable payload — it would arrive as zero bytes and be dropped.
    await h.inbox.handleControllerInput(principal, client, SID, Buffer.from('x').toString('base64'))

    expect(h.handleInput).toHaveBeenCalledWith('client-1', Buffer.from('x').toString('base64'), {
      actor: { kind: 'user', id: principal.user },
      onBehalfOf: principal.user,
    })
  })

  // WHICH HOOK REPORTS A RETRACTION IS DECIDED BY WHETHER THE ROW NAMES A
  // MESSAGE, not by whether the row was ever typed (POD-3349).
  //
  // A chat send reaches this queue through the mail ledger, so its row carries
  // the ledger id (`sourceMessageId`) whether or not delivery has been
  // attempted. `interrupted` retracts THAT message; `interruptedPending` is the
  // fallback for the native interrupt that has no row to name — see the test
  // below it. Asserting the pending hook here asked a named retraction to
  // report itself anonymously, and the ledger would then have had to guess
  // which held send the operator meant.
  it('cancels the delayed chat submit before forwarding native Codex Escape', async () => {
    vi.useFakeTimers()
    const h = harness({ agentKind: 'codex', phase: 'working' })
    const principal = testClientPrincipal('browser-1')
    const client = { id: 'client-1' } as ClientConn

    expect(
      await h.inbox.sendText({
        writer: messageTestWriter(),
        sessionId: SID,
        text: 'do not submit after Escape',
        sourceMessageId: 'message-chat-send',
      }),
    ).toEqual({
      ok: true,
      queued: true,
    })
    await h.inbox.handleControllerInput(
      principal,
      client,
      SID,
      Buffer.from('\x1b').toString('base64'),
    )
    await vi.advanceTimersByTimeAsync(5_000)

    expect(h.handleInput).toHaveBeenCalledWith(
      'client-1',
      Buffer.from('\x1b').toString('base64'),
      expect.any(Object),
    )
    expect(h.rows).toEqual([])
    expect(h.interrupted).toHaveBeenCalledWith({
      sourceMessageId: 'message-chat-send',
      sessionId: SID,
    })
    expect(h.interruptedPending).not.toHaveBeenCalled()
  })

  // The other half of that split: a chat send the ledger is still holding has
  // no row here to name, so the native Escape can only say WHICH SESSION was
  // interrupted and let the ledger retract its newest held operator send.
  it('reports a native Codex Escape with no queued row as a pending retraction', async () => {
    vi.useFakeTimers()
    const h = harness({ agentKind: 'codex', phase: 'working' })
    const principal = testClientPrincipal('browser-1')
    const client = { id: 'client-1' } as ClientConn

    await h.inbox.handleControllerInput(
      principal,
      client,
      SID,
      Buffer.from('\x1b').toString('base64'),
    )
    await vi.advanceTimersByTimeAsync(5_000)

    expect(h.interruptedPending).toHaveBeenCalledWith({ sessionId: SID })
    expect(h.interrupted).not.toHaveBeenCalled()
  })

  it('recognizes the guarded stop key during a working turn with an open offer', async () => {
    const h = harness({ agentKind: 'codex', phase: 'working', interruptQuitsWhenIdle: true })
    Object.assign(h.session, {
      offer: { message: 'Review', actions: [], createdAt: '2026-10-10T10:00:00Z' },
    })
    const key = Buffer.from(harnessInterrupt('codex').bytes).toString('base64')
    const press = () =>
      h.inbox.handleControllerInput(
        testClientPrincipal('browser-1'),
        { id: 'client-1' } as ClientConn,
        SID,
        key,
      )
    await press()
    expect(h.interruptedPending).toHaveBeenCalledWith({ sessionId: SID })
    h.setPhase('idle')
    await press()
    expect(h.interruptedPending).toHaveBeenCalledTimes(1)
  })

  it('logs a failed native pending retraction while forwarding Escape immediately', async () => {
    vi.useFakeTimers()
    const h = harness({ agentKind: 'codex', phase: 'working' })
    const logs = captureLogs()
    h.interruptedPending.mockRejectedValueOnce(new Error('native retraction write failed'))
    try {
      h.inbox.handleControllerInput(
        testClientPrincipal('browser-1'),
        { id: 'client-1' } as ClientConn,
        SID,
        Buffer.from('\x1b').toString('base64'),
      )
      expect(h.handleInput).toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(0)
      expect(logs.text()).toContain('native retraction write failed')
    } finally {
      logs.restore()
    }
  })

  it('does not cancel a chat send for Escape from a non-controlling terminal client', async () => {
    vi.useFakeTimers()
    const h = harness({ agentKind: 'codex', phase: 'working' })
    const principal = testClientPrincipal('browser-2')
    const client = { id: 'client-2' } as ClientConn

    await h.inbox.sendText({
      writer: messageTestWriter(),
      sessionId: SID,
      text: 'keep this queued',
    })
    await h.inbox.handleControllerInput(
      principal,
      client,
      SID,
      Buffer.from('\x1b').toString('base64'),
    )
    await vi.advanceTimersByTimeAsync(5_000)

    expect(h.rows).toHaveLength(1)
    expect(h.interruptedPending).not.toHaveBeenCalled()
  })

  it('fails closed when a needs-human answer has no owner', async () => {
    const h = harness({ owner: null })

    expect(
      await h.inbox.answerAskUserQuestion({
        writer: messageTestWriter(),
        sessionId: SID,
        choices: [{ optionIndices: [2] }],
        principal: agentPrincipal(),
      }),
    ).toEqual({ ok: false })
    expect(h.answered).toEqual([])
  })

  it('attributes an answer as actor plus on-behalf-of and routes it to the owner', async () => {
    const h = harness({ contractAnswer: { ok: true } })
    const principal = agentPrincipal()

    expect(
      await h.inbox.answerAskUserQuestion({
        writer: messageTestWriter(),
        sessionId: SID,
        interactionId: 'ixn_test',
        choices: [{ optionIndices: [2] }],
        principal,
      }),
    ).toEqual({ ok: true })

    // No PTY bytes: the driver owns the menu script behind its interaction id.
    expect(h.contractCalls).toEqual([
      expect.objectContaining({
        sessionId: SID,
        interactionId: 'ixn_test',
      }),
    ])
    expect(h.answered).toEqual([
      {
        ownerUserId: ALICE,
        sessionId: SID,
        attribution: principal.attribution,
      },
    ])
  })

  it('fails a transcript-derived answer without an interaction id instead of typing it', async () => {
    const h = harness({ contractAnswer: { ok: true } })
    const principal = agentPrincipal()

    expect(
      await h.inbox.answerAskUserQuestion({
        writer: messageTestWriter(),
        sessionId: SID,
        choices: [{ optionIndices: [2] }],
        principal,
      }),
    ).toEqual({ ok: false, reason: 'unknown-interaction' })

    expect(h.contractCalls).toEqual([])
    expect(h.answered).toEqual([])
  })

  it('skip without an interaction id fails closed instead of sending Esc', async () => {
    const h = harness({ contractAnswer: { ok: true } })
    const principal = agentPrincipal()

    expect(
      await h.inbox.answerAskUserQuestion({
        writer: messageTestWriter(),
        sessionId: SID,
        skip: true,
        principal,
      }),
    ).toEqual({ ok: false, reason: 'unknown-interaction' })

    expect(h.answered).toEqual([])
  })

  it('skip with an interaction id routes through the driver', async () => {
    const h = harness({ contractAnswer: { ok: true } })
    const principal = agentPrincipal()

    expect(
      await h.inbox.answerAskUserQuestion({
        writer: messageTestWriter(),
        sessionId: SID,
        interactionId: 'ixn_test',
        skip: true,
        principal,
      }),
    ).toEqual({ ok: true })

    expect(h.contractCalls).toEqual([
      expect.objectContaining({
        sessionId: SID,
        interactionId: 'ixn_test',
        skip: true,
      }),
    ])
    expect(h.answered).toEqual([
      {
        ownerUserId: ALICE,
        sessionId: SID,
        attribution: principal.attribution,
      },
    ])
  })

  // A shell's interrupt is the same interrupt mode of one durable row (POD-8383): its machine
  // presses the shell's interrupt key before it types the row.
  it('interrupt-urgency text to a working shell is one durable row in the interrupt mode', async () => {
    const h = harness({ agentKind: 'shell', phase: 'working' })
    expect(
      await h.inbox.interruptText({
        writer: messageTestWriter(),
        sessionId: SID,
        text: 'do this now',
        principal: agentPrincipal(),
        sourceMessageId: 'msg-shell-urgent',
      }),
    ).toEqual({ ok: true, queued: true })
    expect(h.rows).toEqual([
      expect.objectContaining({ id: 'msg-shell-urgent', delivery: 'interrupt' }),
    ])
    expect(h.ensured).toContain(SID)
  })

  // POD-4795: an agent's interrupt is the interrupt MODE of one durable row.
  // The server sends no stop of its own and reads no phase (POD-4666): the
  // daemon's queue puts the row first, cuts a running turn, and types it.
  it.each([
    'idle',
    'working',
  ] as const)('interrupt-urgency text to a %s agent is one durable row in the interrupt mode', async (phase) => {
    vi.useFakeTimers()
    try {
      const h = harness({
        agentKind: 'codex',
        phase,
        hasBoundDriver: true,
      })

      expect(
        await h.inbox.interruptText({
          writer: messageTestWriter(),
          sessionId: SID,
          text: 'stop and read this',
          principal: agentPrincipal(),
          sourceMessageId: 'msg-urgent',
        }),
      ).toEqual({ ok: true, queued: true })
      await vi.advanceTimersByTimeAsync(500)
      expect(h.rows).toEqual([expect.objectContaining({ id: 'msg-urgent', delivery: 'interrupt' })])
      // Delivered under the message id, in the interrupt mode: its delivery is asked for.
      expect(h.ensured).toContain(SID)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a repeated interrupt of the same message is one row', async () => {
    const h = harness({ agentKind: 'codex', phase: 'working' })
    const send = {
      writer: messageTestWriter(),
      sessionId: SID,
      text: 'read this',
      principal: agentPrincipal(),
      sourceMessageId: 'msg-once',
    }
    expect(await h.inbox.interruptText(send)).toEqual({ ok: true, queued: true })
    expect(await h.inbox.interruptText(send)).toEqual({ ok: true, queued: true })
    expect(h.rows).toHaveLength(1)
  })

  it('writes no raw abort bytes for a contract-routed session', async () => {
    vi.useFakeTimers()
    try {
      const h = harness({
        agentKind: 'opencode',
        phase: 'working',
      })

      await h.inbox.interruptText({
        writer: messageTestWriter(),
        sessionId: SID,
        text: 'stop and read this',
        principal: agentPrincipal(),
      })
      await vi.advanceTimersByTimeAsync(500)

      // A server-family session has no PTY bridge: the daemon discards typed
      // bytes without an error, so any abort keystroke here is bytes into
      // nothing. The contract interrupt port is the delivery that exists.
    } finally {
      vi.useRealTimers()
    }
  })

  it('free-text via Other routes through the driver instead of scheduling keystrokes', async () => {
    const h = harness({ contractAnswer: { ok: true } })
    const principal = agentPrincipal()

    expect(
      await h.inbox.answerAskUserQuestion({
        writer: messageTestWriter(),
        sessionId: SID,
        interactionId: 'ixn_test',
        choices: [{ freeText: 'custom', otherIndex: 3 }],
        principal,
      }),
    ).toEqual({ ok: true })

    // No scheduled keystrokes: the driver owns the script.
    expect(h.contractCalls).toHaveLength(1)
    expect(h.answered).toHaveLength(1)
  })

  // POD-770 — an answer the script cannot express was a REFUSAL under typing.
  // Under the contract the driver validates the choice shape; the server's
  // half is failing closed without an authoritative interaction id, and never
  // typing a partial script.
  describe.each([
    ['free text whose Other row is off the digit range', { freeText: 'custom', otherIndex: 12 }],
    ['an option index no digit can reach', { optionIndices: [11] }],
    [
      'a preview question claiming to be multi-select',
      { optionIndices: [1], previewLayout: true, multiSelect: true },
    ],
    [
      'several options on a preview question, which selects exactly one',
      { optionIndices: [1, 2], previewLayout: true },
    ],
  ])('an undeliverable answer (%s)', (_name, choice) => {
    it('fails closed without an interaction id and types nothing', async () => {
      const h = harness({ contractAnswer: { ok: true } })

      expect(
        await h.inbox.answerAskUserQuestion({
          writer: messageTestWriter(),
          sessionId: SID,
          choices: [choice],
          principal: agentPrincipal(),
        }),
      ).toEqual({ ok: false, reason: 'unknown-interaction' })
      expect(h.contractCalls).toEqual([])
      // Nothing was delivered, so the question is still the operator's to answer.
      expect(h.answered).toEqual([])
    })
  })

  it('routes answerable choices through the driver when the interaction id is present', async () => {
    const h = harness({ contractAnswer: { ok: true } })

    expect(
      await h.inbox.answerAskUserQuestion({
        writer: messageTestWriter(),
        sessionId: SID,
        interactionId: 'ixn_test',
        choices: [{ optionIndices: [1] }, { optionIndices: [2] }],
        principal: agentPrincipal(),
      }),
    ).toEqual({ ok: true })
    expect(h.contractCalls).toHaveLength(1)
  })

  // Delayed keystrokes no longer exist: with no timers, there is no late script
  // to drop. What this pins instead is that a session that left before admission
  // answers expired, with nothing typed and nothing routed.
  it('answers expired when the session leaves before admission', async () => {
    const h = harness({ contractAnswer: { ok: true } })
    Object.assign(h.session, { status: 'exited' })

    expect(
      await h.inbox.answerAskUserQuestion({
        writer: messageTestWriter(),
        sessionId: SID,
        interactionId: 'ixn_test',
        choices: [{ optionIndices: [1, 3], multiSelect: true }],
        principal: agentPrincipal(),
      }),
    ).toEqual({ ok: false })
    expect(h.contractCalls).toEqual([])
  })
})

describe('SessionInbox durable wake reconciliation', () => {
  it('wakes a never-bound agent without a resume id and preserves its first message', async () => {
    const h = harness({
      agentKind: 'opencode',
      status: 'hibernated',
      resumable: false,
      neverBound: true,
    })
    await h.inbox.queueInitialPrompt({
      writer: messageTestWriter(),
      sessionId: SID,
      text: 'do the task',
    })
    await h.inbox.reconcileQueuedWake(SID)
    expect(h.rows.map((row) => row.text)).toEqual(['do the task'])
    expect(h.resurrect).toHaveBeenCalledTimes(2)
  })

  // Arms exemption site 4 (queueText): a parked shell has no resume ref and
  // never will — refusing it 'no resume ref' would strand shell input that has
  // nowhere else to go. Flip the site and this answers {ok:false}.
  it('queues input for a parked shell with no resume ref instead of refusing it', async () => {
    const h = harness({ agentKind: 'shell', status: 'hibernated', resumable: false })

    expect(
      await h.inbox.queueText({
        writer: messageTestWriter(),
        sessionId: SID,
        text: 'shell wake msg',
        principal: agentPrincipal(),
      }),
    ).toEqual({ ok: true, queued: true })
    expect(h.rows).toHaveLength(1)
  })

  // Arms exemption site 5 (reconcileQueuedWake): the same no-resume shell must
  // still reconstruct its wake. Flip the site and no wake is requested.
  it('reconstructs a wake for a parked shell with queued work and no resume ref', async () => {
    const h = harness({ agentKind: 'shell', status: 'exited', resumable: false })
    h.rows.push({
      delivery: 'when-ready',
      id: 'shell-wake',
      sessionId: SID,
      queuedAt: 1,
      text: 'shell parked work',
      attempts: 0,
      deliveryOwner: null,
      inputOrigin: 'controller',
      principal: agentPrincipal(),
      sourceMessageId: null,
    })

    await h.inbox.reconcileQueuedWake(SID)

    expect(h.resurrect).toHaveBeenCalledTimes(1)
    expect(h.resurrect).toHaveBeenCalledWith(SID, agentPrincipal())
  })

  it.each(['exited', 'hibernated'])('reconstructs one wake for queued %s work', async (status) => {
    const h = harness({ status })
    await h.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text: 'queued before crash',
      mutationId: asMutationId('reconcile-wake'),
      principal: agentPrincipal(),
    })
    h.resurrect.mockClear()

    await h.inbox.reconcileQueuedWake(SID)
    await h.inbox.reconcileQueuedWake(SID)

    expect(h.resurrect).toHaveBeenCalledTimes(2)
    expect(h.resurrect).toHaveBeenCalledWith(SID, agentPrincipal())
  })

  it.each([
    ['already-live', { status: 'live' }],
    ['errored-live', { status: 'live', phase: 'errored' }],
    ['logged-out-live', { status: 'live', phase: 'errored', condition: 'logged-out' }],
    ['archived', { status: 'exited', archived: true }],
    ['unsupported-no-resume', { status: 'exited', resumable: false }],
  ] as const)('does not reconstruct a wake for %s', async (_name, options) => {
    const h = harness()
    await h.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text: 'durable row',
      mutationId: asMutationId('reconcile-ineligible'),
      principal: agentPrincipal(),
    })
    Object.assign(h.session, options)
    if (_name === 'unsupported-no-resume') Object.assign(h.session, { resume: undefined })
    h.resurrect.mockClear()

    await h.inbox.reconcileQueuedWake(SID)

    expect(h.resurrect).not.toHaveBeenCalled()
    expect(h.rows).toHaveLength(1)
  })
})

// RETIRED WITH THE SERVER TYPING LOOP (POD-4427). Transcript confirmation,
// retry budgets and readiness waits are deleted with the loop they served;
// shell rows settle on send and agent rows settle on driver delivery events.
// Shell FIFO coverage lives in inbox-gateway-delivery.test.ts.
describe('shell rows held past the typing loop', () => {
  it('cancels a held shell row when the CLI transcript reports an interrupt', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const h = harness({ agentKind: 'shell', transcriptAvailable: true, phase: 'idle' })
    // A row an earlier delivery took and released (attempts>0, no machine holds it): it is
    // withdrawn here, with no machine to ask.
    h.rows.push({
      delivery: 'when-ready',
      id: 'shell-interrupted',
      sessionId: SID,
      queuedAt: 1,
      text: 'held shell prompt',
      attempts: 1,
      deliveryOwner: null,
      inputOrigin: 'controller',
      principal: agentPrincipal(),
      sourceMessageId: 'message-interrupted',
    })
    expect(h.rows).toHaveLength(1)

    await h.inbox.onTranscriptDelta(SID, [{ event: 'interrupt', ts: new Date(5).toISOString() }])
    expect(h.rows).toEqual([])
    expect(h.interrupted).toHaveBeenCalledWith({
      sourceMessageId: 'message-interrupted',
      sessionId: SID,
    })
  })

  it('leaves a queued delivery to an interrupt marker older than it, or one without a time (POD-9055)', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const h = harness({ agentKind: 'shell', transcriptAvailable: true, phase: 'idle' })
    h.rows.push({
      delivery: 'when-ready',
      id: 'shell-later',
      sessionId: SID,
      queuedAt: 10_000,
      text: 'a prompt queued after the stop',
      attempts: 1,
      deliveryOwner: null,
      inputOrigin: 'controller',
      principal: agentPrincipal(),
      sourceMessageId: 'message-later',
    })
    // A marker of an earlier turn, read on after a restart.
    await h.inbox.onTranscriptDelta(SID, [
      { event: 'interrupt', ts: new Date(9_999).toISOString() },
    ])
    await h.inbox.onTranscriptDelta(SID, [{ event: 'interrupt' }])
    expect(h.rows).toHaveLength(1)
    expect(h.interrupted).not.toHaveBeenCalled()
    // The same marker, at the delivery's start, cancels it.
    await h.inbox.onTranscriptDelta(SID, [
      { event: 'interrupt', ts: new Date(10_000).toISOString() },
    ])
    expect(h.rows).toEqual([])
  })
})

// RETIRED WITH THE AGENT READINESS CLOCK (POD-4279). Confirmed-turn readiness,
// exact-needle witnessing and the blind-write at-most-once fence now live in the
// terminal driver (readiness gate + injection awaitProof) and the durable delivery
// queue (proof-based settlement, daemon custody), exercised by the terminal
// injection/delivery-queue tests and the 414-test conformance corpus.

// RETIRED WITH THE AGENT READINESS CLOCK (POD-4279). The bind-stamped
// composer-readiness window now lives in the terminal driver (readiness gate at
// terminal-driver.ts:1869 with the same live/800ms/600ms/6s shape), exercised by
// the driver readiness tests and the 414-test conformance corpus. Shells settle
// on-bind and never enter this window.

/**
 * POD-2291: a server-family session has no PTY bridge, so the drain must never
 * "type" a queued row at it — the daemon discards the bytes silently while this
 * side reports them applied, which is how the operator's first codex prompt
 * vanished with no transcript entry, no error and no dead-letter. Queued input
 * either delivers through the runtime contract, or stays visibly queued.
 */
describe('server-family drain via the runtime contract [POD-2291]', () => {
  /** A row backed by a message is queued under that message's id (POD-4763), so
   *  the tests below name both with the one id. */
  const queueOne = async (h: ReturnType<typeof harness>, id: string, sourceMessageId?: string) =>
    await h.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text: 'first prompt',
      mutationId: asMutationId(id),
      ...(sourceMessageId ? { sourceMessageId } : {}),
      principal: agentPrincipal(),
    })

  /**
   * SETTLED ONCE (POD-7911, design POD-7834 D4): a repeat of the SAME report, for every outcome
   * that ends a row, settles nothing again. The row is claimed once; the notice, the broadcast
   * and the next drain happen once. What the repeat still reaches is the ledger's guarded moves
   * of the no-row branch (`provenLate` moves only an `unknown` message, `rejected` only a pending
   * one), which change nothing for a message the first report settled.
   */
  it.each([
    ['delivered', { outcome: 'delivered' as const }],
    ['dropped', { outcome: 'dropped' as const }],
    ['failed', { outcome: 'failed' as const, cause: 'not-accepting-input' }],
    ['unconfirmed', { outcome: 'failed' as const, cause: 'unconfirmed' }],
  ])('settles a repeated %s report once (POD-7911)', async (name, report) => {
    vi.useFakeTimers()
    const h = harness()
    const id = `msg_repeat_${name}`
    await queueOne(h, id, id)
    await vi.advanceTimersByTimeAsync(1_000)
    const effects = () => ({
      rows: h.rows.map((row) => row.id),
      applied: h.applied.mock.calls.length,
      interrupted: h.interrupted.mock.calls.length,
      unconfirmed: h.unconfirmed.mock.calls.length,
      promptFailed: h.promptFailed.mock.calls.length,
      broadcast: h.broadcast.mock.calls.length,
      draft: h.getDraft(),
    })
    await h.inbox.deliveryOutcome(SID, { rowId: id, ...report })
    const settled = effects()
    expect(settled.rows).toEqual([])
    const rejectedOnce = h.rejected.length
    await h.inbox.deliveryOutcome(SID, { rowId: id, ...report })
    await vi.advanceTimersByTimeAsync(0)
    expect(effects()).toEqual(settled)
    // Only a real failure's repeat reaches the ledger again, as the guarded `rejected`.
    expect(h.rejected.length - rejectedOnce).toBe(name === 'failed' ? 1 : 0)
  })

  // A LATER, DIFFERENT report after the row settled is honoured (POD-7911): the inbox no longer
  // remembers settled rows, so a proven "no" after an unconfirmed failure reaches the ledger,
  // exactly as it did after a restart.
  it('honours a proven "no" that follows an unconfirmed failure of a settled row (POD-7911)', async () => {
    vi.useFakeTimers()
    const h = harness()
    await queueOne(h, 'msg_later_no', 'msg_later_no')
    await vi.advanceTimersByTimeAsync(1_000)
    await h.inbox.deliveryOutcome(SID, {
      rowId: 'msg_later_no',
      outcome: 'failed',
      cause: 'unconfirmed',
    })
    expect(h.rows).toEqual([])
    expect(h.unconfirmed).toHaveBeenCalledTimes(1)
    const told = h.promptFailed.mock.calls.length
    await h.inbox.deliveryOutcome(SID, {
      rowId: 'msg_later_no',
      outcome: 'failed',
      cause: 'not-recorded',
    })
    expect(h.disprovenLate).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: 'msg_later_no', sessionId: SID, cause: 'not-recorded' }),
    )
    // The later report is the ledger's to apply: no second notice.
    expect(h.promptFailed).toHaveBeenCalledTimes(told)
  })

  it('asks for the delivery of a queued row and never types it as PTY bytes', async () => {
    vi.useFakeTimers()
    const h = harness()

    expect(await queueOne(h, 'msg_srv_1', 'msg_srv_1')).toEqual({ ok: true, queued: true })
    await vi.advanceTimersByTimeAsync(1_000)

    expect(h.ensured).toContain(SID)
    // NOTHING typed toward the PTY: those bytes have nowhere to go.
    expect(h.applied).not.toHaveBeenCalled()
    expect(h.rows).toHaveLength(1)
    await h.inbox.deliveryOutcome(SID, { rowId: 'msg_srv_1', outcome: 'delivered' })
    await h.inbox.deliveryOutcome(SID, { rowId: 'msg_srv_1', outcome: 'delivered' })
    expect(h.applied).toHaveBeenCalledTimes(1)
    expect(h.applied).toHaveBeenCalledWith({ sourceMessageId: 'msg_srv_1', sessionId: SID })
    expect(h.rows).toEqual([])
    // Neither outcome named an entry, so nothing is named.
    expect(h.named).not.toHaveBeenCalled()
  })

  it('names the entry a delivered row became, with the confirmation or after it (POD-4774)', async () => {
    vi.useFakeTimers()
    const h = harness()
    await queueOne(h, 'msg_named_now', 'msg_named_now')
    await queueOne(h, 'msg_named_late', 'msg_named_late')
    await vi.advanceTimersByTimeAsync(1_000)
    // Named with the confirmation.
    await h.inbox.deliveryOutcome(SID, {
      rowId: 'msg_named_now',
      outcome: 'delivered',
      transcriptItem: { id: 'entry-now', cursor: 'cur-now' },
    })
    // Confirmed first; named by a second outcome once the harness recorded it —
    // arriving while the first is still settling.
    await Promise.all([
      h.inbox.deliveryOutcome(SID, { rowId: 'msg_named_late', outcome: 'delivered' }),
      h.inbox.deliveryOutcome(SID, {
        rowId: 'msg_named_late',
        outcome: 'delivered',
        transcriptItem: { id: 'entry-late' },
      }),
    ])
    expect(h.named.mock.calls.map(([input]) => input)).toEqual([
      {
        messageId: 'msg_named_now',
        sessionId: SID,
        transcriptItem: { id: 'entry-now', cursor: 'cur-now' },
      },
      { messageId: 'msg_named_late', sessionId: SID, transcriptItem: { id: 'entry-late' } },
    ])
    // The late naming settled nothing twice. Two reports of one row at the same moment
    // both run the repeat-safe ledger move (`applied` is a guarded move), and only the row's
    // claim decides who settles it (POD-7911): each id was applied, each row claimed once.
    expect(
      new Set(
        h.applied.mock.calls.map(
          (call) => ((call as unknown[])[0] as { sourceMessageId: string }).sourceMessageId,
        ),
      ),
    ).toEqual(new Set(['msg_named_now', 'msg_named_late']))
    expect(h.applied.mock.calls.length).toBeLessThanOrEqual(3)
    expect(h.rows).toEqual([])
  })

  it("names a direct send's entry under its turn id, with no row here (POD-4774)", async () => {
    const h = harness()
    await h.inbox.deliveryOutcome(SID, {
      rowId: 'msg_direct',
      outcome: 'delivered',
      transcriptItem: { id: 'entry-direct' },
    })
    expect(h.named).toHaveBeenCalledWith({
      messageId: 'msg_direct',
      sessionId: SID,
      transcriptItem: { id: 'entry-direct' },
    })
    expect(h.applied).not.toHaveBeenCalled()
  })

  it.each([
    ['claude-sdk', 'claude-uuid'],
    ['codex-app-server', 'codex-client-message'],
    ['grok-acp', 'grok-prompt'],
    ['opencode-server', 'opencode-message'],
  ])('routes only exact %s history id proof to the alarm after a failed row settles', async (driverId, kind) => {
    vi.useFakeTimers()
    const h = harness({ hasBoundDriver: true, driverId })
    await queueOne(h, 'msg_failed', 'msg_failed')
    await vi.advanceTimersByTimeAsync(1_000)
    await h.inbox.deliveryOutcome(SID, {
      rowId: 'msg_failed',
      outcome: 'failed',
      cause: 'not-recorded',
    })
    expect(h.rows).toEqual([])
    const proof = {
      rowId: 'msg_failed',
      outcome: 'delivered' as const,
      transcriptItem: { id: 'entry-1' },
      harnessRef: [{ kind, id: 'msg_failed' }],
    }
    // A protocol ack or a receipt's turn id does not name a history record.
    await h.inbox.deliveryOutcome(SID, {
      ...proof,
      harnessRef: [{ kind: 'codex-turn', id: 'turn-1' }],
    })
    await h.inbox.deliveryOutcome(SID, { ...proof, transcriptItem: undefined })
    await h.inbox.deliveryOutcome(SID, { ...proof, harnessRef: undefined })
    // Terminal hooks may attach an id even when the entry was matched by text.
    h.session.driverId = 'generic-pty'
    await h.inbox.deliveryOutcome(SID, proof)
    expect(h.idMatched).not.toHaveBeenCalled()
    h.session.driverId = driverId
    await h.inbox.deliveryOutcome(SID, proof)
    expect(h.idMatched).toHaveBeenCalledExactlyOnceWith({
      messageId: proof.rowId,
      sessionId: SID,
      transcriptItem: proof.transcriptItem,
      harnessRef: proof.harnessRef,
    })
    expect(h.applied).not.toHaveBeenCalled()
  })

  it("keeps the program's own ids from any outcome, after the row settles (POD-4841)", async () => {
    vi.useFakeTimers()
    const h = harness()
    await queueOne(h, 'msg_ids_delivered', 'msg_ids_delivered')
    await queueOne(h, 'msg_ids_unconfirmed', 'msg_ids_unconfirmed')
    await vi.advanceTimersByTimeAsync(1_000)
    const turn = { kind: 'codex-turn', id: 'turn-1' }
    await h.inbox.deliveryOutcome(SID, {
      rowId: 'msg_ids_delivered',
      outcome: 'delivered',
      transcriptItem: { id: 'entry-1' },
      harnessRef: [turn],
    })
    await h.inbox.deliveryOutcome(SID, {
      rowId: 'msg_ids_unconfirmed',
      outcome: 'failed',
      reason: 'the turn was interrupted',
      cause: 'unconfirmed',
      harnessRef: [turn],
    })
    // An outcome that names no ids keeps nothing.
    await h.inbox.deliveryOutcome(SID, { rowId: 'msg_ids_delivered', outcome: 'delivered' })
    expect(h.harnessIds.mock.calls.map(([input]) => input)).toEqual([
      { messageId: 'msg_ids_delivered', sessionId: SID, harnessRef: [turn] },
      { messageId: 'msg_ids_unconfirmed', sessionId: SID, harnessRef: [turn] },
    ])
    expect(h.rows).toEqual([])
  })

  it('hands a delivered outcome for a row no longer queued to the ledger as late proof (POD-4840)', async () => {
    vi.useFakeTimers()
    const h = harness()
    await queueOne(h, 'msg_late', 'msg_late')
    await vi.advanceTimersByTimeAsync(1_000)
    await h.inbox.deliveryOutcome(SID, {
      rowId: 'msg_late',
      outcome: 'failed',
      reason: 'delivery could not be confirmed; check the transcript before retrying',
      cause: 'unconfirmed',
    })
    expect(h.rows).toEqual([])
    expect(h.provenLate).not.toHaveBeenCalled()
    await h.inbox.deliveryOutcome(SID, {
      rowId: 'msg_late',
      outcome: 'delivered',
      transcriptItem: { id: 'entry-late' },
    })
    // Not `applied`: that settles a row. The ledger decides whether anything
    // moves, and names the entry after it.
    expect(h.applied).not.toHaveBeenCalled()
    expect(h.provenLate).toHaveBeenCalledExactlyOnceWith({ messageId: 'msg_late', sessionId: SID })
    expect(h.named).toHaveBeenCalledWith({
      messageId: 'msg_late',
      sessionId: SID,
      transcriptItem: { id: 'entry-late' },
    })
  })
  it('hands an accepted outcome to the ledger with how it is held; the row stays until it settles (POD-4886)', async () => {
    vi.useFakeTimers()
    const h = harness()
    await queueOne(h, 'msg_held', 'msg_held')
    await vi.advanceTimersByTimeAsync(1_000)
    const turn = { kind: 'codex-turn', id: 'turn-1' }
    await h.inbox.deliveryOutcome(SID, {
      rowId: 'msg_held',
      outcome: 'accepted',
      held: 'durable',
      harnessRef: [turn],
    })
    expect(h.accepted).toHaveBeenCalledExactlyOnceWith({
      sourceMessageId: 'msg_held',
      sessionId: SID,
      held: 'durable',
    })
    // Not a settlement: the row stays queued, nothing is applied or failed.
    expect(h.rows).toHaveLength(1)
    expect(h.applied).not.toHaveBeenCalled()
    expect(h.unconfirmed).not.toHaveBeenCalled()
    expect(h.harnessIds).toHaveBeenCalledWith({
      messageId: 'msg_held',
      sessionId: SID,
      harnessRef: [turn],
    })
    await h.inbox.deliveryOutcome(SID, { rowId: 'msg_held', outcome: 'delivered' })
    expect(h.applied).toHaveBeenCalledOnce()
    expect(h.rows).toEqual([])
    // A late `accepted` for a row that settled finds nothing to move.
    await h.inbox.deliveryOutcome(SID, { rowId: 'msg_held', outcome: 'accepted', held: 'memory' })
    expect(h.accepted).toHaveBeenCalledOnce()
    expect(h.provenLate).not.toHaveBeenCalled()
  })

  it('reads a hold it does not know as held in memory, never durably (POD-4886)', async () => {
    vi.useFakeTimers()
    const h = harness()
    await queueOne(h, 'msg_new_kind', 'msg_new_kind')
    await vi.advanceTimersByTimeAsync(1_000)
    await h.inbox.deliveryOutcome(SID, {
      rowId: 'msg_new_kind',
      outcome: 'accepted',
      held: 'somewhere-new',
    })
    expect(h.accepted).toHaveBeenCalledExactlyOnceWith({
      sourceMessageId: 'msg_new_kind',
      sessionId: SID,
      held: 'memory',
    })
  })

  it('asks for the delivery during a busy turn without any server readiness polling', async () => {
    vi.useFakeTimers()
    const h = harness({ phase: 'working' })
    await queueOne(h, 'msg_srv_3', 'msg_srv_3')
    await vi.advanceTimersByTimeAsync(0)
    const asked = h.ensured.length
    expect(asked).toBeGreaterThan(0)
    expect(h.rows).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(40000)
    expect(h.ensured).toHaveLength(asked)
    expect(h.applied).not.toHaveBeenCalled()
    await h.inbox.deliveryOutcome(SID, { rowId: 'msg_srv_3', outcome: 'delivered' })
    expect(h.rows).toEqual([])
  })

  it('settles failed and dropped outcomes visibly by durable row identity', async () => {
    vi.useFakeTimers()
    const h = harness()
    await queueOne(h, 'source-failed', 'source-failed')
    await queueOne(h, 'source-dropped', 'source-dropped')
    await vi.advanceTimersByTimeAsync(0)
    await h.inbox.deliveryOutcome(SID, {
      rowId: 'source-failed',
      outcome: 'failed',
      reason: 'confirmation exhausted',
    })
    await h.inbox.deliveryOutcome(SID, { rowId: 'source-dropped', outcome: 'dropped' })
    expect(h.rows).toEqual([])
    expect(h.rejected).toEqual([
      expect.objectContaining({ queueId: 'source-failed', reason: 'confirmation exhausted' }),
    ])
    expect(h.applied).not.toHaveBeenCalled()
  })

  it('settles a proven daemon failure for a direct send with no queue row as a visible ledger rejection [POD-4794]', async () => {
    // A direct send (typed or held daemon-side under the ledger message id)
    // has no durable queue row: the rowId names the LEDGER message. Dropping
    // that report stranded the row queued forever on an idle session. The
    // rejection keys on the reported id — downstream guards settle only a
    // row that is still queued, so a stale id is a no-op rather than a loss.
    vi.useFakeTimers()
    const h = harness()
    await h.inbox.deliveryOutcome(SID, {
      rowId: 'msg_direct_failed',
      outcome: 'failed',
      reason: 'the agent did not become ready before the delivery deadline',
    })
    expect(h.rejected).toEqual([
      expect.objectContaining({
        queueId: 'msg_direct_failed',
        sourceMessageId: 'msg_direct_failed',
        reason: 'the agent did not become ready before the delivery deadline',
      }),
    ])
    expect(h.applied).not.toHaveBeenCalled()
  })

  it('holds an unproven direct-send failure for echo/boundary instead of dead-lettering it [POD-4794]', async () => {
    // POD-4802 applies with no queue row too: the bytes may have landed, so a
    // rejection would stamp a delivered message as failed. The ledger row
    // stays queued until the transcript echo or the turn boundary settles it.
    vi.useFakeTimers()
    const h = harness()
    await h.inbox.deliveryOutcome(SID, {
      rowId: 'msg_direct_unproven',
      outcome: 'failed',
      reason: 'delivery could not be confirmed; check the transcript before retrying',
      cause: 'unconfirmed',
    })
    expect(h.rejected).toEqual([])
    expect(h.applied).not.toHaveBeenCalled()
  })

  it('ignores a dropped report for a direct send with no queue row [POD-4794]', async () => {
    // An explicit retraction its holder ordered and already knows about:
    // nothing to settle, and no ledger row to invent one for.
    vi.useFakeTimers()
    const h = harness()
    await h.inbox.deliveryOutcome(SID, { rowId: 'msg_direct_dropped', outcome: 'dropped' })
    expect(h.rejected).toEqual([])
    expect(h.applied).not.toHaveBeenCalled()
  })

  it('keeps an unproven write queued for echo/boundary instead of dead-lettering it', async () => {
    // POD-4802: the daemon typed the bytes but could not prove it (the inner
    // send answered `unverified`; the daemon says `cause: 'unconfirmed'`), so the
    // write may have landed — the agent answered, yet the ledger row was
    // dead-lettered "delivery failed" and the chat showed the echo in place
    // plus the failed bubble at the bottom, forever. An unproven write
    // unblocks the turn-boundary backstop (the inbox row leaves) but never
    // dead-letters the ledger row: echo or the boundary settles it.
    vi.useFakeTimers()
    const h = harness()
    await queueOne(h, 'ambiguous', 'source-ambiguous')
    await vi.advanceTimersByTimeAsync(0)
    await h.inbox.deliveryOutcome(SID, {
      rowId: 'source-ambiguous',
      outcome: 'failed',
      reason: 'delivery could not be confirmed; check the transcript before retrying',
      cause: 'unconfirmed',
    })
    expect(h.rows).toEqual([])
    expect(h.rejected).toEqual([])
    expect(h.applied).not.toHaveBeenCalled()
    // No retry affordance: resending what may have landed duplicates the turn.
    // The owner hears "could not confirm" (POD-4775), never "failed".
    for (const [notice] of h.promptFailed.mock.calls) {
      expect(notice).toMatchObject({ unconfirmed: true })
    }
    expect(h.setSessionDraft).not.toHaveBeenCalled()
  })

  it('still dead-letters a failed delivery that carries no cause (older daemon)', async () => {
    // Keyed on the structured cause, not reason prose: frames from daemons
    // that predate `cause` keep the previous visible-failure behaviour.
    vi.useFakeTimers()
    const h = harness()
    await queueOne(h, 'legacy', 'source-legacy')
    await vi.advanceTimersByTimeAsync(0)
    await h.inbox.deliveryOutcome(SID, {
      rowId: 'source-legacy',
      outcome: 'failed',
      reason: 'delivery could not be confirmed; check the transcript before retrying',
    })
    expect(h.rows).toEqual([])
    expect(h.rejected).toEqual([
      expect.objectContaining({
        queueId: 'source-legacy',
        reason: 'delivery could not be confirmed; check the transcript before retrying',
      }),
    ])
  })

  it('leaves the row queued when no deliveries port is wired, rather than typing into the void', async () => {
    vi.useFakeTimers()
    const h = harness({ noDeliveries: true })

    expect(await queueOne(h, 'msg_srv_5', 'msg_srv_5')).toEqual({ ok: true, queued: true })
    await vi.advanceTimersByTimeAsync(30_000)

    expect(h.rows).toHaveLength(1)
    expect(h.applied).not.toHaveBeenCalled()
  })

  // Agent sends never type directly anymore: they queue to the contract, which
  // is what keeps a server-family session from vanishing bytes into no bridge.
  it('queues a direct send toward a server-family session instead of typing it', async () => {
    vi.useFakeTimers()
    const h = harness({})

    expect(
      await h.inbox.sendText({ writer: messageTestWriter(), sessionId: SID, text: 'never typed' }),
    ).toEqual({
      ok: true,
      queued: true,
    })
    expect(h.rows).toHaveLength(1)
  })
})

/**
 * The never-delivered half of POD-1703. Every stuck row observed live sat on a
 * parked session with `attempts = 0` — accepted, never typed once — because the
 * PTY queue had no sweep and `drain` was re-armed from only three places, none
 * of them a timer.
 */
describe('queued input that nothing would come back for [POD-1703]', () => {
  const PROMPT = 'Land the offer overlay fix on main'

  it('never stacks a second physical row behind one ledger intent', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    // `starting`, so the row parks instead of being typed straight away.
    const h = harness({ status: 'starting' })
    const principal = agentPrincipal()

    await h.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text: PROMPT,
      principal,
      sourceMessageId: 'msg_a',
    })
    expect(h.rows).toHaveLength(1)

    // The delivery sweep re-pushes the SAME ledger row. Pre-fix this minted a
    // fresh queue id every pass, so the agent was typed the identical text
    // three times over five minutes while the first copy still sat unread.
    await h.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text: PROMPT,
      principal,
      sourceMessageId: 'msg_a',
    })
    await h.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text: PROMPT,
      principal,
      sourceMessageId: 'msg_a',
    })
    expect(h.rows).toHaveLength(1)

    // A DIFFERENT message is not the same intent and still queues.
    await h.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text: 'something else',
      principal,
      sourceMessageId: 'msg_b',
    })
    expect(h.rows).toHaveLength(2)

    // And a row with no ledger intent behind it is not deduped by text.
    await h.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text: PROMPT,
      principal,
    })
    await h.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text: PROMPT,
      principal,
    })
    expect(h.rows).toHaveLength(4)
  })

  it('asks for the delivery again when the AskUserQuestion menu clears', async () => {
    const h = harness({ phase: 'needs_user', transcriptAvailable: true, agentKind: 'shell' })

    await h.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text: PROMPT,
      mutationId: asMutationId('queued-menu'),
      principal: agentPrincipal(),
    })
    // Queued: whether a menu holds the shell is its machine's to answer when it types, and a
    // held row waits for this edge, not for a retry (POD-8383).
    expect(h.rows).toHaveLength(1)
    const asked = h.ensured.length

    // The person answers the menu. Pre-fix "the next re-arm" meant a daemon
    // bind, which a healthy long-lived session never performs, so an offer
    // clicked during a permission prompt hung indefinitely.
    h.setPhase('idle')
    await h.inbox.stateChanged({
      sessionId: SID,
      prev: { phase: 'needs_user', since: 't' } as never,
      next: { phase: 'idle', since: 't' } as never,
    })
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(h.ensured.length).toBeGreaterThan(asked)
  })

  it('the queued input retry asks for a row no bind or reattach would ever revisit', async () => {
    const h = harness({ status: 'hibernated', transcriptAvailable: true, agentKind: 'shell' })

    await h.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text: PROMPT,
      mutationId: asMutationId('queued-orphan'),
      principal: agentPrincipal(),
    })
    expect(h.rows).toHaveLength(1)

    // The session is live again, but nothing re-armed it: no enqueue, no daemon bind, no
    // machine reattach. This is the state 41 rows were found in. The queued input job's nudge
    // runs the pass in the holder (POD-7916): the retry that was missing.
    h.setStatus('live')
    h.ensured.length = 0
    await h.inbox.drain(SID)
    expect(h.ensured).toEqual([SID])
  })
})

describe('offer retirement before inbox admission', () => {
  const modes = ['send', 'queue', 'interrupt', 'answer'] as const
  function begin(h: ReturnType<typeof harness>, mode: (typeof modes)[number]) {
    if (mode === 'answer')
      return h.inbox.answerAskUserQuestion({
        writer: messageTestWriter(),
        sessionId: SID,
        interactionId: 'ixn_test',
        choices: [{ optionIndices: [1] }],
        principal: agentPrincipal(),
      })
    const input = {
      writer: messageTestWriter(),
      sessionId: SID,
      text: 'continue',
      principal: agentPrincipal(),
    }
    if (mode === 'queue') return h.inbox.queueText(input)
    if (mode === 'interrupt') return h.inbox.interruptText(input)
    return h.inbox.sendText(input)
  }
  // POD-3552 makes the owner port async. Change the double only during preparation
  // to isolate this newly added recheck from that issue's initial-owner lookup.
  it('accepts an unchanged owner resolved asynchronously after retirement', async () => {
    vi.useFakeTimers()
    const ownerOf = vi.fn(async () => ALICE)
    const h = harness({
      ownerOf,
      contractAnswer: { ok: true },
      prepareSend: async () => {
        ownerOf.mockResolvedValue(ALICE)
      },
    })
    expect(await begin(h, 'answer')).toEqual({ ok: true })
    await vi.advanceTimersByTimeAsync(500)
    expect(h.contractCalls).toHaveLength(1)
    expect(h.answered).toHaveLength(1)
    expect(ownerOf).toHaveBeenCalledTimes(2)
  })
  it('refuses an owner changed asynchronously during retirement', async () => {
    vi.useFakeTimers()
    const ownerOf = vi.fn(async () => ALICE)
    const h = harness({
      ownerOf,
      prepareSend: async () => {
        ownerOf.mockResolvedValue(asUserId('user:bob'))
      },
    })
    expect(await begin(h, 'answer')).toEqual({
      ok: false,
      reason: 'session changed during answer admission',
    })
    await vi.advanceTimersByTimeAsync(500)
    expect(h.answered).toEqual([])
    expect(h.rows).toEqual([])
  })
  it.each(modes)('%s waits for retirement before any row or keystroke', async (mode) => {
    vi.useFakeTimers()
    let release!: () => void
    const retirement = new Promise<void>((resolve) => {
      release = resolve
    })
    const h = harness({
      prepareSend: () => retirement,
      contractAnswer: { ok: true },
    })
    const pending = begin(h, mode)
    await vi.advanceTimersByTimeAsync(500)
    expect(h.rows).toEqual([])
    expect(h.answered).toEqual([])
    release()
    expect((await pending).ok).toBe(true)
    // Every mode now admits through the durable queue (agents) or the shell
    // PTY path: send queues like queue/interrupt instead of typing directly.
    if (mode === 'answer') expect(h.contractCalls).toHaveLength(1)
    else expect(h.rows).toHaveLength(1)
  })
  it.each(modes)('%s refuses a failed retirement before any row or keystroke', async (mode) => {
    vi.useFakeTimers()
    const h = harness({
      prepareSend: async () => {
        throw new Error('offer retirement refused')
      },
    })
    await expect(begin(h, mode)).rejects.toThrow('offer retirement refused')
    await vi.advanceTimersByTimeAsync(500)
    expect(h.rows).toEqual([])
    expect(h.answered).toEqual([])
  })
})

describe('async ownership at attention delivery', () => {
  it.each([ALICE, null, undefined])('delivers only a resolved owner (%s)', async (owner) => {
    const h = harness({ ownerOf: async () => owner })
    const input = {
      sessionId: SID,
      prev: undefined,
      next: { phase: 'idle' as const, since: '2026-09-07T12:00:00.000Z', nativeSubagentCount: 0 },
    }
    await h.inbox.stateChanged(input)
    if (owner) {
      expect(h.attentionStateChanged).toHaveBeenCalledExactlyOnceWith({
        ...input,
        ownerUserId: ALICE,
      })
    } else {
      expect(h.attentionStateChanged).not.toHaveBeenCalled()
    }
  })
})

describe('agent drain via the runtime contract', () => {
  it("queues a person's chat as a steer; mail, jobs and the creation prompt wait for the boundary (POD-5855)", async () => {
    vi.useFakeTimers()
    const h = harness({ hasBoundDriver: true, driverId: 'generic-pty' })
    await h.inbox.queueInitialPrompt({
      writer: messageTestWriter(),
      sessionId: SID,
      text: 'the first turn',
    })
    for (const [id, inputOrigin] of [
      ['msg-chat', 'controller'],
      ['msg-mail', 'mail'],
      ['msg-job', 'system'],
      ['msg-continue', 'auto_continue'],
    ] as const) {
      await h.inbox.queueText({
        writer: messageTestWriter(),
        sessionId: SID,
        text: id,
        inputOrigin,
        sourceMessageId: id,
      })
    }
    await vi.advanceTimersByTimeAsync(500)
    expect(Object.fromEntries(h.rows.map((row) => [row.text, row.delivery]))).toEqual({
      'the first turn': 'when-ready',
      'msg-chat': 'steer',
      'msg-mail': 'when-ready',
      'msg-job': 'when-ready',
      'msg-continue': 'when-ready',
    })
    // The mode travels to the daemon with the row (the `session.deliver` body).
    vi.useRealTimers()
  })

  it('a daemon report that cannot prove the text landed is unknown: no draft, no dead letter', async () => {
    vi.useFakeTimers()
    const h = harness()
    await h.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text: 'maybe typed',
      sourceMessageId: 'msg_maybe',
    })
    await vi.advanceTimersByTimeAsync(0)
    await h.inbox.deliveryOutcome(SID, {
      rowId: 'msg_maybe',
      outcome: 'failed',
      reason: 'delivery could not be confirmed; check the transcript before retrying',
      cause: 'unconfirmed',
    })
    expect(h.unconfirmed).toHaveBeenCalledWith(
      expect.objectContaining({ sourceMessageId: 'msg_maybe' }),
    )
    expect(h.rejected).toEqual([])
    expect(h.setSessionDraft).not.toHaveBeenCalled()
    expect(h.promptFailed).toHaveBeenCalledWith(expect.objectContaining({ unconfirmed: true }))
    // The server stops pushing it: only a later report or a person moves it.
    expect(h.rows).toEqual([])
  })

  it("a daemon that says the agent was not accepting input fails a person's row as not-accepting-input (POD-9032)", async () => {
    vi.useFakeTimers()
    const h = harness()
    await h.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text: 'never typed',
      sourceMessageId: 'msg_stuck',
    })
    await vi.advanceTimersByTimeAsync(0)
    await h.inbox.deliveryOutcome(SID, {
      rowId: 'msg_stuck',
      outcome: 'failed',
      reason: 'agent not accepting input',
      cause: 'not-accepting-input',
    })
    expect(h.rejected).toEqual([
      expect.objectContaining({ sourceMessageId: 'msg_stuck', cause: 'not-accepting-input' }),
    ])
    expect(h.waitedForInput).toEqual([])
    expect(h.unconfirmed).not.toHaveBeenCalled()
    expect(h.promptFailed).toHaveBeenCalledWith(expect.objectContaining({ unconfirmed: false }))
  })

  // POD-4887: the agent program's own evidence proves a typed message is NOT
  // in its conversation. A real failure with that cause — safe to resend —
  // never `unknown`; a person's words go back to the composer.
  it.each([
    'dropped-by-agent',
    'not-recorded',
    'agent-exited',
  ] as const)('a daemon that proves the message is not in the conversation (%s) fails it with that cause', async (cause) => {
    vi.useFakeTimers()
    const h = harness()
    await h.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text: 'typed, not kept',
      sourceMessageId: 'msg_no',
    })
    await vi.advanceTimersByTimeAsync(0)
    await h.inbox.deliveryOutcome(SID, {
      rowId: 'msg_no',
      outcome: 'failed',
      reason: 'the agent program dropped it',
      cause,
    })
    expect(h.rejected).toEqual([
      expect.objectContaining({
        sourceMessageId: 'msg_no',
        reason: 'the agent program dropped it',
        cause,
      }),
    ])
    expect(h.unconfirmed).not.toHaveBeenCalled()
    expect(h.setSessionDraft).toHaveBeenCalledWith({ sessionId: SID, text: 'typed, not kept' })
    expect(h.promptFailed).toHaveBeenCalledWith(expect.objectContaining({ unconfirmed: false }))
    expect(h.rows).toEqual([])
  })

  it('reads a failure cause it does not know as unconfirmed, never as a "no" (POD-4887)', async () => {
    vi.useFakeTimers()
    const h = harness()
    await h.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text: 'who knows',
      sourceMessageId: 'msg_new',
    })
    await vi.advanceTimersByTimeAsync(0)
    await h.inbox.deliveryOutcome(SID, {
      rowId: 'msg_new',
      outcome: 'failed',
      reason: 'a newer daemon knows why',
      cause: 'some-later-cause',
    })
    expect(h.rejected).toEqual([])
    expect(h.unconfirmed).toHaveBeenCalledOnce()
    expect(h.setSessionDraft).not.toHaveBeenCalled()
  })

  it('hands a late proven "no" for a row no longer queued to the ledger (POD-4887)', async () => {
    vi.useFakeTimers()
    const h = harness()
    await h.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text: 'gone',
      sourceMessageId: 'msg_gone',
    })
    await vi.advanceTimersByTimeAsync(0)
    await h.inbox.deliveryOutcome(SID, {
      rowId: 'msg_gone',
      outcome: 'failed',
      reason: 'delivery could not be confirmed; check the transcript before retrying',
      cause: 'unconfirmed',
    })
    expect(h.disprovenLate).not.toHaveBeenCalled()
    await h.inbox.deliveryOutcome(SID, {
      rowId: 'msg_gone',
      outcome: 'failed',
      reason: 'the agent program exited without it',
      cause: 'agent-exited',
    })
    expect(h.disprovenLate).toHaveBeenCalledExactlyOnceWith({
      messageId: 'msg_gone',
      sessionId: SID,
      reason: 'the agent program exited without it',
      cause: 'agent-exited',
    })
    // An unproven failure for a row no longer queued moves nothing.
    await h.inbox.deliveryOutcome(SID, {
      rowId: 'msg_gone',
      outcome: 'failed',
      cause: 'unconfirmed',
    })
    expect(h.disprovenLate).toHaveBeenCalledOnce()
    expect(h.rejected).toEqual([])
  })

  // POD-4778: an agent's message is its sender's to hear about. The owner of
  // the target is told only what a person can act on, and a person's composer
  // never receives an agent's text. POD-4844 (fixed under POD-4868): the same
  // holds for every sender that is not a person — the steward, a system job, an
  // automation's prompt (`system`) and auto-continue — not only for `mail`.
  const notAPerson = ['mail', 'steward', 'system', 'auto_continue'] as const
  const failures = [
    [
      'never typed',
      { outcome: 'failed' as const, reason: 'no', cause: undefined },
      'delivery-failed',
    ],
    [
      'unconfirmed',
      { outcome: 'failed' as const, reason: 'maybe', cause: 'unconfirmed' as const },
      undefined,
    ],
  ] as const
  it.each(
    notAPerson.flatMap((origin) =>
      failures.map(([label, event, cause]) => [origin, label, event, cause] as const),
    ),
  )('a %s-origin %s message leaves the owner and the draft alone', async (origin, _label, event, cause) => {
    vi.useFakeTimers()
    const h = harness()
    await h.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text: 'not from a person',
      sourceMessageId: 'msg_agent',
      inputOrigin: origin,
      principal: agentPrincipal(),
    })
    await vi.advanceTimersByTimeAsync(0)
    await h.inbox.deliveryOutcome(SID, { rowId: 'msg_agent', ...event })
    expect(h.promptFailed).not.toHaveBeenCalled()
    expect(h.setSessionDraft).not.toHaveBeenCalled()
    if (cause) {
      expect(h.rejected).toEqual([expect.objectContaining({ sourceMessageId: 'msg_agent', cause })])
    } else {
      expect(h.unconfirmed).toHaveBeenCalledWith(
        expect.objectContaining({ sourceMessageId: 'msg_agent' }),
      )
    }
  })

  // `controller` is a person: it is what a person's chat and the owner's own
  // messages are typed with (the inbox's default, and the messages service's
  // origin for an operator's words); `human` is a person at the keyboard.
  it.each([
    'controller',
    'human',
  ] as const)("a person's (%s-origin) message that was never typed goes back to the draft", async (origin) => {
    vi.useFakeTimers()
    const h = harness()
    await h.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text: 'mine',
      sourceMessageId: 'msg_mine',
      inputOrigin: origin,
    })
    await vi.advanceTimersByTimeAsync(0)
    await h.inbox.deliveryOutcome(SID, { rowId: 'msg_mine', outcome: 'failed', reason: 'no' })
    expect(h.promptFailed).toHaveBeenCalledOnce()
    expect(h.getDraft()).toBe('mine')
  })

  // POD-9032: mail is written to wait for the agent. An agent that took no input for the daemon's
  // stuck ceiling (an error screen, typically) keeps the row for the retry job's next try, and
  // nobody is told anything; the message stays handed on.
  it("an agent's message to a target not taking input waits for another try instead of failing", async () => {
    vi.useFakeTimers()
    const h = harness()
    await h.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text: 'from another agent',
      sourceMessageId: 'msg_agent',
      inputOrigin: 'mail',
      principal: agentPrincipal(),
    })
    await vi.advanceTimersByTimeAsync(0)
    await h.inbox.deliveryOutcome(SID, {
      rowId: 'msg_agent',
      outcome: 'failed',
      reason: 'agent not accepting input',
      cause: 'not-accepting-input',
    })
    expect(h.waitedForInput).toEqual(['msg_agent'])
    expect(h.rows.map((row) => row.id)).toEqual(['msg_agent'])
    expect(h.rows[0]?.deliveryWaitingReason).toBe(NOT_ACCEPTING_INPUT_WAIT)
    expect(h.rejected).toEqual([])
    expect(h.promptFailed).not.toHaveBeenCalled()
    expect(h.setSessionDraft).not.toHaveBeenCalled()
  })

  it("an agent's message whose target took no input for the whole mail life fails and tells the owner, without a draft", async () => {
    vi.useFakeTimers()
    const h = harness()
    await h.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text: 'from another agent',
      sourceMessageId: 'msg_agent',
      inputOrigin: 'mail',
      principal: agentPrincipal(),
    })
    await vi.advanceTimersByTimeAsync(0)
    // The clock only: the row was queued a whole mail life ago.
    vi.setSystemTime(Date.now() + NOT_ACCEPTING_INPUT_RETRY_MS)
    await h.inbox.deliveryOutcome(SID, {
      rowId: 'msg_agent',
      outcome: 'failed',
      reason: 'agent not accepting input',
      cause: 'not-accepting-input',
    })
    expect(h.waitedForInput).toEqual([])
    expect(h.promptFailed).toHaveBeenCalledOnce()
    expect(h.setSessionDraft).not.toHaveBeenCalled()
    expect(h.rejected).toEqual([expect.objectContaining({ cause: 'not-accepting-input' })])
  })

  it("a person's message that was never typed names its cause and goes back to the draft", async () => {
    vi.useFakeTimers()
    const h = harness()
    await h.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text: 'mine',
      sourceMessageId: 'msg_mine',
    })
    await vi.advanceTimersByTimeAsync(0)
    await h.inbox.deliveryOutcome(SID, { rowId: 'msg_mine', outcome: 'failed', reason: 'no' })
    expect(h.rejected).toEqual([expect.objectContaining({ cause: 'delivery-failed' })])
    expect(h.promptFailed).toHaveBeenCalledOnce()
    expect(h.getDraft()).toBe('mine')
  })

  it("a parent's spawn prompt is the child's initial prompt", async () => {
    vi.useFakeTimers()
    const h = harness()
    await h.inbox.queueInitialPrompt({
      writer: messageTestWriter(),
      sessionId: SID,
      text: 'your task',
      sourceMessageId: spawnPromptMessageId(SID),
      inputOrigin: 'mail',
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(h.rows.map((row) => row.id)).toEqual([spawnPromptMessageId(SID)])
    // The delivery carries `initialPrompt` (`deliver-command.ts` `prepare`).
    expect(isInitialPromptRow(SID, h.rows[0]!)).toBe(true)
  })

  it('does not overwrite a newer human draft on delivery failure', async () => {
    vi.useFakeTimers()
    const h = harness()
    await h.inbox.queueText({
      writer: messageTestWriter(),
      sessionId: SID,
      text: 'old',
      mutationId: asMutationId('old'),
    })
    await vi.advanceTimersByTimeAsync(0)
    await h.setSessionDraft({ sessionId: SID, text: 'new human draft' })
    await h.inbox.deliveryOutcome(SID, { rowId: 'old', outcome: 'failed' })
    expect(h.getDraft()).toBe('new human draft')
  })
})

/**
 * A DRAIN ASKS FOR ITS NEXT DELIVERY (POD-8062, a shell's too since POD-8383). The rows go to the
 * machine as `session.deliver` commands (`deliver-command.ts`): the drain only asks, holds
 * nothing in memory and never waits. Whether a row may go is the creator's to read.
 */
describe('a drain asks for its next delivery (POD-8062)', () => {
  it.each([
    'claude-code',
    'shell',
  ] as const)('asks once per drain and holds nothing: %s', async (agentKind) => {
    vi.useFakeTimers()
    const h = harness({ agentKind })
    await h.inbox.drain(SID)
    await vi.advanceTimersByTimeAsync(10)
    expect(h.ensured).toEqual([SID])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('asks which rows the machine holds on a relist and at a turn boundary, never on a fresh bind (POD-9031)', async () => {
    const h = harness()
    const asked: SessionId[] = []
    const deps = (h.inbox as unknown as { deps: { deliveries: { checkCustody?: unknown } } }).deps
    deps.deliveries.checkCustody = async (sessionId: SessionId) => {
      asked.push(sessionId)
    }
    // A fresh bind's process holds none of the rows: they go again as recoveries instead.
    await h.inbox.drain(SID, { justBound: true })
    await h.inbox.drain(SID)
    expect(asked).toEqual([])
    // A daemon that lists a session it ran already may have lost its queue.
    await h.inbox.drain(SID, { justBound: false })
    expect(asked).toEqual([SID])
    // A turn boundary.
    const working = { phase: 'working', since: 't' } as never
    const idle = { phase: 'idle', since: 't' } as never
    await h.inbox.stateChanged({ sessionId: SID, prev: working, next: idle })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(asked).toEqual([SID, SID])
    // Idle to idle is no boundary; neither is starting a turn.
    await h.inbox.stateChanged({ sessionId: SID, prev: idle, next: idle })
    await h.inbox.stateChanged({ sessionId: SID, prev: idle, next: working })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(asked).toEqual([SID, SID])
  })

  it('a drain whose ask throws logs it and never throws to its caller', async () => {
    const h = harness()
    const deps = (h.inbox as unknown as { deps: { deliveries: { ensure: unknown } } }).deps
    deps.deliveries.ensure = vi.fn(async () => {
      throw new Error('database away')
    })
    await expect(h.inbox.drain(SID)).resolves.toBeUndefined()
  })
})
