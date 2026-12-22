/**
 * A MACHINE THAT WAS OFFLINE FOLLOWS ITS SERVER TO PODIUM CLOUD (POD-9199).
 *
 * A machine that was online during the move was told on its live link, tried the new server with
 * its own credential and wrote the new address (the endpoint commit, POD-9041). One that was
 * offline asks the old address where the workspace is live, as before every dial, and gets
 * `410 workspace-moved` with the statement the old server signed. This is the same switch from
 * there, for both links a machine holds (the daemon's and its supervisor's):
 *
 *   1. the statement is signed by the update key this machine pinned when it paired;
 *   2. the statement and the answer name the same place, and it is an address a move may go to;
 *   3. the new server takes this machine's own credential (the caller's probe);
 *   4. only then `applyServerMoveToWorkspace` writes the config, as the online path does.
 *
 * Anything else changes nothing: the machine keeps the old address, says why once, and asks again.
 * `podium set-server` stays the way out by hand.
 */
import type { UpdateGrantMessage } from '@podium/protocol'
import { z } from 'zod'
import { forgetConfig, loadConfig } from './config'
import { MoveStatement, movesTo, verifyMoveStatement } from './move-statement'
import { applyServerMoveToWorkspace, wssFrom } from './setup'
import { type LiveResolution, liveUpdateGrant } from './workspace-target'

type Refusal = Extract<LiveResolution, { ok: false }>

const MovedAnswer = z.object({
  error: z.literal('workspace-moved'),
  movedTo: z.string(),
  workspaceId: z.string(),
  statement: z.unknown(),
})

/** Is this the old address of a workspace that moved? It proves nothing yet. */
export function saysMoved(answer: Refusal): boolean {
  return answer.status === 410 && answer.error === 'workspace-moved'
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
  | { readonly kind: 'followed'; readonly serverUrl: string; readonly workspaceId: string }
  /** The caller no longer waits for the outcome. */
  | { readonly kind: 'unwanted' }
  /** Nothing was changed. `grant`: the update the new server wants on this machine first. */
  | {
      readonly kind: 'refused'
      readonly reason: string
      readonly movedTo?: string
      readonly grant?: UpdateGrantMessage
    }

export async function followMove(
  answer: Refusal,
  deps: {
    /** The address that gave the answer, as the config names it. */
    readonly from: string
    /** The update key this machine pinned at pairing. */
    readonly pinnedKey: string | undefined
    /** Prove this machine's own credential at the new server; throws when it is not taken. */
    readonly probe: (publicUrl: string, workspaceId: string) => Promise<void>
    /** False once this link no longer waits for the outcome: then nothing is written. */
    readonly wanted: () => boolean
  },
): Promise<FollowedMove> {
  const answered = MovedAnswer.safeParse(answer.body)
  const movedTo = answered.success ? answered.data.movedTo : undefined
  const refused = (reason: string, grant?: UpdateGrantMessage): FollowedMove => ({
    kind: 'refused',
    reason,
    ...(movedTo === undefined ? {} : { movedTo }),
    ...(grant ? { grant } : {}),
  })
  const parsed = MoveStatement.safeParse(answered.data?.statement)
  if (!answered.success || !parsed.success)
    return refused('the old address gave no signed statement of a move this version can follow')
  const statement = parsed.data
  if (deps.pinnedKey === undefined)
    return refused('this machine has no update key of its server to check the statement with')
  if (!verifyMoveStatement(deps.pinnedKey, statement))
    return refused('the statement is not signed by the update key this machine trusts')
  if (
    statement.movedTo !== answered.data.movedTo ||
    statement.workspaceId !== answered.data.workspaceId
  )
    return refused('the statement and the answer differ on where the workspace went')
  if (!URL.canParse(statement.movedTo) || !movesTo(new URL(statement.movedTo)))
    return refused('the new address does not use https')

  // The config may name the new server already (the machine's other link followed first). Any third
  // address was set by hand and is never written over.
  const elsewhere = (): boolean => {
    forgetConfig()
    const { serverUrl } = loadConfig()
    return serverUrl !== deps.from && serverUrl !== wssFrom(statement.movedTo)
  }
  const setByHand = 'this machine was pointed at another server; restart Podium to use it'
  if (elsewhere()) return refused(setByHand)
  try {
    await deps.probe(statement.movedTo, statement.workspaceId)
  } catch (error) {
    if (error instanceof LiveDirectoryRefusal && error.answer.refusal === 'update-required') {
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
    const why = error instanceof Error ? error.message : String(error)
    return refused(`the new server did not accept this machine: ${why}`)
  }
  if (!deps.wanted()) return { kind: 'unwanted' }
  if (elsewhere()) return refused(setByHand)
  return {
    kind: 'followed',
    ...applyServerMoveToWorkspace(statement.movedTo, statement.workspaceId),
  }
}
