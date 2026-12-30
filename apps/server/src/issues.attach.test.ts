import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  asAssistantConnectionId,
  asIssueId,
  asSessionId,
  asUserId,
  firstAdminMemberId,
  type IssueId,
  type SessionId,
  type SessionMeta,
} from '@podium/model'
import { formatIssueRef, SELF_REF_RULE, selfRefRule } from '@podium/protocol'
import { normalizeSettings } from '@podium/runtime'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { composeLedger } from './ledger-composition'
import { SessionRegistry } from './live/relay'
import { effectPublication } from './modules/effects/published-input'
import { type IssueDeps, IssueService } from './modules/issues/service'
import { seatText } from './modules/issues/service/seat'
import { issueGitTestPorts } from './modules/issues/service/test-plumbing'
import { appRouter } from './router'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import { OPERATOR, permissiveFixturePrincipal } from './test-support/capabilities'
import { openTestStore } from './test-support/open-test-store'
import { requestPartsOf } from './test-support/request-parts'
import { seedRows } from './test-support/seed-rows'
import { sessionReadPorts } from './test-support/session-facts'
import { seedSessionRow } from './test-support/session-row-seed'

// issue-as-workspace: attachSession / drafts / origin persistence (spec
// docs/internal/superpowers/specs/2026-07-06-issue-as-workspace-design.md).

const openedStores: Awaited<ReturnType<typeof openTestStore>>[] = []
afterEach(async () => {
  for (const store of openedStores.splice(0)) await store.close()
})

async function harness(
  sessions: SessionMeta[] = [],
  { repos = ['/r', '/elsewhere'] }: { repos?: readonly string[] } = {},
) {
  const store = await openTestStore(':memory:')
  openedStores.push(store)
  // Issues are placed under a machine that REPORTED their repo (2b803efb5), so
  // the fixture repos are reported by the host machine.
  for (const repo of repos) await store.repos.addRepo(repo, store.hostMachine!.id)
  const issueBySession = new Map<SessionId, IssueId | null>()
  const broadcast = vi.fn()
  // Worktree command endings use the data composition even in an isolated issue
  // service. Keep that composition and the service on the same real ledger.
  await store.attachChangeLog()
  const composition = composeLedger(store, {
    now: Date.now,
    effectExecutors: effectPublication([]),
  })
  composition.ledger.onAppended((changes) => {
    for (const change of changes) broadcast(change)
  })
  const deps: IssueDeps & { broadcast: ReturnType<typeof vi.fn> } = {
    store,
    ...sessionReadPorts(() =>
      sessions.map((s) => ({
        ...s,
        ...(issueBySession.get(s.sessionId)
          ? { issueId: asIssueId(issueBySession.get(s.sessionId)!) }
          : {}),
      })),
    ),
    getSettings: async () =>
      normalizeSettings({
        gitWorkflow: {
          defaultParentBranch: '',
          autoRebaseBeforeMerge: true,
        },
        sessionDefaults: { agent: 'claude-code' },
      }),
    spawnSession: vi.fn(async () => ({
      sessionId: asSessionId('s1'),
      machine: 'machine-under-test',
    })),
    readRepo: vi.fn(async () => ({ ok: true, output: '' })),
    resolveMachine: vi.fn(async () => store.hostMachine!.id),
    broadcast,
    ...issueGitTestPorts(),
    funnel: {
      run: async (op) => {
        await op.authorize?.()
        return await op.write()
      },
    },
    ledger: composition.writes.system('issues.server'),
    now: () => '2026-07-06T00:00:00.000Z',
    readSessionIssueId: async (sessionId) => issueBySession.get(sessionId) ?? null,
    setSessionIssueId: (_writer, sessionId, issueId) => {
      issueBySession.set(sessionId, issueId)
    },
  }
  return { store, deps, issueBySession, svc: await IssueService.create(deps) }
}

const sess = (sessionId: SessionId, cwd = '/x'): SessionMeta =>
  ({
    sessionId,
    agentKind: 'claude-code',
    title: 't',
    cwd,
    status: 'live',
    createdAt: '2026-06-30T00:00:00.000Z',
    finalActivityAt: '2026-06-30T00:00:00.000Z',
    origin: { kind: 'spawn' },
    archived: false,
  }) as unknown as SessionMeta

describe('origin/draft on create + wire', () => {
  it('defaults origin=human draft=false; honors explicit values', async () => {
    const { svc } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    expect(a.intentOrigin).toBe('human')
    expect(a.isDraftVessel).toBe(false)
    const b = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Draft',
      startNow: false,
      origin: 'agent',
      audience: 'agent',
      draft: true,
    })
    expect(b.intentOrigin).toBe('agent')
    expect(b.isDraftVessel).toBe(true)
  })

  it('round-trips origin/draft through the store', async () => {
    const { svc, store } = await harness()
    const b = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Draft',
      startNow: false,
      origin: 'agent',
      audience: 'agent',
      draft: true,
    })
    const row = (await store.issues.getIssue(b.id))!
    expect(row.origin).toBe('agent')
    expect(row.draft).toBe(true)
    // Read back through the service.
    expect((await svc.reports.get(b.id))!.draft).toBe(true)
    expect((await svc.reports.get(b.id))!.origin).toBe('agent')
  })

  it('retitling a draft clears draft; other updates do not', async () => {
    const { svc } = await harness()
    const d = await svc.attention.createDraftFor(svc.reports.store.serverWriter, '/r')
    expect(d.isDraftVessel).toBe(true)
    expect(d.stage).toBe('backlog')
    expect(
      (await svc.crud.update(svc.reports.store.serverWriter, d.id, { priority: 1 })).isDraftVessel,
    ).toBe(true)
    expect(
      (await svc.crud.update(svc.reports.store.serverWriter, d.id, { title: 'Real work' }))
        .isDraftVessel,
    ).toBe(false)
  })
})

describe('attachSession', () => {
  it('moves the session to the target issue and cleans up the empty draft', async () => {
    const { svc, issueBySession } = await harness([sess(asSessionId('s1'))])
    const draft = await svc.attention.createDraftFor(svc.reports.store.serverWriter, '/r')
    issueBySession.set(asSessionId('s1'), draft.id)
    const target = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Real',
      startNow: false,
    })
    const w = await svc.attention.attachSession(svc.reports.store.serverWriter, {
      sessionId: asSessionId('s1'),
      targetId: target.id,
    })
    expect(w.id).toBe(target.id)
    expect(issueBySession.get(asSessionId('s1'))).toBe(target.id)
    expect(await svc.reports.get(draft.id)).toBeNull() // empty draft deleted
    // D3 (POD-6108): attaching never takes the coordinator seat; splitting does.
    expect(w.coordinatorSessionId).toBeUndefined()
  })

  it('self-attach is a no-op', async () => {
    const { svc, issueBySession } = await harness([sess(asSessionId('s1'))])
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    issueBySession.set(asSessionId('s1'), a.id)
    const w = await svc.attention.attachSession(svc.reports.store.serverWriter, {
      sessionId: asSessionId('s1'),
      targetId: a.id,
    })
    expect(w.id).toBe(a.id)
    expect(await svc.reports.get(a.id)).not.toBeNull()
  })

  it('keeps a draft that still has sessions', async () => {
    const { svc, issueBySession } = await harness([
      sess(asSessionId('s1')),
      sess(asSessionId('s2')),
    ])
    const draft = await svc.attention.createDraftFor(svc.reports.store.serverWriter, '/r')
    issueBySession.set(asSessionId('s1'), draft.id)
    issueBySession.set(asSessionId('s2'), draft.id) // second session keeps the draft alive
    const target = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'T',
      startNow: false,
    })
    await svc.attention.attachSession(svc.reports.store.serverWriter, {
      sessionId: asSessionId('s1'),
      targetId: target.id,
    })
    expect(await svc.reports.get(draft.id)).not.toBeNull()
  })

  // Cross-issue reattach is blocked: moving off a real issue
  // strands it session-less and it falls out of the sidebar.
  it('blocks unconfirmed re-home off a real issue; confirmed --subissue works', async () => {
    const { svc, issueBySession } = await harness([
      sess(asSessionId('s1'), '/r/.worktrees/real'),
      sess(asSessionId('s2'), '/r/.worktrees/real'),
    ])
    const real = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'R',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, real.id, {
      worktreePath: '/r/.worktrees/real',
    })
    issueBySession.set(asSessionId('s1'), real.id)
    issueBySession.set(asSessionId('s2'), real.id)
    const other = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'O',
      startNow: false,
    })

    await expect(
      svc.attention.attachSession(svc.reports.store.serverWriter, {
        sessionId: asSessionId('s1'),
        targetId: other.id,
      }),
    ).rejects.toThrow(/attach blocked/)
    expect(issueBySession.get(asSessionId('s1'))).toBe(real.id) // unmoved

    // Self-attach stays a no-op without confirmation.
    expect(
      (
        await svc.attention.attachSession(svc.reports.store.serverWriter, {
          sessionId: asSessionId('s1'),
          targetId: real.id,
        })
      ).id,
    ).toBe(real.id)

    const unconfirmed = async () =>
      await svc.attention.attachSession(svc.reports.store.serverWriter, {
        sessionId: asSessionId('s1'),
        newSubissue: { title: 'Side quest', origin: 'agent' },
      })
    await expect(unconfirmed()).rejects.toThrow(/native subagent must not self-attach/)
    await expect(unconfirmed()).rejects.toThrow(/parent must attach it/)
    await expect(unconfirmed()).rejects.toThrow(/--confirm-rehome/)
    expect(issueBySession.get(asSessionId('s1'))).toBe(real.id)
    expect(
      (await svc.reports.list('/r')).filter((issue) => issue.parentId === real.id),
    ).toHaveLength(0)

    await svc.crud.setCoordinator(svc.reports.store.serverWriter, real.id, asSessionId('s2'))
    const child = await svc.attention.attachSession(svc.reports.store.serverWriter, {
      sessionId: asSessionId('s1'),
      newSubissue: { title: 'Side quest', origin: 'agent' },
      confirmRehome: true,
    })
    expect(child.parentId).toBe(real.id)
    expect(issueBySession.get(asSessionId('s1'))).toBe(child.id)
  })

  it('keeps a draft that owns a worktree or has children', async () => {
    const { svc, issueBySession } = await harness([sess(asSessionId('s1'))])
    const draft = await svc.attention.createDraftFor(svc.reports.store.serverWriter, '/r')
    await svc.crud.update(svc.reports.store.serverWriter, draft.id, {
      worktreePath: '/r/.worktrees/x',
    })
    issueBySession.set(asSessionId('s1'), draft.id)
    const target = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'T',
      startNow: false,
    })
    await svc.attention.attachSession(svc.reports.store.serverWriter, {
      sessionId: asSessionId('s1'),
      targetId: target.id,
    })
    expect(await svc.reports.get(draft.id)).not.toBeNull()
  })

  it('newSubissue creates a child of the current issue and moves there', async () => {
    const { svc, issueBySession } = await harness([
      sess(asSessionId('s1'), '/r/.worktrees/epic'),
      sess(asSessionId('s2'), '/r/.worktrees/epic'),
    ])
    const parent = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Epic',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, parent.id, {
      worktreePath: '/r/.worktrees/epic',
    })
    issueBySession.set(asSessionId('s1'), parent.id)
    issueBySession.set(asSessionId('s2'), parent.id)
    await svc.crud.setCoordinator(svc.reports.store.serverWriter, parent.id, asSessionId('s2'))
    const w = await svc.attention.attachSession(svc.reports.store.serverWriter, {
      sessionId: asSessionId('s1'),
      newSubissue: { title: 'Side quest', origin: 'human' },
      confirmRehome: true,
    })
    expect(w.title).toBe('Side quest')
    expect(w.parentId).toBe(parent.id)
    expect(w.intentOrigin).toBe('human')
    expect(w.isDraftVessel).toBe(false)
    expect(issueBySession.get(asSessionId('s1'))).toBe(w.id)
    expect(await svc.reports.get(parent.id)).not.toBeNull()
  })

  it("newSubissue takes the anchor's base parent branch, never a stack (POD-2065)", async () => {
    for (const [anchorParent, expected] of [
      ['master', 'master'],
      ['issue/7-base', 'main'],
    ] as const) {
      const { svc, issueBySession } = await harness([
        sess(asSessionId('s1'), '/r/.worktrees/epic'),
        sess(asSessionId('s2'), '/r/.worktrees/epic'),
      ])
      const parent = await svc.crud.create(svc.reports.store.serverWriter, {
        repoPath: '/r',
        title: 'Epic',
        parentBranch: anchorParent,
        startNow: false,
      })
      await svc.crud.update(svc.reports.store.serverWriter, parent.id, {
        worktreePath: '/r/.worktrees/epic',
      })
      issueBySession.set(asSessionId('s1'), parent.id)
      issueBySession.set(asSessionId('s2'), parent.id)
      await svc.crud.setCoordinator(svc.reports.store.serverWriter, parent.id, asSessionId('s2'))
      const w = await svc.attention.attachSession(svc.reports.store.serverWriter, {
        sessionId: asSessionId('s1'),
        newSubissue: { title: 'Side quest', origin: 'human' },
        confirmRehome: true,
      })
      expect(w.parentBranch).toBe(expected)
    }
  })

  it("newSubissue inherits the repository's base branch (POD-2065)", async () => {
    const { svc, store, issueBySession } = await harness([
      sess(asSessionId('s1'), '/r/.worktrees/epic'),
      sess(asSessionId('s2'), '/r/.worktrees/epic'),
    ])
    await seedRows(store, () =>
      store.repos.setRepoDefaultParentBranch(store.hostMachine!.id, '/r', 'release'),
    )
    const parent = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Epic',
      startNow: false,
    })
    expect(parent.parentBranch).toBe('release')
    await svc.crud.update(svc.reports.store.serverWriter, parent.id, {
      worktreePath: '/r/.worktrees/epic',
    })
    issueBySession.set(asSessionId('s1'), parent.id)
    issueBySession.set(asSessionId('s2'), parent.id)
    await svc.crud.setCoordinator(svc.reports.store.serverWriter, parent.id, asSessionId('s2'))
    const w = await svc.attention.attachSession(svc.reports.store.serverWriter, {
      sessionId: asSessionId('s1'),
      newSubissue: { title: 'Side quest', origin: 'human' },
      confirmRehome: true,
    })
    expect(w.parentBranch).toBe('release')
  })

  it('newSubissue with no current issue requires targetId as parent', async () => {
    const { svc, issueBySession } = await harness([sess(asSessionId('s1'))])
    await expect(
      svc.attention.attachSession(svc.reports.store.serverWriter, {
        sessionId: asSessionId('s1'),
        newSubissue: { title: 'x', origin: 'human' },
      }),
    ).rejects.toThrow(/no parent/)
    const parent = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'P',
      startNow: false,
    })
    const w = await svc.attention.attachSession(svc.reports.store.serverWriter, {
      sessionId: asSessionId('s1'),
      targetId: parent.id,
      newSubissue: { title: 'child', origin: 'human' },
    })
    expect(w.parentId).toBe(parent.id)
    expect(issueBySession.get(asSessionId('s1'))).toBe(w.id)
  })

  it('newSpinoff creates a TOP-LEVEL issue with a discovered-from edge and moves there (POD-85)', async () => {
    const { svc, issueBySession } = await harness([
      sess(asSessionId('s1'), '/r/.worktrees/origin'),
      sess(asSessionId('s2'), '/r/.worktrees/origin'),
    ])
    const origin = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Origin work',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, origin.id, {
      worktreePath: '/r/.worktrees/origin',
    })
    issueBySession.set(asSessionId('s1'), origin.id)
    issueBySession.set(asSessionId('s2'), origin.id)
    await svc.crud.setCoordinator(svc.reports.store.serverWriter, origin.id, asSessionId('s2'))
    const w = await svc.attention.attachSession(svc.reports.store.serverWriter, {
      sessionId: asSessionId('s1'),
      newSpinoff: { title: 'Adjacent discovery', origin: 'agent' },
      confirmRehome: true,
    })
    expect(w.title).toBe('Adjacent discovery')
    // Provenance, not containment: no parent, but a discovered-from edge back.
    expect(w.parentId ?? null).toBeNull()
    expect((await svc.reports.commandResult(w)).deps).toContainEqual({
      id: origin.id,
      type: 'discovered-from',
    })
    expect(issueBySession.get(asSessionId('s1'))).toBe(w.id)
    // Agent-created but immediately worked: NOT proposed — the session is on it.
    expect(w.stage).not.toBe('proposed')
    // The origin's tally of decomposition children is untouched.
    expect((await svc.reports.get(origin.id))?.childCount ?? 0).toBe(0)
  })

  it('requires an explicit active replacement coordinator in the unfinished source worktree', async () => {
    const { svc, issueBySession } = await harness([
      sess(asSessionId('s1'), '/r/.worktrees/parent'),
      // Explicitly attached but working from a child checkout: not an integration coordinator.
      sess(asSessionId('s2'), '/r/.worktrees/child'),
      sess(asSessionId('s3'), '/r/.worktrees/parent'),
    ])
    const parent = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Integration parent',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, parent.id, {
      worktreePath: '/r/.worktrees/parent',
    })
    for (const id of ['s1', 's2', 's3']) issueBySession.set(asSessionId(id), parent.id)

    const move = async () =>
      await svc.attention.attachSession(svc.reports.store.serverWriter, {
        sessionId: asSessionId('s1'),
        newSubissue: { title: 'Follow-on child', origin: 'agent' },
        confirmRehome: true,
      })
    await expect(move()).rejects.toThrow(/would lose its active coordination/)
    await expect(move()).rejects.toThrow(/coordinator 1 --set <sessionId>/)

    await svc.crud.setCoordinator(svc.reports.store.serverWriter, parent.id, asSessionId('s2'))
    await expect(move()).rejects.toThrow(/would lose its active coordination/)

    await svc.crud.setCoordinator(svc.reports.store.serverWriter, parent.id, asSessionId('s3'))
    expect((await move()).parentId).toBe(parent.id)
  })

  it('async predicate regression: an unmatched spinoff never reuses the first issue', async () => {
    const { svc, issueBySession } = await harness([sess(asSessionId('s1'))])
    const unrelated = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/elsewhere',
      title: 'Unrelated',
      startNow: false,
    })
    const origin = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Origin',
      startNow: false,
    })
    issueBySession.set(asSessionId('s1'), origin.id)
    const attached = await svc.attention.attachSession(svc.reports.store.serverWriter, {
      sessionId: asSessionId('s1'),
      newSpinoff: { title: 'A title matching nothing', origin: 'agent' },
      confirmRehome: true,
    })
    expect(attached.id).not.toBe(unrelated.id)
    expect(attached.id).not.toBe(origin.id)
    expect(attached.title).toBe('A title matching nothing')
    expect((await svc.reports.commandResult(attached)).deps).toContainEqual({
      id: origin.id,
      type: 'discovered-from',
    })
  })

  it('reuses accepted discovered work instead of minting a duplicate successor', async () => {
    const { svc, issueBySession } = await harness([
      sess(asSessionId('s1'), '/r/.worktrees/origin'),
      sess(asSessionId('s2'), '/r/.worktrees/origin'),
    ])
    const origin = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Origin',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, origin.id, {
      worktreePath: '/r/.worktrees/origin',
    })
    issueBySession.set(asSessionId('s1'), origin.id)
    issueBySession.set(asSessionId('s2'), origin.id)
    await svc.crud.setCoordinator(svc.reports.store.serverWriter, origin.id, asSessionId('s2'))
    const accepted = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Accepted successor',
      startNow: false,
    })
    await svc.hierarchy.addDep(
      svc.reports.store.serverWriter,
      accepted.id,
      origin.id,
      'discovered-from',
    )

    const attached = await svc.attention.attachSession(svc.reports.store.serverWriter, {
      sessionId: asSessionId('s1'),
      newSpinoff: { title: '  accepted   successor ', origin: 'agent' },
      confirmRehome: true,
    })
    expect(attached.id).toBe(accepted.id)
    expect(
      (await svc.reports.list('/r')).filter((issue) => issue.title === 'Accepted successor'),
    ).toHaveLength(1)
  })

  it('newSpinoff demands the same rehome confirmation and rejects --subissue combos', async () => {
    const { svc, issueBySession } = await harness([sess(asSessionId('s1'))])
    const origin = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Origin',
      startNow: false,
    })
    issueBySession.set(asSessionId('s1'), origin.id)
    await expect(
      svc.attention.attachSession(svc.reports.store.serverWriter, {
        sessionId: asSessionId('s1'),
        newSpinoff: { title: 'x', origin: 'agent' },
      }),
    ).rejects.toThrow(/--confirm-rehome/)
    await expect(
      svc.attention.attachSession(svc.reports.store.serverWriter, {
        sessionId: asSessionId('s1'),
        newSubissue: { title: 'a', origin: 'agent' },
        newSpinoff: { title: 'b', origin: 'agent' },
        confirmRehome: true,
      }),
    ).rejects.toThrow(/not both/)
    // Unattached session with no --id: nothing to spin off from.
    issueBySession.delete(asSessionId('s1'))
    await expect(
      svc.attention.attachSession(svc.reports.store.serverWriter, {
        sessionId: asSessionId('s1'),
        newSpinoff: { title: 'x', origin: 'human' },
      }),
    ).rejects.toThrow(/no origin/)
  })

  it('takes a pending origin worktree onto the spin-off', async () => {
    const repoOp = vi.fn(async (op: string) => {
      if (op === 'status') return { ok: true, output: '## issue/1-origin\n M file.ts\n' }
      if (op === 'isMergedInto') return { ok: false, output: '' }
      return { ok: true, output: '' }
    })
    const { svc, issueBySession, deps } = await harness([
      sess(asSessionId('s1'), '/r/.worktrees/o'),
    ])
    deps.readRepo = repoOp
    const origin = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Origin work',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, origin.id, {
      worktreePath: '/r/.worktrees/o',
      branch: 'issue/1-origin',
    })
    issueBySession.set(asSessionId('s1'), origin.id)
    const spun = await svc.attention.attachSession(svc.reports.store.serverWriter, {
      sessionId: asSessionId('s1'),
      newSpinoff: { title: 'Next hop', origin: 'agent' },
      confirmRehome: true,
    })
    // Worktree adoption is a detached follow-up; observe its persisted outcome.
    await expect
      .poll(async () => (await svc.reports.get(spun.id))?.worktreePath)
      .toBe('/r/.worktrees/o')
    expect((await svc.reports.get(spun.id))?.branch).toBe('issue/1-origin')
    expect((await svc.reports.get(spun.id))?.machineId).toBe(deps.store.hostMachine!.id)
    expect((await svc.reports.get(origin.id))?.worktreePath).toBeNull()
    expect((await svc.reports.get(origin.id))?.branch).toBeNull()
  })

  it('leaves a merged clean origin worktree for start to mint from main', async () => {
    const repoOp = vi.fn(async (op: string) => {
      if (op === 'status') return { ok: true, output: '## issue/1-origin\n' }
      if (op === 'isMergedInto') return { ok: true, output: '' }
      return { ok: true, output: '' }
    })
    const { svc, issueBySession, deps } = await harness([
      sess(asSessionId('s1'), '/r/.worktrees/o'),
    ])
    deps.readRepo = repoOp
    const origin = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Origin work',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, origin.id, {
      worktreePath: '/r/.worktrees/o',
      branch: 'issue/1-origin',
    })
    issueBySession.set(asSessionId('s1'), origin.id)
    const spun = await svc.attention.attachSession(svc.reports.store.serverWriter, {
      sessionId: asSessionId('s1'),
      newSpinoff: { title: 'Next hop', origin: 'agent' },
      confirmRehome: true,
    })
    await Promise.resolve()
    await Promise.resolve()
    expect((await svc.reports.get(spun.id))?.worktreePath).toBeNull()
    expect((await svc.reports.get(origin.id))?.worktreePath).toBe('/r/.worktrees/o')
  })

  it('does not take the worktree when the origin still has another session', async () => {
    const repoOp = vi.fn(async (op: string) => {
      if (op === 'status') return { ok: true, output: '## issue/1-origin\n M file.ts\n' }
      return { ok: true, output: '' }
    })
    const { svc, issueBySession, deps } = await harness([
      sess(asSessionId('s1'), '/r/.worktrees/o'),
      sess(asSessionId('s2'), '/r/.worktrees/o'),
    ])
    deps.readRepo = repoOp
    const origin = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Origin work',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, origin.id, {
      worktreePath: '/r/.worktrees/o',
      branch: 'issue/1-origin',
    })
    issueBySession.set(asSessionId('s1'), origin.id)
    issueBySession.set(asSessionId('s2'), origin.id)
    // s2 stays behind and coordinates, so POD-878's replacement rule is met and
    // the attach gets far enough to exercise the worktree hand-over decision.
    await svc.crud.setCoordinator(svc.reports.store.serverWriter, origin.id, asSessionId('s2'))
    const spun = await svc.attention.attachSession(svc.reports.store.serverWriter, {
      sessionId: asSessionId('s1'),
      newSpinoff: { title: 'Side quest', origin: 'agent' },
      confirmRehome: true,
    })
    await Promise.resolve()
    await Promise.resolve()
    expect((await svc.reports.get(spun.id))?.worktreePath).toBeNull()
    expect((await svc.reports.get(origin.id))?.worktreePath).toBe('/r/.worktrees/o')
  })

  it('throws without --id/--subissue and on unknown target', async () => {
    const { svc } = await harness([sess(asSessionId('s1'))])
    await expect(
      svc.attention.attachSession(svc.reports.store.serverWriter, { sessionId: asSessionId('s1') }),
    ).rejects.toThrow(/attach needs/)
    await expect(
      svc.attention.attachSession(svc.reports.store.serverWriter, {
        sessionId: asSessionId('s1'),
        targetId: 'iss_nope',
      }),
    ).rejects.toThrow()
  })
})

describe('soleOwnerForCwd', () => {
  it('resolves only when exactly one non-archived issue owns the cwd', async () => {
    const { svc } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, a.id, { worktreePath: '/r/.worktrees/a' })
    expect(await svc.reports.soleOwnerForCwd('/r/.worktrees/a/sub')).toBe(a.id)
    expect(await svc.reports.soleOwnerForCwd('/elsewhere')).toBeNull()
    const broad = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Broad',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, broad.id, {
      worktreePath: '/r/.worktrees',
    })
    expect(await svc.reports.soleOwnerForCwd('/r/.worktrees/a/sub')).toBe(a.id)

    const twin = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Twin',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, twin.id, {
      worktreePath: '/r/.worktrees/a',
    })
    expect(await svc.reports.soleOwnerForCwd('/r/.worktrees/a/sub')).toBeNull()
    await svc.crud.update(svc.reports.store.serverWriter, twin.id, { archived: true })
    expect(await svc.reports.soleOwnerForCwd('/r/.worktrees/a/sub')).toBe(a.id)

    await svc.crud.update(svc.reports.store.serverWriter, a.id, { archived: true })
    expect(await svc.reports.soleOwnerForCwd('/r/.worktrees/a')).toBe(broad.id)
    await svc.crud.update(svc.reports.store.serverWriter, broad.id, { archived: true })
    expect(await svc.reports.soleOwnerForCwd('/r/.worktrees/a')).toBeNull()
  })

  it('a registered repo main checkout never owns spawns (#582)', async () => {
    // `/r` is registered only AFTER the pre-existing claim below is modelled.
    const { svc, store } = await harness([], { repos: ['/other'] })
    const squatter = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/other',
      title: 'Squatter',
      startNow: false,
    })
    // Model a pre-existing claim: new claims on a registered root are refused.
    await svc.crud.update(svc.reports.store.serverWriter, squatter.id, { worktreePath: '/r' })
    await seedRows(store, () => store.repos.addRepo('/r', store.hostMachine!.id))
    await expect(
      svc.crud.update(svc.reports.store.serverWriter, squatter.id, { worktreePath: '/r' }),
    ).rejects.toThrow('a repository root cannot be recorded as an issue worktree')
    expect(await svc.reports.soleOwnerForCwd('/r')).toBeNull()
    expect(await svc.reports.soleOwnerForCwd('/r/sub')).toBeNull()
    // Dedicated worktrees under the root still attach.
    const wt = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Wt',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, wt.id, {
      worktreePath: '/r/.worktrees/wt',
    })
    expect(await svc.reports.soleOwnerForCwd('/r/.worktrees/wt')).toBe(wt.id)
  })
})

describe('prime draft/attach variants', () => {
  it('bound draft issue gets the retitle-or-attach instruction', async () => {
    const { svc } = await harness()
    const d = await svc.attention.createDraftFor(svc.reports.store.serverWriter, '/r')
    const text = await svc.reports.prime({ boundIssueId: d.id })
    expect(text).toContain('draft work item')
    expect(text).toContain('podium issue attach --id')
    expect(text).toContain('--title')
    expect(text).toContain('--description')
  })

  it('bound draft issue names its direct attachments for the agent', async () => {
    const { svc } = await harness()
    const d = await svc.attention.createDraftFor(svc.reports.store.serverWriter, '/r')
    await svc.crud.panelApply(svc.reports.store.serverWriter, d.id, {
      op: 'artifact-add',
      path: 'attachments/att-1/mock.png',
      title: 'mock.png',
    })

    const text = await svc.reports.prime({ boundIssueId: d.id })
    expect(text).toContain('User attachments on this draft:')
    expect(text).toContain('1. mock.png')
    expect(text).toContain(`podium issue artifact ${d.seq} --get <number>`)
  })

  it('bound real issue gets the spinoff-vs-subissue litmus re-home line (POD-85)', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    const text = await svc.reports.prime({ boundIssueId: a.id })
    // The issue's repo was reported by a machine (2b803efb5), so it has a
    // prefix and the self-reference is `PREFIX-seq`, not the prefixless `#seq`.
    const prefix = await store.repos.prefixForPath('/r')
    expect(prefix).toMatch(/^[A-Z]{2,5}$/)
    expect(text).toContain(
      `You are working on this issue — \`${formatIssueRef(prefix!, a.seq)}\` (A)`,
    )
    // POD-389: the opening line demonstrates the self-reference rule instead of
    // contradicting it, and the rule itself still ships in the same prime —
    // its example ref in the repo's own prefix (primePrefix), which the
    // prefix-less fixture used to leave at the `POD` fallback.
    expect(text).toContain(selfRefRule(prefix!))
    expect(text).toContain('podium issue attach --spinoff')
    expect(text).toContain('podium issue attach --subissue')
    expect(text).toContain('close with the new work untouched')
    expect(text).toContain('--confirm-rehome')
    expect(text).toContain('native subagent must not self-attach')
  })

  it('bound real issue with a prompt-derived title is told to retitle it now', async () => {
    const { svc } = await harness()
    const issue = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Please investigate why task naming stopped working correctly',
      startNow: false,
    })

    const text = await svc.reports.prime({ boundIssueId: issue.id })
    expect(text).toContain("This issue's title violates the 3–5 word rule")
    expect(text).toContain(`podium issue update --id ${issue.seq} --title "…"`)
  })

  it('bound real issue with a compliant title gets no retitle nudge', async () => {
    const { svc } = await harness()
    const issue = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Prompt-derived title correction',
      startNow: false,
    })

    expect(await svc.reports.prime({ boundIssueId: issue.id })).not.toContain(
      `podium issue update --id ${issue.seq} --title "…"`,
    )
  })

  it('the startup prime carries the real-issue retitle nudge', async () => {
    // What a driver's boundary context delivers at session start is exactly
    // this prime; the hook wire around it is the harness's codec, tested there.
    const { svc } = await harness()
    const issue = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Please investigate why task naming stopped working correctly',
      startNow: false,
    })
    const context = await svc.reports.prime({ boundIssueId: issue.id })
    expect(context).toContain(`podium issue update --id ${issue.seq} --title "…"`)
  })

  /**
   * The agent guide quotes SELF_REF_RULE verbatim so an agent reading docs gets
   * the same words as one reading prime. A hand-copied quote can drift; this is
   * what stops it. It lives HERE rather than beside the rule in
   * packages/protocol because that package typechecks under the lean base
   * config (`types: []`) on purpose — a `node:fs` import there reddens the
   * protocol typecheck and, through turbo, everything downstream of it.
   */
  it('the committed agent guide reproduces SELF_REF_RULE verbatim (POD-389)', () => {
    const guide = readFileSync(
      join(import.meta.dirname, '../../../docs/agents/podium-issues.md'),
      'utf8',
    )
    const flatten = (s: string) => s.replace(/^>\s?/gm, '').replace(/\s+/g, ' ').trim()
    expect(flatten(guide)).toContain(flatten(SELF_REF_RULE))
  })

  // Agents attached to their own freshly-retitled issue left it in `backlog`
  // forever: retitling names an issue but never advances its stage, and only
  // `claim` sets in_progress. Prime has to say so, in both places.
  it('draft prime tells the agent retitling leaves it in backlog', async () => {
    const { svc } = await harness()
    const d = await svc.attention.createDraftFor(svc.reports.store.serverWriter, '/r')
    const text = await svc.reports.prime({ boundIssueId: d.id })
    expect(text).toContain('--stage planning')
    expect(text).toContain('--stage in_progress')
  })

  it('bound issue still in backlog is told to advance the stage', async () => {
    const { svc } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    expect((await svc.reports.get(a.id))?.stage).toBe('backlog')
    expect(await svc.reports.prime({ boundIssueId: a.id })).toContain(
      'still in `backlog` but you are working it',
    )
  })

  it('bound issue past backlog is not nagged about its stage', async () => {
    const { svc } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    await svc.crud.claim(svc.reports.store.serverWriter, a.id)
    expect(await svc.reports.prime({ boundIssueId: a.id })).not.toContain('still in `backlog`')
  })
})

describe('store: sessions.issue_id round-trip', () => {
  it('persists and reloads issueId on session rows', async () => {
    const store = await openTestStore(':memory:')
    await seedRows(store, () =>
      seedSessionRow(store, fixtureWriteScope(), {
        id: asSessionId('sx'),
        ownerUserId: firstAdminMemberId(),
        agentKind: 'claude-code',
        cwd: '/r',
        title: 't',
        name: null,
        machineId: store.hostMachine!.id,
        originKind: 'spawn',
        conversationId: null,
        resumeKind: null,
        resumeValue: null,
        status: 'live',
        exitCode: null,
        durableLabel: 'podium-sx',
        createdAt: '2026-06-30T00:00:00.000Z',
        finalActivityAt: '2026-06-30T00:00:00.000Z',
        lastResumedAt: null,
        archived: false,
        workState: null,
        issueId: asIssueId('iss_1'),
      }),
    )
    const rows = await store.sessions.loadSessions()
    expect(rows.find((r) => r.id === 'sx')?.issueId).toBe('iss_1')
    // clearing round-trips too
    await seedRows(store, () =>
      seedSessionRow(store, fixtureWriteScope(), {
        ...rows.find((r) => r.id === 'sx')!,
        issueId: null,
      }),
    )
    expect((await store.sessions.loadSessions()).find((r) => r.id === 'sx')?.issueId).toBeNull()
  })
})

// D3 + D5 (POD-6108): a session becomes its issue's coordinator when it first
// creates a child under its OWN issue; the seat says who may talk to the user.
describe('coordinator seat', () => {
  const S = (id: string) => asSessionId(id)
  async function tree() {
    const sessions = [sess(S('root')), sess(S('helper')), sess(S('lead')), sess(S('worker'))]
    const h = await harness(sessions)
    const root = await h.svc.crud.create(h.svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Root',
      startNow: false,
    })
    h.issueBySession.set(S('root'), root.id)
    h.issueBySession.set(S('helper'), root.id)
    return { ...h, sessions, root }
  }
  const coordinatorOf = async (svc: IssueService, id: string) =>
    (await svc.reports.get(id))?.coordinatorSessionId

  it('the first child a session creates under its own issue makes it coordinator, once', async () => {
    const { svc, store, root } = await tree()
    await svc.crud.claim(svc.reports.store.serverWriter, root.id, { actorSessionId: S('helper') })
    expect(await coordinatorOf(svc, root.id)).toBeUndefined() // claim no longer seats

    await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Child A',
      startNow: false,
      parentId: root.id,
      startedBySession: S('root'),
    })
    expect(await coordinatorOf(svc, root.id)).toBe('root')
    // A later split by a teammate never replaces the seat.
    await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Child B',
      startNow: false,
      parentId: root.id,
      startedBySession: S('helper'),
    })
    expect(await coordinatorOf(svc, root.id)).toBe('root')

    const events = await store.events.listEventsSince(0, {
      kinds: ['issue.coordinator_set'],
      subject: root.id,
    })
    expect(events).toHaveLength(1)
    expect(events[0]?.payload).toMatchObject({ sessionId: 'root', cause: 'first-child' })
  })

  it("a child created under someone else's issue does not seat its creator", async () => {
    const { svc, issueBySession } = await tree()
    const other = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Other',
      startNow: false,
    })
    issueBySession.set(S('worker'), other.id)
    const elsewhere = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Elsewhere',
      startNow: false,
    })
    await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Not mine',
      startNow: false,
      parentId: elsewhere.id,
      startedBySession: S('worker'),
    })
    expect(await coordinatorOf(svc, elsewhere.id)).toBeUndefined()
  })

  it('only a session with no coordinator above it is the top seat', async () => {
    const { svc, root, issueBySession, sessions } = await tree()
    // Before any split nobody coordinates, so every session talks to the user,
    // and its seat line says the role is open (POD-2062).
    const open = await svc.reports.seatFor(S('helper'))
    expect(open).toMatchObject({ kind: 'top', coordinates: false, claimable: expect.any(String) })
    expect(seatText(open)).toContain(
      `This issue has no active coordinator. If the user named you coordinator or you orchestrate other agent sessions, claim it: \`podium issue coordinator ${(open as { claimable: string }).claimable} --claim\`.`,
    )

    const phase = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Phase',
      startNow: false,
      parentId: root.id,
      startedBySession: S('root'),
    })
    issueBySession.set(S('lead'), phase.id)
    issueBySession.set(S('worker'), phase.id)

    expect(await svc.reports.seatFor(S('root'))).toEqual({ kind: 'top', coordinates: true })
    expect(await svc.reports.seatFor(S('helper'))).toMatchObject({
      kind: 'below',
      coordinates: false,
      coordinator: { issueId: root.id, sessionId: 'root' },
    })
    // No coordinator on the phase yet: its sessions ask the root's.
    expect(await svc.reports.seatFor(S('worker'))).toMatchObject({
      kind: 'below',
      coordinator: { issueId: root.id },
    })

    // The lead splits its phase: it leads that phase, and still asks the root.
    await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Task',
      startNow: false,
      parentId: phase.id,
      startedBySession: S('lead'),
    })
    expect(await svc.reports.seatFor(S('lead'))).toMatchObject({
      kind: 'below',
      coordinates: true,
      coordinator: { issueId: root.id },
    })
    // The nearest coordinator wins.
    expect(await svc.reports.seatFor(S('worker'))).toMatchObject({
      kind: 'below',
      coordinator: { issueId: phase.id, sessionId: 'lead' },
    })

    // A coordinator that can no longer answer does not count.
    const lead = sessions.find((s) => s.sessionId === 'lead')!
    ;(lead as { archived: boolean }).archived = true
    expect(await svc.reports.seatFor(S('worker'))).toMatchObject({
      coordinator: { issueId: root.id },
    })
    await svc.crud.close(svc.reports.store.serverWriter, root.id)
    expect((await svc.reports.seatFor(S('worker'))).kind).toBe('top')
  })

  it('prime tells a session below a coordinator where to ask', async () => {
    const { svc, root } = await tree()
    await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Split',
      startNow: false,
      parentId: root.id,
      startedBySession: S('root'),
    })
    const ref = await svc.reports.niceRef((await svc.reports.get(root.id))!)
    const helper = await svc.reports.prime({ boundIssueId: root.id, sessionId: S('helper') })
    expect(helper).toContain(`you work under the coordinator of ${ref}`)
    expect(helper).toContain(
      `podium mail send --to ${ref} --body "…" --expect-response --outside-scope`,
    )
    const top = await svc.reports.prime({ boundIssueId: root.id, sessionId: S('root') })
    expect(top).toContain('you talk to the user directly')
    expect(top).toContain('You coordinate this issue')
  })

  it('a top session its person’s assistant started learns which one, while it is connected', async () => {
    const { svc, store, root, sessions, issueBySession } = await tree()
    const me = firstAdminMemberId()
    const bot = asAssistantConnectionId('conn-grok')
    const strangers = asAssistantConnectionId('conn-of-another-member')
    const connected = async (id: typeof bot, memberId: typeof me) =>
      await store.assistantConnections.insert({
        id,
        memberId,
        clientId: 'https://grok.example/client.json',
        clientName: 'Grok',
        nickname: 'My "bot"',
        repos: null,
        agentProfileId: null,
        defaults: { machineId: null, agent: null, model: null, effort: null },
        createdAt: '2026-07-06T00:00:00.000Z',
        lastUsedAt: null,
        revokedAt: null,
        allTasks: true,
        pausedAt: null,
        legacyHome: null,
      })
    await seedRows(store, async () => {
      await connected(bot, me)
      await connected(strangers, asUserId('someone-else'))
    })
    const task = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'From the bot',
      startNow: false,
      parentId: root.id,
      ownerUserId: me,
      createdByActor: `connection:${bot}`,
    })
    issueBySession.set(S('worker'), task.id)
    // The task is the assistant's: whoever started the agent.
    const seat = await svc.reports.seatFor(S('worker'))
    expect(seat).toMatchObject({ kind: 'top', assistant: 'My "bot"' })
    expect(seatText(seat)).toContain('The assistant "My \\"bot\\"" started this work for the user')
    // The agent is the assistant's, on a task of the person's own.
    Object.assign(sessions.find((one) => one.sessionId === 'helper')!, {
      spawnedBy: `connection:${bot}`,
    })
    expect(await svc.reports.seatFor(S('helper'))).toMatchObject({ assistant: 'My "bot"' })
    // Another member's assistant is not one this session's person reads through.
    Object.assign(sessions.find((one) => one.sessionId === 'lead')!, {
      spawnedBy: `connection:${strangers}`,
    })
    issueBySession.set(S('lead'), root.id)
    expect(await svc.reports.seatFor(S('lead'))).not.toHaveProperty('assistant')

    // Below a coordinator nothing changes.
    await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Split',
      startNow: false,
      parentId: root.id,
      startedBySession: S('root'),
    })
    const below = await svc.reports.seatFor(S('worker'))
    expect(below.kind).toBe('below')
    expect(seatText(below)).not.toContain('assistant')

    // Revoked: the normal text.
    await svc.crud.close(svc.reports.store.serverWriter, root.id)
    expect(await svc.reports.seatFor(S('worker'))).toMatchObject({ assistant: 'My "bot"' })
    await seedRows(store, () => store.assistantConnections.end(bot, '2026-07-07T00:00:00.000Z'))
    expect(seatText(await svc.reports.seatFor(S('worker')))).not.toContain('assistant')
  })
})

describe('draft cleanup on the attachment command', () => {
  it('attaches the last draft session atomically under the command provenance', async () => {
    const store = await openTestStore(':memory:')
    const registry = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
    try {
      await store.repos.addRepo('/r', store.hostMachine!.id)
      const writer = registry.issues.reports.store.serverWriter
      const draft = await registry.issues.attention.createDraftFor(writer, '/r')
      const target = await registry.issues.crud.create(writer, {
        repoPath: '/r',
        title: 'Named work',
        startNow: false,
      })
      const sessionId = asSessionId('draft-session')
      await seedRows(store, () =>
        seedSessionRow(store, fixtureWriteScope(), {
          id: sessionId,
          ownerUserId: firstAdminMemberId(),
          agentKind: 'claude-code',
          cwd: '/r',
          title: 'Draft session',
          name: null,
          machineId: store.hostMachine!.id,
          originKind: 'spawn',
          conversationId: null,
          resumeKind: null,
          resumeValue: null,
          status: 'exited',
          exitCode: 0,
          durableLabel: 'podium-draft-session',
          createdAt: '2026-12-01T00:00:00.000Z',
          finalActivityAt: '2026-12-01T00:00:00.000Z',
          lastResumedAt: null,
          archived: false,
          workState: null,
          issueId: draft.id,
        }),
      )
      const caller = appRouter.createCaller({
        ...requestPartsOf(registry),
        repos: {} as never,
        capability: OPERATOR,
        principal: permissiveFixturePrincipal(SELF_HOSTED_WORKSPACE_ID, OPERATOR, {
          parentSessionOf: () => undefined,
        }),
      })
      const ledger = registry.changeLedger
      const cursor = await ledger.cursor()
      const mutationId = 'attach-last-draft-session'
      const command = {
        mutationId,
        command: 'issues.attachSession',
        version: 1,
        input: { sessionId, targetId: target.id },
      }
      const deleteIssue = store.issues.deleteIssue.bind(store.issues)
      const failPurge = vi.spyOn(store.issues, 'deleteIssue').mockImplementationOnce(async (id) => {
        await deleteIssue(id)
        throw new Error('draft purge failed')
      })
      try {
        await expect(caller.sync.submit(command)).rejects.toThrow('draft purge failed')
      } finally {
        failPurge.mockRestore()
      }
      expect((await store.sessions.getSession(sessionId))?.issueId).toBe(draft.id)
      expect(await store.issues.getIssue(draft.id)).not.toBeNull()
      expect(
        await store.events.listEventsSince(0, {
          kinds: ['issue.session_attached'],
          subject: target.id,
        }),
      ).toEqual([])
      expect(await ledger.cursor()).toBe(cursor)

      // The failed cleanup leaves no receipt: the same command can retry the
      // entire move, with its draft removal and change rows in the same commit.
      const result = await caller.sync.submit(command)

      expect(result).toMatchObject({ outcome: 'applied', replayed: false })
      expect((await store.sessions.getSession(sessionId))?.issueId).toBe(target.id)
      expect(await store.issues.getIssue(draft.id)).toBeNull()
      const events = await store.events.listEventsSince(0, {
        kinds: ['issue.session_attached'],
        subject: target.id,
      })
      expect(events).toHaveLength(1)
      expect(events[0]?.payload).toMatchObject({ sessionId, from: draft.id })
      const changes = await store.sync.changesSince(cursor)
      expect(changes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ entity: 'session', entityId: sessionId, mutationId }),
          expect.objectContaining({
            entity: 'issueProjection',
            entityId: draft.id,
            op: 'remove',
            mutationId,
          }),
        ]),
      )
      const committedCursor = await ledger.cursor()
      expect(await caller.sync.submit(command)).toEqual({ ...result, replayed: true })
      expect(await ledger.cursor()).toBe(committedCursor)
      expect(
        await store.events.listEventsSince(0, {
          kinds: ['issue.session_attached'],
          subject: target.id,
        }),
      ).toHaveLength(1)
    } finally {
      await registry.dispose()
    }
  })
})
