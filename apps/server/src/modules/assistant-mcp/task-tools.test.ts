/**
 * POD-6315 acceptance: the assistant's task tools, called through the MCP
 * route with the official SDK client and a token from the test issuer, over
 * the real store, issue service, command dispatcher, connection service and
 * interaction aggregate (test-support.ts).
 *
 * "What Podium shows" is read back as the person reads it: the operator's
 * `issues.deck` of the home issue, over the same dispatcher.
 */

import { readFileSync } from 'node:fs'
import {
  asSessionId,
  type IssueDeck,
  type IssueDeckNode,
  type IssueId,
  type SessionMeta,
  TASK_WORDS,
  type TaskWord,
} from '@podium/model'
import { describe, expect, it } from 'vitest'
import type { IssueCaller } from '../issues/command-ctx'
import {
  literal,
  oneLine,
  quoted,
  RETRY_WINDOW_MS,
  startMutationId,
  TASK_TOOLS,
} from './task-tools'
import {
  assistantMcpHarness,
  expectHostileContained,
  HOSTILE,
  mcpClient,
  TEST_ORIGIN,
} from './test-support'

type Result = {
  isError?: boolean
  content?: Array<{ type: string; text?: string }>
  structuredContent?: Record<string, any>
}

async function setup() {
  const h = await assistantMcpHarness({ tools: TASK_TOOLS })
  await h.store.repos.addRepo('/r2', h.store.hostMachineId)
  const token = await h.self.mint(h.admin)
  const client = await mcpClient(h.fetch, token, 'legacy')
  const [connection] = await h.connections.listForMember(h.admin)
  if (!connection) throw new Error('the first call made no connection')
  const home = connection.homeIssueId
  const operator: IssueCaller = {
    capability: { role: 'admin', scope: { kind: 'all' }, actorUser: h.admin, onBehalfOf: h.admin },
  }
  /** One issue command as the person (scope 'all'): what Podium shows them. */
  const op = async (proc: string, input: unknown): Promise<any> =>
    await h.issueCommands.dispatch(operator, 'issues', proc, input)
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<Result> =>
    (await client.callTool({ name, arguments: args })) as Result
  const ok = async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
    const result = await call(name, args)
    if (result.isError) throw new Error(`${name} failed: ${result.content?.[0]?.text}`)
    expect(result.content?.[0]?.text).toBeTruthy()
    return result.structuredContent
  }
  const refused = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const result = await call(name, args)
    expect(result.isError).toBe(true)
    return result.content?.[0]?.text ?? ''
  }
  /** The person's deck of the home issue: every node with its depth. */
  const personDeck = async (): Promise<IssueDeck> => (await op('deck', { id: home })) as IssueDeck
  const deckNode = async (id: string): Promise<IssueDeckNode> => {
    const deck = await personDeck()
    const all = [...flatten(deck.root), ...deck.proposals.flatMap(flatten)]
    const node = all.find((n) => n.id === id)
    if (!node) throw new Error(`${id} is not on the home issue's deck`)
    return node
  }
  /** A session on `issueId` in the fleet the deck and `get` read. */
  const seat = (id: string, issueId: string, patch: Partial<SessionMeta> = {}): SessionMeta => {
    const session: SessionMeta = {
      sessionId: asSessionId(id),
      issueId: issueId as IssueId,
      agentKind: 'claude-code',
      title: id,
      cwd: '/r',
      machineId: h.store.hostMachineId,
      status: 'live',
      controllerId: null,
      geometry: { cols: 80, rows: 24 },
      epoch: 0,
      clientCount: 0,
      createdAt: '2026-11-03T00:00:00Z',
      lastActiveAt: '2026-11-03T00:00:00Z',
      origin: { kind: 'spawn' },
      archived: false,
      ...patch,
    }
    h.fleet.push(session)
    return session
  }
  /** Start a task and return its ref and id. */
  const start = async (args: Record<string, unknown> = {}) => {
    const line = await ok('start_task', { repo: '/r', instructions: 'Add a dark mode.', ...args })
    const id = (await op('get', { id: line.task })).id as string
    return { ...line, id }
  }
  return {
    ...h,
    client,
    connection,
    home,
    op,
    call,
    ok,
    refused,
    personDeck,
    deckNode,
    seat,
    start,
  }
}

const flatten = (node: IssueDeckNode): IssueDeckNode[] => [node, ...node.children.flatMap(flatten)]

describe('start_task is idempotent (acceptance 1)', () => {
  it('called twice with the same requestId creates one issue and returns the same ref both times', async () => {
    const h = await setup()
    const first = await h.ok('start_task', {
      repo: '/r',
      instructions: 'Fix the login bug.',
      requestId: 'req-1',
    })
    const second = await h.ok('start_task', {
      repo: '/r',
      instructions: 'Fix the login bug.',
      requestId: 'req-1',
    })
    expect(second.task).toBe(first.task)
    expect(await h.op('children', { id: h.home })).toHaveLength(1)
    expect(h.spawnSession).toHaveBeenCalledTimes(1)
    // It is Podium's create idempotency: the ledger holds the create's receipt
    // under the id derived from (connection, requestId).
    const receipt = await h.store.sync.getAppliedMutation(
      startMutationId(h.connection.id, 'req-1') as never,
    )
    expect(receipt).toContain(first.task.replace(/^\D+-/, ''))
    // A different requestId is a different task.
    const third = await h.ok('start_task', {
      repo: '/r',
      instructions: 'Fix the login bug.',
      requestId: 'req-2',
    })
    expect(third.task).not.toBe(first.task)
  })

  it('called twice without a requestId and identical instructions within 15 minutes creates one', async () => {
    const h = await setup()
    const first = await h.ok('start_task', { repo: '/r', instructions: 'Rename the CLI flag.' })
    h.advance(RETRY_WINDOW_MS - 60_000)
    const again = await h.ok('start_task', {
      repo: '/r',
      instructions: '  Rename the CLI   flag. ',
    })
    expect(again.task).toBe(first.task)
    expect(await h.op('children', { id: h.home })).toHaveLength(1)
    expect(h.spawnSession).toHaveBeenCalledTimes(1)
    // Other instructions are another task; so is the same text after the window.
    const other = await h.ok('start_task', { repo: '/r', instructions: 'Rename the env var.' })
    expect(other.task).not.toBe(first.task)
    h.advance(2 * 60_000)
    const later = await h.ok('start_task', { repo: '/r', instructions: 'Rename the CLI flag.' })
    expect(later.task).not.toBe(first.task)
    expect(await h.op('children', { id: h.home })).toHaveLength(3)
  })

  it('a task the person filed with the same brief is not taken for a retry', async () => {
    const h = await setup()
    await h.op('create', {
      repoPath: '/r',
      parentId: h.home,
      title: 'Mine',
      brief: 'Rename the CLI flag.',
      startNow: false,
    })
    const started = await h.ok('start_task', { repo: '/r', instructions: 'Rename the CLI flag.' })
    expect(await h.op('children', { id: h.home })).toHaveLength(2)
    expect((await h.op('get', { id: started.task })).title).not.toBe('Mine')
  })
})

describe('a started task (acceptance 2)', () => {
  it('is a human-facing sub-issue of the home issue, its brief the instructions, and it starts', async () => {
    const h = await setup()
    const instructions =
      'Add a --json flag to `podium repo list`.\n\nKeep the text output unchanged.'
    const line = await h.ok('start_task', {
      repo: 'r2',
      instructions,
      summary: 'Machine-readable repo list.',
      title: 'Repo list JSON',
    })
    expect(line).toEqual({
      task: expect.stringMatching(/-\d+$/),
      url: `${TEST_ORIGIN}/issues/${encodeURIComponent(line.task)}`,
      word: 'idle',
      wordLabel: 'Idle',
      stage: 'in_progress',
    })
    const issue = await h.op('get', { id: line.task })
    expect(issue).toMatchObject({
      parentId: h.home,
      audience: 'human',
      brief: instructions,
      description: 'Machine-readable repo list.',
      title: 'Repo list JSON',
      repoPath: '/r2',
      stage: 'in_progress',
    })
    // Started at once, through the create-and-start path, as the connection.
    expect(h.spawnSession).toHaveBeenCalledTimes(1)
    expect(h.spawnSession.mock.calls[0]![0]).toMatchObject({
      spawnedBy: `connection:${h.connection.id}`,
    })
    // Exactly what Podium's deck says about it.
    const node = await h.deckNode(issue.id)
    expect([line.word, line.stage]).toEqual([node.word, node.stage])
  })

  it('derives a summary and a title when none is given', async () => {
    const h = await setup()
    const line = await h.ok('start_task', {
      repo: '/r',
      instructions:
        'Update the README install section for Bun 1.4. Mention mise. Remove the npm notes. Also fix typos throughout the docs folder.',
    })
    const issue = await h.op('get', { id: line.task })
    expect(issue.description).toBe(
      'Update the README install section for Bun 1.4. Mention mise. Remove the npm notes.',
    )
    expect(issue.title).toBe('Update the README install section for Bun 1.4')
  })

  it('starts with the connection’s agent profile when it has one', async () => {
    const h = await setup()
    await h.connections.updateProfile(h.admin, h.connection.id, 'missing-profile')
    // The profile travels into Podium's own create-and-start, which resolves it
    // (and refuses one it cannot find) before anything is filed.
    const text = await h.refused('start_task', { repo: '/r', instructions: 'Anything.' })
    expect(text).toMatch(/agent profile/)
    expect(await h.op('children', { id: h.home })).toHaveLength(0)
  })
})

describe('repos (acceptance 3)', () => {
  it('a repo outside the connection’s allowlist is refused', async () => {
    const h = await setup()
    await h.connections.updateRepos(h.admin, h.connection.id, ['/r'])
    expect(await h.ok('list_repos')).toEqual({ repos: [{ name: 'r' }] })
    const text = await h.refused('start_task', { repo: '/r2', instructions: 'Do it.' })
    expect(text).toMatch(/not one this assistant may use/)
    expect(await h.op('children', { id: h.home })).toHaveLength(0)
    expect(h.spawnSession).not.toHaveBeenCalled()
  })

  it('a repo the member cannot use (not registered in Podium) is refused', async () => {
    const h = await setup()
    // Even when the connection's own list names it.
    await h.connections.updateRepos(h.admin, h.connection.id, ['/r', '/elsewhere'])
    expect((await h.ok('list_repos')).repos).toEqual([{ name: 'r' }])
    const text = await h.refused('start_task', { repo: '/elsewhere', instructions: 'Do it.' })
    expect(text).toMatch(/not a repository this Podium member can use/)
    expect(await h.op('children', { id: h.home })).toHaveLength(0)
  })

  it('list_repos lists every registered repo when the connection has no list', async () => {
    const h = await setup()
    expect((await h.ok('list_repos')).repos).toEqual([{ name: 'r' }, { name: 'r2' }])
  })
})

describe('a repo is named, never shown by its absolute path (POD-6348)', () => {
  const HOME = '/home/alice'
  const WORK = `${HOME}/src/work/tempconv`
  const TRIAL = `${HOME}/trial-6320/repos/tempconv`
  const OTHER = `${HOME}/src/notes`
  /** Everything a tool answered: its text and its structured content. */
  const shown = (result: Result): string =>
    JSON.stringify([result.content ?? [], result.structuredContent ?? null])
  const expectNoPath = (output: string) => {
    expect(output).not.toContain(HOME)
    for (const path of [WORK, TRIAL, OTHER, '/r', '/r2'])
      expect(output).not.toMatch(new RegExp(`(?<![\\w.-])${path}(?![\\w.-])`))
  }

  it('list_repos, start_task, list_tasks, get_task and stop_task name repos', async () => {
    const h = await setup()
    for (const path of [WORK, TRIAL, OTHER])
      await h.store.repos.addRepo(path, h.store.hostMachineId)
    const outputs: Result[] = []
    const keep = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await h.call(name, args)
      expect(result.isError, result.content?.[0]?.text).toBeFalsy()
      outputs.push(result)
      return result.structuredContent as Record<string, any>
    }
    const listed = await keep('list_repos')
    // Two repos share a directory name: each is named by its shortest unique tail.
    expect(listed.repos.map((r: { name: string }) => r.name).sort()).toEqual([
      'notes',
      'r',
      'r2',
      'repos/tempconv',
      'work/tempconv',
    ])
    // A listed name is what start_task takes, and it files the task in that repo.
    const byName = await keep('start_task', { repo: 'work/tempconv', instructions: 'Fix it.' })
    expect((await h.op('get', { id: byName.task })).repoPath).toBe(WORK)
    const single = await keep('start_task', { repo: 'notes', instructions: 'Tidy them.' })
    // A path still works, for callers from before names; nothing echoes it.
    const byPath = await keep('start_task', { repo: TRIAL, instructions: 'Port it.' })
    expect((await h.op('get', { id: byPath.task })).repoPath).toBe(TRIAL)
    expect((await keep('get_task', { task: byName.task })).repo).toBe('work/tempconv')
    expect((await keep('get_task', { task: byPath.task })).repo).toBe('repos/tempconv')
    expect((await keep('get_task', { task: single.task })).repo).toBe('notes')
    await keep('list_tasks')
    await keep('stop_task', { task: single.task })
    for (const result of outputs) expectNoPath(shown(result))
  })

  it('every refusal names the repo, never its path', async () => {
    const h = await setup()
    for (const path of [WORK, TRIAL, OTHER])
      await h.store.repos.addRepo(path, h.store.hostMachineId)
    const task = await h.ok('start_task', { repo: 'notes', instructions: 'Tidy them.' })
    await h.connections.updateRepos(h.admin, h.connection.id, [WORK])
    const refusals = [
      // The bare directory name of two repos: ambiguous, answered with their names.
      await h.refused('start_task', { repo: 'tempconv', instructions: 'Do it.' }),
      // Outside the allowlist, by name and by path.
      await h.refused('start_task', { repo: 'notes', instructions: 'Do it.' }),
      await h.refused('start_task', { repo: OTHER, instructions: 'Do it.' }),
      await h.refused('start_task', { repo: 'repos/tempconv', instructions: 'Do it.' }),
      // Not registered.
      await h.refused('start_task', { repo: 'elsewhere', instructions: 'Do it.' }),
      // A write to a task in a repo the connection may no longer use (the guard).
      await h.refused('stop_task', { task: task.task }),
    ]
    expect(refusals[0]).toMatch(/more than one repo is named "tempconv"/)
    expect(refusals[0]).toContain('"work/tempconv"')
    expect(refusals[0]).toContain('"repos/tempconv"')
    expect(refusals[1]).toMatch(/repo "notes" is not one this assistant may use/)
    expect(refusals[2]).toMatch(/repo "notes" is not one this assistant may use/)
    expect(refusals[5]).toMatch(/in repo "notes", which this assistant may not use/)
    for (const text of refusals) expectNoPath(text)
  })
})

describe('status is Podium’s (acceptance 4)', () => {
  it('get_task’s word and stage equal the deck’s, for a task in every task word', async () => {
    const h = await setup()
    const fixtures: Record<TaskWord, string> = {} as never
    // error: its session failed to spawn.
    fixtures.error = (await h.start({ instructions: 'error' })).id
    h.seat('ses_err', fixtures.error, { status: 'exited', exitCode: -1 })
    // needs-you: its session posted an offer.
    fixtures['needs-you'] = (await h.start({ instructions: 'needs you' })).id
    h.seat('ses_ask', fixtures['needs-you'], {
      offer: { message: 'Ready.', actions: [], createdAt: '2026-11-03T01:00:00Z' },
    })
    // working: its session is busy.
    fixtures.working = (await h.start({ instructions: 'working' })).id
    h.seat('ses_work', fixtures.working, { busy: true })
    // idle: started, nothing running.
    fixtures.idle = (await h.start({ instructions: 'idle' })).id
    // blocked and not-started: filed by the person, not started.
    const filed = async (title: string) =>
      (await h.op('create', { repoPath: '/r', parentId: h.home, title, startNow: false }))
        .id as string
    fixtures.blocked = await filed('blocked')
    const blocker = (await h.op('create', { repoPath: '/r', title: 'blocker', startNow: false }))
      .id as string
    await h.op('depAdd', { fromId: fixtures.blocked, toId: blocker, type: 'blocked-by' })
    fixtures['not-started'] = await filed('not started')
    // done: closed.
    fixtures.done = (await h.start({ instructions: 'done' })).id
    await h.op('close', { id: fixtures.done, reason: 'done' })

    for (const word of TASK_WORDS) {
      const id = fixtures[word]
      const node = await h.deckNode(id)
      const task = await h.ok('get_task', { task: node.displayRef })
      expect({ word, got: task.word, stage: task.stage }).toEqual({
        word,
        got: node.word,
        stage: node.stage,
      })
      expect(task.word).toBe(word)
      expect(task.wordLabel).toBe(
        {
          error: 'Error',
          'needs-you': 'Needs you',
          working: 'Working',
          idle: 'Idle',
          blocked: 'Blocked',
          'not-started': 'Not started',
          done: 'Done',
        }[word],
      )
      // list_tasks reads the same verdict.
      const listed = (await h.ok('list_tasks')).tasks.find(
        (t: { task: string }) => t.task === node.displayRef,
      )
      expect([listed.word, listed.stage]).toEqual([node.word, node.stage])
    }
    const done = await h.ok('get_task', { task: fixtures.done })
    expect(done.closeReason).toBe('done')
  })
})

/**
 * POD-6345: closing a task as done does not land its branch (an agent's Close
 * offer closes it with the branch still ahead of its parent). get_task says
 * which one it is, from Podium's own merge axis: the git probe and the merge
 * action's landing stamp. Both states are produced by the real paths: the
 * issue service's git probe over scripted daemon answers, and the merge action.
 */
describe('whether a done task landed (POD-6345)', () => {
  /** The daemon's git as the probe reads it: the task's branch is `ahead`
   *  commits past its parent, and contained in it only when `landed`. */
  const daemonGit = (h: Awaited<ReturnType<typeof setup>>, ahead: number, landed: boolean) =>
    h.repoOp.mockImplementation(async (op: string, _cwd: string, args?: Record<string, string>) => {
      if (op === 'status' || op === 'statusProbe')
        return { ok: true, output: '## main...origin/main' }
      if (op === 'revListCount')
        return args?.from === '@{u}'
          ? { ok: false, output: '' }
          : { ok: true, output: String(ahead) }
      if (op === 'isMergedInto') return { ok: landed, output: '' }
      return { ok: true, output: '' }
    })

  it('a task closed as done with its branch ahead of the parent reads done but not landed', async () => {
    const h = await setup()
    const task = await h.start({ instructions: 'Kelvin conversion.' })
    const issue = await h.op('get', { id: task.id })
    expect(issue.worktreePath).toBeTruthy()
    // The agent committed twice; Podium's probe measures the branch.
    daemonGit(h, 2, false)
    await h.svc.gitWorkflow.refreshGitState(task.id)
    // The assistant chose the agent's Close offer: the task closes as done.
    await h.op('close', { id: task.id, reason: 'done' })
    const got = await h.ok('get_task', { task: task.task })
    expect([got.word, got.stage, got.closeReason]).toEqual(['done', 'done', 'done'])
    expect(got.merge).toEqual({
      parentBranch: issue.parentBranch,
      ahead: 2,
      merged: false,
      awaitingMerge: true,
      landedAt: null,
      landedSha: null,
      checkedAt: expect.any(String),
    })
    const text = (await h.call('get_task', { task: task.task })).content?.[0]?.text ?? ''
    expect(text).toContain(
      `Not landed: the branch is 2 commits ahead of ${JSON.stringify(issue.parentBranch)} (Ready to merge)`,
    )
  })

  it('a task the merge action landed reads done and landed', async () => {
    const h = await setup()
    const task = await h.start({ instructions: 'Kelvin conversion.' })
    daemonGit(h, 2, false)
    await h.svc.gitWorkflow.refreshGitState(task.id)
    // After the merge the branch is contained in its parent.
    daemonGit(h, 0, true)
    const merged = await h.op('action', { id: task.id, kind: 'merge' })
    expect(merged.ok).toBe(true)
    const got = await h.ok('get_task', { task: task.task })
    expect([got.word, got.stage, got.closeReason]).toEqual(['done', 'done', 'done'])
    expect(got.merge).toMatchObject({ ahead: 0, merged: true, awaitingMerge: false })
    expect(got.merge.landedAt).toEqual(expect.any(String))
    const text = (await h.call('get_task', { task: task.task })).content?.[0]?.text ?? ''
    expect(text).toContain(`Landed on ${JSON.stringify(got.merge.parentBranch)}`)
  })

  it('without a probe of the branch, landing reads unknown, never landed', async () => {
    const h = await setup()
    const task = await h.start({ instructions: 'Kelvin conversion.' })
    await h.op('close', { id: task.id, reason: 'done' })
    const got = await h.ok('get_task', { task: task.task })
    expect(got.merge).toMatchObject({ merged: null, ahead: null, awaitingMerge: false })
  })
})

describe('asks (acceptance 5)', () => {
  it('get_task lists an open offer and an open pending interaction, with ids', async () => {
    const h = await setup()
    const task = await h.start({ instructions: 'Ship it.' })
    const offer = {
      message: 'Login fix ready to merge.',
      actions: [
        { label: 'Merge', prompt: 'Merge it.' },
        { label: 'Send back', prompt: 'Send it back:', input: true },
      ],
      artifacts: ['handoff.md'],
      createdAt: '2026-11-03T02:00:00Z',
    }
    h.seat('ses_offer', task.id, { offer })
    h.seat('ses_menu', task.id, { agentState: undefined })
    const payload = {
      v: 1,
      questions: [
        {
          question: 'Which database?',
          multiSelect: false,
          previewLayout: false,
          options: [{ label: 'Postgres' }, { label: 'SQLite' }],
        },
      ],
    }
    await h.store.interactions.insert({
      id: 'int_db',
      sessionId: asSessionId('ses_menu'),
      kind: 'question',
      payload,
      source: 'protocol',
      answerable: 'structured',
      fingerprint: 'fp-db',
      askedAt: '2026-11-03T02:01:00.000Z',
    })
    const got = await h.ok('get_task', { task: task.task })
    expect(got.word).toBe('needs-you')
    expect(got.asks).toEqual([
      {
        id: 'offer:ses_offer@2026-11-03T02:00:00Z',
        kind: 'offer',
        sessionId: 'ses_offer',
        at: '2026-11-03T02:00:00Z',
        agentText: {
          message: 'Login fix ready to merge.',
          actions: [
            { label: 'Merge', prompt: 'Merge it.', input: false },
            { label: 'Send back', prompt: 'Send it back:', input: true },
          ],
          artifacts: ['handoff.md'],
        },
      },
      {
        id: 'interaction:int_db',
        kind: 'interaction',
        sessionId: 'ses_menu',
        at: '2026-11-03T02:01:00.000Z',
        interactionKind: 'question',
        answerable: true,
        agentText: { payload },
      },
    ])
    // The text rendering marks agent text as such.
    const text = (await h.call('get_task', { task: task.task })).content?.[0]?.text ?? ''
    expect(text).toMatch(
      /Ask offer:ses_offer@.* \(offer, agent text\): "Login fix ready to merge."; actions: "Merge", "Send back"/,
    )
    // An answered interaction is no longer an ask.
    await h.store.interactions.answer({
      id: 'int_db',
      answeredBy: 'human',
      answer: { kind: 'question', selections: [{ optionIndices: [1] }] },
      deliveredVia: 'structured',
      at: '2026-11-03T02:02:00.000Z',
    })
    expect(
      (await h.ok('get_task', { task: task.task })).asks.map((a: { id: string }) => a.id),
    ).toEqual(['offer:ses_offer@2026-11-03T02:00:00Z'])
  })

  it('carries the latest status note, artifacts, branch and link', async () => {
    const h = await setup()
    const task = await h.start({ instructions: 'Notes.' })
    await h.op('setState', { id: task.id, text: 'Tests pass; writing the handoff.' })
    const got = await h.ok('get_task', { task: task.task })
    expect(got.latest).toEqual({
      at: expect.any(String),
      agentText: { text: 'Tests pass; writing the handoff.' },
    })
    expect(got.url).toBe(`${TEST_ORIGIN}/issues/${encodeURIComponent(task.task)}`)
    expect(got.summary).toBe('Notes.')
    expect(got.artifacts).toEqual([])
    expect(got).toHaveProperty('branch')
  })
})

describe('list_tasks (acceptance 6)', () => {
  it('returns exactly the home issue’s subtree, in Podium’s order', async () => {
    const h = await setup()
    const a = await h.start({ instructions: 'first' })
    const b = await h.start({ instructions: 'second' })
    // A sub-task under a task, filed by the person.
    const nested = await h.op('create', {
      repoPath: '/r',
      parentId: a.id,
      title: 'nested',
      startNow: false,
    })
    const c = await h.start({ instructions: 'third' })
    // Outside the subtree: never listed.
    await h.op('create', { repoPath: '/r', title: 'not yours', startNow: false })
    // The person reorders: c to the top.
    await h.op('move', { id: c.id, before: a.id })

    const listed = await h.ok('list_tasks')
    const deck = await h.personDeck()
    const order = deck.root.children.flatMap(flatten).map((n) => n.displayRef)
    expect(listed.tasks.map((t: { task: string }) => t.task)).toEqual(order)
    const subtree = (await h.op('children', { id: h.home, recursive: true })) as Array<{
      displayRef: string
    }>
    expect([...order].sort()).toEqual(subtree.map((r) => r.displayRef).sort())
    expect(order).toHaveLength(4)
    const nestedLine = listed.tasks.find((t: { task: string }) => t.task === nested.displayRef)
    expect(nestedLine).toMatchObject({ depth: 2, parent: a.task, word: 'not-started' })
    expect(listed.home.task).toBe(deck.root.displayRef)
    expect(listed.total).toBe(4)
    expect(listed.truncated).toBe(false)
    expect(b.task).toBeTruthy()

    // Filter by word, and the limit.
    const notStarted = await h.ok('list_tasks', { word: 'not-started' })
    expect(notStarted.tasks.map((t: { task: string }) => t.task)).toEqual([nested.displayRef])
    const first = await h.ok('list_tasks', { limit: 1 })
    expect(first.tasks.map((t: { task: string }) => t.task)).toEqual([order[0]])
    expect(first).toMatchObject({ total: 4, truncated: true })
  })
})

describe('stop_task (acceptance 7)', () => {
  it('stops the sessions and closes the issue as cancelled through the close path; the branch stays', async () => {
    const h = await setup()
    const task = await h.start({ instructions: 'Long job.' })
    // A session is working on it: an agent's close would be refused; stop is on purpose.
    h.seat('ses_busy', task.id, { busy: true })
    const before = await h.op('get', { id: task.id })
    const stopped = await h.ok('stop_task', { task: task.task, reason: 'No longer needed.' })
    expect(stopped).toEqual({
      task: task.task,
      url: task.url,
      word: 'done',
      wordLabel: 'Done',
      stage: 'done',
      closeReason: 'cancelled',
      alreadyClosed: false,
    })
    const after = await h.op('get', { id: task.id })
    expect(after).toMatchObject({ stage: 'done', closedReason: 'cancelled' })
    // Closing runs Podium's close hook (relay.ts -> issue-session-lifecycle.ts
    // stopClosedIssue): it stops the issue's sessions without force, so the
    // branch is kept and a dirty worktree is refused and kept (sessions/stop.test.ts
    // "refuses stop when the working tree is dirty without --force"); a clean
    // one is freed as on any close. Nothing here frees or deletes anything itself.
    expect(h.onIssueClosed).toHaveBeenCalledWith({ issueId: task.id })
    expect(before.branch).toBeTruthy()
    expect(after.branch).toBe(before.branch)
    const comments = (await h.op('comments', { id: task.id })) as Array<{ body: string }>
    expect(comments.map((c) => c.body)).toContain('Stopped by ChatGPT: No longer needed.')
    // Again: nothing more happens.
    const again = await h.ok('stop_task', { task: task.task })
    expect(again).toMatchObject({ alreadyClosed: true, closeReason: 'cancelled' })
    expect(h.onIssueClosed).toHaveBeenCalledTimes(1)
  })
})

describe('only the connection’s subtree is reachable (acceptance 8)', () => {
  it('a task ref outside the subtree is refused by get_task and stop_task', async () => {
    const h = await setup()
    const outsider = await h.op('create', { repoPath: '/r', title: 'Not yours', startNow: false })
    for (const tool of ['get_task', 'stop_task']) {
      const text = await h.refused(tool, { task: outsider.displayRef })
      expect(text).toMatch(/outside this assistant's tasks/)
    }
    expect((await h.op('get', { id: outsider.id })).stage).not.toBe('done')
    expect(h.onIssueClosed).not.toHaveBeenCalled()
  })

  it('the home issue itself is not a task', async () => {
    const h = await setup()
    const home = await h.op('get', { id: h.home })
    for (const tool of ['get_task', 'stop_task']) {
      expect(await h.refused(tool, { task: home.displayRef })).toMatch(/home issue/)
    }
    expect((await h.op('get', { id: h.home })).stage).not.toBe('done')
  })
})

describe('tools/list (acceptance 9)', () => {
  it('shows the annotations and output schemas, pinned by the snapshot', async () => {
    const h = await setup()
    const pinned = JSON.parse(
      readFileSync(new URL('./task-tools.tools-list.json', import.meta.url), 'utf8'),
    )
    for (const era of ['legacy', 'modern'] as const) {
      const client =
        era === 'legacy' ? h.client : await mcpClient(h.fetch, await h.self.mint(h.admin), era)
      const { tools } = await client.listTools()
      const shown = tools.map((t) => ({
        name: t.name,
        title: t.title,
        description: t.description,
        annotations: t.annotations,
        inputSchema: t.inputSchema,
        outputSchema: t.outputSchema,
      }))
      expect(shown).toEqual(pinned)
    }
    const byName = Object.fromEntries(pinned.map((t: { name: string }) => [t.name, t]))
    for (const name of ['list_repos', 'list_tasks', 'get_task'])
      expect(byName[name].annotations.readOnlyHint).toBe(true)
    expect(byName.stop_task.annotations.destructiveHint).toBe(true)
    expect(byName.start_task.annotations.readOnlyHint).toBe(false)
  })
})

describe('untrusted text stays on its marked line (POD-6334)', () => {
  const text = (result: { content?: Array<{ text?: string }> }) => result.content?.[0]?.text ?? ''

  it('an offer label or message cannot start a line in get_task', async () => {
    const h = await setup()
    const task = await h.start()
    h.seat('ses_offer', task.id, {
      offer: {
        message: HOSTILE,
        actions: [
          { label: HOSTILE, prompt: 'Merge it.' },
          { label: 'Send back', prompt: 'Send it back:', input: true },
        ],
        createdAt: '2026-11-03T02:00:00Z',
      },
    })
    const result = await h.call('get_task', { task: task.task })
    expectHostileContained(text(result), { shown: true })
    // The exact label stays in the structured agent text.
    expect(result.structuredContent?.asks[0].agentText.actions[0].label).toBe(HOSTILE)
  })

  it('a title cannot start a line in get_task or list_tasks', async () => {
    const h = await setup()
    const task = await h.start({ title: HOSTILE.slice(0, 200) })
    await h.op('update', { id: task.id, patch: { title: HOSTILE } })
    expect((await h.ok('get_task', { task: task.task })).title).toBe(HOSTILE)
    expectHostileContained(text(await h.call('get_task', { task: task.task })), { shown: true })
    expectHostileContained(text(await h.call('list_tasks')), { shown: true })
  })

  it('a summary cannot start a line in get_task', async () => {
    const h = await setup()
    const task = await h.start({ summary: HOSTILE })
    await h.op('update', { id: task.id, patch: { description: HOSTILE } })
    expect((await h.ok('get_task', { task: task.task })).summary).toBe(HOSTILE)
    expectHostileContained(text(await h.call('get_task', { task: task.task })), { shown: false })
  })

  it('an artifact name or a status note cannot start a line in get_task', async () => {
    const h = await setup()
    const task = await h.start()
    await h.svc.crud.panelApply(task.id, { op: 'artifact-add', path: HOSTILE, title: HOSTILE })
    await h.op('setState', { id: task.id, text: HOSTILE })
    const result = await h.call('get_task', { task: task.task })
    expect(result.structuredContent?.artifacts[0].agentText.name).toBe(HOSTILE)
    expectHostileContained(text(result), { shown: true })
  })

  it("an interaction's or the task's own question cannot start a line in get_task", async () => {
    const h = await setup()
    const task = await h.start()
    h.seat('ses_menu', task.id)
    await h.store.interactions.insert({
      id: 'int_hostile',
      sessionId: asSessionId('ses_menu'),
      kind: 'question',
      payload: {
        v: 1,
        questions: [
          {
            question: HOSTILE,
            multiSelect: false,
            previewLayout: false,
            options: [{ label: HOSTILE }],
          },
        ],
      },
      source: 'protocol',
      answerable: 'structured',
      fingerprint: 'fp-hostile',
      askedAt: '2026-11-03T02:01:00.000Z',
    })
    await h.op('setNeedsHuman', {
      id: task.id,
      question: HOSTILE,
      options: [HOSTILE],
      askedBy: 'ses_menu',
    })
    const result = await h.call('get_task', { task: task.task })
    expect(result.structuredContent?.asks.map((a: { kind: string }) => a.kind)).toEqual([
      'needs-human',
      'interaction',
    ])
    expectHostileContained(text(result), { shown: true })
  })

  it('a repository path cannot start a line in list_repos or a refusal', async () => {
    const h = await setup()
    await h.store.repos.addRepo(`/r3/${HOSTILE}`, h.store.hostMachineId)
    expectHostileContained(text(await h.call('list_repos')), { shown: true })
    expectHostileContained(
      await h.refused('start_task', {
        repo: `${HOSTILE} (not registered)`,
        instructions: 'Hello.',
      }),
      { shown: true },
    )
    expectHostileContained(await h.refused('get_task', { task: HOSTILE }), { shown: true })
  })
})

describe('the text-output escapes (POD-6334)', () => {
  it('oneLine leaves no line break or control raw, and keeps other text', () => {
    const out = oneLine(HOSTILE)
    const raw = [...out].filter((ch) => {
      const c = ch.codePointAt(0) ?? 0
      return c < 0x20 || (c >= 0x7f && c <= 0x9f) || (c >= 0x2028 && c <= 0x202e)
    })
    expect(raw).toEqual([])
    for (const seq of ['\\u000a', '\\u000d', '\\u0085', '\\u2028', '\\u001b', '\\u202e'])
      expect(out).toContain(seq)
    expect(oneLine('Café — ok 👍')).toBe('Café — ok 👍')
  })

  it('literal decodes back to exactly the value; quoted collapses whitespace and cuts', () => {
    expect(JSON.parse(literal(HOSTILE))).toBe(HOSTILE)
    expectHostileContained(literal(HOSTILE), { shown: true })
    expect(quoted('a\n\n  b')).toBe('"a b"')
    expect(quoted('abcdef', 4)).toBe('"abc…"')
  })
})
