/**
 * WHICH SESSIONS A WITHDRAWN CREDENTIAL STOPS (POD-7591; POD-8188 item U).
 *
 * `credentials.unshare` and `credentials.disallowMachine` over a real store, as a table: each row
 * is one session (whose it is, on which credential, how it runs) and the stop it ends with
 * (none, `now`, `at-turn-end`). The same table passed on the code before POD-8188, which judged
 * the sessions after the commit through `CredentialHealth.afterWithdraw` and its in-memory hold;
 * it pins that the rule of WHICH sessions stop did not change when the judgement moved into the
 * write's own transaction, read from rows (`DurableStops.credentialAccessWithdrawn`).
 *
 * The `health` of the state is wired as the machine process wires it (`relay.ts`); the stops
 * read none of it.
 */
import {
  asCredentialId,
  asMachineId,
  asSessionId,
  asUserId,
  type CredentialId,
  firstAdminMemberId,
  type SessionId,
  type UserId,
} from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { withPlainCommand } from '../../plain-command-scope'
import type { SessionStore } from '../../store'
import { memberFacts } from '../../store/fixtures/test-support'
import type { SessionRow } from '../../store/types'
import { saveAgentState } from '../../test-support/agent-state-body'
import { assignHostMachine } from '../../test-support/host-daemon'
import { openTestStore } from '../../test-support/open-test-store'
import { seedSessionRow } from '../../test-support/session-row-seed'
import { openAccessStopsOf } from '../sessions/access-stop-command'
import { CREDENTIAL_COMMANDS_TRPC, type CredentialsState } from './commands'
import { DurableStops } from './durable-stops'
import { CredentialHealth, standingOf } from './health'
import { CREDENTIAL_RESOURCE_KIND } from './may-use'

const BOB = asUserId('user:withdraw-bob')
const CAROL = asUserId('user:withdraw-carol')
const AT = '2026-12-04T00:00:00.000Z'

type Running = 'live' | 'working' | 'starting' | 'hibernated' | 'ended'
type Stop = 'none' | 'now' | 'at-turn-end'

let store: SessionStore
let owner: UserId

beforeEach(async () => {
  store = await openTestStore(':memory:')
  // The host machine's custodian is the first admin, who owns the shared credentials below.
  await assignHostMachine(store)
  owner = asUserId(await firstAdminMemberId(store))
  for (const id of [BOB, CAROL]) {
    await memberFacts(store).create({
      id,
      displayName: id === BOB ? 'Bob' : 'Carol',
      role: 'member',
      createdAt: AT,
      disabledAt: null,
    })
  }
})

afterEach(async () => {
  await store.close()
})

/** The state as the plain family builds it, its `health` wired as `relay.ts` wires it. */
function stateOf(callerUserId: UserId): CredentialsState {
  const health = new CredentialHealth({
    store,
    durableStops: new DurableStops({ store }),
    sessions: {
      liveSessionIds: (credentialId) => store.sessions.liveSessionIdsOnCredential(credentialId),
      standing: async (sessionId) => {
        const row = await store.sessions.getSession(sessionId)
        return row && !row.deletedAt ? standingOf(row) : 'not-running'
      },
      restartWithResume: async () => ({ ok: true }),
      restartOwed: async () => false,
      conversationMovePending: async () => false,
      inputReleased: () => {},
    },
  })
  return {
    store,
    callerUserId,
    health,
    renewal: undefined as never,
    stops: new DurableStops({ store }),
  }
}

async function credential(ownerUserId: UserId, label: string): Promise<CredentialId> {
  const record = await store.credentials.insert({
    id: asCredentialId(`cred_withdraw_${label}`),
    ownerUserId,
    type: 'anthropic.api-key',
    label,
  })
  return record.id
}

async function grant(credentialId: CredentialId, grantee: UserId, verb: 'use' | 'manage') {
  await store.grants.upsert({
    resourceKind: CREDENTIAL_RESOURCE_KIND,
    resourceId: credentialId,
    grantee,
    verb,
    owner,
    visibility: 'secret',
    createdAt: AT,
    actorKind: 'user',
    actorId: owner,
    onBehalfOf: owner,
  })
}

async function session(
  id: string,
  ownerUserId: UserId,
  credentialId: CredentialId,
  running: Running,
): Promise<SessionId> {
  const sessionId = asSessionId(id)
  const status: SessionRow['status'] =
    running === 'starting' ? 'starting' : running === 'hibernated' ? 'hibernated' : 'live'
  const phase = running === 'working' ? 'working' : running === 'ended' ? 'ended' : 'idle'
  await seedSessionRow(store, fixtureWriteScope(), {
    id: sessionId,
    ownerUserId,
    agentKind: 'claude-code',
    cwd: `/withdraw/${id}`,
    title: id,
    name: null,
    nameSource: null,
    originKind: 'spawn',
    conversationId: null,
    resumeKind: null,
    resumeValue: null,
    status,
    exitCode: null,
    spawnFailure: null,
    durableLabel: `label-${id}`,
    createdAt: AT,
    finalActivityAt: AT,
    geometry: { cols: 80, rows: 24 },
    archived: false,
    workState: null,
    machineId: asMachineId(store.hostMachine!.id),
    lastResumedAt: null,
    spawnedBy: null,
    credentialId,
  })
  await saveAgentState(store, sessionId, { phase, since: AT, nativeSubagentCount: 0 })
  return sessionId
}

async function stopOf(sessionId: SessionId): Promise<Stop> {
  const open = await openAccessStopsOf(store, { sessionId, machineId: store.hostMachine!.id })
  if (open.length === 0) return 'none'
  expect(open).toHaveLength(1)
  return open[0]!.mode
}

describe('credentials.unshare: the sessions a taken-back grant stops', () => {
  it('stops at once, its turn cut, each running session the grant carried, and nothing else', async () => {
    const key = await credential(owner, 'work')
    const other = await credential(owner, 'other')
    await grant(key, BOB, 'use')
    await grant(key, CAROL, 'use')
    await grant(other, BOB, 'use')
    const table: [string, UserId, CredentialId, Running, Stop][] = [
      ['ses_bob_idle', BOB, key, 'live', 'now'],
      ['ses_bob_working', BOB, key, 'working', 'now'],
      ['ses_bob_starting', BOB, key, 'starting', 'now'],
      ['ses_bob_hibernated', BOB, key, 'hibernated', 'none'],
      // Its process ended and its exit is not reported yet: the row still says it runs, and the
      // stop finds nothing left to stop.
      ['ses_bob_ended', BOB, key, 'ended', 'now'],
      ['ses_bob_other_key', BOB, other, 'live', 'none'],
      ['ses_owner', owner, key, 'working', 'none'],
      ['ses_carol', CAROL, key, 'live', 'none'],
    ]
    for (const [id, who, on, running] of table) await session(id, who, on, running)
    const answer = await withPlainCommand(
      'credentials.unshare',
      async () =>
        await CREDENTIAL_COMMANDS_TRPC.unshare.handler(stateOf(owner), {
          credentialId: key,
          grantee: { userId: BOB },
          verb: 'use',
        }),
    )
    expect(answer).toEqual({ ok: true, removed: true })
    const stops = Object.fromEntries(
      await Promise.all(table.map(async ([id]) => [id, await stopOf(asSessionId(id))] as const)),
    )
    expect(stops).toEqual(Object.fromEntries(table.map(([id, , , , stop]) => [id, stop])))
  })

  it('an unshare that leaves the grant to use (manage only, or nothing to take) stops nothing', async () => {
    const key = await credential(owner, 'work')
    await grant(key, BOB, 'use')
    await grant(key, BOB, 'manage')
    const bobs = await session('ses_bob', BOB, key, 'working')
    const manageOnly = await withPlainCommand(
      'credentials.unshare',
      async () =>
        await CREDENTIAL_COMMANDS_TRPC.unshare.handler(stateOf(owner), {
          credentialId: key,
          grantee: { userId: BOB },
          verb: 'manage',
        }),
    )
    expect(manageOnly).toEqual({ ok: true, removed: true })
    const nothing = await withPlainCommand(
      'credentials.unshare',
      async () =>
        await CREDENTIAL_COMMANDS_TRPC.unshare.handler(stateOf(owner), {
          credentialId: key,
          grantee: { userId: CAROL },
          verb: 'use',
        }),
    )
    expect(nothing).toEqual({ ok: true, removed: false })
    expect(await stopOf(bobs)).toBe('none')
  })
})

describe('credentials.disallowMachine: the sessions a withdrawn machine stops', () => {
  it('stops each running session on it there at the end of its turn', async () => {
    // Bob's own key, sent by him to the host machine he does not look after.
    const key = await credential(BOB, 'bobs')
    await store.credentials.allowMachine(key, asMachineId(store.hostMachine!.id), BOB)
    const table: [string, UserId, CredentialId, Running, Stop][] = [
      ['ses_bob_idle', BOB, key, 'live', 'at-turn-end'],
      ['ses_bob_working', BOB, key, 'working', 'at-turn-end'],
      ['ses_bob_hibernated', BOB, key, 'hibernated', 'none'],
    ]
    for (const [id, who, on, running] of table) await session(id, who, on, running)
    await withPlainCommand(
      'credentials.disallowMachine',
      async () =>
        await CREDENTIAL_COMMANDS_TRPC.disallowMachine.handler(stateOf(BOB), {
          credentialId: key,
          machineId: asMachineId(store.hostMachine!.id),
        }),
    )
    const stops = Object.fromEntries(
      await Promise.all(table.map(async ([id]) => [id, await stopOf(asSessionId(id))] as const)),
    )
    expect(stops).toEqual(Object.fromEntries(table.map(([id, , , , stop]) => [id, stop])))
  })
})
