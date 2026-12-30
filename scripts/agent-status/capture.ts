import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { CLAUDE_CODE_HARNESS_KIND } from '@podium/model/browser'
import { redact, type StatusRecording, stateWords } from './record'
import { driveSdk, driveTerminal, type Scenario } from './scenarios'

const events = [
  'SubagentStart',
  'SubagentStop',
  'UserPromptSubmit',
  'Stop',
  'StopFailure',
  'Interrupt',
  'PermissionRequest',
  'PreToolUse',
  'PostToolUse',
  'PreCompact',
  'PostCompact',
]

function installHooks(root: string) {
  const file = join(root, 'hooks.jsonl')
  const script = join(root, 'hook.js')
  writeFileSync(
    script,
    `
    import { appendFileSync, readFileSync } from 'node:fs'
    const payload = JSON.parse(readFileSync(0, 'utf8'))
    appendFileSync(${JSON.stringify(file)}, JSON.stringify({ at: Date.now(), payload }) + '\\n')
  `,
  )
  const command = `bun '${script.replaceAll("'", "'\\''")}'`
  const hooks = Object.fromEntries(
    events.map((event) => [event, [{ hooks: [{ type: 'command', command }] }]]),
  )
  const settings = join(root, 'settings.json')
  writeFileSync(settings, JSON.stringify({ hooks }))
  return { file, settings }
}

// Keep partial sequences between reads, including a split ESC-backslash terminator.
function terminalReader(onReport: (raw: string) => void) {
  let pending = ''
  return (terminal: Bun.Terminal, bytes: Uint8Array) => {
    pending += Buffer.from(bytes).toString('latin1')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: ESC and BEL delimit terminal reports.
    const query = /\x1b\[0?c|\x1b\]7501;([^\x07\x1b]*)(?:\x07|\x1b\\)/g
    let consumed = 0
    for (const match of pending.matchAll(query)) {
      consumed = match.index + match[0].length
      if (match[1] === undefined) terminal.write('\x1b[?62;22c')
      else if (match[1] === '?') terminal.write('\x1b]7501;?\x1b\\')
      else onReport(match[1])
    }
    pending = pending.slice(consumed).slice(-65536)
  }
}

// The state, history, trust decision, plans, transcripts and temporary tool output
// all live under the same private directory. Only secure storage uses the real login.
function environment(root: string, version: string) {
  const home = join(root, 'home')
  const config = join(home, '.claude')
  mkdirSync(config, { recursive: true })
  writeFileSync(
    join(config, '.claude.json'),
    JSON.stringify({
      hasCompletedOnboarding: true,
      lastOnboardingVersion: version,
    }),
  )
  return {
    HOME: home,
    PATH: process.env.PATH,
    USER: process.env.USER,
    LANG: 'C.UTF-8',
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    TMPDIR: root,
    CLAUDE_CODE_TMPDIR: root,
    CLAUDE_CONFIG_DIR: config,
    CLAUDE_SECURESTORAGE_CONFIG_DIR:
      process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR ??
      process.env.CLAUDE_CONFIG_DIR ??
      (process.platform === 'darwin' ? '' : join(homedir(), '.claude')),
    CLAUDE_CODE_SUBAGENT_MODEL: 'claude-haiku-4-5',
    DISABLE_AUTOUPDATER: '1',
  }
}

export async function capture(spec: Scenario): Promise<StatusRecording> {
  const version = execFileSync('claude', ['--version'], { encoding: 'utf8' }).match(
    /\d+\.\d+\.\d+/,
  )?.[0]
  if (!version) throw new Error('Cannot determine Claude Code version')
  const recording: StatusRecording = {
    agent: CLAUDE_CODE_HARNESS_KIND,
    version,
    mode: spec.mode,
    scenario: spec.scenario,
    entries: [],
  }
  const { entries } = recording
  const root = mkdtempSync(join(tmpdir(), 'podium-status-'))
  let aborted = false
  function cancel() {
    aborted = true
  }
  process.on('SIGINT', cancel)
  process.on('SIGTERM', cancel)
  try {
    const cwd = join(root, 'project')
    mkdirSync(cwd)
    execFileSync('git', ['init', '-q'], { cwd })
    const env = environment(root, version)
    const args = [
      '--model',
      'claude-haiku-4-5',
      '--permission-mode',
      spec.scenario === 'plan' ? 'plan' : 'default',
    ]
    if (
      [
        'background-command',
        'message-waiting',
        'background-subagent',
        'cancelled-subagent',
        'escape',
        'interrupt',
      ].includes(spec.scenario)
    ) {
      args.push('--allowedTools', 'Bash(sleep:*)')
    }
    const start = Date.now()
    const at = () => Date.now() - start
    let ended = false
    let failure: Error | undefined
    let poll = () => {}
    async function wait(label: string, ready: () => boolean) {
      for (;;) {
        poll()
        if (failure) throw failure
        if (aborted) throw new Error('Recording interrupted')
        if (ready()) return
        if (ended || at() > 60000) {
          const hooks = entries.flatMap((e) =>
            e.from === 'hook' ? [e.payload.hook_event_name] : [],
          )
          throw new Error(
            `${ended ? 'Exited' : 'Timed out'} waiting for ${label}. States: ${stateWords(recording).join(' → ')}. Hooks: ${hooks.join(', ')}`,
          )
        }
        await Bun.sleep(40)
      }
    }

    if (spec.mode === 'terminal') {
      const { file, settings } = installHooks(root)
      let count = 0
      poll = () => {
        if (!existsSync(file)) return
        const lines = readFileSync(file, 'utf8').split('\n').slice(0, -1)
        for (const line of lines.slice(count)) {
          const hook = JSON.parse(line)
          entries.push({ at: hook.at - start, from: 'hook', payload: hook.payload })
          count++
        }
      }
      const child = Bun.spawn(['claude', ...args, '--settings', settings], {
        cwd,
        env,
        terminal: {
          cols: 130,
          rows: 45,
          data: terminalReader((raw) => entries.push({ at: at(), from: 'osc', raw })),
        },
      })
      const terminal = child.terminal
      void child.exited.then(() => {
        ended = true
      })
      try {
        if (!terminal) throw new Error('The Claude terminal lab requires PTY support')
        await driveTerminal(spec, {
          entries,
          wait,
          send(text) {
            entries.push({ at: at(), from: 'key', text })
            terminal.write(text)
          },
        })
        poll()
      } finally {
        const end = entries.length
        child.kill(spec.scenario === 'kill' ? 'SIGKILL' : 'SIGTERM')
        const timer = setTimeout(() => child.kill('SIGKILL'), 2000)
        await child.exited
        clearTimeout(timer)
        terminal?.close()
        entries.length = end // Ignore the recorder's own shutdown.
      }
    } else {
      const child = spawn(
        'claude',
        [
          ...args,
          '--input-format',
          'stream-json',
          '--output-format',
          'stream-json',
          '--verbose',
          '--permission-prompt-tool',
          'stdio',
        ],
        {
          cwd,
          env: { ...env, CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' },
          stdio: ['pipe', 'pipe', 'ignore'],
        },
      )
      const exited = new Promise<void>((resolve) =>
        child.once('close', () => {
          ended = true
          resolve()
        }),
      )
      const reader = createInterface({ input: child.stdout })
      child.on('error', (error) => {
        failure = error
      })
      child.stdin.on('error', (error) => {
        failure = error
      })
      reader.on('line', (text) => {
        // Surface a protocol error through wait() so both finally blocks still run.
        let line: Record<string, unknown>
        try {
          line = JSON.parse(text)
        } catch {
          failure = new Error('Invalid JSON from Claude SDK')
          return
        }
        if (
          line.type === 'system' &&
          !['session_state_changed', 'background_tasks_changed'].includes(String(line.subtype))
        )
          return
        if (
          ['system', 'assistant', 'control_request', 'control_response', 'result'].includes(
            String(line.type),
          )
        ) {
          entries.push({ at: at(), from: 'stream', line })
        }
      })
      try {
        await driveSdk(spec, {
          entries,
          wait,
          send(text) {
            entries.push({ at: at(), from: 'key', text })
            child.stdin.write(`${text}\n`)
          },
        })
      } finally {
        reader.close()
        child.stdin.end()
        const timer = setTimeout(() => child.kill('SIGKILL'), 2000)
        await exited
        clearTimeout(timer)
      }
    }
    entries.sort((a, b) => a.at - b.at)
    return redact(recording, root)
  } finally {
    process.off('SIGINT', cancel)
    process.off('SIGTERM', cancel)
    rmSync(root, { force: true, recursive: true, maxRetries: 3 })
  }
}
