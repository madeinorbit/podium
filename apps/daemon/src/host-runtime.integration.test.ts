import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { shellCommand } from '@podium/harness'
import type { AgentSessionHandle } from '@podium/harness/driver/host'
import {
  asAgentIdentityId,
  asMachineId,
  asSessionId,
  asUserId,
  type SessionId,
} from '@podium/model'
import { topicKey } from '@podium/protocol'
import type { DaemonMessage } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import { BindingStore } from './binding-store'
import { buildReport } from './build-report'
import { createDaemonHostRuntime } from './host-runtime'
import type { DaemonMachineRuntime } from './runtime/machine-runtime'
import { isServerDriver } from './runtime/registry'
import type { ServerReapIo } from './runtime/server-reap'
import { SERVER_HANDLE_VERB_TIMEOUT_MS } from './runtime/server-teardown-budget'
import { driverSlotsOver } from './session/driver-slots.js'
import type { SessionRegistry } from './session/registry.js'

const SESSION = 'full-reap-session' as SessionId

const SERVER_FAMILIES = [
  { driver: 'opencode-server', harness: 'opencode' },
  { driver: 'codex-app-server', harness: 'codex' },
  { driver: 'grok-acp', harness: 'grok' },
] as const

function reapIo(state: { alive: boolean }): ServerReapIo & { signals: string[] } {
  const signals: string[] = []
  return {
    signals,
    pidAlive: () => state.alive,
    signal: (_pid, signal) => {
      signals.push(signal)
      if (signal === 'SIGKILL') state.alive = false
    },
    pidInUnit: () => false,
    probeOpencode: async () => false,
    runSystemctl: async () => {},
    sleep: async () => {},
    canScope: () => false,
  }
}

type TestAgentRuntime = Pick<
  DaemonMachineRuntime,
  'registeredBindings' | 'serverHandleFor' | 'journalledServerProcess' | 'dispose'
>

async function createCloseHost(
  runtime: TestAgentRuntime | ((sessions: SessionRegistry) => TestAgentRuntime),
  io: ServerReapIo,
  legacy = false,
  bindingReapIntervalMs?: number,
): Promise<{
  host: Awaited<ReturnType<typeof createDaemonHostRuntime>>
  sent: DaemonMessage[]
  root: string
  cleanup(): void
}> {
  const root = mkdtempSync(join(tmpdir(), 'podium-host-close-'))
  const instance = {
    instanceId: 'default',
    instanceUuid: '11111111-1111-4111-8111-111111111111',
    commitIdentity: () => {},
    runtimeDir: join(root, 'runtime'),
    settingsDir: join(root, 'settings'),
    hookSocketPath: join(root, 'runtime', 'codex-hooks.sock'),
    codexReceiptDir: join(root, 'receipts'),
    releaseGuards: () => {},
  }
  const previousStateDir = process.env.PODIUM_STATE_DIR
  process.env.PODIUM_STATE_DIR = join(root, 'state')
  const sent: DaemonMessage[] = []
  const cleanup = (): void => {
    if (previousStateDir === undefined) delete process.env.PODIUM_STATE_DIR
    else process.env.PODIUM_STATE_DIR = previousStateDir
    rmSync(root, { recursive: true, force: true })
  }

  if (legacy) {
    mkdirSync(join(root, 'identity'), { recursive: true })
    mkdirSync(instance.codexReceiptDir, { recursive: true })
    writeFileSync(
      join(root, 'identity', 'daemon.json'),
      JSON.stringify({ machineId: '11111111-1111-4111-8111-111111111111' }),
    )
    writeFileSync(
      join(instance.codexReceiptDir, 'legacy-pane.json'),
      JSON.stringify({ session_id: 'thread-live', hook_event_name: 'PodiumProcessBinding' }),
    )
  }
  try {
    const host = await createDaemonHostRuntime({
      options: {
        serverUrl: 'ws://127.0.0.1:1',
        identityDir: join(root, 'identity'),
        machineId: asMachineId('11111111-1111-4111-8111-111111111111'),
        backend: 'none',
        launch: () => shellCommand({ cmd: process.execPath, args: [], cwd: root }),
        hooks: { port: 0, settingsDir: instance.settingsDir },
        agentRelay: { port: 0 },
        discovery: { background: false, cachePath: ':memory:', homeDir: root },
        metrics: { background: false },
        ...(bindingReapIntervalMs ? { bindingReapIntervalMs } : {}),
      },
      instance,
      build: buildReport({}, undefined, 'test'),
      installDir: undefined,
      send: (message) => void sent.push(message),
      endpointHandoff: {
        probeServerTransferCandidate: async () => {},
        quiesceServerEndpoint: () => {},
        resumeServerEndpoint: () => {},
        committedServerEndpoint: () => undefined,
        prepareServerEndpointCommit: async (_transferId, publicUrl) => publicUrl,
        activateServerEndpoint: () => {},
      },
      sendOutput: () => {},
      acknowledgeQueueDrainReport: () => {},
      acknowledgeRuntimeEvent: () => {},
      testAgentRuntime: runtime,
      testServerReapIo: io,
      isConnected: () => true,
    })
    return { host, sent, root, cleanup }
  } catch (error) {
    cleanup()
    throw error
  }
}

describe('full-reap daemon close, with the handle only on its session entry (POD-4611)', () => {
  /**
   * THE REORDER POD-4610 MADE, SLOT-BACKED. A server family keeps no handle
   * index: its live handle sits in the session entry's driver slot, and the
   * machine runtime's bindings are a read of those slots. `close()` empties
   * every entry, so the server reaps must START before that loop — a reap
   * begun after it finds no binding to reap and the engine is orphaned on
   * every daemon shutdown. The fakes above hold their bindings in a list and
   * cannot see that order; this runtime reads the daemon's own registry.
   */
  it.each(SERVER_FAMILIES)('$driver: the engine is reaped, not orphaned', async ({
    driver,
    harness,
  }) => {
    const state = { alive: true }
    const calls: string[] = []
    const handle = {
      binding: {
        sessionId: SESSION,
        driver,
        family: 'server',
        harness,
        workdir: '/tmp/full-reap',
        resume: null,
        process: { key: `full-reap:${SESSION}`, pid: 4321 },
        bindingVersion: 1,
      },
      async kill() {
        calls.push('kill')
      },
    } as unknown as AgentSessionHandle
    const disposed = vi.fn()
    const slotBacked = (sessions: SessionRegistry): TestAgentRuntime => {
      const slots = driverSlotsOver(sessions)
      slots.set(SESSION, handle)
      return {
        registeredBindings: () => slots.handles().map((held) => held.binding),
        serverHandleFor: (sessionId: SessionId) => slots.get(sessionId),
        journalledServerProcess: () => undefined,
        dispose: disposed,
      } as unknown as TestAgentRuntime
    }

    const io = reapIo(state)
    const { host, sent, cleanup } = await createCloseHost(slotBacked, io)
    try {
      await host.close({ reapSessions: true })
      expect(calls[0]).toBe('kill')
      expect(state.alive).toBe(false)
      expect(io.signals).toEqual(['SIGKILL'])
      expect(sent.find((message) => message.type === 'sessionKillResult')).toMatchObject({
        killed: true,
        sessionId: SESSION,
      })
      expect(disposed).toHaveBeenCalledOnce()
    } finally {
      await host?.close().catch(() => undefined)
      cleanup()
    }
  })
})

describe('full-reap daemon close', () => {
  it.each(SERVER_FAMILIES)('$driver leaves no live child behind', async ({ driver, harness }) => {
    const state = { alive: true }
    const calls: string[] = []
    let releaseKill!: () => void
    const killGate = new Promise<void>((resolve) => {
      releaseKill = resolve
    })
    const disposed = vi.fn()

    const handle = {
      binding: {
        sessionId: SESSION,
        driver,
        family: 'server',
        harness,
        workdir: '/tmp/full-reap',
        resume: null,
        process: { key: `full-reap:${SESSION}`, pid: 4321 },
        bindingVersion: 1,
      },
      async kill() {
        calls.push('kill')
        await killGate
      },
    } as unknown as AgentSessionHandle
    const runtime = {
      registeredBindings: () => [handle.binding],
      serverHandleFor: (sessionId: SessionId) =>
        sessionId === SESSION && isServerDriver(harness, driver) ? handle : undefined,
      journalledServerProcess: () => undefined,
      dispose: disposed,
    } as unknown as Pick<
      DaemonMachineRuntime,
      'registeredBindings' | 'serverHandleFor' | 'journalledServerProcess' | 'dispose'
    >

    const io = reapIo(state)
    const { host, sent, cleanup } = await createCloseHost(runtime, io)
    let closing: Promise<void> | undefined
    try {
      closing = host.close({ reapSessions: true })
      await vi.waitFor(() => expect(calls).toEqual(['kill']))
      expect(disposed).not.toHaveBeenCalled()
      releaseKill()
      await closing
      expect(disposed).toHaveBeenCalledOnce()

      expect(state.alive).toBe(false)
      expect(io.signals).toEqual(['SIGKILL'])
      expect(calls).toEqual(['kill', 'kill'])
      expect(sent.find((message) => message.type === 'sessionKillResult')).toMatchObject({
        killed: true,
        sessionId: SESSION,
      })
    } finally {
      releaseKill()
      await closing?.catch(() => undefined)
      await host?.close().catch(() => undefined)
      cleanup()
    }
  })

  it('continues host teardown when the server binding snapshot rejects', async () => {
    const disposed = vi.fn()
    const runtime = {
      registeredBindings: () => {
        throw new Error('binding snapshot unavailable')
      },
      serverHandleFor: () => undefined,
      journalledServerProcess: () => undefined,
      dispose: disposed,
    } as unknown as TestAgentRuntime
    const { host, cleanup } = await createCloseHost(runtime, reapIo({ alive: true }))
    try {
      await expect(host.close({ reapSessions: true })).resolves.toBeUndefined()
      expect(disposed).toHaveBeenCalledOnce()
    } finally {
      await host.close().catch(() => undefined)
      cleanup()
    }
  })

  it('bounds the returned close when a server kill never settles', async () => {
    const state = { alive: true }
    const calls: string[] = []
    let releaseKill!: () => void
    const killGate = new Promise<void>((resolve) => {
      releaseKill = resolve
    })
    const disposed = vi.fn()
    const handle = {
      binding: {
        sessionId: SESSION,
        driver: 'opencode-server',
        family: 'server',
        harness: 'opencode',
        workdir: '/tmp/full-reap-bound',
        resume: null,
        process: { key: `full-reap-bound:${SESSION}`, pid: 4321 },
        bindingVersion: 1,
      },
      async kill() {
        calls.push('kill')
        await killGate
      },
    } as unknown as AgentSessionHandle
    const runtime = {
      registeredBindings: () => [handle.binding],
      serverHandleFor: (sessionId: SessionId) => (sessionId === SESSION ? handle : undefined),
      journalledServerProcess: () => undefined,
      dispose: disposed,
    } as unknown as TestAgentRuntime
    const io = reapIo(state)
    const { host, sent, cleanup } = await createCloseHost(runtime, io)
    let closing: Promise<void> | undefined
    let boundTimer: ReturnType<typeof setTimeout> | undefined
    const boundMs = 2 * SERVER_HANDLE_VERB_TIMEOUT_MS + 1_000
    try {
      const startedAt = Date.now()
      closing = host.close({ reapSessions: true })
      await Promise.race([
        closing,
        new Promise<never>((_, reject) => {
          boundTimer = setTimeout(
            () => reject(new Error(`host close exceeded ${boundMs}ms`)),
            boundMs,
          )
        }),
      ])
      expect(Date.now() - startedAt).toBeLessThan(boundMs)
      expect(disposed).toHaveBeenCalledOnce()
      expect(state.alive).toBe(false)
      expect(io.signals).toEqual(['SIGKILL'])
      expect(calls).toEqual(['kill', 'kill'])
      expect(sent.find((message) => message.type === 'sessionKillResult')).toMatchObject({
        killed: true,
        sessionId: SESSION,
      })
    } finally {
      if (boundTimer !== undefined) clearTimeout(boundTimer)
      releaseKill()
      await closing?.catch(() => undefined)
      await host.close().catch(() => undefined)
      cleanup()
    }
  })
})

describe('legacy member recovery at host boot', () => {
  it('keeps legacy receipts unowned until the authenticated server supplies their owner', async () => {
    const fixture = await createCloseHost(
      {
        registeredBindings: () => [],
        serverHandleFor: () => undefined,
        journalledServerProcess: () => undefined,
        dispose: () => {},
      } as TestAgentRuntime,
      reapIo({ alive: false }),
      true,
    )
    try {
      const store = await BindingStore.open({
        dir: join(fixture.root, 'runtime', 'session-bindings'),
      })
      expect(await store.read(asSessionId('legacy-pane'))).toBeNull()
      // The owner arrives as the server's binding confirmation for the pane: its
      // delegation (POD-3961), not the retired session-to-owner map.
      const confirmations = {
        'legacy-pane': {
          delegation: {
            actor: asAgentIdentityId('legacy-pane'),
            onBehalfOf: asUserId('mem_migrated-owner'),
            grantedScope: { kind: 'none' as const },
            parentBindingId: null,
            revision: 1,
          },
          owner: 'mem_migrated-owner',
          machineId: '11111111-1111-4111-8111-111111111111',
          closed: false,
        },
      }
      fixture.host.connected(undefined, confirmations)
      await vi.waitFor(async () => {
        const binding = await store.read(asSessionId('legacy-pane'))
        // The current delegation is the server's record (POD-3961);
        // delegationHistory is host evidence only and starts empty.
        expect(binding?.delegation?.onBehalfOf).toBe('mem_migrated-owner')
        expect(binding?.observations.some((row) => row.value === 'thread-live')).toBe(true)
      })
      fixture.host.connected(undefined, confirmations)
      await fixture.host.close()
      expect(JSON.stringify(await store.read(asSessionId('legacy-pane')))).not.toContain(
        'user:sole',
      )
    } finally {
      await fixture.host.close()
      fixture.cleanup()
    }
  })
})

describe('detach-only daemon close', () => {
  it('does not retire a surviving server process without reapSessions', async () => {
    const state = { alive: true }
    const kill = vi.fn(async () => {
      state.alive = false
    })
    const disposed = vi.fn()
    const binding = {
      sessionId: SESSION,
      family: 'server',
      process: { key: 'survivor', pid: 4321 },
    }
    const handle = { binding, kill } as unknown as AgentSessionHandle
    const { host, sent, cleanup } = await createCloseHost(
      {
        registeredBindings: () => [handle.binding],
        serverHandleFor: () => handle,
        journalledServerProcess: () => undefined,
        dispose: disposed,
      },
      reapIo(state),
    )
    try {
      await host.close()
      expect(state.alive).toBe(true)
      expect(kill).not.toHaveBeenCalled()
      expect(disposed).toHaveBeenCalledOnce()
      expect(sent.some((message) => message.type === 'sessionKillResult')).toBe(false)
    } finally {
      await host.close()
      cleanup()
    }
  })
})

describe('quarantined binding clean-up on the daemon timer (POD-7673)', () => {
  const MACHINE = '11111111-1111-4111-8111-111111111111'
  const CLOSED = asSessionId('closed-on-server')
  const closedFacts = {
    [CLOSED]: { owner: 'mem_alice', machineId: MACHINE, closed: true },
  }

  /** A host whose one session process is probed through its driver handle. */
  async function hostWithClosedBinding(bindingReapIntervalMs: number) {
    const session = { alive: true, probes: 0 }
    const fixture = await createCloseHost(
      {
        registeredBindings: () => [],
        serverHandleFor: () => undefined,
        journalledServerProcess: () => undefined,
        handleFor: (id: SessionId) => {
          if (id !== CLOSED) return undefined
          session.probes++
          return session.alive ? { health: async () => ({ alive: true }) } : undefined
        },
        dispose: () => {},
      } as unknown as TestAgentRuntime,
      reapIo({ alive: false }),
      false,
      bindingReapIntervalMs,
    )
    const store = await BindingStore.open({
      dir: join(fixture.root, 'runtime', 'session-bindings'),
    })
    await store.ensureBinding({
      sessionId: CLOSED,
      agentKind: 'claude-code',
      claimantMachineId: asMachineId(MACHINE),
      delegation: {
        actor: asAgentIdentityId(CLOSED),
        onBehalfOf: asUserId('mem_alice'),
        grantedScope: { kind: 'none' },
        parentBindingId: null,
        revision: 1,
      },
    })
    // The inventory before the dial, then the connect: the server says the
    // session is closed while its process still runs, so it stays quarantined.
    await fixture.host.bindingSessionIds()
    fixture.host.connected(undefined, closedFacts)
    await vi.waitFor(() => expect(session.probes).toBeGreaterThan(0))
    return { ...fixture, store, session }
  }

  const samples = (sent: DaemonMessage[]) =>
    sent.filter(
      (message): message is Extract<DaemonMessage, { type: 'hostMetrics' }> =>
        message.type === 'hostMetrics',
    )

  it('taking a metrics sample cleans nothing up', async () => {
    // An hour: no timed pass can run inside this test.
    const fixture = await hostWithClosedBinding(3_600_000)
    try {
      fixture.session.alive = false
      const before = samples(fixture.sent).length
      fixture.host.receive(
        Buffer.from(
          JSON.stringify({
            type: 'topicWatch',
            key: topicKey('machine.metrics', MACHINE),
            on: true,
          }),
        ),
      )
      await vi.waitFor(() => expect(samples(fixture.sent).length).toBeGreaterThan(before))
      // Give any clean-up a sample might have started the time to finish.
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(await fixture.store.read(CLOSED)).not.toBeNull()
      expect(samples(fixture.sent).at(-1)?.quarantinedBindings).toBe(1)
    } finally {
      await fixture.host.close()
      fixture.cleanup()
    }
  })

  it('cleans up with the link down and no watch; the next connect reports readiness without the quarantine', async () => {
    const fixture = await hostWithClosedBinding(50)
    try {
      fixture.host.linkLost()
      fixture.session.alive = false
      await vi.waitFor(async () => expect(await fixture.store.read(CLOSED)).toBeNull())

      // Reconnect, still without any topicWatch.
      fixture.sent.length = 0
      await fixture.host.bindingSessionIds()
      fixture.host.connected(undefined, {})
      const first = samples(fixture.sent)[0]
      expect(first?.daemonReadiness?.quarantinedBindings).toBe(0)
      expect(first?.quarantinedBindings).toBe(0)
      expect(fixture.sent.some((message) => message.type === 'topicPublish')).toBe(false)
    } finally {
      await fixture.host.close()
      fixture.cleanup()
    }
  })

  it('arms nothing once closed', async () => {
    const fixture = await hostWithClosedBinding(50)
    await fixture.host.close()
    const probes = fixture.session.probes
    fixture.session.alive = false
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(fixture.session.probes).toBe(probes)
    expect(await fixture.store.read(CLOSED)).not.toBeNull()
    fixture.cleanup()
  })
})
