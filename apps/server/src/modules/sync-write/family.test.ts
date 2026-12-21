import { memberFacts } from '../../store/fixtures/test-support'
import { reportFoundConversations } from '../../test-support/machine-reports'
import { runStarted } from '../../test-support/session-run'
/**
 * THE SYNC FAMILY BUILDER AND ITS FIRST FAMILIES (POD-6412, plan Task 16).
 *
 * Through the registry the server actually composes: agent profiles (a
 * generic record kind since POD-6676), conversations, read positions and the instance settings tier. Each write
 * arrives through `submit` with its provenance and a receipt; a replay answers
 * the recorded result and runs nothing; the target check refuses before the
 * handler; a handler's own refusal carries its message; and the old routes are
 * either thin adapters (shipped clients still call them) or gone.
 */

import { asUserId, type UserId } from '@podium/model'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type CommandPrincipal, userCommandPrincipal } from '../../command-principal'
import { appRouter } from '../../router'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { disposeOracles, makeOracle, type Oracle } from '../sessions/oracle-support'
import { FAMILY_COMMAND_NAMES } from './family-commands'
import { appliedReply, envelope, expectAppliedOnPath, rowsOf, submit } from './outbox-test-support'

afterEach(() => disposeOracles())

const routerRecord = (name: string): Record<string, unknown> =>
  (appRouter as unknown as { _def: { record: Record<string, Record<string, unknown>> } })._def
    .record[name] ?? {}

/** A device-minted profile id per name, stable within a test. */
const profileId = (name: string) =>
  `agp_00000000-0000-4000-8000-${Buffer.from(name).toString('hex').padEnd(12, '0').slice(0, 12)}`

/** `records.agentProfile.create`'s input (POD-6676). */
const profileCreate = (name: string) => ({
  id: profileId(name),
  fields: {
    name,
    candidates: [{ harness: 'claude-code' as const, model: 'auto', effort: 'high' }],
  },
})

/** A member account that exists, so its role is read live. */
async function member(o: Oracle, id = 'usr_member_6412'): Promise<UserId> {
  const user = asUserId(id)
  await memberFacts(o.store).create({
    id: user,
    displayName: 'Member',
    email: null,
    role: 'member',
    createdAt: new Date().toISOString(),
    disabledAt: null,
  })
  return user
}

const submitAs = async (o: Oracle, principal: CommandPrincipal, command: string, input: unknown) =>
  await o.reg.services.syncWrite.submit(
    envelope(command, input, `mut_${command}_${Math.random()}`),
    principal,
    'trpc',
  )

describe('the sync families on the entry point', () => {
  it('the composed registry holds every family command', async () => {
    const o = await makeOracle()
    const names = o.reg.services.syncWrite.registry.names()
    for (const name of FAMILY_COMMAND_NAMES) expect(names, name).toContain(name)
  })

  it('records.agentProfile.create applies once with a receipt and its change entry', async () => {
    const o = await makeOracle()
    const { rows } = await expectAppliedOnPath(
      o,
      envelope('records.agentProfile.create', profileCreate('critique'), 'mut_profile_create'),
      // A profile is a synced record (POD-6676): its row reaches the log.
      { writes: true },
    )
    expect(rows.map((row) => [row.entity, row.entityId])).toEqual([
      ['agentProfile', profileId('critique')],
    ])
    expect((await o.call.agentProfiles.list({})).map((p) => p.name)).toContain('critique')
  })

  it("a handler's own refusal is a rejected reply that carries its message", async () => {
    const o = await makeOracle()
    appliedReply(
      await submit(o, envelope('records.agentProfile.create', profileCreate('dup'), 'mut_dup_1')),
    )

    const reply = await submit(
      o,
      envelope(
        'records.agentProfile.create',
        { ...profileCreate('dup'), id: 'agp_00000000-0000-4000-8000-0000000000d2' },
        'mut_dup_2',
      ),
    )
    expect(reply).toEqual({
      outcome: 'rejected',
      refusal: {
        kind: 'invalid',
        message: "a profile named 'dup' already exists — use `podium profile update dup`",
      },
    })
  })

  it('the target check refuses a member before the handler, with no message', async () => {
    const o = await makeOracle()
    const user = await member(o)
    const create = vi.spyOn(o.reg.services.agentProfiles, 'createRecord')

    const reply = await submitAs(
      o,
      userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, user, 'member'),
      'records.agentProfile.create',
      profileCreate('nope'),
    )
    expect(reply).toMatchObject({ outcome: 'rejected', refusal: { kind: 'unauthorized' } })
    expect(create).not.toHaveBeenCalled()
  })

  it('conversations.setMeta writes the conversation row with provenance', async () => {
    const o = await makeOracle()
    const machineId = o.store.hostMachine!.id
    await reportFoundConversations(o.reg, machineId, {
      conversations: [{ id: 'conv-6412', agentKind: 'claude-code', providerId: 'p' } as never],
      diagnostics: [],
    })
    // A conversation is readable through the session that owns it.
    const { sessionId } = await o.reg.live.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/owned-conversation',
    })
    await runStarted(o.reg, sessionId)
    await o.reg.gateway.routeDaemonFrame(machineId, {
      type: 'sessionResumeRef',
      sessionId,
      resume: { kind: 'claude-session', value: 'conv-6412' },
    })
    await o.reg.live.sessions.flushBroadcasts()
    const { rows } = await expectAppliedOnPath(
      o,
      envelope('conversations.setMeta', { id: 'conv-6412', name: 'Renamed' }, 'mut_conv_meta'),
      { writes: true },
    )
    expect(rows.map((row) => [row.entity, row.entityId])).toEqual([['conversation', 'conv-6412']])
  })

  it('a conversation the reader cannot see is not found, and nothing is written', async () => {
    const o = await makeOracle()
    const reply = await submit(
      o,
      envelope('conversations.setMeta', { id: 'conv-missing', name: 'x' }, 'mut_conv_missing'),
    )
    expect(reply).toEqual({
      outcome: 'rejected',
      refusal: { kind: 'target-not-found', message: 'conversation not found' },
    })
    expect(await rowsOf(o, 'mut_conv_missing')).toEqual([])
  })

  // The instance settings are a synced record now (POD-6677): its edit is
  // `records.instancePreferences.edit` (`settings/instance-record.test.ts`).
})

describe('the old routes of the sync families', () => {
  it('conversations.setMeta has no route: no client ever called one', () => {
    expect(routerRecord('conversations').setMeta).toBeUndefined()
  })

  it('agent profiles have no write route: their writes are the record kind (POD-6676)', () => {
    for (const key of ['create', 'update', 'delete', 'import']) {
      expect(routerRecord('agentProfiles')[key], `agentProfiles.${key}`).toBeUndefined()
    }
  })

  it('settings.updateInstance has no route: the instance settings are a synced record (POD-6677)', () => {
    expect(routerRecord('settings').updateInstance).toBeUndefined()
  })
})
