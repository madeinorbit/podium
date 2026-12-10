import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { UninstallEditOutcome } from '@podium/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { COMMAND_MARKERS_FOLDER } from './clone'
import { type CommandRunContext, machineCommandKinds, NO_COMMAND_FILES } from './kinds'
import {
  type MachineUninstallDeps,
  machineUninstallCommand,
  podiumCommand,
  type UninstallLaunch,
} from './uninstall'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const ID = 'effect:eff_uninstall_1'
const MARKER = 'uninstall-effect_eff_uninstall_1.json'

function deps(
  over: Partial<MachineUninstallDeps> = {},
  outcomes: UninstallEditOutcome[] = [],
): MachineUninstallDeps & {
  launches: Array<{ launch: UninstallLaunch; args: string[] }>
  undos: () => number
} {
  const state = mkdtempSync(join(tmpdir(), 'uninstall-state-'))
  dirs.push(state)
  const launches: Array<{ launch: UninstallLaunch; args: string[] }> = []
  let undos = 0
  return {
    launches,
    undos: () => undos,
    env: { PODIUM_INSTANCE: 'lab', PODIUM_UNDER_PARENT: '1', XDG_STATE_HOME: '/s' },
    stateDir: () => state,
    mode: () => 'daemon',
    undoAll: async () => {
      undos++
      return outcomes
    },
    launch: (launch, args) => {
      launches.push({ launch, args })
    },
    command: () => ['/opt/podium/podium'],
    ...over,
  }
}

function context(aborted = false): CommandRunContext {
  const controller = new AbortController()
  if (aborted) controller.abort()
  return {
    commandId: ID,
    partition: 'machine:m1',
    signal: controller.signal,
    repeated: false,
    ...NO_COMMAND_FILES,
  }
}

const kindWith = (d: MachineUninstallDeps) => machineUninstallCommand(async () => d)

const markerOf = (d: MachineUninstallDeps) =>
  JSON.parse(readFileSync(join(d.stateDir(), COMMAND_MARKERS_FOLDER, MARKER), 'utf8')) as {
    state: string
  }

const checkOf = (d: MachineUninstallDeps) => {
  const rule = kindWith(d).onRestart
  if (typeof rule !== 'object') throw new Error('machine.uninstall restarts by check')
  return rule.check
}

describe('machine.uninstall on the daemon', () => {
  it('is registered at module load, with a restart check', () => {
    const kind = machineCommandKinds.get('machine.uninstall')
    expect(kind).toBeDefined()
    expect(typeof kind?.onRestart).toBe('object')
  })

  it('undoes the edits, schedules the removal with the instance env, marks it, and answers each outcome', async () => {
    const outcomes: UninstallEditOutcome[] = [
      { harness: 'claude', file: '/home/me/.claude.json', status: 'restored' },
    ]
    const d = deps({}, outcomes)
    expect(await kindWith(d).run({}, context())).toEqual({
      state: 'succeeded',
      result: { scheduled: true, outcomes, removesState: true },
    })
    // Only the folder-locating variables travel; the parent's markers do not.
    expect(d.launches).toEqual([
      {
        launch: {
          command: ['/opt/podium/podium'],
          env: { PODIUM_INSTANCE: 'lab', XDG_STATE_HOME: '/s' },
        },
        args: ['--yes'],
      },
    ])
    expect(markerOf(d)).toEqual({ commandId: ID, state: 'scheduled' })
  })

  it('writes the marker before the removal starts', async () => {
    let seen: string | undefined
    const d = deps()
    d.launch = () => {
      seen = markerOf(d).state
    }
    await kindWith(d).run({}, context())
    expect(seen).toBe('launching')
  })

  it('says the files stay when an edit was not undone, unless forced', async () => {
    const outcomes: UninstallEditOutcome[] = [
      { harness: 'codex', file: '/c', status: 'changed', reason: 'changed since' },
    ]
    expect(await kindWith(deps({}, outcomes)).run({}, context())).toMatchObject({
      result: { removesState: false },
    })
    const forced = deps({}, outcomes)
    expect(await kindWith(forced).run({ force: true }, context())).toMatchObject({
      result: { removesState: true },
    })
    expect(forced.launches[0]?.args).toEqual(['--yes', '--force'])
  })

  it('5: answers desktop-supervised and server-mode before undoing anything', async () => {
    const desktop = deps({ env: { PODIUM_DESKTOP_SUPERVISED: '1' } })
    expect(await kindWith(desktop).run({}, context())).toEqual({
      state: 'failed',
      reason: 'desktop-supervised',
    })
    for (const mode of ['server', 'all-in-one']) {
      const server = deps({ mode: () => mode })
      expect(await kindWith(server).run({}, context())).toEqual({
        state: 'failed',
        reason: 'server-mode',
      })
      expect(server.undos()).toBe(0)
      expect(server.launches).toEqual([])
    }
    expect(desktop.undos()).toBe(0)
  })

  it('starts nothing when the record of edits cannot be read', async () => {
    const d = deps({
      undoAll: async () => {
        throw new Error('ledger is newer')
      },
    })
    expect(await kindWith(d).run({}, context())).toEqual({
      state: 'failed',
      reason: 'edits-unreadable',
      result: { error: 'ledger is newer' },
    })
    expect(d.launches).toEqual([])
  })

  it('reports the outcomes and launch-failed when the removal cannot start, and leaves no marker', async () => {
    const outcomes: UninstallEditOutcome[] = [{ harness: 'claude', file: '/a', status: 'restored' }]
    const d = deps(
      {
        launch: () => {
          throw new Error('no user bus')
        },
      },
      outcomes,
    )
    expect(await kindWith(d).run({}, context())).toEqual({
      state: 'failed',
      reason: 'launch-failed',
      result: { outcomes, error: 'no user bus' },
    })
    expect(readdirSync(join(d.stateDir(), COMMAND_MARKERS_FOLDER))).toEqual([])
  })

  it('a cancel that arrived before the run began does nothing', async () => {
    const d = deps()
    expect(await kindWith(d).run({}, context(true))).toEqual({ state: 'cancelled' })
    expect(d.undos()).toBe(0)
    expect(d.launches).toEqual([])
  })
})

describe('machine.uninstall after a daemon restart (check), 1a: never a second uninstall', () => {
  it('a scheduled removal ends succeeded { scheduled: true }', async () => {
    const d = deps()
    await kindWith(d).run({}, context())
    expect(await checkOf(d)({}, context())).toEqual({
      state: 'succeeded',
      result: { scheduled: true },
    })
    expect(d.launches).toHaveLength(1)
  })

  it('a restart after the undo and before the start ends unknown, and starts nothing', async () => {
    const d = deps()
    expect(await checkOf(d)({}, context())).toEqual({ state: 'unknown', reason: 'interrupted' })
    expect(d.undos()).toBe(0)
    expect(d.launches).toEqual([])
  })

  it('a restart between the marker and the start ends unknown, and starts nothing', async () => {
    const d = deps()
    mkdirSync(join(d.stateDir(), COMMAND_MARKERS_FOLDER), { recursive: true })
    writeFileSync(
      join(d.stateDir(), COMMAND_MARKERS_FOLDER, MARKER),
      JSON.stringify({ commandId: ID, state: 'launching' }),
    )
    expect(await checkOf(d)({}, context())).toEqual({ state: 'unknown', reason: 'interrupted' })
    expect(d.launches).toEqual([])
  })
})

describe('podiumCommand', () => {
  it('is the binary itself when compiled, and the source entry through Bun otherwise', () => {
    expect(podiumCommand('/opt/podium/podium', 'file:///$bunfs/root/daemon.js')).toEqual([
      '/opt/podium/podium',
    ])
    const source = podiumCommand(
      '/usr/bin/bun',
      'file:///repo/apps/daemon/src/machine-commands/uninstall.ts',
    )
    expect(source).toEqual(['/usr/bin/bun', '--conditions=@podium/source', '/repo/scripts/cli.ts'])
  })
})
