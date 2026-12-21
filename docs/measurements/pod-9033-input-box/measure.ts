// A measurement, not a repository test (POD-9033). Does Claude Code's input box
// read empty through the daemon's own reading of it when nobody typed there?
// The reading is the production path: the headless screen model's rows, and
// the same rows with dim cells blanked (terminal-screen-observer.ts), into
// `classifyClaudeScreen(...).inputDraft`; the rows-only reading is kept beside
// it, as the daemon read the box before this change. The box is read at boot, after
// finished turns with Claude's prompt suggestions on (the live flag
// `tengu_prompt_suggestion`), with a draft typed, and after it is erased.
// Scratch HOME, credential-free environment allowlist, a localhost fake
// model (the POD-5923 one), cleanup by recorded PID / by PORT.
//
//   bun docs/measurements/pod-9033-input-box/measure.ts \
//     --binary <claude> --label <label> [--port 45933] [--setting] [--traffic]
//
// --setting  also sets `promptSuggestionEnabled: true` in settings.json.
// --traffic  leaves CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC unset (telemetry
//            and error reporting stay off).
// --env-on   sets CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=1.

import { execFileSync } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { classifyClaudeScreen } from '../../../packages/harness/src/adapters/claude-code/state.ts'
import { bunTerminalBackend } from '../../../packages/pty/src/backends/bun-terminal-backend.ts'
import { createHeadlessScreen } from '../../../packages/pty/src/screen-model.ts'

const { Terminal } = createRequire(new URL('../../../packages/pty/package.json', import.meta.url))(
  '@xterm/headless',
)
const args = process.argv.slice(2)
const option = (name: string, fallback?: string) =>
  args.includes(name) ? args[args.indexOf(name) + 1]! : fallback!
const binary = option('--binary')
const label = option('--label', 'claude')
const port = Number(option('--port', '45933'))
if (!binary) throw new Error('--binary <path>')
const here = import.meta.dir
const output = join(here, `${label}.jsonl`)
const scratch = mkdtempSync(join(tmpdir(), `pod9033-${label}-`))
const home = join(scratch, 'home'),
  work = join(scratch, 'work')
for (const dir of [home, work, `${home}/.claude`, `${home}/.config`, `${home}/.cache`])
  mkdirSync(dir, { recursive: true })
execFileSync('git', ['init', '-q', work])

const fakeKey = 'fake-key-for-the-local-fake-server-not-a-credential'
const config = `${home}/.claude`
writeFileSync(
  join(config, 'settings.json'),
  JSON.stringify({
    permissions: { allow: [] },
    ...(args.includes('--setting') ? { promptSuggestionEnabled: true } : {}),
  }),
)
writeFileSync(
  join(config, '.claude.json'),
  JSON.stringify({
    hasCompletedOnboarding: true,
    theme: 'dark',
    customApiKeyResponses: { approved: [fakeKey.slice(-20)], rejected: [] },
    // The live operator install's values of these two (2026-12-17).
    cachedGrowthBookFeatures: { tengu_prompt_suggestion: true, tengu_virtual_pancake: true },
    projects: {
      [work]: {
        hasTrustDialogAccepted: true,
        hasCompletedProjectOnboarding: true,
        allowedTools: [],
      },
    },
  }),
)
const env: Record<string, string> = {
  PATH: process.env.PATH!,
  HOME: home,
  SHELL: '/bin/bash',
  TERM: 'xterm-256color',
  COLORTERM: 'truecolor',
  LANG: 'C.UTF-8',
  XDG_CONFIG_HOME: `${home}/.config`,
  XDG_CACHE_HOME: `${home}/.cache`,
  CLAUDE_CONFIG_DIR: config,
  ANTHROPIC_API_KEY: fakeKey,
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
  CLAUDE_CODE_MAX_RETRIES: '0',
  DISABLE_AUTOUPDATER: '1',
  DISABLE_TELEMETRY: '1',
  DISABLE_ERROR_REPORTING: '1',
  CLAUDE_CODE_GB_DISK_CACHE_WHEN_TELEMETRY_OFF: '1',
  ...(args.includes('--traffic') ? {} : { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }),
  ...(args.includes('--env-on') ? { CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: '1' } : {}),
}
const version = execFileSync(binary, ['--version'], { env, encoding: 'utf8' }).trim()

const COLS = 160,
  ROWS = 45
// The daemon's reader, and a plain emulator that answers the program's
// terminal queries (the daemon's PTY host answers those in production).
const screen = createHeadlessScreen(COLS, ROWS)
const replier = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true })
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
async function until(predicate: () => unknown, timeout = 30_000): Promise<boolean> {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (await predicate()) return true
    await sleep(50)
  }
  return false
}
/** The rows between the screen's last two rules, as the box reader slices them. */
function boxRows(lines: string[]): string[] {
  const rule = /^─{8,}/u
  const bottom = lines.findLastIndex((line) => rule.test(line))
  const top = lines.findLastIndex((line, i) => i < bottom && rule.test(line))
  return top === -1 ? [] : lines.slice(top + 1, bottom)
}
async function read() {
  await screen.flush()
  const kept = screen.lines(false)
  const dropped = screen.lines(true)
  const observed = classifyClaudeScreen(kept, () => dropped)
  return {
    // What the daemon reads: the rows, and the same rows with dim cells blanked.
    inputDraft: observed.inputDraft,
    // The rows alone, as before POD-9033 read them.
    inputDraftRowsOnly: classifyClaudeScreen(kept).inputDraft,
    inputDraftDimDropped: classifyClaudeScreen(dropped).inputDraft,
    turnRunning: observed.turnRunning,
    box: boxRows(kept),
    boxDimDropped: boxRows(dropped),
  }
}

const fakeLog = join(scratch, 'requests.jsonl')
const requests = () =>
  existsSync(fakeLog) ? readFileSync(fakeLog, 'utf8').split('\n').filter(Boolean).length : 0
let lastOutput = Date.now()
let running = true
let pty: ReturnType<ReturnType<typeof bunTerminalBackend>['spawn']> | undefined
let fake: ReturnType<typeof Bun.spawn> | undefined
const pids: Record<string, unknown> = { port }
const record = (row: Record<string, unknown>) => {
  appendFileSync(output, `${JSON.stringify({ label, version, ...row })}\n`)
  console.log(JSON.stringify(row))
}
async function settle(): Promise<void> {
  let last = ''
  let stable = 0
  await until(async () => {
    const now = await read()
    const sig = `${requests()}:${now.turnRunning}`
    if (sig === last && !now.turnRunning && Date.now() - lastOutput > 800) stable += 1
    else {
      stable = 0
      last = sig
    }
    return stable >= 30
  }, 60_000)
}
/** Read the box every 500 ms for `ms`; record each distinct reading. */
async function watch(state: string, ms: number): Promise<void> {
  const seen = new Set<string>()
  const end = Date.now() + ms
  while (Date.now() < end) {
    const now = await read()
    const key = JSON.stringify([now.inputDraft, now.box])
    if (!seen.has(key)) {
      seen.add(key)
      record({ state, atMs: ms - (end - Date.now()), requests: requests(), ...now })
    }
    await sleep(500)
  }
}

try {
  // Refuse an owned port; never kill a server this run did not start.
  const occupied = await fetch(`http://127.0.0.1:${port}/`).then(
    () => true,
    () => false,
  )
  if (occupied) throw new Error(`Port ${port} is occupied`)
  fake = Bun.spawn(
    [process.execPath, join(here, '../pod-5923-image-attachments/fake-model-server.ts')],
    {
      env: { PATH: env.PATH!, FAKE_PORT: String(port), FAKE_LOG: fakeLog },
      stdout: Bun.file(join(scratch, 'fake.stdout')),
      stderr: Bun.file(join(scratch, 'fake.stderr')),
    },
  )
  pids.fake = fake.pid
  const up = await until(async () => {
    try {
      return (await fetch(`http://127.0.0.1:${port}/health`)).ok
    } catch {
      return false
    }
  })
  if (!up) throw new Error('fake not up')
  writeFileSync(output, '')
  pty = bunTerminalBackend().spawn({
    file: binary,
    args: ['--model', 'claude-sonnet-4-6'],
    cwd: work,
    env,
    cols: COLS,
    rows: ROWS,
  })
  pids.cli = pty.pid
  pty.onData((bytes) => {
    lastOutput = Date.now()
    screen.write(bytes)
    replier.write(bytes)
  })
  pty.onExit(() => {
    running = false
  })
  replier.onData((bytes: string) => pty!.write(bytes))
  console.log(
    JSON.stringify({
      label,
      version,
      scratch,
      pids,
      setting: args.includes('--setting'),
      traffic: args.includes('--traffic'),
    }),
  )
  const ready = await until(
    async () => (await read()).box.some((row) => row.startsWith('❯')),
    45_000,
  )
  if (!ready) throw new Error(`not ready:\n${screen.lines(false).join('\n')}`)
  await watch('boot', 3_000)
  for (let turn = 1; turn <= 3; turn++) {
    pty.write(`\x1b[200~MEASURE turn ${turn}: say hello\x1b[201~`)
    await sleep(150)
    pty.write('\r')
    await until(async () => (await read()).turnRunning, 10_000)
    await settle()
    // Suggestions arrive after the turn ends: watch long enough for one.
    await watch(`after-turn-${turn}`, 12_000)
  }
  for (const ch of 'half typed words') {
    pty.write(ch)
    await sleep(40)
  }
  await watch('typed-draft', 2_000)
  for (let i = 0; i < 'half typed words'.length; i++) {
    pty.write('\x7f')
    await sleep(40)
  }
  await watch('erased', 3_000)
  record({ state: 'end', requests: requests(), running })
} finally {
  if (pty) {
    try {
      pty.kill('SIGTERM')
    } catch {}
  }
  await sleep(500)
  for (const pid of readdirSync('/proc').filter((name) => /^\d+$/.test(name))) {
    try {
      if (
        Number(pid) !== process.pid &&
        readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(scratch)
      )
        process.kill(Number(pid), 'SIGTERM')
    } catch {}
  }
  if (fake) fake.kill('SIGTERM')
  screen.dispose()
  replier.dispose()
  // What the program asked the fake model, last user turn of each request.
  if (existsSync(fakeLog))
    writeFileSync(join(here, `${label}.requests.jsonl`), readFileSync(fakeLog))
  rmSync(scratch, { recursive: true, force: true })
  console.log(JSON.stringify({ finished: label, output }))
}
