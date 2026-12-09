/**
 * Stored artifact text. Machine file reads/listings use machine queries.
 *
 * A table rather than read contracts: a `visibility` class describes what a
 * command WRITES and a read writes nothing. Search keeps the root allowlist shared with writes;
 * immutable artifact bytes are read from this workspace's artifact storage.
 */

import type { TransportTag } from '@podium/commands'
import { ArtifactIdField, IssueIdField } from '@podium/model'
import type { FileReadAnswer } from '@podium/protocol'
import { z } from 'zod'
import { type FileState } from './registry'

const SERVED_ON: readonly TransportTag[] = ['trpc']

export interface FileQuery<In extends z.ZodTypeAny, Out> {
  readonly input: In
  readonly exposure: readonly TransportTag[]
  readonly run: (state: FileState, input: z.infer<In>) => Out
}

const query = <In extends z.ZodTypeAny, Out>(
  input: In,
  run: (state: FileState, input: z.infer<In>) => Out,
): FileQuery<In, Out> => ({ input, exposure: SERVED_ON, run })

export const FILE_QUERIES = {
  read: query(
    z.object({ issueId: IssueIdField, artifactId: ArtifactIdField, path: z.string() }),
    async (state, input): Promise<FileReadAnswer> => {
      // Artifact snapshots (#441) serve from this workspace's
      // artifact store, the one `/files/artifact` streams from (POD-6963 design
      // 2.7) — no daemon round-trip, no root allowlist (there is no root), and
      // no baseHash: snapshots are immutable and writes against them are
      // rejected. The editor needs the text whole, so the stream is read out.
      const r = await state.artifacts.readStream(input.issueId, input.artifactId, input.path)
      return r
        ? {
            ok: true,
            path: input.path,
            // Buffer decoding keeps a leading BOM, as the editor always got it.
            content: Buffer.from(await new Response(r.body).arrayBuffer()).toString('utf8'),
          }
        : { ok: false, path: input.path, error: 'artifact file not found' }
    },
  ),

} as const

export type FileQueryName = keyof typeof FILE_QUERIES

export const isFileQuery = (proc: string): proc is FileQueryName =>
  Object.hasOwn(FILE_QUERIES, proc)

export function isFileQueryExposedOn(proc: string, transport: TransportTag): boolean {
  if (!isFileQuery(proc)) return false
  return FILE_QUERIES[proc].exposure.includes(transport)
}
