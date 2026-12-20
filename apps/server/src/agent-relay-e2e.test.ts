import { type IssueTrpc, makeRelayIssueClient } from '@podium/issue-client'
import { asSessionId } from '@podium/model'
import type { ControlMessage, DaemonMessage } from '@podium/protocol/daemon'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runIssueCli } from '../../cli/src/issue-cli'
import { createAgentRelayHub, startAgentRelayServer } from '../../daemon/src/agent-relay'
import { SessionRegistry } from './live/relay'
import { bindFixtureMemberships } from './test-support/fixture-memberships'
import { attachHostDaemon } from './test-support/host-daemon'

/**
 * End-to-end proof that an agent's `podium issue` call flows the WHOLE chain with every
 * real code path wired, deterministically (no PTY, no physical WS):
 *
 *   runIssueCli (apps/cli/src/issue-cli)
 *     → makeRelayIssueClient POST                       (issue-client)
 *       → startAgentRelayServer loopback HTTP           (daemon/agent-relay)
 *         → hub.relay → send(agentRelayRequest)         (daemon/agent-relay)
 *           → registry.onDaemonMessageFrom              (server WS dispatch, REAL)
 *             → registry.runAgentRelay                  (allowlist + capability mint + P1a gate)
 *               → makeIssueCaller → appRouter.createCaller (capability-scoped tRPC caller, REAL)
 *           ← toMachine(agentRelayResult)               (server → daemon channel, REAL)
 *         ← attachDaemon send → hub.onResult            (request/response correlation, REAL)
 *       ← HTTP 200 { ok, result?|error? }
 *     ← relay client returns result / throws error
 *
 * Everything is the real module except the physical network + PTY.
 */
describe('agent relay end-to-end (CLI → daemon relay → server capability gate → back)', () => {
  let machineId: string
  const repoPath = '/repo'
  let registry: SessionRegistry
  let relayServer: Awaited<ReturnType<typeof startAgentRelayServer>>
  let A: { id: string; title: string }
  let B: { id: string }
  let sA: string
  let client: IssueTrpc
  let overrideClient: IssueTrpc

  beforeAll(async () => {
    registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    bindFixtureMemberships(registry.sessionStore.users)
    machineId = registry.sessionStore.hostMachine!.id
    await attachHostDaemon(registry, () => {}, { repos: [repoPath] })

    // A is a subtree root with a worktree; a session running INSIDE it → a worker capability
    // rooted at A's subtree. B is unrelated (outside A's subtree). Mirrors the P1b-server tests.
    A = await registry.issues.crud.create(registry.issues.reports.store.serverWriter, {
      repoPath,
      title: 'epic root A',
      startNow: false,
    })
    await registry.issues.crud.update(registry.issues.reports.store.serverWriter, A.id, {
      worktreePath: '/wt/A',
    })
    const wtA = (await registry.issues.reports.get(A.id))?.worktreePath as string
    B = await registry.issues.crud.create(registry.issues.reports.store.serverWriter, {
      repoPath,
      title: 'unrelated B',
      startNow: false,
    })
    sA = (await registry.live.sessions.createSession({ cwd: wtA, agentKind: 'shell' })).sessionId

    // The capability-scoped command service is built into the registry (issue #13
    // Phase 2 step 4) — the P1a gate (checkIssueAccess) runs on every relayed op
    // with no extra wiring.

    // REAL daemon relay hub, its `send` feeding the server's REAL WS dispatch. This is the
    // daemon→server direction (the daemon initiates an agentRelayRequest on the agent's behalf).
    const hub = createAgentRelayHub((msg: DaemonMessage) =>
      registry.gateway.routeDaemonFrame(machineId, msg),
    )
    // REAL server→daemon channel: route the agentRelayResult the registry sends back into the hub
    // so it can resolve the correlated relay promise.
    registry.gateway.attachDaemon(machineId, (m: ControlMessage) => {
      if (m.type === 'agentRelayResult') hub.onResult(m)
    })
    // REAL loopback HTTP relay server the agent's CLI posts to.
    relayServer = await startAgentRelayServer({ port: 0, relay: (req) => hub.relay(req) })

    // The agent CLI clients: one in-scope, one that carries `--outside-scope` (overrideScope).
    // The session id is bound in the relay URL — there is deliberately no `--session` flag.
    client = makeRelayIssueClient(relayServer.endpointFor(asSessionId(sA)))
    overrideClient = makeRelayIssueClient(relayServer.endpointFor(asSessionId(sA)), {
      outsideScope: true,
    })
  })

  afterAll(async () => {
    await relayServer?.close()
    await registry?.dispose()
  })

  // 1. prime is bound to the session's subtree via its cwd (capabilityForSession → boundIssueId),
  //    so with NO --repoPath it still surfaces issue A's context.
  it('prime is bound to the session subtree (output contains issue A title)', async () => {
    const out = await runIssueCli(['prime'], client)
    expect(out).toContain(A.title)
  })

  // 2. ready is a read: resolves with no auth/relay error.
  it('ready resolves without an auth error', async () => {
    const out = await runIssueCli(['ready', '--repoPath', repoPath], client)
    expect(out).not.toMatch(/outside your subtree|is not permitted via relay|invalid args/)
  })

  // 3. create is an additive write (no existing issue) — a worker may create.
  it('create resolves (worker may create)', async () => {
    const out = await runIssueCli(
      ['create', '--title', 'Found bug', '--repoPath', repoPath],
      client,
    )
    expect(out).toMatch(/created (?:[A-Z]{2,5}-|#)\d+/)
  })

  // 4. update on B (outside sA's subtree) is a scope violation → rejected by the P1a gate.
  //    `update --priority 1` maps to issues.update({ id, patch: { priority: 1 } }).
  it('an out-of-scope update requires explicit confirmation and leaves the issue unchanged', async () => {
    const before = await registry.issues.reports.get(B.id)
    await expect(runIssueCli(['update', '--id', B.id, '--priority', '1'], client)).rejects.toThrow(
      /--outside-scope/,
    )
    expect(await registry.issues.reports.get(B.id)).toEqual(before)
  })

  // 5. the same update through the --outside-scope client (overrideScope) succeeds.
  it('update outside the subtree succeeds with --outside-scope', async () => {
    const out = await runIssueCli(['update', '--id', B.id, '--priority', '1'], overrideClient)
    expect(out).toMatch(/updated #\d+/)
  })
})
