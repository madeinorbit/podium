/**
 * MAKING A PARKED SESSION RUN AGAIN, ON THE DAEMON (POD-7680 part A).
 *
 * The `session.run` kind over fake parts: Git answers as the test says, the held sessions are a
 * map with an outcome stream, and the server's start material is a stub. The steps' order, the
 * guard against a second process, the cancel before the start and the restart rule are the
 * kind's; the runner around it is tested in `../machine-commands/machine-commands.test.ts`.
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IssueId, SessionId } from '@podium/model'
import type {
  HeldSessionBind,
  SessionRunCommandBody,
  SessionStartMaterialMessage,
} from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import type { HeldOutcome } from '../held-sessions'
import { type CommandRunContext, NO_COMMAND_LINK } from '../machine-commands/kinds'
import type { SpawnControl } from '../session-observers'
import {
  makeWorkFolder,
  runSessionRun,
  type SessionRunCommandDeps,
  sessionRunCommand,
  startFolder,
} from './session-run-command'
import { SessionStartMaterialClient } from './session-start-material'
import type { WorkFolderOutcome, WorkFolderPlan } from './work-folder'

const SID = 'sess-run' as SessionId
const SECRET = { kind: 'env', variable: 'API_KEY', secret: 'sk-test-secret' }

type Spawn = SpawnControl

const PLAN = {
  issueId: 'iss_1' as IssueId,
  repoPath: '/r',
  path: '/r/.worktrees/issue-1-x',
  branch: 'issue/1-x',
  fallback: {
    branch: 'resume/issue/1-x',
    path: '/r/.worktrees/resume-issue-1-x',
    startPoints: ['refs/heads/dev', 'HEAD'],
  },
}

function body(
  over: Partial<NonNullable<SessionRunCommandBody['setup']>> = {},
): SessionRunCommandBody {
  return {
    sessionId: SID,
    wish: { origin: 'desired-state', revision: 2 },
    setup: {
      spawn: {
        sessionId: SID,
        agentKind: 'codex',
        cwd: '/old',
        geometry: { cols: 80, rows: 24 },
        resume: { kind: 'codex-thread', value: 'thread-1' },
        binding: {
          transitionId: `relaunch:${SID}:3`,
          machineAccess: 'allowed',
          principal: { kind: 'user', userId: 'u1' },
          relaunch: true,
        },
      },
      credential: { credentialId: 'cred-1', delivery: 'env', homeId: 'default' },
      priorStatus: 'hibernated',
      ...over,
    } as NonNullable<SessionRunCommandBody['setup']>,
  }
}

function context(over: Partial<CommandRunContext> = {}): CommandRunContext {
  return {
    commandId: 'session-run:sess-run:revision:2',
    partition: `session:${SID}`,
    signal: new AbortController().signal,
    repeated: false,
    ...NO_COMMAND_LINK,
    ...over,
  }
}

interface Fake {
  deps: SessionRunCommandDeps
  calls: string[]
  starts: Spawn[]
  held: Map<string, { state: string; cwd: string; bind?: HeldSessionBind }>
  emit(outcome: HeldOutcome): void
  missing(): Promise<void>
  /** What a start does: bind (default), end, or nothing. */
  onStart: 'bind' | 'fail' | 'nothing'
  material: SessionStartMaterialMessage
  /** What the work-folder function answers (POD-8176); a worktree added by default. */
  folder: (plan: WorkFolderPlan) => WorkFolderOutcome
  /** A restart's facts (POD-7759): a turn runs, a process runs, the end is confirmed. */
  turn: boolean
  alive: boolean
  endConfirmed: boolean
  /** The transitions the session's binding recorded (a start records its own). */
  transitions: Set<string>
  /** What is said of the session's conversation; undefined: its file is here (POD-9290). */
  gone?: string
  /** The folders that exist on the machine; absent: every folder does. */
  existing?: Set<string>
}

function fake(): Fake {
  const listeners = new Set<(id: SessionId, outcome: HeldOutcome) => void>()
  let canRetry: ((label: string) => Promise<boolean>) | undefined
  const f: Fake = {
    calls: [],
    starts: [],
    held: new Map(),
    onStart: 'bind',
    material: { type: 'sessionStartMaterial', requestId: 'r', ok: true, access: SECRET as never },
    folder: (plan) => ({ ok: true, workFolder: plan.path, branch: plan.branch, created: true }),
    turn: false,
    alive: false,
    endConfirmed: true,
    transitions: new Set(),
    missing: async () => {
      const retry = await canRetry?.('label')
      f.held.delete(SID)
      if (retry) f.emit({ kind: 'released', retry: true })
      else f.emit({ kind: 'ended', end: { kind: 'recovery-failed', reason: 'session not found' } })
    },
    emit: (outcome) => {
      for (const listener of [...listeners]) listener(SID, outcome)
    },
    deps: undefined as unknown as SessionRunCommandDeps,
  }
  f.deps = {
    holding: (id) => f.held.get(id),
    onMissing: (_id, check) => {
      canRetry = check
      return () => {
        canRetry = undefined
      }
    },
    onOutcome: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    // Every folder exists unless a test says which do (POD-8837).
    startFolder: async (cwd, fallbacks) => {
      if (!f.existing) return cwd
      const existing = f.existing
      return [cwd, ...fallbacks].find((folder) => existing.has(folder)) ?? '/home/person'
    },
    ensureWorkFolder: async (plan) => {
      f.calls.push(
        `folder:${plan.path}:${plan.branch}${plan.create ? `+create@${plan.create.startPoint}` : ''}${plan.mustExist ? `!${plan.mustExist}` : ''}`,
      )
      return f.folder(plan)
    },
    placeConversation: async (request) => {
      f.calls.push(
        `conversation:${request.toHomeId}:${request.cwd}${request.fromAccount ? `:from=${request.fromAccount}` : ''}${request.modelProvider ? `:provider=${request.modelProvider}` : ''}`,
      )
      return { ok: true, placed: 'copied', droppedReasoning: false }
    },
    conversationGone: async () => f.gone,
    inTurn: () => f.turn,
    alive: async () => f.alive,
    release: (id) => {
      f.calls.push('release')
      f.held.delete(id)
    },
    endProcess: async () => {
      f.calls.push('end')
      if (f.endConfirmed) f.alive = false
      return f.endConfirmed
    },
    sawTransition: async (_id, transitionId) => f.transitions.has(transitionId),
    startMaterial: async (request) => {
      f.calls.push(`material:${request.cwd}`)
      return f.material
    },
    start: (msg) => {
      f.calls.push('start')
      f.starts.push(msg)
      if (msg.binding?.transitionId) f.transitions.add(msg.binding.transitionId)
      f.held.set(SID, { state: 'starting', cwd: msg.cwd })
      queueMicrotask(() => {
        if (f.onStart === 'bind') {
          f.held.set(SID, { state: 'running', cwd: msg.cwd })
          f.emit({ kind: 'bound', cwd: msg.cwd })
        } else if (f.onStart === 'fail') {
          f.held.delete(SID)
          f.emit({ kind: 'ended', end: { kind: 'start-failed', message: 'codex: not found' } })
        }
      })
    },
  }
  return f
}

describe('the session.run kind, on the daemon', () => {
  it('runs the steps in order and starts one process with the material, reporting the folder', async () => {
    const f = fake()
    f.deps.waitForSandboxSetup = async (version) => {
      f.calls.push(`setup:${version}`)
    }
    const outcome = await runSessionRun(
      f.deps,
      body({
        sandboxSetupVersion: 4,
        workFolder: PLAN,
        conversation: {
          sessionId: SID,
          agentKind: 'codex',
          resume: { kind: 'codex-thread', value: 'thread-1' },
          toHomeId: 'default',
          account: 'cred-1',
        },
      }),
      context(),
    )
    expect(f.calls).toEqual([
      `folder:${PLAN.path}:${PLAN.branch}!branch`,
      `conversation:default:${PLAN.path}`,
      'setup:4',
      `material:${PLAN.path}`,
      'start',
    ])
    expect(outcome).toEqual({
      state: 'succeeded',
      result: {
        cwd: PLAN.path,
        workFolder: { path: PLAN.path, branch: PLAN.branch, created: true },
        conversation: { placed: 'copied', droppedReasoning: false },
      },
    })
    // The secret reaches the process start, and only it: never the result.
    expect(f.starts).toHaveLength(1)
    expect(f.starts[0]).toMatchObject({ type: 'spawn', cwd: PLAN.path, access: SECRET })
    expect(JSON.stringify(outcome)).not.toContain('sk-test-secret')
  })

  it('a first start runs the same steps: the wish’s prompt and sign-in harness reach the process start (POD-7758)', async () => {
    const f = fake()
    f.material = {
      type: 'sessionStartMaterial',
      requestId: 'r',
      ok: true,
      access: SECRET as never,
      instructions: [{ source: 'podium:workflow', content: 'rules' }],
      projectEnv: { PREVIEW: 'fixture-only' },
      setupNotice: 'Setup failed. See setup.log.',
    }
    const first = body({ priorStatus: undefined })
    const firstStart: SessionRunCommandBody = {
      ...first,
      wish: {
        origin: 'first-start',
        firstStart: {
          binding: first.setup!.spawn.binding!,
          initialPrompt: 'do the task',
          loginHarness: 'codex',
        },
      },
      setup: { ...first.setup!, spawn: { ...first.setup!.spawn, cwd: '/p', resume: undefined } },
    }
    const outcome = await runSessionRun(
      f.deps,
      firstStart,
      context({ commandId: `session-run:${SID}:first-start` }),
    )
    expect(f.calls).toEqual(['material:/p', 'start'])
    expect(outcome).toEqual({ state: 'succeeded', result: { cwd: '/p' } })
    expect(f.starts).toHaveLength(1)
    expect(f.starts[0]).toMatchObject({
      type: 'spawn',
      cwd: '/p',
      env: { PREVIEW: 'fixture-only' },
      initialPrompt: 'Setup failed. See setup.log.\ndo the task',
      loginHarness: 'codex',
      access: SECRET,
      instructions: [{ source: 'podium:workflow', content: 'rules' }],
    })
    expect(JSON.stringify(outcome)).not.toContain('sk-test-secret')
  })

  it('hands the start material’s tool mounts to the process start, never to the result (POD-7776)', async () => {
    const f = fake()
    const mount = {
      name: 'test-tools',
      url: 'http://127.0.0.1:4100/mcp',
      headers: { 'x-podium-mcp-session': 'session-token-canary' },
    }
    f.material = { ...f.material, toolMounts: [mount] }
    const outcome = await runSessionRun(f.deps, body({}), context())
    expect(outcome.state).toBe('succeeded')
    expect(f.starts).toHaveLength(1)
    expect(f.starts[0]).toMatchObject({ type: 'spawn', toolMounts: [mount] })
    expect(JSON.stringify(outcome)).not.toContain('session-token-canary')
  })

  it('reports `already` and starts nothing when the daemon holds the running session', async () => {
    const f = fake()
    f.held.set(SID, { state: 'running', cwd: '/live' })
    expect(await runSessionRun(f.deps, body({ workFolder: PLAN }), context())).toEqual({
      state: 'succeeded',
      result: { already: true, cwd: '/live' },
    })
    expect(f.calls).toEqual([])
  })

  it('restates the agent state when the process that ran before goes on (POD-9448)', async () => {
    // The server set its copy to `unknown` when it handed the run over.
    const setup = () => {
      const f = fake()
      const restated: string[] = []
      const kind = sessionRunCommand({
        ...f.deps,
        restateAgentState: (id) => restated.push(id),
      })
      return { f, kind, restated }
    }
    const wake = setup()
    wake.f.held.set(SID, { state: 'running', cwd: '/live' })
    await wake.kind.run(body(), context())
    expect(wake.restated).toEqual([SID])
    const started = setup()
    await started.kind.run(body(), context())
    expect(started.f.starts).toHaveLength(1)
    expect(started.restated).toEqual([])
  })

  it('restates the held bind when a wake finds the process running (POD-7956)', async () => {
    // The park this wake overtook was cancelled before it ended anything: the server's row reads
    // `starting` and only a bind makes it live again.
    const f = fake()
    const bind = { cmd: 'claude', cwd: '/live', agentKind: 'claude-code' as const, driverId: 'd' }
    f.held.set(SID, { state: 'running', cwd: '/live', bind })
    const restated: unknown[] = []
    f.deps = { ...f.deps, restateBind: (id, facts) => restated.push([id, facts]) }
    expect(await runSessionRun(f.deps, body({ workFolder: PLAN }), context())).toEqual({
      state: 'succeeded',
      result: { already: true, cwd: '/live' },
    })
    expect(restated).toEqual([[SID, bind]])
    expect(f.starts).toEqual([])
  })

  it('starts fresh when a wake raced recovery of a missing terminal before the first turn', async () => {
    const f = fake()
    f.held.set(SID, { state: 'recovering', cwd: '/p' })
    const wake = body()
    delete wake.setup!.spawn.resume
    const running = runSessionRun(f.deps, wake, context())
    await f.missing()
    expect((await running).state).toBe('succeeded')
    expect(f.starts).toHaveLength(1)
    expect(f.starts[0]?.resume).toBeUndefined()
  })

  it('waits for a held start it did not make, and reports its outcome', async () => {
    const f = fake()
    f.held.set(SID, { state: 'starting', cwd: '/p' })
    const running = runSessionRun(f.deps, body(), context())
    f.held.set(SID, { state: 'running', cwd: '/p' })
    f.emit({ kind: 'bound', cwd: '/p' })
    expect(await running).toEqual({ state: 'succeeded', result: { already: true, cwd: '/p' } })
    expect(f.starts).toEqual([])
  })

  it('fails with held: true when the started process ends before it binds', async () => {
    const f = fake()
    f.onStart = 'fail'
    expect(await runSessionRun(f.deps, body(), context())).toEqual({
      state: 'failed',
      reason: 'codex: not found',
      result: { step: 'bound', held: true },
    })
  })

  it('does not spawn until the repository resume on the other partition finishes', async () => {
    const f = fake()
    let requests = 0
    f.deps.startMaterial = async () => {
      expect(f.starts).toHaveLength(0)
      return ++requests === 1
        ? { type: 'sessionStartMaterial', requestId: 'wait', ok: false, projectResumePending: true }
        : f.material
    }
    expect(await runSessionRun(f.deps, body(), context())).toMatchObject({ state: 'succeeded' })
    expect(requests).toBe(2)
    expect(f.starts).toHaveLength(1)
  })

  it('ends a start material refusal at its step, with the server’s reason, starting nothing', async () => {
    const f = fake()
    f.material = {
      type: 'sessionStartMaterial',
      requestId: 'r',
      ok: false,
      reason: 'the credential needs attention',
    }
    expect(await runSessionRun(f.deps, body(), context())).toEqual({
      state: 'failed',
      reason: 'the credential needs attention',
      result: { step: 'start-material' },
    })
    expect(f.starts).toEqual([])
  })

  it('a cancel before the process start ends the run cancelled, starting nothing', async () => {
    const f = fake()
    const abort = new AbortController()
    f.deps.startMaterial = async () => {
      abort.abort()
      return f.material
    }
    expect(await runSessionRun(f.deps, body(), context({ signal: abort.signal }))).toEqual({
      state: 'cancelled',
      reason: 'cancelled before the start step',
    })
    expect(f.starts).toEqual([])
  })

  it('a conversation that cannot be placed is reported, and the start goes on (a switched session’s wake too)', async () => {
    const f = fake()
    f.deps.placeConversation = async () => ({ ok: false, error: 'no such conversation' })
    const outcome = await runSessionRun(
      f.deps,
      body({
        conversation: {
          sessionId: SID,
          agentKind: 'codex',
          resume: { kind: 'codex-thread', value: 'thread-1' },
          toHomeId: 'default',
          account: 'none',
          // A switch saved on the stopped session (POD-8118): a wake still goes on.
          fromAccount: 'cred-a',
        },
      }),
      context(),
    )
    expect(outcome).toMatchObject({
      state: 'succeeded',
      result: { conversation: { error: 'no such conversation' } },
    })
    expect(f.starts).toHaveLength(1)
  })

  it('a wake whose conversation is gone ends with the harness’s words, before anything is done (POD-9290)', async () => {
    const f = fake()
    f.gone = 'The file of this chat is gone.'
    expect(await runSessionRun(f.deps, body({ workFolder: PLAN }), context())).toEqual({
      state: 'failed',
      reason: 'The file of this chat is gone.',
      result: { step: 'conversation' },
    })
    expect(f.calls).toEqual([])
    expect(f.starts).toEqual([])
    // One that runs here is reported as such: it needs no file.
    f.held.set(SID, { state: 'running', cwd: '/old' })
    expect(await runSessionRun(f.deps, body(), context())).toMatchObject({ state: 'succeeded' })
  })

  it('a look for the conversation that fails does not stop the start', async () => {
    const f = fake()
    f.deps.conversationGone = async () => {
      throw new Error('EMFILE')
    }
    expect(await runSessionRun(f.deps, body(), context())).toMatchObject({ state: 'succeeded' })
    expect(f.starts).toHaveLength(1)
  })

  it('an attach-only run for a session this daemon does not hold fails, starting nothing', async () => {
    const f = fake()
    expect(await runSessionRun(f.deps, body({ attachOnly: true }), context())).toMatchObject({
      state: 'failed',
      result: { step: 'start' },
    })
    expect(f.starts).toEqual([])
  })

  describe('after a daemon restart (`check`)', () => {
    it('waits for its own recovery of a held session, never reporting unknown', async () => {
      const f = fake()
      f.held.set(SID, { state: 'recovering', cwd: '/p' })
      const rule = sessionRunCommand(f.deps).onRestart
      if (typeof rule !== 'object') throw new Error('a check rule')
      const checking = rule.check(body(), context({ repeated: true }))
      f.held.set(SID, { state: 'running', cwd: '/p' })
      f.emit({ kind: 'bound', cwd: '/p' })
      expect(await checking).toEqual({ state: 'succeeded', result: { already: true, cwd: '/p' } })
      expect(f.starts).toEqual([])
    })

    it('runs from the top when the daemon does not hold the session', async () => {
      const f = fake()
      const rule = sessionRunCommand(f.deps).onRestart
      if (typeof rule !== 'object') throw new Error('a check rule')
      expect(await rule.check(body(), context({ repeated: true }))).toMatchObject({
        state: 'succeeded',
      })
      expect(f.starts).toHaveLength(1)
    })

    it('a first start killed after its process started starts no second process (POD-7758)', async () => {
      const f = fake()
      const first = body({ priorStatus: undefined })
      const firstStart: SessionRunCommandBody = {
        ...first,
        wish: {
          origin: 'first-start',
          firstStart: { binding: first.setup!.spawn.binding!, initialPrompt: 'do the task' },
        },
      }
      const commandId = `session-run:${SID}:first-start`
      // The restarted daemon recovers the process it had started, under its label.
      f.held.set(SID, { state: 'recovering', cwd: '/p' })
      const rule = sessionRunCommand(f.deps).onRestart
      if (typeof rule !== 'object') throw new Error('a check rule')
      const checking = rule.check(firstStart, context({ commandId, repeated: true }))
      f.held.set(SID, { state: 'running', cwd: '/p' })
      f.emit({ kind: 'bound', cwd: '/p' })
      expect(await checking).toEqual({ state: 'succeeded', result: { already: true, cwd: '/p' } })
      expect(f.starts).toEqual([])
      expect(f.calls).toEqual([])
    })

    // Live, 2026-12-29: a sandbox woke, began this start and replaced its daemon five seconds later.
    it.each([
      ['a wake cut off before its process ran starts it, once', {}, 'succeeded', 1],
      [
        'a wake before its first conversation also continues',
        { fresh: true, seen: true },
        'succeeded',
        1,
      ],
      ['a process that still runs is left alone', { alive: true }, 'failed', 0],
      ['a process probe that timed out proves nothing', { timeout: true }, 'failed', 0],
      ['a first start its binding never saw starts, once', { first: true }, 'succeeded', 1],
      [
        'a first prompt its program may have had is not given twice',
        { first: true, seen: true },
        'failed',
        0,
      ],
    ] as const)('%s', async (_name, given, state, starts) => {
      const facts: {
        alive?: boolean
        first?: boolean
        seen?: boolean
        fresh?: boolean
        timeout?: boolean
      } = given
      const f = fake()
      const order = body(facts.first ? { priorStatus: undefined } : {})
      if (!order.setup?.spawn.binding) throw new Error('expected a binding')
      const binding = order.setup.spawn.binding
      if (facts.first || facts.fresh) delete order.setup.spawn.resume
      if (facts.first) {
        order.wish = {
          origin: 'first-start',
          firstStart: { binding, initialPrompt: 'do the task' },
        }
      }
      if (facts.seen) f.transitions.add(binding.transitionId)
      f.alive = facts.alive ?? false
      if (facts.timeout) {
        f.deps.alive = async () => {
          throw new Error('timeout')
        }
      }
      f.held.set(SID, { state: 'recovering', cwd: '/p' })
      const rule = sessionRunCommand(f.deps).onRestart
      if (typeof rule !== 'object') throw new Error('a check rule')
      const checking = rule.check(order, context({ repeated: true }))
      await f.missing()
      expect(await checking).toMatchObject({
        state,
        ...(state === 'failed' ? { reason: 'session not found' } : {}),
      })
      expect(f.starts).toHaveLength(starts)
    })

    it('reports a held recovery that failed as failed with held: true', async () => {
      const f = fake()
      f.held.set(SID, { state: 'recovering', cwd: '/p' })
      const rule = sessionRunCommand(f.deps).onRestart
      if (typeof rule !== 'object') throw new Error('a check rule')
      const checking = rule.check(body(), context({ repeated: true }))
      f.held.delete(SID)
      f.emit({ kind: 'ended', end: { kind: 'recovery-failed', reason: 'no process' } })
      expect(await checking).toEqual({
        state: 'failed',
        reason: 'no process',
        result: { step: 'bound', held: true, already: true },
      })
    })
  })
})

/** A restart's body (POD-7759): a live session, its start its command's own transition. */
const RESTART_ID = `session-run:${SID}:restart-1`
function restartBody(
  over: Partial<NonNullable<SessionRunCommandBody['setup']>> = {},
): SessionRunCommandBody {
  const base = body({ priorStatus: 'live', ...over })
  return {
    ...base,
    wish: { origin: 'request', replace: true },
    setup: {
      ...base.setup!,
      spawn: {
        ...base.setup!.spawn,
        durableLabel: 'podium-sess-run',
        binding: { ...base.setup!.spawn.binding!, transitionId: `restart:${RESTART_ID}` },
      },
    },
  }
}
const SWITCH_CONVERSATION = {
  sessionId: SID,
  agentKind: 'codex' as const,
  resume: { kind: 'codex-thread' as const, value: 'thread-1' },
  toHomeId: 'home-b',
  account: 'cred-b',
  fromAccount: 'cred-a',
  modelProvider: 'podium_chatgpt_plan',
}

/** The old process: held, running, alive. */
function oldProcess(f: Fake): void {
  f.held.set(SID, { state: 'running', cwd: '/old' })
  f.alive = true
}

describe('a restart (POD-7759), on the daemon', () => {
  it('1: stops the old process, places the conversation, starts once; the result says oldStopped', async () => {
    const f = fake()
    oldProcess(f)
    const outcome = await runSessionRun(
      f.deps,
      restartBody({ conversation: SWITCH_CONVERSATION }),
      context({ commandId: RESTART_ID }),
    )
    // 2: the placement got the account the conversation leaves and the provider to record.
    expect(f.calls).toEqual([
      'release',
      'end',
      'conversation:home-b:/old:from=cred-a:provider=podium_chatgpt_plan',
      'material:/old',
      'start',
    ])
    expect(outcome).toEqual({
      state: 'succeeded',
      result: {
        cwd: '/old',
        oldStopped: true,
        conversation: { placed: 'copied', droppedReasoning: false },
      },
    })
    expect(f.starts).toHaveLength(1)
    expect(f.starts[0]?.binding?.transitionId).toBe(`restart:${RESTART_ID}`)
  })

  it('5: a turn running ends it in-turn and touches nothing', async () => {
    const f = fake()
    oldProcess(f)
    f.turn = true
    expect(await runSessionRun(f.deps, restartBody(), context())).toEqual({
      state: 'failed',
      reason: 'in-turn',
      result: { oldStopped: false, step: 'stop' },
    })
    expect(f.calls).toEqual([])
    expect(f.held.get(SID)).toEqual({ state: 'running', cwd: '/old' })
  })

  it('leaves the old process running when its conversation is gone, a switch too (POD-9290)', async () => {
    for (const setup of [{}, { conversation: SWITCH_CONVERSATION }]) {
      const f = fake()
      oldProcess(f)
      f.gone = 'The file of this chat is gone.'
      expect(await runSessionRun(f.deps, restartBody(setup), context())).toEqual({
        state: 'failed',
        reason: 'The file of this chat is gone.',
        result: { oldStopped: false, step: 'conversation' },
      })
      expect(f.calls).toEqual([])
      expect(f.held.get(SID)).toEqual({ state: 'running', cwd: '/old' })
    }
    // With no process left there is nothing to protect, and the server is told so.
    const ended = fake()
    ended.gone = 'The file of this chat is gone.'
    expect(await runSessionRun(ended.deps, restartBody(), context())).toMatchObject({
      state: 'failed',
      result: { oldStopped: true, step: 'conversation' },
    })
  })

  it('7: a switch’s conversation that cannot be placed ends it failed after the stop, starting nothing', async () => {
    const f = fake()
    oldProcess(f)
    f.deps.placeConversation = async () => ({ ok: false, error: 'not-found' })
    const outcome = await runSessionRun(
      f.deps,
      restartBody({ conversation: SWITCH_CONVERSATION }),
      context(),
    )
    expect(outcome).toEqual({
      state: 'failed',
      reason: 'its conversation could not be placed: not-found',
      result: { oldStopped: true, conversation: { error: 'not-found' }, step: 'conversation' },
    })
    expect(f.calls).toEqual(['release', 'end'])
    expect(f.starts).toEqual([])
  })

  it('a renewal with no process running has nothing to stop, and starts once', async () => {
    const f = fake()
    expect(await runSessionRun(f.deps, restartBody(), context())).toMatchObject({
      state: 'succeeded',
      result: { oldStopped: true },
    })
    expect(f.calls).toEqual(['material:/old', 'start'])
  })

  it('an end that is not confirmed fails the stop, saying the old process was let go of', async () => {
    const f = fake()
    oldProcess(f)
    f.endConfirmed = false
    expect(await runSessionRun(f.deps, restartBody(), context())).toMatchObject({
      state: 'failed',
      result: { oldStopped: true, step: 'stop' },
    })
    expect(f.starts).toEqual([])
  })

  it('a cancel before the stop ends it cancelled; one after the stop does not keep the start', async () => {
    const before = fake()
    oldProcess(before)
    const early = new AbortController()
    early.abort()
    expect(
      await runSessionRun(before.deps, restartBody(), context({ signal: early.signal })),
    ).toMatchObject({ state: 'cancelled' })
    expect(before.calls).toEqual([])

    const after = fake()
    oldProcess(after)
    const late = new AbortController()
    const end = after.deps.endProcess
    after.deps.endProcess = async (id, label) => {
      late.abort()
      return await end(id, label)
    }
    expect(
      await runSessionRun(after.deps, restartBody(), context({ signal: late.signal })),
    ).toMatchObject({ state: 'succeeded', result: { oldStopped: true } })
    expect(after.starts).toHaveLength(1)
  })

  it('11: the link drops after the stop and before the start material: it waits, then starts', async () => {
    vi.useFakeTimers()
    try {
      const f = fake()
      oldProcess(f)
      let up = false
      const sent: unknown[] = []
      const client = new SessionStartMaterialClient({
        send: (m) => {
          if (!up) throw new Error('no link')
          sent.push(m)
        },
        newId: () => 'q-restart',
      })
      f.deps.startMaterial = async (request, signal) => await client.fetch(request, signal)
      const running = runSessionRun(f.deps, restartBody(), context())
      let ended = false
      void running.then(() => {
        ended = true
      })
      // Down for a day: longer than any constant on the path. Nothing ends the wait.
      await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
      expect(ended).toBe(false)
      expect(f.calls).toEqual(['release', 'end'])
      up = true
      client.linkUp()
      expect(sent).toHaveLength(1)
      client.answer({ type: 'sessionStartMaterial', requestId: 'q-restart', ok: true })
      expect(await running).toMatchObject({ state: 'succeeded', result: { oldStopped: true } })
      expect(f.starts).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  describe('after a daemon restart (`check`)', () => {
    const check = (f: Fake, b: SessionRunCommandBody) => {
      const rule = sessionRunCommand(f.deps).onRestart
      if (typeof rule !== 'object') throw new Error('a check rule')
      return rule.check(b, context({ commandId: RESTART_ID, repeated: true }))
    }

    it('13: killed before the stop: runs from the top, stopping the old process; one process at the end', async () => {
      const f = fake()
      // The daemon recovered the OLD process: held and running, but its binding never saw this
      // command's start.
      oldProcess(f)
      expect(await check(f, restartBody())).toMatchObject({
        state: 'succeeded',
        result: { oldStopped: true },
      })
      expect(f.calls).toEqual(['release', 'end', 'material:/old', 'start'])
      expect(f.starts).toHaveLength(1)
    })

    it('14: killed after the new process started: no second process, succeeded', async () => {
      const f = fake()
      f.transitions.add(`restart:${RESTART_ID}`)
      f.held.set(SID, { state: 'running', cwd: '/old' })
      f.alive = true
      expect(await check(f, restartBody())).toEqual({
        state: 'succeeded',
        result: { oldStopped: true, already: true, cwd: '/old' },
      })
      expect(f.calls).toEqual([])
      expect(f.starts).toEqual([])
    })

    it('15: killed between the stop and the start: from the top, nothing to stop, one start', async () => {
      const f = fake()
      expect(await check(f, restartBody())).toMatchObject({
        state: 'succeeded',
        result: { oldStopped: true },
      })
      expect(f.calls).toEqual(['material:/old', 'start'])
      expect(f.starts).toHaveLength(1)
    })
  })
})

describe('a session whose folder is gone (POD-8837)', () => {
  it('starts in the first fallback that exists and reports it as the run’s folder', async () => {
    const f = fake()
    f.existing = new Set(['/repo'])
    const outcome = await runSessionRun(
      f.deps,
      body({ fallbackFolders: ['/repo/.worktrees/gone', '/repo'] }),
      context(),
    )
    expect(f.calls).toEqual(['material:/repo', 'start'])
    expect(f.starts[0]).toMatchObject({ cwd: '/repo' })
    expect(outcome).toEqual({ state: 'succeeded', result: { cwd: '/repo' } })
  })

  it('starts in the home folder when no fallback exists', async () => {
    const f = fake()
    f.existing = new Set()
    const outcome = await runSessionRun(f.deps, body({ fallbackFolders: ['/gone'] }), context())
    expect(f.starts[0]).toMatchObject({ cwd: '/home/person' })
    expect(outcome).toEqual({ state: 'succeeded', result: { cwd: '/home/person' } })
  })

  it('keeps a folder that exists', async () => {
    const f = fake()
    f.existing = new Set(['/old', '/repo'])
    await runSessionRun(f.deps, body({ fallbackFolders: ['/repo'] }), context())
    expect(f.starts[0]).toMatchObject({ cwd: '/old' })
  })

  it('startFolder checks the disk: the folder, then each fallback, then home', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pod-8837-'))
    try {
      const gone = join(dir, 'gone')
      expect(await startFolder(dir, [])).toBe(dir)
      expect(await startFolder(gone, [join(dir, 'also-gone'), dir])).toBe(dir)
      expect(await startFolder(gone, [])).toBe(homedir())
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('the work folder (step a), over the work-folder function (POD-8176)', () => {
  const missing = (plan: WorkFolderPlan, reason: 'missing-branch' | 'missing-parent-branch') =>
    ({
      ok: false,
      reason,
      message: `${reason} ${plan.branch}`,
      detail: { branch: plan.branch },
    }) as const

  const run = async (folder: Fake['folder']) => {
    const f = fake()
    f.folder = folder
    return { outcome: await makeWorkFolder(f.deps, PLAN), calls: f.calls }
  }

  it('asks for the issue’s worktree on its branch, which must exist', async () => {
    const { outcome, calls } = await run((plan) => ({
      ok: true,
      workFolder: plan.path,
      branch: plan.branch,
      created: false,
    }))
    expect(outcome).toEqual({
      ok: true,
      folder: { path: PLAN.path, branch: PLAN.branch, created: false },
    })
    expect(calls).toEqual([`folder:${PLAN.path}:${PLAN.branch}!branch`])
  })

  it('makes resume/<branch> from the parent when the branch is gone', async () => {
    const { outcome, calls } = await run((plan) =>
      plan.branch === PLAN.branch
        ? missing(plan, 'missing-branch')
        : { ok: true, workFolder: plan.path, branch: plan.branch, created: true },
    )
    expect(outcome).toEqual({
      ok: true,
      folder: {
        path: PLAN.fallback.path,
        branch: PLAN.fallback.branch,
        created: true,
        requestedBranch: PLAN.branch,
        fallbackReason: `Branch '${PLAN.branch}' was unavailable`,
      },
    })
    expect(calls.at(-1)).toBe(
      `folder:${PLAN.fallback.path}:${PLAN.fallback.branch}+create@refs/heads/dev`,
    )
  })

  it('falls back to HEAD when the parent is gone too', async () => {
    const { outcome, calls } = await run((plan) => {
      if (plan.branch === PLAN.branch) return missing(plan, 'missing-branch')
      if (plan.create?.startPoint === 'refs/heads/dev')
        return missing(plan, 'missing-parent-branch')
      return { ok: true, workFolder: plan.path, branch: plan.branch, created: true }
    })
    expect(outcome).toMatchObject({ ok: true, folder: { branch: PLAN.fallback.branch } })
    expect(calls.at(-1)).toBe(`folder:${PLAN.fallback.path}:${PLAN.fallback.branch}+create@HEAD`)
  })

  it('no start point exists: missing-parent-branch, naming the start points', async () => {
    const { outcome } = await run((plan) =>
      plan.branch === PLAN.branch
        ? missing(plan, 'missing-branch')
        : missing(plan, 'missing-parent-branch'),
    )
    expect(outcome).toMatchObject({
      ok: false,
      reason: 'missing-parent-branch',
      detail: { branch: PLAN.branch, startPoints: PLAN.fallback.startPoints },
    })
  })

  it('any other failure ends the step with its reason, trying no fallback', async () => {
    const { outcome, calls } = await run((plan) => ({
      ok: false,
      reason: 'path-in-use',
      message: `${plan.path} is a worktree on issue/8-other, not ${plan.branch}`,
      detail: { path: plan.path, foundBranch: 'issue/8-other' },
    }))
    expect(outcome).toMatchObject({ ok: false, reason: 'path-in-use' })
    expect(calls).toHaveLength(1)
  })

  it('a failed work folder ends the run failed at its step, with the reason and detail in the result', async () => {
    const f = fake()
    f.folder = (plan) => ({
      ok: false,
      reason: 'path-in-use',
      message: `${plan.path} is a worktree on issue/8-other, not ${plan.branch}`,
      detail: { path: plan.path, branch: plan.branch, foundBranch: 'issue/8-other' },
    })
    expect(await runSessionRun(f.deps, body({ workFolder: PLAN }), context())).toEqual({
      state: 'failed',
      reason: `${PLAN.path} is a worktree on issue/8-other, not ${PLAN.branch}`,
      result: {
        step: 'work-folder',
        reason: 'path-in-use',
        detail: { path: PLAN.path, branch: PLAN.branch, foundBranch: 'issue/8-other' },
      },
    })
    expect(f.starts).toEqual([])
  })
})

describe('the start material client', () => {
  const request = { commandId: 'c1', sessionId: SID, cwd: '/p' }

  it('asks once, and again on every new link until it is answered', async () => {
    const sent: unknown[] = []
    const client = new SessionStartMaterialClient({ send: (m) => sent.push(m), newId: () => 'q1' })
    const answer = client.fetch(request)
    expect(sent).toHaveLength(1)
    // The link dropped before the answer: the next link asks again.
    client.linkUp()
    expect(sent).toHaveLength(2)
    expect(sent[1]).toEqual(sent[0])
    client.answer({ type: 'sessionStartMaterial', requestId: 'q1', ok: true })
    expect(await answer).toMatchObject({ ok: true })
    client.linkUp()
    expect(sent).toHaveLength(2)
    expect(client.waiting).toBe(0)
  })

  it('a send that throws (no link) is asked again at the next link', async () => {
    let up = false
    const sent: unknown[] = []
    const client = new SessionStartMaterialClient({
      send: (m) => {
        if (!up) throw new Error('no link')
        sent.push(m)
      },
      newId: () => 'q2',
    })
    const answer = client.fetch(request)
    up = true
    client.linkUp()
    expect(sent).toHaveLength(1)
    client.answer({ type: 'sessionStartMaterial', requestId: 'q2', ok: false, reason: 'gone' })
    expect(await answer).toMatchObject({ ok: false, reason: 'gone' })
  })

  it('a cancel stops the wait and forgets the question', async () => {
    const abort = new AbortController()
    const client = new SessionStartMaterialClient({ send: () => {}, newId: () => 'q3' })
    const answer = client.fetch(request, abort.signal)
    abort.abort()
    await expect(answer).rejects.toThrow('the start was cancelled')
    expect(client.waiting).toBe(0)
  })
})
