/**
 * A TASK STOPPED WHILE ITS AGENT IS ASKED FOR AND NOT YET TAKEN (POD-9289).
 *
 * The start stored its `session.run`; the machine has not taken it (it is offline, or it has not
 * connected yet). A person's close or delete of the task cancels that run in its own
 * transaction, and the run's end writes the session and the issue on the server's own account:
 * the close must commit with it, and the delete must be drafted from the issue it leaves.
 */

import { BUILTIN_HARNESS_KINDS, type IssueId, type SessionId } from '@podium/model'
import { afterEach, describe, expect, it } from 'vitest'
import { reportInventoryToServer } from '../../test-support/daemon-inventory'
import { firstStartRunId, pause, runCommandsSent } from '../../test-support/session-run'
import { getMachineCommand } from '../machine-commands'
import {
  disposeOracles,
  makeOracle,
  type Oracle,
  stateMachineCommandMark,
  waitFor,
} from '../sessions/oracle-support'
import { appliedReply, envelope, rowsOf, submit } from '../sync-write/outbox-test-support'

afterEach(() => disposeOracles())

/** A started task whose machine takes no command until it states its mark. */
async function askedFor(): Promise<{ o: Oracle; id: IssueId; sessionId: SessionId }> {
  const o = await makeOracle({ machineCommandMark: false, runSessionRuns: false })
  await o.store.repos.addRepo('/p', o.machineId)
  await reportInventoryToServer(o.reg, o.machineId, {
    os: 'linux',
    arch: 'x64',
    agents: BUILTIN_HARNESS_KINDS.map((kind) => ({
      kind,
      installed: true,
      login: { state: 'in' as const },
    })),
    tools: [],
    runtimeDrivers: [{ harness: 'claude-code', id: 'claude-pty', family: 'terminal' }],
  })
  const { id } = await o.call.issues.create({
    repoPath: '/p',
    title: 'Fix the login',
    startNow: false,
    defaultAgent: 'claude-code',
  })
  await o.callAtOnce.issues.start({ id })
  const findRun = async (): Promise<SessionId | undefined> => {
    const row = (await o.store.sessions.findSessionsByIssueIds([id]))[0]
    if (row === undefined) return undefined
    return (await getMachineCommand(o.store, firstStartRunId(row.id))) ? row.id : undefined
  }
  await waitFor(async () => (await findRun()) !== undefined, 'the start to store its run', 10_000)
  const sessionId = await findRun()
  if (sessionId === undefined) throw new Error('the start stored no run')
  // The state this is about: the run stored and not handed over, the worktree still planned.
  expect(await getMachineCommand(o.store, firstStartRunId(sessionId))).toMatchObject({
    state: 'waiting',
    handedOver: false,
  })
  expect((await o.store.issues.getIssue(id))?.worktreePendingSince).toBeTruthy()
  return { o, id, sessionId }
}

/** The run ended with the command, and the machine is not given it when it comes. */
async function neverStarts(o: Oracle, sessionId: SessionId): Promise<void> {
  expect(await getMachineCommand(o.store, firstStartRunId(sessionId))).toMatchObject({
    state: 'cancelled',
    handedOver: false,
  })
  stateMachineCommandMark(o.reg, o.machineId, 0)
  await pause(20)
  expect(runCommandsSent(o.daemon, sessionId)).toEqual([])
}

describe('a task whose agent no machine has taken yet', () => {
  it('closes: its run is cancelled and its session ended, in the close', async () => {
    const { o, id, sessionId } = await askedFor()

    const reply = appliedReply(
      await submit(o, envelope('issues.close', { id, reason: 'cancelled' }, 'm-close')),
    )

    expect(reply.replayed).toBe(false)
    expect(await o.store.issues.getIssue(id)).toMatchObject({
      stage: 'done',
      closedReason: 'cancelled',
      worktreePath: null,
      worktreePendingSince: null,
    })
    expect((await o.store.sessions.getSession(sessionId))?.status).toBe('exited')
    // The run's end is the server's own write; the close's rows still carry the command.
    expect((await rowsOf(o, 'm-close')).length).toBeGreaterThan(0)
    await neverStarts(o, sessionId)
  })

  it('is deleted: the issue and its session are tombstones', async () => {
    const { o, id, sessionId } = await askedFor()

    appliedReply(await submit(o, envelope('issues.delete', { id }, 'm-delete')))

    const issue = await o.store.issues.getIssue(id)
    expect(issue?.deletedAt).toBeTruthy()
    // Drafted from the row the run's end left: the planned worktree is not written back.
    expect(issue).toMatchObject({ worktreePath: null, worktreePendingSince: null })
    expect(
      (await o.store.sessions.loadDeletedSessionsForIssue(id)).map((session) => session.id),
    ).toEqual([sessionId])
    await neverStarts(o, sessionId)
  })
})
