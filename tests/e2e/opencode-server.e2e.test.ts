/**
 * Opt-in real OpenCode server-driver lane. A durable session.deliver command
 * reaches the provider, its delivery event and transcript return to the server,
 * and interrupt/park finish through machine commands. The provider-free driver
 * corpus covers raw protocol-ack receipts; inference here needs an installed
 * supported binary and PODIUM_OPENCODE_LIVE=1.
 */

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gateOpencodeVersion, OPENCODE_VERSION_PROBE_TIMEOUT_MS } from '@podium/harness/driver/host'
import { asMachineId, asMutationId, firstAdminMemberId } from '@podium/model'
import { readOrCreateLocalMachineId } from '@podium/runtime/local-machine'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { startDaemon } from '../../apps/daemon/src/daemon'
import { getMachineCommand } from '../../apps/server/src/modules/machine-commands'
import type { DeliveryOutcomeEvent } from '../../apps/server/src/modules/sessions/inbox'
import { createInterruptCommand } from '../../apps/server/src/modules/sessions/interrupt-command'
import { startServer } from '../../apps/server/src/test-support/enrolled-server'
import { applyHarnessEnv, reapHarnessSessions } from './harness-env'
import { seedOpencodeLogin } from './opencode-login'

// Own isolated state dir / port (relay 9921, multi-machine 9922, split-local
// 9923, runtime-contract 9924).
const ISOLATION_PORT = 9925
reapHarnessSessions(ISOLATION_PORT)
applyHarnessEnv(ISOLATION_PORT)
afterAll(() => reapHarnessSessions(ISOLATION_PORT))

const hostMachineId = (): string => readOrCreateLocalMachineId()

function drivableOpencode(): boolean {
  if (process.env.PODIUM_OPENCODE_LIVE !== '1') return false
  try {
    // THE SHARED BUDGET, not a number picked here. A gating probe that times
    // out makes this lane decide it cannot run and SKIP ITSELF — so a 15s budget
    // against a command measured at 11–15s meant the acceptance lane opted out
    // on exactly the loaded machines where it mattered most, and reported green
    // while testing nothing.
    const version = execFileSync('opencode', ['--version'], {
      encoding: 'utf8',
      timeout: OPENCODE_VERSION_PROBE_TIMEOUT_MS,
    }).trim()
    return gateOpencodeVersion(version) === null
  } catch {
    return false
  }
}

const live = drivableOpencode()

/**
 * A FREE MODEL ON OPENCODE'S OWN GATEWAY that STILL EXISTS — plumbing, not a
 * bill (POD-2772).
 *
 * This was a hard-coded id, and the id rotted: `opencode/laguna-s-2.1-free` was
 * retired from the gateway, and every call to it answers
 * `UnknownError: Unexpected server error` — reproduced here both under the
 * lane's isolated home and under the operator's real one, which is what rules
 * out a credential problem and pins it on the model. What the lane REPORTED was
 * `waitFor(badge working): timed out` sixty seconds later, an answer that names
 * neither the model nor the gateway. That failure was mistaken for a
 * consequence of the login-gate regression this issue is about; it is a
 * separate cause that happened to be next in line.
 *
 * So the id is resolved against what the machine can actually reach, and the
 * preference list is a preference, not a requirement — the day these three are
 * retired too, the lane picks another free model instead of going red on a
 * dead name. A machine listing NO free model throws here, naming what it did
 * list, rather than handing the failure to a `waitFor` that cannot describe it.
 */
const PREFERRED_FREE_MODELS = [
  'opencode/nemotron-3.5-lightning-free',
  'opencode/hy3-free',
  'opencode/mimo-v2.5-free',
] as const

function testModel(): string {
  const explicit = process.env.PODIUM_OPENCODE_TEST_MODEL?.trim()
  if (explicit) return explicit
  const listed = execFileSync('opencode', ['models'], {
    encoding: 'utf8',
    timeout: OPENCODE_VERSION_PROBE_TIMEOUT_MS,
  })
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  const available = new Set(listed)
  const preferred = PREFERRED_FREE_MODELS.find((model) => available.has(model))
  // Any free model beats a dead preferred one. `-free` is the gateway's own
  // naming for the models it does not bill for.
  const fallback = listed.find((model) => model.endsWith('-free'))
  const model = preferred ?? fallback
  if (!model) {
    throw new Error(
      `the live opencode lane needs a free model on the gateway and this machine lists none — got: ${listed.join(', ') || '(nothing)'}`,
    )
  }
  return model
}

async function waitFor(
  pred: () => boolean | Promise<boolean>,
  timeoutMs = 30_000,
  what = 'condition',
): Promise<void> {
  const start = Date.now()
  while (!(await pred())) {
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor(${what}): timed out`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

describe.skipIf(!live)('e2e: an opencode session on the SERVER driver', () => {
  it('spawns, answers, renders, reports an idle interrupt and parks', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'podium-opencode-e2e-'))
    mkdirSync(join(tmp, 'hooks'), { recursive: true })
    // THE ISOLATED HOME CARRIES THE LOGIN (POD-2772). `discovery.homeDir` below
    // becomes the daemon's `ctx.homeDir`, which is both the home inventory reads
    // the login from and the `HOME` the `opencode serve` child is spawned with.
    // An empty one is honestly logged out, and a logged-out harness has no
    // headless path to admit — so without this the spawn is refused before any
    // server starts, which is the regression POD-2772 was filed for. The helper
    // carries the measurement, including the part of the report it disproved.
    seedOpencodeLogin(tmp)

    const srv = await startServer()
    await srv.registry.live.machines.changeAssignment(
      asMachineId(hostMachineId()),
      { server: true, agentExecution: true },
      'opencode-live-lane',
    )
    await srv.registry.sessionStore.machines.setMachineOwner(
      hostMachineId(),
      await firstAdminMemberId(srv.registry.sessionStore),
    )
    const daemon = await startDaemon({
      serverUrl: `ws://localhost:${srv.port}`,
      machineToken: srv.machineToken,
      machineId: hostMachineId(),
      identityDir: tmp,
      // NO `launch` OVERRIDE, and that is the point: a server-family session
      // never reaches the PTY launch path at all. If this driver were secretly
      // spawning a terminal, the absence of a fixture launcher here would show
      // it — the real harness binary would run instead.
      backend: 'none',
      discovery: { background: false, cachePath: join(tmp, 'discovery.db'), homeDir: tmp },
      metrics: { background: false },
      hooks: { port: 0, settingsDir: join(tmp, 'hooks') },
      agentRelay: { port: 0 },
    })

    const sessions = srv.registry.live.sessions
    // Delivery reports settle inbox rows outside the activity stream (POD-4796).
    const deliveries: DeliveryOutcomeEvent[] = []
    const applyDelivery = sessions.inbox.deliveryOutcome.bind(sessions.inbox)
    const deliveryObserver = vi
      .spyOn(sessions.inbox, 'deliveryOutcome')
      .mockImplementation(async (sessionId, event) => {
        await applyDelivery(sessionId, event)
        deliveries.push(event)
      })
    const interactions = srv.registry.services.interactions

    try {
      await waitFor(
        async () =>
          (await srv.registry.live.machines.listMachines())
            .find((m) => m.id === hostMachineId())
            ?.inventory?.agents.some((agent) => agent.kind === 'opencode' && agent.installed) ===
          true,
        30_000,
        'OpenCode inventory',
      )
      const { sessionId } = await sessions.createSession({
        agentKind: 'opencode',
        cwd: tmp,
        model: testModel(),
        requestedDriverId: 'opencode-server',
      })
      await waitFor(
        () => {
          const session = sessions.sessions.get(sessionId)
          if (session?.spawnFailure)
            throw new Error(`the daemon refused the spawn: ${session.spawnFailure}`)
          return session?.status === 'live' && session.hasBoundDriver === true
        },
        90_000,
        'bound server driver',
      )

      const rowId = 'mut_opencode_live_turn'
      expect(
        await sessions.queueText({
          writer: sessions.serverWriter,
          sessionId,
          text: 'Reply with exactly the word: pong',
          mutationId: asMutationId(rowId),
          delivery: 'when-ready',
        }),
      ).toMatchObject({ ok: true, queued: true })
      await waitFor(
        () => deliveries.some((event) => event.rowId === rowId && event.outcome === 'delivered'),
        60_000,
        'delivered provider turn',
      )
      expect(
        deliveries.find((event) => event.rowId === rowId && event.outcome === 'delivered'),
      ).toMatchObject({ transcriptItem: { id: expect.any(String) } })
      const phaseOf = () => sessions.sessions.get(sessionId)?.agentState?.phase
      await waitFor(() => phaseOf() === 'idle', 180_000, 'badge idle')
      await waitFor(
        () =>
          sessions
            .transcriptFor(sessionId)
            .some((item) => item.role === 'assistant' && /pong/i.test(item.text ?? '')),
        60_000,
        'assistant reply in the session transcript',
      )
      expect(sessions.transcriptFor(sessionId).some((item) => item.role === 'user')).toBe(true)

      // The completed turn is already over. The daemon, rather than a server
      // guess, reports that fact on the interrupt command.
      const stop = await createInterruptCommand(srv.registry.sessionStore, {
        sessionId,
        machineId: asMachineId(hostMachineId()),
      })
      await waitFor(
        async () =>
          (await getMachineCommand(srv.registry.sessionStore, stop.id))?.state === 'succeeded',
        40_000,
        'idle interrupt result',
      )
      expect((await getMachineCommand(srv.registry.sessionStore, stop.id))?.result).toMatchObject({
        ended: 'already',
      })

      for (const open of await interactions.listForSession(sessionId)) {
        expect(open.source).toBe('protocol')
        expect(open.answerable).toBe('structured')
        expect(['permission', 'question']).toContain(open.kind)
      }
      expect(await sessions.hibernateSession({ sessionId })).toMatchObject({ ok: true })
      await waitFor(
        async () =>
          (
            await srv.registry.sessionStore.machineCommands.newestOfKindInPartition(
              `session:${sessionId}`,
              'session.park',
            )
          )?.state === 'succeeded',
        40_000,
        'park command result',
      )
    } finally {
      deliveryObserver.mockRestore()
      await daemon.close({ reapSessions: true })
      await srv.close()
      rmSync(tmp, { recursive: true, force: true })
    }
  }, 600_000)
})

describe.skipIf(live)('e2e: opencode server driver — LIVE lane skipped', () => {
  it('says so rather than passing silently', () => {
    // A green line that reads "skipped" is a fact a reviewer can act on. What is
    // NOT skipped, and covers every layer below opencode's own inference: the
    // conformance corpus (26 properties against a real listener), the recorded
    // protocol fixtures, the version gate, and the daemon's own unit tests.
    expect(process.env.PODIUM_OPENCODE_LIVE).not.toBe('1')
  })
})
