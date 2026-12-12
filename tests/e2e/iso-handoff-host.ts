/**
 * Isolated two-machine handoff E2E host (issue #498). Runs a REAL server +
 * local daemon from branch source on an isolated port/state dir, binds
 * 0.0.0.0 so a second machine's daemon (vmi) can join over the tailnet, and
 * exposes a tiny loopback control API so the scenario can be driven step by
 * step from the shell.
 *
 * Run from the worktree root:
 *   node --conditions=@podium/source --import tsx tests/e2e/iso-handoff-host.ts
 *
 * Control API (127.0.0.1:ISO_CONTROL_PORT, default 18790):
 *   GET  /state              → { machines, sessions }
 *   POST /spawn   {cwd,title?}          → createSession (claude-code, local)
 *   POST /send    {sessionId,text}      → sendText
 *   POST /handoff {sessionId,machineId} → a session.handoff record (awaited)
 *   POST /scan                          → RepoRegistry.scanReposAll()
 */

import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import {
  agentLaunchCommand,
  ConversationDiscoveryCache,
  type LaunchOptions,
  type LaunchSpec,
} from '@podium/harness'
import { type AgentKind, firstAdminMemberId, type MachineId, type SessionId } from '@podium/model'
import { readOrCreateLocalMachineId } from '@podium/runtime/local-machine'
import { startDaemon } from '../../apps/daemon/src/daemon'
import { runIndexRefreshJob, runMemoryBreakdownJob } from '../../apps/daemon/src/discovery-jobs'
import type { WorkerJob } from '../../apps/daemon/src/discovery-worker'
import { DiscoveryWorkerClient, type WorkerLike } from '../../apps/daemon/src/worker-client'
import { userCommandPrincipal } from '../../apps/server/src/command-principal'
import { sha256 } from '../../apps/server/src/modules/machines/service'
import { handoffThroughEffect } from '../../apps/server/src/modules/sessions/session-handoff-effect'
import { RepoRegistry } from '../../apps/server/src/repo-registry'
import type { SessionStore } from '../../apps/server/src/store'
import { startServer } from '../../apps/server/src/test-support/enrolled-server'
import { applyHarnessEnv, reapHarnessSessions } from './harness-env'
import { handoffControl } from './iso-handoff-control'

function inlineWorkerClient(): DiscoveryWorkerClient {
  return new DiscoveryWorkerClient({
    spawn: (): WorkerLike => {
      const handlers: Array<(m: unknown) => void> = []
      let cache: ConversationDiscoveryCache | undefined
      const indexCache = (cachePath?: string): ConversationDiscoveryCache => {
        if (!cache) cache = new ConversationDiscoveryCache(cachePath)
        return cache
      }
      return {
        postMessage(m: unknown) {
          const job = m as WorkerJob
          void (async () => {
            try {
              const value =
                job.kind === 'memoryBreakdown'
                  ? runMemoryBreakdownJob(job.input)
                  : await runIndexRefreshJob(job.input, indexCache(job.input.cachePath))
              for (const h of handlers) h({ id: job.id, ok: true, value })
            } catch (err) {
              const error = err instanceof Error ? err.message : String(err)
              for (const h of handlers) h({ id: job.id, ok: false, error })
            }
          })()
        },
        on(ev, cb) {
          if (ev === 'message') handlers.push(cb)
        },
        terminate() {
          cache = undefined
        },
      }
    },
  })
}

// Scrub the ambient agent-session env: this harness is typically launched from
// INSIDE a Claude Code session, and a spawned claude that inherits
// CLAUDE_CODE_SESSION_ID/CLAUDE_CODE_CHILD_SESSION runs as a CHILD session of
// that conversation — its transcript never lands in a normal project bucket,
// which breaks handoff export (and any transcript-based feature under test).
for (const key of Object.keys(process.env)) {
  if (
    key === 'CLAUDECODE' ||
    key.startsWith('CLAUDE_') ||
    key === 'PODIUM_AGENT_RELAY' ||
    key === 'PODIUM_SESSION_RELAY'
  )
    delete process.env[key]
}

const PORT = Number(process.env.ISO_PORT ?? 18788)
const CONTROL_PORT = Number(process.env.ISO_CONTROL_PORT ?? 18790)
const SOURCE_REPO = process.env.ISO_SOURCE_REPO ?? '/home/mgw/src/other/podium'
const VMI_ID = process.env.ISO_VMI_ID ?? 'vmi-e2e'
const VMI_REPO = process.env.ISO_VMI_REPO ?? '/home/till/src/podium'
const VMI_TOKEN = process.env.ISO_VMI_TOKEN ?? 'iso-handoff-498-vmi-token'

reapHarnessSessions(PORT)
const { stateDir } = applyHarnessEnv(PORT)
process.env.PODIUM_HOST = '0.0.0.0'
process.env.PODIUM_NO_SCOPE = '1'

writeFileSync(join(stateDir, 'repos.json'), JSON.stringify([SOURCE_REPO]))
writeFileSync(join(stateDir, 'config.json'), JSON.stringify({ mode: 'all-in-one' }))

const launch = (kind: AgentKind, opts: LaunchOptions): LaunchSpec => agentLaunchCommand(kind, opts)

const server = await startServer({ port: PORT })
const store = (server.registry as unknown as { store: SessionStore }).store
store.machines.upsertMachine({
  id: VMI_ID,
  name: 'vmi-iso',
  hostname: 'vmi3407763',
  tokenHash: sha256(VMI_TOKEN),
})
store.repos.addRepo(VMI_REPO, VMI_ID)
const repoRegistry = new RepoRegistry(server.registry, store)

const daemon = await startDaemon({
  serverUrl: `ws://127.0.0.1:${server.port}`,
  machineToken: server.machineToken,
  machineId: readOrCreateLocalMachineId(),
  launch,
  hooks: { port: 0 },
  agentRelay: { port: 0 },
  workerClient: inlineWorkerClient(),
})

const mods = server.registry.live

const control = createServer(
  handoffControl({
    listMachines: () => mods.machines.listMachines(),
    listSessions: () => mods.sessions.listSessions(),
    listRepos: () => store.repos.listRepos(),
    createSession: (body) =>
      mods.sessions.createSession({
        agentKind: 'claude-code',
        machineId: readOrCreateLocalMachineId(),
        ...(body as { cwd: string; title?: string }),
      }),
    sendText: (body) => mods.sessions.sendText(body as { sessionId: string; text: string }),
    // The tRPC route's path: a session.handoff record whose run opens the move (POD-8072).
    handoffSession: (body) =>
      handoffThroughEffect(
        mods,
        userCommandPrincipal(store.workspaceId, firstAdminMemberId(), 'admin'),
        body as { sessionId: SessionId; machineId: MachineId },
      ),
    scanRepos: () => repoRegistry.scanReposAll(),
  }),
)
control.listen(CONTROL_PORT, '127.0.0.1')

console.log(
  `[iso-host] server ws://0.0.0.0:${server.port} control http://127.0.0.1:${CONTROL_PORT} state=${stateDir}`,
)
console.log(`[iso-host] vmi joins with: machineId=${VMI_ID} token=${VMI_TOKEN}`)

const shutdown = async (): Promise<void> => {
  await daemon.close({ reapSessions: true })
  await server.close()
  control.close()
}
process.on('SIGINT', () => void shutdown().then(() => process.exit(0)))
process.on('SIGTERM', () => void shutdown().then(() => process.exit(0)))
await new Promise(() => {})
