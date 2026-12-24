import type { MachineId } from '@podium/model'
import { NewServerView, type Operation } from '@podium/protocol'
import { isMissingProcedure } from '@/features/updates/operations-client'

export const SERVER_MOVE_CONFIRMATION = 'TRANSFER SERVER'
/** The phrase that confirms a move to Podium Cloud, after which there is no way back. */
export const HOSTED_MOVE_CONFIRMATION = 'MOVE TO PODIUM CLOUD'

export const SERVER_MOVE_ERROR_COPY: Readonly<Record<string, string>> = {
  'active-transfer': 'Another server move is already active.',
  'invalid-confirmation': 'Type the confirmation phrase exactly to move the server.',
  'invalid-url': 'Enter a valid public URL for the new server.',
  'target-not-found': 'The selected machine is no longer available.',
  'target-is-source': 'Choose a machine other than the current server.',
  'target-offline': 'Bring the selected machine online, then try again.',
  'target-unsupported': 'Update this machine to the same Podium version as the server first.',
  'source-unhealthy': 'The current server is not healthy enough to move.',
  'disk-full': 'Free space on the selected machine, then try again.',
  'snapshot-failed': 'Podium could not copy the server state.',
  'source-changed': 'Server state changed while it was being copied; try again.',
  'reauthorization-denied': 'Your permission to move the server was revoked.',
  'target-rejected': 'The selected machine rejected the server state.',
  'target-proof-missing': 'The selected machine could not prove the copied state.',
  'target-unreachable': 'The proposed target address is not reachable from every required machine.',
  'fleet-handoff-failed': 'At least one connected machine could not switch to the new server.',
  'source-config-failed': 'Podium could not safely retire the old server.',
  'commit-uncertain': 'The switch may have completed; check the new server.',
  'handoff-orphaned': 'The new server proof does not match this move.',
  'handoff-unsealed': 'The move stopped before its handoff was safely recorded.',
  'boot-recovery': 'Podium recovered an interrupted move during startup.',
  'recovery-refused': 'The move cannot be recovered from its current facts.',
  'grant-refused':
    'Podium Cloud did not take the import grant. Copy a new one from your account page and try again.',
  'schema-level':
    'Podium Cloud runs another version of Podium. Update this server, then move it again.',
  'target-too-small': 'The workspace is larger than Podium Cloud takes for your plan.',
  'vault-check-failed':
    'Podium Cloud could not open the workspace’s stored secrets, so it stayed here.',
  'legacy-transfer-in-progress':
    'Finish or clear the previous server transfer, then update this machine.',
  internal: 'The server move stopped because of an internal error.',
}

export function serverMoveErrorCopy(
  code: string | undefined,
  fallback?: string,
): string | undefined {
  if (!code) return fallback
  return SERVER_MOVE_ERROR_COPY[code] ?? fallback
}

/** A start that reported nothing for this long may hang; before that it is only slow. */
const QUIET_START_MS = 5 * 60_000

const span = (ms: number): string => {
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return 'less than a minute'
  if (minutes < 60) return minutes === 1 ? '1 minute' : `${minutes} minutes`
  const hours = Math.floor(minutes / 60)
  return hours === 1 ? '1 hour' : `${hours} hours`
}

export interface SwitchCopy {
  /** What is known of the new server. */
  known: string
  /** What the person can do, or that they need do nothing. */
  next: string
  /** What the new server's computer said, word for word. */
  reason?: string
  problem: boolean
}

/**
 * THE OPEN SWITCH IN PLAIN WORDS (POD-9224): this server is paused and the new one does not serve
 * yet. Undefined while the move is before its switch, or over.
 */
export function serverSwitchCopy(
  operation: Pick<Operation, 'steps' | 'details' | 'awaiting'>,
  target: string,
): SwitchCopy | undefined {
  const cutover = operation.steps?.find((step) => step.id === 'cutover')
  if (cutover?.state !== 'running' && cutover?.state !== 'stalled') return undefined
  const stopped = operation.awaiting?.some((ask) => ask.id === 'server-move-recovery') === true
  const fact = NewServerView.safeParse(operation.details?.newServer).data
  const paused = 'This server stays paused, so that two servers never run at once.'
  if (!fact) {
    if (!stopped) return undefined
    return {
      problem: true,
      known: `This server does not know whether ${target} has taken over.`,
      next: `${paused} Press “Check the new server” to ask it.`,
    }
  }
  const reason = fact.error ? { reason: fact.error } : {}
  if (fact.state === 'starting' && stopped) {
    return {
      problem: true,
      known: `The new server on ${target} was still starting when this server last asked, ${span(fact.ageMs)} ago.`,
      next: `${paused} Press “Check the new server” to ask again.`,
    }
  }
  if (fact.state === 'starting') {
    const running =
      (fact.runningMs ?? 0) < 60_000 ? '' : ` That has taken ${span(fact.runningMs ?? 0)} so far.`
    if (fact.failedStarts)
      return {
        problem: true,
        known: `The new server on ${target} stopped while it was starting. Podium is starting it again.`,
        next: `${paused} You don’t need to do anything yet.`,
        ...reason,
      }
    if ((fact.quietMs ?? 0) >= QUIET_START_MS)
      return {
        problem: true,
        known: `The new server on ${target} is still starting, but has reported no progress for ${span(fact.quietMs ?? 0)}.`,
        next: `${paused} You can keep waiting. If nothing changes, restart Podium on ${target}; the move then goes on by itself.`,
      }
    return {
      problem: false,
      known: `The new server on ${target} is starting.${running} A large workspace can take several minutes.`,
      next: 'This server is paused until then. You don’t need to do anything: the move finishes by itself.',
    }
  }
  if (fact.state === 'unreachable')
    return {
      problem: true,
      known: `${target} cannot be reached${stopped ? '' : `. It last answered ${span(fact.ageMs)} ago`}. The new server may be running there or not.`,
      next: stopped
        ? `${paused} Make sure ${target} is on, connected and running Podium, then press “Check the new server”.`
        : `${paused} Make sure ${target} is on, connected and running Podium. The move goes on by itself once it answers.`,
    }
  if (fact.state === 'failed')
    return {
      problem: true,
      known: `The new server on ${target} did not start.`,
      next: `${paused} Its log on ${target} says more: run “podium logs server” there. Once the cause is fixed, press “Check the new server” to start it again.`,
      ...reason,
    }
  return {
    problem: true,
    known: `The switch to ${target} is not finished.`,
    next: `${paused} Press “Check the new server” to try again.`,
    ...reason,
  }
}

/** What pressing “Check the new server” did, in one sentence. */
export function serverMoveCheckCopy(outcome: string | undefined, target: string): string {
  if (outcome === 'resolved-committed') return `Checked: ${target} is the server now.`
  if (outcome === 'resolved-aborted') return 'Checked: the move was undone. This server serves again.'
  if (outcome === 'checking')
    return `Checked: ${target} has not taken over yet. This server keeps asking and finishes the move once it has.`
  return 'Checked: the move could not be finished yet.'
}

export async function startServerMove(
  trpc: import('@/app/trpc').Trpc,
  input:
    | {
        targetMachineId: MachineId
        publicUrl: string
        bindHost: '127.0.0.1' | '0.0.0.0'
        port?: number
        confirmation: typeof SERVER_MOVE_CONFIRMATION
      }
    | {
        /** The import grant is a secret: it goes to this server once and is kept sealed. */
        hosted: { origin: string; grant: string }
        confirmation: typeof HOSTED_MOVE_CONFIRMATION
      },
): Promise<{ supported: boolean }> {
  try {
    await trpc.machines.moveServer.mutate(input)
    return { supported: true }
  } catch (cause) {
    if (isMissingProcedure(cause)) return { supported: false }
    throw cause
  }
}

export async function settleServerMoveRecovery(
  trpc: import('@/app/trpc').Trpc,
  operationId: string,
): Promise<string | undefined> {
  const answer = await trpc.operations.settleAsk.mutate({
    id: operationId,
    actionId: 'server-move-recovery',
  })
  const { outcome } = (answer.handled ? answer.result : {}) as { outcome?: unknown }
  return typeof outcome === 'string' ? outcome : undefined
}
