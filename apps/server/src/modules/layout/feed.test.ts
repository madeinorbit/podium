/**
 * Layout on the watermarked scoped feed (POD-402 review gap 2).
 *
 * Alice device 1 writes → Alice device 2's bootstrap/delta sees the row;
 * Bob sees nothing. Positive control: the durable row exists for Alice.
 *
 * Uses an in-memory Authority (same double as packages/sync authority tests) so
 * the assertion is about feed scoping, not SQLite.
 */

import {
  asUserId,
  type LayoutSnapshot,
  layoutRowId,
  parseLayoutRowId,
  type UserId,
} from '@podium/model'
import { asCapabilityRef, asDeviceId, type Principal } from '@podium/protocol'
import {
  Authority,
  type CapturedRow,
  DeviceGradeNoAnchors,
  GrantEdgeVisibilityPolicy,
  NoDelegationsGranted,
  type VisibilityStatePort,
} from '@podium/sync'
import { authorityCommitWriter } from '@podium/sync/testing'
import { describe, expect, it } from 'vitest'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import { databaseRecords } from '../../sync/record-source'
import { LayoutService } from './service'

const ALICE: UserId = asUserId('user:alice')
const BOB: UserId = asUserId('user:bob')

type AuthorityStore = ConstructorParameters<typeof Authority>[0]['store']

function humanPrincipal(userId: UserId): Principal {
  return {
    kind: 'user',
    user: userId,
    device: asDeviceId(`dev:${userId}`),
    capability: asCapabilityRef(`cap:${userId}`),
  }
}

function memoryStore(): AuthorityStore {
  const rows: {
    seq: number
    entity: string
    entityId: string
    op: string
    payload: string | null
  }[] = []
  let nextSeq = 1
  return {
    async appendChanges(
      batch: ReadonlyArray<{
        entity: string
        entityId: string
        op: string
        payload: string | null
      }>,
    ) {
      const seqs: number[] = []
      for (const r of batch) {
        rows.push({ seq: nextSeq, ...r })
        seqs.push(nextSeq)
        nextSeq += 1
      }
      return seqs
    },
    maxChangeSeq: async () => nextSeq - 1,
    minChangeSeq: async () => rows[0]?.seq ?? null,
    changesSince: async (cursor: number) => rows.filter((r) => r.seq > cursor),
    changesInRange: async (from, through, limit) =>
      rows.filter((r) => r.seq > from && r.seq <= through).slice(0, limit),
    planChangePrune: async () => ({ thresholdSeq: 0 }),
    pruneChangeBatch: async () => 0,
  } as AuthorityStore
}

/** Minimal layout store — only the methods LayoutService uses, with the
 *  change capture the table's triggers keep (POD-6920): a row whose value
 *  changes is captured under its key, workspace first as the triggers key it
 *  (POD-7021), and a drain takes the captured rows. */
function memoryLayoutRepo() {
  const byUser = new Map<string, Map<string, unknown>>()
  let captured: CapturedRow[] = []
  const capture = (op: CapturedRow['op'], userId: UserId, key: string) =>
    captured.push({
      id: captured.length + 1,
      kind: 'userLayout',
      source: 0,
      op,
      oldKey: op === 'i' ? null : [SELF_HOSTED_WORKSPACE_ID, userId, key],
      newKey: op === 'd' ? null : [SELF_HOSTED_WORKSPACE_ID, userId, key],
    })
  return {
    workspaceId: SELF_HOSTED_WORKSPACE_ID,
    async drainCapture(): Promise<CapturedRow[]> {
      const out = captured
      captured = []
      return out
    },
    async allForBootReconcile() {
      return [...byUser].flatMap(([user, values]) =>
        [...values].map(([key, value]) => ({ userId: asUserId(user), key, value })),
      )
    },
    getSnapshot(userId: UserId): LayoutSnapshot {
      const m = byUser.get(userId)
      return m ? Object.fromEntries(m) : {}
    },
    set(userId: UserId, key: string, value: unknown, _updatedAt: string): void {
      let m = byUser.get(userId)
      if (!m) {
        m = new Map()
        byUser.set(userId, m)
      }
      const had = m.has(key)
      if (had && JSON.stringify(m.get(key)) === JSON.stringify(value)) return
      m.set(key, value)
      capture(had ? 'u' : 'i', userId, key)
    },
    setMany(
      _scope: unknown,
      userId: UserId,
      values: Record<string, unknown>,
      updatedAt: string,
    ): void {
      for (const [k, v] of Object.entries(values)) this.set(userId, k, v, updatedAt)
    },
    clear(userId: UserId, key: string): void {
      if (byUser.get(userId)?.delete(key)) capture('d', userId, key)
    },
    clearMany(_scope: unknown, userId: UserId, keys: readonly string[]): void {
      for (const k of keys) this.clear(userId, k)
    },
  }
}

function build() {
  const visibilityPort: VisibilityStatePort = {
    classOf: (entity) => (entity === 'userLayout' ? 'per-user-state' : null),
    mayRead: () => false,
    keyedUserOf: (ref) => {
      if (ref.entity !== 'userLayout') return null
      try {
        return parseLayoutRowId(ref.entityId).userId
      } catch {
        return null
      }
    },
  }
  const repo = memoryLayoutRepo()
  const authority = new Authority({
    store: memoryStore(),
    now: () => 1_000,
    transact: (fn) => fn(),
    visibility: new GrantEdgeVisibilityPolicy(visibilityPort, new NoDelegationsGranted()),
    anchors: new DeviceGradeNoAnchors(),
    records: {
      ...databaseRecords({ store: { layout: repo, sync: repo } } as never, ['userLayout']),
      async *streamAllKinds() {
        for await (const records of this.streamAll('userLayout'))
          yield { entity: 'userLayout' as const, records }
      },
    },
  })
  const service = new LayoutService({
    layout: repo as never,
  })
  // The command's writer: each commit goes through the Authority, which drains
  // the repo's capture and builds the records it reached (POD-6920).
  const writer = authorityCommitWriter(authority)
  return { authority, service, repo, writer }
}

describe('layout rows scope to the owning user on the Authority feed', () => {
  it('Alice write is on Alice bootstrap; Bob bootstrap is empty; row exists', async () => {
    const { authority, service, repo, writer } = build()
    await service.set(writer, ALICE, { dockTab: 'files', 'tips.firstSend': true }, 't')

    // Positive control: durable storage holds the row for Alice.
    expect(repo.getSnapshot(ALICE)).toEqual({ dockTab: 'files', 'tips.firstSend': true })
    expect(repo.getSnapshot(BOB)).toEqual({})

    const aliceWorld = await authority.bootstrap(humanPrincipal(ALICE))
    const bobWorld = await authority.bootstrap(humanPrincipal(BOB))

    const aliceLayout = aliceWorld.changes.filter((c) => c.entity === 'userLayout')
    const bobLayout = bobWorld.changes.filter((c) => c.entity === 'userLayout')

    expect(aliceLayout.map((c) => c.entityId).sort()).toEqual(
      [layoutRowId(ALICE, 'dockTab'), layoutRowId(ALICE, 'tips.firstSend')].sort(),
    )
    expect(bobLayout).toEqual([])

    const dock = aliceLayout.find((c) => c.entityId === layoutRowId(ALICE, 'dockTab'))
    expect(dock?.op === 'upsert' && dock.value).toEqual({
      userId: ALICE,
      key: 'dockTab',
      value: 'files',
    })
  })

  it('a later write is visible on Alice changesSince; Bob receives no layout delta', async () => {
    const { authority, service, writer } = build()
    await service.set(writer, ALICE, { dockTab: 'chat' }, 't1')
    const before = await authority.cursor()
    await service.set(writer, ALICE, { dockTab: 'files' }, 't2')

    const delivery = await authority.changesSince(before, humanPrincipal(ALICE))
    expect(delivery?.kind).toBe('batch')
    if (delivery?.kind !== 'batch') return
    expect(
      delivery.changes.some(
        (c) => c.entity === 'userLayout' && c.entityId === layoutRowId(ALICE, 'dockTab'),
      ),
    ).toBe(true)

    const bobDelivery = await authority.changesSince(before, humanPrincipal(BOB))
    expect(bobDelivery?.kind).toBe('batch')
    if (bobDelivery?.kind !== 'batch') return
    expect(bobDelivery.changes.filter((c) => c.entity === 'userLayout')).toEqual([])
  })
})
