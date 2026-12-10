/**
 * The harness actions as machine commands on the daemon (POD-8074): each kind runs its one
 * action, ends itself `failed` `timed-out` past its own limit, takes a cancel only as an install,
 * and declares what a restart does with it. A remove-changes result names files, never content.
 */
import {
  HARNESS_COMMAND_KINDS,
  HarnessCommandResult,
  type HarnessInstallAction,
} from '@podium/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CommandKindDefinition, CommandRunContext } from '../machine-commands/kinds'
import { createCommandKinds, NO_COMMAND_FILES } from '../machine-commands/kinds'
import {
  HARNESS_LONG_LIMIT_MS,
  HARNESS_SHORT_LIMIT_MS,
  harnessCommandKind,
  registerHarnessCommandKinds,
} from './commands'
import { HarnessInstalls } from './service'

vi.mock('../home-edit-service', () => ({
  listHomeEditRecords: () => [],
  removeHomeEditRecords: async () => [
    {
      record: {
        id: 7,
        harness: 'codex',
        file: '/home/person/.codex/config.toml',
        edit: { kind: 'toml-array-entry', path: ['hooks'], value: 'podium-hook' },
        prior: { contents: 'api_key = "SECRET-CONTENT"' },
        serves: 'session-state',
        appliedAt: '2026-12-01T00:00:00.000Z',
      },
      status: 'restored',
    },
    {
      record: {
        id: 8,
        harness: 'codex',
        file: '/home/person/.codex/settings.json',
        edit: { kind: 'json-key', path: ['model'], value: 'SECRET-VALUE' },
        prior: { value: 'SECRET-PRIOR' },
        serves: 'session-state',
        appliedAt: '2026-12-01T00:00:00.000Z',
      },
      status: 'failed',
      reason: 'EACCES',
    },
  ],
}))

const ACTIONS = Object.keys(HARNESS_COMMAND_KINDS) as HarnessInstallAction[]

function context(overrides: Partial<CommandRunContext> = {}): CommandRunContext {
  return {
    commandId: 'effect:eff_1',
    partition: 'harness:m1:codex',
    signal: new AbortController().signal,
    repeated: false,
    ...NO_COMMAND_FILES,
    ...overrides,
  }
}

/** A HarnessInstalls whose every action is a spy. */
function fakeInstalls(overrides: Partial<Record<keyof HarnessInstalls, unknown>> = {}) {
  const done = async () => ({ state: 'succeeded' as const, result: { outcome: 'done' } })
  return {
    install: vi.fn(done),
    check: vi.fn(done),
    back: vi.fn(done),
    setPaused: vi.fn(done),
    takeSettings: vi.fn(done),
    removeChanges: vi.fn(done),
    remove: vi.fn(done),
    removeHome: vi.fn(done),
    installAfterRestart: vi.fn(() => ({ state: 'failed' as const, reason: 'interrupted' })),
    checkAfterRestart: vi.fn(() => ({ state: 'failed' as const, reason: 'interrupted' })),
    removeHomeAfterRestart: vi.fn(() => ({ state: 'failed' as const, reason: 'interrupted' })),
    ...overrides,
  } as unknown as HarnessInstalls & Record<string, ReturnType<typeof vi.fn>>
}

const kindOf = (
  action: HarnessInstallAction,
  installs: HarnessInstalls | undefined,
  limits?: { long: number; short: number },
) =>
  harnessCommandKind(action, {
    installs: () => installs,
    ...(limits ? { limits } : {}),
  }) as CommandKindDefinition<{
    harness: 'codex'
    confirmedConversations?: string[]
  }>

afterEach(() => {
  vi.useRealTimers()
})

describe('harness command kinds', () => {
  it('registers one kind per action, each named in MACHINE_COMMAND_KINDS', () => {
    const kinds = createCommandKinds()
    registerHarnessCommandKinds(kinds, { installs: () => undefined })
    for (const action of ACTIONS) expect(kinds.get(HARNESS_COMMAND_KINDS[action])).toBeDefined()
  })

  it.each(ACTIONS)('%s on a daemon with no harness runtime fails not-available', async (action) => {
    await expect(kindOf(action, undefined).run({ harness: 'codex' }, context())).resolves.toEqual({
      state: 'failed',
      reason: 'not-available',
    })
  })

  it('each kind calls its own action with the body', async () => {
    const installs = fakeInstalls()
    const body = { harness: 'codex' as const, confirmedConversations: ['c1'] }
    for (const action of ACTIONS) await kindOf(action, installs).run(body, context())
    expect(installs.install).toHaveBeenCalledWith(
      'codex',
      expect.objectContaining({ commandId: 'effect:eff_1' }),
    )
    expect(installs.check).toHaveBeenCalledWith('codex', { commandId: 'effect:eff_1' })
    expect(installs.back).toHaveBeenCalledWith('codex')
    expect(installs.setPaused).toHaveBeenNthCalledWith(1, 'codex', true)
    expect(installs.setPaused).toHaveBeenNthCalledWith(2, 'codex', false)
    expect(installs.takeSettings).toHaveBeenCalledWith('codex')
    expect(installs.removeChanges).toHaveBeenCalledWith('codex')
    expect(installs.remove).toHaveBeenCalledWith('codex')
    expect(installs.removeHome).toHaveBeenCalledWith('codex', ['c1'])
  })

  it('declares the restart rule of each kind', () => {
    const rules = Object.fromEntries(
      ACTIONS.map((action) => {
        const rule = kindOf(action, fakeInstalls()).onRestart
        return [action, typeof rule === 'string' ? rule : 'check']
      }),
    )
    expect(rules).toEqual({
      install: 'check',
      check: 'check',
      back: 'unknown',
      pause: 'repeat',
      resume: 'repeat',
      'take-settings': 'repeat',
      'remove-changes': 'repeat',
      remove: 'repeat',
      'remove-home': 'check',
    })
  })

  it('a restart check asks the action what the command left, by its id', async () => {
    const installs = fakeInstalls({
      installAfterRestart: vi.fn(() => ({ state: 'succeeded', result: { version: '1.0.0' } })),
    })
    for (const action of ['install', 'check', 'remove-home'] as const) {
      const rule = kindOf(action, installs).onRestart
      if (typeof rule === 'string') throw new Error(`${action} has no check`)
      await rule.check({ harness: 'codex' }, context({ commandId: 'effect:eff_9' }))
    }
    expect(installs.installAfterRestart).toHaveBeenCalledWith('codex', 'effect:eff_9')
    expect(installs.checkAfterRestart).toHaveBeenCalledWith('codex', 'effect:eff_9')
    expect(installs.removeHomeAfterRestart).toHaveBeenCalledWith('codex')
  })

  it('an install past its limit is stopped and ends failed timed-out', async () => {
    let seen: AbortSignal | undefined
    const installs = fakeInstalls({
      install: vi.fn(
        (_harness: string, run: { signal: AbortSignal }) =>
          new Promise((resolve) => {
            seen = run.signal
            run.signal.addEventListener('abort', () => resolve({ state: 'cancelled' }))
          }),
      ),
    })
    const outcome = await kindOf('install', installs, { long: 20, short: 10 }).run(
      { harness: 'codex' },
      context(),
    )
    expect(outcome).toEqual({ state: 'failed', reason: 'timed-out' })
    expect(seen?.aborted).toBe(true)
  })

  it('an action that never answers ends failed timed-out at its own limit', async () => {
    const installs = fakeInstalls({ back: vi.fn(() => new Promise(() => {})) })
    await expect(
      kindOf('back', installs, { long: 1_000, short: 10 }).run({ harness: 'codex' }, context()),
    ).resolves.toEqual({ state: 'failed', reason: 'timed-out' })
  })

  it('the limits are 30 minutes for an install and a check, 120 s for the rest', () => {
    expect(HARNESS_LONG_LIMIT_MS).toBe(30 * 60_000)
    expect(HARNESS_SHORT_LIMIT_MS).toBe(120_000)
  })

  it("a person's cancel reaches the running install and is reported as cancelled", async () => {
    const cancel = new AbortController()
    const installs = fakeInstalls({
      install: vi.fn(
        (_harness: string, run: { signal: AbortSignal }) =>
          new Promise((resolve) => {
            run.signal.addEventListener('abort', () => resolve({ state: 'cancelled' }))
          }),
      ),
    })
    const pending = kindOf('install', installs).run(
      { harness: 'codex' },
      context({ signal: cancel.signal }),
    )
    cancel.abort()
    await expect(pending).resolves.toEqual({ state: 'cancelled' })
  })
})

describe('results hold no file content (POD-8074 rule 13)', () => {
  it('remove-changes lists each file by path and kind of edit, never its earlier content', async () => {
    const installs = new HarnessInstalls({
      runtime: {
        refresh: async () => {
          throw new Error('not used')
        },
      },
      updater: {
        checkNow: async () => [],
        goBack: async (kind) => ({ outcome: 'not-managed' as const, kind }),
        setPaused: (kind) => ({ outcome: 'set' as const, kind, paused: true }),
      },
      harnessesDir: '/not-written',
      report: () => {},
    })
    const outcome = await installs.removeChanges('codex')
    expect(outcome).toEqual({
      state: 'succeeded',
      result: {
        outcome: 'changes-removed',
        changes: [
          {
            id: 7,
            path: '/home/person/.codex/config.toml',
            kind: 'toml-array-entry',
            status: 'restored',
          },
          {
            id: 8,
            path: '/home/person/.codex/settings.json',
            kind: 'json-key',
            status: 'failed',
            reason: 'EACCES',
          },
        ],
      },
    })
    const text = JSON.stringify(outcome)
    for (const word of ['prior', 'contents', 'SECRET']) expect(text).not.toContain(word)
    expect(HarnessCommandResult.safeParse((outcome as { result: unknown }).result).success).toBe(
      true,
    )
  })

  it('no result shape can carry prior, contents or value', () => {
    const parsed = HarnessCommandResult.parse({
      outcome: 'x',
      prior: { contents: 'k' },
      contents: 'k',
      changes: [{ id: 1, path: '/p', kind: 'owned-file', prior: { contents: 'k' }, value: 'k' }],
    })
    expect(JSON.stringify(parsed)).not.toMatch(/prior|contents|"value"/)
  })
})
