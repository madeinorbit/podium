import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { asMutationId, firstAdminMemberId, type IssueId } from '@podium/model'
import { InMemoryOutboxStore, type OutboxRecord } from '@podium/sync/outbox'
import { fetchRequestHandler } from '@trpc/server/adapters/fetch'
import ts from 'typescript'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PodiumClientApi } from '../../../packages/client-core/src/api'
import { LiveFrameQueue } from '../../../packages/client-core/src/live/frame-queue'
import { LiveStore } from '../../../packages/client-core/src/live/live-store'
import type { NoticeSink } from '../../../packages/client-core/src/notices'
import { classifyRefusal } from '../../../packages/client-core/src/outbox'
import type { Replica } from '../../../packages/client-core/src/replica/contract'
import { openKernelEngineOutbox } from '../../../packages/client-core/src/runtime-root/outbox/kernel-outbox'
import { OutboxService } from '../../../packages/client-core/src/runtime-root/outbox/outbox-service'
import { SessionRegistry } from './live/relay'
import { appRouter } from './router'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import { OPERATOR, permissiveFixturePrincipal } from './test-support/capabilities'
import { requestPartsOf } from './test-support/request-parts'

// Step 0's boundary is the actual fetch adapter and the shipped client's
// classifier/submit adapter. No browser, pool, or second partition policy.
describe('definitive issue refusals (POD-5429)', () => {
  let registry: SessionRegistry

  beforeEach(async () => {
    registry = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await registry.sessionStore.repos.addRepo('/repo', registry.sessionStore.hostMachine!.id)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await registry.dispose()
  })

  const seed = async () => {
    const issue = await registry.issues.crud.create(registry.issues.reports.store.serverWriter, {
      repoPath: '/repo',
      title: 'subject',
      startNow: false,
      parentBranch: 'main',
    })
    if (issue.revision === undefined)
      throw new Error('a seeded issue must carry its server revision')
    return { ...issue, revision: issue.revision }
  }

  const projection = async (id: string) =>
    registry.issues.crud.store.projection(await registry.issues.crud.store.rowOrThrow(id))

  // The public delete/restore wrappers already accept repeated intents as
  // no-ops. Exercise a preparer's actual refusal through the common boundary
  // without changing that successful public contract.
  async function preparationRefusal(
    operation: () => Promise<unknown>,
    id: string,
    message: string,
  ) {
    const error = await operation().then(
      () => undefined,
      (cause: unknown) => cause,
    )
    expect(error).toBeInstanceOf(Error)
    vi.spyOn(registry.issues.crud, 'update').mockRejectedValueOnce(error)
    await refuse('update', { id, patch: { title: 'refused' } }, message)
  }

  async function request(command: string, input: unknown, router = 'issues') {
    const response = await fetchRequestHandler({
      endpoint: '/trpc',
      router: appRouter,
      req: new Request(`http://localhost/trpc/${router}.${command}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      }),
      createContext: () =>
        ({
          ...requestPartsOf(registry),
          repos: registry.services.repos,

          capability: OPERATOR,
          principal: permissiveFixturePrincipal(SELF_HOSTED_WORKSPACE_ID, OPERATOR, {
            parentSessionOf: () => undefined,
          }),
        }) as never,
    })
    return { status: response.status, body: await response.json() }
  }

  async function refuse(command: string, input: unknown, message: string) {
    const { status, body } = await request(command, input)
    const refusal = classifyRefusal(body.error)
    console.info(
      'refusal-count',
      JSON.stringify({ command, status, refusal: refusal?.kind ?? 'transient' }),
    )
    expect(status).toBe(409)
    expect(body.error).toMatchObject({ message, data: { code: 'CONFLICT', httpStatus: 409 } })
    expect(refusal).toEqual({ kind: 'conflict', message })
  }

  it('refuses an already-deleted issue without writing another revision', async () => {
    const issue = await seed()
    await registry.services.issueSessions.deleteIssue(
      registry.issues.reports.store.serverWriter,
      issue.id,
    )
    const before = await registry.issues.crud.store.rowOrThrow(issue.id)
    await preparationRefusal(
      () => registry.issues.crud.prepareSoftDelete(issue.id),
      issue.id,
      `issue ${issue.id} is already deleted`,
    )
    expect(await registry.issues.crud.store.rowOrThrow(issue.id)).toEqual(before)
  })

  it('refuses restoration of an issue that is not deleted', async () => {
    const issue = await seed()
    await preparationRefusal(
      () => registry.issues.crud.prepareRestore(issue.id),
      issue.id,
      `issue ${issue.id} is not deleted`,
    )
    expect(await projection(issue.id)).toEqual(issue)
  })

  it('refuses an update to a soft-deleted issue before any shared or per-user write', async () => {
    const issue = await seed()
    await registry.services.issueSessions.deleteIssue(
      registry.issues.reports.store.serverWriter,
      issue.id,
    )
    const before = await registry.issues.crud.store.rowOrThrow(issue.id)
    await refuse(
      'update',
      { id: issue.id, patch: { title: 'must survive locally' } },
      `issue ${issue.id} is deleted and cannot be updated`,
    )
    expect(await registry.issues.crud.store.rowOrThrow(issue.id)).toEqual(before)
  })

  it('preserves public delete and restore no-op results exactly', async () => {
    const issue = await seed()
    const report = await registry.issues.reports.get(issue.id)
    expect(await request('restore', { id: issue.id })).toEqual({
      status: 200,
      body: {
        result: { data: { issue: JSON.parse(JSON.stringify(report)), restoredSessionIds: [] } },
      },
    })
    const first = await request('delete', { id: issue.id })
    expect(first.status).toBe(200)
    expect(await request('delete', { id: issue.id })).toEqual(first)
  })

  it('keeps genuine faults as transient 500s', async () => {
    const issue = await seed()
    vi.spyOn(registry.issues.crud, 'update').mockRejectedValueOnce(
      new Error('database unavailable'),
    )
    const { status, body } = await request('update', { id: issue.id, patch: { title: 'retry' } })
    expect(status).toBe(500)
    expect(body.error.data.code).toBe('INTERNAL_SERVER_ERROR')
    expect(classifyRefusal(body.error)).toBeUndefined()
  })

  it('refuses a client-minted identity collision without overwriting the issue', async () => {
    const issue = await seed()
    await refuse(
      'create',
      { id: issue.id, repoPath: '/repo', title: 'collision', startNow: false },
      `refusing to reuse an existing issue id: ${issue.id}`,
    )
    expect(await projection(issue.id)).toEqual(issue)
  })

  it('refuses tucking unfinished work before touching per-user state', async () => {
    const issue = await seed()
    await refuse('setTucked', { id: issue.id, tucked: true }, `issue ${issue.id} is not finished`)
    expect(await projection(issue.id)).toEqual(issue)
  })

  it('refuses recording a repository root as an issue worktree', async () => {
    const issue = await seed()
    await preparationRefusal(
      () =>
        registry.issues.crud.update(registry.issues.reports.store.serverWriter, issue.id, {
          worktreePath: '/repo',
        }),
      issue.id,
      'refusing worktree path /repo: a repository root cannot be recorded as an issue worktree',
    )
    expect(await projection(issue.id)).toEqual(issue)
  })

  it('refuses a self-dependency', async () => {
    const issue = await seed()
    await refuse(
      'depAdd',
      { fromId: issue.id, toId: issue.id },
      'an issue cannot depend on itself (self-dep)',
    )
  })

  it('refuses a blocked-by edge on a phase at either end, but not other edge types', async () => {
    const task = await seed()
    const phase = await registry.issues.crud.create(registry.issues.reports.store.serverWriter, {
      repoPath: '/repo',
      title: 'Build',
      type: 'phase',
      startNow: false,
    })
    const hint = 'phases only group tasks and take no blocked-by edge'
    for (const [fromId, toId, ref] of [
      [task.id, phase.id, phase.id],
      [phase.id, task.id, phase.id],
    ]) {
      await refuse(
        'depAdd',
        { fromId, toId },
        `${ref} is a phase; ${hint}. Link the tasks instead: dep-add <later-task> <earlier-task>, from each task to the task whose output it needs`,
      )
    }
    await registry.issues.hierarchy.addDep(
      registry.issues.reports.store.serverWriter,
      task.id,
      phase.id,
      'related',
    )
    expect(await registry.issues.crud.store.deps.store.issues.listIssueDeps(task.id)).toEqual([
      expect.objectContaining({ toId: phase.id, type: 'related' }),
    ])
  })

  it('refuses retyping an issue with a blocked-by edge to a phase', async () => {
    const earlier = await seed()
    const later = await seed()
    await registry.issues.hierarchy.addDep(
      registry.issues.reports.store.serverWriter,
      later.id,
      earlier.id,
    )
    for (const id of [later.id, earlier.id]) {
      await refuse(
        'update',
        { id, patch: { type: 'phase' } },
        `${id} has a blocked-by edge; phases only group tasks and take none. Remove it with dep-remove first, or keep it a task`,
      )
    }
    expect((await registry.issues.crud.store.rowOrThrow(later.id)).type).toBe('task')
  })

  it('refuses dependency and containment cycles', async () => {
    const a = await seed()
    const b = await seed()
    await registry.issues.hierarchy.addDep(registry.issues.reports.store.serverWriter, a.id, b.id)
    await refuse(
      'depAdd',
      { fromId: b.id, toId: a.id },
      `dependency ${b.id} -> ${a.id} would create a dependency cycle: ${b.id} -> ${a.id} -> ${b.id}`,
    )
    await registry.issues.hierarchy.reparent(registry.issues.reports.store.serverWriter, b.id, a.id)
    await refuse(
      'reparent',
      { id: a.id, parentId: b.id },
      `reparent ${a.id} -> ${b.id} would create a containment cycle: ${a.id} -> ${b.id} -> ${a.id}`,
    )
  })

  it('refuses a missing panel item and incomplete artifact operations', async () => {
    const issue = await seed()
    await refuse(
      'panelApply',
      { id: issue.id, op: 'todo-done', index: 1 },
      'no item 1 (list has 0)',
    )
    await refuse('panelApply', { id: issue.id, op: 'artifact-add' }, 'artifact-add requires a path')
    await refuse(
      'panelApply',
      { id: issue.id, op: 'artifact-remove' },
      'artifact-remove requires an index or itemId',
    )
  })

  async function engine(input: object, expectedRevision?: number) {
    const inputs: unknown[] = []
    const api = {
      issues: {
        update: {
          mutate: async (wire: unknown) => {
            inputs.push(wire)
            const { body } = await request('update', wire)
            if (body.error)
              throw Object.assign(new Error(body.error.message), { data: body.error.data })
            return body.result.data
          },
        },
      },
    } as unknown as PodiumClientApi
    const user = firstAdminMemberId()
    const store = new InMemoryOutboxStore([
      {
        mutationId: asMutationId('refusal-proof'),
        command: { name: 'issues.update', version: 1, delivery: 'offline-eligible' },
        input,
        partitionKey: 'issue:subject',
        attribution: { actor: { kind: 'user', id: user }, onBehalfOf: user },
        state: 'queued',
        queuedAt: 1_000,
        attempts: 0,
        ...(expectedRevision === undefined ? {} : { expectedRevision }),
      } satisfies OutboxRecord,
    ])
    let now = 5_000
    const create = await openKernelEngineOutbox({
      store,
      principal: user,
      api,
      now: () => now,
      onDegraded: (detail) => {
        throw detail
      },
    })
    const outbox = create({
      api,
      replica: {} as Replica,
      notices: { error: () => {}, info: () => {} } as unknown as NoticeSink,
      isOnline: () => true,
    })
    return {
      outbox,
      inputs,
      store,
      advance: () => {
        now += 60_001
      },
    }
  }

  it('a typed refusal settles after one POST; the legacy bare-error arm retries', async () => {
    const issue = await seed()
    const original = registry.issues.crud.update.bind(registry.issues.crud)
    for (const bareError of [true, false]) {
      if (bareError)
        vi.spyOn(registry.issues.crud, 'update').mockRejectedValue(
          new Error('repository root cannot be recorded as an issue worktree'),
        )
      else vi.spyOn(registry.issues.crud, 'update').mockImplementation(original)
      const { outbox, inputs, store, advance } = await engine({
        id: issue.id,
        patch: { worktreePath: '/repo' },
      })
      try {
        await outbox.drain()
        advance()
        await outbox.drain()
        const records = await store.read()
        console.info(
          'retry-count',
          JSON.stringify({
            bareError,
            posts: inputs.length,
            pending: outbox.pending().length,
            state: records[0]?.state ?? 'retired',
          }),
        )
        expect(inputs).toHaveLength(bareError ? 2 : 1)
        expect(outbox.pending()).toHaveLength(bareError ? 1 : 0)
      } finally {
        outbox.dispose()
      }
    }
  })

  it('forwards an opt-in envelope revision and refuses its stale write', async () => {
    const issue = await seed()
    const base = issue.revision
    await registry.issues.crud.update(registry.issues.reports.store.serverWriter, issue.id, {
      title: 'accepted first',
    })
    // A recovery token lives on the envelope, independently of the command
    // input. Its current value must take precedence over a stale input copy.
    const { outbox, inputs } = await engine(
      { id: issue.id, patch: { title: 'stale recovery' } },
      base,
    )
    try {
      await outbox.drain()
      console.info(
        'revision-count',
        JSON.stringify({
          expectedRevision: base,
          wire: inputs[0],
          parked: outbox.deadLetters().length,
        }),
      )
      expect(inputs).toEqual([
        {
          id: issue.id,
          patch: { title: 'stale recovery' },
          mutationId: 'refusal-proof',
          expectedRevision: base,
        },
      ])
      expect(outbox.deadLetters()).toHaveLength(1)
      expect((await registry.issues.reports.get(issue.id))?.title).toBe('accepted first')
    } finally {
      outbox.dispose()
    }
  })

  it('the envelope revision overrides an older input copy on recovery', async () => {
    const issue = await seed()
    await registry.issues.crud.update(registry.issues.reports.store.serverWriter, issue.id, {
      title: 'accepted first',
    })
    const current = await projection(issue.id)
    const { outbox, inputs } = await engine(
      { id: issue.id, patch: { title: 'recovered' }, expectedRevision: issue.revision },
      current.revision,
    )
    try {
      await outbox.drain()
      expect(inputs).toEqual([
        {
          id: issue.id,
          patch: { title: 'recovered' },
          mutationId: 'refusal-proof',
          expectedRevision: current.revision,
        },
      ])
      expect(outbox.deadLetters()).toEqual([])
      expect((await projection(issue.id)).title).toBe('recovered')
    } finally {
      outbox.dispose()
    }
  })

  it('keeps ordinary absolute intents token-free and preserves their exact accepted result', async () => {
    const issue = await seed()
    const { outbox, inputs } = await engine({ id: issue.id, patch: { title: 'latest intent' } })
    try {
      await outbox.drain()
      expect(inputs).toEqual([
        { id: issue.id, patch: { title: 'latest intent' }, mutationId: 'refusal-proof' },
      ])
      const accepted = await projection(issue.id)
      expect(accepted).toEqual({
        ...issue,
        title: 'latest intent',
        revision: issue.revision + 1,
        updatedAt: expect.any(String),
      })
      expect(outbox.pending()).toEqual([])
    } finally {
      outbox.dispose()
    }
  })

  describe('Retry on latest', () => {
    /** The shipped outbox service over the real server, holding one record row. */
    async function recovering(held: () => { revision?: number } | undefined) {
      const sent: { id: string; expectedRevision?: number }[] = []
      const api = {
        sync: {
          submit: {
            mutate: async (envelope: { input: { id: string; expectedRevision?: number } }) => {
              sent.push(envelope.input)
              const { body } = await request('submit', envelope, 'sync')
              if (body.error)
                throw Object.assign(new Error(body.error.message), { data: body.error.data })
              return body.result.data
            },
          },
        },
      } as unknown as PodiumClientApi
      const service = new OutboxService({
        api,
        replica: { row: held } as unknown as Replica,
        live: new LiveStore({ now: () => 1 }),
        frames: new LiveFrameQueue({ enqueue: () => {}, dispose: () => {} }),
        notices: { error: () => {}, info: () => {} } as unknown as NoticeSink,
        connection: { onReconnected: () => () => {} },
        networkEnabled: true,
        isOnline: () => true,
        createOutboxFn: await openKernelEngineOutbox({
          store: new InMemoryOutboxStore([]),
          principal: firstAdminMemberId(),
          api,
          now: () => 5_000,
          onDegraded: (detail) => {
            throw detail
          },
        }),
      })
      return { service, queue: service.queue, sent }
    }
    const parkedReasons = (queue: OutboxService['queue']) =>
      queue.deadLetters().map((parked) => parked.reason.code)
    const someoneElseSaves = async (id: IssueId, title: string) => {
      await registry.issues.crud.update(registry.issues.reports.store.serverWriter, id, { title })
      return await projection(id)
    }

    it('goes through on the current revision; a second conflict in between keeps the Retry', async () => {
      const issue = await seed()
      let held = await someoneElseSaves(issue.id, 'theirs')
      const { service, queue, sent } = await recovering(() => held)
      try {
        await queue.enqueue('recordEdit', {
          kind: 'issueProjection',
          id: issue.id,
          patch: { title: 'mine' },
          expectedRevision: issue.revision,
        })
        await queue.drain()
        expect(parkedReasons(queue)).toEqual(['conflict'])

        const now = await someoneElseSaves(issue.id, 'theirs again')
        await service.recovery.retryOnLatest(queue.deadLetters()[0]!.entry.mutationId)
        expect(parkedReasons(queue)).toEqual(['conflict'])
        expect((await projection(issue.id)).title).toBe('theirs again')

        const second = held.revision
        held = now
        await service.recovery.retryOnLatest(queue.deadLetters()[0]!.entry.mutationId)
        expect(parkedReasons(queue)).toEqual([])
        expect((await projection(issue.id)).title).toBe('mine')
        expect(sent.map((input) => input.expectedRevision)).toEqual([
          issue.revision,
          second,
          now.revision,
        ])
      } finally {
        queue.dispose()
      }
    })

    it('a title goes without a revision when the device does not hold the task', async () => {
      const issue = await seed()
      await someoneElseSaves(issue.id, 'theirs')
      const { service, queue, sent } = await recovering(() => undefined)
      try {
        await queue.enqueue('recordEdit', {
          kind: 'issueProjection',
          id: issue.id,
          patch: { title: 'mine' },
          expectedRevision: issue.revision,
        })
        await queue.drain()
        await service.recovery.retryOnLatest(queue.deadLetters()[0]!.entry.mutationId)
        expect(parkedReasons(queue)).toEqual([])
        expect((await projection(issue.id)).title).toBe('mine')
        expect(sent[1]).not.toHaveProperty('expectedRevision')
      } finally {
        queue.dispose()
      }
    })

    it('a task deleted since is refused again, says so, and keeps the words and the Retry', async () => {
      const issue = await seed()
      await someoneElseSaves(issue.id, 'theirs')
      const { service, queue } = await recovering(() => undefined)
      try {
        await queue.enqueue('recordEdit', {
          kind: 'issueProjection',
          id: issue.id,
          patch: { title: 'mine' },
          expectedRevision: issue.revision,
        })
        await queue.drain()
        expect(parkedReasons(queue)).toEqual(['conflict'])
        await registry.services.issueSessions.deleteIssue(
          registry.issues.reports.store.serverWriter,
          issue.id,
        )
        await service.recovery.retryOnLatest(queue.deadLetters()[0]!.entry.mutationId)
        const [parked] = queue.deadLetters()
        expect(parked?.reason).toEqual({
          code: 'conflict',
          message: `issue ${issue.id} is deleted and cannot be updated`,
        })
        expect(parked?.entry.input).toMatchObject({ patch: { title: 'mine' } })
      } finally {
        queue.dispose()
      }
    })

    it('edited words go on the latest version too', async () => {
      const issue = await seed()
      const held = await someoneElseSaves(issue.id, 'theirs')
      const { service, queue } = await recovering(() => held)
      try {
        await queue.enqueue('recordEdit', {
          kind: 'issueProjection',
          id: issue.id,
          patch: { title: 'mine' },
          expectedRevision: issue.revision,
        })
        await queue.drain()
        const { entry } = queue.deadLetters()[0]!
        await service.recovery.edit(entry.mutationId, {
          ...(entry.input as object),
          patch: { title: 'mine, reworded' },
        })
        expect(parkedReasons(queue)).toEqual([])
        expect((await projection(issue.id)).title).toBe('mine, reworded')
      } finally {
        queue.dispose()
      }
    })
  })

  it('bounds refusal row reads and projection derivations at 1x and 4x', async () => {
    const counts = []
    const issue = await seed()
    let seeded = 1
    // Every issue-row read the repository serves (POD-6158: there is no issue
    // map to count reads of any more).
    const issues = registry.sessionStore.issues
    const reads = [
      'getIssue',
      'getIssueLive',
      'getIssues',
      'loadIssue',
      'loadIssues',
      'listIssueRows',
      'listIssueRowsWhere',
    ] as const
    for (const size of [16, 64]) {
      while (seeded < size) {
        await seed()
        seeded += 1
      }
      const spies = reads.map((name) => vi.spyOn(issues, name))
      const derive = vi.spyOn(registry.issues.reports, 'get')
      const { status } = await request('update', { id: issue.id, patch: { parentId: issue.id } })
      counts.push({
        size,
        status,
        rowReads: spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0),
        derivations: derive.mock.calls.length,
      })
      for (const spy of spies) spy.mockRestore()
      derive.mockRestore()
    }
    console.info('work-count', JSON.stringify(counts))
    expect(counts.map((count) => count.status)).toEqual([409, 409])
    const [one, four] = counts
    if (!one || !four) throw new Error('the work probe must record both corpus scales')
    expect(one.rowReads).toBeGreaterThan(0)
    expect(four.rowReads / one.rowReads).toBeLessThanOrEqual(1)
    expect(counts.map((count) => count.derivations)).toEqual([0, 0])
  })
})

// Every remaining bare Error is an explicitly reviewed fault, not a user/state
// precondition. This catches a planted bare Error anywhere in the audited issue
// command/service layer, even when a dynamic scenario does not reach it.
it('the issue refusal audit admits only declared genuine bare-error sites', () => {
  const base = join(import.meta.dirname, 'modules/issues')
  const files = [
    'registry.ts',
    'authority-arbitration.ts',
    'conflict.ts',
    ...readdirSync(join(base, 'service'))
      .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
      .map((name) => `service/${name}`),
  ]
  const faults: Record<string, string[]> = {
    'service/core.ts': [
      'persist(',
      'IssueStore read before init()',
      // A caller bug, not a precondition (POD-6287, design §4.3): a reassignment
      // is only ever written from a draft pinned to the revision it was cut from.
      'issue ${row.id}: a reassignment must be written from a pinned draft',
    ],
    'service/crud.ts': [
      'terminal evidence needs the permanent artifact store.',
      'permanent issue artifact storage is unavailable',
      'prepareSoftDelete(',
      'prepareRestore(',
    ],
    // Missing entries in the deck's already-joined maps are an internal graph
    // invariant, never a user precondition (POD-7196 construction audit repair).
    // A single resolved root must also produce its deck in the batch reader (POD-9313).
    'service/deck.ts': ['issue deck invariant: missing ', 'issue deck invariant: no deck of '],
    'service/attention.ts': ['attachSession unavailable:'],
    'service/workflow.ts': ['ensured.output', 'worktree add failed:'],
    'registry.ts': ['mail sending is not wired on this server'],
    'authority-arbitration.ts': ['nested issue arbitration scopes are not supported'],
    'conflict.ts': [
      'issues exp-rev arbitration rejected with unexpected reason',
      'issues exp-rev arbitration rejected an omitted revision',
    ],
  }
  let remaining = 0
  for (const file of files) {
    const source = ts.createSourceFile(
      file,
      readFileSync(join(base, file), 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    )
    const visit = (node: ts.Node) => {
      if (
        ts.isThrowStatement(node) &&
        node.expression &&
        ts.isNewExpression(node.expression) &&
        node.expression.expression.getText(source) === 'Error'
      ) {
        remaining += 1
        const message = node.expression.arguments?.[0]?.getText(source).replace(/^['"`]/, '') ?? ''
        expect(
          faults[file]?.some((prefix) => message.startsWith(prefix)),
          `${file}: undeclared bare Error: ${message}`,
        ).toBe(true)
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  console.info('audit-count', JSON.stringify({ remainingFaults: remaining }))
})
