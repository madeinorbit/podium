/** Two independent daemon processes, states, HOME directories and machine
 * identities. This proves real file transport and ownership, not provider login
 * execution or the native desktop/phone storage boundary. */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { askMachine } from '@podium/client-core/machine-queries'
import { asMachineId, type MachineId } from '@podium/model'
import {
  CAP_CREDENTIAL_IDENTITY_GUARD,
  MACHINE_QUERY_KINDS,
  wireSchemaDigest,
} from '@podium/protocol'
import { ensureInstanceStateIdentity } from '@podium/runtime/instance'
import {
  createMachineSupervisorConnection,
  loadSupervisorState,
  type MachineSupervisorConnection,
  saveSupervisorState,
} from '@podium/runtime/machine-supervisor'
import { afterEach, describe, expect, it } from 'vitest'
import { loadIdentity } from '../../apps/daemon/src/identity'
import {
  startTwoMemberInstance,
  type TwoMemberInstance,
} from '../../apps/server/src/test-support/two-member-instance'
import { type DaemonProcessHandle, startDaemonProcess } from './daemon-restart-harness'

describe('two members on independent machine processes', () => {
  let f: TwoMemberInstance | undefined
  const children: DaemonProcessHandle[] = []
  const supervisors: MachineSupervisorConnection[] = []
  const dirs: string[] = []
  afterEach(async () => {
    for (const child of children.splice(0).reverse()) await child.stop()
    for (const supervisor of supervisors.splice(0)) supervisor.close()
    await f?.close()
    f = undefined
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('enrolls independent machines and enforces file and git access', async () => {
    f = await startTwoMemberInstance()
    const machines = new Map<
      'alice' | 'bob',
      { id: MachineId; root: string; home: string; pid: number }
    >()
    for (const who of ['alice', 'bob'] as const) {
      const dir = mkdtempSync(join(tmpdir(), `mu-6303-${who}-`))
      dirs.push(dir)
      const root = join(dir, 'checkout')
      const home = join(dir, 'home')
      const state = join(dir, 'state')
      for (const path of [root, home, state]) mkdirSync(path, { recursive: true })
      ensureInstanceStateIdentity({ instanceId: `mu6303-${who}`, dir: state })
      writeFileSync(join(root, 'member.txt'), `${who}'s independent machine`)
      execFileSync('git', ['init', '--quiet', '--initial-branch=main', root])
      execFileSync('git', ['-C', root, 'add', 'member.txt'])
      execFileSync('git', [
        '-C',
        root,
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.hooksPath=/dev/null',
        'commit',
        '--quiet',
        '-m',
        'Machine fixture',
      ])
      // Every member enrolls into their own custody (POD-6883). The cross-user
      // file/git refusals below exercise the resulting independent owners.
      const { code } = await (await f.as(who)).trpc.machines.pairingCode.mutate({})
      // Current enrollment belongs to the machine supervisor. A bare daemon's
      // legacy pairCode option does not enroll it or prove connectivity.
      const supervisorState = loadSupervisorState(state)
      supervisorState.assignment = { server: false, agentExecution: true }
      supervisorState.generation = 1
      saveSupervisorState(state, supervisorState)
      const supervisor = createMachineSupervisorConnection({
        // Every live dial resolves its address through /live/where (POD-9105).
        liveDirectory: true,
        serverUrl: `ws://127.0.0.1:${f.handle.port}`,
        stateDir: state,
        state: supervisorState,
        pairCode: code,
        name: `release-${who}`,
        build: {
          appVersion: 'fixture',
          wireSchemaDigest: wireSchemaDigest(),
          supervisorGeneration: 1,
        },
        deliveryCaps: [],
        report: () => ({
          server: { policy: 'disabled', state: 'stopped', observedAt: new Date().toISOString() },
          // Available, as a running daemon reports it: a degraded agent service may not host
          // repositories, so folder browsing below would be refused (POD-2700).
          agentExecution: {
            policy: 'enabled',
            state: 'available',
            observedAt: new Date().toISOString(),
          },
        }),
        onGrant: () => {},
      })
      supervisors.push(supervisor)
      supervisor.start()
      expect(await supervisor.waitUntilConnected(15_000)).toBe(true)
      expect(loadSupervisorState(state).enrolledPublicKey).toBeTruthy()
      const child = await startDaemonProcess({
        dir,
        inheritEnv: false,
        env: {
          PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
          NODE_ENV: 'test',
          PODIUM_DEVELOPMENT: '1',
          LANG: 'C.UTF-8',
          HOME: home,
          PODIUM_STATE_DIR: state,
          PODIUM_AGENT_HOME: join(dir, 'agent-home'),
          PODIUM_INSTANCE: `mu6303-${who}`,
          PODIUM_NO_RELAY: '1',
          XDG_CONFIG_HOME: join(dir, 'xdg-config'),
          XDG_CACHE_HOME: join(dir, 'xdg-cache'),
          XDG_DATA_HOME: join(dir, 'xdg-data'),
        },
        options: {
          serverUrl: `ws://127.0.0.1:${f.handle.port}`,
          identityDir: state,
          backend: 'none',
          discovery: { background: false, homeDir: home, cachePath: join(dir, 'discovery.db') },
          metrics: { background: false },
          hooks: { port: 0, settingsDir: join(dir, 'hooks') },
          agentRelay: { port: 0 },
        },
      })
      children.push(child)
      const { machineId } = loadIdentity({ dir: state })
      await expect
        .poll(() => f!.handle.registry.live.machines.linkedHere(machineId), { timeout: 25_000 })
        .toBe(true)
      machines.set(who, { id: machineId, root, home, pid: child.pid })
      await f.handle.registry.sessionStore.repos.addRepo(root, asMachineId(machineId))
      expect(await f.handle.registry.sessionStore.machines.custodian(asMachineId(machineId))).toBe(
        f.members[who].id,
      )
      expect(
        f.handle.registry.live.machines.daemonSupports(
          asMachineId(machineId),
          CAP_CREDENTIAL_IDENTITY_GUARD,
        ),
      ).toBe(true)
    }
    const aliceMachine = machines.get('alice')!
    const bobMachine = machines.get('bob')!
    expect(aliceMachine.pid).not.toBe(bobMachine.pid)
    expect(aliceMachine.id).not.toBe(bobMachine.id)
    const alice = (await f.as('alice')).trpc
    const bob = (await f.as('bob')).trpc
    const file = (machine: typeof aliceMachine) => ({
      machineId: machine.id,
      root: machine.root,
      path: join(machine.root, 'member.txt'),
    })
    await expect(
      askMachine(alice, MACHINE_QUERY_KINDS.fileRead, aliceMachine.id, {
        root: aliceMachine.root,
        path: file(aliceMachine).path,
      }),
    ).resolves.toMatchObject({
      ok: true,
      content: "alice's independent machine",
    })
    await expect(
      askMachine(bob, MACHINE_QUERY_KINDS.fileRead, bobMachine.id, {
        root: bobMachine.root,
        path: file(bobMachine).path,
      }),
    ).resolves.toMatchObject({
      ok: true,
      content: "bob's independent machine",
    })
    await expect(
      askMachine(alice, MACHINE_QUERY_KINDS.gitRead, aliceMachine.id, {
        op: 'statusProbe',
        cwd: aliceMachine.root,
      }),
    ).resolves.toMatchObject({ ok: true })
    await expect(
      askMachine(bob, MACHINE_QUERY_KINDS.gitRead, bobMachine.id, {
        op: 'statusProbe',
        cwd: bobMachine.root,
      }),
    ).resolves.toMatchObject({ ok: true })
    expect(
      await askMachine(alice, MACHINE_QUERY_KINDS.fileSearch, aliceMachine.id, {
        cwd: aliceMachine.root,
        query: 'member',
        limit: 6,
      }),
    ).toEqual({ paths: ['member.txt'] })
    expect(
      await askMachine(alice, MACHINE_QUERY_KINDS.gitRead, aliceMachine.id, {
        op: 'logPanel',
        cwd: aliceMachine.root,
      }),
    ).toMatchObject({ ok: true, output: expect.stringContaining('Machine fixture') })
    // Admin role grants no file access; Bob's task access grants no machine use.
    await expect(
      askMachine(alice, MACHINE_QUERY_KINDS.fileRead, bobMachine.id, {
        root: bobMachine.root,
        path: file(bobMachine).path,
      }),
    ).rejects.toThrow(/not found/i)
    await expect(
      askMachine(bob, MACHINE_QUERY_KINDS.fileRead, aliceMachine.id, {
        root: aliceMachine.root,
        path: file(aliceMachine).path,
      }),
    ).rejects.toThrow(/not found/i)
    await expect(
      askMachine(alice, MACHINE_QUERY_KINDS.gitRead, bobMachine.id, {
        op: 'statusProbe',
        cwd: bobMachine.root,
      }),
    ).rejects.toThrow(/not found/i)
    await expect(
      askMachine(bob, MACHINE_QUERY_KINDS.gitRead, aliceMachine.id, {
        op: 'statusProbe',
        cwd: aliceMachine.root,
      }),
    ).rejects.toThrow(/not found/i)
    // FOLDER BROWSING IS A MACHINE QUERY (POD-8022), asked through client-core's `askMachine`
    // of a real daemon process: the member's own machine lists its home folder, and a member
    // who may not use the machine is refused `forbidden` before anything reaches it.
    const homeListing = await askMachine(alice, MACHINE_QUERY_KINDS.dirBrowse, aliceMachine.id, {})
    expect(homeListing.homePath).toBe(aliceMachine.home)
    expect(homeListing.path).toBe(realpathSync(aliceMachine.home))
    await expect(
      askMachine(bob, MACHINE_QUERY_KINDS.dirBrowse, aliceMachine.id, {}),
    ).rejects.toMatchObject({ reason: 'forbidden' })
    await alice.machines.share.mutate({
      id: aliceMachine.id,
      grantee: f.members.bob.id,
      verb: 'use',
      acknowledgeSharedMachine: true,
    })
    await expect(
      askMachine(bob, MACHINE_QUERY_KINDS.fileRead, aliceMachine.id, {
        root: aliceMachine.root,
        path: file(aliceMachine).path,
      }),
    ).resolves.toMatchObject({
      ok: true,
      content: "alice's independent machine",
    })
    // Granted `use`, Bob may list Alice's folders too.
    await expect(
      askMachine(bob, MACHINE_QUERY_KINDS.dirBrowse, aliceMachine.id, { path: aliceMachine.root }),
    ).resolves.toMatchObject({ path: realpathSync(aliceMachine.root) })
    await expect(
      askMachine(bob, MACHINE_QUERY_KINDS.gitRead, aliceMachine.id, {
        op: 'statusProbe',
        cwd: aliceMachine.root,
      }),
    ).resolves.toMatchObject({ ok: true })
    await expect(
      bob.files.write.mutate({
        ...file(aliceMachine),
        content: 'Bob wrote on the shared checkout',
      }),
    ).resolves.toMatchObject({ ok: true })
    expect(readFileSync(join(aliceMachine.root, 'member.txt'), 'utf8')).toBe(
      'Bob wrote on the shared checkout',
    )
    expect(readFileSync(join(bobMachine.root, 'member.txt'), 'utf8')).toBe(
      "bob's independent machine",
    )
    // An allowed root on Alice's machine is not a root on Bob's own machine.
    await expect(
      askMachine(bob, MACHINE_QUERY_KINDS.fileRead, bobMachine.id, {
        root: aliceMachine.root,
        path: file(aliceMachine).path,
      }),
    ).rejects.toThrow(/known repository/i)
    // The fixture's existing private session remains a separate server control;
    // same-machine session-use controls are in two-member-release-safety.test.ts.
    await expect(bob.sessions.read.query({ sessionId: f.sessions.alice })).rejects.toThrow(
      'NOT_FOUND',
    )
  }, 180_000)
})
