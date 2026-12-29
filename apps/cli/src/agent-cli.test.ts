// `podium agent` — cross-harness subagent spawn + bounded await (#237)
// argv shape, flag validation, wire forwarding
// (incl. #285 workflow pass-through), and the never-hangs await renderings.

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { type AgentClient, runAgentCli } from './agent-cli'

/** Every spawn carries the request id its CLI minted (POD-4763). */
const REQUEST_ID = expect.stringMatching(
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
)

function client(over?: Partial<Record<'spawnAgent' | 'awaitAgent', unknown>>) {
  const proc = (result: unknown) => ({ mutate: vi.fn(async () => result) })
  return {
    messages: {
      spawnAgent: proc(
        over?.spawnAgent ?? {
          ok: true,
          sessionId: 'child1',
          issueId: 'iss_a',
          issueSeq: 228,
          cwd: '/wt/a',
          agentId: 'child1',
          harness: 'codex',
          model: 'gpt-5.7',
          effort: 'high',
          machine: 'buildbox',
        },
      ),
      awaitAgent: proc(
        over?.awaitAgent ?? {
          done: false,
          result: 'working',
          snapshot: { sessionId: 'child1', status: 'live', state: 'working' },
        },
      ),
    },
    sessions: {
      status: {
        query: vi.fn(async () => ({
          sessionId: 'child1',
          agentKind: 'codex',
          harness: 'codex',
          status: 'live',
          phase: 'working',
          machine: 'buildbox',
          driverId: 'generic-pty',
          model: 'gpt-5.7',
          effort: 'high',
          contextUsagePercent: 31.4,
          account: 'openai:team',
          error: null,
          draft: false,
          nativeSubagentCount: 0,
          nativeSubagents: [],
          subagents: [],
          issue: null,
          commits: [],
          files: [],
          unackedMessages: 0,
        })),
      },
    },
  } satisfies AgentClient
}

describe('podium agent spawn', () => {
  it('sends a child to the cloud, and to no other machine by name (POD-9344)', async () => {
    const c = client()
    const spawn = ['spawn', '--prompt', 'go', '--new', 'Try it']
    await runAgentCli([...spawn, '--machine', 'cloud', '--size', 'large'], c)
    expect(c.messages.spawnAgent.mutate).toHaveBeenCalledWith(
      expect.objectContaining({ cloud: { size: 'large' } }),
    )
    await expect(runAgentCli([...spawn, '--machine', 'buildbox'], c)).rejects.toThrow(
      '--machine cloud only',
    )
    await expect(runAgentCli([...spawn, '--size', 'large'], c)).rejects.toThrow(
      '--size goes with --machine cloud',
    )
    expect(c.messages.spawnAgent.mutate).toHaveBeenCalledTimes(1)
  })

  it('answers before the child starts: the start line says it waits for its offline machine (POD-8365)', async () => {
    const c = {
      ...client({
        spawnAgent: {
          ok: true,
          sessionId: 'child1',
          issueId: 'iss_a',
          issueSeq: 228,
          cwd: '/wt/a',
          agentId: 'child1',
          harness: 'codex',
          model: 'gpt-5.7',
          effort: 'high',
          machine: 'm_build',
          effectId: 'eff_start',
        },
      }),
      effects: {
        wait: {
          query: vi.fn(async () => ({
            record: {
              id: 'eff_start',
              kind: 'session.launch',
              target: { kind: 'session', id: 'child1' },
              cancelRequested: false,
              createdAt: '2026-12-11T15:00:00.000Z',
              updatedAt: '2026-12-11T15:00:00.000Z',
              revision: 1,
              effect: { status: 'pending' },
            },
            machineOnline: false,
            machineName: 'buildbox',
          })),
        },
        list: { query: vi.fn() },
      },
    }
    const out = await runAgentCli(
      ['spawn', '--issue', '228', '--prompt', 'do it', '--harness', 'codex'],
      c,
    )
    expect(c.effects.wait.query).toHaveBeenCalledWith({ id: 'eff_start', waitMs: 0 })
    expect(out).toContain(
      'start:  Waiting for buildbox (offline) (follow: podium command show eff_start --wait)',
    )
  })

  it('a start that cannot be read still prints how to follow it', async () => {
    const c = {
      ...client({
        spawnAgent: {
          ok: true,
          sessionId: 'child1',
          issueId: 'iss_a',
          issueSeq: 228,
          cwd: '/wt/a',
          agentId: 'child1',
          harness: 'codex',
          model: null,
          effort: null,
          machine: null,
          effectId: 'eff_start',
        },
      }),
      effects: {
        wait: { query: vi.fn(async () => Promise.reject(new Error('gone'))) },
        list: { query: vi.fn() },
      },
    }
    const out = await runAgentCli(['spawn', '--issue', '228', '--prompt', 'do it'], c)
    expect(out).toContain('start:  follow: podium command show eff_start --wait')
  })

  it('status reports the observed runtime and context level', async () => {
    const c = client()
    const out = await runAgentCli(['status', 'child1'], c)
    expect(c.sessions.status.query).toHaveBeenCalledWith({ ref: 'child1' })
    expect(out).toContain(
      'runtime: driver=generic-pty harness=codex model=gpt-5.7 effort=high context=31.4%',
    )
    expect(out).toContain('placement: machine=buildbox account=openai:team')
  })

  it('requires --prompt and one of --issue/--new', async () => {
    const c = client()
    await expect(runAgentCli(['spawn', '--issue', '#228'], c)).rejects.toThrow(/--prompt/)
    await expect(runAgentCli(['spawn', '--prompt', 'x'], c)).rejects.toThrow(/--issue.*--new/)
  })

  it('forwards harness/model/effort/worktree and the #285 workflow metadata verbatim', async () => {
    const c = client()
    const out = await runAgentCli(
      [
        'spawn',
        '--issue',
        '#228',
        '--harness',
        'codex',
        '--prompt',
        'do it',
        '--worktree',
        '--model',
        'gpt-5.2',
        '--effort',
        'high',
        '--workflow-run-id',
        'run_1',
        '--workflow-step-id',
        'step_2',
      ],
      c,
    )
    expect(c.messages.spawnAgent.mutate).toHaveBeenCalledWith({
      requestId: REQUEST_ID,
      issue: '#228',
      harness: 'codex',
      prompt: 'do it',
      worktree: true,
      model: 'gpt-5.2',
      effort: 'high',
      workflowRunId: 'run_1',
      workflowStepId: 'step_2',
    })
    expect(out).toContain('spawned child1 on issue #228')
    expect(out).toContain('harness=codex model=gpt-5.7 effort=high machine=buildbox')
    expect(out).toContain('podium agent await child1')
  })

  it('[POD-2062] shows how much of the per-issue spawn budget is used', async () => {
    const c = client({
      spawnAgent: {
        ok: true,
        sessionId: 'child1',
        issueId: 'iss_a',
        issueSeq: 336,
        cwd: '/wt/a',
        agentId: 'child1',
        harness: 'claude-code',
        model: null,
        effort: null,
        machine: null,
        spawnBudget: { used: 8, limit: 10 },
      },
    })
    const out = await runAgentCli(['spawn', '--issue', '#336', '--prompt', 'research'], c)
    expect(out).toContain('budget: spawn 8/10 today on #336')
    // Operator spawns carry no budget and print no line.
    expect(
      await runAgentCli(['spawn', '--issue', '#228', '--prompt', 'x'], client()),
    ).not.toContain('budget:')
  })

  it('[POD-6107] --profile names an agent profile for the spawn', async () => {
    const c = client()
    await runAgentCli(
      ['spawn', '--issue', '#228', '--prompt', 'review it', '--profile', 'review'],
      c,
    )
    expect(c.messages.spawnAgent.mutate).toHaveBeenCalledWith(
      expect.objectContaining({ issue: '#228', prompt: 'review it', agentProfile: 'review' }),
    )
  })

  it('[POD-6897] --credential names the credential the child runs on, and the help says so', async () => {
    const c = client()
    await runAgentCli(
      ['spawn', '--issue', '#228', '--prompt', 'review it', '--credential', 'Work key'],
      c,
    )
    expect(c.messages.spawnAgent.mutate).toHaveBeenCalledWith(
      expect.objectContaining({ issue: '#228', credential: 'Work key' }),
    )
    await runAgentCli(['spawn', '--issue', '#228', '--prompt', 'x', '--credential', 'none'], c)
    expect(c.messages.spawnAgent.mutate).toHaveBeenLastCalledWith(
      expect.objectContaining({ credential: 'none' }),
    )
    const help = await runAgentCli(['--help'], c)
    expect(help).toContain('[--credential <label | id | none>]')
    expect(help).toContain("for the harness's own login on the machine")
  })

  it('[POD-4763] a spawn that got no answer is repeated under the same request id', async () => {
    const c = client()
    c.messages.spawnAgent.mutate.mockRejectedValueOnce(new Error('agent relay timed out'))
    await expect(
      runAgentCli(['spawn', '--issue', '#228', '--prompt', 'start once'], c),
    ).resolves.toContain('spawned child1')
    const [first, second] = c.messages.spawnAgent.mutate.mock.calls.map(
      (call) => (call as unknown[])[0],
    )
    expect(second).toEqual(first)
    expect(first).toMatchObject({ requestId: REQUEST_ID })
  })

  it('[POD-4778] a task queued as the caller’s message names it and what happens if it fails', async () => {
    const c = client({
      spawnAgent: {
        ok: true,
        sessionId: 'child1',
        issueId: 'iss_a',
        issueSeq: 228,
        cwd: '/wt/a',
        agentId: 'child1',
        harness: 'cursor',
        model: null,
        effort: null,
        machine: 'buildbox',
        promptMessageId: 'msg_task',
      },
    })
    const out = await runAgentCli(['spawn', '--issue', '#228', '--prompt', 'go'], c)
    expect(out).toContain(
      "  task:   msg_task — if it cannot be delivered you will be told at your next turn — 'podium mail status msg_task' shows where it is\n",
    )
    // Launched with the process instead: nothing to follow.
    expect(
      await runAgentCli(['spawn', '--issue', '#228', '--prompt', 'go'], client()),
    ).not.toContain('task:')
  })

  it('--new maps to newTitle (the deliberate issue-create path)', async () => {
    const c = client()
    await runAgentCli(['spawn', '--new', 'follow-up', '--repo', '/repo', '--prompt', 'go'], c)
    expect(c.messages.spawnAgent.mutate).toHaveBeenCalledWith({
      requestId: REQUEST_ID,
      newTitle: 'follow-up',
      repo: '/repo',
      prompt: 'go',
    })
  })

  it('forwards --title as the spawner-prescribed child session name', async () => {
    const c = client()
    await runAgentCli(
      ['spawn', '--issue', '#228', '--prompt', 'go', '--title', 'Spawn placement worker'],
      c,
    )
    expect(c.messages.spawnAgent.mutate).toHaveBeenCalledWith({
      requestId: REQUEST_ID,
      issue: '#228',
      prompt: 'go',
      title: 'Spawn placement worker',
    })
  })

  it('rejects unknown flags', async () => {
    await expect(
      runAgentCli(['spawn', '--issue', '#1', '--prompt', 'x', '--sender', 'me'], client()),
    ).rejects.toThrow(/--sender/)
  })
})

describe('podium agent await (bounded)', () => {
  it('renders "still working" + snapshot instead of hanging', async () => {
    const c = client()
    const out = await runAgentCli(['await', 'child1', '--timeout', '5'], c)
    expect(c.messages.awaitAgent.mutate).toHaveBeenCalledWith({
      sessionId: 'child1',
      timeoutSeconds: 5,
    })
    expect(out).toContain('still working (live/working)')
  })

  it('renders the ack body', async () => {
    const acked = client({
      awaitAgent: {
        done: true,
        result: 'acked',
        ack: { id: 'msg_a', body: 'done: merged' },
        snapshot: { status: 'exited' },
      },
    })
    expect(await runAgentCli(['await', 'child1'], acked)).toContain('acked (msg_a): done: merged')
  })

  it('renders blocked (a request / an error) distinctly', async () => {
    const needsUser = client({
      awaitAgent: {
        done: true,
        result: 'blocked',
        snapshot: {
          status: 'live',
          state: 'blocked',
          need: { kind: 'question', summary: 'which model?' },
        },
      },
    })
    expect(await runAgentCli(['await', 'child1'], needsUser)).toContain(
      'blocked: which model? [live/blocked]',
    )
    const errored = client({
      awaitAgent: {
        done: true,
        result: 'blocked',
        snapshot: {
          status: 'live',
          state: 'error',
          error: { class: 'rate_limit', retryable: true },
        },
      },
    })
    expect(await runAgentCli(['await', 'child1'], errored)).toContain(
      'blocked: child errored — rate_limit (retryable) [live/error]',
    )
  })

  it('never calls a child it knows nothing of done, and says what a waiting one left running', async () => {
    const answers = (result: string, snapshot: object) =>
      runAgentCli(['await', 'child1'], client({ awaitAgent: { done: false, result, snapshot } }))
    expect(await answers('unknown', { status: 'live', state: 'unknown' })).toContain(
      'state unknown (live/unknown)',
    )
    const waitingOn = { agents: 0, commands: 2, timers: 1 }
    expect(await answers('working', { status: 'live', state: 'idle', waitingOn })).toContain(
      'still working: its turn ended and left 2 commands, 1 timer running',
    )
  })

  it('renders done, gone (exited without report), and missing session', async () => {
    const finished = client({
      awaitAgent: {
        done: true,
        result: 'done',
        snapshot: { status: 'live', state: 'idle' },
      },
    })
    expect(await runAgentCli(['await', 'child1'], finished)).toContain('done (live/idle)')
    const exited = client({
      awaitAgent: {
        done: true,
        result: 'gone',
        snapshot: { status: 'exited' },
      },
    })
    expect(await runAgentCli(['await', 'child1'], exited)).toContain(
      'gone (exited without reporting)',
    )
    const missing = client({
      awaitAgent: { done: true, result: 'gone', snapshot: null },
    })
    expect(await runAgentCli(['await', 'child1'], missing)).toContain(
      'gone: session no longer exists',
    )
  })

  it('validates --timeout bounds and requires a session id', async () => {
    const c = client()
    await expect(runAgentCli(['await'], c)).rejects.toThrow(/session id/)
    await expect(runAgentCli(['await', 'x', '--timeout', '999'], c)).rejects.toThrow(/0-300/)
  })
})

// Real-binary smoke (repo norm: argv-shape tests miss real CLI quirks).
const cliEntry = join(__dirname, '../../../scripts/cli.ts')
const hasBun = (() => {
  try {
    execFileSync('bun', ['--version'], { stdio: 'ignore' })
    return existsSync(cliEntry)
  } catch {
    return false
  }
})()

describe.skipIf(process.env.PODIUM_REAL_CLI !== '1' || !hasBun)(
  'podium agent real-binary smoke',
  () => {
    it('renders help without a server', () => {
      const out = execFileSync('bun', [cliEntry, 'agent', '--help'], { encoding: 'utf8' })
      expect(out).toContain('podium agent <command>')
      expect(out).toContain('spawn --prompt')
      expect(out).toContain('await <sessionId>')
    })

    it('fails fast on an unknown agent command', () => {
      expect(() =>
        execFileSync('bun', [cliEntry, 'agent', 'bogus'], { encoding: 'utf8', stdio: 'pipe' }),
      ).toThrow()
    })
  },
)

describe('unknown and misplaced flags on podium agent (POD-3836)', () => {
  const client = {
    messages: { spawnAgent: { mutate: vi.fn() }, awaitAgent: { mutate: vi.fn() } },
    sessions: { status: { query: vi.fn() } },
  } as never

  it('names the nearest declared flag on a spawn typo', async () => {
    await expect(
      runAgentCli(['spawn', '--issue', '#1', '--prompt', 'go', '--modle', 'opus'], client),
    ).rejects.toThrow(/unknown flag --modle \(did you mean --model\?\)/)
  })

  it('refuses a spawn flag on await, where it does nothing', async () => {
    await expect(runAgentCli(['await', 's1', '--prompt', 'go'], client)).rejects.toThrow(
      /unknown flag --prompt/,
    )
  })

  it('refuses a flag on status, which declares none', async () => {
    await expect(runAgentCli(['status', 's1', '--timeout', '5'], client)).rejects.toThrow(
      /unknown flag --timeout/,
    )
  })
})
