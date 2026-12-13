/** Mail eligibility follows committed issue projections through the local refresh
 * (POD-7843). Taking a worktree makes a previously unattached session eligible for
 * its issue's held mail, without any session row changing to mask a missing issue
 * trigger. */

import { type SessionId, subscriptionRowId } from '@podium/model'
import type { ControlMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from './live/relay'
import { type LocalRefreshChange, localRefreshOf } from './modules/local-refresh'
import { attachHostDaemon } from './test-support/host-daemon'
import { runRegistryDeliveryJobs } from './test-support/message-delivery-jobs'
import { messageTestWriter, messageTestWriters } from './test-support/message-writer'
import { deliverBody, deliverCommandsSent } from './test-support/session-deliver'

const WORKTREE = '/repo/.worktrees/target'
const registries: SessionRegistry[] = []
const offs: Array<() => void> = []
afterEach(async () => {
  for (const off of offs.splice(0)) off()
  for (const reg of registries.splice(0)) await reg.dispose()
})

/** The row ids handed to the session's machine as `session.deliver` commands (POD-8062). */
const durableSends = (daemon: ControlMessage[], sessionId: SessionId) =>
  deliverCommandsSent(daemon, sessionId).map(deliverBody)

/** Observe the registry's committed issue changes and mail delivery. */
async function heldIssueMail() {
  const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
  registries.push(reg)
  const daemon: ControlMessage[] = []
  await attachHostDaemon(reg, (message) => daemon.push(message), { repos: ['/repo'] })
  const issue = await reg.services.issues.crud.create(
    reg.services.issues.reports.store.serverWriter,
    {
      repoPath: '/repo',
      title: 'Mail target',
      startNow: false,
    },
  )
  const { sessionId } = await reg.live.sessions.createSession({
    agentKind: 'claude-code',
    cwd: WORKTREE,
  })
  await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
    type: 'bind',
    sessionId,
    cmd: 'claude',
    cwd: WORKTREE,
    agentKind: 'claude-code',
    geometry: { cols: 80, rows: 24 },
  })
  const sent = await reg.services.messages.send(
    reg.live.sessions.serverWriter,
    { kind: 'operator' },
    { to: { kind: 'issue', id: issue.id }, body: 'held until the issue owns the worktree' },
  )
  await runRegistryDeliveryJobs(reg)
  // Held: the issue has no member yet, so nothing went to the session.
  expect(durableSends(daemon, sessionId)).toEqual([])

  // Subscribed BEFORE the cause. Every issue change the local refresh told this
  // process of is recorded, so the test can tell "the change arrived" apart from
  // "the change has not arrived yet".
  const seen: LocalRefreshChange[] = []
  const off = localRefreshOf(reg.sessionStore).on(['issueProjection'], (change) => {
    seen.push(change)
  })
  offs.push(off)
  const examined: string[][] = []
  const recompute = reg.services.messages.onIssuesEligibilityChanged.bind(reg.services.messages)
  vi.spyOn(reg.services.messages, 'onIssuesEligibilityChanged').mockImplementation(async (ids) => {
    examined.push([...ids])
    await recompute(ids)
  })

  await reg.services.issues.crud.update(reg.services.issues.reports.store.serverWriter, issue.id, {
    worktreePath: WORKTREE,
  })
  return { reg, daemon, sessionId, sent, issue, seen, examined }
}

describe('mail eligibility triggers on the normalized issue record (POD-4971)', () => {
  it('delivers held issue mail when only the normalized record is published', async () => {
    const { reg, daemon, sessionId, sent, seen, issue } = await heldIssueMail()
    await vi.waitFor(() =>
      // The publication also names the change refs it carries.
      expect(seen).toContainEqual(
        expect.objectContaining({
          kind: 'issueProjection',
          ids: expect.arrayContaining([issue.id]),
        }),
      ),
    )
    await vi.waitFor(async () => {
      await runRegistryDeliveryJobs(reg)
      expect(durableSends(daemon, sessionId).map((send) => send.rowId)).toEqual([sent.message.id])
    })
  })
})

describe('a subscription change reaches mail eligibility (POD-7974)', () => {
  it('the local refresh hands a saved subscription to the message service', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    registries.push(reg)
    await attachHostDaemon(reg, () => {}, { repos: ['/repo'] })
    const issue = await reg.services.issues.crud.create(
      reg.services.issues.reports.store.serverWriter,
      { repoPath: '/repo', title: 'Subscribed task', startNow: false },
    )
    const heard: string[][] = []
    const recompute = reg.services.messages.onSubscriptionsEligibilityChanged.bind(
      reg.services.messages,
    )
    vi.spyOn(reg.services.messages, 'onSubscriptionsEligibilityChanged').mockImplementation(
      async (ids) => {
        heard.push([...ids])
        await recompute(ids)
      },
    )
    const sub = await reg.services.issues.attention.subscriptionAdd(
      reg.services.issues.reports.store.serverWriter,
      {
        subscriberKind: 'session',
        subscriberId: 'subscriber',
        event: 'issue.mail',
        sourceKind: 'issue',
        sourceRef: issue.id,
      },
    )
    // The change log names it by its row id.
    await vi.waitFor(() =>
      expect(heard.flat()).toContain(
        subscriptionRowId(sub.subscriberKind, sub.subscriberId, sub.id),
      ),
    )
  })
})
