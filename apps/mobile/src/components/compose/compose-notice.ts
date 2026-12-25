import { type ActivationAgentReadiness, signInInTerminalCopy } from '@podium/client-core/values'

/** What the notice's button does; the screen owns how. */
export type ComposeWayForward = 'add-project' | 'open-settings' | 'set-up-agents'

export interface ComposeNotice {
  text: string
  action?: ComposeWayForward
}

export const WAY_FORWARD_LABEL: Readonly<Record<ComposeWayForward, string>> = {
  'add-project': 'Add a project',
  'open-settings': 'Open settings',
  'set-up-agents': 'Set up agents',
}

/**
 * Why New Task cannot start yet, on the phone web: the first thing that is
 * missing, in the order a person has to fix it (a machine, a project, a copy of
 * it there, the agent), and the way forward when this phone has one.
 */
export function composeNotice(args: {
  loading: boolean
  connected: boolean
  hasMachines: boolean
  /** A machine that can be searched for a repository right now. */
  canAddProject: boolean
  hasProject: boolean
  hasCheckout: boolean
  machineDenied: boolean
  shell: boolean
  machineOnline: boolean
  ready: boolean
  signInFirst: boolean
  readiness: ActivationAgentReadiness
  agentLabel: string
  projectLabel: string
  machineLabel: string
  hasPrompt: boolean
  attachmentCount: number
}): ComposeNotice | undefined {
  const { agentLabel: agent, machineLabel: machine, projectLabel: project } = args
  if (args.loading)
    return args.connected
      ? undefined
      : { text: 'Projects and machines load once the connection is back. What you write is kept.' }
  if (!args.hasMachines)
    return {
      text: 'No machine is connected yet. Agents run on a machine, so connect one first.',
      action: 'open-settings',
    }
  if (!args.hasProject)
    return args.canAddProject
      ? {
          text: 'There is no project yet. A project is a Git repository that agents work in.',
          action: 'add-project',
        }
      : { text: 'There is no project yet, and no machine is online to add one from.' }
  if (args.machineDenied)
    return {
      text: `You do not have access to run work on ${machine}. Ask its owner, or pick another machine.`,
    }
  if (!args.hasCheckout)
    return {
      text: `${project} is not checked out on ${machine}. Pick another machine, or clone it there first.`,
    }
  if (args.shell) {
    if (!args.machineOnline) return { text: `${machine} is offline. Pick another machine.` }
    if (args.attachmentCount)
      return { text: 'A shell cannot take files. Remove them, or pick an agent.' }
    return undefined
  }
  if (args.signInFirst) return { text: signInInTerminalCopy(args.readiness, agent) }
  if (!args.ready)
    switch (args.readiness.state) {
      case 'offline':
        return {
          text: `${machine} is offline. Pick another machine, or save the task to the backlog.`,
        }
      case 'reconnecting':
        return { text: `Reconnecting to ${machine}…` }
      case 'checking':
        return { text: `Checking which agents ${machine} has…` }
      case 'missing':
        return { text: `${agent} is not installed on ${machine}.`, action: 'set-up-agents' }
      default:
        return { text: `${agent} is not ready on ${machine}.`, action: 'set-up-agents' }
    }
  if (args.attachmentCount && !args.hasPrompt)
    return { text: 'Write a prompt to go with the files.' }
  return undefined
}
