// Past-the-gate superagent delivery (POD-4827).
//
// POD-4806's gate test proved the daemon ACCEPTS the headless spawn binding,
// but stopped at "machine runtime is not composed" — nothing ever proved the
// headless session actually starts and becomes "behind the runtime contract"
// after the gate. This test goes past it: the server's ACTUAL superagent
// first-turn spawn goes through the REAL daemon `sessionHandlers.spawn` with a
// COMPOSED headless runtime (fake Codex engine), then the server's ACTUAL turn
// frame goes through the REAL `runtimeSendRequest` handler, asserting the turn
// is delivered (accepted + reaching the engine) rather than refused
// `not_running` ("session is not behind the runtime contract").
//
// The daemon half is completed too: the daemon's result/event frames are
// routed back into the server gateway, so a green run means the whole first
// turn — spawn, dispatch, harness run, resume bind — lands end to end.

import { createHash } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalHeadlessContractFacts } from '@podium/harness/driver'
import type { SessionId } from '@podium/model'
import {
  asAccountId,
  asMachineId,
  asThreadId,
  asUserId,
  BUILTIN_HARNESS_KINDS,
  firstAdminMemberId,
} from '@podium/model'
import type { ControlMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BindingStore } from '../../../../daemon/src/binding-store'
import { sessionHandlers } from '../../../../daemon/src/control/session'
import { runtimeHandlers, sessionIsBehindContract } from '../../../../daemon/src/runtime/handlers'
import { composeHeadlessDeliveryDaemon } from '../../../../daemon/src/test-support/headless-delivery-daemon'
import { userCommandPrincipal } from '../../command-principal'
import { harnessResumeKind } from '../../harness-manifest'
import { SessionRegistry } from '../../relay'
import { RepoRegistry } from '../../repo-registry'
import { appRouter } from '../../router'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { OPERATOR } from '../../test-support/capabilities'
import { assignHostMachine, attachCommandDaemon } from '../../test-support/host-daemon'
import { openTestStore } from '../../test-support/open-test-store'
import { seedRows } from '../../test-support/seed-rows'
import { runStarted } from '../../test-support/session-run'
import { legacyRoleDefault } from '../sessions/launch-config'
import { SessionMachineReconciler } from '../sessions/machine-reconciler'
import { SessionClientPlane, type SessionClientPlanePorts } from '../sessions/session-client-plane'
import { SuperagentService } from './service'

const registries: SessionRegistry[] = []
afterEach(async () => {
  for (const r of registries.splice(0)) await r.dispose()
})

/** Poll for a durable effect of the fire-and-forget daemon handlers. */
async function waitFor(cond: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const start = Date.now()
  for (;;) {
    if (cond()) return
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

async function onlineHarness() {
  const registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
  registries.push(registry)
  const host = registry.sessionStore.hostMachine!.id
  await assignHostMachine(registry.sessionStore)
  await (
    registry.sessionStore as unknown as {
      machines: { setServiceAssignment(id: unknown, a: unknown): Promise<void> }
    }
  ).machines.setServiceAssignment(host, { server: true, agentExecution: true })
  const frames: ControlMessage[] = []
  const peer = (m: ControlMessage) => {
    frames.push(m)
    // Answer the post-accept reads the turn completion needs: an empty
    // transcript tail and a snapshot binding the harness id the fake engine
    // reports. These ride the attached (fake) daemon because the composed
    // daemon under test only speaks spawn/turn verbs here.
    if (m.type === 'transcriptRead') {
      const req = m as { requestId: string; sessionId: SessionId }
      queueMicrotask(() =>
        registry.gateway.routeDaemonFrame(host, {
          type: 'transcriptReadResult',
          requestId: req.requestId,
          sessionId: req.sessionId,
          items: [],
          hasMore: false,
        }),
      )
    }
    if (m.type === 'runtimeSnapshotRequest') {
      const req = m as { requestId: string; sessionId: SessionId }
      queueMicrotask(() =>
        registry.gateway.routeDaemonFrame(host, {
          type: 'runtimeSnapshotResult',
          requestId: req.requestId,
          sessionId: req.sessionId,
          result: {
            snapshot: {
              binding: {
                sessionId: req.sessionId,
                driver: 'headless',
                family: 'server',
                harness: 'codex',
                workdir: '/tmp',
                resume: { kind: 'codex-thread', value: 'harness-1' },
                process: { key: 'test' },
                bindingVersion: 1,
              },
              state: {},
              cursor: { segmentId: 's', components: {} },
              observerGeneration: 1,
              turnEpoch: 1,
              interactions: [],
              at: new Date().toISOString(),
            },
          },
        }),
      )
    }
  }
  // A daemon that runs the first start's command (POD-7758); the transport attached wraps `peer`
  // and is the one a test detaches.
  const attached = await attachCommandDaemon(registry, host, peer, [])
  // Awaited: the report seeds the superagent's default harness (POD-1313), and
  // a real daemon's report lands long before anyone's first turn.
  await registry.gateway.routeDaemonFrame(host, {
    type: 'inventoryReport',
    machineId: host,
    inventory: {
      os: 'linux',
      arch: 'x64',
      homePath: '/home/u',
      agents: BUILTIN_HARNESS_KINDS.map((kind) => ({
        kind,
        installed: true,
        login: {
          state: 'in' as const,
          // The parity test resolves this fingerprint through both paths;
          // every other test ignores identity.
          ...(kind === 'codex' ? { identity: { fingerprint: 'FP1' } } : {}),
        },
      })),
      tools: [],
    },
  })
  const repos = new RepoRegistry(registry, registry.sessionStore)
  vi.spyOn(registry.modules.rpc, 'scanRepos').mockResolvedValue({
    repositories: [],
    diagnostics: [],
  })
  await repos.add(repos.serverWriter, '/r', host)
  const sa = await SuperagentService.create(registry.modules, repos, registry.sessionStore)
  return { registry, repos, sa, frames, host, peer: attached }
}

describe('superagent first turn past the binding gate (POD-4827)', () => {
  it('the actual spawn establishes a contract session and the actual turn delivers to the engine', async () => {
    const h = await onlineHarness()
    const ack = await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'hello',
      agentKind: 'codex',
    })
    await waitFor(
      () =>
        h.frames.some((m) => m.type === 'spawn' && m.sessionId === ack.podiumSessionId) &&
        h.frames.some(
          (m) =>
            (m.type === 'runtimeSendRequest' || m.type === 'runtimeDurableSendRequest') &&
            m.sessionId === ack.podiumSessionId,
        ),
      'the server emitting the superagent spawn and turn',
    )
    const spawn = h.frames.find(
      (m) => m.type === 'spawn' && m.sessionId === ack.podiumSessionId,
    ) as Extract<ControlMessage, { type: 'spawn' }>
    const turn = h.frames.find(
      (m) =>
        (m.type === 'runtimeSendRequest' || m.type === 'runtimeDurableSendRequest') &&
        m.sessionId === ack.podiumSessionId,
    ) as unknown as { requestId: string; sessionId: SessionId; turnId: string } & ControlMessage
    expect(spawn.requestedDriverId).toBe('headless')

    // ---- daemon half: the real spawn handler over a composed headless runtime ----
    // (composed in apps/daemon test-support — the machine-host surface the
    // harness manifest restricts to the daemon — driven here through the real
    // control handlers, the same seam the wire takes).
    const dir = mkdtempSync(join(tmpdir(), 'podium-4827-delivery-'))
    const store = await BindingStore.open({ dir })
    const { ctx: dctx, sent, turns } = composeHeadlessDeliveryDaemon({ store })
    const forwardToServer = async () => {
      for (const msg of sent.splice(0)) {
        if (
          msg.type === 'runtimeSendResult' ||
          msg.type === 'runtimeEvent' ||
          msg.type === 'runtimeFineEvent' ||
          msg.type === 'runtimeInteractionAsked' ||
          msg.type === 'bind'
        ) {
          await h.registry.gateway.routeDaemonFrame(h.host, msg as never)
        }
      }
    }

    sessionHandlers.spawn(dctx, spawn as never)
    await waitFor(
      () =>
        sessionIsBehindContract(dctx, ack.podiumSessionId) ||
        sent.some((m) => m.type === 'spawnError' && m.sessionId === ack.podiumSessionId),
      'the daemon establishing the headless session (or refusing the spawn)',
    )
    const spawnError = sent.find(
      (m) => m.type === 'spawnError' && m.sessionId === ack.podiumSessionId,
    ) as { message?: string } | undefined
    expect(spawnError, `daemon spawnError: ${spawnError?.message}`).toBeUndefined()
    expect(sessionIsBehindContract(dctx, ack.podiumSessionId)).toBe(true)

    // ---- the server's actual turn bytes through the real turn handler ----
    runtimeHandlers.runtimeSendRequest(dctx, turn as never)
    await waitFor(
      () =>
        turns.length > 0 ||
        sent.some(
          (m) =>
            m.type === 'runtimeSendResult' &&
            (m as { requestId?: string }).requestId === turn.requestId,
        ),
      'the daemon dispatching or answering the turn',
    )
    const receipt = sent.find(
      (m) =>
        m.type === 'runtimeSendResult' &&
        (m as { requestId?: string }).requestId === turn.requestId,
    ) as
      | { receipt?: { outcome?: string; refusal?: { reason?: string; detail?: string } } }
      | undefined
    expect(receipt?.receipt?.outcome, `turn refused: ${JSON.stringify(receipt?.receipt)}`).toBe(
      'accepted',
    )
    expect(turns).toHaveLength(1)
    expect(turns[0]).toMatchObject({ sessionId: ack.podiumSessionId, turnId: turn.turnId })

    // ---- complete the loop: daemon frames back into the server gateway ----
    await forwardToServer()
    turns[0]!.resolve({ harnessSessionId: 'harness-1', output: '' })
    await waitFor(
      () => sent.some((m) => m.type === 'runtimeEvent' && m.sessionId === ack.podiumSessionId),
      'the daemon emitting the terminal turn event',
    )
    await forwardToServer()
    const start = Date.now()
    for (;;) {
      const pending = await h.registry.sessionStore.superagent.listPendingTurns()
      if (pending.length === 0) break
      if (Date.now() - start > 10_000)
        throw new Error('timed out waiting for the superagent turn to finish')
      await new Promise((r) => setTimeout(r, 10))
    }
    expect(
      (await h.registry.sessionStore.superagent.getSuperagentThread('global'))?.harnessSessionId,
    ).toBe('harness-1')
  })

  it('over the route the send is accepted, and the offline refusal is the turn’s durable failure', async () => {
    const h = await onlineHarness()
    const call = appRouter.createCaller({
      registry: h.registry,
      repos: h.repos,
      superagent: h.sa,
      capability: OPERATOR,
      principal: userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, firstAdminMemberId(), 'admin'),
    })
    // Bind the thread's headless session to the host WITHOUT running a turn:
    // `ensureSession` mints the binding only, so no turn is ever in flight and
    // the offline send below cannot queue behind one.
    const ensured = await h.sa.ensureSession(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
    })
    expect(ensured.podiumSessionId).toBeTruthy()
    // Take the machine offline: the bound session's host has no daemon now.
    h.registry.gateway.detachDaemon(h.host, h.peer)
    expect(h.registry.modules.machines.hasDaemon(h.host)).toBe(false)

    // The route is an adapter onto `sync.submit` (POD-6419): the write accepts
    // the turn, and the turn runs after the commit. Its offline refusal is not
    // an answer to the request any more; it is the turn's own failure, the
    // durable rows a reload shows (POD-4806) and the turn-end every client
    // already reads for a queued send.
    const ack = await call.superagent.sendTurn({ threadId: 'global', text: 'second' })
    expect(ack).toMatchObject({ threadId: 'global', queued: false })
    await vi.waitFor(async () => {
      const failure = (await h.registry.sessionStore.superagent.getSuperagentThread('global'))
        ?.lastTurnFailure
      expect(failure?.message).toContain('is offline')
    })
    const failure = (await h.registry.sessionStore.superagent.getSuperagentThread('global'))
      ?.lastTurnFailure
    expect(failure?.userText).toBe('second')
    // The PRECONDITION_FAILED refusal's own sentence, never a class name or a
    // server stack.
    expect(failure?.message).toContain('bring its daemon online, then retry')
    expect(failure?.message).not.toContain('TRPCError')
    expect(failure?.message).not.toMatch(/\n\s+at /)
  })

  it('a daemon re-attach re-establishes a never-bound headless session before its first turn', async () => {
    const h = await onlineHarness()
    // A real headless row with an explicit account (the account fix is test
    // 1's subject, not this one's — pin it so the mechanism turn verifies).
    const created = await h.registry.modules.sessions.headless.createHeadlessSession(
      h.registry.modules.superagentTurnsWriter,
      {
        agentKind: 'codex',
        cwd: '/r',
        ownerUserId: firstAdminMemberId(),
        accountId: asAccountId('native:codex:fp-test'),
      },
    )
    const s1 = h.frames.find(
      (m) => m.type === 'spawn' && m.sessionId === created.sessionId,
    ) as Extract<ControlMessage, { type: 'spawn' }>
    expect(s1.requestedDriverId).toBe('headless')

    // Daemon generation 1: the real spawn handler establishes the session
    // (composed in apps/daemon test-support; the store is shared with
    // generation 2 below so the restart keeps bindings but loses handles).
    const dir = mkdtempSync(join(tmpdir(), 'podium-4827-restart-'))
    const store = await BindingStore.open({ dir })
    const gen1 = composeHeadlessDeliveryDaemon({ store, machineId: asMachineId('restart-machine') })
    sessionHandlers.spawn(gen1.ctx, s1 as never)
    await waitFor(
      () =>
        sessionIsBehindContract(gen1.ctx, created.sessionId) ||
        gen1.sent.some((m) => m.type === 'spawnError' && m.sessionId === created.sessionId),
      'generation 1 establishing the session',
    )
    expect(sessionIsBehindContract(gen1.ctx, created.sessionId)).toBe(true)

    // Restart: generation 2 shares the persisted binding store but holds no
    // sessions — the in-memory headless handle died with generation 1.
    const gen2 = composeHeadlessDeliveryDaemon({ store, machineId: asMachineId('restart-machine') })
    expect(sessionIsBehindContract(gen2.ctx, created.sessionId)).toBe(false)
    const accountId = 'native:codex:fp-test'
    const digest = createHash('sha256')
      .update(
        canonicalHeadlessContractFacts({
          prompt: 'hi again',
          turnId: 'turn-restart',
          sessionId: created.sessionId,
          accountId,
        }),
      )
      .digest('hex')
    const turn: Record<string, unknown> & {
      requestId: string
      turnId: string
      sessionId: SessionId
    } = {
      type: 'runtimeSendRequest',
      requestId: 'req-restart',
      turnId: 'turn-restart',
      sessionId: created.sessionId,
      text: 'hi again',
      origin: 'system',
      delivery: 'when-ready',
      accountId,
      requestDigest: digest,
    }
    runtimeHandlers.runtimeSendRequest(gen2.ctx, turn as never)
    await waitFor(
      () =>
        gen2.sent.some(
          (m) =>
            m.type === 'runtimeSendResult' &&
            (m as { requestId?: string }).requestId === 'req-restart',
        ),
      'generation 2 refusing the turn',
    )
    const firstReceipt = gen2.sent.find(
      (m) =>
        m.type === 'runtimeSendResult' && (m as { requestId?: string }).requestId === 'req-restart',
    ) as { receipt?: { outcome?: string; refusal?: { reason?: string; detail?: string } } }
    expect(firstReceipt.receipt).toMatchObject({
      outcome: 'refused',
      refusal: { reason: 'not_running', detail: 'session is not behind the runtime contract' },
    })

    // The reconnect heals it: drive the REAL attach chain (reconciler loop +
    // plane + HeadlessService) the way a daemon attach does. The loop must
    // route the never-bound row to re-establish (not rebind), while a resumed
    // row still rebinds its tail.
    const createdResumed = await h.registry.modules.sessions.headless.createHeadlessSession(
      h.registry.modules.superagentTurnsWriter,
      {
        agentKind: 'codex',
        cwd: '/r',
        ownerUserId: firstAdminMemberId(),
        accountId: asAccountId('native:codex:fp-test'),
      },
    )
    const row = h.registry.modules.sessions.headless.headlessSession(created.sessionId)
    const rowResumed = h.registry.modules.sessions.headless.headlessSession(
      createdResumed.sessionId,
    )
    if (!row || !rowResumed) throw new Error('headless rows missing')
    // A resumed live row, assigned the way production's bind does (the
    // persisted setter lands on the draft/store, not the live object).
    rowResumed.resume = { kind: harnessResumeKind('codex'), value: 'harness-resumed' }
    expect(rowResumed.resume?.value).toBe('harness-resumed')
    const plane = new SessionClientPlane({
      workspaceId: SELF_HOSTED_WORKSPACE_ID,
      headless: h.registry.modules.sessions.headless,
    } as unknown as SessionClientPlanePorts)
    const rebound: SessionId[] = []
    const reestablished: SessionId[] = []
    const directSends: ControlMessage[] = []
    const reconciler = new SessionMachineReconciler({
      sessions: () => [row, rowResumed],
      queuedMessageCounts: async () => new Map(),
      drainInbox: async () => {},
      triggerLakeSweep: async () => {},
      resetPriorities: () => {},
      pushPriorities: () => {},
      parkArchivedSession: async () => {},
      retireArchivedSurvivor: async () => {},
      reattachMessage: async () => {
        throw new Error('no headed probe expected for live headless rows')
      },
      toMachine: (_mid, msg) => void directSends.push(msg),
      applyHeldBind: async () => {},
      endUnheld: async () => {},
      rebindHeadless: (s) => {
        rebound.push(s.sessionId)
        plane.rebindHeadless(s)
      },
      reestablishHeadless: (s) => {
        reestablished.push(s.sessionId)
        plane.reestablishHeadless(s)
      },
      markVolatileSessionDirty: () => {},
      write: async () => {},
      broadcastSessions: () => {},
    })
    // ... and the resumed row rebound its tail instead of spawning. (Its
    // creation spawn predates the attach; only post-attach frames count.)
    const resumedSpawnsBefore = h.frames.filter(
      (m) => m.type === 'spawn' && m.sessionId === createdResumed.sessionId,
    ).length
    await reconciler.onAttached({ kind: 'machine', machine: h.host } as never)
    // Routing: the never-bound row re-establishes, the resumed row rebinds.
    expect(rebound).toEqual([createdResumed.sessionId])
    expect(reestablished).toEqual([created.sessionId])
    expect(directSends).toHaveLength(0)
    // Both arms are fire-and-forget (re-issued on every attach), so poll for
    // the frames rather than awaiting a promise that resolves before they land.
    await waitFor(
      () =>
        h.frames.filter((m) => m.type === 'spawn' && m.sessionId === created.sessionId).length ===
        2,
      'the attach re-sending the establish frame',
    )
    await waitFor(
      () => h.frames.some((m) => m.type === 'reattach' && m.sessionId === createdResumed.sessionId),
      'the attach rebinding the resumed tail',
    )
    // The re-sent establish frame — same session, same binding transition
    // (the daemon dedupes on it, so this is a re-establish, never a second
    // session). Without the attach wiring nothing is sent and the assertion
    // below fails red.
    const s2 = h.frames.find(
      (m) => m.type === 'spawn' && m.sessionId === created.sessionId && m !== s1,
    ) as Extract<ControlMessage, { type: 'spawn' }>
    expect(s2.requestedDriverId).toBe('headless')
    expect((s2.binding as { transitionId?: string } | undefined)?.transitionId).toBe(
      (s1.binding as { transitionId?: string }).transitionId,
    )
    // ... and the resumed row rebound its tail instead of spawning.
    const reattach = h.frames.find(
      (m) => m.type === 'reattach' && m.sessionId === createdResumed.sessionId,
    ) as Extract<ControlMessage, { type: 'reattach' }>
    expect(reattach.resume).toMatchObject({ value: 'harness-resumed' })
    expect(
      h.frames.filter((m) => m.type === 'spawn' && m.sessionId === createdResumed.sessionId),
    ).toHaveLength(resumedSpawnsBefore)

    // The re-sent frame re-establishes generation 2 through the real handler
    // (binding dedup path — the store already holds the spawn transition),
    // and the retried turn then delivers to the engine.
    sessionHandlers.spawn(gen2.ctx, s2 as never)
    await waitFor(
      () =>
        sessionIsBehindContract(gen2.ctx, created.sessionId) ||
        gen2.sent.some((m) => m.type === 'spawnError' && m.sessionId === created.sessionId),
      'generation 2 re-establishing the session',
    )
    const reError = gen2.sent.find(
      (m) => m.type === 'spawnError' && m.sessionId === created.sessionId,
    ) as { message?: string } | undefined
    expect(reError, `re-establish spawnError: ${reError?.message}`).toBeUndefined()
    expect(sessionIsBehindContract(gen2.ctx, created.sessionId)).toBe(true)
    runtimeHandlers.runtimeSendRequest(gen2.ctx, { ...turn, requestId: 'req-restart-2' } as never)
    await waitFor(
      () =>
        gen2.sent.some(
          (m) =>
            m.type === 'runtimeSendResult' &&
            (m as { requestId?: string }).requestId === 'req-restart-2',
        ),
      'generation 2 accepting the retried turn',
    )
    const secondReceipt = gen2.sent.find(
      (m) =>
        m.type === 'runtimeSendResult' &&
        (m as { requestId?: string }).requestId === 'req-restart-2',
    ) as { receipt?: { outcome?: string; refusal?: unknown } }
    expect(secondReceipt.receipt?.outcome).toBe('accepted')
    expect(gen2.turns.map((t) => t.turnId)).toContain('turn-restart')
  })

  it('the composer path and the superagent path resolve the same account for the same settings', async () => {
    const h = await onlineHarness()
    // Both roles name a claude login for a codex session, so the one shared
    // rule must fall back to codex's bare native id on both paths — resolved
    // to this machine's fingerprint downstream. The coding role seeds through
    // the instance blob, but the superagent role MUST be written per-user:
    // the superagent seeder pre-matches an empty role to a ready harness in
    // per-user rows, which shadow the blob — seeding only the blob would
    // leave the superagent path matched and the mismatch arm untested.
    const settings = await h.registry.sessionStore.settings.getSettings()
    await h.registry.sessionStore.settings.setSettings({
      ...settings,
      roles: {
        ...settings.roles,
        coding: { ...settings.roles.coding, accountId: asAccountId('native:claude-code:FP9') },
      },
    })
    const now = new Date().toISOString()
    const owner = firstAdminMemberId()
    for (const [path, value] of [
      ['roles.superagent.harness', 'claude-code'],
      ['roles.superagent.accountId', 'native:claude-code:FP9'],
    ] as const) {
      await seedRows(
        h.registry.sessionStore,
        async () =>
          await h.registry.sessionStore.settings.userPreferences.set(owner, path, value, now),
      )
    }
    const { sessionId: headedId } = await h.registry.modules.sessions.createSession({
      agentKind: 'codex',
      cwd: '/r',
    })
    await runStarted(h.registry, headedId)
    const ack = await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'hi',
      agentKind: 'codex',
    })
    const thread = await h.registry.sessionStore.superagent.getSuperagentThread('global')
    const headed = await h.registry.sessionStore.sessions.getSession(headedId)
    const headlessAccount = thread?.podiumSessionId
      ? (await h.registry.sessionStore.sessions.getSession(thread.podiumSessionId))?.accountId
      : undefined
    // Same settings, same harness, same machine: no credential on both paths
    // (credential management §9). The headed row records none; the headless
    // turn names the login the machine reports for codex, which is that same
    // "none". A fork in the selection rule would put a credential on one.
    expect(headed?.credentialId ?? null).toBeNull()
    expect(headed?.accountId ?? null).toBeNull()
    expect(headlessAccount).toBe('native:codex:FP1')
    expect(ack.podiumSessionId).toBe(thread?.podiumSessionId)
  })

  it('a thread bound to a pre-account headless row mints a fresh accounted session', async () => {
    // Rows minted before the account fix carry no account. Reusing one sends a
    // turn with no accountId, which the daemon refuses every time ("headless
    // result identity mismatch" in the chat) — the thread could never recover.
    const h = await onlineHarness()
    await h.sa.ensureSession(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
    })
    const legacy = await h.registry.modules.sessions.headless.createHeadlessSession(
      h.registry.modules.superagentTurnsWriter,
      {
        agentKind: 'codex',
        cwd: '/r',
        ownerUserId: firstAdminMemberId(),
      },
    )
    expect(
      h.registry.modules.sessions.headless.headlessSession(legacy.sessionId)?.accountId,
    ).toBeUndefined()
    await h.registry.sessionStore.superagent.updateSuperagentThreadBinding('global', {
      agentKind: 'codex',
      podiumSessionId: legacy.sessionId,
      harnessSessionId: 'harness-old',
    })

    const ack = await h.sa.sendTurn(h.registry.modules.superagentBridgeWriter, {
      ownerUserId: firstAdminMemberId(),
      threadId: asThreadId('global'),
      text: 'hello again',
      agentKind: 'codex',
    })
    expect(ack.podiumSessionId).not.toBe(legacy.sessionId)
    await waitFor(
      () =>
        h.frames.some(
          (m) =>
            (m.type === 'runtimeSendRequest' || m.type === 'runtimeDurableSendRequest') &&
            m.sessionId === ack.podiumSessionId,
        ),
      'the server emitting the turn on the fresh session',
    )
    const turn = h.frames.find(
      (m) =>
        (m.type === 'runtimeSendRequest' || m.type === 'runtimeDurableSendRequest') &&
        m.sessionId === ack.podiumSessionId,
    ) as unknown as { accountId?: string; resumeValue?: string }
    expect(turn.accountId).toBe('native:codex:FP1')
    // The harness conversation carries over: only the Podium row is replaced.
    expect(turn.resumeValue).toBe('harness-old')
  })

  it('the shared role rule keeps what the harness accepts and drops the rest', async () => {
    // The rule both paths call (legacyRoleDefault): another harness's login is
    // never spent silently, and an id the harness cannot take is no default.
    const store = await openTestStore(':memory:')
    try {
      const owner = asUserId('user:role-rule')
      const codexLogin = await store.credentials.insert({
        ownerUserId: owner,
        label: 'ChatGPT',
        type: 'openai.chatgpt-login',
        identity: { fingerprint: 'fp-a' },
      })
      await store.credentials.insert({
        ownerUserId: owner,
        label: 'Claude',
        type: 'anthropic.claude-login',
        identity: { fingerprint: 'fp-b' },
      })
      const openrouter = await store.credentials.insert({
        ownerUserId: owner,
        label: 'OpenRouter',
        type: 'openrouter.api-key',
        legacyKey: 'managed:openrouter',
      })
      const rule = (harness: 'codex' | 'opencode', id: string) =>
        legacyRoleDefault(store, harness, id, owner)
      expect(await rule('codex', 'native:codex:fp-a')).toBe(codexLogin.id)
      expect(await rule('codex', 'native:codex')).toBeNull()
      expect(await rule('codex', 'native:claude-code:fp-b')).toBeNull()
      expect(await rule('codex', 'managed:openrouter')).toBeNull()
      expect(await rule('opencode', 'managed:openrouter')).toBe(openrouter.id)
      expect(await rule('codex', '')).toBeNull()
      // A stored key the role names that is gone is refused, never replaced by a login.
      expect(await rule('codex', 'managed:openai')).toBe('missing')
    } finally {
      await store.close()
    }
  })
})
