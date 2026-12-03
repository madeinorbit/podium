/**
 * THE SESSIONS A DAEMON HOLDS, APPLIED BY THE SERVER (POD-7684; ADR 15 D2).
 *
 * After a connect the daemon names every session it holds, once, and the reconciler applies
 * that list in one pass: a listed running session is bound, a running row the list does not
 * name is ended as lost, a recovering one is left alone, an unknown one is only logged, and the
 * labels alive on the machine with no held session get the two census repairs. A connect itself
 * orders nothing per session. These tests pin the promises the per-session reattach probes kept
 * before (the probe order, the owed credential, the refusal hold), on the list.
 */
import { asCredentialId, asMachineId, asSessionId, asUserId, type SessionId } from '@podium/model'
import { asCapabilityRef, asDeviceId, type MachinePrincipal } from '@podium/protocol'
import type {
  ControlMessage,
  HeldSessionEntry,
  MachineSessionsHeldMessage,
} from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import {
  type HeldBind,
  LOST_REASON,
  MACHINE_USE_DENIED,
  type MachineReconcilerPorts,
  SessionMachineReconciler,
} from './machine-reconciler'
import { Session } from './session'

const machine = asMachineId('held-machine')
const other = asMachineId('held-other-machine')
const CREDENTIAL = asCredentialId('cred_00000000-0000-4000-8000-000000007684')
const principal: MachinePrincipal = {
  kind: 'machine',
  machine,
  device: asDeviceId('held-device'),
  capability: asCapabilityRef('held-capability'),
}
const REQUEST = 'request-1'

type Status = 'live' | 'starting' | 'exited' | 'hibernated'

function session(
  name: string,
  status: Status,
  extra: { archived?: boolean; headless?: boolean; machineId?: typeof machine } = {},
): Session {
  const s = new Session({
    sessionId: asSessionId(`held-${name}`),
    ownerUserId: asUserId('held-owner'),
    machineId: extra.machineId ?? machine,
    durableLabel: `podium-held-${name}`,
    agentKind: 'claude-code',
    cwd: '/project',
    title: name,
    origin: { kind: 'spawn' },
    createdAt: '2026-12-01T00:00:00.000Z',
    lastActiveAt: '2026-12-01T00:00:00.000Z',
    geometry: { cols: 80, rows: 24 },
    status,
    credentialId: CREDENTIAL,
    ...(extra.archived ? { archived: true } : {}),
    ...(extra.headless ? { headless: true } : {}),
    toDaemon() {},
  })
  // A PTY-bound row: a census revive of it is the passive bind.
  s.boundDriverId = 'generic-pty'
  return s
}

const BIND = { cmd: 'claude', cwd: '/project', agentKind: 'claude-code' } as const

function running(s: Session, extra: Partial<HeldSessionEntry> = {}): HeldSessionEntry {
  return {
    sessionId: s.sessionId,
    durableLabel: s.durableLabel,
    state: 'running',
    bind: { ...BIND },
    ...extra,
  }
}

function list(
  sessions: HeldSessionEntry[],
  otherDurableLabels: string[] = [],
  requestId = REQUEST,
): MachineSessionsHeldMessage {
  return { type: 'machineSessionsHeld', requestId, sessions, otherDurableLabels }
}

function fixture(sessions: Session[]) {
  const sent: ControlMessage[] = []
  const binds: HeldBind[] = []
  const ended: Array<[SessionId, string]> = []
  const retired: SessionId[] = []
  const refused: SessionId[] = []
  const generations: Array<{ sessionId: SessionId; observationGeneration: number }[]> = []
  const sentAfter = new Set<SessionId>()
  let open: string | undefined = REQUEST
  const ports: MachineReconcilerPorts = {
    sessions: () => sessions,
    queuedMessageCounts: async () => new Map(),
    drainInbox: async () => {},
    triggerLakeSweep: async () => {},
    resetPriorities() {},
    pushPriorities() {},
    parkArchivedSession: async () => {},
    retireArchivedSurvivor: async (id) => {
      retired.push(id)
    },
    reattachMessage: async (s) => ({ type: 'reattach', sessionId: s.sessionId }) as ControlMessage,
    accessRefresh: async (s) =>
      ({ type: 'sessionAccessRefresh', sessionId: s.sessionId }) as ControlMessage,
    accessRefused: async (s) => {
      refused.push(s.sessionId)
    },
    toMachine: (_machine, message) => {
      sent.push(message)
    },
    sessionsHeldRequest: (_machine, requestId) => (requestId === open ? sentAfter : undefined),
    endSessionsHeldRequest: (_machine, requestId) => {
      if (requestId === open) open = undefined
    },
    applyHeldBind: async (_machine, bind) => {
      binds.push(bind)
    },
    endUnheld: async (id, reason) => {
      ended.push([id, reason])
      // What the lifecycle's recovery-failed end does to the row.
      const row = sessions.find((s) => s.sessionId === id)
      if (row) row.status = 'exited'
    },
    raiseGenerations: async (entries) => {
      generations.push([...entries])
    },
    machineAccess: async () => 'allowed',
    rebindHeadless() {},
    reestablishHeadless() {},
    markVolatileSessionDirty() {},
    write: async (s, mutate) => {
      const draft = { status: s.status, exitCode: undefined } as never as { status: Status }
      mutate(draft as never)
      s.status = draft.status
    },
    broadcastSessions() {},
  }
  const reconciler = new SessionMachineReconciler(ports)
  return {
    ports,
    reconciler,
    sent,
    binds,
    ended,
    retired,
    refused,
    generations,
    sentAfter,
    isOpen: () => open !== undefined,
    reopen: () => {
      open = REQUEST
    },
    kinds: () => sent.map((m) => `${m.type}:${(m as { sessionId?: string }).sessionId ?? ''}`),
  }
}

describe('a daemon connect', () => {
  it('orders nothing per session: no reattach, no credential, no status change', async () => {
    const rows = [
      session('live', 'live'),
      session('exited', 'exited'),
      session('parked', 'hibernated'),
    ]
    const f = fixture(rows)
    await f.reconciler.onAttached(principal)
    expect(f.sent).toEqual([])
    expect(rows.map((s) => s.status)).toEqual(['live', 'exited', 'hibernated'])
  })

  it('marks nothing on a detach: the row stays as the daemon last reported it', () => {
    const s = session('live', 'live')
    const f = fixture([s])
    f.reconciler.onDetached(principal)
    expect(s.status).toBe('live')
    expect(f.sent).toEqual([])
  })
})

describe('the held list, cases a to g of one pass', () => {
  it('applies every case once, and a second identical list changes nothing more', async () => {
    const a = session('a', 'live')
    const aStarting = session('a-starting', 'starting')
    const b = session('b', 'exited')
    const c = session('c', 'hibernated')
    const cArchived = session('c-archived', 'hibernated', { archived: true })
    const d = session('d', 'live')
    const e = session('e', 'live')
    const eHeadless = session('e-headless', 'live', { headless: true })
    const eArchived = session('e-archived', 'live', { archived: true })
    const g = session('g', 'hibernated')
    const gArchived = session('g-archived', 'exited', { archived: true })
    const foreign = session('foreign', 'live', { machineId: other })
    const f = fixture([
      a,
      aStarting,
      b,
      c,
      cArchived,
      d,
      e,
      eHeadless,
      eArchived,
      g,
      gArchived,
      foreign,
    ])
    const message = list(
      [
        running(a, { observerGeneration: 4 }),
        running(aStarting),
        running(b),
        running(c),
        running(cArchived),
        { sessionId: d.sessionId, durableLabel: d.durableLabel, state: 'recovering' },
        // f. Unknown here, and another machine's row.
        running(session('unknown', 'live')),
        running(foreign),
      ],
      [g.durableLabel, gArchived.durableLabel, 'podium-held-nobody'],
    )
    await f.reconciler.onSessionsHeld(principal, message)

    // a, b, c: applied as their bind, the daemon's generation with it.
    expect(f.binds.map((bind) => bind.sessionId)).toEqual([
      a.sessionId,
      aStarting.sessionId,
      b.sessionId,
      c.sessionId,
    ])
    expect(f.binds[0]).toMatchObject({ type: 'bind', ...BIND, observerGeneration: 4 })
    expect(f.generations).toEqual([[{ sessionId: a.sessionId, observationGeneration: 4 }]])
    // c archived and g archived: never made live, retired again.
    expect(f.retired.sort()).toEqual([cArchived.sessionId, gArchived.sessionId].sort())
    expect(cArchived.status).toBe('hibernated')
    // d: recovering, nothing. e: lost, with the reason; headless and archived rows are not judged.
    expect(f.ended).toEqual([[e.sessionId, LOST_REASON]])
    expect(d.status).toBe('live')
    // g: the census revive, a passive reattach of a parked row whose host lives.
    expect(g.status).toBe('live')
    expect(f.kinds()).toEqual([`sessionAccessRefresh:${g.sessionId}`, `reattach:${g.sessionId}`])
    // f: the unknown and the foreign session got nothing.
    expect(f.kinds().some((k) => k.includes('unknown') || k.includes('foreign'))).toBe(false)
    expect(f.isOpen()).toBe(false)

    // The same list again, on a new request: no row changes, nothing more is ended.
    const rows = [a, aStarting, b, c, cArchived, d, e, eHeadless, eArchived, g, gArchived, foreign]
    const statuses = rows.map((s) => s.status)
    f.reopen()
    const before = { binds: f.binds.length }
    await f.reconciler.onSessionsHeld(principal, message)
    expect(rows.map((s) => s.status)).toEqual(statuses)
    expect(f.ended).toHaveLength(1)
    // The binds restate themselves; the real applyBind writes nothing for an unchanged one.
    expect(f.binds.length - before.binds).toBe(4)
  })

  it('ignores an answer to no open request, and one sent twice', async () => {
    const e = session('e', 'live')
    const f = fixture([e])
    await f.reconciler.onSessionsHeld(principal, list([], [], 'stale-request'))
    expect(f.ended).toEqual([])
    await f.reconciler.onSessionsHeld(principal, list([]))
    expect(f.ended).toEqual([[e.sessionId, LOST_REASON]])
    await f.reconciler.onSessionsHeld(principal, list([]))
    expect(f.ended).toHaveLength(1)
  })

  it('does not judge a session a start or a reattach was sent to after the request', async () => {
    const started = session('started', 'starting')
    const resumed = session('resumed', 'live')
    const f = fixture([started, resumed])
    f.sentAfter.add(started.sessionId)
    f.sentAfter.add(resumed.sessionId)
    await f.reconciler.onSessionsHeld(principal, list([]))
    expect(f.ended).toEqual([])
  })

  it('leaves a starting row alone while its session.run command is open (POD-7680)', async () => {
    const waking = session('waking', 'starting')
    const stuck = session('stuck', 'starting')
    const f = fixture([waking, stuck])
    f.ports.runOpen = async (id) => id === waking.sessionId
    await f.reconciler.onSessionsHeld(principal, list([]))
    // The run's end decides the row it serves; a starting row with no run is lost as before.
    expect(f.ended).toEqual([[stuck.sessionId, LOST_REASON]])
    expect(waking.status).toBe('starting')
  })

  // The one reattach this pass sends beyond S6: a survivor the daemon does not hold (an upgrade,
  // or a lost record). A row whose label the daemon does not name (its probe said dead) is lost.
  it('orders a reattach, not an end, for a running row whose label lives but is not held', async () => {
    const survivor = session('survivor', 'live')
    const dead = session('dead', 'live')
    const f = fixture([survivor, dead])
    await f.reconciler.onSessionsHeld(principal, list([], [survivor.durableLabel]))
    expect(f.ended).toEqual([[dead.sessionId, LOST_REASON]])
    expect(f.kinds()).toEqual([
      `sessionAccessRefresh:${survivor.sessionId}`,
      `reattach:${survivor.sessionId}`,
    ])
  })

  it('goes on past a session whose step fails', async () => {
    const first = session('first', 'live')
    const second = session('second', 'live')
    const f = fixture([first, second])
    f.ports.endUnheld = vi.fn(async (id: SessionId) => {
      if (id === first.sessionId) throw new Error('write failed')
      f.ended.push([id, LOST_REASON])
    })
    await f.reconciler.onSessionsHeld(principal, list([]))
    expect(f.ended).toEqual([[second.sessionId, LOST_REASON]])
    expect(f.isOpen()).toBe(false)
  })

  it('yields to timers between sessions (time-budgeted)', async () => {
    const rows = Array.from({ length: 6 }, (_, i) => session(`slice-${i}`, 'live'))
    const f = fixture(rows)
    let now = 0
    const spy = vi.spyOn(performance, 'now').mockImplementation(() => now)
    const order: string[] = []
    f.ports.endUnheld = async (id) => {
      now += 20
      order.push(id)
    }
    const timer = setTimeout(() => order.push('timer'), 0)
    try {
      await f.reconciler.onSessionsHeld(principal, list([]))
    } finally {
      clearTimeout(timer)
      spy.mockRestore()
    }
    expect(order).toContain('timer')
    expect(order.indexOf('timer')).toBeLessThan(order.length - 1)
    expect(order.filter((entry) => entry !== 'timer')).toHaveLength(6)
  })
})

describe("the machine's use, read once per pass", () => {
  it('ends every listed running row with the refusal and orders no stop', async () => {
    const a = session('a', 'live')
    const b = session('b', 'starting')
    const f = fixture([a, b])
    const access = vi.fn(async () => 'denied' as const)
    f.ports.machineAccess = access
    await f.reconciler.onSessionsHeld(
      principal,
      list([running(a), running(b, { needsAccess: true })]),
    )
    expect(access).toHaveBeenCalledTimes(1)
    expect(f.binds).toEqual([])
    expect(f.ended).toEqual([
      [a.sessionId, MACHINE_USE_DENIED],
      [b.sessionId, MACHINE_USE_DENIED],
    ])
    expect(f.sent).toEqual([])
  })
})

describe('a held session that needs its credential', () => {
  it('gets it once inside the pass, after its bind', async () => {
    const a = session('a', 'live')
    const r = session('r', 'live')
    const f = fixture([a, r])
    await f.reconciler.onSessionsHeld(
      principal,
      list([
        running(a, { needsAccess: true }),
        {
          sessionId: r.sessionId,
          durableLabel: r.durableLabel,
          state: 'recovering',
          needsAccess: true,
        },
      ]),
    )
    expect(f.kinds()).toEqual([
      `sessionAccessRefresh:${a.sessionId}`,
      `sessionAccessRefresh:${r.sessionId}`,
    ])
    expect(f.binds.map((bind) => bind.sessionId)).toEqual([a.sessionId])
  })

  it('acts on a refusal at once and sends nothing', async () => {
    const a = session('a', 'live')
    const f = fixture([a])
    f.ports.accessRefresh = async () => ({ refused: 'revoked', credentialId: CREDENTIAL })
    await f.reconciler.onSessionsHeld(principal, list([running(a, { needsAccess: true })]))
    expect(f.refused).toEqual([a.sessionId])
    expect(f.sent).toEqual([])
  })

  it('repairs a dropped send from the next list, with nothing owed in memory', async () => {
    const a = session('a', 'live')
    const f = fixture([a])
    let drop = true
    const sends: string[] = []
    f.ports.toMachine = (_machine, message) => {
      if (drop) {
        drop = false
        throw new Error('socket closed')
      }
      sends.push(message.type)
    }
    await f.reconciler.onSessionsHeld(principal, list([running(a, { needsAccess: true })]))
    expect(sends).toEqual([])
    // A new reconciler: the server process restarted; the next connect lists the need again.
    const again = new SessionMachineReconciler({
      ...f.ports,
      sessionsHeldRequest: () => new Set(),
    })
    await again.onSessionsHeld(principal, list([running(a, { needsAccess: true })]))
    expect(sends).toEqual(['sessionAccessRefresh'])
  })
})
