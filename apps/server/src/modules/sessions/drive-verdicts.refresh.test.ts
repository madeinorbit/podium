/**
 * THE DRIVE VERDICTS, KEPT IN LINE BY ANOTHER PROCESS'S COMMITS (POD-8862, acceptance 1, 2, 4).
 *
 * M is a server holding Bob's shell session resident with a fake daemon (the machine process);
 * Bob's client app attaches, takes control and types. A is a second store over the same database
 * with its own ledger and no registry (an api process or a worker): it commits each change that
 * takes Bob's right to drive away. M hears it through its local refresh; the next frame after
 * that is refused, the controller is revoked and the frame's receipt answers `rejected`.
 * On SQLite A is the file's second writer; on Postgres the same path opens the same database.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  asMachineId,
  asUserId,
  firstAdminMemberId,
  type MachineId,
  type SessionId,
} from '@podium/model'
import { CLIENT_WIRE_VERSION, type ServerMessage } from '@podium/protocol'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { type ClientPrincipal, userClientPrincipal } from '../../gateway/client-principal'
import type { ClientConn } from '../../gateway/client-registry'
import { ledgerFor } from '../../ledger-composition'
import { SessionRegistry } from '../../live/relay'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import type { SessionStore } from '../../store'
import { memberFacts } from '../../store/fixtures/test-support'
import { attachHostDaemon } from '../../test-support/host-daemon'
import { openTestStore } from '../../test-support/open-test-store'
import { testStoreEngine } from '../../test-support/pg-test-database'
import { runEnded } from '../../test-support/session-run'
import { countStatements, quietBackgroundWork } from '../../test-support/statement-count'

const MACHINE = asMachineId('m-drive-verdicts')
const OTHER = asMachineId('m-drive-elsewhere')
const BOB = asUserId('user:drive-bob')
const root = mkdtempSync(join(tmpdir(), 'drive-verdicts-'))
let files = 0

const registries: SessionRegistry[] = []
const stores: SessionStore[] = []
afterEach(async () => {
  for (const reg of registries.splice(0)) await reg.dispose()
  for (const store of stores.splice(0).reverse()) await store.close()
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

/** Wait for `check`, with real timers, at most `ms`. */
async function until(check: () => boolean | Promise<boolean>, ms: number, what: string) {
  const started = performance.now()
  while (!(await check())) {
    if (performance.now() - started > ms) throw new Error(`not within ${ms} ms: ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

type Client = ClientConn & { sent: ServerMessage[]; principal: ClientPrincipal }

function clientApp(id: string): Client {
  const sent: ServerMessage[] = []
  return {
    id,
    principal: userClientPrincipal(id, BOB, 'member'),
    send: (m: ServerMessage) => sent.push(m),
    workspaceId: SELF_HOSTED_WORKSPACE_ID,
    viewports: new Map(),
    attached: new Set(),
    caps: new Set(),
    wireVersion: CLIENT_WIRE_VERSION,
    transcriptSubs: new Set(),
    visible: true,
    viewVisible: new Set(),
    focused: null,
    viewModes: {},
    sent,
  }
}

/** The other process: a store over the same database, its own ledger, no registry. */
async function openOther(path: string) {
  const store = await openTestStore(
    path,
    null,
    testStoreEngine() === 'pg' ? {} : { secondWriter: true, migrateAtBoot: false },
  )
  stores.push(store)
  await store.attachChangeLog()
  const writer = ledgerFor(store, {
    now: Date.now,
    effectExecutors: { get: () => undefined },
  }).writes.system('sessions.lifecycle')
  const commit = async (
    fn: (scope: Parameters<SessionStore['sessions']['updateColumns']>[0]) => Promise<unknown>,
  ) => {
    await writer.commit({ write: async (scope) => await fn(scope) })
  }
  return { store, commit }
}

async function twoProcesses() {
  const path = join(root, `podium-${++files}.db`)
  const store = await openTestStore(path, MACHINE)
  stores.push(store)
  await store.attachChangeLog()
  const other = await openOther(path)
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  registries.push(reg)
  const daemonFrames: { type?: string; sessionId?: string }[] = []
  await attachHostDaemon(reg, (frame) => {
    daemonFrames.push(frame as { type?: string })
  })
  const admin = asUserId(firstAdminMemberId())
  await memberFacts(store).create({
    id: BOB,
    displayName: 'Bob',
    role: 'member',
    createdAt: '2026-12-01T00:00:00.000Z',
    disabledAt: null,
  })
  // A machine Bob may not use, for the move case.
  await store.machines.upsertMachine({
    id: OTHER,
    name: 'Elsewhere',
    hostname: 'elsewhere',
    tokenHash: 'elsewhere',
    ownerUserId: admin,
    assignment: { server: false, agentExecution: true },
  })
  await reg.live.machines.shareMachine(MACHINE, BOB, 'use', { actor: admin, onBehalfOf: admin })
  const sessions = reg.live.sessions
  const { sessionId } = await sessions.createSession({
    agentKind: 'shell',
    cwd: '/drive',
    ownerUserId: BOB,
  })
  await reg.gateway.routeDaemonFrame(MACHINE, {
    type: 'bind',
    sessionId,
    cmd: 'bash',
    cwd: '/drive',
    agentKind: 'shell',
    geometry: { cols: 80, rows: 24 },
  })
  await runEnded(reg, sessionId)
  const id = sessionId as SessionId
  const app = clientApp('drive-app')
  await sessions.clientControl.onFrame(app.principal, app, { type: 'attach', sessionId: id })
  await sessions.clientControl.onFrame(app.principal, app, {
    type: 'requestControl',
    sessionId: id,
  })
  const verdicts = sessions.driveVerdicts
  // The first fill lands once the local refresh has its position.
  await until(
    async () => {
      await sessions.clientControl.onFrame(app.principal, app, {
        type: 'requestControl',
        sessionId: id,
      })
      return verdicts.size === 1
    },
    5_000,
    'the allow of requestControl is held',
  )
  let seq = 0
  /** One controller input frame with a receipt; answers its `terminalInputResult`, if any. */
  const type = async (text = 'x') => {
    seq += 1
    const before = app.sent.length
    await sessions.clientControl.onInputBytes(app.principal, app, id, Buffer.from(text), {
      stream: 'drive-verdicts',
      seq,
    })
    const results = app.sent
      .slice(before)
      .filter((m) => m.type === 'terminalInputResult') as Extract<
      ServerMessage,
      { type: 'terminalInputResult' }
    >[]
    return results.at(-1)?.outcome
  }
  const resident = () => sessions.sessions.get(id)
  return {
    path,
    store,
    other,
    reg,
    sessions,
    verdicts,
    id,
    app,
    admin,
    type,
    resident,
    daemonFrames,
  }
}

type Fixture = Awaited<ReturnType<typeof twoProcesses>>

/** The change is heard: the held allow is gone (no frame is sent while waiting). */
const heard = async (f: Fixture) =>
  await until(() => f.verdicts.size === 0, 15_000, 'the local refresh removed the allow')

async function expectRefusedAfterRefresh(f: Fixture, left = false) {
  await heard(f)
  if (left) await until(() => f.resident() === undefined, 15_000, 'the moved session left')
  const reads = f.verdicts.reads
  expect(await f.type('after')).toBe('rejected')
  const session = f.resident()
  if (left) {
    // A session that left this process is refused before any check.
    expect(session).toBeUndefined()
    expect(await f.type('again')).toBe('rejected')
    expect(f.verdicts.reads).toBe(reads)
    return
  }
  // The refusal was read in full, and the controller lost control.
  expect(f.verdicts.reads).toBe(reads + 1)
  expect(session?.terminal.controllerId).toBeNull()
  // A refused frame is read again: no denial is held.
  expect(await f.type('again')).toBe('rejected')
  expect(f.verdicts.reads).toBe(reads + 2)
}

describe('a held allow serves the keystrokes of a client app in control (acceptance 1)', () => {
  it('runs no statement for the second and later frames', async () => {
    const f = await twoProcesses()
    expect(await f.type('first')).not.toBe('rejected')
    await quietBackgroundWork(f.reg)
    const hits = f.verdicts.hits
    const counted = await countStatements(f.store, async () => {
      for (let i = 0; i < 20; i++) await f.type(`k${i}`)
    })
    expect(f.verdicts.hits).toBe(hits + 20)
    expect({ statements: counted.statements, byQuery: [...counted.byQuery] }).toEqual({
      statements: 0,
      byQuery: [],
    })
  }, 60_000)
})

describe('another process takes the right to drive away (acceptance 2)', () => {
  it('the machine use edge removed', async () => {
    const f = await twoProcesses()
    expect(await f.type()).not.toBe('rejected')
    await f.other.commit(
      async () => await f.other.store.grants.remove('machine', MACHINE, BOB, 'use'),
    )
    await expectRefusedAfterRefresh(f)
  }, 60_000)

  it('the machine owner’s custody edge removed', async () => {
    const f = await twoProcesses()
    expect(await f.type()).not.toBe('rejected')
    await f.other.commit(
      async () => await f.other.store.grants.remove('machine', MACHINE, f.admin, 'manage'),
    )
    await expectRefusedAfterRefresh(f)
  }, 60_000)

  it('the machine revoked', async () => {
    const f = await twoProcesses()
    expect(await f.type()).not.toBe('rejected')
    await f.other.commit(async () => await f.other.store.machines.revokeMachine(MACHINE))
    await expectRefusedAfterRefresh(f)
  }, 60_000)

  it('the member disabled', async () => {
    const f = await twoProcesses()
    expect(await f.type()).not.toBe('rejected')
    await f.other.commit(async () => await memberFacts(f.other.store).disable(BOB))
    await expectRefusedAfterRefresh(f)
  }, 60_000)

  it('the member removed', async () => {
    const f = await twoProcesses()
    expect(await f.type()).not.toBe('rejected')
    await f.other.commit(async () => await memberFacts(f.other.store).removeMember(BOB, f.admin))
    await expectRefusedAfterRefresh(f)
  }, 60_000)

  it('the session moved to a machine Bob may not use', async () => {
    const f = await twoProcesses()
    expect(await f.type()).not.toBe('rejected')
    await f.other.commit(
      async (scope) =>
        await f.other.store.sessions.updateColumns(
          scope,
          f.id,
          { machineId: OTHER as MachineId },
          { machineId: MACHINE },
        ),
    )
    await expectRefusedAfterRefresh(f, true)
  }, 60_000)
})

describe('a denial is never held (acceptance 4)', () => {
  it('a refused person granted the right again drives as soon as it is granted', async () => {
    const f = await twoProcesses()
    await f.other.commit(
      async () => await f.other.store.grants.remove('machine', MACHINE, BOB, 'use'),
    )
    await expectRefusedAfterRefresh(f)
    await f.reg.live.machines.shareMachine(MACHINE, BOB, 'use', {
      actor: f.admin,
      onBehalfOf: f.admin,
    })
    // Taking control reads in full: the new grant counts at once, and the allow is held again.
    await f.sessions.clientControl.onFrame(f.app.principal, f.app, {
      type: 'requestControl',
      sessionId: f.id,
    })
    expect(f.resident()?.terminal.controllerId).toBe(f.app.id)
    const hits = f.verdicts.hits
    expect(await f.type('back')).not.toBe('rejected')
    expect(f.verdicts.hits).toBe(hits + 1)
  }, 60_000)
})
