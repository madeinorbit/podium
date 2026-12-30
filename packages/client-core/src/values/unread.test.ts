import { asSessionId } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import { createCommandWrites } from '../commands/writes'
import { MarkReadService } from '../runtime-root/services/mark-read-service'
import type { SessionView } from '../session-values'
import {
  activityAfterRead,
  issueOwnContentUnread,
  latestActivityAt,
  sessionUnread,
  sessionUnreadEmphasized,
  subtreeUnread,
} from './unread'

const READ = '2026-07-06T11:00:00.000Z'
const BEFORE = '2026-07-06T10:00:00.000Z'
const AFTER = '2026-07-06T12:00:00.000Z'

describe('a session is unread only for an unseen finished turn', () => {
  it.each([
    [READ, BEFORE, false],
    [READ, AFTER, true],
    [READ, READ, false],
    [READ, null, false],
    [null, null, false],
    [null, BEFORE, true],
  ] as const)('read at %s, finished at %s gives %s', (readAt, turnFinishedAt, expected) => {
    expect(sessionUnread({ readAt, turnFinishedAt })).toBe(expected)
  })

  it.each([
    -10, 10,
  ])('opening covers a machine clock offset of %i minutes, including after sync', async (minutes) => {
    const turnFinishedAt = new Date(Date.parse(READ) + minutes * 60_000).toISOString()
    const expected = minutes > 0 ? turnFinishedAt : READ
    const write = vi.fn(async (_kind: string, _input: { patch: { readAt: string } }) => {})
    const sessionId = asSessionId('seat')
    const session = { sessionId, readAt: BEFORE, unread: true, turnFinishedAt, activityAt: AFTER }
    const navigation = { session: () => session, activityAt: () => turnFinishedAt }
    const commands = createCommandWrites({
      userId: 'viewer',
      ui: { screen: { navigation } },
      write,
    } as never)
    vi.useFakeTimers({ now: Date.parse(READ) })
    const visits = new MarkReadService({
      state: () => ({ navigation }) as never,
      screenFocus: () => ({ focusedSessionId: sessionId }),
      isVisible: () => true,
      markSessionRead: (id, readAt) => commands.markRead('session', id, { readAt }),
      markIssueRead: vi.fn(),
      publishBaseline: vi.fn(),
    })
    try {
      visits.updateMarkReadTimer()
      await visits.flushReadAcknowledgements()
      expect(write).toHaveBeenCalledExactlyOnceWith(
        'recordEdit',
        expect.objectContaining({
          kind: 'sessionUserState',
          patch: { readAt: expected },
        }),
      )
      // The durable reply replaces the local visit. The next finish can still light the dot.
      const { readAt } = write.mock.calls[0]![1].patch
      expect(sessionUnread({ readAt, turnFinishedAt })).toBe(false)
      expect(sessionUnread({ readAt, turnFinishedAt: AFTER })).toBe(true)
      await commands.markRead('session', sessionId, {})
      expect(write).toHaveBeenLastCalledWith(
        'recordEdit',
        expect.objectContaining({
          kind: 'sessionUserState',
          patch: { readAt: expected },
        }),
      )
      await commands.markRead('issue', 'task', {})
      expect(write).toHaveBeenLastCalledWith(
        'recordEdit',
        expect.objectContaining({
          kind: 'issueUserState',
          patch: { readAt: expected },
        }),
      )
    } finally {
      visits.dispose()
      vi.useRealTimers()
    }
  })
})

describe('subtreeUnread', () => {
  it('a never-read issue is unread even with quiet descendants', () => {
    expect(
      subtreeUnread({
        readAt: null,
        updatedAt: BEFORE,
        descendantUpdatedAts: [BEFORE],
        sessions: [{ turnFinishedAt: BEFORE }],
      }),
    ).toBe(true)
  })

  it('covers current subtree activity when readAt is later', () => {
    expect(
      subtreeUnread({
        readAt: READ,
        updatedAt: BEFORE,
        descendantUpdatedAts: [BEFORE],
        sessions: [{ turnFinishedAt: BEFORE }],
      }),
    ).toBe(false)
  })

  it('a child session after the parent readAt re-unreads the rollup', () => {
    expect(
      subtreeUnread({
        readAt: READ,
        updatedAt: BEFORE,
        sessions: [{ turnFinishedAt: BEFORE }, { turnFinishedAt: AFTER }],
      }),
    ).toBe(true)
  })

  it('a child issue edit after the parent readAt re-unreads the rollup', () => {
    expect(
      subtreeUnread({
        readAt: READ,
        updatedAt: BEFORE,
        descendantUpdatedAts: [AFTER],
        sessions: [{ turnFinishedAt: BEFORE }],
      }),
    ).toBe(true)
  })
})

describe('issueOwnContentUnread', () => {
  it('ignores sessions — expanded strips leave those to the session rows', () => {
    expect(issueOwnContentUnread({ readAt: READ, updatedAt: BEFORE })).toBe(false)
    expect(issueOwnContentUnread({ readAt: READ, updatedAt: AFTER })).toBe(true)
    expect(issueOwnContentUnread({ readAt: null, updatedAt: BEFORE })).toBe(true)
  })
})

describe('sessionUnreadEmphasized', () => {
  const sess = (over: Partial<SessionView>): SessionView =>
    ({
      unread: true,
      status: 'live',
      machineOnline: true,
      agentState: { state: 'idle', since: BEFORE, outcome: 'done' },
      ...over,
    }) as SessionView

  it('hides the mark while a session is working', () => {
    expect(sessionUnreadEmphasized(sess({}))).toBe(true)
    expect(
      sessionUnreadEmphasized(
        sess({
          agentState: { state: 'working', since: AFTER },
        }),
      ),
    ).toBe(false)
    expect(sessionUnreadEmphasized(sess({ unread: false }))).toBe(false)
  })
})

describe('latestActivityAt / activityAfterRead', () => {
  it('picks the newest stamp', () => {
    expect(latestActivityAt(BEFORE, [{ turnFinishedAt: AFTER }, { turnFinishedAt: READ }])).toBe(
      AFTER,
    )
  })

  it('treats equal stamps as read', () => {
    expect(activityAfterRead(READ, READ)).toBe(false)
    expect(activityAfterRead(READ, AFTER)).toBe(true)
  })
})
