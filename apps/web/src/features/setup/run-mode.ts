/**
 * CHAT OR CLI: HOW A NEW TASK'S AGENT RUNS.
 *
 * The task box offers one two-way choice per harness. Chat is a headless driver
 * that Podium talks to directly; CLI is the harness's own terminal app in a PTY.
 * Chat is always the recommended choice and the default. The box no longer lists
 * driver ids: a harness gets exactly one Chat driver, the first headless driver
 * its machine reports, and the other headless drivers stay out of the task box.
 */
export type RunMode = 'chat' | 'cli'

export interface RunModeInput {
  /** The machine's first headless driver for this harness, if it has one. */
  chatDriverId: string | undefined
  /** The harness is signed out on that machine. A headless driver has no
   *  screen to sign in on, so Chat cannot start; the CLI can sign in. */
  chatSignedOut: boolean
  /** The machine reports a terminal driver for this harness. */
  cliAvailable: boolean
  /** What the person picked in the menu, if anything. */
  picked: RunMode | undefined
}

export type ChatBlocked = 'signed-out' | 'missing'

export interface RunModeChoice {
  /** Show the menu: when the harness can run both ways on this machine, or
   *  when a picked Chat went away and CLI is the way forward. */
  offered: boolean
  /** How the task will start. */
  mode: RunMode
  /** Why Chat cannot start, if it cannot. The menu disables it and says why. */
  chatBlocked: ChatBlocked | undefined
  /** The person picked Chat and its driver is gone from the machine. The launch
   *  is refused rather than quietly starting the terminal app instead. */
  unavailable: boolean
  /** The driver to request. Undefined means the daemon binds the terminal default. */
  driverId: string | undefined
}

export function runModeChoice(input: RunModeInput): RunModeChoice {
  const chatExists = input.chatDriverId !== undefined
  const chatUsable = chatExists && !input.chatSignedOut
  const vanished = input.picked === 'chat' && !chatExists
  const wantsChat = input.picked !== 'cli' || !input.cliAvailable
  const mode: RunMode = vanished || (chatUsable && wantsChat) ? 'chat' : 'cli'
  return {
    offered: (chatExists || vanished) && input.cliAvailable,
    mode,
    chatBlocked: vanished
      ? 'missing'
      : chatExists && input.chatSignedOut
        ? 'signed-out'
        : undefined,
    unavailable: vanished,
    driverId: mode === 'chat' ? input.chatDriverId : undefined,
  }
}

/** The words the menu uses. One place, so the chip, the menu and tests agree. */
export function runModeCopy(harness: string, machine: string | undefined) {
  const where = machine ? ` on ${machine}` : ''
  return {
    heading: `Run ${harness} as`,
    chat: {
      label: 'Chat',
      badge: 'Recommended',
      description: `Podium talks to ${harness} directly, with no terminal in between. Replies and tool calls show up in the chat as they happen, on desktop and phone alike.`,
      blocked: {
        'signed-out': `Sign in to ${harness}${where} first. Pick CLI to sign in from its terminal.`,
        missing: `Chat is not available for ${harness}${where} right now. Pick CLI to start.`,
      },
    },
    cli: {
      label: 'CLI',
      description: `Runs ${harness}’s own terminal app. Pick it when you need something only the terminal app has. The chat follows along from its transcript.`,
    },
  }
}
