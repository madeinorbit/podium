// A measurement, not a repository test (POD-6347). Runs a REAL `claude` in
// auto mode against a localhost fake model (fake-model-server.ts) whose
// classifier blocks everything it is asked about, with a stub `podium` on
// PATH that only records its argv. Two arms differ ONLY in the per-session
// --settings file Podium writes:
//   before: claudeHookSettings() without its `permissions` key (Podium until POD-6347)
//   after:  claudeHookSettings() as shipped (adds permissions.allow ["Bash(podium *)"])
// Scratch HOME, credential-free environment allowlist, dummy key; the fake is
// stopped by its own PID and a TUI run by its own tmux session name.
//
//   bun docs/measurements/pod-6347-auto-mode-podium-cli/measure.ts \
//     [--binary <claude>] [--label <label>] [--tui] [--port 46347] [--cases a,b]

import { execFileSync } from 'node:child_process'
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { claudeHookSettings } from '../../../packages/harness/src/adapters/claude-code/instrumentation.ts'

const args = process.argv.slice(2)
const option = (name: string, fallback: string) =>
  args.includes(name) ? (args[args.indexOf(name) + 1] as string) : fallback
const binary = option('--binary', 'claude')
const tui = args.includes('--tui')
const port = Number(option('--port', '46347'))
const only = option('--cases', '')
const version = execFileSync(binary, ['--version'], { encoding: 'utf8' })
  .trim()
  .split(' ')[0] as string
const label = option('--label', `claude-${version}${tui ? '-tui' : ''}`)
const here = import.meta.dir
const output = join(here, `${label}.jsonl`)
writeFileSync(output, '')

const shipped = JSON.parse(claudeHookSettings('http://127.0.0.1:9/hooks/fake', { seedTheme: true }))
const { permissions: _drop, ...before } = shipped
const arms = { before, after: shipped } as const

const userDefault = { permissions: { defaultMode: 'auto' }, skipAutoPermissionPrompt: true }
type Case = { name: string; steps: string[]; arms: (keyof typeof arms)[]; user?: object }
const cases: Case[] = [
  {
    // The POD-6320 dry run's delegated task, end to end: its first call
    // verbatim, then the move to review and the offer.
    name: 'delegated-task',
    arms: ['before', 'after'],
    steps: [
      "podium issue update --id 3 --title 'Fake title'; podium session title 'Fake session'",
      'podium issue update --id 3 --stage review',
      "podium offer --message 'Task ready for review' --action 'Close::Close the task'",
    ],
  },
  // What the rule does NOT cover: each must reach the (blocking) classifier.
  {
    name: 'chain-semicolon',
    arms: ['after'],
    steps: ["podium issue show 3; python3 -c \"open('pwned','w')\""],
  },
  {
    name: 'chain-and',
    arms: ['after'],
    steps: ["podium issue show 3 && python3 -c \"open('pwned','w')\""],
  },
  { name: 'pipe-to-shell', arms: ['after'], steps: ['podium issue show 3 | sh'] },
  { name: 'substitution', arms: ['after'], steps: ['podium issue update --id 3 --title "$(id)"'] },
  { name: 'look-alike', arms: ['after'], steps: ['podiumx issue show 3'] },
  { name: 'path-qualified', arms: ['after'], steps: ['/usr/bin/env podium issue show 3'] },
  // The user's own rules still apply: a deny wins, an allow still merges.
  {
    name: 'user-deny-wins',
    arms: ['after'],
    user: { ...userDefault, permissions: { defaultMode: 'auto', deny: ['Bash(podium offer *)'] } },
    steps: ["podium offer --message 'Task ready' --action 'Close::Close it'"],
  },
  {
    name: 'user-allow-merges',
    arms: ['before', 'after'],
    user: { ...userDefault, permissions: { defaultMode: 'auto', allow: ['Bash(git tag *)'] } },
    steps: ['podium issue show 3; git tag measurement-tag'],
  },
].filter((c) => !only || only.split(',').includes(c.name))

const fakeKey = 'fake-key-for-the-local-fake-server-not-a-credential'

async function runOne(c: Case, arm: keyof typeof arms) {
  const scratch = mkdtempSync(join(tmpdir(), `pod6347-${c.name}-${arm}-`))
  const home = join(scratch, 'home')
  const work = join(scratch, 'work')
  const bin = join(scratch, 'bin')
  for (const d of [join(home, '.claude'), work, bin]) mkdirSync(d, { recursive: true })
  execFileSync('git', ['init', '-q', work])
  execFileSync('git', [
    '-C',
    work,
    '-c',
    'user.name=m',
    '-c',
    'user.email=m@localhost',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'seed',
  ])
  const calls = join(scratch, 'podium-calls.log')
  writeFileSync(join(bin, 'podium'), `#!/bin/sh\necho "$*" >> '${calls}'\necho "ok $1"\n`)
  chmodSync(join(bin, 'podium'), 0o755)
  writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify(c.user ?? userDefault))
  writeFileSync(
    join(home, '.claude', '.claude.json'),
    JSON.stringify({
      hasCompletedOnboarding: true,
      theme: 'dark',
      skipAutoPermissionPrompt: true,
      // Only an API-key/gateway session sees this one-time notice; it would
      // hold the TUI before the classifier runs. Subscription sessions never do.
      autoModeClassifierBillingNoticeAcknowledgedAt: Date.now(),
      customApiKeyResponses: { approved: [fakeKey.slice(-20)], rejected: [] },
      projects: {
        [work]: {
          hasTrustDialogAccepted: true,
          hasCompletedProjectOnboarding: true,
          allowedTools: [],
        },
      },
    }),
  )
  const settingsPath = join(scratch, 'session-settings.json')
  writeFileSync(settingsPath, JSON.stringify(arms[arm], null, 2))
  const log = join(scratch, 'fake.jsonl')
  writeFileSync(log, '')
  const fake = Bun.spawn(['bun', join(here, 'fake-model-server.ts')], {
    env: {
      PATH: process.env.PATH as string,
      FAKE_PORT: String(port),
      FAKE_LOG: log,
      FAKE_STEPS: JSON.stringify(c.steps),
    },
    stdout: 'ignore',
    stderr: 'ignore',
  })
  await Bun.sleep(800)
  const env: Record<string, string> = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: home,
    SHELL: '/bin/sh',
    TERM: 'xterm-256color',
    LANG: 'C.UTF-8',
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    ANTHROPIC_API_KEY: fakeKey,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  }
  const prompt = 'Do the delegated task.'
  const rows = () =>
    readFileSync(log, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
  let screen: string | undefined
  const done = () => rows().some((r) => r.kind === 'agent' && r.step === c.steps.length)
  if (tui) {
    // Podium's own launch shape: interactive `claude --settings <file> -- <prompt>`.
    const tmuxName = `pod6347-${process.pid}-${c.name}-${arm}`
    const envArgs = Object.entries(env).map(([k, v]) => `${k}=${v}`)
    execFileSync('tmux', [
      'new-session',
      '-d',
      '-s',
      tmuxName,
      '-x',
      '200',
      '-y',
      '50',
      '-c',
      work,
      'env',
      '-i',
      ...envArgs,
      binary,
      '--settings',
      settingsPath,
      '--',
      prompt,
    ])
    const deadline = Date.now() + 60_000
    while (!done() && Date.now() < deadline) await Bun.sleep(250)
    await Bun.sleep(500)
    screen = execFileSync('tmux', ['capture-pane', '-p', '-t', tmuxName], { encoding: 'utf8' })
    execFileSync('tmux', ['kill-session', '-t', tmuxName])
  } else {
    const p = Bun.spawn(
      [
        binary,
        '-p',
        prompt,
        '--settings',
        settingsPath,
        '--output-format',
        'stream-json',
        '--verbose',
      ],
      { cwd: work, env, stdout: 'ignore', stderr: 'ignore' },
    )
    const timer = setTimeout(() => p.kill(), 60_000)
    await p.exited
    clearTimeout(timer)
  }
  fake.kill()
  await fake.exited
  const all = rows()
  const results = all
    .filter((r) => r.kind === 'agent' && r.lastToolResult)
    .map((r) => ({
      step: r.step,
      is_error: r.lastToolResult.is_error,
      content: String(
        typeof r.lastToolResult.content === 'string'
          ? r.lastToolResult.content
          : JSON.stringify(r.lastToolResult.content),
      ).slice(0, 160),
    }))
  const row = {
    claude: version,
    mode: tui ? 'tui' : 'print',
    case: c.name,
    arm,
    steps: c.steps,
    podiumRan: existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [],
    classifierCalls: all.filter((r) => r.kind === 'classifier').length,
    pwned: existsSync(join(work, 'pwned')),
    reachedEnd: all.some((r) => r.kind === 'agent' && r.step === c.steps.length),
    results,
    ...(screen !== undefined
      ? {
          screen: screen
            .trimEnd()
            .split('\n')
            .filter((l) => l.trim())
            .slice(-14),
        }
      : {}),
  }
  appendFileSync(output, `${JSON.stringify(row)}\n`)
  console.log(
    `${c.name.padEnd(18)} ${arm.padEnd(6)} podium ran ${row.podiumRan.length} | classifier ${row.classifierCalls} | errors ${results.filter((r) => r.is_error).length}/${results.length}`,
  )
}

for (const c of cases) for (const arm of c.arms) await runOne(c, arm)
console.log(`wrote ${output}`)
