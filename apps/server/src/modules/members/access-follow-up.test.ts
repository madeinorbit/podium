/**
 * THE MEMBER ACCESS FOLLOW-UP (POD-7850; POD-7880).
 *
 * The real job kind on a background worker's lane, with no modules and no machine link: what it
 * leaves behind is saved stops (`session.park` commands with a `stop` part), removed credentials
 * and pending placements, each with its removal's machine command (POD-8075). `durable-stops.test.ts` holds the stops' rules; the hand-over to a
 * machine that reconnects to another process is `member-access-follow-up.core-process.bun.test.ts`.
 */
import {
  asCredentialId,
  asMachineId,
  asSessionId,
  asUserId,
  newAssistantConnectionId,
} from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionStore } from '../../store'
import { memberFacts } from '../../store/fixtures/test-support'
import { assignHostMachine } from '../../test-support/host-daemon'
import {
  composedJobStore,
  crashBetweenEffectAndFinish,
  runJobNow,
  runJobTwice,
} from '../../test-support/jobs'
import { openTestStore } from '../../test-support/open-test-store'
import { expectReactionsSettle } from '../../test-support/reactions'
import { testRecordWritingStores } from '../../test-support/record-writing-stores'
import { seedSessionRow } from '../../test-support/session-row-seed'
import { countStatements, expectConstantStatements } from '../../test-support/statement-count'
import { ASSISTANT_CONNECTION_RECHECK } from '../assistant-connections/recheck-refs'
import { insertCredentialWithSecret } from '../credentials/vault'
import { createJobKinds } from '../jobs/kinds'
import { openAccessStopsOf } from '../sessions/access-stop-command'
import { MEMBER_ACCESS_FOLLOW_UP } from './access-follow-up'
import { memberAccessFollowUp } from './access-follow-up-job'

const MEMBER = asUserId('member-follow-up')
const SESSION = asSessionId('session-member-follow-up')
const CREDENTIAL = asCredentialId('credential-member-follow-up')
/** The home Podium made for the credential on the host machine. */
const HOME = 'cred_member-follow-up:claude-code'

let store: SessionStore
const stores: SessionStore[] = []

/** A fresh store with the member in it, made the one the helpers below use. */
async function freshStore(): Promise<SessionStore> {
  store = await openTestStore(':memory:')
  stores.push(store)
  // A stop is a command for the session's machine, which must be known.
  await assignHostMachine(store)
  await memberFacts(store).create({
    id: MEMBER,
    displayName: 'Member',
    role: 'member',
    createdAt: '2026-12-01T00:00:00.000Z',
    disabledAt: null,
  })
  return store
}

beforeEach(async () => {
  await freshStore()
})

afterEach(async () => {
  vi.restoreAllMocks()
  for (const open of stores.splice(0)) await open.close()
})

const target = () => ({
  kind: MEMBER_ACCESS_FOLLOW_UP.kind,
  workspace: store.workspaceId,
  key: MEMBER,
})
const job = () => store.database.jobs.get(store.workspaceId, MEMBER_ACCESS_FOLLOW_UP.kind, MEMBER)

/**
 * Compose the store as the background worker composes a job's store: a ledger, so a removal's
 * machine command writes its record (POD-8075). Only where a placement is removed: the
 * statement counts below measure the job on the bare store.
 */
async function composeAsWorker(): Promise<void> {
  await testRecordWritingStores(store.database, {
    now: Date.now,
    effectExecutors: { get: () => undefined },
  }).store(store.workspaceId)
}

/** A running session row of `owner` on the store's host machine. */
async function runningSession(
  id: string,
  owner: string,
  credentialId?: ReturnType<typeof asCredentialId>,
) {
  await seedSessionRow(store, fixtureWriteScope(), {
    id: asSessionId(id),
    ownerUserId: asUserId(owner),
    agentKind: 'claude-code',
    cwd: `/follow-up/${id}`,
    title: id,
    name: null,
    nameSource: null,
    originKind: 'spawn',
    conversationId: null,
    resumeKind: null,
    resumeValue: null,
    status: 'live',
    exitCode: null,
    spawnFailure: null,
    durableLabel: `label-${id}`,
    createdAt: '2026-12-04T00:00:00.000Z',
    finalActivityAt: '2026-12-04T00:00:00.000Z',
    geometry: { cols: 80, rows: 24 },
    archived: false,
    workState: null,
    machineId: asMachineId(store.hostMachine!.id),
    lastResumedAt: null,
    spawnedBy: null,
    ...(credentialId ? { credentialId } : {}),
  })
}

/** The member's credential and running session; the real job kind, on its worker lane. */
async function fixture() {
  await insertCredentialWithSecret(
    store,
    {
      id: CREDENTIAL,
      ownerUserId: MEMBER,
      type: 'anthropic-api-key',
      label: 'Test credential',
    },
    'fake-member-secret',
  )
  // On no credential: a re-enable judges the session again, and the stub credential would fail.
  await runningSession(SESSION, MEMBER)
  const kinds = createJobKinds()
  kinds.define({ ...memberAccessFollowUp, holdMs: 500 })
  const stops = async () =>
    await openAccessStopsOf(store, { sessionId: SESSION, machineId: store.hostMachine!.id })
  return {
    kinds,
    stops,
    snapshot: async () => ({
      credential: await store.credentials.get(CREDENTIAL),
      secret: await store.credentials.latestSecret(CREDENTIAL),
      audit: await store.settingsAudit.list(),
      stops: (await stops()).map((stop) => ({ for: stop.for, mode: stop.mode })),
    }),
  }
}

describe('member access follow-up transaction', () => {
  it.each([
    'disabled',
    'removed',
    'enabled',
  ] as const)('saves %s with its job, and rolls both back', async (reason) => {
    const facts = memberFacts(store)
    if (reason === 'enabled') {
      await facts.disable(MEMBER)
      await runJobNow(store.database, (await fixture()).kinds, target())
    }
    const before = await store.users.accessState(MEMBER)
    const change = () =>
      reason === 'removed'
        ? facts.removeMember(MEMBER, MEMBER)
        : reason === 'disabled'
          ? facts.disable(MEMBER)
          : facts.enable(MEMBER)
    await expect(
      store.transact(async () => {
        await change()
        expect(await job()).toMatchObject({ key: MEMBER, payloadJson: null, lane: 'worker' })
        throw new Error('rollback access')
      }),
    ).rejects.toThrow('rollback access')
    expect(await store.users.accessState(MEMBER)).toBe(before)
    expect(await job()).toBeUndefined()
    await change()
    expect(await job()).toMatchObject({ key: MEMBER, payloadJson: null, lane: 'worker' })
  })

  it('schedules nothing for a role or profile change', async () => {
    await memberFacts(store).setRole(MEMBER, 'admin')
    await memberFacts(store).writeProfile(MEMBER, 'New name', null)
    expect(await job()).toBeUndefined()
  })

  it('adds one scheduling statement at 5 and 200 members, on either engine', async () => {
    await expectConstantStatements(
      {
        name: 'one access follow-up schedule',
        setup: async (size) => {
          for (let i = 0; i < size; i++) {
            await memberFacts(store).create({
              id: asUserId(`unrelated-${size}-${i}`),
              displayName: 'Other member',
              role: 'member',
              createdAt: '2026-12-01T00:00:00.000Z',
              disabledAt: null,
            })
          }
          await memberFacts(store).enable(MEMBER)
          return store
        },
        target: (s) => s,
        run: () => memberFacts(store).disable(MEMBER),
        count: async (s, run) => {
          const tally = await countStatements(s, run)
          const schedules = [...tally.byQuery].filter(([sql]) =>
            /insert into ["`]?jobs["`]?/i.test(sql),
          )
          return {
            result: tally.result,
            statements: schedules.reduce((n, [, count]) => n + count, 0),
            byQuery: new Map(schedules),
          }
        },
      },
      1,
    )
  })
})

describe('current state and recovery', () => {
  it('runs on a worker with no modules: a removal stops now and removes the credentials', async () => {
    const f = await fixture()
    await composeAsWorker()
    const machineId = asMachineId(store.hostMachine!.id)
    await store.credentials.recordPlacement({
      credentialId: CREDENTIAL,
      machineId,
      kind: 'home',
      homeId: HOME,
    })
    await memberFacts(store).removeMember(MEMBER, MEMBER)
    expect((await runJobNow(store.database, f.kinds, target()))?.outcome).toBe('done')
    expect(await job()).toBeUndefined()
    expect(await f.stops()).toEqual([
      expect.objectContaining({ for: { member: MEMBER }, mode: 'now' }),
    ])
    expect(await store.credentials.get(CREDENTIAL)).toMatchObject({ status: 'revoked' })
    expect(await store.credentials.latestSecret(CREDENTIAL)).toBeNull()
    // No link here: the placement's removal is a command that waits for its machine (POD-8075).
    expect((await store.credentials.listPlacements(CREDENTIAL))[0]?.state).toBe('removal-pending')
    const removals = await store.machineCommands.openOfKind(machineId, 'home.remove')
    expect(removals).toEqual([
      expect.objectContaining({
        id: `effect:home-remove:${CREDENTIAL}:1:${machineId}`,
        partition: `home:${machineId}:${HOME}`,
      }),
    ])
    expect(await store.machineCommands.get(removals[0]?.id as string)).toMatchObject({
      onBehalfOf: MEMBER,
      sentAt: null,
    })
  })

  it('finishes once with no machine connected: no retry while the machine is offline', async () => {
    const f = await fixture()
    await memberFacts(store).disable(MEMBER)
    expect((await runJobNow(store.database, f.kinds, target()))?.outcome).toBe('done')
    expect(await job()).toBeUndefined()
    expect(await f.stops()).toEqual([expect.objectContaining({ mode: 'at-turn-end' })])
  })

  it('keeps failed credential cleanup owed while still stopping the removed member sessions', async () => {
    const f = await fixture()
    await composeAsWorker()
    const machineId = asMachineId(store.hostMachine!.id)
    await store.credentials.recordPlacement({
      credentialId: CREDENTIAL,
      machineId,
      kind: 'home',
      homeId: HOME,
    })
    vi.spyOn(store.credentials, 'listPlacements').mockRejectedValueOnce(
      new Error('interrupted after revocation'),
    )
    await memberFacts(store).removeMember(MEMBER, MEMBER)
    expect((await runJobNow(store.database, f.kinds, target()))?.outcome).toBe('failed')
    expect(await job()).toMatchObject({ attempt: 1, holder: null })
    expect(await store.credentials.get(CREDENTIAL)).toMatchObject({ status: 'revoked' })
    expect(await f.stops()).toHaveLength(1)
    expect((await store.credentials.listPlacements(CREDENTIAL))[0]?.state).toBe('present')
    const audit = await store.settingsAudit.list()

    expect((await runJobNow(store.database, f.kinds, target()))?.outcome).toBe('done')
    expect(await job()).toBeUndefined()
    expect((await store.credentials.listPlacements(CREDENTIAL))[0]?.state).toBe('removal-pending')
    expect(await store.machineCommands.openOfKind(machineId, 'home.remove')).toHaveLength(1)
    expect(await store.settingsAudit.list()).toEqual(audit)
    expect(await f.stops()).toHaveLength(1)
  })

  it('disabling then enabling coalesces to one run, without stopping a session', async () => {
    const f = await fixture()
    await memberFacts(store).disable(MEMBER)
    await memberFacts(store).enable(MEMBER)
    expect(
      await store.database.jobs.ofKind(store.workspaceId, MEMBER_ACCESS_FOLLOW_UP.kind),
    ).toHaveLength(1)
    const result = await runJobNow(store.database, f.kinds, target())
    expect(result?.outcome).toBe('done')
    expect(await f.stops()).toEqual([])
    expect(await job()).toBeUndefined()
    await expectReactionsSettle(store)
  })

  it("a disable asks again about what the member's assistants sent, and keeps them connected (POD-9295)", async () => {
    const { kinds } = await fixture()
    const connection = newAssistantConnectionId()
    await store.assistantConnections.insert({
      id: connection,
      memberId: MEMBER,
      clientId: 'https://assistant.example/client.json',
      clientName: 'ChatGPT',
      nickname: null,
      defaults: { machineId: null, agent: null, model: null, effort: null },
      repos: null,
      agentProfileId: null,
      createdAt: '2026-12-01T00:00:00.000Z',
      lastUsedAt: null,
      revokedAt: null,
      allTasks: true,
      pausedAt: null,
      legacyHome: null,
    })
    await memberFacts(store).disable(MEMBER)
    await runJobNow(store.database, kinds, target())
    const { jobs } = store.database
    expect(
      (await jobs.ofKind(store.workspaceId, ASSISTANT_CONNECTION_RECHECK.kind)).map((j) => j.key),
    ).toEqual([connection])
    expect((await store.assistantConnections.get(connection))?.revokedAt).toBeNull()
  })

  it('re-enabling cancels a disable stop that waits for the turn', async () => {
    const f = await fixture()
    await memberFacts(store).disable(MEMBER)
    await runJobNow(store.database, f.kinds, target())
    const [waiting] = await f.stops()
    expect(waiting?.mode).toBe('at-turn-end')
    await memberFacts(store).enable(MEMBER)
    await runJobNow(store.database, f.kinds, target())
    expect(await f.stops()).toEqual([])
    expect((await store.machineCommands.get(waiting!.commandId))?.state).toBe('cancelled')
    expect(await job()).toBeUndefined()
  })

  it.each(['removed', 'disabled', 'enabled'] as const)('%s is safe to run twice', async (state) => {
    const f = await fixture()
    if (state === 'removed') await memberFacts(store).removeMember(MEMBER, MEMBER)
    else {
      await memberFacts(store).disable(MEMBER)
      if (state === 'enabled') await memberFacts(store).enable(MEMBER)
    }
    await runJobNow(store.database, f.kinds, target())
    const once = await f.snapshot()
    const results = await runJobTwice(store.database, f.kinds, target())
    expect(await f.snapshot()).toEqual(once)
    for (const result of results) expect(result?.outcome).toBe('done')
    expect(await job()).toBeUndefined()
    if (state === 'removed') {
      expect(await store.credentials.latestSecret(CREDENTIAL)).toBeNull()
      expect(await store.credentials.get(CREDENTIAL)).toMatchObject({ status: 'revoked' })
      expect(once.stops).toEqual([{ for: { member: MEMBER }, mode: 'now' }])
    } else if (state === 'disabled') {
      expect(await store.credentials.latestSecret(CREDENTIAL)).not.toBeNull()
      expect(once.stops).toEqual([{ for: { member: MEMBER }, mode: 'at-turn-end' }])
    } else expect(once.stops).toEqual([])
    await expectReactionsSettle(store)
  })

  it('replays a disabled follow-up after the effect and before the finish, stopping once', async () => {
    const f = await fixture()
    await memberFacts(store).disable(MEMBER)
    await crashBetweenEffectAndFinish(store.database, f.kinds, target())
    expect(await f.stops()).toHaveLength(1)
    expect(await job()).toBeUndefined()
  })
})

/**
 * THE FOLLOW-UP'S STATEMENTS DO NOT GROW WITH THE WORKSPACE: other members' running sessions (on
 * no key) come in the one listing of running sessions and are judged by nobody. Each size runs on
 * a store of its own, with 5 and 200 other members, each with one running session.
 */
describe('statement counts', () => {
  type Fixture = Awaited<ReturnType<typeof fixture>>
  const pin = (name: string, change: (f: Fixture) => Promise<unknown>) => ({
    name,
    setup: async (size: number): Promise<Fixture> => {
      await freshStore()
      const f = await fixture()
      for (let i = 0; i < size; i++) {
        const id = `unrelated-${size}-${i}`
        await memberFacts(store).create({
          id: asUserId(id),
          displayName: 'Other member',
          role: 'member',
          createdAt: '2026-12-01T00:00:00.000Z',
          disabledAt: null,
        })
        await runningSession(`session-${id}`, id)
      }
      await change(f)
      // The run is counted as the worker makes it: its store composed before the job starts.
      await composedJobStore(store.database, store.workspaceId)
      await store.effectsSettled()
      return f
    },
    target: () => store,
    run: async (f: Fixture) => {
      const result = await runJobNow(store.database, f.kinds, target())
      // The commit's delivery to its subscribers reads the session after it: count it here.
      await store.effectsSettled()
      return result
    },
    check: async (result: unknown) => {
      expect((result as { outcome?: string } | undefined)?.outcome).toBe('done')
    },
  })

  it('a disable', async () => {
    await expectConstantStatements(
      pin('member disable follow-up', () => memberFacts(store).disable(MEMBER)),
      // POD-7907: an access stop is never refused for a full backlog, so its creation no longer
      // counts the machine's waiting commands: 15 -> 14.
      // POD-9189: counted with the change log attached, as in production: 14 -> 24.
      // POD-9295: the member's connected assistants, one read: 24 -> 25.
      25,
    )
  })

  it('a re-enable', async () => {
    await expectConstantStatements(
      pin('member re-enable follow-up', async (f) => {
        await memberFacts(store).disable(MEMBER)
        await runJobNow(store.database, f.kinds, target())
        await memberFacts(store).enable(MEMBER)
      }),
      // POD-8267 (statement diff against 94880b17f59, at c67725f614): the disable, its run and
      // the re-enable read one more session row, the session's queued input and one more of
      // its machine commands: 15 -> 18.
      // POD-9189: counted with the change log attached, as in production: 18 -> 28.
      28,
    )
  })

  it('a removal', async () => {
    await expectConstantStatements(
      pin('member removal follow-up', () => memberFacts(store).removeMember(MEMBER, MEMBER)),
      // POD-7907: the access stop skips the backlog count: 26 -> 25.
      // POD-8267 (statement diff against 94880b17f59, at c67725f614): the removal deletes one
      // job row by kind and key: 25 -> 26.
      // POD-9189: counted with the change log attached, as in production: 26 -> 40.
      // POD-9275: the member's connected assistants, one read: 40 -> 41.
      // POD-9333: the member's cloud sandboxes, their saves and the starts waiting for one: 41 -> 44.
      44,
    )
  })
})
