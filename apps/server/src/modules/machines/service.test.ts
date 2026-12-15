import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bundledDescriptorFor } from '@podium/harness/browser'
import type { AgentKind, Inventory, MachineId, UserId } from '@podium/model'
import {
  asAgentIdentityId,
  asMachineId,
  asSessionId,
  asUserId,
  firstAdminMemberId,
  isMachineOfflineForLiveTerminal,
} from '@podium/model'
import type {
  DaemonPtyInputBatch,
  HarnessDescriptorWire,
  MachineSupervisorControlMessage,
} from '@podium/protocol'
import { CAP_TERMINAL_INPUT_RECEIPTS_V1 } from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { mintSigningKeyPair, publicKeyWire } from '@podium/runtime/signing'
import { TRPCError } from '@trpc/server'
import { describe, expect, test, vi } from 'vitest'
import type { CommandPrincipal } from '../../command-principal'
import { openEnrollmentLedger } from '../../enrollment-ledger'
import { composeLedger } from '../../ledger-composition'
import type { MachineOwnershipIndex } from '../../machine-access'
import { asSystemWrite } from '../../plain-command-scope'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { SessionStore } from '../../store'
import { changeLogCommit } from '../../store/change-log-commit'
import { memberFacts } from '../../store/fixtures/test-support'
import { emptyLocalRefreshStore, settleLocalRefresh } from '../../test-support/local-refresh'
import { openTestStore } from '../../test-support/open-test-store'
import { seedRows } from '../../test-support/seed-rows'
import { EventBus } from '../bus'
import { localRefreshOf } from '../local-refresh'
import { machinesForPrincipal } from '../sessions/command-ctx'
import type { Send } from '../sessions/session'
import { sha256 } from './enrollment'
import { HostSetup } from './host-setup'
import {
  disclosedBindingFacts,
  type MachinesDeps,
  MachinesService,
  type PairingGrant,
} from './service'

/** Only the socket bookkeeping is exercised here — none of these paths touch the store. */
function makeService(): MachinesService {
  const deps = {
    instanceId: 'default',
    // POD-2700: `attach` records the durable `daemon` component, so the store
    // stub has to answer that write. `false` = "nothing changed", which is the
    // truthful answer for a fixture with no rows and keeps these socket-identity
    // tests about sockets.
    store: {
      ...emptyLocalRefreshStore(),
      machines: {
        getMachine: async () => ({ revokedAt: null }),
        addMachineComponent: () => false,
        setAvailability: async () => {},
        setPresenceSource: () => {},
      },
    } as unknown as MachinesDeps['store'],
    hostMachine: { id: asMachineId('host-under-test') },
  } satisfies MachinesDeps
  return new MachinesService(deps)
}

test('default machine refuses without an available assigned daemon, then selects the reported daemon', async () => {
  const { svc, store } = await storedService()
  try {
    await expect(svc.defaultMachine()).rejects.toThrow('no assigned and available daemon')
    const serverOnly = asMachineId('server-only')
    await store.machines.upsertMachine({
      id: serverOnly,
      name: 'server',
      hostname: 'server',
      tokenHash: 'test',
      ownerUserId: firstAdminMemberId(),
      assignment: { server: true, agentExecution: false },
    })
    await svc.attach(serverOnly, () => {})
    await expect(svc.defaultMachine()).rejects.toThrow('no assigned and available daemon')
    await svc.attach(MACHINE, () => {})
    expect(await svc.defaultMachine()).toBe(MACHINE)
    svc.detach(MACHINE)
    await expect(svc.defaultMachine()).rejects.toThrow('no assigned and available daemon')
  } finally {
    svc.dispose()
    await store.close()
  }
})

const MACHINE = asMachineId('vmi')

/**
 * A `machineInventory` report (and, given, a `machineHarnessDescriptors` one) applied as the
 * report batch applies it (POD-8005): in one transaction, the after-commit work once it
 * committed. Returns whether the saved inventory changed.
 */
async function applyInventory(
  svc: MachinesService,
  store: SessionStore,
  machineId: MachineId,
  inventory: Inventory,
  descriptors?: HarnessDescriptorWire[],
): Promise<boolean> {
  let changed = false
  await store.transact(async () => {
    changed = await svc.applyInventoryReport(machineId, inventory)
    if (descriptors) await svc.applyHarnessDescriptorsReport(machineId, descriptors)
  })
  if (changed) await svc.inventoryChangeCommitted(machineId)
  return changed
}
/** A keystroke — the message class that silently queued into the void during the outage. */
const keystroke: ControlMessage = { type: 'input', sessionId: asSessionId('s1'), data: 'ls\r' }

function recorder(): { send: Send<ControlMessage>; got: ControlMessage[] } {
  const got: ControlMessage[] = []
  return { send: (m) => got.push(m), got }
}

async function storedService(
  recoveryOnly = false,
): Promise<{ svc: MachinesService; store: SessionStore }> {
  const store = await SessionStore.open(':memory:', undefined, { changeCapture: 'whenLogAttaches' })
  await store.machines.upsertMachine({
    assignment: { server: false, agentExecution: true },
    id: MACHINE,
    name: 'vmi',
    hostname: 'vmi.local',
    tokenHash: 'token-hash',
    ownerUserId: firstAdminMemberId(),
  })
  const svc = new MachinesService({
    instanceId: 'default',
    store,
    recoveryOnly,
    hostMachine: { id: store.hostMachine!.id },
  } satisfies MachinesDeps)
  return { svc, store }
}

describe('MachinesService daemon socket identity', () => {
  test('a superseded socket’s late close does not evict the reconnected daemon', async () => {
    // Reproduces the 2026-07-09 vmi outage: the daemon reconnects while its previous
    // socket is wedged; the keepalive sweep terminates the old socket a beat later and
    // its `close` fires. Keyed only by machineId, that close deleted the FRESH send —
    // leaving the machine unroutable while its daemon sat happily connected.
    const svc = makeService()
    const old = recorder()
    const fresh = recorder()

    await svc.attach(MACHINE, old.send)
    await svc.attach(MACHINE, fresh.send) // daemon reconnects, replacing the registration

    const detached = svc.detach(MACHINE, old.send) // the dead socket's late close

    expect(detached).toBe(false)
    expect(svc.linkedHere(MACHINE)).toBe(true)

    // and control messages still reach the live socket rather than queueing forever
    svc.toMachine(MACHINE, keystroke)
    expect(fresh.got).toEqual([keystroke])
    expect(old.got).toEqual([])
  })

  test('the current socket’s close detaches the machine', async () => {
    const svc = makeService()
    const only = recorder()

    await svc.attach(MACHINE, only.send)
    const detached = svc.detach(MACHINE, only.send)

    expect(detached).toBe(true)
    expect(svc.linkedHere(MACHINE)).toBe(false)
  })

  test('an unidentified detach still drops the socket (legacy callers)', async () => {
    const svc = makeService()
    await svc.attach(MACHINE, recorder().send)

    expect(svc.detach(MACHINE)).toBe(true)
    expect(svc.linkedHere(MACHINE)).toBe(false)
  })

  test('one local participant owns update grants while the daemon keeps session traffic', async () => {
    const svc = makeService()
    const daemon = recorder()
    const local: ControlMessage[] = []
    const participant = (message: Extract<ControlMessage, { type: 'updateGrant' }>) =>
      local.push(message)
    const grant = {
      type: 'updateGrant',
      grantId: 'g1',
      target: {
        version: '0.4.2',
        critical: false,
        artifacts: {
          headless: {
            delivery: 'feed',
            platforms: {
              'linux-x86_64': { url: 'https://x.test/a', digest: 'd', signature: 's' },
            },
          },
        },
      },
    } as ControlMessage

    await svc.attach(MACHINE, daemon.send)
    svc.attachUpdateParticipant(MACHINE, participant)
    svc.toMachine(MACHINE, keystroke)
    svc.toMachine(MACHINE, grant)

    expect(daemon.got).toEqual([keystroke])
    expect(local).toEqual([grant])
    expect(() => svc.attachUpdateParticipant(MACHINE, () => {})).toThrow(/already has/i)
  })

  test('flushes a queued session frame and drops typed input while offline (POD-8023)', async () => {
    const svc = makeService()
    const events: string[] = []
    const input: DaemonPtyInputBatch = {
      sessionId: asSessionId('s1'),
      inputOrigin: 'human',
      bytes: Uint8Array.of(0, 0xff, 0x1b),
    }
    const kill: ControlMessage = { type: 'kill', sessionId: asSessionId('s1') }
    svc.toMachine(MACHINE, keystroke)
    svc.toPtyInput(MACHINE, input)
    svc.toMachine(MACHINE, kill)
    await svc.attach(MACHINE, {
      send: (message) => events.push(message.type),
      sendInput: () => events.push('input'),
    })
    await svc.flushQueued(MACHINE)
    // Typed bytes, as a frame or canonical, are never typed later; the kill still goes.
    expect(events).toEqual(['kill'])
    // Counterfactual: with the link up, canonical input goes out unchanged.
    svc.toPtyInput(MACHINE, input)
    expect(events).toEqual(['kill', 'input'])
  })

  test('adapts canonical input to legacy base64 only at a function transport', async () => {
    const svc = makeService()
    const sent: ControlMessage[] = []
    const input: DaemonPtyInputBatch = {
      sessionId: asSessionId('s1'),
      inputOrigin: 'human',
      bytes: Uint8Array.of(0, 0xff, 0x1b),
    }
    await svc.attach(MACHINE, (message) => sent.push(message))
    svc.toPtyInput(MACHINE, input)
    expect(sent).toEqual([
      {
        type: 'input',
        sessionId: asSessionId('s1'),
        inputOrigin: 'human',
        data: Buffer.from(input.bytes).toString('base64'),
      },
    ])
  })
})

describe('MachinesService supervisor presence', () => {
  const build = {
    appVersion: '0.5.0',
    wireSchemaDigest: 'new-schema',
    installKind: 'installed',
  } as const
  const grant = {
    type: 'updateGrant',
    grantId: 'g-supervisor',
    target: {
      version: '0.5.1',
      critical: false,
      artifacts: {},
    },
  } as ControlMessage

  test('keeps a daemon failure online and degraded, then routes the grant only to the supervisor', async () => {
    const { svc } = await storedService()
    const daemon = recorder()
    const participant: ControlMessage[] = []
    const supervisor: MachineSupervisorControlMessage[] = []
    const observedAt = '2026-08-26T12:00:00.000Z'
    await svc.attach(MACHINE, daemon.send)
    svc.attachUpdateParticipant(MACHINE, (message) => participant.push(message))
    await svc.attachSupervisor(MACHINE, (message) => supervisor.push(message), build, [
      'update.delivery.feed',
    ])
    await svc.recordSupervisorReport(
      MACHINE,
      {
        server: { policy: 'enabled', state: 'available', observedAt },
        agentExecution: { policy: 'enabled', state: 'available', observedAt },
      },
      observedAt,
    )
    expect(supervisor[0]).toEqual({
      type: 'serviceAssignment',
      assignment: { server: false, agentExecution: true },
    })

    svc.detach(MACHINE, daemon.send)
    expect((await svc.listMachines())[0]).toMatchObject({
      online: true,
      presenceSource: 'supervisor',
      appVersion: '0.5.0',
      services: {
        agentExecution: {
          policy: 'enabled',
          state: 'stopped',
          reason: 'agent execution plane is disconnected',
        },
      },
    })

    svc.toMachine(MACHINE, grant)
    expect(supervisor.at(-1)).toEqual(grant)
    expect(participant).toEqual([])
    expect(daemon.got).toEqual([])
  })

  test('POD-4830: a supervised daemon detach reads offline for live terminals (banner follows presence)', async () => {
    // Starts from the server's detach — the broken link in POD-4830. The daemon
    // freeze in the field left `online` true (degraded, by design) while the
    // execution plane was gone, so a banner reading only `online` never showed
    // (107 s past the grace, chip blue, no banner). The live-terminal predicate
    // must read the daemon too, in both directions.
    const { svc, store } = await storedService()
    try {
      const daemon = recorder()
      const supervisor: MachineSupervisorControlMessage[] = []
      await svc.attach(MACHINE, daemon.send)
      await svc.attachSupervisor(MACHINE, (message) => supervisor.push(message), build, [
        'update.delivery.feed',
      ])
      // Online with the daemon attached: no banner.
      expect(isMachineOfflineForLiveTerminal((await svc.listMachines())[0]!)).toBe(false)

      svc.detach(MACHINE, daemon.send)
      const offlineRow = (await svc.listMachines())[0]!
      // The producer keeps `online` true (degraded) — the banner must still fire.
      expect(offlineRow).toMatchObject({ online: true, availability: { daemon: false } })
      expect(isMachineOfflineForLiveTerminal(offlineRow)).toBe(true)

      // Reattach: the banner clears without any re-read.
      await svc.attach(MACHINE, daemon.send)
      expect(isMachineOfflineForLiveTerminal((await svc.listMachines())[0]!)).toBe(false)
    } finally {
      svc.dispose()
      await store.close()
    }
  })

  test.each([
    false,
    true,
  ])('retains recovery transport without writes while sealed (boot=%s)', async (recoveryOnly) => {
    const { svc, store } = await storedService(recoveryOnly)
    const daemon = recorder()
    const old = (_message: MachineSupervisorControlMessage) => {}
    const fresh = (_message: MachineSupervisorControlMessage) => {}
    await store.beginTransferFence()
    // Explicit recovery mode also protects callers that do not expose a live fence.
    const bootFence = recoveryOnly
      ? vi.spyOn(store, 'transferFenceActive', 'get').mockReturnValue(false)
      : undefined
    const before = await store.machines.getMachine(MACHINE)
    try {
      await svc.attach(MACHINE, daemon.send, ['recovery-cap'])
      await svc.attachSupervisor(MACHINE, old, build, ['update.delivery.feed'])
      await svc.attachSupervisor(MACHINE, fresh, build, ['update.delivery.feed'])
      expect(await svc.detachSupervisor(MACHINE, old)).toBe(false)
      expect(await svc.detachSupervisor(MACHINE, fresh)).toBe(true)
      await svc.recordComponent(MACHINE, 'daemon')
      await svc.recordLegacyBuild(MACHINE, build, [], new Date().toISOString())
      await svc.attachSupervisor(MACHINE, fresh, build, ['update.delivery.feed'])
      const status = {
        policy: 'enabled' as const,
        state: 'available' as const,
        observedAt: new Date().toISOString(),
      }
      await svc.recordSupervisorReport(
        MACHINE,
        { server: status, agentExecution: status },
        status.observedAt,
      )
      await svc.resumeAfterTransferFence()
      expect(await store.machines.getMachine(MACHINE)).toEqual(before)
      expect(svc.daemonSupports(MACHINE, 'recovery-cap')).toBe(true)
      svc.toMachine(MACHINE, keystroke)
      expect(daemon.got).toEqual([keystroke])
      if (!recoveryOnly) {
        await store.endTransferFence()
        await svc.resumeAfterTransferFence()
        expect((await store.machines.getMachine(MACHINE))?.components).toContain('daemon')
      }
    } finally {
      bootFence?.mockRestore()
      await store.close()
    }
  })

  test('fences a replaced supervisor and keeps the successor authoritative', async () => {
    const { svc } = await storedService()
    const old: MachineSupervisorControlMessage[] = []
    const successor: MachineSupervisorControlMessage[] = []
    const oldSend = (message: MachineSupervisorControlMessage) => old.push(message)
    const successorSend = (message: MachineSupervisorControlMessage) => successor.push(message)

    await svc.attachSupervisor(MACHINE, oldSend, build, ['update.delivery.feed'])
    await svc.attachSupervisor(MACHINE, successorSend, build, ['update.delivery.feed'])
    expect(await svc.detachSupervisor(MACHINE, oldSend)).toBe(false)
    svc.toMachine(MACHINE, grant)

    expect(successor.at(-1)).toEqual(grant)
    expect(old).toHaveLength(1)
  })

  /**
   * POD-3752. The observed coordinator handover: the successor parent attaches,
   * and 15 ms later the OUTGOING parent's own reconnect lands on the successor's
   * server carrying the version it is about to stop running. Arrival order is not
   * identity — the incarnation number is, and an older one may not write the row
   * or take the map slot the successor holds.
   */
  test('refuses a superseded parent hello and leaves the successor owning the row', async () => {
    const { svc } = await storedService()
    const outgoing: MachineSupervisorControlMessage[] = []
    const successor: MachineSupervisorControlMessage[] = []
    const outgoingSend = (message: MachineSupervisorControlMessage) => outgoing.push(message)
    const successorSend = (message: MachineSupervisorControlMessage) => successor.push(message)
    const oldBuild = { ...build, appVersion: '0.5.0', supervisorGeneration: 7 }
    const newBuild = { ...build, appVersion: '0.5.1', supervisorGeneration: 8 }

    expect(await svc.attachSupervisor(MACHINE, outgoingSend, oldBuild, [])).toBe('attached')
    expect(await svc.attachSupervisor(MACHINE, successorSend, newBuild, [])).toBe('attached')
    // The late reconnect of the parent that is on its way out.
    expect(await svc.attachSupervisor(MACHINE, outgoingSend, oldBuild, [])).toBe('superseded')

    expect((await svc.listMachines())[0]).toMatchObject({
      appVersion: '0.5.1',
      presenceSource: 'supervisor',
    })
    // No map displacement either: the grant still reaches the successor.
    svc.toMachine(MACHINE, grant)
    expect(successor.at(-1)).toEqual(grant)
    // ...and the outgoing parent's close cannot detach the successor.
    expect(await svc.detachSupervisor(MACHINE, outgoingSend)).toBe(false)
    expect((await svc.listMachines())[0]).toMatchObject({ appVersion: '0.5.1' })
  })

  /** Rollback: once the newer incarnation's socket is gone, an older one may serve again. */
  test('lets an older incarnation attach again after the newer socket closes', async () => {
    const { svc } = await storedService()
    const outgoingSend = (_message: MachineSupervisorControlMessage) => {}
    const successorSend = (_message: MachineSupervisorControlMessage) => {}
    const oldBuild = { ...build, appVersion: '0.5.0', supervisorGeneration: 7 }
    const newBuild = { ...build, appVersion: '0.5.1', supervisorGeneration: 8 }

    await svc.attachSupervisor(MACHINE, successorSend, newBuild, [])
    expect(await svc.detachSupervisor(MACHINE, successorSend)).toBe(true)
    expect(await svc.attachSupervisor(MACHINE, outgoingSend, oldBuild, [])).toBe('attached')
    expect((await svc.listMachines())[0]).toMatchObject({ appVersion: '0.5.0' })
  })

  /**
   * Mixed fleet: a parent from a build that predates the fence sends no number at
   * all. It reads as incarnation 0 — it can serve when nothing newer is attached,
   * and can never displace one that is.
   */
  test('treats a hello without an incarnation number as the oldest one', async () => {
    const { svc } = await storedService()
    const unstamped = (_message: MachineSupervisorControlMessage) => {}
    const stamped = (_message: MachineSupervisorControlMessage) => {}

    const legacy = { ...build, appVersion: '0.5.0' }
    const fenced = { ...build, appVersion: '0.5.1', supervisorGeneration: 1 }

    expect(await svc.attachSupervisor(MACHINE, unstamped, legacy, [])).toBe('attached')
    expect(await svc.attachSupervisor(MACHINE, stamped, fenced, [])).toBe('attached')
    expect(await svc.attachSupervisor(MACHINE, unstamped, legacy, [])).toBe('superseded')
    expect((await svc.listMachines())[0]).toMatchObject({ appVersion: '0.5.1' })
  })

  /** An ordinary reconnect of the SAME incarnation is not a supersession. */
  test('lets the attached incarnation reconnect on a new socket', async () => {
    const { svc } = await storedService()
    const first = (_message: MachineSupervisorControlMessage) => {}
    const second = (_message: MachineSupervisorControlMessage) => {}
    const stamped = { ...build, supervisorGeneration: 3 }

    await svc.attachSupervisor(MACHINE, first, stamped, [])
    expect(await svc.attachSupervisor(MACHINE, second, stamped, [])).toBe('attached')
    expect(await svc.detachSupervisor(MACHINE, first)).toBe(false)
  })

  test('uses the same thirty-second grace before a detached supervisor becomes offline', async () => {
    vi.useFakeTimers()
    try {
      const { svc } = await storedService()
      const send = (_message: MachineSupervisorControlMessage) => {}
      await svc.attachSupervisor(MACHINE, send, build, ['update.delivery.feed'])
      expect(await svc.detachSupervisor(MACHINE, send)).toBe(true)
      expect((await svc.listMachines())[0]?.online).toBe(true)

      vi.advanceTimersByTime(30_001)
      expect((await svc.listMachines())[0]?.online).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('promoted server host identity', () => {
  test('a server-only promoted host reuses its target row without minting another machine', async () => {
    const source = asMachineId('former-host')
    const target = asMachineId('promoted-host')
    const store = await SessionStore.open(
      ':memory:',
      { id: target },
      { changeCapture: 'whenLogAttaches' },
    )
    for (const id of [source, target]) {
      await store.machines.upsertMachine({
        assignment: { server: false, agentExecution: true },
        id,
        name: id,
        hostname: id,
        tokenHash: sha256(`${id}-secret`),
        ownerUserId: firstAdminMemberId(),
      })
    }
    const svc = new MachinesService({
      instanceId: 'default',
      store,
      hostMachine: { id: target },
    } satisfies MachinesDeps)
    const before = (await store.machines.listMachines()).map(({ id }) => id)

    expect(svc.linkedHereIds()).toEqual([])
    expect(await svc.ensureHostMachine('promoted-hostname', 'promoted-secret')).toBe(target)
    expect((await store.machines.listMachines()).map(({ id }) => id)).toEqual(before)
    expect(await store.machines.getMachine(target)).toMatchObject({
      id: target,
      hostname: 'promoted-hostname',
    })
    await store.close()
  })
})

describe('MachinesService.requireAgent refuses rather than falling through (POD-303)', () => {
  /** A service whose machine list is stubbed, so the gate can be driven with a
   *  `use` decision Phase 4 (POD-1079) will eventually put on the projection. */
  function serviceListing(machines: unknown[]): MachinesService {
    const svc = makeService()
    ;(svc as unknown as { listMachines: () => unknown[] }).listMachines = () =>
      machines.map((machine) => ({
        serviceAssignment: { server: false, agentExecution: true },
        availability: { daemon: true },
        ...(machine as object),
      }))
    // No descriptors reported: the refusals name the harness by its built-in label.
    ;(
      svc as unknown as { savedHarnessDescriptors: () => Promise<undefined> }
    ).savedHarnessDescriptors = async () => undefined
    return svc
  }
  async function refusal(machines: unknown[], agentKind: AgentKind = 'codex'): Promise<TRPCError> {
    try {
      await serviceListing(machines).requireAgent(MACHINE, agentKind)
    } catch (error) {
      expect(error).toBeInstanceOf(TRPCError)
      return error as TRPCError
    }
    throw new Error('expected requireAgent to refuse the machine')
  }

  const runnable = {
    id: MACHINE,
    name: 'vmi',
    inventory: { agents: [{ kind: 'codex', installed: true, login: { state: 'in' as const } }] },
  }

  test('a denied machine throws about access, not about being offline', async () => {
    // The counterfactual is the SAME machine without the denial: it is accepted,
    // so the throw is caused by `use`, not by the fixture being unrunnable. And
    // the offline machine is here too, proving the two refusals are different
    // messages rather than one generic "unavailable".
    await expect(
      serviceListing([{ ...runnable, online: true }]).requireAgent(MACHINE, 'codex'),
    ).resolves.not.toThrow()
    expect(await refusal([{ ...runnable, online: true, use: 'denied' }])).toMatchObject({
      code: 'FORBIDDEN',
      message: "you do not have access to run agents on machine 'vmi'",
    })
    expect(await refusal([{ ...runnable, online: false }])).toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: "machine 'vmi' is offline",
    })
  })

  test('distinguishes unknown inventory as retryable 4xx preconditions', async () => {
    expect(await refusal([{ id: MACHINE, name: 'vmi', online: true }])).toMatchObject({
      code: 'PRECONDITION_FAILED',
      message:
        "machine 'vmi' is still probing whether codex is installed; wait for the probe or run `podium machine reprobe vmi`",
    })
    const timedOut = {
      id: MACHINE,
      name: 'vmi',
      online: true,
      inventory: {
        agents: [
          {
            kind: 'codex',
            installed: null,
            probeError: { reason: 'timed-out', timeoutMs: 60_000 },
            login: { state: 'in' },
          },
        ],
      },
    }
    expect(await refusal([timedOut])).toMatchObject({
      code: 'PRECONDITION_FAILED',
      message:
        "could not determine whether codex is installed on machine 'vmi' (probe timed out after 60s); retry",
    })
  })

  test.each([
    { kind: 'codex' as const, label: 'Codex', management: { installable: true } },
    { kind: 'claude-code' as const, label: 'Claude Code', management: undefined },
  ])('a missing $label names both setup entry points', async ({ kind, label, management }) => {
    expect(
      await refusal(
        [
          {
            id: MACHINE,
            name: 'build-box',
            online: true,
            inventory: { agents: [{ kind, installed: false, management }] },
          },
        ],
        kind,
      ),
    ).toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: `${label} isn't installed on machine 'build-box'. Install it from Set up agents… in any harness menu, or in Settings › Machines › build-box.`,
    })
  })

  test('uses the display label reported by the selected machine', async () => {
    const svc = serviceListing([
      {
        id: MACHINE,
        name: 'build-box',
        online: true,
        inventory: { agents: [{ kind: 'codex', installed: false }] },
      },
    ])
    const descriptor = bundledDescriptorFor('codex')
    if (!descriptor) throw new Error('Missing bundled Codex descriptor')
    vi.spyOn(svc, 'savedHarnessDescriptors').mockResolvedValue([
      { ...descriptor, label: 'Machine Codex' },
    ])
    await expect(svc.requireAgent(MACHINE, 'codex')).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message:
        "Machine Codex isn't installed on machine 'build-box'. Install it from Set up agents… in any harness menu, or in Settings › Machines › build-box.",
    })
  })

  test.each([
    {
      management: { installable: false, reason: 'adapter unsupported() implementation details' },
      explanation:
        'Podium can’t install Codex on this machine. Install it yourself. Podium notices it within a minute.',
    },
    {
      management: { installable: false },
      explanation:
        'Podium can’t install Codex on this machine. Install it yourself. Podium notices it within a minute.',
    },
    {
      management: {
        installable: false,
        reasonCode: 'managed-install-unsupported',
        reason: 'releases and updater not yet measured',
        manualInstall: 'https://chatgpt.com/codex',
      },
      explanation:
        'Podium can’t install Codex for you yet. Install it yourself. Podium notices it within a minute. https://chatgpt.com/codex',
    },
  ])('explains why Podium cannot install a missing harness: $explanation', async ({
    management,
    explanation,
  }) => {
    expect(
      await refusal([
        {
          id: MACHINE,
          name: 'build-box',
          online: true,
          inventory: {
            agents: [{ kind: 'codex', installed: false, management }],
          },
        },
      ]),
    ).toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: `Codex isn't installed on machine 'build-box'. ${explanation}`,
    })
  })

  test('explains missing prerequisites instead of offering installation', async () => {
    expect(
      await refusal([
        {
          id: MACHINE,
          name: 'build-box',
          online: true,
          inventory: {
            agents: [
              {
                kind: 'codex',
                installed: false,
                management: { installable: true },
                missingPrerequisites: [
                  {
                    executable: 'helper',
                    package: 'helper-package',
                    neededFor: 'passed-in-credential',
                    message: 'Install helper-package on this machine first.',
                  },
                ],
              },
            ],
          },
        },
      ]),
    ).toMatchObject({
      code: 'PRECONDITION_FAILED',
      message:
        "Codex isn't installed on machine 'build-box'. Podium can't install it here. Install helper-package on this machine first.",
    })
  })

  test('a shell on a denied machine is refused too — spawning is `use`', async () => {
    // Shells skip the harness checks, and that shortcut must not skip the access
    // gate. Counterfactual: the same shell request on an undenied machine passes.
    await expect(
      serviceListing([{ id: MACHINE, name: 'vmi', online: true }]).requireAgent(MACHINE, 'shell'),
    ).resolves.not.toThrow()
    await expect(
      serviceListing([{ id: MACHINE, name: 'vmi', online: true, use: 'denied' }]).requireAgent(
        MACHINE,
        'shell',
      ),
    ).rejects.toThrow(/do not have access/)
  })
})

describe('pair/hello writes are visible to the next read (POD-1479)', () => {
  // POD-1479 found row caches that a handshake write did not refresh. The
  // caches are gone (POD-6155): every read asks the machines table. These tests
  // keep pinning the outcome: the credential lifecycle writes that table on
  // BOTH handshake arms, so they drive `authenticateDaemon` and read the public
  // projections with no manual step in between, and never `attach()`.
  //
  // Each case reads first and again after the write, so a read that stopped
  // seeing the table would fail.

  async function pairingService(): Promise<{ svc: MachinesService; store: SessionStore }> {
    const store = await openTestStore(':memory:')
    if (!(await store.users.get(firstAdminMemberId())))
      await memberFacts(store).create(
        {
          id: firstAdminMemberId(),
          displayName: 'Pairer',
          role: 'admin',
          createdAt: new Date().toISOString(),
          disabledAt: null,
        },
        'hash',
      )
    const codes = new Map<string, PairingGrant>()
    const svc = new MachinesService({
      instanceId: 'default',
      installationId: 'installation-test',
      store,
      hostMachine: { id: store.hostMachine!.id },
      pairing: {
        mint: async (grant = {}) => {
          codes.set('code-1', { ...grant, installationId: 'installation-test' })
          return 'code-1'
        },
        prepareMint: async () => ({ workspaceId: store.workspaceId, candidates: [] }),
        mintPrepared: async (_prepared, grant = {}) => {
          codes.set('code-1', { ...grant, installationId: 'installation-test' })
          return 'code-1'
        },
        peek: async (code) => codes.get(code),
        redeem: async (code) => {
          const grant = codes.get(code)
          codes.delete(code)
          return grant
        },
      },
    } satisfies MachinesDeps)
    return { svc, store }
  }

  test('a paired machine is named and listed without a manual invalidate', async () => {
    const { svc } = await pairingService()
    // Read the pre-pair fleet first.
    await svc.machineName(MACHINE)
    const before = (await svc.listMachines()).map((m) => m.id)
    expect(before).not.toContain(MACHINE)

    const code = await svc.mintPairingCode({ ownerUserId: firstAdminMemberId() })
    const result = await svc.authenticateDaemon({
      type: 'pair',
      publicKey: publicKeyWire(mintSigningKeyPair()),
      code,
      machineId: MACHINE,
      hostname: 'vmi.local',
      name: 'Builder',
    })
    expect(result.ok).toBe(true)
    expect(
      (await svc.grantsForMachine(MACHINE))
        .map(({ grantee, verb, custody }) => ({ grantee, verb, custody: custody === true }))
        .sort((a, b) => a.verb.localeCompare(b.verb)),
    ).toEqual([
      { grantee: firstAdminMemberId(), verb: 'manage', custody: true },
      { grantee: firstAdminMemberId(), verb: 'use', custody: false },
    ])

    expect(await svc.machineName(MACHINE)).toBe('Builder')
    expect((await svc.listMachines()).find((m) => m.id === MACHINE)?.name).toBe('Builder')
    // Ownership reads the same table, and it is the authorization input.
    expect(await svc.effectiveOwner(MACHINE)).toBe(firstAdminMemberId())
  })

  test('an inventory lookup failure leaves the one-use pairing code retryable', async () => {
    const { svc, store } = await pairingService()
    const code = await svc.mintPairingCode({ ownerUserId: firstAdminMemberId() })
    const lookup = vi
      .spyOn(store.sessions, 'bindingConfirmations')
      .mockRejectedValueOnce(new Error('lookup unavailable'))
    const frame = {
      type: 'pair' as const,
      publicKey: publicKeyWire(mintSigningKeyPair()),
      code,
      machineId: MACHINE,
      hostname: 'vmi.local',
    }
    await expect(svc.authenticateDaemon(frame, { bindingSessionIds: ['missing'] })).rejects.toThrow(
      'lookup unavailable',
    )
    const retried = await svc.authenticateDaemon(frame, { bindingSessionIds: ['missing'] })
    expect(retried).toMatchObject({
      ok: true,
      bindingConfirmations: {
        missing: { owner: null, machineId: null, closed: false },
      },
    })
    expect(lookup).toHaveBeenCalledTimes(2)
    lookup.mockRestore()
  })

  test('a hello’s restamped hostname is visible without a manual invalidate', async () => {
    const { svc, store } = await pairingService()
    const token = 'tok-vmi'
    await store.machines.upsertMachine({
      assignment: { server: false, agentExecution: true },
      id: MACHINE,
      name: 'Builder',
      hostname: 'old.local',
      tokenHash: sha256(token),
      ownerUserId: firstAdminMemberId(),
    })

    // Read the pre-hello row first.
    expect((await svc.listMachines()).find((m) => m.id === MACHINE)?.hostname).toBe('old.local')

    const result = await svc.authenticateDaemon({
      type: 'hello',
      machineId: MACHINE,
      token,
      hostname: 'new.local',
    })
    expect(result.ok).toBe(true)

    expect((await svc.listMachines()).find((m) => m.id === MACHINE)?.hostname).toBe('new.local')
  })
})

describe('MachinesService inventory persistence (#222)', () => {
  const INV: Inventory = {
    os: 'linux',
    arch: 'arm64',
    podiumVersion: '9.9.9',
    agents: [
      {
        kind: 'claude-code',
        installed: true,
        version: '2.1.0',
        login: { state: 'in', account: 'a@b.c' },
      },
      { kind: 'opencode', installed: false, login: { state: 'unknown' } },
    ],
    tools: [{ name: 'gh', installed: true, version: 'gh version 2.40.0' }],
  }

  async function makeStoreService(): Promise<{ svc: MachinesService; store: SessionStore }> {
    const store = await openTestStore(':memory:')
    const svc = new MachinesService({
      instanceId: 'default',
      store,
      hostMachine: { id: store.hostMachine!.id },
    } satisfies MachinesDeps)
    return { svc, store }
  }

  test('async predicate regression: repo placement skips the first foreign cwd', async () => {
    const { svc, store } = await makeStoreService()
    const other = asMachineId('repo-owner')
    await svc.attach(MACHINE, recorder().send)
    await svc.attach(other, recorder().send)
    await store.repos.addRepo('/foreign', MACHINE)
    await store.repos.addRepo('/wanted', other)
    expect(await svc.pickMachineForRepo(undefined, '/wanted/subdir')).toBe(other)
  })

  test('async predicate regression: agent placement rejects every incapable repo owner', async () => {
    const { svc, store } = await makeStoreService()
    await store.machines.upsertMachine({
      assignment: { server: false, agentExecution: true },
      id: MACHINE,
      name: 'Missing',
      hostname: 'a',
      tokenHash: 'x',
      ownerUserId: firstAdminMemberId(),
    })
    await store.repos.addRepo('/repo', MACHINE)
    await svc.attach(MACHINE, recorder().send)
    await applyInventory(svc, store, MACHINE, INV)
    await expect(svc.resolveMachineForAgent(undefined, '/repo', 'codex')).rejects.toThrow(
      "Codex isn't installed on machine 'Missing'. Install it from Set up agents… in any harness menu, or in Settings › Machines › Missing.",
    )
  })

  test('a changed inventory notifies metadata readers; an equal one saves nothing (POD-4259, POD-8005)', async () => {
    const store = await openTestStore(':memory:')
    const fanout: string[] = []
    const bus = new EventBus()
    bus.on('machine.metadataChanged', ({ machineId }) => {
      fanout.push(machineId)
    })
    const svc = new MachinesService({
      instanceId: 'default',
      store,
      hostMachine: { id: store.hostMachine!.id },
      bus,
    } satisfies MachinesDeps)
    await store.machines.upsertMachine({
      assignment: { server: false, agentExecution: true },
      id: MACHINE,
      name: 'vmi',
      hostname: 'vmi',
      tokenHash: 'x',
      ownerUserId: firstAdminMemberId(),
    })
    const latest: Inventory = { ...INV, podiumVersion: '10.0.1' }

    expect(await applyInventory(svc, store, MACHINE, INV)).toBe(true)
    expect(fanout).toEqual([MACHINE])
    expect(await applyInventory(svc, store, MACHINE, INV)).toBe(false)
    expect(fanout).toEqual([MACHINE])
    expect((await store.machines.getMachine(MACHINE))?.inventory).toEqual(INV)

    expect(await applyInventory(svc, store, MACHINE, latest)).toBe(true)
    expect(fanout).toEqual([MACHINE, MACHINE])
    expect((await store.machines.getMachine(MACHINE))?.inventory).toEqual(latest)

    // A new connection changes nothing: the saved report is the machine's, not the socket's.
    svc.retireIncarnation(MACHINE)
    await svc.attach(MACHINE, recorder().send)
    expect((await svc.listMachines()).find((m) => m.id === MACHINE)?.inventory).toEqual(latest)
    expect(await applyInventory(svc, store, MACHINE, latest)).toBe(false)
    expect(fanout).toEqual([MACHINE, MACHINE])
  })

  test('the saved inventory survives a hello reconnect', async () => {
    const { svc, store } = await makeStoreService()
    await store.machines.upsertMachine({
      assignment: { server: false, agentExecution: true },
      id: MACHINE,
      name: 'vmi',
      hostname: 'vmi',
      tokenHash: 'x',
      ownerUserId: firstAdminMemberId(),
    })

    await applyInventory(svc, store, MACHINE, INV)
    expect((await store.machines.getMachine(MACHINE))?.inventory).toEqual(INV)

    // A hello only restamps last_seen_at/hostname — the inventory must remain.
    await store.machines.touchMachine(MACHINE, 'vmi-renamed')
    expect((await store.machines.getMachine(MACHINE))?.inventory).toEqual(INV)
    expect((await store.machines.getMachine(MACHINE))?.hostname).toBe('vmi-renamed')
  })

  test('served descriptors are saved on the machine and survive the incarnation (POD-4475, POD-8005)', async () => {
    const { svc, store } = await makeStoreService()
    await store.machines.upsertMachine({
      assignment: { server: false, agentExecution: true },
      id: MACHINE,
      name: 'vmi',
      hostname: 'vmi',
      tokenHash: 'x',
      ownerUserId: firstAdminMemberId(),
    })
    expect(await svc.savedHarnessDescriptors(MACHINE)).toBeUndefined()
    const descriptors: HarnessDescriptorWire[] = [
      {
        schemaVersion: 1,
        kind: 'claude-code',
        provider: 'anthropic',
        label: 'Claude Code',
        shortLabel: 'Claude',
        icon: { id: 'claude-code', viewBox: '0 0 24 24', d: 'M0 0h24v24H0z' },
        capabilities: { argvPrompt: true, effort: true, systemPrompt: true },
        catalog: { models: [], efforts: [], liveMerge: 'live-wins-when-non-empty' },
        accepts: [],
      },
    ]
    await applyInventory(svc, store, MACHINE, INV, descriptors)
    expect(await svc.savedHarnessDescriptors(MACHINE)).toEqual(descriptors)
    svc.retireIncarnation(MACHINE)
    expect(await svc.savedHarnessDescriptors(MACHINE)).toEqual(descriptors)
    // Not on the machine's synced record.
    expect(JSON.stringify(await store.machines.getMachine(MACHINE))).not.toContain('accepts')
  })

  test('a restarted server serves the saved inventory and descriptors before any daemon is back (POD-8005)', async () => {
    const { svc, store } = await makeStoreService()
    await store.machines.upsertMachine({
      assignment: { server: false, agentExecution: true },
      id: MACHINE,
      name: 'vmi',
      hostname: 'vmi',
      tokenHash: 'x',
      ownerUserId: firstAdminMemberId(),
    })
    const descriptors: HarnessDescriptorWire[] = [
      {
        schemaVersion: 1,
        kind: 'codex',
        provider: 'openai',
        label: 'Codex',
        shortLabel: 'Codex',
        icon: { id: 'codex', viewBox: '0 0 24 24', d: 'M0 0h24v24H0z' },
        capabilities: { argvPrompt: true, effort: true, systemPrompt: false },
        catalog: { models: [], efforts: [], liveMerge: 'live-wins-when-non-empty' },
        accepts: [],
      },
    ]
    await applyInventory(svc, store, MACHINE, INV, descriptors)

    // A new server process over the same database: nothing attached, nothing asked.
    const metadata = vi.fn()
    const restarted = new MachinesService({
      instanceId: 'default',
      store,
      hostMachine: { id: store.hostMachine!.id },
      bus: { emit: metadata } as unknown as MachinesDeps['bus'],
    } satisfies MachinesDeps)
    expect((await restarted.listMachines()).find((m) => m.id === MACHINE)?.inventory).toEqual(INV)
    expect(await restarted.savedHarnessDescriptors(MACHINE)).toEqual(descriptors)

    // The daemon sends the same reports again (a batch it was never told was saved): nothing is
    // written and nobody is told.
    const before = await store.machines.getMachine(MACHINE)
    expect(await applyInventory(restarted, store, MACHINE, INV, descriptors)).toBe(false)
    expect(await store.machines.getMachine(MACHINE)).toEqual(before)
    expect(metadata).not.toHaveBeenCalled()
  })

  test('names the harness login the target machine reports', async () => {
    const { svc, store } = await makeStoreService()
    await store.machines.upsertMachine({
      assignment: { server: false, agentExecution: true },
      id: MACHINE,
      name: 'Builder',
      hostname: 'vmi',
      tokenHash: 'x',
      ownerUserId: firstAdminMemberId(),
    })
    await applyInventory(svc, store, MACHINE, {
      ...INV,
      agents: [
        {
          kind: 'codex',
          installed: true,
          login: { state: 'in', identity: { fingerprint: 'fp-a' } },
        },
      ],
    })

    expect(await svc.harnessLoginAccountId(MACHINE, 'codex')).toBe('native:codex:fp-a')
    // A harness that reports no identity is named by its bare id.
    expect(await svc.harnessLoginAccountId(MACHINE, 'claude-code')).toBe('native:claude-code')
  })

  test('a reconnect keeps the saved inventory: no probing window, no question to the machine (POD-8005)', async () => {
    const { svc, store } = await makeStoreService()
    await store.machines.upsertMachine({
      assignment: { server: false, agentExecution: true },
      id: MACHINE,
      name: 'Builder',
      hostname: 'vmi',
      tokenHash: 'x',
      ownerUserId: firstAdminMemberId(),
    })
    await applyInventory(svc, store, MACHINE, {
      ...INV,
      agents: [{ kind: 'claude-code', installed: false, login: { state: 'unknown' } }],
    })
    const daemon = recorder()
    await svc.attach(MACHINE, daemon.send)

    expect(
      (await svc.listMachines()).find((machine) => machine.id === MACHINE)?.inventory?.agents,
    ).toEqual([{ kind: 'claude-code', installed: false, login: { state: 'unknown' } }])
    await expect(svc.requireAgent(MACHINE, 'claude-code')).rejects.toThrow(/isn't installed/)
    expect(daemon.got).toEqual([])

    await applyInventory(svc, store, MACHINE, {
      ...INV,
      agents: [
        {
          kind: 'claude-code',
          installed: true,
          version: '2.1.231 (Claude Code)',
          login: { state: 'in' },
        },
      ],
    })
    expect(await svc.resolveMachineForAgent(MACHINE, '/repo', 'claude-code')).toBe(MACHINE)
  })

  test('explicit session placement rejects a missing harness but starts logged out', async () => {
    const { svc, store } = await makeStoreService()
    await store.machines.upsertMachine({
      assignment: { server: false, agentExecution: true },
      id: MACHINE,
      name: 'Builder',
      hostname: 'vmi',
      tokenHash: 'x',
      ownerUserId: firstAdminMemberId(),
    })
    await svc.attach(MACHINE, recorder().send)

    await applyInventory(svc, store, MACHINE, INV)
    await expect(svc.resolveMachineForAgent(MACHINE, '/repo', 'codex')).rejects.toThrow(
      "Codex isn't installed on machine 'Builder'. Install it from Set up agents… in any harness menu, or in Settings › Machines › Builder.",
    )

    await applyInventory(svc, store, MACHINE, {
      ...INV,
      agents: [{ kind: 'codex', installed: true, login: { state: 'out' } }],
    })
    expect(await svc.resolveMachineForAgent(MACHINE, '/repo', 'codex')).toBe(MACHINE)
    expect(await svc.agentLoginCondition(MACHINE, 'codex')).toBe('logged-out')
  })

  test('implicit placement moves to a capable machine that owns the cwd', async () => {
    const { svc, store } = await makeStoreService()
    const other = 'capable'
    await store.machines.upsertMachine({
      assignment: { server: false, agentExecution: true },
      id: MACHINE,
      name: 'Missing',
      hostname: 'a',
      tokenHash: 'x',
      ownerUserId: firstAdminMemberId(),
    })
    await store.machines.upsertMachine({
      assignment: { server: false, agentExecution: true },
      id: other,
      name: 'Capable',
      hostname: 'b',
      tokenHash: 'y',
      ownerUserId: firstAdminMemberId(),
    })
    await store.repos.addRepo('/repo', MACHINE)
    await store.repos.addRepo('/repo', asMachineId(other))
    await svc.attach(MACHINE, recorder().send)
    await svc.attach(asMachineId(other), recorder().send)
    await applyInventory(svc, store, MACHINE, {
      ...INV,
      agents: [{ kind: 'codex', installed: true, login: { state: 'out' } }],
    })
    await applyInventory(svc, store, asMachineId(other), {
      ...INV,
      agents: [{ kind: 'codex', installed: true, login: { state: 'in' } }],
    })

    expect(await svc.resolveMachineForAgent(undefined, '/repo/subdir', 'codex')).toBe(other)
  })
})

// ---------------------------------------------------------------------------
// OWNERSHIP TRANSFER — THE PROJECTION TAIL (POD-1480)
// ---------------------------------------------------------------------------
//
// `transferOwnership` appends to the enrollment ledger (the commit point,
// D19.4d) and then projects: row write → broadcastMachines. Until this suite
// the ONLY caller anywhere passed `skipRowUpdate: true` and returned before that
// tail, so none of those steps had ever executed — POD-1467 confirmed it by replacing
// `broadcastMachines` with a THROW and watching the whole lane stay green.
//
// So these tests do not assert that the tail is CALLED — a call spy is satisfied
// by a no-op that still calls. They read the PROJECTION BACK through the public
// surface, after reading the pre-transfer fleet first, and they snapshot what
// the fleet looked like AT BROADCAST TIME so the write-before-broadcast ordering
// is asserted rather than assumed.
describe('ownership transfer projects onto the fleet (POD-1480)', () => {
  const OWNER_A = 'user:alice'
  const OWNER_B = 'user:bob'

  async function transferWorld(): Promise<{
    svc: MachinesService
    store: SessionStore
    dir: string
    /** One entry per broadcast, holding the OWNER the fleet read back at the
     *  moment the broadcast went out. */
    broadcasts: (string | null | undefined)[]
  }> {
    const dir = mkdtempSync(join(tmpdir(), 'podium-transfer-'))
    const store = await openTestStore(':memory:')
    const broadcasts: (string | null | undefined)[] = []
    const known = new Set([OWNER_A, OWNER_B, firstAdminMemberId()])
    let svc!: MachinesService
    svc = new MachinesService({
      instanceId: 'default',
      store,
      hostMachine: { id: store.hostMachine!.id },
      userExists: (id) => known.has(id),

      // Called on every write of the machine's records (POD-6644). Reading the
      // owner here is the load-bearing part: a write made before the custody
      // change lands a stale entry in this array.
      compareMachineRecords: async (write) => {
        // The write's own transaction; this test reads no log (POD-6920).
        const result = await seedRows(store, write)
        broadcasts.push(await svc.effectiveOwner(MACHINE))
        return result
      },
    } satisfies MachinesDeps)
    await store.machines.upsertMachine({
      assignment: { server: false, agentExecution: true },
      id: MACHINE,
      name: 'Builder',
      hostname: 'vmi.local',
      tokenHash: sha256('tok'),
      ownerUserId: asUserId(OWNER_A),
    })
    // The fixture's custody edge republishes the records after its commit;
    // only what the transfer writes is counted.
    for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setTimeout(resolve, 0))
    broadcasts.length = 0
    return { svc, store, dir, broadcasts }
  }

  // There is no machine record cache to refresh (POD-6155): the fleet reads
  // the machines table, so the read-back below sees the row write directly.
  test('the row is written, the fleet serves the NEW owner, and one broadcast goes out', async () => {
    const { svc, store, dir, broadcasts } = await transferWorld()
    try {
      // Read on the pre-transfer fleet first, so the read-back is a second read.
      expect(await svc.effectiveOwner(MACHINE)).toBe(OWNER_A)

      await svc.transferMachineOwnership(MACHINE, asUserId(OWNER_B), asUserId(OWNER_A))

      // 1 — THE ROW. Read straight from the store.
      expect(await store.machines.custodian(MACHINE)).toBe(OWNER_B)
      // 2 — THE FLEET. The same public read as above, with no manual step in
      // between.
      expect(await svc.effectiveOwner(MACHINE)).toBe(OWNER_B)
      // 3 — THE RECORDS, and their ORDERING: they were written, and every
      // write already read the new owner, so none was made before the
      // transition committed (the grant change may republish them too).
      expect(broadcasts.length).toBeGreaterThan(0)
      expect(broadcasts.every((owner) => owner === OWNER_B)).toBe(true)
      // 4 — THE LEDGER, which is the commit point the row merely projects.
      expect(await svc.effectiveOwner(MACHINE)).toBe(OWNER_B)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('admin sharing and takeover use live role, keep attribution, and honor narrowing', async () => {
    const { svc, store, dir } = await transferWorld()
    const admin = firstAdminMemberId()
    try {
      await svc.shareMachine(MACHINE, OWNER_B, 'use', { actor: admin, onBehalfOf: admin })
      {
        const currentCustodian = await svc.effectiveOwner(MACHINE)
        expect(
          (await svc.grantsForMachine(MACHINE)).filter((edge) => edge.grantee !== currentCustodian),
        ).toHaveLength(1)
      }
      await expect(
        svc.shareMachine(MACHINE, OWNER_B, 'manage', { actor: OWNER_B, onBehalfOf: OWNER_B }),
      ).rejects.toThrow('only the machine owner or an admin')
      await expect(
        svc.transferMachineOwnership(MACHINE, admin, admin, { manage: () => false }),
      ).rejects.toThrow('only the machine owner or an admin')
      expect(await store.machines.custodian(MACHINE)).toBe(OWNER_A)
      await svc.transferMachineOwnership(MACHINE, admin, admin, {
        manage: () => true,
        attribution: { actorKind: 'agent', actorId: 'session:admin-agent', onBehalfOf: admin },
      })
      expect(await store.machines.custodian(MACHINE)).toBe(admin)
      {
        const currentCustodian = await svc.effectiveOwner(MACHINE)
        expect(
          (await svc.grantsForMachine(MACHINE)).filter((edge) => edge.grantee !== currentCustodian),
        ).toEqual([])
      }
      // The admin's share is audited too (POD-6700), under the admin's own name.
      expect(await store.settingsAudit.list()).toEqual([
        expect.objectContaining({
          command: 'machines.share',
          actorKind: 'user',
          actorId: admin,
          onBehalfOf: admin,
          detail: { machineId: MACHINE, grantee: OWNER_B, verb: 'use' },
        }),
        expect.objectContaining({
          command: 'takeover',
          actorKind: 'agent',
          actorId: 'session:admin-agent',
          onBehalfOf: admin,
          detail: { machineId: MACHINE, previousOwnerUserId: OWNER_A, newOwnerUserId: admin },
        }),
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('admin SEE discloses management and health but no USE detail; agent scope only narrows', async () => {
    const { svc, store, dir } = await transferWorld()
    try {
      const inventory: Inventory = {
        os: 'linux',
        arch: 'x64',
        agents: [
          {
            kind: 'claude-code',
            installed: true,
            path: '/private/bin/claude',
            login: { state: 'in', account: 'private@example.com' },
          },
        ],
        tools: [],
      }
      await applyInventory(svc, store, MACHINE, inventory)
      const principal: CommandPrincipal = {
        kind: 'user',
        workspaceId: SELF_HOSTED_WORKSPACE_ID,
        user: firstAdminMemberId(),
        capability: {
          workspaceId: SELF_HOSTED_WORKSPACE_ID,
          role: 'admin',
          scope: { kind: 'all' },
        },
      }
      const ownership: MachineOwnershipIndex = {
        rowFor: (id) =>
          id === MACHINE
            ? {
                machine: id,
                owner: asUserId(OWNER_A),
                grants: [
                  { subject: asUserId(OWNER_A), verb: 'use' },
                  { subject: asUserId(OWNER_A), verb: 'manage', custody: true },
                ],
                daemonAssigned: true,
                daemonAvailable: true,
              }
            : undefined,
      }
      const raw = (await svc.listMachines()).find((m) => m.id === MACHINE)!
      const projected = (await machinesForPrincipal({ machines: svc }, principal, ownership))[0]!
      expect(projected).toMatchObject({
        id: MACHINE,
        hostname: 'vmi.local',
        owned: false,
        transferable: true,
        adoptable: false,
        use: 'denied',
      })
      expect(projected).not.toHaveProperty('inventory')
      expect(projected).not.toHaveProperty('harnessVersions')
      expect(Object.keys(projected).sort()).toEqual(
        [
          ...Object.keys(raw).filter((key) => !['inventory', 'harnessVersions'].includes(key)),
          'use',
          'owned',
          'transferable',
          'unowned',
          'adoptable',
          'supersedable',
        ].sort(),
      )
      const granted: MachineOwnershipIndex = {
        rowFor: (id) => {
          const row = ownership.rowFor(id)
          return (
            row && {
              ...row,
              grants: [...row.grants, { subject: firstAdminMemberId(), verb: 'use' }],
            }
          )
        },
      }
      expect(
        (await machinesForPrincipal({ machines: svc }, principal, granted))[0]?.inventory,
      ).toEqual(inventory)
      const agent: CommandPrincipal = {
        kind: 'agent',
        workspaceId: SELF_HOSTED_WORKSPACE_ID,
        agentSessionId: asSessionId('leaf'),
        chain: [asSessionId('parent')],
        onBehalfOf: firstAdminMemberId(),
        capability: {
          workspaceId: SELF_HOSTED_WORKSPACE_ID,
          role: 'admin',
          scope: { kind: 'all' },
          actorSessionId: asSessionId('leaf'),
        },
      }
      const narrowed = {
        ...granted,
        delegatedMachines: (id: string) => new Set(id === 'parent' ? [] : [MACHINE]),
      }
      const limited = (await machinesForPrincipal({ machines: svc }, agent, narrowed))[0]!
      expect(limited).toMatchObject({ use: 'denied', transferable: false })
      expect(limited).not.toHaveProperty('inventory')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('an audit failure rolls back takeover and its grant removal', async () => {
    const { svc, store, dir } = await transferWorld()
    try {
      await svc.shareMachine(MACHINE, OWNER_B, 'use', { actor: OWNER_A, onBehalfOf: OWNER_A })
      // The share writes its own audit row (POD-6700); the takeover must add none.
      const auditBefore = await store.settingsAudit.list()
      expect(auditBefore).toEqual([expect.objectContaining({ command: 'machines.share' })])
      const append = vi
        .spyOn(store.settingsAudit, 'append')
        .mockRejectedValueOnce(new Error('audit unavailable'))
      await expect(
        svc.transferMachineOwnership(MACHINE, firstAdminMemberId(), firstAdminMemberId()),
      ).rejects.toThrow('audit unavailable')
      append.mockRestore()
      expect(await store.machines.custodian(MACHINE)).toBe(OWNER_A)
      {
        const currentCustodian = await svc.effectiveOwner(MACHINE)
        expect(
          (await svc.grantsForMachine(MACHINE)).filter((edge) => edge.grantee !== currentCustodian),
        ).toHaveLength(1)
      }
      expect(await store.settingsAudit.list()).toEqual(auditBefore)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('admin transfer to another member is not a takeover', async () => {
    const { svc, store, dir } = await transferWorld()
    try {
      await svc.transferMachineOwnership(MACHINE, asUserId(OWNER_B), firstAdminMemberId())
      expect((await store.settingsAudit.list()).at(-1)?.command).toBe('machines.transferOwnership')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('the outgoing owner’s audience does not travel with the machine', async () => {
    const { svc, store, dir } = await transferWorld()
    try {
      await store.grants.upsert({
        resourceKind: 'machine',
        resourceId: MACHINE,
        grantee: 'user:carol',
        verb: 'use',
        owner: OWNER_A,
        visibility: 'owned-compute',
        createdAt: new Date().toISOString(),
        actorKind: 'user',
        actorId: 'alice',
        onBehalfOf: OWNER_A,
      })
      {
        const currentCustodian = await svc.effectiveOwner(MACHINE)
        expect(
          (await svc.grantsForMachine(MACHINE)).filter((edge) => edge.grantee !== currentCustodian),
        ).toHaveLength(1)
      }

      await svc.transferMachineOwnership(MACHINE, asUserId(OWNER_B), asUserId(OWNER_A))

      // Carol's `use` was Alice's deliberate act on Alice's hardware. It is not
      // Bob's, and `use` is a code-execution boundary (readiness M2).
      {
        const currentCustodian = await svc.effectiveOwner(MACHINE)
        expect(
          (await svc.grantsForMachine(MACHINE)).filter((edge) => edge.grantee !== currentCustodian),
        ).toHaveLength(0)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a non-owner is refused at the service too, and the fleet is untouched', async () => {
    const { svc, store, dir, broadcasts } = await transferWorld()
    try {
      // SECOND PRINCIPAL. The gate refuses this in `fleetAuthzFailure`; the
      // service refuses it again, because a service reachable from more than one
      // transport must not depend on every one of them remembering.
      await expect(
        svc.transferMachineOwnership(MACHINE, asUserId(OWNER_A), asUserId(OWNER_B)),
      ).rejects.toThrow('only the machine owner or an admin may transfer ownership')
      expect(await store.machines.custodian(MACHINE)).toBe(OWNER_A)
      // A refused transfer is SILENT — no ledger append, no broadcast.
      expect(broadcasts).toEqual([])
      expect(await svc.effectiveOwner(MACHINE)).toBe(OWNER_A)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('an unknown recipient is refused rather than quarantining the machine', async () => {
    const { svc, store, dir, broadcasts } = await transferWorld()
    try {
      await expect(
        svc.transferMachineOwnership(MACHINE, asUserId('user:typo'), asUserId(OWNER_A)),
      ).rejects.toThrow('unknown user: user:typo')
      // The hazard this closes: an owner the ledger records but `userExists`
      // cannot resolve is quarantined by the next reconcile — owner null, usable
      // by nobody. Nothing was appended, so nothing to reconcile.
      expect(await store.machines.custodian(MACHINE)).toBe(OWNER_A)
      expect(await svc.effectiveOwner(MACHINE)).toBe(OWNER_A)
      expect(broadcasts).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('transferring to the current owner is refused, not a silent no-op broadcast', async () => {
    const { svc, dir, broadcasts } = await transferWorld()
    try {
      await expect(
        svc.transferMachineOwnership(MACHINE, asUserId(OWNER_A), asUserId(OWNER_A)),
      ).rejects.toThrow('machine is already owned by that user')
      expect(broadcasts).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

/**
 * ADOPTION (POD-1494) — giving an owner to a machine that has none.
 *
 * The suite above proves transfer moves ownership BETWEEN two people. This one
 * covers the case transfer refuses by construction, and its whole subject is
 * WHICH machines qualify: the database owner is authoritative. A legacy ledger
 * or a changed member directory must not silently rewrite that ownership.
 */
describe('adoption of an unowned machine (POD-1494)', () => {
  const ALICE = asUserId('user:alice')
  const BOB = asUserId('user:bob')

  async function adoptWorld(opts: { rowOwner?: UserId | null; known?: UserId[] } = {}): Promise<{
    svc: MachinesService
    store: SessionStore
    dir: string
    /** Mutable, so a test can make a recorded owner STOP resolving — which is
     *  the only way to produce the quarantine state (D19.4b) honestly. */
    known: Set<string>
    /** Rebuild over the same database without boot-time reconciliation. */
    reboot: () => Promise<MachinesService>
  }> {
    const dir = mkdtempSync(join(tmpdir(), 'podium-adopt-'))
    const store = await openTestStore(':memory:')
    const known = new Set(opts.known ?? [ALICE, BOB])
    const build = (): MachinesService =>
      new MachinesService({
        instanceId: 'default',
        store,
        hostMachine: { id: store.hostMachine!.id },
        userExists: (id) => known.has(id),
      } satisfies MachinesDeps)
    const svc = build()
    await store.machines.upsertMachine({
      assignment: { server: false, agentExecution: true },
      id: MACHINE,
      name: 'Builder',
      hostname: 'vmi.local',
      tokenHash: sha256('tok'),
      ownerUserId: opts.rowOwner ?? null,
    })
    await store.machines.setMachineOwner(MACHINE, opts.rowOwner ?? null)
    return {
      svc,
      store,
      dir,
      known,
      reboot: async () => {
        return build()
      },
    }
  }

  // -------------------------------------------------------------------------
  // THE THREE UNOWNED STATES, each produced the way production produces it
  // -------------------------------------------------------------------------

  test('adoption requires a live admin and respects narrowed agent scope', async () => {
    const { svc, store, dir } = await adoptWorld()
    try {
      await expect(svc.adoptMachine(MACHINE, ALICE, BOB)).rejects.toThrow('only an admin')
      await expect(
        svc.adoptMachine(MACHINE, ALICE, firstAdminMemberId(), { manage: () => false }),
      ).rejects.toThrow('only an admin')
      expect(await store.machines.custodian(MACHINE)).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('state 1 — NEVER RECORDED: no owner event was ever appended', async () => {
    const { svc, store, dir } = await adoptWorld()
    try {
      // The ledger holds nothing about this machine's ownership at all.
      expect(await svc.effectiveOwner(MACHINE)).toBeNull()

      await svc.adoptMachine(MACHINE, asUserId(ALICE), firstAdminMemberId())

      expect(await svc.effectiveOwner(MACHINE)).toBe(ALICE)
      expect(await store.machines.custodian(MACHINE)).toBe(ALICE)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('state 2 — RECORDED AS UNOWNED: the pairing code carried no owner', async () => {
    const { svc, store, dir } = await adoptWorld()
    try {
      // What `authenticateDaemon` writes for a code with no `ownerUserId`: an
      // owner event whose owner is explicitly null, not a missing event.
      await svc.transferOwnership(MACHINE, asUserId(null as unknown as string))
      expect(await svc.effectiveOwner(MACHINE)).toBeNull()

      await svc.adoptMachine(MACHINE, asUserId(BOB), firstAdminMemberId())

      expect(await svc.effectiveOwner(MACHINE)).toBe(BOB)
      expect(await store.machines.custodian(MACHINE)).toBe(BOB)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a missing member does not make boot rewrite database ownership', async () => {
    const { store, dir, known, reboot } = await adoptWorld({ rowOwner: ALICE })
    try {
      known.delete(ALICE)
      const rebooted = await reboot()
      expect(await store.machines.custodian(MACHINE)).toBe(ALICE)
      expect(await rebooted.effectiveOwner(MACHINE)).toBe(ALICE)
      await expect(rebooted.adoptMachine(MACHINE, BOB, firstAdminMemberId())).rejects.toThrow(
        'machine already has an owner',
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a machine with a LIVE owner is refused — that is transfer’s act, not this one', async () => {
    const { svc, store, dir } = await adoptWorld({ rowOwner: ALICE })
    try {
      await svc.transferOwnership(MACHINE, asUserId(ALICE))

      // TWO PRINCIPALS' WORTH OF ROUTE, at the service seam: adoption refuses
      // Alice's machine whether the adopter meant to take it themselves or hand
      // it to someone else. Neither recipient makes the machine unowned.
      await expect(svc.adoptMachine(MACHINE, asUserId(BOB), firstAdminMemberId())).rejects.toThrow(
        'machine already has an owner',
      )
      await expect(
        svc.adoptMachine(MACHINE, asUserId(ALICE), firstAdminMemberId()),
      ).rejects.toThrow('machine already has an owner')

      // Refused means SILENT: the ledger was not appended and the row is intact.
      expect(await svc.effectiveOwner(MACHINE)).toBe(ALICE)
      expect(await store.machines.custodian(MACHINE)).toBe(ALICE)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('adoption reads database ownership even when legacy enrollment disagrees', async () => {
    const { svc, store, dir } = await adoptWorld({ rowOwner: ALICE })
    try {
      openEnrollmentLedger(dir).appendEnroll({
        id: 'legacy-alice',
        machineId: MACHINE,
        serial: 1,
        ownerUserId: ALICE,
        at: '2026-09-01T00:00:00Z',
      })
      await store.machines.setMachineOwner(MACHINE, null)
      expect(await svc.effectiveOwner(MACHINE)).toBeNull()
      await svc.adoptMachine(MACHINE, BOB, firstAdminMemberId())
      expect(await svc.effectiveOwner(MACHINE)).toBe(BOB)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('an unknown recipient is refused rather than re-quarantining the machine', async () => {
    const { svc, store, dir } = await adoptWorld()
    try {
      await expect(
        svc.adoptMachine(MACHINE, asUserId('user:typo'), firstAdminMemberId()),
      ).rejects.toThrow('unknown user: user:typo')
      // The hazard: adopting to an unresolvable id appends an owner the next
      // reconcile cannot resolve, so the machine comes out of adoption in
      // exactly the quarantine it went in with. Nothing was appended.
      expect(await svc.effectiveOwner(MACHINE)).toBeNull()
      expect(await store.machines.custodian(MACHINE)).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('setup records the host grantee only on an UNOWNED host row (POD-4179)', async () => {
    const { svc, store, dir } = await adoptWorld()
    try {
      await store.machines.upsertMachine({
        assignment: { server: false, agentExecution: true },
        id: store.hostMachine!.id,
        name: 'host',
        hostname: 'host.local',
        tokenHash: sha256('host-tok'),
        ownerUserId: null,
      })
      // The request half of the host setup (POD-8187: `HostSetup`, an api service).
      const setup = new HostSetup({
        store,
        hostMachine: store.hostMachine,
        installationId: async () => undefined,
      })
      expect(await setup.grantHostMachineIfUnowned(asUserId(ALICE))).toBe(true)
      expect(await store.machines.custodian(store.hostMachine!.id)).toBe(ALICE)
      // Idempotent and never a takeover: an owned row is left exactly as it is.
      expect(await setup.grantHostMachineIfUnowned(asUserId(BOB))).toBe(false)
      expect(await store.machines.custodian(store.hostMachine!.id)).toBe(ALICE)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('an unknown machine is refused before anything is read', async () => {
    const { svc, dir } = await adoptWorld()
    try {
      await expect(
        svc.adoptMachine(asMachineId('ghost'), asUserId(ALICE), firstAdminMemberId()),
      ).rejects.toThrow("unknown machine 'ghost'")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  // -------------------------------------------------------------------------
  // THE COMMIT POINT
  // -------------------------------------------------------------------------

  test('boot preserves a committed database ownership change', async () => {
    const { svc, store, dir, reboot } = await adoptWorld()
    try {
      await svc.adoptMachine(MACHINE, ALICE, firstAdminMemberId())
      await store.machines.setMachineOwner(MACHINE, null)
      const rebooted = await reboot()
      expect(await store.machines.custodian(MACHINE)).toBeNull()
      expect(await rebooted.effectiveOwner(MACHINE)).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('a restored member cannot displace the database adopter', async () => {
    const { svc, store, dir, known, reboot } = await adoptWorld({ rowOwner: ALICE })
    try {
      known.delete(ALICE)
      // Ownership is explicitly released in the database; boot never invents it.
      await store.machines.setMachineOwner(MACHINE, null)
      await svc.adoptMachine(MACHINE, BOB, firstAdminMemberId())
      known.add(ALICE)
      expect(await (await reboot()).effectiveOwner(MACHINE)).toBe(BOB)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('grant edges surviving on the unowned row do not reach the adopter', async () => {
    const { svc, store, dir } = await adoptWorld()
    try {
      // An edge from before the machine lost its owner. While the owner is null
      // `machineVerbsFor` grants nobody anything, so this edge is INVISIBLE —
      // and would come back to life the instant an owner exists.
      await store.grants.upsert({
        resourceKind: 'machine',
        resourceId: MACHINE,
        grantee: 'user:carol',
        verb: 'use',
        owner: ALICE,
        visibility: 'owned-compute',
        createdAt: new Date().toISOString(),
        actorKind: 'user',
        actorId: 'alice',
        onBehalfOf: ALICE,
      })
      {
        const currentCustodian = await svc.effectiveOwner(MACHINE)
        expect(
          (await svc.grantsForMachine(MACHINE)).filter((edge) => edge.grantee !== currentCustodian),
        ).toHaveLength(1)
      }

      await svc.adoptMachine(MACHINE, asUserId(BOB), firstAdminMemberId())

      // Carol's `use` was approved under a regime that is gone, on hardware that
      // is now Bob's. `use` is a code-execution boundary (readiness M2).
      {
        const currentCustodian = await svc.effectiveOwner(MACHINE)
        expect(
          (await svc.grantsForMachine(MACHINE)).filter((edge) => edge.grantee !== currentCustodian),
        ).toHaveLength(0)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('listMachines resolves the fleet channel once per call (POD-3840)', () => {
  test('a fleet of machines asks the config for its default channel once', async () => {
    const store = await openTestStore(':memory:')
    let resolved = 0
    const svc = new MachinesService({
      instanceId: 'default',
      store,
      hostMachine: { id: store.hostMachine!.id },
      fleetUpdateChannel: () => {
        resolved++
        return 'stable'
      },
    } satisfies MachinesDeps)
    for (const id of ['m-1', 'm-2', 'm-3']) {
      await store.machines.upsertMachine({
        assignment: { server: false, agentExecution: true },
        id,
        name: id,
        hostname: `${id}.local`,
        tokenHash: sha256(id),
        ownerUserId: null,
      })
    }

    const listed = await svc.listMachines()

    // Every listing carries the fleet default, and the fleet default is ONE
    // answer for the whole call: resolving it per machine is what put a config
    // read — file, parse, migrate, validate, plus a second read of
    // instance.json — on the wire path for each row.
    expect(listed.length).toBeGreaterThanOrEqual(3)
    expect(listed.every((machine) => machine.updateChannel === 'stable')).toBe(true)
    expect(resolved).toBe(1)
  })
})

describe('retained revocation and explicit replacement', () => {
  async function fixture() {
    const store = await openTestStore(':memory:')
    await store.attachChangeLog()
    const { writes } = composeLedger(store, {
      effectExecutors: { get: () => undefined },
      now: Date.now,
    })
    const commit = changeLogCommit(writes.system('machines.records'))
    store.grants.machineRecordWrites.compare = async (write) =>
      await asSystemWrite(() => commit(write))
    const codes = new Map<string, PairingGrant>()
    let serial = 0
    const svc = new MachinesService({
      instanceId: 'revocation-test',
      installationId: 'installation-test',
      store,
      hostMachine: { id: store.hostMachine!.id },
      pairing: {
        mint: async (grant = {}) => {
          const code = `code-${++serial}`
          codes.set(code, { ...grant, installationId: 'installation-test' })
          return code
        },
        prepareMint: async () => ({ workspaceId: store.workspaceId, candidates: [] }),
        mintPrepared: async (_prepared, grant = {}) => {
          const code = `code-${++serial}`
          codes.set(code, { ...grant, installationId: 'installation-test' })
          return code
        },
        peek: async (code) => codes.get(code),
        redeem: async (code) => {
          const grant = codes.get(code)
          codes.delete(code)
          return grant
        },
      },
    })
    if (!(await store.users.get(firstAdminMemberId())))
      await memberFacts(store).create(
        {
          id: firstAdminMemberId(),
          displayName: 'Pairer',
          role: 'admin',
          createdAt: new Date().toISOString(),
          disabledAt: null,
        },
        'hash',
      )
    const frame = {
      type: 'pair' as const,
      publicKey: publicKeyWire(mintSigningKeyPair()),
      machineId: MACHINE,
      hostname: 'revocation.test',
    }
    // Explicit stage-1 fixture: replacement moves this old bearer row to a keypair.
    const token = 'stage-1-token'
    await store.machines.upsertMachine({
      id: MACHINE,
      hostname: frame.hostname,
      name: 'old machine',
      tokenHash: sha256(token),
      ownerUserId: firstAdminMemberId(),
    })
    await localRefreshOf(store).settled()
    return { svc, store, frame, token, codes }
  }

  test('revoke retains the audit identity, closes connections, cancels queued control and refuses hello', async () => {
    const { svc, store, frame, token } = await fixture()
    try {
      const close = vi.fn()
      svc.registerCredentialConnection(MACHINE, close)
      svc.toMachine(MACHINE, keystroke)
      await svc.revokeMachine(MACHINE, { by: firstAdminMemberId() })
      await settleLocalRefresh(store)
      expect(close).toHaveBeenCalledOnce()
      const row = await store.machines.getMachine(MACHINE)
      expect(row?.revokedAt).toEqual(expect.any(String))
      expect(await store.machines.custodian(MACHINE)).toBe(firstAdminMemberId())
      expect(
        await svc.authenticateDaemon({
          type: 'hello',
          machineId: MACHINE,
          hostname: frame.hostname,
          token,
        }),
      ).toMatchObject({ ok: false })
      expect(await store.machines.getMachineByToken(MACHINE, token)).toBe(false)
      expect((await svc.listMachines()).find((m) => m.id === MACHINE)).toMatchObject({
        revokedAt: row?.revokedAt,
        online: false,
      })
      expect((await store.settingsAudit.list()).some((e) => e.command === 'machines.revoke')).toBe(
        true,
      )
      const replacement = await svc.authenticateDaemon({
        ...frame,
        code: await svc.mintReplacementPairingCode(MACHINE, { ownerUserId: firstAdminMemberId() }),
      })
      expect(replacement.ok).toBe(true)
      await settleLocalRefresh(store)
      const got: ControlMessage[] = []
      await svc.attach(MACHINE, (message) => got.push(message), [])
      await svc.flushQueued(MACHINE)
      expect(got).not.toContainEqual(keystroke)
      expect(await store.machines.getMachineByToken(MACHINE, token)).toBe(false)
    } finally {
      await store.close()
    }
  })

  test('ordinary pairing cannot replace a revoked row; concurrent explicit replacements have one winner', async () => {
    const { svc, store, frame, token, codes } = await fixture()
    try {
      await svc.revokeMachine(MACHINE)
      await settleLocalRefresh(store)
      const ordinary = await svc.mintPairingCode({ ownerUserId: firstAdminMemberId() })
      expect(await svc.authenticateDaemon({ ...frame, code: ordinary })).toMatchObject({
        ok: false,
      })
      expect(codes.has(ordinary)).toBe(true)
      const [stale, ...replacementCodes] = await Promise.all(
        [0, 1, 2].map(() =>
          svc.mintReplacementPairingCode(MACHINE, { ownerUserId: firstAdminMemberId() }),
        ),
      )
      const results = await Promise.all(
        replacementCodes.map((code) => svc.authenticateDaemon({ ...frame, code })),
      )
      expect(results.filter((r) => r.ok)).toHaveLength(1)
      // No lock orders the two (POD-8107): the loser may pass the early check and use its
      // code up before the enrolment transaction reads the winner's row. Either way it is
      // refused with the conditional write's answer.
      expect(results.find((r) => !r.ok)).toEqual({
        ok: false,
        reason: 'machine id already registered',
      })
      const winner = results.find((r) => r.ok)
      if (!winner?.ok || !winner.enrolledPublicKey) throw new Error('no replacement credential')
      expect(await store.machines.credentialIncarnation(MACHINE)).toBe(winner.enrolledPublicKey)
      expect(await store.machines.getMachineByToken(MACHINE, token)).toBe(false)
      expect((await store.machines.getMachine(MACHINE))?.revokedAt).toBeNull()
      await svc.revokeMachine(MACHINE)
      await settleLocalRefresh(store)
      if (stale === undefined) throw new Error('no stale replacement code')
      expect(await svc.authenticateDaemon({ ...frame, code: stale })).toMatchObject({
        ok: false,
        reason: 'replacement credential has changed',
      })
      expect(codes.has(stale)).toBe(true)
    } finally {
      await store.close()
    }
  })
})

describe('current daemon recovery projection', () => {
  test('attachment is not readiness, reports reasons, and forgets old connections', async () => {
    const { svc, store } = await storedService()
    const first = recorder()
    const second = recorder()
    try {
      await svc.attach(MACHINE, first.send)
      const row = async () => (await svc.listMachines()).find((m) => m.id === MACHINE)!
      // Attached, the connection has no readiness until its daemon states one (POD-8005).
      expect((await row()).daemonReadiness).toBeUndefined()
      svc.recordDaemonReadiness(MACHINE, {
        state: 'recovering',
        reason: '2 quarantined',
        quarantinedBindings: 2,
      })
      expect((await row()).daemonReadiness).toEqual({
        state: 'recovering',
        reason: '2 quarantined',
        quarantinedBindings: 2,
      })
      // The observation must not withdraw execution from confirmed bindings.
      expect((await row()).availability?.daemon).toBe(true)
      svc.recordDaemonReadiness(MACHINE, { state: 'ready', reason: '', quarantinedBindings: 0 })
      expect((await row()).daemonReadiness?.state).toBe('ready')
      await svc.attach(MACHINE, second.send)
      expect((await row()).daemonReadiness).toBeUndefined()
      expect(svc.detach(MACHINE, first.send)).toBe(false)
      expect((await row()).daemonReadiness).toBeUndefined()
      svc.detach(MACHINE, second.send)
      svc.recordDaemonReadiness(MACHINE, { state: 'ready', reason: '', quarantinedBindings: 0 })
      expect((await row()).daemonReadiness).toBeUndefined()
      await svc.attach(MACHINE, second.send)
      svc.recordDaemonReadiness(MACHINE, { state: 'ready', reason: '', quarantinedBindings: 0 })
      svc.retireIncarnation(MACHINE)
      expect((await row()).daemonReadiness).toBeUndefined()
    } finally {
      svc.dispose()
      await store.close()
    }
  })
})

test.each([
  ['/repo', '/repo/wt/src', '/repository'],
  ['C:\\repo', 'c:/REPO/wt/src', 'C:\\repository'],
])('machine paths: machine repo affinity and pin guard for %s', async (root, cwd, sibling) => {
  const { svc, store } = await storedService()
  try {
    await svc.attach(MACHINE, () => {})
    await store.repos.addRepo(root, MACHINE)
    expect(await svc.pickMachineForRepo(undefined, cwd)).toBe(MACHINE)
    await expect(svc.requireMachineForRepo(MACHINE, cwd)).resolves.toBeUndefined()
    await expect(svc.requireMachineForRepo(MACHINE, sibling)).rejects.toThrow('no repo registered')
  } finally {
    svc.dispose()
    await store.close()
  }
})

// The authenticated desktop uses the same replacement transaction as explicit
// pairing. Local history is a request, never authorization to replace a row.
describe('administrator client registration recovery', () => {
  async function fixture() {
    const store = await openTestStore(':memory:')
    await store.attachChangeLog()
    const { writes } = composeLedger(store, {
      effectExecutors: { get: () => undefined },
      now: Date.now,
    })
    const commit = changeLogCommit(writes.system('machines.records'))
    store.grants.machineRecordWrites.compare = async (write) =>
      await asSystemWrite(() => commit(write))
    const { PairingManager } = await import('../../hub/pairing')
    const pairing = new PairingManager({ store, installationId: 'client-recovery' })
    const svc = new MachinesService({
      instanceId: 'default',
      installationId: 'client-recovery',
      store,
      hostMachine: { id: store.hostMachine!.id },
      pairing,
    })
    const actor = firstAdminMemberId()
    const key = publicKeyWire(mintSigningKeyPair())
    const id = asMachineId('retained-client')
    const request = { machineId: id, publicKey: key }
    const frame = {
      type: 'pair' as const,
      machineId: id,
      publicKey: key,
      hostname: 'retained-client',
      assignment: { server: false, agentExecution: false },
    }
    return { store, svc, actor, key, id, request, frame, pairing }
  }

  test('binds new enrollment to one identity/key before consuming the code', async () => {
    const f = await fixture()
    try {
      const code = await f.svc.mintClientRegistrationCode(f.request, f.actor)
      for (const conflict of [
        { machineId: asMachineId('other-client') },
        { publicKey: publicKeyWire(mintSigningKeyPair()) },
      ]) {
        expect(await f.svc.authenticateDaemon({ ...f.frame, ...conflict, code })).toMatchObject({
          ok: false,
        })
        expect(await f.pairing.peek(code)).toBeDefined()
      }
      expect(
        await f.svc.authenticateDaemon(
          { ...f.frame, assignment: { server: true, agentExecution: true }, code },
          { source: 'supervisor' },
        ),
      ).toMatchObject({ ok: true, enrolledPublicKey: f.key })
      expect(await f.pairing.peek(code)).toBeUndefined()
      expect(await f.store.machines.getMachine(f.id)).toMatchObject({
        podiumManaged: true,
        serviceAssignment: f.frame.assignment,
      })
      await expect(f.svc.mintClientRegistrationCode(f.request, f.actor)).rejects.toThrow(
        'already registered',
      )
    } finally {
      f.svc.dispose()
      await f.store.close()
    }
  })

  test('restores revoked retained identity with current admin authority and preserves explicit unmanaged policy/history', async () => {
    const f = await fixture()
    try {
      const original = await f.svc.mintPairingCode({ ownerUserId: f.actor, podiumManaged: false })
      await f.svc.authenticateDaemon({ ...f.frame, code: original })
      await f.svc.renameMachine(f.id, 'Preserved name')
      const before = await f.store.machines.getMachine(f.id)
      await f.svc.revokeMachine(f.id)
      await settleLocalRefresh(f.store)
      const code = await f.svc.mintClientRegistrationCode(f.request, f.actor)
      expect(await f.pairing.peek(code)).toMatchObject({
        replaceMachineId: f.id,
        replaceIncarnation: f.key,
        podiumManaged: false,
        copyAgentCredentials: false,
      })
      expect(
        await f.svc.authenticateDaemon({ ...f.frame, code }, { source: 'supervisor' }),
      ).toMatchObject({ ok: true, enrolledPublicKey: f.key })
      expect(await f.store.machines.getMachine(f.id)).toMatchObject({
        id: f.id,
        revokedAt: null,
        podiumManaged: false,
        createdAt: before!.createdAt,
        name: 'Preserved name',
      })
      expect(
        (await f.store.settingsAudit.list()).filter((row) => row.command === 'machines.replace'),
      ).toHaveLength(1)
    } finally {
      f.svc.dispose()
      await f.store.close()
    }
  })

  test('keeps the enrollment decision statement count constant as the fleet grows', async () => {
    const { expectConstantStatements, expectArmed } = await import(
      '../../test-support/statement-count'
    )
    const pin = {
      name: 'admin client registration decision',
      setup: async (size: number) => {
        const f = await fixture()
        for (let i = 0; i < size; i++)
          await f.store.machines.upsertMachine({
            id: `other-${i}`,
            name: `other-${i}`,
            hostname: 'other',
            tokenHash: `token-${i}`,
            ownerUserId: f.actor,
          })
        await settleLocalRefresh(f.store)
        return f
      },
      target: (f: Awaited<ReturnType<typeof fixture>>) => f.store,
      run: (f: Awaited<ReturnType<typeof fixture>>) =>
        f.svc.mintClientRegistrationCode(f.request, f.actor),
      check: async (code: unknown, f: Awaited<ReturnType<typeof fixture>>) => {
        expect(await f.pairing.peek(String(code))).toMatchObject({ clientRegistration: f.request })
      },
      teardown: async (f: Awaited<ReturnType<typeof fixture>>) => {
        f.svc.dispose()
        await f.store.close()
      },
    }
    // Two decision reads, counter, code and job, plus six first-use key/vault statements.
    await expectConstantStatements(pin, 11)
    await expectArmed(pin, 11, (f, size) => {
      const read = f.store.machines.getMachine.bind(f.store.machines)
      const spy = vi.spyOn(f.store.machines, 'getMachine').mockImplementation(async (id) => {
        for (let i = 0; i < size; i++) await read(asMachineId(`other-${i}`))
        return read(id)
      })
      return () => spy.mockRestore()
    })
  })

  test('refuses missing/non-admin authority, unrelated keys, supersession and stale replacement incarnations', async () => {
    const f = await fixture()
    try {
      await expect(
        f.svc.mintClientRegistrationCode(f.request, asUserId('missing-login')),
      ).rejects.toThrow('administrator')
      const member = asUserId('not-an-admin')
      await memberFacts(f.store).create(
        {
          id: member,
          displayName: 'Member',
          role: 'member',
          createdAt: new Date().toISOString(),
          disabledAt: null,
        },
        'hash',
      )
      await expect(f.svc.mintClientRegistrationCode(f.request, member)).rejects.toThrow(
        'administrator',
      )
      const code = await f.svc.mintClientRegistrationCode(f.request, f.actor)
      await f.svc.authenticateDaemon({ ...f.frame, code })
      const before = await f.store.machines.getMachine(f.id)
      await expect(
        f.svc.mintClientRegistrationCode(
          { ...f.request, publicKey: publicKeyWire(mintSigningKeyPair()) },
          f.actor,
        ),
      ).rejects.toThrow('already registered')
      expect(await f.store.machines.getMachine(f.id)).toEqual(before)
      await f.svc.revokeMachine(f.id)
      await settleLocalRefresh(f.store)
      await expect(
        f.svc.mintClientRegistrationCode(
          { ...f.request, publicKey: publicKeyWire(mintSigningKeyPair()) },
          f.actor,
        ),
      ).rejects.toThrow('does not match')
      const stale = await f.svc.mintClientRegistrationCode(f.request, f.actor)
      const explicit = await f.svc.mintReplacementPairingCode(f.id, { ownerUserId: f.actor }, true)
      const replacementKey = publicKeyWire(mintSigningKeyPair())
      expect(
        await f.svc.authenticateDaemon({ ...f.frame, publicKey: replacementKey, code: explicit }),
      ).toMatchObject({ ok: true })
      await f.svc.revokeMachine(f.id)
      await settleLocalRefresh(f.store)
      expect(await f.svc.authenticateDaemon({ ...f.frame, code: stale })).toMatchObject({
        ok: false,
        reason: 'replacement credential has changed',
      })
      expect(await f.pairing.peek(stale)).toBeDefined()
      // A superseded row remains ineligible even if its retained key agrees.
      const replacementId = asMachineId('successor-client')
      await f.store.machines.upsertMachine({
        id: replacementId,
        hostname: 'successor',
        name: 'successor',
        tokenHash: 'other',
        ownerUserId: f.actor,
      })
      await f.svc.supersedeMachine(f.id, replacementId, f.actor)
      await expect(
        f.svc.mintClientRegistrationCode({ ...f.request, publicKey: replacementKey }, f.actor),
      ).rejects.toThrow('superseded')
    } finally {
      f.svc.dispose()
      await f.store.close()
    }
  })
})

describe('disclosedBindingFacts: handoff history retirement (POD-7534)', () => {
  const here = asMachineId('machine-a')
  const elsewhere = asMachineId('machine-b')
  const owner = asUserId('mem_owner')
  const delegation = {
    actor: asAgentIdentityId('moved'),
    onBehalfOf: owner,
    grantedScope: { kind: 'none' as const },
    parentBindingId: null,
    revision: 1,
  }
  const moved = { owner, machineId: elsewhere, closed: false, delegation }
  const UNKNOWN = { owner: null, machineId: null, closed: false }

  test('authorizes only an open, delegated session placed elsewhere with no handoff in flight', () => {
    const facts = disclosedBindingFacts(
      {
        moved,
        inFlight: { ...moved, handoffInFlight: true },
        closed: { ...moved, closed: true },
        undelegated: { owner, machineId: elsewhere, closed: false },
        local: { ...moved, machineId: here },
        localInFlight: { ...moved, machineId: here, handoffInFlight: true },
        unknown: UNKNOWN,
      },
      here,
      owner,
    )
    expect(facts).toEqual({
      moved: { ...moved, retireHandoffHistory: true },
      inFlight: moved,
      closed: { ...moved, closed: true },
      undelegated: { owner, machineId: elsewhere, closed: false },
      local: { ...moved, machineId: here },
      localInFlight: { ...moved, machineId: here },
      unknown: UNKNOWN,
    })
    // The raw in-flight bit is server input and never leaves.
    expect(JSON.stringify(facts)).not.toContain('handoffInFlight')
  })

  test('an undisclosed session answers like an unknown id, with no authorization', () => {
    expect(
      disclosedBindingFacts(
        { theirs: moved, inFlight: { ...moved, handoffInFlight: true } },
        here,
        asUserId('mem_someone_else'),
      ),
    ).toEqual({ theirs: UNKNOWN, inFlight: UNKNOWN })
    expect(disclosedBindingFacts({ orphaned: moved }, here, null)).toEqual({ orphaned: UNKNOWN })
  })
})

test('refuses receipt-bearing input while offline or on an old daemon, and forwards it only to a deduplicating peer', async () => {
  const svc = makeService()
  const sendInput = vi.fn()
  const input: DaemonPtyInputBatch = {
    sessionId: asSessionId('s1'),
    inputOrigin: 'human',
    bytes: Buffer.from('once\r'),
    input: { stream: 'client', seq: 1, clientId: 'authenticated-connection' },
  }
  expect(svc.toPtyInput(MACHINE, input)).toBe('retry')
  await svc.attach(MACHINE, { send: vi.fn(), sendInput })
  expect(svc.toPtyInput(MACHINE, input)).toBe('legacy')
  expect(sendInput).not.toHaveBeenCalled()
  await svc.attach(MACHINE, { send: vi.fn(), sendInput }, [CAP_TERMINAL_INPUT_RECEIPTS_V1])
  expect(svc.toPtyInput(MACHINE, input)).toBe('sent')
  expect(sendInput).toHaveBeenCalledExactlyOnceWith(input)
})
