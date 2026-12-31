import type { GitRepositoryWire, HarnessAgent, MachineFacts } from '@podium/model'
import {
  agentCapabilityRejectionForSelection,
  agentExecutionRejection,
  machinePresence,
} from '@podium/model'

export type ActivationAgentReadiness = {
  state:
    | 'ready'
    | 'login-unknown'
    | 'logged-out'
    | 'missing'
    | 'offline'
    | 'reconnecting'
    | 'unauthorized'
    | 'checking'
    | 'unavailable'
  machine?: MachineFacts
  account?: string
}

function repoMachines(repo: GitRepositoryWire, machines: readonly MachineFacts[]): MachineFacts[] {
  if (!repo.machineId) return [...machines]
  const exact = machines.find((machine) => machine.id === repo.machineId)
  return exact ? [exact] : []
}

/**
 * Truthful readiness for the exact checkout selected during activation. This is
 * deliberately stricter than a general spawn menu: onboarding advances only
 * with an installed, reachable harness whose known login is usable.
 */
export function activationAgentReadiness(
  repo: GitRepositoryWire | undefined,
  machines: readonly MachineFacts[],
  agent: HarnessAgent,
): ActivationAgentReadiness {
  if (!repo) return { state: 'unavailable' }
  return agentReadinessOnMachines(repoMachines(repo, machines), agent)
}

/**
 * The same reading for a caller that already knows which machine(s) the launch
 * lands on — the phone's New work sheet resolves its target from the repo view,
 * not from a registry checkout, and must not grow a second spelling of "is this
 * harness usable there" (POD-4639: it had none, and started signed-out Claude).
 */
export function agentReadinessOnMachines(
  candidates: readonly MachineFacts[],
  agent: HarnessAgent,
): ActivationAgentReadiness {
  if (candidates.length === 0) return { state: 'unavailable' }

  for (const machine of candidates) {
    if (machinePresence(machine) !== 'Online' || machine.use === 'denied' || machine.inventory)
      continue
    return { state: 'checking', machine }
  }

  for (const machine of candidates) {
    if (agentCapabilityRejectionForSelection(machine, agent) !== undefined) continue
    const login = machine.inventory?.agents.find((entry) => entry.kind === agent)?.login
    return login?.state === 'unknown'
      ? { state: 'login-unknown', machine }
      : { state: 'ready', machine, ...(login?.account ? { account: login.account } : {}) }
  }

  const priority = [
    'logged-out',
    'harness-missing',
    'reconnecting',
    'offline',
    'unauthorized',
  ] as const
  for (const rejection of priority) {
    const machine = candidates.find(
      (candidate) => agentCapabilityRejectionForSelection(candidate, agent) === rejection,
    )
    if (!machine) continue
    return {
      state:
        rejection === 'harness-missing'
          ? 'missing'
          : rejection === 'logged-out'
            ? 'logged-out'
            : rejection,
      machine,
    }
  }
  return { state: 'unavailable' }
}

export function activationAgentIsReady(readiness: ActivationAgentReadiness): boolean {
  return readiness.state === 'ready' || readiness.state === 'login-unknown'
}

/**
 * WHETHER A LAUNCH MAY GO AHEAD (POD-3911).
 *
 * Ready is always enough. A harness the machine reports as signed out may still
 * start HEADED: its own terminal is where the operator signs in, and until Podium
 * manages logins that terminal is the only place they can, so refusing the
 * launch leaves them no way forward. A headless launch has no screen to sign in
 * on and stays refused. Nothing else is loosened: missing, offline, unauthorized
 * and still-checking harnesses are refused exactly as before.
 */
export function agentCanLaunch(
  readiness: ActivationAgentReadiness,
  launch: { headed: boolean },
): boolean {
  return activationAgentIsReady(readiness) || (launch.headed && readiness.state === 'logged-out')
}

/**
 * Only a prompted task can wait for its machine. The offline verdict already
 * checked access and daemon assignment, but precedes the service and login checks.
 */
export function canQueueOfflineTask(
  readiness: ActivationAgentReadiness,
  agent: HarnessAgent,
): boolean {
  const { machine } = readiness
  if (readiness.state !== 'offline' || !machine || machinePresence(machine) !== 'Offline')
    return false
  if (agentExecutionRejection(machine) !== undefined) return false
  const report = machine.inventory?.agents.find((entry) => entry.kind === agent)
  return report?.installed === true && report.login.state === 'in'
}

export function offlineTaskNote(machine: string, canQueue: boolean): string {
  return canQueue
    ? `${machine} is offline. The agent starts when it is back.`
    : `${machine} is offline. Choose another machine.`
}

/** What a launch surface says when it lets a signed-out harness start headed. */
export function signInInTerminalCopy(
  readiness: ActivationAgentReadiness,
  agentLabel: string,
): string {
  const machine = readiness.machine?.name ?? 'this machine'
  return `${agentLabel} is not signed in on ${machine}. It opens in its terminal, where you can sign in.`
}

/** What a launch surface says when it refuses a harness that is not ready.
 *  One sentence, so the desktop composer and the phone sheet cannot drift. */
export const AGENT_NOT_READY_COPY =
  'The selected agent is not ready on this machine yet. Open Settings → Agents to finish setup.'

/**
 * Which harness a launch starts on (POD-1469, POD-4639).
 *
 * A pick the operator made for THIS launch wins as given — even when it is not
 * ready, because swapping it silently would start work on a harness nobody
 * chose; the caller refuses instead. Otherwise the default, but only while it
 * can start: a default that cannot run is not a default, so it steps aside for
 * the first candidate (registry order) that is ready. With nothing ready the
 * default stands, and the caller's readiness check refuses it.
 */
export function launchAgentKind<K extends HarnessAgent>(input: {
  /** Absent as `null` or `undefined` alike: the harness parsers answer an
   *  unrecognised draft value with `null`, and that is not a pick. */
  picked: K | null | undefined
  preferred: K
  candidates: readonly K[]
  readiness: (agent: K) => ActivationAgentReadiness
}): K {
  if (input.picked !== undefined && input.picked !== null) return input.picked
  if (activationAgentIsReady(input.readiness(input.preferred))) return input.preferred
  return (
    input.candidates.find((candidate) => activationAgentIsReady(input.readiness(candidate))) ??
    input.preferred
  )
}

/** Onboarding may finish with any installed harness. A native login is useful
 *  before the first task, but it is not a prerequisite for entering Podium. */
export function activationAgentIsInstalled(readiness: ActivationAgentReadiness): boolean {
  return activationAgentIsReady(readiness) || readiness.state === 'logged-out'
}

export function activationReadinessCopy(
  readiness: ActivationAgentReadiness,
  agentLabel: string,
): string {
  const machine = readiness.machine?.name ?? 'the selected project machine'
  switch (readiness.state) {
    case 'ready':
      return readiness.account
        ? `Ready on ${machine} as ${readiness.account}.`
        : `Ready on ${machine}.`
    case 'login-unknown':
      return `Installed on ${machine}. ${agentLabel} verifies its account when it starts.`
    case 'logged-out':
      return `${agentLabel} is installed on ${machine}, but it is not signed in. You can continue now and sign in before you run it.`
    case 'missing':
      return `${agentLabel} is not installed on ${machine}. Install it there, then return; Podium detects readiness automatically.`
    case 'offline':
      return `${machine} is offline. Bring its Podium daemon online, then return to this saved draft.`
    case 'reconnecting':
      return `Reconnecting to ${machine}. Your draft is saved while its current status is checked.`
    case 'unauthorized':
      return `You do not have access to run agents on ${machine}. Ask its owner for access or choose another project.`
    case 'checking':
      return `Checking which agents are installed on ${machine}.`
    case 'unavailable':
      return 'No machine currently hosts this project. Choose another project or add it again.'
  }
}
