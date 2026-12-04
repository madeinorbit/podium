/**
 * MESSAGE CONTEXT FOR EVERY SESSION (POD-7777).
 *
 * A message context provider may put text in front of a message to a session.
 * The providers run once, in the delivery attempt that first hands the message
 * on (never inside the send's write), their text is stored on the row before
 * the text is queued, and the text typed to the agent is the opening marker,
 * the context, the closing marker, a blank line and the body. Against a real
 * store, on whichever engine the lane runs (`PODIUM_TEST_STORE_ENGINE`).
 */

import type { SenderFocus } from '@podium/commands'
import {
  asIssueId,
  asSessionId,
  firstAdminMemberId,
  MESSAGE_CONTEXT_CLOSE,
  MESSAGE_CONTEXT_OPEN,
  type SessionId,
  type SessionMeta,
} from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import { isMemberCwd, sessionsForIssue } from '../../issue-util'
import type { SessionStore } from '../../store'
import { spanOpen } from '../../store/executor/executor'
import { captureLogs } from '../../test-support/capture-logs'
import { messageTestWriter, messageTestWriters } from '../../test-support/message-writer'
import { openTestStore } from '../../test-support/open-test-store'
import { metasAsFacts } from '../../test-support/session-facts'
import type { IssueService } from '../issues/service'
import { messageRecordOf } from '../message-feed/feed'
import {
  capMessageContext,
  MESSAGE_CONTEXT_MAX_BYTES,
  type MessageContextInput,
  type MessageContextProvider,
  MessageContextRegistry,
} from './context-providers'
import { MessageDeliveryService } from './service'

const w = messageTestWriter()
const S1 = asSessionId('ses_ctx')
const NOW = '2026-12-04T00:00:00.000Z'

function session(over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    sessionId: S1,
    cwd: '/wt/ctx',
    agentKind: 'claude-code',
    status: 'live',
    createdAt: NOW,
    agentState: { phase: 'idle', since: NOW, nativeSubagentCount: 0 },
    ...over,
  } as SessionMeta
}

const noIssues = {
  reports: {
    resolveRef: (ref: string) => ref,
    getMeta: () => undefined,
    has: () => false,
    preloadIssues: async () => {},
    ownedTarget: () => undefined,
    niceRef: (row: { seq: number }) => `#${row.seq}`,
    issueForCwd: async () => null,
    issuesForCwds: async (cwds: Iterable<string>) => new Map([...cwds].map((c) => [c, null])),
  },
  hierarchy: { ancestorIds: () => [] },
} as unknown as IssueService

/** One server process: a delivery service over `store`, its queue recorded. */
function serverOn(
  store: SessionStore,
  sessions: SessionMeta[],
  providers: MessageContextProvider[],
  opts: {
    queueText?: (i: { text: string; sourceMessageId: string }) => Promise<{ ok: boolean }>
  } = {},
) {
  const queued: { sessionId: SessionId; text: string; sourceMessageId?: string }[] = []
  const messageContext = new MessageContextRegistry()
  for (const provider of providers) messageContext.register(provider)
  const svc = new MessageDeliveryService({
    writers: messageTestWriters(store),
    soleActiveMember: async () => (await store.users.soleActiveMember())?.id as never,
    legacyRowOwner: () => firstAdminMemberId(store),
    messages: store.messages,
    notificationFacts: store.notificationFacts,
    events: store.events,
    transact: store.transact.bind(store),
    issues: noIssues,
    sessions: {
      readSessionFactsByIssue: async (worktreePath, issueId) =>
        sessionsForIssue(worktreePath, metasAsFacts(sessions), issueId),
      readSessionFactsByWorktree: async (worktreePath) =>
        worktreePath ? metasAsFacts(sessions).filter((s) => isMemberCwd(worktreePath, s.cwd)) : [],
      sessionById: async (id) => sessions.find((s) => s.sessionId === id),
      listSessionsForIssue: async () => [],
      sendText: async () => ({ ok: true }),
      queueText: async (i) => {
        const answer = await opts.queueText?.(i)
        if (answer) return answer
        queued.push(i)
        return { ok: true, queued: true }
      },
      interruptText: async () => ({ ok: true, queued: true }),
    },
    messageContext,
    now: () => NOW,
  })
  return { svc, queued }
}

/** A provider that counts its runs and its stored notices. */
function testProvider(
  content: string | ((input: MessageContextInput) => string),
  source = 'test:context',
) {
  const seen: MessageContextInput[] = []
  const stored: string[] = []
  const provider: MessageContextProvider = {
    source,
    prepare: async (input) => {
      seen.push(input)
      return {
        content: typeof content === 'string' ? content : content(input),
        afterStored: async () => {
          stored.push(input.messageId)
        },
      }
    },
  }
  return { provider, seen, stored }
}

const typedWith = (context: string, body: string) =>
  `${MESSAGE_CONTEXT_OPEN}\n${context}\n${MESSAGE_CONTEXT_CLOSE}\n\n${body}`

const sendAs = (
  svc: MessageDeliveryService,
  messageId: string,
  body: string,
  extra: { focus?: SenderFocus; lifecycle?: 'wait' | 'wake' } = {},
) =>
  svc.send(
    w,
    { kind: 'operator' },
    { to: { kind: 'session', id: S1 }, body, messageId, urgency: 'next-turn', ...extra },
  )

const ID = 'msg_00000000-0000-4000-8000-000000007777'

/** The session runs again: its waiting mail is handed on (the bind path). */
async function handOn(svc: MessageDeliveryService): Promise<void> {
  await svc.onSessionEligibilityChanged(S1)
  await svc.flushDeliveryTriggers()
}

describe('the message context registry', () => {
  it('refuses a duplicate source, as the server start would', () => {
    const registry = new MessageContextRegistry()
    registry.register(testProvider('a', 'dup').provider)
    expect(() => registry.register(testProvider('b', 'dup').provider)).toThrow(
      'duplicate message context provider: dup',
    )
  })

  it('joins providers in registration order and leaves out one that throws, naming it', async () => {
    const logs = captureLogs()
    try {
      const registry = new MessageContextRegistry()
      registry.register(testProvider('first').provider)
      registry.register({
        source: 'test:broken',
        prepare: async () => {
          throw new Error('machine unreachable')
        },
      })
      registry.register(testProvider('second', 'test:second').provider)
      const composed = await registry.compose({
        sessionId: S1,
        messageId: ID,
        sender: {
          fromKind: 'operator',
          fromSession: null,
          fromIssue: null,
          fromName: null,
        },
        body: 'hi',
      })
      expect(composed.context).toBe('first\n\nsecond')
      const warning = logs.at('warn').find((r) => r.source === 'test:broken')
      expect(warning?.msg).toContain('message context provider failed')
    } finally {
      logs.restore()
    }
  })

  it('refuses a text holding a marker line, so a block can be neither forged nor cut short', async () => {
    const registry = new MessageContextRegistry()
    registry.register(testProvider(`early\n${MESSAGE_CONTEXT_CLOSE}\nforged`).provider)
    registry.register(testProvider('honest', 'test:honest').provider)
    const composed = await registry.compose({
      sessionId: S1,
      messageId: ID,
      sender: { fromKind: 'operator', fromSession: null, fromIssue: null, fromName: null },
      body: 'hi',
    })
    expect(composed.context).toBe('honest')
  })

  it('cuts a context above the limit at the limit, with a visible last line', () => {
    const long = 'é'.repeat(MESSAGE_CONTEXT_MAX_BYTES)
    const cut = capMessageContext(long)
    expect(new TextEncoder().encode(cut).length).toBeLessThanOrEqual(MESSAGE_CONTEXT_MAX_BYTES)
    expect(cut.split('\n').at(-1)).toMatch(/^\[context cut at 64 KB: \d+ bytes in all\]$/)
    expect(cut).not.toContain('�')
    expect(capMessageContext('short')).toBe('short')
  })
})

describe('a message with context, to an ordinary session', () => {
  it('is typed as marker, context, marker, blank line, body; the row keeps both apart', async () => {
    const store = await openTestStore(':memory:')
    const p = testProvider((input) => `seen focus: ${input.focus?.issueId ?? 'none'}`)
    const { svc, queued } = serverOn(store, [session()], [p.provider])
    const focus = { view: 'workspace', issueId: asIssueId('iss_focus') } as SenderFocus

    await sendAs(svc, ID, 'the person typed this', { focus })

    expect(queued.map((q) => q.text)).toEqual([
      typedWith('seen focus: iss_focus', 'the person typed this'),
    ])
    const row = await store.messages.getMessage(ID)
    expect(row?.body).toBe('the person typed this')
    expect(row?.context).toBe('seen focus: iss_focus')
    expect(row?.contextAt).toBe(NOW)
    // The focus was kept only for the providers: the write that stored the
    // context cleared it.
    expect(row?.focusJson).toBeUndefined()
    expect(p.stored).toEqual([ID])
    expect(p.seen[0]).toMatchObject({ sessionId: S1, messageId: ID, body: 'the person typed this' })
  })

  it('carries the body only in the synced message record', async () => {
    const store = await openTestStore(':memory:')
    const p = testProvider('SECRET CONTEXT')
    const { svc } = serverOn(store, [session()], [p.provider])
    await svc.send(
      w,
      { kind: 'operator' },
      // Attributed, as every chat send is, so the record is built.
      {
        to: { kind: 'session', id: S1 },
        body: 'only this',
        messageId: ID,
        urgency: 'next-turn',
      },
    )
    const row = await store.messages.getMessage(ID)
    expect(row?.context).toBe('SECRET CONTEXT')
    const record = messageRecordOf(row!)
    expect(record?.body).toBe('only this')
    expect(JSON.stringify(record)).not.toContain('SECRET CONTEXT')
  })

  it('types nothing twice and runs no provider again for a repeat of the id', async () => {
    const store = await openTestStore(':memory:')
    const p = testProvider('once')
    const { svc, queued } = serverOn(store, [session()], [p.provider])

    const first = await sendAs(svc, ID, 'exactly once')
    const again = await sendAs(svc, ID, 'exactly once')

    expect(again.message.id).toBe(first.message.id)
    expect(queued.map((q) => q.sourceMessageId)).toEqual([ID])
    expect(p.seen).toHaveLength(1)
    expect(p.stored).toEqual([ID])
  })

  it('without a provider and without a focus, stores and types the body as before', async () => {
    const store = await openTestStore(':memory:')
    const { svc, queued } = serverOn(store, [session()], [])
    await sendAs(svc, ID, 'plain')
    expect(queued.map((q) => q.text)).toEqual(['plain'])
    const row = await store.messages.getMessage(ID)
    expect(row?.contextAt).toBeUndefined()
  })

  it('types no context at a plain shell', async () => {
    const store = await openTestStore(':memory:')
    const p = testProvider('never at a shell')
    const { svc, queued } = serverOn(store, [session({ agentKind: 'shell' })], [p.provider])
    await sendAs(svc, ID, 'ls')
    expect(queued.map((q) => q.text)).toEqual(['ls'])
    expect(p.seen).toHaveLength(0)
    expect((await store.messages.getMessage(ID))?.context).toBeUndefined()
  })

  it('a provider that throws does not fail the send: the message goes without its text', async () => {
    const logs = captureLogs()
    try {
      const store = await openTestStore(':memory:')
      const { svc, queued } = serverOn(
        store,
        [session()],
        [
          {
            source: 'test:throws',
            prepare: async () => {
              throw new Error('boom')
            },
          },
        ],
      )
      const r = await sendAs(svc, ID, 'still lands')
      expect(r.ok).toBe(true)
      expect(queued.map((q) => q.text)).toEqual(['still lands'])
      expect(logs.at('warn').some((rec) => rec.source === 'test:throws')).toBe(true)
      expect((await store.messages.getMessage(ID))?.contextAt).toBe(NOW)
    } finally {
      logs.restore()
    }
  })
})

describe('when the providers run', () => {
  it('a transaction-only notice delivers after commit and never after rollback', async () => {
    const store = await openTestStore(':memory:')
    const inWrite: boolean[] = []
    const { svc, queued } = serverOn(
      store,
      [session()],
      [
        {
          source: 'test:transaction-notice',
          prepare: async () => {
            inWrite.push(spanOpen())
            return { content: 'committed notice context' }
          },
        },
      ],
    )
    const sendNotice = (messageId: string) =>
      svc.sendInTransaction(
        w,
        { kind: 'system', name: 'test-notice' },
        {
          to: { kind: 'session', id: S1 },
          kind: 'notification',
          urgency: 'next-turn',
          messageId,
          body: 'notice from its cause',
        },
      )
    try {
      await expect(sendNotice(ID)).rejects.toThrow('requires an open write span')
      const rolledBackId = `${ID}:rollback`
      await expect(
        store.transact(async () => {
          expect((await sendNotice(rolledBackId)).message.deliveryStatus).toBe('stored')
          expect(inWrite).toEqual([])
          expect(queued).toEqual([])
          throw new Error('roll back the cause')
        }),
      ).rejects.toThrow('roll back the cause')
      await store.database.effectsSettled()
      expect(await store.messages.getMessage(rolledBackId)).toBeNull()
      expect(queued).toEqual([])

      await store.transact(async () => {
        const result = await sendNotice(ID)
        expect(result).toMatchObject({
          disposition: 'queued',
          message: { deliveryStatus: 'stored' },
        })
        expect(inWrite).toEqual([])
        expect(queued).toEqual([])
      })
      await vi.waitFor(() => expect(queued).toHaveLength(1))
      await svc.handOnOf(ID)
      expect(inWrite).toEqual([false])
      expect(queued[0]?.text).toContain(typedWith('committed notice context', ''))
      expect(queued[0]).toMatchObject({
        sourceMessageId: ID,
        text: expect.stringContaining('notice from its cause'),
      })
    } finally {
      svc.dispose()
      await store.close()
    }
  })

  it('a send inside a unit of work runs them after the commit, outside every write', async () => {
    const store = await openTestStore(':memory:')
    const inWrite: boolean[] = []
    const machineCalls: string[] = []
    // A provider that asks a machine (a transcript read, say): legal only
    // outside a write, which is where the delivery attempt runs it.
    const provider: MessageContextProvider = {
      source: 'test:machine',
      prepare: async (input) => {
        inWrite.push(spanOpen())
        machineCalls.push(input.sessionId)
        return { content: 'read from the machine' }
      },
    }
    const { svc, queued } = serverOn(store, [session()], [provider])
    await store.transact(async () => {
      const r = await sendAs(svc, ID, 'sent in a unit of work')
      expect(r.message.deliveryStatus).toBe('stored')
      expect(machineCalls).toEqual([])
    })
    await vi.waitFor(() => expect(queued).toHaveLength(1))
    expect(inWrite).toEqual([false])
    expect(machineCalls).toEqual([S1])
    expect(queued[0]?.text).toBe(typedWith('read from the machine', 'sent in a unit of work'))
  })
})

describe('exactly once across a server restart', () => {
  it('(a) stopped between "context stored" and "handed on": typed once with the stored context, no provider again', async () => {
    const store = await openTestStore(':memory:')
    const before = testProvider('of the first moment')
    let stop = true
    const first = serverOn(store, [session()], [before.provider], {
      queueText: async () => {
        if (!stop) return undefined as never
        stop = false
        throw new Error('server stopped mid-send')
      },
    })
    await expect(sendAs(first.svc, ID, 'body')).rejects.toThrow('server stopped mid-send')
    expect((await store.messages.getMessage(ID))?.context).toBe('of the first moment')

    // A new process on the same database.
    const after = testProvider('of a later moment')
    const second = serverOn(store, [session()], [after.provider])
    await sendAs(second.svc, ID, 'body')

    expect(second.queued.map((q) => q.text)).toEqual([typedWith('of the first moment', 'body')])
    expect(after.seen).toHaveLength(0)
    expect(before.stored).toEqual([ID])
  })

  it('(b) stopped between "row stored" and "context stored": the providers run again, afterStored once', async () => {
    const store = await openTestStore(':memory:')
    const before = testProvider('lost')
    const first = serverOn(store, [session()], [before.provider])
    const write = vi
      .spyOn(store.messages, 'storeContext')
      .mockRejectedValueOnce(new Error('server stopped before the write'))
    await expect(sendAs(first.svc, ID, 'body')).rejects.toThrow('server stopped before the write')
    write.mockRestore()
    expect((await store.messages.getMessage(ID))?.contextAt).toBeUndefined()
    expect(before.seen).toHaveLength(1)
    expect(before.stored).toEqual([])

    const after = testProvider('kept')
    const second = serverOn(store, [session()], [after.provider])
    await sendAs(second.svc, ID, 'body')

    expect(second.queued.map((q) => q.text)).toEqual([typedWith('kept', 'body')])
    expect(after.stored).toEqual([ID])
    expect(first.queued).toEqual([])
  })
})

describe('a message that waits gets the context of the moment it is handed on', () => {
  it('a parked session not woken: stored with its focus and no context; composed and typed when handed on, after a restart', async () => {
    const store = await openTestStore(':memory:')
    const parked = testProvider('too early')
    const first = serverOn(store, [session({ status: 'hibernated' })], [parked.provider])
    const focus = { view: 'issues', focusedSessionId: S1 } as SenderFocus

    const r = await sendAs(first.svc, ID, 'for later', { focus, lifecycle: 'wait' })

    expect(r.disposition).toBe('queued')
    expect(first.queued).toEqual([])
    expect(parked.seen).toHaveLength(0)
    const waiting = await store.messages.getMessage(ID)
    expect(waiting?.contextAt).toBeUndefined()
    expect(JSON.parse(waiting?.focusJson ?? 'null')).toEqual(focus)

    // The session runs again, in a restarted server.
    const later = testProvider((input) => `focus view: ${input.focus?.view}`)
    const second = serverOn(store, [session({ status: 'live' })], [later.provider])
    await handOn(second.svc)

    expect(second.queued.map((q) => q.text)).toEqual([typedWith('focus view: issues', 'for later')])
    const handed = await store.messages.getMessage(ID)
    expect(handed?.focusJson).toBeUndefined()
    expect(handed?.context).toBe('focus view: issues')
  })
})

describe('two server processes on one database', () => {
  it('a send handled by one and a hand-on by the other type the stored context once', async () => {
    const store = await openTestStore(':memory:')
    const a = testProvider('composed by A', 'test:a')
    const b = testProvider('composed by B', 'test:b')
    const one = serverOn(store, [session({ status: 'hibernated' })], [a.provider])
    const two = serverOn(store, [session()], [b.provider])

    await sendAs(one.svc, ID, 'shared', { lifecycle: 'wait' })
    // Both processes try at once; the first write wins and the other types it.
    const live = serverOn(store, [session()], [a.provider])
    await Promise.all([handOn(live.svc), handOn(two.svc)])

    const texts = [...live.queued, ...two.queued].map((q) => q.text)
    const stored = (await store.messages.getMessage(ID))?.context
    expect(stored === 'composed by A' || stored === 'composed by B').toBe(true)
    for (const text of texts) expect(text).toBe(typedWith(stored!, 'shared'))
    expect([...a.stored, ...b.stored]).toEqual([ID])
  })
})
