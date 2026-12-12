/**
 * PROCESS-LEVEL STATE THAT HOLDS WORKSPACE DATA, WITH THE SAME IDS IN TWO WORKSPACES (POD-8103).
 *
 * Each `SHARED-OK` entry of `process-state.ts` that holds workspace data names one case here (or
 * one elsewhere, by `file#name`). Two workspaces, A and B, use the same machine id, session id,
 * member id and repo root with different content; reading as B returns only B's. The check
 * (`scripts/check-workspace-scope.ts`) refuses an entry whose named case is missing, so a case is
 * renamed together with its entry.
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { blobKey } from '@podium/blob-store'
import { fileIdFor, readTranscriptSliceCached, resetSliceCache } from '@podium/harness/store'
import {
  asMachineId,
  asSessionId,
  asUserId,
  asWorkspaceId,
  type MachineId,
  type SessionId,
  type TranscriptItem,
  type UserId,
  type WorkspaceId,
} from '@podium/model'
import { PartedLake } from '@podium/sync'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiServices } from '../api-services'
import { createServerFileStorage } from '../file-storage'
import type { MemberOfRequest } from '../identity/member-of-request'
import { createJobMachineQueries } from '../modules/machine-queries/job-queries'
import type { MachineQueryService } from '../modules/machine-queries/service'
import { PortableStateFence } from '../modules/server-transfer/portable-fence'
import { PROCESS_STATE, PROCESS_STATE_BY_HAND } from '../process-state'
import type { SessionStore } from '../store'
import { seedSessionRow } from '../test-support/session-row-seed'
import { openWorkspaceStores } from '../test-support/workspace-stores'
import { createWorkerServices } from '../worker-services'
import {
  countWorkspaceStatement,
  resetWorkspaceActivity,
  workspaceActivityFigures,
} from '../workspace-activity'
import { createWorkspaceEdge, type EdgeHost, workspaceOf } from '../workspace-edge'
import { HostRefusal } from '../workspace-host'
import { loggedWorkspace, runInWorkspaceLog } from '../workspace-log-context'
import { probeStatements } from './executor/statement-probe'
import { workspaceWriteMetrics } from './executor/workspace-write-metrics'
import type { SessionRow } from './types'

type Tag = 'a' | 'b'
const WS: Record<Tag, WorkspaceId> = { a: asWorkspaceId('ws_a'), b: asWorkspaceId('ws_b') }
const AT = '2026-12-10T10:00:00.000Z'

// The same ids in both workspaces.
const MEMBER: UserId = asUserId('user:same')
const SID: SessionId = asSessionId('s-same')
const MACHINE: MachineId = asMachineId('machine-same')
const REPO_ROOT = '/repo/same'

let stores: Record<Tag, SessionStore>

beforeEach(async () => {
  const [a, b] = await openWorkspaceStores([WS.a, WS.b], { path: ':memory:' })
  stores = { a, b }
  // The same session in both, with each workspace's own title.
  for (const tag of ['a', 'b'] as const)
    await seedSessionRow(stores[tag], fixtureWriteScope(), session(tag))
})

afterEach(async () => {
  await stores.a.close()
})

function session(tag: Tag): SessionRow {
  return {
    id: SID,
    ownerUserId: MEMBER,
    agentKind: 'codex',
    cwd: REPO_ROOT,
    title: `${tag} title`,
    name: null,
    nameSource: null,
    originKind: 'spawn',
    conversationId: null,
    resumeKind: 'codex',
    resumeValue: 'resume-1',
    status: 'exited',
    exitCode: null,
    spawnFailure: null,
    durableLabel: 'podium-1',
    createdAt: AT,
    lastActiveAt: AT,
    geometry: { cols: 120, rows: 40 },
    archived: false,
    workState: null,
    machineId: MACHINE,
    lastResumedAt: null,
    spawnedBy: null,
    issueId: null,
    refIssueId: null,
    refLetter: null,
    refDraft: null,
    stoppedAt: null,
    stopReason: null,
    workflowRunId: null,
    workflowStepId: null,
    agentProfileId: null,
    deletedAt: null,
    deletionSource: null,
    deletedByIssueId: null,
  }
}

describe('process-level state with the same ids in two workspaces', () => {
  it('store database: the store of B reads only B', async () => {
    expect((await stores.b.sessions.getSession(SID))?.title).toBe('b title')
    expect((await stores.a.sessions.getSession(SID))?.title).toBe('a title')
    // The database hands back the store it holds for each id, not a store of the other.
    expect((await stores.a.database.workspace(WS.b)).workspaceId).toBe(WS.b)
    expect((await (await stores.a.database.workspace(WS.b)).sessions.getSession(SID))?.title).toBe(
      'b title',
    )
  })

  it('write metrics: a write in B is counted for B alone', async () => {
    const committed = (id: WorkspaceId) =>
      workspaceWriteMetrics.snapshot(id).byWorkspace[id]?.committed ?? 0
    const before = { a: committed(WS.a), b: committed(WS.b) }
    // Through the store: a driver with per-workspace writes (Postgres) measures each write in
    // its workspace's figures; SQLite's one writer measures none.
    await seedSessionRow(stores.b, fixtureWriteScope(), { ...session('b'), title: 'b again' })
    expect(committed(WS.a)).toBe(before.a)
    // And the process-level table itself, given B's write with the same session in it.
    workspaceWriteMetrics.record({
      workspaceId: WS.b,
      outcome: 'committed',
      waitMs: 1,
      schedulerQueueMs: 0,
      holdMs: 2,
      acquisitionMs: 0,
      roundTrips: 1,
      statements: 1,
      driverMs: 1,
      statementMs: 1,
    })
    expect(committed(WS.a)).toBe(before.a)
    expect(committed(WS.b)).toBeGreaterThan(before.b)
    workspaceWriteMetrics.forget(WS.b)
    expect(workspaceWriteMetrics.snapshot(WS.b).byWorkspace[WS.b]).toBeUndefined()
  })

  it('wake-ups: a change in B wakes only the listeners of B', async () => {
    const hub = stores.a.database.wakeUps
    const woken = { a: 0, b: 0 }
    const nudged = { a: 0, b: 0 }
    const off = [
      hub.subscribe(WS.a, () => woken.a++),
      hub.subscribe(WS.b, () => woken.b++),
      hub.subscribeMachineNudges(WS.a, () => nudged.a++),
      hub.subscribeMachineNudges(WS.b, () => nudged.b++),
    ]
    try {
      // The first poll wakes each new subscriber once; let both wakes land (on Postgres the
      // listener connects in its own time) before counting.
      const settle = { timeout: 10_000, interval: 20 }
      await hub.poll()
      await vi.waitFor(() => expect(Math.min(woken.a, woken.b)).toBeGreaterThan(0), settle)
      await hub.settled()
      await hub.poll()
      const before = { ...woken }
      await stores.b.transact(async () => {
        await stores.b.sync.appendChanges(
          [{ entity: 'agentProfile', entityId: 'p-same', op: 'upsert', payload: '{}' }],
          Date.now(),
        )
      })
      await hub.settled()
      await hub.poll()
      await vi.waitFor(() => expect(woken.b).toBeGreaterThan(before.b), settle)
      await hub.poll()
      expect(woken.a).toBe(before.a)
      // A (re)connect nudges every listener: count from here.
      const nudgedBefore = { ...nudged }
      hub.receive(WS.b, 'machine-nudge')
      await vi.waitFor(() => expect(nudged.b).toBe(nudgedBefore.b + 1), settle)
      expect(nudged.a).toBe(nudgedBefore.a)
    } finally {
      for (const unsubscribe of off) unsubscribe()
    }
    expect(hub.subscriberCount(WS.a)).toBe(0)
    expect(hub.subscriberCount(WS.b)).toBe(0)
  })

  it('edge bindings: a request bound to B is served B', async () => {
    const nobody = Object.assign(async () => ({ kind: 'unauthenticated' as const }), {
      factsOf: () => {
        throw new Error('not asked')
      },
    }) as unknown as MemberOfRequest
    const compositions = (['a', 'b'] as const).map((tag) => ({
      id: WS[tag],
      slug: null,
      memberOfRequest: nobody,
      store: stores[tag],
    }))
    const host: EdgeHost<(typeof compositions)[number]> = {
      async acquire(id) {
        const workspace = compositions.find((candidate) => candidate.id === id)
        if (!workspace) throw new HostRefusal('workspace_not_served', id)
        return { workspace, release() {} }
      },
    }
    const edge = createWorkspaceEdge({ mode: 'hosted', host })
    // The same path, the same cookie and the same member, naming each workspace in turn.
    const requestFor = (id: WorkspaceId) =>
      new Request('https://podium.test/trpc/x', {
        method: 'POST',
        headers: { cookie: 'podium_session=same', 'Podium-Workspace-Id': id },
      })
    const toB = requestFor(WS.b)
    const toA = requestFor(WS.a)
    expect((await edge.bind(toB)).kind).toBe('bound')
    expect((await edge.bind(toA)).kind).toBe('bound')
    const servedB = workspaceOf<(typeof compositions)[number]>(toB)
    const servedA = workspaceOf<(typeof compositions)[number]>(toA)
    expect(servedB.id).toBe(WS.b)
    expect((await servedB.store.sessions.getSession(SID))?.title).toBe('b title')
    expect((await servedA.store.sessions.getSession(SID))?.title).toBe('a title')
  })

  it('transcript slices: the same machine and session in A and B are cached apart', async () => {
    resetSliceCache()
    try {
      const segment = { machineId: MACHINE, nativeId: SID, incarnation: 1 }
      const unused = undefined as never
      const sourceIds = {
        a: new PartedLake(unused, WS.a).sourceId(segment),
        b: new PartedLake(unused, WS.b).sourceId(segment),
      }
      expect(sourceIds.a).not.toBe(sourceIds.b)
      // The same length and version in both, different text: a key without the workspace
      // would serve B the slice cached for A.
      const record = (text: string) =>
        new TextEncoder().encode(`${JSON.stringify({ uuid: 'u0', type: 'user', text })}\n`)
      const sourceOf = (id: string, bytes: Uint8Array) => ({
        id,
        size: async () => bytes.length,
        read: async (offset: number, length: number) => bytes.slice(offset, offset + length),
        version: async () => `1:${bytes.length}`,
      })
      const toItems = (raw: unknown): TranscriptItem[] => {
        const r = raw as { uuid: string; type: string; text: string }
        return [{ id: r.uuid, role: r.type, text: r.text }] as unknown as TranscriptItem[]
      }
      const read = async (tag: Tag) =>
        (
          await readTranscriptSliceCached(
            [{ source: sourceOf(sourceIds[tag], record(`${tag} text`)), fileId: fileIdFor(SID) }],
            toItems,
            { direction: 'before', limit: 50 },
          )
        ).items.map((item) => item.text)
      expect(await read('a')).toEqual(['a text'])
      expect(await read('b')).toEqual(['b text'])
      expect(await read('a')).toEqual(['a text'])
    } finally {
      resetSliceCache()
    }
  })

  it("workspace activity: B's figures count only B", async () => {
    resetWorkspaceActivity()
    // Wired as the server wires it: every statement run in a workspace's log context.
    const detach = probeStatements(stores.a.database, () => {
      const workspaceId = loggedWorkspace()
      if (workspaceId !== undefined) countWorkspaceStatement(workspaceId)
    })
    try {
      await runInWorkspaceLog(WS.b, () => stores.b.sessions.getSession(SID))
      expect(workspaceActivityFigures(WS.a)).toBeUndefined()
      expect(workspaceActivityFigures(WS.b)?.statementsLastMinute).toBeGreaterThan(0)
    } finally {
      detach()
      resetWorkspaceActivity()
    }
  })

  it("job machine queries: B's service reads B's store", async () => {
    const services = createJobMachineQueries({
      withoutLinks: (store) => ({ store }) as unknown as MachineQueryService,
    })
    const storeOf = (service: MachineQueryService) =>
      (service as unknown as { store: SessionStore }).store
    expect(storeOf(services.of(WS.b, stores.b))).toBe(stores.b)
    expect(storeOf(services.of(WS.a, stores.a))).toBe(stores.a)
    // Kept by the workspace id: B's job gets B's service whichever handle asks.
    expect(storeOf(services.of(WS.b, stores.a))).toBe(stores.b)
    expect((await storeOf(services.of(WS.b, stores.b)).sessions.getSession(SID))?.title).toBe(
      'b title',
    )
    expect(services.size).toBe(2)
    services.forget(WS.b)
    expect(services.size).toBe(1)
  })

  it("worker api services: B's services are built on B's store", async () => {
    const built: { workspaceId: string; store: SessionStore }[] = []
    const closed: string[] = []
    const services = createWorkerServices(async (workspaceId, store) => {
      built.push({ workspaceId, store })
      return {
        services: { store } as unknown as ApiServices,
        close: () => closed.push(workspaceId),
      }
    })
    const storeOf = (got: ApiServices) => (got as unknown as { store: SessionStore }).store
    expect(storeOf(await services.of(WS.b, stores.b))).toBe(stores.b)
    expect(storeOf(await services.of(WS.a, stores.a))).toBe(stores.a)
    // Kept by the workspace id: B's job gets B's services whichever handle asks, built once.
    expect(storeOf(await services.of(WS.b, stores.a))).toBe(stores.b)
    expect(built.map((entry) => entry.workspaceId)).toEqual([WS.b, WS.a])
    expect(services.size).toBe(2)
    services.forget(WS.b)
    expect(services.size).toBe(1)
    await services.close()
    expect(closed.sort()).toEqual([WS.a, WS.b].sort())
  })

  it('local files: the same key in A and B holds each its own bytes', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'workspace-scope-files-'))
    try {
      const files = createServerFileStorage(
        { backend: 'local' },
        { stateDir, fence: new PortableStateFence() },
      )
      const key = blobKey(`transcripts/${MACHINE}/${SID}/0001`)
      const bytes = (tag: Tag) => new TextEncoder().encode(`${tag} bytes`)
      for (const tag of ['a', 'b'] as const)
        await files.storage.forWorkspace(WS[tag]).put(key, bytes(tag))
      const readAs = async (tag: Tag) => {
        const got = await files.storage.forWorkspace(WS[tag]).get(key)
        return got ? await new Response(got.body).text() : undefined
      }
      expect(await readAs('b')).toBe('b bytes')
      expect(await readAs('a')).toBe('a bytes')
      expect(files.keptWorkspaces).toBe(2)
      // A dropped workspace's folder object goes; its files stay.
      files.forget(WS.b)
      expect(files.keptWorkspaces).toBe(1)
      expect(await readAs('b')).toBe('b bytes')
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })
})

describe('the process state list', () => {
  it('names a case for every entry that holds workspace data and is shared', () => {
    for (const entry of [...PROCESS_STATE, ...PROCESS_STATE_BY_HAND]) {
      if (entry.verdict === 'SHARED-OK' && entry.holds === 'workspace')
        expect(entry.testCase, `${entry.file} ${entry.symbol}`).toBeTruthy()
      if (entry.holds === 'nothing')
        expect(entry.reason, `${entry.file} ${entry.symbol}`).toBeTruthy()
    }
  })
})
