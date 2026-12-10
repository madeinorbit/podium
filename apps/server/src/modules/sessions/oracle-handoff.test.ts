import {
  asSessionId,
  firstAdminMemberId,
  type Inventory,
  type RepoId,
  type SessionId,
} from '@podium/model'
/**
 * ORACLE — session handoff across two machines (POD-379 for POD-642).
 *
 * Handoff is the one session write that moves a session between machines, and
 * the one whose failure modes are expensive: a half-transferred session is a
 * lost conversation. What is pinned here is the ORDER of the irreversible steps
 * (nothing is stopped until every pre-flight passed), the rollback contract on
 * a mid-transfer failure, the worktree-reuse guard, and the bundle-base refusal
 * that the d73e9121 bug class produced.
 *
 * TOPOLOGY NOTE. The issue brief asks for the POD-498 isolated harness
 * (tests/e2e/iso-handoff-host.ts + iso-handoff-daemon.ts). That harness needs a
 * SECOND REAL MACHINE reachable over the tailnet and is a hand-driven script,
 * not a lane — it cannot run in the hermetic unit lane and there is no human in
 * this run to drive it. These tests instead run two paired machines with
 * SCRIPTED daemons against the real SessionLifecycle, which is where the
 * orchestration being characterized actually lives (the daemons only answer
 * export/import RPCs and git queries). The real-hardware transfer path — bundle apply,
 * git worktree add, credential install — stays the iso harness's job.
 */

import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asAgentIdentityId, asMachineId, asUserId, type MachineId } from '@podium/model'
import { CAP_MACHINE_QUERIES_V1, MACHINE_QUERY_KINDS, type UserId } from '@podium/protocol'
import { CAP_MACHINE_COMMANDS_V1, type ControlMessage } from '@podium/protocol/daemon'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { userCommandPrincipal } from '../../command-principal'
import { SessionRegistry } from '../../relay'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import type { SessionStore } from '../../store'
import { seedAgentSessions } from '../../test-support/agent-session-rows'
import { OPERATOR } from '../../test-support/capabilities'
import { reportInventoryToServer } from '../../test-support/daemon-inventory'
import { TEST_DAEMON_DATABASE_ID } from '../../test-support/machine-reports'
import { openTestStore } from '../../test-support/open-test-store'
import { runEnded, runningSessionRuns, runStarted, started } from '../../test-support/session-run'
import { machineUseGateFor } from './handoff/access'
import { MUST_NOT_CHANGE, messageOf, waitFor, willChange } from './oracle-support'

const TEST_PRINCIPAL = userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, firstAdminMemberId(), 'admin')
const TEST_CAPABILITY = TEST_PRINCIPAL.capability
const TEST_CALLER = { capability: TEST_CAPABILITY, principal: TEST_PRINCIPAL }
const WORKER_PRINCIPAL = userCommandPrincipal(
  SELF_HOSTED_WORKSPACE_ID,
  firstAdminMemberId(),
  'member',
)
const WORKER_CALLER = { capability: WORKER_PRINCIPAL.capability, principal: WORKER_PRINCIPAL }
const CAROL_PRINCIPAL = userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, asUserId('carol'), 'admin')
const CAROL_CALLER = { capability: CAROL_PRINCIPAL.capability, principal: CAROL_PRINCIPAL }

const SHA = 'a'.repeat(40)

type FixtureMachine = 'm1' | 'm2' | 'm3'

interface TimelineEvent {
  machine: FixtureMachine
  type: ControlMessage['type']
  msg: ControlMessage
}

interface HandoffFixture {
  reg: SessionRegistry
  store: SessionStore
  source: ControlMessage[]
  target: ControlMessage[]
  /** ONE ordered stream across BOTH machines — cross-machine ordering claims
   *  (nothing is stopped before the target verified a base) are only assertable
   *  against a shared timeline, never against two per-machine arrays. */
  timeline: TimelineEvent[]
  /**
   * WHAT THE SOURCE ACTUALLY DID WITH THE KILL, as the source saw it (POD-1409).
   *
   * The other observables here are the SERVER's view — which frames it sent, in
   * what order. That is enough for every ordering claim in this file and it is
   * exactly what was NOT enough for the source release: `sleep(SOURCE_RELEASE_MS)`
   * could be deleted outright and every ordering relation still held, because the
   * order is enforced by the sequential awaits and not by the delay. Reading the
   * coordinator's own timeline can only ever prove the coordinator agrees with
   * itself.
   *
   * So this is recorded by the SOURCE daemon instead: it models a release that
   * takes real time (as a real one does — the PTY has to be torn down before the
   * worktree can be read cleanly), and records whether that release had finished
   * at the moment the export request arrived.
   */
  release: {
    /** Set when m1 receives `kill`. */
    killedAt?: number
    /** Set when the modelled release finishes, some time after the kill. */
    releasedAt?: number
    /** Snapshot of `releasedAt` taken WHEN THE EXPORT ARRIVED — undefined means
     *  the export reached a source that was still releasing. This is the whole
     *  assertion, and it is a boolean fact rather than a clock comparison, so a
     *  loaded box cannot flip it. */
    releasedBeforeExport?: number
    /** Measured ms from kill to export, for the failure message. */
    killToExportMs?: number
  }
  /** Position of the first `machine:type` event, or -1. */
  at(machine: FixtureMachine, type: ControlMessage['type']): number
  /** How many `machine:type` events happened. */
  count(machine: FixtureMachine, type: ControlMessage['type']): number
  sessionId: SessionId
}

const built: SessionRegistry[] = []
let priorStateDir: string | undefined
let testStateDir: string

beforeEach(() => {
  priorStateDir = process.env.PODIUM_STATE_DIR
  testStateDir = mkdtempSync(join(tmpdir(), 'podium-oracle-handoff-'))
  process.env.PODIUM_STATE_DIR = testStateDir
})

afterEach(async () => {
  try {
    for (const reg of built.splice(0)) await reg.dispose()
  } finally {
    if (priorStateDir === undefined) delete process.env.PODIUM_STATE_DIR
    else process.env.PODIUM_STATE_DIR = priorStateDir
    rmSync(testStateDir, { recursive: true, force: true })
  }
})

/**
 * Two paired machines (m1 source, m2 target) with scripted daemons, and one
 * resumable claude-code session living in a worktree on m1.
 */
async function handoffFixture(
  opts: {
    failExport?: boolean
    failSourceFinalize?: boolean
    targetHasBase?: boolean
    /** Fires when the SOURCE receives the export request — i.e. after the kill and
     *  before the import leg. The window a mid-transfer revocation lands in. */
    onExport?: () => void
    /** Fires after target import has claimed ownership but before the server's
     * post-crash winner authorization checkpoint. */
    onImport?: () => void
    /** Fires when the TARGET is asked to prove a bundle base — i.e. after the
     *  dispatch-time checks passed and BEFORE anything irreversible. A hook rather
     *  than a re-attached daemon on purpose: a hand-written stand-in that answers
     *  only the probe leaves the later legs unanswered, so a mutant that removes
     *  the pre-kill re-check HANGS to a test timeout instead of failing on its
     *  assertion — the POD-379 round-4 failure mode, in a file that has to stay
     *  sharp because two of its tests exist to catch exactly that mutant. */
    onTargetProbe?: () => void
    /**
     * Model a source release that takes this many ms (POD-1409). Off by default so
     * the rest of the file stays fast; the release test turns it on.
     *
     * It must be WELL under `SOURCE_RELEASE_MS` (500) — the margin is what keeps
     * the assertion a fact about the code rather than about this box's timers.
     */
    modelSourceReleaseMs?: number
  } = {},
): Promise<HandoffFixture> {
  const store = await openTestStore(':memory:')
  await store.machines.upsertMachine({
    id: 'm1',
    name: 'source',
    hostname: 'source',
    tokenHash: 'x',
    assignment: { server: false, agentExecution: true },
    ownerUserId: firstAdminMemberId(),
  })
  await store.machines.upsertMachine({
    id: 'm2',
    name: 'target',
    hostname: 'target',
    tokenHash: 'y',
    assignment: { server: false, agentExecution: true },
    ownerUserId: firstAdminMemberId(),
  })
  const inventory: Inventory = {
    os: 'linux',
    arch: 'x64',
    agents: [{ kind: 'claude-code', installed: true, login: { state: 'in' } }],
    tools: [],
  }
  await store.machines.setMachineInventory('m1', JSON.stringify(inventory))
  await store.machines.setMachineInventory('m2', JSON.stringify(inventory))
  await store.repos.addRepo('/source/repo', asMachineId('m1'), 'git@github.com:example/repo.git')
  await store.repos.addRepo('/target/repo', asMachineId('m2'), 'git@github.com:example/repo.git')
  const sourceRepoId = (await store.repos.listRepos(asMachineId('m1')))[0]?.repoId as RepoId
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  built.push(reg)

  const source: ControlMessage[] = []
  const target: ControlMessage[] = []
  const timeline: TimelineEvent[] = []
  const release: HandoffFixture['release'] = {}
  await reg.gateway.attachDaemon(
    'm1',
    runningSessionRuns(reg, 'm1', (msg) => {
      source.push(msg)
      timeline.push({ machine: 'm1', type: msg.type, msg })
      // POD-1409: the source models a release that takes real time, and records
      // whether it had finished when the export arrived. A real daemon must tear
      // down the PTY before the worktree can be exported cleanly; that gap is what
      // SOURCE_RELEASE_MS budgets for, and nothing else in this file can see it.
      if (msg.type === 'runtimeLifecycleRequest') {
        release.killedAt = Date.now()
        setTimeout(() => {
          release.releasedAt = Date.now()
          void reg.gateway.routeDaemonFrame('m1', {
            type: 'runtimeLifecycleResult',
            requestId: msg.requestId,
            sessionId: msg.sessionId,
            result: { ok: true, retirement: 'confirmed' },
          })
        }, opts.modelSourceReleaseMs ?? 0)
      }
      if (msg.type === 'handoffExportRequest' && release.killedAt !== undefined) {
        release.releasedBeforeExport = release.releasedAt
        release.killToExportMs = Date.now() - release.killedAt
      }
      if (msg.type === 'machineQuery' && msg.kind === MACHINE_QUERY_KINDS.gitRead.kind) {
        const request = MACHINE_QUERY_KINDS.gitRead.request.parse(msg.request)
        const ok = request.args?.ref === 'main'
        reg.gateway.routeDaemonFrame('m1', {
          type: 'machineQueryAnswer',
          id: msg.id,
          ok: true,
          answer: { ok, output: ok ? SHA : 'missing' },
        })
      }
      if (msg.type === 'machineQuery' && msg.kind === MACHINE_QUERY_KINDS.machineRefresh.kind)
        reg.gateway.routeDaemonFrame('m1', {
          type: 'machineQueryAnswer',
          id: msg.id,
          ok: true,
          answer: { changed: false },
        })
      if (msg.type === 'handoffExportRequest') {
        opts.onExport?.()
        reg.gateway.routeDaemonFrame(
          'm1',
          opts.failExport
            ? {
                type: 'handoffExportResult',
                requestId: msg.requestId,
                ok: false,
                error: 'source exploded mid-export',
              }
            : {
                type: 'handoffExportResult',
                requestId: msg.requestId,
                ok: true,
                stagePath: '/source/.podium/handoff/package.tgz',
                sizeBytes: 3,
                manifest: {
                  format: 2,
                  sessionId: msg.sessionId,
                  agentKind: 'claude-code',
                  resume: { kind: 'claude-session', value: 'native-id' },
                  transcriptFilename: 'native-id.jsonl',
                  repoId: sourceRepoId,
                  branch: 'x',
                  headSha: SHA,
                  snapshotSha: null,
                  snapshotFlattened: true,
                  worktreeName: 'x',
                  worktreeRelativePath: '.worktrees/x',
                  bundleBase: [SHA],
                  sourceMachineId: asMachineId('m1'),
                  exported: {
                    at: new Date().toISOString(),
                    // Payload identity is deliberately forged. The binding capsule
                    // and durable attribution must continue to come from transport.
                    by: {
                      actor: { kind: 'user', id: asUserId('mallory') },
                      onBehalfOf: asUserId('mallory'),
                    },
                  },
                  owner: asUserId('mallory'),
                  visibility: 'personal',
                },
                binding: {
                  transferId: msg.binding?.transferId ?? 'missing-transfer',
                  sessionId: msg.sessionId,
                  agentKind: 'claude-code',
                  fromMachineId: asMachineId('m1'),
                  toMachineId: asMachineId('m2'),
                  observationGeneration: 2,
                  delegation: {
                    actor: asAgentIdentityId(msg.sessionId),
                    onBehalfOf: asUserId('source-stale-member'),
                    grantedScope: { kind: 'all' },
                    parentBindingId: null,
                  },
                },
              },
        )
      }
      if (msg.type === 'handoffChunkReadRequest')
        reg.gateway.routeDaemonFrame('m1', {
          type: 'handoffChunkReadResult',
          requestId: msg.requestId,
          ok: true,
          data: Buffer.from('pkg').toString('base64'),
          sizeBytes: 3,
          eof: true,
        })
      if (msg.type === 'handoffBindingFinalizeRequest')
        reg.gateway.routeDaemonFrame('m1', {
          type: 'handoffBindingFinalizeResult',
          requestId: msg.requestId,
          ok: !(opts.failSourceFinalize && msg.phase === 'commit'),
          observationGeneration: 2,
          ...(opts.failSourceFinalize && msg.phase === 'commit'
            ? { error: 'source binding finalize crashed' }
            : {}),
        })
    }),
    [CAP_MACHINE_COMMANDS_V1, CAP_MACHINE_QUERIES_V1],
  )
  await reg.gateway.routeDaemonFrame('m1', {
    type: 'machineCommandsReceived',
    databaseId: TEST_DAEMON_DATABASE_ID,
    epoch: 0,
    mark: 0,
  })
  // The machine's inventory report (POD-8005), saved before the handoff reads it.
  await reportInventoryToServer(reg, 'm1', inventory)
  await reg.gateway.attachDaemon(
    'm2',
    runningSessionRuns(reg, 'm2', (msg) => {
      target.push(msg)
      timeline.push({ machine: 'm2', type: msg.type, msg })
      if (msg.type === 'machineQuery' && msg.kind === MACHINE_QUERY_KINDS.gitRead.kind) {
        // The bundle-base handshake: the target proves which of the source's SHAs
        // it already has. `targetHasBase: false` is the d73e9121 shape — a target
        // that shares no verified commit with the source.
        opts.onTargetProbe?.()
        const request = MACHINE_QUERY_KINDS.gitRead.request.parse(msg.request)
        const ok = opts.targetHasBase === false ? false : request.args?.ref === SHA
        reg.gateway.routeDaemonFrame('m2', {
          type: 'machineQueryAnswer',
          id: msg.id,
          ok: true,
          answer: { ok, output: ok ? SHA : 'missing' },
        })
      }
      if (msg.type === 'machineQuery' && msg.kind === MACHINE_QUERY_KINDS.machineRefresh.kind)
        reg.gateway.routeDaemonFrame('m2', {
          type: 'machineQueryAnswer',
          id: msg.id,
          ok: true,
          answer: { changed: false },
        })
      if (msg.type === 'handoffImportChunk')
        reg.gateway.routeDaemonFrame('m2', {
          type: 'handoffImportChunkResult',
          requestId: msg.requestId,
          ok: true,
          sizeBytes: msg.offset + Buffer.from(msg.data, 'base64').length,
        })
      if (msg.type === 'handoffImportRequest') {
        opts.onImport?.()
        reg.gateway.routeDaemonFrame('m2', {
          type: 'handoffImportResult',
          requestId: msg.requestId,
          ok: true,
          newCwd: '/target/repo/.worktrees/x',
          worktreeRoot: '/target/repo/.worktrees/x',
          observationGeneration: 2,
        })
      }
      if (msg.type === 'handoffBindingFinalizeRequest')
        reg.gateway.routeDaemonFrame('m2', {
          type: 'handoffBindingFinalizeResult',
          requestId: msg.requestId,
          ok: true,
          observationGeneration: 2,
        })
    }),
    [CAP_MACHINE_COMMANDS_V1, CAP_MACHINE_QUERIES_V1],
  )
  await reg.gateway.routeDaemonFrame('m2', {
    type: 'machineCommandsReceived',
    databaseId: TEST_DAEMON_DATABASE_ID,
    epoch: 0,
    mark: 0,
  })
  await reportInventoryToServer(reg, 'm2', inventory)

  const { sessionId } = await reg.modules.issueSessionLifecycle.resumeSession({
    agentKind: 'claude-code',
    cwd: '/source/repo/.worktrees/x',
    resume: { kind: 'claude-session', value: 'native-id' },
    conversationId: 'native-id',
    machineId: asMachineId('m1'),
  })
  await runStarted(reg, sessionId)
  // The session runs on m1 (POD-7758: its first start is a run command, which ends once bound).
  await reg.gateway.routeDaemonFrame('m1', {
    type: 'bind',
    sessionId,
    cmd: 'claude',
    cwd: '/source/repo/.worktrees/x',
    agentKind: 'claude-code',
    geometry: { cols: 80, rows: 24 },
  })
  await runEnded(reg, sessionId)
  timeline.length = 0
  source.length = 0
  target.length = 0
  return {
    reg,
    store,
    source,
    target,
    timeline,
    release,
    at: (machine, type) => timeline.findIndex((e) => e.machine === machine && e.type === type),
    count: (machine, type) =>
      timeline.filter((e) => e.machine === machine && e.type === type).length,
    sessionId,
  }
}

const meta = async (f: HandoffFixture) =>
  (await f.reg.modules.sessions.listSessions(undefined, 'rpc')).find(
    (s) => s.sessionId === f.sessionId,
  )

/**
 * An ownership index that answers for a two-person fleet — POD-381's
 * `MachineOwnershipIndex`, hand-built rather than derived from the machines table,
 * because today's table resolves EVERY row to the one instance account and a
 * second human is therefore not expressible through it yet. This is the only way
 * to test the scoping rather than merely ship it; POD-1079 replaces the source of
 * these rows, not the rules that read them.
 */
const twoPersonFleet = (m2Grants: { subject: string; verb: 'see' | 'use' | 'manage' }[]) => ({
  rowFor: (machineId: string) =>
    machineId === 'm1'
      ? {
          machine: 'm1' as MachineId,
          daemonAssigned: true,
          daemonAvailable: true,
          owner: 'alice' as UserId,
          grants: [
            { subject: 'alice' as UserId, verb: 'use' as const },
            { subject: 'alice' as UserId, verb: 'manage' as const, custody: true },
          ],
          name: 'source',
        }
      : machineId === 'm2'
        ? {
            machine: 'm2' as MachineId,
            daemonAssigned: true,
            daemonAvailable: true,
            owner: 'bob' as UserId,
            grants: [
              { subject: 'bob' as UserId, verb: 'use' as const },
              { subject: 'bob' as UserId, verb: 'manage' as const, custody: true },
              ...m2Grants.map((grant) => ({
                subject: grant.subject as UserId,
                verb: grant.verb,
              })),
            ],
            name: 'target',
          }
        : undefined,
})

/**
 * The same fleet, but with m2's grants read LIVE from a mutable holder — so a test
 * can revoke a grant part-way through a transfer. This is the honest shape of a
 * revocation: the ROW changes, and `checkMachineUse` is consulted again. Flipping
 * a capability's role instead (which an earlier draft of these tests did) does not
 * model anything real — a role floor is a different gate, and POD-381's resolver
 * correctly ignores it when deciding machine `use`.
 */
const revocableFleet = (state: { m2: ('see' | 'use' | 'manage')[] }) => ({
  rowFor: (machineId: string) =>
    machineId === 'm1'
      ? {
          machine: 'm1' as MachineId,
          daemonAssigned: true,
          daemonAvailable: true,
          owner: 'alice' as UserId,
          grants: [
            { subject: 'alice' as UserId, verb: 'use' as const },
            { subject: 'alice' as UserId, verb: 'manage' as const, custody: true },
          ],
          name: 'source',
        }
      : machineId === 'm2'
        ? {
            machine: 'm2' as MachineId,
            daemonAssigned: true,
            daemonAvailable: true,
            owner: 'bob' as UserId,
            grants: [
              { subject: 'bob' as UserId, verb: 'use' as const },
              { subject: 'bob' as UserId, verb: 'manage' as const, custody: true },
              ...state.m2.map((verb) => ({ subject: 'alice' as UserId, verb })),
            ],
            name: 'target',
          }
        : undefined,
})

const gateForPrincipal = (user: string, ownership: ReturnType<typeof revocableFleet>) =>
  machineUseGateFor({
    principal: {
      kind: 'user',
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      user: user as UserId,
      capability: { ...TEST_CAPABILITY, role: 'worker' },
    },
    ownership,
  })

/** The gate a real transport would build, for a principal that is `alice`. */
const aliceGate = (m2Grants: { subject: string; verb: 'see' | 'use' | 'manage' }[]) =>
  machineUseGateFor({
    principal: {
      kind: 'user',
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      user: 'alice' as UserId,
      capability: { ...TEST_CAPABILITY, role: 'worker' },
    },
    ownership: twoPersonFleet(m2Grants),
  })

/** The PERSISTED row, as the store holds it — the widest view of "what moved". */
const rowOf = async (f: HandoffFixture): Promise<Record<string, unknown>> => {
  const row = (await f.store.sessions.loadSessions()).find((r) => r.id === f.sessionId)
  if (!row) throw new Error('session row vanished')
  return row as unknown as Record<string, unknown>
}

/** Every durable handoff record, projected to the attribution pair + the move. */
const handoffRecords = async (f: HandoffFixture): Promise<unknown[]> =>
  (await f.store.events.listEventsSince(0, { kinds: ['session.handoff'] }))
    .map((event) => event.payload as Record<string, unknown>)
    .map(({ actor, actorKind, onBehalfOf, fromMachineId, toMachineId }) => ({
      actor,
      actorKind,
      onBehalfOf,
      fromMachineId,
      toMachineId,
    }))

describe('oracle: handoff success across two machines', () => {
  it('places on the saved inventory of a reconnected target, asking the machine nothing (POD-8005)', async () => {
    const f = await handoffFixture()

    await expect(
      f.reg.modules.issueSessionLifecycle.handoffSession(
        { sessionId: f.sessionId, machineId: asMachineId('m2') },
        TEST_CALLER,
      ),
    ).resolves.toEqual({ ok: true, newCwd: '/target/repo/.worktrees/x' })
  })

  it(`${MUST_NOT_CHANGE}: the row is re-homed onto the target and resumed there, and the source is told to kill`, async () => {
    const f = await handoffFixture()

    const result = await f.reg.modules.issueSessionLifecycle.handoffSession(
      {
        sessionId: f.sessionId,
        machineId: asMachineId('m2'),
      },
      TEST_CALLER,
    )

    expect(result).toEqual({ ok: true, newCwd: '/target/repo/.worktrees/x' })
    await runStarted(f.reg, f.sessionId)
    expect(await meta(f)).toMatchObject({
      machineId: 'm2',
      cwd: '/target/repo/.worktrees/x',
      status: 'starting',
    })
    expect(f.source).toContainEqual(
      expect.objectContaining({ type: 'runtimeLifecycleRequest', sessionId: f.sessionId }),
    )
    // The handoff retires no binding: no `session.remove` reaches the source (POD-8066).
    expect(
      f.source.some(
        (message) =>
          message.type === 'machineCommand' &&
          message.kind === 'session.remove' &&
          (message.body as { sessionId?: string }).sessionId === f.sessionId,
      ),
    ).toBe(false)
    expect(f.target).toContainEqual(
      expect.objectContaining({
        type: 'spawn',
        sessionId: f.sessionId,
        cwd: '/target/repo/.worktrees/x',
      }),
    )
    // The overlay every client renders the move with is cleared on arrival.
    expect((await meta(f))?.handoffTargetMachineId).toBeUndefined()
  })

  it(`${MUST_NOT_CHANGE}: the whole two-machine step sequence, in order — nothing irreversible happens before the TARGET verified a common base`, async () => {
    const f = await handoffFixture()

    await f.reg.modules.issueSessionLifecycle.handoffSession(
      { sessionId: f.sessionId, machineId: asMachineId('m2') },
      TEST_CALLER,
    )
    await runStarted(f.reg, f.sessionId)

    // ONE stream across both machines. Exact equality, so a reordering, an extra
    // round-trip or a dropped step all fail — including the one this test exists
    // for: killing the source before the target has proven it shares a base.
    expect(
      f.timeline.map(
        ({ machine, msg }) =>
          `${machine}:${msg.type}${msg.type === 'machineQuery' ? `:${msg.kind}` : ''}`,
      ),
    ).toEqual([
      // source rev-parses the candidate refs (parentBranch/main/origin-main/branch)
      'm1:machineQuery:git.read',
      'm1:machineQuery:git.read',
      'm1:machineQuery:git.read',
      // target proves which of them it already has — the bundle-base handshake
      'm2:machineQuery:git.read',
      // ONLY NOW is the live process stopped
      'm1:runtimeLifecycleRequest',
      'm1:handoffExportRequest',
      'm1:handoffChunkReadRequest',
      'm2:handoffImportChunk',
      'm2:handoffImportRequest',
      'm1:handoffBindingFinalizeRequest',
      'm2:handoffBindingFinalizeRequest',
      // The import invalidates the target and source checkouts before the resume.
      'm2:machineQuery:machine.refresh',
      'm1:machineQuery:machine.refresh',
      // The resume on the target is one `session.run` command its daemon runs (POD-7680).
      'm2:machineCommand',
      'm2:sessionStartMaterial',
      'm2:spawn',
    ])
    // Stated as the cross-machine inequality too, so the intent survives a
    // legitimate future change to the number of rev-parse probes.
    expect(f.at('m2', 'machineQuery')).toBeGreaterThanOrEqual(0)
    expect(f.at('m2', 'machineQuery')).toBeLessThan(f.at('m1', 'runtimeLifecycleRequest'))
    expect(f.at('m1', 'runtimeLifecycleRequest')).toBeLessThan(f.at('m1', 'handoffExportRequest'))
    expect(f.at('m1', 'handoffExportRequest')).toBeLessThan(f.at('m2', 'handoffImportRequest'))
    expect(f.at('m2', 'handoffImportRequest')).toBeLessThan(f.at('m2', 'spawn'))
    expect(readdirSync(join(testStateDir, 'handoff'))).toEqual([SELF_HOSTED_WORKSPACE_ID])
    expect(readdirSync(join(testStateDir, 'handoff', SELF_HOSTED_WORKSPACE_ID))).toEqual([])
  })

  /**
   * THE SOURCE HAS ACTUALLY RELEASED BEFORE THE EXPORT READS THE WORKTREE
   * (POD-1409) — the clause the ordering test above cannot state.
   *
   * The hole this closes, found by POD-1385: deleting
   * `await this.ports.sleep(SOURCE_RELEASE_MS)` from the coordinator left this
   * whole file at 25/25 GREEN. Every relation asserted above survives it, because
   * the ORDER is produced by the sequential awaits — the delay contributes
   * nothing to it. So the file pinned "these steps happen in this order" while
   * appearing to pin "the kill completed before the export", which are different
   * claims, and only the first was ever true of the instrument.
   *
   * WHY THIS ASSERTION IS ON THE SOURCE AND NOT ON A CLOCK. Reading elapsed time
   * in the coordinator would prove the coordinator agrees with itself; a real
   * source needs the PTY torn down before its worktree exports cleanly, and only
   * the source knows when that finished. So m1 models a release that takes real
   * time and records whether it had FINISHED when the export arrived. The
   * assertion is that boolean fact, not a duration comparison — a loaded box
   * shifts both timestamps together and cannot flip it.
   *
   * The 120ms model against a 500ms budget is a 4x margin, and it is deliberately
   * not a `setTimeout` before an assertion (the flake shape this repo has been
   * bitten by): the delay lives inside the SIMULATED DAEMON, where a real release
   * delay lives, and the test awaits the handoff rather than the clock.
   */
  it(`${MUST_NOT_CHANGE}: the source finishes releasing BEFORE the export reads its worktree`, async () => {
    const f = await handoffFixture({ modelSourceReleaseMs: 120 })

    await f.reg.modules.issueSessionLifecycle.handoffSession(
      { sessionId: f.sessionId, machineId: asMachineId('m2') },
      TEST_CALLER,
    )
    await runStarted(f.reg, f.sessionId)

    // The kill reached the source and the export followed it — the ordering the
    // test above already owns, restated only so a fixture regression that stopped
    // sending either frame fails HERE as a missing precondition rather than
    // passing vacuously below.
    expect(f.release.killedAt).toBeDefined()
    expect(f.release.killToExportMs).toBeDefined()

    // THE CLAUSE: the release had completed by the time the export arrived.
    // `undefined` means the export reached a source still tearing down its PTY —
    // which is exactly what deleting the sleep produces.
    expect(
      f.release.releasedBeforeExport,
      `export reached the source ${f.release.killToExportMs}ms after the kill, before its 120ms release finished`,
    ).toBeDefined()

    // And the measured gap cleared the modelled release, stated as a number so a
    // failure reports how far short it fell rather than only that it did.
    expect(f.release.killToExportMs ?? 0).toBeGreaterThanOrEqual(120)
  })

  it(`${willChange('POD-1079', 'machine rows gain real owners and grants; today every row resolves to the one instance account')}: with the DEFAULT fleet any authenticated caller may hand off, because there is only one account to own anything`, async () => {
    const f = await handoffFixture()

    // The check point is in the path (the next three tests refuse through it).
    // What POD-1079 replaces is where its ROWS come from: `ownershipFromMachines`
    // resolves every machine to the instance owner with no grants, so a
    // constrained capability is indistinguishable from the operator here — machine
    // `use` is not gated on the issue-tracker role, and POD-381's resolver is right
    // to ignore it. Two callers, one answer, and that is the behaviour-preserving
    // default rather than an absence of enforcement.
    await expect(
      f.reg.modules.issueSessionLifecycle.handoffSession(
        { sessionId: f.sessionId, machineId: asMachineId('m2') },
        WORKER_CALLER,
      ),
    ).resolves.toMatchObject({ ok: true })
  })

  it(`${MUST_NOT_CHANGE}: a caller that may use the SOURCE but not the TARGET is denied, and the session is not retargeted anywhere`, async () => {
    const f = await handoffFixture()
    // The case today's machines table cannot express: alice OWNS m1 and merely
    // SEES m2. Driven through POD-381's real resolver over a hand-built ownership
    // index — the rules are theirs, only the rows are the fixture's.
    f.reg.modules.sessions.machineUseGate = async () =>
      aliceGate([{ subject: 'alice', verb: 'see' }])

    expect(
      await messageOf(() =>
        f.reg.modules.issueSessionLifecycle.handoffSession(
          { sessionId: f.sessionId, machineId: asMachineId('m2') },
          TEST_CALLER,
        ),
      ),
      // DENIED, and distinguishable from unreachable: alice can SEE m2, so she is
      // told she may not run agents there rather than that it does not exist.
    ).toBe("you do not have access to run agents on machine 'target'")
    // NEVER SILENTLY RETARGETED (§3.1.4 M5): the session stayed where it was, and
    // m1 — the one machine alice may use — was not handed its own session back as
    // a consolation move.
    expect(await meta(f)).toMatchObject({ machineId: 'm1', cwd: '/source/repo/.worktrees/x' })
    expect(f.source.some((m) => m.type === 'handoffImportRequest')).toBe(false)
    expect(f.target.some((m) => m.type === 'handoffImportRequest')).toBe(false)
  })

  it(`${MUST_NOT_CHANGE}: a machineId that does not exist is refused with the SAME message as one the caller may not SEE`, async () => {
    const f = await handoffFixture()
    // alice owns the source and can see NEITHER m2 (bob's, no grant) nor an id
    // that names nothing at all.
    f.reg.modules.sessions.machineUseGate = async () => aliceGate([])

    const invisible = await messageOf(() =>
      f.reg.modules.issueSessionLifecycle.handoffSession(
        { sessionId: f.sessionId, machineId: asMachineId('m2') },
        TEST_CALLER,
      ),
    )
    const nonexistent = await messageOf(() =>
      f.reg.modules.issueSessionLifecycle.handoffSession(
        { sessionId: f.sessionId, machineId: asMachineId('no-such-machine') },
        TEST_CALLER,
      ),
    )

    // The consistent-error rule (§3.1.5) is an EQUALITY between the two paths, not
    // two string checks that could drift apart while both stayed green. Only the
    // machine id differs — an id is what the caller already supplied.
    expect(invisible).toBe("unknown machine 'm2'")
    expect(nonexistent).toBe("unknown machine 'no-such-machine'")
    expect(invisible.replace("'m2'", "'X'")).toBe(nonexistent.replace("'no-such-machine'", "'X'"))
  })

  it(`${MUST_NOT_CHANGE}: an offline target fails execution admission before source retirement`, async () => {
    vi.useFakeTimers()
    try {
      const f = await handoffFixture()
      // POD-4630 (4923bf09d): an offline machine reads offline, not
      // unauthorized — 'use' is a grant fact only, and reachability reports
      // after authorization. Once detached, placement refuses before any
      // source process or transfer is touched.
      f.reg.gateway.detachDaemon('m2')
      vi.advanceTimersByTime(30_001)

      expect(
        await messageOf(() =>
          f.reg.modules.issueSessionLifecycle.handoffSession(
            { sessionId: f.sessionId, machineId: asMachineId('m2') },
            TEST_CALLER,
          ),
        ),
      ).toBe('target machine is offline')
      expect(f.source.some((message) => message.type === 'runtimeLifecycleRequest')).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('oracle: handoff refusals that must not move anything', () => {
  it(`${MUST_NOT_CHANGE}: no verified common bundle base ⇒ refuse, with the session untouched on the source (the d73e9121 class)`, async () => {
    const f = await handoffFixture({ targetHasBase: false })

    expect(
      await messageOf(() =>
        f.reg.modules.issueSessionLifecycle.handoffSession(
          { sessionId: f.sessionId, machineId: asMachineId('m2') },
          TEST_CALLER,
        ),
      ),
    ).toBe('target repository has no verified common bundle base')

    expect(await meta(f)).toMatchObject({ machineId: 'm1', cwd: '/source/repo/.worktrees/x' })
    // Nothing irreversible ran: no kill, no export, no import.
    expect(f.source.some((m) => m.type === 'runtimeLifecycleRequest')).toBe(false)
    expect(f.source.some((m) => m.type === 'handoffExportRequest')).toBe(false)
    expect(f.target.some((m) => m.type === 'handoffImportRequest')).toBe(false)
    // And the handover overlay was cleared rather than left painted.
    expect((await meta(f))?.handoffTargetMachineId).toBeUndefined()
  })

  it(`${MUST_NOT_CHANGE}: handing a session to the machine it is already on is refused`, async () => {
    const f = await handoffFixture()

    expect(
      await messageOf(() =>
        f.reg.modules.issueSessionLifecycle.handoffSession(
          { sessionId: f.sessionId, machineId: asMachineId('m1') },
          TEST_CALLER,
        ),
      ),
    ).toBe('session is already on that machine')
  })

  it(`${MUST_NOT_CHANGE}: a session with no resume ref cannot be handed off — the conversation would not survive`, async () => {
    const f = await handoffFixture()
    const shell = await f.reg.modules.sessions.createSession({
      agentKind: 'shell',
      cwd: '/source/repo/.worktrees/x',
      machineId: asMachineId('m1'),
    })
    await runStarted(f.reg, shell.sessionId)

    expect(
      await messageOf(() =>
        f.reg.modules.issueSessionLifecycle.handoffSession(
          { sessionId: shell.sessionId, machineId: asMachineId('m2') },
          TEST_CALLER,
        ),
      ),
    ).toBe('session harness does not support handoff')
  })
})

describe('oracle: mid-transfer crash', () => {
  it(`${MUST_NOT_CHANGE}: after an authorized target claim, a lost source-finalize result leaves the deterministic target winner hibernated`, async () => {
    const f = await handoffFixture({ failSourceFinalize: true })

    expect(
      await messageOf(() =>
        f.reg.modules.issueSessionLifecycle.handoffSession(
          { sessionId: f.sessionId, machineId: asMachineId('m2') },
          TEST_CALLER,
        ),
      ),
    ).toBe('source binding finalize crashed')

    expect(await meta(f)).toMatchObject({
      machineId: 'm2',
      cwd: '/target/repo/.worktrees/x',
      status: 'hibernated',
    })
    expect(f.target.some((m) => m.type === 'spawn')).toBe(false)
    expect(
      f.source.filter((m) => m.type === 'handoffBindingFinalizeRequest' && m.phase === 'abort'),
    ).toHaveLength(0)
    expect(
      f.target.filter((m) => m.type === 'handoffBindingFinalizeRequest' && m.phase === 'abort'),
    ).toHaveLength(0)
  })

  it(`${MUST_NOT_CHANGE}: an export failure rolls the session back onto the SOURCE and re-resurrects it there`, async () => {
    const f = await handoffFixture({ failExport: true })

    expect(
      await messageOf(() =>
        f.reg.modules.issueSessionLifecycle.handoffSession(
          { sessionId: f.sessionId, machineId: asMachineId('m2') },
          TEST_CALLER,
        ),
      ),
    ).toBe('source exploded mid-export')

    // Home, cwd and overlay all restored; the recovery spawn goes back to m1.
    expect(await meta(f)).toMatchObject({ machineId: 'm1', cwd: '/source/repo/.worktrees/x' })
    expect((await meta(f))?.handoffTargetMachineId).toBeUndefined()
    await waitFor(
      () => f.source.some((m) => m.type === 'spawn' && m.sessionId === f.sessionId),
      'the rollback resurrect to spawn back on the source',
    )
    // The target never imported anything.
    expect(f.target.some((m) => m.type === 'handoffImportRequest')).toBe(false)
  })

  it(`${MUST_NOT_CHANGE}: a grant REVOKED MID-TRANSFER refuses the import at APPLY time and rolls back to the source`, async () => {
    // ADR 3 D8/D16: rights are re-resolved live at every apply, never carried as
    // the snapshot taken when the command was dispatched. The revocation lands
    // after the source has already been killed and the package exported — which is
    // precisely the window a dispatch-time-only check cannot see. alice starts with
    // see+use on bob's machine and loses `use` mid-transfer.
    const fleet = { m2: ['see', 'use'] as ('see' | 'use' | 'manage')[] }
    const f = await handoffFixture({
      onExport: () => {
        fleet.m2 = ['see']
      },
    })
    f.reg.modules.sessions.machineUseGate = async () =>
      gateForPrincipal('alice', revocableFleet(fleet))

    expect(
      await messageOf(() =>
        f.reg.modules.issueSessionLifecycle.handoffSession(
          { sessionId: f.sessionId, machineId: asMachineId('m2') },
          TEST_CALLER,
        ),
      ),
      // Refused as UNAUTHORIZED, not as absent: alice kept `see`, so she is told she
      // may not run agents there rather than that the machine vanished (M5).
    ).toBe("you do not have access to run agents on machine 'target'")

    // NOT COMPLETED AND NOT LOST: no import ran on the target, and the session is
    // back on the source with a recovery spawn — the same rollback contract as a
    // daemon-side failure, because a refusal at apply IS a mid-transfer failure.
    expect(f.target.some((m) => m.type === 'handoffImportRequest')).toBe(false)
    expect(await meta(f)).toMatchObject({ machineId: 'm1', cwd: '/source/repo/.worktrees/x' })
    expect((await meta(f))?.handoffTargetMachineId).toBeUndefined()
    await waitFor(
      () => f.source.some((m) => m.type === 'spawn' && m.sessionId === f.sessionId),
      'the rollback resurrect to spawn back on the source',
    )
  })

  it(`${MUST_NOT_CHANGE}: a target claimant whose use right is revoked after import loses at first ownership apply`, async () => {
    const fleet = { m2: ['see', 'use'] as ('see' | 'use' | 'manage')[] }
    const f = await handoffFixture({
      onImport: () => {
        fleet.m2 = ['see']
      },
    })
    f.reg.modules.sessions.machineUseGate = async () =>
      gateForPrincipal('alice', revocableFleet(fleet))

    expect(
      await messageOf(() =>
        f.reg.modules.issueSessionLifecycle.handoffSession(
          { sessionId: f.sessionId, machineId: asMachineId('m2') },
          TEST_CALLER,
        ),
      ),
    ).toBe("you do not have access to run agents on machine 'target'")

    expect(f.target.some((m) => m.type === 'handoffImportRequest')).toBe(true)
    await runStarted(f.reg, f.sessionId)
    expect(await meta(f)).toMatchObject({ machineId: 'm1', status: 'starting' })
    await waitFor(
      () => f.source.some((m) => m.type === 'spawn' && m.sessionId === f.sessionId),
      'the revoked target winner to roll back onto the source',
    )
  })

  it(`${MUST_NOT_CHANGE}: a revocation landing DURING the base handshake refuses before the kill, with the live process untouched`, async () => {
    // The earlier apply-time checkpoint. `ensureTargetRepo` may clone a repository
    // and the base handshake is a network round trip per ref, so the window between
    // dispatch and the first irreversible act is minutes wide; the revocation lands
    // inside it, and nothing may be stopped. A dispatch-time-only check cannot
    // refuse here: at dispatch alice still held `use`.
    const fleet = { m2: ['see', 'use'] as ('see' | 'use' | 'manage')[] }
    let seenTargetProbe = 0
    const f = await handoffFixture({
      onTargetProbe: () => {
        seenTargetProbe += 1
        fleet.m2 = ['see']
      },
    })
    f.reg.modules.sessions.machineUseGate = async () =>
      gateForPrincipal('alice', revocableFleet(fleet))

    expect(
      await messageOf(() =>
        f.reg.modules.issueSessionLifecycle.handoffSession(
          { sessionId: f.sessionId, machineId: asMachineId('m2') },
          TEST_CALLER,
        ),
      ),
    ).toBe("you do not have access to run agents on machine 'target'")

    // The revocation really did land after dispatch: the target was probed, which
    // only happens once the dispatch-time checks have already passed.
    expect(seenTargetProbe).toBeGreaterThan(0)
    expect(f.source.some((m) => m.type === 'runtimeLifecycleRequest')).toBe(false)
    expect(f.source.some((m) => m.type === 'handoffExportRequest')).toBe(false)
    expect(await meta(f)).toMatchObject({ machineId: 'm1', status: 'live' })
    expect((await meta(f))?.handoffTargetMachineId).toBeUndefined()
  })
})

describe('oracle: what the transfer is and is not allowed to change', () => {
  it(`${MUST_NOT_CHANGE}: a different importing human does not become the session's human`, async () => {
    const f = await handoffFixture()

    await f.reg.modules.issueSessionLifecycle.handoffSession(
      { sessionId: f.sessionId, machineId: asMachineId('m2') },
      {
        capability: OPERATOR,
        principal: {
          kind: 'user',
          workspaceId: SELF_HOSTED_WORKSPACE_ID,
          user: 'bob' as UserId,
          capability: OPERATOR,
        },
      },
    )
    await runStarted(f.reg, f.sessionId)

    const exportFrame = f.source.find((msg) => msg.type === 'handoffExportRequest')
    const importFrame = f.target.find((msg) => msg.type === 'handoffImportRequest')
    expect(exportFrame).toMatchObject({
      binding: {
        exportedBy: { actor: { kind: 'user', id: 'bob' }, onBehalfOf: 'bob' },
        owner: 'bob',
      },
    })
    expect(importFrame).toMatchObject({
      binding: {
        transfer: {
          delegation: {
            actor: f.sessionId,
            onBehalfOf: ((await rowOf(f)).delegation as import('@podium/model').SessionDelegation)
              .onBehalfOf,
            grantedScope: { kind: 'none' },
          },
        },
      },
    })
    expect(
      importFrame?.type === 'handoffImportRequest' &&
        importFrame.binding?.transfer.serverDelegation,
    ).toEqual((await rowOf(f))?.delegation)
    expect(JSON.stringify(importFrame)).not.toContain('"onBehalfOf":"bob"')
  })

  it(`${MUST_NOT_CHANGE}: the moved row changes ONLY its placement — no owner, provenance or identity field moves with it`, async () => {
    const f = await handoffFixture()
    const before = await rowOf(f)

    await f.reg.modules.issueSessionLifecycle.handoffSession(
      { sessionId: f.sessionId, machineId: asMachineId('m2') },
      TEST_CALLER,
    )
    await runStarted(f.reg, f.sessionId)
    // It runs on the target as it ran on the source (POD-7758: the source was bound, so its
    // status compares live with live).
    await f.reg.gateway.routeDaemonFrame('m2', {
      type: 'bind',
      sessionId: f.sessionId,
      cmd: 'claude',
      cwd: (await rowOf(f))?.cwd as string,
      agentKind: 'claude-code',
      geometry: { cols: 80, rows: 24 },
    })
    await runEnded(f.reg, f.sessionId)

    const after = await rowOf(f)
    const changed = Object.keys({ ...before, ...after })
      .filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]))
      .sort()
    // ASSERTED BY ABSENCE, deliberately. A session's owner is its on-behalf-of
    // human (ADR 9 D5 A4) and a machine change is not an ownership change; the
    // agent principal's lifecycle is its SessionBinding (POD-323/POD-644), so
    // delegation survives the move by NOT being re-minted. There is no owner
    // column to assert on yet (POD-1075), and a test that only checked today's
    // columns would go quiet the moment one arrived. This one gets LOUDER: any new
    // field the transfer starts writing has to be justified in this list.
    // `cwd` + `machineId` are the placement; `lastResumedAt` is the resume on
    // the target, which is the last leg of the move. Nothing
    // else — no owner, no provenance, no identity, no capability.
    expect(changed).toEqual(['cwd', 'lastResumedAt', 'machineId'])
  })

  it(`${MUST_NOT_CHANGE}: the durable record names the ACTOR and the ON-BEHALF-OF human, and an agent-initiated move is distinguishable from a human one`, async () => {
    const human = await handoffFixture()
    await human.reg.modules.issueSessionLifecycle.handoffSession(
      { sessionId: human.sessionId, machineId: asMachineId('m2') },
      TEST_CALLER,
    )

    const agent = await handoffFixture()
    await seedAgentSessions(agent.reg.sessionStore, ['sess-agent-7'])
    const agentCapability = {
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      role: 'admin' as const,
      scope: { kind: 'all' as const },
      actorSessionId: asSessionId('sess-agent-7'),
      onBehalfOf: firstAdminMemberId(),
    }
    await agent.reg.modules.issueSessionLifecycle.handoffSession(
      { sessionId: agent.sessionId, machineId: asMachineId('m2') },
      {
        capability: agentCapability,
        principal: {
          kind: 'agent',
          workspaceId: SELF_HOSTED_WORKSPACE_ID,
          agentSessionId: asSessionId('sess-agent-7'),
          onBehalfOf: firstAdminMemberId(),
          capability: agentCapability,
          chain: [asSessionId('sess-agent-7')],
        },
      },
    )

    // The counterfactual the pair exists for: both moves were made FOR the same human, so
    // an on-behalf-of alone cannot tell them apart. Only the actor half can.
    expect(await handoffRecords(human)).toEqual([
      {
        actor: firstAdminMemberId(),
        actorKind: 'user',
        onBehalfOf: firstAdminMemberId(),
        fromMachineId: 'm1',
        toMachineId: 'm2',
      },
    ])
    expect(await handoffRecords(agent)).toEqual([
      {
        actor: 'sess-agent-7',
        actorKind: 'agent',
        onBehalfOf: firstAdminMemberId(),
        fromMachineId: 'm1',
        toMachineId: 'm2',
      },
    ])
  })

  it(`${MUST_NOT_CHANGE}: identity fields smuggled into the command INPUT are inert — the record still comes from the transport`, async () => {
    const f = await handoffFixture()

    await f.reg.modules.issueSessionLifecycle.handoffSession(
      {
        sessionId: f.sessionId,
        machineId: asMachineId('m2'),
        // ADR 3 D7 rule 1: payload identity is informational at best and must not
        // reach an authorization or attribution decision. Cast because the command
        // input has no such fields — which is the first half of the defence.
        ...({ actor: 'mallory', onBehalfOf: 'mallory', capability: { role: 'admin' } } as object),
      },
      {
        capability: OPERATOR,
        principal: {
          kind: 'user',
          workspaceId: SELF_HOSTED_WORKSPACE_ID,
          user: asUserId('alice'),
          capability: OPERATOR,
        },
      },
    )
    await runStarted(f.reg, f.sessionId)

    expect(await handoffRecords(f)).toEqual([
      {
        actor: 'alice',
        actorKind: 'user',
        onBehalfOf: asUserId('alice'),
        fromMachineId: 'm1',
        toMachineId: 'm2',
      },
    ])
    // The scripted bundle itself claims Mallory exported and owns it. That
    // untrusted manifest identity never enters either the binding capsule or
    // the authenticated durable handoff record above.
    const imported = f.target.find((msg) => msg.type === 'handoffImportRequest')
    expect(imported).toMatchObject({
      binding: { transfer: { delegation: (await rowOf(f)).delegation } },
    })
    expect(JSON.stringify(imported)).not.toContain('mallory')
  })
})

describe('oracle: duplicate dispatch', () => {
  it(`${MUST_NOT_CHANGE}: a SECOND handoff after the first completed is refused as already-there, not run twice`, async () => {
    const f = await handoffFixture()
    await f.reg.modules.issueSessionLifecycle.handoffSession(
      { sessionId: f.sessionId, machineId: asMachineId('m2') },
      TEST_CALLER,
    )
    await runStarted(f.reg, f.sessionId)
    const importsAfterFirst = f.target.filter((m) => m.type === 'handoffImportRequest').length

    expect(
      await messageOf(() =>
        f.reg.modules.issueSessionLifecycle.handoffSession(
          { sessionId: f.sessionId, machineId: asMachineId('m2') },
          TEST_CALLER,
        ),
      ),
    ).toBe('session is already on that machine')
    expect(f.target.filter((m) => m.type === 'handoffImportRequest')).toHaveLength(
      importsAfterFirst,
    )
  })

  it(`${MUST_NOT_CHANGE}: CONCURRENT duplicate dispatch to the same target is SINGLE-FLIGHTED — one export, one import, one spawn`, async () => {
    const f = await handoffFixture()

    const settled = await Promise.allSettled([
      f.reg.modules.issueSessionLifecycle.handoffSession(
        { sessionId: f.sessionId, machineId: asMachineId('m2') },
        TEST_CALLER,
      ),
      f.reg.modules.issueSessionLifecycle.handoffSession(
        { sessionId: f.sessionId, machineId: asMachineId('m2') },
        TEST_CALLER,
      ),
    ])

    // REWRITTEN BY POD-642, WHICH IS WHAT THE will-change TAG WAS FOR. Before the
    // command contract this ran TWO complete orchestrations: exported twice,
    // imported twice, and SPAWNED TWICE on the target — two live owners of one
    // conversation. Both callers still get the same successful answer, because the
    // second one JOINS the transfer already in flight rather than being refused;
    // what must never come back is the second set of daemon legs.
    expect(settled.map((s) => s.status)).toEqual(['fulfilled', 'fulfilled'])
    expect(
      settled.map((s) => (s.status === 'fulfilled' ? s.value : (s.reason as Error).message)),
    ).toEqual([
      { ok: true, newCwd: '/target/repo/.worktrees/x' },
      { ok: true, newCwd: '/target/repo/.worktrees/x' },
    ])
    await runStarted(f.reg, f.sessionId)
    expect(f.count('m1', 'handoffExportRequest')).toBe(1)
    expect(f.count('m2', 'handoffImportRequest')).toBe(1)
    expect(f.count('m2', 'spawn')).toBe(1)
    expect(f.count('m1', 'runtimeLifecycleRequest')).toBe(1)
    // One row, on the target — which was ALSO true of the forked run, and is
    // exactly why the row count alone was never evidence: the fork was visible
    // only in the daemon legs above.
    expect(
      (await f.reg.modules.sessions.listSessions(undefined, 'rpc')).map((s) => ({
        machineId: s.machineId,
        cwd: s.cwd,
        status: s.status,
      })),
    ).toEqual([{ machineId: 'm2', cwd: '/target/repo/.worktrees/x', status: 'starting' }])
  })

  it(`${MUST_NOT_CHANGE}: a concurrent dispatch to a DIFFERENT target is refused rather than racing two targets for one session`, async () => {
    const f = await handoffFixture()
    // The counterfactual this name needs: m3 is a fully eligible target — paired,
    // online, with the same logged-in harness and the same repo — so the refusal
    // below is about the transfer already in flight and not about m3.
    await f.store.machines.upsertMachine({
      id: 'm3',
      name: 'third',
      hostname: 'third',
      tokenHash: 'z',
      assignment: { server: false, agentExecution: true },
      ownerUserId: firstAdminMemberId(),
    })
    await f.store.machines.setMachineInventory(
      'm3',
      JSON.stringify({
        os: 'linux',
        arch: 'x64',
        agents: [{ kind: 'claude-code', installed: true, login: { state: 'in' } }],
        tools: [],
      }),
    )
    await f.store.repos.addRepo('/third/repo', asMachineId('m3'), 'git@github.com:example/repo.git')
    await f.reg.gateway.attachDaemon('m3', () => {})

    const first = f.reg.modules.issueSessionLifecycle.handoffSession(
      {
        sessionId: f.sessionId,
        machineId: asMachineId('m2'),
      },
      TEST_CALLER,
    )
    const second = f.reg.modules.issueSessionLifecycle.handoffSession(
      {
        sessionId: f.sessionId,
        machineId: asMachineId('m3'),
      },
      TEST_CALLER,
    )

    await expect(second).rejects.toThrow('session handoff already in progress')
    await expect(first).resolves.toEqual({ ok: true, newCwd: '/target/repo/.worktrees/x' })
    // m3 was never asked for anything: not a rev-parse, not an import.
    expect(f.count('m3', 'machineQuery')).toBe(0)
    expect(f.count('m3', 'handoffImportRequest')).toBe(0)
    expect(await meta(f)).toMatchObject({ machineId: 'm2' })
  })

  it(`${MUST_NOT_CHANGE}: a caller JOINING an in-flight transfer is authorized with its OWN rights, not the initiator's`, async () => {
    const f = await handoffFixture()

    // The operator starts the move; a constrained caller asks for the same move
    // while it is in flight. Coalescing is a latency optimisation and must not
    // become an authorization one: the joiner is refused on its own rights and
    // never learns the transfer succeeded.
    // Two principals, distinguished by the actor half of their capability: the
    // operator (default fleet — may use everything) and carol, who owns nothing.
    f.reg.modules.sessions.machineUseGate = async (caller) =>
      caller.capability.actorUser === 'carol'
        ? gateForPrincipal('carol', revocableFleet({ m2: [] }))
        : machineUseGateFor({
            principal: {
              kind: 'user',
              workspaceId: SELF_HOSTED_WORKSPACE_ID,
              user: 'alice' as UserId,
              capability: TEST_CAPABILITY,
            },
            ownership: revocableFleet({ m2: ['see', 'use'] }),
          })

    const initiator = f.reg.modules.issueSessionLifecycle.handoffSession(
      { sessionId: f.sessionId, machineId: asMachineId('m2') },
      TEST_CALLER,
    )
    const joiner = f.reg.modules.issueSessionLifecycle.handoffSession(
      { sessionId: f.sessionId, machineId: asMachineId('m2') },
      CAROL_CALLER,
    )

    await expect(joiner).rejects.toThrow("unknown machine 'm1'")
    // And the initiator's transfer is unharmed — the refusal touched only the
    // caller that was refused, which is the other half of the claim.
    await expect(initiator).resolves.toEqual({ ok: true, newCwd: '/target/repo/.worktrees/x' })
    expect(f.count('m2', 'handoffImportRequest')).toBe(1)
  })

  it(`${MUST_NOT_CHANGE}: a FAILED transfer releases the single-flight slot, so the move can be retried instead of being wedged`, async () => {
    const f = await handoffFixture({ failExport: true })

    const first = await messageOf(() =>
      f.reg.modules.issueSessionLifecycle.handoffSession(
        { sessionId: f.sessionId, machineId: asMachineId('m2') },
        TEST_CALLER,
      ),
    )
    // The retry must reach the daemon legs again and fail on the SAME cause. A
    // slot released only on the success path would answer 'session handoff already
    // in progress' here — permanently, for the life of the process — and every
    // other test in this file would still pass.
    const second = await messageOf(() =>
      f.reg.modules.issueSessionLifecycle.handoffSession(
        { sessionId: f.sessionId, machineId: asMachineId('m2') },
        TEST_CALLER,
      ),
    )

    expect([first, second]).toEqual(['source exploded mid-export', 'source exploded mid-export'])
    expect(f.count('m1', 'handoffExportRequest')).toBe(2)
  })
})

describe('oracle: worktree reuse on the target', () => {
  it(`${MUST_NOT_CHANGE}: the import is told which target worktrees are OCCUPIED so it never resets a live peer's workspace`, async () => {
    const f = await handoffFixture()
    await started(
      f.reg,
      f.reg.modules.issueSessionLifecycle.resumeSession({
        agentKind: 'claude-code',
        cwd: '/target/repo/.worktrees/shared',
        resume: { kind: 'claude-session', value: 'other-native-id' },
        conversationId: 'other-native-id',
        machineId: asMachineId('m2'),
      }),
    )

    await f.reg.modules.issueSessionLifecycle.handoffSession(
      { sessionId: f.sessionId, machineId: asMachineId('m2') },
      TEST_CALLER,
    )
    await runStarted(f.reg, f.sessionId)

    expect(f.target).toContainEqual(
      expect.objectContaining({
        type: 'handoffImportRequest',
        occupiedWorktreePaths: ['/target/repo/.worktrees/shared'],
      }),
    )
  })

  it(`${MUST_NOT_CHANGE}: an EXITED peer's worktree is not treated as occupied — a dead session must not hold a checkout hostage`, async () => {
    const f = await handoffFixture()
    const peer = await f.reg.modules.issueSessionLifecycle.resumeSession({
      agentKind: 'claude-code',
      cwd: '/target/repo/.worktrees/shared',
      resume: { kind: 'claude-session', value: 'other-native-id' },
      conversationId: 'other-native-id',
      machineId: asMachineId('m2'),
    })
    await runStarted(f.reg, peer.sessionId)
    await f.reg.gateway.routeDaemonFrame('m2', {
      type: 'agentExit',
      sessionId: peer.sessionId,
      code: 0,
    })

    await f.reg.modules.issueSessionLifecycle.handoffSession(
      { sessionId: f.sessionId, machineId: asMachineId('m2') },
      TEST_CALLER,
    )
    await runStarted(f.reg, f.sessionId)

    const importRequest = f.target.find((m) => m.type === 'handoffImportRequest')
    // An empty guard list is OMITTED from the wire rather than sent as [].
    expect(importRequest && 'occupiedWorktreePaths' in importRequest).toBe(false)
  })
})
