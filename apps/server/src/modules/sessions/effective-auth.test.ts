/**
 * WHAT THE HARNESS SAID AGAINST WHAT WAS CHOSEN (credential management §9
 * "Launching", epic plan Task 10, acceptance 5 and 7). Fingerprints and
 * addresses below are obviously fake.
 */

import { asCredentialId, asMachineId, asUserId, type SessionId } from '@podium/model'
import type { MachineReportBody } from '@podium/protocol/daemon'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from '../../relay'
import type { SessionStore } from '../../store'
import { attachHostDaemon } from '../../test-support/host-daemon'
import { reportHandshake, reportToServer } from '../../test-support/machine-reports'
import { openTestStore } from '../../test-support/open-test-store'
import { seedRows } from '../../test-support/seed-rows'
import { seedSessionRow } from '../../test-support/session-row-seed'
import type { ChosenCredential, SessionAuthReport } from './effective-auth'

const KEY = {
  credentialId: asCredentialId('cred_00000000-0000-4000-8000-00000000000a'),
  type: 'anthropic.api-key',
  identity: { fingerprint: 'fp-key-chosen' },
}
const LOGIN = {
  credentialId: asCredentialId('cred_00000000-0000-4000-8000-00000000000b'),
  type: 'anthropic.claude-login',
  identity: { fingerprint: 'fp-login-chosen', email: 'chosen@example.invalid' },
}

const MACHINE = asMachineId('auth-report-machine')
const open: Array<{ reg: SessionRegistry; store: SessionStore }> = []

afterEach(async () => {
  for (const { reg, store } of open.splice(0)) {
    await reg.dispose()
    await store.close()
  }
})

async function fixture(chosen: ChosenCredential | null = null) {
  const store = await openTestStore(':memory:', MACHINE)
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  open.push({ reg, store })
  await attachHostDaemon(reg, () => {})
  const machineId = store.hostMachine!.id
  if (chosen) {
    const ownerUserId = asUserId((await store.users.earliestAdmin())!.id)
    await seedRows(store, () =>
      store.credentials.insert({
        id: chosen.credentialId,
        ownerUserId,
        label: 'Chosen sign-in',
        type: chosen.type,
        identity: chosen.identity,
      }),
    )
  }
  const { sessionId } = await reg.modules.sessions.createSession({ agentKind: 'shell', cwd: '/a' })
  await reg.gateway.routeDaemonFrame(machineId, {
    type: 'bind',
    sessionId,
    cmd: 'bash',
    cwd: '/a',
    agentKind: 'shell',
    geometry: { cols: 80, rows: 24 },
  })
  // A delayed reading remains true when the session exited before it arrived. All judgement
  // cases also prove loads:any applies to an unloaded session without keeping it resident.
  await reg.gateway.routeDaemonFrame(machineId, { type: 'agentExit', sessionId, code: 0 })
  reg.modules.sessions.residency.sweep()
  expect(reg.modules.sessions.sessions.has(sessionId as SessionId)).toBe(false)
  if (chosen) {
    const row = (await store.sessions.getSession(sessionId))!
    await seedRows(store, () =>
      seedSessionRow(store, fixtureWriteScope(), {
        ...row,
        credentialId: chosen.credentialId,
      }),
    )
  }
  return { reg, store, machineId, sessionId }
}

/** The existing judgement cases run through the production report definition and transaction. */
async function judgeReportedAuth(report: SessionAuthReport, chosen: ChosenCredential | null) {
  const f = await fixture(chosen)
  expect(
    await reportToServer(f.reg, f.machineId, 'sessionAuth', {
      sessionId: f.sessionId,
      ...report,
    }),
  ).toBeUndefined()
  const row = (await f.store.sessions.getSession(f.sessionId))!
  expect(f.reg.modules.sessions.sessions.has(f.sessionId as SessionId)).toBe(false)
  expect(row.status).toBe('exited')
  return {
    effectiveAuth: row.effectiveAuth,
    ...(row.credentialMismatch ? { credentialMismatch: row.credentialMismatch } : {}),
  }
}

describe('sessionAuth report judgement (3, 5)', () => {
  it('an API key the harness read as delivered: the chosen fingerprint, no mismatch', async () => {
    expect(
      await judgeReportedAuth(
        { method: 'api-key', source: 'ANTHROPIC_API_KEY', delivered: true },
        KEY,
      ),
    ).toEqual({ effectiveAuth: { method: 'api-key', fingerprint: 'fp-key-chosen' } })
  })

  it('a subscription answer for an API-key choice is a mismatch with both identities', async () => {
    const judged = await judgeReportedAuth(
      {
        method: 'subscription',
        identity: { email: 'other@example.invalid', fingerprint: 'fp-other' },
      },
      KEY,
    )
    expect(judged).toEqual({
      effectiveAuth: {
        method: 'subscription',
        fingerprint: 'fp-other',
        email: 'other@example.invalid',
      },
      credentialMismatch: {
        chosen: { credentialId: KEY.credentialId, method: 'api-key', fingerprint: 'fp-key-chosen' },
        reported: {
          method: 'subscription',
          fingerprint: 'fp-other',
          email: 'other@example.invalid',
        },
      },
    })
  })

  it('a key that was not the delivered value is a mismatch, though the method agrees', async () => {
    const judged = await judgeReportedAuth(
      { method: 'api-key', source: 'ANTHROPIC_API_KEY', delivered: false },
      KEY,
    )
    expect(judged.effectiveAuth).toEqual({ method: 'api-key' })
    expect(judged.credentialMismatch?.chosen.credentialId).toBe(KEY.credentialId)
  })

  it('a login on another account is a mismatch; the same account is not', async () => {
    expect(
      (
        await judgeReportedAuth(
          { method: 'subscription', identity: { email: 'x@example.invalid', fingerprint: 'fp-x' } },
          LOGIN,
        )
      ).credentialMismatch,
    ).toEqual({
      chosen: {
        credentialId: LOGIN.credentialId,
        method: 'subscription',
        fingerprint: 'fp-login-chosen',
        email: 'chosen@example.invalid',
      },
      reported: { method: 'subscription', fingerprint: 'fp-x', email: 'x@example.invalid' },
    })
    expect(
      await judgeReportedAuth(
        {
          method: 'subscription',
          identity: { email: 'chosen@example.invalid', fingerprint: 'fp-login-chosen' },
        },
        LOGIN,
      ),
    ).toEqual({
      effectiveAuth: {
        method: 'subscription',
        fingerprint: 'fp-login-chosen',
        email: 'chosen@example.invalid',
      },
    })
  })

  it('a harness that cannot say is `unknown` and never a mismatch', async () => {
    expect(await judgeReportedAuth({ method: 'unknown' }, KEY)).toEqual({
      effectiveAuth: { method: 'unknown' },
    })
  })

  it("no credential chosen (the harness's own login) is never a mismatch", async () => {
    expect(
      await judgeReportedAuth(
        {
          method: 'subscription',
          identity: { email: 'own@example.invalid', fingerprint: 'fp-own' },
        },
        null,
      ),
    ).toEqual({
      effectiveAuth: {
        method: 'subscription',
        fingerprint: 'fp-own',
        email: 'own@example.invalid',
      },
    })
  })

  it('a repeated batch and an unchanged reading at a new number write the row once (3)', async () => {
    const f = await fixture(KEY)
    await reportHandshake(f.reg, f.machineId)
    const head = await f.store.machineReports.heads(f.machineId, Date.now())
    const body: MachineReportBody<'sessionAuth'> = {
      sessionId: f.sessionId,
      method: 'api-key',
      delivered: true,
    }
    const batch = {
      type: 'machineReports' as const,
      epoch: head.epoch,
      items: [{ seq: head.savedThrough + 1, kind: 'sessionAuth', body }],
    }
    const writes = vi.spyOn(f.store.sessions, 'updateColumns')
    await f.reg.gateway.routeDaemonFrame(f.machineId, batch)
    await f.reg.machineReports.settled()
    expect(writes).toHaveBeenCalledTimes(1)
    await f.reg.gateway.routeDaemonFrame(f.machineId, batch)
    await f.reg.machineReports.settled()
    await f.reg.gateway.routeDaemonFrame(f.machineId, {
      ...batch,
      items: [{ ...batch.items[0]!, seq: head.savedThrough + 2 }],
    })
    await f.reg.machineReports.settled()
    expect(writes).toHaveBeenCalledTimes(1)
    expect(f.reg.machineReports.counters().kinds.sessionAuth?.repeated).toBe(1)
    expect((await f.store.sessions.getSession(f.sessionId))!.effectiveAuth).toEqual({
      method: 'api-key',
      fingerprint: 'fp-key-chosen',
    })
  })

  it('refuses another machine as not-yours without a row write (5)', async () => {
    const f = await fixture(KEY)
    const other = asMachineId('auth-report-other')
    await f.store.machines.upsertMachine({
      id: other,
      name: 'other',
      hostname: 'other',
      tokenHash: 'other-token-hash',
      ownerUserId: asUserId((await f.store.users.earliestAdmin())!.id),
      assignment: { server: false, agentExecution: true },
    })
    const writes = vi.spyOn(f.store.sessions, 'updateColumns')
    expect(
      await reportToServer(f.reg, other, 'sessionAuth', {
        sessionId: f.sessionId,
        method: 'subscription',
        identity: { fingerprint: 'fp-forged' },
      }),
    ).toBe('not-yours')
    expect(writes).not.toHaveBeenCalled()
    expect(
      (await f.store.sessions.getSession(f.sessionId))!.effectiveAuth ?? undefined,
    ).toBeUndefined()
  })
})
