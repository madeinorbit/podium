/**
 * WHAT A SESSION IS ON ITS WAY TO, AND WHETHER THE SERVER REFUSED IT
 * (ADR 12 D5 E1, POD-6399).
 *
 * A session's record carries what it should be (`desired`) beside what the
 * daemon observes (`status`). `revision` is its spec revision: every edit moves
 * it by one, and the device paints an edit it has not had confirmed as the
 * revision that edit will make. `observedRevision` is the server controller's
 * acknowledgement. So the session is still on its way while `revision` is ahead
 * of `observedRevision`, on this device before the receipt and on every device
 * after it, with no per-command display code.
 *
 * A refusal (`lifecycleFailure`) belongs to one revision: it shows while that
 * is still the current one, and the next edit clears it.
 *
 * A STOP OR HIBERNATE THAT NOTHING CAN ACT ON YET (POD-8158): the wish is saved, and the process
 * that holds the machine's link acts on it. When the machine is not reachable (its daemon is
 * offline, or this app's live connection to that process is down or not known yet) it says so
 * instead of "Stopping…": the wish is done when the machine reconnects.
 */

import { machinePresence, type SelectableMachine, type SessionMeta } from '@podium/model'
import { commandStatusText, sessionRunStatus } from '@podium/protocol/command-status'
import { agentLabel } from './quota'

export type SessionTransition =
  | { readonly kind: 'starting' | 'stopping' | 'hibernating' }
  /** A start or a resume is saved and waits for its machine to connect (POD-7680, POD-7758):
   *  no time limit. */
  | { readonly kind: 'waiting-for-machine'; readonly machine?: string }
  /** A new session's repository is being cloned onto its machine (POD-8115): its start waits
   *  for the clone, however long; stopping or deleting the session ends the wait. */
  | { readonly kind: 'cloning'; readonly machine?: string }
  /** The issue's branch is being brought to the session's machine (POD-8071): the step, and
   *  whether that machine is connected (a leg it has not taken waits for it). */
  | {
      readonly kind: 'branch-transfer'
      readonly step: 'tips' | 'export' | 'import'
      readonly machine?: string
      readonly waiting?: true
    }
  /** Its sandbox was deleted: a new one is made with the saved work (POD-9333). */
  | { readonly kind: 'restoring-sandbox' }
  /** A cloud sandbox gets the owner's login before the agent starts (POD-9336). */
  | { readonly kind: 'signing-in' }
  /** Nobody is signed in to the agent in its sandbox (POD-9336): the owner's sign-in on the
   *  session's machine starts it. */
  | { readonly kind: 'needs-sign-in'; readonly harness?: string }
  /** A stop or hibernate is saved, and its machine is not reachable now (POD-8158). */
  | { readonly kind: 'machine-unreachable'; readonly desired: 'stopped' | 'hibernated' }
  | { readonly kind: 'resume-timeout'; readonly retryable: boolean }
  | {
      readonly kind: 'refused'
      readonly desired: NonNullable<SessionMeta['desired']>
      readonly reason: string
    }

type TransitionFields = Pick<
  SessionMeta,
  'desired' | 'revision' | 'observedRevision' | 'lifecycleFailure'
> &
  Partial<Pick<SessionMeta, 'status' | 'startWait' | 'agentKind'>> & {
    /** The machine the session waits for, by name, when the caller knows it. */
    readonly machineName?: string
  }

const ON_ITS_WAY = {
  running: 'starting',
  stopped: 'stopping',
  hibernated: 'hibernating',
} as const

/**
 * Undefined when nothing is in flight and nothing was refused. `machineOnline` is whether the
 * session's machine is connected; unknown (undefined) reads as connected. A resume for a machine
 * that is not is saved and waits for it (POD-7680), so it says so instead of "Starting…". So
 * does a new session's first start (POD-7758): its row is `starting` from its creation, with no
 * wish of its own, and a start not yet placed is painted as such a row. `machineReachable` is
 * whether the machine is KNOWN connected now ({@link machineReachable}); `false` turns a pending
 * stop or hibernate into "not reachable" (POD-8158), and undefined reads as reachable.
 */
export function sessionTransition(
  session: TransitionFields | undefined,
  machineOnline?: boolean,
  machineReachable?: boolean,
): SessionTransition | undefined {
  // `worktree`: it joined a task whose first start still waits for the code (POD-9344).
  if (
    session?.status === 'starting' &&
    (session.startWait === 'cloning' || session.startWait === 'worktree')
  ) {
    return session.machineName
      ? { kind: 'cloning', machine: session.machineName }
      : { kind: 'cloning' }
  }
  if (session?.status === 'starting' && session.startWait?.startsWith('branch-')) {
    const step = session.startWait.slice('branch-'.length) as 'tips' | 'export' | 'import'
    return {
      kind: 'branch-transfer',
      step,
      ...(session.machineName ? { machine: session.machineName } : {}),
      ...(machineOnline === false && step !== 'export' ? { waiting: true as const } : {}),
    }
  }
  // A wake waits like a first start does, so the row's status does not matter here.
  if (session?.startWait === 'sign-in') {
    return session.agentKind
      ? { kind: 'needs-sign-in', harness: agentLabel(session.agentKind) }
      : { kind: 'needs-sign-in' }
  }
  if (session?.startWait === 'sandbox') return { kind: 'restoring-sandbox' }
  if (session?.startWait === 'signing-in' && machineOnline !== false) return { kind: 'signing-in' }
  if (
    session?.status === 'starting' &&
    machineOnline === false &&
    (session.desired === undefined || session.desired === 'running')
  ) {
    return waitingFor(session)
  }
  if (session?.desired === undefined) return undefined
  if (session.desired === 'running' && session.status === 'live') return undefined
  const revision = session.revision ?? 1
  const observed = session.observedRevision ?? 1
  if (revision > observed) {
    if (session.desired === 'running' && machineOnline === false) {
      return waitingFor(session)
    }
    if (session.desired !== 'running' && machineReachable === false) {
      return { kind: 'machine-unreachable', desired: session.desired }
    }
    return { kind: ON_ITS_WAY[session.desired] }
  }
  const failure = session.lifecycleFailure
  if (failure !== undefined && failure.revision === revision) {
    return { kind: 'refused', desired: session.desired, reason: failure.reason }
  }
  return undefined
}

/** The wait for a machine, named when the row names it (POD-8068: "Waiting for <machine>"). */
const waitingFor = (session: TransitionFields): SessionTransition =>
  session.machineName
    ? { kind: 'waiting-for-machine', machine: session.machineName }
    : { kind: 'waiting-for-machine' }

/** The words for a transition, the same on every surface. */
export function sessionTransitionLabel(t: SessionTransition): string {
  switch (t.kind) {
    case 'starting':
      return 'Starting…'
    case 'stopping':
      return 'Stopping…'
    case 'hibernating':
      return 'Hibernating…'
    case 'waiting-for-machine':
      return commandStatusText(sessionRunStatus, {
        kind: sessionRunStatus.kind,
        status: 'pending',
        cancelRequested: false,
        machineOnline: false,
        machineName: t.machine,
      }).line
    case 'cloning':
      return `Cloning onto ${t.machine ?? 'the machine'}… Stop or delete the session to cancel.`
    case 'branch-transfer': {
      const target = t.machine ?? 'the machine'
      const text =
        t.step === 'tips'
          ? `Asking ${target} what it has`
          : t.step === 'export'
            ? 'Packing the branch on its machine'
            : `Sending the branch to ${target}`
      return `${text}…${t.waiting ? ` waiting for ${target}.` : ''} Stop or delete the session to cancel.`
    }
    case 'restoring-sandbox':
      return 'Bringing back its sandbox and the saved work…'
    case 'signing-in':
      return 'Signing in…'
    case 'needs-sign-in':
      return `Not signed in to ${t.harness ?? 'this agent'} in the sandbox. Sign in to start.`
    case 'machine-unreachable':
      return t.desired === 'stopped'
        ? 'Machine not reachable. The session stops when it reconnects.'
        : 'Machine not reachable. The session hibernates when it reconnects.'
    case 'resume-timeout':
      return 'Resume timed out waiting for the agent. The request may still complete.'
    case 'refused':
      return t.desired === 'running'
        ? `Couldn't resume — ${t.reason}`
        : t.desired === 'stopped'
          ? `Couldn't end — ${t.reason}`
          : `Couldn't hibernate — ${t.reason}`
  }
}

/**
 * Whether a session's machine is KNOWN connected now (POD-8158): its daemon online, as this app's
 * live connection reads it. Not when that reading is offline, not known yet, or lost with the
 * connection (the process holding the machine's link is then out of reach). For
 * {@link sessionTransition}'s `machineReachable`.
 */
export function machineReachable(
  machine: Pick<SelectableMachine, 'online' | 'onlineKnown' | 'availability'>,
): boolean {
  return machinePresence(machine) === 'Online' && machine.availability?.daemon !== false
}
