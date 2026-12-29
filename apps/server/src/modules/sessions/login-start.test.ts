/**
 * A START IN A CLOUD SANDBOX WAITS FOR ITS LOGIN (POD-9336): the run is created only when the
 * copy ended, a copy that fails is the start's failure with its sentence, and with nothing usable
 * the start waits for the sign-in. The two machines are folders behind the real login handlers,
 * so what lands in the sandbox is what a daemon would write. Every token is obviously fake.
 */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  type CredentialHandlerPorts,
  handleSandboxLoginExport,
  handleSandboxLoginInstall,
} from '@podium/harness/inventory'
import {
  asMachineId,
  asSessionId,
  firstAdminMemberId,
  type MachineId,
  type SessionId,
} from '@podium/model'
import type { AnyMachineQueryKind } from '@podium/protocol'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionRegistry } from '../../live/relay'
import type { SessionStore } from '../../store'
import { testRunner } from '../../test-support/jobs'
import { endCommandAsMachine } from '../../test-support/machine-command-end'
import { openTestStore } from '../../test-support/open-test-store'
import { firstStartRunId } from '../../test-support/session-run'
import { failSandboxStarts } from '../cloud/sandbox-starts'
import { createJobKinds } from '../jobs/kinds'
import type { MachineQueryService } from '../machine-queries/service'
import { LoginPropagationService } from '../machines/login-propagation'
import { heldLogin, sandboxConnected, sandboxSubscription } from '../machines/sandbox-login'
import { defineSandboxLoginJob, RENEW_BEFORE_MS } from '../machines/sandbox-login-job'
import { loginWaitId, SANDBOX_LOGIN, sandboxLoginKey } from '../machines/sandbox-login-refs'
import { SANDBOX_SETUP_PREFERENCE, SETUP_REFRESH } from '../machines/sandbox-setup'
import { REPO_CLONE_KIND } from '../repos/clone-command'
import { startOnTargetInstead } from './handoff/move-open'
import { sandboxSignInReported } from './login-start'
import { SESSION_RUN_KIND } from './run-command'

const LAPTOP = asMachineId('m-9336-laptop')
const SANDBOX = asMachineId('m-9336-sandbox')
const ORIGIN = 'https://git.example/example/sandboxed.git'
const REPO = '/src/sandboxed'
const REFRESH = 'FAKE-refresh-token'
const END = Date.now() + 6 * 60 * 60_000

type Harness = 'codex' | 'cursor' | 'claude-code'

const jwt = (claims: object) =>
  `x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.FAKE-signature`
const codexLogin = (end: number) =>
  JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: {
      id_token: jwt({ email: 'person@example.com' }),
      access_token: jwt({ exp: Math.floor(end / 1000) }),
      refresh_token: REFRESH,
      account_id: 'acct-1',
    },
  })
// The identity Codex's login file gives the account, as the machine reports it.
const ACCOUNT = createHash('sha256').update('acct-1').digest('hex')

const inventoryOf = (logins: Partial<Record<Harness, { in: boolean; fingerprint?: string }>>) => ({
  os: 'linux' as const,
  arch: 'x64',
  podiumVersion: 'test',
  homePath: '/home/t',
  agents: (['codex', 'cursor', 'claude-code'] as const).map((kind) => {
    const login = logins[kind]
    return {
      kind,
      installed: true,
      login: login?.in
        ? {
            state: 'in' as const,
            ...(login.fingerprint ? { identity: { fingerprint: login.fingerprint } } : {}),
          }
        : { state: 'out' as const },
    }
  }),
  tools: [],
})

const cleanups: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function rig(opts: { laptop?: Parameters<typeof inventoryOf>[0]; repo?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'podium-9336-'))
  cleanups.push(async () => await rm(root, { recursive: true, force: true }))
  const store = await openTestStore(':memory:')
  cleanups.push(async () => await store.close())
  const owner = await firstAdminMemberId(store)
  for (const [id, name] of [
    [LAPTOP, 'laptop'],
    [SANDBOX, 'sandbox'],
  ] as const) {
    await store.machines.upsertMachine({
      id,
      name,
      hostname: name,
      tokenHash: name,
      ownerUserId: owner,
      assignment: { server: false, agentExecution: true },
    })
    await store.machineLinks.hold(id, 'holder-machine', 'unix:/run/holder.sock', 1)
  }
  const laptop = opts.laptop ?? { codex: { in: true, fingerprint: ACCOUNT } }
  await store.machines.setMachineInventory(LAPTOP, JSON.stringify(inventoryOf(laptop)))
  await store.machines.setMachineInventory(SANDBOX, JSON.stringify(inventoryOf({})))
  await store.cloudMachines.insert({
    machineId: SANDBOX,
    size: 'medium',
    purpose: 'sandbox',
    provider: null,
    madeForIssueId: null,
    createdByUserId: owner,
    createdAt: new Date().toISOString(),
  })
  await store.repos.addRepo(REPO, LAPTOP, ORIGIN)
  const noScript = { ran: false, failed: false, log: '' }
  if (opts.repo !== false) {
    // An existing checkout has already reported that it carries no setup script.
    const path = '/home/t/sandboxed'
    await store.repos.addRepo(path, SANDBOX, ORIGIN)
    const repoId = await store.repos.resolveRepoIdForPath(path, SANDBOX)
    await store.transact(
      async () =>
        await store.settings.saveProjectReceipt(SANDBOX, {
          repoId,
          path,
          sessionId: 'earlier-session',
          setup: noScript,
        }),
    )
  }
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  cleanups.push(async () => await reg.dispose())

  const put = async (machine: MachineId, path: string, contents: string) => {
    const file = join(root, machine, path)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, contents)
  }
  const ports = (machine: MachineId): CredentialHandlerPorts => ({
    homeDir: join(root, machine),
    snapshotRuntime: async () => ({ env: {}, versions: new Map() }),
    reportInventory: () => {},
  })
  const asked: string[] = []
  const queries = {
    ask: async (kind: AnyMachineQueryKind, machine: MachineId, request: never) => {
      asked.push(`${kind.kind} ${machine}`)
      if (kind.kind === 'login.sandbox-export')
        return await handleSandboxLoginExport(ports(machine), request)
      if (kind.kind === 'login.sandbox-install')
        return await handleSandboxLoginInstall(ports(machine), request)
      throw new Error(`unexpected ${kind.kind}`)
    },
  } as unknown as Pick<MachineQueryService, 'ask'>

  /** The background worker runs the login's row once; a failed attempt is due again at once. */
  const bring = async (harness: Harness = 'codex', now?: () => number) => {
    const kinds = createJobKinds()
    defineSandboxLoginJob(kinds, now ? { now } : {})
    const runner = testRunner({
      database: store.database,
      kinds,
      lane: 'worker',
      holder: 'test-worker',
      machineQueries: () => queries,
    })
    const key = sandboxLoginKey(SANDBOX, harness)
    const row = await store.database.jobs.get(store.workspaceId, SANDBOX_LOGIN.kind, key)
    try {
      await store.database.jobs.schedule({
        workspace: store.workspaceId,
        kind: SANDBOX_LOGIN.kind,
        key,
        lane: 'worker',
        dueAt: 0,
        payloadJson: row?.payloadJson ?? null,
      })
      return await runner.runNow(SANDBOX_LOGIN.kind, store.workspaceId, key)
    } finally {
      await runner.close(0)
    }
  }
  const start = async (agentKind: Harness = 'codex'): Promise<SessionId> => {
    const started = await reg.live.sessions.createSession({
      agentKind,
      cwd: REPO,
      machineId: SANDBOX,
      planTarget: true,
      ownerUserId: owner,
      initialPrompt: 'look at the repository',
    })
    return asSessionId(started.sessionId)
  }
  return { store, reg, owner, root, put, asked, bring, start, noScript }
}

type Rig = Awaited<ReturnType<typeof rig>>

const rowOf = async (store: SessionStore, id: SessionId) => {
  const row = await store.sessions.getSession(id)
  if (!row) throw new Error('no session row')
  return row
}
const runOf = async (store: SessionStore, id: SessionId) =>
  await store.machineCommands.newestOfKindInPartition(`session:${id}`, SESSION_RUN_KIND)
const jobOf = async (r: Rig, harness: Harness = 'codex') =>
  await r.store.database.jobs.get(
    r.store.workspaceId,
    SANDBOX_LOGIN.kind,
    sandboxLoginKey(SANDBOX, harness),
  )
const inSandbox = async (r: Rig, path: string) =>
  await readFile(join(r.root, SANDBOX, path), 'utf8')

async function finishSetup(r: Rig, id: SessionId) {
  const [setup] = await r.store.machineCommands.openOfKind(SANDBOX, 'cloud.projectSetup')
  if (!setup) throw new Error('the clone did not order project setup')
  expect((await rowOf(r.store, id)).startWaitsOn).toBe(setup.id)
  expect(await jobOf(r)).toBeUndefined()
  await endCommandAsMachine(r.store, setup.id, { state: 'succeeded', result: r.noScript })
}

describe('a start in a sandbox', () => {
  it('waits for the copy of the login, then runs signed in; the refresh token never travels', async () => {
    const r = await rig()
    await r.put(LAPTOP, '.codex/auth.json', codexLogin(END))
    const id = await r.start()
    expect(await rowOf(r.store, id)).toMatchObject({
      status: 'starting',
      startWaitsOn: loginWaitId('copy', SANDBOX, 'codex'),
    })
    expect(await runOf(r.store, id)).toBeUndefined()
    // The planned run on the row holds no person's text.
    expect((await rowOf(r.store, id)).startRunJson).not.toContain('look at the repository')

    await r.bring()

    const copy = await inSandbox(r, '.codex/auth.json')
    expect(copy).toContain('acct-1')
    expect(copy).not.toContain(REFRESH)
    expect(await runOf(r.store, id)).toMatchObject({ id: firstStartRunId(id), state: 'waiting' })
    const row = await rowOf(r.store, id)
    expect(row.startWaitsOn ?? null).toBeNull()
    // The next copy is a row's due time, half an hour before this token ends.
    const job = await jobOf(r)
    expect(Math.abs((job?.dueAt ?? 0) - (END - RENEW_BEFORE_MS))).toBeLessThan(5_000)
    expect(job?.payloadJson).not.toContain('FAKE')

    // A second agent finds the copy there: it waits for nothing.
    const second = await r.start()
    expect((await rowOf(r.store, second)).startWaitsOn ?? null).toBeNull()
    expect(await runOf(r.store, second)).toBeDefined()

    // The token ran low: the job brings the laptop's newer one, with no start involved.
    const later = END + 60 * 60_000
    await r.put(LAPTOP, '.codex/auth.json', codexLogin(later))
    await r.bring()
    expect((await heldLogin(r.store, SANDBOX, 'codex'))?.expiresAt).toBe(
      Math.floor(later / 1000) * 1000,
    )
  })

  it('a sandbox that still says it is signed out some minutes after a copy gets another one', async () => {
    const r = await rig()
    await r.put(LAPTOP, '.codex/auth.json', codexLogin(END))
    await r.start()
    await r.bring('codex', () => Date.now() - 10 * 60_000)
    const id = await r.start()
    expect((await rowOf(r.store, id)).startWaitsOn).toBe(loginWaitId('copy', SANDBOX, 'codex'))
    await r.bring()
    expect(r.asked.filter((ask) => ask.startsWith('login.sandbox-install'))).toHaveLength(2)
    expect(await runOf(r.store, id)).toBeDefined()
  })

  it('asks for the login after its clone and project setup have ended', async () => {
    const r = await rig({ repo: false })
    await r.store.settings.applyPreferencePatch(
      r.owner,
      { [SANDBOX_SETUP_PREFERENCE]: true },
      new Date().toISOString(),
    )
    await r.put(LAPTOP, '.codex/auth.json', codexLogin(END))
    const id = await r.start()
    const [clone] = await r.store.machineCommands.openOfKind(SANDBOX, REPO_CLONE_KIND)
    if (!clone) throw new Error('no clone')
    expect((await rowOf(r.store, id)).startWaitsOn).toBe(clone.id)
    expect(await jobOf(r)).toBeUndefined()
    await endCommandAsMachine(r.store, clone.id, {
      state: 'succeeded',
      result: {
        path: '/home/t/podium-repos/sandboxed',
        originUrl: ORIGIN,
        head: 'a'.repeat(40),
        existed: false,
      },
    })
    await finishSetup(r, id)
    expect(await rowOf(r.store, id)).toMatchObject({
      cwd: '/home/t/podium-repos/sandboxed',
      startWaitsOn: loginWaitId('copy', SANDBOX, 'codex'),
    })
    expect(await jobOf(r)).toBeDefined()
    expect(await runOf(r.store, id)).toBeUndefined()
    // A worker can collect setup during this wait. The login alone releases
    // the row, even when no setup worker has run yet.
    expect(
      await r.store.database.jobs.get(r.store.workspaceId, SETUP_REFRESH.kind, r.owner),
    ).toBeDefined()
    await r.bring()
    expect(await runOf(r.store, id)).toMatchObject({ id: firstStartRunId(id), state: 'waiting' })
    expect(await rowOf(r.store, id)).toMatchObject({
      status: 'starting',
      cwd: '/home/t/podium-repos/sandboxed',
    })
  })

  it('fails with a sentence when the machine with the login is offline', async () => {
    const r = await rig()
    await r.store.machineLinks.release(LAPTOP, 'holder-machine')
    const id = await r.start()
    await r.bring()
    await r.bring()
    // Two failed attempts: the start still waits.
    expect((await rowOf(r.store, id)).startWaitsOn).toBe(loginWaitId('copy', SANDBOX, 'codex'))
    for (let i = 0; i < 3 && (await rowOf(r.store, id)).status === 'starting'; i++) await r.bring()
    const row = await rowOf(r.store, id)
    expect(row.status).toBe('exited')
    expect(row.spawnFailure).toBe(
      "Couldn't start: your Codex login is on laptop, which is offline. Connect it and try again. Sign in to Codex in this sandbox, or choose another credential",
    )
    expect(await runOf(r.store, id)).toBeUndefined()
    expect(r.asked).toEqual([])

    // The laptop is back and the person tries again: the run waits for the copy as a first start
    // does, and so does the wake of a session whose token ended while its sandbox slept.
    await r.put(LAPTOP, '.codex/auth.json', codexLogin(END))
    await r.store.machineLinks.hold(LAPTOP, 'holder-machine', 'unix:/run/holder.sock', 1)
    const again = async () =>
      await r.reg.live.issueSessionLifecycle.resurrectSession({ sessionId: id })
    expect(await again()).toMatchObject({ ok: true })
    expect((await rowOf(r.store, id)).startWaitsOn).toBe(loginWaitId('copy', SANDBOX, 'codex'))
    expect(await runOf(r.store, id)).toBeUndefined()
    expect(await again()).toMatchObject({ ok: true })
    await r.bring()
    expect((await rowOf(r.store, id)).startWaitsOn ?? null).toBeNull()
    expect(await runOf(r.store, id)).toMatchObject({ state: 'waiting' })
  })

  it('a start whose login failed runs on another machine instead, as the same session', async () => {
    const r = await rig({ repo: false })
    await r.store.machineLinks.release(LAPTOP, 'holder-machine')
    const id = await r.start()
    const [clone] = await r.store.machineCommands.openOfKind(SANDBOX, REPO_CLONE_KIND)
    await endCommandAsMachine(r.store, clone?.id ?? '', {
      state: 'succeeded',
      result: {
        path: '/home/t/podium-repos/sandboxed',
        originUrl: ORIGIN,
        head: 'a'.repeat(40),
        existed: false,
      },
    })
    await finishSetup(r, id)
    for (let i = 0; i < 6 && (await rowOf(r.store, id)).status === 'starting'; i++) await r.bring()
    expect((await rowOf(r.store, id)).spawnFailure).toContain('which is offline')
    const moved = await startOnTargetInstead(r.store, {
      sessionId: id,
      targetMachineId: LAPTOP,
      asker: { requestedBy: `user:${r.owner}`, accountableMember: r.owner },
    })
    expect(moved).toBe(true)
    expect(await rowOf(r.store, id)).toMatchObject({
      machineId: LAPTOP,
      status: 'starting',
      cwd: REPO,
    })
    expect(await runOf(r.store, id)).toMatchObject({ machineId: LAPTOP, state: 'waiting' })
  })

  it('a sandbox that fails while a start waits for its login ends that wait with its sentence', async () => {
    const r = await rig()
    const id = await r.start()
    await failSandboxStarts(r.store, SANDBOX, 'No room for another sandbox.', Date.now())
    const failed = await rowOf(r.store, id)
    expect(failed).toMatchObject({
      status: 'exited',
      spawnFailure: "Couldn't start: No room for another sandbox.",
    })
    expect(failed.startWaitsOn ?? null).toBeNull()
    // A copy that lands late finds nobody waiting; asked for again, the start waits for it again.
    await r.put(LAPTOP, '.codex/auth.json', codexLogin(END))
    expect(
      await r.reg.live.issueSessionLifecycle.resurrectSession({ sessionId: id }),
    ).toMatchObject({ ok: true })
    expect(await rowOf(r.store, id)).toMatchObject({
      status: 'starting',
      startWaitsOn: loginWaitId('copy', SANDBOX, 'codex'),
    })
    await r.bring()
    expect(await runOf(r.store, id)).toMatchObject({ state: 'waiting' })
  })

  it('a sandbox that is not connected keeps the start waiting until it connects', async () => {
    const r = await rig()
    await r.store.machineLinks.release(SANDBOX, 'holder-machine')
    const id = await r.start()
    await r.bring()
    expect((await jobOf(r))?.parkedAt).not.toBeNull()
    expect((await rowOf(r.store, id)).status).toBe('starting')
    await sandboxConnected(r.store, SANDBOX)
    expect((await jobOf(r))?.parkedAt).toBeNull()
  })

  it('a sleeping sandbox is woken for an agent whose login must come first', async () => {
    const r = await rig()
    const box = async () => {
      const row = await r.store.cloudMachines.get(SANDBOX)
      if (!row) throw new Error('no sandbox row')
      return row
    }
    const sleep = async () =>
      await r.store.transact(async () => {
        await r.store.cloudMachines.setDesired(SANDBOX, 'asleep', (await box()).generation)
        await r.store.cloudMachines.setCapacity(SANDBOX, (await box()).generation, null, null)
        await r.store.cloudMachines.observe(SANDBOX, {
          powerObserved: 'asleep',
          observedAt: new Date().toISOString(),
          failureCode: null,
          failureReason: null,
        })
      })
    const ask = async () =>
      expect(
        await r.reg.live.issueSessionLifecycle.resurrectSession({ sessionId: id }),
      ).toMatchObject({ ok: true })
    const id = await r.start()
    await failSandboxStarts(r.store, SANDBOX, 'The code did not arrive.', Date.now())
    await sleep()
    await ask()
    // The run that wakes a machine is only made once the login is there.
    expect(await runOf(r.store, id)).toBeUndefined()
    expect((await rowOf(r.store, id)).startWaitsOn).toBe(loginWaitId('copy', SANDBOX, 'codex'))
    expect((await box()).powerDesired).toBe('awake')
    // Parked and asleep again before it came: whoever asks next wakes it again.
    await r.store.sessions.updateColumns(fixtureWriteScope(), id, { status: 'hibernated' }, {})
    await sleep()
    await ask()
    expect((await box()).powerDesired).toBe('awake')
  })

  it('a harness whose login is never copied waits for the sign-in, which starts it', async () => {
    const r = await rig({ laptop: { cursor: { in: true, fingerprint: 'cursor-account' } } })
    const id = await r.start('cursor')
    expect((await rowOf(r.store, id)).startWaitsOn).toBe(loginWaitId('sign-in', SANDBOX, 'cursor'))
    expect(await jobOf(r, 'cursor')).toBeUndefined()
    const signedIn = inventoryOf({ cursor: { in: true } })
    await r.store.machines.setMachineInventory(SANDBOX, JSON.stringify(signedIn))
    await sandboxSignInReported(r.store, SANDBOX, signedIn as never)
    expect((await rowOf(r.store, id)).startWaitsOn ?? null).toBeNull()
    expect(await runOf(r.store, id)).toBeDefined()
    expect(r.asked).toEqual([])
  })

  it('says to choose when the member has several accounts, and respects one turned off', async () => {
    const r = await rig({ laptop: { codex: { in: true, fingerprint: 'one' } } })
    await r.store.machines.upsertMachine({
      id: 'm-9336-desk',
      name: 'desk',
      hostname: 'desk',
      tokenHash: 'desk',
      ownerUserId: r.owner,
    })
    await r.store.machines.setMachineInventory(
      'm-9336-desk',
      JSON.stringify(inventoryOf({ codex: { in: true, fingerprint: 'two' } })),
    )
    const id = await r.start()
    expect((await rowOf(r.store, id)).spawnFailure).toContain(
      'you are signed in to 2 Codex accounts. Choose one',
    )
    await r.store.nativeLogins.setOptIn(r.owner, 'codex', 'two', false, new Date().toISOString())
    await r.start()
    expect((await heldLogin(r.store, SANDBOX, 'codex'))?.fingerprint).toBe('one')
  })
})

describe('the subscription a start picks by itself', () => {
  it('is the one in the vault, never an API key, and none of several', async () => {
    const r = await rig()
    const add = async (type: string) =>
      (await r.store.credentials.insert({ ownerUserId: r.owner, label: type, type })).id
    const pick = async (machineId: MachineId = SANDBOX) =>
      await sandboxSubscription(r.store, {
        machineId,
        harness: 'claude-code',
        ownerUserId: r.owner,
      })
    await add('anthropic.api-key')
    expect(await pick()).toBeNull()
    const token = await add('anthropic.claude-token')
    expect(await pick()).toBe(token)
    // On the person's own machine nothing is picked: today's rules.
    expect(await pick(LAPTOP)).toBeNull()
    await add('anthropic.claude-token')
    expect(await pick()).toBeNull()
  })
})

describe('the copy between machines stays away from sandboxes', () => {
  it('a ticked login is never copied whole into one', async () => {
    const r = await rig()
    await r.store.nativeLogins.setOptIn(r.owner, 'codex', ACCOUNT, true, new Date().toISOString())
    const decided = await new LoginPropagationService({ store: r.store }).schedule({
      targetMachineId: SANDBOX,
      agentKind: 'codex',
      force: true,
    })
    expect(decided).toEqual({
      status: 'skipped',
      reason: 'a sandbox gets a login when a session needs it',
    })
  })
})
