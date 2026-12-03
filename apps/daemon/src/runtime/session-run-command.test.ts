/**
 * MAKING A PARKED SESSION RUN AGAIN, ON THE DAEMON (POD-7680 part A).
 *
 * The `session.run` kind over fake parts: Git answers as the test says, the held sessions are a
 * map with an outcome stream, and the server's start material is a stub. The steps' order, the
 * guard against a second process, the cancel before the start and the restart rule are the
 * kind's; the runner around it is tested in `../machine-commands/machine-commands.test.ts`.
 */
import type { IssueId, SessionId } from '@podium/model'
import type { SessionRunCommandBody, SessionStartMaterialMessage } from '@podium/protocol/daemon'
import { describe, expect, it } from 'vitest'
import type { HeldOutcome } from '../held-sessions'
import type { CommandRunContext } from '../machine-commands/kinds'
import type { SpawnControl } from '../session-observers'
import {
  makeWorkFolder,
  runSessionRun,
  type SessionRunCommandDeps,
  sessionRunCommand,
} from './session-run-command'
import { SessionStartMaterialClient } from './session-start-material'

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
    ...over,
  }
}

interface Fake {
  deps: SessionRunCommandDeps
  calls: string[]
  starts: Spawn[]
  held: Map<string, { state: string; cwd: string }>
  emit(outcome: HeldOutcome): void
  /** What a start does: bind (default), end, or nothing. */
  onStart: 'bind' | 'fail' | 'nothing'
  material: SessionStartMaterialMessage
  git: (op: string, cwd: string, args?: Record<string, string>) => { ok: boolean; output: string }
}

function fake(): Fake {
  const listeners = new Set<(id: SessionId, outcome: HeldOutcome) => void>()
  const f: Fake = {
    calls: [],
    starts: [],
    held: new Map(),
    onStart: 'bind',
    material: { type: 'sessionStartMaterial', requestId: 'r', ok: true, access: SECRET as never },
    git: () => ({ ok: true, output: '' }),
    emit: (outcome) => {
      for (const listener of [...listeners]) listener(SID, outcome)
    },
    deps: undefined as unknown as SessionRunCommandDeps,
  }
  f.deps = {
    holding: (id) => f.held.get(id),
    onOutcome: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    repoOp: async (op, cwd, args) => {
      f.calls.push(
        `git:${op}:${cwd}${args?.branch ? `:${args.branch}` : ''}${args?.startPoint ? `@${args.startPoint}` : ''}`,
      )
      return f.git(op, cwd, args)
    },
    placeConversation: async (request) => {
      f.calls.push(`conversation:${request.toHomeId}:${request.cwd}`)
      return { ok: true, placed: 'copied', droppedReasoning: false }
    },
    startMaterial: async (request) => {
      f.calls.push(`material:${request.cwd}`)
      return f.material
    },
    start: (msg) => {
      f.calls.push('start')
      f.starts.push(msg)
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

const missingFolder = (cwd: string) => ({
  ok: false,
  output: `fatal: cannot change to '${cwd}': No such file or directory`,
})

describe('the session.run kind, on the daemon', () => {
  it('runs the steps in order and starts one process with the material, reporting the folder', async () => {
    const f = fake()
    f.git = (op, cwd) => (op === 'status' ? missingFolder(cwd) : { ok: true, output: '' })
    const outcome = await runSessionRun(
      f.deps,
      body({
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
      `git:status:${PLAN.path}`,
      `git:worktreeAddExisting:/r:${PLAN.branch}`,
      `conversation:default:${PLAN.path}`,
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
      initialPrompt: 'do the task',
      loginHarness: 'codex',
      access: SECRET,
      instructions: [{ source: 'podium:workflow', content: 'rules' }],
    })
    expect(JSON.stringify(outcome)).not.toContain('sk-test-secret')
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

  it('a conversation that cannot be placed is reported, and the start goes on', async () => {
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

describe('the work folder (step a)', () => {
  const run = async (git: Fake['git']) => {
    const f = fake()
    f.git = git
    return { outcome: await makeWorkFolder(f.deps, PLAN), calls: f.calls }
  }

  it('uses a checkout already at the path', async () => {
    const { outcome, calls } = await run(() => ({ ok: true, output: `## ${PLAN.branch}` }))
    expect(outcome).toEqual({
      ok: true,
      folder: { path: PLAN.path, branch: PLAN.branch, created: false },
    })
    expect(calls).toEqual([`git:status:${PLAN.path}`])
  })

  it('makes resume/<branch> from the parent when the branch is gone', async () => {
    const { outcome, calls } = await run((op, cwd, args) => {
      if (op === 'status') return missingFolder(cwd)
      if (op === 'worktreeAddExisting')
        return { ok: false, output: `fatal: invalid reference: ${args?.branch}` }
      return { ok: true, output: '' }
    })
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
    expect(calls.at(-1)).toBe(`git:worktreeAdd:/r:${PLAN.fallback.branch}@refs/heads/dev`)
  })

  it('falls back to HEAD when the parent is gone too', async () => {
    const { outcome, calls } = await run((op, cwd, args) => {
      if (op === 'status') return missingFolder(cwd)
      if (op === 'worktreeAddExisting')
        return { ok: false, output: `fatal: invalid reference: ${args?.branch}` }
      if (args?.startPoint === 'refs/heads/dev') {
        return { ok: false, output: 'fatal: invalid reference: refs/heads/dev' }
      }
      return { ok: true, output: '' }
    })
    expect(outcome).toMatchObject({ ok: true, folder: { branch: PLAN.fallback.branch } })
    expect(calls.at(-1)).toBe(`git:worktreeAdd:/r:${PLAN.fallback.branch}@HEAD`)
  })

  it('attaches a fallback branch an earlier attempt left', async () => {
    const { outcome, calls } = await run((op, cwd, args) => {
      if (op === 'status') return missingFolder(cwd)
      if (op === 'worktreeAddExisting' && args?.branch === PLAN.branch) {
        return { ok: false, output: `fatal: invalid reference: ${PLAN.branch}` }
      }
      if (op === 'worktreeAdd') {
        return {
          ok: false,
          output: `fatal: a branch named '${PLAN.fallback.branch}' already exists`,
        }
      }
      return { ok: true, output: '' }
    })
    expect(outcome).toMatchObject({ ok: true, folder: { branch: PLAN.fallback.branch } })
    expect(calls.at(-1)).toBe(`git:worktreeAddExisting:/r:${PLAN.fallback.branch}`)
  })

  it('fails with Git’s own words for anything else', async () => {
    const { outcome } = await run((op, cwd) =>
      op === 'status'
        ? missingFolder(cwd)
        : { ok: false, output: 'fatal: the branch is checked out elsewhere' },
    )
    expect(outcome).toEqual({
      ok: false,
      reason: 'worktree recreate failed: fatal: the branch is checked out elsewhere',
    })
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
