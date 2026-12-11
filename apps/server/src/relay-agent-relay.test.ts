import type { SessionId } from '@podium/model'
import { asIssueId, asMachineId, asSessionId, firstAdminMemberId } from '@podium/model'
import { MACHINE_QUERY_KINDS, sessionTitleRule } from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from './relay'
import type { SessionStore } from './store'
import { attachHostDaemon, confirmingRetirement } from './test-support/host-daemon'
import { reportToServer } from './test-support/machine-reports'
import { openTestStore } from './test-support/open-test-store'
import { openParkCommands } from './test-support/park-commands'
import { nameSessionRow } from './test-support/session-name'

/**
 * The nudge's own opening sentence, taken from the source of truth rather than
 * pinned as a copy string [POD-743]. A bare `toContain('podium session title')`
 * cannot tell the NUDGE from a mere mention of the command: the delegation
 * guidance rides in every prime and legitimately contains that literal, which
 * made the negative assertions fire always and the positive one pass always.
 * seq only affects a later line, so 0 is a safe stand-in for the first.
 */
const TITLE_NUDGE = sessionTitleRule(0, []).split('\n')[0]

type RelayResult = Extract<ControlMessage, { type: 'agentRelayResult' }>

/** Attach the relaying machine's fake daemon. Like a real daemon it confirms
 *  every process retirement it is asked for (722704624), so a stop or close of
 *  a session it runs is not left waiting on an answer this fixture never sends. */
function attachRelayDaemon(
  registry: SessionRegistry,
  machineId: string,
  transport: (msg: ControlMessage) => void,
): Promise<void> {
  return registry.gateway.attachDaemon(
    machineId,
    confirmingRetirement(registry, machineId, transport),
  )
}

// Capture the agentRelayResult the registry sends back to a machine. attachDaemon registers
// a daemon's control-message send fn (confirmed in wsServer.ts); the relay reply routes to it.
function captureReply(registry: SessionRegistry, machineId: string): Promise<RelayResult> {
  return new Promise((resolve) => {
    attachRelayDaemon(registry, machineId, (msg) => {
      if (msg.type === 'agentRelayResult') resolve(msg)
    })
  })
}

// P1b-server: the server end of the daemon-relayed capability seam. A relayed agent op is run
// through the capability-scoped in-process command service (so the scope gate is enforced, not
// re-implemented), gated by an allowlist, with the capability minted from the session's cwd.
describe('server agent relay handler (P1b)', () => {
  const registries: SessionRegistry[] = []
  const machineId = 'm1'
  const repoPath = '/r'
  let registry: SessionRegistry
  let store: SessionStore
  let A: { id: string; title: string }
  let B: { id: string }
  let sA: string

  beforeEach(async () => {
    // Two machines with a checkout each, seeded through an injected store. Without
    // this the default fixture has a daemon SOCKET but no machines ROW, so a fleet
    // read comes back empty — and an empty array satisfies every per-row assertion
    // below without executing one of them. This seeding is what lets those fail.
    //
    // Both rows carry an OWNER, as every production machine row does: the
    // capability-scoped projection filters on `canSeeMachine`, so an ownerless
    // row is invisible to the resolved principal and `machines.reprobe` refuses.
    store = await openTestStore(':memory:')
    await store.machines.upsertMachine({
      id: machineId,
      name: 'ludovico',
      hostname: 'ludovico.local',
      tokenHash: 'hash-1',
      ownerUserId: firstAdminMemberId(),
      // The relaying machine runs the calling sessions, so it is assigned agent
      // execution and reports the fixture repo (2b803efb5 places a session only
      // on an assigned, attached daemon and an issue only under a reporting one).
      assignment: { server: false, agentExecution: true },
    })
    await store.machines.upsertMachine({
      id: 'm2',
      name: 'quiet-box',
      hostname: 'quiet-box.example.net',
      tokenHash: 'hash-2',
      ownerUserId: firstAdminMemberId(),
    })
    await store.repos.addRepo('/home/a/src/podium', asMachineId(machineId))
    await store.repos.addRepo('/home/b/src/podium', asMachineId('m2'))
    await store.repos.addRepo(repoPath, asMachineId(machineId))
    registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    registries.push(registry)
    await attachRelayDaemon(registry, machineId, () => {})
    // A is a subtree root with a worktree; a session runs INSIDE it → subtree cap rooted at A.
    // B is unrelated. (create + set worktreePath directly, as capabilityForSession's test does.)
    A = await registry.issues.crud.create(registry.issues.reports.store.serverWriter, {
      repoPath,
      title: 'epic root',
      startNow: false,
    })
    await registry.issues.crud.update(registry.issues.reports.store.serverWriter, A.id, {
      worktreePath: '/r/.worktrees/issue-1-a',
    })
    const wtA = (await registry.issues.reports.get(A.id))?.worktreePath as string
    B = await registry.issues.crud.create(registry.issues.reports.store.serverWriter, {
      repoPath,
      title: 'unrelated',
      startNow: false,
    })
    sA = (await registry.modules.sessions.createSession({ cwd: wtA, agentKind: 'shell' })).sessionId
  })

  afterEach(async () => {
    for (const r of registries.splice(0)) await r.dispose()
  })

  it('relays a scoped op through the capability gate (rejects a write outside the subtree)', async () => {
    const reply = captureReply(registry, machineId)
    registry.gateway.routeDaemonFrame(machineId, {
      type: 'agentRelayRequest',
      requestId: 'ir1',
      sessionId: asSessionId(sA),
      router: 'issues',
      proc: 'update',
      input: { id: B.id, patch: { brief: 'x' } },
    })
    const r = await reply
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/outside your subtree/)
  })

  /**
   * Self-reference nudge on the offer headline (POD-389). The rule ships in prime,
   * but prime is injected once per session and the headline is written at the far
   * end of a long one — so the reminder has to ride back on the write itself. It is
   * advisory: the offer is set either way, and a message that already says "this
   * issue" must come back silent (a nudge that cries wolf gets tuned out).
   */
  it('flags an offer headline that names the agent own issue, and stays silent otherwise', async () => {
    const ownRef = await registry.issues.reports.niceRef(
      (await registry.issues.reports.get(A.id)) as { repoPath: string; seq: number },
    )
    const setOffer = async (requestId: string, message: string) => {
      const reply = captureReply(registry, machineId)
      registry.gateway.routeDaemonFrame(machineId, {
        type: 'agentRelayRequest',
        requestId,
        sessionId: asSessionId(sA),
        router: 'offer',
        proc: 'set',
        input: { message, actions: [] },
      })
      return (await reply).result as { ok: boolean; notice?: string }
    }

    const flagged = await setOffer('ir-offer-selfref', `${ownRef} is ready for review`)
    expect(flagged.ok).toBe(true)
    expect(flagged.notice).toContain(ownRef)
    expect(flagged.notice).toContain('this issue')

    const clean = await setOffer('ir-offer-clean', 'Retry backoff is ready for review')
    expect(clean.ok).toBe(true)
    expect(clean.notice).toBeUndefined()
  })

  /**
   * Retire on close, in EITHER order (POD-1072). Closing sweeps standing offers
   * (POD-290), but agents overwhelmingly close and THEN post the closing offer —
   * arriving one beat after the sweep, where it stood forever and kept a finished
   * mission reading "needs you". The set is refused instead, and refused SOFTLY:
   * a closing report must not fail over its own last line.
   */
  it('refuses an offer once the calling session own issue is closed', async () => {
    const setOffer = async (requestId: string) => {
      const reply = captureReply(registry, machineId)
      registry.gateway.routeDaemonFrame(machineId, {
        type: 'agentRelayRequest',
        requestId,
        sessionId: asSessionId(sA),
        router: 'offer',
        proc: 'set',
        input: { message: 'Merged and closed — next?', actions: [] },
      })
      return await reply
    }
    const offerOf = async () =>
      (await registry.modules.sessions.listSessions(undefined, 'rpc')).find(
        (s) => s.sessionId === sA,
      )?.offer

    const before = await setOffer('ir-offer-open')
    expect((before.result as { retired?: boolean }).retired).toBeUndefined()
    expect((await offerOf())?.message).toBe('Merged and closed — next?')

    // The close sweep takes the standing offer with it (POD-290) …
    await registry.issues.crud.close(registry.issues.reports.store.serverWriter, A.id)
    expect(await offerOf()).toBeUndefined()

    // … and the one posted afterwards never lands at all.
    const after = await setOffer('ir-offer-closed')
    const result = after.result as { ok: boolean; retired?: boolean; notice?: string }
    expect(after.ok).toBe(true) // soft: the turn does not fail
    expect(result.retired).toBe(true)
    expect(result.notice).toContain('already closed')
    expect(await offerOf()).toBeUndefined()
  })

  /**
   * The seat (POD-6108, D5): a session below a coordinator may not put a decision
   * in front of the user. The refusal names the coordinator's issue and the mail
   * command to ask it with; the coordinator itself, with nobody above, may offer.
   */
  it('refuses an offer from a session below a coordinator and names where to ask', async () => {
    const child = await registry.issues.crud.create(registry.issues.reports.store.serverWriter, {
      repoPath,
      title: 'phase child',
      startNow: false,
      parentId: asIssueId(A.id),
    })
    await registry.issues.crud.update(registry.issues.reports.store.serverWriter, child.id, {
      worktreePath: '/r/.worktrees/issue-2-child',
    })
    const sChild = (
      await registry.modules.sessions.createSession({
        cwd: '/r/.worktrees/issue-2-child',
        agentKind: 'shell',
      })
    ).sessionId
    await registry.issues.crud.setCoordinator(
      registry.issues.reports.store.serverWriter,
      A.id,
      asSessionId(sA),
    )
    const ref = await registry.issues.reports.niceRef(
      (await registry.issues.reports.get(A.id)) as { repoPath: string; seq: number },
    )
    const setOffer = async (requestId: string, sessionId: string) => {
      const reply = captureReply(registry, machineId)
      registry.gateway.routeDaemonFrame(machineId, {
        type: 'agentRelayRequest',
        requestId,
        sessionId: asSessionId(sessionId),
        router: 'offer',
        proc: 'set',
        input: { message: 'Phase ready for review', actions: [] },
      })
      return await reply
    }

    const below = await setOffer('ir-offer-below', sChild)
    expect(below.ok).toBe(false)
    expect(below.error).toContain(`coordinator of ${ref}`)
    expect(below.error).toContain(
      `podium mail send --to ${ref} --body "…" --expect-response --outside-scope`,
    )

    const top = await setOffer('ir-offer-top', sA)
    expect(top.ok).toBe(true)
  })

  it('an agent merge through the relay runs as an effect record, as that agent (POD-6394)', async () => {
    const wf = registry.modules.issues.gitWorkflow
    const issue = await wf.projectionNow(A.id)
    const landed = vi.spyOn(wf, 'branchLanded').mockResolvedValue(false)
    const action = vi
      .spyOn(wf, 'action')
      .mockResolvedValue({ ok: true, output: 'Fast-forward', issue })
    try {
      const reply = captureReply(registry, machineId)
      registry.gateway.routeDaemonFrame(machineId, {
        type: 'agentRelayRequest',
        requestId: 'ir-merge',
        sessionId: asSessionId(sA),
        router: 'issues',
        proc: 'action',
        input: { id: A.id, kind: 'merge' },
      })
      const r = await reply
      expect(r.ok).toBe(true)
      expect(r.result).toMatchObject({ ok: true, output: 'Fast-forward' })
      const effectIds = (await store.sync.changesSince(0))
        .filter((row) => row.entity === 'effect')
        .map((row) => row.entityId)
      expect(new Set(effectIds).size).toBe(1)
      const record = await store.effects.get(effectIds[0] as string)
      expect(record?.status).toBe('succeeded')
      expect(record?.actor).toBe(`session:${sA}`)
      expect(record?.target).toEqual({ kind: 'issue', id: A.id })
    } finally {
      landed.mockRestore()
      action.mockRestore()
    }
  })

  it('override lets a scoped op write outside its subtree', async () => {
    const reply = captureReply(registry, machineId)
    registry.gateway.routeDaemonFrame(machineId, {
      type: 'agentRelayRequest',
      requestId: 'ir2',
      sessionId: asSessionId(sA),
      router: 'issues',
      proc: 'update',
      input: { id: B.id, patch: { brief: 'x' } },
      outsideScope: true,
    })
    expect((await reply).ok).toBe(true)
  })

  it('allows a same-issue child spawn and bounded await through the relay (#475)', async () => {
    // Placement resolves to the machine the issue's worktree is STAMPED with
    // (POD-2646), which for this injected store is its own host machine — not the
    // 'm1' row the fixture attaches its relay daemon to. A production host row
    // always has its daemon attached; without this the spawn refuses with
    // 'machine <host-uuid> is not reachable right now'. Attached HERE rather than
    // in beforeEach because a third live machine changes the fleet projections
    // the enumeration and quota tests in this file assert on.
    await attachHostDaemon(registry, () => {})
    const spawnReply = captureReply(registry, machineId)
    registry.gateway.routeDaemonFrame(machineId, {
      type: 'agentRelayRequest',
      requestId: 'ir-agent-spawn',
      sessionId: asSessionId(sA),
      router: 'messages',
      proc: 'spawnAgent',
      input: { issue: A.id, harness: 'shell', prompt: 'check the relay' },
    })
    const spawned = await spawnReply
    expect(spawned.ok).toBe(true)
    expect(spawned.result).toMatchObject({ ok: true, issueId: A.id })
    const childId = (spawned.result as { sessionId: SessionId }).sessionId
    expect(await registry.modules.sessions.listSessions(undefined, 'rpc')).toContainEqual(
      expect.objectContaining({
        sessionId: childId,
        issueId: A.id,
        spawnedBy: `session:${sA}`,
      }),
    )

    const awaitReply = captureReply(registry, machineId)
    registry.gateway.routeDaemonFrame(machineId, {
      type: 'agentRelayRequest',
      requestId: 'ir-agent-await',
      sessionId: asSessionId(sA),
      router: 'messages',
      proc: 'awaitAgent',
      input: { sessionId: childId, timeoutSeconds: 0 },
    })
    const awaited = await awaitReply
    expect(awaited.ok).toBe(true)
    expect(awaited.result).toMatchObject({ result: 'working' })
  })

  it('still scope-gates a relayed child spawn onto another issue (#475)', async () => {
    const reply = captureReply(registry, machineId)
    registry.gateway.routeDaemonFrame(machineId, {
      type: 'agentRelayRequest',
      requestId: 'ir-agent-spawn-scoped',
      sessionId: asSessionId(sA),
      router: 'messages',
      proc: 'spawnAgent',
      input: { issue: B.id, harness: 'shell', prompt: 'cross the boundary' },
    })
    const r = await reply
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/outside your subtree/)
  })

  it('rejects a non-allowlisted router', async () => {
    const reply = captureReply(registry, machineId)
    registry.gateway.routeDaemonFrame(machineId, {
      type: 'agentRelayRequest',
      requestId: 'ir3',
      sessionId: asSessionId(sA),
      router: 'sessions',
      proc: 'kill',
      input: { id: 'whatever' },
    })
    const r = await reply
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/not permitted via relay/)
  })

  /**
   * POD-1386 — an agent could not enumerate machines at all: the server had the
   * projection (`machines.list`, router.ts) but the relay refused to carry it, and
   * the missing CLI flag hid the missing allowlist entry. These pin the two
   * properties the new arm exists for.
   */
  describe('machines enumeration', () => {
    it('relays the machine projection an agent needs to choose a host', async () => {
      const reply = captureReply(registry, machineId)
      registry.gateway.routeDaemonFrame(machineId, {
        type: 'agentRelayRequest',
        requestId: 'ir-machines-list',
        sessionId: asSessionId(sA),
        router: 'machines',
        proc: 'list',
      })
      const result = await reply
      expect(result.ok).toBe(true)
      // Shape, not identity: the rows are whatever the machines table holds, and
      // the point is that every one carries what a placement decision reads —
      // liveness and this principal's `use` verdict. The scoping itself is pinned
      // where it can be watched refusing (command-plane.test.ts, three machines).
      const rows = result.result as { id: string; online: boolean; use?: string }[]
      expect(Array.isArray(rows)).toBe(true)
      expect(rows.length).toBeGreaterThan(0)
      for (const row of rows) {
        expect(typeof row.id).toBe('string')
        expect(typeof row.online).toBe('boolean')
        expect(row.use).toBe('granted')
      }
    })

    it('joins registered repos onto the machines this caller may USE', async () => {
      const reply = captureReply(registry, machineId)
      registry.gateway.routeDaemonFrame(machineId, {
        type: 'agentRelayRequest',
        requestId: 'ir-machines-fleet',
        sessionId: asSessionId(sA),
        router: 'machines',
        proc: 'listWithRepos',
      })
      const result = await reply
      expect(result.ok).toBe(true)
      const view = result.result as {
        machines: { id: string }[]
        repos: { machineId: string; path: string }[]
      }
      expect(view.machines.length).toBeGreaterThan(0)
      // Every repo row belongs to a machine present in the projection — the guard
      // against `repos.listDetailed`'s unscoped cross-machine disclosure.
      const visible = new Set(view.machines.map((machine) => machine.id))
      expect(view.repos.every((repo) => visible.has(repo.machineId))).toBe(true)
    })

    it('routes a capability-scoped re-probe to the selected machine query', async () => {
      const ask = vi
        .spyOn(registry.modules.machineQueries, 'ask')
        .mockResolvedValue({ changed: true })
      const reply = new Promise<RelayResult>((resolve) => {
        attachRelayDaemon(registry, machineId, (message) => {
          if (message.type === 'agentRelayResult') resolve(message)
        })
      })
      registry.gateway.routeDaemonFrame(machineId, {
        type: 'agentRelayRequest',
        requestId: 'ir-machines-reprobe',
        sessionId: asSessionId(sA),
        router: 'machines',
        proc: 'reprobe',
        input: { id: machineId },
      })
      await expect(reply).resolves.toMatchObject({ ok: true, result: { machineId, changed: true } })
      expect(ask).toHaveBeenCalledWith(
        expect.objectContaining({ kind: MACHINE_QUERY_KINDS.machineRefresh.kind }),
        machineId,
        { what: ['inventory'] },
        { member: expect.any(String) },
      )
    })

    it('still refuses every other machines proc', async () => {
      // The allowlist grants reach to two reads and the bounded re-probe, not
      // to the router: rename and revoke stay operator-side.
      for (const proc of ['rename', 'revoke', 'pairingCode']) {
        const reply = captureReply(registry, machineId)
        registry.gateway.routeDaemonFrame(machineId, {
          type: 'agentRelayRequest',
          requestId: `ir-machines-${proc}`,
          sessionId: asSessionId(sA),
          router: 'machines',
          proc,
          input: {},
        })
        const r = await reply
        expect(r.ok).toBe(false)
        expect(r.error).toMatch(/not permitted via relay/)
      }
    })
  })

  it('relays the read-only multi-machine quota summary used by the panel', async () => {
    const reply = captureReply(registry, machineId)
    await reportToServer(registry, machineId, 'machineQuota', {
      sampledAt: '2026-07-29T16:00:00.000Z',
      agents: [
        {
          agent: 'codex',
          status: 'ok',
          account: { email: 'codex@example.com', plan: 'plus' },
          windows: [
            {
              key: '5h',
              label: '5-hour',
              usedPercent: 37,
              resetsAt: '2026-07-29T18:00:00.000Z',
              windowMinutes: 300,
            },
          ],
          fetchedAt: '2026-07-29T16:00:00.000Z',
        },
      ],
    })
    registry.gateway.routeDaemonFrame(machineId, {
      type: 'agentRelayRequest',
      requestId: 'ir-quota-summary',
      sessionId: asSessionId(sA),
      router: 'quota',
      proc: 'summary',
    })

    const result = await reply
    expect(result.ok).toBe(true)
    expect(result.result).toEqual([
      expect.objectContaining({
        machineId,
        hostname: (await store.machines.getMachine(machineId))?.hostname,
        agents: [
          expect.objectContaining({
            agent: 'codex',
            status: 'ok',
            windows: [expect.objectContaining({ key: '5h', usedPercent: 37 })],
          }),
        ],
      }),
    ])
  })

  it('scope-gates direct messages to a session on another issue', async () => {
    const target = (
      await registry.modules.sessions.createSession({
        cwd: '/r/other',
        agentKind: 'shell',
        issueId: asIssueId(B.id),
      })
    ).sessionId
    const reply = captureReply(registry, machineId)
    registry.gateway.routeDaemonFrame(machineId, {
      type: 'agentRelayRequest',
      requestId: 'ir-send-scoped',
      sessionId: asSessionId(sA),
      router: 'sessions',
      proc: 'resumeAndSend',
      input: { sessionId: target, text: 'continue' },
    })
    const r = await reply
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/outside your subtree/)
  })

  it('delivers an explicitly overridden direct session message', async () => {
    const target = (
      await registry.modules.sessions.createSession({
        cwd: '/r/other',
        agentKind: 'shell',
        issueId: asIssueId(B.id),
      })
    ).sessionId
    const reply = captureReply(registry, machineId)
    registry.gateway.routeDaemonFrame(machineId, {
      type: 'agentRelayRequest',
      requestId: 'ir-send-override',
      sessionId: asSessionId(sA),
      router: 'sessions',
      proc: 'resumeAndSend',
      input: { sessionId: target, text: 'continue' },
      outsideScope: true,
    })
    const r = await reply
    expect(r.ok).toBe(true)
    expect(r.result).toMatchObject({ ok: true })
  })

  it('rejects a message to an ISSUELESS target session from a non-parent (#237)', async () => {
    // No issue to gate on must not mean no gate: only the operator or the
    // target's own parent (spawnedBy) may message an issueless session.
    const target = (
      await registry.modules.sessions.createSession({
        cwd: '/nowhere/unrelated',
        agentKind: 'shell',
      })
    ).sessionId
    const reply = captureReply(registry, machineId)
    registry.gateway.routeDaemonFrame(machineId, {
      type: 'agentRelayRequest',
      requestId: 'ir-issueless',
      sessionId: asSessionId(sA),
      router: 'sessions',
      proc: 'sendText',
      input: { sessionId: target, text: 'hi' },
      outsideScope: true, // scope-crossing confirmation never substitutes for the gate
    })
    const r = await reply
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/only its parent or the operator/)
  })

  it('lets the PARENT message its issueless child session (#237)', async () => {
    const target = (
      await registry.modules.sessions.createSession({
        cwd: '/nowhere/unrelated',
        agentKind: 'shell',
        spawnedBy: `session:${sA}`,
      })
    ).sessionId
    const reply = captureReply(registry, machineId)
    registry.gateway.routeDaemonFrame(machineId, {
      type: 'agentRelayRequest',
      requestId: 'ir-issueless-parent',
      sessionId: asSessionId(sA),
      router: 'sessions',
      proc: 'sendText',
      input: { sessionId: target, text: 'hi child' },
    })
    const r = await reply
    expect(r.ok).toBe(true)
  })

  it('rejects a prototype-key router without throwing (constructor)', async () => {
    // RELAY_ALLOWED is a plain object, so a router like 'constructor'/'__proto__'
    // would index an INHERITED value and blow up on `.has(...)` — the guard must
    // treat non-own keys as simply not-permitted, not a confusing TypeError.
    const reply = captureReply(registry, machineId)
    registry.gateway.routeDaemonFrame(machineId, {
      type: 'agentRelayRequest',
      requestId: 'ir5',
      sessionId: asSessionId(sA),
      router: 'constructor',
      proc: 'x',
      input: {},
    })
    const r = await reply
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/not permitted via relay/)
    expect(r.error).not.toMatch(/is not a function/)
  })

  it('relays prime bound to the session capability', async () => {
    const reply = captureReply(registry, machineId)
    registry.gateway.routeDaemonFrame(machineId, {
      type: 'agentRelayRequest',
      requestId: 'ir4',
      sessionId: asSessionId(sA),
      router: 'issues',
      proc: 'prime',
      input: { repoPath },
    })
    const r = await reply
    expect(r.ok).toBe(true)
    expect(String(r.result)).toContain(A.title)
  })
})

// sessions.stop authz + after-reply self-kill
describe('sessions.stop relay authz', () => {
  const registries: SessionRegistry[] = []
  let machineId: string
  const repoPath = '/r'
  let registry: SessionRegistry
  let A: { id: string }
  let B: { id: string }
  let sA: string
  let wtA: string

  beforeEach(async () => {
    registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    machineId = registry.sessionStore.hostMachine!.id
    registries.push(registry)
    // The host runs the sessions and reports the repo their issues sit under.
    await attachHostDaemon(registry, () => {}, { repos: ['/r'] })
    A = await registry.issues.crud.create(registry.issues.reports.store.serverWriter, {
      repoPath,
      title: 'stop root',
      startNow: false,
    })
    await registry.issues.crud.update(registry.issues.reports.store.serverWriter, A.id, {
      worktreePath: '/r/.worktrees/issue-stop-a',
    })
    wtA = (await registry.issues.reports.get(A.id))?.worktreePath as string
    B = await registry.issues.crud.create(registry.issues.reports.store.serverWriter, {
      repoPath,
      title: 'unrelated stop',
      startNow: false,
    })
    await registry.issues.crud.update(registry.issues.reports.store.serverWriter, B.id, {
      worktreePath: '/r/.worktrees/issue-stop-b',
    })
    sA = (
      await registry.modules.sessions.createSession({
        cwd: wtA,
        agentKind: 'shell',
        issueId: asIssueId(A.id),
      })
    ).sessionId
    // stop free/unsaved paths call rpc.repoOp — stub clean so tests stay hermetic.
    const rpc = (
      registry.modules.sessions as unknown as {
        rpc: {
          repoOp: (
            op: string,
            cwd: string,
            args?: Record<string, string>,
            machineId?: string,
          ) => Promise<{ ok: boolean; output: string }>
        }
      }
    ).rpc
    rpc.repoOp = async () => ({ ok: true, output: '## clean\n' })
  })

  afterEach(async () => {
    for (const r of registries.splice(0)) await r.dispose()
  })

  it('self-stop is free and reports deferredKill for after-reply arming', async () => {
    attachRelayDaemon(registry, machineId, () => {})
    await registry.gateway.routeDaemonFrame(machineId, {
      type: 'bind',
      sessionId: asSessionId(sA),
      cmd: 'sh',
      cwd: wtA,
      agentKind: 'shell',
      geometry: { cols: 80, rows: 24 },
    })
    const reply = captureReply(registry, machineId)
    registry.gateway.routeDaemonFrame(machineId, {
      type: 'agentRelayRequest',
      requestId: 'stop-self',
      sessionId: asSessionId(sA),
      router: 'sessions',
      proc: 'stop',
      input: {},
    })
    const r = await reply
    expect(r.ok).toBe(true)
    // The wish is written and marked; the controller stops the session only once this
    // agentRelayResult is sent (`finishSelfStop`, POD-8158 D).
    expect(r.result).toMatchObject({ ok: true, deferredKill: true })
    let status: string | undefined
    for (let i = 0; i < 200 && status !== 'hibernated' && status !== 'exited'; i++) {
      status = (await registry.sessionStore.sessions.getSession(asSessionId(sA)))?.status
      if (status === 'live') await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(status).toMatch(/hibernated|exited/)
  })

  /**
   * Every frame on the relay's machine and on the session's own, in one order,
   * resolved with the relay's answer to `requestId` (POD-6422).
   */
  const recordUntilReply = async (sessionId: string) => {
    // The session is live on the relay's machine, as an agent calling it is.
    await attachRelayDaemon(registry, machineId, () => {})
    await registry.gateway.routeDaemonFrame(machineId, {
      type: 'bind',
      sessionId: asSessionId(sessionId),
      cmd: 'sh',
      cwd: wtA,
      agentKind: 'shell',
      geometry: { cols: 80, rows: 24 },
    })
    const sessionMachine = String(
      (await registry.modules.sessions.sessionById(asSessionId(sessionId)))?.machineId,
    )
    const frames: ControlMessage[] = []
    let replyAt = -1
    const reply = new Promise<RelayResult>((resolve) => {
      void attachRelayDaemon(registry, machineId, (msg) => {
        frames.push(msg)
        if (msg.type === 'agentRelayResult') {
          replyAt = frames.length - 1
          resolve(msg)
        }
      })
    })
    if (sessionMachine !== machineId) {
      await attachRelayDaemon(registry, sessionMachine, (msg) => frames.push(msg))
    }
    const retiredAt = () =>
      frames.findIndex(
        (m) =>
          (m.type === 'runtimeLifecycleRequest' || m.type === 'kill') && m.sessionId === sessionId,
      )
    return {
      frames,
      reply,
      replyAt: () => replyAt,
      retiredAt,
      machine: asMachineId(sessionMachine),
    }
  }

  it('a self-stop is its own desired state: marked before the reply, stopped only after it (POD-6422, POD-8158)', async () => {
    const entry = vi.spyOn(registry.modules.syncWrite, 'submitDetailed')
    const service = vi.spyOn(registry.modules.issueSessionLifecycle, 'stopSession')
    const seen = await recordUntilReply(sA)
    registry.gateway.routeDaemonFrame(machineId, {
      type: 'agentRelayRequest',
      requestId: 'stop-self-desired',
      sessionId: asSessionId(sA),
      router: 'sessions',
      proc: 'stop',
      input: {},
    })
    const r = await seen.reply
    expect(r.ok).toBe(true)
    expect(r.result).toMatchObject({ ok: true, deferredKill: true })
    // Written as the agent, on its own session; acted on by the controller.
    const edit = entry.mock.calls.find(([env]) => env.command === 'records.session.edit')
    expect(edit?.[0].input).toMatchObject({ id: sA, patch: { desired: 'stopped' } })
    expect(edit?.[1]).toMatchObject({ kind: 'agent', agentSessionId: sA })
    expect(
      (await registry.modules.sessions.desiredStateOf(asSessionId(sA)))?.lifecycle,
    ).toMatchObject({ desired: 'stopped', byAgent: sA })
    // Nothing reached the process before the answer; the after-reply hook hands the revision to
    // the controller, whose stop stores its one park command (POD-7756), and no stop request or
    // kill frame travels the link.
    expect(seen.replyAt()).toBeGreaterThanOrEqual(0)
    let parks: string[] = []
    for (let i = 0; i < 200 && parks.length === 0; i++) {
      parks = await openParkCommands(registry.sessionStore, asSessionId(sA), seen.machine)
      if (parks.length === 0) await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(parks).toHaveLength(1)
    expect(seen.retiredAt()).toBe(-1)
    expect(service).toHaveBeenCalledTimes(1)
    expect(service.mock.calls[0]?.[0]).toMatchObject({
      sessionId: sA,
      askedBy: { actor: `session:${sA}` },
    })
    expect(service.mock.calls[0]?.[0]).not.toHaveProperty('selfStop')
  })

  it('a self-stop whose reply is slow is never stopped before it: 20 of 20 (POD-8158 D)', async () => {
    const controller = registry.modules.sessionLifecycleController
    const finish = controller.finishSelfStop.bind(controller)
    // The after-reply hook runs 200 ms late, as a reply that takes that long to go out: the
    // wish's nudge and every pass in between must leave the marked revision alone.
    vi.spyOn(controller, 'finishSelfStop').mockImplementation(async (id) => {
      await new Promise((resolve) => setTimeout(resolve, 200))
      return await finish(id)
    })
    await attachRelayDaemon(registry, machineId, () => {})
    for (let run = 0; run < 20; run++) {
      const self = (
        await registry.modules.sessions.createSession({
          cwd: wtA,
          agentKind: 'shell',
          issueId: asIssueId(A.id),
        })
      ).sessionId
      await registry.gateway.routeDaemonFrame(machineId, {
        type: 'bind',
        sessionId: asSessionId(self),
        cmd: 'sh',
        cwd: wtA,
        agentKind: 'shell',
        geometry: { cols: 80, rows: 24 },
      })
      const reply = captureReply(registry, machineId)
      registry.gateway.routeDaemonFrame(machineId, {
        type: 'agentRelayRequest',
        requestId: `stop-self-slow-${run}`,
        sessionId: asSessionId(self),
        router: 'sessions',
        proc: 'stop',
        input: {},
      })
      const r = await reply
      expect(r.result).toMatchObject({ ok: true, deferredKill: true })
      const machine = asMachineId(
        String((await registry.modules.sessions.sessionById(asSessionId(self)))?.machineId),
      )
      // Within the hook's delay: written, not acted on.
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(await openParkCommands(registry.sessionStore, asSessionId(self), machine)).toEqual([])
      expect((await registry.sessionStore.sessions.getSession(asSessionId(self)))?.status).toBe(
        'live',
      )
      let parks: string[] = []
      for (let i = 0; i < 200 && parks.length === 0; i++) {
        parks = await openParkCommands(registry.sessionStore, asSessionId(self), machine)
        if (parks.length === 0) await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(parks).toHaveLength(1)
    }
  }, 60_000)

  it('a self-stop over unsaved work succeeds and leaves removal to the machine (POD-8069)', async () => {
    const rpc = (
      registry.modules.sessions as unknown as {
        rpc: { repoOp: (...args: unknown[]) => Promise<{ ok: boolean; output: string }> }
      }
    ).rpc
    rpc.repoOp = async () => ({ ok: true, output: '## issue-stop-a\n M src/a.ts\n' })
    const seen = await recordUntilReply(sA)
    const before = (await registry.modules.sessions.sessionById(asSessionId(sA)))?.status
    expect(before).toBe('live')
    registry.gateway.routeDaemonFrame(machineId, {
      type: 'agentRelayRequest',
      requestId: 'stop-self-dirty',
      sessionId: asSessionId(sA),
      router: 'sessions',
      proc: 'stop',
      input: {},
    })
    const r = await seen.reply
    expect(r.ok).toBe(true)
    expect(r.result).toMatchObject({ ok: true, deferredKill: true })
    let lifecycle = (await registry.modules.sessions.desiredStateOf(asSessionId(sA)))?.lifecycle
    for (let i = 0; i < 200 && lifecycle && lifecycle.observedRevision < lifecycle.revision; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      lifecycle = (await registry.modules.sessions.desiredStateOf(asSessionId(sA)))?.lifecycle
    }
    expect(lifecycle?.observedRevision).toBe(lifecycle?.revision)
    expect(lifecycle?.failure).toBeNull()
  })

  it('a peer stop is the sibling’s desired state, written by the agent; never a direct stop (POD-6422)', async () => {
    // The machine's link is held here: the link holder acts on the wish (POD-8158).
    attachRelayDaemon(registry, machineId, () => {})
    const sibling = (
      await registry.modules.sessions.createSession({
        cwd: wtA,
        agentKind: 'shell',
        issueId: asIssueId(A.id),
      })
    ).sessionId
    const entry = vi.spyOn(registry.modules.syncWrite, 'submitDetailed')
    const service = vi.spyOn(registry.modules.issueSessionLifecycle, 'stopSession')
    const reply = captureReply(registry, machineId)
    registry.gateway.routeDaemonFrame(machineId, {
      type: 'agentRelayRequest',
      requestId: 'stop-peer-desired',
      sessionId: asSessionId(sA),
      router: 'sessions',
      proc: 'stop',
      input: { sessionId: sibling },
    })
    const r = await reply
    expect(r.ok).toBe(true)
    expect(r.result).not.toHaveProperty('deferredKill', true)
    const edit = entry.mock.calls.find(([env]) => env.command === 'records.session.edit')
    expect(edit?.[0].input).toMatchObject({ id: sibling, patch: { desired: 'stopped' } })
    expect((await registry.modules.sessions.desiredStateOf(sibling))?.lifecycle).toMatchObject({
      desired: 'stopped',
      byAgent: sA,
    })
    await vi.waitFor(() => expect(service).toHaveBeenCalledTimes(1))
    expect(service.mock.calls[0]?.[0]).not.toHaveProperty('selfStop')
    await vi.waitFor(async () =>
      expect((await registry.sessionStore.sessions.getSession(sibling))?.status).toMatch(
        /hibernated|exited/,
      ),
    )
  })

  it('issues.stop stores the sibling parks and defers its own park until after the reply', async () => {
    attachRelayDaemon(registry, machineId, () => {})
    await registry.gateway.routeDaemonFrame(machineId, {
      type: 'bind',
      sessionId: asSessionId(sA),
      cmd: 'sh',
      cwd: wtA,
      agentKind: 'shell',
      geometry: { cols: 80, rows: 24 },
    })
    const sibling = (
      await registry.modules.sessions.createSession({
        cwd: wtA,
        agentKind: 'shell',
        issueId: asIssueId(A.id),
      })
    ).sessionId
    const entry = vi.spyOn(registry.modules.syncWrite, 'submitDetailed')
    const service = vi.spyOn(registry.modules.issueSessionLifecycle, 'stopIssue')
    const statusOf = async (id: string) =>
      (await registry.sessionStore.sessions.getSession(id as SessionId))?.status
    const reply = captureReply(registry, machineId)
    registry.gateway.routeDaemonFrame(machineId, {
      type: 'agentRelayRequest',
      requestId: 'issue-stop-self',
      sessionId: asSessionId(sA),
      router: 'issues',
      proc: 'stop',
      input: { id: A.id },
    })
    const r = await reply
    expect(r.ok).toBe(true)
    expect(r.result).toMatchObject({ ok: true, deferredKill: true })
    expect(service).toHaveBeenCalledWith(
      expect.objectContaining({ issueId: A.id, callerSessionId: sA }),
    )
    expect(await statusOf(sibling)).toMatch(/hibernated|exited/)
    expect(entry.mock.calls.some(([env]) => env.command === 'effects.create')).toBe(true)
    await vi.waitFor(async () =>
      expect(await openParkCommands(registry.sessionStore, asSessionId(sA))).toHaveLength(1),
    )
    expect(await openParkCommands(registry.sessionStore, sibling)).toHaveLength(1)
    expect(await statusOf(sA)).toMatch(/hibernated|exited/)
  })

  it('same-issue sibling stop is free (no outside-scope)', async () => {
    const sibling = (
      await registry.modules.sessions.createSession({
        cwd: wtA,
        agentKind: 'shell',
        issueId: asIssueId(A.id),
      })
    ).sessionId
    const reply = captureReply(registry, machineId)
    registry.gateway.routeDaemonFrame(machineId, {
      type: 'agentRelayRequest',
      requestId: 'stop-sib',
      sessionId: asSessionId(sA),
      router: 'sessions',
      proc: 'stop',
      input: { sessionId: sibling },
    })
    const r = await reply
    expect(r.ok).toBe(true)
  })

  it('unrelated issue session stop is rejected without --outside-scope', async () => {
    const wtB = (await registry.issues.reports.get(B.id))?.worktreePath as string
    const target = (
      await registry.modules.sessions.createSession({
        cwd: wtB,
        agentKind: 'shell',
        issueId: asIssueId(B.id),
      })
    ).sessionId
    const reply = captureReply(registry, machineId)
    registry.gateway.routeDaemonFrame(machineId, {
      type: 'agentRelayRequest',
      requestId: 'stop-out',
      sessionId: asSessionId(sA),
      router: 'sessions',
      proc: 'stop',
      input: { sessionId: target },
    })
    const r = await reply
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/outside your subtree/)
  })

  it('unrelated issue session stop succeeds with --outside-scope', async () => {
    const wtB = (await registry.issues.reports.get(B.id))?.worktreePath as string
    const target = (
      await registry.modules.sessions.createSession({
        cwd: wtB,
        agentKind: 'shell',
        issueId: asIssueId(B.id),
      })
    ).sessionId
    const reply = captureReply(registry, machineId)
    registry.gateway.routeDaemonFrame(machineId, {
      type: 'agentRelayRequest',
      requestId: 'stop-out-ok',
      sessionId: asSessionId(sA),
      router: 'sessions',
      proc: 'stop',
      input: { sessionId: target },
      outsideScope: true,
    })
    expect((await reply).ok).toBe(true)
  })

  it('issueless unrelated stop needs --outside-scope; succeeds with it', async () => {
    const target = (
      await registry.modules.sessions.createSession({
        cwd: '/nowhere',
        agentKind: 'shell',
      })
    ).sessionId
    const blocked = captureReply(registry, machineId)
    registry.gateway.routeDaemonFrame(machineId, {
      type: 'agentRelayRequest',
      requestId: 'stop-issueless-block',
      sessionId: asSessionId(sA),
      router: 'sessions',
      proc: 'stop',
      input: { sessionId: target },
    })
    const blockedR = await blocked
    expect(blockedR.ok).toBe(false)
    expect(blockedR.error).toMatch(/outside-scope/)

    const allowed = captureReply(registry, machineId)
    registry.gateway.routeDaemonFrame(machineId, {
      type: 'agentRelayRequest',
      requestId: 'stop-issueless-ok',
      sessionId: asSessionId(sA),
      router: 'sessions',
      proc: 'stop',
      input: { sessionId: target },
      outsideScope: true,
    })
    expect((await allowed).ok).toBe(true)
  })
})

// #490 — the agent names its OWN session. The `name` slot is shared with the human,
// so the whole feature turns on one rule: a name the USER set is sovereign and an
// agent can never overwrite it. The rest is convenience.
describe('sessions.title — an agent names its own session (#490)', () => {
  const registries: SessionRegistry[] = []
  let machineId: string
  const repoPath = '/r'
  let registry: SessionRegistry
  let A: { id: string; seq: number; title: string }
  let sA: string
  let sB: string
  let requestSeq = 0

  /** One relayed call from session `sessionId`, resolved to its reply. */
  const relay = async (
    sessionId: SessionId,
    router: string,
    proc: string,
    input: unknown,
  ): Promise<RelayResult> => {
    // Keep the reply pending until the request below has been dispatched.
    const reply = captureReply(registry, machineId)
    registry.gateway.routeDaemonFrame(machineId, {
      type: 'agentRelayRequest',
      requestId: `t${++requestSeq}`,
      sessionId,
      router,
      proc,
      input,
    })
    return reply
  }

  const nameOf = async (sessionId: SessionId): Promise<string | undefined> =>
    (await registry.modules.sessions.listSessions(undefined, 'rpc')).find(
      (s) => s.sessionId === sessionId,
    )?.name

  beforeEach(async () => {
    registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    machineId = registry.sessionStore.hostMachine!.id
    registries.push(registry)
    // The host runs the sessions and reports the repo their issues sit under.
    await attachHostDaemon(registry, () => {}, { repos: ['/r'] })
    A = (await registry.issues.crud.create(registry.issues.reports.store.serverWriter, {
      repoPath,
      title: 'Agent relay epic',
      startNow: false,
    })) as typeof A
    await registry.issues.crud.update(registry.issues.reports.store.serverWriter, A.id, {
      worktreePath: '/r/.worktrees/issue-1-a',
    })
    const wtA = (await registry.issues.reports.get(A.id))?.worktreePath as string
    // Two sessions on the SAME issue — siblings in the sidebar, which is exactly the
    // situation a session title has to disambiguate.
    sA = (await registry.modules.sessions.createSession({ cwd: wtA, agentKind: 'shell' })).sessionId
    sB = (await registry.modules.sessions.createSession({ cwd: wtA, agentKind: 'shell' })).sessionId
  })

  afterEach(async () => {
    for (const r of registries.splice(0)) await r.dispose()
  })

  it('names the calling session, and may re-title itself as the work clarifies', async () => {
    const first = await relay(asSessionId(sA), 'sessions', 'title', {
      name: 'Migration runner backfill',
    })
    expect(first.ok).toBe(true)
    expect(first.result).toMatchObject({ ok: true, name: 'Migration runner backfill' })
    expect(await nameOf(asSessionId(sA))).toBe('Migration runner backfill')

    // Its OWN earlier name is not sovereign — an agent re-titles itself freely.
    const second = await relay(asSessionId(sA), 'sessions', 'title', {
      name: 'Session name source column',
    })
    expect(second.ok).toBe(true)
    expect(await nameOf(asSessionId(sA))).toBe('Session name source column')
    // And it never touched its sibling.
    expect(await nameOf(asSessionId(sB))).toBeUndefined()
  })

  it('REFUSES to overwrite a name the user set — with a reason, not a throw', async () => {
    await nameSessionRow(registry, {
      sessionId: asSessionId(sA),
      name: 'Mike’s pet session',
    })

    const r = await relay(asSessionId(sA), 'sessions', 'title', {
      name: 'Something the agent prefers',
    })
    // The relay call SUCCEEDS (no exception on the wire); the refusal is in the result,
    // so the agent reads it and carries on rather than treating it as a crash.
    expect(r.ok).toBe(true)
    expect(r.result).toMatchObject({ ok: false })
    expect((r.result as { reason: string }).reason).toMatch(/named by the user/i)
    expect(await nameOf(asSessionId(sA))).toBe('Mike’s pet session')
  })

  it('targets the CALLER — an input sessionId cannot redirect it at a neighbour', async () => {
    const r = await relay(asSessionId(sA), 'sessions', 'title', { sessionId: sB, name: 'Hijacked' })
    expect(r.ok).toBe(true)
    expect(await nameOf(asSessionId(sA))).toBe('Hijacked')
    expect(await nameOf(asSessionId(sB))).toBeUndefined()
  })

  it('rejects an empty title', async () => {
    const r = await relay(asSessionId(sA), 'sessions', 'title', { name: '   ' })
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/name is required/)
  })

  it('primes an UNNAMED session to title itself, listing its siblings', async () => {
    await nameSessionRow(registry, {
      sessionId: asSessionId(sB),
      name: 'Merge lock lease expiry',
    })

    const r = await relay(asSessionId(sA), 'issues', 'prime', { repoPath })
    expect(r.ok).toBe(true)
    const prime = String(r.result)
    expect(prime).toContain('This session has no name')
    expect(prime).toContain(`under #${A.seq}`)
    // The sibling's display name is quoted so the agent can avoid duplicating it.
    expect(prime).toContain('Merge lock lease expiry')
  })

  it('primes a session on a prompt-titled real issue to retitle the issue', async () => {
    await registry.issues.crud.update(registry.issues.reports.store.serverWriter, A.id, {
      title: 'Please investigate why task naming stopped working correctly',
    })

    const prime = String((await relay(asSessionId(sA), 'issues', 'prime', { repoPath })).result)
    expect(prime).toContain("This issue's title violates the 3–5 word rule")
    expect(prime).toContain(`podium issue update --id ${A.seq} --title "…"`)
  })

  it('says nothing about titles once the session HAS a name', async () => {
    await nameSessionRow(registry, {
      sessionId: asSessionId(sA),
      name: 'Already named',
    })

    const prime = String((await relay(asSessionId(sA), 'issues', 'prime', { repoPath })).result)
    expect(prime).not.toContain('This session has no name')
    // The issue prime itself is unaffected.
    expect(prime).toContain(A.title)
  })

  it('says nothing about titles when the session has no issue to sit under', async () => {
    const loose = (
      await registry.modules.sessions.createSession({
        cwd: '/elsewhere',
        agentKind: 'shell',
      })
    ).sessionId
    const prime = String((await relay(loose, 'issues', 'prime', { repoPath })).result)
    expect(prime).not.toContain('This session has no name')
  })
})

// Agent action offer: `podium offer` set/clear, relayed from the
// CALLING session, mirroring the sessions.title target-binding.
describe('offer.set / offer.clear — an agent offers the user next actions', () => {
  const registries: SessionRegistry[] = []
  let machineId: string
  let registry: SessionRegistry
  let sA: string
  let sB: string
  let requestSeq = 0

  const relay = async (
    sessionId: SessionId,
    router: string,
    proc: string,
    input: unknown,
  ): Promise<RelayResult> => {
    // Keep the reply pending until the request below has been dispatched.
    const reply = captureReply(registry, machineId)
    registry.gateway.routeDaemonFrame(machineId, {
      type: 'agentRelayRequest',
      requestId: `o${++requestSeq}`,
      sessionId,
      router,
      proc,
      input,
    })
    return reply
  }

  const offerOf = async (sessionId: SessionId) =>
    (await registry.modules.sessions.listSessions(undefined, 'rpc')).find(
      (s) => s.sessionId === sessionId,
    )?.offer

  beforeEach(async () => {
    registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    machineId = registry.sessionStore.hostMachine!.id
    registries.push(registry)
    // The host runs the sessions and reports the repo their issues sit under.
    await attachHostDaemon(registry, () => {}, { repos: ['/r'] })
    sA = (await registry.modules.sessions.createSession({ cwd: '/r', agentKind: 'shell' }))
      .sessionId
    sB = (await registry.modules.sessions.createSession({ cwd: '/r', agentKind: 'shell' }))
      .sessionId
  })
  afterEach(async () => {
    for (const r of registries.splice(0)) await r.dispose()
  })

  it('sets an offer on the calling session and clears it', async () => {
    const set = await relay(asSessionId(sA), 'offer', 'set', {
      message: 'Tests are red on main',
      actions: [{ label: 'Fix them', prompt: 'Please fix the failing tests' }],
    })
    expect(set.ok).toBe(true)
    expect(set.result).toMatchObject({ ok: true })
    expect((await offerOf(asSessionId(sA)))?.message).toBe('Tests are red on main')
    expect(await offerOf(asSessionId(sB))).toBeUndefined() // never touches a neighbour

    const clear = await relay(asSessionId(sA), 'offer', 'clear', {})
    expect(clear.ok).toBe(true)
    expect(await offerOf(asSessionId(sA))).toBeUndefined()
  })

  it('rejects an empty message and an action missing its prompt', async () => {
    const noMsg = await relay(asSessionId(sA), 'offer', 'set', { message: '  ', actions: [] })
    expect(noMsg.ok).toBe(false)
    expect(noMsg.error).toMatch(/message must contain/)

    const badAction = await relay(asSessionId(sA), 'offer', 'set', {
      message: 'ok',
      actions: [{ label: 'Go' }],
    })
    expect(badAction.ok).toBe(false)
    expect(badAction.error).toMatch(/prompt must contain/)
  })

  it('rejects an unknown proc on the offer router', async () => {
    const r = await relay(asSessionId(sA), 'offer', 'bogus', {})
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/not permitted via relay/)
  })
})
