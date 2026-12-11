/**
 * WHAT FOLLOWS A RENEWAL, ROWS ONLY (POD-8361).
 *
 * `composeCredentialRenewal` over a real store, with no session runtime and no machine link, as an
 * api process runs it: the credential's limit and notices, and one `session.run` restart command
 * per running session on it. The hand-over, the daemon and the restart's end in another process
 * are `credential-renewal.core-process.bun.test.ts`; the wait of a restart the daemon found in a
 * turn is `health.test.ts` (`restartAtTurnBoundary`).
 */
import {
  asCredentialId,
  asMachineId,
  asSessionId,
  asUserId,
  type CredentialId,
  type SessionId,
} from '@podium/model'
import { SessionRunCommandBody } from '@podium/protocol/daemon'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SessionStore } from '../../store'
import { memberFacts } from '../../store/fixtures/test-support'
import type { SessionRow } from '../../store/types'
import { assignHostMachine } from '../../test-support/host-daemon'
import { openTestStore } from '../../test-support/open-test-store'
import { seedSessionRow } from '../../test-support/session-row-seed'
import { DurableStops } from './durable-stops'
import { attentionNoticeKey, expiringNoticeKey } from './health'
import { type CredentialRenewal, composeCredentialRenewal } from './renewal'

const NOW = Date.parse('2026-12-11T12:00:00.000Z')
const OWNER = asUserId('user:renewal-owner')

let store: SessionStore
let renewal: CredentialRenewal
let resolved: string[]

beforeEach(async () => {
  store = await openTestStore(':memory:')
  // A restart is a command for the session's machine, which must be known.
  await assignHostMachine(store)
  await memberFacts(store).create({
    id: OWNER,
    displayName: 'Olive',
    role: 'member',
    createdAt: '2026-12-01T00:00:00.000Z',
    disabledAt: null,
  })
  resolved = []
  renewal = composeCredentialRenewal({
    store,
    now: () => NOW,
    notices: {
      resolve: async (key) => {
        resolved.push(key)
      },
    },
  })
})

afterEach(async () => {
  await store.close()
})

async function credential(label: string): Promise<CredentialId> {
  const record = await store.credentials.insert({
    id: asCredentialId(`cred_renewal_${label}`),
    ownerUserId: OWNER,
    type: 'anthropic.api-key',
    label,
  })
  return record.id
}

async function session(
  id: string,
  credentialId: CredentialId | undefined,
  opts: { status?: SessionRow['status']; phase?: 'working' | 'idle' } = {},
): Promise<SessionId> {
  const sessionId = asSessionId(id)
  await seedSessionRow(store, fixtureWriteScope(), {
    id: sessionId,
    ownerUserId: OWNER,
    agentKind: 'claude-code',
    cwd: `/renewal/${id}`,
    title: id,
    name: null,
    nameSource: null,
    originKind: 'spawn',
    conversationId: null,
    resumeKind: 'claude-session',
    resumeValue: `resume-${id}`,
    status: opts.status ?? 'live',
    exitCode: null,
    spawnFailure: null,
    durableLabel: `label-${id}`,
    createdAt: '2026-12-11T00:00:00.000Z',
    lastActiveAt: '2026-12-11T00:00:00.000Z',
    geometry: { cols: 80, rows: 24 },
    archived: false,
    workState: null,
    machineId: asMachineId(store.hostMachine!.id),
    lastResumedAt: null,
    spawnedBy: null,
    ...(opts.phase ? { agentState: { phase: opts.phase } as SessionRow['agentState'] } : {}),
    ...(credentialId ? { credentialId } : {}),
  })
  return sessionId
}

/** The session's open `session.run` commands, with their bodies. */
async function runsOf(sessionId: SessionId) {
  const rows = await store.machineCommands.openAllOfKindInPartition(
    `session:${sessionId}`,
    'session.run',
  )
  return rows.map((row) => SessionRunCommandBody.parse(JSON.parse(row.bodyJson)))
}

describe('a renewal, from rows', () => {
  it('clears the limit, records the verification and resolves both notices', async () => {
    const id = await credential('key')
    await store.credentials.setLimitReachedUntil(id, '2026-12-11T13:00:00.000Z')
    await renewal.afterRenew({ id }, { providerChecked: true })
    const record = await store.credentials.get(id)
    expect(record?.limitReachedUntil).toBeNull()
    expect(record?.verifiedAt).toBe(new Date(NOW).toISOString())
    expect(resolved).toEqual([attentionNoticeKey(id), expiringNoticeKey(id)])
  })

  it('a shape check records no verification', async () => {
    const id = await credential('token')
    await renewal.afterRenew({ id }, { providerChecked: false })
    expect((await store.credentials.get(id))?.verifiedAt ?? null).toBeNull()
  })

  it('each running session on it gets one restart; a turn is left to its daemon', async () => {
    const id = await credential('key')
    const other = await credential('other')
    const idle = await session('ses_renewal_idle', id, { phase: 'idle' })
    const busy = await session('ses_renewal_busy', id, { phase: 'working' })
    const parked = await session('ses_renewal_parked', id, { status: 'hibernated' })
    const elsewhere = await session('ses_renewal_elsewhere', other)
    const none = await session('ses_renewal_none', undefined)

    await renewal.afterRenew({ id }, { providerChecked: true })

    for (const sessionId of [idle, busy]) {
      expect(await runsOf(sessionId)).toEqual([
        { sessionId, wish: { origin: 'request', replace: true } },
      ])
    }
    for (const sessionId of [parked, elsewhere, none]) expect(await runsOf(sessionId)).toEqual([])

    // Renewed again before the first restarts ran: the open restart stands, still one.
    await renewal.afterRenew({ id }, { providerChecked: true })
    expect(await runsOf(idle)).toHaveLength(1)
    expect(await runsOf(busy)).toHaveLength(1)
  })

  it('a session with an open access stop is not restarted: the stop ends it', async () => {
    const id = await credential('key')
    const stopping = await session('ses_renewal_stopping', id, { phase: 'idle' })
    expect(
      await new DurableStops({ store, now: () => NOW }).credentialWithdrawn(
        stopping,
        id,
        'not-yours',
        'now',
      ),
    ).toBe('saved')
    await renewal.afterRenew({ id }, { providerChecked: true })
    expect(await runsOf(stopping)).toEqual([])
  })
})
