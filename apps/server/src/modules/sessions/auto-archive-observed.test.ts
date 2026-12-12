/** A session archive is decided from the owner's saved read and the current stop. */
import { asUserId, firstAdminMemberId, type IssueId } from '@podium/model'
import { AUTO_ARCHIVE_READ_WINDOW_MS } from '@podium/protocol'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, expect, it, vi } from 'vitest'
import { SessionRegistry } from '../../live/relay'
import { memberFacts } from '../../store/fixtures/test-support'
import { runJobNow } from '../../test-support/jobs'
import { TEST_MACHINE_ID } from '../../test-support/machine-id'
import { seedRows } from '../../test-support/seed-rows'
import { FOLLOW_UP_AT, followUpSessionRow } from '../../test-support/session-follow-ups'
import { seedSessionRow } from '../../test-support/session-row-seed'
import { defineHousekeepingJobs } from '../housekeeping/jobs'
import { housekeepingJob } from '../housekeeping/schedule'
import { createJobKinds } from '../jobs/kinds'

const registries: SessionRegistry[] = []
afterEach(async () => {
  for (const reg of registries.splice(0)) await reg.dispose()
})

async function stoppedAndRead(binding?: 'top' | 'child', secondMember = false) {
  const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
  registries.push(reg)
  const store = reg.sessionStore
  const owner = secondMember ? asUserId('mem_auto_archive_bob') : firstAdminMemberId()
  if (secondMember)
    await memberFacts(store).create({
      id: owner,
      displayName: 'Bob',
      email: 'bob@example.test',
      role: 'member',
      createdAt: new Date().toISOString(),
      disabledAt: null,
    })
  await store.machines.upsertMachine({
    id: TEST_MACHINE_ID,
    name: 'Offline',
    hostname: 'offline',
    ownerUserId: owner,
    tokenHash: 'test',
    assignment: { server: false, agentExecution: true },
  })
  const { issues } = reg.services
  const writer = issues.reports.store.serverWriter
  const issue = async (parentId?: IssueId) =>
    (
      await issues.crud.create(writer, {
        repoPath: '/r',
        machineId: TEST_MACHINE_ID,
        parentBranch: 'main',
        title: parentId ? 'Child' : 'Top level',
        startNow: false,
        parentId,
      })
    ).id
  const issueId = binding ? await issue(binding === 'child' ? await issue() : undefined) : undefined
  // The session has no resident copy and the machine has never connected.
  const row = followUpSessionRow('read-session', TEST_MACHINE_ID, owner)
  const sessionId = row.id
  const readMs = Date.parse(FOLLOW_UP_AT) + 1_000
  await seedRows(store, async () => {
    const scope = fixtureWriteScope()
    await seedSessionRow(store, scope, {
      ...row,
      issueId,
      status: 'hibernated',
      stoppedAt: FOLLOW_UP_AT,
    })
    await store.sessions.markSessionRead(scope, owner, sessionId, new Date(readMs).toISOString())
  })
  const kind = housekeepingJob('session-auto-archive').kind
  const archived = async () => (await store.sessions.getSession(sessionId))?.archived
  const run = async (now = readMs + AUTO_ARCHIVE_READ_WINDOW_MS) => {
    const kinds = createJobKinds()
    defineHousekeepingJobs(kinds, () => now)
    const result = await runJobNow(store.database, kinds, {
      workspace: store.workspaceId,
      key: sessionId,
      kind,
      services: async () => reg.services,
    })
    expect(result?.error).toBeUndefined()
    return result?.outcome
  }
  return { reg, store, sessionId, readMs, kind, owner, run, archived }
}

it('archives a stopped session exactly once on its owner’s deadline', async () => {
  const { reg, run, archived } = await stoppedAndRead()
  const archive = vi.spyOn(reg.services.sessionColumns, 'setArchived')
  expect(await run()).toBe('done')
  expect(await archived()).toBe(true)
  expect(await run()).toBe('done')
  expect(archive).toHaveBeenCalledTimes(1)
})

it('only the owner’s read counts, even when another member is the first admin', async () => {
  const { store, owner, sessionId, readMs, run, archived } = await stoppedAndRead(undefined, true)
  const scope = fixtureWriteScope()
  await seedRows(store, async () => {
    await store.sessions.markSessionUnread(scope, owner, sessionId)
    await store.sessions.markSessionRead(
      scope,
      firstAdminMemberId(),
      sessionId,
      new Date(readMs).toISOString(),
    )
  })
  expect(await run()).toBe('done')
  expect(await archived()).toBe(false)
  await seedRows(store, () =>
    store.sessions.markSessionRead(scope, owner, sessionId, new Date(readMs).toISOString()),
  )
  expect(await run()).toBe('done')
  expect(await archived()).toBe(true)
})

it('a later read moves the deadline, and marking unread cancels it', async () => {
  const { store, owner, sessionId, readMs, kind, run, archived } = await stoppedAndRead()
  const later = readMs + 1000
  await seedRows(store, () =>
    store.sessions.markSessionRead(
      fixtureWriteScope(),
      owner,
      sessionId,
      new Date(later).toISOString(),
    ),
  )
  expect(await run()).toBe('again')
  expect((await store.database.jobs.get(store.workspaceId, kind, sessionId))?.dueAt).toBe(
    later + AUTO_ARCHIVE_READ_WINDOW_MS,
  )
  expect(await archived()).toBe(false)
  await seedRows(store, () =>
    store.sessions.markSessionUnread(fixtureWriteScope(), owner, sessionId),
  )
  expect(await run(later + AUTO_ARCHIVE_READ_WINDOW_MS)).toBe('done')
  expect(await archived()).toBe(false)
})

it('a newer stop needs a new read', async () => {
  const { store, sessionId, readMs, run, archived } = await stoppedAndRead()
  await seedRows(store, () =>
    store.sessions.updateColumns(fixtureWriteScope(), sessionId, {
      stoppedAt: new Date(readMs + 1).toISOString(),
    }),
  )
  expect(await run()).toBe('done')
  expect(await archived()).toBe(false)
})

it.each([
  'starting',
  'live',
] as const)('leaves a %s session alone even with an old stop time', async (status) => {
  const { store, sessionId, run, archived } = await stoppedAndRead()
  await seedRows(store, () =>
    store.sessions.updateColumns(fixtureWriteScope(), sessionId, { status }),
  )
  expect(await run()).toBe('done')
  expect(await archived()).toBe(false)
  expect((await store.sessions.getSession(sessionId))?.status).toBe(status)
})

it.each([
  'top',
  'child',
] as const)('checks the current parent of a %s issue by row', async (binding) => {
  const { run, archived } = await stoppedAndRead(binding)
  expect(await run()).toBe('done')
  expect(await archived()).toBe(binding === 'top')
})
