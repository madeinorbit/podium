// workspace-scoped (POD-6959)
/**
 * LONG TOOL OUTPUTS, WHOLE (POD-9059; `migrations/schema.ts` `chatBodies`).
 *
 * The daemon uploads a long output's body in parts of `OUTPUT_BODY_PART_BYTES` (4 MiB, the last
 * shorter) to `chat-bodies/<session>/<sha256>/<part>` under the workspace prefix
 * ({@link chatBodyPartKey}). The api role writes each part outside any transaction; when the last
 * is in and the whole body's SHA-256 checks, ONE short commit inserts the row
 * ({@link ChatBodiesRepository.store}). The same body again is a no-op. A body the daemon had to
 * drop is a row with a `lost_reason` and no files, which a later upload of it replaces.
 *
 * Parts without a row (an upload that never finished, a crash) are orphans the file audit
 * removes. The hard delete of a session removes its rows and hands their files to deferred blob
 * deletion ({@link deleteChatBodiesOfSession}).
 *
 * IMAGES (POD-9064) are bodies too. An image's row names its preview (`preview_sha256`), a body
 * of the same session stored first. An image larger than the server keeps has a row with its true
 * size, its preview and `lost_reason` `too-large`, and no files ({@link
 * ChatBodiesRepository.storePreviewOnly}).
 */

import { type BlobKey, blobKey, decodeKeySegment, keySegment } from '@podium/blob-store'
import type { SessionId } from '@podium/model'
import { eq, sql } from 'drizzle-orm'
import {
  inWorkspace,
  param,
  prepared,
  WORKSPACE,
  type WorkspaceDb,
  type WorkspaceQueries,
} from './executor/sync-drizzle'

/** The key root of body parts in the workspace's file storage. */
export const CHAT_BODY_ROOT = 'chat-bodies'

/** The key of one part of a body. */
export function chatBodyPartKey(sessionId: SessionId, sha256: string, part: number): BlobKey {
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new RangeError('a body key takes a hex SHA-256')
  if (!Number.isSafeInteger(part) || part < 0) throw new RangeError('a part is a whole number')
  return blobKey(`${CHAT_BODY_ROOT}/${keySegment(sessionId)}/${sha256}/${part}`)
}

/** The session, SHA-256 and part a body key names, or undefined for a key no body has. */
export function chatBodyKeyParts(
  key: string,
): { sessionId: SessionId; sha256: string; part: number } | undefined {
  const parts = key.split('/')
  if (parts.length !== 4 || parts[0] !== CHAT_BODY_ROOT) return undefined
  const sha256 = parts[2] ?? ''
  if (!/^[0-9a-f]{64}$/.test(sha256)) return undefined
  if (!/^(?:0|[1-9][0-9]{0,5})$/.test(parts[3] ?? '')) return undefined
  try {
    const sessionId = decodeKeySegment(parts[1] ?? '')
    if (keySegment(sessionId) !== parts[1]) return undefined
    return { sessionId: sessionId as SessionId, sha256, part: Number(parts[3]) }
  } catch {
    return undefined
  }
}

/** Every part key of a stored body. */
export function chatBodyKeys(sessionId: SessionId, sha256: string, parts: number): BlobKey[] {
  return Array.from({ length: parts }, (_, part) => chatBodyPartKey(sessionId, sha256, part))
}

/** A body's row. */
export interface ChatBody {
  readonly sha256: string
  readonly bytes: number
  readonly mediaType: string
  readonly parts: number
  readonly storedAt: number
  readonly lostReason?: string
  /** An image's preview, a body of the same session (POD-9064). */
  readonly previewSha256?: string
}

/** Why an image row holds only its preview: the image was larger than the server keeps. */
export const IMAGE_TOO_LARGE = 'too-large'

interface BodyRow {
  readonly sha256: string
  readonly bytes: number | string
  readonly mediaType: string
  readonly parts: number | string
  readonly storedAt: number | string
  readonly lostReason: string | null
  readonly previewSha256: string | null
}

function bodyOf(row: BodyRow): ChatBody {
  return {
    sha256: row.sha256,
    bytes: Number(row.bytes),
    mediaType: row.mediaType,
    parts: Number(row.parts),
    storedAt: Number(row.storedAt),
    ...(row.lostReason ? { lostReason: row.lostReason } : {}),
    ...(row.previewSha256 ? { previewSha256: row.previewSha256 } : {}),
  }
}

/** One body of a session: a seek on `chat_bodies_pk`. */
const bodyOne = prepared((db, t) => {
  const b = t.chatBodies
  return db
    .select({
      sha256: b.sha256,
      bytes: b.bytes,
      mediaType: b.mediaType,
      parts: b.parts,
      storedAt: b.storedAt,
      lostReason: b.lostReason,
      previewSha256: b.previewSha256,
    })
    .from(b)
    .where(
      inWorkspace(
        b,
        eq(b.sessionId, param(b.sessionId, 'sessionId')),
        eq(b.sha256, param(b.sha256, 'sha256')),
      ),
    )
    .limit(1)
    .prepare()
})

const insertBody = prepared((db, t) =>
  db
    .insert(t.chatBodies)
    .values({
      workspaceId: WORKSPACE,
      sessionId: sql.placeholder('sessionId'),
      sha256: sql.placeholder('sha256'),
      bytes: sql.placeholder('bytes'),
      mediaType: sql.placeholder('mediaType'),
      parts: sql.placeholder('parts'),
      storedAt: sql.placeholder('storedAt'),
      lostReason: sql.placeholder('lostReason'),
      previewSha256: sql.placeholder('previewSha256'),
    })
    .onConflictDoNothing()
    .prepare(),
)

/** A lost row becomes the stored body (or an image's preview-only row). */
const replaceLost = prepared((db, t) => {
  const b = t.chatBodies
  return db
    .update(b)
    .set({
      bytes: sql.placeholder('bytes'),
      mediaType: sql.placeholder('mediaType'),
      parts: sql.placeholder('parts'),
      storedAt: sql.placeholder('storedAt'),
      lostReason: sql.placeholder('lostReason'),
      previewSha256: sql.placeholder('previewSha256'),
    })
    .where(
      inWorkspace(
        b,
        eq(b.sessionId, param(b.sessionId, 'sessionId')),
        eq(b.sha256, param(b.sha256, 'sha256')),
      ),
    )
    .prepare()
})

/** The hard delete of a session takes its bodies, and answers their files. */
const deleteOfSession = prepared((db, t) =>
  db
    .delete(t.chatBodies)
    .where(
      inWorkspace(t.chatBodies, eq(t.chatBodies.sessionId, param(t.chatBodies.sessionId, 'id'))),
    )
    .returning({ sha256: t.chatBodies.sha256, parts: t.chatBodies.parts })
    .prepare(),
)

export class ChatBodiesRepository {
  private readonly db: WorkspaceDb
  constructor(queries: WorkspaceQueries) {
    this.db = queries.db
  }

  /** The session's body of this SHA-256, stored or lost; undefined while none has come. */
  async get(sessionId: SessionId, sha256: string): Promise<ChatBody | undefined> {
    const row = (await bodyOne(this.db).get({ sessionId, sha256 })) as BodyRow | undefined
    return row ? bodyOf(row) : undefined
  }

  /**
   * THE BODY IS IN, in the caller's (short) transaction: insert its row, or turn a lost row into
   * it. A body already stored stays as it is. Answers what the row says now.
   */
  async store(
    sessionId: SessionId,
    body: Omit<ChatBody, 'lostReason'>,
  ): Promise<'stored' | 'already'> {
    return await this.put(sessionId, { ...body, lostReason: null })
  }

  /**
   * AN IMAGE LARGER THAN THE SERVER KEEPS IS IN (POD-9064), in the caller's transaction: a row with
   * its true size, its media type and its preview, `too-large` and no files. A row already there
   * that is not lost stays as it is.
   */
  async storePreviewOnly(
    sessionId: SessionId,
    image: {
      sha256: string
      bytes: number
      mediaType: string
      previewSha256: string
      storedAt: number
    },
  ): Promise<'stored' | 'already'> {
    return await this.put(sessionId, { ...image, parts: 0, lostReason: IMAGE_TOO_LARGE })
  }

  private async put(
    sessionId: SessionId,
    body: Omit<ChatBody, 'lostReason'> & { lostReason: string | null },
  ): Promise<'stored' | 'already'> {
    const now = await this.get(sessionId, body.sha256)
    if (now && !now.lostReason) return 'already'
    // A preview-only row is final too: the image will not come whole.
    if (now?.lostReason === IMAGE_TOO_LARGE && now.previewSha256) return 'already'
    const values = { sessionId, ...body, previewSha256: body.previewSha256 ?? null }
    if (now) await replaceLost(this.db).run(values)
    else await insertBody(this.db).run(values)
    return 'stored'
  }

  /** The daemon reported the body will not come. A row already there stays as it is. */
  async markLost(sessionId: SessionId, sha256: string, reason: string, at: number): Promise<void> {
    await insertBody(this.db).run({
      sessionId,
      sha256,
      bytes: 0,
      mediaType: 'text/plain',
      parts: 0,
      storedAt: at,
      lostReason: reason,
      previewSha256: null,
    })
  }
}

/** Remove a session's bodies, in the caller's transaction (`purgeSession`); answers their files. */
export async function deleteChatBodiesOfSession(
  db: WorkspaceDb,
  sessionId: SessionId,
): Promise<BlobKey[]> {
  const rows = (await deleteOfSession(db).all({ id: sessionId })) as {
    sha256: string
    parts: number | string
  }[]
  return rows.flatMap((row) => chatBodyKeys(sessionId, row.sha256, Number(row.parts)))
}
