/**
 * RAW COPIES STILL KEPT AS ONE WHOLE FILE (POD-9204), read beside the lake's parts. Read only.
 *
 * Before the parted lake (POD-6963) the mirror kept one file per incarnation:
 * `transcripts/<machine>/<native>.jsonl`, or `<native>.incarnation-<n>.jsonl` for an archived one.
 * The conversion into parts (`migrations/lake-parts-conversion.ts`) goes by the database's machine
 * ids, so two kinds of file are not parts:
 *
 * - one the conversion has not reached yet: it is preferred over its parts, as the conversion's
 *   own reader does, since the parts may be half written;
 * - one written while its machine still had the retired id `local`, before that id became a real
 *   one: it lies under `transcripts/local/`, where the conversion never looked. It is looked for
 *   only for a segment from before incarnations had rows, with no parts. It is taken only when it
 *   holds exactly as many bytes as the segment says were mirrored and its first record that names
 *   a session names this one; else the read is refused ({@link RetiredCopyRefused}).
 */
// LEGACY(remove-after: 2027-06): raw copies from before the parted lake; removing it leaves chats empty whose only copy is such a file and that were not filled yet.
import { type BlobKey, type BlobStore, isKeySegment, joinKey } from '@podium/blob-store'
import type { WorkspaceId } from '@podium/model'
import { type LakeByteSource, type LakeSegment, PartedLake } from '@podium/sync'
import { readAll } from '../../store/chat-pack-file'
import { RETIRED_MACHINE_SENTINELS } from '../../store/machines'
import type { TranscriptLakeRows } from './lake'

interface WholeFile {
  readonly key: BlobKey
  readonly size: number
}

/** Why a file under the retired machine id is not taken for the session's copy. */
export type RetiredCopyRefusal = 'other-size' | 'other-session' | 'names-no-session'

export class RetiredCopyRefused extends Error {
  override readonly name = 'RetiredCopyRefused'
  constructor(readonly reason: RetiredCopyRefusal) {
    super(`the raw copy under the retired machine id is not this session's: ${reason}`)
  }
}

/** Bytes one step of the search for a session's name reads. */
const NAME_WINDOW_BYTES = 1024 * 1024

export class WholeFileLake extends PartedLake {
  constructor(
    private readonly files: BlobStore,
    workspaceId: WorkspaceId,
    private readonly rows: Pick<TranscriptLakeRows['mirror'], 'activeIncarnation'>,
    /** Told when a whole file is read in place of parts (the dry run counts them). */
    private readonly onWholeFile?: (where: 'own' | 'retired') => void,
  ) {
    super(files, workspaceId)
  }

  override source(segment: LakeSegment, cursor: () => number | Promise<number>): LakeByteSource {
    const parts = super.source(segment, cursor)
    // Decided once per source: one read never mixes a file and parts.
    let decided: Promise<WholeFile | undefined> | undefined
    const whole = () => {
      decided ??= (async () => await this.wholeFile(segment, await cursor(), parts))()
      return decided
    }
    return {
      id: parts.id,
      size: async () => (await whole())?.size ?? (await parts.size()),
      read: async (offset, length) => {
        const file = await whole()
        if (!file) return await parts.read(offset, length)
        const from = Math.max(0, offset)
        const wanted = Math.min(length, file.size - from)
        if (wanted <= 0) return new Uint8Array(0)
        const found = await this.files.get(file.key, { offset: from, length: wanted })
        // Converted and removed since: the next read of the session finds the parts.
        if (!found) throw new Error('a raw copy kept as one file vanished while it was read')
        return await readAll(found.body)
      },
      version: async () => {
        const file = await whole()
        return file ? `whole:${file.size}` : await parts.version()
      },
    }
  }

  private async wholeFile(
    segment: LakeSegment,
    mirrored: number,
    parts: LakeByteSource,
  ): Promise<WholeFile | undefined> {
    const active = await this.rows.activeIncarnation(segment.machineId, segment.nativeId)
    const name =
      segment.incarnation === (active?.sequence ?? 1)
        ? `${segment.nativeId}.jsonl`
        : `${segment.nativeId}.incarnation-${segment.incarnation}.jsonl`
    const own = await this.fileAt(segment.machineId, name)
    if (own) {
      this.onWholeFile?.('own')
      return { ...own, size: Math.min(own.size, mirrored) }
    }
    if (active !== undefined || segment.incarnation !== 1 || (await parts.size()) > 0)
      return undefined
    for (const retired of RETIRED_MACHINE_SENTINELS) {
      const file = await this.fileAt(retired, name)
      if (!file) continue
      this.onWholeFile?.('retired')
      if (file.size !== mirrored) throw new RetiredCopyRefused('other-size')
      const named = await this.sessionNamedIn(file)
      if (named === undefined) throw new RetiredCopyRefused('names-no-session')
      if (named !== segment.nativeId) throw new RetiredCopyRefused('other-session')
      return file
    }
    return undefined
  }

  /**
   * The session the file's first record that names one names: `sessionId`, as Claude Code writes
   * it, the only harness with copies there. Read in windows, whole lines only.
   */
  private async sessionNamedIn(file: WholeFile): Promise<string | undefined> {
    let line: Buffer = Buffer.alloc(0)
    for (let at = 0; at < file.size; at += NAME_WINDOW_BYTES) {
      const found = await this.files.get(file.key, {
        offset: at,
        length: Math.min(NAME_WINDOW_BYTES, file.size - at),
      })
      if (!found) return undefined
      const bytes = Buffer.concat([line, await readAll(found.body)])
      let from = 0
      for (let to = bytes.indexOf(0x0a); to >= 0; to = bytes.indexOf(0x0a, from)) {
        const named = sessionIdOf(bytes.subarray(from, to))
        if (named !== undefined) return named
        from = to + 1
      }
      line = bytes.subarray(from)
    }
    return sessionIdOf(line)
  }

  private async fileAt(machine: string, name: string): Promise<WholeFile | undefined> {
    // The mirror wrote these names as they are; one that is no key segment names no such file.
    if (!isKeySegment(machine) || !isKeySegment(name)) return undefined
    const key = joinKey('transcripts', machine, name)
    const head = await this.files.head(key)
    return head ? { key, size: head.size } : undefined
  }
}

function sessionIdOf(line: Uint8Array): string | undefined {
  try {
    const record = JSON.parse(Buffer.from(line).toString('utf8')) as { sessionId?: unknown } | null
    return typeof record?.sessionId === 'string' ? record.sessionId : undefined
  } catch {
    return undefined
  }
}
