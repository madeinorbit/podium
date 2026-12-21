import { ISSUE_COMMANDS, type IssueTrpc } from '@podium/issue-client'
import { describe, expect, it, vi } from 'vitest'
import { parseIssueArgs, registryFlags, resolveRepoArg, runIssueCli } from './issue-cli'

const TODO_INDEX_CASES = [
  ['done', 2],
  ['done', 3],
  ['undone', 2],
  ['undone', 3],
  ['remove', 2],
  ['remove', 3],
] as const

describe('parseIssueArgs', () => {
  it('parses the command, positionals, --flag value, --flag=value, and --bool', () => {
    const r = parseIssueArgs(['create', '--title', 'Fix login', '--priority=0', '--json'])
    expect(r.command).toBe('create')
    expect(r.args.title).toBe('Fix login')
    expect(r.args.priority).toBe('0')
    expect(r.args.json).toBe(true)
  })

  it.each(['before', 'after'])('parses the sibling move --%s reference as a value', (direction) => {
    expect(parseIssueArgs(['move', 'POD-1', `--${direction}`, 'POD-2'])).toMatchObject({
      command: 'move',
      positionals: ['POD-1'],
      args: { [direction]: 'POD-2' },
    })
  })

  it('parses --outside-scope', () => {
    const { args } = parseIssueArgs(['update', '--id=B', '--outside-scope'])
    expect(args.outsideScope).toBe(true)
  })

  it('infers todo indices as value-taking flags and clear as a boolean', () => {
    const command = ISSUE_COMMANDS.find((entry) => entry.name === 'todo')
    expect(command).toBeDefined()
    const flags = registryFlags(command)
    for (const key of ['done', 'undone', 'remove']) {
      expect(flags.known.has(key)).toBe(true)
      expect(flags.booleans.has(key)).toBe(false)
    }
    expect(flags.booleans.has('clear')).toBe(true)
  })

  it.each(TODO_INDEX_CASES)('consumes the item index in todo --%s %i', (flag, index) => {
    const parsed = parseIssueArgs(['todo', '6029', `--${flag}`, String(index)])
    expect(parsed.args).toEqual({ [flag]: String(index) })
    expect(parsed.positionals).toEqual(['6029'])
  })

  it('parses --terminal-evidence as an acknowledgement flag', () => {
    const { args, positionals } = parseIssueArgs([
      'artifact',
      '2602',
      '--add',
      'artifacts/live.png',
      '--terminal-evidence',
    ])
    expect(positionals).toEqual(['2602'])
    expect(args.terminalEvidence).toBe(true)
  })
})

describe('runIssueCli', () => {
  const client = {
    issues: { ready: { query: vi.fn(async () => [{ seq: 1, title: 'A', priority: 0 }]) } },
  } as any

  it('runs a known command and returns its text', async () => {
    const out = await runIssueCli(['ready', '--repoPath', '/r'], client)
    expect(out).toContain('A')
  })

  it.each([
    'before',
    'after',
  ])('runs move from argv with --%s and documents both flags', async (direction) => {
    const move = vi.fn(async () => ({ id: 'iss_1' }))
    const moveClient = { issues: { move: { mutate: move } } } as unknown as IssueTrpc
    const out = await runIssueCli(['move', 'POD-1', `--${direction}`, 'POD-2'], moveClient)
    expect(move).toHaveBeenCalledWith({ id: 'POD-1', [direction]: 'POD-2' })
    expect(out).toBe(`POD-1 moved ${direction} POD-2`)
    const help = await runIssueCli(['move', '--help'], moveClient)
    expect(help).toContain('--before <value>')
    expect(help).toContain('--after <value>')
    await expect(runIssueCli(['move', 'POD-1'], moveClient)).rejects.toThrow('exactly one')
    await expect(
      runIssueCli(['move', 'POD-1', '--before', 'POD-2', '--after', 'POD-3'], moveClient),
    ).rejects.toThrow('exactly one')
    expect(move).toHaveBeenCalledTimes(1)
  })

  it('issue help lists the command names', async () => {
    const out = await runIssueCli(['help'], client)
    expect(out).toContain('ready')
    expect(out).toContain('create')
  })

  it('--help / -h render help without running anything', async () => {
    for (const argv of [['--help'], ['-h']]) {
      const out = await runIssueCli(argv, client)
      expect(out).toContain('podium issue <command>')
    }
  })

  it('per-command help: <cmd> --help and help <cmd> show flags with required markers', async () => {
    for (const argv of [
      ['claim', '--help'],
      ['help', 'claim'],
      ['claim', '-h'],
    ]) {
      const out = await runIssueCli(argv, client)
      expect(out).toContain('podium issue claim')
      expect(out).toContain('--assignee <value>')
      expect(out).toContain('(required)')
    }
  })

  it('artifact help names the sanctioned terminal screenshot path', async () => {
    const out = await runIssueCli(['artifact', '--help'], client)
    expect(out).toContain('--terminal-evidence')
    expect(out).toContain('no worktree or commit is required')
    expect(out).toContain('--content')
  })

  it('todo help shows index values and keeps clear value-less', async () => {
    const out = await runIssueCli(['todo', '--help'], client)
    for (const flag of ['done', 'undone', 'remove']) {
      expect(out).toMatch(new RegExp(`^  --${flag} <value>\\s*$`, 'm'))
    }
    expect(out).toMatch(/^ {2}--clear\s*$/m)
  })

  it.each(
    TODO_INDEX_CASES,
  )('forwards the requested index from raw todo --%s %i and equals syntax', async (flag, index) => {
    for (const tokens of [[`--${flag}`, String(index)], [`--${flag}=${index}`]]) {
      const panelApply = vi.fn(async () => ({ seq: 6029, panel: { todos: [] } }))
      const c = { issues: { panelApply: { mutate: panelApply } } } as unknown as IssueTrpc
      await runIssueCli(['todo', '6029', ...tokens], c)
      expect(panelApply).toHaveBeenCalledExactlyOnceWith({
        id: '6029',
        op: `todo-${flag}`,
        index,
      })
    }
  })

  it.each([
    'done',
    'undone',
    'remove',
  ])('refuses missing raw todo --%s values without applying any panel mutation', async (flag) => {
    for (const tokens of [
      [`--${flag}`],
      [`--${flag}`, '--other'],
      [`--${flag}`, '--clear'],
      [`--${flag}`, `--${flag}`, '2'],
      [`--${flag}`, '2', `--${flag}`],
    ]) {
      const panelApply = vi.fn(async () => ({ seq: 6029, panel: { todos: [] } }))
      const c = { issues: { panelApply: { mutate: panelApply } } } as unknown as IssueTrpc
      await expect(runIssueCli(['todo', '6029', ...tokens], c)).rejects.toThrow(
        `--${flag} needs a value`,
      )
      expect(panelApply).not.toHaveBeenCalled()
    }
  })

  it('help for an unknown command throws', async () => {
    await expect(runIssueCli(['help', 'nope'], client)).rejects.toThrow(/unknown command/i)
  })

  it('unknown command throws a helpful error (non-zero exit)', async () => {
    await expect(runIssueCli(['nope'], client)).rejects.toThrow(/unknown command/i)
  })

  it('invalid args name the offending field', async () => {
    // `claim --assignee` became optional (POD-6287); `--priority` still validates.
    await expect(runIssueCli(['update', '1', '--priority', 'high'], client)).rejects.toThrow(
      /priority/,
    )
  })

  it('forwards --confirm-rehome on attach as a boolean', async () => {
    const attachSession = vi.fn(async () => ({ seq: 2, title: 'Side quest' }))
    const c = { issues: { attachSession: { mutate: attachSession } } } as any
    const out = await runIssueCli(['attach', '--subissue', 'Side quest', '--confirm-rehome'], c)
    expect(attachSession).toHaveBeenCalledWith({
      newSubissue: { title: 'Side quest' },
      confirmRehome: true,
    })
    expect(out).toContain('attached to #2 Side quest')
  })

  /** POD-1545: the whole point is the single command, so these drive the real argv path
   *  (parse → camelFlag → per-command zod) rather than the command's run() body. That
   *  path is where `--model`/`--effort` were rejected outright — and where
   *  `--force-unknown-model` was too, its schema key having been spelled kebab while
   *  the parser hands every flag over camelCased. A run()-level test cannot see either. */
  it('start accepts --model/--effort/--force-unknown-model in one command (POD-1545)', async () => {
    const start = vi.fn(async () => ({ seq: 3, branch: 'issue/3-x', worktreePath: '/w' }))
    const c = { issues: { start: { mutate: start } } } as any
    await runIssueCli(['start', '--id', '3', '--model', 'claude-opus-5', '--effort', 'high'], c)
    expect(start).toHaveBeenCalledWith({
      id: '3',
      defaultModel: 'claude-opus-5',
      defaultEffort: 'high',
    })
    await runIssueCli(['start', '3', '--model', 'unlisted', '--force-unknown-model'], c)
    expect(start).toHaveBeenLastCalledWith({
      id: '3',
      defaultModel: 'unlisted',
      forceUnknownModel: true,
    })
  })

  /** POD-8365: a start answers at once with its record; the command follows it while the
   *  issue's machine is there, and says what it waits for when it is away. */
  describe('a start that answers at once with its record (POD-8365)', () => {
    const record = (status: string, extra: object = {}) => ({
      record: {
        id: 'eff_s',
        kind: 'issue.begin',
        target: { kind: 'issue', id: 'iss_3' },
        cancelRequested: false,
        createdAt: '2026-12-11T00:00:00Z',
        updatedAt: '2026-12-11T00:00:00Z',
        revision: 1,
        effect: { status },
        ...extra,
      },
      machineName: 'buildbox',
    })
    const accepted = { ok: true, seq: 3, sessionId: 's1', effectId: 'eff_s' }

    it('prints the started worktree once the record ran on an online machine', async () => {
      const wait = vi
        .fn()
        .mockResolvedValueOnce({ ...record('pending'), machineOnline: true })
        .mockResolvedValueOnce({
          ...record('succeeded', { result: { seq: 3, branch: 'issue/3-x', worktreePath: '/w' } }),
          machineOnline: true,
        })
      const c = {
        issues: { start: { mutate: vi.fn(async () => accepted) } },
        effects: { wait: { query: wait } },
      } as any
      expect(await runIssueCli(['start', '3'], c)).toContain('started #3 (issue/3-x @ /w)')
      expect(wait).toHaveBeenLastCalledWith({ id: 'eff_s', waitMs: expect.any(Number) })
    })

    it('answers at once with what it waits for when the machine is away', async () => {
      const wait = vi.fn(async () => ({ ...record('pending'), machineOnline: false }))
      const c = {
        issues: {
          start: { mutate: vi.fn(async () => accepted) },
          addShell: { mutate: vi.fn(async () => accepted) },
        },
        effects: { wait: { query: wait } },
      } as any
      expect(await runIssueCli(['start', '3'], c)).toBe(
        'starting #3: Waiting for buildbox (offline) (follow: podium command show eff_s --wait)',
      )
      expect(await runIssueCli(['add-shell', '3'], c)).toBe(
        'shell for #3: Waiting for buildbox (offline) (follow: podium command show eff_s --wait)',
      )
      expect(wait).toHaveBeenCalledTimes(2)
      expect(wait).toHaveBeenCalledWith({ id: 'eff_s', waitMs: 0 })
    })

    it("fails with the record's words when the start was refused", async () => {
      const c = {
        issues: { addSession: { mutate: vi.fn(async () => accepted) } },
        effects: {
          wait: {
            query: vi.fn(async () => ({
              ...record('failed'),
              record: {
                ...record('failed').record,
                effect: { status: 'failed', error: { code: 'refused', message: 'no worktree' } },
              },
            })),
          },
        },
      } as any
      await expect(runIssueCli(['add-session', '3'], c)).rejects.toThrow('no worktree')
    })
  })

  it('add-session accepts --force-unknown-model (POD-1545)', async () => {
    const addSession = vi.fn(async () => ({ seq: 3 }))
    const c = { issues: { addSession: { mutate: addSession } } } as any
    await runIssueCli(['add-session', '3', '--force-unknown-model'], c)
    expect(addSession).toHaveBeenCalledWith({ id: '3', forceUnknownModel: true })
  })

  it('start and add-session take --credential, and their help documents it (POD-6897)', async () => {
    const start = vi.fn(async () => ({ seq: 3, branch: 'issue/3-x', worktreePath: '/w' }))
    const addSession = vi.fn(async () => ({ seq: 3 }))
    const c = {
      issues: { start: { mutate: start }, addSession: { mutate: addSession } },
    } as unknown as Parameters<typeof runIssueCli>[1]
    await runIssueCli(['start', '3', '--credential', 'Work key'], c)
    expect(start).toHaveBeenCalledWith({ id: '3', credential: 'Work key' })
    await runIssueCli(['add-session', '3', '--credential', 'none'], c)
    expect(addSession).toHaveBeenCalledWith({ id: '3', credential: 'none' })
    for (const command of ['start', 'add-session']) {
      const help = await runIssueCli([command, '--help'], c)
      expect(help, command).toContain('--credential <label | id | none>')
    }
  })

  it('unknown flags are rejected, never silently dropped (#345)', async () => {
    await expect(runIssueCli(['update', '1', '--totally-bogus', 'x'], client)).rejects.toThrow(
      /unknown flag --totally-bogus/,
    )
    // read path too — this used to execute the full list
    await expect(runIssueCli(['list', '--repoPath', '/r', '--stage', 'x'], client)).rejects.toThrow(
      /unknown flag --stage/,
    )
  })

  it('global flags (--json) do not trip the strict schemas', async () => {
    const out = await runIssueCli(['ready', '--repoPath', '/r', '--json'], client)
    expect(JSON.parse(out).ok).toBe(true)
  })

  it('update with no field flags errors instead of reporting success (#345)', async () => {
    const update = vi.fn(async () => ({ seq: 1 }))
    const c = { issues: { update: { mutate: update } } } as any
    await expect(runIssueCli(['update', '1'], c)).rejects.toThrow(/no fields given/)
    expect(update).not.toHaveBeenCalled()
  })

  it('maps positionals onto the declared keys (show 10 ≡ show --id 10)', async () => {
    const get = vi.fn(async () => ({
      id: 'iss_a',
      seq: 10,
      title: 'T',
      description: 'D',
      stage: 'backlog',
      priority: 2,
      ready: true,
      blocked: false,
    }))
    const c = { issues: { get: { query: get } } } as any
    const out = await runIssueCli(['show', '10'], c)
    expect(get).toHaveBeenCalledWith({ id: '10' })
    expect(out).toContain('#10 T')
  })

  it('joins extra positionals into the restKey (show 1 2 3 ≡ show 1 --ids 2,3) [#82]', async () => {
    const seen: string[] = []
    const get = vi.fn(async (i: { id: string }) => {
      seen.push(i.id)
      return {
        id: `iss_${i.id}`,
        seq: Number(i.id),
        title: `T${i.id}`,
        description: 'D',
        stage: 'backlog',
        priority: 2,
        ready: true,
        blocked: false,
      }
    })
    const c = { issues: { get: { query: get } } } as any
    const out = await runIssueCli(['show', '1', '2', '3'], c)
    expect(seen.sort()).toEqual(['1', '2', '3'])
    expect(out).toContain('#1 T1')
    expect(out).toContain('#3 T3')
  })

  it('maps two positionals for dep-add (from, to)', async () => {
    const depAdd = vi.fn(async () => ({}))
    const c = { issues: { depAdd: { mutate: depAdd } } } as any
    await runIssueCli(['dep-add', '11', '10', '--type', 'discovered-from'], c)
    expect(depAdd).toHaveBeenCalledWith({ fromId: '11', toId: '10', type: 'discovered-from' })
  })

  it('reads search <text> as --text, and asks for one hit more than it shows (POD-9010)', async () => {
    const search = vi.fn(async () => [{ seq: 1, title: 'Scroll jumps', priority: 1 }])
    const c = { issues: { search: { query: search } } } as any
    const out = await runIssueCli(['search', 'scroll', '--repoPath', '/r'], c)
    expect(search).toHaveBeenCalledWith({ text: 'scroll', repoPath: '/r', limit: 101 })
    expect(out).toContain('Scroll jumps')
    expect(out).not.toContain('there are more')
  })

  it('refuses a word a command has no place for instead of dropping it (POD-9010)', async () => {
    const list = vi.fn(async () => [])
    const search = vi.fn(async () => [])
    const c = { issues: { list: { query: list }, search: { query: search } } } as any
    await expect(runIssueCli(['list', 'scroll', '--repoPath', '/r'], c)).rejects.toThrow(
      'podium issue list: unexpected argument "scroll"; it takes no positional arguments',
    )
    await expect(runIssueCli(['search', 'scroll', 'bar', '--repoPath', '/r'], c)).rejects.toThrow(
      'unexpected argument "bar"; it takes <text> (quote text that has spaces)',
    )
    expect(list).not.toHaveBeenCalled()
    expect(search).not.toHaveBeenCalled()
  })

  it('shows the newest --limit issues of a list and says there are older ones', async () => {
    // The server answers the newest limit+1, oldest first: the first row only says "more".
    const list = vi.fn(async () => [
      { seq: 7, title: 'Seven', priority: 2 },
      { seq: 8, title: 'Eight', priority: 2 },
      { seq: 9, title: 'Nine', priority: 2 },
    ])
    const c = { issues: { list: { query: list } } } as any
    const out = await runIssueCli(['list', '--limit', '2', '--repoPath', '/r'], c)
    expect(list).toHaveBeenCalledWith({ repoPath: '/r', limit: 3 })
    expect(out).not.toContain('Seven')
    expect(out).toContain('Eight')
    expect(out).toContain('Nine')
    expect(out).toContain('(showing 2; there are more: these are the newest')
  })

  it('cuts a search at its first --limit hits and says so', async () => {
    const search = vi.fn(async () => [
      { seq: 1, title: 'One', priority: 0 },
      { seq: 2, title: 'Two', priority: 1 },
    ])
    const c = { issues: { search: { query: search } } } as any
    const out = await runIssueCli(['search', '--text', 'o', '--limit', '1', '--repoPath', '/r'], c)
    expect(search).toHaveBeenCalledWith({ text: 'o', repoPath: '/r', limit: 2 })
    expect(out).toContain('One')
    expect(out).not.toContain('Two')
    expect(out).toContain('(showing 1; there are more: narrow the search or raise --limit)')
  })

  it('--json emits a structured envelope with the data payload', async () => {
    const out = await runIssueCli(['ready', '--repoPath', '/r', '--json'], client)
    const parsed = JSON.parse(out)
    expect(parsed).toMatchObject({ command: 'ready', ok: true })
    expect(parsed.data).toEqual([{ seq: 1, title: 'A', priority: 0 }])
    expect(parsed.text).toContain('A')
  })

  it('--json never swallows a following positional (boolean flag)', () => {
    const r = parseIssueArgs(['show', '--json', '10'])
    expect(r.args.json).toBe(true)
    expect(r.positionals).toEqual(['10'])
  })

  it('sends no comment author: the server derives it from the caller (POD-4751)', async () => {
    const addComment = vi.fn(async () => ({ seq: 4 }))
    const c = { issues: { addComment: { mutate: addComment } } } as any
    await runIssueCli(['comment', '4', '--body', 'hi'], c)
    expect(addComment).toHaveBeenCalledWith({ id: '4', body: 'hi' })
  })
})

describe('runIssueCli repository inference', () => {
  it.each([
    new Error('connection refused'),
    'connection refused',
  ])('reports a failed lookup with its cause: %s', async (cause) => {
    const infer = vi.fn().mockRejectedValue(cause)
    const create = vi.fn()
    const client = {
      repos: { inferFromPath: { query: infer } },
      issues: { create: { mutate: create } },
    } as unknown as IssueTrpc

    await expect(
      runIssueCli(['create', '--title', 'Repository lookup errors'], client),
    ).rejects.toThrow(
      `could not reach the server to find the repository for ${process.cwd()}: connection refused; retry or pass --repoPath`,
    )
    expect(infer).toHaveBeenCalledTimes(2)
    expect(infer).toHaveBeenNthCalledWith(1, { path: process.cwd() })
    expect(infer).toHaveBeenNthCalledWith(2, { path: process.cwd() })
    expect(create).not.toHaveBeenCalled()
  })

  it('retries a transient lookup failure and uses the inferred repository', async () => {
    const infer = vi
      .fn()
      .mockRejectedValueOnce(new Error('server busy'))
      .mockResolvedValue({ repoPath: '/inferred' })
    const ready = vi.fn(async () => [])
    const client = {
      repos: { inferFromPath: { query: infer } },
      issues: { ready: { query: ready } },
    } as unknown as IssueTrpc

    await runIssueCli(['ready'], client)
    expect(infer).toHaveBeenCalledTimes(2)
    expect(ready).toHaveBeenCalledExactlyOnceWith({ repoPath: '/inferred' })
  })

  it('uses an explicit repoPath without querying the unavailable server for inference', async () => {
    const infer = vi.fn().mockRejectedValue(new Error('connection refused'))
    const ready = vi.fn(async () => [])
    const client = {
      repos: { inferFromPath: { query: infer } },
      issues: { ready: { query: ready } },
    } as unknown as IssueTrpc

    await runIssueCli(['ready', '--repoPath', '/explicit'], client)
    expect(infer).not.toHaveBeenCalled()
    expect(ready).toHaveBeenCalledExactlyOnceWith({ repoPath: '/explicit' })
  })

  it('does not retry a successful lookup with no matching repository', async () => {
    const infer = vi.fn(async () => ({ repoPath: null }))
    const ready = vi.fn(async () => [])
    const client = {
      repos: { inferFromPath: { query: infer } },
      issues: { ready: { query: ready } },
    } as unknown as IssueTrpc

    await runIssueCli(['ready'], client)
    expect(infer).toHaveBeenCalledTimes(1)
    expect(ready).toHaveBeenCalledExactlyOnceWith({})
  })

  it('keeps waiting for repository discovery after a transient lookup failure', async () => {
    const infer = vi
      .fn()
      .mockResolvedValueOnce({ repoPath: null })
      .mockRejectedValueOnce(new Error('server busy'))
      .mockResolvedValue({ repoPath: '/inferred' })
    const create = vi.fn(async () => ({ seq: 1, title: 'Repository lookup errors' }))
    const client = {
      repos: { inferFromPath: { query: infer } },
      issues: { create: { mutate: create } },
    } as unknown as IssueTrpc

    await runIssueCli(['create', '--title', 'Repository lookup errors'], client, {
      discoveryWaitMs: 5_000,
    })
    expect(infer).toHaveBeenCalledTimes(3)
    expect(create).toHaveBeenCalledExactlyOnceWith({
      repoPath: '/inferred',
      title: 'Repository lookup errors',
      startNow: false,
    })
  })
})

describe('resolveRepoArg', () => {
  it('injects the inferred repo when --repoPath is absent', async () => {
    const args = await resolveRepoArg('ready', {}, async () => '/inferred')
    expect(args.repoPath).toBe('/inferred')
  })

  it('keeps an explicit --repoPath', async () => {
    const args = await resolveRepoArg('ready', { repoPath: '/explicit' }, async () => '/inferred')
    expect(args.repoPath).toBe('/explicit')
  })

  it('leaves args untouched for a command that takes no repo', async () => {
    const args = await resolveRepoArg('show', { id: 'pod-1' }, async () => '/inferred')
    expect(args.repoPath).toBeUndefined()
    expect(args.id).toBe('pod-1')
  })

  it('does not inject when inference yields nothing', async () => {
    const args = await resolveRepoArg('ready', {}, async () => undefined)
    expect(args.repoPath).toBeUndefined()
  })
})

/**
 * POD-3836. `podium issue` already rejected an unknown flag LATE, through its
 * strict zod schemas, with `unrecognized_keys`. Two things were still wrong and
 * both are the same bug: the message named no alternative, and the parser's
 * hand-maintained boolean list could disagree with the schema — a boolean the
 * list forgot ate the next token as its value (POD-1545).
 */
describe('unknown flags on podium issue', () => {
  const client = {} as never

  it('names the nearest declared flag', async () => {
    await expect(runIssueCli(['update', '--id', '5', '--priorty', '1'], client)).rejects.toThrow(
      /unknown flag --priorty \(did you mean --priority\?\)/,
    )
  })

  it('refuses before any request is made', async () => {
    const query = vi.fn()
    await expect(
      runIssueCli(['show', '--id', '5', '--audience', 'human'], {
        issues: { get: { query } },
      } as never),
    ).rejects.toThrow(/unknown flag --audience/)
    expect(query).not.toHaveBeenCalled()
  })

  it('reports an unknown COMMAND as such, not as an unknown flag on it', async () => {
    await expect(runIssueCli(['bogus', '--id', '5'], client)).rejects.toThrow(
      /unknown command: bogus/,
    )
  })

  it('reads a boolean flag off the schema, so it never swallows the next token', () => {
    // `recursive` is z.boolean() on `children`; the token after it is a positional.
    const { args, positionals } = parseIssueArgs(['children', '--recursive', '7'])
    expect(args).toMatchObject({ recursive: true })
    expect(positionals).toEqual(['7'])
  })

  it('still accepts the dispatcher-owned globals on every command', () => {
    const { args } = parseIssueArgs(['list', '--json', '--outside-scope'])
    expect(args).toMatchObject({ json: true, outsideScope: true })
  })
})
