/**
 * THE REMAINING STORES ARE A WORKSPACE'S, OR THE INSTALL'S (POD-6959 design 2.4, 2.5; task
 * POD-7023).
 *
 * Two workspaces over one database (`openWorkspaceStores`), each seeded through its own
 * repositories: recap watermarks (`store/read-watermarks.ts`), quota windows
 * (`store/quota-history.ts`) and durable operations (`modules/operations/store.ts`).
 * Both workspaces hold the SAME ids and natural keys (POD-7025): every key leads with
 * workspace_id (POD-7024), so the same id is two rows, told apart only by the workspace. The
 * content differs (a watermark's value, a window's label, an operation's step and approved
 * version), so a read that crossed over would answer the other workspace's content. Where a
 * case needs an id the other workspace does not hold, it plants one only the other holds.
 *
 * For every repository method of those files:
 *   - a read answers only its own workspace's rows, the whole-table listings and counts
 *     included;
 *   - a write in one workspace (an update, a terminal stamp, a delete, a prune, a sweep) of an
 *     id both hold, of an id only the other holds, or reaching every row it may, leaves the
 *     other's rows exactly as they were.
 *
 * Operations show the point of it: single-flight is per workspace, so a group one workspace
 * holds is free in the other.
 *
 * The update recovery checkpoint (`modules/updates/recovery-store.ts`) is an install key of
 * `meta`: every workspace's store reads and writes the same row.
 */

import { asSessionId, asUserId } from '@podium/model'
import { sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PersistedOperation } from '../modules/operations/store'
import type { UpdateRecoverySnapshot } from '../modules/updates/recovery-store'
import type { SessionStore } from '../store'
import { storeSql } from '../test-support/store-sql'
import {
  account,
  CHATGPT_ATTEMPT,
  CHATGPT_ATTEMPT_STATE,
  ENDED_CHATGPT_ATTEMPT,
  EXPIRED_PAIRING_CODE,
  MARKED_AT,
  operation,
  opId,
  other,
  PAIRING_CODE,
  READER,
  REMARKED_AT,
  RESETS,
  rowsOf,
  SAMPLING,
  SEEN,
  sample,
  seed,
  TAGS,
  TARGET,
  type Tag,
  WS,
} from '../test-support/workspace-seeds/remaining'
import { openWorkspaceStores } from '../test-support/workspace-stores'
import { signInStateHash } from './chatgpt-sign-in-attempts'

let stores: Record<Tag, SessionStore>

beforeEach(async () => {
  const [a, b] = await openWorkspaceStores([WS.a, WS.b], { path: ':memory:' })
  stores = { a, b }
  for (const tag of TAGS) await seed(stores[tag], tag)
})

afterEach(async () => {
  await stores.a.close()
})

/** Runs `write` in `tag`'s workspace and holds the other's rows to what they were before. */
async function leavesOtherUnchanged(tag: Tag, write: (store: SessionStore) => Promise<unknown>) {
  const before = await rowsOf(stores[other(tag)], other(tag))
  await write(stores[tag])
  expect(await rowsOf(stores[other(tag)], other(tag))).toEqual(before)
}

describe('each workspace holds its own rows', () => {
  it('the seed wrote each workspace its own rows and no more', async () => {
    for (const tag of TAGS) {
      const rows = await rowsOf(stores[tag], tag)
      expect(rows.recap_watermarks).toHaveLength(1)
      expect(rows.quota_windows).toHaveLength(3)
      expect(rows.operations).toHaveLength(5)
      expect(rows.machine_pairing_codes).toHaveLength(2)
      expect(rows.chatgpt_sign_in_attempts).toHaveLength(2)
    }
  })
})

describe('recap watermarks (store/read-watermarks.ts)', () => {
  it.each(TAGS)('getRecapWatermark in %s reads only its own cursor', async (tag) => {
    // The same key in both: each reads its own value.
    expect(await stores[tag].readWatermarks.getRecapWatermark(READER, TARGET)).toBe(`${tag}-mark-1`)
    // A key only the other workspace holds is not there.
    const onlyOther = asSessionId('sess-only-other')
    await stores[other(tag)].readWatermarks.setRecapWatermark(READER, onlyOther, 'x', MARKED_AT)
    expect(await stores[tag].readWatermarks.getRecapWatermark(READER, onlyOther)).toBeNull()
  })

  it.each(TAGS)('setRecapWatermark in %s moves only its own cursor', async (tag) => {
    await leavesOtherUnchanged(tag, async (store) => {
      // The key both hold moves in this workspace only.
      await store.readWatermarks.setRecapWatermark(READER, TARGET, `${tag}-mark-2`, REMARKED_AT)
      // A new key of its own: inserted in its workspace only.
      await store.readWatermarks.setRecapWatermark(
        READER,
        asSessionId('sess-new'),
        `${tag}-mark-new`,
        REMARKED_AT,
      )
    })
    expect(await stores[tag].readWatermarks.getRecapWatermark(READER, TARGET)).toBe(`${tag}-mark-2`)
    expect((await rowsOf(stores[tag], tag)).recap_watermarks).toHaveLength(2)
    expect(await stores[other(tag)].readWatermarks.getRecapWatermark(READER, TARGET)).toBe(
      `${other(tag)}-mark-1`,
    )
  })
})

describe('quota windows (store/quota-history.ts)', () => {
  it.each(TAGS)('list, countAll and trail in %s read only its own windows', async (tag) => {
    const store = stores[tag]
    const own = [account(), account('spare'), account('spare')].map((key) => [key, `Weekly ${tag}`])
    expect((await store.quotaHistory.list(0, SEEN)).map((w) => [w.accountKey, w.label])).toEqual(
      own,
    )
    expect(await store.quotaHistory.countAll()).toBe(3)
    expect(await store.quotaHistory.trail(account(), 'weekly-all', RESETS)).not.toEqual([])
    // A series only the other workspace holds has no trail here.
    await stores[other(tag)].quotaHistory.record(
      sample(other(tag), { accountKey: account('only-other') }),
      SAMPLING,
    )
    expect(await store.quotaHistory.trail(account('only-other'), 'weekly-all', RESETS)).toEqual([])
  })

  it.each(TAGS)('listFor in %s reads only its own windows of an owner', async (tag) => {
    // The owner id is the same in both workspaces: only the workspace tells them apart.
    const owner = asUserId('mem_quota_owner')
    // So is the account: each workspace answers its own window of it.
    for (const t of TAGS) {
      await stores[t].quotaHistory.record(
        sample(t, { accountKey: account('owned') }),
        SAMPLING,
        owner,
      )
    }
    expect(
      (await stores[tag].quotaHistory.listFor(owner, 0, SEEN)).map((w) => [w.accountKey, w.label]),
    ).toEqual([[account('owned'), `Weekly ${tag}`]])
  })

  it.each(TAGS)('record in %s folds into its own window only', async (tag) => {
    await leavesOtherUnchanged(tag, async (store) => {
      // The fold arm (same window), the older-window arm (a backfill reaching behind the
      // newest), and a new window.
      await store.quotaHistory.record(
        sample(tag, { usedPercent: 40, atMs: SEEN + 60_000 }),
        SAMPLING,
      )
      await store.quotaHistory.record(
        sample(tag, {
          accountKey: account('spare'),
          resetsAtMs: RESETS - 7 * 86_400_000,
          usedPercent: 70,
        }),
        SAMPLING,
      )
      await store.quotaHistory.record(sample(tag, { accountKey: account('new') }), SAMPLING)
    })
    const windows = await stores[tag].quotaHistory.list(0, SEEN)
    expect(windows.find((w) => w.accountKey === account())?.peakPercent).toBe(40)
    expect(windows).toHaveLength(4)
    const others = await stores[other(tag)].quotaHistory.list(0, SEEN)
    expect(others.find((w) => w.accountKey === account())?.peakPercent).toBe(10)
  })

  it.each(TAGS)('prune in %s drops only its own windows', async (tag) => {
    await leavesOtherUnchanged(tag, async (store) => {
      expect(await store.quotaHistory.prune(Number.MAX_SAFE_INTEGER, 500)).toBe(3)
    })
    expect(await stores[tag].quotaHistory.countAll()).toBe(0)
    expect(await stores[other(tag)].quotaHistory.countAll()).toBe(3)
  })
})

describe('machine pairing codes (store/machine-pairing-codes.ts)', () => {
  const owner = (json: string | undefined) =>
    json === undefined ? undefined : (JSON.parse(json) as { ownerUserId: string }).ownerUserId

  it.each(TAGS)('peek and earliestExpiry in %s read only its own codes', async (tag) => {
    const store = stores[tag]
    // The same code, with workspace-keyed hashes: each reads its own grant.
    expect(owner(await store.machinePairingCodes.peek(PAIRING_CODE, SEEN))).toBe(`${tag}-owner`)
    expect(await store.machinePairingCodes.peek(EXPIRED_PAIRING_CODE, SEEN)).toBeUndefined()
    expect(await store.machinePairingCodes.earliestExpiry()).toBe(SEEN - 10 * 60_000)
    // A code only the other workspace holds is not there.
    await stores[other(tag)].machinePairingCodes.issue('ONLY-OTHR', '{}', SEEN, SEEN + 60_000)
    expect(await store.machinePairingCodes.peek('ONLY-OTHR', SEEN)).toBeUndefined()
    expect(await store.machinePairingCodes.redeem('ONLY-OTHR')).toBeUndefined()
  })

  it.each(
    TAGS,
  )("redeem in %s burns only its own code; the other's row is untouched", async (tag) => {
    await leavesOtherUnchanged(tag, async (store) => {
      const redeemed = await store.machinePairingCodes.redeem(PAIRING_CODE)
      expect(owner(redeemed?.grantJson)).toBe(`${tag}-owner`)
      expect(await store.machinePairingCodes.redeem(PAIRING_CODE)).toBeUndefined()
    })
    expect(owner(await stores[other(tag)].machinePairingCodes.peek(PAIRING_CODE, SEEN))).toBe(
      `${other(tag)}-owner`,
    )
  })

  it.each(TAGS)('removeExpired in %s deletes only its own expired codes', async (tag) => {
    await leavesOtherUnchanged(tag, async (store) => {
      expect(await store.machinePairingCodes.removeExpired(SEEN, 100)).toBe(1)
    })
    expect((await rowsOf(stores[tag], tag)).machine_pairing_codes).toHaveLength(1)
    expect((await rowsOf(stores[other(tag)], other(tag))).machine_pairing_codes).toHaveLength(2)
  })

  it.each(TAGS)('issue in %s of a code the other holds makes a row of its own', async (tag) => {
    await leavesOtherUnchanged(tag, async (store) => {
      // The other workspace's row of the same code is no collision here.
      expect(await store.machinePairingCodes.redeem(PAIRING_CODE)).toBeDefined()
      expect(await store.machinePairingCodes.issue(PAIRING_CODE, '{}', SEEN, SEEN + 1)).toBe(true)
      // Its own row is.
      expect(await store.machinePairingCodes.issue(PAIRING_CODE, '{}', SEEN, SEEN + 1)).toBe(false)
    })
  })

  it.each(TAGS)('prepares and inserts a keyed candidate only in %s', async (tag) => {
    const code = 'PREP-CODE'
    const [own] = await stores[tag].machinePairingCodes.prepareCodes([code])
    const [foreign] = await stores[other(tag)].machinePairingCodes.prepareCodes([code])
    expect(own?.codeHash).not.toBe(foreign?.codeHash)
    await leavesOtherUnchanged(tag, async (store) => {
      expect(await store.machinePairingCodes.issueHashed(own!.codeHash, '{}', SEEN, SEEN + 1)).toBe(
        true,
      )
    })
    expect(await stores[tag].machinePairingCodes.peek(code, SEEN)).toBe('{}')
    expect(await stores[other(tag)].machinePairingCodes.peek(code, SEEN)).toBeUndefined()
  })
})

describe('ChatGPT sign-in attempts (store/chatgpt-sign-in-attempts.ts)', () => {
  it.each(TAGS)('get and earliestDeleteAt in %s read only its own attempts', async (tag) => {
    const store = stores[tag]
    // The same id in both: each reads its own owner, label and sealed value.
    const row = await store.chatgptSignInAttempts.get(CHATGPT_ATTEMPT)
    expect(row).toMatchObject({ ownerUserId: `${tag}-owner`, label: `${tag} attempt` })
    expect(row?.stateHash).toBe(signInStateHash(CHATGPT_ATTEMPT_STATE))
    expect(row?.sealed?.ciphertext.toString()).toBe(`${tag}-sealed`)
    expect(row?.listenerEnd).toBeNull()
    expect(await store.chatgptSignInAttempts.earliestDeleteAt()).toBe(SEEN - 10 * 60_000)
  })

  it.each(TAGS)('noteListenerEnd in %s changes only its own waiting attempt', async (tag) => {
    await leavesOtherUnchanged(tag, async (store) => {
      expect(
        await store.chatgptSignInAttempts.noteListenerEnd(CHATGPT_ATTEMPT, 'interrupted'),
      ).toBe(true)
      expect(
        await store.chatgptSignInAttempts.noteListenerEnd('unknown-attempt', 'interrupted'),
      ).toBe(false)
    })
    const attempts = stores[tag].chatgptSignInAttempts
    expect((await attempts.get(CHATGPT_ATTEMPT))?.listenerEnd).toBe('interrupted')
    await attempts.claim(CHATGPT_ATTEMPT, SEEN + 1)
    const claimed = await attempts.get(CHATGPT_ATTEMPT)
    expect(await attempts.noteListenerEnd(CHATGPT_ATTEMPT, 'timed-out')).toBe(false)
    expect(await attempts.get(CHATGPT_ATTEMPT)).toEqual(claimed)
    await attempts.finish(CHATGPT_ATTEMPT, '{}', SEEN + 2)
    const done = await attempts.get(CHATGPT_ATTEMPT)
    expect(await attempts.noteListenerEnd(CHATGPT_ATTEMPT, 'timed-out')).toBe(false)
    expect(await attempts.get(CHATGPT_ATTEMPT)).toEqual(done)
  })

  it.each(TAGS)("claim in %s takes only its own attempt; the other's is untouched", async (tag) => {
    await leavesOtherUnchanged(tag, async (store) => {
      const claimed = await store.chatgptSignInAttempts.claim(CHATGPT_ATTEMPT, SEEN + 1)
      expect(claimed).toMatchObject({ phase: 'completing', ownerUserId: `${tag}-owner` })
      expect(await store.chatgptSignInAttempts.claim(CHATGPT_ATTEMPT, SEEN + 1)).toBeUndefined()
    })
    // The other workspace's attempt of the same id is still waiting and can be claimed there.
    expect(
      await stores[other(tag)].chatgptSignInAttempts.claim(CHATGPT_ATTEMPT, SEEN + 1),
    ).toMatchObject({ phase: 'completing', ownerUserId: `${other(tag)}-owner` })
  })

  it.each(TAGS)('finish in %s changes only its own attempt', async (tag) => {
    await stores[tag].chatgptSignInAttempts.claim(CHATGPT_ATTEMPT, SEEN + 1)
    await stores[other(tag)].chatgptSignInAttempts.claim(CHATGPT_ATTEMPT, SEEN + 1)
    await leavesOtherUnchanged(tag, async (store) => {
      expect(await store.chatgptSignInAttempts.finish(CHATGPT_ATTEMPT, '{}', SEEN + 2)).toBe(true)
    })
    expect(await stores[tag].chatgptSignInAttempts.get(CHATGPT_ATTEMPT)).toMatchObject({
      phase: 'done',
      sealed: null,
    })
    expect(await stores[other(tag)].chatgptSignInAttempts.get(CHATGPT_ATTEMPT)).toMatchObject({
      phase: 'completing',
      sealed: { keyId: `${other(tag)}-key` },
    })
  })

  it.each(TAGS)('removeExpired in %s deletes only its own ended attempts', async (tag) => {
    await leavesOtherUnchanged(tag, async (store) => {
      expect(await store.chatgptSignInAttempts.removeExpired(SEEN, 100)).toBe(1)
    })
    expect(await stores[tag].chatgptSignInAttempts.get(ENDED_CHATGPT_ATTEMPT)).toBeUndefined()
    expect((await rowsOf(stores[other(tag)], other(tag))).chatgpt_sign_in_attempts).toHaveLength(2)
  })
})

/** The id of an operation row's first step: the workspace's own content (in its payload). */
const stepOf = (row: { payload: string } | undefined): string | undefined =>
  row && (JSON.parse(row.payload) as PersistedOperation).steps?.[0]?.id

describe('operations (modules/operations/store.ts)', () => {
  it.each(TAGS)('get, active, activeByGroup and history in %s read only its own', async (tag) => {
    const ops = stores[tag].operations
    const own = `${tag}-first`
    // The same id in both: each reads its own row, told by its step.
    expect(stepOf(await ops.get(opId('live')))).toBe(own)
    // An id only the other workspace holds is not there.
    await stores[other(tag)].operations.insert(operation(other(tag), 'only-other'))
    expect(await ops.get(opId('only-other'))).toBeUndefined()
    expect((await ops.active()).map((r) => [r.id, stepOf(r)])).toEqual([[opId('live'), own]])
    expect(stepOf(await ops.activeByGroup('lifecycle'))).toBe(own)
    expect((await ops.history()).map((r) => [r.id, stepOf(r)])).toEqual(
      ['live', 'finished', 'cleanup', 'approved-new', 'approved-old'].map((n) => [opId(n), own]),
    )
    expect((await ops.history('update', 1)).map((r) => r.id)).toEqual([opId('approved-new')])
    expect((await ops.pendingCleanup()).map((r) => [r.id, stepOf(r)])).toEqual([
      [opId('cleanup'), own],
    ])
    expect((await ops.approvedTarget('dev'))?.version).toBe(`${tag}-2`)
  })

  it.each(TAGS)('a cleanup pending in %s schedules its own operations.cleanup job', async (tag) => {
    // The write that first leaves a finished operation's cleanup pending schedules the retry
    // job (POD-8127) in the same transaction, in its own workspace only.
    await stores[tag].operations.update(
      operation(tag, 'live', {
        state: 'canceled',
        finishedAt: 2000,
        updatedAt: 2000,
        details: { cleanup: { status: 'pending' } },
      }),
    )
    expect(await stores[tag].database.jobs.get(WS[tag], 'operations.cleanup', '')).toMatchObject({
      kind: 'operations.cleanup',
    })
    expect(
      await stores[tag].database.jobs.get(WS[other(tag)], 'operations.cleanup', ''),
    ).toBeUndefined()
  })

  it.each(TAGS)('a group held in the other workspace is free in %s', async (tag) => {
    const ops = stores[tag].operations
    // The other's live `lifecycle` operation, of the same id, does not hold this workspace's
    // group.
    await ops.update(operation(tag, 'live', { state: 'done', finishedAt: 2000, updatedAt: 2000 }))
    expect((await stores[other(tag)].operations.activeByGroup('lifecycle'))?.id).toBe(opId('live'))
    await leavesOtherUnchanged(tag, async () => {
      expect(await ops.claimGroup(operation(tag, 'claimed', { createdAt: 3000 }))).toEqual({
        claimed: true,
      })
    })
    // And its own live operation does hold it.
    const refused = await ops.claimGroup(operation(tag, 'second', { createdAt: 4000 }))
    expect(refused).toMatchObject({ claimed: false, heldBy: { id: opId('claimed') } })
  })

  it.each(TAGS)('update and markTerminal in %s move only its own rows', async (tag) => {
    const ops = stores[tag].operations
    // An id only the other workspace holds: nothing to update here, nothing made.
    await stores[other(tag)].operations.insert(operation(other(tag), 'only-other'))
    await leavesOtherUnchanged(tag, async () => {
      await ops.update(
        operation(tag, 'only-other', { state: 'done', finishedAt: 2000, updatedAt: 2000 }),
      )
      await ops.markTerminal(opId('only-other'), 'failed', 2000)
    })
    expect(await ops.get(opId('only-other'))).toBeUndefined()
    // The ids both hold move in this workspace only.
    await leavesOtherUnchanged(tag, async () => {
      await ops.update(operation(tag, 'live', { updatedAt: 1500 }))
      await ops.markTerminal(opId('finished'), 'canceled', 2000)
    })
    expect((await ops.get(opId('live')))?.updatedAt).toBe(1500)
    expect((await ops.get(opId('finished')))?.state).toBe('canceled')
    expect((await stores[other(tag)].operations.get(opId('finished')))?.state).toBe('done')
  })

  it.each(TAGS)('sweepRetention in %s sweeps only its own history', async (tag) => {
    const ops = stores[tag].operations
    await leavesOtherUnchanged(tag, async () => {
      expect(await ops.sweepRetention('test', 0)).toBe(2)
      // The newest settled approval per channel is kept; the older one goes.
      expect(await ops.sweepRetention('update', 0)).toBe(1)
    })
    expect((await ops.history()).map((r) => r.id)).toEqual([opId('live'), opId('approved-new')])
    expect(await stores[other(tag)].operations.history()).toHaveLength(5)
  })
})

describe('update recovery (modules/updates/recovery-store.ts) is the workspace’s (POD-8192)', () => {
  it('each workspace reads and writes its own checkpoint', async () => {
    const snapshot = (lastGrantAuthority: number): UpdateRecoverySnapshot => ({
      format: 1,
      lastGrantAuthority,
      targets: [],
      machines: [],
      grants: [],
      rollouts: [],
    })
    expect(await stores.a.updateRecovery.read()).toBeUndefined()
    await stores.a.updateRecovery.write(() => snapshot(1))
    expect(await stores.b.updateRecovery.read()).toBeUndefined()
    await stores.b.updateRecovery.write(() => snapshot(2))
    expect(await stores.a.updateRecovery.read()).toEqual(snapshot(1))
    expect(await stores.b.updateRecovery.read()).toEqual(snapshot(2))
    const rows = await storeSql(stores.a).all(
      sql`SELECT workspace_id FROM workspace_meta WHERE key = 'updates.execution.v1' ORDER BY workspace_id`,
    )
    expect(rows).toHaveLength(2)
    expect(
      await storeSql(stores.a).all(sql`SELECT key FROM meta WHERE key = 'updates.execution.v1'`),
    ).toEqual([])
  })

  it('each workspace keeps its own fleet channel', async () => {
    expect(await stores.a.machines.recordContext.setFleetChannel('dev')).toBe(true)
    expect(await stores.b.machines.recordContext.setFleetChannel('edge')).toBe(true)
    expect((await stores.a.machines.recordContext.read()).fleetChannel).toBe('dev')
    expect((await stores.b.machines.recordContext.read()).fleetChannel).toBe('edge')
  })
})

/**
 * THE SAME ID UPSERTED FIRST IN THE OTHER WORKSPACE (POD-7024): every ON CONFLICT target leads with workspace_id,
 * so an upsert in A of an id B already holds makes A its own row, B's row stays byte for byte
 * as it was, and A's second upsert of the id updates A's row only.
 */
describe('the same id in both workspaces, upserted through the repository (POD-7024)', () => {
  it("makes a second row, leaves the other workspace's as it was, and updates only its own", async () => {
    const rowsIn = async (store: SessionStore, ws: string) =>
      await storeSql(store).all(
        sql`SELECT * FROM quota_windows WHERE workspace_id = ${ws} AND account_key = ${SAME}`,
      )
    const SAME = 'claude-code::same@example.com'
    const { a, b } = stores
    await b.quotaHistory.record(sample('b', { accountKey: SAME }), SAMPLING)
    const before = await rowsIn(b, WS.b)
    await a.quotaHistory.record(sample('a', { accountKey: SAME }), SAMPLING)
    expect(await rowsIn(a, WS.a)).toHaveLength(1)
    expect(await rowsIn(b, WS.b)).toEqual(before)
    await a.quotaHistory.record(
      sample('a', { accountKey: SAME, usedPercent: 40, atMs: SEEN + SAMPLING }),
      SAMPLING,
    )
    expect(await rowsIn(a, WS.a)).toEqual([expect.objectContaining({ peak_percent: 40 })])
    expect(await rowsIn(b, WS.b)).toEqual(before)
  })
})
