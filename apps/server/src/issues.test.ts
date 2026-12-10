import { spawnSync } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { blobKey } from '@podium/blob-store'
import { LocalBlobStorage } from '@podium/blob-store/local'
import {
  asAccountId,
  asArtifactId,
  asIssueId,
  asMachineId,
  asSessionId,
  asThreadId,
  asUserId,
  awaitingMergeOf,
  type DescendantTip,
  firstAdminMemberId,
  type IssueId,
  type MachineId,
  type SessionMeta,
  type SessionMetaInput,
  sameWorktreePath,
  type UserId,
} from '@podium/model'
import { formatIssueRef } from '@podium/protocol'
import { normalizeSettings } from '@podium/runtime'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { repoOpCommand } from '../../daemon/src/repo-op'
import { systemPrincipal, userCommandPrincipal } from './command-principal'
import { sessionsForIssue } from './issue-util'
import { MODEL_CATALOG_VERSION } from './model-catalog'
import { complete } from './modules/inference/complete'
import { PendingUploadStore } from './modules/issues/pending-uploads'
import { type IssueDeps, IssueService } from './modules/issues/service'
import { IssueAssistantDigestModule } from './modules/issues/service/assistant'
import { ARTIFACT_READ_CAP_BYTES } from './modules/issues/service/crud'
import { issueTestPlumbing } from './modules/issues/service/test-plumbing'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import type { SessionStore } from './store'
import { memberFacts } from './store/fixtures/test-support'
import { artifactStoreOnDisk } from './test-support/artifact-store'
import { captureLogs } from './test-support/capture-logs'
import { seedLegacyKeyCredential } from './test-support/legacy-key-credential'
import { TEST_MACHINE_ID } from './test-support/machine-id'
import { openTestStore } from './test-support/open-test-store'
import { seedMailboxRow } from './test-support/seed-issue-mail'
import { seedMessage } from './test-support/seed-message'
import { seedRows } from './test-support/seed-rows'
import { metasAsFacts, sessionReadPorts } from './test-support/session-facts'
import { seedSessionRow } from './test-support/session-row-seed'
import { uploadMoveTestWorker } from './test-support/upload-move-worker'
import { recordUploadClaim } from './test-support/upload-row'

/** The fixture's caller. `addComment` requires a principal (POD-1315) — these
 *  tests exercise the operator seam, so they say so rather than defaulting. */
const AS_OPERATOR = userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, firstAdminMemberId(), 'admin')

async function harness(sessions: SessionMeta[] = [], opts: { originUrl?: string } = {}) {
  const store = await openTestStore(':memory:', TEST_MACHINE_ID)
  // Issues are placed on a machine that reported their repo (2b803efb5 refuses
  // implicit placement), so the fixture's repo is reported by the host machine.
  // Without an origin its identity is derived from the host and path; a test
  // that moves an issue between checkouts BY IDENTITY passes `originUrl`.
  await seedRows(
    store,
    async () => await store.repos.addRepo('/r', store.hostMachine!.id, opts.originUrl),
  )
  const setSessionArchived = vi.fn()
  const clearSessionOffer = vi.fn()
  const onWorktreesChanged = vi.fn()
  /** Every change row the service published — see `issueTestPlumbing`. */
  const broadcast = vi.fn()
  const deps: IssueDeps & { broadcast: ReturnType<typeof vi.fn> } = {
    store,
    ...sessionReadPorts(() => sessions),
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
    repoOp: vi.fn(async () => ({ ok: true, output: '' })),
    resolveMachine: vi.fn(async () => store.hostMachine!.id),
    broadcast,
    ...issueTestPlumbing((msg) => broadcast(msg), { store }),
    setSessionArchived,
    clearSessionOffer,
    onWorktreesChanged,
    now: () => '2026-06-30T00:00:00.000Z',
  }
  return {
    store,
    deps,
    svc: await IssueService.create(deps),
    setSessionArchived,
    clearSessionOffer,
    onWorktreesChanged,
  }
}

/** A stored member as `IssueArtifactStore.readStream` answers it; null when absent. */
function streamedMember(member: { bytes: Buffer; contentType: string } | undefined) {
  if (!member) return null
  return {
    body: new Response(new Uint8Array(member.bytes)).body as ReadableStream<Uint8Array>,
    contentType: member.contentType,
    size: member.bytes.length,
  }
}

const sess = (cwd: string, phase = 'working'): SessionMeta =>
  ({
    sessionId: cwd,
    machineId: TEST_MACHINE_ID,
    agentKind: 'claude-code',
    title: 't',
    cwd,
    status: 'live',
    createdAt: 't',
    lastActiveAt: 't',
    origin: { kind: 'spawn' },
    archived: false,
    agentState: { phase, since: 't', nativeSubagentCount: 0 },
  }) as unknown as SessionMeta

const gitWorktreeList = (
  entries: Array<{ path: string; branch?: string; head?: string; detached?: boolean }>,
): string =>
  entries
    .map((entry) =>
      [
        `worktree ${entry.path}`,
        `HEAD ${entry.head ?? 'deadbeef'}`,
        entry.branch ? `branch refs/heads/${entry.branch}` : null,
        entry.detached ? 'detached' : null,
        '',
      ]
        .filter((field): field is string => field !== null)
        .join('\0'),
    )
    .join('')

/** Record the git ops a free makes, and script the `status` each tree reports.
 *  Assigns `deps.repoOp` as the PORT it is declared as (same shape as `scriptOps`
 *  further down): the harness builds it with `vi.fn()`, but the assignment is
 *  typed by `IssueDeps`, so no mock API is visible on it.
 *
 *  `status` takes a resolver as well as a string because a sweep over SEVERAL
 *  checkouts has to be able to make one of them dirty and leave the rest clean
 *  (POD-564) — a single string can only describe a fleet that agrees. */
const recordOps = (
  h: Awaited<ReturnType<typeof harness>>,
  status: string | ((cwd: string) => string) = '## issue/x\n',
): { op: string; cwd: string; args?: Record<string, string> }[] => {
  const ops: { op: string; cwd: string; args?: Record<string, string> }[] = []
  let inspected: { path: string; branch?: string } | null = null
  h.deps.repoOp = async (op: string, cwd, args) => {
    ops.push({ op, cwd, ...(args ? { args } : {}) })
    const reported = typeof status === 'string' ? status : status(cwd)
    if (op === 'status') {
      const branch = reported.match(/^## ([^\s.]+)/)?.[1]
      inspected = { path: cwd, ...(branch ? { branch } : {}) }
      return { ok: true, output: reported }
    }
    if (op === 'worktreeList') {
      return {
        ok: true,
        output: gitWorktreeList([
          { path: '/r', branch: 'main' },
          ...(inspected ? [inspected] : []),
        ]),
      }
    }
    return { ok: true, output: '' }
  }
  return ops
}

describe('IssueService repo_id scoping (#140)', () => {
  it('unifies one origin checked out at two paths into a single #N sequence', async () => {
    const { store, deps } = await harness()
    const origin = 'git@github.com:acme/app.git'
    await seedRows(
      store,
      async () => await store.repos.addRepo('/home/alice/app', asMachineId('m-alice'), origin),
    )
    await seedRows(
      store,
      async () => await store.repos.addRepo('/home/bob/app', asMachineId('m-bob'), origin),
    ) // same origin ⇒ same repo_id
    const svc = await IssueService.create(deps)
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/home/alice/app',
      title: 'from alice',
      startNow: false,
    })
    const b = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/home/bob/app',
      title: 'from bob',
      startNow: false,
    })
    expect(a.seq).toBe(1)
    expect(b.seq).toBe(2) // shared sequence — NOT two colliding #1s
    // list from either checkout returns the unified set
    expect((await svc.reports.list('/home/alice/app')).map((i) => i.id).sort()).toEqual(
      [a.id, b.id].sort(),
    )
    expect((await svc.reports.list('/home/bob/app')).map((i) => i.id).sort()).toEqual(
      [a.id, b.id].sort(),
    )
  })

  it('resolveRef scopes a shared #N to the caller repo; unscoped stays ambiguous', async () => {
    const { store, deps } = await harness()
    await seedRows(
      store,
      async () => await store.repos.addRepo('/repoA', asMachineId('mA'), 'git@github.com:o/a.git'),
    )
    await seedRows(
      store,
      async () => await store.repos.addRepo('/repoB', asMachineId('mB'), 'git@github.com:o/b.git'),
    ) // distinct origins
    const svc = await IssueService.create(deps)
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/repoA',
      title: 'A1',
      startNow: false,
    })
    const b = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/repoB',
      title: 'B1',
      startNow: false,
    })
    expect(a.seq).toBe(1)
    expect(b.seq).toBe(1) // different repos, each starts at #1
    expect(await svc.reports.resolveRef('#1', '/repoA')).toBe(a.id) // scoped to caller's repo
    expect(await svc.reports.resolveRef('#1', '/repoB')).toBe(b.id)
    await expect(svc.reports.resolveRef('#1')).rejects.toThrow(/ambiguous issue ref #1/) // cross-repo, no scope
  })
})

describe('IssueService CRUD', () => {
  it('creates a backlog issue (startNow=false), assigns seq, broadcasts', async () => {
    const { svc, deps } = await harness()
    const wire = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Fix login',
      startNow: false,
    })
    expect(wire.seq).toBe(1)
    expect(wire.stage).toBe('backlog')
    expect(wire.worktreePath).toBeUndefined()
    expect(deps.broadcast).toHaveBeenCalled()
    expect((await svc.reports.list('/r')).length).toBe(1)
  })

  it('does NOT embed members or a summary on the wire — the POD-797 residue', async () => {
    // Main deleted `sessions` / `sessionSummary` from `IssueProjection`; this is that
    // deletion, asserted rather than assumed. The MEMBERSHIP RULE is unchanged
    // and still lives in `sessionsForIssue` (two of these three sessions are
    // members) — what changed is that the issue payload no longer carries the
    // answer, so a session's `lastActiveAt` cannot dirty it.
    const sessions = [sess('/r/wt', 'working'), sess('/r/wt/pkg', 'idle'), sess('/elsewhere')]
    const { svc, store, deps } = await harness(sessions)
    const wire = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    const updated = await svc.crud.update(svc.reports.store.serverWriter, wire.id, {
      worktreePath: '/r/wt',
      stage: 'planning',
    })
    expect(updated.machineId).toBe(store.hostMachine!.id)
    expect(deps.resolveMachine).toHaveBeenCalledWith(undefined, '/r/wt')
    expect(updated).not.toHaveProperty('sessions')
    expect(updated).not.toHaveProperty('sessionSummary')
    // The rule the embed used to express, read from the session side instead.
    expect(sessionsForIssue('/r/wt', sessions, updated.id)).toHaveLength(2)
  })

  it('does not place a historical NULL worktree during an unrelated update', async () => {
    const { svc, deps, store } = await harness()
    const wire = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Legacy',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, wire.id, { worktreePath: '/r/wt' })
    await svc.crud.update(svc.reports.store.serverWriter, wire.id, { machineId: null })
    ;(deps.resolveMachine as ReturnType<typeof vi.fn>).mockClear()

    expect(
      (await svc.crud.update(svc.reports.store.serverWriter, wire.id, { stage: 'planning' }))
        .machineId,
    ).toBeUndefined()
    expect((await store.issues.getIssue(wire.id))?.machineId).toBeNull()
    expect(deps.resolveMachine).not.toHaveBeenCalled()
  })

  it('update patches fields; archive sets the flag', async () => {
    const { svc } = await harness()
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    expect(
      (await svc.crud.update(svc.reports.store.serverWriter, w.id, { stage: 'in_progress' })).stage,
    ).toBe('in_progress')
    expect((await svc.attention.archive(svc.reports.store.serverWriter, w.id)).archived).toBe(true)
  })

  it('resets omitted model and effort when the default agent changes', async () => {
    const { svc, deps } = await harness()
    deps.getSettings = async () =>
      normalizeSettings({
        roles: {
          coding: {
            accountId: 'native:claude-code',
            model: 'opus',
            effort: 'high',
          },
        },
      })
    const issue = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })

    const switched = await svc.crud.update(svc.reports.store.serverWriter, issue.id, {
      defaultAgent: 'codex',
    })
    expect(switched.defaultModel).toBe('auto')
    expect(switched.defaultEffort).toBe('auto')

    const explicit = await svc.crud.update(svc.reports.store.serverWriter, issue.id, {
      defaultAgent: 'claude-code',
      defaultModel: 'sonnet',
      defaultEffort: 'low',
    })
    expect(explicit.defaultModel).toBe('sonnet')
    expect(explicit.defaultEffort).toBe('low')
  })

  it('create honors a client-provided id verbatim (optimistic draft reconciliation)', async () => {
    const { svc } = await harness()
    const wire = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
      id: asIssueId('iss_client-supplied'),
    })
    expect(wire.id).toBe('iss_client-supplied')
    expect((await svc.reports.get('iss_client-supplied'))?.id).toBe('iss_client-supplied')
  })

  it('refuses a client-provided id collision without changing or starting the issue', async () => {
    const { svc, deps } = await harness()
    const id = asIssueId('iss_client-supplied')
    await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Original',
      description: 'Keep me',
      startNow: false,
      id,
    })
    const before = await svc.reports.get(id)

    await expect(
      svc.gitWorkflow.createAndMaybeStart(svc.reports.store.serverWriter, {
        repoPath: '/r',
        title: 'Replacement',
        description: 'Overwrite attempt',
        startNow: true,
        id,
      }),
    ).rejects.toThrow(`refusing to reuse an existing issue id: ${id}`)

    expect(await svc.reports.get(id)).toEqual(before)
    expect(deps.spawnSession).not.toHaveBeenCalled()
  })

  it('create mints an iss_-prefixed uuid when no id is given (unchanged default behavior)', async () => {
    const { svc } = await harness()
    const wire = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    expect(wire.id).toMatch(/^iss_[0-9a-f-]{36}$/)
  })

  it('stores only issue picks instead of copying configured model and effort defaults', async () => {
    const { svc, deps } = await harness()
    deps.getSettings = async () =>
      normalizeSettings({
        roles: {
          coding: {
            accountId: 'native:claude-code',
            model: 'opus',
            effort: 'high',
          },
        },
      })

    const configured = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Claude',
      startNow: false,
    })
    // DECISION (POD-3911, POD-6133): Settings apply at session start, never at
    // issue creation — the harness included.
    expect(configured.defaultAgent).toBe('auto')
    expect(configured.defaultModel).toBe('auto')
    expect(configured.defaultEffort).toBe('auto')

    const alternate = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Codex',
      startNow: false,
      defaultAgent: 'codex',
    })
    expect(alternate.defaultModel).toBe('auto')
    expect(alternate.defaultEffort).toBe('auto')
  })

  it('createDraftFor threads a client-provided id through to create()', async () => {
    const { svc } = await harness()
    const wire = await svc.attention.createDraftFor(
      svc.reports.store.serverWriter,
      '/r',
      'claude-code',
      asIssueId('iss_draft-client-id'),
    )
    expect(wire.id).toBe('iss_draft-client-id')
    expect(wire.isDraftVessel).toBe(true)
  })

  it('createDraftFor mints an id when omitted (unchanged default behavior)', async () => {
    const { svc } = await harness()
    const wire = await svc.attention.createDraftFor(svc.reports.store.serverWriter, '/r')
    expect(wire.id).toMatch(/^iss_[0-9a-f-]{36}$/)
  })
})

/** A write publishes only the issue whose durable facts changed. */
describe('IssueService single-issue publish', () => {
  const rows = (deps: IssueDeps & { broadcast: ReturnType<typeof vi.fn> }) =>
    deps.broadcast.mock.calls
      .map((c) => c[0] as { entity?: string; id: string; op: string; value?: unknown })
      .filter((row) => row.entity === undefined || row.entity === 'issueProjection')

  it('a self-contained update serializes ONE wire and publishes ONE row', async () => {
    const { svc, store, deps } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'B',
      startNow: false,
    })
    ;(deps.broadcast as ReturnType<typeof vi.fn>).mockClear()
    await svc.crud.update(svc.reports.store.serverWriter, a.id, { brief: 'note' })
    const published = rows(deps)
    expect(published).toHaveLength(1)
    expect(published[0]).toMatchObject({ id: a.id, op: 'upsert' })
    // The brief is a body: the slim record omits it, and the row stores it.
    expect(published[0]?.value).not.toHaveProperty('brief')
    expect((await store.issues.getIssue(a.id))?.brief).toBe('note')
    // B is untouched — the bystander a full-list rebuild would have re-sent.
    expect(published.some((row) => row.id !== a.id)).toBe(false)
  })

  it('closing a blocker changes requested readiness without republishing dependents', async () => {
    const { svc, deps } = await harness()
    const blocker = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    const dependent = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'B',
      startNow: false,
    })
    await svc.hierarchy.addDep(svc.reports.store.serverWriter, dependent.id, blocker.id)
    ;(deps.broadcast as ReturnType<typeof vi.fn>).mockClear()
    await svc.crud.close(svc.reports.store.serverWriter, blocker.id)
    const published = rows(deps)
    expect(published.map((row) => row.id)).toContain(blocker.id)
    expect(published.map((row) => row.id)).not.toContain(dependent.id)
    expect(await svc.reports.get(dependent.id)).toMatchObject({ blocked: false, ready: true })
  })
})

describe('IssueService unread (#124)', () => {
  it('a never-read issue with activity is unread; markIssueRead clears it', async () => {
    const { svc } = await harness()
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    expect(await svc.reports.unreadFor(w.id)).toBe(true)
    expect((await svc.reports.commandResult(w)).readAt).toBeNull()
    const read = await svc.crud.markIssueRead(svc.reports.store.serverWriter, w.id)
    expect((await svc.reports.commandResult(read)).readAt).toBe('2026-06-30T00:00:00.000Z')
    expect(await svc.reports.unreadFor(w.id)).toBe(false)
    // The freshly-derived wire reflects it too.
    expect(await svc.reports.unreadFor(w.id)).toBe(false)
  })

  it('markIssueUnread nulls readAt so the row re-reads as unread + emits issue.unread (#138)', async () => {
    const { svc, store } = await harness()
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.markIssueRead(svc.reports.store.serverWriter, w.id)
    expect(await svc.reports.unreadFor(w.id)).toBe(false)
    const un = await svc.crud.markIssueUnread(svc.reports.store.serverWriter, w.id)
    expect((await svc.reports.commandResult(un)).readAt).toBeNull()
    expect(await svc.reports.unreadFor(w.id)).toBe(true)
    // Freshly-derived wire agrees, and the transition event mirrors issue.read.
    expect(await svc.reports.unreadFor(w.id)).toBe(true)
    expect((await store.events.listEventsSince(0, { kinds: ['issue.unread'] })).length).toBe(1)
  })

  it('derives unread from the latest of updatedAt / member-session lastActiveAt vs readAt', async () => {
    const activeSess = { ...sess('/r/wt'), lastActiveAt: '2026-06-05T00:00:00.000Z' }
    const { svc, store } = await harness([activeSess])
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, w.id, { worktreePath: '/r/wt' })
    const row = (await store.issues.getIssue(w.id))!
    // `readAt` is PER-USER (POD-1076), so it is no longer a field the caller can
    // spread onto the row: it is written to the viewer's `(userId, issueId)` row
    // and the service reloads it. That is the point of the re-key, and it is why
    // this test drives the store rather than a row literal.
    // `unread` left the wire with the embed (POD-797) but the DERIVATION stayed —
    // `sweepAutoArchive` gates on it — so this drives the store for `updatedAt`
    // the same way it already had to for `readAt`, and reads the surviving
    // observation point. Same three cases, same rule.
    const withReadAt = async (readAt: string, updatedAt: string) => {
      await seedRows(
        store,
        async () => await store.issues.upsertIssue(fixtureWriteScope(), { ...row, updatedAt }),
      )
      await seedRows(
        store,
        async () =>
          await store.issues.setIssueUserState(fixtureWriteScope(), firstAdminMemberId(), w.id, {
            readAt,
          }),
      )
      return svc.reports.unreadFor(w.id)
    }
    // readAt AFTER all activity → read.
    expect(await withReadAt('2026-06-06T00:00:00.000Z', '2026-06-01T00:00:00.000Z')).toBe(false)
    // A member session went active AFTER readAt → unread again.
    expect(await withReadAt('2026-06-04T00:00:00.000Z', '2026-06-01T00:00:00.000Z')).toBe(true)
    // updatedAt itself postdates readAt → unread.
    expect(await withReadAt('2026-06-06T00:00:00.000Z', '2026-06-10T00:00:00.000Z')).toBe(true)
  })

  // POD-325: pin / drag-reorder are human board organization, not new content.
  // unread = lastActivity > readAt; activity includes updatedAt — so those
  // patches must not advance updatedAt past readAt.
  it('pin / unpin / sortKey-only update leave a read issue read', async () => {
    const { svc, store } = await harness()
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.markIssueRead(svc.reports.store.serverWriter, w.id)
    expect(await svc.reports.unreadFor(w.id)).toBe(false)
    const readAt = (await store.issues.getIssueUserState(firstAdminMemberId(), w.id))!.readAt
    const updatedAt = (await store.issues.getIssue(w.id))!.updatedAt

    const reordered = await svc.crud.update(svc.reports.store.serverWriter, w.id, {
      sortKey: 'x2c',
    })
    expect(reordered.sortKey).toBe('x2c')
    expect(await svc.reports.unreadFor(w.id)).toBe(false)
    expect((await svc.reports.commandResult(reordered)).readAt).toBe(readAt)
    expect(reordered.updatedAt).toBe(updatedAt)
    // A pin is my `pin` record (POD-6692), not an issue write: nothing to test here.
  })

  it('content update after markRead still flips unread (organizational whitelist is narrow)', async () => {
    // Mutable clock so a content patch can stamp updatedAt strictly after readAt
    // (computeUnread uses lastActivity > readAt, not >=).
    let clock = '2026-06-30T00:00:00.000Z'
    const store = await openTestStore(':memory:', TEST_MACHINE_ID)
    await seedRows(store, async () => await store.repos.addRepo('/r', store.hostMachine!.id))
    /** Every change row the service published — see `issueTestPlumbing`. */
    const broadcast = vi.fn()
    const deps: IssueDeps & { broadcast: ReturnType<typeof vi.fn> } = {
      resolveMachine: async () => TEST_MACHINE_ID,
      store,
      ...sessionReadPorts(() => []),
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
      repoOp: vi.fn(async () => ({ ok: true, output: '' })),
      broadcast,
      ...issueTestPlumbing((msg) => broadcast(msg), { store }),
      setSessionArchived: vi.fn(),
      clearSessionOffer: vi.fn(),
      onWorktreesChanged: vi.fn(),
      now: () => clock,
    }
    const svc = await IssueService.create(deps)
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.markIssueRead(svc.reports.store.serverWriter, w.id)
    expect(await svc.reports.unreadFor(w.id)).toBe(false)
    clock = '2026-06-30T00:00:01.000Z'
    const renamed = await svc.crud.update(svc.reports.store.serverWriter, w.id, { title: 'Y' })
    expect(renamed.title).toBe('Y')
    expect(await svc.reports.unreadFor(w.id)).toBe(true)
    // Same clock step: a reorder alone must still leave a re-read issue read.
    await svc.crud.markIssueRead(svc.reports.store.serverWriter, w.id)
    expect(await svc.reports.unreadFor(w.id)).toBe(false)
    clock = '2026-06-30T00:00:02.000Z'
    const reordered = await svc.crud.update(svc.reports.store.serverWriter, w.id, {
      sortKey: 'x2c',
    })
    expect(await svc.reports.unreadFor(w.id)).toBe(false)
    expect(reordered.updatedAt).toBe('2026-06-30T00:00:01.000Z')
  })
})

// The sidebar's "Tuck away" dismissal. It used to live in each client's local
// ui-state (localStorage in the browser, a SQLite file on desktop), so it did
// not survive a different browser and two clients disagreed about what was
// tucked. It is now a server-side stamp on the issue, delivered to every client
// like any other issue field.
describe('IssueService tuck-away (POD-333)', () => {
  /** A closed issue is the only thing that can be tucked. */
  const closedIssue = async (svc: IssueService) => {
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.close(svc.reports.store.serverWriter, w.id)
    return w
  }

  it('stamps tuckedAt on the wire and PERSISTS it — a fresh client hydrates the fold', async () => {
    const { svc, deps, store } = await harness()
    const w = await closedIssue(svc)
    expect((await svc.reports.get(w.id))!.tuckedAt).toBeNull()

    const tucked = await svc.crud.setIssueTucked(svc.reports.store.serverWriter, w.id, true)
    expect((await svc.reports.commandResult(tucked)).tuckedAt).toBe('2026-06-30T00:00:00.000Z')
    expect((await svc.reports.get(w.id))!.tuckedAt).toBe('2026-06-30T00:00:00.000Z')
    // Durable, not in-memory: it is in the DB column…
    expect((await store.issues.getIssueUserState(firstAdminMemberId(), w.id))!.tuckedAt).toBe(
      '2026-06-30T00:00:00.000Z',
    )
    // …so a cold service over the same store — the "different browser / after a
    // restart" case — serves the same fold instead of an un-tucked live row.
    expect((await (await IssueService.create(deps)).reports.get(w.id))!.tuckedAt).toBe(
      '2026-06-30T00:00:00.000Z',
    )
  })

  it('broadcasts the change so every OTHER connected client folds the same row', async () => {
    const { svc, deps } = await harness()
    const w = await closedIssue(svc)
    ;(deps.broadcast as ReturnType<typeof vi.fn>).mockClear()

    await svc.crud.setIssueTucked(svc.reports.store.serverWriter, w.id, true)

    // The principal's marker is independently replicated to its other clients.
    const sent = deps.broadcast.mock.calls
      .map(
        (c) =>
          c[0] as {
            entity: string
            op: string
            value?: { entityId: string; tuckedAt?: string | null }
          },
      )
      .filter(
        (row) =>
          row.entity === 'issueUserState' && row.op === 'upsert' && row.value?.entityId === w.id,
      )
    expect(sent).toHaveLength(1)
    expect(sent[0]?.value?.tuckedAt).toBe('2026-06-30T00:00:00.000Z')
  })

  it('untucks back to null, and a re-tuck keeps the ORIGINAL dismissal moment', async () => {
    // Mutable clock so a repeated tuck could visibly move the stamp if it did.
    let clock = '2026-06-30T00:00:00.000Z'
    const store = await openTestStore(':memory:', TEST_MACHINE_ID)
    await seedRows(store, async () => await store.repos.addRepo('/r', store.hostMachine!.id))
    /** Every change row the service published — see `issueTestPlumbing`. */
    const broadcast = vi.fn()
    const deps: IssueDeps & { broadcast: ReturnType<typeof vi.fn> } = {
      resolveMachine: async () => TEST_MACHINE_ID,
      store,
      ...sessionReadPorts(() => []),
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
      repoOp: vi.fn(async () => ({ ok: true, output: '' })),
      broadcast,
      ...issueTestPlumbing((msg) => broadcast(msg), { store }),
      setSessionArchived: vi.fn(),
      clearSessionOffer: vi.fn(),
      onWorktreesChanged: vi.fn(),
      now: () => clock,
    }
    const svc = await IssueService.create(deps)
    const w = await closedIssue(svc)
    expect(
      (
        await svc.reports.commandResult(
          await svc.crud.setIssueTucked(svc.reports.store.serverWriter, w.id, true),
        )
      ).tuckedAt,
    ).toBe('2026-06-30T00:00:00.000Z')

    clock = '2026-06-30T00:01:00.000Z'
    // Idempotent re-tuck (a retried outbox entry, or a second client pressing the
    // same control) must not move the stamp.
    expect(
      (
        await svc.reports.commandResult(
          await svc.crud.setIssueTucked(svc.reports.store.serverWriter, w.id, true),
        )
      ).tuckedAt,
    ).toBe('2026-06-30T00:00:00.000Z')

    expect(
      (
        await svc.reports.commandResult(
          await svc.crud.setIssueTucked(svc.reports.store.serverWriter, w.id, false),
        )
      ).tuckedAt,
    ).toBeNull()
    expect((await svc.reports.get(w.id))!.tuckedAt).toBeNull()
    // A fresh tuck after an untuck takes the NEW clock.
    expect(
      (
        await svc.reports.commandResult(
          await svc.crud.setIssueTucked(svc.reports.store.serverWriter, w.id, true),
        )
      ).tuckedAt,
    ).toBe('2026-06-30T00:01:00.000Z')
  })

  it('refuses to tuck work that is not finished', async () => {
    const { svc } = await harness()
    const open = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'open',
      startNow: false,
    })
    await expect(
      svc.crud.setIssueTucked(svc.reports.store.serverWriter, open.id, true),
    ).rejects.toThrow(/not finished/)
    expect((await svc.reports.get(open.id))!.tuckedAt).toBeNull()
    // Untuck stays legal on anything — it only clears.
    expect(
      (
        await svc.reports.commandResult(
          await svc.crud.setIssueTucked(svc.reports.store.serverWriter, open.id, false),
        )
      ).tuckedAt,
    ).toBeNull()
  })

  it('reopening clears the tuck, so the next close offers Tuck away again', async () => {
    const { svc } = await harness()
    const w = await closedIssue(svc)
    await svc.crud.setIssueTucked(svc.reports.store.serverWriter, w.id, true)
    expect((await svc.reports.get(w.id))!.tuckedAt).not.toBeNull()

    const reopened = await svc.crud.update(svc.reports.store.serverWriter, w.id, {
      stage: 'in_progress',
    })
    expect(reopened.closedReason).toBeUndefined()
    expect((await svc.reports.commandResult(reopened)).tuckedAt).toBeNull()

    // Closing again leaves it untucked — the row comes back as a live "done" row
    // carrying the control, rather than auto-folding on a stale dismissal.
    expect(
      (await svc.reports.commandResult(await svc.crud.close(svc.reports.store.serverWriter, w.id)))
        .tuckedAt,
    ).toBeNull()
  })

  it('reopening by STARTING a closed issue clears the tuck too (#24 reopen path)', async () => {
    // start() reopens outside update(), clearing the closed markers itself — the
    // dismissal has to be cleared there as well or agents picking work back up
    // would leave it silently pre-folded.
    const { svc } = await harness()
    const w = await closedIssue(svc)
    await svc.crud.setIssueTucked(svc.reports.store.serverWriter, w.id, true)

    await svc.gitWorkflow.start(w.id)

    expect((await svc.reports.get(w.id))!.closedReason).toBeUndefined()
    expect((await svc.reports.get(w.id))!.tuckedAt).toBeNull()
  })

  it('is curation, not activity: it does not touch updatedAt or re-raise unread', async () => {
    const { svc, store } = await harness()
    const w = await closedIssue(svc)
    await svc.crud.markIssueRead(svc.reports.store.serverWriter, w.id)
    const before = (await store.issues.getIssue(w.id))!
    const beforeReadAt = (await store.issues.getIssueUserState(firstAdminMemberId(), w.id))!.readAt

    const tucked = await svc.crud.setIssueTucked(svc.reports.store.serverWriter, w.id, true)

    expect(tucked.updatedAt).toBe(before.updatedAt)
    // The tuck patch must not disturb the read marker — the two share a row now
    // (POD-1076), so this also covers the partial-patch rule at the service level.
    expect((await svc.reports.commandResult(tucked)).readAt).toBe(beforeReadAt)
    expect(await svc.reports.unreadFor(w.id)).toBe(false)
  })
})

describe('IssueService.sweepAutoArchive (read-gated auto-archive #127)', () => {
  const DAY_MS = 24 * 60 * 60 * 1000
  // A done issue read at the fixed harness clock (2026-06-30T00:00:00Z).
  const readAtMs = Date.parse('2026-06-30T00:00:00.000Z')
  const doneAndRead = async () => {
    const h = await harness()
    const w = await h.svc.crud.create(h.svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Done thing',
      startNow: false,
    })
    await h.svc.crud.close(h.svc.reports.store.serverWriter, w.id) // stage=done, closedReason=done, updatedAt=harness now
    await h.svc.crud.markIssueRead(h.svc.reports.store.serverWriter, w.id) // readAt=harness now, unread→false
    return { ...h, id: w.id }
  }

  it('archives a top-level done issue read > 7d ago; emits issue.auto_archived (not issue.archived)', async () => {
    const { svc, store, deps, id } = await doneAndRead()
    const archived = await svc.attention.sweepAutoArchive(readAtMs + 8 * DAY_MS) // eight days later
    expect(archived.map((w) => w.id)).toEqual([id])
    expect(archived[0]!.archived).toBe(true)
    expect((await svc.reports.get(id))!.archived).toBe(true)
    // The distinct auto-archive event is logged; the manual archive event is NOT.
    expect((await store.events.listEventsSince(0, { kinds: ['issue.auto_archived'] })).length).toBe(
      1,
    )
    expect((await store.events.listEventsSince(0, { kinds: ['issue.archived'] })).length).toBe(0)
    expect(deps.broadcast).toHaveBeenCalled()
  })

  it('leaves a done+read issue read < 7d ago alone', async () => {
    const { svc, store, id } = await doneAndRead()
    const archived = await svc.attention.sweepAutoArchive(readAtMs + 6 * DAY_MS) // only six days later
    expect(archived).toEqual([])
    expect((await svc.reports.get(id))!.archived).toBe(false)
    expect((await store.events.listEventsSince(0, { kinds: ['issue.auto_archived'] })).length).toBe(
      0,
    )
  })

  it('leaves a done-but-unread issue alone even long after it was closed', async () => {
    const h = await harness()
    const w = await h.svc.crud.create(h.svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Unseen result',
      startNow: false,
    })
    await h.svc.crud.close(h.svc.reports.store.serverWriter, w.id) // done, but never read → unread
    expect(await h.svc.reports.unreadFor(w.id)).toBe(true)
    const archived = await h.svc.attention.sweepAutoArchive(readAtMs + 10 * DAY_MS)
    expect(archived).toEqual([])
    expect((await h.svc.reports.get(w.id))!.archived).toBe(false)
  })

  it('leaves a not-done issue alone even when read long ago', async () => {
    const h = await harness()
    const w = await h.svc.crud.create(h.svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Still open',
      startNow: false,
    })
    await h.svc.crud.markIssueRead(h.svc.reports.store.serverWriter, w.id) // read, but stage is backlog (open)
    const archived = await h.svc.attention.sweepAutoArchive(readAtMs + 10 * DAY_MS)
    expect(archived).toEqual([])
    expect((await h.svc.reports.get(w.id))!.archived).toBe(false)
  })

  it('does not re-archive: skips already-archived rows (idempotent, no duplicate event)', async () => {
    const { svc, store, id } = await doneAndRead()
    expect((await svc.attention.sweepAutoArchive(readAtMs + 8 * DAY_MS)).map((w) => w.id)).toEqual([
      id,
    ])
    // A second sweep touches nothing and emits no further event.
    expect(await svc.attention.sweepAutoArchive(readAtMs + 9 * DAY_MS)).toEqual([])
    expect((await store.events.listEventsSince(0, { kinds: ['issue.auto_archived'] })).length).toBe(
      1,
    )
  })

  it('treats a closed-by-reason top-level issue (not stage done) as archivable when read > 7d ago', async () => {
    const h = await harness()
    const canonical = await h.svc.crud.create(h.svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'canonical',
      startNow: false,
    })
    const dup = await h.svc.crud.create(h.svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'dup',
      startNow: false,
    })
    await h.svc.hierarchy.duplicate(h.svc.reports.store.serverWriter, dup.id, canonical.id) // closedReason set (stage may not be 'done')
    await h.svc.crud.markIssueRead(h.svc.reports.store.serverWriter, dup.id)
    const archived = await h.svc.attention.sweepAutoArchive(readAtMs + 8 * DAY_MS)
    expect(archived.map((w) => w.id)).toContain(dup.id)
    expect((await h.svc.reports.get(canonical.id))!.archived).toBe(false) // still open → untouched
  })
  it('keeps done children until their parent closes, then archives the subtree', async () => {
    const h = await harness()
    const parent = await h.svc.crud.create(h.svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Parent',
      startNow: false,
    })
    const child = await h.svc.crud.create(h.svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Child',
      parentId: parent.id,
      startNow: false,
    })
    await h.svc.crud.close(h.svc.reports.store.serverWriter, child.id)
    await h.svc.crud.markIssueRead(h.svc.reports.store.serverWriter, child.id)
    expect(await h.svc.attention.sweepAutoArchive(readAtMs + 10 * DAY_MS)).toEqual([])
    expect((await h.svc.reports.get(child.id))?.archived).toBe(false)

    await h.svc.crud.close(h.svc.reports.store.serverWriter, parent.id)
    expect((await h.svc.reports.get(child.id))?.archived).toBe(true)
  })

  it('parent-close cascade archives ONLY closed+read children — open, unread, and live-session children survive (B4)', async () => {
    const sessions: SessionMeta[] = []
    const h = await harness(sessions)
    const parent = await h.svc.crud.create(h.svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Epic',
      startNow: false,
    })
    const mk = async (title: string) =>
      await h.svc.crud.create(h.svc.reports.store.serverWriter, {
        repoPath: '/r',
        title,
        parentId: parent.id,
        startNow: false,
      })
    const open = await mk('still in progress')
    await h.svc.crud.update(h.svc.reports.store.serverWriter, open.id, { stage: 'in_progress' })
    const unread = await mk('done but unread')
    await h.svc.crud.close(h.svc.reports.store.serverWriter, unread.id)
    const withLive = await mk('done, read, agent still running')
    await h.svc.crud.close(h.svc.reports.store.serverWriter, withLive.id)
    await h.svc.crud.markIssueRead(h.svc.reports.store.serverWriter, withLive.id)
    sessions.push({ ...sess('/r/wt-live'), issueId: withLive.id } as unknown as SessionMeta)
    const done = await mk('done and read')
    await h.svc.crud.close(h.svc.reports.store.serverWriter, done.id)
    await h.svc.crud.markIssueRead(h.svc.reports.store.serverWriter, done.id)

    await h.svc.crud.close(h.svc.reports.store.serverWriter, parent.id)
    expect((await h.svc.reports.get(open.id))?.archived).toBe(false)
    expect((await h.svc.reports.get(unread.id))?.archived).toBe(false)
    expect((await h.svc.reports.get(withLive.id))?.archived).toBe(false)
    expect((await h.svc.reports.get(done.id))?.archived).toBe(true)
    // The open child's agent keeps its session — the cascade never touched it.
    expect(h.setSessionArchived).not.toHaveBeenCalledWith(expect.anything(), '/r/wt-live', true)
  })
})

/**
 * The APPLY side of auto-archive, which had no direct test until POD-1229.
 *
 * `tryAutoArchiveObserved` is where the janitor's proposal meets the authority,
 * and it was reachable in the suite only through a `vi.fn()` seam in
 * `modules/maintenance/service.test.ts` — a mock that returns 'applied' cannot
 * fail when the revalidation is wrong. POD-1210's five mutants all lived in the
 * janitor's QUERY; nothing on this side of the wire was mutation-covered.
 *
 * What these pin, in order: the observation must NAME its reader and that reader
 * must be the viewer this service archives for (the shared-`archived` policy),
 * and the two checks the removed compare-and-swap used to do — a re-read and a
 * mark-unread — are still refused without it.
 */
describe('IssueService.tryAutoArchiveObserved — whose read gates the shared flag (POD-1229)', () => {
  const DAY_MS = 24 * 60 * 60 * 1000
  const readAtMs = Date.parse('2026-06-30T00:00:00.000Z')
  const DUE = readAtMs + 8 * DAY_MS

  const doneAndRead = async () => {
    const h = await harness()
    const w = await h.svc.crud.create(h.svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Done thing',
      startNow: false,
    })
    await h.svc.crud.close(h.svc.reports.store.serverWriter, w.id)
    await h.svc.crud.markIssueRead(h.svc.reports.store.serverWriter, w.id)
    return { ...h, id: w.id }
  }
  const observation = (id: IssueId, readerUserId: UserId) => ({
    issueId: id,
    stage: 'done',
    closedReason: 'done',
    readerUserId,
    archived: false as const,
    deletedAt: null,
  })

  it('APPLIES an observation naming the viewer it archives for', async () => {
    // Says YES first. Every refusal below is measured against this exact
    // fixture, so none of them can pass by failing for an unrelated reason.
    const { svc, id } = await doneAndRead()
    expect(
      await svc.attention.tryAutoArchiveObserved(observation(id, firstAdminMemberId()), DUE),
    ).toBe('applied')
    expect((await svc.reports.get(id))!.archived).toBe(true)
  })

  it('REFUSES an observation naming a different reader — one person cannot archive for all', async () => {
    // The point of the issue. `archived` is a SHARED column, so exactly one
    // reader may gate it. Before POD-1229 the wire carried a bare `readAt` and
    // this proposal was indistinguishable from the viewer's own: a janitor
    // sweeping some other user's read state would have archived work off
    // everyone's board with nothing able to detect it.
    const { svc, id } = await doneAndRead()
    expect(
      await svc.attention.tryAutoArchiveObserved(observation(id, asUserId('user:other')), DUE),
    ).toBe('precondition')
    expect((await svc.reports.get(id))!.archived).toBe(false)
  })

  it('REFUSES an observation with no reader at all', async () => {
    // The shape an old v2 janitor produces once zod strips its unknown `readAt`:
    // a proposal that never says whose read gated it must not resolve to the
    // operator by default (readiness §3.1.6 S4 — an unidentified principal fails
    // CLOSED).
    const { svc, id } = await doneAndRead()
    expect(
      await svc.attention.tryAutoArchiveObserved(observation(id, '' as unknown as UserId), DUE),
    ).toBe('precondition')
    expect((await svc.reports.get(id))!.archived).toBe(false)
  })

  it('answers not-due when the viewer RE-READ it — what the removed CAS used to catch', async () => {
    // POD-1229 dropped `observed.readAt` and with it the compare-and-swap
    // against it. This is the case that made the CAS look necessary, and the
    // freshness check already covers it: re-reading moves readAt to `now`, which
    // is inside the seven-day window.
    const { svc, id } = await doneAndRead()
    await svc.crud.markIssueRead(svc.reports.store.serverWriter, id) // re-read at the harness clock, long after the observation
    expect(
      await svc.attention.tryAutoArchiveObserved(
        observation(id, firstAdminMemberId()),
        readAtMs + 1000,
      ),
    ).toBe('not-due')
    expect((await svc.reports.get(id))!.archived).toBe(false)
  })

  it('REFUSES once the viewer marked it unread — the other half of the removed CAS', async () => {
    const { svc, id } = await doneAndRead()
    await svc.crud.markIssueUnread(svc.reports.store.serverWriter, id) // deletes the marker; absent row == never read
    expect(
      await svc.attention.tryAutoArchiveObserved(observation(id, firstAdminMemberId()), DUE),
    ).toBe('precondition')
    expect((await svc.reports.get(id))!.archived).toBe(false)
  })

  it('still refuses the shared preconditions it always did (stage, archived, deleted)', async () => {
    const { svc, id } = await doneAndRead()
    expect(
      await svc.attention.tryAutoArchiveObserved(
        { ...observation(id, firstAdminMemberId()), stage: 'in_progress' },
        DUE,
      ),
    ).toBe('precondition')
    expect((await svc.reports.get(id))!.archived).toBe(false)
  })
})

describe('IssueService close retires session offers (POD-290)', () => {
  const offered = (cwd: string, over: Partial<SessionMetaInput> = {}): SessionMeta =>
    ({
      ...sess(cwd, 'idle'),
      offer: {
        message: 'Ready to merge',
        actions: [{ label: 'Merge', prompt: 'Merge it' }],
        createdAt: '2026-06-30T00:00:00.000Z',
      },
      ...over,
    }) as SessionMeta

  it('closing clears offers on every member session (delegate + coordinator)', async () => {
    const delegate = offered('/r/wt/delegate')
    const coordinator = offered('/r/wt/coord')
    const outsider = offered('/elsewhere')
    const { svc, clearSessionOffer } = await harness([delegate, coordinator, outsider])
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, w.id, { worktreePath: '/r/wt' })
    clearSessionOffer.mockClear()

    await svc.crud.close(svc.reports.store.serverWriter, w.id)

    expect(clearSessionOffer).toHaveBeenCalledTimes(2)
    expect(clearSessionOffer).toHaveBeenCalledWith(svc.reports.store.serverWriter, '/r/wt/delegate')
    expect(clearSessionOffer).toHaveBeenCalledWith(svc.reports.store.serverWriter, '/r/wt/coord')
    expect(clearSessionOffer).not.toHaveBeenCalledWith(svc.reports.store.serverWriter, '/elsewhere')
  })

  it('board drag / CLI update({ stage: done }) retires offers the same way', async () => {
    const member = offered('/r/wt')
    const { svc, clearSessionOffer } = await harness([member])
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, w.id, { worktreePath: '/r/wt' })
    clearSessionOffer.mockClear()

    await svc.crud.update(svc.reports.store.serverWriter, w.id, { stage: 'done' })

    expect(clearSessionOffer).toHaveBeenCalledTimes(1)
    expect(clearSessionOffer).toHaveBeenCalledWith(svc.reports.store.serverWriter, '/r/wt')
  })

  it('skips sessions without an offer and is a no-op on re-close', async () => {
    const withOffer = offered('/r/wt/offer')
    const bare = sess('/r/wt/bare', 'idle')
    const { svc, clearSessionOffer } = await harness([withOffer, bare])
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, w.id, { worktreePath: '/r/wt' })
    clearSessionOffer.mockClear()

    await svc.crud.close(svc.reports.store.serverWriter, w.id)
    expect(clearSessionOffer).toHaveBeenCalledTimes(1)
    expect(clearSessionOffer).toHaveBeenCalledWith(svc.reports.store.serverWriter, '/r/wt/offer')

    clearSessionOffer.mockClear()
    await svc.crud.close(svc.reports.store.serverWriter, w.id)
    expect(clearSessionOffer).not.toHaveBeenCalled()
  })

  it('explicit issueId attachment retires offers even when cwd is outside the worktree', async () => {
    const attached = offered('/elsewhere/agent', {
      sessionId: asSessionId('attached'),
      issueId: undefined,
    })
    // issueId is stamped after create so sessionsForIssue matches on id, not cwd.
    const sessions: SessionMeta[] = []
    const { svc, clearSessionOffer } = await harness(sessions)
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, w.id, { worktreePath: '/r/wt' })
    sessions.push({ ...attached, issueId: w.id } as SessionMeta)
    clearSessionOffer.mockClear()

    await svc.crud.close(svc.reports.store.serverWriter, w.id)

    expect(clearSessionOffer).toHaveBeenCalledWith(svc.reports.store.serverWriter, 'attached')
  })
})

describe('IssueService archive cascade to sessions (#133)', () => {
  it('archiving an issue archives its member sessions (so no orphan worktree row remains)', async () => {
    const { svc, setSessionArchived } = await harness([
      sess('/r/wt'),
      sess('/r/wt/pkg'),
      sess('/elsewhere'),
    ])
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, w.id, { worktreePath: '/r/wt' })
    setSessionArchived.mockClear()
    await svc.attention.archive(svc.reports.store.serverWriter, w.id)
    // Both member sessions (cwd inside the worktree) are archived; the outsider is not.
    expect(setSessionArchived).toHaveBeenCalledTimes(2)
    expect(setSessionArchived).toHaveBeenCalledWith(svc.reports.store.serverWriter, '/r/wt', true)
    expect(setSessionArchived).toHaveBeenCalledWith(
      svc.reports.store.serverWriter,
      '/r/wt/pkg',
      true,
    )
    expect(setSessionArchived).not.toHaveBeenCalledWith(
      svc.reports.store.serverWriter,
      '/elsewhere',
      true,
    )
  })

  it('a context-menu / CLI update({ archived: true }) cascades the same way', async () => {
    const { svc, setSessionArchived } = await harness([sess('/r/wt')])
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, w.id, { worktreePath: '/r/wt' })
    setSessionArchived.mockClear()
    await svc.crud.update(svc.reports.store.serverWriter, w.id, { archived: true })
    expect(setSessionArchived).toHaveBeenCalledWith(svc.reports.store.serverWriter, '/r/wt', true)
  })

  it('the S5 auto-archive sweep also archives member sessions so the worktree row disappears', async () => {
    const member = { ...sess('/r/wt'), lastActiveAt: '2026-06-20T00:00:00.000Z' }
    const { svc, setSessionArchived } = await harness([member])
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, w.id, { worktreePath: '/r/wt' })
    await svc.crud.close(svc.reports.store.serverWriter, w.id) // done
    await svc.crud.markIssueRead(svc.reports.store.serverWriter, w.id) // read at harness now
    setSessionArchived.mockClear()
    const nowMs = Date.parse('2026-06-30T00:00:00.000Z')
    const archived = await svc.attention.sweepAutoArchive(nowMs + 8 * 24 * 3600_000)
    expect(archived.map((a) => a.id)).toEqual([w.id])
    expect(setSessionArchived).toHaveBeenCalledWith(svc.reports.store.serverWriter, '/r/wt', true)
  })

  it('un-archiving an issue does NOT cascade (sessions stay archived unless restored explicitly)', async () => {
    const { svc, setSessionArchived } = await harness([sess('/r/wt')])
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, w.id, { worktreePath: '/r/wt' })
    await svc.attention.archive(svc.reports.store.serverWriter, w.id)
    setSessionArchived.mockClear()
    await svc.crud.update(svc.reports.store.serverWriter, w.id, { archived: false })
    expect(setSessionArchived).not.toHaveBeenCalled()
  })

  it('explicit archive of a parent archives every living descendant', async () => {
    const sessions: SessionMeta[] = []
    const { svc, setSessionArchived } = await harness(sessions)
    const epic = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Epic',
      startNow: false,
    })
    const open = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'still in progress',
      parentId: epic.id,
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, open.id, { stage: 'in_progress' })
    const unread = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'done but unread',
      parentId: epic.id,
      startNow: false,
    })
    await svc.crud.close(svc.reports.store.serverWriter, unread.id)
    const grandchild = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'grandchild',
      parentId: open.id,
      startNow: false,
    })
    sessions.push({ ...sess('/r/wt-live'), issueId: open.id } as unknown as SessionMeta)
    setSessionArchived.mockClear()

    await svc.attention.archive(svc.reports.store.serverWriter, epic.id)

    expect((await svc.reports.get(epic.id))?.archived).toBe(true)
    expect((await svc.reports.get(open.id))?.archived).toBe(true)
    expect((await svc.reports.get(unread.id))?.archived).toBe(true)
    expect((await svc.reports.get(grandchild.id))?.archived).toBe(true)
    expect(setSessionArchived).toHaveBeenCalledWith(
      svc.reports.store.serverWriter,
      '/r/wt-live',
      true,
    )
  })

  it('context-menu update({ archived: true }) takes the same descendant walk', async () => {
    const { svc } = await harness()
    const epic = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Epic',
      startNow: false,
    })
    const child = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Child',
      parentId: epic.id,
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, epic.id, { archived: true })
    expect((await svc.reports.get(child.id))?.archived).toBe(true)
  })

  it('un-archiving a parent does not restore its children', async () => {
    const { svc } = await harness()
    const epic = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Epic',
      startNow: false,
    })
    const child = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Child',
      parentId: epic.id,
      startNow: false,
    })
    await svc.attention.archive(svc.reports.store.serverWriter, epic.id)
    await svc.crud.update(svc.reports.store.serverWriter, epic.id, { archived: false })
    expect((await svc.reports.get(epic.id))?.archived).toBe(false)
    expect((await svc.reports.get(child.id))?.archived).toBe(true)
  })

  it('auto-archive of a closed top-level issue does not take its leftover children', async () => {
    const { svc } = await harness()
    const epic = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Epic',
      startNow: false,
    })
    const leftover = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'still open',
      parentId: epic.id,
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, leftover.id, { stage: 'in_progress' })
    await svc.crud.close(svc.reports.store.serverWriter, epic.id)
    await svc.crud.markIssueRead(svc.reports.store.serverWriter, epic.id)
    const nowMs = Date.parse('2026-06-30T00:00:00.000Z')
    const archived = await svc.attention.sweepAutoArchive(nowMs + 8 * 24 * 3600_000)
    expect(archived.map((row) => row.id)).toEqual([epic.id])
    expect((await svc.reports.get(leftover.id))?.archived).toBe(false)
  })

  it('skips already-archived member sessions (no redundant archive call)', async () => {
    const live = sess('/r/wt/live')
    const already = { ...sess('/r/wt/gone'), archived: true }
    const { svc, setSessionArchived } = await harness([live, already])
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, w.id, { worktreePath: '/r/wt' })
    setSessionArchived.mockClear()
    await svc.attention.archive(svc.reports.store.serverWriter, w.id)
    expect(setSessionArchived).toHaveBeenCalledTimes(1)
    expect(setSessionArchived).toHaveBeenCalledWith(
      svc.reports.store.serverWriter,
      '/r/wt/live',
      true,
    )
    expect(setSessionArchived).not.toHaveBeenCalledWith(
      svc.reports.store.serverWriter,
      '/r/wt/gone',
      true,
    )
  })
})

/**
 * Archive gives the DISK back too (POD-567) — the second half of the same
 * teardown the cascade above starts. Archive already stopped the processes; the
 * checkout it left behind was ~82 of the ~100 stale worktrees on the origin host.
 *
 * The invariant under every case here: the branch survives. Freeing is reversible
 * (`ensureWorktree` rebuilds from the branch on resume / start / add-session),
 * refusing is safe — so the only unacceptable outcome, discarding uncommitted
 * work, is the one no automatic path can produce.
 */
describe('archive frees the worktree, keeping the branch (POD-567)', () => {
  /** The free is fire-and-forget off a synchronous archive (see `onIssueArchived`)
   *  — a macrotask lets its repoOp round trips settle before asserting. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

  const startedIssue = async (h: Awaited<ReturnType<typeof harness>>, title = 'Shipped') => {
    const w = await h.svc.crud.create(h.svc.reports.store.serverWriter, {
      repoPath: '/r',
      title,
      startNow: false,
    })
    await h.svc.crud.update(h.svc.reports.store.serverWriter, w.id, {
      worktreePath: '/r/.worktrees/issue-x',
      branch: 'issue/x',
    })
    return w.id
  }

  it('frees the checkout on a manual archive, keeps the branch, and never forces', async () => {
    const h = await harness()
    const ops = recordOps(h)
    const id = await startedIssue(h)

    await h.svc.attention.archive(h.svc.reports.store.serverWriter, id)
    await settle()

    expect((await h.svc.reports.get(id))!.worktreePath).toBeNull()
    expect((await h.svc.reports.get(id))!.branch).toBe('issue/x')
    const remove = ops.find((o) => o.op === 'worktreeRemove')
    expect(remove?.cwd).toBe('/r') // the repo, with the worktree path as an arg
    expect(remove?.args).toEqual({ path: '/r/.worktrees/issue-x' }) // NO force, ever
    expect(
      (await h.store.events.listEventsSince(0, { kinds: ['issue.worktree_freed'] })).length,
    ).toBe(1)
  })

  it('signs the audit comment as the archive, not as a stop (POD-1294)', async () => {
    // The free is shared with session stop, and it used to sign EVERY caller
    // `system:stop` / "stop: freed worktree …". On a press of "Archive all
    // closed issues" that put a stop notice on 25 issues nobody had stopped,
    // and it was read as a sweep reaping live agents mid-fix — a bug report
    // against work that had already landed. The job has to name itself.
    const h = await harness()
    recordOps(h)
    const id = await startedIssue(h, 'Archived, not stopped')

    await h.svc.attention.archive(h.svc.reports.store.serverWriter, id)
    await settle()

    const audit = (await h.store.issues.listIssueComments(id)).find((c) =>
      c.body.includes('freed worktree'),
    )
    expect(audit?.author).toBe('system:archive')
    expect(audit?.body).toMatch(/^archive: freed worktree/)
    expect(audit?.actor).toBe('system:archive')
  })

  it('frees on the read-gated 7-day sweep too, not only on the operator’s own archive', async () => {
    const h = await harness()
    recordOps(h)
    const id = await startedIssue(h, 'Aged out')
    await h.svc.crud.close(h.svc.reports.store.serverWriter, id)
    await h.svc.crud.markIssueRead(h.svc.reports.store.serverWriter, id)

    const readAtMs = Date.parse('2026-06-30T00:00:00.000Z')
    expect(
      (await h.svc.attention.sweepAutoArchive(readAtMs + 8 * 24 * 3600_000)).map((w) => w.id),
    ).toEqual([id])
    await settle()

    expect((await h.svc.reports.get(id))!.worktreePath).toBeNull()
    expect((await h.svc.reports.get(id))!.branch).toBe('issue/x')
  })

  it('an unmerged branch is NOT a refusal — that is the merge-pending case', async () => {
    // The worktree is clean but the branch has never landed. Freeing is exactly
    // right here: the commits live on the branch, and resume rebuilds the checkout.
    const h = await harness()
    recordOps(h, '## issue/x...origin/main [ahead 3]')
    const id = await startedIssue(h, 'Waiting on merge')

    await h.svc.attention.archive(h.svc.reports.store.serverWriter, id)
    await settle()

    expect((await h.svc.reports.get(id))!.worktreePath).toBeNull()
    expect((await h.svc.reports.get(id))!.branch).toBe('issue/x')
  })

  it('refuses on a dirty tree: the checkout stays, and the refusal is recorded', async () => {
    const h = await harness()
    const ops = recordOps(h, '## issue/x\n M src/unsaved.ts')
    const id = await startedIssue(h, 'Half-finished')

    await h.svc.attention.archive(h.svc.reports.store.serverWriter, id)
    await settle()

    expect((await h.svc.reports.get(id))!.worktreePath).toBe('/r/.worktrees/issue-x')
    expect(ops.some((o) => o.op === 'worktreeRemove')).toBe(false)
    const refused = await h.store.events.listEventsSince(0, {
      kinds: ['issue.worktree_free_refused'],
    })
    expect(refused.length).toBe(1)
    // The reason travels with it — "why is this directory still here" is answerable.
    expect(JSON.stringify(refused[0]!.payload)).toContain('unsaved.ts')
  })

  it('refuses while a live session from ANOTHER issue is sitting in the path', async () => {
    // The cascade parks THIS issue's sessions, so the gate is really about the
    // squatter: removing the worktree under it is the same data loss as a dirty tree.
    const sessions: SessionMeta[] = []
    const h = await harness(sessions)
    const ops = recordOps(h)
    const id = await startedIssue(h, 'Shared checkout')
    const other = await h.svc.crud.create(h.svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Neighbour',
      startNow: false,
    })
    sessions.push({
      ...sess('/r/.worktrees/issue-x'),
      issueId: other.id,
    } as unknown as SessionMeta)

    await h.svc.attention.archive(h.svc.reports.store.serverWriter, id)
    await settle()

    // Not even inspected: the guard runs before any git op on the path.
    expect(ops.some((o) => o.op === 'worktreeRemove')).toBe(false)
    expect((await h.svc.reports.get(id))!.worktreePath).toBe('/r/.worktrees/issue-x')
    expect(h.setSessionArchived).not.toHaveBeenCalledWith(
      expect.anything(),
      '/r/.worktrees/issue-x',
      true,
    )
    expect(
      (await h.store.events.listEventsSince(0, { kinds: ['issue.worktree_free_refused'] })).length,
    ).toBe(1)
  })

  it('does not free on close — only archive, because `done` is an agent-writable claim', async () => {
    const h = await harness()
    const ops = recordOps(h)
    const id = await startedIssue(h, 'Done, awaiting review')

    await h.svc.crud.close(h.svc.reports.store.serverWriter, id)
    await settle()

    expect((await h.svc.reports.get(id))!.worktreePath).toBe('/r/.worktrees/issue-x')
    expect(ops.some((o) => o.op === 'worktreeRemove')).toBe(false)
  })

  it('un-archiving does not free anything (and re-archiving a freed issue is a no-op)', async () => {
    const h = await harness()
    recordOps(h)
    const id = await startedIssue(h)
    await h.svc.attention.archive(h.svc.reports.store.serverWriter, id)
    await settle()
    await h.svc.crud.update(h.svc.reports.store.serverWriter, id, { archived: false })
    const afterUnarchive = recordOps(h) // a fresh recorder — starts empty

    await h.svc.crud.update(h.svc.reports.store.serverWriter, id, { archived: true })
    await settle()

    // Nothing left to free: no git op, no refusal event.
    expect(afterUnarchive.length).toBe(0)
    expect(
      (await h.store.events.listEventsSince(0, { kinds: ['issue.worktree_free_refused'] })).length,
    ).toBe(0)
  })
})

/**
 * After free (stop / archive): worktreePath is null, branch survives.
 * Resume already rebuilt via ensureWorktree; NEW-agent paths must too —
 * otherwise the only way back in is an old session (POD-580).
 */
describe('new agent after worktree free (POD-580)', () => {
  /** Branch kept, checkout gone — the post-free row shape. */
  const freedWithBranch = async (svc: IssueService, title = 'Shipped') => {
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title,
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, w.id, {
      worktreePath: null,
      branch: 'issue/x',
      stage: 'in_progress',
    })
    return w
  }

  it('addSession rebuilds via worktreeAddExisting then spawns into it', async () => {
    const { svc, deps, store } = await harness()
    const w = await freedWithBranch(svc)
    deps.repoOp = vi.fn(async (op: string) =>
      op === 'worktreeAddExisting'
        ? { ok: true, output: 'Preparing worktree' }
        : { ok: true, output: '' },
    ) as typeof deps.repoOp

    await svc.gitWorkflow.addSession(w.id)

    expect(deps.repoOp).toHaveBeenCalledWith(
      'worktreeAddExisting',
      '/r',
      { path: '/r/.worktrees/issue-x', branch: 'issue/x' },
      store.hostMachine!.id,
    )
    expect((await svc.reports.get(w.id))!.worktreePath).toBe('/r/.worktrees/issue-x')
    expect(deps.spawnSession).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: '/r/.worktrees/issue-x',
        issueId: w.id,
      }),
    )
    // Never tried to create the branch again (-b would fail: branch exists).
    expect(
      (deps.repoOp as ReturnType<typeof vi.fn>).mock.calls.every(
        (c: unknown[]) => c[0] !== 'worktreeAdd',
      ),
    ).toBe(true)
  })

  it('addSession still refuses when neither worktree nor branch is recorded', async () => {
    const { svc } = await harness()
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Never started',
      startNow: false,
    })
    await expect(svc.gitWorkflow.addSession(w.id)).rejects.toThrow(/issue not started/)
  })

  it('start attaches the preserved branch (worktreeAddExisting) and spawns a new agent', async () => {
    const { svc, deps, store } = await harness()
    const w = await freedWithBranch(svc, 'Restart me')
    deps.repoOp = vi.fn(async (op: string) =>
      op === 'worktreeAddExisting'
        ? { ok: true, output: 'Preparing worktree' }
        : { ok: true, output: '' },
    ) as typeof deps.repoOp

    const started = await svc.gitWorkflow.start(w.id)

    expect(started.worktreePath).toBe('/r/.worktrees/issue-x')
    expect(started.branch).toBe('issue/x')
    expect(deps.repoOp).toHaveBeenCalledWith(
      'worktreeAddExisting',
      '/r',
      { path: '/r/.worktrees/issue-x', branch: 'issue/x' },
      store.hostMachine!.id,
    )
    expect(
      (deps.repoOp as ReturnType<typeof vi.fn>).mock.calls.every(
        (c: unknown[]) => c[0] !== 'worktreeAdd',
      ),
    ).toBe(true)
    expect(deps.spawnSession).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: '/r/.worktrees/issue-x',
        issueId: w.id,
      }),
    )
  })

  it('start still creates a fresh branch with worktreeAdd when none is recorded', async () => {
    const { svc, deps, store } = await harness()
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Brand new',
      startNow: false,
    })
    await svc.gitWorkflow.start(w.id)
    expect(deps.repoOp).toHaveBeenCalledWith(
      'worktreeAdd',
      '/r',
      expect.objectContaining({ branch: 'issue/1-brand-new' }),
      store.hostMachine!.id,
    )
    expect(
      (deps.repoOp as ReturnType<typeof vi.fn>).mock.calls.every(
        (c: unknown[]) => c[0] !== 'worktreeAddExisting',
      ),
    ).toBe(true)
  })
})

describe('IssueService next-message defer (#430)', () => {
  it('defers until next message and clears when a member session enters attention', async () => {
    const sessions: SessionMeta[] = []
    const { svc } = await harness(sessions)
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.defer(svc.reports.store.serverWriter, w.id, 'next-message')
    expect((await svc.reports.get(w.id))!.deferred).toBe(true)
    // A session explicitly attached to the issue enters attention → defer clears.
    sessions.push({ ...sess('/elsewhere', 'awaiting_input'), issueId: w.id } as SessionMeta)
    await svc.gitWorkflow.onSessionAttention(asSessionId('/elsewhere'))
    expect((await svc.reports.get(w.id))!.deferred).toBe(false)
    expect((await svc.reports.get(w.id))!.deferUntil == null).toBe(true)
  })

  it("does not clear another issue's defer or timed defers", async () => {
    const sessions: SessionMeta[] = []
    const { svc } = await harness(sessions)
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    const b = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'B',
      startNow: false,
    })
    await svc.crud.defer(svc.reports.store.serverWriter, a.id, 'next-message')
    await svc.crud.defer(svc.reports.store.serverWriter, b.id, '2099-01-01')
    sessions.push({ ...sess('/x', 'awaiting_input'), issueId: b.id } as SessionMeta)
    await svc.gitWorkflow.onSessionAttention(asSessionId('/x'))
    expect((await svc.reports.get(a.id))!.deferred).toBe(true) // session belongs to b, not a
    expect((await svc.reports.get(b.id))!.deferred).toBe(true) // timed defer untouched
  })
})

describe('IssueService.undefer (manual unsnooze #133)', () => {
  const nowMs = Date.parse('2026-06-30T00:00:00.000Z')
  it('drops a snooze into the returned-from-defer state (past deferUntil, not null) + emits issue.unsnoozed', async () => {
    const { svc, store } = await harness()
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.defer(svc.reports.store.serverWriter, w.id, '2026-07-15') // snooze into the future → deferred
    expect((await svc.reports.get(w.id))!.deferred).toBe(true)
    const un = await svc.crud.undefer(svc.reports.store.serverWriter, w.id)
    // NOT cleared to null — set to a PAST instant so the client reads it as
    // returned-from-defer (top-of-WORK + "Unsnoozed" tag), which a null cannot do.
    expect(un.deferUntil).not.toBeNull()
    expect(Date.parse(un.deferUntil!)).toBeLessThan(nowMs)
    // Backdated comfortably past the sidebar's coarse (minute-granularity) clock so
    // the transition shows immediately rather than up to a minute later.
    expect(nowMs - Date.parse(un.deferUntil!)).toBeGreaterThanOrEqual(60_000)
    // No longer deferred → back in the ready queue.
    expect((await svc.reports.commandResult(un)).deferred).toBe(false)
    // The correct transition event is logged (unsnoozed), NOT a second snooze.
    expect((await store.events.listEventsSince(0, { kinds: ['issue.unsnoozed'] })).length).toBe(1)
    expect((await store.events.listEventsSince(0, { kinds: ['issue.snoozed'] })).length).toBe(1)
  })

  it('is a no-op when the issue is not deferred (no event, deferUntil stays null)', async () => {
    const { svc, store } = await harness()
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    const un = await svc.crud.undefer(svc.reports.store.serverWriter, w.id)
    expect(un.deferUntil == null).toBe(true)
    expect((await store.events.listEventsSince(0, { kinds: ['issue.unsnoozed'] })).length).toBe(0)
  })

  // FIX C (#138): opening an unsnoozed issue clears the "Unsnoozed" tag. The
  // open-path calls defer(null); prove it reliably NULLS the backdated deferUntil
  // (undefer left it in the past) so `issueReturnedFromDefer` goes false again.
  it('defer(id, null) clears the backdated deferUntil an undefer leaves behind', async () => {
    const { svc } = await harness()
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.defer(svc.reports.store.serverWriter, w.id, '2026-07-15')
    const un = await svc.crud.undefer(svc.reports.store.serverWriter, w.id)
    expect(un.deferUntil).not.toBeNull() // backdated to the past (returned-from-defer)
    const cleared = await svc.crud.defer(svc.reports.store.serverWriter, w.id, null)
    expect(cleared.deferUntil == null).toBe(true) // tag source is gone
    expect((await svc.reports.get(w.id))!.deferUntil == null).toBe(true)
  })
})

describe('IssueService projection needs_human (P4)', () => {
  it('surfaces needsHuman + humanQuestion set on the row', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    const row = (await store.issues.getIssue(a.id))!
    const wired = await svc.reports.store.projection({
      ...row,
      needsHuman: true,
      humanQuestion: 'which key?',
    })
    expect(wired.needsHuman).toBe(true)
    expect(wired.asked?.question).toBe('which key?')
  })

  it('reports needsHuman=false and omits humanQuestion when unset', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'B',
      startNow: false,
    })
    const row = (await store.issues.getIssue(a.id))!
    const wired = await svc.reports.store.projection({
      ...row,
      needsHuman: false,
      humanQuestion: null,
    })
    expect(wired.needsHuman).toBe(false)
    expect(wired.asked?.question).toBeUndefined()
  })
})

describe('IssueService.start', () => {
  it('starts on the host with an explicit machine id and routes work there', async () => {
    const { svc, deps, store } = await harness()
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Fix login',
      description: 'do the thing',
      startNow: false,
    })
    const started = await svc.gitWorkflow.start(created.id)
    expect(started.stage).toBe('in_progress')
    expect(started.branch).toBe('issue/1-fix-login')
    expect(started.worktreePath).toBe('/r/.worktrees/issue-1-fix-login')
    expect(started.machineId).toBe(store.hostMachine!.id)
    expect(deps.resolveMachine).toHaveBeenCalledWith(undefined, '/r')
    expect(deps.repoOp).toHaveBeenCalledWith(
      'worktreeAdd',
      '/r',
      { path: '/r/.worktrees/issue-1-fix-login', branch: 'issue/1-fix-login', startPoint: 'main' },
      store.hostMachine!.id,
    )
    expect(deps.spawnSession).toHaveBeenCalledWith({
      cwd: '/r/.worktrees/issue-1-fix-login',
      issueId: created.id,
      agentKind: 'claude-code',
      model: 'auto',
      effort: 'auto',
      initialPrompt: 'do the thing',
      ownerUserId: firstAdminMemberId(),
      spawnedBy: `issue:${created.id}`,
      machineId: store.hostMachine!.id,
    })
  })

  it('records and reuses the resolver-selected remote machine', async () => {
    const { svc, deps, store } = await harness()
    const selected = asMachineId('repo-affine-remote')
    // The remote the resolver selects is the machine that reported the repo.
    await seedRows(store, async () => await store.repos.addRepo('/remote/repo', selected))
    deps.resolveMachine = vi.fn(async () => selected)
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/remote/repo',
      title: 'Repo affine',
      startNow: false,
    })

    const started = await svc.gitWorkflow.start(created.id)

    expect(deps.resolveMachine).toHaveBeenCalledWith(undefined, '/remote/repo')
    expect(started.machineId).toBe(selected)
    expect(deps.repoOp).toHaveBeenCalledWith(
      'worktreeAdd',
      '/remote/repo',
      expect.objectContaining({ branch: 'issue/1-repo-affine' }),
      selected,
    )
    expect(deps.spawnSession).toHaveBeenCalledWith(expect.objectContaining({ machineId: selected }))
  })

  it('validates an unpinned start against the catalog of the machine it starts on', async () => {
    const { svc, deps, store } = await harness()
    const machineId = asMachineId('catalog-remote')
    deps.resolveMachine = vi.fn(async () => machineId)
    await store.settings.setModelCatalog({
      machineId: store.hostMachine!.id,
      version: MODEL_CATALOG_VERSION,
      fetchedAt: 1,
      byAgent: { 'claude-code': [{ value: 'server-model', label: 'Server model' }] },
    })
    await store.settings.setModelCatalog({
      machineId,
      version: MODEL_CATALOG_VERSION,
      fetchedAt: 1,
      byAgent: { 'claude-code': [{ value: 'remote-model', label: 'Remote model' }] },
    })
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Remote catalog',
      startNow: false,
    })
    expect((await store.issues.getIssue(created.id))?.machineId).toBeNull()
    const catalog = vi.spyOn(store.settings, 'getModelCatalog')
    await svc.gitWorkflow.start(created.id, undefined, { model: 'remote-model' })
    expect(catalog).toHaveBeenCalledExactlyOnceWith(machineId)
    expect(deps.resolveMachine).toHaveBeenCalledTimes(1)
    expect(deps.spawnSession).toHaveBeenCalledWith(
      expect.objectContaining({ machineId, model: 'remote-model' }),
    )
  })

  it('with no machine online, a stale catalog never blocks placement (POD-3911)', async () => {
    const { svc, deps, store } = await harness()
    await store.settings.setModelCatalog({
      machineId: store.hostMachine!.id,
      version: MODEL_CATALOG_VERSION,
      fetchedAt: 1,
      byAgent: { 'claude-code': [{ value: 'old-model', label: 'Old model' }] },
    })
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'No daemon',
      defaultModel: 'stale-model',
      startNow: false,
    })
    deps.resolveMachine = vi.fn(async () => undefined)
    const catalog = vi.spyOn(store.settings, 'getModelCatalog')
    await expect(
      svc.gitWorkflow.start(created.id, undefined, { model: 'new-model' }),
    ).rejects.toMatchObject({
      name: 'IssueRefusal',
      message: 'no machine for this worktree: /r',
    })
    expect(catalog).not.toHaveBeenCalled()
    expect(deps.repoOp).not.toHaveBeenCalled()
    expect(deps.spawnSession).not.toHaveBeenCalled()
    expect((await svc.reports.get(created.id))?.stage).toBe('backlog')
  })

  it('validates an added session against its resolved worktree machine', async () => {
    const { svc, deps, store } = await harness()
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Added catalog',
      startNow: false,
      defaultModel: 'remote-model',
    })
    await svc.gitWorkflow.start(created.id)
    const row = (await store.issues.getIssue(created.id))!
    await seedRows(
      store,
      async () => await store.issues.upsertIssue(fixtureWriteScope(), { ...row, machineId: null }),
    )
    const machineId = asMachineId('added-session-remote')
    deps.resolveMachine = vi.fn(async () => machineId)
    await store.settings.setModelCatalog({
      machineId,
      version: MODEL_CATALOG_VERSION,
      fetchedAt: 1,
      byAgent: { 'claude-code': [{ value: 'remote-model', label: 'Remote model' }] },
    })
    const catalog = vi.spyOn(store.settings, 'getModelCatalog')
    await svc.gitWorkflow.addSession(created.id)
    expect(catalog).toHaveBeenCalledExactlyOnceWith(machineId)
    expect(deps.spawnSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ machineId, model: 'remote-model' }),
    )
  })

  it('fires onWorktreesChanged with the issue repoPath after a successful worktree add (POD-665)', async () => {
    const { svc, onWorktreesChanged, store } = await harness()
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Fix login',
      startNow: false,
    })
    await svc.gitWorkflow.start(created.id)
    expect(onWorktreesChanged).toHaveBeenCalledWith('/r', store.hostMachine!.id)
  })

  it('does NOT fire onWorktreesChanged when worktreeAdd fails (POD-665)', async () => {
    const { svc, deps, onWorktreesChanged } = await harness()
    deps.repoOp = vi.fn(async () => ({ ok: false, output: 'boom' }))
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Fix login',
      startNow: false,
    })
    await expect(svc.gitWorkflow.start(created.id)).rejects.toThrow(/worktree add failed/)
    expect(onWorktreesChanged).not.toHaveBeenCalled()
  })

  /* POD-3911, POD-3218. A STORED model is inherited, not chosen for this start:
   * one the catalog does not know falls back to Auto and the start goes ahead,
   * and the profile is cleared so the issue shows what it actually runs. Only an
   * explicit `--model` is refused (see "refuses a nonsense model" below). */
  it('starts on Auto when the stored model is one the catalog does not know', async () => {
    const { svc, deps, store } = await harness()
    await store.settings.setModelCatalog({
      machineId: store.hostMachine!.id,
      version: MODEL_CATALOG_VERSION,
      fetchedAt: 1_000_000,
      byAgent: {
        'claude-code': [{ value: 'claude-opus-4-8', label: 'Opus 4.8', efforts: ['low', 'high'] }],
      },
    })
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Typo model',
      startNow: false,
      defaultModel: 'claude-opus-4.8', // dot, not dash
      defaultEffort: 'banana',
    })
    await svc.gitWorkflow.start(created.id)
    expect(deps.spawnSession).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'auto', effort: 'auto' }),
    )
    const after = await svc.reports.get(created.id)
    expect(after?.stage).not.toBe('backlog')
    expect(after?.defaultModel).toBe('auto')
    expect(after?.defaultEffort).toBe('auto')
  })

  /* The reported failure: Settings → Model held the text "Codex", issue create
   * copied it onto every new task, and every start was refused with
   * `unknown model "Codex"` whichever harness or pill the operator chose. */
  it('never lets a bogus Settings default model block a new task', async () => {
    const { svc, deps, store } = await harness()
    deps.getSettings = async () =>
      normalizeSettings({
        roles: { coding: { accountId: 'native:claude-code', model: 'Codex', effort: 'auto' } },
      })
    await store.settings.setModelCatalog({
      machineId: store.hostMachine!.id,
      version: MODEL_CATALOG_VERSION,
      fetchedAt: 1_000_000,
      byAgent: { 'claude-code': [{ value: 'claude-opus-4-8', label: 'Opus 4.8' }] },
    })
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'First task',
      startNow: false,
    })
    await svc.gitWorkflow.start(created.id)
    expect(deps.spawnSession).toHaveBeenCalledWith(expect.objectContaining({ model: 'auto' }))
    await svc.gitWorkflow.addSession(created.id)
    expect(deps.spawnSession).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'auto' }))
  })

  it('keeps an inherited effort the chosen model takes, drops one it does not', async () => {
    const { svc, deps, store } = await harness()
    await store.settings.setModelCatalog({
      machineId: store.hostMachine!.id,
      version: MODEL_CATALOG_VERSION,
      fetchedAt: 1_000_000,
      byAgent: {
        'claude-code': [
          { value: 'claude-opus-4-8', label: 'Opus 4.8', efforts: ['low', 'high'] },
          { value: 'claude-haiku-4-5', label: 'Haiku 4.5', efforts: [] },
        ],
      },
    })
    const keeps = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Keeps',
      startNow: false,
      defaultEffort: 'high',
    })
    await svc.gitWorkflow.start(keeps.id, undefined, { model: 'claude-opus-4-8' })
    expect(deps.spawnSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ model: 'claude-opus-4-8', effort: 'high' }),
    )
    const drops = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Drops',
      startNow: false,
      defaultEffort: 'high',
    })
    await svc.gitWorkflow.start(drops.id, undefined, { model: 'claude-haiku-4-5' })
    expect(deps.spawnSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ model: 'claude-haiku-4-5', effort: 'auto' }),
    )
  })

  it('force lets an unlisted issue model start', async () => {
    const { svc, deps, store } = await harness()
    await store.settings.setModelCatalog({
      machineId: store.hostMachine!.id,
      version: MODEL_CATALOG_VERSION,
      fetchedAt: 1_000_000,
      byAgent: { 'claude-code': [{ value: 'claude-opus-4-8', label: 'Opus 4.8' }] },
    })
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Forced model',
      startNow: false,
      defaultModel: 'claude-opus-5-preview',
    })
    await svc.gitWorkflow.start(created.id, undefined, { forceUnknownModel: true })
    expect(deps.spawnSession).toHaveBeenCalledWith(
      expect.objectContaining({ forceUnknownModel: true, model: 'claude-opus-5-preview' }),
    )
  })

  it('routes worktree creation and the spawn to the issue machine when pinned', async () => {
    const { svc, deps } = await harness()
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Remote',
      startNow: false,
      machineId: asMachineId('mach-b'),
    })
    expect(created.machineId).toBe('mach-b')
    const started = await svc.gitWorkflow.start(created.id)
    expect(started.machineId).toBe('mach-b')
    expect(deps.repoOp).toHaveBeenCalledWith(
      'worktreeAdd',
      '/r',
      expect.objectContaining({ branch: 'issue/1-remote' }),
      'mach-b',
    )
    expect(deps.spawnSession).toHaveBeenCalledWith(expect.objectContaining({ machineId: 'mach-b' }))
    await svc.gitWorkflow.addSession(created.id)
    expect(deps.spawnSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ machineId: 'mach-b' }),
    )
    expect(deps.resolveMachine).not.toHaveBeenCalled()
  })

  /**
   * A machine-pinned start has to REACH the target before it builds anything (POD-1424).
   *
   * Two faults, one order. The repository must be resolved by IDENTITY — two machines
   * have two layouts, so comparing the source path literally made a present repo read as
   * absent and refused the pin on every correctly-configured second machine. And the
   * start point must EXIST there, because our branches are on no shared remote, so a
   * clone has nowhere to fetch them from.
   */
  it('materialises the repo and the start point on the target BEFORE the worktree add', async () => {
    // Two checkouts of the SAME repository, one per machine — the shape
    // ensureTargetRepo produces. Identity is origin-derived, so the differing paths
    // resolve to one repoId and the guard lets the move through. The source is the
    // harness's own '/r', reported WITH the origin: `addRepo` never overwrites a
    // reported row, so a second, origin-bearing '/r' elsewhere cannot give the
    // issue that identity.
    const { svc, deps, store } = await harness([], { originUrl: 'https://example.test/podium.git' })
    const order: string[] = []
    await seedRows(
      store,
      async () =>
        await store.repos.addRepo(
          '/home/till/src/podium',
          asMachineId('mach-b'),
          'https://example.test/podium.git',
        ),
    )
    deps.requireMachineForRepo = vi.fn()
    deps.prepareMachineStart = vi.fn(async ({ repoPath, machineId, startPoint }) => {
      order.push(`prepare:${repoPath}:${machineId}:${startPoint}`)
      // The target's path is NOT the source's — that is the whole point of resolving
      // by identity rather than comparing paths.
      return { repoPath: '/home/till/src/podium' }
    })
    deps.repoOp = vi.fn(async (op: string) => {
      order.push(`repoOp:${op}`)
      return { ok: true, output: '' }
    }) as typeof deps.repoOp
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Remote',
      startNow: false,
      machineId: asMachineId('mach-b'),
      parentBranch: 'main',
    })
    await svc.gitWorkflow.start(created.id)

    // ORDER is the assertion: a worktree add that ran first would fail on exactly the
    // start point this exists to provide.
    expect(order[0]).toBe('prepare:/r:mach-b:main')
    expect(order[1]).toBe('repoOp:worktreeAdd')
    // …and the add must use the path the TARGET has, not the source's.
    expect(deps.repoOp).toHaveBeenCalledWith(
      'worktreeAdd',
      '/home/till/src/podium',
      expect.objectContaining({ startPoint: 'main' }),
      'mach-b',
    )
    // The offline pre-flight still runs, now against the RESOLVED path — which is the
    // only path it could ever have been right about.
    expect(deps.requireMachineForRepo).toHaveBeenCalledWith('mach-b', '/home/till/src/podium')
  })

  it('moves repoPath ONTO the target with the worktree, so the pair stays consistent', async () => {
    // POD-1461. Leaving repoPath on the source produced a row whose repoPath said one
    // machine and whose worktreePath + machineId said another, and every later path
    // derived from that pair went to the wrong host — observed as a stop that ran
    // `git -C <source> worktree remove <target>/...` and died with Permission denied,
    // orphaning the checkout on the target.
    // Two checkouts of the SAME repository, one per machine — the shape
    // ensureTargetRepo produces. Identity is origin-derived, so the differing paths
    // resolve to one repoId and the guard lets the move through. The source is the
    // harness's '/r', reported with the origin (see the test above).
    const { svc, deps, store } = await harness([], { originUrl: 'https://example.test/podium.git' })
    await seedRows(
      store,
      async () =>
        await store.repos.addRepo(
          '/home/till/src/podium',
          asMachineId('mach-b'),
          'https://example.test/podium.git',
        ),
    )
    deps.requireMachineForRepo = vi.fn()
    deps.prepareMachineStart = vi.fn(async () => ({ repoPath: '/home/till/src/podium' }))
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Remote',
      startNow: false,
      machineId: asMachineId('mach-b'),
      parentBranch: 'main',
    })
    const started = await svc.gitWorkflow.start(created.id)
    // The three fields that must agree, because the file-browser root, the sidebar
    // worktree and the cwd of the next spawn all derive from them together.
    expect((await svc.reports.commandResult(started)).repoPath).toBe('/home/till/src/podium')
    expect(started.worktreePath?.startsWith('/home/till/src/podium/')).toBe(true)
    expect(started.machineId).toBe('mach-b')
  })

  it('starts from the commit id when the branch had to be SHIPPED to the target', async () => {
    // A bundled branch arrives as OBJECTS, not as a ref: on vmi the commit resolved and
    // FETCH_HEAD held it while `rev-parse issue/1424-…` still said "Needed a single
    // revision". A branch name is machine-local; a commit id is not. So the worktree add
    // must start from whatever the TARGET can resolve, which prepareMachineStart returns.
    // The source is the harness's '/r', reported with the origin (see above).
    const { svc, deps, store } = await harness([], { originUrl: 'https://example.test/podium.git' })
    await seedRows(
      store,
      async () =>
        await store.repos.addRepo(
          '/home/till/src/podium',
          asMachineId('mach-b'),
          'https://example.test/podium.git',
        ),
    )
    deps.requireMachineForRepo = vi.fn()
    const sha = 'e348cfe3b3bc5a1af2712b1614ea25c1b320fe03'
    deps.prepareMachineStart = vi.fn(async () => ({
      repoPath: '/home/till/src/podium',
      startPoint: sha,
    }))
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Remote',
      startNow: false,
      machineId: asMachineId('mach-b'),
      parentBranch: 'issue/1424-local-only',
    })
    await svc.gitWorkflow.start(created.id)
    expect(deps.repoOp).toHaveBeenCalledWith(
      'worktreeAdd',
      '/home/till/src/podium',
      expect.objectContaining({ startPoint: sha }),
      'mach-b',
    )
  })

  it('refuses a target that is a DIFFERENT repository, before building anything', async () => {
    // The identity guard rehome applies: a target whose repoId differs would silently
    // renumber the issue into another repo. It must refuse on this path too.
    const { svc, deps, store } = await harness()
    // The target machine reports its (different) repository, as its daemon's scan would.
    await seedRows(
      store,
      async () => await store.repos.addRepo('/somewhere/entirely-else', asMachineId('mach-b')),
    )
    deps.requireMachineForRepo = vi.fn()
    deps.prepareMachineStart = vi.fn(async () => ({ repoPath: '/somewhere/entirely-else' }))
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Remote',
      startNow: false,
      machineId: asMachineId('mach-b'),
      parentBranch: 'main',
    })
    await expect(svc.gitWorkflow.start(created.id)).rejects.toThrow(/not the same repository/)
    // Nothing may be built before the refusal.
    expect(deps.repoOp).not.toHaveBeenCalled()
  })

  it('leaves an unpinned start completely untouched — no cross-machine work at all', async () => {
    const { svc, deps } = await harness()
    deps.prepareMachineStart = vi.fn()
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Local',
      startNow: false,
    })
    return svc.gitWorkflow.start(created.id).then(() => {
      expect(deps.prepareMachineStart).not.toHaveBeenCalled()
    })
  })

  it('pre-flights the machine pin: a failing requireMachineForRepo aborts before any work', async () => {
    const { svc, deps } = await harness()
    deps.requireMachineForRepo = vi.fn(() => {
      throw new Error(
        "machine 'laptop' is offline — bring its daemon online or clear the issue's machine pin",
      )
    })
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Remote',
      startNow: false,
      machineId: asMachineId('mach-b'),
    })
    await expect(svc.gitWorkflow.start(created.id)).rejects.toThrow(/machine 'laptop' is offline/)
    expect(deps.requireMachineForRepo).toHaveBeenCalledWith('mach-b', '/r')
    expect(deps.repoOp).not.toHaveBeenCalled()
    expect(deps.spawnSession).not.toHaveBeenCalled()
    // addSession on a started issue is guarded too
    deps.requireMachineForRepo = vi.fn()
    await svc.gitWorkflow.start(created.id)
    ;(deps.requireMachineForRepo as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error("machine 'laptop' has no repo registered at /r")
    })
    await expect(svc.gitWorkflow.addSession(created.id)).rejects.toThrow(/no repo registered/)
  })

  /**
   * POD-1571. `issue start` was converted to identity resolution (POD-1424); add-session
   * and worktree-recreate were not, so they kept comparing the issue's SOURCE path
   * against the target's registered paths. Live, on an issue pinned to a machine that
   * keeps the repository at another path and was ALREADY running a session for it:
   *   machine 'vmi3407763' has no repo registered at /home/mgw/src/other/podium
   */
  it('add-session guards against the path the repo has ON THE PIN, not the issue path', async () => {
    const { svc, deps } = await harness()
    deps.requireMachineForRepo = vi.fn()
    deps.findRepoOnMachine = vi.fn(async (repoPath: string, machineId: string) =>
      repoPath === '/r' && machineId === 'mach-b' ? '/home/till/src/podium' : null,
    )
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Remote',
      startNow: false,
      machineId: asMachineId('mach-b'),
    })
    await svc.gitWorkflow.start(created.id)
    ;(deps.requireMachineForRepo as ReturnType<typeof vi.fn>).mockClear()
    await svc.gitWorkflow.addSession(created.id)
    expect(deps.requireMachineForRepo).toHaveBeenCalledWith('mach-b', '/home/till/src/podium')
    expect(deps.spawnSession).toHaveBeenCalled()
  })

  it('add-session still REFUSES a machine that genuinely lacks the repository', async () => {
    // The guard has to keep saying no: a resolver that made every repo exist would be
    // worse than the bug. Absence resolves to the issue's own path, which is the path
    // the actionable message names.
    const { svc, deps } = await harness()
    deps.requireMachineForRepo = vi.fn()
    deps.findRepoOnMachine = vi.fn(async () => null)
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Remote',
      startNow: false,
      machineId: asMachineId('mach-b'),
    })
    await svc.gitWorkflow.start(created.id)
    ;(deps.requireMachineForRepo as ReturnType<typeof vi.fn>).mockImplementation(
      (_m: string, p: string) => {
        throw new Error(`machine 'laptop' has no repo registered at ${p}`)
      },
    )
    await expect(svc.gitWorkflow.addSession(created.id)).rejects.toThrow(
      /no repo registered at \/r/,
    )
    // …and an offline machine is still an offline machine.
    ;(deps.requireMachineForRepo as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error("machine 'laptop' is offline")
    })
    await expect(svc.gitWorkflow.addSession(created.id)).rejects.toThrow(/is offline/)
  })

  it('worktree recreate resolves the repo on the pin and runs git THERE', async () => {
    const { svc, deps } = await harness()
    deps.requireMachineForRepo = vi.fn()
    deps.findRepoOnMachine = vi.fn(async () => '/home/till/src/podium')
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Remote',
      startNow: false,
      machineId: asMachineId('mach-b'),
    })
    await svc.gitWorkflow.start(created.id)
    // The recorded worktree is gone — the recreate path.
    deps.repoOp = vi.fn(async (op: string) =>
      op === 'status'
        ? { ok: false, output: 'cannot change to /w: no such file or directory' }
        : { ok: true, output: '' },
    ) as typeof deps.repoOp
    await svc.gitWorkflow.ensureWorktree(created.id)
    expect(deps.requireMachineForRepo).toHaveBeenCalledWith('mach-b', '/home/till/src/podium')
    expect(deps.repoOp).toHaveBeenCalledWith(
      'worktreeAddExisting',
      '/home/till/src/podium',
      expect.anything(),
      'mach-b',
    )
  })

  it('resume rehomes a stale source-machine worktree onto the session machine', async () => {
    const { svc, deps } = await harness()
    deps.requireMachineForRepo = vi.fn()
    deps.findRepoOnMachine = vi.fn(async (repoPath: string, machineId: string) =>
      repoPath === '/home/alice/src/podium' && machineId === 'mach-b'
        ? '/home/bob/src/podium'
        : null,
    )
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/home/alice/src/podium',
      title: 'Moved session',
      startNow: false,
      machineId: asMachineId('mach-a'),
    })
    await svc.crud.update(svc.reports.store.serverWriter, created.id, {
      branch: 'issue/1-moved-session',
      worktreePath: '/home/alice/src/podium/.worktrees/issue-1-moved-session',
    })
    deps.repoOp = vi.fn(async () => ({ ok: true, output: '' })) as typeof deps.repoOp

    const result = await svc.gitWorkflow.ensureWorktree(created.id, asMachineId('mach-b'))

    expect(deps.repoOp).not.toHaveBeenCalledWith(
      'status',
      '/home/alice/src/podium/.worktrees/issue-1-moved-session',
      undefined,
      'mach-b',
    )
    expect(deps.repoOp).toHaveBeenCalledWith(
      'worktreeAddExisting',
      '/home/bob/src/podium',
      {
        path: '/home/bob/src/podium/.worktrees/issue-1-moved-session',
        branch: 'issue/1-moved-session',
      },
      'mach-b',
    )
    expect(result.worktreePath).toBe('/home/bob/src/podium/.worktrees/issue-1-moved-session')
    expect(await svc.reports.get(created.id)).toMatchObject({
      machineId: 'mach-b',
      repoPath: '/home/bob/src/podium',
      worktreePath: '/home/bob/src/podium/.worktrees/issue-1-moved-session',
    })
  })

  it('reconstructs a missing target branch from the exact branch on the issue home', async () => {
    const { svc, deps } = await harness()
    deps.findRepoOnMachine = vi.fn(async () => '/target/repo')
    const tip = 'a'.repeat(40)
    deps.recoverIssueBranch = vi.fn(async () => tip)
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/source/repo',
      title: 'Moved session',
      startNow: false,
      machineId: asMachineId('mach-a'),
    })
    const branch = 'issue/1-moved-session'
    await svc.crud.update(svc.reports.store.serverWriter, created.id, { branch })
    deps.repoOp = vi.fn(async (op: string) =>
      op === 'worktreeAddExisting'
        ? { ok: false, output: `fatal: invalid reference: ${branch}\n` }
        : { ok: true, output: '' },
    ) as typeof deps.repoOp

    const result = await svc.gitWorkflow.ensureWorktree(created.id, asMachineId('mach-b'))

    expect(deps.recoverIssueBranch).toHaveBeenCalledWith({
      sourceRepoPath: '/source/repo',
      sourceMachineId: 'mach-a',
      targetRepoPath: '/target/repo',
      targetMachineId: 'mach-b',
      branch,
    })
    const path = '/target/repo/.worktrees/issue-1-moved-session'
    expect(deps.repoOp).toHaveBeenCalledWith(
      'worktreeAdd',
      '/target/repo',
      { path, branch, startPoint: tip },
      'mach-b',
    )
    expect(result).toMatchObject({
      ok: true,
      worktreePath: path,
    })
    expect(await svc.reports.get(created.id)).toMatchObject({
      worktreePath: path,
      machineId: 'mach-b',
      repoPath: '/target/repo',
    })
  })

  /**
   * POD-7680: a resume's fallback branch is planned from stored data and made by the daemon; the
   * server writes what the daemon reports, with the comment the old wake wrote.
   */
  it.each([
    ['dev', ['refs/heads/dev', 'HEAD']],
    // No parent named: the issue takes the default parent, and the fallback starts there.
    [undefined, ['refs/heads/main', 'HEAD']],
  ] as const)('plans a resume with a resume/ fallback from the parent %s', async (parentBranch, startPoints) => {
    const { svc } = await harness()
    const writer = svc.reports.store.serverWriter
    const created = await svc.crud.create(writer, {
      repoPath: '/r',
      title: 'Planned resume',
      ...(parentBranch ? { parentBranch } : {}),
      startNow: false,
    })
    const branch = 'issue/1-planned-resume'
    await svc.crud.update(writer, created.id, { branch })

    expect(await svc.gitWorkflow.resumeWorktreePlan(created.id)).toEqual({
      ok: true,
      plan: {
        issueId: created.id,
        repoPath: '/r',
        path: '/r/.worktrees/issue-1-planned-resume',
        branch,
        fallback: {
          branch: `resume/${branch}`,
          path: '/r/.worktrees/resume-issue-1-planned-resume',
          startPoints,
        },
      },
    })
  })

  it('writes a fallback branch the daemon reports, once, with the resume comment', async () => {
    const { svc } = await harness()
    const writer = svc.reports.store.serverWriter
    const created = await svc.crud.create(writer, {
      repoPath: '/r',
      title: 'Fallback resume',
      parentBranch: 'dev',
      startNow: false,
      machineId: asMachineId('mach-a'),
    })
    const branch = 'issue/1-fallback-resume'
    await svc.crud.update(writer, created.id, { branch })
    const outcome = {
      machineId: asMachineId('mach-a'),
      repoPath: '/r',
      path: '/r/.worktrees/resume-issue-1-fallback-resume',
      branch: `resume/${branch}`,
      requestedBranch: branch,
    }
    await svc.gitWorkflow.settleResumeWorktree(created.id, outcome)
    // A settle run again (the controller's, after a lost one) changes nothing.
    await svc.gitWorkflow.settleResumeWorktree(created.id, outcome)

    expect(await svc.reports.get(created.id)).toMatchObject({
      branch: `resume/${branch}`,
      worktreePath: outcome.path,
      parentBranch: 'dev',
    })
    const notes = (await svc.reports.comments(created.id)).filter(
      (comment) => comment.author === 'system:resume',
    )
    expect(notes.map((note) => note.body)).toEqual([
      `Branch '${branch}' was unavailable. The session will resume on 'resume/${branch}'.`,
    ])
  })

  /**
   * POD-1898. Resuming onto the machine the issue is ALREADY homed on, where that
   * machine keeps the repo at its own path: the recorded worktree was compared by
   * string, judged foreign, and recreated onto the directory that was right there
   * ("fatal: ... already exists"). Sameness is identity, so the present worktree wins.
   */
  it('resume reuses the present worktree when the pin keeps the repo at another path', async () => {
    const { svc, deps } = await harness()
    deps.requireMachineForRepo = vi.fn()
    deps.findRepoOnMachine = vi.fn(async (repoPath: string, machineId: string) =>
      repoPath === '/home/mgw/src/podium' && machineId === 'mach-b'
        ? '/home/mgw/src/other/podium'
        : null,
    )
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/home/mgw/src/podium',
      title: 'Homed here',
      startNow: false,
      machineId: asMachineId('mach-b'),
    })
    await svc.crud.update(svc.reports.store.serverWriter, created.id, {
      branch: 'issue/1-homed-here',
      worktreePath: '/home/mgw/src/other/podium/.worktrees/issue-1-homed-here',
    })
    deps.repoOp = vi.fn(async () => ({
      ok: true,
      output: '## issue/1-homed-here',
    })) as typeof deps.repoOp

    const result = await svc.gitWorkflow.ensureWorktree(created.id, asMachineId('mach-b'))

    expect(result).toMatchObject({
      ok: true,
      output: 'worktree already present',
      worktreePath: '/home/mgw/src/other/podium/.worktrees/issue-1-homed-here',
    })
    expect(deps.repoOp).not.toHaveBeenCalledWith(
      'worktreeAddExisting',
      expect.anything(),
      expect.anything(),
      expect.anything(),
    )
  })

  it('recreate adopts a directory git refuses as already existing when it is our branch', async () => {
    const { svc, deps, store } = await harness()
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Present',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, created.id, { branch: 'issue/1-present' })
    deps.repoOp = vi.fn(async (op: string) =>
      op === 'worktreeAddExisting'
        ? { ok: false, output: "fatal: '/r/.worktrees/issue-1-present' already exists" }
        : { ok: true, output: '## issue/1-present...origin/issue/1-present' },
    ) as typeof deps.repoOp

    const result = await svc.gitWorkflow.ensureWorktree(created.id)

    expect(result).toMatchObject({ ok: true, worktreePath: '/r/.worktrees/issue-1-present' })
    expect(result.output).toMatch(/already present/)
    expect(await svc.reports.get(created.id)).toMatchObject({
      worktreePath: '/r/.worktrees/issue-1-present',
      machineId: store.hostMachine!.id,
    })
  })

  it('recreate still fails when the existing path holds some OTHER branch', async () => {
    const { svc, deps } = await harness()
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Occupied',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, created.id, {
      branch: 'issue/1-occupied',
    })
    deps.repoOp = vi.fn(async (op: string) =>
      op === 'worktreeAddExisting'
        ? { ok: false, output: "fatal: '/r/.worktrees/issue-1-occupied' already exists" }
        : { ok: true, output: '## some-other-branch' },
    ) as typeof deps.repoOp

    const result = await svc.gitWorkflow.ensureWorktree(created.id)

    expect(result).toMatchObject({ ok: false, worktreePath: null })
    expect(result.output).toMatch(/worktree recreate failed/)
  })

  it('an unpinned issue never consults the cross-machine resolver', async () => {
    const { svc, deps } = await harness()
    deps.findRepoOnMachine = vi.fn(async () => null)
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Local',
      startNow: false,
    })
    await svc.gitWorkflow.start(created.id)
    await svc.gitWorkflow.addSession(created.id)
    expect(deps.findRepoOnMachine).not.toHaveBeenCalled()
  })

  it('unpinned issues skip the machine pre-flight', async () => {
    const { svc, deps } = await harness()
    deps.requireMachineForRepo = vi.fn(() => {
      throw new Error('should not be called')
    })
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Local',
      startNow: false,
    })
    await svc.gitWorkflow.start(created.id)
    expect(deps.requireMachineForRepo).not.toHaveBeenCalled()
  })

  it('starting a closed issue reopens it explicitly: closed markers clear + issue.reopened (#24)', async () => {
    const { svc, store } = await harness()
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Closed then started',
      startNow: false,
    })
    await svc.crud.close(svc.reports.store.serverWriter, created.id, 'wontfix')
    const started = await svc.gitWorkflow.start(created.id)
    expect(started.stage).toBe('in_progress')
    expect(started.closedReason).toBeUndefined()
    expect((await svc.reports.commandResult(started)).ready).toBe(true)
    expect((await svc.reports.search({ repoPath: '/r', status: 'open' })).map((i) => i.id)).toEqual(
      [created.id],
    )
    const reopened = (await store.events.listEventsSince(0)).filter(
      (e) => e.kind === 'issue.reopened',
    )
    expect(reopened).toHaveLength(1)
  })

  it('machineId persists through the store and clears via update(null)', async () => {
    const { svc, store } = await harness()
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
      machineId: asMachineId('mach-b'),
    })
    expect((await store.issues.getIssue(w.id))?.machineId).toBe('mach-b')
    expect(
      (await svc.crud.update(svc.reports.store.serverWriter, w.id, { machineId: null })).machineId,
    ).toBeUndefined()
    expect((await store.issues.getIssue(w.id))?.machineId).toBeNull()
  })

  it('create(startNow=true) starts immediately', async () => {
    const { svc } = await harness()
    const wire = await svc.gitWorkflow.createAndMaybeStart(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: true,
    })
    expect(wire.stage).toBe('in_progress')
    expect(wire.worktreePath).not.toBeNull()
  })

  it('reuses the optimistic first-session id when create starts immediately', async () => {
    const { svc, deps } = await harness()
    const startSessionId = asSessionId('client-first-session')

    await svc.gitWorkflow.createAndMaybeStart(svc.reports.store.serverWriter, {
      id: asIssueId('iss_client-task'),
      startSessionId,
      repoPath: '/r',
      title: 'Instant chat',
      description: 'Show my message now',
      startNow: true,
    })

    expect(deps.spawnSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: startSessionId,
        issueId: asIssueId('iss_client-task'),
        initialPrompt: 'Show my message now',
      }),
    )
  })

  it('start fails clearly when the worktree op fails', async () => {
    const { svc, deps } = await harness()
    ;(deps.repoOp as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: false,
      output: 'fatal: branch exists',
    })
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await expect(svc.gitWorkflow.start(created.id)).rejects.toThrow(/fatal: branch exists/)
  })

  // Design §4.3: the assignee is the task's accountable human; an agent's
  // claim never touches it. Start still moves the task to in_progress.
  it('start moves the issue to in_progress and leaves the human assignee in place', async () => {
    const { svc } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    const started = await svc.gitWorkflow.start(a.id)
    expect(started.assignee).toBe(firstAdminMemberId())
    expect(started.stage).toBe('in_progress')
  })

  it('uses an explicitly selected agent when starting an unstarted issue', async () => {
    const { svc, deps, store } = await harness()
    deps.getSettings = async () =>
      normalizeSettings({
        roles: {
          coding: {
            accountId: 'native:claude-code',
            model: 'opus',
            effort: 'high',
          },
        },
      })
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    const started = await svc.gitWorkflow.start(a.id, 'codex')
    expect(started.defaultAgent).toBe('codex')
    // Design §4.3: the agent is the launch default, never the assignee.
    expect(started.assignee).toBe(firstAdminMemberId())
    expect(deps.spawnSession).toHaveBeenCalledWith({
      cwd: '/r/.worktrees/issue-1-a',
      issueId: a.id,
      agentKind: 'codex',
      model: 'auto',
      effort: 'auto',
      ownerUserId: firstAdminMemberId(),
      spawnedBy: `issue:${a.id}`,
      machineId: store.hostMachine!.id,
    })
  })

  it('drops legacy coding defaults unknown to the selected harness', async () => {
    const { svc, deps, store } = await harness()
    deps.getSettings = async () =>
      normalizeSettings({
        roles: {
          coding: {
            accountId: 'native:claude-code',
            model: 'opus',
            effort: 'high',
          },
        },
      })
    const issue = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Legacy Codex',
      startNow: false,
      defaultAgent: 'codex',
      defaultModel: 'opus',
      defaultEffort: 'high',
    })

    // DECISION: issue profiles now hold picks, so Settings equality no longer
    // identifies legacy inheritance. The machine's catalog rejects the old slug.
    await store.settings.setModelCatalog({
      machineId: store.hostMachine!.id,
      version: MODEL_CATALOG_VERSION,
      fetchedAt: 1_000_000,
      byAgent: { codex: [{ value: 'gpt-5.6', label: 'GPT-5.6', efforts: [] }] },
    })
    await svc.gitWorkflow.start(issue.id)
    expect(deps.spawnSession).toHaveBeenLastCalledWith(
      expect.objectContaining({
        agentKind: 'codex',
        model: 'auto',
        effort: 'auto',
      }),
    )
  })

  it('captures a chosen model + effort on the issue and spawns with them', async () => {
    const { svc, deps, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
      defaultModel: 'opus',
      defaultEffort: 'high',
    })
    expect(a.defaultModel).toBe('opus')
    expect(a.defaultEffort).toBe('high')
    const started = await svc.gitWorkflow.start(a.id)
    expect(started.defaultModel).toBe('opus')
    expect(deps.spawnSession).toHaveBeenCalledWith({
      cwd: '/r/.worktrees/issue-1-a',
      issueId: a.id,
      agentKind: 'claude-code',
      model: 'opus',
      effort: 'high',
      ownerUserId: firstAdminMemberId(),
      spawnedBy: `issue:${a.id}`,
      machineId: store.hostMachine!.id,
    })
  })

  /**
   * POD-1545: `--model`/`--effort` on start. The failure this pins is a flag that is
   * PARSED and then DROPPED — indistinguishable from success at the CLI, because start
   * echoes its own arguments back. Every case therefore asserts on what reached
   * spawnSession (what the session actually runs), not on the return value.
   */
  describe('start --model/--effort overrides [POD-1545]', () => {
    it('an explicit flag beats the value stored on the issue', async () => {
      const { svc, deps } = await harness()
      const a = await svc.crud.create(svc.reports.store.serverWriter, {
        repoPath: '/r',
        title: 'A',
        startNow: false,
        defaultModel: 'sonnet',
        defaultEffort: 'low',
      })
      await svc.gitWorkflow.start(a.id, undefined, { model: 'opus', effort: 'high' })
      expect(deps.spawnSession).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'opus', effort: 'high' }),
      )
    })

    it('one flag overrides only its own dimension; the other keeps the stored value', async () => {
      const { svc, deps } = await harness()
      const a = await svc.crud.create(svc.reports.store.serverWriter, {
        repoPath: '/r',
        title: 'A',
        startNow: false,
        defaultModel: 'sonnet',
        defaultEffort: 'low',
      })
      await svc.gitWorkflow.start(a.id, undefined, { effort: 'high' })
      expect(deps.spawnSession).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'sonnet', effort: 'high' }),
      )
    })

    it('no flag leaves the stored value alone — a default never clobbers it', async () => {
      const { svc, deps } = await harness()
      const a = await svc.crud.create(svc.reports.store.serverWriter, {
        repoPath: '/r',
        title: 'A',
        startNow: false,
        defaultModel: 'sonnet',
        defaultEffort: 'low',
      })
      await svc.gitWorkflow.start(a.id)
      expect(deps.spawnSession).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'sonnet', effort: 'low' }),
      )
      expect((await svc.reports.get(a.id))?.defaultEffort).toBe('low')
    })

    it('neither flag nor stored value falls back to auto', async () => {
      const { svc, deps } = await harness()
      const a = await svc.crud.create(svc.reports.store.serverWriter, {
        repoPath: '/r',
        title: 'A',
        startNow: false,
      })
      await svc.gitWorkflow.start(a.id)
      expect(deps.spawnSession).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'auto', effort: 'auto' }),
      )
    })

    it('the flag PERSISTS onto the issue, so later spawns run what was chosen', async () => {
      const { svc, deps } = await harness()
      const a = await svc.crud.create(svc.reports.store.serverWriter, {
        repoPath: '/r',
        title: 'A',
        startNow: false,
        defaultModel: 'sonnet',
        defaultEffort: 'low',
      })
      const started = await svc.gitWorkflow.start(a.id, undefined, {
        model: 'opus',
        effort: 'high',
      })
      expect(started.defaultModel).toBe('opus')
      expect(started.defaultEffort).toBe('high')
      expect((await svc.reports.get(a.id))?.defaultModel).toBe('opus')
      await svc.gitWorkflow.addSession(a.id)
      expect(deps.spawnSession).toHaveBeenLastCalledWith(
        expect.objectContaining({ model: 'opus', effort: 'high' }),
      )
    })

    /**
     * An explicit choice equal to another harness's Settings is still a pick.
     * Settings never apply to that harness, and cannot erase the explicit flag.
     */
    it('keeps explicit values equal to another harness Settings', async () => {
      const { svc, deps } = await harness()
      deps.getSettings = async () =>
        normalizeSettings({
          roles: { coding: { accountId: 'native:claude-code', model: 'opus', effort: 'high' } },
        })
      const issue = await svc.crud.create(svc.reports.store.serverWriter, {
        repoPath: '/r',
        title: 'Legacy Codex',
        startNow: false,
        defaultAgent: 'codex',
        defaultModel: 'opus',
        defaultEffort: 'high',
      })
      await svc.gitWorkflow.start(issue.id, undefined, { model: 'opus', effort: 'high' })
      expect(deps.spawnSession).toHaveBeenLastCalledWith(
        expect.objectContaining({ agentKind: 'codex', model: 'opus', effort: 'high' }),
      )
    })

    it('an explicit flag survives an --agent switch that resets the stored profile', async () => {
      const { svc, deps } = await harness()
      const a = await svc.crud.create(svc.reports.store.serverWriter, {
        repoPath: '/r',
        title: 'A',
        startNow: false,
        defaultModel: 'sonnet',
        defaultEffort: 'low',
      })
      await svc.gitWorkflow.start(a.id, 'codex', { effort: 'high' })
      expect(deps.spawnSession).toHaveBeenLastCalledWith(
        expect.objectContaining({ agentKind: 'codex', model: 'auto', effort: 'high' }),
      )
    })

    it('refuses a nonsense effort with the valid set, before mutating any start state', async () => {
      const { svc, deps, store } = await harness()
      await store.settings.setModelCatalog({
        machineId: store.hostMachine!.id,
        version: MODEL_CATALOG_VERSION,
        fetchedAt: 1_000_000,
        byAgent: {
          'claude-code': [
            { value: 'claude-opus-5', label: 'Opus 5', efforts: ['low', 'medium', 'high'] },
          ],
        },
      })
      const a = await svc.crud.create(svc.reports.store.serverWriter, {
        repoPath: '/r',
        title: 'A',
        startNow: false,
      })
      await expect(svc.gitWorkflow.start(a.id, undefined, { effort: 'banana' })).rejects.toThrow(
        /unknown effort "banana".*"low", "medium", "high"/s,
      )
      expect(deps.repoOp).not.toHaveBeenCalled()
      expect(deps.spawnSession).not.toHaveBeenCalled()
      expect((await svc.reports.get(a.id))?.stage).toBe('backlog')
      // …and the rejected value is NOT left on the issue.
      expect((await svc.reports.get(a.id))?.defaultEffort).toBe('auto')
    })

    it('refuses a nonsense model and leaves the stored profile untouched', async () => {
      const { svc, deps, store } = await harness()
      await store.settings.setModelCatalog({
        machineId: store.hostMachine!.id,
        version: MODEL_CATALOG_VERSION,
        fetchedAt: 1_000_000,
        byAgent: { 'claude-code': [{ value: 'claude-opus-5', label: 'Opus 5' }] },
      })
      const a = await svc.crud.create(svc.reports.store.serverWriter, {
        repoPath: '/r',
        title: 'A',
        startNow: false,
        defaultModel: 'claude-opus-5',
      })
      await expect(
        svc.gitWorkflow.start(a.id, undefined, { model: 'claude-opus-9' }),
      ).rejects.toThrow(/unknown model "claude-opus-9"/)
      expect((await svc.reports.get(a.id))?.defaultModel).toBe('claude-opus-5')
      expect(deps.spawnSession).not.toHaveBeenCalled()
    })

    /** Found while verifying live: re-starting a started issue is a no-op, so the flag
     *  was accepted and dropped and the CLI still printed `started #n`. */
    it('refuses --model/--effort on an already-started issue instead of ignoring them', async () => {
      const sessions: SessionMeta[] = []
      const { svc, deps } = await harness(sessions)
      const a = await svc.crud.create(svc.reports.store.serverWriter, {
        repoPath: '/r',
        title: 'A',
        startNow: false,
      })
      const started = await svc.gitWorkflow.start(a.id)
      // "Already started" means a session exists: a worktree with none is a failed
      // spawn that a retry finishes (POD-6119).
      sessions.push({ ...sess(started.worktreePath as string), issueId: a.id } as SessionMeta)
      ;(deps.spawnSession as ReturnType<typeof vi.fn>).mockClear()
      await expect(svc.gitWorkflow.start(a.id, undefined, { model: 'opus' })).rejects.toThrow(
        /already started.*add-session/s,
      )
      await expect(svc.gitWorkflow.start(a.id, undefined, { effort: 'high' })).rejects.toThrow(
        /already started/,
      )
      expect(deps.spawnSession).not.toHaveBeenCalled()
      // …while a plain re-start stays the no-op it has always been.
      expect((await svc.gitWorkflow.start(a.id)).seq).toBe(1)
      expect(deps.spawnSession).not.toHaveBeenCalled()
    })

    it('--force-unknown-model still lets an explicit unlisted model through', async () => {
      const { svc, deps, store } = await harness()
      await store.settings.setModelCatalog({
        machineId: store.hostMachine!.id,
        version: MODEL_CATALOG_VERSION,
        fetchedAt: 1_000_000,
        byAgent: { 'claude-code': [{ value: 'claude-opus-5', label: 'Opus 5' }] },
      })
      const a = await svc.crud.create(svc.reports.store.serverWriter, {
        repoPath: '/r',
        title: 'A',
        startNow: false,
      })
      await svc.gitWorkflow.start(a.id, undefined, {
        model: 'claude-opus-6-preview',
        forceUnknownModel: true,
      })
      expect(deps.spawnSession).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'claude-opus-6-preview', forceUnknownModel: true }),
      )
    })
  })

  it('addSession/addShell use issue provenance as the direct-service fallback', async () => {
    const { svc, deps, store } = await harness()
    deps.getSettings = async () =>
      normalizeSettings({
        roles: {
          coding: {
            accountId: 'native:claude-code',
            model: 'opus',
            effort: 'high',
          },
        },
      })
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    await svc.gitWorkflow.start(a.id)
    await svc.gitWorkflow.addSession(a.id, 'codex')
    expect(deps.spawnSession).toHaveBeenLastCalledWith({
      cwd: '/r/.worktrees/issue-1-a',
      issueId: a.id,
      agentKind: 'codex',
      model: 'auto',
      effort: 'auto',
      ownerUserId: firstAdminMemberId(),
      spawnedBy: `issue:${a.id}`,
      machineId: store.hostMachine!.id,
    })
    await svc.gitWorkflow.addShell(a.id)
    expect(deps.spawnSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ agentKind: 'shell', spawnedBy: `issue:${a.id}` }),
    )
  })

  it('preserves explicit initiating-session provenance across workflow spawns', async () => {
    const { svc, deps } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    await svc.gitWorkflow.start(a.id, undefined, { spawnedBy: 'session:starter' })
    expect(deps.spawnSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ spawnedBy: 'session:starter' }),
    )
    await svc.gitWorkflow.addSession(a.id, 'codex', { spawnedBy: 'session:adder' })
    expect(deps.spawnSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ spawnedBy: 'session:adder' }),
    )
    await svc.gitWorkflow.addShell(a.id, { spawnedBy: 'session:shell-adder' })
    expect(deps.spawnSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ spawnedBy: 'session:shell-adder' }),
    )
  })
})

describe('IssueService.action', () => {
  async function started() {
    const { svc, deps } = await harness()
    const c = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.gitWorkflow.start(c.id)
    return { svc, deps, id: c.id }
  }

  it('rebase calls repoOp on the worktree with the parent branch', async () => {
    const { svc, deps, id } = await started()
    const r = await svc.gitWorkflow.action(id, 'rebase')
    expect(r.ok).toBe(true)
    expect(deps.repoOp).toHaveBeenCalledWith(
      'rebase',
      '/r/.worktrees/issue-1-x',
      { parentBranch: 'main' },
      TEST_MACHINE_ID,
    )
  })

  it('pr captures the PR url from output', async () => {
    const { svc, deps, id } = await started()
    ;(deps.repoOp as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true,
      output: 'https://github.com/o/r/pull/42',
    })
    const r = await svc.gitWorkflow.action(id, 'pr')
    expect(r.issue.prUrl).toBe('https://github.com/o/r/pull/42')
  })

  it('merge auto-rebases then ff-merges in the repo root', async () => {
    const { svc, deps, id } = await started()
    const calls: string[] = []
    ;(deps.repoOp as ReturnType<typeof vi.fn>).mockImplementation(async (op: string) => {
      calls.push(op)
      return { ok: true, output: op === 'status' ? '## main...origin/main' : '' }
    })
    await svc.gitWorkflow.action(id, 'merge')
    // revParseVerify reads the tip we are about to land, for the POD-1085 stamp.
    expect(calls).toEqual(['rebase', 'status', 'revParseVerify', 'mergeFfOnly'])
    expect(deps.repoOp).toHaveBeenCalledWith(
      'mergeFfOnly',
      '/r',
      { branch: 'issue/1-x' },
      TEST_MACHINE_ID,
    )
  })

  // POD-1085, asserted through the wire rather than the row: what the sidebar
  // reads is the contract, and the regression was that it went BACK to unmerged
  // once the landing branch was rebased under an already-landed commit.
  const mergeProbeOutput = (op: string): string =>
    op === 'status'
      ? '## main...origin/main'
      : op === 'revParseVerify'
        ? 'abc123def\n'
        : op === 'statusProbe'
          ? '## issue/1-x'
          : op === 'logHead'
            ? 'tip\t2026-08-16T00:00:00Z'
            : ''

  it('POD-1085: after our own merge the axis stays settled though ancestry says no', async () => {
    const { svc, deps, id } = await started()
    // isMergedInto fails exactly as it does once main has been rebased under a
    // landed commit — the sha it is looking for no longer exists.
    ;(deps.repoOp as ReturnType<typeof vi.fn>).mockImplementation(async (op: string) => ({
      ok: op !== 'isMergedInto',
      output: mergeProbeOutput(op),
    }))
    await svc.gitWorkflow.action(id, 'merge')
    await svc.gitWorkflow.refreshGitState(id)
    expect((await svc.reports.get(id))?.gitState?.merged).toBe(true)
  })

  it('POD-1085: a REFUSED merge stamps nothing and stays unmerged', async () => {
    const { svc, deps, id } = await started()
    ;(deps.repoOp as ReturnType<typeof vi.fn>).mockImplementation(async (op: string) => ({
      ok: op !== 'mergeFfOnly' && op !== 'isMergedInto',
      output: mergeProbeOutput(op),
    }))
    await svc.gitWorkflow.action(id, 'merge')
    await svc.gitWorkflow.refreshGitState(id)
    // The stamp must record a landing that HAPPENED, never one that was refused.
    expect((await svc.reports.get(id))?.gitState?.merged).toBeUndefined()
  })

  it('POD-2151: the landing stamp reaches the wire and settles a state the freed worktree cannot re-probe', async () => {
    const { svc, deps, id } = await started()
    ;(deps.repoOp as ReturnType<typeof vi.fn>).mockImplementation(async (op: string) => ({
      ok: true,
      output: mergeProbeOutput(op),
    }))
    // The state cached before landing: one commit ahead, not merged.
    await svc.reports.store.setGitState(id, {
      updatedAt: '2026-08-16T00:00:00Z',
      branch: 'issue/1-x',
      shared: false,
      ahead: 1,
      dirtyFiles: 0,
    })
    await svc.gitWorkflow.action(id, 'merge')
    // Closing frees the worktree before the post-merge probe runs.
    const row = await svc.reports.store.deps.store.issues.getIssue(id)
    if (!row) throw new Error('row missing')
    // Row-level free, through the table the map follows (POD-6155).
    await seedRows(
      svc.reports.store.deps.store,
      async () =>
        await svc.reports.store.deps.store.issues.upsertIssue(fixtureWriteScope(), {
          ...row,
          worktreePath: null,
        }),
    )
    await svc.gitWorkflow.refreshGitState(id)
    const wire = await svc.reports.get(id)
    expect(wire?.landedAt).toEqual(expect.any(String))
    expect(wire?.landedSha).toBe('abc123def')
    expect(wire?.gitState).toMatchObject({ merged: true, ahead: 0 })
  })

  it.each([
    ['a seq', (row: { seq: number }) => String(row.seq)],
    ['a display', (row: { displayRef: string }) => row.displayRef],
  ])('settles the merge axis when the merge action is called with %s ref', async (_, refOf) => {
    const { svc, deps, id } = await started()
    ;(deps.repoOp as ReturnType<typeof vi.fn>).mockImplementation(async (op: string) => ({
      ok: true,
      output: mergeProbeOutput(op),
    }))
    await svc.reports.store.setGitState(id, {
      updatedAt: '2026-08-16T00:00:00Z',
      branch: 'issue/1-x',
      shared: false,
      ahead: 1,
      dirtyFiles: 2,
    })
    // The CLI passes what the operator typed (`--id 2254`), not the issue id.
    const ref = refOf((await svc.reports.get(id))!)
    expect(ref).not.toBe(id)
    await svc.gitWorkflow.action(ref, 'merge')
    expect((await svc.reports.store.gitState(ref)) !== undefined).toBe(false)
    // The landed state carries no pre-merge dirt the freed worktree cannot correct.
    expect((await svc.reports.get(id))?.gitState).toMatchObject({
      merged: true,
      ahead: 0,
      dirtyFiles: 0,
    })
  })

  it('POD-2151: the merge action settles the merge axis before close publishes', async () => {
    const { svc, deps, id } = await started()
    ;(deps.repoOp as ReturnType<typeof vi.fn>).mockImplementation(async (op: string) => ({
      ok: true,
      output: mergeProbeOutput(op),
    }))
    // The state cached before landing: one commit ahead, not merged.
    await svc.reports.store.setGitState(id, {
      updatedAt: '2026-08-16T00:00:00Z',
      branch: 'issue/1-x',
      shared: false,
      ahead: 1,
      dirtyFiles: 0,
    })
    // What close() — and the publication it makes — sees on entry.
    const seen: unknown[] = []
    const close = svc.crud.close.bind(svc.crud)
    vi.spyOn(svc.crud, 'close').mockImplementation(async (...args) => {
      seen.push(await svc.reports.store.gitState(id))
      return await close(...args)
    })
    await svc.gitWorkflow.action(id, 'merge')
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ branch: 'issue/1-x', shared: false, merged: true, ahead: 0 })
  })

  it('POD-2151: a probe that started before the merge cannot overwrite its settled state', async () => {
    const { svc, deps, id } = await started()
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let probing: () => void = () => {}
    const probeStarted = new Promise<void>((resolve) => {
      probing = resolve
    })
    let gated = true
    ;(deps.repoOp as ReturnType<typeof vi.fn>).mockImplementation(async (op: string) => {
      if (op === 'statusProbe' && gated) {
        gated = false
        probing()
        await gate
      }
      // A pre-merge snapshot: one commit ahead, not contained in main.
      return {
        ok: op !== 'isMergedInto',
        output: op === 'revListCount' ? '1' : mergeProbeOutput(op),
      }
    })
    const refresh = svc.gitWorkflow.refreshGitState(id)
    await probeStarted
    await svc.gitWorkflow.action(id, 'merge')
    // Closing freed the worktree; the merge's own refresh coalesces into this one.
    const row = await svc.reports.store.deps.store.issues.getIssue(id)
    if (!row) throw new Error('row missing')
    // Row-level free, through the table the map follows (POD-6155).
    await seedRows(
      svc.reports.store.deps.store,
      async () =>
        await svc.reports.store.deps.store.issues.upsertIssue(fixtureWriteScope(), {
          ...row,
          worktreePath: null,
        }),
    )
    release()
    await refresh
    const wire = (await svc.reports.get(id))!
    expect(wire.gitState).toMatchObject({ merged: true, ahead: 0 })
    expect(awaitingMergeOf(wire)).toBe(false)
  })

  it('POD-2151: a landed, freed issue never probes a session fallback cwd', async () => {
    const { svc, deps, id } = await started()
    const calls: { op: string; cwd: string }[] = []
    ;(deps.repoOp as ReturnType<typeof vi.fn>).mockImplementation(
      async (op: string, cwd: string) => {
        calls.push({ op, cwd })
        return { ok: true, output: mergeProbeOutput(op) }
      },
    )
    await svc.gitWorkflow.action(id, 'merge')
    const row = await svc.reports.store.deps.store.issues.getIssue(id)
    if (!row) throw new Error('row missing')
    const freed = row.worktreePath as string
    // Row-level free, through the table the map follows (POD-6155).
    await seedRows(
      svc.reports.store.deps.store,
      async () =>
        await svc.reports.store.deps.store.issues.upsertIssue(fixtureWriteScope(), {
          ...row,
          worktreePath: null,
        }),
    )
    calls.length = 0
    // Turn-end and git-activity refreshes pass the session's (deleted) cwd; two coalesce.
    await Promise.all([
      svc.gitWorkflow.refreshGitState(id, freed),
      svc.gitWorkflow.refreshGitState(id, freed),
    ])
    expect((await svc.reports.get(id))?.gitState).toMatchObject({
      shared: false,
      merged: true,
      ahead: 0,
    })
    expect(calls.filter((c) => c.cwd === freed)).toEqual([])
  })

  it('merge auto-closes the issue on success', async () => {
    const { svc, deps, id } = await started()
    ;(deps.repoOp as ReturnType<typeof vi.fn>).mockImplementation(async (op: string) => ({
      ok: true,
      output: op === 'status' ? '## main...origin/main' : '',
    }))
    const res = await svc.gitWorkflow.action(id, 'merge')
    expect(res.ok).toBe(true)
    expect(res.issue.stage).toBe('done')
    expect(res.issue.closedReason).toBe('done')
  })

  it('merge does NOT close the issue when the merge fails', async () => {
    const { svc, deps, id } = await started()
    ;(deps.repoOp as ReturnType<typeof vi.fn>).mockImplementation(async (op: string) => ({
      ok: op !== 'mergeFfOnly', // rebase/status ok, mergeFfOnly fails
      output: op === 'status' ? '## main...origin/main' : 'merge conflict',
    }))
    const res = await svc.gitWorkflow.action(id, 'merge')
    expect(res.ok).toBe(false)
    expect(res.issue.stage).not.toBe('done')
  })

  it('merge short-circuits when the rebase fails and never ff-merges', async () => {
    const { svc, deps, id } = await started()
    const calls: string[] = []
    ;(deps.repoOp as ReturnType<typeof vi.fn>).mockImplementation(async (op: string) => {
      calls.push(op)
      if (op === 'rebase') return { ok: false, output: 'CONFLICT' }
      return { ok: true, output: '' }
    })
    const r = await svc.gitWorkflow.action(id, 'merge')
    expect(r.ok).toBe(false)
    expect(r.output).toBe('CONFLICT')
    expect(calls).toEqual(['rebase'])
    expect(calls).not.toContain('mergeFfOnly')
  })

  it('merge refuses (no ff-merge) when the repo root is not on the parent branch', async () => {
    const { svc, deps, id } = await started()
    const calls: string[] = []
    ;(deps.repoOp as ReturnType<typeof vi.fn>).mockImplementation(async (op: string) => {
      calls.push(op)
      return { ok: true, output: op === 'status' ? '## some-other-branch' : '' }
    })
    const r = await svc.gitWorkflow.action(id, 'merge')
    expect(r.ok).toBe(false)
    expect(r.output).toContain("is on 'some-other-branch'")
    expect(r.output).toContain("not the parent branch 'main'")
    expect(calls).toEqual(['rebase', 'status'])
    expect(calls).not.toContain('mergeFfOnly')
  })

  it('merge refuses (no ff-merge) when the repo root is detached', async () => {
    const { svc, deps, id } = await started()
    const calls: string[] = []
    ;(deps.repoOp as ReturnType<typeof vi.fn>).mockImplementation(async (op: string) => {
      calls.push(op)
      return { ok: true, output: op === 'status' ? '## HEAD (no branch)' : '' }
    })
    const r = await svc.gitWorkflow.action(id, 'merge')
    expect(r.ok).toBe(false)
    expect(r.output).toContain("is on 'null'")
    expect(calls).not.toContain('mergeFfOnly')
  })
})

describe('IssueService.parseCurrentBranch', () => {
  // parseCurrentBranch is private; exercise it through the merge guard, which only
  // proceeds to mergeFfOnly when the parsed branch === parentBranch ('main').
  async function startedSvc() {
    const { svc, deps } = await harness()
    const c = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.gitWorkflow.start(c.id)
    return { svc, deps, id: c.id }
  }
  async function mergedBranch(
    statusOutput: string,
  ): Promise<{ ok: boolean; output: string; calls: string[] }> {
    const { svc, deps, id } = await startedSvc()
    const calls: string[] = []
    ;(deps.repoOp as ReturnType<typeof vi.fn>).mockImplementation(async (op: string) => {
      calls.push(op)
      return { ok: true, output: op === 'status' ? statusOutput : '' }
    })
    const r = await svc.gitWorkflow.action(id, 'merge')
    return { ok: r.ok, output: r.output, calls }
  }

  it('parses a plain branch (## main) and allows the ff-merge', async () => {
    const { calls } = await mergedBranch('## main')
    expect(calls).toContain('mergeFfOnly')
  })

  it('parses a branch with an upstream (## main...origin/main) and allows the ff-merge', async () => {
    const { calls } = await mergedBranch('## main...origin/main')
    expect(calls).toContain('mergeFfOnly')
  })

  it('treats detached HEAD (## HEAD (no branch)) as null and refuses the ff-merge', async () => {
    const { ok, calls } = await mergedBranch('## HEAD (no branch)')
    expect(ok).toBe(false)
    expect(calls).not.toContain('mergeFfOnly')
  })
})

describe('IssueService.linearSearch', () => {
  it('returns [] when no key configured', async () => {
    const { svc } = await harness()
    expect(await svc.gitWorkflow.linearSearch('login')).toEqual([])
  })
})

describe('IssueService derived status (P1)', () => {
  it('new issue is ready (open, no blockers) with defaults', async () => {
    const { svc } = await harness()
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    expect(w.priority).toBe(2)
    expect(w.type).toBe('task')
    expect(w.labels).toEqual([])
    expect((await svc.reports.commandResult(w)).deps).toEqual([])
    expect((await svc.reports.commandResult(w)).ready).toBe(true)
    expect((await svc.reports.commandResult(w)).blocked).toBe(false)
    expect((await svc.reports.commandResult(w)).deferred).toBe(false)
  })

  it('a blocked-by dependency on an open issue makes the dependent blocked (not ready)', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    const b = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'B',
      startNow: false,
    })
    await seedRows(store, async () => await store.issues.addIssueDep(a.id, b.id, 'blocked-by'))
    const reloaded = (await svc.reports.get(a.id))!
    expect(reloaded.blocked).toBe(true)
    expect(reloaded.ready).toBe(false)
    expect(reloaded.deps).toEqual([{ id: b.id, type: 'blocked-by' }])
  })

  it('closing the blocker (stage=done) unblocks the dependent', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    const b = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'B',
      startNow: false,
    })
    await seedRows(store, async () => await store.issues.addIssueDep(a.id, b.id, 'blocked-by'))
    await svc.crud.update(svc.reports.store.serverWriter, b.id, { stage: 'done' })
    expect((await svc.reports.get(a.id))!.ready).toBe(true)
  })

  it('a future defer_until marks the issue deferred and not ready', async () => {
    const { svc } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    const deferred = await svc.crud.update(svc.reports.store.serverWriter, a.id, {
      deferUntil: '2999-01-01',
    })
    expect((await svc.reports.commandResult(deferred)).deferred).toBe(true)
    expect((await svc.reports.commandResult(deferred)).ready).toBe(false)
  })

  it('epic counts reflect children by parentId', async () => {
    const { svc, store } = await harness()
    const epic = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Epic',
      startNow: false,
    })
    const c1 = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'c1',
      startNow: false,
    })
    const c2 = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'c2',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, c1.id, { parentId: epic.id })
    await svc.crud.update(svc.reports.store.serverWriter, c2.id, {
      parentId: epic.id,
      stage: 'done',
    })
    const e = (await svc.reports.get(epic.id))!
    expect(e.childCount).toBe(2)
    expect(e.childDoneCount).toBe(1)
  })
})

describe('IssueService assistant', () => {
  async function harnessWithLlm(json: string) {
    const { deps } = await harness([])
    deps.complete = async () => ({
      text: json,
      toolCalls: [],
      servedBy: 'cred_fake' as never,
      label: 'fake',
    })
    deps.repoOp = vi.fn(async (op: string) => ({
      ok: true,
      output: op === 'status' ? '## issue/1-x' : 'abc plan',
    })) as never
    deps.getSettings = async () =>
      normalizeSettings({
        gitWorkflow: {
          defaultParentBranch: '',
          autoRebaseBeforeMerge: true,
        },
        sessionDefaults: { agent: 'claude-code' },
        issues: { assistantEnabled: true },
        workLlm: { kind: 'api', provider: 'openrouter', model: 'm' },
      })
    return { svc: await IssueService.create(deps), deps }
  }

  it.each([
    TEST_MACHINE_ID,
    asMachineId('assistant-remote'),
  ])('activity on %s refreshes its own issue when machines share a worktree path', async (activeMachine) => {
    const { svc, deps } = await harnessWithLlm('{"activityNotes":"digest","blockedBy":[]}')
    const store = deps.store
    const repoPath = '/shared/repo'
    const worktreePath = `${repoPath}/.worktrees/shared`
    const machines = [TEST_MACHINE_ID, asMachineId('assistant-remote')]
    await seedRows(store, async () => {
      for (const machineId of machines) {
        await store.machines.upsertMachine({
          id: machineId,
          name: machineId,
          hostname: machineId,
          tokenHash: 'test',
          ownerUserId: firstAdminMemberId(),
          assignment: { server: false, agentExecution: true },
        })
        await store.repos.addRepo(repoPath, machineId, 'https://example.com/team/repo.git')
      }
    })
    const writer = svc.reports.store.serverWriter
    const issues = []
    for (const machineId of machines) {
      const issue = await svc.crud.create(writer, {
        repoPath,
        title: `Checkout on ${machineId}`,
        startNow: false,
        machineId,
      })
      issues.push(await svc.crud.update(writer, issue.id, { worktreePath }))
    }
    const owner = issues.find((issue) => issue.machineId === activeMachine)!
    const session = {
      ...sess(`${worktreePath}/src`),
      sessionId: asSessionId(`assistant-activity-${activeMachine}`),
      machineId: activeMachine,
    }
    deps.sessionById = vi.fn(async () => session)
    const candidates = vi.spyOn(store.issues, 'worktreeOwnerCandidates')
    const refresh = vi
      .spyOn(IssueAssistantDigestModule.prototype, 'refreshAssistant')
      .mockResolvedValue(owner)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await svc.gitWorkflow.onSessionActivity(session.sessionId)

      expect(candidates).toHaveBeenCalledExactlyOnceWith([session.cwd])
      await vi.advanceTimersByTimeAsync(119_999)
      expect(refresh).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(refresh).toHaveBeenCalledExactlyOnceWith(owner.id)
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
      refresh.mockRestore()
      candidates.mockRestore()
    }
  })

  it('refreshAssistant writes activity notes + suggestion and broadcasts', async () => {
    const { svc } = await harnessWithLlm(
      '{"activityNotes":"making progress","suggestedStage":"in_progress","suggestedReason":"plan done","blockedBy":[],"dependencyNote":""}',
    )
    const c = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, c.id, {
      worktreePath: '/r/wt',
      branch: 'issue/1-x',
      stage: 'planning',
    })
    await svc.gitWorkflow.refreshAssistant(c.id)
    // Activity notes are the panel state record now, not part of the slim record.
    const issues = svc.reports.store.deps.store.issues
    expect((await issues.panel.state(c.id))?.text).toBe('making progress')
    expect((await issues.getIssue(c.id))?.suggestedStage).toBe('in_progress')
  })

  it('freezes one machine choice for an unpinned assistant refresh', async () => {
    const { svc, deps } = await harnessWithLlm('{"activityNotes":"digest","blockedBy":[]}')
    const c = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Legacy',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, c.id, { worktreePath: '/r/wt' })
    await svc.crud.update(svc.reports.store.serverWriter, c.id, { machineId: null })
    const selected = asMachineId('assistant-checkout')
    deps.resolveMachine = vi
      .fn()
      .mockResolvedValueOnce(selected)
      .mockResolvedValue(asMachineId('other-checkout'))
    vi.mocked(deps.repoOp).mockClear()

    await svc.gitWorkflow.refreshAssistant(c.id)

    expect(deps.resolveMachine).toHaveBeenCalledExactlyOnceWith(undefined, '/r/wt')
    expect(vi.mocked(deps.repoOp).mock.calls).toEqual([
      ['status', '/r/wt', undefined, selected],
      ['log', '/r/wt', undefined, selected],
    ])
  })

  it('leaves the digest unchanged when no checkout machine can be resolved', async () => {
    const { svc, deps } = await harnessWithLlm('{"activityNotes":"new digest","blockedBy":[]}')
    const c = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Legacy',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, c.id, { worktreePath: '/r/wt' })
    await svc.crud.update(svc.reports.store.serverWriter, c.id, { machineId: null })
    deps.resolveMachine = vi.fn(async () => undefined)
    vi.mocked(deps.repoOp).mockClear()
    const complete = vi.spyOn(deps, 'complete')

    const result = await svc.gitWorkflow.refreshAssistant(c.id)

    expect(result.id).toBe(c.id)
    expect(deps.repoOp).not.toHaveBeenCalled()
    expect(complete).not.toHaveBeenCalled()
    expect(await deps.store.issues.panel.state(c.id)).toBeUndefined()
  })

  it('a refused server-AI call stays non-throwing but records the actionable error (POD-4805)', async () => {
    // The daemon's refusal (e.g. a ChatGPT login sent a model it does not
    // support) surfaces as a throw out of `complete` — the shape the
    // on-machine route produces for a daemon `{ ok: false }` outcome.
    const refusal =
      "codex 400: The 'gpt-5.5' model is not supported when using Codex with a ChatGPT account."
    const { deps } = await harness([])
    deps.complete = async () => {
      throw new Error(refusal)
    }
    deps.repoOp = vi.fn(async (op: string) => ({
      ok: true,
      output: op === 'status' ? '## issue/1-x' : 'abc plan',
    })) as never
    deps.getSettings = async () =>
      normalizeSettings({
        gitWorkflow: {
          defaultParentBranch: '',
          autoRebaseBeforeMerge: true,
        },
        sessionDefaults: { agent: 'claude-code' },
        issues: { assistantEnabled: true },
        workLlm: { kind: 'api', provider: 'openrouter', model: 'm' },
      })
    const svc = await IssueService.create(deps)
    expect(svc.gitWorkflow.backgroundLastError()).toBeUndefined()
    const c = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, c.id, {
      worktreePath: '/r/wt',
      branch: 'issue/1-x',
      stage: 'planning',
    })
    const logs = captureLogs()
    try {
      // Still non-throwing for callers; the issue keeps its prior (empty) state
      // and the error is NOT written as an issue field.
      const wire = await svc.gitWorkflow.refreshAssistant(c.id)
      expect(wire.activityNotes).toBeUndefined()
      expect(wire.suggestedStage).toBeUndefined()
      // One warn line carrying the backend's error text.
      const warns = logs.at('warn')
      expect(warns.map((r) => r.msg)).toContain('background LLM call failed')
      expect(warns.map((r) => r.err?.message)).toContain(refusal)
    } finally {
      logs.restore()
    }
    // And the actionable error is recorded for Settings to read.
    expect(svc.gitWorkflow.backgroundLastError()).toBe(refusal)
  })

  it('an unset background role with no key names its throw, and spends no login (POD-4805)', async () => {
    // Stored exactly as the acceptance run had it — {accountId:'', model:'auto',
    // effort:'auto'} — with no key anywhere. '' is the documented role default,
    // which reads as the imported OpenRouter key: there is none, so the call is
    // "not configured" and the digest says so instead of swallowing it.
    const { deps } = await harness([])
    deps.repoOp = vi.fn(async (op: string) => ({
      ok: true,
      output: op === 'status' ? '## issue/1-x' : 'abc plan',
    })) as never
    deps.getSettings = async () =>
      normalizeSettings({
        gitWorkflow: {
          defaultParentBranch: '',
          autoRebaseBeforeMerge: true,
        },
        sessionDefaults: { agent: 'claude-code' },
        issues: { assistantEnabled: true },
      })
    const svc = await IssueService.create(deps)
    const c = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, c.id, {
      worktreePath: '/r/wt',
      branch: 'issue/1-x',
      stage: 'planning',
    })
    const expected =
      'no credential is chosen for the background role — pick one in Settings → Credentials'
    const logs = captureLogs()
    try {
      const wire = await svc.gitWorkflow.refreshAssistant(c.id)
      expect(wire.activityNotes).toBeUndefined()
      const warns = logs.at('warn')
      expect(warns.map((r) => r.msg)).toContain('background LLM call failed')
      expect(warns.map((r) => r.err?.message)).toContain(expected)
    } finally {
      logs.restore()
    }
    expect(svc.gitWorkflow.backgroundLastError()).toBe(expected)
  })

  it('after the upgrade the digest runs on the imported key with untouched role settings, never another member’s', async () => {
    // Credential management Task 12, item 5. An instance from before credentials:
    // the OpenRouter key sits in the old accounts table and nobody touched the
    // background role. The upgrade start moves the key into the vault; the
    // role's default then reads as that credential. Another member's unshared
    // key is never spent, even while it is the only one there (POD-469).
    const { deps } = await harness([])
    const store = deps.store
    const received: string[] = []
    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      received.push(String((init?.headers as Record<string, string>).authorization))
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  '{"activityNotes":"imported key answered","suggestedStage":"","suggestedReason":"","blockedBy":[],"dependencyNote":""}',
              },
            },
          ],
        }),
      )
    }) as typeof fetch
    deps.complete = async (input) => await complete({ store, fetch: fakeFetch }, input)
    deps.repoOp = vi.fn(async () => ({ ok: true, output: '' })) as never
    deps.getSettings = async () =>
      normalizeSettings({
        gitWorkflow: {
          defaultParentBranch: '',
          autoRebaseBeforeMerge: true,
        },
        sessionDefaults: { agent: 'claude-code' },
        issues: { assistantEnabled: true },
      })
    // A key stored under the old background default, as the one-time move left it.
    const upgradeWith = async (ownerUserId: UserId, credential: string) => {
      await seedLegacyKeyCredential(store, {
        owner: ownerUserId,
        accountKey: 'managed:openrouter',
        type: 'openrouter.api-key',
        secret: credential,
      })
    }
    const svc = await IssueService.create(deps)
    const c = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, c.id, {
      worktreePath: '/r/wt',
      branch: 'issue/1-x',
      stage: 'planning',
    })

    // The other member is setup, not the write under test. This harness wires
    // a change log over the store but no machine-record commit (a registry
    // does that), so the join's captured rows are seeded, not logged.
    const other = asUserId('user:other-member')
    await seedRows(store, async () => {
      await memberFacts(store).create(
        {
          id: other,
          displayName: 'other',
          role: 'member',
          createdAt: new Date().toISOString(),
          disabledAt: null,
        },
        'not-a-real-hash',
      )
    })
    // Activity notes are the panel state record, not a field of the issue wire,
    // so the digest's outcome is read there (as the test above does).
    const notes = async () => (await store.issues.panel.state(c.id))?.text
    await upgradeWith(other, 'sk-FAKE-other-member-key')
    await svc.gitWorkflow.refreshAssistant(c.id)
    expect(await notes()).toBeUndefined()
    expect(received).toEqual([])

    await upgradeWith(await firstAdminMemberId(store), 'sk-FAKE-admin-managed-key')
    await svc.gitWorkflow.refreshAssistant(c.id)
    expect(await notes()).toBe('imported key answered')
    expect(received).toEqual(['Bearer sk-FAKE-admin-managed-key'])
  })

  it('applySuggestion moves the stage and clears the suggestion', async () => {
    const { svc } = await harnessWithLlm(
      '{"activityNotes":"x","suggestedStage":"in_progress","suggestedReason":"r","blockedBy":[],"dependencyNote":""}',
    )
    const c = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, c.id, {
      worktreePath: '/r/wt',
      branch: 'issue/1-x',
      stage: 'planning',
    })
    await svc.gitWorkflow.refreshAssistant(c.id)
    const moved = await svc.crud.applySuggestion(svc.reports.store.serverWriter, c.id)
    expect(moved.stage).toBe('in_progress')
    expect(moved.suggestedStage).toBeUndefined()
  })

  /**
   * POD-1144 — THE ASSISTANT'S NOTE IS NOT AN ISSUE ID, and the wire may no
   * longer claim it is.
   *
   * `IssueProjection.blockedByNotes` (then still spelled `blockedBy`) was `z.array(IssueIdField)` while this exact path —
   * `refreshAssistant` writing the model's digest — puts BRANCH NAMES in it. The
   * projection could only reach the wire through a cast, and no runtime test
   * could see the problem because `IssueId` is `z.string().min(1).brand()`:
   * length-only, so it accepts 'issue/9-do-the-thing' as happily as 'iss_x'.
   *
   * WHAT MAKES THIS ONE ABLE TO SAY NO. It does not assert that a note
   * round-trips (true under both the right schema and the wrong one). It asserts
   * the value arrives BYTE-INTACT — not coerced, not dropped, not resolved — and
   * that the REAL edge for the same issue is somewhere else entirely. The mutant
   * that proves it lives in `packages/model/src/entities/issue-composition.test.ts`:
   * re-brand the wire field and 'blockedByNotes IS the shared group member
   * blockedByNotes under another name' goes red, and this file stops typechecking.
   */
  it('carries an assistant BRANCH NAME to the wire verbatim, apart from the real edge', async () => {
    const { svc } = await harnessWithLlm(
      '{"activityNotes":"waiting","suggestedStage":"in_progress","suggestedReason":"r",' +
        '"blockedBy":["issue/9-refactor-the-store","the daemon rollout"],' +
        '"dependencyNote":"needs the store split first"}',
    )
    const blocker = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Blocker',
      startNow: false,
    })
    const c = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, c.id, {
      worktreePath: '/r/wt',
      branch: 'issue/1-x',
      stage: 'planning',
    })
    // A REAL dependency edge on the same issue — the thing this field is not.
    await svc.hierarchy.addDep(svc.reports.store.serverWriter, c.id, blocker.id, 'blocked-by')

    const wire = await svc.gitWorkflow.refreshAssistant(c.id)

    // The note survives as written: a slash-bearing branch name and a bare
    // English phrase, in order, neither of which is an issue id.
    expect(wire.blockedByNotes).toEqual(['issue/9-refactor-the-store', 'the daemon rollout'])
    expect(wire.dependencyNote).toBe('needs the store split first')

    // The real edge is on `deps`, derived from issue_deps, and is NOT here. If
    // these two ever merge, the tracker starts lying about why work is blocked.
    expect((await svc.reports.commandResult(wire)).deps.map((d) => d.id)).toContain(blocker.id)
    expect(wire.blockedByNotes).not.toContain(blocker.id)
    expect((await svc.reports.commandResult(wire)).blocked).toBe(true)

    // Re-reading the persisted row must not "helpfully" repair it either.
    expect((await svc.reports.get(c.id))?.blockedByNotes).toEqual([
      'issue/9-refactor-the-store',
      'the daemon rollout',
    ])
  })

  it('dismissSuggestion clears without moving', async () => {
    const { svc } = await harnessWithLlm(
      '{"activityNotes":"x","suggestedStage":"in_progress","suggestedReason":"r","blockedBy":[],"dependencyNote":""}',
    )
    const c = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, c.id, {
      worktreePath: '/r/wt',
      branch: 'issue/1-x',
      stage: 'planning',
    })
    await svc.gitWorkflow.refreshAssistant(c.id)
    const d = await svc.crud.dismissSuggestion(svc.reports.store.serverWriter, c.id)
    expect(d.stage).toBe('planning')
    expect(d.suggestedStage).toBeUndefined()
  })
})

describe('IssueService field mutations (P1)', () => {
  it('setLabels persists and surfaces on the wire', async () => {
    const { svc } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    expect(
      (await svc.crud.setLabels(svc.reports.store.serverWriter, a.id, ['ui', 'p1'])).labels,
    ).toEqual(['p1', 'ui'])
  })

  // #175: comment bodies left IssueProjection — the wire carries only commentCount;
  // the thread itself is served by IssueService.comments (issues.comments proc).
  it('addComment appends a comment; wire carries the count, comments() the bodies', async () => {
    const { svc } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    await svc.commentsMail.addComment(
      svc.reports.store.serverWriter,
      a.id,
      'mike',
      'looks good',
      AS_OPERATOR,
    )
    const w = (await svc.reports.get(a.id))!
    expect(w.commentCount).toBe(1)
    expect(w).not.toHaveProperty('comments')
    const thread = await svc.reports.comments(a.id)
    expect(thread.map((c) => c.body)).toEqual(['looks good'])
    expect(thread[0]!.author).toBe('mike')
  })

  // #175 payload win: serializing the full list runs ONE batched comment-count
  // query for the listed issues (no per-issue comment queries; POD-6191) and
  // the wire carries no comment bodies.
  it('list() batches comment counts and puts no comment bodies on the wire', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'B',
      startNow: false,
    })
    await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'C',
      startNow: false,
    })
    await svc.commentsMail.addComment(
      svc.reports.store.serverWriter,
      a.id,
      'mike',
      'secret-body-marker',
      AS_OPERATOR,
    )
    await svc.commentsMail.addComment(
      svc.reports.store.serverWriter,
      a.id,
      'mike',
      'second note',
      AS_OPERATOR,
    )
    const perIssueList = vi.spyOn(store.issues, 'listIssueComments')
    const perIssueCount = vi.spyOn(store.issues, 'countIssueComments')
    const batched = vi.spyOn(store.issues, 'commentCountsOfIssues')
    const wires = await svc.reports.list('/r')
    expect(perIssueList).not.toHaveBeenCalled()
    expect(perIssueCount).not.toHaveBeenCalled()
    expect(batched).toHaveBeenCalledTimes(1)
    expect(wires.find((w) => w.id === a.id)?.commentCount).toBe(2)
    expect(wires.every((w) => !('comments' in w))).toBe(true)
    expect(JSON.stringify(wires)).not.toContain('secret-body-marker')
  })

  it('addDep blocks ready; rejects self-dep and cycles', async () => {
    const { svc } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    const b = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'B',
      startNow: false,
    })
    expect(
      (
        await svc.reports.commandResult(
          await svc.hierarchy.addDep(svc.reports.store.serverWriter, a.id, b.id),
        )
      ).blocked,
    ).toBe(true)
    await expect(svc.hierarchy.addDep(svc.reports.store.serverWriter, a.id, a.id)).rejects.toThrow(
      /self/,
    )
    await expect(svc.hierarchy.addDep(svc.reports.store.serverWriter, b.id, a.id)).rejects.toThrow(
      /cycle/,
    ) // a->b already; b->a closes the loop
  })

  it('claim sets in_progress and leaves the assignee, the owner, alone; close sets done + reason', async () => {
    const { svc } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    const claimed = await svc.crud.claim(svc.reports.store.serverWriter, a.id)
    // POD-6287: the assignee IS the owner; a claim without one names nobody new.
    expect(claimed.assignee).toBe(a.owner)
    expect(claimed.stage).toBe('in_progress')
    const closed = await svc.crud.close(svc.reports.store.serverWriter, a.id, 'cancelled')
    expect(closed.stage).toBe('done')
    expect(closed.closedReason).toBe('cancelled')
  })

  // POD-1074: `wontfix` was the only word available for "deliberately not
  // doing this". It is now spelled `cancelled`, and a caller still saying the
  // old word stores the new one so the vocabulary stops growing legacy rows.
  it('canonicalizes a legacy close reason on write, and keeps an unknown one verbatim', async () => {
    const { svc } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    expect(
      (await svc.crud.close(svc.reports.store.serverWriter, a.id, 'wontfix')).closedReason,
    ).toBe('cancelled')
    const b = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'B',
      startNow: false,
    })
    expect(
      (await svc.crud.close(svc.reports.store.serverWriter, b.id, 'shipped')).closedReason,
    ).toBe('shipped')
  })

  it('setCoordinator claims/sets/clears coordinatorSessionId on the wire (bare session id)', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    expect(a.coordinatorSessionId).toBeUndefined()
    const set = await svc.crud.setCoordinator(
      svc.reports.store.serverWriter,
      a.id,
      asSessionId('sess_coord'),
    )
    expect(set.coordinatorSessionId).toBe('sess_coord')
    expect((await store.issues.getIssue(a.id))?.coordinatorSessionId).toBe('sess_coord')
    const cleared = await svc.crud.setCoordinator(svc.reports.store.serverWriter, a.id, null)
    expect(cleared.coordinatorSessionId).toBeUndefined()
    expect((await store.issues.getIssue(a.id))?.coordinatorSessionId).toBeNull()
  })

  it('startedBySession is stamped on agent creates and null for operator creates', async () => {
    const { svc, store } = await harness()
    const operator = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Op',
      startNow: false,
    })
    expect(operator.startedBySession).toBeUndefined()
    expect((await store.issues.getIssue(operator.id))?.startedBySession).toBeNull()
    const agent = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Ag',
      startNow: false,
      origin: 'agent',
      startedBySession: asSessionId('sess_creator'),
    })
    expect(agent.startedBySession).toBe('sess_creator')
    expect((await store.issues.getIssue(agent.id))?.startedBySession).toBe('sess_creator')
  })

  it('setNeedsHuman/clearNeedsHuman toggle the flag + question', async () => {
    const { svc } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    const flagged = await svc.crud.setNeedsHuman(svc.reports.store.serverWriter, a.id, 'which key?')
    expect(flagged.needsHuman).toBe(true)
    expect(flagged.asked?.question).toBe('which key?')
    const cleared = await svc.crud.clearNeedsHuman(svc.reports.store.serverWriter, a.id)
    expect(cleared.needsHuman).toBe(false)
    expect(cleared.asked?.question).toBeUndefined()
  })

  it('setNeedsHuman carries options/askedBy and stamps askedAt; clear resets all (issue #53)', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    const flagged = await svc.crud.setNeedsHuman(svc.reports.store.serverWriter, a.id, 'merge?', {
      options: [' Yes, merge ', 'No', '  '],
      askedBy: asSessionId('sess_asker'),
    })
    expect(flagged.asked?.options).toEqual(['Yes, merge', 'No']) // trimmed, blanks dropped
    expect(flagged.asked?.by).toBe('sess_asker')
    expect(flagged.asked?.at).toBe('2026-06-30T00:00:00.000Z') // harness now()
    // Persisted, not just in-memory: the row round-trips through the store.
    const row = (await store.issues.getIssue(a.id))!
    expect(row.humanQuestionOptions).toEqual(['Yes, merge', 'No'])
    expect(row.humanQuestionAskedBy).toBe('sess_asker')
    expect(row.humanQuestionAskedAt).toBe('2026-06-30T00:00:00.000Z')
    // A re-flag REPLACES the whole pending question, metadata included.
    const reflagged = await svc.crud.setNeedsHuman(
      svc.reports.store.serverWriter,
      a.id,
      'other question?',
    )
    expect(reflagged.asked?.options).toBeUndefined()
    expect(reflagged.asked?.by).toBeUndefined()
    const cleared = await svc.crud.clearNeedsHuman(svc.reports.store.serverWriter, a.id)
    expect(cleared.asked?.options).toBeUndefined()
    expect(cleared.asked?.by).toBeUndefined()
    expect(cleared.asked?.at).toBeUndefined()
    expect((await store.issues.getIssue(a.id))!.humanQuestionAskedBy).toBeNull()
  })

  it('ancestorIds walks the parent chain nearest-first', async () => {
    const { svc } = await harness()
    const epic = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'epic',
      startNow: false,
    })
    const mid = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'mid',
      startNow: false,
      parentId: epic.id,
    })
    const leaf = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'leaf',
      startNow: false,
      parentId: mid.id,
    })
    expect(await svc.hierarchy.ancestorIds(leaf.id)).toEqual([mid.id, epic.id])
    expect(await svc.hierarchy.ancestorIds(epic.id)).toEqual([])
  })

  it('reparent stores the parent ONLY in parent_id; the wire synthesizes the edge (#164)', async () => {
    const { svc, store } = await harness()
    const epic = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'E',
      startNow: false,
    })
    const child = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'C',
      startNow: false,
    })
    await svc.hierarchy.reparent(svc.reports.store.serverWriter, child.id, epic.id)
    expect(await store.issues.listIssueDeps(child.id)).toEqual([]) // no mirrored dep row
    expect((await svc.reports.get(child.id))!.parentId).toBe(epic.id)
    expect((await svc.reports.get(child.id))!.deps).toEqual([{ id: epic.id, type: 'parent-child' }]) // synthesized
    await svc.hierarchy.reparent(svc.reports.store.serverWriter, child.id, null)
    expect((await svc.reports.get(child.id))!.parentId).toBeUndefined()
    expect((await svc.reports.get(child.id))!.deps).toEqual([])
  })
})

describe('IssueService hierarchy reconciliation (P2a / I2)', () => {
  it('create({parentId}) sets parent_id; wire deps/dependents synthesize the edge (#164)', async () => {
    const { svc, store } = await harness()
    const epic = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'E',
      startNow: false,
    })
    const child = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'C',
      parentId: epic.id,
      startNow: false,
    })
    expect(await store.issues.listIssueDeps(child.id)).toEqual([]) // single storage: no dep row
    expect((await svc.reports.get(child.id))!.deps).toEqual([{ id: epic.id, type: 'parent-child' }])
    expect((await svc.reports.get(epic.id))!.dependents).toEqual([
      { id: child.id, type: 'parent-child' },
    ])
    expect((await svc.reports.get(epic.id))!.childCount).toBe(1)
  })

  it('update({parentId}) moves the synthesized edge with the column', async () => {
    const { svc } = await harness()
    const e1 = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'E1',
      startNow: false,
    })
    const e2 = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'E2',
      startNow: false,
    })
    const c = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'C',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, c.id, { parentId: e1.id })
    expect((await svc.reports.get(c.id))!.deps).toEqual([{ id: e1.id, type: 'parent-child' }])
    await svc.crud.update(svc.reports.store.serverWriter, c.id, { parentId: e2.id })
    expect((await svc.reports.get(c.id))!.deps).toEqual([{ id: e2.id, type: 'parent-child' }])
    expect((await svc.reports.get(e1.id))!.dependents).toEqual([])
    await svc.crud.update(svc.reports.store.serverWriter, c.id, { parentId: null })
    expect((await svc.reports.get(c.id))!.deps).toEqual([])
  })

  it('a parentId change that forms a cycle is rejected via create or update', async () => {
    const { svc } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    const b = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'B',
      parentId: a.id,
      startNow: false,
    })
    await expect(
      svc.crud.update(svc.reports.store.serverWriter, a.id, { parentId: b.id }),
    ).rejects.toThrow(/cycle/)
  })

  it('a cycle-throw on reparent leaves the old parent intact', async () => {
    const { svc } = await harness()
    const old = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'OLD',
      startNow: false,
    })
    const x = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      parentId: old.id,
      startNow: false,
    })
    const nw = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'NEW',
      parentId: x.id,
      startNow: false,
    })
    // OLD <- X <- NEW. Reparenting X under its descendant NEW must throw AND change nothing.
    await expect(
      svc.crud.update(svc.reports.store.serverWriter, x.id, { parentId: nw.id }),
    ).rejects.toThrow(/cycle/)
    expect((await svc.reports.get(x.id))!.parentId).toBe(old.id)
    expect((await svc.reports.get(old.id))!.dependents).toContainEqual({
      id: x.id,
      type: 'parent-child',
    })
  })

  it('dependency cycles ignore parent-child containment edges (#413)', async () => {
    const { svc } = await harness()
    const root = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Root',
      startNow: false,
    })
    const parent = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Parent',
      startNow: false,
    })
    const child = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Child',
      parentId: parent.id,
      startNow: false,
    })
    await svc.hierarchy.addDep(svc.reports.store.serverWriter, parent.id, root.id, 'blocked-by')

    await expect(
      svc.hierarchy.addDep(svc.reports.store.serverWriter, root.id, child.id, 'blocked-by'),
    ).resolves.not.toThrow()
    expect((await svc.reports.get(root.id))!.deps).toContainEqual({
      id: child.id,
      type: 'blocked-by',
    })
    expect((await svc.reports.doctor('/r')).cycles).toEqual([])
  })

  it('dependency-cycle errors name the offending dependency path (#413)', async () => {
    const { svc } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    const b = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'B',
      startNow: false,
    })
    const c = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'C',
      startNow: false,
    })
    await svc.hierarchy.addDep(svc.reports.store.serverWriter, a.id, b.id)
    await svc.hierarchy.addDep(svc.reports.store.serverWriter, b.id, c.id)

    await expect(svc.hierarchy.addDep(svc.reports.store.serverWriter, c.id, a.id)).rejects.toThrow(
      `dependency ${c.id} -> ${a.id} would create a dependency cycle: ${c.id} -> ${a.id} -> ${b.id} -> ${c.id}`,
    )
  })

  it('addDep rejects parent-child (reparent owns the hierarchy edge)', async () => {
    const { svc } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    const b = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'B',
      startNow: false,
    })
    await expect(
      svc.hierarchy.addDep(svc.reports.store.serverWriter, a.id, b.id, 'parent-child'),
    ).rejects.toThrow(/parent-child/)
  })

  it('addDep refuses a type off the fixed list and names the list (POD-6100)', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    const b = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'B',
      startNow: false,
    })
    for (const type of ['blocks', 'waits-on', 'duplicate', 'tracks'])
      await expect(
        svc.hierarchy.addDep(svc.reports.store.serverWriter, a.id, b.id, type),
        type,
      ).rejects.toThrow(
        `unknown dependency type '${type}'; use one of: blocked-by, related, discovered-from, supersedes, duplicates`,
      )
    expect(await store.issues.listIssueDeps(a.id)).toEqual([])
  })

  it('addDep defaults to blocked-by, and a blocked-by edge makes the dependent blocked (POD-6100)', async () => {
    const { svc } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    const b = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'B',
      startNow: false,
    })
    await svc.hierarchy.addDep(svc.reports.store.serverWriter, a.id, b.id)
    const report = (await svc.reports.get(a.id))!
    expect(report.deps).toEqual([{ id: b.id, type: 'blocked-by' }])
    expect(report.blocked).toBe(true)
    // Only blocked-by schedules: a related edge leaves the dependent unblocked.
    const c = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'C',
      startNow: false,
    })
    await svc.hierarchy.addDep(svc.reports.store.serverWriter, c.id, b.id, 'related')
    expect((await svc.reports.get(c.id))!.blocked).toBe(false)
  })

  it('removeDep rejects explicit parent-child and leaves the hierarchy intact', async () => {
    const { svc } = await harness()
    const e = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'E',
      startNow: false,
    })
    const c = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'C',
      parentId: e.id,
      startNow: false,
    })
    await expect(
      svc.hierarchy.removeDep(svc.reports.store.serverWriter, c.id, e.id, 'parent-child'),
    ).rejects.toThrow(/parent-child/)
    expect((await svc.reports.get(c.id))!.parentId).toBe(e.id)
  })

  it('removeDep with no type removes real dep rows but never the hierarchy', async () => {
    const { svc, store } = await harness()
    const e = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'E',
      startNow: false,
    })
    const c = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'C',
      parentId: e.id,
      startNow: false,
    })
    await seedRows(store, async () => await store.issues.addIssueDep(c.id, e.id, 'related')) // a real edge on the same pair
    await svc.hierarchy.removeDep(svc.reports.store.serverWriter, c.id, e.id) // no type → bulk
    expect(await store.issues.listIssueDeps(c.id)).toEqual([])
    expect((await svc.reports.get(c.id))!.parentId).toBe(e.id) // hierarchy untouched (parent_id)
    expect((await svc.reports.get(c.id))!.deps).toEqual([{ id: e.id, type: 'parent-child' }])
  })
})

describe('IssueService ready/blocked lists (P2a)', () => {
  it('readyList returns only ready issues, priority then seq ordered', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      priority: 3,
      startNow: false,
    })
    const b = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'B',
      priority: 0,
      startNow: false,
    })
    const c = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'C',
      startNow: false,
    })
    await seedRows(store, async () => await store.issues.addIssueDep(a.id, c.id, 'blocked-by')) // a blocked by open c
    await svc.crud.update(svc.reports.store.serverWriter, c.id, {}) // no-op to ensure persisted
    const ready = (await svc.reports.readyList('/r')).map((w) => w.title)
    expect(ready).toEqual(['B', 'C']) // A is blocked; B(p0) before C(p2)
  })

  it('blockedList returns only blocked issues', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    const b = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'B',
      startNow: false,
    })
    await seedRows(store, async () => await store.issues.addIssueDep(a.id, b.id, 'blocked-by'))
    expect((await svc.reports.blockedList('/r')).map((w) => w.title)).toEqual(['A'])
  })
})

describe('IssueService graph (P2a)', () => {
  it('returns nodes for repo issues and edges from issue_deps', async () => {
    const { svc, store } = await harness()
    await seedRows(store, async () => await store.repos.addRepo('/other', store.hostMachine!.id))
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    const b = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'B',
      startNow: false,
    })
    await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/other',
      title: 'X',
      startNow: false,
    })
    await seedRows(store, async () => await store.issues.addIssueDep(a.id, b.id, 'blocked-by'))
    const g = await svc.reports.graph('/r')
    expect(g.nodes.map((n) => n.title).sort()).toEqual(['A', 'B'])
    expect(g.edges).toEqual([{ from: a.id, to: b.id, type: 'blocked-by' }])
    expect(g.nodes.find((n) => n.title === 'A')!.blocked).toBe(true)
  })
})

describe('IssueService epic status (P2a)', () => {
  it('epicStatus reports child completion; closeEligibleEpics lists fully-done epics', async () => {
    const { svc } = await harness()
    const epic = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'E',
      type: 'task',
      startNow: false,
    })
    const c1 = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'c1',
      parentId: epic.id,
      startNow: false,
    })
    const c2 = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'c2',
      parentId: epic.id,
      startNow: false,
    })
    expect(await svc.reports.epicStatus(epic.id)).toEqual({
      id: epic.id,
      childCount: 2,
      childDoneCount: 0,
      complete: false,
    })
    expect(await svc.reports.closeEligibleEpics('/r')).toEqual([])
    await svc.crud.close(svc.reports.store.serverWriter, c1.id)
    await svc.crud.close(svc.reports.store.serverWriter, c2.id)
    expect(await svc.reports.epicStatus(epic.id)).toEqual({
      id: epic.id,
      childCount: 2,
      childDoneCount: 2,
      complete: true,
    })
    expect((await svc.reports.closeEligibleEpics('/r')).map((w) => w.id)).toEqual([epic.id])
  })
})

describe('IssueService.tree (issue #82)', () => {
  it('retains every closed outcome for CLI tree and dependency rendering', async () => {
    const { svc } = await harness()
    for (const reason of ['done', 'cancelled', 'duplicate', 'superseded']) {
      const issue = await svc.crud.create(svc.reports.store.serverWriter, {
        repoPath: '/r',
        title: reason,
        startNow: false,
      })
      await svc.crud.close(svc.reports.store.serverWriter, issue.id, reason)
      const tree = await svc.reports.tree(issue.id)
      expect(tree.root).toMatchObject({ stage: 'done', closed: true, closedReason: reason })
      expect((await svc.reports.depReport({ id: issue.id }))[0]).toMatchObject({
        stage: 'done',
        closed: true,
        closedReason: reason,
      })
    }
  })
  it('returns the whole subtree in one payload with blocks-deps as seqs', async () => {
    const { svc } = await harness()
    const epic = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Epic',
      type: 'task',
      startNow: false,
    })
    const c1 = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'C1',
      parentId: epic.id,
      startNow: false,
      description: 'do  the\nthing',
    })
    const c2 = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'C2',
      parentId: epic.id,
      startNow: false,
    })
    const g1 = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'G1',
      parentId: c1.id,
      startNow: false,
    })
    await svc.hierarchy.addDep(svc.reports.store.serverWriter, c1.id, c2.id, 'blocked-by')
    await svc.crud.close(svc.reports.store.serverWriter, c2.id)
    const t = await svc.reports.tree(String(epic.seq)) // resolves display seq refs too
    expect(t.totalNodes).toBe(4)
    expect(t.omitted).toBe(0)
    expect(t.root.seq).toBe(epic.seq)
    const [n1, n2] = t.root.children
    expect(n1!.seq).toBe(c1.seq)
    expect(n1!.blocksDeps).toEqual([c2.seq])
    expect(n1!.blocked).toBe(false) // c2 closed → not blocking
    expect(n1!.description).toBe('do the thing') // whitespace collapsed to one line
    expect(n1!.children[0]!.seq).toBe(g1.seq)
    expect(n2!.closed).toBe(true)
  })

  it('caps depth and total nodes, counting omissions per parent and in total', async () => {
    const { svc } = await harness()
    const epic = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'E',
      type: 'task',
      startNow: false,
    })
    const c = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'C',
      parentId: epic.id,
      startNow: false,
    })
    const g = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'G',
      parentId: c.id,
      startNow: false,
    })
    const gg = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'GG',
      parentId: g.id,
      startNow: false,
    })
    await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'GGG',
      parentId: gg.id,
      startNow: false,
    }) // depth 4 → omitted
    const t = await svc.reports.tree(epic.id)
    expect(t.totalNodes).toBe(4)
    expect(t.omitted).toBe(1)
    const deepest = t.root.children[0]!.children[0]!.children[0]!
    expect(deepest.title).toBe('GG')
    expect(deepest.omittedChildren).toBe(1)

    const wide = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'W',
      type: 'task',
      startNow: false,
    })
    for (let i = 0; i < 5; i++)
      await svc.crud.create(svc.reports.store.serverWriter, {
        repoPath: '/r',
        title: `k${i}`,
        parentId: wide.id,
        startNow: false,
      })
    const capped = await svc.reports.tree(wide.id, { maxNodes: 3 })
    expect(capped.totalNodes).toBe(3)
    expect(capped.root.children.length).toBe(2)
    expect(capped.root.omittedChildren).toBe(3)
    expect(capped.omitted).toBe(3)
    // The payload echoes the caps actually applied so the CLI truncation notice
    // names the real cap instead of a duplicated guess (POD-1342).
    expect(capped.maxNodes).toBe(3)
    expect(capped.maxDepth).toBe(3) // untouched → the default
    expect(t.maxNodes).toBe(100)
  })

  it('truncates descriptions to 300 chars and throws on an unknown ref', async () => {
    const { svc } = await harness()
    const e = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'E',
      startNow: false,
      description: 'x'.repeat(500),
    })
    expect((await svc.reports.tree(e.id)).root.description.length).toBe(300)
    await expect(svc.reports.tree('iss_nope')).rejects.toThrow()
  })

  // managers must see sibling sessions before spawn
  it('lists all sessions on each issue including siblings, with coordinator', async () => {
    const sessions: SessionMeta[] = []
    const { svc } = await harness(sessions)
    const epic = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Epic',
      type: 'task',
      startNow: false,
    })
    // Membership is via explicit issueId (issue-as-workspace), not cwd.
    const child = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Child',
      parentId: epic.id,
      startNow: false,
    })
    sessions.push({
      ...sess('/elsewhere', 'working'),
      sessionId: asSessionId('sess-impl'),
      issueId: epic.id,
      agentKind: 'grok',
      model: 'grok-4.5',
      displayRef: 'POD-1-A',
      name: 'Implementer',
    } as SessionMeta)
    sessions.push({
      ...sess('/elsewhere', 'idle'),
      sessionId: asSessionId('sess-rev'),
      issueId: epic.id,
      agentKind: 'codex',
      model: 'gpt-5.6-sol',
      displayRef: 'POD-1-B',
      name: 'Reviewer',
      status: 'live',
    } as SessionMeta)
    sessions.push({
      ...sess('/elsewhere', 'working'),
      sessionId: asSessionId('sess-child'),
      issueId: child.id,
      agentKind: 'claude-code',
      model: 'sonnet',
      displayRef: 'POD-2-A',
      status: 'exited',
    } as SessionMeta)
    // Unrelated session must not appear.
    sessions.push({
      ...sess('/other', 'working'),
      sessionId: asSessionId('sess-other'),
      issueId: 'iss_other',
    } as SessionMeta)
    await svc.crud.setCoordinator(svc.reports.store.serverWriter, epic.id, asSessionId('sess-impl'))

    const t = await svc.reports.tree(epic.id)
    expect(t.root.sessions).toHaveLength(2)
    expect(t.root.sessions.map((s) => s.sessionId).sort()).toEqual(['sess-impl', 'sess-rev'])
    const impl = t.root.sessions.find((s) => s.sessionId === 'sess-impl')!
    expect(impl).toMatchObject({
      displayRef: 'POD-1-A',
      label: 'Implementer',
      agentKind: 'grok',
      model: 'grok-4.5',
      status: 'live',
      phase: 'working',
      coordinator: true,
    })
    const rev = t.root.sessions.find((s) => s.sessionId === 'sess-rev')!
    expect(rev.coordinator).toBeUndefined()
    expect(rev.phase).toBe('idle')
    expect(t.root.children[0]!.sessions).toEqual([
      expect.objectContaining({
        sessionId: asSessionId('sess-child'),
        agentKind: 'claude-code',
        status: 'exited',
        phase: 'working',
      }),
    ])
  })
})

describe('IssueService supersede/duplicate (P2b)', () => {
  it('supersede closes old with reason + supersededBy + supersedes dep', async () => {
    const { svc, store } = await harness()
    const oldI = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'old',
      startNow: false,
    })
    const newI = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'new',
      startNow: false,
    })
    const w = await svc.hierarchy.supersede(svc.reports.store.serverWriter, oldI.id, newI.id)
    expect(w.stage).toBe('done')
    expect(w.closedReason).toBe('superseded')
    expect(w.supersededBy).toBe(newI.id)
    expect(await store.issues.listIssueDeps(oldI.id)).toEqual([
      { toId: newI.id, type: 'supersedes' },
    ])
  })

  it('duplicate closes id with reason + duplicateOf + duplicates dep', async () => {
    const { svc, store } = await harness()
    const dup = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'dup',
      startNow: false,
    })
    const canon = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'canon',
      startNow: false,
    })
    const w = await svc.hierarchy.duplicate(svc.reports.store.serverWriter, dup.id, canon.id)
    expect(w.closedReason).toBe('duplicate')
    expect(w.duplicateOf).toBe(canon.id)
    expect(await store.issues.listIssueDeps(dup.id)).toEqual([
      { toId: canon.id, type: 'duplicates' },
    ])
  })

  it('supersede throws on unknown id', async () => {
    const { svc } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'a',
      startNow: false,
    })
    await expect(
      svc.hierarchy.supersede(svc.reports.store.serverWriter, a.id, 'iss_missing'),
    ).rejects.toThrow()
  })
})

describe('IssueService findDuplicates (P2b)', () => {
  it('flags near-identical open issues above threshold', async () => {
    const { svc } = await harness()
    await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Fix login bug',
      description: 'cannot sign in',
      startNow: false,
    })
    await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Fix login bug',
      description: 'cannot sign in',
      startNow: false,
    })
    await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Add dark mode',
      description: 'theme toggle',
      startNow: false,
    })
    const dups = await svc.reports.findDuplicates('/r', 0.6)
    expect(dups.length).toBe(1)
    expect(dups[0]!.score).toBe(1)
  })
})

describe('IssueService stale (P2b)', () => {
  it('staleList returns issues older than the cutoff (open only)', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'old',
      startNow: false,
    })
    // backdate updatedAt directly in the store; the report reads it there
    const row = (await store.issues.getIssue(a.id))!
    row.updatedAt = '2000-01-01T00:00:00.000Z'
    await seedRows(store, async () => await store.issues.upsertIssue(fixtureWriteScope(), row))
    const stale = await svc.reports.staleList('/r', 30, Date.parse('2026-06-30T00:00:00.000Z'))
    expect(stale.map((w) => w.title)).toEqual(['old'])
  })
})

describe('IssueService search/count/stats (P2b)', () => {
  it('search filters by text + priority + status', async () => {
    const { svc } = await harness()
    await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Login fails',
      priority: 0,
      startNow: false,
    })
    await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Dark mode',
      priority: 2,
      startNow: false,
    })
    const done = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Login done',
      startNow: false,
    })
    await svc.crud.close(svc.reports.store.serverWriter, done.id)
    expect(
      (await svc.reports.search({ repoPath: '/r', text: 'login' })).map((w) => w.title).sort(),
    ).toEqual(['Login done', 'Login fails'])
    expect(
      (await svc.reports.search({ repoPath: '/r', text: 'login', status: 'open' })).map(
        (w) => w.title,
      ),
    ).toEqual(['Login fails'])
    expect((await svc.reports.search({ repoPath: '/r', priority: 0 })).map((w) => w.title)).toEqual(
      ['Login fails'],
    )
  })

  it('count groups and stats totals', async () => {
    const { svc } = await harness()
    await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      priority: 0,
      type: 'decision',
      startNow: false,
    })
    const b = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'B',
      startNow: false,
    })
    await svc.crud.close(svc.reports.store.serverWriter, b.id)
    expect((await svc.reports.count('/r')).byPriority['0']).toBe(1)
    expect((await svc.reports.count('/r')).byType['decision']).toBe(1)
    const s = await svc.reports.stats('/r')
    expect(s.total).toBe(2)
    expect(s.closed).toBe(1)
    expect(s.open).toBe(1)
  })
})

describe('IssueService doctor/preflight (P2b)', () => {
  it('doctor reports dangling deps and clean preflight when none', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    // A dangling edge can no longer be written through the store (FKs since
    // migration 006) — inject it with enforcement off, simulating corruption
    // by an external writer. doctor stays as read-side defense in depth.
    const raw = (store as unknown as { db: { exec(q: string): void } }).db
    raw.exec('PRAGMA foreign_keys = OFF')
    raw.exec(
      `INSERT INTO issue_deps (workspace_id, from_id, to_id, type) VALUES ('${store.workspaceId}', '${a.id}', 'iss_ghost', 'blocked-by')`,
    )
    raw.exec('PRAGMA foreign_keys = ON')
    const d = await svc.reports.doctor('/r')
    expect(d.danglingDeps).toEqual([{ from: a.id, to: 'iss_ghost', type: 'blocked-by' }])
    expect((await svc.reports.preflight('/r')).ok).toBe(false)
  })

  it('preflight ok with missing acceptance and no cycles or dangling deps', async () => {
    const { svc } = await harness()
    await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    expect(await svc.reports.preflight('/r')).toEqual({
      ok: true,
      report: { cycles: [], danglingDeps: [], staleCount: expect.any(Number) },
    })
  })
})

describe('IssueService orphans (P2b)', () => {
  it('flags open issues referenced in commit messages', async () => {
    const { svc, deps } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Add login',
      startNow: false,
    }) // seq 1
    await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Other',
      startNow: false,
    }) // seq 2, not referenced
    ;(deps.repoOp as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true,
      output: 'abc123 feat: implement login (#1)\ndef456 chore: tidy',
    })
    const orphans = await svc.reports.orphans('/r')
    expect(orphans.map((o) => o.seq)).toEqual([1])
    expect(orphans[0]!.id).toBe(a.id)
  })

  it('resolves and reads an unpinned checkout only once per report', async () => {
    const { svc, deps } = await harness()
    for (const title of ['First', 'Second']) {
      await svc.crud.create(svc.reports.store.serverWriter, {
        repoPath: '/r',
        title,
        startNow: false,
      })
    }
    const selected = asMachineId('history-checkout')
    deps.resolveMachine = vi
      .fn()
      .mockResolvedValueOnce(selected)
      .mockResolvedValue(asMachineId('other-checkout'))
    const log = vi
      .fn<IssueDeps['repoOp']>()
      .mockResolvedValue({ ok: true, output: 'abc issue/1-first issue/2-second' })
    deps.repoOp = log

    expect((await svc.reports.orphans('/r')).map((issue) => issue.seq)).toEqual([1, 2])
    expect(deps.resolveMachine).toHaveBeenCalledExactlyOnceWith(undefined, '/r')
    expect(log).toHaveBeenCalledExactlyOnceWith('log', '/r', undefined, selected)
  })

  it('returns [] when repoOp(log) fails', async () => {
    const { svc, deps } = await harness()
    await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    ;(deps.repoOp as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: false, output: '' })
    expect(await svc.reports.orphans('/r')).toEqual([])
  })
})

describe('IssueService.prime (P1a)', () => {
  it('prime renders a bound issue with its children and blockers', async () => {
    const { svc } = await harness()
    const epic = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Epic',
      startNow: false,
    })
    const child = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Child',
      startNow: false,
      parentId: epic.id,
    })
    const out = await svc.reports.prime({ repoPath: '/r', boundIssueId: epic.id })
    // Structural: the bound issue and its child both surface. Instructional
    // copy-string pins (reparent / --outside-scope / operator-only prose) dropped
    // as brittle bitrot, POD-619.
    expect(out).toContain('Epic')
    expect(out).toContain(child.title)
  })

  it('prime tells the agent to report worktree moves via `podium worktree`', async () => {
    const { svc } = await harness()
    const issue = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Bound',
      startNow: false,
    })
    expect(await svc.reports.prime({ repoPath: '/r', boundIssueId: issue.id })).toContain(
      'podium worktree',
    )
    expect(await svc.reports.prime({ repoPath: '/r', boundIssueId: null })).toContain(
      'podium worktree',
    )
  })

  it('prime renders a lobby when unbound', async () => {
    const { svc } = await harness()
    await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Ready one',
      startNow: false,
    })
    const out = await svc.reports.prime({ repoPath: '/r', boundIssueId: null })
    expect(out).toMatch(/No issue bound|Ready work/i)
    expect(out).toContain('Ready one')
  })

  // POD-694. Asserting the discoverable SURFACE (command
  // names, guide path) rather than the copy: an agent that cannot see the string
  // `podium lock` has no way to learn leases exist for anything but merging, which
  // was the actual gap. Prose is free to change; these identifiers are the contract.
  it('prime surfaces the generic `podium lock`, not merge-lock alone', async () => {
    const { svc } = await harness()
    const issue = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Bound',
      startNow: false,
    })
    for (const out of [
      await svc.reports.prime({ repoPath: '/r', boundIssueId: issue.id }),
      await svc.reports.prime({ repoPath: '/r', boundIssueId: null }),
    ]) {
      expect(out).toContain('podium lock acquire')
      expect(out).toContain('podium merge-lock')
    }
  })

  it('leaves landing and publication policy to the repository', async () => {
    const { svc } = await harness()
    const issue = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Bound',
      startNow: false,
    })
    for (const out of [
      await svc.reports.prime({ repoPath: '/r', boundIssueId: issue.id }),
      await svc.reports.prime({ repoPath: '/r', boundIssueId: null }),
    ]) {
      expect(out).not.toContain('HARD procedure')
      expect(out).not.toContain('git fetch')
      expect(out).not.toContain('git push')
      expect(out).not.toContain('merge --ff-only')
    }
  })

  it('prime tells a delegating agent to name its delegate and points at the guide', async () => {
    const { svc } = await harness()
    const issue = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Bound',
      startNow: false,
    })
    const out = await svc.reports.prime({ repoPath: '/r', boundIssueId: issue.id })
    expect(out).toContain('podium agent spawn')
    expect(out).toContain('podium session title')
    expect(out).toContain('docs/agents/delegating.md')
  })

  it('prime example refs use the repo prefix and fall back to POD', async () => {
    const { svc, store } = await harness()
    const unbound = await svc.reports.prime({ repoPath: '/nowhere', boundIssueId: null })
    expect(unbound).toContain('`POD-557`')
    expect(unbound).toContain('only `POD-…` linkifies')

    await seedRows(
      store,
      async () =>
        await store.repos.addRepo('/home/u/other', store.hostMachine!.id, undefined, 'OTH'),
    )
    const issue = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/home/u/other',
      title: 'Bound',
      startNow: false,
    })
    const bound = await svc.reports.prime({ repoPath: '/home/u/other', boundIssueId: issue.id })
    expect(bound).toContain('`OTH-557`')
    expect(bound).toContain('only `OTH-…` linkifies')
    expect(bound).not.toContain('`POD-557`')
    const lobby = await svc.reports.prime({ repoPath: '/home/u/other', boundIssueId: null })
    expect(lobby).toContain('`OTH-557`')
  })

  it('prime does not restate always-on system-pointer policy (POD-789)', async () => {
    const { svc } = await harness()
    const out = await svc.reports.prime({ repoPath: '/r', boundIssueId: null })
    const policy = out.slice(out.lastIndexOf('\n\n') + 2)
    // Stages, general title doctrine, offers, artifacts, and the discovered-from
    // essay already ride ISSUE_SYSTEM_POINTER on every harness. Prime keeps the
    // unique procedures and may add facts about the bound issue before this tail.
    expect(policy).not.toContain('podium offer')
    expect(policy).not.toContain('Bug: duplicate session rows')
    expect(policy).not.toContain('lands in Proposed automatically')
    expect(policy.length).toBeLessThan(7000)
  })

  it('prime renders structural blockers and parent as ref (title) (open only)', async () => {
    const { svc, store } = await harness()
    const epic = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Epic',
      startNow: false,
    })
    const dep = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Dep',
      startNow: false,
    })
    const closedDep = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'ClosedDep',
      startNow: false,
    })
    const me = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Me',
      startNow: false,
      parentId: epic.id,
    })
    await svc.hierarchy.addDep(svc.reports.store.serverWriter, me.id, dep.id, 'blocked-by')
    await svc.hierarchy.addDep(svc.reports.store.serverWriter, me.id, closedDep.id, 'blocked-by')
    // A resolved (closed) blocker no longer blocks — computeBlocked ignores closed
    // targets, so prime's "Blocked by:" line must match and drop it too.
    await svc.crud.close(svc.reports.store.serverWriter, closedDep.id)
    const out = await svc.reports.prime({ repoPath: '/r', boundIssueId: me.id })
    // An issue's repo is one a machine REPORTED (2b803efb5), and a reported
    // repo always has a prefix — so niceRef renders `PREFIX-seq`, never the
    // prefixless `#seq` fallback this used to pin. The title must ride along
    // so agents can use the canonical `REF (Title)` form.
    const prefix = await store.repos.prefixForPath('/r')
    expect(prefix).toMatch(/^[A-Z]{2,5}$/)
    const ref = (seq: number) => formatIssueRef(prefix!, seq)
    expect(out).toContain(`Parent: ${ref(epic.seq)} (Epic)`)
    const blockedLine = out.split('\n').find((l) => l.startsWith('Blocked by:'))
    expect(blockedLine).toContain(`${ref(dep.seq)} (Dep)`)
    expect(blockedLine).not.toContain(ref(closedDep.seq))
    expect(blockedLine).not.toContain('ClosedDep')
  })
})

describe('IssueService.purgeEmptyDraft (internal hard-delete seam)', () => {
  it('removes the issue from the list and broadcasts', async () => {
    const { svc, store, deps } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'gone',
      startNow: false,
    })
    await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'stays',
      startNow: false,
    })
    ;(deps.broadcast as ReturnType<typeof vi.fn>).mockClear()
    await svc.crud.purgeEmptyDraft(a.id)
    expect(await svc.reports.get(a.id)).toBeNull()
    expect((await svc.reports.list('/r')).map((w) => w.title)).toEqual(['stays'])
    expect(await store.issues.getIssue(a.id)).toBeNull()
    expect(deps.broadcast).toHaveBeenCalled()
  })
  it('throws on unknown id', async () => {
    const { svc } = await harness()
    await expect(svc.crud.purgeEmptyDraft('iss_missing')).rejects.toThrow()
  })
  it('deleting an issue clears scalar back-references on other issues', async () => {
    const { svc, store } = await harness()
    const parent = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'P',
      startNow: false,
    })
    const child = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'C',
      parentId: parent.id,
      startNow: false,
    })
    await svc.crud.purgeEmptyDraft(parent.id)
    expect((await svc.reports.get(child.id))!.parentId).toBeUndefined() // wire omits null parentId
    expect((await store.issues.getIssue(child.id))!.parentId).toBeNull()
  })
})

describe('IssueService.issueForCwd (P1b)', () => {
  it('issueForCwd resolves a cwd inside an issue worktree', async () => {
    const { svc } = await harness()
    const i = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'W',
      startNow: false,
    })
    await svc.gitWorkflow.start(i.id) // sets worktreePath
    const wt = (await svc.reports.get(i.id))!.worktreePath as string
    expect(await svc.reports.issueForCwd(wt)).toBe(i.id)
    expect(await svc.reports.issueForCwd(`${wt}/sub/dir`)).toBe(i.id)
    expect(await svc.reports.issueForCwd('/somewhere/else')).toBeNull()
  })

  it('picks the most specific worktree when one contains another (POD-529)', async () => {
    const { svc, store } = await harness()
    const broad = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Broad',
      startNow: false,
    })
    const narrow = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Narrow',
      startNow: false,
    })
    await svc.gitWorkflow.start(broad.id)
    await svc.gitWorkflow.start(narrow.id)
    const broadWt = (await svc.reports.get(broad.id))!.worktreePath as string
    // Simulate a narrow worktree nested under the broad one (row-level, no git).
    const nested = `${broadWt}/nested/issue-narrow`
    // Row-level move, straight to the table the folder lookup reads (POD-6155).
    await seedRows(
      store,
      async () =>
        await store.issues.upsertIssue(fixtureWriteScope(), {
          ...(await store.issues.getIssue(narrow.id))!,
          worktreePath: nested,
        }),
    )
    expect(await svc.reports.issueForCwd(`${nested}/src`)).toBe(narrow.id)
    expect(await svc.reports.issueForCwd(`${broadWt}/other`)).toBe(broad.id)
  })

  it('addSession passes the explicit issueId to spawn (POD-529)', async () => {
    const { svc, deps } = await harness()
    const i = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'W',
      startNow: false,
    })
    await svc.gitWorkflow.start(i.id)
    await svc.gitWorkflow.addSession(i.id)
    expect(deps.spawnSession).toHaveBeenLastCalledWith(expect.objectContaining({ issueId: i.id }))
  })
})

describe('IssueService.resolveRef (display seq → internal id)', () => {
  it('passes internal ids and unknown refs through unchanged', async () => {
    const { svc } = await harness()
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    expect(await svc.reports.resolveRef(w.id)).toBe(w.id)
    expect(await svc.reports.resolveRef('garbage')).toBe('garbage')
    expect(await svc.reports.resolveRef('999')).toBe('999')
  })

  it('resolves bare and #-prefixed seqs to the internal id', async () => {
    const { svc } = await harness()
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    expect(await svc.reports.resolveRef(String(w.seq))).toBe(w.id)
    expect(await svc.reports.resolveRef(`#${w.seq}`)).toBe(w.id)
  })

  it('resolves a human-facing nice id PREFIX-seq (#474)', async () => {
    const { svc, store } = await harness()
    await seedRows(
      store,
      async () =>
        await store.repos.addRepo(
          '/home/u/podium',
          asMachineId('__local__'),
          'git@github.com:o/podium.git',
        ),
    )
    const prefix = (await store.repos.prefixForPath('/home/u/podium'))!
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/home/u/podium',
      title: 'A',
      startNow: false,
    })
    expect((await svc.reports.commandResult(w)).displayRef).toBe(`${prefix}-${w.seq}`)
    expect(await svc.reports.resolveRef(`${prefix}-${w.seq}`)).toBe(w.id)
    // An unknown prefix falls through unchanged (caller's unknown-issue error fires).
    expect(await svc.reports.resolveRef('ZZZ-1')).toBe('ZZZ-1')
  })

  it('throws on a seq that exists in several repos (per-repo counters collide)', async () => {
    const { svc, store } = await harness()
    await seedRows(store, async () => {
      for (const path of ['/r1', '/r2']) await store.repos.addRepo(path, store.hostMachine!.id)
    })
    await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r1',
      title: 'A',
      startNow: false,
    })
    await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r2',
      title: 'B',
      startNow: false,
    })
    await expect(svc.reports.resolveRef('1')).rejects.toThrow(/ambiguous issue ref #1/)
  })

  it('resolves repo-qualified refs — the exact form the ambiguity error prints', async () => {
    const { svc, store } = await harness()
    for (const path of ['/home/u/r1', '/home/u/r2'])
      await seedRows(store, async () => await store.repos.addRepo(path, store.hostMachine!.id))
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/home/u/r1',
      title: 'A',
      startNow: false,
    })
    const b = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/home/u/r2',
      title: 'B',
      startNow: false,
    })
    // full repoPath#seq (copy-pasted from the ambiguity error) resolves
    expect(await svc.reports.resolveRef(`/home/u/r1#${a.seq}`)).toBe(a.id)
    expect(await svc.reports.resolveRef(`/home/u/r2#${b.seq}`)).toBe(b.id)
    // trailing path segment works when unique
    expect(await svc.reports.resolveRef(`r1#${a.seq}`)).toBe(a.id)
    // unknown repo-qualified refs fall through unchanged (caller's unknown-issue error fires)
    expect(await svc.reports.resolveRef('/nope#1')).toBe('/nope#1')
  })

  it('the ambiguity error is copy-paste actionable: its printed refs resolve', async () => {
    const { svc, store } = await harness()
    for (const path of ['/home/u/r1', '/home/u/r2'])
      await seedRows(store, async () => await store.repos.addRepo(path, store.hostMachine!.id))
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/home/u/r1',
      title: 'A',
      startNow: false,
    })
    await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/home/u/r2',
      title: 'B',
      startNow: false,
    })
    let message = ''
    try {
      await svc.reports.resolveRef('1')
    } catch (e) {
      message = (e as Error).message
    }
    const printed = message.match(/\S+#\d+/g) ?? []
    expect(printed.length).toBeGreaterThanOrEqual(2)
    // every ref the error tells the user about must itself resolve
    expect(await svc.reports.resolveRef(printed[0]!)).toBe(a.id)
  })

  it('a suffix ref matching several repos throws instead of guessing', async () => {
    const { svc, store } = await harness()
    for (const path of ['/a/podium', '/b/podium'])
      await seedRows(store, async () => await store.repos.addRepo(path, store.hostMachine!.id))
    await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/a/podium',
      title: 'A',
      startNow: false,
    })
    await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/b/podium',
      title: 'B',
      startNow: false,
    })
    await expect(svc.reports.resolveRef('podium#1')).rejects.toThrow(/ambiguous issue ref podium#1/)
  })

  it('every id-taking mutation accepts a display seq and persists the INTERNAL id', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    const b = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'B',
      startNow: false,
    })

    // comment: stored against iss_… not the raw seq string
    await svc.commentsMail.addComment(
      svc.reports.store.serverWriter,
      String(a.seq),
      'agent',
      'hello',
      AS_OPERATOR,
    )
    expect((await store.issues.listIssueComments(a.id)).map((c) => c.body)).toContain('hello')

    // deps: edge rows carry internal ids so blocked/ready derive correctly
    await svc.hierarchy.addDep(
      svc.reports.store.serverWriter,
      String(b.seq),
      `#${a.seq}`,
      'blocked-by',
    )
    expect((await svc.reports.get(b.id))?.blocked).toBe(true)
    await svc.crud.close(svc.reports.store.serverWriter, String(a.seq))
    expect((await svc.reports.get(b.id))?.ready).toBe(true)

    // labels + update + claim + needs-human by seq
    await svc.crud.setLabels(svc.reports.store.serverWriter, String(b.seq), ['x'])
    expect((await svc.reports.get(String(b.seq)))?.labels).toContain('x')
    await svc.crud.claim(svc.reports.store.serverWriter, `#${b.seq}`)
    expect((await svc.reports.get(b.id))?.stage).toBe('in_progress')
    await svc.crud.setNeedsHuman(svc.reports.store.serverWriter, String(b.seq), 'q?')
    expect((await svc.reports.get(b.id))?.needsHuman).toBe(true)
  })

  it('reparent + supersede + duplicate resolve BOTH sides (no raw refs in columns)', async () => {
    const { svc, store } = await harness()
    const parent = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'P',
      type: 'task',
      startNow: false,
    })
    const kid = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'K',
      startNow: false,
    })
    const repl = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'R',
      startNow: false,
    })

    await svc.hierarchy.reparent(svc.reports.store.serverWriter, String(kid.seq), `#${parent.seq}`)
    expect((await store.issues.getIssue(kid.id))?.parentId).toBe(parent.id)

    await svc.hierarchy.supersede(svc.reports.store.serverWriter, String(kid.seq), String(repl.seq))
    expect((await store.issues.getIssue(kid.id))?.supersededBy).toBe(repl.id)

    const dup = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'D',
      startNow: false,
    })
    await svc.hierarchy.duplicate(svc.reports.store.serverWriter, String(dup.seq), `#${repl.seq}`)
    expect((await store.issues.getIssue(dup.id))?.duplicateOf).toBe(repl.id)
  })
})

describe('IssueService worktree reconciliation and root safety (POD-2662)', () => {
  const WT = '/r/.worktrees/issue-1-x'
  const BR = 'issue/1-x'

  const prepared = async (h: Awaited<ReturnType<typeof harness>>) => {
    const issue = await h.svc.crud.create(h.svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await h.svc.crud.update(h.svc.reports.store.serverWriter, issue.id, {
      worktreePath: WT,
      branch: null,
    })
    return issue
  }

  it('clears an absent worktree path even when no branch was recorded', async () => {
    const h = await harness()
    const issue = await prepared(h)
    h.deps.repoOp = vi.fn(async (op) =>
      op === 'status'
        ? { ok: false, output: `fatal: cannot change to '${WT}': No such file or directory` }
        : { ok: true, output: '' },
    )

    const result = await h.svc.gitWorkflow.freeWorktreeKeepBranch(issue.id, AS_OPERATOR)

    expect(result).toMatchObject({ ok: true, worktreeFreed: true })
    expect(await h.svc.reports.get(issue.id)).toMatchObject({ worktreePath: null, branch: null })
    expect(h.onWorktreesChanged).toHaveBeenCalledWith(
      '/r',
      (await h.svc.reports.get(issue.id))?.machineId,
    )
    expect(h.deps.repoOp).toHaveBeenCalledTimes(1)
  })

  it('heals a missing branch from git before freeing the existing worktree', async () => {
    const h = await harness()
    const issue = await prepared(h)
    const calls: string[] = []
    h.deps.repoOp = vi.fn(async (op) => {
      calls.push(op)
      if (op === 'status') return { ok: true, output: '## issue/1-x\n' }
      if (op === 'worktreeList') {
        return {
          ok: true,
          output: gitWorktreeList([
            { path: '/r', branch: 'main' },
            { path: WT, branch: BR },
          ]),
        }
      }
      return { ok: true, output: '' }
    })

    const result = await h.svc.gitWorkflow.freeWorktreeKeepBranch(issue.id, AS_OPERATOR)

    expect(result).toMatchObject({ ok: true, worktreeFreed: true })
    expect(calls).toEqual(['status', 'worktreeList', 'worktreeRemove'])
    expect(await h.svc.reports.get(issue.id)).toMatchObject({ worktreePath: null, branch: BR })
  })

  it("routes branch discovery and removal to the row's remote machine", async () => {
    const h = await harness()
    const issue = await prepared(h)
    const remote = asMachineId('flatblock')
    await h.svc.crud.update(h.svc.reports.store.serverWriter, issue.id, { machineId: remote })
    const calls: Array<{ op: string; machineId: string | undefined }> = []
    h.deps.repoOp = vi.fn(async (op, _cwd, _args, machineId) => {
      calls.push({ op, machineId })
      if (op === 'status') return { ok: true, output: '## issue/1-x\n' }
      if (op === 'worktreeList') {
        return {
          ok: true,
          output: gitWorktreeList([
            { path: '/r', branch: 'main' },
            { path: WT, branch: BR },
          ]),
        }
      }
      return { ok: true, output: '' }
    })

    const result = await h.svc.gitWorkflow.freeWorktreeKeepBranch(issue.id, AS_OPERATOR)

    expect(result.ok).toBe(true)
    expect(calls).toEqual(
      ['status', 'worktreeList', 'worktreeRemove'].map((op) => ({ op, machineId: remote })),
    )
  })

  it('refuses a detached HEAD whose commits are reachable from no other ref', async () => {
    const h = await harness()
    const issue = await prepared(h)
    const calls: string[] = []
    h.deps.repoOp = vi.fn(async (op) => {
      calls.push(op)
      if (op === 'status') return { ok: true, output: '## HEAD (no branch)\n' }
      if (op === 'worktreeList') {
        return {
          ok: true,
          output: gitWorktreeList([
            { path: '/r', branch: 'main' },
            { path: WT, head: 'abc123', detached: true },
          ]),
        }
      }
      if (op === 'revListUnreachableCount') return { ok: true, output: '2\n' }
      return { ok: true, output: '' }
    })

    const result = await h.svc.gitWorkflow.freeWorktreeKeepBranch(issue.id, AS_OPERATOR)

    expect(result.ok).toBe(false)
    expect(result.output).toMatch(/detached HEAD carries 2 commits reachable from no other ref/)
    expect(calls).toEqual(['status', 'worktreeList', 'revListUnreachableCount'])
    expect(calls).not.toContain('worktreeRemove')
    expect((await h.svc.reports.get(issue.id))?.worktreePath).toBe(WT)
  })

  it('rejects repository roots at the write seam and before any removal probe', async () => {
    const h = await harness()
    await seedRows(h.store, async () => await h.store.repos.addRepo('/r', h.store.hostMachine!.id))
    const issue = await prepared(h)
    await expect(
      h.svc.crud.update(h.svc.reports.store.serverWriter, issue.id, { worktreePath: '/r' }),
    ).rejects.toThrow(/repository root/)

    // A historical row the write seam would now refuse, planted in the store.
    const row = (await h.store.issues.getIssue(issue.id))!
    row.worktreePath = '/r'
    row.branch = null
    await seedRows(h.store, async () => await h.store.issues.upsertIssue(fixtureWriteScope(), row))
    h.deps.repoOp = vi.fn(async (op) => {
      if (op === 'worktreeList') {
        return {
          ok: true,
          output: gitWorktreeList([
            { path: '/other-primary', branch: 'main' },
            { path: '/r', branch: 'issue/bogus' },
          ]),
        }
      }
      return { ok: true, output: '' }
    })

    const result = await h.svc.gitWorkflow.freeWorktreeKeepBranch(issue.id, AS_OPERATOR)

    expect(result.output).toMatch(/registered repository root/)
    expect(h.deps.repoOp).not.toHaveBeenCalled()
  })

  it("uses git's primary working tree guard even without a repos-table match", async () => {
    const h = await harness()
    const issue = await prepared(h)
    // The harness reports /r so the issue can be created (2b803efb5); this case is
    // about a free with NO repos-table match, so the report is withdrawn first.
    await seedRows(
      h.store,
      async () => await h.store.repos.removeRepo('/r', h.store.hostMachine!.id),
    )
    // A historical row the write seam would now refuse, planted in the store.
    const row = (await h.store.issues.getIssue(issue.id))!
    row.worktreePath = '/r'
    row.branch = null
    await seedRows(h.store, async () => await h.store.issues.upsertIssue(fixtureWriteScope(), row))
    const calls: string[] = []
    h.deps.repoOp = vi.fn(async (op) => {
      calls.push(op)
      if (op === 'status') return { ok: true, output: '## main\n' }
      if (op === 'worktreeList') {
        return { ok: true, output: gitWorktreeList([{ path: '/r', branch: 'main' }]) }
      }
      return { ok: true, output: '' }
    })

    const result = await h.svc.gitWorkflow.freeWorktreeKeepBranch(issue.id, AS_OPERATOR)

    expect(result.output).toMatch(/git's primary working tree/)
    expect(calls).toEqual(['status', 'worktreeList'])
    expect(calls).not.toContain('worktreeRemove')
  })
})

describe('IssueService.cleanup (issue #71)', () => {
  const WT = '/r/.worktrees/issue-1-x'
  const BR = 'issue/1-x'
  const CLEAN_STATUS = '## issue/1-x'

  /** Create a started issue (worktree+branch recorded) and optionally close it. */
  async function prepared(
    h: Awaited<ReturnType<typeof harness>>,
    opts: { closed?: boolean } = { closed: true },
  ) {
    const w = await h.svc.crud.create(h.svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      parentBranch: 'main',
      startNow: false,
    })
    await h.svc.crud.update(h.svc.reports.store.serverWriter, w.id, {
      worktreePath: WT,
      branch: BR,
    })
    if (opts.closed !== false) await h.svc.crud.close(h.svc.reports.store.serverWriter, w.id)
    return w
  }

  /** Script repoOp per (op) name; records every call for exact-args assertions. */
  function scriptRepoOp(
    deps: IssueDeps,
    impl: Record<string, { ok: boolean; output: string }>,
  ): Array<{ op: string; cwd: string; args?: Record<string, string> }> {
    const calls: Array<{ op: string; cwd: string; args?: Record<string, string> }> = []
    deps.repoOp = vi.fn(async (op, cwd, args) => {
      calls.push({ op, cwd, ...(args ? { args } : {}) })
      return (
        impl[op] ??
        (op === 'worktreeList'
          ? {
              ok: true,
              output: gitWorktreeList([
                { path: '/r', branch: 'main' },
                { path: WT, branch: BR },
              ]),
            }
          : { ok: true, output: '' })
      )
    })
    return calls
  }

  it('refuses an OPEN issue with no side effects (no repoOp at all)', async () => {
    const h = await harness()
    const w = await prepared(h, { closed: false })
    const calls = scriptRepoOp(h.deps, {})
    const r = await h.svc.gitWorkflow.cleanup(w.id, AS_OPERATOR)
    expect(r.ok).toBe(false)
    expect(r.output).toMatch(/still open/)
    expect(calls).toEqual([])
    expect((await h.store.issues.getIssue(w.id))?.worktreePath).toBe(WT)
    expect((await h.store.issues.getIssue(w.id))?.branch).toBe(BR)
  })

  it('refuses when no worktree/branch is recorded', async () => {
    const h = await harness()
    const w = await h.svc.crud.create(h.svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await h.svc.crud.close(h.svc.reports.store.serverWriter, w.id)
    const calls = scriptRepoOp(h.deps, {})
    const r = await h.svc.gitWorkflow.cleanup(w.id, AS_OPERATOR)
    expect(r.ok).toBe(false)
    expect(r.output).toMatch(/nothing to clean up/)
    expect(calls).toEqual([])
  })

  it('missing worktree on disk: clears the columns, comments, reports already gone', async () => {
    const h = await harness()
    const w = await prepared(h)
    const calls = scriptRepoOp(h.deps, {
      status: { ok: false, output: `fatal: cannot change to '${WT}': No such file or directory` },
    })
    const r = await h.svc.gitWorkflow.cleanup(w.id, AS_OPERATOR)
    expect(r.ok).toBe(true)
    expect(r.output).toMatch(/already gone/)
    expect(calls.map((c) => c.op)).toEqual(['status']) // nothing destructive ran
    expect((await h.store.issues.getIssue(w.id))?.worktreePath).toBeNull()
    expect((await h.store.issues.getIssue(w.id))?.branch).toBeNull()
    const comments = await h.store.issues.listIssueComments(w.id)
    expect(comments.some((c) => c.author === 'system:cleanup' && /already gone/.test(c.body))).toBe(
      true,
    )
    // second call is a clean no-op refusal
    const r2 = await h.svc.gitWorkflow.cleanup(w.id, AS_OPERATOR)
    expect(r2.ok).toBe(false)
    expect(r2.output).toMatch(/nothing to clean up/)
  })

  it('cleans an absent worktree whose branch column is empty', async () => {
    const h = await harness()
    const w = await prepared(h)
    await h.svc.crud.update(h.svc.reports.store.serverWriter, w.id, { branch: null })
    const calls = scriptRepoOp(h.deps, {
      status: { ok: false, output: `fatal: cannot change to '${WT}': No such file or directory` },
    })

    const result = await h.svc.gitWorkflow.cleanup(w.id, AS_OPERATOR)

    expect(result.ok).toBe(true)
    expect(result.output).toMatch(/already gone/)
    expect(calls.map((call) => call.op)).toEqual(['status'])
    expect(await h.svc.reports.get(w.id)).toMatchObject({ worktreePath: null, branch: null })
    expect(h.onWorktreesChanged).toHaveBeenCalledWith(
      '/r',
      (await h.svc.reports.get(w.id))?.machineId,
    )
  })

  it('refuses an UNMERGED branch (is-ancestor false) before any destructive op', async () => {
    const h = await harness()
    const w = await prepared(h)
    const calls = scriptRepoOp(h.deps, {
      status: { ok: true, output: CLEAN_STATUS },
      isMergedInto: { ok: false, output: '' },
    })
    const r = await h.svc.gitWorkflow.cleanup(w.id, AS_OPERATOR)
    expect(r.ok).toBe(false)
    expect(r.output).toMatch(/not fully merged into 'main'/)
    expect(calls.map((c) => c.op)).toEqual(['status', 'worktreeList', 'isMergedInto'])
    // ancestor check is read-only against the repo ROOT ref db
    expect(calls[2]).toEqual({
      op: 'isMergedInto',
      cwd: '/r',
      args: { branch: BR, parentBranch: 'main' },
    })
    expect((await h.store.issues.getIssue(w.id))?.worktreePath).toBe(WT)
    expect((await h.store.issues.getIssue(w.id))?.branch).toBe(BR)
  })

  it('refuses a DIRTY worktree before any destructive op', async () => {
    const h = await harness()
    const w = await prepared(h)
    const calls = scriptRepoOp(h.deps, {
      status: { ok: true, output: `${CLEAN_STATUS}\n M src/a.ts\n?? junk.txt` },
    })
    const r = await h.svc.gitWorkflow.cleanup(w.id, AS_OPERATOR)
    expect(r.ok).toBe(false)
    expect(r.output).toMatch(/uncommitted changes/)
    expect(r.output).toContain('M src/a.ts')
    expect(calls.map((c) => c.op)).toEqual(['status', 'worktreeList', 'isMergedInto'])
    expect((await h.store.issues.getIssue(w.id))?.worktreePath).toBe(WT)
  })

  it('happy path: exact op sequence, columns cleared, audit comment, event', async () => {
    const h = await harness()
    const w = await prepared(h)
    const calls = scriptRepoOp(h.deps, { status: { ok: true, output: CLEAN_STATUS } })
    const r = await h.svc.gitWorkflow.cleanup(w.id, AS_OPERATOR)
    expect(r.ok).toBe(true)
    expect(calls).toEqual([
      { op: 'status', cwd: WT },
      { op: 'worktreeList', cwd: '/r' },
      { op: 'isMergedInto', cwd: '/r', args: { branch: BR, parentBranch: 'main' } },
      { op: 'worktreeRemove', cwd: '/r', args: { path: WT } },
      { op: 'branchDelete', cwd: '/r', args: { branch: BR } },
    ])
    // never touches the root checkout state: no rebase/merge/checkout-style ops at all
    expect(calls.every((c) => !['rebase', 'mergeFfOnly', 'worktreeAdd'].includes(c.op))).toBe(true)
    expect((await h.store.issues.getIssue(w.id))?.worktreePath).toBeNull()
    expect((await h.store.issues.getIssue(w.id))?.branch).toBeNull()
    const comments = await h.store.issues.listIssueComments(w.id)
    const audit = comments.find(
      (c) => c.author === 'system:cleanup' && c.body.includes(WT) && c.body.includes(BR),
    )
    expect(audit).toBeDefined()
    // POD-1344: the transport principal is stamped, not system:cleanup.
    expect(audit?.actor).toBe(firstAdminMemberId())
    expect(audit?.onBehalfOf).toBe(firstAdminMemberId())
    const events = await h.store.events.listEventsSince(0, { kinds: ['issue.cleaned'] })
    expect(events.length).toBe(1)
  })

  it('attributes cleanup to the named human who asked, not to system:cleanup (POD-1344)', async () => {
    const h = await harness()
    const w = await prepared(h)
    scriptRepoOp(h.deps, { status: { ok: true, output: CLEAN_STATUS } })
    const alice = asUserId('user:alice')
    expect(alice).not.toBe(firstAdminMemberId())

    const r = await h.svc.gitWorkflow.cleanup(
      w.id,
      userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, alice, 'member'),
    )
    expect(r.ok).toBe(true)
    const audit = (await h.store.issues.listIssueComments(w.id)).find(
      (c) => c.author === 'system:cleanup' && c.body.includes(WT),
    )
    expect(audit?.actor).toBe(alice)
    expect(audit?.onBehalfOf).toBe(alice)
  })

  it('partial failure: worktree removed but branch delete refused → precise report, branch kept', async () => {
    const h = await harness()
    const w = await prepared(h)
    const calls = scriptRepoOp(h.deps, {
      status: { ok: true, output: CLEAN_STATUS },
      branchDelete: { ok: false, output: `error: the branch '${BR}' is not fully merged` },
    })
    const r = await h.svc.gitWorkflow.cleanup(w.id, AS_OPERATOR)
    expect(r.ok).toBe(false)
    expect(r.output).toMatch(/worktree .* removed, but branch delete refused/)
    expect(calls.map((c) => c.op)).toEqual([
      'status',
      'worktreeList',
      'isMergedInto',
      'worktreeRemove',
      'branchDelete',
    ])
    // columns reflect reality: worktree gone, branch still recorded
    expect((await h.store.issues.getIssue(w.id))?.worktreePath).toBeNull()
    expect((await h.store.issues.getIssue(w.id))?.branch).toBe(BR)
    const comments = await h.store.issues.listIssueComments(w.id)
    expect(comments.some((c) => c.author === 'system:cleanup' && /NOT deleted/.test(c.body))).toBe(
      true,
    )
  })

  it('worktree remove refused by git: surfaces the message, nothing cleared', async () => {
    const h = await harness()
    const w = await prepared(h)
    scriptRepoOp(h.deps, {
      status: { ok: true, output: CLEAN_STATUS },
      worktreeRemove: {
        ok: false,
        output: `fatal: '${WT}' contains modified or untracked files, use --force to delete it`,
      },
    })
    const r = await h.svc.gitWorkflow.cleanup(w.id, AS_OPERATOR)
    expect(r.ok).toBe(false)
    expect(r.output).toMatch(/worktree remove failed/)
    expect((await h.store.issues.getIssue(w.id))?.worktreePath).toBe(WT)
    expect((await h.store.issues.getIssue(w.id))?.branch).toBe(BR)
  })
})

describe('IssueService.cleanup follow-ups (retry + strict gone detection)', () => {
  const WT = '/r/.worktrees/issue-1-x'
  const BR = 'issue/1-x'
  const CLEAN_STATUS = '## issue/1-x'

  async function prepared(h: Awaited<ReturnType<typeof harness>>) {
    const w = await h.svc.crud.create(h.svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      parentBranch: 'main',
      startNow: false,
    })
    await h.svc.crud.update(h.svc.reports.store.serverWriter, w.id, {
      worktreePath: WT,
      branch: BR,
    })
    await h.svc.crud.close(h.svc.reports.store.serverWriter, w.id)
    return w
  }
  function scriptRepoOp(deps: IssueDeps, impl: Record<string, { ok: boolean; output: string }>) {
    const calls: Array<{ op: string; cwd: string; args?: Record<string, string> }> = []
    deps.repoOp = vi.fn(async (op, cwd, args) => {
      calls.push({ op, cwd, ...(args ? { args } : {}) })
      return (
        impl[op] ??
        (op === 'worktreeList'
          ? {
              ok: true,
              output: gitWorktreeList([
                { path: '/r', branch: 'main' },
                { path: WT, branch: BR },
              ]),
            }
          : { ok: true, output: '' })
      )
    })
    return calls
  }

  it('retry after partial failure deletes the branch via the worktree-less path', async () => {
    const h = await harness()
    const w = await prepared(h)
    scriptRepoOp(h.deps, {
      status: { ok: true, output: CLEAN_STATUS },
      branchDelete: { ok: false, output: `error: the branch '${BR}' is not fully merged` },
    })
    const r1 = await h.svc.gitWorkflow.cleanup(w.id, AS_OPERATOR)
    expect(r1.ok).toBe(false)
    expect((await h.store.issues.getIssue(w.id))?.worktreePath).toBeNull()
    expect((await h.store.issues.getIssue(w.id))?.branch).toBe(BR)

    // second call: parent chain has merged, -d now succeeds
    const calls2 = scriptRepoOp(h.deps, {})
    const r2 = await h.svc.gitWorkflow.cleanup(w.id, AS_OPERATOR)
    expect(r2.ok).toBe(true)
    expect(r2.output).toContain(`deleted branch ${BR}`)
    // worktree-less path: NO status/worktreeRemove — just ancestry + delete
    expect(calls2).toEqual([
      { op: 'isMergedInto', cwd: '/r', args: { branch: BR, parentBranch: 'main' } },
      { op: 'branchDelete', cwd: '/r', args: { branch: BR } },
    ])
    expect((await h.store.issues.getIssue(w.id))?.branch).toBeNull()
    const comments = await h.store.issues.listIssueComments(w.id)
    expect(
      comments.some((c) => c.author === 'system:cleanup' && /deleted merged branch/.test(c.body)),
    ).toBe(true)
  })

  it('stacked retry still refused by -d gives the precise stacked message, not "nothing to clean up"', async () => {
    const h = await harness()
    const w = await prepared(h)
    scriptRepoOp(h.deps, {
      status: { ok: true, output: CLEAN_STATUS },
      branchDelete: { ok: false, output: `error: the branch '${BR}' is not fully merged` },
    })
    await h.svc.gitWorkflow.cleanup(w.id, AS_OPERATOR) // partial: worktree removed, branch kept
    const r2 = await h.svc.gitWorkflow.cleanup(w.id, AS_OPERATOR) // retry, -d still refuses (parent not on root HEAD yet)
    expect(r2.ok).toBe(false)
    expect(r2.output).not.toMatch(/nothing to clean up/)
    expect(r2.output).toMatch(/IS merged into 'main'/)
    expect(r2.output).toMatch(/retry cleanup after|delete the branch manually/)
    expect((await h.store.issues.getIssue(w.id))?.branch).toBe(BR)
  })

  it('retry path still refuses an unmerged branch', async () => {
    const h = await harness()
    const w = await prepared(h)
    await h.svc.crud.update(h.svc.reports.store.serverWriter, w.id, { worktreePath: null }) // simulate branch-only state directly
    const calls = scriptRepoOp(h.deps, { isMergedInto: { ok: false, output: '' } })
    const r = await h.svc.gitWorkflow.cleanup(w.id, AS_OPERATOR)
    expect(r.ok).toBe(false)
    expect(r.output).toMatch(/not fully merged into 'main'/)
    expect(calls.map((c) => c.op)).toEqual(['isMergedInto'])
    expect((await h.store.issues.getIssue(w.id))?.branch).toBe(BR)
  })

  it('permission-denied status error REFUSES and keeps the columns (no false already-gone)', async () => {
    const h = await harness()
    const w = await prepared(h)
    const calls = scriptRepoOp(h.deps, {
      status: { ok: false, output: `fatal: cannot change to '${WT}': Permission denied` },
    })
    const r = await h.svc.gitWorkflow.cleanup(w.id, AS_OPERATOR)
    expect(r.ok).toBe(false)
    expect(r.output).toMatch(/cannot inspect worktree/)
    expect(calls.map((c) => c.op)).toEqual(['status'])
    expect((await h.store.issues.getIssue(w.id))?.worktreePath).toBe(WT)
    expect((await h.store.issues.getIssue(w.id))?.branch).toBe(BR)
  })

  it('"not a working tree" REFUSES with a files-still-on-disk hint', async () => {
    const h = await harness()
    const w = await prepared(h)
    scriptRepoOp(h.deps, {
      status: { ok: false, output: `fatal: not a working tree: '${WT}'` },
    })
    const r = await h.svc.gitWorkflow.cleanup(w.id, AS_OPERATOR)
    expect(r.ok).toBe(false)
    expect(r.output).toMatch(/files are still on disk/)
    expect((await h.store.issues.getIssue(w.id))?.worktreePath).toBe(WT)
  })
})

describe('IssueService.integrate (issue #70)', () => {
  const INT_BR = 'integrate/1-e'
  const INT_WT = '/r/.worktrees/integrate-1-e'
  const GONE = {
    ok: false,
    output: `fatal: cannot change to '${INT_WT}': No such file or directory`,
  }

  type Call = { op: string; cwd: string; args?: Record<string, string> }

  /** repoOp stub scripted per call: `impl(op, cwd, args, call#)`; records every call. */
  function scriptOps(
    deps: IssueDeps,
    impl: (
      op: string,
      args?: Record<string, string>,
    ) => { ok: boolean; output: string } | undefined,
  ): Call[] {
    const calls: Call[] = []
    deps.repoOp = vi.fn(async (op, cwd, args) => {
      calls.push({ op, cwd, ...(args ? { args } : {}) })
      return (
        impl(op, args) ?? {
          ok: true,
          output:
            op === 'revParseVerify'
              ? args?.ref === INT_BR
                ? 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
                : 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
              : '',
        }
      )
    })
    return calls
  }

  /** Epic (seq 1, title 'E') + closed children with recorded branches. */
  async function epicWith(
    h: Awaited<ReturnType<typeof harness>>,
    kids: Array<{ branch?: string | null; closed?: boolean }>,
  ) {
    const epic = await h.svc.crud.create(h.svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'E',
      type: 'task',
      parentBranch: 'main',
      startNow: false,
    })
    const children = []
    for (const [i, k] of kids.entries()) {
      const c = await h.svc.crud.create(h.svc.reports.store.serverWriter, {
        repoPath: '/r',
        title: `K${i}`,
        parentId: epic.id,
        startNow: false,
      })
      if (k.branch !== null) {
        await h.svc.crud.update(h.svc.reports.store.serverWriter, c.id, {
          branch: k.branch ?? `issue/${c.seq}-k${i}`,
        })
      }
      if (k.closed !== false) await h.svc.crud.close(h.svc.reports.store.serverWriter, c.id)
      children.push((await h.svc.reports.get(c.id))!)
    }
    return { epic, children }
  }

  it('refuses a target with no children (no repoOp at all)', async () => {
    const h = await harness()
    const epic = await h.svc.crud.create(h.svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'E',
      type: 'task',
      startNow: false,
    })
    const calls = scriptOps(h.deps, () => undefined)
    const r = await h.svc.gitWorkflow.integrate(epic.id, AS_OPERATOR)
    expect(r.ok).toBe(false)
    expect(r.output).toMatch(/no children/)
    expect(calls).toEqual([])
  })

  it('refuses when no closed child has a recorded branch', async () => {
    const h = await harness()
    const { epic } = await epicWith(h, [{ closed: false }, { branch: null, closed: true }])
    const calls = scriptOps(h.deps, () => undefined)
    const r = await h.svc.gitWorkflow.integrate(epic.id, AS_OPERATOR)
    expect(r.ok).toBe(false)
    expect(r.output).toMatch(/no closed child .* recorded branch/)
    expect(calls).toEqual([])
  })

  it('freezes one machine choice for every git call in an unpinned integration', async () => {
    const h = await harness()
    const { epic } = await epicWith(h, [{}])
    const selected = asMachineId('integration-checkout')
    h.deps.resolveMachine = vi
      .fn()
      .mockResolvedValueOnce(selected)
      .mockResolvedValue(asMachineId('other-checkout'))
    scriptOps(h.deps, (op) => (op === 'status' ? GONE : undefined))

    const result = await h.svc.gitWorkflow.integrate(epic.id, AS_OPERATOR)

    expect(result.ok).toBe(true)
    expect(h.deps.resolveMachine).toHaveBeenCalledExactlyOnceWith(undefined, '/r')
    expect(vi.mocked(h.deps.repoOp).mock.calls.length).toBeGreaterThan(0)
    expect(vi.mocked(h.deps.repoOp).mock.calls.every((call) => call[3] === selected)).toBe(true)
  })

  it('fresh run: rebuild-reset op order (worktreeAddReset from root, ff merges in worktree), comment + event', async () => {
    const h = await harness()
    const { epic, children } = await epicWith(h, [{}, {}])
    const calls = scriptOps(h.deps, (op) => (op === 'status' ? GONE : undefined))
    const r = await h.svc.gitWorkflow.integrate(epic.id, AS_OPERATOR)
    expect(r.ok).toBe(true)
    expect(calls).toEqual([
      { op: 'revParseVerify', cwd: '/r', args: { ref: children[0]!.branch! } },
      { op: 'revParseVerify', cwd: '/r', args: { ref: children[1]!.branch! } },
      { op: 'status', cwd: INT_WT },
      {
        op: 'worktreeAddReset',
        cwd: '/r',
        args: { path: INT_WT, branch: INT_BR, startPoint: 'main' },
      },
      {
        op: 'mergeFfOnly',
        cwd: INT_WT,
        args: { branch: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
      },
      {
        op: 'mergeFfOnly',
        cwd: INT_WT,
        args: { branch: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
      },
      { op: 'revParseVerify', cwd: INT_WT, args: { ref: INT_BR } },
    ])
    expect(
      await h.store.issueIntegration.rootIntegrationReceipt(
        epic.id,
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      ),
    ).toEqual({
      rootIssueId: epic.id,
      approvedHeadSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      descendants: children
        .map((child) => ({
          issueId: child.id,
          approvedHeadSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        }))
        .sort((left, right) => left.issueId.localeCompare(right.issueId)),
    })
    // Source snapshots are read from the repo, but the only root mutation is the worktree add.
    expect(
      calls.filter((c) => c.cwd === '/r' && c.op !== 'revParseVerify').map((c) => c.op),
    ).toEqual(['worktreeAddReset'])
    const comments = await h.store.issues.listIssueComments(epic.id)
    expect(comments.filter((c) => c.author === 'system:integrate').length).toBe(1)
    expect(comments[0]!.body).toContain(`rebuilt '${INT_BR}' from 'main'`)
    expect(comments[0]!.body).toContain(`#${children[0]!.seq}, #${children[1]!.seq}`)
    // POD-1344: job label stays system:integrate; actor/onBehalfOf name the caller.
    expect(comments[0]!.actor).toBe(firstAdminMemberId())
    expect(comments[0]!.onBehalfOf).toBe(firstAdminMemberId())
    const ev = await h.store.events.listEventsSince(0, { kinds: ['issue.integration'] })
    expect(ev.length).toBe(1)
    expect(ev[0]!.payload).toEqual({ epicSeq: 1, integrated: [children[0]!.seq, children[1]!.seq] })
  })

  it('persists the typed receipt before integration comment/event side effects', async () => {
    const h = await harness()
    const { epic } = await epicWith(h, [{}])
    scriptOps(h.deps, (op) => (op === 'status' ? GONE : undefined))
    const visibleAtEvent: unknown[] = []
    // The receipt is read when the integration event is appended, so it must
    // already be saved by then (the append listener this used is gone, POD-7843).
    const append = h.store.events.appendEvent.bind(h.store.events)
    vi.spyOn(h.store.events, 'appendEvent').mockImplementation(async (event) => {
      if (event.kind === 'issue.integration') {
        visibleAtEvent.push(
          await h.store.issueIntegration.rootIntegrationReceipt(
            epic.id,
            'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          ),
        )
      }
      return await append(event)
    })

    const result = await h.svc.gitWorkflow.integrate(epic.id, AS_OPERATOR)

    expect(result.ok).toBe(true)
    expect(visibleAtEvent).toEqual([
      expect.objectContaining({
        rootIssueId: epic.id,
        approvedHeadSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      }),
    ])
  })

  it('flattens nested tips only from an exact immutable child integration receipt', async () => {
    const h = await harness()
    const { epic, children } = await epicWith(h, [{}])
    const child = children[0]!
    const grandchild = await h.svc.crud.create(h.svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Nested',
      parentId: child.id,
      startNow: false,
    })
    const grandchildBranch = `issue/${grandchild.seq}-nested`
    await h.svc.crud.update(h.svc.reports.store.serverWriter, grandchild.id, {
      branch: grandchildBranch,
    })
    await h.svc.crud.close(h.svc.reports.store.serverWriter, grandchild.id)
    const rootSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const childSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    const grandchildSha = 'dddddddddddddddddddddddddddddddddddddddd'
    await h.store.issueIntegration.recordRootIntegrationReceipt({
      rootIssueId: child.id,
      approvedHeadSha: childSha,
      descendants: [{ issueId: grandchild.id, approvedHeadSha: grandchildSha }],
    })
    scriptOps(h.deps, (op, args) => {
      if (op === 'status') return GONE
      if (op !== 'revParseVerify') return undefined
      if (args?.ref === INT_BR) return { ok: true, output: rootSha }
      if (args?.ref === child.branch) return { ok: true, output: childSha }
      if (args?.ref === grandchildBranch) return { ok: true, output: grandchildSha }
      return undefined
    })

    const result = await h.svc.gitWorkflow.integrate(epic.id, AS_OPERATOR)

    expect(result.ok).toBe(true)
    const expected: DescendantTip[] = [
      { issueId: child.id, approvedHeadSha: childSha },
      { issueId: grandchild.id, approvedHeadSha: grandchildSha },
    ].sort((left, right) => left.issueId.localeCompare(right.issueId))
    expect(await h.store.issueIntegration.rootIntegrationReceipt(epic.id, rootSha)).toEqual({
      rootIssueId: epic.id,
      approvedHeadSha: rootSha,
      descendants: expected,
    })
  })

  it('uses one frozen source snapshot when direct and nested refs advance during rebuild', async () => {
    const h = await harness()
    const { epic, children } = await epicWith(h, [{}])
    const child = children[0]!
    const grandchild = await h.svc.crud.create(h.svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Nested',
      parentId: child.id,
      startNow: false,
    })
    const grandchildBranch = `issue/${grandchild.seq}-nested`
    await h.svc.crud.update(h.svc.reports.store.serverWriter, grandchild.id, {
      branch: grandchildBranch,
    })
    await h.svc.crud.close(h.svc.reports.store.serverWriter, grandchild.id)
    const rootSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const frozenChildSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    const laterChildSha = 'cccccccccccccccccccccccccccccccccccccccc'
    const frozenGrandchildSha = 'dddddddddddddddddddddddddddddddddddddddd'
    const laterGrandchildSha = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'
    await h.store.issueIntegration.recordRootIntegrationReceipt({
      rootIssueId: child.id,
      approvedHeadSha: frozenChildSha,
      descendants: [{ issueId: grandchild.id, approvedHeadSha: frozenGrandchildSha }],
    })
    let sourceRefsAdvanced = false
    let childRefReads = 0
    let grandchildRefReads = 0
    const calls = scriptOps(h.deps, (op, args) => {
      if (op === 'status') return GONE
      if (op === 'revParseVerify' && args?.ref === child.branch) {
        childRefReads++
        return { ok: true, output: sourceRefsAdvanced ? laterChildSha : frozenChildSha }
      }
      if (op === 'revParseVerify' && args?.ref === grandchildBranch) {
        grandchildRefReads++
        return {
          ok: true,
          output: sourceRefsAdvanced ? laterGrandchildSha : frozenGrandchildSha,
        }
      }
      if (op === 'mergeFfOnly' && args?.branch === frozenChildSha) {
        sourceRefsAdvanced = true
        return { ok: true, output: '' }
      }
      if (op === 'revParseVerify' && args?.ref === INT_BR) {
        return { ok: true, output: rootSha }
      }
      return undefined
    })

    const result = await h.svc.gitWorkflow.integrate(epic.id, AS_OPERATOR)

    expect(result.ok).toBe(true)
    expect(sourceRefsAdvanced).toBe(true)
    expect(childRefReads).toBe(1)
    expect(grandchildRefReads).toBe(1)
    const firstMerge = calls.findIndex((call) => call.op === 'mergeFfOnly')
    expect(calls.findIndex((call) => call.args?.ref === child.branch)).toBeLessThan(firstMerge)
    expect(calls.findIndex((call) => call.args?.ref === grandchildBranch)).toBeLessThan(firstMerge)
    expect(calls).toContainEqual({
      op: 'mergeFfOnly',
      cwd: INT_WT,
      args: { branch: frozenChildSha },
    })
    expect(await h.store.issueIntegration.rootIntegrationReceipt(epic.id, rootSha)).toEqual({
      rootIssueId: epic.id,
      approvedHeadSha: rootSha,
      descendants: [
        { issueId: child.id, approvedHeadSha: frozenChildSha },
        { issueId: grandchild.id, approvedHeadSha: frozenGrandchildSha },
      ].sort((left, right) => left.issueId.localeCompare(right.issueId)),
    })
  })

  it.each([
    'missing',
    'stale',
  ] as const)('refuses nested integration when the child receipt is %s', async (proof) => {
    const h = await harness()
    const { epic, children } = await epicWith(h, [{}])
    const child = children[0]!
    const grandchild = await h.svc.crud.create(h.svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Nested',
      parentId: child.id,
      startNow: false,
    })
    const grandchildBranch = `issue/${grandchild.seq}-nested`
    await h.svc.crud.update(h.svc.reports.store.serverWriter, grandchild.id, {
      branch: grandchildBranch,
    })
    await h.svc.crud.close(h.svc.reports.store.serverWriter, grandchild.id)
    const rootSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const childSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    const currentGrandchildSha = 'dddddddddddddddddddddddddddddddddddddddd'
    if (proof === 'stale') {
      await h.store.issueIntegration.recordRootIntegrationReceipt({
        rootIssueId: child.id,
        approvedHeadSha: childSha,
        descendants: [
          {
            issueId: grandchild.id,
            approvedHeadSha: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
          },
        ],
      })
    }
    scriptOps(h.deps, (op, args) => {
      if (op === 'status') return GONE
      if (op !== 'revParseVerify') return undefined
      if (args?.ref === INT_BR) return { ok: true, output: rootSha }
      if (args?.ref === child.branch) return { ok: true, output: childSha }
      if (args?.ref === grandchildBranch) return { ok: true, output: currentGrandchildSha }
      return undefined
    })

    const result = await h.svc.gitWorkflow.integrate(epic.id, AS_OPERATOR)

    expect(result.ok).toBe(false)
    expect(result.output).toMatch(
      /no current integration receipt for its exact nested descendant tips/,
    )
    expect(await h.store.issueIntegration.rootIntegrationReceipt(epic.id, rootSha)).toBeNull()
    expect(
      (await h.store.issues.listIssueComments(epic.id)).filter(
        (comment) => comment.author === 'system:integrate',
      ),
    ).toEqual([])
    expect(await h.store.events.listEventsSince(0, { kinds: ['issue.integration'] })).toEqual([])
  })

  it('does not publish success side effects when receipt persistence fails', async () => {
    const h = await harness()
    const { epic } = await epicWith(h, [{}])
    scriptOps(h.deps, (op) => (op === 'status' ? GONE : undefined))
    vi.spyOn(h.store.issueIntegration, 'recordRootIntegrationReceipt').mockImplementationOnce(
      () => {
        throw new Error('receipt store unavailable')
      },
    )

    const result = await h.svc.gitWorkflow.integrate(epic.id, AS_OPERATOR)

    expect(result).toMatchObject({ ok: false })
    expect(result.output).toMatch(/receipt persistence failed: receipt store unavailable/)
    expect(
      (await h.store.issues.listIssueComments(epic.id)).filter(
        (comment) => comment.author === 'system:integrate',
      ),
    ).toEqual([])
    expect(await h.store.events.listEventsSince(0, { kinds: ['issue.integration'] })).toEqual([])
  })

  it('attributes integrate to the named human who asked, not to system:integrate (POD-1344)', async () => {
    const h = await harness()
    const { epic } = await epicWith(h, [{}, {}])
    scriptOps(h.deps, (op) => (op === 'status' ? GONE : undefined))
    const alice = asUserId('user:alice')
    expect(alice).not.toBe(firstAdminMemberId())

    const r = await h.svc.gitWorkflow.integrate(
      epic.id,
      userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, alice, 'member'),
    )
    expect(r.ok).toBe(true)
    const audit = (await h.store.issues.listIssueComments(epic.id)).find(
      (c) => c.author === 'system:integrate',
    )
    expect(audit?.actor).toBe(alice)
    expect(audit?.onBehalfOf).toBe(alice)
  })

  it('existing worktree: resets the integration branch to the parent tip (checkoutReset), no worktreeAdd', async () => {
    const h = await harness()
    const { epic, children } = await epicWith(h, [{}])
    const child = children[0]!
    const calls = scriptOps(h.deps, () => undefined) // status ok → worktree exists
    const r = await h.svc.gitWorkflow.integrate(epic.id, AS_OPERATOR)
    expect(r.ok).toBe(true)
    expect(calls[0]).toEqual({ op: 'revParseVerify', cwd: '/r', args: { ref: child.branch! } })
    expect(calls[1]).toEqual({ op: 'status', cwd: INT_WT })
    // defensive un-wedge before the reset (result ignored; healthy = "no rebase in progress")
    expect(calls[2]).toEqual({ op: 'rebaseAbort', cwd: INT_WT })
    expect(calls[3]).toEqual({
      op: 'checkoutReset',
      cwd: INT_WT,
      args: { branch: INT_BR, startPoint: 'main' },
    })
    expect(calls.some((c) => c.op === 'worktreeAdd' || c.op === 'worktreeAddReset')).toBe(false)
  })

  it('in-flight guard: a concurrent second integrate() refuses cleanly; exactly one op sequence runs', async () => {
    const h = await harness()
    const { epic } = await epicWith(h, [{}, {}])
    const calls = scriptOps(h.deps, () => undefined)
    // NOT `await` inside the array: awaiting each element runs them SEQUENTIALLY,
    // so the second call never overlaps the first and the guard has nothing to
    // refuse. The concurrency IS the property under test.
    const [r1, r2] = await Promise.all([
      h.svc.gitWorkflow.integrate(epic.id, AS_OPERATOR),
      h.svc.gitWorkflow.integrate(epic.id, AS_OPERATOR),
    ])
    const refused = [r1, r2].filter((r) => /integration already running for #1/.test(r.output))
    const ran = [r1, r2].filter((r) => r.ok)
    expect(refused.length).toBe(1)
    expect(ran.length).toBe(1)
    expect(calls.filter((c) => c.op === 'status').length).toBe(1) // one rebuild, not two interleaved
    // guard released: a later run proceeds normally
    const r3 = await h.svc.gitWorkflow.integrate(epic.id, AS_OPERATOR)
    expect(r3.ok).toBe(true)
  })

  it('self-healing: a wedged worktree (failed conflict recovery) is un-wedged by the next run', async () => {
    const h = await harness()
    const { epic, children } = await epicWith(h, [{}])
    const child = children[0]!
    // Run 1: non-ff, rebase conflicts, and the recovery rebaseAbort ITSELF fails →
    // worktree left mid-rebase.
    let run = 1
    const calls = scriptOps(h.deps, (op, args) => {
      if (run === 1) {
        if (op === 'mergeFfOnly' && args?.branch === 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb') {
          return { ok: false, output: 'fatal: Not possible to fast-forward, aborting.' }
        }
        if (op === 'rebase')
          return { ok: false, output: 'CONFLICT (content): Merge conflict in src/a.ts' }
        if (op === 'rebaseAbort') return { ok: false, output: 'error: could not abort' }
      }
      return undefined
    })
    const r1 = await h.svc.gitWorkflow.integrate(epic.id, AS_OPERATOR)
    expect(r1.ok).toBe(false)
    // Run 2: worktree exists (status ok) → defensive rebaseAbort BEFORE checkoutReset
    // un-wedges it and the rebuild completes.
    run = 2
    calls.length = 0
    const r2 = await h.svc.gitWorkflow.integrate(epic.id, AS_OPERATOR)
    expect(r2.ok).toBe(true)
    expect(calls.slice(1, 4).map((c) => c.op)).toEqual(['status', 'rebaseAbort', 'checkoutReset'])
  })

  it('topological order: A blocks B ⇒ A integrates first (beats seq order)', async () => {
    const h = await harness()
    const { epic, children } = await epicWith(h, [{}, {}]) // B=children[0] (seq 2), A=children[1] (seq 3)
    const [b, a] = children
    await h.svc.hierarchy.addDep(h.svc.reports.store.serverWriter, b!.id, a!.id, 'blocked-by') // B is blocked by A ⇒ A first
    const aSha = 'dddddddddddddddddddddddddddddddddddddddd'
    const bSha = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'
    const calls = scriptOps(h.deps, (op, args) => {
      if (op !== 'revParseVerify') return undefined
      if (args?.ref === a!.branch) return { ok: true, output: aSha }
      if (args?.ref === b!.branch) return { ok: true, output: bSha }
      return undefined
    })
    await h.svc.gitWorkflow.integrate(epic.id, AS_OPERATOR)
    const merges = calls.filter((c) => c.op === 'mergeFfOnly').map((c) => c.args?.branch)
    expect(merges).toEqual([aSha, bSha])
    const ev = await h.store.events.listEventsSince(0, { kinds: ['issue.integration'] })
    expect((ev[0]!.payload as { integrated: number[] }).integrated).toEqual([a!.seq, b!.seq])
  })

  it('non-ff child: rebases a TEMP ref (never the child branch) then ff-merges it', async () => {
    const h = await harness()
    const { epic, children } = await epicWith(h, [{}])
    const child = children[0]!
    const temp = `integrate-tmp/${child.seq}`
    const rootSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const originalChildSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    const tempResultSha = 'cccccccccccccccccccccccccccccccccccccccc'
    let ffTried = false
    let mergedTempResult: string | undefined
    let tempDeleted = false
    const calls = scriptOps(h.deps, (op, args) => {
      if (op === 'mergeFfOnly' && args?.branch === originalChildSha && !ffTried) {
        ffTried = true
        return { ok: false, output: 'fatal: Not possible to fast-forward, aborting.' }
      }
      if (op === 'mergeFfOnly' && args?.branch === temp) {
        mergedTempResult = tempResultSha
        return { ok: true, output: tempResultSha }
      }
      if (op === 'branchDeleteForce' && args?.branch === temp) {
        tempDeleted = true
        return { ok: true, output: '' }
      }
      if (op === 'revParseVerify' && args?.ref === INT_BR) {
        return { ok: true, output: rootSha }
      }
      if (op === 'revParseVerify' && args?.ref === child.branch) {
        return { ok: true, output: originalChildSha }
      }
      return undefined
    })
    const r = await h.svc.gitWorkflow.integrate(epic.id, AS_OPERATOR)
    expect(r.ok).toBe(true)
    const firstMerge = calls.findIndex((call) => call.op === 'mergeFfOnly')
    const rootProbe = calls.findIndex(
      (call) => call.op === 'revParseVerify' && call.args?.ref === INT_BR,
    )
    expect(calls.slice(firstMerge, rootProbe)).toEqual([
      { op: 'mergeFfOnly', cwd: INT_WT, args: { branch: originalChildSha } },
      { op: 'checkoutReset', cwd: INT_WT, args: { branch: temp, startPoint: originalChildSha } },
      { op: 'rebase', cwd: INT_WT, args: { parentBranch: INT_BR } },
      { op: 'checkout', cwd: INT_WT, args: { branch: INT_BR } },
      { op: 'mergeFfOnly', cwd: INT_WT, args: { branch: temp } },
      { op: 'branchDeleteForce', cwd: INT_WT, args: { branch: temp } },
    ])
    expect(mergedTempResult).toBe(tempResultSha)
    expect(tempDeleted).toBe(true)
    expect(new Set([rootSha, originalChildSha, tempResultSha]).size).toBe(3)
    expect(await h.store.issueIntegration.rootIntegrationReceipt(epic.id, rootSha)).toEqual({
      rootIssueId: epic.id,
      approvedHeadSha: rootSha,
      descendants: [{ issueId: child.id, approvedHeadSha: originalChildSha }],
    })
    const ev = await h.store.events.listEventsSince(0, { kinds: ['issue.integration'] })
    expect((ev[0]!.payload as { integrated: number[] }).integrated).toEqual([child.seq])
  })

  it('conflict: aborts cleanly, restores the last good head, sets needs_human, stops — later children untouched', async () => {
    const h = await harness()
    const { epic, children } = await epicWith(h, [{}, {}, {}])
    const [ok1, bad, never] = children
    const temp = `integrate-tmp/${bad!.seq}`
    const okSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    const badSha = 'dddddddddddddddddddddddddddddddddddddddd'
    const neverSha = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'
    const calls = scriptOps(h.deps, (op, args) => {
      if (op === 'revParseVerify' && args?.ref === ok1!.branch) {
        return { ok: true, output: okSha }
      }
      if (op === 'revParseVerify' && args?.ref === bad!.branch) {
        return { ok: true, output: badSha }
      }
      if (op === 'revParseVerify' && args?.ref === never!.branch) {
        return { ok: true, output: neverSha }
      }
      if (op === 'mergeFfOnly' && args?.branch === badSha) {
        return { ok: false, output: 'fatal: Not possible to fast-forward, aborting.' }
      }
      if (op === 'rebase')
        return {
          ok: false,
          output: 'CONFLICT (content): Merge conflict in src/a.ts\nerror: could not apply abc123',
        }
      return undefined
    })
    const r = await h.svc.gitWorkflow.integrate(epic.id, AS_OPERATOR)
    expect(r.ok).toBe(false)
    // cleanup after the conflicted rebase, in order
    const tail = calls.slice(calls.findIndex((c) => c.op === 'rebase') + 1)
    expect(tail).toEqual([
      { op: 'rebaseAbort', cwd: INT_WT },
      { op: 'checkout', cwd: INT_WT, args: { branch: INT_BR } },
      { op: 'branchDeleteForce', cwd: INT_WT, args: { branch: temp } },
    ])
    // All inputs are snapshotted up front, but the third is never merged after #3 blocks.
    expect(calls.some((c) => c.op === 'mergeFfOnly' && c.args?.branch === neverSha)).toBe(false)
    // epic flagged for a human with the precise blocker
    const row = (await h.store.issues.getIssue(epic.id))!
    expect(row.needsHuman).toBe(true)
    expect(row.humanQuestion).toMatch(new RegExp(`integration blocked at #${bad!.seq}: CONFLICT`))
    // one summary comment: what landed vs what blocked
    const comments = (await h.store.issues.listIssueComments(epic.id)).filter(
      (c) => c.author === 'system:integrate',
    )
    expect(comments.length).toBe(1)
    expect(comments[0]!.body).toContain(`integrated #${ok1!.seq}`)
    expect(comments[0]!.body).toContain(`blocked at #${bad!.seq}`)
    const ev = await h.store.events.listEventsSince(0, { kinds: ['issue.integration'] })
    expect(ev[0]!.payload).toEqual({ epicSeq: 1, integrated: [ok1!.seq], blockedAt: bad!.seq })
    expect(
      await h.store.issueIntegration.rootIntegrationReceipt(
        epic.id,
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      ),
    ).toBeNull()
  })

  it('re-run idempotence: unchanged outcome posts NO duplicate comment (events still record each run)', async () => {
    const h = await harness()
    const { epic } = await epicWith(h, [{}, {}])
    let rootReads = 0
    scriptOps(h.deps, (op, args) => {
      if (op !== 'revParseVerify' || args?.ref !== INT_BR) return undefined
      rootReads++
      return {
        ok: true,
        output:
          rootReads < 3
            ? 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
            : 'cccccccccccccccccccccccccccccccccccccccc',
      }
    })
    const r1 = await h.svc.gitWorkflow.integrate(epic.id, AS_OPERATOR)
    const r2 = await h.svc.gitWorkflow.integrate(epic.id, AS_OPERATOR)
    expect(r1.ok).toBe(true)
    expect(r2.ok).toBe(true)
    expect(r2.output).toBe(r1.output)
    const comments = (await h.store.issues.listIssueComments(epic.id)).filter(
      (c) => c.author === 'system:integrate',
    )
    expect(comments.length).toBe(1)
    const ev = await h.store.events.listEventsSince(0, { kinds: ['issue.integration'] })
    expect(ev.length).toBe(2)
    // a CHANGED outcome (new child closes) does comment again
    const extra = await h.svc.crud.create(h.svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'K2',
      parentId: epic.id,
      startNow: false,
    })
    await h.svc.crud.update(h.svc.reports.store.serverWriter, extra.id, { branch: 'issue/4-k2' })
    await h.svc.crud.close(h.svc.reports.store.serverWriter, extra.id)
    await h.svc.gitWorkflow.integrate(epic.id, AS_OPERATOR)
    expect(
      (await h.store.issues.listIssueComments(epic.id)).filter(
        (c) => c.author === 'system:integrate',
      ).length,
    ).toBe(2)
  })

  it('closed-but-branchless siblings are skipped, not fatal', async () => {
    const h = await harness()
    const { epic, children } = await epicWith(h, [{}, { branch: null }])
    const calls = scriptOps(h.deps, () => undefined)
    const r = await h.svc.gitWorkflow.integrate(epic.id, AS_OPERATOR)
    expect(r.ok).toBe(true)
    expect(calls.filter((c) => c.op === 'mergeFfOnly').map((c) => c.args?.branch)).toEqual([
      'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    ])
  })
})

describe('IssueService children + depReport (epic ergonomics)', () => {
  it('children lists direct subissues sorted by seq; recursive walks the subtree', async () => {
    const { svc } = await harness()
    const epic = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'E',
      type: 'task',
      startNow: false,
    })
    const c2 = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'c2',
      parentId: epic.id,
      startNow: false,
    })
    const c1 = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'c1',
      parentId: epic.id,
      startNow: false,
    })
    const grand = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'g',
      parentId: c1.id,
      startNow: false,
    })
    await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'unrelated',
      startNow: false,
    })
    expect((await svc.reports.children(epic.id)).map((w) => w.title)).toEqual(['c2', 'c1'])
    expect((await svc.reports.children(epic.id, true)).map((w) => w.id)).toEqual([
      c2.id,
      c1.id,
      grand.id,
    ])
    // seq refs resolve like everywhere else
    expect((await svc.reports.children(`#${epic.seq}`)).length).toBe(2)
    await expect(svc.reports.children('iss_nope')).rejects.toThrow(/unknown issue/)
  })

  it('depReport over an epic subtree marks ready/blocked and resolves edges', async () => {
    const { svc } = await harness()
    const epic = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'E',
      type: 'task',
      startNow: false,
    })
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'a',
      parentId: epic.id,
      startNow: false,
    })
    const b = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'b',
      parentId: epic.id,
      startNow: false,
    })
    const c = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'c',
      parentId: epic.id,
      startNow: false,
    })
    await svc.hierarchy.addDep(svc.reports.store.serverWriter, b.id, a.id) // b waits on a
    await svc.hierarchy.addDep(svc.reports.store.serverWriter, c.id, b.id, 'related')
    await svc.crud.close(svc.reports.store.serverWriter, c.id)
    const report = await svc.reports.depReport({ id: epic.id })
    expect(report.map((e) => e.seq)).toEqual([epic.seq, a.seq, b.seq, c.seq])
    const byTitle = Object.fromEntries(report.map((e) => [e.title, e]))
    expect(byTitle.a!.ready).toBe(true)
    expect(byTitle.a!.dependents).toEqual([
      { seq: b.seq, title: 'b', type: 'blocked-by', closed: false },
    ])
    expect(byTitle.b!.blocked).toBe(true)
    expect(byTitle.b!.deps).toEqual([{ seq: a.seq, title: 'a', type: 'blocked-by', closed: false }])
    expect(byTitle.c!.closed).toBe(true)
    expect(byTitle.c!.ready).toBe(false)
    // a closed blocker unblocks: close a, b becomes ready
    await svc.crud.close(svc.reports.store.serverWriter, a.id)
    const after = await svc.reports.depReport({ id: epic.id })
    expect(after.find((e) => e.title === 'b')!.ready).toBe(true)
  })

  it('depReport without id covers the repo', async () => {
    const { svc, store } = await harness()
    await seedRows(store, async () => await store.repos.addRepo('/other', store.hostMachine!.id))
    await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'x',
      startNow: false,
    })
    await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/other',
      title: 'y',
      startNow: false,
    })
    expect((await svc.reports.depReport({ repoPath: '/r' })).map((e) => e.title)).toEqual(['x'])
    expect((await svc.reports.depReport({})).length).toBe(2)
  })
})

describe('IssueService panelApply (agent-published human panel)', () => {
  it('todo ops: add, done, undone, remove, clear — 1-based, bad index throws', async () => {
    const { svc } = await harness()
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.panelApply(svc.reports.store.serverWriter, w.id, {
      op: 'todo-add',
      text: 'first',
    })
    const after = await svc.crud.panelApply(svc.reports.store.serverWriter, w.id, {
      op: 'todo-add',
      text: 'second',
    })
    expect(after.panel?.todos).toMatchObject([
      { text: 'first', done: false },
      { text: 'second', done: false },
    ])
    expect(
      (
        await svc.crud.panelApply(svc.reports.store.serverWriter, w.id, {
          op: 'todo-done',
          index: 2,
        })
      ).panel?.todos[1]?.done,
    ).toBe(true)
    expect(
      (
        await svc.crud.panelApply(svc.reports.store.serverWriter, w.id, {
          op: 'todo-undone',
          index: 2,
        })
      ).panel?.todos[1]?.done,
    ).toBe(false)
    expect(
      (
        await svc.crud.panelApply(svc.reports.store.serverWriter, w.id, {
          op: 'todo-remove',
          index: 1,
        })
      ).panel?.todos,
    ).toMatchObject([{ text: 'second', done: false }])
    await expect(
      svc.crud.panelApply(svc.reports.store.serverWriter, w.id, { op: 'todo-done', index: 9 }),
    ).rejects.toThrow(/no item 9/)
    expect(
      (await svc.crud.panelApply(svc.reports.store.serverWriter, w.id, { op: 'todo-clear' })).panel
        ?.todos,
    ).toEqual([])
  })

  it('artifact add replaces same-path entries; deferred add/remove; persists across reload', async () => {
    const { svc, store, deps } = await harness()
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.panelApply(svc.reports.store.serverWriter, w.id, {
      op: 'artifact-add',
      path: 'shots/a.png',
      title: 'v1',
    })
    const re = await svc.crud.panelApply(svc.reports.store.serverWriter, w.id, {
      op: 'artifact-add',
      path: 'shots/a.png',
      title: 'v2',
    })
    expect(re.panel?.artifacts).toHaveLength(1)
    expect(re.panel?.artifacts[0]?.title).toBe('v2')
    await svc.crud.panelApply(svc.reports.store.serverWriter, w.id, {
      op: 'deferred-add',
      text: 'dark mode later',
    })
    const wire = await svc.crud.panelApply(svc.reports.store.serverWriter, w.id, {
      op: 'deferred-remove',
      index: 1,
    })
    expect(wire.panel?.deferred).toEqual([])
    // reload from the same store: panel round-trips through the DB
    const svc2 = await IssueService.create(deps)
    expect((await svc2.reports.get(w.id))?.panel?.artifacts[0]?.title).toBe('v2')
    expect((await store.issues.panel.read(w.id)).artifacts).toMatchObject([
      { path: 'shots/a.png', title: 'v2' },
    ])
  })

  it('no panel published → wire has no panel field', async () => {
    const { svc } = await harness()
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    expect(w.panel).toBeUndefined()
  })
})

describe('IssueService panelArtifactAdd/Remove (permanent snapshots)', () => {
  async function artifactHarness() {
    const sessions = [sess('/wt')]
    const h = await harness(sessions)
    let n = 0
    const snapshot = vi.fn(async (o: { sourcePath: string }) => ({
      artifactId: asArtifactId(`art${++n}`),
      entry: o.sourcePath.split('/').pop() as string,
      files: [{ path: o.sourcePath.split('/').pop() as string, size: 3 }],
      sourcePaths: [o.sourcePath],
    }))
    const remove = vi.fn(async () => {})
    // Stands in for the on-disk snapshot dir: keyed by the same
    // (artifactId, relpath) pair `IssueArtifactStore.readStream` resolves.
    const stored = new Map<string, { bytes: Buffer; contentType: string }>()
    const readStream = vi.fn(async (_issueId: IssueId, artifactId: string, relPath: string) =>
      streamedMember(stored.get(`${artifactId}/${relPath}`)),
    )
    const repoOp = vi.fn(async (op: string) =>
      op === 'lsFiles'
        ? { ok: true, output: 'shots/a.png\0a.png\0b.png\0' }
        : { ok: true, output: '' },
    )
    h.deps.repoOp = repoOp as typeof h.deps.repoOp
    h.deps.artifacts = {
      snapshot,
      upload: vi.fn(async (o: { filename: string; dataBase64: string }) => ({
        artifactId: asArtifactId(`art${++n}`),
        entry: o.filename,
        files: [{ path: o.filename, size: Buffer.from(o.dataBase64, 'base64').length }],
      })),
      readStream,
      remove,
      removeIssue: vi.fn(async () => {}),
    }
    const svc = await IssueService.create(h.deps)
    return { ...h, svc, snapshot, remove, readStream, stored, repoOp, sessions }
  }

  it('add snapshots from the issue worktree and stores artifactId/entry/files', async () => {
    const { svc, snapshot, store } = await artifactHarness()
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, w.id, { worktreePath: '/wt/issue-1' })
    const wire = await svc.crud.panelArtifactAdd(svc.reports.store.serverWriter, w.id, {
      path: 'shots/a.png',
      title: 'Shot',
    })
    expect(snapshot).toHaveBeenCalledWith({
      issueId: w.id,
      root: '/wt/issue-1',
      sourcePath: 'shots/a.png',
      machineId: store.hostMachine!.id,
    })
    const a = wire.panel?.artifacts[0]
    expect(a).toMatchObject({
      path: 'shots/a.png',
      title: 'Shot',
      artifactId: 'art1',
      entry: 'a.png',
      files: [{ path: 'a.png', size: 3 }],
    })
  })

  it.each([
    '/wt/issue-1',
    'C:\\wt\\issue-1',
  ])('machine paths: artifact containment and review under %s', async (root) => {
    const { svc, snapshot } = await artifactHarness()
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, w.id, { worktreePath: root })
    const full = root + (root.startsWith('C:') ? '\\\\shots\\a.png' : '/shots/a.png')
    const wire = await svc.crud.panelArtifactAdd(svc.reports.store.serverWriter, w.id, {
      path: full,
    })
    expect(wire.panel?.artifacts[0]?.path).toBe('shots/a.png')
    expect(snapshot).toHaveBeenCalledWith(
      expect.objectContaining({ root, sourcePath: 'shots/a.png' }),
    )
    await expect(
      svc.crud.panelArtifactAdd(svc.reports.store.serverWriter, w.id, {
        path: root.startsWith('C:') ? 'D:\\shots\\a.png' : '/elsewhere/a.png',
      }),
    ).rejects.toThrow('outside the owning')
    await expect(
      svc.crud.panelArtifactAdd(svc.reports.store.serverWriter, w.id, {
        path: root.startsWith('C:') ? '..\\a.png' : '../a.png',
      }),
    ).rejects.toThrow('outside the owning')
    await expect(
      svc.crud.update(svc.reports.store.serverWriter, w.id, { stage: 'review' }),
    ).resolves.toBeTruthy()
  })

  it.each([
    'C:/shot.png',
    String.raw`\a\b.png`,
    String.raw`\\a\b.png`,
  ])('machine paths: accepts POSIX evidence named %s', async (path) => {
    const { svc, snapshot, sessions } = await artifactHarness()
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, w.id, { worktreePath: '/wt' })
    const wire = await svc.crud.panelArtifactAdd(svc.reports.store.serverWriter, w.id, { path })
    expect(wire.panel?.artifacts[0]?.path).toBe(path)
    expect(snapshot).toHaveBeenCalledWith(
      expect.objectContaining({ root: '/wt', sourcePath: path }),
    )
    sessions[0]!.issueId = w.id
    await expect(
      svc.crud.panelArtifactAdd(
        svc.reports.store.serverWriter,
        w.id,
        { path, terminalEvidence: true, sourceRoot: '/wt' },
        { actorSessionId: asSessionId('/wt') },
      ),
    ).resolves.toBeTruthy()
  })

  it('re-add replaces in place under a NEW artifactId and deletes the old dir after commit', async () => {
    const { svc, remove } = await artifactHarness()
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, w.id, { worktreePath: '/wt/issue-1' })
    await svc.crud.panelArtifactAdd(svc.reports.store.serverWriter, w.id, { path: 'a.png' })
    await svc.crud.panelArtifactAdd(svc.reports.store.serverWriter, w.id, { path: 'b.png' })
    const wire = await svc.crud.panelArtifactAdd(svc.reports.store.serverWriter, w.id, {
      path: 'a.png',
      title: 'v2',
    })
    expect(wire.panel?.artifacts.map((x) => x.path)).toEqual(['a.png', 'b.png']) // position stable
    expect(wire.panel?.artifacts[0]?.artifactId).toBe('art3')
    expect(remove).toHaveBeenCalledWith(w.id, 'art1')
  })

  it('re-add without --title keeps the existing title; a new title wins', async () => {
    const { svc } = await artifactHarness()
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, w.id, { worktreePath: '/wt/issue-1' })
    await svc.crud.panelArtifactAdd(svc.reports.store.serverWriter, w.id, {
      path: 'a.png',
      title: 'Mock v1',
    })
    const kept = await svc.crud.panelArtifactAdd(svc.reports.store.serverWriter, w.id, {
      path: 'a.png',
    })
    expect(kept.panel?.artifacts[0]?.title).toBe('Mock v1')
    const renamed = await svc.crud.panelArtifactAdd(svc.reports.store.serverWriter, w.id, {
      path: 'a.png',
      title: 'Mock v2',
    })
    expect(renamed.panel?.artifacts[0]?.title).toBe('Mock v2')
  })

  it('a failed pull errors the op with nothing half-registered', async () => {
    const { svc, snapshot } = await artifactHarness()
    snapshot.mockRejectedValueOnce(new Error('cannot read /wt/gone.png: not found'))
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, w.id, { worktreePath: '/wt/issue-1' })
    await expect(
      svc.crud.panelArtifactAdd(svc.reports.store.serverWriter, w.id, { path: 'gone.png' }),
    ).rejects.toThrow(/gone\.png/)
    expect((await svc.reports.get(w.id))?.panel?.artifacts ?? []).toEqual([])
  })

  it('refuses evidence when the owning issue has no worktree', async () => {
    const { svc, snapshot } = await artifactHarness()
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await expect(
      svc.crud.panelArtifactAdd(
        svc.reports.store.serverWriter,
        w.id,
        { path: 'a.png' },
        { actorSessionId: asSessionId('/wt') },
      ),
    ).rejects.toThrow(/no owning worktree/)
    expect(snapshot).not.toHaveBeenCalled()
  })

  it('refuses absolute and traversal paths outside the owning issue worktree', async () => {
    const { svc, snapshot } = await artifactHarness()
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, w.id, { worktreePath: '/wt/issue-1' })
    await expect(
      svc.crud.panelArtifactAdd(svc.reports.store.serverWriter, w.id, {
        path: '/wt/elsewhere/a.png',
      }),
    ).rejects.toThrow(/outside the owning issue worktree.*--terminal-evidence/)
    await expect(
      svc.crud.panelArtifactAdd(svc.reports.store.serverWriter, w.id, { path: '../a.png' }),
    ).rejects.toThrow(/outside the owning issue worktree.*--terminal-evidence/)
    expect(snapshot).not.toHaveBeenCalled()
  })

  it('accepts an acknowledged raster screenshot from the attached session checkout', async () => {
    const { svc, snapshot, sessions } = await artifactHarness()
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    sessions[0]!.issueId = w.id
    sessions[0]!.machineId = asMachineId('machine-under-test')
    await svc.crud.update(svc.reports.store.serverWriter, w.id, {
      worktreePath: '/wt/issue-1',
      machineId: asMachineId('machine-under-test'),
    })
    const wire = await svc.crud.panelArtifactAdd(
      svc.reports.store.serverWriter,
      w.id,
      {
        path: 'artifacts/POD-2602/resume-before.png',
        terminalEvidence: true,
        sourceRoot: '/home/mgw/review-2602',
      },
      { actorSessionId: asSessionId('/wt') },
    )
    expect(snapshot).toHaveBeenCalledWith({
      issueId: w.id,
      root: '/home/mgw/review-2602',
      machineId: asMachineId('machine-under-test'),
      sourcePath: 'artifacts/POD-2602/resume-before.png',
    })
    expect(wire.panel?.artifacts[0]).toMatchObject({
      path: 'artifacts/POD-2602/resume-before.png',
      sourceKind: 'terminal-evidence',
      artifactId: 'art1',
    })

    // The review checkout may be gone by the time the issue reaches review;
    // the permanent snapshot remains the durable proof.
    expect(
      (
        await svc.crud.update(svc.reports.store.serverWriter, w.id, {
          worktreePath: null,
          stage: 'review',
        })
      ).stage,
    ).toBe('review')
  })

  it('refuses terminal text and scrollback, with a sanctioned next step', async () => {
    const { svc, snapshot, sessions } = await artifactHarness()
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    sessions[0]!.issueId = w.id
    await expect(
      svc.crud.panelArtifactAdd(
        svc.reports.store.serverWriter,
        w.id,
        { path: 'artifacts/stty-size.txt', terminalEvidence: true, sourceRoot: '/review' },
        { actorSessionId: asSessionId('/wt') },
      ),
    ).rejects.toThrow(
      /raster image files only.*raw terminal text and scrollback.*--terminal-evidence/,
    )
    expect(snapshot).not.toHaveBeenCalled()
  })

  it('rejects non-image members discovered inside a terminal-evidence bundle', async () => {
    const { svc, snapshot, remove, sessions } = await artifactHarness()
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    sessions[0]!.issueId = w.id
    snapshot.mockResolvedValueOnce({
      artifactId: asArtifactId('art-dir'),
      entry: 'stty-size.txt',
      files: [{ path: 'stty-size.txt', size: 3 }],
      sourcePaths: ['screenshots.png/stty-size.txt'],
    })
    await expect(
      svc.crud.panelArtifactAdd(
        svc.reports.store.serverWriter,
        w.id,
        { path: 'screenshots.png', terminalEvidence: true, sourceRoot: '/review' },
        { actorSessionId: asSessionId('/wt') },
      ),
    ).rejects.toThrow(/raster image files only.*raw terminal text and scrollback/)
    expect(remove).toHaveBeenCalledWith(w.id, 'art-dir')
    expect((await svc.reports.get(w.id))?.panel?.artifacts ?? []).toEqual([])
  })

  it('requires the invoking session to belong to the issue and its machine when pinned', async () => {
    const { svc, snapshot, sessions } = await artifactHarness()
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, w.id, {
      worktreePath: '/wt/issue-1',
      machineId: asMachineId('issue-machine'),
    })
    sessions[0]!.machineId = asMachineId('other-machine')
    await expect(
      svc.crud.panelArtifactAdd(
        svc.reports.store.serverWriter,
        w.id,
        { path: 'shot.png', terminalEvidence: true, sourceRoot: '/review' },
        { actorSessionId: asSessionId('/wt') },
      ),
    ).rejects.toThrow(/belonging to issue/)

    sessions[0]!.issueId = w.id
    await expect(
      svc.crud.panelArtifactAdd(
        svc.reports.store.serverWriter,
        w.id,
        { path: 'shot.png', terminalEvidence: true, sourceRoot: '/review' },
        { actorSessionId: asSessionId('/wt') },
      ),
    ).rejects.toThrow(/same machine/)
    expect(snapshot).not.toHaveBeenCalled()
  })

  it('lets uncommitted evidence through review — the store holds the bytes (POD-1284)', async () => {
    const { svc, repoOp } = await artifactHarness()
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, w.id, { worktreePath: '/wt/issue-1' })
    const added = await svc.crud.panelArtifactAdd(svc.reports.store.serverWriter, w.id, {
      path: 'evidence/review.md',
    })
    expect(added.panel?.artifacts[0]).toMatchObject({ path: 'evidence/review.md' })
    expect(added.panel?.artifacts[0]?.tracking).toBeUndefined()
    // No lsFiles probe: whether the source file is committed is not our business.
    expect(repoOp.mock.calls.every((c) => c[0] !== 'lsFiles')).toBe(true)
    expect(
      (
        await svc.crud.update(svc.reports.store.serverWriter, w.id, {
          worktreePath: null,
          stage: 'review',
        })
      ).stage,
    ).toBe('review')
  })

  it('lets old browser-uploaded references reach review without manufacturing a worktree', async () => {
    const { svc } = await artifactHarness()
    const issue = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Explain screenshot',
      startNow: false,
    })
    await svc.crud.panelArtifactUpload(svc.reports.store.serverWriter, issue.id, {
      id: 'old-draft-upload',
      filename: 'image.png',
      dataBase64: 'eA==',
    })
    expect(
      (await svc.crud.update(svc.reports.store.serverWriter, issue.id, { stage: 'review' })).stage,
    ).toBe('review')
  })

  it('blocks legacy outside-worktree artifacts before review', async () => {
    const { svc } = await artifactHarness()
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, w.id, { worktreePath: '/wt/issue-1' })
    await svc.crud.panelApply(svc.reports.store.serverWriter, w.id, {
      op: 'artifact-add',
      path: '/tmp/review.png',
    })
    await expect(
      svc.crud.update(svc.reports.store.serverWriter, w.id, { stage: 'review' }),
    ).rejects.toThrow(/outside the owning issue worktree/)
  })

  it('remove deletes the panel entry AND its store directory', async () => {
    const { svc, remove } = await artifactHarness()
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, w.id, { worktreePath: '/wt/issue-1' })
    await svc.crud.panelArtifactAdd(svc.reports.store.serverWriter, w.id, { path: 'a.png' })
    const wire = await svc.crud.panelArtifactRemove(svc.reports.store.serverWriter, w.id, 1)
    expect(wire.panel?.artifacts).toEqual([])
    expect(remove).toHaveBeenCalledWith(w.id, 'art1')
  })

  it('legacy path-only entries stay untouched by remove (no store delete call)', async () => {
    const { svc, remove } = await artifactHarness()
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.panelApply(svc.reports.store.serverWriter, w.id, {
      op: 'artifact-add',
      path: 'old.png',
    }) // legacy, no artifactId
    await svc.crud.panelArtifactRemove(svc.reports.store.serverWriter, w.id, 1)
    expect(remove).not.toHaveBeenCalled()
  })
})

describe('IssueService chat upload claims (POD-2148)', () => {
  const workers: Awaited<ReturnType<typeof uploadMoveTestWorker>>[] = []
  afterEach(async () => {
    for (const worker of workers.splice(0)) await worker.close(0)
  })
  async function claimHarness() {
    const base = mkdtempSync(join(tmpdir(), 'podium-chat-claim-'))
    const h = await harness([sess('/wt')])
    const artifacts = artifactStoreOnDisk(base, {
      readSlice: async () => ({ ok: false as const, error: 'no worktree reads here' }),
      listDir: async () => ({ ok: false, path: '', entries: [], error: 'not a directory' }),
    })
    const files = new LocalBlobStorage({ stateDir: base }).forWorkspace(SELF_HOSTED_WORKSPACE_ID)
    const pending = new PendingUploadStore({ files, records: h.deps.store.pendingUploads })
    h.deps.artifacts = artifacts
    h.deps.pendingUploads = pending
    const svc = await IssueService.create(h.deps)
    workers.push(await uploadMoveTestWorker(h.deps.store, new LocalBlobStorage({ stateDir: base })))
    const issue = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    const other = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Y',
      startNow: false,
    })
    const owner = firstAdminMemberId() as UserId
    const upload = await pending.put({
      ownerUserId: owner,
      filename: 'shot.png',
      mediaType: 'image/png',
      bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    })
    return { base, svc, issue, other, owner, upload, pending, files }
  }

  it('answers moving during a claim or release instead of reading a partial artifact', async () => {
    const { base, svc, issue, upload } = await claimHarness()
    try {
      const rows = svc.reports.store.deps.store.pendingUploads
      const artifactId = asArtifactId('moving1')
      await rows.beginClaim(upload.id, issue.id, artifactId)
      expect(await svc.crud.chatUploadBytes(issue.id, upload.id)).toBe('moving')
      await rows.finishClaim(upload.id, issue.id, artifactId)
      await rows.beginRelease(upload.id, issue.id, artifactId)
      expect(await svc.crud.chatUploadBytes(issue.id, upload.id)).toBe('moving')
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('delivers a permanent panel artifact after its pending row expires', async () => {
    const { base, svc, issue, owner, upload } = await claimHarness()
    try {
      await svc.crud.panelChatUploadClaim(svc.reports.store.serverWriter, issue.id, {
        uploadId: upload.id,
        ownerUserId: owner,
      })
      await svc.reports.store.deps.store.pendingUploads.delete(upload.id)
      expect(await svc.crud.chatUploadBytes(issue.id, upload.id)).toEqual(
        new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      )
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('moves the upload into the issue as a chat-upload artifact, once', async () => {
    const { base, svc, issue, owner, upload, pending } = await claimHarness()
    try {
      await Promise.all([
        svc.crud.panelChatUploadClaim(svc.reports.store.serverWriter, issue.id, {
          uploadId: upload.id,
          ownerUserId: owner,
        }),
        svc.crud.panelChatUploadClaim(svc.reports.store.serverWriter, issue.id, {
          uploadId: upload.id,
          ownerUserId: owner,
        }),
      ])
      // A replayed send claims nothing twice.
      await svc.crud.panelChatUploadClaim(svc.reports.store.serverWriter, issue.id, {
        uploadId: upload.id,
        ownerUserId: owner,
      })

      const artifacts = (await svc.reports.get(issue.id))?.panel?.artifacts ?? []
      expect(artifacts).toEqual([
        expect.objectContaining({
          path: `chat-uploads/${upload.id}/shot.png`,
          title: 'shot.png',
          entry: 'shot.png',
          chatUploadId: upload.id,
        }),
      ])
      expect(await pending.meta(upload.id)).toMatchObject({ claimed: { issueId: issue.id } })
      expect(readdirSync(join(base, 'artifacts', issue.id))).toHaveLength(1)
      // Copied, then the source deleted.
      expect(await pending.bytes(upload)).toBeUndefined()
      expect(await svc.crud.chatUploadOwner(issue.id, upload.id)).toBe(owner)
      expect(await svc.crud.chatUploadBytes(issue.id, upload.id)).toEqual(
        new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      )
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('a claim that crashed after its copy runs again to the same artifact key', async () => {
    const { base, svc, issue, owner, upload, pending, files } = await claimHarness()
    try {
      // The first run recorded the claim and copied, then died before deleting the
      // source or committing the panel entry.
      const artifactId = asArtifactId('chatcrash1')
      await recordUploadClaim(svc.reports.store.deps.store.pendingUploads, upload.id, {
        issueId: issue.id,
        artifactId,
      })
      await files.copy(
        pending.fileKey(upload),
        blobKey(`artifacts/${issue.id}/chatcrash1/shot.png`),
      )

      await svc.crud.panelChatUploadClaim(svc.reports.store.serverWriter, issue.id, {
        uploadId: upload.id,
        ownerUserId: owner,
      })
      const artifacts = (await svc.reports.get(issue.id))?.panel?.artifacts ?? []
      expect(artifacts).toEqual([expect.objectContaining({ artifactId, chatUploadId: upload.id })])
      expect(readdirSync(join(base, 'artifacts', issue.id))).toEqual(['chatcrash1'])
      expect(await pending.bytes(upload)).toBeUndefined()
      expect(await svc.crud.chatUploadBytes(issue.id, upload.id)).toEqual(
        new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      )
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('a failed launch relinquishes the claim: the file is copied back and can be claimed again', async () => {
    const { base, svc, issue, other, owner, upload, pending } = await claimHarness()
    try {
      await svc.crud.panelChatUploadClaim(svc.reports.store.serverWriter, issue.id, {
        uploadId: upload.id,
        ownerUserId: owner,
      })
      expect(await svc.crud.panelChatUploadRelease(issue.id)).toBe(true)
      expect(await pending.meta(upload.id)).not.toHaveProperty('claimed')
      expect(await pending.claimedBy(issue.id)).toEqual([])
      expect(await pending.bytes(upload)).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))
      // The emptied artifact directories go with the copy's delete.
      expect(existsSync(join(base, 'artifacts', issue.id))).toBe(false)
      // A second release finds nothing to return.
      expect(await svc.crud.panelChatUploadRelease(issue.id)).toBe(true)
      // The same ref is claimable again, by another task too.
      await svc.crud.panelChatUploadClaim(svc.reports.store.serverWriter, other.id, {
        uploadId: upload.id,
        ownerUserId: owner,
      })
      expect(await pending.meta(upload.id)).toMatchObject({ claimed: { issueId: other.id } })
      expect(await svc.crud.chatUploadBytes(other.id, upload.id)).toEqual(
        new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      )
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('refuses a claim when another task recorded its claim first', async () => {
    const { base, svc, issue, other, owner, upload, pending } = await claimHarness()
    try {
      await recordUploadClaim(svc.reports.store.deps.store.pendingUploads, upload.id, {
        issueId: other.id,
        artifactId: asArtifactId('elsewhere'),
      })
      await expect(
        svc.crud.panelChatUploadClaim(svc.reports.store.serverWriter, issue.id, {
          uploadId: upload.id,
          ownerUserId: owner,
        }),
      ).rejects.toThrow('already sent with another task')
      expect(await pending.bytes(upload)).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('refuses another reader of the issue reusing a claimed id, claimed or in flight', async () => {
    const { base, svc, issue, owner, upload } = await claimHarness()
    const reader = asUserId('user:reader')
    try {
      const mine = svc.crud.panelChatUploadClaim(svc.reports.store.serverWriter, issue.id, {
        uploadId: upload.id,
        ownerUserId: owner,
      })
      await expect(
        svc.crud.panelChatUploadClaim(svc.reports.store.serverWriter, issue.id, {
          uploadId: upload.id,
          ownerUserId: reader,
        }),
      ).rejects.toThrow('no longer available')
      await mine
      await expect(
        svc.crud.panelChatUploadClaim(svc.reports.store.serverWriter, issue.id, {
          uploadId: upload.id,
          ownerUserId: reader,
        }),
      ).rejects.toThrow('no longer available')
      const artifacts = (await svc.reports.get(issue.id))?.panel?.artifacts ?? []
      expect(artifacts).toEqual([expect.objectContaining({ chatUploadOwner: owner })])
      // The uploader's own replay is still the claim already made.
      await svc.crud.panelChatUploadClaim(svc.reports.store.serverWriter, issue.id, {
        uploadId: upload.id,
        ownerUserId: owner,
      })
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('refuses someone else’s upload, an upload sent with another issue, and an unknown id', async () => {
    const { base, svc, issue, other, owner, upload } = await claimHarness()
    try {
      await expect(
        svc.crud.panelChatUploadClaim(svc.reports.store.serverWriter, issue.id, {
          uploadId: upload.id,
          ownerUserId: asUserId('user:mallory'),
        }),
      ).rejects.toThrow('no longer available')
      await svc.crud.panelChatUploadClaim(svc.reports.store.serverWriter, issue.id, {
        uploadId: upload.id,
        ownerUserId: owner,
      })
      await expect(
        svc.crud.panelChatUploadClaim(svc.reports.store.serverWriter, other.id, {
          uploadId: upload.id,
          ownerUserId: owner,
        }),
      ).rejects.toThrow('already sent with another task')
      await expect(
        svc.crud.panelChatUploadClaim(svc.reports.store.serverWriter, issue.id, {
          uploadId: '00000000-0000-4000-8000-000000000000',
          ownerUserId: owner,
        }),
      ).rejects.toThrow('no longer available')
      expect(await svc.crud.chatUploadOwner(other.id, upload.id)).toBeUndefined()
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})

describe('IssueService panelArtifactRead (reading a snapshot back — POD-1999)', () => {
  async function readHarness() {
    const h = await harness([sess('/wt')])
    let n = 0
    const snapshot = vi.fn(async (o: { sourcePath: string; extraPaths?: string[] }) => {
      const files = [o.sourcePath, ...(o.extraPaths ?? [])].map((p) => ({
        path: p.split('/').pop() as string,
        size: 3,
      }))
      return { artifactId: asArtifactId(`art${++n}`), entry: files[0]?.path as string, files }
    })
    const stored = new Map<string, { bytes: Buffer; contentType: string }>()
    const readStream = vi.fn(async (_issueId: IssueId, artifactId: string, relPath: string) =>
      streamedMember(stored.get(`${artifactId}/${relPath}`)),
    )
    h.deps.artifacts = {
      snapshot,
      upload: vi.fn(async (o: { filename: string; dataBase64: string }) => ({
        artifactId: asArtifactId(`art${++n}`),
        entry: o.filename,
        files: [{ path: o.filename, size: Buffer.from(o.dataBase64, 'base64').length }],
      })),
      readStream,
      remove: vi.fn(async () => {}),
      removeIssue: vi.fn(async () => {}),
    }
    const svc = await IssueService.create(h.deps)
    const issue = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, issue.id, { worktreePath: '/wt/issue-1' })
    return { svc, issue, stored, readStream, snapshot }
  }

  const text = (s: string, contentType = 'text/markdown; charset=utf-8') => ({
    bytes: Buffer.from(s, 'utf8'),
    contentType,
  })

  it('answers the entry file by 1-based index, with its content type, size and URL', async () => {
    const { svc, issue, stored } = await readHarness()
    await svc.crud.panelArtifactAdd(svc.reports.store.serverWriter, issue.id, {
      path: 'docs/plan.md',
      title: 'Plan',
    })
    stored.set('art1/plan.md', text('# the plan'))
    const got = await svc.crud.panelArtifactRead(issue.id, { index: 1 })
    expect(Buffer.from(got.dataBase64, 'base64').toString('utf8')).toBe('# the plan')
    expect(got).toMatchObject({
      index: 1,
      path: 'docs/plan.md',
      title: 'Plan',
      file: 'plan.md',
      contentType: 'text/markdown; charset=utf-8',
      size: 10,
      url: `/files/artifact/${issue.id}/art1/plan.md`,
    })
  })

  it('selects the same entry by its source path', async () => {
    const { svc, issue, stored } = await readHarness()
    await svc.crud.panelArtifactAdd(svc.reports.store.serverWriter, issue.id, { path: 'a.md' })
    await svc.crud.panelArtifactAdd(svc.reports.store.serverWriter, issue.id, { path: 'docs/b.md' })
    stored.set('art2/b.md', text('second'))
    const got = await svc.crud.panelArtifactRead(issue.id, { path: 'docs/b.md' })
    expect(got.index).toBe(2)
    expect(Buffer.from(got.dataBase64, 'base64').toString('utf8')).toBe('second')
  })

  /** The point of the permanent store: the read must not depend on the source. */
  it('still answers after the issue loses its worktree (nothing is pulled from the source)', async () => {
    const { svc, issue, stored, snapshot } = await readHarness()
    await svc.crud.panelArtifactAdd(svc.reports.store.serverWriter, issue.id, { path: 'plan.md' })
    stored.set('art1/plan.md', text('durable'))
    await svc.crud.update(svc.reports.store.serverWriter, issue.id, { worktreePath: null })
    snapshot.mockClear()
    const got = await svc.crud.panelArtifactRead(issue.id, { index: 1 })
    expect(Buffer.from(got.dataBase64, 'base64').toString('utf8')).toBe('durable')
    expect(snapshot).not.toHaveBeenCalled()
  })

  it('reads one member of a bundle with `file`, and names the bundle when it is missing', async () => {
    const { svc, issue, stored } = await readHarness()
    await svc.crud.panelArtifactAdd(svc.reports.store.serverWriter, issue.id, {
      path: 'index.html',
      extraPaths: ['app.css'],
    })
    stored.set('art1/app.css', text('body{}', 'text/css; charset=utf-8'))
    const got = await svc.crud.panelArtifactRead(issue.id, { index: 1, file: 'app.css' })
    expect(got.file).toBe('app.css')
    expect(got.entry).toBe('index.html')
    await expect(
      svc.crud.panelArtifactRead(issue.id, { index: 1, file: 'nope.css' }),
    ).rejects.toThrow(/bundle holds: index\.html, app\.css/)
  })

  it('a legacy path-only entry says to re-add it rather than reporting a missing file', async () => {
    const { svc, issue } = await readHarness()
    await svc.crud.panelApply(svc.reports.store.serverWriter, issue.id, {
      op: 'artifact-add',
      path: 'old.png',
    })
    await expect(svc.crud.panelArtifactRead(issue.id, { index: 1 })).rejects.toThrow(
      /has no stored snapshot/,
    )
  })

  it('refuses an index or path that names no artifact, and an unselected read', async () => {
    const { svc, issue, stored } = await readHarness()
    await svc.crud.panelArtifactAdd(svc.reports.store.serverWriter, issue.id, { path: 'a.md' })
    stored.set('art1/a.md', text('a'))
    await expect(svc.crud.panelArtifactRead(issue.id, { index: 2 })).rejects.toThrow(
      /no artifact 2 \(issue has 1\)/,
    )
    await expect(svc.crud.panelArtifactRead(issue.id, { path: 'nope.md' })).rejects.toThrow(
      /no artifact with path nope\.md/,
    )
    await expect(svc.crud.panelArtifactRead(issue.id, {})).rejects.toThrow(/an index or a path/)
  })

  it('an issue with no artifacts says so', async () => {
    const { svc, issue } = await readHarness()
    await expect(svc.crud.panelArtifactRead(issue.id, { index: 1 })).rejects.toThrow(/no artifacts/)
  })

  /**
   * THE ONE TEST WITH NO FAKE STORE: a real `IssueArtifactStore` over a
   * real directory, snapshotting real bytes pulled through a stub daemon RPC and
   * reading them back out. The fakes above pin the command's decisions; this
   * pins that the bytes a snapshot WRITES are the bytes a read RETURNS — the
   * pair could agree in a Map and still disagree on disk (relpath layout,
   * base64 fidelity, content type by extension).
   */
  it('round-trips real bytes through the real snapshot store, binary intact', async () => {
    const base = mkdtempSync(join(tmpdir(), 'podium-artifact-roundtrip-'))
    try {
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00, 0xfe])
      const rpc = {
        // The daemon's file surface, stubbed to answer for one source file.
        readSlice: async (target: { path: string }) =>
          target.path === '/wt/issue-1/shots/a.png'
            ? { ok: true as const, bytes: png, size: png.length, contentType: 'image/png' }
            : { ok: false as const, error: `no such file ${target.path}` },
        listDir: async () => ({ ok: false, path: '', entries: [], error: 'not a directory' }),
      }
      const h = await harness([sess('/wt')])
      h.deps.artifacts = artifactStoreOnDisk(base, rpc)
      const svc = await IssueService.create(h.deps)
      const issue = await svc.crud.create(svc.reports.store.serverWriter, {
        repoPath: '/r',
        title: 'X',
        startNow: false,
      })
      await svc.crud.update(svc.reports.store.serverWriter, issue.id, {
        worktreePath: '/wt/issue-1',
      })
      await svc.crud.panelArtifactAdd(svc.reports.store.serverWriter, issue.id, {
        path: 'shots/a.png',
        title: 'Shot',
      })

      const got = await svc.crud.panelArtifactRead(issue.id, { index: 1 })
      expect(Buffer.from(got.dataBase64, 'base64').equals(png)).toBe(true)
      expect(got.contentType).toBe('image/png')
      expect(got.size).toBe(png.length)
      expect(got.url).toBe(`/files/artifact/${issue.id}/${got.artifactId}/a.png`)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  /** Past the cap the answer is the streaming URL, not a truncated body. */
  it('refuses a file over the command-read cap and names the URL that streams it', async () => {
    const { svc, issue, stored } = await readHarness()
    await svc.crud.panelArtifactAdd(svc.reports.store.serverWriter, issue.id, { path: 'big.mp4' })
    stored.set('art1/big.mp4', {
      bytes: Buffer.alloc(ARTIFACT_READ_CAP_BYTES + 1),
      contentType: 'video/mp4',
    })
    await expect(svc.crud.panelArtifactRead(issue.id, { index: 1 })).rejects.toThrow(
      new RegExp(`/files/artifact/${issue.id}/art1/big\\.mp4`),
    )
  })
})

describe('IssueService setState (agent-posted current state → activityNotes)', () => {
  it('writes activityNotes + notesUpdatedAt and broadcasts', async () => {
    const { svc } = await harness()
    const w = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    const wire = await svc.crud.setState(
      svc.reports.store.serverWriter,
      w.id,
      'halfway there; blocked on review',
    )
    expect(wire.activityNotes).toBe('halfway there; blocked on review')
    expect(wire.notesUpdatedAt).toBe('2026-06-30T00:00:00.000Z')
    expect((await svc.reports.get(`#${w.seq}`))?.activityNotes).toContain('halfway')
  })
})

describe('IssueService agent mail (#103)', () => {
  it('mailInbox is read-on-list: returns wasUnread, subsequent lists are read', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    await seedMailboxRow(store, a.id, 'operator', 'one')
    const first = await svc.commentsMail.mailInbox(svc.reports.store.serverWriter, a.id)
    expect(first).toHaveLength(1)
    expect(first[0]).toMatchObject({ wasUnread: true, status: 'read', body: 'one' })
    expect(await svc.commentsMail.mailPending(a.id)).toMatchObject({ unread: 0 })
    const second = await svc.commentsMail.mailInbox(svc.reports.store.serverWriter, a.id)
    expect(second[0]).toMatchObject({ wasUnread: false, status: 'read' })
  })

  it('mailClaim: first wins, second reports claimed=false with the winning message', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    const m = await seedMailboxRow(store, a.id, 'operator', 'act on this')
    const r1 = await svc.commentsMail.mailClaim(svc.reports.store.serverWriter, m.id, 'issue:#5')
    expect(r1.claimed).toBe(true)
    expect(r1.message).toMatchObject({ status: 'claimed', claimedBy: 'issue:#5' })
    const r2 = await svc.commentsMail.mailClaim(svc.reports.store.serverWriter, m.id, 'issue:#6')
    expect(r2.claimed).toBe(false)
    expect(r2.message.claimedBy).toBe('issue:#5')
    await expect(
      svc.commentsMail.mailClaim(svc.reports.store.serverWriter, 'msg_nope', 'x'),
    ).rejects.toThrow(/unknown mail message/)
  })

  it('prime (bound) surfaces the unread mail count', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    expect(await svc.reports.prime({ boundIssueId: a.id })).not.toContain('unread mail')
    await seedMailboxRow(store, a.id, 'operator', 'x')
    await seedMailboxRow(store, a.id, 'operator', 'y')
    // Behavioral: the unread count surfaces and points at the mail inbox command
    // (exact sentence pin relaxed, POD-619).
    const primed = await svc.reports.prime({ boundIssueId: a.id })
    expect(primed).toContain('2 unread mail')
    expect(primed).toContain('mail inbox')
  })

  // ---- CONTEXT-AWARE mailPending [POD-909 / design §10] ----
  // The "run mail inbox" nag must count only messages not yet in the agent's
  // context. status='delivered' = transcript echo = already seen.

  function substrateRow(issueId: IssueId, id: string, status: 'queued' | 'delivered' | 'read') {
    return {
      id,
      threadId: asThreadId(id),
      inReplyTo: null,
      fromKind: 'agent' as const,
      fromSession: asSessionId('sX'),
      fromIssue: asIssueId('iss_sender'),
      toKind: 'issue' as const,
      toId: issueId,
      kind: 'message' as const,
      urgency: 'next-turn' as const,
      lifecycle: 'wait' as const,
      body: `body-${id}`,
      expiresAt: null,
      createdAt: '2026-06-30T00:00:00.000Z',
      deliveryStatus: status === 'queued' ? ('stored' as const) : ('confirmed' as const),
      deliveredAt: status === 'delivered' || status === 'read' ? '2026-06-30T00:00:01.000Z' : null,
      deliveredTo: status === 'delivered' || status === 'read' ? asSessionId('s1') : null,
      readAt: status === 'read' ? '2026-06-30T00:00:02.000Z' : null,
      injectedAt: null,
      deadLetteredAt: null,
      ackedBy: null,
      hop: 0,
      clampedFrom: null,
      remindedAt: null,
      factKey: null,
      factTarget: null,
      expectsResponse: false,
    }
  }

  it('mailPending excludes a message already delivered as a transcript turn', async () => {
    // Dual-write + deliver on substrate WITHOUT clearing the legacy mirror —
    // the desync that resurrects "You have N message(s)… run mail inbox".
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    const id = 'msg_delivered_turn'
    await store.issues.addIssueMessage({
      id,
      issueId: a.id,
      fromAuthor: 'agent',
      body: 'already in your context',
      createdAt: '2026-06-30T00:00:00.000Z',
      status: 'unread',
      claimedBy: null,
      claimedAt: null,
    })
    await seedMessage(store.messages, substrateRow(a.id, id, 'delivered'))
    // Substrate no longer pending; legacy still unread — old Math.max would nag.
    expect(await store.messages.countPending({ kind: 'issue', id: a.id })).toBe(0)
    expect(await store.issues.countUnreadIssueMessages(a.id)).toBe(1)
    expect(await svc.commentsMail.mailPending(a.id)).toMatchObject({ unread: 0, senders: [] })
    // Prime uses the same predicate.
    expect(await svc.reports.prime({ boundIssueId: a.id })).not.toContain('unread mail')
  })

  it('mailPending still counts a queued/held message never surfaced in the transcript', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    const id = 'msg_queued_unseen'
    await store.issues.addIssueMessage({
      id,
      issueId: a.id,
      fromAuthor: 'agent',
      body: 'you have not seen this',
      createdAt: '2026-06-30T00:00:00.000Z',
      status: 'unread',
      claimedBy: null,
      claimedAt: null,
    })
    await seedMessage(store.messages, substrateRow(a.id, id, 'queued'))
    expect(await svc.commentsMail.mailPending(a.id)).toMatchObject({ unread: 1 })
    expect(await svc.reports.prime({ boundIssueId: a.id })).toContain('1 unread mail')
  })

  it('mailPending counts every queued substrate row beyond the listing page cap', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    for (let i = 0; i < 201; i += 1) {
      const id = `msg_queued_${String(i).padStart(3, '0')}`
      await seedMessage(store.messages, substrateRow(a.id, id, 'queued'))
    }

    expect((await svc.commentsMail.mailPending(a.id)).unread).toBe(201)
  })

  it('mailPending includes a sender whose only queued row is number 201', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    for (let i = 0; i < 200; i += 1) {
      await seedMessage(store.messages, {
        ...substrateRow(a.id, `msg_head_${String(i).padStart(3, '0')}`, 'queued'),
        fromIssue: asIssueId('iss_head_sender'),
      })
    }
    await seedMessage(store.messages, {
      ...substrateRow(a.id, 'msg_tail_200', 'queued'),
      fromIssue: asIssueId('iss_tail_sender'),
      createdAt: '2026-06-30T00:00:01.000Z',
    })

    expect(await svc.commentsMail.mailPending(a.id)).toEqual({
      unread: 201,
      senders: ['iss_head_sender', 'iss_tail_sender'],
    })
  })

  it('mailPending pure-legacy unread (no substrate twin) still nags', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    await seedMailboxRow(store, a.id, 'operator', 'pre-substrate path')
    expect(await svc.commentsMail.mailPending(a.id)).toMatchObject({ unread: 1 })
  })

  it('mailPending drops the count after inbox read / dismiss-equivalent clear', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    const id = 'msg_then_read'
    await store.issues.addIssueMessage({
      id,
      issueId: a.id,
      fromAuthor: 'agent',
      body: 'read me',
      createdAt: '2026-06-30T00:00:00.000Z',
      status: 'unread',
      claimedBy: null,
      claimedAt: null,
    })
    await seedMessage(store.messages, substrateRow(a.id, id, 'queued'))
    expect((await svc.commentsMail.mailPending(a.id)).unread).toBe(1)
    // Slice 2 clear path: inbox pull consumes both surfaces.
    await svc.commentsMail.mailInbox(svc.reports.store.serverWriter, a.id)
    expect(await svc.commentsMail.mailPending(a.id)).toMatchObject({ unread: 0 })
  })

  // ---- PER-SESSION read state [POD-1379] ----
  // The mailbox is per ISSUE; the READ state must not be. Several agents work
  // one issue: one agent's inbox read must not consume a peer's unread status
  // (the message is not merely hidden — its unread status was destroyed for
  // everyone), and no session may be nagged about a message it sent itself.

  /** Dual-written mail (substrate row + legacy mirror), as a real send lands it. */
  async function seedIssueMail(
    store: SessionStore,
    issueId: IssueId,
    id: string,
    over: Partial<ReturnType<typeof substrateRow>> = {},
  ) {
    const row = { ...substrateRow(issueId, id, 'queued'), ...over }
    await store.issues.addIssueMessage({
      id,
      issueId,
      fromAuthor: 'agent',
      body: row.body,
      createdAt: row.createdAt,
      status: 'unread',
      claimedBy: null,
      // No `readAt` on the mirror row: POD-1379 moved read state off the message
      // and onto a per-(reader, message) row, which is what these cases pin.
      claimedAt: null,
    })
    await seedMessage(store.messages, row)
    return row
  }

  it('never nags a session about a message it sent itself', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    await seedIssueMail(store, a.id, 'msg_from_a', { fromSession: asSessionId('sA') })
    // Same notion of self the delivery side uses (attemptDelivery excludes
    // message.fromSession from the members it can target) [POD-1365].
    expect(
      (await svc.commentsMail.mailPending(a.id, { sessionId: asSessionId('sA') })).unread,
    ).toBe(0)
    expect(
      (await svc.commentsMail.mailPending(a.id, { sessionId: asSessionId('sB') })).unread,
    ).toBe(1)
  })

  it("a peer's inbox read leaves the other session's pending count intact", async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    await seedIssueMail(store, a.id, 'msg_for_b', { fromSession: asSessionId('sSender') })
    expect(
      (await svc.commentsMail.mailPending(a.id, { sessionId: asSessionId('sB') })).unread,
    ).toBe(1)
    // The MUTATING surface: session A opens the shared mailbox.
    await svc.commentsMail.mailInbox(svc.reports.store.serverWriter, a.id, {
      sessionId: asSessionId('sA'),
    })
    expect(
      (await svc.commentsMail.mailPending(a.id, { sessionId: asSessionId('sA') })).unread,
    ).toBe(0)
    expect(
      (await svc.commentsMail.mailPending(a.id, { sessionId: asSessionId('sB') })).unread,
    ).toBe(1)
  })

  it('the observed POD-1342 repro: A sends for B, is not nagged, and B keeps its mail', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    await seedIssueMail(store, a.id, 'msg_handoff', { fromSession: asSessionId('sA') })
    // A is never nagged about its own send…
    expect(
      (await svc.commentsMail.mailPending(a.id, { sessionId: asSessionId('sA') })).unread,
    ).toBe(0)
    // …and even when it opens the inbox anyway, B's handoff survives.
    const seenByA = await svc.commentsMail.mailInbox(svc.reports.store.serverWriter, a.id, {
      sessionId: asSessionId('sA'),
    })
    expect(seenByA.map((m) => m.body)).toEqual(['body-msg_handoff'])
    expect(
      (await svc.commentsMail.mailPending(a.id, { sessionId: asSessionId('sB') })).unread,
    ).toBe(1)
    const seenByB = await svc.commentsMail.mailInbox(svc.reports.store.serverWriter, a.id, {
      sessionId: asSessionId('sB'),
    })
    expect(seenByB[0]).toMatchObject({ wasUnread: true })
    expect(
      (await svc.commentsMail.mailPending(a.id, { sessionId: asSessionId('sB') })).unread,
    ).toBe(0)
  })

  // A PULL is a delivery to a KNOWN reader [POD-1420]. The ledger used to record
  // `delivered_to = NULL` for every inbox read, so a message the right agent read
  // was indistinguishable from one that reached nobody. That is not cosmetic: it
  // is the metric the delivery health of the whole mail system is judged on, and
  // it read as "three quarters of issue mail reached nobody" when the true
  // never-routed share was a small tail.
  it('an inbox pull records WHO read it in the delivery ledger, not NULL', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    await seedIssueMail(store, a.id, 'msg_pulled', { fromSession: asSessionId('sSender') })
    await svc.commentsMail.mailInbox(svc.reports.store.serverWriter, a.id, {
      sessionId: asSessionId('sReader'),
    })
    expect(await store.messages.getMessage('msg_pulled')).toMatchObject({
      deliveryStatus: 'confirmed',
      deliveredTo: 'sReader',
    })
  })

  it('a claim records the claimer in the delivery ledger', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    await seedIssueMail(store, a.id, 'msg_claimed', { fromSession: asSessionId('sSender') })
    await svc.commentsMail.mailClaim(svc.reports.store.serverWriter, 'msg_claimed', 'agent', {
      sessionId: asSessionId('sClaimer'),
    })
    expect(await store.messages.getMessage('msg_claimed')).toMatchObject({
      deliveredTo: 'sClaimer',
    })
  })

  // The observed POD-1365 probe row: PUSHED to a session at 14:44:17 (injected,
  // still `queued`), then a PEER opened its inbox 23s later. POD-1420 first
  // made the pull COALESCE-preserve the push target; POD-4680 (146f660b6)
  // narrowed it further: a peer's pull never advances the shared ledger, it
  // records only the reader's receipt — otherwise the ledger would claim
  // delivery to the push target that never read it and clear its pending.
  it('a pull does not erase the session a push already reached', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    await seedIssueMail(store, a.id, 'msg_pushed', { fromSession: asSessionId('sSender') })
    await store.messages.markDispatched(
      fixtureWriteScope(),
      'msg_pushed',
      asSessionId('sPushed'),
      '2026-08-02T14:44:17.283Z',
    )
    expect(await store.messages.getMessage('msg_pushed')).toMatchObject({
      deliveryStatus: 'dispatched',
      deliveredTo: 'sPushed',
    })
    // A peer opens the shared mailbox 23 seconds later. A peer's pull never
    // advances a row handed to another session [POD-4680]: it stays on its way
    // to sPushed, and the push target is never erased.
    await svc.commentsMail.mailInbox(svc.reports.store.serverWriter, a.id, {
      sessionId: asSessionId('sPeer'),
    })
    expect(await store.messages.getMessage('msg_pushed')).toMatchObject({
      deliveryStatus: 'dispatched',
      deliveredTo: 'sPushed',
    })
    // …and the peer's OWN receipt is still recorded, so preserving the push
    // target does not re-nag the session that just read it [POD-1379 interaction].
    expect(
      (await store.messages.readReceipts(asSessionId('sPeer'), ['msg_pushed'])).has('msg_pushed'),
    ).toBe(true)
    expect(
      (await svc.commentsMail.mailPending(a.id, { sessionId: asSessionId('sPeer') })).unread,
    ).toBe(0)
  })

  // An operator/UI peek carries no session. It must still advance the shared
  // ledger (it consumes the legacy unread status), but it has no reader to name.
  it('a readerless pull still leaves delivered_to NULL — nobody to name', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    await seedIssueMail(store, a.id, 'msg_peek', { fromSession: asSessionId('sSender') })
    await svc.commentsMail.mailInbox(svc.reports.store.serverWriter, a.id)
    expect(await store.messages.getMessage('msg_peek')).toMatchObject({ deliveredTo: null })
  })

  it('nags each session exactly once: a second read of my own inbox is quiet', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    await seedIssueMail(store, a.id, 'msg_once', { fromSession: asSessionId('sSender') })
    expect(
      (
        await svc.commentsMail.mailInbox(svc.reports.store.serverWriter, a.id, {
          sessionId: asSessionId('sB'),
        })
      )[0],
    ).toMatchObject({
      wasUnread: true,
    })
    expect(
      (
        await svc.commentsMail.mailInbox(svc.reports.store.serverWriter, a.id, {
          sessionId: asSessionId('sB'),
        })
      )[0],
    ).toMatchObject({
      wasUnread: false,
    })
    expect(
      (await svc.commentsMail.mailPending(a.id, { sessionId: asSessionId('sB') })).unread,
    ).toBe(0)
  })

  it('claiming retires the message for the claimer only — peers still get it once', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    await seedIssueMail(store, a.id, 'msg_claimed', { fromSession: asSessionId('sSender') })
    // Claim is the OPT-IN "I will act on this" signal; delivery must not depend
    // on it, so it retires the claimer's nag and nobody else's.
    expect(
      (
        await svc.commentsMail.mailClaim(
          svc.reports.store.serverWriter,
          'msg_claimed',
          'issue:#1',
          {
            sessionId: asSessionId('sA'),
          },
        )
      ).claimed,
    ).toBe(true)
    expect(
      (await svc.commentsMail.mailPending(a.id, { sessionId: asSessionId('sA') })).unread,
    ).toBe(0)
    expect(
      (await svc.commentsMail.mailPending(a.id, { sessionId: asSessionId('sB') })).unread,
    ).toBe(1)
  })

  it('a session that starts after mail was consumed does not inherit the backlog', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    await seedIssueMail(store, a.id, 'msg_history', { fromSession: asSessionId('sSender') })
    await svc.commentsMail.mailInbox(svc.reports.store.serverWriter, a.id, {
      sessionId: asSessionId('sOld'),
    })
    await seedRows(
      store,
      async () =>
        await seedSessionRow(store, fixtureWriteScope(), {
          id: asSessionId('sNew'),
          ownerUserId: firstAdminMemberId(),
          agentKind: 'claude-code',
          cwd: '/r',
          title: 'fresh agent',
          name: null,
          archived: false,
          workState: null,
          originKind: 'spawn',
          conversationId: null,
          resumeKind: null,
          resumeValue: null,
          status: 'live',
          exitCode: null,
          durableLabel: 'podium-sNew',
          // Started AFTER the message was sent and consumed.
          createdAt: '2026-06-30T01:00:00.000Z',
          lastActiveAt: '2026-06-30T01:00:00.000Z',
          lastOutputAt: null,
          lastInputAt: null,
          lastResumedAt: null,
          spawnedBy: null,
          machineId: asMachineId('m1'),
          headless: false,
          issueId: a.id,
        }),
    )
    expect(
      (await svc.commentsMail.mailPending(a.id, { sessionId: asSessionId('sNew') })).unread,
    ).toBe(0)
  })

  it('still HOLDS undelivered mail for a session that starts later', async () => {
    const { svc, store } = await harness()
    const a = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'A',
      startNow: false,
    })
    // Nobody was live when it was sent: it is still queued, so the next session
    // to arrive must be told about it even though it predates that session.
    await seedIssueMail(store, a.id, 'msg_held', { fromSession: asSessionId('sSender') })
    await seedRows(
      store,
      async () =>
        await seedSessionRow(store, fixtureWriteScope(), {
          id: asSessionId('sLate'),
          ownerUserId: firstAdminMemberId(),
          agentKind: 'claude-code',
          cwd: '/r',
          title: 'late agent',
          name: null,
          archived: false,
          workState: null,
          originKind: 'spawn',
          conversationId: null,
          resumeKind: null,
          resumeValue: null,
          status: 'live',
          exitCode: null,
          durableLabel: 'podium-sLate',
          createdAt: '2026-06-30T01:00:00.000Z',
          lastActiveAt: '2026-06-30T01:00:00.000Z',
          lastOutputAt: null,
          lastInputAt: null,
          lastResumedAt: null,
          spawnedBy: null,
          machineId: asMachineId('m1'),
          headless: false,
          issueId: a.id,
        }),
    )
    expect(
      (await svc.commentsMail.mailPending(a.id, { sessionId: asSessionId('sLate') })).unread,
    ).toBe(1)
  })
})

describe('IssueService surfaces daemon argv-hardening rejections (issue #81)', () => {
  it('action(pr) with a crafted leading-dash branch returns the readable unsafe-ref error', async () => {
    const { svc, deps } = await harness()
    const c = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'X',
      startNow: false,
    })
    await svc.gitWorkflow.start(c.id)
    // A tampered stored branch column. The mock mirrors the daemon: it builds
    // argv via the real repoOpCommand and returns builder errors as ok:false.
    await svc.crud.update(svc.reports.store.serverWriter, c.id, { branch: '-D' })
    ;(deps.repoOp as ReturnType<typeof vi.fn>).mockImplementation(async (op, _cwd, args) => {
      const cmd = repoOpCommand(op as never, args as never)
      return 'error' in cmd ? { ok: false, output: cmd.error } : { ok: true, output: '' }
    })
    const r = await svc.gitWorkflow.action(c.id, 'pr')
    expect(r.ok).toBe(false)
    expect(r.output).toBe("unsafe branch: must not start with '-' (got '-D')")
  })
})

/**
 * The tail archive cannot reach (POD-564).
 *
 * POD-567 gives the checkout back when a finished issue is ARCHIVED. This sweep
 * is for the work nobody archived — 37 such issues and ~97 done-stage worktrees
 * on the origin host — and for every SUB-ISSUE, which the archive sweep's
 * top-level-only scope excludes permanently.
 *
 * The janitor only proposes. Every clause is re-read here, and the two that
 * cannot be read from a row at all — a clean tree, an empty directory — are
 * re-read on disk by `releaseWorktreeIfIdle`, never cached.
 */
describe('worktree GC sweep for closed work (POD-564)', () => {
  const CLOSED_AT = '2026-06-30T00:00:00.000Z'
  const DUE = Date.parse(CLOSED_AT) + 15 * 24 * 3600_000

  const gcHarness = async (
    worktreeGc: { mode: 'off' | 'propose' | 'auto'; afterDays: number },
    sessions: SessionMeta[] = [],
  ) => {
    const h = await harness(sessions)
    h.deps.getSettings = async () => normalizeSettings({ worktreeGc })
    return { ...h, svc: await IssueService.create(h.deps) }
  }

  const closedIssueWithCheckout = async (
    h: { svc: IssueService },
    over: { title?: string; parentId?: IssueId; path?: string; machineId?: MachineId } = {},
  ) => {
    const created = await h.svc.crud.create(h.svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: over.title ?? 'Shipped',
      startNow: false,
      ...(over.parentId ? { parentId: over.parentId } : {}),
      ...(over.machineId ? { machineId: over.machineId } : {}),
    })
    await h.svc.crud.update(h.svc.reports.store.serverWriter, created.id, {
      worktreePath: over.path ?? `/r/.worktrees/${created.id}`,
      branch: `issue/${created.id}`,
    })
    await h.svc.crud.close(h.svc.reports.store.serverWriter, created.id)
    return created.id
  }

  const observationFor = async (
    h: { svc: IssueService },
    id: IssueId,
    mode: 'propose' | 'auto',
    afterDays = 14,
  ) => {
    const row = (await h.svc.reports.get(id))!
    return {
      issueId: id,
      worktreePath: row.worktreePath as string,
      stage: row.stage,
      closedReason: row.closedReason ?? null,
      closedAt: row.closedAt as string,
      deletedAt: null as null,
      mode,
      afterDays,
    }
  }

  it('under `propose` it records what it would free and leaves the disk alone', async () => {
    // The first run on the origin host is ~97 directories. It has to be
    // inspectable before it applies, which is the whole reason propose is the
    // default rather than auto.
    const h = await gcHarness({ mode: 'propose', afterDays: 14 })
    const ops = recordOps(h)
    const id = await closedIssueWithCheckout(h)

    const result = await h.svc.gitWorkflow.tryWorktreeGcObserved(
      await observationFor(h, id, 'propose'),
      DUE,
      systemPrincipal(SELF_HOSTED_WORKSPACE_ID, 'expiry'),
    )

    expect(result).toEqual({ outcome: 'proposed' })
    expect((await h.svc.reports.get(id))!.worktreePath).not.toBeNull()
    expect(ops.some((o) => o.op === 'worktreeRemove')).toBe(false)
    const proposed = await h.store.events.listEventsSince(0, {
      kinds: ['issue.worktree_gc_proposed'],
    })
    expect(proposed.length).toBe(1)
    expect(proposed[0]!.payload).toMatchObject({
      worktreePath: (await h.svc.reports.get(id))!.worktreePath,
    })
  })

  it('under `auto` it frees the checkout, keeps the branch, and never forces', async () => {
    const h = await gcHarness({ mode: 'auto', afterDays: 14 })
    const ops = recordOps(h)
    const id = await closedIssueWithCheckout(h)
    const path = (await h.svc.reports.get(id))!.worktreePath

    const result = await h.svc.gitWorkflow.tryWorktreeGcObserved(
      await observationFor(h, id, 'auto'),
      DUE,
      systemPrincipal(SELF_HOSTED_WORKSPACE_ID, 'expiry'),
    )

    expect(result).toEqual({ outcome: 'freed' })
    expect((await h.svc.reports.get(id))!.worktreePath).toBeNull()
    expect((await h.svc.reports.get(id))!.branch).toBe(`issue/${id}`)
    const remove = ops.find((o) => o.op === 'worktreeRemove')
    expect(remove?.args).toEqual({ path }) // NO force, ever
  })

  it('REFUSES a dirty tree and reports it, rather than discarding the work', async () => {
    const h = await gcHarness({ mode: 'auto', afterDays: 14 })
    recordOps(h, '## issue/x\n M src/unsaved.ts')
    const id = await closedIssueWithCheckout(h, { title: 'Half-finished' })

    const result = await h.svc.gitWorkflow.tryWorktreeGcObserved(
      await observationFor(h, id, 'auto'),
      DUE,
      systemPrincipal(SELF_HOSTED_WORKSPACE_ID, 'expiry'),
    )

    expect(result.outcome).toBe('refused')
    expect(result).toMatchObject({ reason: expect.stringContaining('unsaved.ts') })
    expect((await h.svc.reports.get(id))!.worktreePath).not.toBeNull()
    expect(
      (await h.store.events.listEventsSince(0, { kinds: ['issue.worktree_free_refused'] })).length,
    ).toBe(1)
  })

  it('a live session in the path is `precondition` — retried, not reported as a refusal', async () => {
    // Distinct from the dirty tree above ON PURPOSE. An agent working in a
    // closed issue's checkout is a clause that stopped holding, so the next
    // sweep re-asks; recording a refusal instead would put the same event in
    // the log twice a minute for as long as the agent works there.
    const sessions: SessionMeta[] = []
    const h = await gcHarness({ mode: 'auto', afterDays: 14 }, sessions)
    const ops = recordOps(h)
    const id = await closedIssueWithCheckout(h, { path: '/r/.worktrees/shared' })
    const neighbour = await h.svc.crud.create(h.svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Neighbour',
      startNow: false,
    })
    sessions.push({
      ...sess('/r/.worktrees/shared'),
      issueId: neighbour.id,
    } as unknown as SessionMeta)

    const result = await h.svc.gitWorkflow.tryWorktreeGcObserved(
      await observationFor(h, id, 'auto'),
      DUE,
      systemPrincipal(SELF_HOSTED_WORKSPACE_ID, 'expiry'),
    )

    expect(result).toEqual({ outcome: 'precondition' })
    expect(ops.some((o) => o.op === 'worktreeRemove')).toBe(false)
    expect(
      (await h.store.events.listEventsSince(0, { kinds: ['issue.worktree_free_refused'] })).length,
    ).toBe(0)
  })

  it('a checkout freed between propose and apply is `precondition`, not an error', async () => {
    const h = await gcHarness({ mode: 'auto', afterDays: 14 })
    const id = await closedIssueWithCheckout(h)
    const observed = await observationFor(h, id, 'auto')
    await h.svc.crud.update(h.svc.reports.store.serverWriter, id, { worktreePath: null })

    expect(
      await h.svc.gitWorkflow.tryWorktreeGcObserved(
        observed,
        DUE,
        systemPrincipal(SELF_HOSTED_WORKSPACE_ID, 'expiry'),
      ),
    ).toEqual({
      outcome: 'precondition',
    })
  })

  it('refuses an observation whose policy is not the one settings would apply', async () => {
    // The failure this prevents is not a stale sweep: a janitor that believes
    // `auto` while settings say `propose` deletes ~97 directories the operator
    // asked only to be shown.
    const h = await gcHarness({ mode: 'propose', afterDays: 14 })
    const id = await closedIssueWithCheckout(h)

    expect(
      await h.svc.gitWorkflow.tryWorktreeGcObserved(
        await observationFor(h, id, 'auto'),
        DUE,
        systemPrincipal(SELF_HOSTED_WORKSPACE_ID, 'expiry'),
      ),
    ).toEqual({ outcome: 'precondition' })
    expect(
      await h.svc.gitWorkflow.tryWorktreeGcObserved(
        await observationFor(h, id, 'propose', 30),
        DUE,
        systemPrincipal(SELF_HOSTED_WORKSPACE_ID, 'expiry'),
      ),
    ).toEqual({ outcome: 'precondition' })
    expect((await h.svc.reports.get(id))!.worktreePath).not.toBeNull()
  })

  it('refuses everything while the mode is `off`', async () => {
    const h = await gcHarness({ mode: 'off', afterDays: 14 })
    const id = await closedIssueWithCheckout(h)

    expect(
      await h.svc.gitWorkflow.tryWorktreeGcObserved(
        await observationFor(h, id, 'auto'),
        DUE,
        systemPrincipal(SELF_HOSTED_WORKSPACE_ID, 'expiry'),
      ),
    ).toEqual({ outcome: 'precondition' })
    expect((await h.svc.reports.get(id))!.worktreePath).not.toBeNull()
  })

  it('says not-due until the close is older than the window', async () => {
    const h = await gcHarness({ mode: 'auto', afterDays: 14 })
    const id = await closedIssueWithCheckout(h)

    expect(
      await h.svc.gitWorkflow.tryWorktreeGcObserved(
        await observationFor(h, id, 'auto'),
        Date.parse(CLOSED_AT) + 5 * 24 * 3600_000,
        systemPrincipal(SELF_HOSTED_WORKSPACE_ID, 'expiry'),
      ),
    ).toEqual({ outcome: 'not-due' })
  })

  it('lists a SUB-ISSUE’s checkout — the archive sweep can never reach one', async () => {
    const sessions: SessionMeta[] = []
    const h = await gcHarness({ mode: 'propose', afterDays: 14 }, sessions)
    const parent = await h.svc.crud.create(h.svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Epic',
      startNow: false,
    })
    const child = await closedIssueWithCheckout(h, { title: 'Sub', parentId: parent.id })
    const open = await h.svc.crud.create(h.svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Still going',
      startNow: false,
    })
    await h.svc.crud.update(h.svc.reports.store.serverWriter, open.id, {
      worktreePath: '/r/.worktrees/open',
      branch: 'issue/open',
    })
    const busy = await closedIssueWithCheckout(h, { title: 'Occupied', path: '/r/.worktrees/busy' })
    sessions.push(sess('/r/.worktrees/busy'))
    await seedSessionRow(h.store, fixtureWriteScope(), {
      id: asSessionId('persisted-busy'),
      ownerUserId: firstAdminMemberId(),
      agentKind: 'claude-code',
      cwd: '/r/.worktrees/busy',
      title: 'Occupied checkout',
      name: null,
      archived: false,
      workState: null,
      originKind: 'spawn',
      conversationId: null,
      resumeKind: null,
      resumeValue: null,
      status: 'live',
      exitCode: null,
      durableLabel: 'podium-persisted-busy',
      createdAt: CLOSED_AT,
      lastActiveAt: CLOSED_AT,
      lastOutputAt: null,
      lastInputAt: null,
      lastResumedAt: null,
      spawnedBy: null,
      machineId: h.store.hostMachine!.id,
      headless: false,
    })

    const reclaimable = await h.svc.gitWorkflow.listReclaimableWorktrees(DUE)

    expect(reclaimable.candidates.map((c) => c.issueId)).toEqual([child])
    expect(reclaimable.candidates.map((c) => c.issueId)).not.toContain(open.id)
    expect(reclaimable.candidates.map((c) => c.issueId)).not.toContain(busy)
  })

  it('lists both machines without a filter, skipping and counting unresolved worktree rows', async () => {
    const h = await gcHarness({ mode: 'propose', afterDays: 14 })
    const remote = asMachineId('gc-remote')
    await seedRows(h.store, async () => await h.store.repos.addRepo('/r', remote))
    const local = await closedIssueWithCheckout(h, {
      title: 'First machine',
      path: '/r/.worktrees/shared',
      machineId: TEST_MACHINE_ID,
    })
    const other = await closedIssueWithCheckout(h, {
      title: 'Second machine',
      path: '/r/.worktrees/shared',
      machineId: remote,
    })
    const unresolved = await closedIssueWithCheckout(h, {
      title: 'Unresolved',
      path: '/r/.worktrees/unresolved',
    })
    const row = (await h.store.issues.getIssue(unresolved))!
    await seedRows(
      h.store,
      async () =>
        await h.store.issues.upsertIssue(fixtureWriteScope(), { ...row, machineId: null }),
    )
    h.deps.resolveMachine = vi.fn(async () => undefined)
    h.deps.repoOp = vi.fn(async () => ({
      ok: true,
      output: gitWorktreeList([
        { path: '/r', branch: 'main' },
        { path: '/r/.worktrees/shared', branch: 'issue/shared' },
        { path: '/r/.worktrees/unresolved', branch: 'issue/unresolved' },
      ]),
    }))
    const inventory = await h.svc.gitWorkflow.listReclaimableWorktrees(DUE)
    expect(inventory.candidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ issueId: local, machineId: TEST_MACHINE_ID, present: true }),
        expect.objectContaining({ issueId: other, machineId: remote, present: true }),
      ]),
    )
    expect(inventory.candidates).toHaveLength(2)
    expect(inventory.skippedUnresolvedMachines).toBe(1)
    expect(inventory.orphans).toEqual([])
    expect(h.deps.repoOp).toHaveBeenCalledWith('worktreeList', '/r', undefined, TEST_MACHINE_ID)
    expect(h.deps.repoOp).toHaveBeenCalledWith('worktreeList', '/r', undefined, remote)
    const filtered = await h.svc.gitWorkflow.listReclaimableWorktrees(DUE, remote)
    expect(filtered.candidates.map((candidate) => candidate.issueId)).toEqual([other])
  })

  it('revalidates a janitor observation on its issue machine and refuses an unresolved row', async () => {
    const h = await gcHarness({ mode: 'auto', afterDays: 14 })
    const remote = asMachineId('gc-observed-remote')
    await seedRows(h.store, async () => await h.store.repos.addRepo('/r', remote))
    const pinned = await closedIssueWithCheckout(h, {
      title: 'Remote observation',
      machineId: remote,
    })
    const unresolved = await closedIssueWithCheckout(h, { title: 'Unresolved observation' })
    const row = (await h.store.issues.getIssue(unresolved))!
    await seedRows(
      h.store,
      async () =>
        await h.store.issues.upsertIssue(fixtureWriteScope(), { ...row, machineId: null }),
    )
    h.deps.resolveMachine = vi.fn(async () => undefined)
    recordOps(h)
    const ops = vi.spyOn(h.deps, 'repoOp')
    expect(
      await h.svc.gitWorkflow.tryWorktreeGcObserved(
        await observationFor(h, pinned, 'auto'),
        DUE,
        systemPrincipal(SELF_HOSTED_WORKSPACE_ID, 'expiry'),
      ),
    ).toEqual({ outcome: 'freed' })
    expect(ops).toHaveBeenCalledWith('worktreeRemove', '/r', expect.any(Object), remote)
    ops.mockClear()
    expect(
      await h.svc.gitWorkflow.tryWorktreeGcObserved(
        await observationFor(h, unresolved, 'auto'),
        DUE,
        systemPrincipal(SELF_HOSTED_WORKSPACE_ID, 'expiry'),
      ),
    ).toEqual({ outcome: 'refused', reason: 'no machine for this worktree: /r' })
    expect(ops).not.toHaveBeenCalled()
    expect((await h.svc.reports.get(unresolved))?.worktreePath).toBe(row.worktreePath)
  })

  it.each([
    'inventory',
    'release',
    'propose',
    'auto',
  ] as const)('%s checks shared-path occupancy only on the worktree machine', async (operation) => {
    const sessions: SessionMeta[] = []
    const h = await gcHarness(
      { mode: operation === 'auto' ? 'auto' : 'propose', afterDays: 14 },
      sessions,
    )
    const remote = asMachineId('gc-shared-path-remote')
    const path = '/r/.worktrees/shared'
    await seedRows(h.store, async () => await h.store.repos.addRepo('/r', remote))
    const occupied = await closedIssueWithCheckout(h, {
      title: 'Occupied machine',
      path,
      machineId: TEST_MACHINE_ID,
    })
    const idle = await closedIssueWithCheckout(h, {
      title: 'Idle machine',
      path,
      machineId: remote,
    })
    // An unattached resident still physically occupies the tree.
    sessions.push({ ...sess(`${path}/src`), machineId: TEST_MACHINE_ID })
    h.deps.repoOp = vi.fn(async (op) => ({
      ok: true,
      output:
        op === 'worktreeList'
          ? gitWorktreeList([
              { path: '/r', branch: 'main' },
              { path, branch: 'issue/shared' },
            ])
          : op === 'status'
            ? '## issue/shared\n'
            : '',
    }))

    if (operation === 'inventory') {
      const inventory = await h.svc.gitWorkflow.listReclaimableWorktrees(DUE)
      expect(inventory.candidates).toEqual([
        expect.objectContaining({ issueId: idle, machineId: remote, present: true }),
      ])
    } else if (operation === 'release') {
      expect(
        await h.svc.gitWorkflow.releaseWorktreeIfIdle(
          occupied,
          systemPrincipal(SELF_HOSTED_WORKSPACE_ID, 'expiry'),
        ),
      ).toMatchObject({ freed: false, reason: expect.stringContaining('live session') })
      expect(
        await h.svc.gitWorkflow.releaseWorktreeIfIdle(
          idle,
          systemPrincipal(SELF_HOSTED_WORKSPACE_ID, 'expiry'),
        ),
      ).toEqual({ freed: true })
    } else {
      expect(
        await h.svc.gitWorkflow.tryWorktreeGcObserved(
          await observationFor(h, occupied, operation),
          DUE,
          systemPrincipal(SELF_HOSTED_WORKSPACE_ID, 'expiry'),
        ),
      ).toEqual({ outcome: 'precondition' })
      expect(
        await h.svc.gitWorkflow.tryWorktreeGcObserved(
          await observationFor(h, idle, operation),
          DUE,
          systemPrincipal(SELF_HOSTED_WORKSPACE_ID, 'expiry'),
        ),
      ).toEqual({ outcome: operation === 'auto' ? 'freed' : 'proposed' })
    }

    expect((await h.svc.reports.get(occupied))?.worktreePath).toBe(path)
    const removes = vi.mocked(h.deps.repoOp).mock.calls.filter(([op]) => op === 'worktreeRemove')
    expect(removes).toEqual(
      operation === 'release' || operation === 'auto'
        ? [['worktreeRemove', '/r', { path }, remote]]
        : [],
    )
  })

  it('reports a git worktree that no issue row claims as an orphan', async () => {
    const h = await gcHarness({ mode: 'propose', afterDays: 14 })
    await seedRows(h.store, async () => await h.store.repos.addRepo('/r', h.store.hostMachine!.id))
    const claimed = await closedIssueWithCheckout(h, { path: '/r/.worktrees/claimed' })
    h.deps.repoOp = vi.fn(async (op) =>
      op === 'worktreeList'
        ? {
            ok: true,
            output: gitWorktreeList([
              { path: '/r', branch: 'main' },
              { path: '/r/.worktrees/claimed', branch: 'issue/claimed' },
              { path: '/r/.worktrees/unowned', branch: 'scratch/unowned' },
            ]),
          }
        : { ok: true, output: '' },
    )

    const inventory = await h.svc.gitWorkflow.listReclaimableWorktrees(DUE, h.store.hostMachine!.id)

    expect(inventory.candidates).toEqual([
      expect.objectContaining({ issueId: claimed, present: true, protectedReason: null }),
    ])
    expect(inventory.orphans).toEqual([
      expect.objectContaining({
        path: '/r/.worktrees/unowned',
        branch: 'scratch/unowned',
        repoPath: '/r',
      }),
    ])
    expect(inventory.allWorktreePaths).toEqual([
      '/r',
      '/r/.worktrees/claimed',
      '/r/.worktrees/unowned',
    ])
    expect(inventory.reclaimableDiskPaths).toEqual(['/r/.worktrees/claimed'])
  })

  it.each([
    '/r',
    String.raw`C:\repo`,
  ])('machine paths: worktree inventory recognizes claimed paths under %s', async (root) => {
    const h = await gcHarness({ mode: 'propose', afterDays: 14 })
    await seedRows(h.store, async () => await h.store.repos.addRepo(root, h.store.hostMachine!.id))
    const worktree = root + '/.worktrees/claimed'
    const claimed = await closedIssueWithCheckout(h, { path: worktree })
    h.deps.repoOp = vi.fn(async (op) =>
      op === 'worktreeList'
        ? {
            ok: true,
            output: gitWorktreeList([
              { path: root, branch: 'main' },
              { path: worktree.replaceAll('\\', '/'), branch: 'issue/claimed' },
            ]),
          }
        : { ok: true, output: '' },
    )
    const inventory = await h.svc.gitWorkflow.listReclaimableWorktrees(DUE, h.store.hostMachine!.id)
    expect(inventory.candidates).toEqual([
      expect.objectContaining({ issueId: claimed, present: true }),
    ])
    expect(inventory.orphans).toEqual([])
  })

  it('releases the whole reclaimable list on one click, reporting what refused', async () => {
    const h = await gcHarness({ mode: 'propose', afterDays: 14 })
    const clean = await closedIssueWithCheckout(h, { title: 'Clean', path: '/r/.worktrees/clean' })
    const dirty = await closedIssueWithCheckout(h, { title: 'Dirty', path: '/r/.worktrees/dirty' })
    recordOps(h, (cwd) =>
      cwd === '/r/.worktrees/dirty' ? '## issue/d\n M src/unsaved.ts' : '## issue/c\n',
    )

    const result = await h.svc.gitWorkflow.releaseReclaimableWorktrees(
      systemPrincipal(SELF_HOSTED_WORKSPACE_ID, 'expiry'),
      DUE,
    )

    expect(result.freed).toEqual([clean])
    expect(result.refused.map((r) => r.issueId)).toEqual([dirty])
    expect((await h.svc.reports.get(clean))!.worktreePath).toBeNull()
    expect((await h.svc.reports.get(dirty))!.worktreePath).toBe('/r/.worktrees/dirty')
    // Reversible on both sides: nothing lost the branch.
    expect((await h.svc.reports.get(clean))!.branch).toBe(`issue/${clean}`)
  })
})

/**
 * POD-3500 — ports declared `void` over async implementations.
 *
 * A slot typed `(args) => void` ACCEPTS an `(args) => Promise<void>`, so the
 * compiler is silent by construction: `requireMachineForRepo`, its homing twin
 * and the hierarchy port's `setParentForUpdate` were all declared `void` while
 * the wired implementation was already async, and no call site awaited. TS2801
 * and `lint:promise-truthiness` see nothing either, because nothing reads the
 * promise as a value.
 *
 * THE EXISTING COVERAGE COULD NOT SEE IT. Every test above that exercises these
 * guards installs a double that throws SYNCHRONOUSLY, and a synchronous throw
 * propagates through an un-awaited call exactly as it would through an awaited
 * one. So those tests pass against the defect. The doubles here REJECT, which is
 * what the production implementations do, and that is the only shape that can
 * tell a guard which is waited for from one which is not.
 */
describe('POD-3500 — async guards behind void ports', () => {
  /** The refusal the relay's `machines.requireMachineForRepo` actually raises. */
  const OFFLINE =
    "machine 'laptop' is offline — bring its daemon online or clear the issue's machine pin"
  /** The refusal `machines.requireRepoHostStructure` actually raises. */
  const NO_DAEMON = "machine 'phone' runs no Podium daemon and can never hold a worktree"

  it('start: a REJECTING requireMachineForRepo refuses the start', async () => {
    const { svc, deps } = await harness()
    deps.requireMachineForRepo = vi.fn(async () => {
      throw new Error(OFFLINE)
    })
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Remote',
      startNow: false,
      machineId: asMachineId('mach-b'),
    })
    await expect(svc.gitWorkflow.start(created.id)).rejects.toThrow(/machine 'laptop' is offline/)
    // The guard's whole purpose: nothing downstream of it may have run.
    expect(deps.repoOp).not.toHaveBeenCalled()
    expect(deps.spawnSession).not.toHaveBeenCalled()
  })

  it('ensureWorktree: a REJECTING requireMachineForRepo refuses the recreate', async () => {
    const { svc, deps } = await harness()
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Remote',
      startNow: false,
      machineId: asMachineId('mach-b'),
    })
    // A branch and no recorded path is the recreate case: the status probe is
    // skipped and the pre-flight is the next thing the method does.
    await svc.crud.update(svc.reports.store.serverWriter, created.id, { branch: 'issue/1-remote' })
    deps.requireMachineForRepo = vi.fn(async () => {
      throw new Error(OFFLINE)
    })
    ;(deps.repoOp as ReturnType<typeof vi.fn>).mockClear()
    await expect(svc.gitWorkflow.ensureWorktree(created.id, asMachineId('mach-b'))).rejects.toThrow(
      /machine 'laptop' is offline/,
    )
    expect(deps.repoOp).not.toHaveBeenCalled()
  })

  it('addSession: a REJECTING requireMachineForRepo refuses the add', async () => {
    const { svc, deps } = await harness()
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Remote',
      startNow: false,
      machineId: asMachineId('mach-b'),
    })
    await svc.gitWorkflow.start(created.id)
    deps.requireMachineForRepo = vi.fn(async () => {
      throw new Error("machine 'laptop' has no repo registered at /r")
    })
    ;(deps.spawnSession as ReturnType<typeof vi.fn>).mockClear()
    await expect(svc.gitWorkflow.addSession(created.id)).rejects.toThrow(/no repo registered/)
    // The guard sits immediately above the spawn; un-awaited it does not gate it.
    expect(deps.spawnSession).not.toHaveBeenCalled()
  })

  it('addSession: a REJECTING spawnSession reaches the caller', async () => {
    const { svc, deps } = await harness()
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Local',
      startNow: false,
    })
    await svc.gitWorkflow.start(created.id)
    deps.spawnSession = vi.fn(async () => {
      throw new Error('no agent runtime available for claude-code')
    })
    await expect(svc.gitWorkflow.addSession(created.id)).rejects.toThrow(
      /no agent runtime available/,
    )
  })

  it('create: a REJECTING requireIssueHomeMachine refuses the homing', async () => {
    const { svc, deps } = await harness()
    deps.requireIssueHomeMachine = vi.fn(async () => {
      throw new Error(NO_DAEMON)
    })
    await expect(
      svc.crud.create(svc.reports.store.serverWriter, {
        repoPath: '/r',
        title: 'Homed on a phone',
        startNow: false,
        machineId: asMachineId('mach-phone'),
      }),
    ).rejects.toThrow(/runs no Podium daemon/)
  })

  it('update: a REJECTING requireIssueHomeMachine refuses the pin, and the pin does not land', async () => {
    const { svc, deps } = await harness()
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Local',
      startNow: false,
    })
    deps.requireIssueHomeMachine = vi.fn(async () => {
      throw new Error(NO_DAEMON)
    })
    await expect(
      svc.crud.update(svc.reports.store.serverWriter, created.id, {
        machineId: asMachineId('mach-phone'),
      }),
    ).rejects.toThrow(/runs no Podium daemon/)
    // Refusing the PROPERTY is the point (POD-2700 §2.5): a guard that cannot say
    // no leaves the pin sitting there and dead-ends every later action on it.
    expect((await svc.reports.get(created.id))!.machineId).toBeFalsy()
  })

  it('update: setParentForUpdate is waited for, so a containment cycle is refused', async () => {
    const { svc } = await harness()
    const parent = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'parent',
      startNow: false,
    })
    const child = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'child',
      startNow: false,
      parentId: parent.id,
    })
    // Making the parent a child of its own child is the cycle the hierarchy port
    // exists to refuse. Un-awaited, the refusal settles as an unhandled rejection
    // after update() has already returned its wire.
    await expect(
      svc.crud.update(svc.reports.store.serverWriter, parent.id, { parentId: child.id }),
    ).rejects.toThrow(/would create a containment cycle/)
    expect((await svc.reports.get(parent.id))!.parentId).toBeFalsy()
  })
})

/** Promise-only ports constrain implementations; these assertions also protect
 * consumers that can silently inspect a promise as though it were its value.
 * The narrow session helpers forward promises, so their consuming awaits are
 * the meaningful mutation sites (removing only `return await` is equivalent).
 */
describe('POD-3504 — promise-only issue ports', () => {
  it('readSessionFacts + sessionsById: tree includes the resolved member list', async () => {
    const { svc, deps } = await harness()
    const issue = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Members',
      startNow: false,
    })
    await svc.crud.update(svc.reports.store.serverWriter, issue.id, { stage: 'planning' })
    const member = { ...sess('/elsewhere'), issueId: issue.id }
    // The tree SELECTS members from the facts read (from the database since
    // POD-6160) and WIRES only those [POD-3857], so both halves have to answer
    // for a member to appear.
    deps.readSessionFacts = vi.fn(async () => metasAsFacts([member]))
    deps.sessionsById = vi.fn(async () => [member])

    expect((await svc.reports.tree(issue.id)).root.sessions).toEqual([
      expect.objectContaining({ sessionId: member.sessionId }),
    ])
  })

  it('sessionById: attention clears the resolved member issue defer', async () => {
    const { svc, deps } = await harness()
    const issue = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Attention',
      startNow: false,
    })
    await svc.crud.defer(svc.reports.store.serverWriter, issue.id, 'next-message')
    const member = { ...sess('/elsewhere', 'awaiting_input'), issueId: issue.id }
    deps.sessionById = vi.fn(async () => member)
    deps.readSessionFacts = vi.fn(async () => {
      throw new Error('unexpected fleet enumeration')
    })

    await svc.gitWorkflow.onSessionAttention(member.sessionId)

    expect(deps.sessionById).toHaveBeenCalledWith(member.sessionId)
    expect((await svc.reports.get(issue.id))!.deferred).toBe(false)
    expect(deps.readSessionFacts).not.toHaveBeenCalled()
  })

  it('listSessionsForIssue: start reuses resolved members without spawning', async () => {
    const { svc, deps } = await harness()
    const issue = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Existing',
      startNow: false,
    })
    const member = {
      ...sess('/r'),
      issueId: issue.id,
      machineId: asMachineId('existing-id'),
      machineName: 'stale-machine',
    }
    deps.listSessionsForIssue = vi.fn(async () => [member])
    deps.machineName = vi.fn(async () => 'existing-machine')

    const started = await svc.gitWorkflow.start(issue.id)

    expect(deps.listSessionsForIssue).toHaveBeenCalledWith(started.worktreePath, issue.id)
    expect(started.machine).toBe('existing-machine')
    expect(deps.machineName).toHaveBeenCalledWith(member.machineId)
    expect(deps.spawnSession).not.toHaveBeenCalled()
  })

  it('getSettings: the enabled assistant reaches the session lookup', async () => {
    const { svc, deps } = await harness()
    const settings = await deps.getSettings()
    deps.getSettings = vi.fn(async () => ({ ...settings, issues: { assistantEnabled: true } }))
    // No member means no debounce timer; reaching this lookup proves the
    // negated enabled guard inspected settings rather than a promise.
    deps.sessionById = vi.fn(async () => undefined)

    await svc.gitWorkflow.onSessionActivity(asSessionId('missing'))

    expect(deps.sessionById).toHaveBeenCalledWith(asSessionId('missing'))
  })

  it('spawnSession: start returns resolved spawn metadata', async () => {
    const { svc, deps } = await harness()
    const issue = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Spawn',
      startNow: false,
    })
    deps.spawnSession = vi.fn(async () => ({
      sessionId: asSessionId('resolved-session'),
      agentId: 'resolved-agent',
      machine: 'resolved-machine',
      harness: 'codex',
      model: 'resolved-model',
      effort: 'resolved-effort',
    }))

    expect(await svc.gitWorkflow.start(issue.id)).toMatchObject({
      agentId: 'resolved-agent',
      machine: 'resolved-machine',
      harness: 'codex',
      model: 'resolved-model',
      effort: 'resolved-effort',
    })
  })

  it('resolveMachine: update stores the resolved machine identity', async () => {
    const { svc, deps, store } = await harness()
    const issue = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Machine',
      startNow: false,
    })
    const machine = asMachineId('resolved-machine')
    deps.resolveMachine = vi.fn(async () => machine)

    const updated = await svc.crud.update(svc.reports.store.serverWriter, issue.id, {
      worktreePath: '/r/wt',
    })

    expect(updated.machineId).toBe(machine)
    expect((await store.issues.getIssue(issue.id))!.machineId).toBe(machine)
    expect(deps.resolveMachine).toHaveBeenCalledWith(undefined, '/r/wt')
  })

  it.each([
    null,
    '/remote/repo',
  ])('findRepoOnMachine: resolved %s selects the guard path', async (found) => {
    const { svc, deps } = await harness()
    const machine = asMachineId('remote-machine')
    const issue = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: '/r',
      title: 'Repository',
      startNow: false,
      machineId: machine,
    })
    await svc.gitWorkflow.start(issue.id)
    deps.findRepoOnMachine = vi.fn(async () => found)
    deps.requireMachineForRepo = vi.fn(async () => {})

    await svc.gitWorkflow.addSession(issue.id)

    expect(deps.findRepoOnMachine).toHaveBeenCalledWith('/r', machine)
    expect(deps.requireMachineForRepo).toHaveBeenCalledWith(machine, found ?? '/r')
  })
})

it.each([
  '/r',
  'C:\\repo',
])('machine paths: shared roots remain unowned while nested worktrees attach under %s', async (root) => {
  const { svc, store } = await harness()
  await seedRows(store, async () => await store.repos.addRepo(root, store.hostMachine!.id))
  const w = await svc.crud.create(svc.reports.store.serverWriter, {
    repoPath: root,
    title: 'shared',
    startNow: false,
  })
  await expect(
    svc.crud.update(svc.reports.store.serverWriter, w.id, { worktreePath: root }),
  ).rejects.toThrow('a repository root')
  expect(await svc.reports.soleOwnerForCwd(root.replaceAll('\\', '/'))).toBeNull()
  const worktree = root + (root.startsWith('C:') ? '\\.worktrees\\feature' : '/.worktrees/feature')
  await svc.crud.update(svc.reports.store.serverWriter, w.id, { worktreePath: worktree })
  expect(await svc.reports.soleOwnerForCwd(worktree.replaceAll('\\', '/') + '/src')).toBe(w.id)
})

it.each([
  '/repo',
  'C:\\repo',
])('machine paths: worktree creation and qualified issue reference under %s', async (root) => {
  const { svc, deps, store } = await harness()
  await seedRows(store, async () => await store.repos.addRepo(root, store.hostMachine!.id))
  const w = await svc.crud.create(svc.reports.store.serverWriter, {
    repoPath: root,
    title: 'feature',
    startNow: false,
  })
  await svc.crud.update(svc.reports.store.serverWriter, w.id, {
    branch: 'issue/feature',
    stage: 'in_progress',
  })
  await svc.gitWorkflow.start(w.id)
  const expected =
    root + (root.startsWith('C:') ? '\\.worktrees\\issue-feature' : '/.worktrees/issue-feature')
  expect((await svc.reports.get(w.id))?.worktreePath).toBe(expected)
  expect(deps.spawnSession).toHaveBeenCalledWith(expect.objectContaining({ cwd: expected }))
  expect(await svc.reports.resolveRef(`repo#${w.seq}`)).toBe(w.id)
})

it.each([
  ['/repo/wt/', '/repo/wt', '/repo/WT'],
  [String.raw`C:\Repo\WT`, 'c:/repo/wt/', 'C:/repo/other'],
])('machine paths: worktree safety compares keys without rewriting %s', (left, same, other) => {
  expect(sameWorktreePath(left, same)).toBe(true)
  expect(sameWorktreePath(left, other)).toBe(false)
})

/**
 * THE LANDING VERDICT OVER REAL GIT (POD-2151). The service runs against a real
 * repository: every repo op is the daemon's own argv (`repoOpCommand`) executed
 * by git, so ancestry, rev-list counts and the marker fallback answer for real.
 * The landing stamp keeps a landed branch merged when ancestry no longer can.
 */
describe('landing verdict over real git (POD-2151)', () => {
  const run = (cwd: string, ...args: string[]): string => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
    return r.stdout.trim()
  }
  const commit = (cwd: string, file: string, message: string): string => {
    writeFileSync(join(cwd, file), `${file} ${Date.now()}\n`)
    run(cwd, 'add', '--', file)
    run(cwd, 'commit', '-q', '-m', message)
    return run(cwd, 'rev-parse', 'HEAD')
  }

  async function rig() {
    const root = mkdtempSync(join(tmpdir(), 'pod2151-'))
    run(root, 'init', '-q', '-b', 'main')
    run(root, 'config', 'user.email', 'test@podium.invalid')
    run(root, 'config', 'user.name', 'Podium test')
    appendFileSync(join(root, '.git', 'info', 'exclude'), '.worktrees/\n')
    commit(root, 'base.txt', 'base')
    const h = await harness()
    await seedRows(h.store, async () => await h.store.repos.addRepo(root, h.store.hostMachine!.id))
    // The merge stamp reads the wall clock, so the service's must too.
    h.deps.now = () => new Date().toISOString()
    const calls: { op: string; cwd: string }[] = []
    h.deps.repoOp = vi.fn(async (op: string, cwd: string, args?: Record<string, string>) => {
      calls.push({ op, cwd })
      const cmd = repoOpCommand(op as never, args as never)
      if ('error' in cmd) return { ok: false, output: cmd.error }
      const r = spawnSync(cmd.bin, cmd.argv, { cwd, encoding: 'utf8' })
      return { ok: r.status === 0, output: r.status === 0 ? r.stdout : `${r.stdout}${r.stderr}` }
    }) as never
    const svc = await IssueService.create(h.deps)
    const created = await svc.crud.create(svc.reports.store.serverWriter, {
      repoPath: root,
      title: 'Landing',
      startNow: false,
    })
    await svc.gitWorkflow.start(created.id)
    const id = created.id
    const worktree = async (): Promise<string> => {
      const path = (await svc.reports.store.row(id))?.worktreePath
      if (!path) throw new Error('no worktree')
      return path
    }
    const land = async (message: string) => {
      const sha = commit(await worktree(), 'a.txt', message)
      const merged = await svc.gitWorkflow.action(id, 'merge')
      expect(merged.ok).toBe(true)
      expect((await svc.reports.store.row(id))?.landedSha).toBe(sha)
      return sha
    }
    const reopen = async (path: 'update' | 'start') => {
      if (path === 'update') {
        await svc.crud.update(svc.reports.store.serverWriter, id, { stage: 'in_progress' })
        await svc.gitWorkflow.ensureWorktree(id)
      } else await svc.gitWorkflow.start(id)
      expect((await svc.reports.store.row(id))?.landedAt).toBeTruthy()
    }
    const settle = async () => {
      await svc.gitWorkflow.refreshGitState(id)
      return (await svc.reports.get(id))!
    }
    return {
      root,
      svc,
      id,
      calls,
      worktree,
      land,
      reopen,
      settle,
      dispose: () => rmSync(root, { recursive: true, force: true }),
    }
  }

  for (const path of ['update', 'start'] as const) {
    it(`(${path}) stamped landing, parent rewritten, reopen with no new commits: still merged`, async () => {
      const r = await rig()
      try {
        await r.land('A without a marker')
        // Rewrite the parent so A is no longer reachable from it.
        run(r.root, 'reset', '-q', '--hard', 'HEAD~1')
        commit(r.root, 'a.txt', 'A rewritten')
        await r.reopen(path)
        await r.svc.crud.close(r.svc.reports.store.serverWriter, r.id, 'done')
        const wire = await r.settle()
        expect(wire.gitState?.merged).toBe(true)
        expect(awaitingMergeOf(wire)).toBe(false)
      } finally {
        r.dispose()
      }
    })
  }

  it('merge, free, then cleanup: a refresh with the old cwd stays merged and never probes it', async () => {
    const r = await rig()
    try {
      await r.land('A')
      const old = await r.worktree()
      await r.svc.gitWorkflow.freeWorktreeKeepBranch(
        r.id,
        systemPrincipal(SELF_HOSTED_WORKSPACE_ID, 'test'),
      )
      r.calls.length = 0
      await r.svc.gitWorkflow.refreshGitState(r.id, old)
      expect((await r.svc.reports.get(r.id))!.gitState).toMatchObject({ merged: true, ahead: 0 })
      expect(r.calls.filter((c) => c.cwd === old)).toEqual([])
      const cleaned = await r.svc.gitWorkflow.cleanup(
        r.id,
        systemPrincipal(SELF_HOSTED_WORKSPACE_ID, 'test'),
      )
      expect(cleaned.ok).toBe(true)
      expect((await r.svc.reports.store.row(r.id))?.branch).toBeNull()
      r.calls.length = 0
      await r.svc.gitWorkflow.refreshGitState(r.id, old)
      const wire = (await r.svc.reports.get(r.id))!
      expect(wire.gitState).toMatchObject({ shared: false, merged: true, ahead: 0 })
      expect(r.calls.filter((c) => c.cwd === old)).toEqual([])
    } finally {
      r.dispose()
    }
  })
})
