/** A wake interrupted between holding its start and opening its terminal (POD-9436).
 * Use startDaemon's real boot order, command runner, held rows, driver and durable host. */
import { expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { shellCommand } from '@podium/harness'
import { asAgentIdentityId, asMachineId, asSessionId, asUserId } from '@podium/model'
import { hostHasSession, isHostAvailable, killHostSession } from '@podium/process/durable'
import { DAEMON_WIRE_VERSION, LIVE_WHERE_PATH, type PeerHelloReply } from '@podium/protocol'
import {
  CAP_MACHINE_COMMANDS_V1,
  CAP_MACHINE_REPORTS_V1,
  parseDaemonMessage,
  type SessionRunCommandBody,
} from '@podium/protocol/daemon'
import { BindingStore } from '../src/binding-store'
import { type DaemonHandle, startDaemon } from '../src/daemon'
import { openHeldSessionStore, openMachineCommandStore } from '../src/db'
import {
  answerMachineReports,
  fakeReportServerState,
  type ReportFrame,
} from '../src/fixtures/report-server'
import { closeTestReportStore, testReportStore } from '../src/fixtures/report-store'

it.skipIf(process.platform === 'win32' || !isHostAvailable())(
  'a restarted daemon finishes an interrupted wake exactly once',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'wake-'))
    const previous = { ...process.env }
    process.env.PODIUM_STATE_DIR = join(root, 'state')
    process.env.PODIUM_HOST_SOCKET_DIR = join(root, 's')
    process.env.PODIUM_NO_SCOPE = '1'
    const sessionId = asSessionId('wake')
    const durableLabel = `podium-${sessionId}`
    const machineId = asMachineId('machine')
    const userId = asUserId('person')
    const binding = {
      transitionId: 'wake:2',
      machineAccess: 'allowed',
      principal: { kind: 'user', userId },
      delegation: {
        actor: asAgentIdentityId(sessionId),
        onBehalfOf: userId,
        grantedScope: { kind: 'none' },
        parentBindingId: null,
        revision: 1,
      },
      relaunch: true,
    } as const
    const spawn = {
      sessionId,
      durableLabel,
      agentKind: 'codex',
      cwd: root,
      geometry: { cols: 80, rows: 24 },
      resume: { kind: 'codex-thread', value: 'thread-1' },
      binding,
    } as const
    const body: SessionRunCommandBody = {
      sessionId,
      wish: { origin: 'desired-state', revision: 2 },
      setup: { spawn, priorStatus: 'hibernated', credential: { credentialId: null } },
    }
    const settingsDir = join(root, 'runtime')
    const reports = fakeReportServerState()
    const results: ReportFrame[] = []
    const ends: ReportFrame[] = []
    const listener = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request, server) {
        const url = new URL(request.url)
        if (url.pathname === LIVE_WHERE_PATH)
          return Response.json({
            workspaceId: url.searchParams.get('workspace') ?? 'ws_fake',
            slot: 'local',
            base: url.origin,
            token: 'test',
            expiresInMs: 60_000,
          })
        return server.upgrade(request) ? undefined : new Response(null, { status: 404 })
      },
      websocket: {
        message(ws, raw) {
          if (JSON.parse(raw.toString()).type === 'peerHello') {
            const hello: PeerHelloReply = {
              type: 'peerHelloOk',
              v: DAEMON_WIRE_VERSION,
              name: 'test',
              caps: [CAP_MACHINE_COMMANDS_V1, CAP_MACHINE_REPORTS_V1],
              bindingConfirmations: {
                [sessionId]: {
                  machineId,
                  owner: userId,
                  closed: false,
                  delegation: binding.delegation,
                },
              },
            }
            ws.send(JSON.stringify(hello))
            return
          }
          const message = parseDaemonMessage(raw.toString())
          if (message.type === 'sessionStartMaterialRequest') {
            ws.send(
              JSON.stringify({
                type: 'sessionStartMaterial',
                requestId: message.requestId,
                ok: true,
              }),
            )
          }
          const saved = answerMachineReports(reports, message, (reply) =>
            ws.send(JSON.stringify(reply)),
          )
          for (const frame of saved ?? []) {
            if (frame.type === 'machineCommandResult') results.push(frame)
            if (frame.type === 'sessionEnded') ends.push(frame)
          }
        },
      },
    })
    let daemon: DaemonHandle | undefined
    try {
      const bindings = await BindingStore.open({ dir: join(settingsDir, 'session-bindings') })
      await bindings.transition({
        event: 'spawn',
        sessionId,
        agentKind: spawn.agentKind,
        claimantMachineId: machineId,
        attemptId: durableLabel,
        ...binding,
      })
      const pids = join(root, 'pids')
      for (const seq of [1, 2]) {
        // First boot: the old daemon recorded the binding and died before launch.
        // Second boot: it died after launch. The same terminal must be adopted.
        const store = testReportStore(settingsDir)
        try {
          const commands = openMachineCommandStore(store.db, store)
          if (seq === 1) commands.resume(1, 0)
          const id = `run-${seq}`
          commands.receive({
            seq,
            after: seq - 1,
            id,
            kind: 'session.run',
            partition: `session:${sessionId}`,
            body,
          })
          expect(commands.start(id)).toBe(true)
          const held = openHeldSessionStore(store.db, store)
          if (seq === 1) held.hold({ ...spawn, state: 'starting' })
          else held.setState(sessionId, 'starting')
          expect(held.read(sessionId)?.state).toBe('starting')
        } finally {
          closeTestReportStore(store)
        }
        daemon = await startDaemon({
          machineId,
          machineToken: 'test',
          serverUrl: `ws://127.0.0.1:${listener.port}`,
          hooks: { port: 0, settingsDir },
          agentRelay: { port: 0 },
          backend: 'host',
          discovery: { homeDir: root, background: false, cachePath: ':memory:' },
          metrics: { background: false },
          launch: () =>
            shellCommand({
              cmd: '/bin/sh',
              cwd: root,
              args: ['-c', 'echo $$ >> "$1"; exec /bin/sleep 120', 'agent', pids],
            }),
        })
        const deadline = Date.now() + 30_000
        while (results.length < seq && Date.now() < deadline) await Bun.sleep(20)
        expect(results).toHaveLength(seq)
        expect(results[seq - 1]).toMatchObject({
          state: 'succeeded',
          result: { cwd: root, ...(seq === 2 ? { already: true } : {}) },
        })
        expect(ends).toHaveLength(0)
        expect(await hostHasSession(durableLabel)).toBe(true)
        while (!existsSync(pids) && Date.now() < deadline) await Bun.sleep(20)
        expect(readFileSync(pids, 'utf8').trim().split('\n')).toHaveLength(1)
        await daemon.close()
        daemon = undefined
      }
    } finally {
      await daemon?.close()
      await killHostSession(durableLabel)
      await listener.stop(true)
      for (const key of ['PODIUM_STATE_DIR', 'PODIUM_HOST_SOCKET_DIR', 'PODIUM_NO_SCOPE']) {
        if (previous[key] === undefined) delete process.env[key]
        else process.env[key] = previous[key]
      }
      rmSync(root, { recursive: true, force: true })
    }
  },
  120_000,
)
