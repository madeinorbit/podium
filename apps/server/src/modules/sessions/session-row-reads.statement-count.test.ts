/**
 * THE ROW READS OF REQUEST CODE COST A CONSTANT NUMBER OF STATEMENTS (POD-8162, acceptance 6;
 * rule 8 of docs/agents/server-data.md).
 *
 * - `sessions.list` from rows (`SessionRowReads.list`): the same statements for 5 sessions and
 *   for 222, running and parked.
 * - `machines.list` from rows (`MachineRows`): the check of the other link holders (a probe that
 *   answers at once) and the listing, the same statements for 5 machines and for 200, each held
 *   by another process.
 *
 * The deck's pin, with its sessions wired from rows and the connected machines read once, is in
 * `issues/service/deck.scope.test.ts`.
 */
import {
  asMachineId,
  asSessionId,
  asUserId,
  firstAdminMemberId,
  type SessionId,
  type UserId,
} from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionRow, SessionStore } from '../../store'
import { TEST_MACHINE_ID } from '../../test-support/machine-id'
import { openTestStore } from '../../test-support/open-test-store'
import { seedSessionRow } from '../../test-support/session-row-seed'
import { expectConstantStatements, type StatementPin } from '../../test-support/statement-count'
import { SavedReadings } from '../live-readings/saved-readings'
import { LinkProbe } from '../machine-queries/link-probe'
import { MachineRows } from '../machines/machine-rows'
import { SessionRecords } from './records'
import { SessionRowReads } from './session-row-reads'

const AT = '2026-12-01T00:00:00.000Z'
const stores: SessionStore[] = []
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
})

function sessionRow(owner: UserId, n: number): SessionRow {
  return {
    id: asSessionId(`sess-rows-${n}`),
    ownerUserId: owner,
    agentKind: 'codex',
    cwd: `/repo/w${n}`,
    title: `Session ${n}`,
    name: null,
    originKind: 'spawn',
    conversationId: null,
    resumeKind: 'codex',
    resumeValue: `thread-${n}`,
    status: n % 3 === 0 ? 'live' : 'hibernated',
    exitCode: null,
    durableLabel: `podium-rows-${n}`,
    createdAt: AT,
    finalActivityAt: AT,
    lastResumedAt: null,
    archived: false,
    workState: null,
    machineId: TEST_MACHINE_ID,
    issueId: null,
    stoppedAt: null,
  } as unknown as SessionRow
}

interface ListFixture {
  readonly store: SessionStore
  readonly reads: SessionRowReads
}

const listPin: StatementPin<ListFixture> = {
  name: 'sessions.list from rows',
  sizes: [5, 222],
  setup: async (size) => {
    const store = await openTestStore(':memory:', TEST_MACHINE_ID)
    stores.push(store)
    const owner = await firstAdminMemberId(store)
    for (let n = 0; n < size; n++) {
      await seedSessionRow(store, fixtureWriteScope(), sessionRow(owner, n))
    }
    const records = new SessionRecords({ store, sessions: new Map() })
    const readings = new SavedReadings({
      repository: store.savedReadings,
      links: { linkedHere: () => false, holder: undefined },
      publish: () => {},
    })
    return { store, reads: new SessionRowReads({ records, store, readings }) }
  },
  target: (f) => f.store,
  run: async (f) => await f.reads.list(undefined, 'rpc'),
  check: (result, _f, size) => {
    const listed = result as { sessionId: SessionId }[]
    expect(listed).toHaveLength(size)
  },
}

interface MachineFixture {
  readonly store: SessionStore
  readonly machines: MachineRows
  readonly asked: string[]
}

const OTHER_HOLDER = 'holder-other-process'

const machinePin: StatementPin<MachineFixture> = {
  name: 'machines.list from rows, with the other holders asked',
  setup: async (size) => {
    const store = await openTestStore(':memory:')
    stores.push(store)
    const owner = await firstAdminMemberId(store)
    for (let n = 0; n < size; n++) {
      const id = asMachineId(`machine-rows-${n}`)
      await store.machines.upsertMachine({
        id,
        name: `machine-${n}`,
        hostname: `machine-${n}`,
        tokenHash: 'x',
        ownerUserId: asUserId(owner),
      })
      await store.machineLinks.hold(id, OTHER_HOLDER, 'address-other', Date.parse(AT))
    }
    const asked: string[] = []
    // A probe that answers at once: the other holder holds its links.
    const linkProbe = new LinkProbe({
      links: store.machineLinks,
      workspaceId: store.workspaceId,
      relay: {
        holder: 'holder-this-process',
        pipe: {
          holds: async (_address, call) => {
            asked.push(call.holder)
            return { held: true } as never
          },
        },
      },
    })
    const machines = new MachineRows({
      store,
      hostMachine: store.hostMachine ?? null,
      fleetUpdateChannel: () => 'stable',
      linkProbe,
    } as never)
    return { store, machines, asked }
  },
  target: (f) => f.store,
  run: async (f) => {
    await f.machines.confirmLinks()
    return await f.machines.listMachines()
  },
  check: (result, f, size) => {
    const listed = result as { id: string; online: boolean }[]
    const fleet = listed.filter((machine) => machine.id.startsWith('machine-rows-'))
    expect(fleet).toHaveLength(size)
    expect(fleet.every((machine) => machine.online)).toBe(true)
    // One question to the one other holder, however many machines it holds.
    expect(f.asked).toEqual([OTHER_HOLDER])
  },
}

describe('row reads of request code', () => {
  it('lists sessions in a constant number of statements', async () => {
    const counts = await expectConstantStatements(listPin, 6)
    console.info(`sessions.list from rows: ${counts.small.statements} statements`)
  })

  it('lists machines, after asking the other holders, in a constant number of statements', async () => {
    // The machines, the link holders and the linked machines, and the record context: the
    // workspace's fleet keys and, since 9afe43b477, the installation's server-move key apart: 4 -> 5.
    const counts = await expectConstantStatements(machinePin, 5)
    console.info(`machines.list from rows: ${counts.small.statements} statements`)
  })
})
