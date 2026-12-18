import { recordUploadClaim } from '../../test-support/upload-row'
/**
 * THE ORPHAN AUDIT (POD-6963 design 2.9, POD-7057).
 *
 * One workspace's files over the in-memory bucket, whose clock ages objects,
 * and its rows in a real store. The audit lists the workspace's prefix and
 * deletes what nothing references once it is a day old: artifact members no
 * panel or claim names, staging and composer uploads with no row, lake parts
 * past their incarnation's cursor (a shrink a crash left half done) and keys of
 * no owner's shape. It keeps everything young, everything referenced, and
 * every key under `transcripts/` that is not a lake part.
 */

import { type BlobKey, blobKey } from '@podium/blob-store'
import { MemoryBlobStorage, MemoryBucket } from '@podium/blob-store/memory'
import {
  type ArtifactId,
  asArtifactId,
  asIssueId,
  asIssuePanelItemId,
  asMachineId,
  asUserId,
  asWorkspaceId,
  type IssueId,
  type MachineId,
} from '@podium/model'
import { type LakeSegment, PartedLake } from '@podium/sync'
import { fixtureWriteScope } from '@podium/sync/testing'
import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import type { SessionStore } from '../../store'
import { issueRowFixture } from '../../test-support/issue-row'
import { openTestStore } from '../../test-support/open-test-store'
import { expectArmed, expectConstantStatements } from '../../test-support/statement-count'
import { storeSql } from '../../test-support/store-sql'
import { PendingUploadStore } from '../issues/pending-uploads'
import { FILE_ORPHAN_AUDIT } from './cleanup-refs'
import {
  AUDITED_ROOTS,
  type AuditedRoot,
  auditWorkspaceFiles,
  lakePart,
  ORPHAN_DELETE_CEILING_SHARE,
  ORPHAN_DELETE_FLOOR,
  ORPHAN_MIN_AGE_MS,
  OrphanAudit,
  type OrphanAuditBatch,
  type OrphanAuditRecords,
  type OrphanAuditState,
} from './orphan-audit'

const DAY = ORPHAN_MIN_AGE_MS
const HOUR = 60 * 60 * 1000
/** A small part size, so a few bytes span several parts. */
const P = 10
const AT = '2026-11-17T00:00:00.000Z'
const M1 = asMachineId('m1')
const ALICE = asUserId('user:alice')
const scope = fixtureWriteScope()

const opened: SessionStore[] = []
afterEach(async () => {
  for (const store of opened.splice(0)) await store.close()
})

/** The audit's records over one store, as the relay composes them. */
function auditRecords(store: SessionStore, lake = true): OrphanAuditRecords {
  return { references: store.fileAudit, lake }
}

interface Fixture {
  store: SessionStore
  bucket: MemoryBucket
  storage: MemoryBlobStorage
  files: ReturnType<MemoryBlobStorage['forWorkspace']>
  lake: PartedLake
  pending: PendingUploadStore
  /** Move the bucket's and the uploads' clock. */
  at(ms: number): void
  put(key: string, text?: string): Promise<BlobKey>
  keys(): string[]
  /** An issue with one panel entry per artifact id. */
  issue(id: string, artifacts: readonly string[]): Promise<IssueId>
  /** A segment row whose active incarnation (sequence 1) has `cursor` mirrored bytes. */
  segment(nativeId: string, cursor: number, machine?: MachineId): Promise<void>
  /** Retire the active incarnation with `archived` bytes; the next one starts at `cursor`. */
  rotate(nativeId: string, archived: number, cursor: number): Promise<void>
  /** Write `count` parts of an incarnation. */
  parts(segment: LakeSegment, from: number, to: number): Promise<void>
  audit(options?: {
    lake?: boolean
    dryRun?: boolean
    overrideCeiling?: AuditedRoot[]
    records?: OrphanAuditRecords
  }): ReturnType<OrphanAudit['run']>
}

async function fixture(): Promise<Fixture> {
  let clock = 0
  const store = await openTestStore(':memory:')
  opened.push(store)
  const bucket = new MemoryBucket({ now: () => clock })
  const storage = new MemoryBlobStorage(bucket)
  const files = storage.forWorkspace(SELF_HOSTED_WORKSPACE_ID)
  const lake = new PartedLake(files, SELF_HOSTED_WORKSPACE_ID, { partBytes: P })
  const pending = new PendingUploadStore({
    files,
    records: store.pendingUploads,
    now: () => clock,
  })
  const mirror = store.conversations.mirror
  return {
    store,
    bucket,
    storage,
    files,
    lake,
    pending,
    at(ms) {
      clock = ms
    },
    async put(key, text = 'x') {
      const k = blobKey(key)
      await files.put(k, new TextEncoder().encode(text))
      return k
    },
    keys() {
      const prefix = `${SELF_HOSTED_WORKSPACE_ID}/`
      return bucket.names().map((name) => name.slice(prefix.length))
    },
    async issue(id, artifacts) {
      const issueId = asIssueId(id)
      await store.issues.upsertIssue(
        scope,
        issueRowFixture({
          id,
          seq: Number(id.replace(/\D/g, '')) || 1,
          parentId: null,
          machineId: null,
          worktreePath: null,
          createdAt: AT,
        }),
      )
      for (const [position, artifactId] of artifacts.entries()) {
        await store.issues.panel.save(scope, 'issuePanelArtifact', {
          id: asIssuePanelItemId(`${id}-panel-${position}`),
          issueId,
          position,
          path: `shot-${position}.png`,
          addedAt: AT,
          artifactId: asArtifactId(artifactId),
          entry: 'a.png',
          files: [{ path: 'a.png', size: 1 }],
        })
      }
      return issueId
    },
    async segment(nativeId, cursor, machine = M1) {
      await store.conversations.registry.ensure({
        machineId: machine,
        nativeId,
        providerId: 'claude-code-jsonl',
        path: `/native/${nativeId}.jsonl`,
        sizeBytes: cursor,
      })
      await mirror.startIncarnation(machine, nativeId, { device: '1', inode: '1' }, AT)
      if (cursor > 0)
        expect(await mirror.setMirrorCursor(machine, nativeId, 0, cursor, AT)).toBe(true)
    },
    async rotate(nativeId, archived, cursor) {
      const active = await mirror.activeIncarnation(M1, nativeId)
      if (!active) throw new Error('no active incarnation')
      expect(
        await mirror.rotateIncarnation(
          M1,
          nativeId,
          active,
          { device: '1', inode: String(active.sequence + 1) },
          archived,
          AT,
        ),
      ).toBe(true)
      expect(await mirror.setMirrorCursor(M1, nativeId, 0, cursor, AT)).toBe(true)
    },
    async parts(segment, from, to) {
      for (let part = from; part < to; part++) {
        await files.put(lake.partKey(segment, part), new Uint8Array(P).fill(part))
      }
    },
    async audit(options = {}) {
      return await new OrphanAudit(
        files,
        SELF_HOSTED_WORKSPACE_ID,
        options.records ?? auditRecords(store, options.lake ?? true),
        {
          now: () => clock,
          partBytes: P,
          ...(options.dryRun ? { dryRun: true } : {}),
          ...(options.overrideCeiling ? { overrideCeiling: options.overrideCeiling } : {}),
        },
      ).run()
    },
  }
}

const seg = (nativeId: string, incarnation = 1, machineId: MachineId = M1): LakeSegment => ({
  machineId,
  nativeId,
  incarnation,
})

describe('the orphan audit', () => {
  it('deletes artifact members no panel or claim names, and keeps the named and the young', async () => {
    const f = await fixture()
    const iss = await f.issue('iss_1', ['kept'])
    await f.put('artifacts/iss_1/kept/a.png')
    await f.put('artifacts/iss_1/kept/assets/b.css')
    await f.put('artifacts/iss_1/replaced/a.png')
    // A composer upload's claim names an artifact before its panel entry exists.
    const upload = await f.pending.put({
      ownerUserId: ALICE,
      filename: 'c.png',
      mediaType: 'image/png',
      bytes: new Uint8Array([1]),
    })
    await recordUploadClaim(f.store.pendingUploads, upload.id, {
      issueId: iss,
      artifactId: asArtifactId('claimed'),
    })
    await f.put('artifacts/iss_1/claimed/c.png')
    // An issue whose row is gone (hard deleted): nothing names its artifacts.
    await f.put('artifacts/iss_gone/a1/x.md')
    // Keys of no owner's shape under the artifact root.
    await f.put('artifacts/iss_1/stray')
    await f.put('artifacts/~mfrgg/a1/x.md')
    f.at(DAY + HOUR)
    await f.put('artifacts/iss_1/fresh/a.png')
    const before = f.keys()

    const planned = await f.audit({ dryRun: true })
    expect(planned.dryRun).toBe(true)
    expect(planned.roots.artifacts).toMatchObject({ orphans: 4, deleted: 0, refused: false })
    expect(f.keys()).toEqual(before)

    const report = await f.audit()

    expect(f.keys().filter((k) => k.startsWith('artifacts/'))).toEqual([
      'artifacts/iss_1/claimed/c.png',
      'artifacts/iss_1/fresh/a.png',
      'artifacts/iss_1/kept/a.png',
      'artifacts/iss_1/kept/assets/b.css',
    ])
    expect(report.roots.artifacts).toEqual({
      listed: 8,
      young: 1,
      referenced: 3,
      foreign: 0,
      orphans: 4,
      deleted: 4,
      refused: false,
      samples: [],
    })
  })

  it('deletes CLI staging and composer uploads whose rows are gone, and keeps those with rows', async () => {
    const f = await fixture()
    const live = '00000000-0000-4000-8000-000000000001'
    expect(
      await f.store.artifactUploads.begin({
        issueId: asIssueId('iss_1'),
        uploadId: live,
        beginJson: '{}',
        received: [1],
        createdAt: 0,
      }),
    ).toBe(true)
    await f.put(`artifacts/.uploads/iss_1/${live}/0000/000000000000`)
    await f.put('artifacts/.uploads/iss_1/00000000-0000-4000-8000-000000000002/0000/000000000000')
    await f.put('artifacts/.uploads/iss_1/meta.json')
    const kept = await f.pending.put({
      ownerUserId: ALICE,
      filename: 'a.png',
      mediaType: 'image/png',
      bytes: new Uint8Array([1]),
    })
    // A write whose row never landed, and a second file beside a recorded one.
    await f.put('pending-uploads/00000000-0000-4000-8000-000000000003/file/b.png')
    await f.put(`pending-uploads/${kept.id}/file/other.png`)
    await f.put('pending-uploads/not-a-uuid/file/x')
    f.at(DAY + HOUR)

    const report = await f.audit()

    expect(f.keys()).toEqual([
      `artifacts/.uploads/iss_1/${live}/0000/000000000000`,
      `pending-uploads/${kept.id}/file/a.png`,
    ])
    expect(report.roots.artifacts).toMatchObject({ listed: 3, referenced: 1, deleted: 2 })
    expect(report.roots['pending-uploads']).toMatchObject({ listed: 4, referenced: 1, deleted: 3 })
  })

  it('keeps canonical encoded composer filenames through direct reference reads', async () => {
    const f = await fixture()
    const row = await f.pending.put({
      ownerUserId: ALICE,
      filename: 'review notes résumé.png',
      mediaType: 'image/png',
      bytes: new Uint8Array([1]),
    })
    const key = f.pending.fileKey(row)
    expect(key).toContain('/~')
    f.at(DAY + HOUR)
    const report = await f.audit()
    expect(report.roots['pending-uploads']).toMatchObject({ referenced: 1, deleted: 0 })
    expect(f.keys()).toEqual([key])
  })

  it('deletes lake parts past each incarnation’s cursor and leaves keys of other shapes alone', async () => {
    const f = await fixture()
    // Active incarnation 2 holds 25 bytes (parts 0-2); incarnation 1 was archived at 10 (part 0).
    await f.segment('s1', 5)
    await f.rotate('s1', 10, 25)
    await f.parts(seg('s1', 1), 0, 2)
    await f.parts(seg('s1', 2), 0, 5)
    // A sequence no row knows, and a segment shrunk to zero whose delete crashed.
    await f.parts(seg('s1', 7), 0, 1)
    await f.segment('s2', 0)
    await f.parts(seg('s2'), 1, 3)
    // A part of a segment with no row at all.
    await f.parts(seg('ghost'), 0, 1)
    // A co-located daemon's file, and an old-layout lake file: not lake parts.
    await f.put('transcripts/m1/legacy.jsonl')
    await f.put('transcripts/daemon/cache/state/00000001')
    f.at(DAY + HOUR)
    // Written since: a pull in flight past the cursor, not yet advanced.
    await f.parts(seg('s1', 2), 5, 6)

    const planned = await f.audit({ dryRun: true })
    expect(planned.roots.transcripts.orphans).toBe(7)
    expect(f.keys()).toHaveLength(14)

    const report = await f.audit()

    expect(f.keys()).toEqual([
      'transcripts/daemon/cache/state/00000001',
      'transcripts/m1/legacy.jsonl',
      f.lake.partKey(seg('s1', 1), 0),
      f.lake.partKey(seg('s1', 2), 0),
      f.lake.partKey(seg('s1', 2), 1),
      f.lake.partKey(seg('s1', 2), 2),
      f.lake.partKey(seg('s1', 2), 5),
    ])
    expect(report.roots.transcripts).toMatchObject({
      listed: 14,
      young: 1,
      referenced: 4,
      foreign: 2,
      orphans: 7,
      deleted: 7,
      refused: false,
    })
  })

  it('does not audit the lake root while the lake is off', async () => {
    const f = await fixture()
    await f.parts(seg('ghost'), 0, 2)
    f.at(DAY + HOUR)
    const report = await f.audit({ lake: false })
    expect(f.keys()).toHaveLength(2)
    expect(report.roots.transcripts.listed).toBe(0)
  })

  it('is safe to run twice, one after the other and side by side', async () => {
    const f = await fixture()
    await f.issue('iss_1', ['kept'])
    await f.put('artifacts/iss_1/kept/a.png')
    // Within the floor, so the ceiling does not refuse it.
    for (let n = 0; n < ORPHAN_DELETE_FLOOR; n++) await f.put(`artifacts/iss_1/orphan${n}/a.png`)
    await f.segment('s1', 15)
    await f.parts(seg('s1'), 0, 6)
    f.at(DAY + HOUR)

    const [one, two] = await Promise.all([f.audit(), f.audit()])
    expect(one.roots.artifacts.deleted + two.roots.artifacts.deleted).toBeGreaterThanOrEqual(
      ORPHAN_DELETE_FLOOR,
    )
    const after = f.keys()
    expect(after).toEqual([
      'artifacts/iss_1/kept/a.png',
      f.lake.partKey(seg('s1'), 0),
      f.lake.partKey(seg('s1'), 1),
    ])
    const again = await f.audit()
    expect(again.roots.artifacts.deleted + again.roots.transcripts.deleted).toBe(0)
    expect(f.keys()).toEqual(after)
  })

  it('lists and deletes only inside the workspace it is given', async () => {
    const f = await fixture()
    const other = f.storage.forWorkspace(asWorkspaceId('ws_other'))
    const same = blobKey('artifacts/iss_1/orphan/a.png')
    await f.files.put(same, new Uint8Array([1]))
    await other.put(same, new Uint8Array([2]))
    await other.put(
      blobKey('pending-uploads/00000000-0000-4000-8000-000000000009/file/a'),
      new Uint8Array([3]),
    )
    f.at(DAY + HOUR)

    const report = await auditWorkspaceFiles(
      f.storage,
      SELF_HOSTED_WORKSPACE_ID,
      auditRecords(f.store),
      {
        now: () => DAY + HOUR,
      },
    )

    expect(report.workspaceId).toBe(SELF_HOSTED_WORKSPACE_ID)
    expect(report.roots.artifacts).toMatchObject({ listed: 1, deleted: 1 })
    expect(report.roots['pending-uploads'].listed).toBe(0)
    expect(f.bucket.names()).toEqual([
      'ws_other/artifacts/iss_1/orphan/a.png',
      'ws_other/pending-uploads/00000000-0000-4000-8000-000000000009/file/a',
    ])
  })

  it('parses only the lake’s own part keys', () => {
    expect(lakePart(blobKey('transcripts/m1/~mfrgg/00000002/00000003'))).toEqual({
      machineId: 'm1',
      nativeId: 'abc',
      incarnation: 2,
      part: 3,
    })
    for (const key of [
      'transcripts/m1/s1.jsonl',
      'transcripts/m1/s1/2/00000003',
      'transcripts/m1/s1/00000002/00000003/x',
      // A valid key segment that is not the canonical encoding of any id.
      'transcripts/m1/~mfrgga/00000002/00000003',
      'artifacts/m1/s1/00000002/00000003',
    ]) {
      expect(lakePart(blobKey(key)), key).toBeUndefined()
    }
  })
})

/**
 * THE DELETION CEILING: a root is planned whole, and a plan that would delete
 * more than a share of what the root listed (past a small floor) deletes
 * nothing and says so, because a short or empty reference read looks exactly
 * like a workspace of orphans.
 */
describe('the orphan audit deletion ceiling', () => {
  /** `referenced` artifacts with panel entries, and `orphans` no panel names. */
  async function artifacts(referenced: number, orphans: number) {
    const f = await fixture()
    const names = Array.from({ length: referenced }, (_, n) => `kept${n}`)
    await f.issue('iss_1', names)
    for (const name of names) await f.put(`artifacts/iss_1/${name}/a.png`)
    for (let n = 0; n < orphans; n++) await f.put(`artifacts/iss_1/orphan${n}/a.png`)
    f.at(DAY + HOUR)
    return f
  }

  it('deletes nothing and reports the refusal when the reference reads come back empty', async () => {
    const f = await artifacts(30, 0)
    f.at(0)
    await f.segment('s1', 3 * P)
    await f.parts(seg('s1'), 0, 30)
    f.at(DAY + HOUR)
    const before = f.keys()
    const empty: OrphanAuditRecords = {
      references: { referenced: async () => new Set() },
      lake: true,
    }

    const report = await f.audit({ records: empty })

    expect(f.keys()).toEqual(before)
    for (const root of ['artifacts', 'transcripts'] as const) {
      expect(report.roots[root]).toMatchObject({
        listed: 30,
        orphans: 30,
        deleted: 0,
        refused: true,
      })
      expect(report.roots[root].samples).toHaveLength(5)
    }
    expect(report.roots.artifacts.samples[0]).toBe('artifacts/iss_1/kept0/a.png')
  })

  it('deletes an ordinary share of orphans past the floor', async () => {
    const orphans = ORPHAN_DELETE_FLOOR + 5
    // A sixth of the listing: under the ceiling's share.
    const referenced = orphans * 5
    expect(orphans / (referenced + orphans)).toBeLessThan(ORPHAN_DELETE_CEILING_SHARE)
    const f = await artifacts(referenced, orphans)

    const report = await f.audit()

    expect(report.roots.artifacts).toMatchObject({
      listed: referenced + orphans,
      orphans,
      deleted: orphans,
      refused: false,
    })
    expect(f.keys().filter((k) => k.includes('orphan'))).toEqual([])
  })

  it('refuses a plan past the share, and deletes it on the operator’s override', async () => {
    const orphans = ORPHAN_DELETE_FLOOR + 5
    // A quarter of the listing: over the ceiling's share.
    const referenced = orphans * 3
    expect(orphans / (referenced + orphans)).toBeGreaterThan(ORPHAN_DELETE_CEILING_SHARE)
    const f = await artifacts(referenced, orphans)

    expect((await f.audit()).roots.artifacts).toMatchObject({ refused: true, deleted: 0 })
    expect(f.keys()).toHaveLength(referenced + orphans)

    const overridden = await f.audit({ overrideCeiling: ['artifacts'] })
    expect(overridden.roots.artifacts).toMatchObject({ refused: false, deleted: orphans })
    expect(f.keys()).toHaveLength(referenced)
  })

  it('never refuses a plan within the floor, whatever its share', async () => {
    const f = await artifacts(1, ORPHAN_DELETE_FLOOR)
    const report = await f.audit()
    expect(report.roots.artifacts).toMatchObject({
      listed: ORPHAN_DELETE_FLOOR + 1,
      orphans: ORPHAN_DELETE_FLOOR,
      deleted: ORPHAN_DELETE_FLOOR,
      refused: false,
    })
    expect(f.keys()).toEqual(['artifacts/iss_1/kept0/a.png'])
  })

  it('reports a refusal in a dry run too, and deletes nothing either way', async () => {
    const f = await artifacts(0, ORPHAN_DELETE_FLOOR + 1)
    const report = await f.audit({ dryRun: true })
    expect(report.roots.artifacts).toMatchObject({ refused: true, deleted: 0 })
    expect(f.keys()).toHaveLength(ORPHAN_DELETE_FLOOR + 1)
  })
})

/** A `chat_packs` row naming `fileKey` (POD-9058): the pack of `sessionId` from `firstSeq`. */
async function chatPackRow(
  store: SessionStore,
  sessionId: string,
  firstSeq: number,
  fileKey: string,
): Promise<void> {
  await storeSql(store).run(
    sql`INSERT INTO chat_packs (workspace_id, session_id, first_seq, last_seq, max_rev, file_key,
      bytes, items, sha256)
      VALUES (${store.workspaceId}, ${sessionId}, ${firstSeq}, ${firstSeq}, 1, ${fileKey}, 1, 1,
      ${'0'.repeat(64)})`,
  )
}

const HASH = '0123456789abcdef'

/** The pack files of quiet sessions (POD-9058): a pack row keeps its file. */
describe('the orphan audit of conversation pack files', () => {
  it('keeps a named file and a young one, deletes the rest a day old', async () => {
    const f = await fixture()
    await f.put(`chat/s1/-40-${HASH}`)
    await f.put(`chat/s1/7-${HASH}`)
    // A dead pack run's file: the same session and first seq, another hash.
    await f.put('chat/s1/7-fedcba9876543210')
    await f.put(`chat/s2/1-${HASH}`)
    await f.put('chat/s1/not-a-pack')
    await chatPackRow(f.store, 's1', -40, `chat/s1/-40-${HASH}`)
    await chatPackRow(f.store, 's1', 7, `chat/s1/7-${HASH}`)
    f.at(DAY + HOUR)
    await f.put(`chat/s3/1-${HASH}`)
    const report = await f.audit()
    expect(report.roots.chat).toMatchObject({
      listed: 6,
      referenced: 2,
      young: 1,
      orphans: 3,
      deleted: 3,
    })
    expect(f.keys().filter((k) => k.startsWith('chat/'))).toEqual([
      `chat/s1/-40-${HASH}`,
      `chat/s1/7-${HASH}`,
      `chat/s3/1-${HASH}`,
    ])
  })

  it('reads a version 2 cursor as version 4: its transcript root moves two places on', () => {
    const empty = {
      listed: 0,
      young: 0,
      referenced: 0,
      foreign: 0,
      orphans: 0,
      deleted: 0,
      refused: false,
      samples: [],
    }
    const v2 = {
      version: 2,
      root: 3,
      phase: 'count',
      spent: 0,
      cutoff: HOUR,
      lake: true,
      roots: {
        artifacts: empty,
        'pending-uploads': empty,
        'machine-command-files': empty,
        transcripts: { ...empty, listed: 3 },
      },
    }
    const read = FILE_ORPHAN_AUDIT.payload.safeParse(v2)
    expect(read.success).toBe(true)
    expect(read.success && read.data).toMatchObject({
      version: 4,
      root: AUDITED_ROOTS.indexOf('transcripts'),
      roots: { chat: empty, 'chat-bodies': empty, transcripts: { listed: 3 } },
    })
    const earlier = FILE_ORPHAN_AUDIT.payload.safeParse({ ...v2, root: 2 })
    expect(earlier.success && earlier.data?.root).toBe(
      AUDITED_ROOTS.indexOf('machine-command-files'),
    )
  })
})

/** A `chat_bodies` row (POD-9059): the body of `sessionId` named `sha256`, in `parts` files. */
async function chatBodyRow(
  store: SessionStore,
  sessionId: string,
  sha256: string,
  parts: number,
): Promise<void> {
  await storeSql(store).run(
    sql`INSERT INTO chat_bodies (workspace_id, session_id, sha256, bytes, media_type, parts,
      stored_at, lost_reason)
      VALUES (${store.workspaceId}, ${sessionId}, ${sha256}, 1, 'text/plain', ${parts}, 0, NULL)`,
  )
}

/** Long tool outputs' bodies (POD-9059): a body row keeps its part files. */
describe('the orphan audit of tool output bodies', () => {
  it('keeps the parts a row names and a young file, deletes the rest a day old', async () => {
    const f = await fixture()
    const a = 'a'.repeat(64)
    const b = 'b'.repeat(64)
    await f.put(`chat-bodies/s1/${a}/0`)
    await f.put(`chat-bodies/s1/${a}/1`)
    // A part past the row's count, a body without a row, and a key that is no part.
    await f.put(`chat-bodies/s1/${a}/2`)
    await f.put(`chat-bodies/s2/${b}/0`)
    await f.put(`chat-bodies/s1/${a}/not-a-part`)
    await chatBodyRow(f.store, 's1', a, 2)
    f.at(DAY + HOUR)
    await f.put(`chat-bodies/s3/${b}/0`)
    const report = await f.audit()
    expect(report.roots['chat-bodies']).toMatchObject({
      listed: 6,
      referenced: 2,
      young: 1,
      orphans: 3,
      deleted: 3,
    })
    expect(f.keys().filter((k) => k.startsWith('chat-bodies/'))).toEqual([
      `chat-bodies/s1/${a}/0`,
      `chat-bodies/s1/${a}/1`,
      `chat-bodies/s3/${b}/0`,
    ])
  })

  it('reads a version 3 cursor as version 4: its transcript root moves one place on', () => {
    const empty = {
      listed: 0,
      young: 0,
      referenced: 0,
      foreign: 0,
      orphans: 0,
      deleted: 0,
      refused: false,
      samples: [],
    }
    const v3 = {
      version: 3,
      root: 4,
      phase: 'count',
      spent: 0,
      cutoff: HOUR,
      lake: true,
      roots: {
        artifacts: empty,
        'pending-uploads': empty,
        'machine-command-files': empty,
        chat: empty,
        transcripts: { ...empty, listed: 3 },
      },
    }
    const read = FILE_ORPHAN_AUDIT.payload.safeParse(v3)
    expect(read.success).toBe(true)
    expect(read.success && read.data).toMatchObject({
      version: 4,
      root: AUDITED_ROOTS.indexOf('transcripts'),
      roots: { 'chat-bodies': empty, transcripts: { listed: 3 } },
    })
    const earlier = FILE_ORPHAN_AUDIT.payload.safeParse({ ...v3, root: 3 })
    expect(earlier.success && earlier.data?.root).toBe(AUDITED_ROOTS.indexOf('chat'))
  })
})

/** The files of machine commands (POD-8060): a row's storage key keeps its object. */
describe('the orphan audit of command files', () => {
  it('keeps a named object and a young one, deletes the rest a day old', async () => {
    const f = await fixture()
    await f.put('machine-command-files/named')
    await f.put('machine-command-files/gone')
    await f.put('machine-command-files/not/a-file')
    await f.store.machineCommandFiles.insert(
      'effect:eff-1',
      [
        {
          name: 'text',
          size: 1,
          sha256: '0'.repeat(64),
          storageKey: 'machine-command-files/named',
        },
      ],
      0,
    )
    f.at(DAY + HOUR)
    await f.put('machine-command-files/young')
    const report = await f.audit()
    expect(report.roots['machine-command-files']).toMatchObject({
      listed: 4,
      referenced: 1,
      young: 1,
      orphans: 2,
      deleted: 2,
    })
    expect(f.keys().filter((k) => k.startsWith('machine-command-files/'))).toEqual([
      'machine-command-files/named',
      'machine-command-files/young',
    ])
  })

  it('reads a version 1 cursor as version 4: its transcript root moves three places on', () => {
    const empty = {
      listed: 0,
      young: 0,
      referenced: 0,
      foreign: 0,
      orphans: 0,
      deleted: 0,
      refused: false,
      samples: [],
    }
    const v1 = {
      version: 1,
      root: 2,
      phase: 'count',
      spent: 0,
      cutoff: HOUR,
      lake: true,
      roots: { artifacts: empty, 'pending-uploads': empty, transcripts: { ...empty, listed: 3 } },
    }
    const read = FILE_ORPHAN_AUDIT.payload.safeParse(v1)
    expect(read.success).toBe(true)
    expect(read.success && read.data).toMatchObject({
      version: 4,
      root: AUDITED_ROOTS.indexOf('transcripts'),
      roots: {
        'machine-command-files': empty,
        chat: empty,
        'chat-bodies': empty,
        transcripts: { listed: 3 },
      },
    })
    const earlier = FILE_ORPHAN_AUDIT.payload.safeParse({ ...v1, root: 1 })
    expect(earlier.success && earlier.data?.root).toBe(AUDITED_ROOTS.indexOf('pending-uploads'))
  })
})

/** Each production batch does one bounded, indexed reference statement. */
describe('the orphan audit statement count', () => {
  for (const [index, root] of AUDITED_ROOTS.entries()) {
    const pin = {
      name: `one ${root} count batch`,
      async setup(size: number) {
        const f = await fixture()
        for (let n = 1; n <= size; n++) {
          await f.issue(`iss_${n}`, [`a${n}`])
          await f.put(`artifacts/iss_${n}/a${n}/a.png`)
          await f.segment(`s${n}`, P)
          await f.parts(seg(`s${n}`), 0, 1)
          await f.put(`machine-command-files/c${n}`)
          await f.put(`chat/s${n}/1-${HASH}`)
          await chatPackRow(f.store, `s${n}`, 1, `chat/s${n}/1-${HASH}`)
          await f.put(`chat-bodies/s${n}/${'a'.repeat(64)}/0`)
          await chatBodyRow(f.store, `s${n}`, 'a'.repeat(64), 1)
          await f.store.machineCommandFiles.insert(
            `cmd-${n}`,
            [
              {
                name: 'text',
                size: 1,
                sha256: '0'.repeat(64),
                storageKey: `machine-command-files/c${n}`,
              },
            ],
            0,
          )
          await f.pending.put({
            ownerUserId: ALICE,
            filename: 'a.png',
            mediaType: 'image/png',
            bytes: new Uint8Array([1]),
          })
        }
        f.at(DAY + HOUR)
        return f
      },
      target: (f: Fixture) => f.store,
      run: async (f: Fixture) => {
        const empty = () => ({
          listed: 0,
          young: 0,
          referenced: 0,
          foreign: 0,
          orphans: 0,
          deleted: 0,
          refused: false,
          samples: [],
        })
        const state = {
          version: 4 as const,
          root: index,
          phase: 'count' as const,
          spent: 0,
          cutoff: HOUR,
          lake: true,
          roots: {
            artifacts: empty(),
            'pending-uploads': empty(),
            'machine-command-files': empty(),
            chat: empty(),
            'chat-bodies': empty(),
            transcripts: empty(),
          },
        }
        return await new OrphanAudit(f.files, f.store.workspaceId, auditRecords(f.store), {
          partBytes: P,
        }).runBatch(state, 100)
      },
      check(result: unknown, _f: Fixture, size: number) {
        const batch = result as OrphanAuditBatch
        expect(batch.report.roots[root as AuditedRoot]).toMatchObject({
          listed: Math.min(size, 100),
          referenced: Math.min(size, 100),
          orphans: 0,
        })
      },
    }
    it(`${root}: one statement at 5 and 200 rows, at most 100 results`, async () => {
      await expectConstantStatements(pin, 1)
    })
    it(`${root}: catches a per-key reference read`, async () => {
      await expectArmed(pin, 1, (f) => {
        const referenced = f.store.fileAudit.referenced.bind(f.store.fileAudit)
        const spy = vi
          .spyOn(f.store.fileAudit, 'referenced')
          .mockImplementation(async (root, refs) => {
            for (const _ of refs) await f.store.pendingUploads.get('missing')
            return await referenced(root, refs)
          })
        return () => spy.mockRestore()
      })
    })
  }
})

describe('paged audit recovery and whole-root safety', () => {
  it('counts the entire root before deleting a concentrated orphan page, with bounded durable state', async () => {
    const f = await fixture()
    await f.issue('iss_1', ['z-kept'])
    for (let n = 0; n < 85; n++) await f.put(`artifacts/iss_1/z-kept/${n}`)
    for (let n = 0; n < 15; n++) await f.put(`artifacts/iss_1/a-orphan/${n}`)
    f.at(DAY + HOUR)
    let state: OrphanAuditState | undefined
    let finished: OrphanAuditBatch | undefined
    let batches = 0
    const list = f.files.list.bind(f.files)
    const listing = vi.spyOn(f.files, 'list').mockImplementation(async function* (prefix, options) {
      expect(options?.limit).toBe(10)
      let returned = 0
      for await (const entry of list(prefix, options)) {
        returned++
        yield entry
      }
      expect(returned).toBeLessThanOrEqual(10)
    })
    const deletion = vi.spyOn(f.files, 'delete')
    for (;;) {
      const before = deletion.mock.calls.length
      const batch = await new OrphanAudit(f.files, f.store.workspaceId, auditRecords(f.store), {
        now: () => DAY + HOUR,
      }).runBatch(state, 10)
      batches++
      if (state?.root === 0 && state.phase === 'count') expect(deletion.mock.calls.length).toBe(0)
      expect(deletion.mock.calls.length - before).toBeLessThanOrEqual(10)
      if (!batch.state) {
        finished = batch
        break
      }
      const json = JSON.stringify(batch.state)
      expect(Buffer.byteLength(json)).toBeLessThan(4_000)
      state = JSON.parse(json) as OrphanAuditState
      expect(batches).toBeLessThan(40)
    }
    expect(finished.report.roots.artifacts).toMatchObject({
      listed: 100,
      orphans: 15,
      deleted: 15,
      refused: false,
    })
    expect(batches).toBeGreaterThan(10)
    expect(f.keys()).toHaveLength(85)
    listing.mockRestore()
  })

  it('rechecks references and age in the deletion pass and keeps the original cutoff', async () => {
    const f = await fixture()
    await f.put('artifacts/iss_1/a1/x')
    await f.put('artifacts/iss_1/a2/x')
    await f.put('artifacts/iss_1/a3/x')
    f.at(DAY + HOUR)
    const build = () =>
      new OrphanAudit(f.files, f.store.workspaceId, auditRecords(f.store), {
        now: () => DAY + HOUR,
      })
    const counted = await build().runBatch(undefined, 100)
    expect(counted.state?.phase).toBe('delete')
    await f.issue('iss_1', ['a1'])
    await f.put('artifacts/iss_1/a2/x')
    const deleted = await build().runBatch(counted.state, 100)
    expect(deleted.report.roots.artifacts.deleted).toBe(1)
    expect(f.keys()).toEqual(['artifacts/iss_1/a1/x', 'artifacts/iss_1/a2/x'])
  })

  it('never spends a reserved deletion allowance twice after a crash', async () => {
    const f = await fixture()
    await f.issue('iss_1', ['z-kept'])
    for (let n = 0; n < 48; n++) await f.put(`artifacts/iss_1/z-kept/${n}`)
    for (let n = 0; n < 12; n++) await f.put(`artifacts/iss_1/a-orphan/${n}`)
    f.at(DAY + HOUR)
    const build = () =>
      new OrphanAudit(f.files, f.store.workspaceId, auditRecords(f.store), {
        now: () => DAY + HOUR,
      })
    let state = (await build().runBatch(undefined, 100)).state!
    let reserved: OrphanAuditState | undefined
    const remove = f.files.delete.bind(f.files)
    const crash = vi.spyOn(f.files, 'delete').mockImplementationOnce(async (key) => {
      await remove(key)
      throw new Error('died after delete')
    })
    await expect(
      build().runBatch(state, 5, undefined, async (saved) => {
        reserved = saved
      }),
    ).rejects.toThrow('died after delete')
    crash.mockRestore()
    expect(reserved?.spent).toBe(5)
    state = reserved!
    for (let n = 0; n < 40; n++) {
      const batch = await build().runBatch(state, 5)
      if (!batch.state) break
      state = batch.state
    }
    // One of the first five ran before death, then only the seven unspent deletes.
    expect(f.keys().filter((key) => key.includes('a-orphan'))).toHaveLength(4)
  })
})
