// REMOVING A COPIED LOGIN, A HARNESS HOME AND A PERSON'S BROWSER SIGN-INS, AS MACHINE COMMANDS
// ON THE DAEMON (POD-8075; credential management §8 cleanup, §10 homes; POD-7732).
//
// Each kind is run as the runner runs it, and through the runner: delivered twice it runs once,
// and a command found `running` at a start runs again (`repeat`) and ends the same.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fingerprintForLoginIdentity } from '@podium/harness'
import type { DesktopBrowserSummary } from '@podium/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { daemonDatabaseIdentity, openMachineCommandStore } from '../db'
import type { DesktopManager } from '../desktop/manager'
import { releaseTestReportStores, testReportStore } from '../fixtures/report-store'
import { HomeRegistry } from '../homes/registry'
import '../control/desktop-sign-ins'
import { MACHINE_QUERY_KINDS } from '@podium/protocol'
import { machineQueryKinds, type QueryRunContext } from '../machine-queries/kinds'
import { type CommandRunContext, createCommandKinds, NO_COMMAND_FILES } from './kinds'
import {
  desktopClearSignInsCommand,
  homeRemoveCommand,
  loginRemoveCommand,
  type RemovalContext,
  registerRemovalCommandKinds,
} from './removals'
import { MachineCommandRunner } from './runner'

const CRED = 'cred_eeeeeeee-0000-4000-8000-000000000005'
/** Obviously fake logins: an address under `.invalid` and no real token. */
const PERSON_A = 'person-a@example.invalid'
const PERSON_B = 'person-b@example.invalid'

let root: string
let person: string
let stoppedHomes: string[]

function context(over: Partial<RemovalContext> = {}): RemovalContext {
  return {
    homeDir: person,
    homes: new HomeRegistry({
      root: join(root, 'homes'),
      beforeRemove: async (home) => void stoppedHomes.push(home.homeId),
    }),
    ...over,
  } as unknown as RemovalContext
}

const run = (commandId = 'effect:login-remove:x:1'): CommandRunContext => ({
  commandId,
  partition: 'p',
  signal: new AbortController().signal,
  repeated: false,
  ...NO_COMMAND_FILES,
})

/** A Claude Code login in the person's own directory, as propagation leaves it. */
function plantClaudeLogin(email: string): string {
  mkdirSync(join(person, '.claude'), { recursive: true })
  const file = join(person, '.claude', '.credentials.json')
  writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: 'FAKE-not-a-token' } }))
  writeFileSync(
    join(person, '.claude.json'),
    JSON.stringify({ oauthAccount: { emailAddress: email } }),
  )
  return file
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'podium-removal-commands-'))
  person = join(root, 'person')
  mkdirSync(person)
  stoppedHomes = []
})

afterEach(() => {
  releaseTestReportStores()
  rmSync(root, { recursive: true, force: true })
})

describe('login.remove (a login file propagation copied)', () => {
  it('removes the login file when its fingerprint still matches, and only that file', async () => {
    const file = plantClaudeLogin(PERSON_A)
    const kind = loginRemoveCommand({ context: () => context() })
    const outcome = await kind.run(
      { harness: 'claude-code', fingerprint: fingerprintForLoginIdentity(PERSON_A) },
      run(),
    )
    expect(outcome).toEqual({ state: 'succeeded', result: { outcome: 'removed' } })
    expect(existsSync(file)).toBe(false)
    expect(existsSync(join(person, '.claude.json'))).toBe(true)
  })

  it('leaves a login whose fingerprint changed in place, as a success: changed', async () => {
    const file = plantClaudeLogin(PERSON_B)
    const before = readFileSync(file, 'utf8')
    const kind = loginRemoveCommand({ context: () => context() })
    expect(
      await kind.run(
        { harness: 'claude-code', fingerprint: fingerprintForLoginIdentity(PERSON_A) },
        run(),
      ),
    ).toEqual({ state: 'succeeded', result: { outcome: 'changed' } })
    expect(readFileSync(file, 'utf8')).toBe(before)
  })

  it('a file that is not there is absent, a success', async () => {
    const kind = loginRemoveCommand({ context: () => context() })
    expect(await kind.run({ harness: 'codex', fingerprint: 'f'.repeat(64) }, run())).toEqual({
      state: 'succeeded',
      result: { outcome: 'absent' },
    })
  })

  it('never reads a Podium home: a matching login there is not the propagated file', async () => {
    const ctx = context()
    const { home } = await (ctx.homes as HomeRegistry).ensure(CRED, 'claude-code')
    const inHome = join(home.dir, '.credentials.json')
    writeFileSync(inHome, '{"claudeAiOauth":{"accessToken":"FAKE"}}')
    writeFileSync(
      join(home.dir, '.claude.json'),
      JSON.stringify({ oauthAccount: { emailAddress: PERSON_A } }),
    )
    const kind = loginRemoveCommand({ context: () => ctx })
    expect(
      await kind.run(
        { harness: 'claude-code', fingerprint: fingerprintForLoginIdentity(PERSON_A) },
        run(),
      ),
    ).toMatchObject({ state: 'succeeded', result: { outcome: 'absent' } })
    expect(existsSync(inHome)).toBe(true)
  })

  it('a harness with no login file fails with the daemon’s words, its reason a name', async () => {
    const kind = loginRemoveCommand({ context: () => context() })
    const outcome = await kind.run({ harness: 'antigravity', fingerprint: 'fp' }, run())
    expect(outcome).toMatchObject({ state: 'failed', reason: 'remove-failed' })
    expect((outcome as { result: { error: string } }).result.error).toMatch(/login file/)
  })

  it('runs again after a restart: repeat', () => {
    expect(loginRemoveCommand({ context: () => context() }).onRestart).toBe('repeat')
  })
})

describe('home.remove', () => {
  it('stops what runs in the home, then deletes it, and runs no sign-out', async () => {
    const ctx = context()
    const { home } = await (ctx.homes as HomeRegistry).ensure(CRED, 'claude-code')
    writeFileSync(join(home.dir, 'blob'), Buffer.alloc(2048))
    const kind = homeRemoveCommand({ context: () => ctx })
    const outcome = await kind.run({ homeId: home.homeId }, run())
    expect(outcome).toMatchObject({ state: 'succeeded', result: { outcome: 'removed' } })
    const freed = (outcome as { result: { freedBytes: number } }).result.freedBytes
    expect(freed).toBeGreaterThanOrEqual(2048)
    expect(stoppedHomes).toEqual([home.homeId])
    expect(existsSync(home.dir)).toBe(false)
  })

  it('refuses the default home and leaves the person’s directory alone', async () => {
    const file = plantClaudeLogin(PERSON_A)
    const kind = homeRemoveCommand({ context: () => context() })
    const outcome = await kind.run({ homeId: 'default' }, run())
    expect(outcome).toMatchObject({ state: 'failed', reason: 'remove-failed' })
    expect(String((outcome as { result: { error: string } }).result.error)).toMatch(/default/)
    expect(existsSync(file)).toBe(true)
    expect(stoppedHomes).toEqual([])
  })

  it('a home already gone is absent, a success', async () => {
    const kind = homeRemoveCommand({ context: () => context() })
    expect(await kind.run({ homeId: `${CRED}:codex` }, run())).toEqual({
      state: 'succeeded',
      result: { outcome: 'absent' },
    })
  })

  it('a daemon with no homes fails no-homes', async () => {
    const kind = homeRemoveCommand({ context: () => context({ homes: undefined }) })
    expect(await kind.run({ homeId: `${CRED}:codex` }, run())).toMatchObject({
      state: 'failed',
      reason: 'no-homes',
    })
  })
})

describe('desktop.clear-sign-ins', () => {
  const desktops = (browser: DesktopManager['browser']) =>
    ({ browser }) as unknown as DesktopManager

  it('clears the person’s sign-ins and answers the summary after it', async () => {
    const asked: string[] = []
    const kind = desktopClearSignInsCommand({
      context: () =>
        context({
          desktops: desktops(async (who, op) => {
            asked.push(`${who}:${op}`)
            return { state: 'ready', signedInSites: 0 }
          }),
        }),
    })
    expect(await kind.run({ person: 'member-1' }, run())).toEqual({
      state: 'succeeded',
      result: { state: 'ready', signedInSites: 0 },
    })
    expect(asked).toEqual(['member-1:clear'])
  })

  it('a machine with no desktop home component says so, a success', async () => {
    const kind = desktopClearSignInsCommand({ context: () => context() })
    expect(await kind.run({ person: 'member-1' }, run())).toEqual({
      state: 'succeeded',
      result: { state: 'not-installed' },
    })
  })

  it('a failed clear is clear-failed with the words', async () => {
    const kind = desktopClearSignInsCommand({
      context: () =>
        context({
          desktops: desktops(async () => {
            throw new Error('the component refused')
          }),
        }),
    })
    expect(await kind.run({ person: 'member-1' }, run())).toEqual({
      state: 'failed',
      reason: 'clear-failed',
      result: { state: 'ready', error: 'the component refused' },
    })
  })

  it('ends itself after its own limit, timed-out (rule 16, after the hand-over)', async () => {
    vi.useFakeTimers()
    try {
      const kind = desktopClearSignInsCommand({
        context: () =>
          context({ desktops: desktops(() => new Promise<DesktopBrowserSummary>(() => {})) }),
      })
      const ended = kind.run({ person: 'member-1' }, run())
      await vi.advanceTimersByTimeAsync(59_999)
      let settled = false
      void ended.then(() => {
        settled = true
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(settled).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(await ended).toEqual({ state: 'failed', reason: 'timed-out' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('a cancel ends it cancelled', async () => {
    const stop = new AbortController()
    const kind = desktopClearSignInsCommand({
      context: () =>
        context({ desktops: desktops(() => new Promise<DesktopBrowserSummary>(() => {})) }),
    })
    const ended = kind.run({ person: 'member-1' }, { ...run(), signal: stop.signal })
    stop.abort()
    expect(await ended).toEqual({ state: 'cancelled' })
  })

  it('refuses a person key that could name a folder', () => {
    const kind = desktopClearSignInsCommand({ context: () => context() })
    expect(kind.schema.safeParse({ person: '../x' }).success).toBe(false)
  })
})

describe('desktop.sign-in-summary (a machine query)', () => {
  const ask = async (request: { person?: string }, desktops?: DesktopManager) => {
    const handler = machineQueryKinds.get(MACHINE_QUERY_KINDS.desktopSignInSummary.kind)?.handler
    if (!handler) throw new Error('not registered')
    return await handler(request, {
      signal: new AbortController().signal,
      ...(desktops ? { desktops } : {}),
    } as unknown as QueryRunContext)
  }

  it('answers the named person’s count, and not-installed with no desktop component', async () => {
    const asked: string[] = []
    const desktops = {
      browser: async (who: string, op: string) => {
        asked.push(`${who}:${op}`)
        return { state: 'ready', signedInSites: 3 }
      },
    } as unknown as DesktopManager
    expect(await ask({ person: 'member-1' }, desktops)).toEqual({
      state: 'ready',
      signedInSites: 3,
    })
    expect(asked).toEqual(['member-1:summary'])
    expect(await ask({ person: 'member-1' })).toEqual({ state: 'not-installed' })
  })

  it('refuses a request that names no person (the server always names one)', async () => {
    await expect(ask({})).rejects.toMatchObject({ reason: 'forbidden' })
  })
})

describe('through the runner (acceptance 4)', () => {
  function runner(ctx: RemovalContext) {
    const reports = testReportStore(join(root, 'daemon'))
    const store = openMachineCommandStore(reports.db, reports)
    const kinds = createCommandKinds()
    registerRemovalCommandKinds(kinds, { context: () => ctx })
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

  it('a home removal delivered twice runs once and ends removed', async () => {
    const ctx = context()
    const { home } = await (ctx.homes as HomeRegistry).ensure(CRED, 'codex')
    const { store, make } = runner(ctx)
    const commands = make()
    const frame = {
      type: 'machineCommand' as const,
      epoch: 0,
      seq: 1,
      after: 0,
      id: 'effect:home-remove:x:1',
      kind: 'home.remove',
      partition: `home:m:${home.homeId}`,
      body: { homeId: home.homeId },
    }
    try {
      commands.onCommand(frame)
      commands.onCommand(frame)
      await commands.idle()
      expect(store.get(frame.id)?.state).toBe('succeeded')
      expect(store.get(frame.id)?.result).toMatchObject({
        outcome: 'removed',
      })
      expect(stoppedHomes).toEqual([home.homeId])
    } finally {
      commands.close()
    }
  })

  it('a login removal found running at a start runs again and ends the same', async () => {
    const file = plantClaudeLogin(PERSON_A)
    const { store, make } = runner(context())
    const id = 'effect:login-remove:x:1'
    store.receive({
      seq: 1,
      after: 0,
      id,
      kind: 'login.remove',
      partition: 'harness:m:claude-code',
      body: { harness: 'claude-code', fingerprint: fingerprintForLoginIdentity(PERSON_A) },
    })
    store.start(id)
    const commands = make()
    try {
      commands.start()
      await commands.idle()
      expect(store.get(id)?.state).toBe('succeeded')
      expect(existsSync(file)).toBe(false)
    } finally {
      commands.close()
    }
  })

  it('a home removal found running after it had already removed the home ends absent', async () => {
    const ctx = context()
    const { home } = await (ctx.homes as HomeRegistry).ensure(CRED, 'codex')
    await (ctx.homes as HomeRegistry).remove(home.homeId)
    const { store, make } = runner(ctx)
    const id = 'effect:home-remove:x:2'
    store.receive({
      seq: 1,
      after: 0,
      id,
      kind: 'home.remove',
      partition: `home:m:${home.homeId}`,
      body: { homeId: home.homeId },
    })
    store.start(id)
    const commands = make()
    try {
      commands.start()
      await commands.idle()
      expect(store.get(id)?.state).toBe('succeeded')
      expect(store.get(id)?.result).toEqual({ outcome: 'absent' })
    } finally {
      commands.close()
    }
  })
})
