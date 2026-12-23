/**
 * WHAT THE FILL OF OLDER CHATS WOULD DO, AS COUNTS (POD-9204).
 *
 * Reads a self-hosted data folder with the very reader and cutter of the job
 * `chat.history-from-copy` (`src/modules/chat-history/from-copy.ts`) and prints counts:
 * chats, items, pack files, bytes, what was not filled and why, the longest chat's time and the
 * highest memory. It prints no session id, path or chat text.
 *
 * IT WRITES NOTHING. The database is opened read-only, the file storage it hands the reader refuses
 * every write, and a pack is counted and dropped.
 *
 *   bun --conditions=@podium/source apps/server/scripts/chat-history-dry-run.ts <data folder> [--limit=<chats>] [--no-rest]
 *
 * It rests between windows as the job does; `--no-rest` measures without.
 */
import { join } from 'node:path'
import type { BlobStore } from '@podium/blob-store'
import { LocalBlobStorage } from '@podium/blob-store/local'
import type { AgentKind, MachineId, WorkspaceId } from '@podium/model'
import { openDatabase } from '@podium/runtime/sqlite'
import { transcriptRecordMapperFor } from '../src/harness-manifest'
import { cutCopy, restAfterWindow } from '../src/modules/chat-history/from-copy'
import { TranscriptLakeReads } from '../src/modules/memory/lake'
import { RetiredCopyRefused, WholeFileLake } from '../src/modules/memory/lake-whole-files'

const args = process.argv.slice(2)
const folder = args.find((arg) => !arg.startsWith('--'))
const limit = Number(args.find((arg) => arg.startsWith('--limit='))?.slice(8) ?? 'Infinity')
const rest = !args.includes('--no-rest')
if (!folder || Number.isNaN(limit)) {
  console.error('usage: chat-history-dry-run.ts <data folder> [--limit=<chats>] [--no-rest]')
  process.exit(2)
}

const db = openDatabase(join(folder, 'podium.db'), { readOnly: true })
db.exec('PRAGMA busy_timeout = 5000')

interface Candidate {
  workspaceId: WorkspaceId
  agentKind: AgentKind
  machineId: MachineId
  resumeKind: string | null
  nativeId: string
  bytes: number
}
/** The job's own candidates (`copyCandidate` in `src/store/chat-history.ts`). */
const candidates = (
  db
    .prepare(
      `SELECT s.workspace_id AS workspaceId, s.agent_kind AS agentKind, s.machine_id AS machineId,
      s.resume_kind AS resumeKind, s.resume_value AS nativeId,
      g.mirrored_bytes + (SELECT COALESCE(SUM(i.mirrored_bytes), 0)
        FROM conversation_segment_incarnations AS i WHERE i.workspace_id = g.workspace_id
          AND i.machine_id = g.machine_id AND i.native_id = g.native_id
          AND i.retired_at IS NOT NULL) AS bytes
    FROM sessions AS s JOIN conversation_segments AS g ON g.workspace_id = s.workspace_id
      AND g.machine_id = s.machine_id AND g.native_id = s.resume_value
    WHERE (s.history_state = 'none' OR (s.history_state IS NULL AND EXISTS (SELECT 1
        FROM machines AS m WHERE m.workspace_id = s.workspace_id AND m.id = s.machine_id
          AND m.revoked_at IS NOT NULL)))
      AND s.deleted_at IS NULL AND s.status NOT IN ('starting', 'live')
      AND NOT EXISTS (SELECT 1 FROM chat_items AS c
        WHERE c.workspace_id = s.workspace_id AND c.session_id = s.id)
      AND NOT EXISTS (SELECT 1 FROM chat_packs AS p
        WHERE p.workspace_id = s.workspace_id AND p.session_id = s.id)
    ORDER BY s.id`,
    )
    .all() as Candidate[]
).filter((candidate) => candidate.bytes > 0)

const cursorOf = db.prepare(
  'SELECT mirrored_bytes AS bytes FROM conversation_segments WHERE machine_id = ? AND native_id = ?',
)
interface IncarnationRow {
  sequence: number
  device: string
  inode: string
  mirroredBytes: number
  retiredAt: string | null
}
const incarnationsOf = db.prepare(
  `SELECT sequence, device, inode, mirrored_bytes AS mirroredBytes, retired_at AS retiredAt
   FROM conversation_segment_incarnations WHERE machine_id = ? AND native_id = ? ORDER BY sequence`,
)

const mirrorCursor = async (machineId: MachineId, nativeId: string) =>
  (cursorOf.get(machineId, nativeId) as { bytes: number } | undefined)?.bytes ?? 0
const incarnations = async (machineId: MachineId, nativeId: string) => {
  const current = await mirrorCursor(machineId, nativeId)
  return (incarnationsOf.all(machineId, nativeId) as IncarnationRow[]).map(
    ({ retiredAt, ...row }) => ({
      ...row,
      active: retiredAt === null,
      mirroredBytes: retiredAt === null ? current : row.mirroredBytes,
    }),
  )
}

const mirror = {
  mirrorCursor,
  incarnations,
  activeIncarnation: async (machineId: MachineId, nativeId: string) =>
    (await incarnations(machineId, nativeId)).find((row) => row.active),
}

const storage = new LocalBlobStorage({ stateDir: folder })
/** The workspace's files, for reading: every write is refused. */
function readOnly(workspaceId: WorkspaceId): BlobStore {
  const files = storage.forWorkspace(workspaceId)
  const refuse = async (): Promise<never> => {
    throw new Error('the dry run writes nothing')
  }
  return {
    conditionalWrites: files.conditionalWrites,
    get: files.get.bind(files),
    head: files.head.bind(files),
    list: files.list.bind(files),
    put: refuse,
    copy: refuse,
    delete: refuse,
  }
}

const count = (into: Record<string, number>, what: string) => {
  into[what] = (into[what] ?? 0) + 1
}
/**
 * Counted apart by harness, and by where the bytes lie: the lake's parts, a whole file not
 * converted yet, the retired machine id's folder.
 */
type Place = 'parts' | 'whole file' | 'retired path'
interface PlaceCounts {
  chats: number
  filled: number
  mirroredBytes: number
  /** By reason. */
  notFilled: Record<string, number>
}
const places: Record<string, PlaceCounts> = {}
let items = 0
let itemsLeftOut = 0
let packs = 0
let packBytes = 0
let largestPackBytes = 0
let rawBytes = 0
let shortCopies = 0
let workedMs = 0
let longest = { ms: 0, rawBytes: 0 }
let peakHeap = 0

const startedAt = performance.now()
let read = 0
for (const candidate of candidates.slice(0, limit)) {
  const { workspaceId, machineId, agentKind, nativeId } = candidate
  const sessionStart = performance.now()
  let restedMs = 0
  let outcome: string | undefined
  let place: Place = 'parts'
  try {
    const reads = new TranscriptLakeReads(
      {
        store: { mirror, registry: { segmentPath: async () => undefined } },
        parseForAgentKind: (kind) => transcriptRecordMapperFor(kind),
        findSessionByNativeId: async () => undefined,
      },
      new WholeFileLake(readOnly(workspaceId), workspaceId, mirror, (where) => {
        place = where === 'own' ? 'whole file' : 'retired path'
      }),
    )
    const copy = await reads.readNewestFirst({
      machineId,
      agentKind,
      resume: { kind: candidate.resumeKind ?? '', value: nativeId },
    })
    if (!copy) outcome = 'no grammar for the harness'
    else if (copy.storedBytes === 0) outcome = 'the bytes are missing'
    else if (copy.holed) outcome = 'bytes are missing in the middle'
    else {
      if (copy.storedBytes < candidate.bytes) shortCopies += 1
      const cut = await cutCopy(copy, {
        write: async (pack) => {
          packs += 1
          packBytes += pack.bytes.byteLength
          largestPackBytes = Math.max(largestPackBytes, pack.bytes.byteLength)
        },
        pause: async (tookMs) => {
          peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed)
          if (!rest) return
          const restStart = performance.now()
          await restAfterWindow(tookMs)
          restedMs += performance.now() - restStart
        },
      })
      rawBytes += copy.storedBytes
      if (cut.kind === 'too-long') outcome = 'too many items'
      else if (cut.items === 0) outcome = 'no readable item'
      else {
        items += cut.items
        itemsLeftOut += cut.skipped
      }
    }
  } catch (error) {
    if (error instanceof RetiredCopyRefused) outcome = `refused: ${error.reason}`
    else outcome = `error: ${error instanceof Error ? error.name : typeof error}`
  }
  const ms = performance.now() - sessionStart
  workedMs += ms - restedMs
  if (ms > longest.ms) longest = { ms, rawBytes: candidate.bytes }
  const name = `${agentKind}, ${place}`
  const at = places[name] ?? { chats: 0, filled: 0, mirroredBytes: 0, notFilled: {} }
  places[name] = at
  at.chats += 1
  at.mirroredBytes += candidate.bytes
  if (outcome === undefined) at.filled += 1
  else count(at.notFilled, outcome)
  read += 1
  if (read % 100 === 0) console.error(`${read} of ${candidates.length} chats read`)
}

if (candidates.length === 0) {
  console.error('no chat to fill in this data folder: nothing was measured')
  process.exitCode = 1
}
console.log(
  JSON.stringify(
    {
      candidates: candidates.length,
      read,
      places,
      items,
      itemsLeftOut,
      packs,
      packBytes,
      largestPackBytes,
      rawBytes,
      /** Copies that lost their end: their chats end early. */
      shortCopies,
      seconds: Math.round((performance.now() - startedAt) / 100) / 10,
      workedSeconds: Math.round(workedMs / 100) / 10,
      longestChat: { seconds: Math.round(longest.ms / 100) / 10, rawBytes: longest.rawBytes },
      peakResidentBytes:
        process.resourceUsage().maxRSS * (process.platform === 'darwin' ? 1 : 1024),
      peakHeapBytes: peakHeap,
    },
    null,
    2,
  ),
)
db.close()
