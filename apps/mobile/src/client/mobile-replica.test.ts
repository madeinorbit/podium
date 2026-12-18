/** Mobile kernel assembly: durable queue, cold-start paint and principal isolation. */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eraseGoneWorkspace } from '@podium/client-core/accounts'
import type { PodiumClientApi } from '@podium/client-core/api'
import { DraftStore } from '@podium/client-core/conversation'
import {
  type ComposerAttachment,
  EMPTY_FIRST_TASK_DRAFT,
  readFirstTaskDraft,
  serializeFirstTaskDraft,
} from '@podium/client-core/first-task-draft'
import type { NoticeSink } from '@podium/client-core/notices'
import {
  createAsyncStorageReplicaStorage,
  principalKeyPrefix,
  REPLICA_KEY_PREFIX,
  type Replica,
  type StorageApi,
} from '@podium/client-core/replica'
import {
  classifyAuthStatus,
  type LegacyIdentityEvidence,
  type TranscriptDatabases,
} from '@podium/client-core/replica-assembly'
import type { CreateEngineOutbox, EngineOutbox } from '@podium/client-core/runtime-root'
import { openSqliteTranscriptBackend } from '@podium/client-core/transcript-store'
import { openLegacyDeviceKeys } from '@podium/client-core/ui'
import { FIRST_TASK_ACTIVATION_DRAFT_KEY } from '@podium/client-core/ui-state'
import { asMutationId, asSessionId, IssueProjection } from '@podium/model'
import type { SqlDatabaseLike } from '@podium/sync/adapters/mobile-sqlite'
import { Platform } from 'react-native'
import { afterEach, describe, expect, it, vi } from 'vitest'

// AsyncStorage's native CommonJS entry requires React Native directly, outside
// Vite's source aliasing, and therefore asks Node to parse React Native's Flow.
// This suite injects storage into openMobileReplica and never uses the package;
// keep the composition-root import on the same inert storage boundary.
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getAllKeys: async () => [],
    getItem: async () => null,
    setItem: async () => {},
    removeItem: async () => {},
  },
}))
// The replica assembler is below the server-selection UI. Keep this focused
// suite on that boundary rather than importing Expo Router's externalized CJS
// graph, whose direct React Native require cannot use Vite's web alias.
vi.mock('./ServerProfileGate', () => ({ useOptionalServerProfile: () => null }))

import { CLIENT_WIRE_VERSION } from '@podium/protocol'
import { DEMO_ISSUES } from './demoData'
import type { MobileReplicaDeps } from './MobileClientProvider'
import { openMobileReplica } from './MobileClientProvider'

/**
 * An authority that delivers NOTHING. Used so a cold-start paint assertion can
 * only pass if the durable store is wired — a live feed cannot rescue it.
 */

// ---------------------------------------------------------------------------
// A REAL ENGINE, OR NOTHING
// ---------------------------------------------------------------------------

interface DatabaseConstructor {
  new (file: string): SqlDatabaseLike
}

/**
 * The runtime's own SQLite, or a refusal.
 *
 * Resolved the same way `packages/sync`'s adapter suites resolve it, and duplicated
 * here on purpose rather than imported: `test-support.ts` is deliberately absent
 * from `@podium/sync/adapters/mobile-sqlite`'s barrel because it imports `node:fs`,
 * and adding an export subpath to reach it would put a Node builtin on a
 * browser-entrypoint's public surface to save nine lines in one test.
 *
 * It THROWS rather than substituting a Map. A fake engine makes every durability
 * assertion below pass for the wrong reason — which is the whole failure class this
 * file exists inside.
 */
async function resolveSqlite(): Promise<(file: string) => SqlDatabaseLike> {
  const attempts: string[] = []
  for (const [specifier, exportName] of [
    ['bun:sqlite', 'Database'],
    ['node:sqlite', 'DatabaseSync'],
  ] as const) {
    try {
      const module = (await import(/* @vite-ignore */ specifier)) as Record<string, unknown>
      const Database = module[exportName] as DatabaseConstructor | undefined
      if (typeof Database !== 'function') {
        attempts.push(`${specifier}: no ${exportName}`)
        continue
      }
      return (file) => new Database(file)
    } catch (error) {
      attempts.push(`${specifier}: ${(error as Error).message}`)
    }
  }
  throw new Error(`no real SQLite in this runtime — refusing a fake (${attempts.join('; ')})`)
}

const openSqlite = await resolveSqlite()

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function freshDatabaseFile(): string {
  const directory = mkdtempSync(join(tmpdir(), 'podium-mobile-replica-'))
  directories.push(directory)
  return join(directory, 'replica.db')
}

/** Every outbox row, through a CONNECTION OF ITS OWN — never the store's mirror. */
function durableOutbox(file: string): { mutationId: string; record: Record<string, unknown> }[] {
  // A store that never created a table is an absent region, not an error: reading a
  // file the migration declined to write to is a legitimate case below.
  if (!fileExists(file)) return []
  const db = openSqlite(file)
  try {
    const tables = new Set(
      (
        db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as {
          name: string
        }[]
      ).map((row) => row.name),
    )
    if (!tables.has('outbox')) return []
    return (
      db.prepare(`SELECT mutation_id, record FROM outbox ORDER BY ordinal ASC`).all() as {
        mutation_id: string
        record: string
      }[]
    ).map((row) => ({
      mutationId: row.mutation_id,
      record: JSON.parse(row.record) as Record<string, unknown>,
    }))
  } finally {
    db.close()
  }
}

function durableEntityCount(file: string, principal: string): number {
  if (!fileExists(file)) return 0
  const db = openSqlite(file)
  try {
    const tables = new Set(
      (
        db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as {
          name: string
        }[]
      ).map((row) => row.name),
    )
    if (!tables.has('entities')) return 0
    const row = db
      .prepare('SELECT COUNT(*) AS count FROM entities WHERE principal = ?')
      .get(principal) as { count: number }
    return row.count
  } finally {
    db.close()
  }
}

function fileExists(file: string): boolean {
  try {
    readFileSync(file)
    return true
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// THE LEGACY DEVICE
// ---------------------------------------------------------------------------

/**
 * The hydrated AsyncStorage bridge, as the provider passes it.
 *
 * A Map-backed `StorageApi` is not a stand-in here: `createAsyncStorageReplicaStorage`
 * returns exactly this shape — a synchronous map over a hydrated snapshot — and the
 * async write-behind it wraps is the bridge's business, not this file's.
 */
function deviceStorage(entries: Record<string, string>): StorageApi & { keys(): string[] } {
  const data = new Map(Object.entries(entries))
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
    keys: () => [...data.keys()],
  }
}

const SINGLE_ACCOUNT: LegacyIdentityEvidence = { kind: 'single-account', principal: 'default' }

/**
 * THE ENGINE'S QUEUE, BUILT THE WAY THE PROVIDER BUILDS IT (POD-2073).
 *
 * These cases used to read `replica.outboxStorage()`, which on mobile resolved
 * to a pair of `OutboxStorage` views over the SQLite outbox rows. Those views
 * are gone: the kernel `Outbox` drives those records now, on both platforms, and
 * a second `OutboxStorage` driver over them was the arrangement `facade.ts`
 * rules out. `outboxStorage()` still answers — with the side cache — so reading
 * it here would have kept passing while asserting nothing about the queue.
 *
 * So the observation point moves to the queue itself. `pending()` is what the
 * engine will replay and `deadLetters()` is what it has parked, which is the
 * distinction every case below turns on.
 *
 * OFFLINE BY CONSTRUCTION. `isOnline: () => false` because this file's subject is
 * what the store holds, not what a transport does with it — and the stub api
 * would otherwise be handed a user's migrated writes to "send", which is a
 * different test in a different file.
 */
function engineOutbox(opened: {
  createOutboxFn: CreateEngineOutbox
  replica: Replica
}): EngineOutbox {
  return opened.createOutboxFn({
    api: STUB_API,
    replica: opened.replica,
    notices: { error: () => {}, info: () => {} } as unknown as NoticeSink,
    isOnline: () => false,
  })
}

/** Enough of a client to construct the queue, and deliberately not enough to
 *  send: a case here that reached the network would be lying about its subject. */
const STUB_API = {} as unknown as PodiumClientApi

async function open(args: {
  file: string
  storage: StorageApi & { keys?: () => string[] }
  api?: PodiumClientApi
  evidence?: LegacyIdentityEvidence
  /** WHO IS SIGNED IN. Omitted, the pre-identity default stands (the legacy
   *  arm the cases above exercise); named, the store is opened under that
   *  principal's namespace and nobody else's. */
  principal?: string
  clientPrincipal?: string
  /** Defaults to a silent authority so cold-start cases cannot be rescued by a feed. */
  httpSync?: MobileReplicaDeps['httpSync']
  pendingPrincipalCleanups?: readonly {
    principal: string
    complete(): Promise<void>
  }[]
  flushStorage?: () => Promise<void>
  /** Chat history databases; omitted, the assembly opens none. */
  transcripts?: TranscriptDatabases
}) {
  const degradations: string[] = []
  let snapshot: ReturnType<typeof bootstrapFrame> | undefined
  const fixtureHttp: MobileReplicaDeps['httpSync'] = {
    origin: 'https://fixture.test',
    streamingFetch: {
      fetch: async () => {
        if (!snapshot) throw new Error('silent test authority')
        const records = [
          {
            type: 'syncMeta',
            kindTokens: {},
            formatVersion: 1,
            mode: 'snapshot',
            transferId: 'fixture',
            feedId: snapshot.feedId,
            epoch: snapshot.epoch,
            seq: snapshot.seq,
            minAvailableSeq: 0,
            wireVersion: CLIENT_WIRE_VERSION,
            wireSchemaDigest: '0123456789abcdef',
            totalRows: snapshot.changes.length,
          },
          snapshot,
          {
            type: 'syncComplete',
            transferId: 'fixture',
            seq: snapshot.seq,
            records: 1,
            rows: snapshot.changes.length,
          },
        ]
        return new Response(records.map((record) => JSON.stringify(record)).join('\n') + '\n', {
          headers: { 'content-type': 'application/x-ndjson' },
        })
      },
    },
  }
  const opened = await openMobileReplica({
    api: args.api ?? STUB_API,
    openStore: async () => {
      const { SqliteSyncStore } = await import('@podium/sync/adapters/mobile-sqlite')
      return SqliteSyncStore.open({
        openDatabase: () => openSqlite(args.file),
        deleteDatabase: () => rmSync(args.file, { force: true }),
        onDegraded: (degradation) =>
          degradations.push(
            `Offline changes may not survive a restart on this device (${degradation.cause}).`,
          ),
      })
    },
    storage: args.storage,
    clientPrincipal: args.clientPrincipal,
    ...(args.principal !== undefined ? { principal: args.principal } : {}),
    ...(args.storage.keys !== undefined ? { enumerateKeys: args.storage.keys } : {}),
    ...(args.pendingPrincipalCleanups !== undefined
      ? { pendingPrincipalCleanups: args.pendingPrincipalCleanups }
      : {}),
    ...(args.flushStorage !== undefined ? { flushStorage: args.flushStorage } : {}),
    ...(args.transcripts !== undefined ? { transcripts: args.transcripts } : {}),
    evidence: args.evidence ?? SINGLE_ACCOUNT,
    httpSync: args.httpSync ?? fixtureHttp,
    onDegraded: (message) => degradations.push(message),
    now: () => 1_700_000_009_000,
  })
  return {
    ...opened,
    degradations,
    setSnapshot: (frame: ReturnType<typeof bootstrapFrame>) => {
      snapshot = frame
    },
  }
}

/** Seed one issue into the durable entity cache of an already-opened store. */
function seedIssue(
  store: { viewFor(principal: string): { cache: { applyAtomic(m: unknown): void } } },
  principal: string,
  issue: { id: string; title: string },
): void {
  store.viewFor(principal).cache.applyAtomic({
    operations: [
      {
        kind: 'upsert',
        entity: 'issueProjection',
        entityId: issue.id,
        value: { id: issue.id, title: issue.title, status: 'open' },
        provenance: {
          seq: 1,
          originId: 'o',
          causationId: 'c',
          mutationId: asMutationId('m-seed'),
        },
      },
    ],
    cursor: { feedId: 'feed', epoch: 'e1', seq: 1 },
  })
}

// ---------------------------------------------------------------------------

describe('the mobile replica composition root', () => {
  it.each([
    'ios',
    'android',
    'web',
  ] as const)('recovers interrupted draft uploads only for native cold boot on %s', async (platform) => {
    const originalOS = Platform.OS
    Platform.OS = platform
    const principal = JSON.stringify(['installation-a', 'alice'])
    const uploading: ComposerAttachment = {
      id: 'interrupted-chip',
      name: 'unfinished.pdf',
      previewUri: '',
      state: 'uploading',
    }
    const ready: ComposerAttachment = {
      id: 'completed-chip',
      name: 'shot.png',
      previewUri: '',
      state: 'ready',
      ref: { id: 'held-image', filename: 'shot.png', mediaType: 'image/png', kind: 'image' },
    }
    const uiKey = `${principalKeyPrefix(REPLICA_KEY_PREFIX, principal)}.uistate.v1`
    const storage = deviceStorage({
      [uiKey]: JSON.stringify({
        [FIRST_TASK_ACTIVATION_DRAFT_KEY]: serializeFirstTaskDraft({
          ...EMPTY_FIRST_TASK_DRAFT,
          title: 'Keep the prompt and ready file',
          attachments: [uploading, ready],
        }),
      }),
    })
    let opened: Awaited<ReturnType<typeof open>> | undefined
    try {
      opened = await open({ file: freshDatabaseFile(), storage, principal })
      const expected = {
        title: 'Keep the prompt and ready file',
        attachments: [
          platform === 'web'
            ? uploading
            : {
                ...uploading,
                state: 'failed',
                error: 'Upload interrupted. Remove and attach the file again.',
              },
          ready,
        ],
      }
      // The runtime opens this replica's device keys at boot (upstream's draft store).
      const device = openLegacyDeviceKeys(opened.replica.deviceStorage())
      expect(readFirstTaskDraft(device.get(FIRST_TASK_ACTIVATION_DRAFT_KEY))).toMatchObject(
        expected,
      )
      const checkpoint = JSON.parse(storage.getItem(uiKey) ?? '{}')
      expect(readFirstTaskDraft(checkpoint[FIRST_TASK_ACTIVATION_DRAFT_KEY])).toMatchObject(
        expected,
      )
    } finally {
      await opened?.dispose()
      Platform.OS = originalOS
    }
  })

  it('erases a tombstoned profile replica before completing its durable cleanup intent', async () => {
    const file = freshDatabaseFile()
    const device = deviceStorage({})
    const stalePrincipal = 'server:old-profile:user:user%3Aadmin'
    const stalePrefix = principalKeyPrefix(REPLICA_KEY_PREFIX, stalePrincipal)
    const seeded = await open({ file, storage: device, principal: stalePrincipal })
    seedIssue(seeded.store, stalePrincipal, { id: 'i-stale', title: 'private old-server work' })
    device.setItem(`${stalePrefix}.draft.v1`, 'private old-server draft')
    await seeded.store.settled()
    seeded.store.close()

    let flushed = false
    let completed = false
    const current = await open({
      file,
      storage: device,
      principal: 'server:new-profile:user:user%3Aadmin',
      flushStorage: async () => {
        flushed = true
      },
      pendingPrincipalCleanups: [
        {
          principal: stalePrincipal,
          complete: async () => {
            expect(flushed).toBe(true)
            expect(
              device.keys().some((key) => key === stalePrefix || key.startsWith(`${stalePrefix}.`)),
            ).toBe(false)
            expect(durableEntityCount(file, stalePrincipal)).toBe(0)
            completed = true
          },
        },
      ],
    })

    expect(completed).toBe(true)
    current.store.close()
  })

  it('leaves cleanup incomplete after a storage failure so the same tombstone can retry', async () => {
    const file = freshDatabaseFile()
    const device = deviceStorage({})
    const stalePrincipal = 'server:old-profile:user:user%3Aadmin'
    let completed = 0
    const cleanup = {
      principal: stalePrincipal,
      complete: async () => {
        completed += 1
      },
    }

    await expect(
      open({
        file,
        storage: device,
        principal: 'server:new-profile:user:user%3Aadmin',
        pendingPrincipalCleanups: [cleanup],
        flushStorage: async () => {
          throw new Error('write-behind flush failed')
        },
      }),
    ).rejects.toThrow('write-behind flush failed')
    expect(completed).toBe(0)

    const retried = await open({
      file,
      storage: device,
      principal: 'server:new-profile:user:user%3Aadmin',
      pendingPrincipalCleanups: [cleanup],
      flushStorage: async () => {},
    })
    expect(completed).toBe(1)
    retried.store.close()
  })

  it('a write through the queue lands in SQLite, not in the legacy key space', async () => {
    const file = freshDatabaseFile()
    const device = deviceStorage({})
    const opened = await open({ file, storage: device })

    const queue = engineOutbox(opened)
    // The kernel queue mints the id, so what identifies the row here is the
    // CONTRACT it was authored under — which is also the thing a replay is
    // judged against, and the thing a lossy write would lose.
    await queue.enqueue('dismissOffer', {
      sessionId: asSessionId('s9'),
      offerCreatedAt: '2026-11-05T00:00:00.000Z',
    })

    // `enqueue` resolves only after the durable commit (ADR 6 D4.3), and this
    // reads through a SEPARATE connection: the store's in-memory mirror cannot
    // answer for the file.
    const rows = durableOutbox(file)
    expect(rows).toHaveLength(1)
    expect((rows[0]?.record.command as { name: string }).name).toBe('sessions.dismissOffer')
    expect(rows[0]?.record.input).toEqual({
      sessionId: 's9',
      offerCreatedAt: '2026-11-05T00:00:00.000Z',
    })
    expect(rows[0]?.record.state).toBe('queued')
    queue.dispose()
    // Side-cache may write ui-state keys under the principal prefix; the outbox
    // and entity rows must NOT land on AsyncStorage (ADR 6 D1).
    expect(device.keys()).toContain('podium.replica.principal.default.namespace.v1')
    expect(device.keys().some((k) => k.includes('outbox'))).toBe(false)
    expect(
      device.keys().some((k) => k.includes('sessions') || k.includes('issueProjections')),
    ).toBe(false)
  })

  it('discards and re-bootstraps: after an unattributable open nothing paints from cache', async () => {
    const file = freshDatabaseFile()
    const device = deviceStorage({})

    // Seed the SQLite entity cache under an attributable open first, so the
    // refusal has something real to discard — otherwise empty-after-refuse is
    // indistinguishable from never having rows. Close without erase so the
    // bytes remain for the second open to refuse.
    const seeded = await open({ file, storage: deviceStorage({}) })
    seedIssue(seeded.store, seeded.principal, { id: 'i-seed', title: 'should not survive' })
    await seeded.store.settled()
    expect(seeded.replica.rows('issueProjections').map((r) => r.id)).toEqual(['i-seed'])
    seeded.store.close()

    const { replica, degradations } = await open({
      file,
      storage: device,
      evidence: { kind: 'unknown' },
    })
    // AND THE USER IS TOLD, in plain words (POD-4002): the reason code is a log
    // field, never copy.
    expect(degradations).toContain('Refreshing your data after the upgrade — this happens once.')
    expect(degradations.some((line) => /discarded-/.test(line))).toBe(false)

    const hydrated = await replica.hydrate()
    expect(hydrated.sessions).toEqual([])
    expect(hydrated.issueProjections).toEqual([])
    expect(hydrated.cursor).toBeNull()
  })

  it('hands the provider a kernel queue, already open over this principal', async () => {
    // The wiring itself, asserted where it is easy to LOSE: the provider passes
    // `createOutboxFn` to `StoreProvider`, and an assembly that stopped
    // returning one would leave the engine building its own compatibility queue
    // over `replica.outboxStorage()` — the side cache — with the durable SQLite
    // rows driven by nobody. Every queued offline write would go invisible and
    // unsent, and every case above would still be green, because they read the
    // store rather than the seam.
    const file = freshDatabaseFile()
    const opened = await open({ file, storage: deviceStorage({}) })
    expect(typeof opened.createOutboxFn).toBe('function')

    const queue = engineOutbox(opened)
    expect(queue.pending()).toHaveLength(0)
    // CONSUMED ONCE. Two engines over one durable queue is two writers on the
    // same records, so the factory refuses rather than handing out a second.
    expect(() => engineOutbox(opened)).toThrow()
    queue.dispose()
  })

  it('exposes a v2 feed sink so the hub advertises wire 2', async () => {
    const file = freshDatabaseFile()
    const { feed } = await open({ file, storage: deviceStorage({}) })
    expect(typeof feed.connected).toBe('function')
    expect(typeof feed.disconnected).toBe('function')
    expect(typeof feed.frame).toBe('function')
    expect(feed.syncHttp).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// COLD-START PAINT — the empty-slice failure POD-1241 exists to close
// ---------------------------------------------------------------------------

describe('cold-start paint from the durable store (POD-1241)', () => {
  it('a cold start over a populated store paints the rows when the authority delivers nothing', async () => {
    const file = freshDatabaseFile()

    // First process: adopt, seed durable rows, settle, tear down.
    const first = await open({ file, storage: deviceStorage({}) })
    seedIssue(first.store, first.principal, { id: 'i-cold', title: 'from disk' })
    await first.store.settled()
    expect(first.replica.rows('issueProjections').map((r) => r.id)).toEqual(['i-cold'])
    // Do NOT erase — we want the file to survive for the second open. Close the
    // store so the second open is a true process-boundary re-read.
    first.store.close()

    // Second process: same file, empty legacy device, SILENT authority.
    // If paint came only from the feed, this goes red. If the store is wired,
    // the rows are already durable and hydrate without a single frame.
    const cold = await open({
      file,
      storage: deviceStorage({}),
    })
    const hydrated = await cold.replica.hydrate()
    expect(hydrated.issueProjections).toMatchObject([{ id: 'i-cold', title: 'from disk' }])
    expect(cold.replica.rows('issueProjections').map((r) => r.id)).toEqual(['i-cold'])
    // Cursor survived too — a cold start that forgot the watermark would look
    // caught up forever or force a needless full bootstrap.
    expect(hydrated.cursor).toBe(1)
  })

  it('the same assertion goes red when the store is empty and the authority is silent', async () => {
    // THE FAILURE PROOF for the case above. Without this, a test that only
    // ever ran against a live feed (or that never asserted rows) could not
    // distinguish "working" from "empty and quiet" — the whole hazard.
    const file = freshDatabaseFile()
    const cold = await open({
      file,
      storage: deviceStorage({}),
    })
    const hydrated = await cold.replica.hydrate()
    expect(hydrated.issueProjections).toEqual([])
    expect(cold.replica.rows('issueProjections')).toEqual([])
    expect(hydrated.cursor).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// FEED DELIVERY — empty-handler trap (POD-279 goal)
// ---------------------------------------------------------------------------
//
// A test that only asserts "no rows after a quiet feed" passes identically
// against a correct empty world AND against a sink that drops every frame.
// Drive a feed that CARRIES rows and assert they arrive; assert empty separately.

/** Wait until `probe` is true, or fail with `label` (no silent hangs). */
async function waitUntil(label: string, probe: () => boolean, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (probe()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error(`timed out waiting for ${label}`)
}

function bootstrapFrame(args: {
  seq: number
  changes: {
    seq: number
    entity: string
    entityId: string
    value: Record<string, unknown>
  }[]
}) {
  return {
    type: 'feedBootstrap' as const,
    feedId: 'feed',
    epoch: 'e1',
    fromSeq: 0,
    seq: args.seq,
    minAvailableSeq: 0,
    last: true,
    changes: args.changes.map((c) => ({
      seq: c.seq,
      entity: c.entity,
      entityId: c.entityId,
      op: 'upsert' as const,
      value:
        c.entity === 'issueProjection'
          ? IssueProjection.parse({
              repoPath: '/fixture',
              seq: c.seq,
              description: { value: '' },
              intentOrigin: 'human',
              isDraftVessel: false,
              owner: 'viewer',
              visibility: 'personal',
              createdBy: { actor: { kind: 'user', id: 'viewer' }, onBehalfOf: 'viewer' },
              blockedByNotes: [],
              stage: 'backlog',
              worktreePath: '',
              branch: '',
              parentBranch: '',
              defaultModel: 'auto',
              defaultEffort: 'auto',
              defaultAgent: 'codex',
              priority: 2,
              type: 'task',
              pinned: false,
              needsHuman: false,
              labels: [],
              deps: [],
              dependents: [],
              ready: true,
              blocked: false,
              deferred: false,
              childCount: 0,
              childDoneCount: 0,
              createdAt: '2026-01-01T00:00:00Z',
              updatedAt: '2026-01-01T00:00:00Z',
              archived: false,
              ...c.value,
            })
          : c.value,
    })),
  }
}

/** Supply a finite HTTP response before connecting the shared replica. */
function onlineWithBootstrap(
  opened: Awaited<ReturnType<typeof open>>,
  frame: ReturnType<typeof bootstrapFrame>,
): void {
  opened.setSnapshot(frame)
  opened.feed.connected(false)
}

describe('feed delivery through the assembled sink (POD-1241)', () => {
  it('publishes one React notification burst for a large bootstrap install', async () => {
    const file = freshDatabaseFile()
    const opened = await open({ file, storage: deviceStorage({}) })
    const paintedSizes: number[] = []
    opened.replica.subscribeRows('issueProjections', () => {
      paintedSizes.push(opened.replica.rows('issueProjections').length)
    })
    const changes = Array.from({ length: 1_000 }, (_, index) => ({
      seq: index + 1,
      entity: 'issueProjection',
      entityId: `i-batch-${index}`,
      value: { id: `i-batch-${index}`, title: `Issue ${index}`, status: 'open' },
    }))

    onlineWithBootstrap(opened, bootstrapFrame({ seq: changes.length, changes }))

    await waitUntil('large bootstrap install', () => opened.replica.getCursor() === changes.length)
    expect(opened.replica.rows('issueProjections')).toHaveLength(changes.length)
    // Without the mobile composition root's batchEvents hook this is 1,001
    // synchronous drains (one per row plus bootstrap-installed), which is the
    // measured multi-second input freeze this regression guards.
    expect(paintedSizes).toEqual([changes.length])
  })

  it('a bootstrap that carries rows paints them — proves the sink is not a silent drop', async () => {
    const file = freshDatabaseFile()
    const opened = await open({ file, storage: deviceStorage({}) })

    // Pre-project empty so a missing onKernelEvent fan-out cannot be masked:
    // the facade caches the empty projection, and only onKernelEvent clears it.
    // Without that wiring, the store would hold the row and rows() would still
    // answer empty — the empty-handler failure mode, one layer down.
    expect(opened.replica.rows('issueProjections')).toEqual([])

    onlineWithBootstrap(
      opened,
      bootstrapFrame({
        seq: 1,
        changes: [
          {
            seq: 1,
            entity: 'issueProjection',
            entityId: 'i-feed',
            value: { id: 'i-feed', title: 'from feed', status: 'open' },
          },
        ],
      }),
    )

    await waitUntil(
      'feed bootstrap to paint i-feed (got: ' +
        JSON.stringify(opened.replica.rows('issueProjections').map((r) => r.id)) +
        ')',
      () => opened.replica.rows('issueProjections').some((r) => r.id === 'i-feed'),
    )
    expect(opened.replica.rows('issueProjections').map((r) => r.id)).toEqual(['i-feed'])
    expect(opened.replica.getCursor()).toBe(1)
  })

  it('an empty bootstrap paints empty with a cursor — correct empty, not a drop', async () => {
    // Separated from the case above on purpose. Empty alone cannot prove the
    // sink works; together with "carries rows", empty is "correctly empty".
    const file = freshDatabaseFile()
    const opened = await open({ file, storage: deviceStorage({}) })
    expect(opened.replica.rows('issueProjections')).toEqual([])

    onlineWithBootstrap(opened, bootstrapFrame({ seq: 3, changes: [] }))

    await waitUntil(
      'empty bootstrap to establish cursor=3 (got: ' + String(opened.replica.getCursor()) + ')',
      () => opened.replica.getCursor() === 3,
    )
    expect(opened.replica.rows('issueProjections')).toEqual([])
    expect(opened.replica.getCursor()).toBe(3)
  })

  it('a delta after bootstrap adds the row the empty case cannot see', async () => {
    const file = freshDatabaseFile()
    const opened = await open({ file, storage: deviceStorage({}) })
    expect(opened.replica.rows('issueProjections')).toEqual([])

    onlineWithBootstrap(opened, bootstrapFrame({ seq: 1, changes: [] }))
    await waitUntil('cursor after empty bootstrap', () => opened.replica.getCursor() === 1)

    opened.feed.frame({
      type: 'feedDelta',
      feedId: 'feed',
      epoch: 'e1',
      fromSeq: 1,
      seq: 2,
      minAvailableSeq: 0,
      changes: [
        {
          seq: 2,
          entity: 'issueProjection',
          entityId: 'i-delta',
          op: 'upsert',
          value: { id: 'i-delta', title: 'from delta', status: 'open' },
        },
      ],
    } as never)

    await waitUntil(
      'delta to paint i-delta (got: ' +
        JSON.stringify(opened.replica.rows('issueProjections').map((r) => r.id)) +
        ')',
      () => opened.replica.rows('issueProjections').some((r) => r.id === 'i-delta'),
    )
    expect(opened.replica.rows('issueProjections').map((r) => r.id)).toEqual(['i-delta'])
    expect(opened.replica.getCursor()).toBe(2)
  })

  /**
   * POD-541 — the offline task-detail gap.
   *
   * Painting after a delta is not enough: a reload (or a notification link
   * opened while the server is unreachable) must still see that row. The cold-
   * start case above seeds through `applyAtomic` directly; this one arrives
   * ONLY over the feed, which is the path create-task takes in production.
   * Without this, "feed paints" and "disk has the row" can diverge and the
   * offline detail screen reports "Task not found" for a task that existed.
   */
  it('a feed delta is durable across process reopen (POD-541)', async () => {
    const file = freshDatabaseFile()
    const first = await open({ file, storage: deviceStorage({}) })

    onlineWithBootstrap(first, bootstrapFrame({ seq: 1, changes: [] }))
    await waitUntil('cursor after empty bootstrap', () => first.replica.getCursor() === 1)

    first.feed.frame({
      type: 'feedDelta',
      feedId: 'feed',
      epoch: 'e1',
      fromSeq: 1,
      seq: 2,
      minAvailableSeq: 0,
      changes: [
        {
          seq: 2,
          entity: 'issueProjection',
          entityId: 'i-offline',
          op: 'upsert',
          value: { id: 'i-offline', title: 'must survive reload', status: 'open' },
        },
      ],
    } as never)
    await waitUntil('delta paint before close', () =>
      first.replica.rows('issueProjections').some((r) => r.id === 'i-offline'),
    )
    // No await of a flush API: SQLite commits inside applyAtomic, so the file
    // must already hold the row before we tear the process down.
    await first.store.settled()
    first.store.close()

    const cold = await open({
      file,
      storage: deviceStorage({}),
    })
    const hydrated = await cold.replica.hydrate()
    expect(hydrated.issueProjections).toMatchObject([
      { id: 'i-offline', title: 'must survive reload' },
    ])
    expect(cold.replica.rows('issueProjections').map((r) => r.id)).toEqual(['i-offline'])
    expect(hydrated.cursor).toBe(2)
  })
})

// ---------------------------------------------------------------------------
// PER-PRINCIPAL LOCAL STATE ACROSS A USER SWITCH (POD-332, doc §3.1/§3.2)
// ---------------------------------------------------------------------------
//
// WHY THIS IS A MOBILE CASE AND NOT A WEB ONE. The phone process is long-lived:
// it is backgrounded and foregrounded rather than reloaded, so a user switch can
// happen with the previous principal's engine still warm in the same process.
// The failure it must not have is specific and silent — a cursor left by the
// previous principal makes a NEW principal's empty slice look permanently
// caught up, so `changesSince(N)` answers "nothing new" over a world that
// person has never received, and no rung of the healing ladder detects it.
//
// Every case below therefore asserts on the SECOND principal, not the first.

describe('local persistence is per-principal on mobile (doc §3.2)', () => {
  it('a hosted move erases the old feed and starts the same member with no cursor', async () => {
    const file = freshDatabaseFile()
    const storage = deviceStorage({})
    const principal = JSON.stringify(['source-installation', 'member'])
    const old = await open({ file, storage, principal })
    seedIssue(old.store, principal, { id: 'old', title: 'Cached issue' })
    await old.store.settled()
    expect(old.replica.getCursor()).toBe(1)
    await old.erase()
    await old.dispose()
    for (const id of [JSON.stringify(['ws_cloud', 'member']), principal]) {
      const current = await open({ file, storage, principal: id })
      expect(current.replica.getCursor()).toBeNull()
      expect(current.replica.rows('issueProjections')).toEqual([])
      await current.dispose()
    }
  })

  it("a user switch in a live process never adopts the previous principal's rows or cursor", async () => {
    const file = freshDatabaseFile()
    const device = deviceStorage({})

    // Alice, signed in, with durable rows and a cursor.
    const alice = await open({ file, storage: device, principal: 'alice' })
    seedIssue(alice.store, 'alice', { id: 'i-alice', title: 'alice private work' })
    await alice.store.settled()
    expect(alice.replica.rows('issueProjections').map((r) => r.id)).toEqual(['i-alice'])
    expect(alice.replica.getCursor()).toBe(1)

    // BACKGROUND → FOREGROUND ACROSS A SWITCH. The process survives, so Alice's
    // store is still open; Bob signs in and the engine is rebuilt on his
    // namespace. Nothing is torn down first, which is exactly the case a
    // reload-based test cannot reach.
    const bob = await open({ file, storage: device, principal: 'bob' })

    expect(bob.principal).toBe('bob')
    expect(bob.replica.rows('issueProjections')).toEqual([])
    // THE SILENT ONE. A cursor is what makes an empty slice look caught up.
    expect(bob.replica.getCursor()).toBeNull()
    const hydrated = await bob.replica.hydrate()
    expect(hydrated.issueProjections).toEqual([])
    expect(hydrated.cursor).toBeNull()

    // And Alice's rows are not merely hidden from Bob's projection — they are
    // under her own namespace, which is what makes the isolation structural
    // rather than a filter someone could forget to apply.
    expect(alice.replica.rows('issueProjections').map((r) => r.id)).toEqual(['i-alice'])
  })

  it('and the same assertion PASSES for the same principal — so the case above is about identity, not emptiness', async () => {
    // The failure proof. Without this, "Bob sees nothing" is indistinguishable
    // from "a second open sees nothing", which would be a bug in the store
    // rather than the isolation working.
    const file = freshDatabaseFile()
    const device = deviceStorage({})

    const first = await open({ file, storage: device, principal: 'alice' })
    seedIssue(first.store, 'alice', { id: 'i-alice', title: 'alice private work' })
    await first.store.settled()

    const again = await open({ file, storage: device, principal: 'alice' })
    expect(again.replica.rows('issueProjections').map((r) => r.id)).toEqual(['i-alice'])
    expect(again.replica.getCursor()).toBe(1)
  })

  it("the AsyncStorage side-cache is namespaced too — a switch cannot read the other principal's keys", async () => {
    const file = freshDatabaseFile()
    const device = deviceStorage({})

    await open({ file, storage: device, principal: 'alice' })
    await open({ file, storage: device, principal: 'bob' })

    // Both namespaces exist, each under its own root: no key is shared, so
    // there is nothing for a new principal to inherit by accident.
    const keys = device.keys()
    expect(keys.some((k) => k.includes('principal.alice'))).toBe(true)
    expect(keys.some((k) => k.includes('principal.bob'))).toBe(true)
    expect(keys.some((k) => k.startsWith('podium.replica.issues'))).toBe(false)
    expect(keys.some((k) => k.startsWith('podium.replica.cursor'))).toBe(false)
  })
})

describe('HTTP sync through the mobile assembly', () => {
  it('counts streamed rows before completion, installs atomically, and heals a warm cursor', async () => {
    const file = freshDatabaseFile()
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(value) {
          controller = value
        },
      }),
      {
        headers: { 'content-type': 'application/x-ndjson' },
      },
    )
    const fetch = vi.fn().mockResolvedValueOnce(response)
    const opened = await open({
      file,
      storage: deviceStorage({}),
      httpSync: { origin: 'https://server', streamingFetch: { fetch } },
    })
    const send = (record: unknown) =>
      controller.enqueue(new TextEncoder().encode(JSON.stringify(record) + '\n'))
    const meta = {
      type: 'syncMeta',
      kindTokens: {},
      formatVersion: 1,
      mode: 'snapshot',
      transferId: 'mobile',
      feedId: 'feed',
      epoch: 'e1',
      seq: 1,
      minAvailableSeq: 0,
      wireVersion: CLIENT_WIRE_VERSION,
      wireSchemaDigest: '0123456789abcdef',
      totalRows: 1,
    }
    expect(opened.feed.syncHttp).toBe(true)
    opened.feed.connected(false)
    send(meta)
    send(
      bootstrapFrame({
        seq: 1,
        changes: [
          {
            seq: 1,
            entity: 'issueProjection',
            entityId: 'http-issue',
            value: {
              ...DEMO_ISSUES[0]!,
              description: { value: DEMO_ISSUES[0]!.description },
              id: 'http-issue',
              title: 'HTTP world',
            },
          },
        ],
      }),
    )
    await waitUntil(
      'HTTP row progress before completion',
      () => opened.syncProgress.getSnapshot().rowsSeen === 1,
    )
    expect(opened.syncProgress.getSnapshot()).toMatchObject({
      blocking: true,
      phase: 'downloading',
      totalRows: 1,
    })
    expect(opened.replica.rows('issueProjections')).toHaveLength(0)
    send({ type: 'syncComplete', transferId: 'mobile', seq: 1, records: 1, rows: 1 })
    controller.close()
    await waitUntil(
      'HTTP durable install',
      () => opened.syncProgress.getSnapshot().phase === 'ready',
    )
    expect(opened.replica.rows('issueProjections')).toHaveLength(1)
    expect(opened.feed.helloFields()?.feedCursor.seq).toBe(1)
    expect(fetch.mock.calls[0]![0]).toBe('https://server/sync/bootstrap')

    opened.feed.disconnected()
    const deltaResponse = new Response(
      new ReadableStream<Uint8Array>({
        start(value) {
          controller = value
        },
      }),
      {
        headers: { 'content-type': 'application/x-ndjson' },
      },
    )
    fetch.mockResolvedValueOnce(deltaResponse)
    opened.feed.connected(false)
    send({ ...meta, mode: 'delta', fromSeq: 1, seq: 2, totalRows: undefined })
    send({
      type: 'feedDelta',
      feedId: 'feed',
      epoch: 'e1',
      fromSeq: 1,
      seq: 2,
      minAvailableSeq: 0,
      changes: [
        {
          seq: 2,
          entity: 'issueProjection',
          entityId: 'http-issue',
          op: 'upsert',
          value: {
            ...DEMO_ISSUES[0]!,
            description: { value: DEMO_ISSUES[0]!.description },
            id: 'http-issue',
            title: 'Healed over HTTP',
          },
        },
      ],
    })
    await waitUntil('incremental HTTP commit', () => opened.replica.getCursor() === 2)
    expect(opened.syncProgress.getSnapshot()).toMatchObject({
      blocking: false,
      phase: 'saving',
      rowsSeen: 1,
      totalRows: null,
    })
    expect(opened.replica.rows('issueProjections')[0]).toMatchObject({ title: 'Healed over HTTP' })
    send({ type: 'syncComplete', transferId: 'mobile', seq: 2, records: 1, rows: 1 })
    controller.close()
    await waitUntil(
      'warm HTTP completion',
      () => opened.syncProgress.getSnapshot().phase === 'ready',
    )
    expect(fetch.mock.calls[1]![0]).toBe('https://server/sync/delta?feedId=feed&epoch=e1&from=1')
  })
})

it('reopens the same boundary/member queue after re-pairing and keeps member attribution', async () => {
  const file = freshDatabaseFile()
  const device = deviceStorage({})
  const principal = JSON.stringify(['installation-a', 'member-a'])
  const first = await open({ file, storage: device, principal, clientPrincipal: 'member-a' })
  const queue = engineOutbox(first)
  await queue.enqueue('dismissOffer', {
    sessionId: asSessionId('s9'),
    offerCreatedAt: '2026-11-05T00:00:00.000Z',
  })
  expect(durableOutbox(file)[0]?.record.attribution).toMatchObject({ onBehalfOf: 'member-a' })
  queue.dispose()
  await first.settled()
  first.store.close()
  const paired = await open({ file, storage: device, principal, clientPrincipal: 'member-a' })
  const resumed = engineOutbox(paired)
  expect(resumed.pending()).toHaveLength(1)
  resumed.dispose()
  await paired.erase()
  expect(durableOutbox(file)).toEqual([])
})

/**
 * ONE PHONE, TWO WORKSPACES (POD-7312; POD-6954 design 4.2). A person signs in
 * to workspace A, leaves a record, a draft, an unsent write and a chat history,
 * then signs in to workspace B on the same phone. Nothing of A may be visible
 * in B, and B's queue may send nothing of A's. The SAME member id is used in
 * both on purpose: only the boundary the server reports for each workspace
 * keeps them apart (apps/server/src/identity/replica-boundary.ts). The stores
 * are the phone's own: one SQLite replica file (records, cursor, outbox), the
 * AsyncStorage bridge (drafts, screen state) and one SQLite chat history file
 * per principal. The switch back to A is the counterfactual.
 */
describe('phone: signing in to workspace A, then B, on one device', () => {
  const MEMBER = 'member-1'
  const DRAFT_KEY = 'podium.drafts.v1'
  const principalOf = (syncBoundaryId: string): string => {
    const decision = classifyAuthStatus({ memberId: MEMBER, syncBoundaryId })
    if (!('principal' in decision)) throw new Error('status names no principal')
    return decision.principal
  }
  /** One SQLite chat history file per principal, as the native module keeps them. */
  function chatHistoryFiles(directory: string): TranscriptDatabases & { opened: string[] } {
    const fileOf = (principal: string) =>
      join(directory, `podium-transcripts-${encodeURIComponent(principal)}.db`)
    const opened: string[] = []
    return {
      opened,
      open: async (principal) => {
        opened.push(principal)
        return openSqliteTranscriptBackend({
          open: () => openSqlite(fileOf(principal)),
          deleteDatabase: () => rmSync(fileOf(principal), { force: true }),
        })
      },
      erase: async (principal) => rmSync(fileOf(principal), { force: true }),
    }
  }
  function recordingApi() {
    const sent: unknown[] = []
    const api = {
      sync: {
        submit: {
          mutate: async (input: unknown) => {
            sent.push(input)
            return {
              outcome: 'applied',
              result: { ok: true },
              receipt: { feedId: 'feed', epoch: 'e1', seq: 1 },
              replayed: false,
            }
          },
        },
      },
    } as unknown as PodiumClientApi
    return { api, sent }
  }
  const notices = { error: () => {}, info: () => {} } as unknown as NoticeSink

  it.each([
    'deleted',
    'not-found',
  ] as const)("a deleted workspace's local replica is erased (%s), including transcripts and only its member namespace", async (reason) => {
    const file = freshDatabaseFile()
    const native = new Map<string, string>()
    const transcripts = chatHistoryFiles(join(file, '..'))
    const signIn = async (boundary: string) => {
      const bridge = await createAsyncStorageReplicaStorage({
        getAllKeys: async () => [...native.keys()],
        getItem: async (key) => native.get(key) ?? null,
        setItem: async (key, value) => void native.set(key, value),
        removeItem: async (key) => void native.delete(key),
      })
      return open({
        file,
        storage: { ...bridge.storage, keys: bridge.keys },
        flushStorage: bridge.flushDurable,
        principal: principalOf(boundary),
        clientPrincipal: MEMBER,
        transcripts,
      })
    }
    for (const boundary of ['ws-a', 'ws-b']) {
      const session = await signIn(boundary)
      seedIssue(session.store, session.principal, { id: boundary, title: boundary })
      openLegacyDeviceKeys(session.replica.deviceStorage()).set(DRAFT_KEY, boundary)
      session.replica.transcripts!.write(asSessionId('s1'), () => [
        { id: boundary, role: 'user', text: boundary },
      ])
      await session.dispose()
    }
    const a = await signIn('ws-a')
    expect(
      await eraseGoneWorkspace({
        reason,
        principal: a.principal,
        workspaces: async () => [{ id: 'ws-b' }],
        erase: () => a.erase(),
      }),
    ).toBe(true)
    await a.dispose()
    const again = await signIn('ws-a')
    try {
      expect(again.replica.rows('issueProjections')).toEqual([])
      expect(durableEntityCount(file, again.principal)).toBe(0)
      expect(openLegacyDeviceKeys(again.replica.deviceStorage()).get(DRAFT_KEY)).toBeNull()
      expect(await again.replica.transcripts!.load(asSessionId('s1'), 50)).toBeUndefined()
    } finally {
      await again.dispose()
    }
    const b = await signIn('ws-b')
    try {
      expect(b.replica.rows('issueProjections').map((row) => row.id)).toEqual(['ws-b'])
      expect(openLegacyDeviceKeys(b.replica.deviceStorage()).get(DRAFT_KEY)).toBe('ws-b')
      expect((await b.replica.transcripts!.load(asSessionId('s1'), 50))?.items).toHaveLength(1)
    } finally {
      await b.dispose()
    }
  })

  it.each([
    'writes',
    'drafts',
    'writes and drafts',
  ] as const)('keeps %s in five workspaces and sends them on return', async (work) => {
    const file = freshDatabaseFile()
    const native = new Map<string, string>()
    const workspaces = Array.from({ length: 5 }, (_, index) => ({
      boundary: `ws-${index}`,
      sessionId: asSessionId(`session-${index}`),
      mutationId: asMutationId(`write-${index}`),
      server: recordingApi(),
    }))
    const signIn = async (workspace: (typeof workspaces)[number]) => {
      // A fresh bridge each time proves the previous workspace reached AsyncStorage.
      const bridge = await createAsyncStorageReplicaStorage({
        getAllKeys: async () => [...native.keys()],
        getItem: async (key) => native.get(key) ?? null,
        setItem: async (key, value) => void native.set(key, value),
        removeItem: async (key) => void native.delete(key),
      })
      return await open({
        file,
        api: workspace.server.api,
        storage: { ...bridge.storage, keys: bridge.keys },
        flushStorage: bridge.flushDurable,
        principal: principalOf(workspace.boundary),
        clientPrincipal: MEMBER,
      })
    }
    for (const workspace of workspaces) {
      const session = await signIn(workspace)
      seedIssue(session.store, session.principal, {
        id: workspace.boundary,
        title: workspace.boundary,
      })
      if (work.includes('drafts')) {
        const drafts = new DraftStore({
          storage: openLegacyDeviceKeys(session.replica.deviceStorage()),
          hub: { on: () => () => {}, sendDraftEdit: () => false },
        })
        drafts.set(workspace.sessionId, `Unsent draft in ${workspace.boundary}`)
        drafts.dispose()
      }
      if (work.includes('writes')) {
        const queue = engineOutbox(session)
        await queue.enqueue(
          'dismissOffer',
          { sessionId: workspace.sessionId, offerCreatedAt: '2026-11-23T00:00:00.000Z' },
          { mutationId: workspace.mutationId },
        )
        queue.dispose()
      }
      await session.dispose()
      expect(workspace.server.sent).toEqual([])
    }
    for (const workspace of workspaces) {
      const session = await signIn(workspace)
      try {
        expect(session.replica.rows('issueProjections').map((row) => row.id)).toEqual([
          workspace.boundary,
        ])
        if (work.includes('drafts')) {
          const sentDrafts: unknown[] = []
          const drafts = new DraftStore({
            storage: openLegacyDeviceKeys(session.replica.deviceStorage()),
            hub: {
              on: () => () => {},
              sendDraftEdit: (...args) => {
                sentDrafts.push(args)
                return true
              },
            },
          })
          expect(drafts.get(workspace.sessionId)).toBe(`Unsent draft in ${workspace.boundary}`)
          drafts.flushDirty()
          expect(sentDrafts).toEqual([
            [workspace.sessionId, 0, `Unsent draft in ${workspace.boundary}`],
          ])
          drafts.dispose()
        }
        if (work.includes('writes')) {
          const queue = session.createOutboxFn({
            api: workspace.server.api,
            replica: session.replica,
            notices,
            isOnline: () => true,
          })
          expect(queue.pending().map((entry) => entry.mutationId)).toEqual([workspace.mutationId])
          await queue.drain()
          await vi.waitFor(async () =>
            expect(await session.store.viewFor(session.principal).outbox.read()).toEqual([]),
          )
          expect(workspace.server.sent).toEqual([
            expect.objectContaining({
              mutationId: workspace.mutationId,
              command: 'sessions.dismissOffer',
              input: expect.objectContaining({ sessionId: workspace.sessionId }),
            }),
          ])
          queue.dispose()
        }
      } finally {
        await session.dispose()
      }
    }
  })

  it('shows and sends nothing of A in B, and finds all of A again on the way back', async () => {
    const file = freshDatabaseFile()
    const device = deviceStorage({})
    const transcripts = chatHistoryFiles(join(file, '..'))
    const signIn = async (boundary: string) => {
      const principal = principalOf(boundary)
      return await open({ file, storage: device, principal, clientPrincipal: MEMBER, transcripts })
    }
    const signOut = async (session: Awaited<ReturnType<typeof signIn>>) => {
      await session.settled()
      await session.dispose()
    }

    // WORKSPACE A: a record, a draft, an unsent write, a chat history.
    const a = await signIn('ws-a')
    seedIssue(a.store, a.principal, { id: 'issue-a', title: 'A private work' })
    openLegacyDeviceKeys(a.replica.deviceStorage()).set(DRAFT_KEY, '{"s1":"A draft"}')
    const queueA = engineOutbox(a)
    await queueA.enqueue('dismissOffer', {
      sessionId: asSessionId('s1'),
      offerCreatedAt: '2026-11-23T00:00:00.000Z',
    })
    queueA.dispose()
    a.replica.transcripts!.write(asSessionId('s1'), () => [
      { id: 'a1', role: 'user', text: 'A chat' },
    ])
    expect(a.replica.rows('issueProjections').map((row) => row.id)).toEqual(['issue-a'])
    await signOut(a)

    // WORKSPACE B, same member id, same phone.
    const b = await signIn('ws-b')
    expect(b.principal).not.toBe(a.principal)
    expect(b.replica.rows('issueProjections')).toEqual([])
    expect(b.replica.getCursor()).toBeNull()
    expect((await b.replica.hydrate()).issueProjections).toEqual([])
    expect(durableEntityCount(file, b.principal)).toBe(0)
    expect(openLegacyDeviceKeys(b.replica.deviceStorage()).get(DRAFT_KEY)).toBeNull()
    expect(await b.replica.transcripts!.load(asSessionId('s1'), 50)).toBeUndefined()
    // B's queue, online, holds nothing of A's and sends nothing.
    const sentInB = recordingApi()
    const queueB = b.createOutboxFn({
      api: sentInB.api,
      replica: b.replica,
      notices,
      isOnline: () => true,
    })
    queueB.attach()
    expect(queueB.pending()).toEqual([])
    expect(queueB.deadLetters()).toEqual([])
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(sentInB.sent).toEqual([])
    queueB.dispose()
    expect(transcripts.opened).toEqual([a.principal, b.principal])
    await signOut(b)

    // THE COUNTERFACTUAL: back in A, everything is where A left it.
    const again = await signIn('ws-a')
    expect(again.replica.rows('issueProjections').map((row) => row.id)).toEqual(['issue-a'])
    expect(again.replica.getCursor()).toBe(1)
    expect(openLegacyDeviceKeys(again.replica.deviceStorage()).get(DRAFT_KEY)).toBe(
      '{"s1":"A draft"}',
    )
    expect((await again.replica.transcripts!.load(asSessionId('s1'), 50))?.items).toHaveLength(1)
    const queueAgain = engineOutbox(again)
    expect(queueAgain.pending()).toHaveLength(1)
    queueAgain.dispose()
    await signOut(again)
  })
})
