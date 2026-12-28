import { asSessionId, firstAdminMemberId, type SessionId } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from '../../live/relay'
import { attachHostDaemon } from '../../test-support/host-daemon'
import { reportToServer } from '../../test-support/machine-reports'
import { expectReactionsSettle } from '../../test-support/reactions'
import { runEnded } from '../../test-support/session-run'

/**
 * The session-exit → lock auto-release seam: `session.exited`
 * must fire on EVERY real death path — daemon agentExit, killSession (which
 * deletes the row before the daemon's agentExit arrives), and spawnError —
 * and its committed session change schedules the lock reaction. Hibernation is
 * an intentional park and must keep the leases.
 */

const G = { cols: 80, rows: 24 }
/** Lock repo scope — independent of each session's workspace root. */
const REPO = '/repo'

const bind = (sessionId: SessionId, cwd: string) =>
  ({
    type: 'bind',
    sessionId,
    cmd: 'claude',
    cwd,
    agentKind: 'claude-code',
    geometry: G,
  }) as const

async function regWithDaemon() {
  const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
  await attachHostDaemon(reg, () => {}, { repos: [REPO] })
  return reg
}

/**
 * Live session at `cwd`. Multi-session queue tests MUST use distinct cwds:
 * POD-556 refuses co-located (shared-worktree) acquire/queue unless
 * `--allow-sibling`, and these cases pin death → release → advance — not the
 * sibling refuse path.
 */
async function liveSession(reg: SessionRegistry, cwd = `${REPO}/.worktrees/solo`): Promise<string> {
  const { sessionId } = await reg.live.sessions.createSession({
    agentKind: 'claude-code',
    cwd,
  })
  await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(sessionId, cwd))
  return sessionId
}

/** A lock command as the relay sends it: the caller's principal resolved in the store. */
const relayLockCommand = async (
  reg: SessionRegistry,
  caller: Parameters<SessionRegistry['services']['lockCommands']['dispatch']>[0],
  proc: string,
  input: unknown,
) =>
  await reg.services.lockCommands.dispatch(
    caller,
    proc,
    input,
    async () => await reg.live.sessions.principalFor(caller.capability),
  )

/** Acquire `name` as the given live session via the relay dispatcher. */
async function acquireAs(reg: SessionRegistry, sessionId: string, name: string): Promise<void> {
  const r = (await relayLockCommand(
    reg,
    {
      capability: {
        workspaceId: reg.workspaceId,
        role: 'worker',
        scope: { kind: 'none' },
        actorSessionId: asSessionId(sessionId),
        onBehalfOf: firstAdminMemberId(),
      },
    },
    'acquire',
    { repoPath: REPO, name },
  )) as { granted: boolean; lock: { holder: { sessionId: string | null } } }
  expect(r.granted).toBe(true)
  expect(r.lock.holder.sessionId).toBe(sessionId)
}

async function lockNames(reg: SessionRegistry): Promise<string[]> {
  await expectReactionsSettle(reg.sessionStore)
  return (await reg.services.locks.status({ repoPath: REPO })).map((l) => l.name)
}

describe('session.exited → lock auto-release wiring', () => {
  it('daemon agentExit releases the dead session locks and prunes its queue entries', async () => {
    const reg = await regWithDaemon()
    // Distinct workspaces: not co-located siblings (POD-556).
    const dying = await liveSession(reg, `${REPO}/.worktrees/dying`)
    const survivor = await liveSession(reg, `${REPO}/.worktrees/survivor`)
    await acquireAs(reg, dying, 'held-by-dying')
    await acquireAs(reg, survivor, 'held-by-survivor')
    // dying also queues behind the survivor's lock
    const q = (await relayLockCommand(
      reg,
      {
        capability: {
          workspaceId: reg.workspaceId,
          role: 'worker',
          scope: { kind: 'none' },
          actorSessionId: asSessionId(dying),
          onBehalfOf: firstAdminMemberId(),
        },
      },
      'acquire',
      { repoPath: REPO, name: 'held-by-survivor' },
    )) as { granted: boolean }
    expect(q.granted).toBe(false)

    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'agentExit',
      sessionId: asSessionId(dying),
      code: 0,
    })
    await vi.waitFor(async () => expect(await lockNames(reg)).toEqual(['held-by-survivor']))
    expect(
      (await reg.services.locks.status({ repoPath: REPO, name: 'held-by-survivor' }))[0]?.queue,
    ).toEqual([])
    await reg.dispose()
  })

  it('a shell that ends after its daemon restarted releases its lock (POD-9287)', async () => {
    const reg = await regWithDaemon()
    const cwd = `${REPO}/.worktrees/shell`
    const { sessionId } = await reg.live.sessions.createSession({ agentKind: 'shell', cwd })
    const machine = reg.sessionStore.hostMachine!.id
    await reg.gateway.routeDaemonFrame(machine, { ...bind(sessionId, cwd), agentKind: 'shell' })
    await runEnded(reg, sessionId)
    await acquireAs(reg, sessionId, 'held-by-shell')
    // The restarted daemon picked it up under a generation of its own and names it in the end.
    await reportToServer(reg, machine, 'sessionEnded', {
      sessionId,
      observerGeneration: 2,
      end: { kind: 'exited', code: 0 },
    })
    await vi.waitFor(async () => expect(await lockNames(reg)).toEqual([]))
    await reg.dispose()
  })

  it('killSession releases locks even though the row is deleted before agentExit (finding 1)', async () => {
    const reg = await regWithDaemon()
    const victim = await liveSession(reg)
    await acquireAs(reg, victim, 'merge:main')
    await reg.live.sessions.killSession(reg.live.sessions.serverWriter, {
      sessionId: asSessionId(victim),
    })
    await vi.waitFor(async () => expect(await lockNames(reg)).toEqual([]))
    await reg.dispose()
  })

  it('kill advances the queue to a live waiter (grant survives the kill)', async () => {
    const reg = await regWithDaemon()
    // Distinct workspaces so the waiter can enqueue without --allow-sibling.
    const victim = await liveSession(reg, `${REPO}/.worktrees/victim`)
    const waiter = await liveSession(reg, `${REPO}/.worktrees/waiter`)
    await acquireAs(reg, victim, 'merge:main')
    await relayLockCommand(
      reg,
      {
        capability: {
          workspaceId: reg.workspaceId,
          role: 'worker',
          scope: { kind: 'none' },
          actorSessionId: asSessionId(waiter),
          onBehalfOf: firstAdminMemberId(),
        },
      },
      'acquire',
      { repoPath: REPO, name: 'merge:main' },
    )
    await reg.live.sessions.killSession(reg.live.sessions.serverWriter, {
      sessionId: asSessionId(victim),
    })
    await vi.waitFor(async () => {
      await expectReactionsSettle(reg.sessionStore)
      const after = await reg.services.locks.status({ repoPath: REPO, name: 'merge:main' })
      expect(after[0]?.holder.sessionId).toBe(waiter)
    })
    await reg.dispose()
  })

  it('hibernation keeps the leases (intentional park, not a death)', async () => {
    const reg = await regWithDaemon()
    const parked = await liveSession(reg)
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'sessionResumeRef',
      sessionId: asSessionId(parked),
      resume: { kind: 'claude', value: 'conv-1' },
    })
    await acquireAs(reg, parked, 'merge:main')
    const r = await reg.live.sessions.hibernateSession({ sessionId: asSessionId(parked) })
    expect(r.ok).toBe(true)
    // The hibernate kill produces an agentExit like any death — still no release.
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'agentExit',
      sessionId: asSessionId(parked),
      code: 0,
    })
    expect(await lockNames(reg)).toEqual(['merge:main'])
    await reg.dispose()
  })

  it('spawnError releases locks too (status flips to exited without an agentExit round-trip)', async () => {
    const reg = await regWithDaemon()
    const doomed = await liveSession(reg)
    await acquireAs(reg, doomed, 'merge:main')
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'spawnError',
      sessionId: asSessionId(doomed),
      message: 'boom',
    })
    await vi.waitFor(async () => expect(await lockNames(reg)).toEqual([]))
    await reg.dispose()
  })
})
