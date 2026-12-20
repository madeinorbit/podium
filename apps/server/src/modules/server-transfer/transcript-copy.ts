/**
 * Scan the lake twice, while the workspace is still writable. The first pass is optimistic:
 * the mirror can still append, rotate or delete. For the second pass only the mirror pauses.
 * A local blob's etag identifies the file version read (all mirror writes are replacements).
 * Check the final key set and every version again, re-reading changed files only. A resumed
 * run has no in-memory receipts and checks every held object against its hosted read-back.
 */
import { type BlobKey, type BlobStore, blobKey } from '@podium/blob-store'
import type { TranscriptEntry, TranscriptFileAnswer, TranscriptProof } from '@podium/protocol'
import { MAX_PART_BYTES, sha256Hex } from '../workspace-package/format'
import { sameTranscripts, transcriptInventory } from '../workspace-package/transcripts'
import { TRANSFER_FAILURE_CODES as codes, transferFailure as fail } from './errors'
import type { HostedImportClient } from './hosted-client'
import type { MoveRun } from './target'

interface FileVersion {
  entry: TranscriptEntry
  etag: string
}

interface CopyDeps {
  files: BlobStore
  client: HostedImportClient
  grant: () => string
  request<T>(send: () => Promise<T>): Promise<T>
  pause(): Promise<void>
}

// One lake part is 1 MiB. Share a bounded window, including reads, and drain it before
// returning a failure to the driver. Never keep a whole lake in memory.
async function windowed<T>(values: T[], work: (value: T, i: number) => Promise<void>) {
  let index = 0
  const stop = new AbortController()
  const worker = async () => {
    while (!stop.signal.aborted && index < values.length) {
      const i = index++
      try {
        await work(values[i] as T, i)
      } catch (error) {
        stop.abort(error)
      }
    }
  }
  await Promise.all(Array.from({ length: 16 }, worker))
  stop.signal.throwIfAborted()
}

export async function copyTranscripts(run: MoveRun, deps: CopyDeps): Promise<TranscriptProof> {
  const { files, client, grant, request } = deps
  const versions = new Map<string, FileVersion>()
  const receipts = new Map<string, NonNullable<TranscriptFileAnswer>>()
  let lastReport = 0
  const check = () => {
    if (run.canceled()) throw fail(codes.INTERNAL, 'server move canceled')
  }

  const scan = async (paused: boolean) => {
    let count = 0
    const report = (transcriptFilesScanned: number) => {
      const hosted = run.record().hosted
      if (hosted) run.update({ hosted: { ...hosted, transcriptFilesScanned } })
    }
    const keys: BlobKey[] = []
    for await (const { key } of files.list(blobKey('transcripts'))) {
      check()
      keys.push(key)
    }
    const records: (TranscriptEntry | undefined)[] = []
    await windowed(keys, async (key, i) => {
      check()
      if (Date.now() - lastReport >= 500) {
        report(count)
        lastReport = Date.now()
      }
      const seen = versions.get(key)
      if (seen && seen.etag === (await files.head(key))?.etag) {
        count++
        records[i] = seen.entry
        return
      }
      const got = await files.get(key)
      if (!got) {
        if (paused) throw fail(codes.SNAPSHOT_FAILED, 'A paused transcript file disappeared.')
        return
      }
      if (got.size > MAX_PART_BYTES) {
        await got.body.cancel()
        throw fail(codes.SNAPSHOT_FAILED, 'A transcript object exceeds the import part limit.')
      }
      const bytes = new Uint8Array(await new Response(got.body).arrayBuffer())
      if (bytes.length !== got.size)
        throw fail(codes.SNAPSHOT_FAILED, 'A transcript file could not be read in full.')
      count++
      const entry: TranscriptEntry = [key, bytes.length, sha256Hex(bytes)]
      versions.set(key, { entry, etag: got.etag })
      records[i] = entry
    })
    report(0)
    return records.filter((entry): entry is TranscriptEntry => entry !== undefined)
  }

  async function copy(entries: TranscriptEntry[], paused: boolean) {
    const { proof, offsets } = transcriptInventory(entries)
    check()
    const plan = await request(() => client.prepareTranscripts(grant(), entries))
    if (proof.sha256 !== plan.sha256)
      throw fail(
        codes.TARGET_PROOF_MISSING,
        'Podium Cloud received a different transcript inventory.',
      )
    const held = new Set<number>()
    for (const [from, to] of plan.held) {
      if (from < 0 || from > to || to >= entries.length)
        throw fail(codes.TARGET_REJECTED, 'Invalid held transcript range.')
      for (let i = from; i <= to; i++) held.add(i)
    }
    let sent = 0
    let count = 0
    run.progress(0, proof.bytes, 0)
    await windowed(entries, async ([key, size, hash], i) => {
      check()
      const offset = offsets[i] as number
      let answer = held.has(i)
        ? (receipts.get(key) ??
          (await request(() => client.transcriptFile(grant(), offset, plan.version))))
        : undefined
      if (answer?.sha256 !== hash) {
        const got = await files.get(blobKey(key))
        if (got && got.size !== size) await got.body.cancel()
        const bytes =
          got?.size === size && new Uint8Array(await new Response(got.body).arrayBuffer())
        if (!bytes || bytes.length !== size || sha256Hex(bytes) !== hash) {
          if (!paused) return // Changed under the live pass. The paused pass will catch it.
          throw fail(codes.SNAPSHOT_FAILED, 'A paused transcript file changed during upload.')
        }
        check()
        answer = await request(() => client.transcriptFile(grant(), offset, plan.version, bytes))
      }
      if (answer?.sha256 !== hash)
        throw fail(codes.TARGET_PROOF_MISSING, 'Podium Cloud read back a different transcript.')
      receipts.set(key, answer)
      count++
      sent += size
      if (count === entries.length || Date.now() - lastReport >= 500) {
        run.progress(sent, proof.bytes, count)
        lastReport = Date.now()
      }
    })
    return proof
  }

  const live = await copy(await scan(false), false)
  check()
  await deps.pause()
  const final = await scan(true)
  const { proof } = transcriptInventory(final)
  // Even an identical final inventory can contain a skipped live read (a tail changed
  // twice). Require a receipt for every entry before asking hosted to seal the set.
  if (
    !sameTranscripts(live, proof) ||
    final.some(([key, , hash]) => receipts.get(key)?.sha256 !== hash)
  ) {
    await copy(final, true)
  }
  check()
  // Bind the final listing to exactly the object versions hosted read back, including
  // a held file or a same-sized replacement. The version proof is local to this copy.
  const versionsDigest = sha256Hex(final.map(([key]) => receipts.get(key)?.receipt).join(''))
  const actual = await request(() => client.verifyTranscripts(grant(), versionsDigest))
  if (!sameTranscripts(proof, actual))
    throw fail(
      codes.TARGET_PROOF_MISSING,
      'Podium Cloud did not confirm the complete transcript set.',
    )
  return actual
}
