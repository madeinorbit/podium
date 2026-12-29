import { randomUUID } from 'node:crypto'
import {
  AGENT_MANIFESTS,
  CODEX_VERSION_POLICY,
  type DriverId,
  harnessVersionDiagnostic,
} from '@podium/harness'
import type { DaemonMessage, MachineDiagnosticReport } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  codexAppServerVersionProbe,
  grokAcpVersionProbe,
  opencodeVersionProbe,
  resetCodexAppServerVersionProbe,
  resetGrokAcpVersionProbe,
  resetOpencodeVersionProbe,
} from '../runtime/version-probe'
import { testSessions } from '../session/testing.js'
import { memoryMarkers, SessionAccessStore } from './access'
import type { DaemonContext } from './context'
import { launchServerDriverSession, reportHarnessVersionDiagnostic } from './session'

/** The installation each probe answers for (POD-6546: verdicts are cached per
 *  installation, and the injected probe below ignores which one admission
 *  passes). */
const TEST_INSTALLATION = { executable: '/opt/rig/bin/harness', version: '', generation: 0 }

const cases = [
  {
    harness: 'codex',
    driver: 'codex-app-server',
    probe: codexAppServerVersionProbe,
    reset: resetCodexAppServerVersionProbe,
    newer: '0.154.0',
    old: '0.146.99',
    floor: '0.147',
  },
  {
    harness: 'opencode',
    driver: 'opencode-server',
    probe: opencodeVersionProbe,
    reset: resetOpencodeVersionProbe,
    // 2.x speaks another server API and runs in the terminal (POD-9362).
    newer: '1.99.0',
    old: '1.17.99',
    floor: '1.18',
  },
  {
    harness: 'grok',
    driver: 'grok-acp',
    probe: grokAcpVersionProbe,
    reset: resetGrokAcpVersionProbe,
    newer: '1.0.0',
    old: '0.2.22',
    floor: '0.2.23',
  },
] as const

afterEach(() => {
  for (const row of cases) row.reset()
})

function world(harness: 'codex' | 'opencode' | 'grok') {
  const sent: DaemonMessage[] = []
  const diagnostics: MachineDiagnosticReport[] = []
  const create = vi.fn(async () => {})
  const ctx = {
    machineId: randomUUID(),
    machineDiagnosticReport: { set: (body: MachineDiagnosticReport) => diagnostics.push(body) },
    send: (message: DaemonMessage) => {
      sent.push(message)
    },
    harnessLoginState: () => 'in',
    // The launch reconciles the native client terminal against the session
    // entry after create (POD-4506), so the context carries a real registry.
    sessions: testSessions(),
    agentRuntime: {
      // Use the real manifest selection policy; observe the driver given to create.
      resolveDriver: (input: { available: DriverId[]; requested: DriverId }) => ({
        ok: true,
        driverId: AGENT_MANIFESTS[harness].runtime.select({
          auth: 'subscription',
          platform: 'linux',
          available: input.available,
          preference: input.requested,
        }),
        capabilities: { placement: 'dedicated' },
      }),
      serverHandleFor: () => undefined,
      handleFor: () => undefined,
      adoptJournalled: async () => ({ found: false }),
      create,
    },
    access: new SessionAccessStore({ markers: memoryMarkers() }),
  } as unknown as DaemonContext
  return { ctx, sent, create, diagnostics }
}

describe.each(cases)('$harness floor-only session admission', (row) => {
  it.each([
    'newer',
    'unparseable',
    'timeout',
  ] as const)('starts the full driver for %s without an attention notice', async (scenario) => {
    const { ctx, sent, create, diagnostics } = world(row.harness)
    const output =
      scenario === 'newer'
        ? row.newer
        : scenario === 'timeout'
          ? 'probe timed out'
          : 'changed banner'
    const probe = () =>
      row.probe(TEST_INSTALLATION, {
        env: {},
        probe: () => ({ output, ok: scenario !== 'timeout' }),
      })
    for (let index = 0; index < 2; index += 1) {
      await launchServerDriverSession(
        ctx,
        {
          type: 'spawn',
          sessionId: `${scenario}-${index}`,
          agentKind: row.harness,
          cwd: '/tmp',
          geometry: { cols: 80, rows: 24 },
          requestedDriverId: row.driver,
        } as never,
        probe,
      )
    }
    expect(create).toHaveBeenCalledTimes(2)
    expect(create.mock.calls).toEqual(
      expect.arrayContaining([
        [
          expect.objectContaining({
            selection: expect.objectContaining({ available: [row.driver], preference: row.driver }),
          }),
          expect.any(String),
        ],
      ]),
    )
    expect(sent.filter((message) => message.type === 'spawnError')).toEqual([])
    expect(sent.filter((message) => message.type === 'driverSelected')).toHaveLength(2)
    expect(
      sent
        .filter((message) => message.type === 'driverSelected')
        .every((message) => message.driverId === row.driver),
    ).toBe(true)
    const notices = diagnostics
    expect(notices).toHaveLength(0)
  })

  it('refuses below the floor with the install instruction', async () => {
    const { ctx, sent, create, diagnostics } = world(row.harness)
    await launchServerDriverSession(
      ctx,
      {
        type: 'spawn',
        sessionId: 'too-old',
        agentKind: row.harness,
        cwd: '/tmp',
        geometry: { cols: 80, rows: 24 },
        requestedDriverId: row.driver,
      } as never,
      () => row.probe(TEST_INSTALLATION, { env: {}, probe: () => ({ output: row.old, ok: true }) }),
    )
    expect(create).not.toHaveBeenCalled()
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: 'spawnError',
        message: expect.stringContaining(`Install ${row.harness} ${row.floor} or newer`),
      }),
    )
  })
})

it('deduplicates by machine, harness and version, preserving distinct preview versions', () => {
  const first = world('codex')
  const second = world('codex')
  const diagnostic = {
    code: 'codex-version-too-old',
    title: 'Codex is too old',
    body: 'Install a newer Codex version.',
    observedVersion: 'codex-cli 0.146.0-beta.1',
  }
  reportHarnessVersionDiagnostic(first.ctx, 'codex', diagnostic)
  reportHarnessVersionDiagnostic(first.ctx, 'codex', {
    ...diagnostic,
    observedVersion: 'v0.146.0-beta.1',
  })
  reportHarnessVersionDiagnostic(first.ctx, 'codex', {
    ...diagnostic,
    observedVersion: '0.146.0-beta.2',
  })
  reportHarnessVersionDiagnostic(first.ctx, 'opencode', diagnostic)
  reportHarnessVersionDiagnostic(second.ctx, 'codex', diagnostic)
  expect(first.diagnostics).toHaveLength(3)
  expect(second.diagnostics).toHaveLength(1)
})

it('keeps unverified and unparseable observations quiet while still sending too-old diagnostics', () => {
  const { ctx, sent, diagnostics } = world('codex')
  for (const [output, code] of [
    ['0.154.0', 'codex-version-unverified'],
    ['probe timed out', 'codex-version-unparseable'],
  ] as const) {
    const diagnostic = harnessVersionDiagnostic('codex', CODEX_VERSION_POLICY, output)
    expect(diagnostic?.code).toBe(code)
    if (!diagnostic) throw new Error('expected an informational version observation')
    reportHarnessVersionDiagnostic(ctx, 'codex', diagnostic)
    expect(sent).toEqual([])
  }

  const tooOld = harnessVersionDiagnostic('codex', CODEX_VERSION_POLICY, '0.146.0')
  expect(tooOld?.code).toBe('codex-version-too-old')
  if (!tooOld) throw new Error('expected an actionable floor diagnostic')
  reportHarnessVersionDiagnostic(ctx, 'codex', tooOld)
  expect(diagnostics).toEqual([tooOld])
})
