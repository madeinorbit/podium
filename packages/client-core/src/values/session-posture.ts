/**
 * WHAT A SESSION SAYS ABOUT ITS LAUNCH TERMS (POD-6858 Task 11,
 * docs/design/harness-session-posture.md §4.9 and §5).
 *
 * The daemon reports, once per launch, the harness mode Podium asked for and
 * every requirement the launch could not meet (`SessionMeta.launchPosture`).
 * Web and phone draw the same words from it, so both live here.
 */
import {
  harnessAgentHelp,
  harnessAutonomyNotice,
  harnessModeAction,
  harnessModeMeaning,
} from '@podium/harness/browser'
import type { AgentKind, LaunchPostureReport, SessionMeta } from '@podium/model'
import type { HarnessDescriptorWire } from '@podium/protocol'
import { agentLabel } from './quota'

/** Explain the interruption and the next step, without exposing adapter diagnostics. */
export function postureNotices(
  session: {
    agentKind: AgentKind | (string & {})
    launchPosture?: LaunchPostureReport | undefined
  },
  served?: readonly HarnessDescriptorWire[],
): string[] {
  const unmet = session.launchPosture?.unmet ?? []
  if (unmet.length === 0) return []
  const label = agentLabel(session.agentKind, served)
  const notices: Record<LaunchPostureReport['unmet'][number]['requirement'], string> = {
    'workspace-trust': `${label} may wait for you to trust this folder. Open the terminal and answer its trust question.`,
    'podium-cli': `${label} may ask before updating tasks or messaging other agents. Approve Podium commands when prompted to let that work continue.`,
    autonomy: harnessAutonomyNotice(session.agentKind, label),
    'quiet-start': `${label} may pause at a setup or update screen. Open the terminal and finish that step to continue.`,
    'podium-material': `${label} may ask before opening chat attachments or using connected tools. Approve the request if you want it to use them.`,
  }
  return unmet.map((entry) => notices[entry.requirement])
}

/** The chip never offers a permission switch, and a request is not confirmation. */
export function sessionModeHelp(agentKind: string, readout: SessionModeReadout): string {
  const meaning = harnessModeMeaning(agentKind, readout.mode)
  if (!meaning) {
    return `Podium cannot explain the permissions for "${readout.mode}"${readout.source === 'requested' ? ' (requested, not yet confirmed)' : ''}. Check the agent's own permission controls before continuing.`
  }
  const current =
    readout.source === 'requested'
      ? `Requested, not yet confirmed: ${meaning.charAt(0).toLowerCase()}${meaning.slice(1)}`
      : meaning
  const action = harnessModeAction(agentKind)
  return action ? `${current} ${action}` : current
}

export function agentControlHelp(agentKind: string): string {
  const meaning =
    harnessAgentHelp(agentKind) ??
    'This agent will run the task with its own tools and permission rules.'
  return `${meaning} Choose an agent here before starting; that choice is fixed for the session.`
}

export function sessionInterfaceHelp(terminal: boolean): string {
  return `${terminal ? "You will work in the agent's own terminal interface" : "You will work in Podium's chat while the agent runs in the background"}. Choose an interface here before starting; it is fixed for that session.`
}

/** The mode a session shows, and where it came from. */
export interface SessionModeReadout {
  readonly mode: string
  /** `observed`: the harness reported it. `requested`: what Podium asked for. */
  readonly source: 'observed' | 'requested'
}

/**
 * THE MODE A SESSION SHOWS (§4.9): the one the harness itself reports when it
 * reports one, otherwise the one Podium asked for at launch. Undefined when
 * neither is known; a requested mode is never shown as if it were in force.
 */
export function sessionModeReadout(
  session: Partial<Pick<SessionMeta, 'observedMode' | 'launchPosture'>>,
): SessionModeReadout | undefined {
  const observed = session.observedMode?.trim()
  if (observed) return { mode: observed, source: 'observed' }
  const requested = session.launchPosture?.requestedMode?.trim()
  if (requested) return { mode: requested, source: 'requested' }
  return undefined
}
