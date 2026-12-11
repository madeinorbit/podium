/**
 * A CONCERTMASTER'S DESKTOP FROM ANY SERVER PROCESS (POD-8123): two arms on the relay between
 * server processes (POD-8030).
 *
 *  - `desktop.act`: one action (a click, a key, a screenshot, start, stop), LIVE CONTROL on the
 *    machine query transport: sent at most once, answered now or `unknown`, never saved, never
 *    sent twice, refused at once when no server process holds the machine's link. Declared here,
 *    at module load, by an import every server role makes (`ledger-composition.ts`).
 *  - `desktop.frame`: the newest picture of a watched desktop, a HOLDER READ. The `session.desktop`
 *    topic keeps it in the process that holds the machine's link (`topic.ts`); any other process
 *    asks that one over the pipe, and the machine is not asked. A read: it may be asked again.
 *
 * The person's live picture stream (`/desktop-stream`) is the machine process's own traffic and
 * goes over neither.
 */

import { SessionIdField } from '@podium/model'
import {
  DesktopFramePicture,
  MACHINE_QUERY_KINDS,
  MACHINE_QUERY_MAX_ANSWER_BYTES,
  machineQueryKind,
} from '@podium/protocol'
import { z } from 'zod'
import { defineMachineControl } from '../machine-queries/kinds'
import type { HolderRead } from '../machine-queries/service'
import type { DesktopTopic } from './topic'

defineMachineControl({ kind: MACHINE_QUERY_KINDS.desktopAct })

/**
 * `desktop.frame`: the newest picture the link holder's topic keeps of a session's desktop, or
 * `null` when it keeps none (nobody watches, or the desktop shows none). A picture over the pipe's
 * largest answer is refused as too large, and the caller reads that as no picture.
 */
export const DESKTOP_FRAME_READ = machineQueryKind({
  kind: 'desktop.frame',
  request: z.object({ sessionId: SessionIdField }),
  answer: z.object({ frame: DesktopFramePicture.nullable() }),
  maxAnswerBytes: MACHINE_QUERY_MAX_ANSWER_BYTES,
  timeoutMs: 5_000,
  askedBy: ['server'],
})

/** The link holder's answer to `desktop.frame`, from its own topic. */
export function desktopFrameRead(topic: Pick<DesktopTopic, 'frame'>): HolderRead {
  return {
    spec: DESKTOP_FRAME_READ,
    answer: (request) => ({
      frame:
        topic.frame((request as z.output<typeof DESKTOP_FRAME_READ.request>).sessionId) ?? null,
    }),
  }
}
