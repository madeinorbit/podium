/**
 * GIT WATCHING ON THE DAEMON, THE SERVER'S HALF (POD-7677; ADR 15 D2, D6).
 *
 * The server no longer asks a machine about branches. It works out which refs each machine
 * watches (the `git-watched-refs` setting), stores the tips the machine reports (`gitRefTip`),
 * and refreshes the issues watching a ref whose stored tip moved. These tests drive the issue
 * service with a fake machine: `repoOp` answers the git steps of a refresh from a script and
 * records every call, so a test can see that watching itself sends nothing to the machine
 * (no `revParseVerify` anywhere), and a report is applied through the production report kind.
 *
 * The numbers in the test names are the acceptance criteria of POD-7677.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  asIssueId,
  asSessionId,
  firstAdminMemberId,
  type IssueGitState,
  type MachineId,
} from '@podium/model'
import { GIT_WATCHED_REFS_SETTING_KEY } from '@podium/protocol/daemon'
import { normalizeSettings } from '@podium/runtime'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { userCommandPrincipal } from '../../command-principal'
import { ledgerFor } from '../../ledger-composition'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import type { SessionStore } from '../../store'
import { endCommandAsMachine, openFreeCommands } from '../../test-support/machine-command-end'
import { TEST_MACHINE_ID } from '../../test-support/machine-id'
import { openTestStore } from '../../test-support/open-test-store'
import { seedRows } from '../../test-support/seed-rows'
import { sessionReadPorts } from '../../test-support/session-facts'
import { countStatements } from '../../test-support/statement-count'
import { MachineQueryRefused } from '../machine-queries/refusal'
import { gitRefTipReport, type MachineReportPorts } from '../machine-reports/definitions'
import type { MachineReportApplyContext } from '../machine-reports/registry'
import { MachineSettingsRegistry, MachineSettingsService } from '../machine-settings'
import { GIT_PROBE_FANOUT, GitRefWatch, gitWatchedRefsSetting } from './git-ref-watch'
import { type IssueDeps, IssueService } from './service'
import { issueTestPlumbing } from './service/test-plumbing'

const AS_OPERATOR = userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, firstAdminMemberId(), 'admin')
const REPO = '/repo'

type RepoOpFn = (
  op: string,
  cwd: string,
  args?: Record<string, string>,
) => Promise<{ ok: boolean; output: string }>

/**
 * A branch one commit ahead of `main` whose reflog shows it moved off its creation point.
 * `isMergedInto` is absent until a test marks the branch landed.
 */
const unlandedScript = (): Record<string, string> => ({
  statusProbe: '## issue/1',
  logHead: 'sha-tip\t2026-07-20T11:00:00Z',
  'revListCount:main..HEAD': '1',
  branchReflog: 'sha-tip\nsha-created',
})

const markLanded = (script: Record<string, string>) => {
  script.isMergedInto = ''
  script['revListCount:main..HEAD'] = '0'
}

const opened: SessionStore[] = []
afterEach(async () => {
  for (const store of opened.splice(0)) await store.close().catch(() => {})
})

it.each([5, 200])('measures a connected-machine recheck with %i live issues', async (size) => {
  const h = await harness()
  const id = await h.create('first')
  await h.plant(id)
  const first = await h.store.issues.getIssue(id)
  if (!first) throw new Error('missing fixture issue')
  await seedRows(h.store, async () => {
    for (let i = 1; i < size; i++)
      await h.store.issues.upsertIssue(fixtureWriteScope(), {
        ...first,
        id: asIssueId(`iss_watch_cost_${i}`),
        seq: first.seq + i,
        branch: `issue/cost-${i}`,
        worktreePath: `${REPO}/cost-${i}`,
      })
  })
  const registry = new MachineSettingsRegistry()
  registry.define(gitWatchedRefsSetting)
  const send = vi.fn()
  const settings = new MachineSettingsService({
    store: h.store,
    registry,
    link: { connected: () => true, supports: () => true, send },
  })
  const watch = new GitRefWatch({
    store: h.store,
    refresh: async () => {},
    settingChanged: (machineId) =>
      settings.changed('machine', machineId, GIT_WATCHED_REFS_SETTING_KEY),
  })
  const unchanged = await countStatements(h.store, () =>
    watch.landingBasesChanged([TEST_MACHINE_ID]),
  )
  expect(send).not.toHaveBeenCalled()
  await h.store.repos.invalidateRegistry()
  const cold = await countStatements(h.store, () => watch.landingBasesChanged([TEST_MACHINE_ID]))
  expect(send).not.toHaveBeenCalled()
  await seedRows(h.store, () =>
    h.store.repos.setRepoDefaultParentBranch(TEST_MACHINE_ID, REPO, 'develop'),
  )
  const changed = await countStatements(h.store, () => watch.landingBasesChanged([TEST_MACHINE_ID]))
  expect(send).toHaveBeenCalledOnce()
  expect(send.mock.calls[0]?.[1]).toMatchObject({
    type: 'machineSettingSet',
    value: {
      refs: [
        { repoPath: REPO, ref: 'develop' },
        { repoPath: REPO, ref: 'main' },
      ],
    },
  })
  const offline = await countStatements(h.store, () => watch.landingBasesChanged([]))
  expect(offline.statements).toBe(0)
  console.info(
    `git watch recheck: issues=${size} unchanged=${unchanged.statements} cold=${cold.statements} changed=${changed.statements}`,
  )
  // Both sizes share one repository: the existing per-repository reads do not grow with issues.
  // The recompute runs in a transaction, and a transaction reads the repository registry from
  // its rows, once per transaction unit: every recheck reads `repos` and `repo_prefixes`, warm
  // or cold, so the two counts are equal. (Four fewer since POD-8378: the registry no longer
  // runs SQLite's `PRAGMA data_version` check before each of its reads.)
  expect(unchanged.statements).toBe(8)
  expect(cold.statements).toBe(8)
  expect(changed.statements).toBe(16)
})

/**
 * The issue service over a store. The fixture explicitly rechecks watched refs after writes;
 * the production local-refresh wiring is covered by the Core process tests. It refreshes
 * through the git workflow. `script` answers the git steps; an op it does not name answers `ok` with no output
 * (so worktree creation succeeds) unless `strict`.
 */
async function harness(
  opts: {
    script?: Record<string, string>
    strict?: boolean
    path?: string
    gitState?: IssueDeps['gitState']
    refresh?: (id: string) => Promise<void>
  } = {},
) {
  const store = await openTestStore(opts.path ?? ':memory:', TEST_MACHINE_ID)
  opened.push(store)
  if ((await store.repos.listRepos(TEST_MACHINE_ID)).length === 0) {
    await seedRows(store, async () => await store.repos.addRepo(REPO, TEST_MACHINE_ID))
  }
  const script = opts.script ?? unlandedScript()
  const answer: RepoOpFn = async (op, _cwd, args) => {
    const key =
      op === 'revListCount'
        ? `${op}:${args?.from}..${args?.to}`
        : op === 'revParseVerify'
          ? `${op}:${args?.ref}`
          : op
    const output = script[key]
    if (output !== undefined) return { ok: true, output }
    return opts.strict ? { ok: false, output: '' } : { ok: true, output: '' }
  }
  const repoOp = vi.fn<RepoOpFn>(answer)
  const settingChanged = vi.fn(async (_machineId: MachineId) => {})
  const plumbing = issueTestPlumbing(() => {}, { store })
  const deps: IssueDeps = {
    resolveMachine: async () => TEST_MACHINE_ID,
    store,
    ...sessionReadPorts(() => []),
    getSettings: async () =>
      normalizeSettings({
        gitWorkflow: { defaultParentBranch: 'main', autoRebaseBeforeMerge: true },
        sessionDefaults: { agent: 'claude-code' },
      }),
    spawnSession: vi.fn(async () => ({ sessionId: asSessionId('s1'), machine: 'm' })),
    readRepo: repoOp as unknown as IssueDeps['readRepo'],
    ...plumbing,
    ...(opts.gitState ? { gitState: opts.gitState } : {}),
    setSessionArchived: vi.fn(),
    now: () => '2026-07-20T00:00:00.000Z',
  }
  const svc = await IssueService.create(deps)
  const watch = new GitRefWatch({
    store,
    refresh: opts.refresh ?? (async (id) => await svc.gitWorkflow.refreshGitState(id)),
    settingChanged,
  })
  const w = watch
  let seq = 0

  /** Recheck the fixture machine, then drain refreshes a report started. */
  const settle = async (): Promise<void> => {
    await w.landingBasesChanged([TEST_MACHINE_ID])
    await w.idle()
  }

  /** The machine reports a tip, applied as the report service applies it. */
  const report = async (ref: string, tip: string, repoPath = REPO): Promise<boolean> => {
    const body = { repoPath, ref, tip }
    seq += 1
    const ctx = {
      machineId: TEST_MACHINE_ID,
      seq,
      now: Date.now(),
      ports: { gitRefs: w },
    } as unknown as MachineReportApplyContext<MachineReportPorts>
    // A kind gives `apply` or `applyMany` (POD-8012); this one gives `apply`.
    const apply = gitRefTipReport.apply
    if (!apply) throw new Error('gitRefTip saves one report at a time')
    const moved = await store.transact(async () => await apply(body, ctx))
    gitRefTipReport.afterCommit?.(moved, body, ctx)
    await w.idle()
    return moved
  }

  /** The refs the machine watches, as its stored setting names them. */
  const watched = async (machineId: MachineId = TEST_MACHINE_ID) => {
    await settle()
    return JSON.parse((await store.gitWatch.list(machineId))?.refs ?? '[]') as {
      repoPath: string
      ref: string
    }[]
  }

  const create = async (title: string) =>
    (
      await svc.crud.create(svc.reports.store.serverWriter, {
        repoPath: REPO,
        title,
        startNow: false,
      })
    ).id

  /**
   * Give an issue a worktree and a branch directly in the store, as a fixture: this bypasses
   * the issue writes, so the list is brought up to date by hand.
   */
  const plant = async (id: string, parentBranch = 'main'): Promise<void> => {
    const row = await store.issues.getIssue(id)
    if (!row) throw new Error(`no row for ${id}`)
    row.worktreePath = `${REPO}/wt-${row.seq}`
    row.branch = `issue/${row.seq}`
    row.parentBranch = parentBranch
    await seedRows(store, () => store.issues.upsertIssue(fixtureWriteScope(), row))
    await w.landingBasesChanged([TEST_MACHINE_ID])
  }

  const gitState = async (id: string): Promise<IssueGitState | undefined> =>
    (await svc.reports.get(id))?.gitState

  const ops = () => repoOp.mock.calls.map(([op]) => op)

  return {
    store,
    svc,
    watch: w,
    script,
    repoOp,
    answer,
    settingChanged,
    settle,
    report,
    watched,
    create,
    plant,
    gitState,
    ops,
  }
}

describe('POD-7677 the server watches no branch itself', () => {
  it('stores a first tip and refreshes nothing, and sends the machine no rev-parse (2, 4)', async () => {
    const h = await harness({ strict: true })
    const id = await h.create('one')
    await h.plant(id)
    expect(await h.watched()).toEqual([{ repoPath: REPO, ref: 'main' }])
    expect(h.settingChanged).toHaveBeenCalledWith(TEST_MACHINE_ID)

    expect(await h.report('main', 'tip-1')).toBe(false)

    expect(h.repoOp).not.toHaveBeenCalled()
    expect(await h.store.gitWatch.tip(TEST_MACHINE_ID, REPO, 'main')).toBe('tip-1')
    expect(await h.gitState(id)).toBeUndefined()
  })

  it('refreshes a branch merged from another checkout when the reported tip moves (2)', async () => {
    const h = await harness({ strict: true })
    const id = await h.create('one')
    await h.plant(id)
    await h.report('main', 'tip-1')

    await h.svc.gitWorkflow.refreshGitState(id)
    expect(await h.gitState(id)).toMatchObject({ shared: false, ahead: 1 })
    expect((await h.gitState(id))?.merged).toBeUndefined()

    // Somebody fast-forwards main from a different checkout; the machine reports the new tip.
    markLanded(h.script)
    expect(await h.report('main', 'tip-2')).toBe(true)

    expect(await h.gitState(id)).toMatchObject({ ahead: 0, merged: true })
    expect(h.ops()).not.toContain('revParseVerify')
  })

  it('refreshes every issue watching the moved ref', async () => {
    const h = await harness({ strict: true })
    const a = await h.create('a')
    const b = await h.create('b')
    await h.plant(a)
    await h.plant(b)
    expect(await h.watched()).toEqual([{ repoPath: REPO, ref: 'main' }])
    await h.report('main', 'tip-1')

    markLanded(h.script)
    await h.report('main', 'tip-2')

    expect(await h.gitState(a)).toMatchObject({ merged: true })
    expect(await h.gitState(b)).toMatchObject({ merged: true })
  })

  it('takes the same tip again for no movement, so a ref read again after a gap refreshes nothing (7)', async () => {
    const h = await harness({ strict: true })
    const id = await h.create('one')
    await h.plant(id)
    await h.report('main', 'tip-1')

    // The daemon could not read the ref for a while (it reports nothing then), then reads it
    // again unmoved: the same tip is not movement.
    expect(await h.report('main', 'tip-1')).toBe(false)
    expect(h.repoOp).not.toHaveBeenCalled()
    expect(await h.store.gitWatch.tip(TEST_MACHINE_ID, REPO, 'main')).toBe('tip-1')
  })

  it('does not store a tip of a ref the machine does not watch', async () => {
    const h = await harness({ strict: true })
    const id = await h.create('one')
    await h.plant(id)

    expect(await h.report('release', 'tip-1')).toBe(false)
    expect(await h.store.gitWatch.tips(TEST_MACHINE_ID)).toEqual([])
  })

  it('watches neither a shared checkout nor an issue without a branch', async () => {
    const h = await harness({ strict: true })
    await h.create('shared')
    const branchless = await h.create('branchless')
    await h.plant(branchless)
    const row = await h.store.issues.getIssue(branchless)
    if (!row) throw new Error('no row')
    row.branch = null
    await seedRows(h.store, () => h.store.issues.upsertIssue(fixtureWriteScope(), row))
    await h.watch.landingBasesChanged([TEST_MACHINE_ID])

    expect(await h.watched()).toEqual([])
    expect(await h.store.gitWatch.list(TEST_MACHINE_ID)).toMatchObject({ refs: '[]' })
  })

  // POD-576: a stacked issue's cut parent freezes when that sibling lands. The landing moves
  // main, so the machine watches the landing base as well as the dead parent.
  it('watches a stacked issue on both its parent branch and the landing base, and refreshes it when main moves (6)', async () => {
    const script: Record<string, string> = {
      statusProbe: '## issue/1',
      logHead: 'sha-tip\t2026-08-07T12:00:00Z',
      'revListCount:issue/520-parent..HEAD': '9',
      branchReflog: 'sha-tip\nsha-created',
    }
    const h = await harness({ script, strict: true })
    const id = await h.create('stacked')
    await h.plant(id, 'issue/520-parent')
    expect(await h.watched()).toEqual([
      { repoPath: REPO, ref: 'issue/520-parent' },
      { repoPath: REPO, ref: 'main' },
    ])

    await h.report('issue/520-parent', 'parent-tip-frozen')
    await h.report('main', 'main-tip-1')
    expect(h.repoOp).not.toHaveBeenCalled()
    await h.svc.gitWorkflow.refreshGitState(id)
    expect(await h.gitState(id)).toMatchObject({ ahead: 9 })
    expect((await h.gitState(id))?.merged).toBeUndefined()

    // Somebody lands the stack on main from another checkout. The cut parent stays put.
    h.repoOp.mockImplementation(async (op, cwd, args) =>
      op === 'isMergedInto'
        ? args?.parentBranch === 'main'
          ? { ok: true, output: '' }
          : { ok: false, output: '' }
        : await h.answer(op, cwd, args),
    )
    expect(await h.report('main', 'main-tip-2')).toBe(true)

    expect(await h.gitState(id)).toMatchObject({ ahead: 9, merged: true })
    expect(h.ops()).not.toContain('revParseVerify')
  })

  it(`refreshes 50 watching issues in batches of at most ${GIT_PROBE_FANOUT} (8)`, async () => {
    let inFlight = 0
    let most = 0
    const refreshed: string[] = []
    const h = await harness({
      strict: true,
      refresh: async (id) => {
        inFlight += 1
        most = Math.max(most, inFlight)
        await new Promise((resolve) => setTimeout(resolve, 2))
        refreshed.push(id)
        inFlight -= 1
      },
    })
    const ids: string[] = []
    for (let i = 0; i < 50; i++) ids.push(await h.create(`issue ${i}`))
    for (const id of ids) {
      const row = await h.store.issues.getIssue(id)
      if (!row) throw new Error('no row')
      row.worktreePath = `${REPO}/wt-${row.seq}`
      row.branch = `issue/${row.seq}`
      await seedRows(h.store, () => h.store.issues.upsertIssue(fixtureWriteScope(), row))
    }
    await h.watch.landingBasesChanged([TEST_MACHINE_ID])
    await h.report('main', 'tip-1')
    expect(refreshed).toEqual([])

    await h.report('main', 'tip-2')

    expect([...refreshed].sort()).toEqual([...ids].sort())
    expect(most).toBe(GIT_PROBE_FANOUT)
  })

  it('keeps the stored tips over a server restart, so the first report after it is compared with a real tip (4)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'podium-git-watch-'))
    const path = join(dir, 'podium.sqlite')
    try {
      const first = await harness({ path, strict: true })
      const id = await first.create('one')
      await first.plant(id)
      await first.report('main', 'tip-1')
      await first.store.close()

      // A new server process: nothing of the watch is held in memory.
      const refresh = vi.fn(async () => {})
      const again = await harness({ path, strict: true, refresh })
      expect(await again.store.gitWatch.tip(TEST_MACHINE_ID, REPO, 'main')).toBe('tip-1')
      expect(await again.report('main', 'tip-1')).toBe(false)
      expect(refresh).not.toHaveBeenCalled()
      expect(await again.report('main', 'tip-2')).toBe(true)
      expect(refresh).toHaveBeenCalledWith(id)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('POD-7677 every write that changes what is watched updates the list (5)', () => {
  /** Start an issue: its worktree is made on the machine (every git step answers ok). */
  async function started() {
    const h = await harness()
    const id = await h.create('one')
    await h.svc.gitWorkflow.start(id)
    return { h, id }
  }

  it('worktree create', async () => {
    const h = await harness()
    const id = await h.create('one')
    expect(await h.watched()).toEqual([])
    h.settingChanged.mockClear()

    await h.svc.gitWorkflow.start(id)

    expect(await h.watched()).toEqual([{ repoPath: REPO, ref: 'main' }])
    expect(h.settingChanged).toHaveBeenCalledWith(TEST_MACHINE_ID)
  })

  it('worktree free, and the tip of the ref nobody watches any more is deleted', async () => {
    const { h, id } = await started()
    ledgerFor(h.store, { now: Date.now, effectExecutors: { get: () => undefined } })
    await h.store.machines.upsertMachine({
      id: TEST_MACHINE_ID,
      name: 'host',
      hostname: 'host',
      tokenHash: 'test',
      ownerUserId: firstAdminMemberId(),
      assignment: { server: false, agentExecution: true },
    })
    const row = (await h.store.issues.getIssue(id))!
    await seedRows(
      h.store,
      async () =>
        await h.store.issues.upsertIssue(fixtureWriteScope(), {
          ...row,
          worktreePendingSince: null,
        }),
    )
    await h.report('main', 'tip-1')
    h.repoOp.mockImplementation(async (op) =>
      op === 'status'
        ? { ok: false, output: "fatal: cannot change to '/x': No such file or directory" }
        : { ok: true, output: '' },
    )

    const freed = await h.svc.gitWorkflow.freeWorktreeKeepBranch(id, AS_OPERATOR)

    expect(freed).toMatchObject({ ok: true, worktreeFreed: 'asked' })
    await endCommandAsMachine(h.store, (await openFreeCommands(h.store))[0]!, {
      state: 'succeeded',
      result: { outcome: 'gone' },
    })
    expect(await h.watched()).toEqual([])
    expect(await h.store.gitWatch.tips(TEST_MACHINE_ID)).toEqual([])
  })

  it('archive', async () => {
    const { h, id } = await started()
    expect(await h.watched()).toEqual([{ repoPath: REPO, ref: 'main' }])

    await h.svc.crud.update(h.svc.reports.store.serverWriter, id, { archived: true })

    expect(await h.watched()).toEqual([])
  })

  it('delete, then restore', async () => {
    const { h, id } = await started()
    await h.report('main', 'tip-1')

    const del = await h.svc.crud.prepareSoftDelete(id)
    await seedRows(h.store, async () => await del.write(fixtureWriteScope()))
    expect(await h.watched()).toEqual([])
    expect(await h.store.gitWatch.tips(TEST_MACHINE_ID)).toEqual([])

    const restore = await h.svc.crud.prepareRestore(id)
    await seedRows(h.store, async () => await restore.write(fixtureWriteScope()))
    expect(await h.watched()).toEqual([{ repoPath: REPO, ref: 'main' }])
  })

  it('parent branch change', async () => {
    const { h, id } = await started()
    await h.svc.crud.update(h.svc.reports.store.serverWriter, id, { parentBranch: 'issue/9' })
    expect(await h.watched()).toEqual([
      { repoPath: REPO, ref: 'issue/9' },
      { repoPath: REPO, ref: 'main' },
    ])
    await h.report('issue/9', 'tip-9')

    await h.svc.crud.update(h.svc.reports.store.serverWriter, id, { parentBranch: 'main' })

    expect(await h.watched()).toEqual([{ repoPath: REPO, ref: 'main' }])
    expect(await h.store.gitWatch.tips(TEST_MACHINE_ID)).toEqual([])
  })

  it('landing base change', async () => {
    const { h } = await started()
    expect(await h.watched()).toEqual([{ repoPath: REPO, ref: 'main' }])
    h.settingChanged.mockClear()

    await seedRows(h.store, async () => {
      await h.store.repos.setRepoDefaultParentBranch(TEST_MACHINE_ID, REPO, 'develop')
    })
    await h.watch.landingBasesChanged([TEST_MACHINE_ID])

    expect(await h.watched()).toEqual([
      { repoPath: REPO, ref: 'develop' },
      { repoPath: REPO, ref: 'main' },
    ])
    expect(h.settingChanged).toHaveBeenCalledWith(TEST_MACHINE_ID)
  })

  it('a write that changes nothing watched sends nothing', async () => {
    const { h, id } = await started()
    await h.settle()
    h.settingChanged.mockClear()

    await h.svc.crud.update(h.svc.reports.store.serverWriter, id, { title: 'renamed' })

    await h.settle()
    expect(h.settingChanged).not.toHaveBeenCalled()
  })
})

describe('POD-7677 one question answers the whole git state (9)', () => {
  it('asks the machine once where it asked once per git step', async () => {
    const before = await harness({ strict: true })
    const a = await before.create('one')
    await before.plant(a)
    await before.svc.gitWorkflow.refreshGitState(a)
    // The test-only scripted query port runs the shared probe over individual git answers: status, head,
    // the two counts and the ancestry check.
    expect(before.ops()).toEqual([
      'statusProbe',
      'logHead',
      'revListCount',
      'revListCount',
      'isMergedInto',
    ])

    const answered: IssueGitState = {
      updatedAt: '2026-07-20T00:00:00.000Z',
      branch: 'issue/1',
      shared: false,
      dirtyFiles: 0,
      ahead: 1,
    }
    const gitState = vi.fn(async () => answered)
    const after = await harness({ strict: true, gitState })
    const b = await after.create('one')
    await after.plant(b)
    await after.svc.gitWorkflow.refreshGitState(b)

    expect(gitState).toHaveBeenCalledTimes(1)
    expect(gitState).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: `${REPO}/wt-1`, parentBranch: 'main', shared: false }),
      (await after.store.issues.getIssue(b))?.machineId ?? undefined,
      '2026-07-20T00:00:00.000Z',
    )
    expect(after.repoOp).not.toHaveBeenCalled()
    expect(await after.gitState(b)).toMatchObject({ ahead: 1 })
  })

  it('keeps the last state when the machine cannot answer', async () => {
    let fail = false
    const gitState = vi.fn(async (): Promise<IssueGitState> => {
      if (fail) throw new MachineQueryRefused('machine-offline')
      return {
        updatedAt: '2026-07-20T00:00:00.000Z',
        branch: 'issue/1',
        shared: false,
        dirtyFiles: 0,
        ahead: 3,
      }
    })
    const h = await harness({ strict: true, gitState })
    const id = await h.create('one')
    await h.plant(id)
    await h.svc.gitWorkflow.refreshGitState(id)
    expect(await h.gitState(id)).toMatchObject({ ahead: 3 })

    fail = true
    await expect(h.svc.gitWorkflow.refreshGitState(id)).resolves.toBeUndefined()
    expect(await h.gitState(id)).toMatchObject({ ahead: 3 })
  })
})
