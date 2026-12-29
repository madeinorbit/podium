import type { StatusEntry } from './record'

const plain = 'Reply only: ok.'
const command =
  'Use Bash with run_in_background true to run sleep 7. Reply only: started. When it finishes reply only: finished.'
const agent =
  'Use Agent to start one general-purpose haiku subagent with run_in_background true. Have it run sleep 5 with Bash, then sleep 3 with Bash, then say ok. Immediately reply only: started. When it finishes reply only: finished.'
const sleep = 'Use Bash in the foreground to run sleep 20.'
const permission = 'Run exactly this with Bash: touch made.txt'

const terminal = {
  'trust-dialog': '',
  'plain-turn': plain,
  'background-command': command,
  'background-subagent': agent,
  'cancelled-subagent':
    'Use Agent to start one general-purpose haiku subagent in the background to run sleep 20 with Bash. Immediately cancel it with TaskStop before it finishes, then reply only: cancelled.',
  escape: sleep,
  permission,
  question:
    'Use AskUserQuestion to ask me red or blue with exactly those two options. Then reply only: ok.',
  plan: 'Plan how to add a file a.txt with the text hi. Write a one-line plan and use ExitPlanMode to present it for approval now.',
  compaction: plain,
  rename: plain,
  'message-waiting': command.replace('sleep 7', 'sleep 15'),
  kill: plain,
}

const sdk = {
  'plain-turn': plain,
  'background-command': command,
  'background-subagent': agent,
  interrupt: sleep,
  permission,
}

export const scenarios = [
  ...Object.entries(terminal).map(([scenario, prompt]) => ({
    mode: 'terminal' as const,
    scenario,
    name: scenario,
    prompt,
  })),
  ...Object.entries(sdk).map(([scenario, prompt]) => ({
    mode: 'sdk' as const,
    scenario,
    name: `sdk-${scenario}`,
    prompt,
  })),
]

export type Scenario = (typeof scenarios)[number]

export interface Session {
  entries: StatusEntry[]
  wait(label: string, ready: () => boolean): Promise<void>
  send(text: string): void
}

export function oscFields(raw: string): Record<string, string> {
  return Object.fromEntries(
    raw.split(':').map((field) => {
      const split = field.indexOf('=')
      return [field.slice(0, split), field.slice(split + 1)]
    }),
  )
}

export async function driveTerminal(
  { scenario, prompt }: Scenario,
  { entries, wait, send }: Session,
) {
  function status(state: string) {
    return wait(state, () =>
      entries.some((e) => {
        if (e.from !== 'osc') return false
        const fields = oscFields(e.raw)
        return !fields.id && fields.state === state
      }),
    )
  }
  function hook(event: string) {
    return wait(event, () =>
      entries.some((e) => e.from === 'hook' && e.payload.hook_event_name === event),
    )
  }
  async function submit(text: string) {
    send(text)
    await Bun.sleep(400)
    send('\r')
  }

  await wait('trust dialog', () =>
    entries.some(
      (e) =>
        e.from === 'osc' &&
        Buffer.from(oscFields(e.raw).msg ?? '', 'base64').toString() === 'trust this folder',
    ),
  )
  await Bun.sleep(350)
  await submit('\x1b[A') // The trust dialog starts on No.
  await status('idle')
  if (scenario === 'trust-dialog') return

  // Other recordings start at the prompt, after the trust decision.
  entries.length = 0
  await Bun.sleep(300)
  await submit(prompt)
  switch (scenario) {
    case 'kill':
      await hook('UserPromptSubmit')
      return // The caller sends SIGKILL here, while the parent is working.
    case 'escape':
      await hook('PreToolUse')
      await Bun.sleep(400)
      send('\x1b')
      await hook('Interrupt')
      await Bun.sleep(1200)
      return
    case 'permission':
    case 'question':
    case 'plan': {
      await status('blocked')
      await hook('PermissionRequest')
      const request = entries.find(
        (e) => e.from === 'hook' && e.payload.hook_event_name === 'PermissionRequest',
      )
      if (request?.from !== 'hook') throw new Error('Missing permission payload')
      const { tool_name, tool_input } = request.payload
      if (scenario === 'plan' && tool_name === 'ExitPlanMode') return
      const touch =
        scenario === 'permission' &&
        tool_name === 'Bash' &&
        (tool_input as { command: string }).command === 'touch made.txt'
      const question = scenario === 'question' && tool_name === 'AskUserQuestion'
      if (!touch && !question) throw new Error('Unexpected permission request')
      await Bun.sleep(500)
      send('\r')
      break
    }
  }
  if (scenario === 'message-waiting') {
    // The command runs on after its turn. A second turn starts and ends meanwhile.
    await hook('Stop')
    await Bun.sleep(1500)
    await submit('Reply only: pong.')
    await status('done')
    const ends = () => entries.filter((e) => e.from === 'osc' && oscFields(e.raw).state === 'done')
    await wait('the last turn', () => ends().length === 2)
    return
  }
  await status('done')
  if (scenario === 'rename') {
    // A person needs longer than any hook of the turn before.
    await Bun.sleep(4500)
    await submit('/rename apple basket')
    await Bun.sleep(1500)
  }
  if (scenario === 'compaction') {
    await submit('/compact')
    await hook('PostCompact')
    await Bun.sleep(1500)
  }
}

export async function driveSdk({ scenario, prompt }: Scenario, { entries, wait, send }: Session) {
  const lines = () => entries.flatMap((e) => (e.from === 'stream' ? [e.line] : []))
  function control(subtype: string) {
    send(
      JSON.stringify({
        type: 'control_request',
        request_id: `control-${subtype}`,
        request: { subtype },
      }),
    )
  }
  control('initialize')
  await wait('initialize', () => lines().some((l) => l.type === 'control_response'))
  send(
    JSON.stringify({
      type: 'user',
      session_id: '',
      parent_tool_use_id: null,
      message: { role: 'user', content: prompt },
    }),
  )
  if (scenario === 'interrupt') {
    await wait('Bash tool call', () =>
      lines().some((line) => {
        if (line.type !== 'assistant') return false
        const message = line.message as { content: { type: string; name?: string }[] }
        return message.content.some((block) => block.type === 'tool_use' && block.name === 'Bash')
      }),
    )
    await Bun.sleep(500)
    control('interrupt')
  }
  if (scenario === 'permission') {
    await wait('permission request', () => lines().some((l) => l.type === 'control_request'))
    const ask = lines().find((l) => l.type === 'control_request')
    const request = ask?.request as {
      subtype: string
      tool_name: string
      input: { command: string }
    }
    if (
      request.subtype !== 'can_use_tool' ||
      request.tool_name !== 'Bash' ||
      request.input.command !== 'touch made.txt'
    ) {
      throw new Error('Unexpected permission request')
    }
    await Bun.sleep(400)
    send(
      JSON.stringify({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: ask?.request_id,
          response: { behavior: 'allow', updatedInput: request.input },
        },
      }),
    )
  }
  const turns = scenario.startsWith('background-') ? 2 : 1
  await wait(
    'turn result',
    () => lines().filter((l) => l.type === 'result' && !l.parent_tool_use_id).length >= turns,
  )
  await Bun.sleep(500)
}
