/**
 * THE PARKING FACTS OF EACH RUNNING SESSION (POD-7681; design D2), on a real store. A fact that
 * changes is stored under a raised revision and sent once; one that does not change writes and
 * sends nothing; a session that no longer runs loses its row.
 */
import {
  asIssueId,
  asMachineId,
  asSessionId,
  type IssueId,
  type MachineId,
  type SessionId,
} from '@podium/model'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionStore } from '../../store'
import { openTestStore } from '../../test-support/open-test-store'
import { countStatements } from '../../test-support/statement-count'
import { ParkingFacts, type ParkingFactsSession } from './parking-facts'

const MACHINE = asMachineId('machine-facts')
const AGENT = asSessionId('facts-agent')
const SHELL = asSessionId('facts-shell')
const CHILD = asSessionId('facts-child')
const OPEN = asIssueId('issue-open')
const CLOSED = asIssueId('issue-closed')

const stores: SessionStore[] = []
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
})

interface Automation {
  id: string
  enabled: boolean
  nextRunAt: string | null
  targetSessionId: SessionId | null
}

async function world() {
  const real = await openTestStore(':memory:')
  stores.push(real)
  const automations: Automation[] = []
  const lastSpawned = new Map<string, SessionId>()
  // The real store, with the automations answered from the test's list.
  const store = new Proxy(real, {
    get(target, key) {
      if (key === 'automations') {
        return { list: async () => automations, lastSpawnedSessions: async () => lastSpawned }
      }
      const value = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  }) as SessionStore
  const sessions = new Map<SessionId, ParkingFactsSession>()
  const held = new Set<SessionId>()
  const owners = new Map<SessionId, IssueId>()
  const closed = new Set<string>([CLOSED])
  const sent: SessionId[] = []
  const facts = new ParkingFacts({
    store,
    sessions: () => sessions.values(),
    session: (id) => sessions.get(id),
    heldByDevice: (id) => held.has(id),
    shellOwners: async (shells) => {
      const out = new Map<SessionId, IssueId>()
      for (const shell of shells) {
        const owner = owners.get(shell.sessionId)
        if (owner) out.set(shell.sessionId, owner)
      }
      return out
    },
    closedIssues: async (ids) => new Set(ids.filter((id) => closed.has(id))),
    settingChanged: async (id) => {
      sent.push(id)
    },
    now: () => 1_000,
  })
  const add = (
    sessionId: SessionId,
    extra: Partial<ParkingFactsSession> = {},
  ): ParkingFactsSession => {
    const session = {
      sessionId,
      machineId: MACHINE as MachineId,
      status: 'live',
      agentKind: 'claude-code',
      ...extra,
    }
    sessions.set(sessionId, session)
    return session
  }
  const stored = async (id: SessionId) => {
    const row = await real.parkingFacts.get(id)
    return row ? { revision: row.revision, ...JSON.parse(row.value) } : undefined
  }
  return {
    real,
    facts,
    sessions,
    held,
    owners,
    closed,
    sent,
    automations,
    lastSpawned,
    add,
    stored,
  }
}

describe('the parking facts', () => {
  it('stores a running session once, and an unchanged refresh writes and sends nothing', async () => {
    const w = await world()
    w.add(AGENT, { issueId: OPEN })
    await w.facts.refresh([AGENT])
    expect(await w.stored(AGENT)).toEqual({
      revision: 1,
      issue: 'open',
      heldByDevice: false,
      wakeAt: null,
      childrenRunning: false,
    })
    expect(w.sent).toEqual([AGENT])
    // Recomputing an unchanged value reads, and writes no row (acceptance 5).
    const tally = await countStatements(w.real, async () => await w.facts.refresh([AGENT]))
    const writes = [...tally.byQuery.keys()].filter((sql) =>
      /^\s*(insert|update|delete)\b/i.test(sql),
    )
    expect(writes).toEqual([])
    expect((await w.stored(AGENT))?.revision).toBe(1)
    expect(w.sent).toEqual([AGENT])
  })

  it('raises the revision and sends again when a device takes the session', async () => {
    const w = await world()
    w.add(AGENT)
    await w.facts.refresh([AGENT])
    w.held.add(AGENT)
    await w.facts.refresh([AGENT])
    expect(await w.stored(AGENT)).toMatchObject({ revision: 2, heldByDevice: true, issue: 'none' })
    expect(w.sent).toEqual([AGENT, AGENT])
  })

  it("reads a shell's issue through its owner, and a closed issue as closed", async () => {
    const w = await world()
    w.add(SHELL, { agentKind: 'shell', issueId: OPEN })
    w.owners.set(SHELL, CLOSED)
    await w.facts.refresh([SHELL])
    expect((await w.stored(SHELL))?.issue).toBe('closed')
    // The issue reopens: refreshIssue reaches every running shell.
    w.closed.delete(CLOSED)
    await w.facts.refreshIssue(CLOSED)
    expect(await w.stored(SHELL)).toMatchObject({ revision: 2, issue: 'open' })
  })

  it("a child that starts or ends changes its parent's childrenRunning", async () => {
    const w = await world()
    w.add(AGENT)
    await w.facts.refresh([AGENT])
    w.add(CHILD, { parentSessionId: AGENT, status: 'starting' })
    await w.facts.statusChanged(CHILD)
    expect((await w.stored(AGENT))?.childrenRunning).toBe(true)
    w.add(CHILD, { parentSessionId: AGENT, status: 'exited' })
    await w.facts.statusChanged(CHILD)
    expect(await w.stored(AGENT)).toMatchObject({ revision: 3, childrenRunning: false })
    expect(await w.stored(CHILD)).toBeUndefined()
  })

  it('wakeAt is the latest next run of an enabled automation that targets the session', async () => {
    const w = await world()
    w.add(AGENT)
    w.automations.push(
      { id: 'a1', enabled: true, nextRunAt: '2026-07-18T01:00:00.000Z', targetSessionId: AGENT },
      { id: 'a2', enabled: true, nextRunAt: '2026-07-18T03:00:00.000Z', targetSessionId: null },
      { id: 'a3', enabled: false, nextRunAt: '2026-07-19T00:00:00.000Z', targetSessionId: AGENT },
    )
    w.lastSpawned.set('a2', AGENT)
    await w.facts.refreshAll()
    expect((await w.stored(AGENT))?.wakeAt).toBe('2026-07-18T03:00:00.000Z')
  })

  it('a session that stops running loses its row, and the drop is sent once', async () => {
    const w = await world()
    w.add(AGENT)
    await w.facts.refresh([AGENT])
    w.add(AGENT, { status: 'hibernated' })
    await w.facts.statusChanged(AGENT)
    await w.facts.statusChanged(AGENT)
    expect(await w.stored(AGENT)).toBeUndefined()
    expect(w.sent).toEqual([AGENT, AGENT])
  })
})
