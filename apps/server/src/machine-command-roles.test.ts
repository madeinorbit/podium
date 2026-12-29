/**
 * EVERY SERVER ROLE KNOWS THE MACHINE COMMAND KINDS WITH FILES (POD-8060, acceptance A), THE
 * CLONE (POD-8082, acceptance A) AND THE UNINSTALL (POD-8116, acceptance A).
 *
 * An `api` process creates a save and waits for it, a `machine` process answers the daemon's
 * reads and applies its reports, the background worker expires and purges. Each needs the kind
 * `file.write` (its status, its files, its end rules) defined in its own process, so each entry
 * must load `modules/files/write-command.ts`: `workspace-composition.ts` (the data composition
 * every `api` and `machine` process builds) and `background-worker.ts`. A clone's end registers
 * the repository in whichever of them ended it, so each loads `modules/repos/clone-command.ts`
 * too. An uninstall's end schedules the machine's revoke in whichever of them ended it, so each
 * loads `modules/fleet/uninstall-command.ts`; the background worker runs that revoke, so it also
 * loads the job (`modules/fleet/revoke-after-uninstall-job.ts`). The walk reads value imports
 * only, as `workspace-composition.imports.test.ts` does.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { commandStatusOf } from '@podium/protocol/command-status'
import { describe, expect, it } from 'vitest'

const SRC = import.meta.dirname
const KIND_MODULES = [
  join(SRC, 'modules/files/write-command.ts'),
  join(SRC, 'modules/repos/clone-command.ts'),
  join(SRC, 'modules/fleet/folder-commands.ts'),
  join(SRC, 'modules/fleet/uninstall-command.ts'),
  join(SRC, 'modules/sessions/upload-command.ts'),
  join(SRC, 'modules/sessions/model-commands.ts'),
  join(SRC, 'modules/sessions/workspace-peek.ts'),
  join(SRC, 'modules/issues/branch-transfer.ts'),
  join(SRC, 'modules/sessions/handoff/move.ts'),
  join(SRC, 'modules/credentials/removal-commands.ts'),
  join(SRC, 'modules/desktop/sign-ins.ts'),
  // The live control kind `desktop.act` (POD-8123): acted from any role.
  join(SRC, 'modules/desktop/live-control.ts'),
  join(SRC, 'modules/credentials/sign-in-attempts.ts'),
  join(SRC, 'modules/credentials/chatgpt-plan/listen-command.ts'),
  join(SRC, 'modules/sessions/session-remove-command.ts'),
]

const STATIC_IMPORT = /^\s*(?:import|export)\s+(type\s+)?(?:[^;'"]*?\sfrom\s+)?['"](\.[^'"]+)['"]/gm
const DYNAMIC_IMPORT = /\bimport\(\s*['"](\.[^'"]+)['"]\s*\)/g

function resolveImport(from: string, spec: string): string | undefined {
  const base = resolve(dirname(from), spec)
  return [`${base}.ts`, `${base}.tsx`, join(base, 'index.ts')].find((candidate) =>
    existsSync(candidate),
  )
}

/** Every source file `entry` loads through value imports. */
function loads(entry: string): Set<string> {
  const start = join(SRC, entry)
  const seen = new Set<string>([start])
  const queue = [start]
  while (queue.length > 0) {
    const file = queue.shift() as string
    const source = readFileSync(file, 'utf8')
    const specs = [
      ...[...source.matchAll(STATIC_IMPORT)].filter((m) => !m[1]).map((m) => m[2] as string),
      ...[...source.matchAll(DYNAMIC_IMPORT)].map((m) => m[1] as string),
    ]
    for (const spec of specs) {
      const next = resolveImport(file, spec)
      if (next === undefined || seen.has(next)) continue
      seen.add(next)
      queue.push(next)
    }
  }
  return seen
}

describe('the file.write, repo.clone and machine.uninstall kinds in every role', () => {
  for (const [role, entry] of [
    ['api and machine (the data composition)', 'workspace-composition.ts'],
    ['worker', 'background-worker.ts'],
  ] as const) {
    it(`${role}: ${entry} loads their definitions`, () => {
      const loaded = loads(entry)
      // A canary: the walk reaches the machine command module at all.
      expect(loaded.has(join(SRC, 'modules/machine-commands/index.ts'))).toBe(true)
      for (const module of KIND_MODULES) expect(loaded.has(module)).toBe(true)
    })
  }

  it('worker: background-worker.ts loads the sign-in attempts deadline (POD-8117)', () => {
    expect(
      loads('background-worker.ts').has(join(SRC, 'modules/credentials/sign-in-expire-job.ts')),
    ).toBe(true)
  })

  it('worker: background-worker.ts loads the revoke after an uninstall', () => {
    expect(
      loads('background-worker.ts').has(join(SRC, 'modules/fleet/revoke-after-uninstall-job.ts')),
    ).toBe(true)
  })

  it('loading the data composition defines the kind, its status and its file', async () => {
    await import('./workspace-composition')
    const { machineCommandKinds } = await import('./modules/machine-commands')
    const kind = machineCommandKinds.get('file.write')
    expect(kind?.files?.in?.text).toMatchObject({ maxBytes: 10 * 1024 * 1024 })
    expect(kind?.scrubOnEnd).toBeUndefined()
    expect(kind?.status).toBeDefined()
    expect(commandStatusOf('file.write')?.title).toBe('Save file')
    for (const name of ['folder.create', 'folder.rename', 'repo.create']) {
      expect(machineCommandKinds.get(name)?.status?.request).toBeDefined()
      expect(commandStatusOf(name)?.cancel).toBe('before-start')
    }
    expect(machineCommandKinds.get('repo.create')?.status?.ended).toBeDefined()
    const upload = machineCommandKinds.get('upload.place')
    expect(upload?.files?.in?.bytes).toMatchObject({
      maxBytes: 7.5 * 1024 * 1024,
      removeAt: 'command-end',
    })
    expect(upload?.status?.request?.stage).toBeTypeOf('function')
    expect(commandStatusOf('upload.place')?.title).toBe('Upload image')
  })

  it('loading the data composition defines repo.clone, its status, its request and its end', async () => {
    await import('./workspace-composition')
    const { machineCommandKinds } = await import('./modules/machine-commands')
    const kind = machineCommandKinds.get('repo.clone')
    expect(kind?.status?.request).toBeDefined()
    // Its end is the kind's own (`status.ended`): the registration, in the ending transaction.
    expect(kind?.status?.ended).toBeDefined()
    expect(commandStatusOf('repo.clone')?.title).toBe('Clone repository')
  })

  it('loading the data composition defines machine.uninstall, its status, its request and its end', async () => {
    await import('./workspace-composition')
    const { machineCommandKinds } = await import('./modules/machine-commands')
    const kind = machineCommandKinds.get('machine.uninstall')
    expect(kind?.status?.request).toBeDefined()
    expect(kind?.recheck).toBe('manage')
    // Its end schedules the revoke: an `onCommandEnded` handler, in the ending transaction.
    expect(machineCommandKinds.endedHandlers('machine.uninstall')).toHaveLength(1)
    expect(commandStatusOf('machine.uninstall')?.title).toBe('Uninstall Podium')
  })

  it('loading the data composition defines the removals and the sign-ins clear, with their ends (POD-8075)', async () => {
    await import('./workspace-composition')
    const { machineCommandKinds } = await import('./modules/machine-commands')
    const { machineQueryKinds } = await import('./modules/machine-queries/kinds')
    for (const name of ['login.remove', 'home.remove']) {
      const kind = machineCommandKinds.get(name)
      expect(kind?.status).toBeDefined()
      expect(kind?.status?.request).toBeUndefined()
      // No recheck: a removal also runs for a member who just lost the machine.
      expect(kind?.recheck).toBeUndefined()
      expect(machineCommandKinds.endedHandlers(name)).toHaveLength(1)
    }
    const clear = machineCommandKinds.get('desktop.clear-sign-ins')
    expect(clear?.status?.request).toBeDefined()
    expect(commandStatusOf('desktop.clear-sign-ins')?.title).toBe('Clear browser sign-ins')
    expect(machineQueryKinds.get('desktop.sign-in-summary')?.mayAsk).toBeDefined()
  })

  it('loading the data composition defines desktop.act as live control (POD-8123)', async () => {
    await import('./workspace-composition')
    const { machineQueryKinds } = await import('./modules/machine-queries/kinds')
    const act = machineQueryKinds.get('desktop.act')
    expect(act?.kind.control).toBe(true)
    // Asked by server code only: the desktop service checks the person from rows first.
    expect(act?.kind.askedBy).toEqual(['server'])
    expect(act?.mayAsk).toBeUndefined()
  })

  it('loading the data composition defines home.ensure with its end (POD-8117)', async () => {
    await import('./workspace-composition')
    const { machineCommandKinds } = await import('./modules/machine-commands')
    const kind = machineCommandKinds.get('home.ensure')
    expect(kind).toBeDefined()
    // The person's use of the machine is checked again at hand-over; no status record.
    expect(kind?.recheck).toBe('use')
    expect(kind?.status).toBeUndefined()
    expect(machineCommandKinds.endedHandlers('home.ensure')).toHaveLength(1)
  })

  it('loading the data composition defines chatgpt.listen with its end (POD-8189)', async () => {
    await import('./workspace-composition')
    const { machineCommandKinds } = await import('./modules/machine-commands')
    const kind = machineCommandKinds.get('chatgpt.listen')
    expect(kind).toBeDefined()
    // The sign-in attempt is the natural record: no status record, and the owner's use of the
    // machine is checked again at hand-over.
    expect(kind?.recheck).toBe('use')
    expect(kind?.status).toBeUndefined()
    expect(machineCommandKinds.endedHandlers('chatgpt.listen')).toHaveLength(1)
  })
})

/**
 * THE APPROVED MACHINE OPERATIONS (POD-8076): an api process decides and withdraws, the machine
 * process hands over and applies the result, the background worker expires. Each role's entry
 * loads `modules/approvals/machine-operations.ts`, which defines the four kinds and their end
 * handler at module load.
 */
describe('the approved machine operation kinds in every role', () => {
  const OPERATIONS = join(SRC, 'modules/approvals/machine-operations.ts')
  for (const [role, entry] of [
    ['api and machine (the data composition)', 'workspace-composition.ts'],
    ['machine (the live composition)', 'live/live-composition.ts'],
    ['worker', 'background-worker.ts'],
  ] as const) {
    it(`${role}: ${entry} loads them`, () => {
      expect(loads(entry).has(OPERATIONS)).toBe(true)
    })
  }

  it('loading the data composition defines the four kinds, each with its end handler', async () => {
    await import('./workspace-composition')
    const { machineCommandKinds } = await import('./modules/machine-commands')
    for (const kind of [
      'machine.update',
      'machine.channel',
      'machine.stop',
      'machine.set-server',
    ]) {
      expect(machineCommandKinds.get(kind)?.recheck, kind).toBe('use')
      expect(machineCommandKinds.endedHandlers(kind), kind).toHaveLength(1)
    }
  })
})

/**
 * THE BRANCH TRANSFER (POD-8071): an api process starts an issue (the first leg), the machine
 * process applies each leg's report, the background worker expires a leg not handed over; each of
 * them runs the leg's end handler, which creates the next leg or finishes the start. Each role's
 * entry loads `modules/issues/branch-transfer.ts`, which defines the three kinds and their end
 * handlers at module load.
 */
describe('the branch transfer kinds in every role', () => {
  const TRANSFER = join(SRC, 'modules/issues/branch-transfer.ts')
  for (const [role, entry] of [
    ['api and machine (the data composition)', 'workspace-composition.ts'],
    ['machine (the live composition)', 'live/live-composition.ts'],
    ['worker', 'background-worker.ts'],
  ] as const) {
    it(`${role}: ${entry} loads them`, () => {
      expect(loads(entry).has(TRANSFER)).toBe(true)
    })
  }

  it('loading the data composition defines the three kinds, each with its end handler and the pack', async () => {
    await import('./workspace-composition')
    const { machineCommandKinds } = await import('./modules/machine-commands')
    // An agent's own branch (POD-9345) follows the export and the import with a handler of its own.
    for (const [kind, handlers] of [
      ['branch.tips', 1],
      ['branch.export', 2],
      ['branch.import', 2],
    ] as const) {
      expect(machineCommandKinds.get(kind)?.recheck, kind).toBe('use')
      expect(machineCommandKinds.endedHandlers(kind), kind).toHaveLength(handlers)
    }
    expect(machineCommandKinds.get('branch.export')?.files?.out?.bundle).toEqual({
      maxBytes: 64 * 1024 * 1024,
      removeAt: 'flow-end',
    })
    expect(machineCommandKinds.get('branch.import')?.files?.in?.bundle).toMatchObject({
      removeAt: 'flow-end',
    })
  })
})
