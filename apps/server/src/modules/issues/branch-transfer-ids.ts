/**
 * THE IDS OF A BRANCH TRANSFER'S LEGS (POD-8071), pure: the chain (`branch-transfer.ts`) creates
 * and reads them, and a session's projection names the step its start waits on from them.
 */
import type { SessionId } from '@podium/model'

export type BranchLeg = 'tips' | 'export' | 'import'

/** The transfer of an issue's start, numbered by the row's lifecycle revision. */
export const startTransferId = (sessionId: SessionId | string, revision: number): string =>
  `${sessionId}:s${revision}`

/** The transfer of a resume, numbered by the failed run's sequence number. */
export const resumeTransferId = (sessionId: SessionId | string, runSeq: number): string =>
  `${sessionId}:r${runSeq}`

/** The command of one leg. */
export const branchLegId = {
  tips: (transferId: string, round: 1 | 2): string => `branch:${transferId}:tips:${round}`,
  export: (transferId: string, round: 1 | 2): string => `branch:${transferId}:export:${round}`,
  import: (transferId: string): string => `branch:${transferId}:import`,
}

/** The leg a command id names, or `undefined` for another command. */
export function branchLegOf(
  commandId: string,
): { readonly transferId: string; readonly leg: BranchLeg; readonly round: 1 | 2 } | undefined {
  const match = /^branch:(.+):(tips|export|import)(?::([12]))?$/.exec(commandId)
  if (!match) return undefined
  const leg = match[2] as BranchLeg
  if ((leg === 'import') !== (match[3] === undefined)) return undefined
  return { transferId: match[1] as string, leg, round: match[3] === '2' ? 2 : 1 }
}

/** The step a person reads while the row waits on `commandId`, by the command's kind. */
export function branchStepOf(commandId: string): BranchLeg | undefined {
  return branchLegOf(commandId)?.leg
}
