export type LaunchWayForward = 'any-machine' | 'set-up-agents'

/** One machine that holds the project, as the Machine row judged it. */
export interface RefusedMachine {
  name: string
  online: boolean
  /** The link is down, so whether the machine is on is not known yet. */
  reconnecting: boolean
  denied: boolean
}

/**
 * Why Start Agent cannot start, on the phone web, and what would change that.
 * The plan's own refusal says only that no machine qualifies.
 */
export function launchRefusal(args: {
  /** The plan's sentence, used when nothing more exact is known. */
  refusal: string
  agentLabel: string
  /** A machine picked by name; absent when Podium chooses. */
  picked: boolean
  anyMachineWorks: boolean
  machines: readonly RefusedMachine[]
}): { text: string; action?: LaunchWayForward } {
  const { machines } = args
  if (args.picked)
    return {
      text: args.refusal,
      ...(args.anyMachineWorks ? { action: 'any-machine' as const } : {}),
    }
  if (machines.length === 0)
    return { text: 'No machine has this project. Clone it on a machine, then start an agent.' }
  const allowed = machines.filter((machine) => !machine.denied)
  if (allowed.length === 0)
    return {
      text: 'You do not have access to a machine with this project. Ask the owner of one for access.',
    }
  if (allowed.every((machine) => machine.reconnecting || !machine.online)) {
    const waiting = allowed.filter((machine) => machine.reconnecting)
    if (waiting.length)
      return {
        text:
          waiting.length === 1
            ? `Reconnecting to ${waiting[0]?.name}…`
            : 'Reconnecting to the machines that have this project…',
      }
    return {
      text:
        allowed.length === 1
          ? `${allowed[0]?.name} is offline, and no other machine has this project.`
          : 'Every machine with this project is offline.',
    }
  }
  return {
    text: `${args.agentLabel} is not ready on a machine that has this project. Set it up, or pick another agent.`,
    action: 'set-up-agents',
  }
}
