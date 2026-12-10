// A SIGN-IN'S HOME AS THE MACHINE COMMAND `home.ensure` ON THE DAEMON (POD-8117; credential
// management §10 homes).
//
// `created` is stable: true exactly when the home's marker names THIS attempt, so a second
// delivery and a run again after a restart (`repeat`) answer what the first run answered, and a
// home that was there before is never claimed. It ends itself after 30 s (rule 16).

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { daemonDatabaseIdentity, openMachineCommandStore } from '../db'
import { releaseTestReportStores, testReportStore } from '../fixtures/report-store'
import { HomeRegistry, MADE_FOR_FILE } from '../homes/registry'
import {
  type HomeEnsureContext,
  homeEnsureCommand,
  registerHomeEnsureCommandKind,
} from './home-ensure'
import { type CommandRunContext, createCommandKinds, NO_COMMAND_FILES } from './kinds'
import { MachineCommandRunner } from './runner'

const CRED = 'cred_eeeeeeee-0000-4000-8000-000000000007'
const HOME = `${CRED}:codex`

let root: string

function context(over: Partial<HomeEnsureContext> = {}): HomeEnsureContext {
  return { homes: new HomeRegistry({ root: join(root, 'homes') }), ...over } as HomeEnsureContext
}

const run = (signal = new AbortController().signal): CommandRunContext => ({
  commandId: 'home-ensure:signin_a',
  partition: `home:m:${HOME}`,
  signal,
  repeated: false,
  ...NO_COMMAND_FILES,
})

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'podium-home-ensure-'))
})

afterEach(() => {
  releaseTestReportStores()
  rmSync(root, { recursive: true, force: true })
})

describe('home.ensure', () => {
  it('makes an owner-only home with the attempt marker, and answers created again for the same attempt (acceptance 3)', async () => {
    const kind = homeEnsureCommand({ context: () => context() })
    const body = { attemptId: 'signin_a', homeId: HOME, harness: 'codex' as const }
    const first = await kind.run(body, run())
    const second = await kind.run(body, run())
    expect(first).toEqual({ state: 'succeeded', result: { homeId: HOME, created: true } })
    expect(second).toEqual(first)
    const dir = join(root, 'homes', CRED, 'codex')
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(existsSync(join(dir, MADE_FOR_FILE))).toBe(true)
    // Nothing made aside is left beside the home.
    expect(readdirSync(join(root, 'homes', CRED))).toEqual(['codex'])
  })

  it('answers created false for a home another attempt made, and for one made before markers', async () => {
    const ctx = context()
    const kind = homeEnsureCommand({ context: () => ctx })
    await kind.run({ attemptId: 'signin_a', homeId: HOME, harness: 'codex' }, run())
    expect(
      await kind.run({ attemptId: 'signin_b', homeId: HOME, harness: 'codex' }, run()),
    ).toEqual({ state: 'succeeded', result: { homeId: HOME, created: false } })
    const older = `${CRED}:claude-code`
    mkdirSync(join(root, 'homes', CRED, 'claude-code'), { recursive: true })
    expect(
      await kind.run({ attemptId: 'signin_a', homeId: older, harness: 'claude-code' }, run()),
    ).toEqual({ state: 'succeeded', result: { homeId: older, created: false } })
  })

  it('fails no-homes on a daemon built without homes, and refuses a home id of another harness', async () => {
    const without = homeEnsureCommand({ context: () => context({ homes: undefined }) })
    expect(
      await without.run({ attemptId: 'signin_a', homeId: HOME, harness: 'codex' }, run()),
    ).toMatchObject({ state: 'failed', reason: 'no-homes' })
    const kind = homeEnsureCommand({ context: () => context() })
    expect(
      await kind.run({ attemptId: 'signin_a', homeId: HOME, harness: 'claude-code' }, run()),
    ).toMatchObject({ state: 'failed', reason: 'ensure-failed' })
  })

  it('ends itself after its own limit, timed-out (rule 16, after the hand-over)', async () => {
    vi.useFakeTimers()
    try {
      const homes = { ensure: () => new Promise(() => {}) } as unknown as HomeRegistry
      const kind = homeEnsureCommand({ context: () => context({ homes }) })
      const ended = kind.run({ attemptId: 'signin_a', homeId: HOME, harness: 'codex' }, run())
      let settled = false
      void ended.then(() => {
        settled = true
      })
      await vi.advanceTimersByTimeAsync(29_999)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(await ended).toEqual({ state: 'failed', reason: 'timed-out' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('a cancel ends it cancelled', async () => {
    const stop = new AbortController()
    const homes = { ensure: () => new Promise(() => {}) } as unknown as HomeRegistry
    const kind = homeEnsureCommand({ context: () => context({ homes }) })
    const ended = kind.run(
      { attemptId: 'signin_a', homeId: HOME, harness: 'codex' },
      run(stop.signal),
    )
    stop.abort()
    expect(await ended).toEqual({ state: 'cancelled' })
  })
})

describe('through the runner (acceptance 3)', () => {
  function runner(ctx: HomeEnsureContext) {
    const reports = testReportStore(join(root, 'daemon'))
    const store = openMachineCommandStore(reports.db, reports)
    const kinds = createCommandKinds()
    registerHomeEnsureCommandKind(kinds, { context: () => ctx })
    const make = () =>
      new MachineCommandRunner({
        store,
        kinds,
        databaseId: daemonDatabaseIdentity(reports.db).databaseId,
        send: () => {},
        linked: () => false,
      })
    return { store, make }
  }

  it('delivered twice it runs once and answers created', async () => {
    const { store, make } = runner(context())
    const commands = make()
    const frame = {
      type: 'machineCommand' as const,
      epoch: 0,
      seq: 1,
      after: 0,
      id: 'home-ensure:signin_a',
      kind: 'home.ensure',
      partition: `home:m:${HOME}`,
      body: { attemptId: 'signin_a', homeId: HOME, harness: 'codex' },
    }
    try {
      commands.onCommand(frame)
      commands.onCommand(frame)
      await commands.idle()
      expect(store.get(frame.id)?.state).toBe('succeeded')
      expect(store.get(frame.id)?.result).toEqual({ homeId: HOME, created: true })
    } finally {
      commands.close()
    }
  })

  it('found running at a start after it had made the home, it runs again and still answers created', async () => {
    const ctx = context()
    await (ctx.homes as HomeRegistry).ensure(CRED, 'codex', 'signin_a')
    const { store, make } = runner(ctx)
    const id = 'home-ensure:signin_a'
    store.receive({
      seq: 1,
      after: 0,
      id,
      kind: 'home.ensure',
      partition: `home:m:${HOME}`,
      body: { attemptId: 'signin_a', homeId: HOME, harness: 'codex' },
    })
    store.start(id)
    const commands = make()
    try {
      commands.start()
      await commands.idle()
      expect(store.get(id)?.state).toBe('succeeded')
      expect(store.get(id)?.result).toEqual({ homeId: HOME, created: true })
    } finally {
      commands.close()
    }
  })
})
