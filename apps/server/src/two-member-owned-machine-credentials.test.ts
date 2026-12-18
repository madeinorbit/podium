/**
 * THE D11 CHECKBOX WITH TWO MEMBERS (POD-6301; design §2.5, §4.6, D11;
 * September addendum §4-5). Row MU-27 of the acceptance matrix, and unticking:
 *
 * - MU-27: Alice's ticked login reaches every managed machine she holds custody of,
 *   now and in future, and none of Bob's machines or the one Bob shares with
 *   her. A machine of hers already signed in to a different account keeps it,
 *   and her Accounts hub says so.
 * - Pairing no longer copies by itself: a machine paired with the old "copy
 *   agent credentials" flag while nothing is ticked receives nothing.
 * - Unticking stops future copies and recalls nothing already installed.
 * - A machine paired with copying off keeps its own logins, both at enrollment
 *   and when its custodian later ticks a login again.
 *
 * Alice's and Bob's extra machines are fake daemons that answer the login copy's
 * machine queries, `login.export` and `login.install`, like a real one (a login
 * slot per machine); machines paired "later" connect over the real `/daemon`
 * socket with a pairing code minted by their owner, so the enrollment path is the
 * production one. The copies are background jobs (POD-8027), run in this process.
 */

import { CREDENTIAL_PROPAGATION_HARNESSES } from '@podium/harness/metadata'
import {
  asMachineId,
  type CredentialView,
  type MachineId,
  SHARED_MACHINE_ACCOUNT_WARNING,
} from '@podium/model'
import {
  CAP_CREDENTIAL_IDENTITY_GUARD,
  CAP_MACHINE_QUERIES_V1,
  createHandshakeDialer,
} from '@podium/protocol'
import type { ControlMessage, DaemonMessage } from '@podium/protocol/daemon'
import { mintSigningKeyPair, publicKeyWire } from '@podium/runtime/signing'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { LOGIN_COPY, loginCopyKey } from './modules/machines/login-copy-refs'
import { attachDaemonWithInventory, fixtureInventory } from './test-support/daemon-inventory'
import { liveDial } from './test-support/live-dial'
import {
  MEMBERS,
  type MemberName,
  startTwoMemberInstance,
  type TwoMemberInstance,
} from './test-support/two-member-instance'

let f: TwoMemberInstance
// biome-ignore lint/suspicious/noExplicitAny: tRPC procedures addressed by one loose shape
const trpc = async (who: MemberName): Promise<any> => (await f.as(who)).trpc

const ALICE = 'fp-alice-codex'
const SOMEONE_ELSE = 'fp-someone-else'
const BUNDLE = {
  kind: 'codex' as const,
  contentBase64: Buffer.from('{"alice":1}').toString('base64'),
}

/** A fake daemon with one Codex login slot: who is signed in there, if anyone. */
interface FakeMachine {
  id: MachineId
  login: string | undefined
  frames: ControlMessage[]
  /** Runs before the machine answers an export, as a test's interposition. */
  onExport?: () => Promise<void>
}
const fakes = new Map<string, FakeMachine>()

const codexInventory = (fingerprint: string | undefined) =>
  fixtureInventory({
    agents: [
      {
        kind: 'codex',
        installed: true,
        login: fingerprint ? { state: 'in', identity: { fingerprint } } : { state: 'out' },
      },
    ],
  })

/** Answer the login copy's queries as a real daemon's guards would. */
async function loginAnswer(
  machine: FakeMachine,
  msg: ControlMessage,
): Promise<DaemonMessage | undefined> {
  if (msg.type !== 'machineQuery') return undefined
  if (msg.kind === 'login.export') {
    const request = msg.request as { kinds: 'codex'[]; expectedFingerprint?: string }
    const hook = machine.onExport
    machine.onExport = undefined
    await hook?.()
    const ok = machine.login !== undefined && request.expectedFingerprint === machine.login
    return {
      type: 'machineQueryAnswer',
      id: msg.id,
      ok: true,
      answer: { bundles: ok ? [BUNDLE] : [], unavailable: ok ? [] : request.kinds },
    }
  }
  if (msg.kind === 'login.install') {
    const request = msg.request as { expectedFingerprint?: string }
    const occupiedByOther =
      machine.login !== undefined && machine.login !== request.expectedFingerprint
    if (!occupiedByOther) machine.login = request.expectedFingerprint
    return {
      type: 'machineQueryAnswer',
      id: msg.id,
      ok: true,
      answer: {
        installed: occupiedByOther ? [] : ['codex'],
        failed: occupiedByOther ? ['codex'] : [],
        ...(occupiedByOther ? { preserved: ['codex' as const] } : {}),
      },
    }
  }
  return undefined
}

const LOGIN_CAPS = [CAP_CREDENTIAL_IDENTITY_GUARD, CAP_MACHINE_QUERIES_V1]

async function addMachine(
  name: string,
  owner: MemberName,
  login: string | undefined,
  capable = true,
) {
  const id = asMachineId(name)
  const machine: FakeMachine = { id, login, frames: [] }
  fakes.set(name, machine)
  const registry = f.handle.registry
  await registry.sessionStore.machines.upsertMachine({
    id,
    name,
    hostname: name,
    tokenHash: `${name}-token`,
    ownerUserId: MEMBERS[owner].id,
    assignment: { server: false, agentExecution: true },
  })
  await attachDaemonWithInventory(
    registry,
    id,
    (msg) => {
      machine.frames.push(msg)
      void loginAnswer(machine, msg).then((answer) => {
        if (answer) void registry.gateway.routeDaemonFrame(id, answer)
      })
    },
    codexInventory(login),
    { caps: capable ? LOGIN_CAPS : [] },
  )
}

/** A machine its owner pairs now, over the real `/daemon` socket. */
async function pairMachine(
  owner: MemberName,
  name: string,
  options: { copyAgentCredentials?: boolean; podiumManaged?: boolean } = {},
): Promise<FakeMachine & { ws: WebSocket }> {
  const { code } = (await (
    await trpc(owner)
  ).machines.pairingCode.mutate({
    // The old blanket flag the web app always sent: it no longer copies by itself.
    copyAgentCredentials: true,
    ...options,
  })) as { code: string }
  const ws = new WebSocket(liveDial(`ws://127.0.0.1:${f.handle.port}/daemon`))
  const machine: FakeMachine & { ws: WebSocket } = {
    id: asMachineId(name),
    login: undefined,
    frames: [],
    ws,
  }
  const dialer = createHandshakeDialer({
    peerRole: 'machine',
    credential: { kind: 'pairCode', code, publicKey: publicKeyWire(mintSigningKeyPair()) },
    claims: { machineId: name, hostname: name },
    caps: LOGIN_CAPS,
  })
  await new Promise<void>((resolve, reject) => {
    let established = false
    ws.on('open', () => ws.send(JSON.stringify(dialer.hello())))
    ws.on('error', reject)
    ws.on('message', (raw) => {
      if (!established) {
        const step = dialer.receive(raw.toString())
        if (step.action === 'established') {
          established = true
          resolve()
        } else if (step.action !== 'deliver') reject(new Error(`handshake ${step.action}`))
        return
      }
      const msg = JSON.parse(raw.toString()) as ControlMessage
      machine.frames.push(msg)
      void loginAnswer(machine, msg).then((answer) => {
        if (answer) ws.send(JSON.stringify(answer))
      })
    })
  })
  fakes.set(name, machine)
  return machine
}

const loginQueries = (name: string, kind?: string) =>
  (fakes.get(name)?.frames ?? []).filter(
    (frame) =>
      frame.type === 'machineQuery' &&
      (kind === undefined ? frame.kind.startsWith('login.') : frame.kind === kind),
  )
const credentialFrames = (name: string) => loginQueries(name)
const installs = (name: string) => loginQueries(name, 'login.install')

/** The copy job of Alice's login to `target` has ended: its row is gone. */
const copyEnded = async (target: string, fingerprint: string): Promise<boolean> => {
  const { sessionStore } = f.handle.registry
  const row = await sessionStore.database.jobs.get(
    sessionStore.workspaceId,
    LOGIN_COPY.kind,
    loginCopyKey({ targetMachineId: target, harness: 'codex', fingerprint }),
  )
  return row === undefined
}

const until = async (pred: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> => {
  const deadline = Date.now() + ms
  while (!(await pred())) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

const list = async (who: MemberName): Promise<CredentialView[]> =>
  await (await trpc(who)).credentials.list.query()
const codexRow = async (who: MemberName, fingerprint: string) => {
  const views = await list(who)
  return views.find(
    (view) => view.nativeLogin?.harness === 'codex' && view.identity.fingerprint === fingerprint,
  )?.nativeLogin
}
const choose = async (who: MemberName, fingerprint: string, enabled: boolean) =>
  await (await trpc(who)).credentials.useOnMyMachines.mutate({
    harness: 'codex',
    fingerprint,
    enabled,
  })

beforeAll(async () => {
  f = await startTwoMemberInstance({ backgroundWorkerInline: true })
  // Alice: the laptop she is signed in on, an empty VPS, and a desk machine
  // signed in to a different account.
  await addMachine('alice-laptop', 'alice', ALICE)
  await addMachine('alice-vps', 'alice', undefined)
  await addMachine('alice-desk', 'alice', SOMEONE_ELSE)
  // Bob: his own empty box, and one he shares with Alice (she may use it).
  await addMachine('bob-box', 'bob', undefined)
  await addMachine('bob-shared', 'bob', undefined)
  await (await trpc('bob')).machines.share.mutate({
    id: 'bob-shared',
    grantee: MEMBERS.alice.id,
    verb: 'use',
    acknowledgeSharedMachine: true,
  })
}, 60_000)
afterAll(async () => {
  for (const machine of fakes.values()) if ('ws' in machine) (machine.ws as WebSocket).close()
  await f?.close()
})

describe('the D11 box on each detected account', () => {
  it('starts unticked, and only the account’s owner sees it', async () => {
    expect(await codexRow('alice', ALICE)).toMatchObject({ useOnMyMachines: false, keptOn: [] })
    expect(await codexRow('bob', ALICE)).toBeUndefined()
    // Nothing was copied anywhere before Alice decided.
    for (const name of ['alice-vps', 'alice-desk', 'bob-box', 'bob-shared']) {
      expect(credentialFrames(name)).toEqual([])
    }
  })

  it('Bob cannot tick Alice’s login: it is on none of his machines', async () => {
    await expect(choose('bob', ALICE, true)).rejects.toThrow(
      /none of your machines is signed in to that codex account/,
    )
  })
})

describe('MU-27: Alice’s ticked login reaches every machine she holds custody of, and no one else’s', () => {
  it('ticking copies it to her empty machine, as that account', async () => {
    expect(await choose('alice', ALICE, true)).toEqual({ ok: true, enabled: true })
    await until(() => installs('alice-vps').length === 1)
    expect(installs('alice-vps')[0]).toMatchObject({
      kind: 'login.install',
      request: { bundles: [BUNDLE], expectedFingerprint: ALICE },
    })
    expect(fakes.get('alice-vps')?.login).toBe(ALICE)
    expect((await codexRow('alice', ALICE))?.useOnMyMachines).toBe(true)
  })

  it('her machine signed in to a different account keeps it, and her hub says so', async () => {
    await until(async () =>
      ((await codexRow('alice', ALICE))?.keptOn ?? []).some(
        (machine) => machine.id === 'alice-desk',
      ),
    )
    expect(credentialFrames('alice-desk')).toEqual([])
    expect(fakes.get('alice-desk')?.login).toBe(SOMEONE_ELSE)
  })

  it('a machine she pairs later receives it too', async () => {
    const later = await pairMachine('alice', 'alice-later')
    await until(() => installs('alice-later').length === 1)
    expect(installs('alice-later')[0]).toMatchObject({ request: { expectedFingerprint: ALICE } })
    expect(later.login).toBe(ALICE)
  })

  it('none of Bob’s machines, nor the one he shares with her, ever received anything', async () => {
    // Every copy of Alice's tick has settled: her machines above got theirs.
    for (const name of ['bob-box', 'bob-shared']) {
      expect(credentialFrames(name)).toEqual([])
      expect(fakes.get(name)?.login).toBeUndefined()
    }
    // And Bob's hub knows nothing of Alice's login.
    expect(JSON.stringify(await list('bob'))).not.toContain(ALICE)
  })

  it('the share Bob gave her still carries the shared-machine warning, not her login', async () => {
    // A `use` grant is not custody: sharing needs the warning acknowledged,
    // and the D11 box never reaches the machine.
    await expect(
      (await trpc('bob')).machines.share.mutate({
        id: 'bob-box',
        grantee: MEMBERS.alice.id,
        verb: 'use',
      }),
    ).rejects.toThrow(SHARED_MACHINE_ACCOUNT_WARNING)
  })
})

describe('a machine paired with copying off keeps its own logins', () => {
  it('asks no login install at enrollment despite a ticked donor login', async () => {
    expect((await codexRow('alice', ALICE))?.useOnMyMachines).toBe(true)
    const { live: modules, sessionStore } = f.handle.registry
    const propagation = vi.spyOn(modules.loginPropagation, 'schedule')
    try {
      const target = await pairMachine('alice', 'alice-keeps-own', {
        copyAgentCredentials: false,
        podiumManaged: false,
      })
      expect(await sessionStore.machines.getMachine(target.id)).toMatchObject({
        podiumManaged: false,
      })
      // Wait for every enrollment trigger to settle. An empty frame list alone
      // could otherwise pass before the fire-and-forget propagation ran.
      await until(
        () =>
          propagation.mock.calls.filter(([input]) => input.targetMachineId === target.id).length ===
          CREDENTIAL_PROPAGATION_HARNESSES.length,
      )
      const outcomes = await Promise.all(
        propagation.mock.calls.flatMap(([input], index) =>
          input.targetMachineId === target.id ? [propagation.mock.results[index]?.value] : [],
        ),
      )
      expect(outcomes).toEqual(
        CREDENTIAL_PROPAGATION_HARNESSES.map(() => ({
          status: 'skipped',
          reason: 'target keeps its own logins',
        })),
      )
      expect(installs(target.id)).toEqual([])
      expect(target.login).toBeUndefined()
    } finally {
      propagation.mockRestore()
    }
  })

  it('asks no login install on a later tick while other managed machines still receive the login', async () => {
    await choose('alice', ALICE, false)
    const enrollment = vi.spyOn(f.handle.registry.live.loginPropagation, 'schedule')
    // Enrollment belongs to the link holder; the later API mutation schedules
    // through the row-only service, which is a separate instance.
    const propagation = vi.spyOn(f.handle.registry.services.loginPropagation, 'schedule')
    try {
      const managed = await pairMachine('alice', 'alice-managed-after-copy-off')
      await until(
        () =>
          enrollment.mock.calls.filter(([input]) => input.targetMachineId === managed.id).length ===
          CREDENTIAL_PROPAGATION_HARNESSES.length,
      )
      await Promise.all(enrollment.mock.results.map((result) => result.value))
      // The mutation decides the copy to every custody machine, including the
      // excluded target. It also proves the donor remains usable by other targets.
      expect(await choose('alice', ALICE, true)).toEqual({ ok: true, enabled: true })
      await until(() => installs(managed.id).length === 1)
      expect(propagation).toHaveBeenCalledWith(
        expect.objectContaining({
          targetMachineId: 'alice-keeps-own',
          fingerprint: ALICE,
          force: true,
        }),
      )
      expect(installs('alice-keeps-own')).toEqual([])
      expect(fakes.get('alice-keeps-own')?.login).toBeUndefined()
      expect(installs(managed.id)).toHaveLength(1)
      expect(installs(managed.id)[0]).toMatchObject({ request: { expectedFingerprint: ALICE } })
      expect(managed.login).toBe(ALICE)
    } finally {
      enrollment.mockRestore()
      propagation.mockRestore()
    }
  })
})

describe('unticking stops future copies and recalls nothing', () => {
  it('a machine paired with the old copy flag after unticking receives nothing, and the installed copies stay', async () => {
    const before = credentialFrames('alice-vps').length
    expect(await choose('alice', ALICE, false)).toEqual({ ok: true, enabled: false })
    expect((await codexRow('alice', ALICE))?.useOnMyMachines).toBe(false)

    await pairMachine('alice', 'alice-after-untick')
    // A ticked login would be copied within this window, as the pairings above show.
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    expect(credentialFrames('alice-after-untick')).toEqual([])
    // Nothing went to the machines that already have it, and they keep it.
    expect(credentialFrames('alice-vps')).toHaveLength(before)
    expect(fakes.get('alice-vps')?.login).toBe(ALICE)
    expect(fakes.get('alice-later')?.login).toBe(ALICE)
  })

  it('ticking again copies again', async () => {
    await choose('alice', ALICE, true)
    await until(() => installs('alice-after-untick').length === 1)
  })

  it('an incapable peer receives nothing: its copy job ends without asking it', async () => {
    await addMachine('alice-legacy-target', 'alice', undefined, false)
    expect(await choose('alice', ALICE, true)).toEqual({ ok: true, enabled: true })
    await until(() => copyEnded('alice-legacy-target', ALICE))
    expect(credentialFrames('alice-legacy-target')).toEqual([])
    expect(fakes.get('alice-legacy-target')?.login).toBeUndefined()
  })
})

it('refuses an in-flight transfer if the target starts keeping its own logins during export', async () => {
  const donor = 'alice-copy-mode-donor'
  const target = 'alice-copy-mode-target'
  const fingerprint = 'fp-copy-mode'
  await addMachine(donor, 'alice', fingerprint)
  await addMachine(target, 'alice', undefined)
  const { live: modules, sessionStore } = f.handle.registry
  await sessionStore.nativeLogins.setOptIn(
    MEMBERS.alice.id,
    'codex',
    fingerprint,
    true,
    new Date().toISOString(),
  )
  let exported = 0
  fakes.get(donor)!.onExport = async () => {
    exported += 1
    await sessionStore.machines.upsertMachine({
      id: target,
      name: target,
      hostname: target,
      tokenHash: `${target}-token`,
      ownerUserId: MEMBERS.alice.id,
      podiumManaged: false,
    })
  }
  await expect(
    modules.loginPropagation.schedule({
      targetMachineId: asMachineId(target),
      agentKind: 'codex',
      principalUserId: MEMBERS.alice.id,
      fingerprint,
      force: true,
    }),
  ).resolves.toMatchObject({ status: 'scheduled', donorMachineId: donor })
  // The job reads the target again after the export, and copies nothing.
  await until(() => copyEnded(target, fingerprint))
  expect(exported).toBe(1)
  expect(installs(target)).toEqual([])
  expect(fakes.get(target)?.login).toBeUndefined()
})

it.each([
  'donor',
  'target',
] as const)('a %s downgraded to a daemon without the identity guard is never asked', async (role) => {
  const fingerprint = `fp-late-${role}`
  const donor = `alice-late-${role}-donor`
  const target = `alice-late-${role}-target`
  await addMachine(donor, 'alice', fingerprint)
  await addMachine(target, 'alice', undefined)
  const { live: modules, sessionStore } = f.handle.registry
  await sessionStore.nativeLogins.setOptIn(
    MEMBERS.alice.id,
    'codex',
    fingerprint,
    true,
    new Date().toISOString(),
  )
  // An older daemon that ignores identity fields replaces the peer: before the copy for the
  // donor, while the donor exports for the target. The link holder judges the link at each send.
  const downgrade = async (machineId: string) => {
    const machine = fakes.get(machineId)!
    machine.login = SOMEONE_ELSE
    machine.frames = []
    await modules.machines.attach(asMachineId(machineId), (msg) => machine.frames.push(msg), [])
  }
  if (role === 'donor') await downgrade(donor)
  else fakes.get(donor)!.onExport = async () => await downgrade(target)
  await expect(
    modules.loginPropagation.schedule({
      targetMachineId: asMachineId(target),
      agentKind: 'codex',
      principalUserId: MEMBERS.alice.id,
      fingerprint,
      force: true,
    }),
  ).resolves.toMatchObject({ status: 'scheduled' })
  await until(() => copyEnded(target, fingerprint))
  const changed = role === 'donor' ? donor : target
  expect(credentialFrames(changed)).toEqual([])
  expect(fakes.get(changed)?.login).toBe(SOMEONE_ELSE)
})
