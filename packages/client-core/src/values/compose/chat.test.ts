import {
  asSessionId,
  asThreadId,
  MESSAGE_CONTEXT_CLOSE,
  MESSAGE_CONTEXT_OPEN,
  type TranscriptItem,
} from '@podium/model'
import { describe, expect, it } from 'vitest'
import type { SessionView } from '../../session-values'
import { buildChatRows, messageContextOf, pairToolResults } from '../chat'
import {
  chatActivityState,
  chatSendRoute,
  chatSessionReference,
  composerState,
  isOperatorPrompt,
  livePendingAskIndex,
  renderableRows,
  transcriptAttribution,
  transcriptPhase,
  transcriptSearchState,
  UNKNOWN_THREAD_REFUSAL,
  visibleOffer,
} from './chat'

const item = (over: Partial<TranscriptItem> & Pick<TranscriptItem, 'role'>): TranscriptItem => ({
  id: over.id ?? `i-${Math.random().toString(36).slice(2)}`,
  text: '',
  ...over,
})

const session = (over: Partial<SessionView> = {}): SessionView =>
  ({
    sessionId: asSessionId('s1'),
    cwd: '/repo',
    status: 'live',
    createdAt: '2026-01-01T00:00:00.000Z',
    lastActiveAt: '2026-01-01T00:00:00.000Z',
    origin: 'operator',
    archived: false,
    readAt: null,
    unread: false,
    title: 't',
    ...over,
  }) as unknown as SessionView

const blocksOf = (items: TranscriptItem[]) => pairToolResults(items)

describe('attribution is a pair, read and never synthesised', () => {
  it('keeps actor and on-behalf-of apart, and reports an uncarried half as unknown', () => {
    const pair = transcriptAttribution(
      item({ role: 'assistant', text: 'hi' }),
      session({ name: 'Reviewer', agentKind: 'claude-code' } as Partial<SessionView>),
    )
    expect(pair.actorKind).toBe('agent')
    expect(pair.actorId).toBe('Reviewer')
    // The wire does not carry the human half yet (POD-1075). Unknown must not
    // read as "no human behind it" — that is a different, and wrong, statement.
    expect(pair.onBehalfOf).toBeUndefined()
    expect(pair.delegated).toBeUndefined()
  })

  it('never borrows the agent name for a human turn', () => {
    const pair = transcriptAttribution(
      item({ role: 'user', text: 'do the thing' }),
      session({ name: 'Reviewer' } as Partial<SessionView>),
    )
    expect(pair.actorKind).toBe('human')
    expect(pair.actorId).toBeUndefined()
  })

  it('reads a carried null as "no human", distinct from unknown', () => {
    const pair = transcriptAttribution(
      item({ role: 'assistant', text: 'x' }),
      session({ onBehalfOf: null } as unknown as Partial<SessionView>),
    )
    expect(pair.onBehalfOf).toBeNull()
    expect(pair.delegated).toBe(false)
  })
})

describe('a chat renders a partial world', () => {
  const reference = (state: 'present' | 'not-visible' | 'removed' | 'pending') =>
    ({ state, id: 's1' }) as ReturnType<typeof chatSessionReference>

  it('an evicted session is neither loading nor deleted — the view just leaves', () => {
    const evicted = chatSessionReference(asSessionId('s1'), [], () => 'evicted')
    expect(evicted.state).toBe('not-visible')
    expect(evicted.value).toBeUndefined()
    expect(
      transcriptPhase({
        reference: evicted,
        blockCount: 0,
        pendingCount: 0,
        initialLoaded: false,
      }),
    ).toBe('gone')
  })

  it('gives an evicted and a deleted session the SAME phase — no existence oracle', () => {
    const evicted = chatSessionReference(asSessionId('s1'), [], () => 'evicted')
    const removed = chatSessionReference(asSessionId('s1'), [], () => 'removed')
    expect(
      transcriptPhase({ reference: evicted, blockCount: 0, pendingCount: 0, initialLoaded: true }),
    ).toBe(
      transcriptPhase({ reference: removed, blockCount: 0, pendingCount: 0, initialLoaded: true }),
    )
  })

  it('does not spin forever: a resolved read with no blocks is empty, not loading', () => {
    expect(
      transcriptPhase({
        reference: reference('present'),
        blockCount: 0,
        pendingCount: 0,
        initialLoaded: true,
      }),
    ).toBe('empty')
  })

  it('a re-granted session is present again despite its stale exit record', () => {
    const back = chatSessionReference(asSessionId('s1'), [session()], () => 'evicted')
    expect(back.state).toBe('present')
  })
})

describe('superagent threads are per-user and private', () => {
  const composer = { sendable: true, canResume: false }

  it('routes the principal’s own thread to its turn mutation', () => {
    expect(
      chatSendRoute({
        sessionId: asSessionId('s1'),
        headless: true,
        superThread: { threadId: asThreadId('t1'), kind: 'global' },
        composer,
        ownThreadIds: new Set(['t1']),
      }),
    ).toEqual({ kind: 'superagent-turn', threadId: asThreadId('t1') })
  })

  it('refuses a FOREIGN thread and a NONEXISTENT one identically', () => {
    const foreign = chatSendRoute({
      sessionId: asSessionId('s1'),
      headless: true,
      superThread: { threadId: asThreadId('someone-elses'), kind: 'global' },
      composer,
      ownThreadIds: new Set(['mine']),
    })
    const nonexistent = chatSendRoute({
      sessionId: asSessionId('s1'),
      headless: true,
      superThread: { threadId: asThreadId('never-existed'), kind: 'global' },
      composer,
      ownThreadIds: new Set(['mine']),
    })
    expect(foreign).toEqual({ kind: 'refused', reason: UNKNOWN_THREAD_REFUSAL })
    expect(foreign).toEqual(nonexistent)
  })

  it('falls back to the server as the only gate when no roster is held', () => {
    expect(
      chatSendRoute({
        sessionId: asSessionId('s1'),
        headless: true,
        superThread: { threadId: asThreadId('t1'), kind: 'global' },
        composer,
      }),
    ).toEqual({ kind: 'superagent-turn', threadId: asThreadId('t1') })
  })

  it('routes a concierge thread by repo path, and a native session by id', () => {
    expect(
      chatSendRoute({
        sessionId: asSessionId('s1'),
        headless: true,
        superThread: { threadId: asThreadId('t1'), kind: 'concierge', repoPath: '/repo' },
        composer,
        ownThreadIds: new Set(['t1']),
      }),
    ).toEqual({ kind: 'concierge', repoPath: '/repo' })
    expect(
      chatSendRoute({
        sessionId: asSessionId('s1'),
        headless: false,
        superThread: undefined,
        composer,
      }),
    ).toEqual({
      kind: 'session',
      sessionId: asSessionId('s1'),
    })
    expect(
      chatSendRoute({
        sessionId: asSessionId('s1'),
        headless: false,
        superThread: undefined,
        composer: { sendable: false, canResume: true },
      }),
    ).toEqual({ kind: 'resume', sessionId: asSessionId('s1') })
  })
})

describe('search maps a block hit to the row that renders it', () => {
  const items = [
    item({ role: 'user', text: 'find me' }),
    item({ role: 'tool', toolName: 'Bash', toolInput: 'find me', toolUseId: 'a' }),
    item({ role: 'tool', toolName: 'Read', toolInput: 'nope', toolUseId: 'b' }),
    item({ role: 'assistant', text: 'done' }),
  ]
  const blocks = blocksOf(items)
  const rows = buildChatRows(blocks)

  it('finds hits inside a collapsed batch and resolves them to the batch row', () => {
    const state = transcriptSearchState({ blocks, rows, query: 'find me', cursor: 0 })
    expect(state.total).toBe(2)
    expect(state.position).toBe(1)
    expect(state.activeMatch).toBe(0)
    expect(state.activeRow).toBe(0)
    const second = transcriptSearchState({ blocks, rows, query: 'find me', cursor: 1 })
    expect(second.activeMatch).toBe(1)
    // Block 1 is folded into the tools batch row, which is what the view scrolls to.
    expect(rows[second.activeRow ?? -1]?.kind).toBe('tools')
  })

  it('is inert with no query', () => {
    const state = transcriptSearchState({ blocks, rows, query: '  ', cursor: 0 })
    expect(state).toMatchObject({ total: 0, position: 0, filtering: false })
    expect(state.activeRow).toBeUndefined()
  })
})

describe('operator prompts and the sticky continuation', () => {
  const opts = { collapseMachineContext: false }

  it('excludes interrupts, blanks and (when collapsing) machine context', () => {
    expect(isOperatorPrompt(item({ role: 'user', text: 'hello' }), opts)).toBe(true)
    expect(isOperatorPrompt(item({ role: 'user', text: '  ' }), opts)).toBe(false)
    expect(isOperatorPrompt(item({ role: 'user', text: 'x', event: 'interrupt' }), opts)).toBe(
      false,
    )
    const ctx = item({ role: 'user', text: '[BTW CONTEXT] seed' })
    expect(isOperatorPrompt(ctx, opts)).toBe(true)
    expect(isOperatorPrompt(ctx, { collapseMachineContext: true })).toBe(false)
  })

  it('reads the message after a context block as the prompt, in every conversation (POD-7777)', () => {
    const withBody = item({
      role: 'user',
      text: `${MESSAGE_CONTEXT_OPEN}\nseed\n${MESSAGE_CONTEXT_CLOSE}\n\nhello`,
    })
    const onlyContext = item({
      role: 'user',
      text: `${MESSAGE_CONTEXT_OPEN}\nseed\n${MESSAGE_CONTEXT_CLOSE}\n\n`,
    })
    for (const collapseMachineContext of [false, true]) {
      expect(isOperatorPrompt(withBody, { collapseMachineContext })).toBe(true)
      expect(isOperatorPrompt(onlyContext, { collapseMachineContext })).toBe(false)
    }
    const seen: string[] = []
    isOperatorPrompt(withBody, {
      collapseMachineContext: false,
      operatorTextOf: (text) => {
        seen.push(text)
        return undefined
      },
    })
    expect(seen).toEqual(['hello'])
  })

  it('splits a context block from the message, and keeps the old superagent blocks whole', () => {
    expect(
      messageContextOf({
        role: 'user',
        text: `${MESSAGE_CONTEXT_OPEN}\nctx\n${MESSAGE_CONTEXT_CLOSE}\n\nhello`,
      }),
    ).toEqual({ context: 'ctx', body: 'hello', legacy: false, label: 'message context' })
    expect(messageContextOf({ role: 'user', text: '[BTW CONTEXT] seed' })).toEqual({
      context: '[BTW CONTEXT] seed',
      body: '',
      legacy: true,
      label: 'session context',
    })
    expect(
      messageContextOf({
        role: 'assistant',
        text: `${MESSAGE_CONTEXT_OPEN}\nx\n${MESSAGE_CONTEXT_CLOSE}`,
      }),
    ).toBeNull()
    expect(messageContextOf({ role: 'user', text: 'plain' })).toBeNull()
  })

  it('respects an envelope whose operator half is empty', () => {
    const enveloped = item({ role: 'user', text: '<envelope/>' })
    expect(isOperatorPrompt(enveloped, { ...opts, operatorTextOf: () => '' })).toBe(false)
    expect(isOperatorPrompt(enveloped, { ...opts, operatorTextOf: () => 'typed' })).toBe(true)
    // Not an envelope at all → undefined → the plain text rule applies.
    expect(isOperatorPrompt(enveloped, { ...opts, operatorTextOf: () => undefined })).toBe(true)
  })

  it('mounts the closest prompt above the window, with its ABSOLUTE index', () => {
    const rows = buildChatRows(
      blocksOf([
        item({ role: 'user', text: 'first question' }),
        item({ role: 'assistant', text: 'a' }),
        item({ role: 'assistant', text: 'b' }),
        item({ role: 'assistant', text: 'c' }),
      ]),
    )
    const out = renderableRows({
      rows,
      visibleRows: rows.slice(2),
      renderStart: 2,
      stickyEnabled: true,
      promptOptions: opts,
    })
    expect(out.map((r) => r.index)).toEqual([0, 2, 3])
    const off = renderableRows({
      rows,
      visibleRows: rows.slice(2),
      renderStart: 2,
      stickyEnabled: false,
      promptOptions: opts,
    })
    expect(off.map((r) => r.index)).toEqual([2, 3])
  })
})

describe('answerable questions and the last answer', () => {
  it('lights up only the last unanswered ask, and only on a live session', () => {
    const blocks = blocksOf([
      item({ role: 'tool', toolName: 'AskUserQuestion', toolInputJson: '{}', toolUseId: 'q1' }),
      item({ role: 'tool', toolResult: 'answered', toolUseId: 'q1' }),
      item({ role: 'tool', toolName: 'AskUserQuestion', toolInputJson: '{}', toolUseId: 'q2' }),
    ])
    expect(livePendingAskIndex(blocks, 'live')).toBe(1)
    expect(livePendingAskIndex(blocks, 'hibernated')).toBe(-1)
  })
})

describe('composer, queue, offer and activity', () => {
  it('delivers on live, on resumable-parked, and on headless between turns', () => {
    expect(
      composerState({ session: session(), headless: false, turnRunning: false, compact: false })
        .deliverable,
    ).toBe(true)
    expect(
      composerState({
        session: session({ status: 'exited', resumable: true }),
        headless: false,
        turnRunning: false,
        compact: false,
      }),
    ).toMatchObject({ deliverable: true, sendable: false, canResume: true })
    expect(
      composerState({ session: session(), headless: true, turnRunning: true, compact: false }),
    ).toMatchObject({ deliverable: false, placeholder: 'Agent is working. Stop it to interject…' })
    expect(
      composerState({
        session: session({ status: 'exited', resumable: false }),
        headless: false,
        turnRunning: false,
        compact: false,
      }),
    ).toMatchObject({ deliverable: false, placeholder: 'Session is not running.' })
  })

  // POD-3219. Deliverability is a statement about the WIRE: a session row
  // that has not arrived stays undeliverable, and the composer keeps typing
  // open regardless.
  it('is not deliverable while the session is unknown', () => {
    expect(
      composerState({ session: undefined, headless: false, turnRunning: false, compact: false }),
    ).toMatchObject({ deliverable: false, sendable: false, canResume: false })
  })

  // POD-4800. A machine being briefly UNREACHABLE is transport state: the
  // server queues the send durably and forwards it on reconnect, so the
  // composer stays sendable and the send routes straight through (the bubble
  // then reads queued, not failed). Gating reconnecting as "not running"
  // blocked Enter exactly in the window the server fix keeps open.
  // A reconnecting session's status stays `live` (ADR 12 D1): only its
  // machine's link is down.
  it('stays sendable while the session is reconnecting', () => {
    const composer = composerState({
      session: session({ status: 'live' }),
      headless: false,
      turnRunning: false,
      compact: false,
    })
    expect(composer).toMatchObject({ deliverable: true, sendable: true, canResume: false })
    expect(
      chatSendRoute({
        sessionId: asSessionId('s1'),
        headless: false,
        superThread: undefined,
        composer,
      }),
    ).toEqual({ kind: 'session', sessionId: asSessionId('s1') })
  })

  it('treats an archived resume ref as history, not a send route', () => {
    const composer = composerState({
      session: session({ status: 'hibernated', resumable: true, archived: true }),
      headless: false,
      turnRunning: false,
      compact: false,
    })
    expect(composer).toMatchObject({
      deliverable: false,
      sendable: false,
      canResume: false,
      placeholder: 'Session is archived.',
      refusalReason: 'Session is archived.',
    })
    expect(
      chatSendRoute({
        sessionId: asSessionId('s1'),
        headless: false,
        superThread: undefined,
        composer,
      }),
    ).toEqual({ kind: 'refused', reason: 'Session is archived.' })
  })

  it('disables chat sends while a provider failure needs recovery', () => {
    const blocked = session({
      agentState: {
        phase: 'errored',
        since: '2026-08-22T10:00:00.000Z',
        nativeSubagentCount: 0,
        error: { class: 'usage_limit', retryable: false, detail: 'API quota exhausted' },
      },
    } as Partial<SessionView>)
    const composer = composerState({
      session: blocked,
      headless: false,
      turnRunning: false,
      compact: false,
    })
    expect(composer).toMatchObject({
      deliverable: false,
      sendable: false,
      canResume: false,
      placeholder:
        'Usage limit reached: API quota exhausted. Fix the provider issue, then choose “Resume the session”.',
      refusalReason:
        'Usage limit reached: API quota exhausted. Fix the provider issue, then choose “Resume the session”.',
    })
    expect(
      chatSendRoute({
        sessionId: asSessionId('s1'),
        headless: false,
        superThread: undefined,
        composer,
      }),
    ).toEqual({
      kind: 'refused',
      reason:
        'Usage limit reached: API quota exhausted. Fix the provider issue, then choose “Resume the session”.',
    })
  })

  it('names the login action instead of promising a resume for auth failures', () => {
    const blocked = session({
      agentState: {
        phase: 'errored',
        since: '2026-08-22T10:00:00.000Z',
        nativeSubagentCount: 0,
        error: { class: 'authentication', retryable: false, detail: 'token expired' },
      },
    } as Partial<SessionView>)
    expect(
      composerState({
        session: blocked,
        headless: false,
        turnRunning: false,
        compact: false,
      }).placeholder,
    ).toBe(
      'Provider authentication failed: token expired. Re-authenticate with the provider, then choose “I signed in, retry”.',
    )
  })

  // POD-762. The whole point of these three is that they read the SERVER's
  // fields, so the answer is identical on a fresh mount three issues later.
  describe('a wake in flight', () => {
    const parkedWithQueue = session({
      status: 'hibernated',
      queuedMessageCount: 1,
    } as Partial<SessionView>)

    it('says the agent is waking rather than offering to resume it', () => {
      expect(
        composerState({
          session: parkedWithQueue,
          headless: false,
          turnRunning: false,
          compact: false,
        }),
      ).toMatchObject({
        deliverable: true,
        canResume: true,
        placeholder: 'Waking the agent. Your message will queue…',
      })
      // Parked and EMPTY still offers the resume, unchanged.
      expect(
        composerState({
          session: session({ status: 'hibernated' }),
          headless: false,
          turnRunning: false,
          compact: false,
        }).placeholder,
      ).toBe('Message the agent to resume it…')
    })

    it('carries the wake through the resurrect, while the process is `starting`', () => {
      expect(
        chatActivityState({
          session: session({ status: 'starting', queuedMessageCount: 2 } as Partial<SessionView>),
          headless: false,
          turnRunning: false,
          justSent: false,
        }),
      ).toEqual({ label: 'Waking the agent…', tone: 'working' })
      // A `starting` session with an EMPTY queue is an ordinary spawn, not a wake.
      expect(
        chatActivityState({
          session: session({ status: 'starting' }),
          headless: false,
          turnRunning: false,
          justSent: false,
        }),
      ).toBeNull()
    })

    it('covers the optimistic gap with justSent, and only while parked', () => {
      expect(
        chatActivityState({
          session: session({ status: 'hibernated' }),
          headless: false,
          turnRunning: false,
          justSent: true,
        }),
      ).toEqual({ label: 'Waking the agent…', tone: 'working' })
      // A LIVE session's justSent is the ordinary optimistic send, untouched.
      expect(
        chatActivityState({
          session: session(),
          headless: false,
          turnRunning: false,
          justSent: true,
        }),
      ).toEqual({ label: 'Sending', tone: 'idle', transient: 'just-sent' })
    })

    it('on the phone, keeps a fresh exited-session send waking, then gives a later exit precedence over its queue', () => {
      const wakeRequestedAt = Date.parse('2026-11-13T06:00:10.000Z')
      const before = session({
        status: 'exited',
        resumable: true,
        queuedMessageCount: 1,
        stoppedAt: '2026-11-13T06:00:00.000Z',
      })
      const input = {
        session: before,
        headless: false,
        turnRunning: false,
        justSent: true,
        compact: false,
        phoneWakeRequestedAt: wakeRequestedAt,
      }
      expect(chatActivityState(input)?.label).toBe('Waking the agent…')
      expect(composerState(input).placeholder).toContain('Waking the agent')
      const after = { ...before, stoppedAt: '2026-11-13T06:00:11.000Z', exitCode: 1 }
      expect(chatActivityState({ ...input, session: after })).toBeNull()
      expect(composerState({ ...input, session: after }).placeholder).toBe(
        'Message the agent to resume it…',
      )
      expect(
        chatActivityState({ ...input, session: after, phoneWakeRequestedAt: undefined }),
      ).toBeNull()
    })

    it('on the phone, fails safe to exited recovery without authoritative message or stop timing', () => {
      const input = {
        session: session({ status: 'exited', resumable: true, queuedMessageCount: 2 }),
        headless: false,
        turnRunning: false,
        justSent: true,
        compact: false,
        phoneWakeRequestedAt: undefined,
      }
      expect(chatActivityState(input)).toBeNull()
      expect(composerState(input).placeholder).toBe('Message the agent to resume it…')
    })

    it('on the phone, lets a terminal provider failure end waking while its queue remains', () => {
      const failed = session({
        status: 'hibernated',
        queuedMessageCount: 1,
        agentState: {
          phase: 'errored',
          since: '2026-11-13T06:00:00Z',
          error: { class: 'auth', retryable: false, detail: 'token expired' },
        },
      } as Partial<SessionView>)
      const activity = chatActivityState({
        session: failed,
        headless: false,
        turnRunning: false,
        justSent: false,
        phoneWakeRequestedAt: undefined,
      })
      expect(activity?.tone).toBe('error')
      expect(activity?.label).not.toContain('Waking')
      expect(
        composerState({
          session: failed,
          headless: false,
          turnRunning: false,
          compact: false,
          phoneWakeRequestedAt: undefined,
        }).placeholder,
      ).toContain('token expired')
    })
  })

  it('hides the offer optimistically by createdAt, and always for headless', () => {
    const offer = { createdAt: 'T1', message: 'm', actions: [] }
    const withOffer = session({ offer } as unknown as Partial<SessionView>)
    expect(visibleOffer({ session: withOffer, headless: false, dismissedOfferAt: null })).toBe(
      offer,
    )
    expect(visibleOffer({ session: withOffer, headless: false, dismissedOfferAt: 'T1' })).toBeNull()
    expect(visibleOffer({ session: withOffer, headless: true, dismissedOfferAt: null })).toBeNull()
  })

  it('follows turn boundaries when headless, and agent state otherwise', () => {
    expect(
      chatActivityState({ session: session(), headless: true, turnRunning: true, justSent: false }),
    ).toEqual({ label: 'Working…', tone: 'working' })
    expect(
      chatActivityState({ session: session(), headless: true, turnRunning: false, justSent: true }),
    ).toEqual({ label: 'Sending', tone: 'idle', transient: 'just-sent' })
    expect(
      chatActivityState({
        session: session(),
        headless: true,
        turnRunning: false,
        justSent: false,
      }),
    ).toBeNull()
    expect(
      chatActivityState({
        session: session(),
        headless: false,
        turnRunning: false,
        justSent: true,
      }),
    ).toEqual({ label: 'Sending', tone: 'idle', transient: 'just-sent' })

    expect(
      chatActivityState({
        session: session({
          agentState: { phase: 'idle', idle: { kind: 'interrupted' } },
        } as Partial<SessionView>),
        headless: false,
        turnRunning: false,
        justSent: false,
      }),
    ).toEqual({ label: 'interrupted', tone: 'idle' })
    expect(
      chatActivityState({
        session: session({
          agentState: { phase: 'errored', error: { class: 'rate_limit', retryable: true } },
        } as Partial<SessionView>),
        headless: false,
        turnRunning: false,
        justSent: false,
      }),
    ).toEqual({ label: 'rate limited', tone: 'error' })
  })
})
