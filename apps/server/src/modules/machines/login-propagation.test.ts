/**
 * THE LOGIN COPY (POD-8027): which copies a trigger wants (`LoginPropagationService`, stored
 * facts only, one job row per wanted copy) and the job that makes one copy (`login-copy-job.ts`),
 * run by a real job runner with its two machine queries answered by a fake. The fake plays the
 * machine query service as seen from the background worker: every refusal of the closed list can
 * be the answer. Every token is obviously fake.
 */
import { asMachineId, asUserId, type MachineId, type UserId } from '@podium/model'
import type { AnyMachineQueryKind, PortableCredentialBundle } from '@podium/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionStore } from '../../store'
import { captureLogs } from '../../test-support/capture-logs'
import { openTestStore } from '../../test-support/open-test-store'
import { createJobKinds } from '../jobs/kinds'
import { JobRunner } from '../jobs/runner'
import { MachineQueryRefused } from '../machine-queries/refusal'
import type { MachineQueryService } from '../machine-queries/service'
import {
  defineLoginCopyJob,
  LOGIN_COPY,
  LOGIN_COPY_HOLD_MS,
  LOGIN_TRANSFER_MAX_AGE_MS,
  loginCopyKey,
} from './login-copy-job'
import { LoginPropagationService } from './login-propagation'

const owner = asUserId('user:owner')
const other = asUserId('user:other')
const SECRET = 'FAKE-secret-refresh'
const bundle: PortableCredentialBundle = {
  kind: 'codex',
  contentBase64: Buffer.from(
    JSON.stringify({ tokens: { access_token: 'FAKE-secret-access', refresh_token: SECRET } }),
  ).toString('base64'),
}

function inventory(login: 'in' | 'out', fingerprint?: string) {
  return {
    os: 'linux',
    arch: 'x64',
    podiumVersion: 'test',
    agents: [
      {
        kind: 'codex',
        installed: true,
        login: {
          state: login,
          ...(fingerprint ? { identity: { fingerprint, providerAccountId: 'acct' } } : {}),
        },
      },
    ],
    tools: [],
  }
}

let store: SessionStore | undefined
afterEach(async () => {
  await store?.close()
  store = undefined
})

async function machine(id: string, custodian: UserId, login: 'in' | 'out', fp?: string) {
  if (!store) throw new Error('no store')
  await store.machines.upsertMachine({
    id,
    name: id,
    hostname: id,
    tokenHash: `${id}-token`,
    ownerUserId: custodian,
  })
  await store.machines.setMachineInventory(id, JSON.stringify(inventory(login, fp)))
}

/** A server process holds this machine's link: its `machine_links` row. */
async function linked(s: SessionStore, ...ids: string[]): Promise<void> {
  for (const id of ids) {
    await s.machineLinks.hold(asMachineId(id), 'holder-machine', 'unix:/run/holder.sock', 1)
  }
}

/** The owner's donor (logged in as `same-account`) and an empty target, both linked. */
async function fleet(): Promise<SessionStore> {
  store = await openTestStore(':memory:')
  await machine('donor', owner, 'in', 'same-account')
  await machine('target', owner, 'out')
  await linked(store, 'donor', 'target')
  return store
}

const tick = async (s: SessionStore, enabled = true, fp = 'same-account', who = owner) =>
  await s.nativeLogins.setOptIn(who, 'codex', fp, enabled, new Date(0).toISOString())

const toTarget = { targetMachineId: asMachineId('target'), agentKind: 'codex' as const }
const copyKey = loginCopyKey({
  targetMachineId: 'target',
  harness: 'codex',
  fingerprint: 'same-account',
})

/** The decision, as an api process sees it: no link of its own. */
const decider = (s: SessionStore, linkedHere?: (id: MachineId) => boolean) =>
  new LoginPropagationService({ store: s, ...(linkedHere ? { linked: linkedHere } : {}) })

const rowOf = async (s: SessionStore, key = copyKey) =>
  await s.database.jobs.get(s.workspaceId, LOGIN_COPY.kind, key)

type Answer = (machineId: MachineId, request: unknown) => Promise<unknown> | unknown

/**
 * The background worker's machine queries, answered by the test: `export` and `install` play
 * the donor and the target. Every ask is recorded.
 */
function fakeQueries(answers: { export?: Answer; install?: Answer } = {}) {
  const asked: { kind: string; machineId: MachineId; request: unknown }[] = []
  const ask = vi.fn(async (kind: AnyMachineQueryKind, machineId: MachineId, request: unknown) => {
    asked.push({ kind: kind.kind, machineId, request })
    if (kind.kind === 'login.export') {
      return await (answers.export ?? (() => ({ bundles: [bundle], unavailable: [] })))(
        machineId,
        request,
      )
    }
    if (kind.kind === 'login.install') {
      return await (answers.install ?? (() => ({ installed: ['codex'], failed: [] })))(
        machineId,
        request,
      )
    }
    throw new Error(`unexpected kind ${kind.kind}`)
  })
  return { ask, asked, queries: { ask } as unknown as Pick<MachineQueryService, 'ask'> }
}

/** Schedule the copy through the decision, then run its row once with a real job runner. */
async function copyOnce(
  s: SessionStore,
  queries: Pick<MachineQueryService, 'ask'>,
  opts: { now?: () => number; key?: string } = {},
) {
  const kinds = createJobKinds()
  defineLoginCopyJob(kinds, opts.now ? { now: opts.now } : {})
  const runner = new JobRunner({
    database: s.database,
    kinds,
    lane: 'worker',
    holder: 'test-worker',
    machineQueries: () => queries,
  })
  try {
    // A failed attempt backs off; the test makes it due again at once.
    const key = opts.key ?? copyKey
    const row = await rowOf(s, key)
    if (row && row.parkedAt === null && row.holder === null) {
      await s.database.jobs.schedule({
        workspace: s.workspaceId,
        kind: LOGIN_COPY.kind,
        key,
        lane: 'worker',
        dueAt: 0,
        payloadJson: row.payloadJson,
      })
    }
    return await runner.runNow(LOGIN_COPY.kind, s.workspaceId, key)
  } finally {
    await runner.close(0)
  }
}

describe('which login copies are wanted', () => {
  it('schedules one row per login and target, naming the login and both machines, never the file', async () => {
    const s = await fleet()
    await tick(s)
    await expect(decider(s).schedule({ ...toTarget, principalUserId: owner })).resolves.toEqual({
      status: 'scheduled',
      donorMachineId: 'donor',
      fingerprint: 'same-account',
    })
    const row = await rowOf(s)
    expect(row).toMatchObject({ lane: 'worker', holder: null, attempt: 0 })
    expect(JSON.parse(row?.payloadJson ?? 'null')).toEqual({
      ownerUserId: owner,
      harness: 'codex',
      fingerprint: 'same-account',
      donorMachineId: 'donor',
      targetMachineId: 'target',
    })
    // A second trigger is the same row: one copy of a login to a machine at a time.
    await decider(s).schedule(toTarget)
    expect(await s.database.jobs.ofKind(s.workspaceId, LOGIN_COPY.kind)).toHaveLength(1)
  })

  it('reads only stored facts: a machine is online when any process holds its link', async () => {
    const s = await fleet()
    await tick(s)
    await s.machineLinks.release(asMachineId('donor'), 'holder-machine')
    await expect(decider(s).schedule(toTarget)).resolves.toEqual({
      status: 'failed',
      reason: 'no online donor login found',
    })
    // The machine process that holds the donor's link sees it as its own.
    await expect(decider(s, (id) => id === 'donor').schedule(toTarget)).resolves.toMatchObject({
      status: 'scheduled',
      donorMachineId: 'donor',
    })
    await s.machineLinks.release(asMachineId('target'), 'holder-machine')
    await s.database.jobs.cancel(s.workspaceId, LOGIN_COPY.kind, copyKey)
    await expect(decider(s, (id) => id === 'donor').schedule(toTarget)).resolves.toEqual({
      status: 'skipped',
      reason: 'target is offline',
    })
  })

  it('copies nothing that is not ticked, and nothing after it is unticked', async () => {
    const s = await fleet()
    await expect(decider(s).schedule(toTarget)).resolves.toEqual({
      status: 'skipped',
      reason: 'no login is ticked for use on all your machines',
    })
    await tick(s)
    await tick(s, false)
    await expect(decider(s).schedule(toTarget)).resolves.toMatchObject({ status: 'skipped' })
    expect(await rowOf(s)).toBeUndefined()
  })

  it('never copies to a machine in someone else’s custody, even one the owner may use', async () => {
    const s = await fleet()
    await tick(s)
    await machine('bobs', other, 'out')
    await linked(s, 'bobs')
    await s.grants.upsert({
      resourceKind: 'machine',
      resourceId: 'bobs',
      grantee: owner,
      verb: 'use',
      owner: other,
      visibility: 'private',
      createdAt: new Date(0).toISOString(),
      actorKind: 'user',
      actorId: other,
      onBehalfOf: other,
    })
    const bobs = { targetMachineId: asMachineId('bobs'), agentKind: 'codex' as const }
    await expect(decider(s).schedule({ ...bobs, principalUserId: owner })).resolves.toEqual({
      status: 'skipped',
      reason: 'target owner does not match principal',
    })
    await expect(decider(s).schedule(bobs)).resolves.toMatchObject({ status: 'skipped' })
  })

  it('keeps a different login on the target and records it, without a row', async () => {
    const s = await fleet()
    await tick(s)
    await s.machines.setMachineInventory('target', JSON.stringify(inventory('in', 'someone-else')))
    await expect(decider(s).schedule({ ...toTarget, force: true })).resolves.toEqual({
      status: 'preserved',
      reason: 'the target is signed in to a different account, which was kept',
    })
    expect(await rowOf(s)).toBeUndefined()
    expect(await s.nativeLogins.transfersFor(owner)).toEqual([
      expect.objectContaining({ machineId: 'target', outcome: 'preserved' }),
    ])
  })

  it('does not choose between several ticked logins that fit', async () => {
    const s = await fleet()
    await machine('third', owner, 'in', 'second-account')
    await linked(s, 'third')
    await tick(s)
    await tick(s, true, 'second-account')
    await expect(decider(s).schedule(toTarget)).resolves.toMatchObject({
      status: 'skipped',
      reason: 'several ticked logins fit this machine; Podium does not choose between accounts',
    })
  })

  it('finds no donor once the ticked account left every other machine', async () => {
    const s = await fleet()
    await tick(s)
    await s.machines.setMachineInventory('donor', JSON.stringify(inventory('in', 'replaced')))
    await expect(decider(s).schedule(toTarget)).resolves.toEqual({
      status: 'failed',
      reason: 'no online donor login found',
    })
  })
})

describe('the login copy job', () => {
  it('is an ordinary worker job: one run at a time, its hold kept at a stop, parked at three', () => {
    const kind = defineLoginCopyJob(createJobKinds())
    expect(kind).toMatchObject({
      kind: 'machines.login-copy',
      lane: 'worker',
      maxItems: 1,
      holdMs: LOGIN_COPY_HOLD_MS,
      keepHoldAtStop: true,
      atLimit: 'park',
      retry: { limit: 3, baseMs: 1_000 },
    })
    expect(kind.held).toBeUndefined()
    expect(kind.needsMachineLink).toBeUndefined()
  })

  it('exports from the donor as the ticked account, installs on the target, records and ends', async () => {
    const s = await fleet()
    await tick(s)
    const credential = await s.credentials.insert({
      ownerUserId: owner,
      label: 'ChatGPT login',
      type: 'openai.chatgpt-login',
      identity: { fingerprint: 'same-account' },
    })
    await decider(s).schedule(toTarget)
    const { asked, queries } = fakeQueries()
    const logs = captureLogs()
    try {
      expect((await copyOnce(s, queries))?.outcome).toBe('done')
      expect(logs.text()).not.toContain(SECRET)
      expect(logs.text()).not.toContain(bundle.contentBase64)
    } finally {
      logs.restore()
    }
    expect(asked).toEqual([
      {
        kind: 'login.export',
        machineId: 'donor',
        request: { kinds: ['codex'], expectedFingerprint: 'same-account' },
      },
      {
        kind: 'login.install',
        machineId: 'target',
        request: { bundles: [bundle], expectedFingerprint: 'same-account' },
      },
    ])
    expect(await rowOf(s)).toBeUndefined()
    expect(await s.nativeLogins.transfersFor(owner)).toEqual([
      expect.objectContaining({ machineId: 'target', outcome: 'installed' }),
    ])
    expect(await s.credentials.listPlacements(credential.id)).toEqual([
      expect.objectContaining({ machineId: 'target', kind: 'propagated-file', state: 'present' }),
    ])
    expect(
      (await s.secrets.presence()).every((item) => !JSON.stringify(item).includes('FAKE-secret')),
    ).toBe(true)
  })

  it('a login no credential names records no placement', async () => {
    const s = await fleet()
    await tick(s)
    await decider(s).schedule(toTarget)
    expect((await copyOnce(s, fakeQueries().queries))?.outcome).toBe('done')
    expect(await s.credentials.listPendingPlacementsOn(asMachineId('target'))).toEqual([])
  })

  it('records a login the target daemon kept at install time', async () => {
    const s = await fleet()
    await tick(s)
    await decider(s).schedule(toTarget)
    const { queries } = fakeQueries({
      install: () => ({ installed: [], failed: ['codex'], preserved: ['codex'] }),
    })
    expect((await copyOnce(s, queries))?.outcome).toBe('done')
    expect(await s.nativeLogins.transfersFor(owner)).toEqual([
      expect.objectContaining({ machineId: 'target', outcome: 'preserved' }),
    ])
  })

  it('reads the trigger’s facts again: an unticked login or a target that changed hands copies nothing', async () => {
    const s = await fleet()
    await tick(s)
    await decider(s).schedule(toTarget)
    await tick(s, false)
    const first = fakeQueries()
    expect((await copyOnce(s, first.queries))?.outcome).toBe('done')
    expect(first.asked).toEqual([])

    await tick(s)
    await decider(s).schedule(toTarget)
    await s.machines.setMachineOwner('target', other)
    const second = fakeQueries()
    expect((await copyOnce(s, second.queries))?.outcome).toBe('done')
    expect(second.asked).toEqual([])
    expect(await s.nativeLogins.transfersFor(owner)).toEqual([])
  })

  it('refuses a stale transfer: the choice changed after export', async () => {
    const s = await fleet()
    await tick(s)
    await decider(s).schedule(toTarget)
    const { asked, queries } = fakeQueries({
      export: async () => {
        await tick(s, false)
        await tick(s, true)
        return { bundles: [bundle], unavailable: [] }
      },
    })
    expect((await copyOnce(s, queries))?.outcome).toBe('done')
    expect(asked.map((a) => a.kind)).toEqual(['login.export'])
  })

  it('refuses a stale transfer: it waited too long', async () => {
    const s = await fleet()
    await tick(s)
    await decider(s).schedule(toTarget)
    let now = 1_000
    const { asked, queries } = fakeQueries({
      export: () => {
        now += LOGIN_TRANSFER_MAX_AGE_MS + 1
        return { bundles: [bundle], unavailable: [] }
      },
    })
    expect((await copyOnce(s, queries, { now: () => now }))?.outcome).toBe('done')
    expect(asked.map((a) => a.kind)).toEqual(['login.export'])
  })

  it('refuses a stale transfer: the target changed hands after export', async () => {
    const s = await fleet()
    await tick(s)
    await decider(s).schedule(toTarget)
    const { asked, queries } = fakeQueries({
      export: async () => {
        await s.machines.setMachineOwner('target', other)
        return { bundles: [bundle], unavailable: [] }
      },
    })
    expect((await copyOnce(s, queries))?.outcome).toBe('done')
    expect(asked.map((a) => a.kind)).toEqual(['login.export'])
  })

  it.each([
    'machine-offline',
    'unsafe-link',
    'timeout',
    'link-lost',
    'busy',
  ] as const)('a %s refusal ends the run with "again later", and the row parks at three with the reason', async (reason) => {
    const s = await fleet()
    await tick(s)
    await decider(s).schedule(toTarget)
    const { asked, queries } = fakeQueries({
      // The export succeeds, so the file is in the run's memory when the install is refused.
      install: () => {
        throw new MachineQueryRefused(reason, 'the link is not encrypted')
      },
    })
    expect((await copyOnce(s, queries))?.outcome).toBe('failed')
    expect(await rowOf(s)).toMatchObject({ attempt: 1, holder: null, parkedAt: null })
    expect((await copyOnce(s, queries))?.outcome).toBe('failed')
    expect((await copyOnce(s, queries))?.outcome).toBe('parked')
    const parked = await rowOf(s)
    expect(parked?.parkedAt).not.toBeNull()
    expect(parked?.lastError).toContain(`login install on target refused: ${reason}`)
    // The saved reason and the row hold no login file.
    expect(JSON.stringify(parked)).not.toContain(SECRET)
    expect(JSON.stringify(parked)).not.toContain(bundle.contentBase64)
    expect(asked.filter((a) => a.kind === 'login.install')).toHaveLength(3)
    // A new trigger brings the parked row back with fresh attempts.
    await decider(s).schedule(toTarget)
    expect(await rowOf(s)).toMatchObject({ attempt: 0, parkedAt: null, lastError: null })
  })

  it('a daemon too old for the identity guard ends the row at once: nothing installed', async () => {
    const s = await fleet()
    await tick(s)
    await decider(s).schedule(toTarget)
    const { asked, queries } = fakeQueries({
      export: () => {
        throw new MachineQueryRefused('machine-too-old', 'lacks credential.identity-guard.v1')
      },
    })
    expect((await copyOnce(s, queries))?.outcome).toBe('done')
    expect(await rowOf(s)).toBeUndefined()
    expect(asked.map((a) => a.kind)).toEqual(['login.export'])
  })

  it('a donor that no longer holds the account: again later, never an install', async () => {
    const s = await fleet()
    await tick(s)
    await decider(s).schedule(toTarget)
    const { asked, queries } = fakeQueries({
      export: () => ({ bundles: [], unavailable: ['codex'] }),
    })
    expect((await copyOnce(s, queries))?.outcome).toBe('failed')
    expect((await rowOf(s))?.lastError).toContain('donor credential unavailable')
    expect(asked.map((a) => a.kind)).toEqual(['login.export'])
  })
})
