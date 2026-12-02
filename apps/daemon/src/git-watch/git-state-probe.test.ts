/**
 * THE GIT STATE PROBE, SHARED BY SERVER AND DAEMON (POD-7677).
 *
 * `probeGitState` moved from the server to `@podium/model` unchanged, and the daemon now runs it
 * to answer the `gitStateProbeRequest` machine query. Every probe fixture below runs twice: through
 * the shared function, and through the daemon's answer to the query, with the request and the
 * result passed through JSON and their wire schemas as they travel. Both must give the same state.
 */
import {
  countDirtyOwn,
  type GitProbeIo,
  type GitProbeTarget,
  type IssueGitState,
  issueRefsPattern,
  parsePorcelainStatus,
  probeGitState as sharedProbe,
} from '@podium/model'
import {
  GitStateProbeRequestMessage,
  GitStateProbeResultMessage,
  gitProbeTargetToWire,
} from '@podium/protocol/daemon'
import { describe, expect, test } from 'vitest'
import { answerGitStateProbe } from './probe'

type Probe = (io: GitProbeIo, target: GitProbeTarget, now: string) => Promise<IssueGitState>

/** The daemon's run: the query as it travels, answered over the same scripted git. */
const daemonProbe: Probe = async (io, target, now) => {
  const request = GitStateProbeRequestMessage.parse(
    JSON.parse(
      JSON.stringify({
        type: 'gitStateProbeRequest',
        requestId: 'req-1',
        target: gitProbeTargetToWire(target),
        now,
      }),
    ),
  )
  const answer = GitStateProbeResultMessage.parse(
    JSON.parse(JSON.stringify(await answerGitStateProbe(request, io))),
  )
  expect(answer).toMatchObject({ type: 'gitStateProbeResult', requestId: 'req-1', ok: true })
  if (!answer.state) throw new Error(answer.error ?? 'no state')
  return answer.state
}

const io = (
  responses: Record<string, { ok: boolean; output: string }>,
  calls: Array<{ op: string; args?: Record<string, string> }> = [],
) => ({
  repoOp: async (op: string, _cwd: string, args?: Record<string, string>) => {
    calls.push({ op, args })
    const key = op === 'revListCount' ? `${op}:${args?.from}..${args?.to}` : op
    return responses[key] ?? { ok: false, output: '' }
  },
})

describe('parsePorcelainStatus', () => {
  test('branch header + dirty paths', () => {
    const r = parsePorcelainStatus(
      '## issue/98-viz...origin/issue/98-viz\n M apps/web/a.ts\n?? apps/web/b.ts',
    )
    expect(r.branch).toBe('issue/98-viz')
    expect(r.dirtyPaths).toEqual(['apps/web/a.ts', 'apps/web/b.ts'])
  })
  test('clean tree, plain branch', () => {
    const r = parsePorcelainStatus('## main')
    expect(r.branch).toBe('main')
    expect(r.dirtyPaths).toEqual([])
  })
  test('rename lines keep the post-rename path', () => {
    const r = parsePorcelainStatus('## main\nR  old.ts -> new.ts')
    expect(r.dirtyPaths).toEqual(['new.ts'])
  })
  test('detached HEAD → branch null', () => {
    expect(parsePorcelainStatus('## HEAD (no branch)').branch).toBeNull()
  })
  test('unborn branch → named branch', () => {
    expect(parsePorcelainStatus('## No commits yet on trunk').branch).toBe('trunk')
  })
})

describe('countDirtyOwn', () => {
  test('intersects absolute touched paths with repo-relative porcelain paths', () => {
    const touched = new Set(['/repo/apps/web/a.ts', '/repo/apps/web/c.ts'])
    expect(countDirtyOwn(['apps/web/a.ts', 'apps/web/b.ts'], touched)).toBe(1)
  })
  test('exact relative match also counts', () => {
    expect(countDirtyOwn(['a.ts'], new Set(['a.ts']))).toBe(1)
  })
  test('empty touched set → 0', () => {
    expect(countDirtyOwn(['a.ts'], new Set())).toBe(0)
  })
})

describe.each([
  ['the shared function', sharedProbe],
  ["the daemon's answer to the machine query", daemonProbe],
] as const)('probeGitState through %s', (_name, probeGitState: Probe) => {
  const now = '2026-07-20T12:00:00Z'

  test('private worktree: ahead + clean + upstream', async () => {
    const state = await probeGitState(
      io({
        statusProbe: { ok: true, output: '## issue/98-viz' },
        logHead: { ok: true, output: 'abc123\t2026-07-20T11:55:00Z' },
        'revListCount:@{u}..HEAD': { ok: true, output: '2' },
        'revListCount:main..HEAD': { ok: true, output: '3' },
      }),
      { cwd: '/wt', shared: false, parentBranch: 'main', branch: 'issue/98-viz' },
      now,
    )
    expect(state).toMatchObject({
      updatedAt: now,
      branch: 'issue/98-viz',
      shared: false,
      ahead: 3,
      dirtyFiles: 0,
      unpushed: 2,
      lastCommitAt: '2026-07-20T11:55:00Z',
    })
    expect(state.merged).toBeUndefined()
    expect(state.fallback).toBeUndefined()
  })

  test('private worktree at 0 ahead runs the merged check', async () => {
    const calls: Array<{ op: string }> = []
    const state = await probeGitState(
      io(
        {
          statusProbe: { ok: true, output: '## issue/98-viz' },
          'revListCount:main..HEAD': { ok: true, output: '0' },
          isMergedInto: { ok: true, output: '' },
        },
        calls,
      ),
      { cwd: '/wt', shared: false, parentBranch: 'main', branch: 'issue/98-viz' },
      now,
    )
    expect(state.merged).toBe(true)
    expect(calls.some((c) => c.op === 'isMergedInto')).toBe(true)
  })

  test('fresh branch still at its creation point is NOT merged', async () => {
    const state = await probeGitState(
      io({
        statusProbe: { ok: true, output: '## issue/143-fonts' },
        logHead: { ok: true, output: 'base00\t2026-07-20T10:00:00Z' },
        'revListCount:main..HEAD': { ok: true, output: '0' },
        isMergedInto: { ok: true, output: '' },
        branchReflog: { ok: true, output: 'base00' },
      }),
      { cwd: '/wt', shared: false, parentBranch: 'main', branch: 'issue/143-fonts' },
      now,
    )
    expect(state.merged).toBeUndefined()
  })

  test('branch that moved off its creation point and landed IS merged', async () => {
    const state = await probeGitState(
      io({
        statusProbe: { ok: true, output: '## issue/98-viz' },
        logHead: { ok: true, output: 'tip999\t2026-07-20T11:00:00Z' },
        'revListCount:main..HEAD': { ok: true, output: '0' },
        isMergedInto: { ok: true, output: '' },
        branchReflog: { ok: true, output: 'tip999\nmid555\nbase00' },
      }),
      { cwd: '/wt', shared: false, parentBranch: 'main', branch: 'issue/98-viz' },
      now,
    )
    expect(state.merged).toBe(true)
  })

  // POD-576: a stacked issue whose cut parent has landed stays "ahead" of that
  // frozen sibling ref, but its tip is an ancestor of main. The merged verdict
  // must not be gated on ahead === 0, and must also check the landing base.
  test('POD-576: ungated ancestry against landing base reports merged despite ahead > 0', async () => {
    const calls: Array<{ op: string; args?: Record<string, string> }> = []
    let isMergedCalls = 0
    const customIo = {
      repoOp: async (op: string, _cwd: string, args?: Record<string, string>) => {
        calls.push({ op, args })
        if (op === 'statusProbe') return { ok: true, output: '## issue/527-landed' }
        if (op === 'logHead') return { ok: true, output: 'tip527\t2026-08-07T12:00:00Z' }
        if (op === 'revListCount') {
          if (args?.from === 'issue/520-parent' && args?.to === 'HEAD')
            return { ok: true, output: '9' }
          return { ok: false, output: '' }
        }
        if (op === 'isMergedInto') {
          isMergedCalls += 1
          // Dead parent: tip is NOT an ancestor of the frozen sibling.
          if (args?.parentBranch === 'issue/520-parent') return { ok: false, output: '' }
          // Landing base: tip IS an ancestor of main.
          if (args?.parentBranch === 'main') return { ok: true, output: '' }
          return { ok: false, output: '' }
        }
        if (op === 'branchReflog') return { ok: true, output: 'tip527\nmid\nbase00' }
        return { ok: false, output: '' }
      },
    }
    const state = await probeGitState(
      customIo,
      {
        cwd: '/wt',
        shared: false,
        parentBranch: 'issue/520-parent',
        landingBranch: 'main',
        branch: 'issue/527-landed',
      },
      now,
    )
    expect(state.ahead).toBe(9)
    expect(state.merged).toBe(true)
    expect(isMergedCalls).toBeGreaterThanOrEqual(1)
    expect(calls.some((c) => c.op === 'isMergedInto' && c.args?.parentBranch === 'main')).toBe(true)
  })

  test('POD-576: ancestry runs even when ahead > 0 against the same parent', async () => {
    const calls: Array<{ op: string }> = []
    const state = await probeGitState(
      io(
        {
          statusProbe: { ok: true, output: '## issue/98-viz' },
          logHead: { ok: true, output: 'tip999\t2026-07-20T11:00:00Z' },
          'revListCount:main..HEAD': { ok: true, output: '3' },
          // isMergedInto false → not merged; the point is that we still called it.
          isMergedInto: { ok: false, output: '' },
        },
        calls,
      ),
      { cwd: '/wt', shared: false, parentBranch: 'main', branch: 'issue/98-viz' },
      now,
    )
    expect(state.ahead).toBe(3)
    expect(state.merged).toBeUndefined()
    expect(calls.some((c) => c.op === 'isMergedInto')).toBe(true)
  })

  // POD-1085. The regression these cover: `merge-base --is-ancestor` asks whether
  // a SHA is reachable, so rebasing the landing branch after a landing rewrites
  // the commits and un-merges work that unquestionably shipped.
  test('POD-1085: a landing stamp settles the merge axis with NO git call', async () => {
    const calls: Array<{ op: string }> = []
    const state = await probeGitState(
      io(
        {
          statusProbe: { ok: true, output: '## issue/1073-shortcuts' },
          logHead: { ok: true, output: 'newtip\t2026-08-14T23:07:00Z' },
          'revListCount:main..HEAD': { ok: true, output: '1' },
          // Ancestry would say NO — the rebase rewrote the landed commit. The
          // stamp must win, and must not even ask.
          isMergedInto: { ok: false, output: '' },
        },
        calls,
      ),
      {
        cwd: '/wt',
        shared: false,
        parentBranch: 'main',
        landingBranch: 'main',
        branch: 'issue/1073-shortcuts',
        landedAt: '2026-08-14T23:07:43.000Z',
      },
      now,
    )
    expect(state.merged).toBe(true)
    // The perf half of the claim: the settled case got CHEAPER, not dearer.
    expect(calls.some((c) => c.op === 'isMergedInto')).toBe(false)
    expect(calls.some((c) => c.op === 'branchReflog')).toBe(false)
  })

  test('POD-1085: marker fallback finds a hand-merge whose commits were rewritten', async () => {
    const calls: Array<{ op: string; args?: Record<string, string> }> = []
    const state = await probeGitState(
      io(
        {
          statusProbe: { ok: true, output: '## issue/900-hand' },
          logHead: { ok: true, output: 'tip\t2026-08-14T10:00:00Z' },
          'revListCount:main..HEAD': { ok: true, output: '2' },
          isMergedInto: { ok: false, output: '' },
          logIssueCommits: { ok: true, output: '144bd6aa8' },
        },
        calls,
      ),
      {
        cwd: '/wt',
        shared: false,
        parentBranch: 'main',
        landingBranch: 'main',
        branch: 'issue/900-hand',
        refsPattern: 'Podium-Issue: POD-900',
        createdAt: '2026-08-13T00:00:00.000Z',
        finished: true,
      },
      now,
    )
    expect(state.merged).toBe(true)
    // Bounded, or the miss case walks all of history on every landing-branch move.
    const grep = calls.find((c) => c.op === 'logIssueCommits')
    expect(grep?.args?.since).toBe('2026-08-13T00:00:00.000Z')
    expect(grep?.args?.ref).toBe('main')
  })

  test('POD-1085: an in-progress branch never pays for the marker fallback', async () => {
    const calls: Array<{ op: string }> = []
    const state = await probeGitState(
      io(
        {
          statusProbe: { ok: true, output: '## issue/901-wip' },
          logHead: { ok: true, output: 'tip\t2026-08-14T10:00:00Z' },
          'revListCount:main..HEAD': { ok: true, output: '4' },
          isMergedInto: { ok: false, output: '' },
          logIssueCommits: { ok: true, output: 'should-not-be-consulted' },
        },
        calls,
      ),
      {
        cwd: '/wt',
        shared: false,
        parentBranch: 'main',
        landingBranch: 'main',
        branch: 'issue/901-wip',
        refsPattern: 'Podium-Issue: POD-901',
        createdAt: '2026-08-13T00:00:00.000Z',
        finished: false,
      },
      now,
    )
    expect(state.merged).toBeUndefined()
    // The gate that keeps a main-move from fanning the fallback across every
    // open issue — an unmerged branch fails ancestry by design, forever.
    expect(calls.some((c) => c.op === 'logIssueCommits')).toBe(false)
  })

  test('POD-1085: a finished branch with no landing marker stays unmerged', async () => {
    const state = await probeGitState(
      io({
        statusProbe: { ok: true, output: '## issue/902-open' },
        logHead: { ok: true, output: 'tip\t2026-08-14T10:00:00Z' },
        'revListCount:main..HEAD': { ok: true, output: '2' },
        isMergedInto: { ok: false, output: '' },
        logIssueCommits: { ok: true, output: '' },
      }),
      {
        cwd: '/wt',
        shared: false,
        parentBranch: 'main',
        landingBranch: 'main',
        branch: 'issue/902-open',
        refsPattern: 'Podium-Issue: POD-902',
        createdAt: '2026-08-13T00:00:00.000Z',
        finished: true,
      },
      now,
    )
    expect(state.merged).toBeUndefined()
  })

  test('shared checkout ignores HEAD-delta commits but carries touched-file attribution', async () => {
    const calls: Array<{ op: string; args?: Record<string, string> }> = []
    const state = await probeGitState(
      io(
        {
          statusProbe: { ok: true, output: '## v3\n M apps/a.ts\n M apps/b.ts\n M apps/c.ts' },
          logHead: { ok: true, output: 'abc\t2026-07-20T11:00:00Z' },
        },
        calls,
      ),
      {
        cwd: '/repo',
        shared: true,
        parentBranch: 'v3',
        branch: null,
        commits: ['abc', 'def'],
        touched: new Set(['/repo/apps/a.ts']),
      },
      now,
    )
    expect(state.shared).toBe(true)
    expect(state.ahead).toBeUndefined()
    expect(state.commits).toEqual([])
    expect(state.dirtyFiles).toBe(3)
    expect(state.dirtyOwn).toBe(1)
    expect(state.fallback).toBeUndefined()
    // No merge-axis subprocesses on shared checkouts:
    expect(calls.some((c) => c.op === 'isMergedInto')).toBe(false)
    expect(calls.some((c) => c.args?.from === 'v3')).toBe(false)
  })

  test('shared checkout without attribution → fallback disclosed', async () => {
    const state = await probeGitState(
      io({ statusProbe: { ok: true, output: '## main\n M x.ts' } }),
      { cwd: '/repo', shared: true, parentBranch: 'main', branch: null },
      now,
    )
    expect(state.fallback).toBe(true)
    expect(state.dirtyOwn).toBeUndefined()
    expect(state.dirtyFiles).toBe(1)
  })

  test('shared checkout trusts marker commits and ignores the racy HEAD-delta ledger', async () => {
    const state = await probeGitState(
      io({
        statusProbe: { ok: true, output: '## main\n M x.ts' },
        logIssueCommits: { ok: true, output: 'sha1\nsha2' },
      }),
      {
        cwd: '/repo',
        shared: true,
        parentBranch: 'main',
        branch: null,
        commits: ['sha2', 'sha3'], // sha3 may belong to another shared session
        refsPattern: issueRefsPattern('POD-98'),
      },
      now,
    )
    expect(state.commits).toEqual(['sha1', 'sha2'])
    expect(state.fallback).toBeUndefined()
  })

  test('marker-only attribution (restart amnesia) still yields commits', async () => {
    const state = await probeGitState(
      io({
        statusProbe: { ok: true, output: '## main' },
        logIssueCommits: { ok: true, output: 'sha9' },
      }),
      {
        cwd: '/repo',
        shared: true,
        parentBranch: 'main',
        branch: null,
        refsPattern: issueRefsPattern('POD-98'),
      },
      now,
    )
    expect(state.commits).toEqual(['sha9'])
    expect(state.fallback).toBeUndefined()
    expect(state.dirtyOwn).toBeUndefined()
  })

  test('issueRefsPattern escapes ERE specials and matches both markers', () => {
    expect(issueRefsPattern('POD-98')).toBe('Podium-Issue: POD-98|\\[POD-98\\]')
    expect(issueRefsPattern('#98')).toBe('Podium-Issue: #98|\\[#98\\]')
  })

  test('no upstream → unpushed absent, not zero', async () => {
    const state = await probeGitState(
      io({ statusProbe: { ok: true, output: '## main' } }),
      { cwd: '/repo', shared: true, parentBranch: 'main', branch: null },
      now,
    )
    expect(state.unpushed).toBeUndefined()
  })
})
