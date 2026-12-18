/**
 * THE ENTRY OF ONE RIG MACHINE (a container of `rig.sh`): the self-hosted server's machine
 * (`source`, all-in-one) or a machine of the workspace (`daemon`, paired with RIG_PAIR_CODE).
 *
 * It writes the install's first config once, puts the scripted agent on PATH as `claude`, and
 * then runs the real top-level Podium parent from the mounted checkout, restarted whenever it
 * exits, as systemd restarts an installed one.
 *
 *   bun --conditions=@podium/source <checkout>/scripts/hosted-move-rig/machine-entry.ts source|daemon
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { configPath, saveConfig } from '@podium/runtime/config'
import { applyLocalSetupDefault } from '@podium/runtime/setup'
import { FAKE_CLAUDE_SOURCE } from '../../tests/e2e/delivery/fake-claude'

const role = process.argv[2]
if (role !== 'source' && role !== 'daemon') throw new Error('usage: machine-entry.ts source|daemon')
const state = process.env.PODIUM_STATE_DIR
if (!state || state.includes('.podium')) throw new Error(`refusing state root ${state ?? '(none)'}`)
const home = process.env.HOME ?? '/agent-home'
const work = '/work'
for (const dir of [state, home, work, join(home, 'bin'), join(home, 'records')])
  mkdirSync(dir, { recursive: true })

// The scripted agent: Claude-shaped (hooks, transcript at Claude's layout), see fake-claude.ts.
const fake = join(home, 'fake-claude.cjs')
writeFileSync(fake, FAKE_CLAUDE_SOURCE)
writeFileSync(join(home, 'bin', 'claude'), `#!/bin/sh\nexec ${process.execPath} ${fake} "$@"\n`, {
  mode: 0o755,
})

if (!existsSync(join(work, '.git'))) {
  Bun.spawnSync(['git', 'init', '-q', work])
  writeFileSync(join(work, 'README.md'), 'hosted-move rig repository\n')
  Bun.spawnSync(['git', '-C', work, 'add', '.'])
  Bun.spawnSync([
    'git',
    '-C',
    work,
    '-c',
    'user.name=rig',
    '-c',
    'user.email=rig@example.com',
    'commit',
    '-qm',
    'start',
  ])
}

// The server's own machine enrolls as a local install does (its setup enrollment, approved
// by the server at its first boot); applied again on every start, it changes nothing once made.
if (role === 'source') {
  if (applyLocalSetupDefault() === 'blocked') throw new Error('the source could not be set up')
} else if (!existsSync(configPath())) {
  const serverUrl = process.env.RIG_SERVER_URL
  const pairCode = process.env.RIG_PAIR_CODE
  if (!serverUrl || !pairCode) throw new Error('a daemon needs RIG_SERVER_URL and RIG_PAIR_CODE')
  saveConfig({ mode: 'daemon', serverUrl, pairCode })
}

const cli = join(process.env.RIG_CHECKOUT ?? '/workspace', 'scripts/cli.ts')
const env = { ...process.env, PATH: `${join(home, 'bin')}:${process.env.PATH ?? ''}` }
let stopping = false
let child: ReturnType<typeof Bun.spawn> | undefined
const stop = () => {
  stopping = true
  child?.kill('SIGTERM')
  setTimeout(() => process.exit(0), 5000)
}
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
while (!stopping) {
  const started = Date.now()
  child = Bun.spawn(
    [process.execPath, '--conditions=@podium/source', cli, 'parent', '--takeover'],
    {
      cwd: work,
      env,
      stdin: 'ignore',
      stdout: 'inherit',
      stderr: 'inherit',
    },
  )
  const code = await child.exited
  console.log(
    JSON.stringify({
      rig: 'parent exited',
      role,
      code,
      ranMs: Date.now() - started,
      at: new Date().toISOString(),
    }),
  )
  if (!stopping) await Bun.sleep(2000)
}
