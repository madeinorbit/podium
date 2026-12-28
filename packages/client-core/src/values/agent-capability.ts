import type { AgentCapabilityRejection, AgentLoginCondition, HandoffMachine } from '@podium/model'
import {
  agentCapabilityRejection,
  agentLoginCondition,
  agentProbeTimeoutDescription,
  harnessRejection,
  machinePresence,
} from '@podium/model'
import type { MachineAvailability } from './compose/machines/authority'

export const SIGNED_OUT_HINT = 'signed out'

/** Shared reading for one harness option. A reason means the row is disabled. */
export interface AgentRowStatus {
  reason?: string
  hint?: string
  /** Detail that stays visible on touch screens, including how Cloud signs in. */
  description?: string
  warning?: string
  /** Missing harnesses belong in Set up agents, rather than in launch menus. */
  hidden?: boolean
}

export function spawnAgentLabel(menuLabel: string): string {
  return menuLabel
    .replace(/^New /, '')
    .replace(/^Add /, '')
    .replace(/ \(default\)$/, '')
}

export function agentCapabilityReason(
  machineName: string,
  label: string,
  rejection: AgentCapabilityRejection | undefined,
  probeDescription?: string,
): string | undefined {
  switch (rejection) {
    case undefined:
      return undefined
    case 'unauthorized':
      return `You don’t have access to run agents on ${machineName}. Ask its owner.`
    case 'no-daemon':
      // POD-2700. NOT "offline": this machine runs no Podium daemon, so it can
      // never run an agent and there is nothing for the user to wait for. The
      // two used to read the same, which is how a server-only coordinator sat in
      // a menu looking like a laptop with its lid closed.
      return `${machineName} runs no Podium daemon, so it can’t run agents.`
    case 'offline':
      return `${machineName} is offline.`
    case 'reconnecting':
      return `Reconnecting to ${machineName}. Wait for its current status.`
    case 'inventory-unavailable':
      return `${machineName} hasn’t reported its agent inventory yet; retry shortly.`
    case 'harness-probe-timed-out':
      return `Couldn’t determine whether ${spawnAgentLabel(label)} is installed on ${machineName}; probe ${probeDescription ?? 'timed out'}. Retry.`
    case 'agents-disabled':
      return `Agent hosting is disabled on ${machineName}.`
    case 'agents-unavailable':
      return `Agent hosting is degraded on ${machineName}.`
    case 'harness-missing':
      return `${spawnAgentLabel(label)} is not installed on ${machineName}.`
    default: {
      const exhaustive: never = rejection
      return exhaustive
    }
  }
}

export function agentCapabilityHint(
  rejection: AgentCapabilityRejection | undefined,
): string | undefined {
  switch (rejection) {
    case 'unauthorized':
      return 'no access'
    case 'no-daemon':
      return 'no daemon'
    case 'offline':
      return 'offline'
    case 'reconnecting':
      return 'reconnecting'
    case 'inventory-unavailable':
      return 'inventory pending'
    case 'harness-probe-timed-out':
      return 'probe timed out'
    case 'agents-disabled':
      return 'agents off'
    case 'agents-unavailable':
      return 'agents degraded'
    case 'harness-missing':
      return 'not installed'
    default:
      return undefined
  }
}

export function agentLoginWarning(
  machineName: string,
  label: string,
  condition: AgentLoginCondition | undefined,
): string | undefined {
  return condition === 'logged-out'
    ? `${spawnAgentLabel(label)} isn’t logged in on ${machineName}; the session will open so you can log in.`
    : undefined
}

export interface AgentCandidate {
  machineName: string
  rejection?: AgentCapabilityRejection
  probeDescription?: string
  loggedOut?: boolean
}

/** Summarize whether a fleet can run one harness without picking an arbitrary host. */
export function agentFleetStatus(
  candidates: readonly AgentCandidate[],
  label: string,
): AgentRowStatus {
  const agent = spawnAgentLabel(label)
  if (candidates.length === 0) {
    return { reason: `No machine here can run ${agent}.`, hint: 'no host' }
  }
  const usable = candidates.filter((candidate) => candidate.rejection === undefined)
  if (usable.length === 0) {
    if (candidates.every((candidate) => candidate.rejection === 'harness-missing')) {
      const only = candidates.length === 1 ? candidates[0] : undefined
      return {
        hidden: true,
        reason: only
          ? agentCapabilityReason(only.machineName, label, 'harness-missing')
          : `${agent} is not installed on any available machine.`,
        hint: 'not installed',
      }
    }
    const only = candidates.length === 1 ? candidates[0] : undefined
    if (only) {
      const reason = agentCapabilityReason(
        only.machineName,
        label,
        only.rejection,
        only.probeDescription,
      )
      const hint = agentCapabilityHint(only.rejection)
      return { ...(reason ? { reason } : {}), ...(hint ? { hint } : {}) }
    }
    return { reason: `No available machine can run ${agent}.`, hint: 'no host' }
  }
  if (usable.every((candidate) => candidate.loggedOut)) {
    const first = usable[0]
    const warning = first
      ? agentLoginWarning(
          usable.length === 1 ? first.machineName : 'any available machine',
          label,
          'logged-out',
        )
      : undefined
    return warning ? { warning, hint: SIGNED_OUT_HINT } : {}
  }
  return {}
}

/** The same menu reading for a concrete target, including offline/probing refusals. */
export function agentMachineStatus<M extends HandoffMachine & { name: string }>(
  machine: M,
  agentKind: string,
  label: string,
): AgentRowStatus {
  const rejection = agentCapabilityRejection(machine, agentKind)
  return agentFleetStatus(
    [
      {
        machineName: machine.name,
        rejection,
        probeDescription: agentProbeTimeoutDescription(machine, agentKind),
        loggedOut: agentLoginCondition(machine, agentKind) === 'logged-out',
      },
    ],
    label,
  )
}

/** Build the harness reading after the shared machine-authority slice has
 * already resolved use permission and reachability. */
export function candidateFromAvailability<M extends HandoffMachine & { name: string }>(
  machine: M,
  availability: MachineAvailability,
  agentKind: string,
): AgentCandidate {
  // The canonical ordering of POD-2700 §3.2, translated from the availability
  // vocabulary: unauthorized, then structural, then live, then harness detail.
  // `incapable` maps to `no-daemon` rather than to `offline`, which is the whole
  // point of adding the member — a machine that runs no daemon must not be
  // described to a user as one that is merely asleep.
  const rejection: AgentCapabilityRejection | undefined =
    availability === 'unauthorized'
      ? 'unauthorized'
      : availability === 'incapable'
        ? 'no-daemon'
        : machinePresence(machine) === 'Reconnecting'
          ? 'reconnecting'
          : availability === 'disabled'
            ? 'agents-disabled'
            : availability === 'degraded'
              ? 'agents-unavailable'
              : availability === 'unreachable'
                ? 'offline'
                : machine.inventory === undefined
                  ? undefined
                  : harnessRejection(machine, agentKind)
  return {
    machineName: machine.name,
    ...(rejection ? { rejection } : {}),
    ...(rejection === 'harness-probe-timed-out'
      ? { probeDescription: agentProbeTimeoutDescription(machine, agentKind) }
      : {}),
    ...(rejection === undefined && agentLoginCondition(machine, agentKind) === 'logged-out'
      ? { loggedOut: true }
      : {}),
  }
}
