import { asUserId } from '@podium/model'
import { PROJECTOR_LAG_CHECK_EVERY_MS, PROJECTOR_LAG_MAX_ROWS } from '@podium/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { effectPublication } from '../modules/effects/published-input'
import { defineHousekeepingJobs } from '../modules/housekeeping/jobs'
import {
  PROJECTOR_LAG_JOB,
  type ProjectorLagFacts,
  ProjectorLagState,
} from '../modules/housekeeping/projector-lag'
import {
  projectorLagNotice,
  projectorLagNoticeKey,
} from '../modules/housekeeping/projector-lag-job'
import { seedHousekeepingJobs } from '../modules/housekeeping/schedule'
import { createJobKinds } from '../modules/jobs/kinds'
import { MACHINE_LINK_ALLOWLIST } from '../modules/jobs/machine-link-allowlist'
import { NoticeService } from '../modules/notices/emit'
import { noticePushReaction } from '../modules/notices/reactions'
import type { SessionStore } from '../store'
import { seedHousekeepingBacklog } from '../test-support/housekeeping'
import { runJobNow } from '../test-support/jobs'
import { openTestStore } from '../test-support/open-test-store'
import { testRecordWritingStores } from '../test-support/record-writing-stores'
import { countStatements } from '../test-support/statement-count'
import { openWorkspaceStores } from '../test-support/workspace-stores'
import { RUNTIME_EVENT_LOG_KIND } from './runtime-event-kind'

const BOARD = 'runtime.board.v1'
const T0 = Date.parse('2026-12-03T12:00:00.000Z')
const CURSOR_AT = '2026-11-30T09:52:25.000Z'
const stalled: ProjectorLagFacts = {
  cursors: [
    {
      projector: BOARD,
      lastEventId: 5_502_587,
      updatedAt: CURSOR_AT,
      pending: { id: 5_502_591, ts: '2026-11-30T09:52:26.000Z' },
      unprojectedRows: PROJECTOR_LAG_MAX_ROWS + 1,
    },
  ],
}
let store: SessionStore | undefined
let stores: ReturnType<typeof testRecordWritingStores> | undefined
afterEach(async () => {
  vi.restoreAllMocks()
  await stores?.close()
  await store?.close()
  stores = undefined
  store = undefined
})

async function fixture() {
  const s = await openTestStore(':memory:')
  store = s
  // The actual worker composition, with no relay or machine-housekeeping adapter.
  stores = testRecordWritingStores(
    { workspace: async () => s },
    {
      now: Date.now,
      effectExecutors: effectPublication([]),
    },
  )
  await stores.store(s.workspaceId)
  await s.events.saveRuntimeEventProjectionCursor(BOARD, 5_502_587, CURSOR_AT)
  let now = T0
  const kinds = createJobKinds()
  defineHousekeepingJobs(kinds, () => now)
  const reads = vi
    .spyOn(s.housekeeping, 'projectorLagFacts')
    .mockResolvedValue({ cursors: [...stalled.cursors] })
  const emit = vi.spyOn(NoticeService.prototype, 'emitNotice')
  const resolve = vi.spyOn(NoticeService.prototype, 'resolveNotices')
  const run = async () =>
    await runJobNow(s.database, kinds, {
      kind: PROJECTOR_LAG_JOB.kind,
      workspace: s.workspaceId,
    })
  const payload = async () =>
    ProjectorLagState.parse(
      JSON.parse(
        (await s.database.jobs.get(s.workspaceId, PROJECTOR_LAG_JOB.kind, ''))!.payloadJson!,
      ),
    )
  return {
    s,
    reads,
    emit,
    resolve,
    run,
    payload,
    advance: () => {
      now += PROJECTOR_LAG_CHECK_EVERY_MS
    },
  }
}

describe('the projector-lag housekeeping job (POD-7765)', () => {
  it('registers on the worker without a machine-link flag or allowlist exception', () => {
    const kinds = createJobKinds()
    defineHousekeepingJobs(kinds)
    expect(kinds.get(PROJECTOR_LAG_JOB.kind)).toMatchObject({ lane: 'worker' })
    expect(kinds.get(PROJECTOR_LAG_JOB.kind)?.needsMachineLink).toBeUndefined()
    expect(MACHINE_LINK_ALLOWLIST.has(PROJECTOR_LAG_JOB.kind)).toBe(false)
    expect([...MACHINE_LINK_ALLOWLIST.values()]).not.toContain('POD-7939')
  })

  it('persists two samples across runners, opens once per admin, and resolves a recovery', async () => {
    const f = await fixture()
    expect((await f.run())?.error).toBeUndefined()
    expect(f.resolve).toHaveBeenCalledWith(projectorLagNoticeKey(BOARD))
    expect(f.emit).not.toHaveBeenCalled()
    expect((await f.payload()).projectors[0]?.previousWaiting).toBe(true)
    // Replay in a new runner at the same clock is not a second observation.
    await f.run()
    expect(f.reads).toHaveBeenCalledTimes(1)
    f.advance()
    expect((await f.run())?.error).toBeUndefined()
    expect(f.reads).toHaveBeenLastCalledWith(PROJECTOR_LAG_MAX_ROWS + 1)
    expect(f.emit).toHaveBeenCalledTimes((await f.s.users.activeAdminIds()).size)
    const notices = (await f.s.notices.allOpen()).filter((n) => n.kind === 'projector-lagging')
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ subjectId: BOARD, dedupeKey: projectorLagNoticeKey(BOARD) })
    expect(notices[0]?.body).toContain('has waited 3 days')
    expect(notices[0]?.body).toContain('more than 10,000 events wait')
    expect(
      await f.s.database.jobs.ofKind(f.s.workspaceId, noticePushReaction.jobKind.kind),
    ).toMatchObject([{ lane: 'worker', key: expect.any(String) }])
    f.advance()
    await f.run()
    expect(f.emit).toHaveBeenCalledTimes(1)
    f.reads.mockResolvedValue({
      cursors: [{ ...stalled.cursors[0]!, pending: null, unprojectedRows: 0 }],
    })
    f.advance()
    await f.run()
    expect((await f.s.notices.allOpen()).filter((n) => n.kind === 'projector-lagging')).toEqual([])
  })

  it('refuses a stale cursor and retries the verdict on the next sample', async () => {
    const f = await fixture()
    await f.run()
    await f.s.events.saveRuntimeEventProjectionCursor(BOARD, 5_502_600, new Date(T0).toISOString())
    f.advance()
    await f.run()
    expect(f.emit).not.toHaveBeenCalled()
    expect((await f.payload()).projectors[0]?.reported?.state).toBe('caught-up')
    f.reads.mockResolvedValue({
      cursors: [
        {
          ...stalled.cursors[0]!,
          lastEventId: 5_502_600,
          pending: { id: 5_502_601, ts: '2026-11-30T09:52:26.000Z' },
        },
      ],
    })
    f.advance()
    await f.run()
    expect(f.emit).toHaveBeenCalledTimes(1)
  })

  it('rolls notices and sample state back together when the final write fails', async () => {
    const f = await fixture()
    await f.run()
    const before = await f.payload()
    const open = f.s.notices.open.bind(f.s.notices)
    vi.spyOn(f.s.notices, 'open').mockImplementationOnce(async (notice) => {
      await open(notice)
      throw new Error('notice write aborted')
    })
    f.advance()
    expect((await f.run())?.error).toContain('notice write aborted')
    expect(await f.payload()).toEqual(before)
    expect(await f.s.notices.allOpen()).toEqual([])
    expect(
      await f.s.database.jobs.ofKind(f.s.workspaceId, noticePushReaction.jobKind.kind),
    ).toEqual([])
    expect((await f.run())?.error).toBeUndefined()
    expect(
      (await f.s.notices.allOpen()).filter((n) => n.kind === 'projector-lagging'),
    ).toHaveLength(1)
  })

  it('moves an existing machine-link schedule to the worker without losing its sample or due date', async () => {
    const f = await fixture()
    await f.run()
    const previous = (await f.s.database.jobs.get(f.s.workspaceId, PROJECTOR_LAG_JOB.kind, ''))!
    await f.s.database.jobs.schedule({
      workspace: f.s.workspaceId,
      kind: PROJECTOR_LAG_JOB.kind,
      key: '',
      lane: 'machine-link',
      dueAt: previous.dueAt!,
      payloadJson: previous.payloadJson,
    })
    await seedHousekeepingJobs(f.s.database, f.s.workspaceId)
    const moved = await f.s.database.jobs.get(f.s.workspaceId, PROJECTOR_LAG_JOB.kind, '')
    expect(moved).toMatchObject({
      lane: 'worker',
      dueAt: previous.dueAt,
      payloadJson: previous.payloadJson,
    })
    const revision = moved!.revision
    await seedHousekeepingJobs(f.s.database, f.s.workspaceId)
    expect(
      (await f.s.database.jobs.get(f.s.workspaceId, PROJECTOR_LAG_JOB.kind, ''))?.revision,
    ).toBe(revision)
    f.advance()
    expect((await f.run())?.error).toBeUndefined()
    expect(f.emit).toHaveBeenCalledOnce()
  })

  it('a failed read leaves the sample unconsumed and the job retryable', async () => {
    const f = await fixture()
    f.reads.mockRejectedValueOnce(new Error('database is locked'))
    expect((await f.run())?.error).toContain('database is locked')
    expect(f.emit).not.toHaveBeenCalled()
    expect(
      (await f.s.database.jobs.get(f.s.workspaceId, PROJECTOR_LAG_JOB.kind, ''))?.payloadJson,
    ).toBeNull()
    expect((await f.run())?.error).toBeUndefined()
    expect(f.emit).not.toHaveBeenCalled()
    f.advance()
    await f.run()
    expect(f.emit).toHaveBeenCalledTimes(1)
  })

  it('keeps the existing admin-facing notice text', () => {
    const notice = projectorLagNotice(
      {
        projector: BOARD,
        state: 'lagging',
        lastEventId: 5_502_587,
        cursorUpdatedAt: CURSOR_AT,
        pendingEventId: 5_502_591,
        pendingSince: stalled.cursors[0]!.pending!.ts,
        unprojectedRows: PROJECTOR_LAG_MAX_ROWS + 1,
      },
      asUserId('mem_admin'),
      T0,
    )
    expect(notice.title).toContain(BOARD)
    expect(notice.body).toContain('has waited 3 days')
    expect(notice.body).toContain('more than 10,000 events wait')
  })
})

it('reads each workspace’s projector facts with a capped count and skips counting an idle projector', async () => {
  const [a, b] = await openWorkspaceStores(['projector-a', 'projector-b'])
  store = a
  for (const ws of [a, b]) await ws.events.saveRuntimeEventProjectionCursor(BOARD, 0, CURSOR_AT)
  await seedHousekeepingBacklog(a, PROJECTOR_LAG_MAX_ROWS + 20, RUNTIME_EVENT_LOG_KIND)
  await seedHousekeepingBacklog(b, 1, RUNTIME_EVENT_LOG_KIND)
  const read = await countStatements(a, () =>
    a.housekeeping.projectorLagFacts(PROJECTOR_LAG_MAX_ROWS + 1),
  )
  expect(read.statements).toBe(3)
  expect(read.result.cursors[0]?.unprojectedRows).toBe(PROJECTOR_LAG_MAX_ROWS + 1)
  const other = await b.housekeeping.projectorLagFacts(PROJECTOR_LAG_MAX_ROWS + 1)
  expect(other.cursors[0]?.unprojectedRows).toBe(1)
  expect(other.cursors[0]?.pending?.id).not.toBe(read.result.cursors[0]?.pending?.id)
  await a.events.saveRuntimeEventProjectionCursor(BOARD, Number.MAX_SAFE_INTEGER, CURSOR_AT)
  const idle = await countStatements(a, () =>
    a.housekeeping.projectorLagFacts(PROJECTOR_LAG_MAX_ROWS + 1),
  )
  expect(idle.statements).toBe(2)
  expect(idle.result.cursors[0]).toMatchObject({ pending: null, unprojectedRows: 0 })
})
