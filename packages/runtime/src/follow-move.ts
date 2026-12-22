/**
 * A MACHINE THAT WAS OFFLINE FOLLOWS ITS SERVER (POD-9199).
 *
 * A machine that was online when its server moved was told on its live link, tried the new server
 * with its own credential and wrote the new address (the endpoint commit, POD-9041). One that was
 * offline asks the old address where the server is live, as before every dial, and gets a `410`
 * with the statement the old server signed. This is the same switch from there, for both links a
 * machine holds (the daemon's and its supervisor's) and both kinds of move:
 *
 *   1. the statement is signed by the update key this machine pinned when it paired;
 *   2. the statement and the answer name the same move, and it is an address that kind may go to;
 *   3. the new server takes this machine's own credential (the caller's probe). A new server that
 *      moved on itself answers with its own statement, and the walk goes on from there;
 *   4. only then the config is written, with the write the online path uses for that kind.
 *
 * Anything else changes nothing: the machine keeps the old address, says why once, and asks again.
 * `podium set-server` stays the way out by hand. After a move to an own machine Podium Connect may
 * also name the new server; whichever is first wins.
 */
import type { UpdateGrantMessage } from '@podium/protocol'
import { z } from 'zod'
import { forgetConfig, loadConfig } from './config'
import { MoveStatement, movesTo, SERVER_MOVED, verifyMoveStatement } from './move-statement'
import { applyServerMoveToWorkspace, applyServerUrl, wssFrom } from './setup'
import { type LiveResolution, liveUpdateGrant } from './workspace-target'

type Refusal = Extract<LiveResolution, { ok: false }>

const MovedAnswer = z.object({
  movedTo: z.string(),
  workspaceId: z.string().optional(),
  statement: z.unknown(),
})

/** What each old address answers, and the kind of statement that belongs to it. */
const KIND_OF_ANSWER: Readonly<Record<string, MoveStatement['kind']>> = {
  'workspace-moved': 'hosted',
  [SERVER_MOVED]: 'machine',
}

/** Is this the old address of a server that moved? It proves nothing yet. */
export function saysMoved(answer: Refusal): boolean {
  return answer.status === 410 && KIND_OF_ANSWER[answer.error ?? ''] !== undefined
}

/** The new server's directory gave no address to try: its answer, for {@link followMove}. */
export class LiveDirectoryRefusal extends Error {
  constructor(
    origin: string,
    readonly answer: Refusal,
  ) {
    super(
      `live directory of ${origin}: ${answer.refusal}${answer.error ? ` (${answer.error})` : ''}`,
    )
    this.name = 'LiveDirectoryRefusal'
  }
}

export type FollowedMove =
  | { readonly kind: 'followed'; readonly serverUrl: string; readonly workspaceId?: string }
  /** The caller no longer waits for the outcome. */
  | { readonly kind: 'unwanted' }
  /** Nothing was changed. `grant`: the update the new server wants on this machine first. */
  | {
      readonly kind: 'refused'
      readonly reason: string
      readonly movedTo?: string
      readonly grant?: UpdateGrantMessage
    }

/** Read the statement of one old address's answer, or why it cannot be followed. */
function readStatement(
  answer: Refusal,
  pinnedKey: string | undefined,
): { statement: MoveStatement } | { reason: string } {
  const answered = MovedAnswer.safeParse(answer.body)
  const parsed = MoveStatement.safeParse(answered.data?.statement)
  if (!answered.success || !parsed.success)
    return { reason: 'the old address gave no signed statement of a move this version can follow' }
  const statement = parsed.data
  if (pinnedKey === undefined)
    return { reason: 'this machine has no update key of its server to check the statement with' }
  if (!verifyMoveStatement(pinnedKey, statement))
    return { reason: 'the statement is not signed by the update key this machine trusts' }
  if (
    statement.kind !== KIND_OF_ANSWER[answer.error ?? ''] ||
    statement.movedTo !== answered.data.movedTo ||
    (statement.kind === 'hosted' && statement.workspaceId !== answered.data.workspaceId)
  )
    return { reason: 'the statement and the answer differ on where the server went' }
  if (!URL.canParse(statement.movedTo)) return { reason: 'the new address is not a URL' }
  if (statement.kind === 'hosted' && !movesTo(new URL(statement.movedTo)))
    return { reason: 'the new address does not use https' }
  return { statement }
}

export async function followMove(
  answer: Refusal,
  deps: {
    /** The address that gave the answer, as the config names it. */
    readonly from: string
    /** The update key this machine pinned at pairing. */
    readonly pinnedKey: string | undefined
    /** Prove this machine's own credential at the new server; throws when it is not taken. */
    readonly probe: (publicUrl: string, workspaceId?: string) => Promise<void>
    /** False once this link no longer waits for the outcome: then nothing is written. */
    readonly wanted: () => boolean
  },
): Promise<FollowedMove> {
  const passed = new Set([deps.from])
  for (let at = answer; ; ) {
    const read = readStatement(at, deps.pinnedKey)
    if ('reason' in read) return { kind: 'refused', reason: read.reason }
    const { statement } = read
    const { movedTo } = statement
    const target = wssFrom(movedTo)
    const refused = (reason: string, grant?: UpdateGrantMessage): FollowedMove => ({
      kind: 'refused',
      reason,
      movedTo,
      ...(grant ? { grant } : {}),
    })
    if (passed.has(target))
      return refused('the statement leads back to an address that already said the server left it')
    passed.add(target)
    // The config may name the new server already (the machine's other link followed first). Any
    // third address was set since, by hand or through Podium Connect, and is never written over.
    const elsewhere = (): boolean => {
      forgetConfig()
      const { serverUrl } = loadConfig()
      return serverUrl !== deps.from && serverUrl !== target
    }
    const setElsewhere =
      'this machine has been pointed at another server since; restart Podium to use it'
    if (elsewhere()) return refused(setElsewhere)
    const workspaceId = statement.kind === 'hosted' ? statement.workspaceId : undefined
    try {
      await deps.probe(movedTo, workspaceId)
    } catch (error) {
      if (error instanceof LiveDirectoryRefusal) {
        if (saysMoved(error.answer)) {
          at = error.answer
          continue
        }
        if (error.answer.refusal === 'update-required') {
          const grant = liveUpdateGrant(error.answer)
          return grant
            ? refused(
                "this machine's Podium is too old for the new server; it takes the update that server sent and follows after it",
                grant,
              )
            : refused(
                "the new server does not take this machine's Podium version and sent no update; update Podium on this machine by hand",
              )
        }
      }
      const why = error instanceof Error ? error.message : String(error)
      return refused(`the new server did not accept this machine: ${why}`)
    }
    if (!deps.wanted()) return { kind: 'unwanted' }
    if (elsewhere()) return refused(setElsewhere)
    const { serverUrl } =
      workspaceId === undefined
        ? applyServerUrl(movedTo)
        : applyServerMoveToWorkspace(movedTo, workspaceId)
    return { kind: 'followed', serverUrl, ...(workspaceId ? { workspaceId } : {}) }
  }
}
