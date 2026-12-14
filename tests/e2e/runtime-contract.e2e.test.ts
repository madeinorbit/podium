import { TRPC_REQUEST_HEADERS } from '@podium/protocol'
/**
 * THE FLAG-ON LANE for the Agent Runtime contract (POD-1761 W3; plan §6).
 *
 * ---------------------------------------------------------------------------
 * WHAT THIS PROVES THAT NOTHING ELSE DOES
 * ---------------------------------------------------------------------------
 *
 * The conformance corpus drives the driver DIRECTLY, in one process, with a
 * fixture world. That is the right shape for the contract's properties and the
 * wrong shape for the question this file answers: does a turn actually cross the
 * wire? Everything between `SessionRuntimeGateway.send()` and a byte arriving at
 * a PTY is untested by the corpus — the RPC correlator, the `runtimeSendRequest`
 * frame, its plane classification, the daemon's control-registry dispatch, the
 * flag being read at bootstrap, the driver being registered by the spawn path,
 * and the receipt finding its way back to the caller that is waiting on it.
 *
 * So this lane starts a REAL server and a REAL daemon, sets the flag, spawns a
 * session, and drives it through the gateway. The plan's acceptance names this
 * lane specifically, and its absence was a finding against the first landing.
 *
 * ---------------------------------------------------------------------------
 * WHAT IT DELIBERATELY DOES NOT PROVE
 * ---------------------------------------------------------------------------
 *
 * The agent is a fixture TUI, not Claude — the same choice every other e2e here
 * makes, because a real harness is not installable in CI and a test that skips
 * when it is missing proves nothing on the day it matters. The transcript
 * therefore comes from a Claude-shaped JSONL this file writes and a hook this
 * file posts, which is exactly how the daemon learns about a transcript in
 * production: `transcript_path` on a hook payload. That makes the ECHO path real
 * plumbing (tail → `transcriptDelta` → the driver's reset-aware count) and the
 * HOOK path real plumbing (hook ingest → the driver's waiter), while the thing
 * being echoed is ours.
 *
 * `state()`, `transcript.history()` and `snapshot()` are contract verbs with no
 * wire frame (see `packages/protocol/src/messages/runtime.ts`), so they cannot
 * be reached from here at all. The corpus covers them; this file says so rather
 * than implying coverage it does not have.
 */

import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { asMachineId, asSessionId, firstAdminMemberId } from '@podium/model'
import { readOrCreateLocalMachineId, stateDir } from '@podium/runtime/local-machine'
import { createTRPCClient, httpBatchLink } from '@trpc/client'
import { afterAll, describe, expect, it } from 'vitest'
import { type DaemonOptions, startDaemon } from '../../apps/daemon/src/daemon'
import { getMachineCommand } from '../../apps/server/src/modules/machine-commands'
import type { AppRouter } from '../../apps/server/src/router'
import { startServer } from '../../apps/server/src/test-support/enrolled-server'
import { cookieOf } from '../../apps/server/src/test-support/test-identity'
import { applyHarnessEnv, reapHarnessSessions } from './harness-env'

// Own isolated state dir / port (relay 9921, multi-machine 9922, split-local 9923).
const ISOLATION_PORT = 9924
reapHarnessSessions(ISOLATION_PORT)
applyHarnessEnv(ISOLATION_PORT)
afterAll(() => reapHarnessSessions(ISOLATION_PORT))

const FIXTURE = fileURLToPath(
  new URL('../../packages/pty/test/fixtures/fixture-tui.mjs', import.meta.url),
)
const fixtureLaunch: NonNullable<DaemonOptions['launch']> = () => ({
  cmd: process.execPath,
  args: [FIXTURE],
  cwd: '/tmp',
})

const hostMachineId = (): string => readOrCreateLocalMachineId()

/** The enrolled transport fixture registers the host as a server only, with no
 *  owner; agent sessions need it assigned to run them too (as
 *  resume-send-delivery does), and a person needs it owned, as setup enrollment
 *  leaves it, to start one on it through the API. */
async function startAgentServer() {
  const srv = await startServer()
  await srv.registry.live.machines.changeAssignment(
    asMachineId(hostMachineId()),
    { server: true, agentExecution: true },
    'runtime-contract-lane',
  )
  await srv.registry.sessionStore.machines.setMachineOwner(
    hostMachineId(),
    await firstAdminMemberId(srv.registry.sessionStore),
  )
  return srv
}

async function waitFor(
  pred: () => boolean | undefined | Promise<boolean | undefined>,
  timeoutMs = 15_000,
): Promise<void> {
  const start = Date.now()
  while (!(await pred())) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor: timed out')
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

/**
 * A `claude` on PATH that answers the version probe, so discovery reports Claude Code
 * installed: `createSession` refuses a harness the machine does not report, and the test hosts
 * have none. Nothing runs it beyond the probe; `fixtureLaunch` is what spawns. Returns the
 * restore.
 */
function stubClaude(tmp: string): () => void {
  const stubBin = join(tmp, 'bin')
  mkdirSync(stubBin, { recursive: true })
  writeFileSync(join(stubBin, 'claude'), '#!/bin/sh\necho "2.1.0 (Claude Code)"\n', {
    mode: 0o755,
  })
  const priorPath = process.env.PATH
  process.env.PATH = `${stubBin}:${priorPath ?? ''}`
  return () => {
    process.env.PATH = priorPath
  }
}

/** Online with Claude Code in its inventory: the inventory arrives after the connection, and
 *  a create before it races the installed check. */
async function waitClaudeReady(srv: Awaited<ReturnType<typeof startAgentServer>>): Promise<void> {
  await waitFor(async () => {
    const machine = (await srv.registry.live.machines.listMachines()).find(
      (m) => m.id === hostMachineId(),
    )
    return (
      machine?.online === true &&
      machine.inventory?.agents.some((a) => a.kind === 'claude-code' && a.installed) === true
    )
  })
}

/** Ended sessions leave the running-session map. Observe the stored lifecycle,
 *  and surface a failed launch instead of timing out waiting for it to be live. */
async function waitForSessionStatus(
  srv: Awaited<ReturnType<typeof startAgentServer>>,
  sessionId: string,
  status: 'live' | 'exited',
  timeoutMs = 15_000,
): Promise<void> {
  await waitFor(async () => {
    const session = await srv.registry.sessionStore.sessions.loadSession(asSessionId(sessionId))
    if (status === 'live' && session?.spawnFailure) {
      throw new Error(`session launch failed: ${session.spawnFailure}`)
    }
    return session?.status === status
  }, timeoutMs)
}

describe('e2e: a session driven through the Agent Runtime contract', () => {
  it('carries a turn from the server gateway to the PTY and a receipt back', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'podium-runtime-contract-'))
    const transcriptPath = join(tmp, 'session-transcript.jsonl')
    writeFileSync(transcriptPath, '')
    mkdirSync(join(tmp, 'hooks'), { recursive: true })

    // THE CONTRACT IS UNIVERSAL FOR AGENTS SINCE POD-4280. No flag is read:
    // admission always builds a driver handle for profile-bearing kinds, so
    // this lane spawns without any env setup and still drives through it.

    const restorePath = stubClaude(tmp)
    const srv = await startAgentServer()
    const daemon = await startDaemon({
      serverUrl: `ws://localhost:${srv.port}`,
      machineToken: srv.machineToken,
      machineId: hostMachineId(),
      identityDir: tmp,
      launch: fixtureLaunch,
      // A durable process is required for every spawn (POD-4617); `none` is refused.
      backend: 'host',
      discovery: { background: false, cachePath: join(tmp, 'discovery.db'), homeDir: tmp },
      metrics: { background: false },
      hooks: { port: 0, settingsDir: join(tmp, 'hooks') },
      agentRelay: { port: 0 },
    })

    const sessions = srv.registry.live.sessions
    const gateway = sessions.runtimeGateway
    const postHook = (sessionId: string, payload: Record<string, unknown>): Promise<Response> =>
      fetch(`http://127.0.0.1:${daemon.hookPort}/hooks/${sessionId}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })

    try {
      await waitClaudeReady(srv)

      // A HARNESS KIND, not a shell: the flag only reaches a kind whose manifest
      // declares a terminal runtime, and `terminalProfileFor` returns undefined
      // for a shell by design — there are no turns to be honest about.
      const { sessionId } = await sessions.createSession({ agentKind: 'claude-code', cwd: tmp })
      await waitForSessionStatus(srv, sessionId, 'live')

      // ---- 0. hibernate REFUSES before the harness has minted a resume ref -
      //
      // Asserted HERE, before any hook, because that ordering is the whole
      // point: the ref arrives on the harness's own `session_id`, and until it
      // does, parking the session would be data loss wearing a lifecycle verb's
      // name. The driver is the only party that knows which side of that line a
      // session is on, which is why the refusal is its answer and not the
      // server's guess.
      // The gateway has no lifecycle verb any more: the session's hibernate refuses it.
      expect(await sessions.hibernateSession({ sessionId })).toMatchObject({
        ok: false,
        reason: expect.stringContaining('no resume ref'),
      })

      // Bind the observer's transcript tail the way production does: a hook
      // payload carrying `transcript_path`. Without this the driver has no echo
      // channel at all, which is a real state (and the one the next assertion
      // exercises) but not the one this first send is about.
      await postHook(sessionId, {
        hook_event_name: 'SessionStart',
        session_id: 'native-runtime-contract',
        transcript_path: transcriptPath,
        cwd: tmp,
      })

      // ---- 1. a send crosses the wire and comes back as a receipt ----------
      //
      // NOT `not_running`, which is what a session that never reached a driver
      // answers — so this single assertion covers the flag, the spawn-path
      // registration, the frame, its routing and the correlator in one.
      const first = gateway.send({
        sessionId,
        text: 'first turn through the contract',
        origin: 'human',
        delivery: 'when-ready',
      })
      // The causal accept, posted while the send is still inside its window —
      // the same ordering production has, where the CLI fires the hook on submit.
      await new Promise((resolve) => setTimeout(resolve, 300))
      await postHook(sessionId, {
        hook_event_name: 'UserPromptSubmit',
        session_id: 'native-runtime-contract',
        transcript_path: transcriptPath,
        cwd: tmp,
        prompt: 'first turn through the contract',
      })
      // What proves it is the program's own history (POD-4819): Claude records
      // the prompt in its transcript. The hook above only lends its prompt id.
      appendFileSync(
        transcriptPath,
        `${JSON.stringify({
          type: 'user',
          uuid: 'u-first-turn',
          sessionId: 'native-runtime-contract',
          timestamp: new Date().toISOString(),
          message: { role: 'user', content: 'first turn through the contract' },
        })}\n`,
      )
      const accepted = await first
      expect(accepted.outcome).toBe('accepted')
      if (accepted.outcome !== 'accepted') return
      // Anchored to the transcript's record of it, not to the hook.
      expect(accepted.provenBy).toBe('transcript-echo')
      expect(accepted.deliveredAs).toBe('when-ready')

      // End that turn the way Claude does: its answer in the transcript, then
      // Stop. A when-ready send to a session still working is refused `busy`,
      // so step 2 starts from an idle session.
      appendFileSync(
        transcriptPath,
        `${JSON.stringify({
          type: 'assistant',
          uuid: 'a-first-turn',
          sessionId: 'native-runtime-contract',
          timestamp: new Date().toISOString(),
          message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        })}\n`,
      )
      await postHook(sessionId, {
        hook_event_name: 'Stop',
        session_id: 'native-runtime-contract',
        transcript_path: transcriptPath,
        cwd: tmp,
      })
      await waitFor(() => sessions.sessions.get(sessionId)?.agentState?.phase === 'idle')

      // ---- 2. no proof inside the window is `unverified`, not a guess -------
      const unverified = await gateway.send({
        sessionId,
        text: 'nothing will confirm this one',
        origin: 'steward',
        delivery: 'when-ready',
      })
      expect(unverified.outcome, JSON.stringify(unverified)).toBe('unverified')
      if (unverified.outcome !== 'unverified') return
      // The window the driver actually waited — the derived 4.8s ladder, not an
      // RPC timeout standing in for it.
      // Measured on the driver's clock since typing, so a timer's overshoot
      // shows; an RPC timeout would be seconds longer.
      expect(unverified.verificationWindowMs).toBeGreaterThanOrEqual(4800)
      expect(unverified.verificationWindowMs).toBeLessThan(6000)

      // ---- 3. `queue` completes on the server and never crosses the wire ----
      const queued = await gateway.send({
        writer: sessions.serverWriter,
        sessionId,
        text: 'later, durably',
        origin: 'mail',
        delivery: 'queue',
      })
      expect(queued.outcome).toBe('queued')
      if (queued.outcome !== 'queued') return
      expect(queued.position).toBeGreaterThan(0)
      // The durable FIFO is a server table, which is the whole reason this
      // delivery is answered here: the row survives a daemon restart, a machine
      // going offline and a parked session, none of which a machine-local queue
      // could promise.
      // Counted from the durable queue: the session holds no mirror of it
      // (POD-6155).
      expect(
        (await srv.registry.sessionStore.sync.queuedMessageCounts(sessionId)).get(sessionId) ?? 0,
      ).toBeGreaterThan(0)

      // ---- 4. interrupt is one machine command the daemon runs ------------
      //
      // The gateway creates the stop's `session.interrupt` command (POD-7675); this real daemon
      // runs it through the driver with its own agent state and reports one result on it.
      const stop = await gateway.interrupt(sessionId)
      expect(stop).toMatchObject({ ok: true, commandId: expect.any(String) })
      if (!('commandId' in stop) || stop.commandId === undefined) return
      const commandId = stop.commandId
      await expect
        .poll(async () => (await getMachineCommand(srv.registry.sessionStore, commandId))?.state, {
          timeout: 40_000,
        })
        .toMatch(/^(succeeded|failed)$/)
      const ended = await getMachineCommand(srv.registry.sessionStore, commandId)
      expect(['already', 'stopped', 'refused', 'deadline']).toContain(
        (ended?.result as { ended?: string } | undefined)?.ended,
      )

      // ---- 5. hibernate accepts once the harness HAS minted one -------------
      //
      // The ref reached the driver on the `session_id` the hooks above carried —
      // captured as early as the harness allows, which is what
      // `resumeRefTiming: 'first-turn'` declares — so the same verb that refused
      // at step 0 now parks the session.
      expect(await sessions.hibernateSession({ sessionId })).toMatchObject({ ok: true })

      // ---- 6. a parked session refuses, and says why ------------------------
      //
      // ASSERTED ON THE DRIVER, not on the session row. `hibernate` through the
      // contract is the MACHINE half of the survival table — drop the bridge,
      // reap the durable host — and the row's `status` is the server's own,
      // flipped by the server's hibernate command. W4 is what joins the two.
      // Waiting on the row here would be asserting somebody else's transition
      // and calling it this one's.
      const afterPark = await gateway.send({
        sessionId,
        text: 'anyone home?',
        origin: 'steward',
        delivery: 'when-ready',
      })
      expect(afterPark.outcome).toBe('refused')
      if (afterPark.outcome === 'refused') {
        expect(afterPark.refusal.reason).toBe('not_running')
      }
    } finally {
      await daemon.close({ reapSessions: true })
      await srv.close()
      restorePath()
      rmSync(tmp, { recursive: true, force: true })
    }
  }, 90_000)

  // RETIRED WITH THE FLAG (POD-4280). "Flag off = legacy" was the rollout's
  // zero-diff claim; the contract is now universal for agents, so an unflagged
  // agent session is still behind it and this lane's `not_running` expectation
  // no longer holds. Kept as a live assertion of the new truth: no flag is
  // set anywhere and the driver still answers.
  it('drives agent sessions through the contract with no flag set', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'podium-runtime-contract-off-'))
    mkdirSync(join(tmp, 'hooks'), { recursive: true })

    const restorePath = stubClaude(tmp)
    const srv = await startAgentServer()
    const daemon = await startDaemon({
      serverUrl: `ws://localhost:${srv.port}`,
      machineToken: srv.machineToken,
      machineId: hostMachineId(),
      identityDir: tmp,
      launch: fixtureLaunch,
      // A durable process is required for every spawn (POD-4617); `none` is refused.
      backend: 'host',
      discovery: { background: false, cachePath: join(tmp, 'discovery.db'), homeDir: tmp },
      metrics: { background: false },
      hooks: { port: 0, settingsDir: join(tmp, 'hooks') },
      agentRelay: { port: 0 },
    })
    const sessions = srv.registry.live.sessions

    try {
      await waitClaudeReady(srv)
      const { sessionId } = await sessions.createSession({ agentKind: 'claude-code', cwd: tmp })
      await waitForSessionStatus(srv, sessionId, 'live')

      // No flag anywhere, yet the session is behind the contract: the session
      // records the bind-reported handle fact (`hasBoundDriver`, renamed from
      // the deleted `runtimeContract` switch in POD-4440).
      await waitFor(() => sessions.sessions.get(sessionId)?.hasBoundDriver === true)
      expect(sessions.sessions.get(sessionId)?.status).toBe('live')
    } finally {
      await daemon.close({ reapSessions: true })
      await srv.close()
      restorePath()
      rmSync(tmp, { recursive: true, force: true })
    }
  }, 60_000)

  /**
   * THROUGH THE DOOR EXTERNAL CALLERS ACTUALLY USE (POD-2113).
   *
   * Every other lane in this file — and the opencode-server one next door —
   * spawns with `sessions.createSession(...)`, an in-process call on the service
   * object. That is a fine way to test the daemon and a useless way to test the
   * API, and the difference cost this epic its headline feature: `sessions.create`'s
   * zod input did not declare `runtimeContract`, so the field was stripped at the
   * boundary and the override worked for NOBODY outside the server process —
   * CLI, web, mobile and scripts alike — while every test above kept passing.
   *
   * So this lane goes over HTTP, through the real router, with a real tRPC
   * client. It asserts on a session that must NOT come up, because that is the
   * only shape of assertion the bug could not have satisfied: the whole failure
   * was a healthy session.
   */
  it('carries a per-spawn driver id across the tRPC boundary, and REFUSES a bogus one', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'podium-runtime-contract-trpc-'))
    mkdirSync(join(tmp, 'hooks'), { recursive: true })
    // NO FLAG. A driver id names the engine directly (POD-4280: the
    // machine-wide contract switch is gone), and this lane would quietly stop
    // testing the per-spawn field if it set one.

    // THE REFUSAL HALF NEEDS ONLY AN OPENCODE THE MACHINE REPORTS INSTALLED, and
    // the test hosts have none: a stub on PATH answers the version probe with
    // the verified release. Nothing runs it beyond that — `fixtureLaunch` is
    // what spawns. The live half below needs the real one, so it keeps the box.
    const live = process.env.PODIUM_OPENCODE_LIVE === '1'
    const priorPath = process.env.PATH
    // The API serves a configured server only; an unconfigured one answers
    // `setup_required` to every client call.
    const priorMode = process.env.PODIUM_MODE
    process.env.PODIUM_MODE = 'server'
    if (!live) {
      const stubBin = join(tmp, 'bin')
      mkdirSync(stubBin, { recursive: true })
      writeFileSync(join(stubBin, 'opencode'), '#!/bin/sh\necho 1.18.16\n', { mode: 0o755 })
      process.env.PATH = `${stubBin}:${priorPath ?? ''}`
    }

    const srv = await startAgentServer()
    const daemon = await startDaemon({
      serverUrl: `ws://localhost:${srv.port}`,
      machineToken: srv.machineToken,
      machineId: hostMachineId(),
      identityDir: tmp,
      launch: fixtureLaunch,
      // A durable process is required for every spawn (POD-4617); `none` is refused.
      backend: 'host',
      // A REPORTED OPENCODE, UNLIKE EVERY OTHER LANE HERE, because this one
      // spawns through the door that checks. `sessions.create` refuses a harness
      // the MACHINE does not report installed, and that inventory comes from
      // discovery. The lanes above call `createSession` on an already-warm
      // machine record and never meet the check. The stub above supplies it; the
      // live half reads the box's own home. Nothing is executed either way:
      // `fixtureLaunch` is still what runs.
      discovery: {
        background: false,
        cachePath: join(tmp, 'discovery.db'),
        homeDir: live ? homedir() : tmp,
      },
      metrics: { background: false },
      hooks: { port: 0, settingsDir: join(tmp, 'hooks') },
      agentRelay: { port: 0 },
    })
    // The API answers a signed-in person only: sign in as the instance's
    // first admin, as a browser would, and send that cookie.
    const admin = await srv.registry.sessionStore.users.get(
      await firstAdminMemberId(srv.registry.sessionStore),
    )
    if (!admin?.accountId) throw new Error('the first admin has no account')
    const cookie = cookieOf(
      await srv.identity.core.deviceSignIns.create(admin.accountId, { kind: 'browser' }, 'cookie', {
        scheme: 'http',
        sameMachine: true,
        clientAddress: '127.0.0.1',
      }),
    )
    const trpc = createTRPCClient<AppRouter>({
      links: [
        httpBatchLink({
          url: `http://127.0.0.1:${srv.port}/trpc`,
          headers: { ...TRPC_REQUEST_HEADERS, cookie },
        }),
      ],
    })

    try {
      // ONLINE IS NOT ENOUGH HERE. The spawn gate reads the machine's INVENTORY,
      // which discovery reports after the connection is up, so waiting only for
      // `online` races it — and loses as a "harness is not installed" error that
      // says nothing about the driver id this lane is actually about.
      await waitFor(async () => {
        const machine = (await srv.registry.live.machines.listMachines()).find(
          (m) => m.id === hostMachineId(),
        )
        return (
          machine?.online === true &&
          machine.inventory?.agents.some((a) => a.kind === 'opencode' && a.installed) === true
        )
      }, 60_000)

      // THE CONTROL EXPERIMENT FROM THE BUG REPORT, run as a test. A driver id
      // this build does not ship is refused BY NAME at the daemon's registry —
      // and it can only get there if the schema, the service, the spawn frame
      // and the daemon all carried the string intact. One assertion, the whole
      // chain, and it is unsatisfiable by a session that came up fine.
      const { sessionId } = await trpc.sessions.create.mutate({
        agentKind: 'opencode',
        cwd: tmp,
        requestedDriverId: 'not-a-real-driver',
      })
      // GENEROUS, BECAUSE THE SPAWN PATH PROBES BEFORE IT REFUSES. The daemon
      // asks `opencode --version` on the way to resolution, and POD-2056
      // measured that at 11–15s on the build host (budget 60s). A tighter
      // deadline here would fail on a loaded box and read as a broken refusal.
      await waitForSessionStatus(srv, sessionId, 'exited', 90_000)
      // Read back through the wire projection too, because that is where an
      // operator would look: a spawn refusal an operator cannot see is barely
      // better than the silent degrade it replaced.
      const meta = (await trpc.sessions.list.query()).find((s) => s.sessionId === sessionId)
      expect(meta?.status).toBe('exited')
      // THE ID, IN THE MESSAGE. `resolveRuntimeDriver` names what it refused so
      // an operator who typo'd `opencode-sever` sees their own string back;
      // asserting only that SOMETHING failed would pass for any spawn error.
      expect(meta?.spawnFailure).toContain('not-a-real-driver')
      // A SPAWN REFUSAL, NOT A DEATH. `-1` is the code `markSpawnError` stamps;
      // a session that came up on a PTY and then exited would carry the
      // harness's own code and no `spawnFailure` at all. The pair is what
      // separates "never started" from "started and lost", and the bug's whole
      // signature was a session that started.
      expect(meta?.exitCode).toBe(-1)

      // ---- THE POSITIVE HALF: A NAMED DRIVER ACTUALLY RUNS ---------------
      //
      // A refusal test alone can be satisfied by a build that refuses
      // EVERYTHING, so the override is only proven by also spawning one that
      // must succeed — through the same external door.
      //
      // GATED ON THE SAME `PODIUM_OPENCODE_LIVE` AS THE NEIGHBOURING LANE,
      // because this half starts a real opencode server and cannot be faked:
      // the fixture launcher above is a PTY, and a PTY is precisely the thing
      // this assertion has to rule out. The refusal half above needs no such
      // gate and always runs.
      if (live) {
        const liveSession = await trpc.sessions.create.mutate({
          agentKind: 'opencode',
          cwd: tmp,
          requestedDriverId: 'opencode-server',
        })
        await waitForSessionStatus(srv, liveSession.sessionId, 'live', 90_000)
        // THE JOURNAL IS THE FAMILY TEST, not `runtimeContract: true` — the
        // terminal driver sets that too, so a spawn that asked for
        // `opencode-server` and silently got a PTY passes the boolean and fails
        // four steps later as an `unverified` receipt. The journal file is
        // written by exactly one thing, this driver's own launch, so its
        // presence is the fact. (Learned by `daemon-restart-adoption.e2e.ts`,
        // which says it cost a run.)
        expect(
          existsSync(
            join(
              stateDir(),
              'opencode-servers',
              `${encodeURIComponent(liveSession.sessionId)}.json`,
            ),
          ),
          'the session is live but has no opencode binding journal, so the driver named through tRPC did NOT take',
        ).toBe(true)
      }
    } finally {
      await daemon.close({ reapSessions: true })
      await srv.close()
      process.env.PATH = priorPath
      if (priorMode === undefined) delete process.env.PODIUM_MODE
      else process.env.PODIUM_MODE = priorMode
      rmSync(tmp, { recursive: true, force: true })
    }
  }, 150_000)
})
