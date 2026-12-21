import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  asIssueId,
  asMachineId,
  asMutationId,
  asUserId,
  firstAdminMemberId,
  type SessionId,
} from '@podium/model'
import type { MetadataChange, ServerMessage } from '@podium/protocol'
import { CLIENT_WIRE_VERSION } from '@podium/protocol'
import type { ControlMessage } from '@podium/protocol/daemon'
import { openDatabase } from '@podium/runtime/sqlite'
import { testLedgerWriter } from '@podium/sync/testing'
import { describe, expect, it } from 'vitest'
import { runIssueCli } from '../../cli/src/issue-cli'
import { userCommandPrincipal } from './command-principal'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import { loggedRows } from './test-support/logged-rows'
import { StoreModelLedger as Ledger } from './test-support/model-ledger'
import { requestPartsOf } from './test-support/request-parts'
import { runStarted } from './test-support/session-run'

/** The fixture's caller. `addComment` requires a principal (POD-1315) — these
 *  tests exercise the operator seam, so they say so rather than defaulting. */
const AS_OPERATOR = userCommandPrincipal(SELF_HOSTED_WORKSPACE_ID, firstAdminMemberId(), 'admin')

import type { Capability } from './issue-authz'
import { SessionRegistry } from './live/relay'
import { appRouter } from './router'
import { OPERATOR, permissiveFixturePrincipal } from './test-support/capabilities'
import { attachTestClient } from './test-support/client-transport'
import { attachHostDaemon } from './test-support/host-daemon'
import { openTestStore } from './test-support/open-test-store'
import { testStoreRecords } from './test-support/record-writer'
import { seedMailboxRow } from './test-support/seed-issue-mail'

/**
 * Characterization net for the architecture redesign (store.ts / relay.ts dissolution).
 *
 * Every test here PINS CURRENT BEHAVIOR — including semantics that are known-weird
 * (marked as such inline). If a refactor changes any of these observable data
 * behaviors, a test in this file must fail. Nothing here asserts on log text or
 * rendered strings; all assertions are on wire messages, rows, and event payloads.
 */

const G = { cols: 80, rows: 24 }
const bind = (sessionId: SessionId) =>
  ({
    type: 'bind',
    sessionId,
    cmd: 'claude',
    cwd: '/',
    agentKind: 'claude-code',
    geometry: G,
  }) as const

function sink() {
  const sent: ServerMessage[] = []
  return { send: (m: ServerMessage) => sent.push(m), sent }
}

// ---------------------------------------------------------------------------
// Contract 1 — session lifecycle roundtrip across a daemon reconnect.
// The pieces (spawn shape, buffered replay, resume cursors, reconnecting →
// bind → live) are each covered in relay.test.ts / session.test.ts; this test
// composes them into the one roundtrip a refactor is most likely to break:
// seq continuity, epoch stability, and buffer preservation THROUGH a daemon
// disconnect + reattach.
// ---------------------------------------------------------------------------

describe('characterization: session roundtrip across daemon reconnect (contract 1)', () => {
  it('server seq stays monotonic, the epoch does not bump, and late viewers join the live stream after a daemon disconnect + rebind', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    const daemon1: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon1.push(m))
    const { sessionId } = await reg.live.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/proj',
    })
    await runStarted(reg, sessionId)
    // Spawn control message shape — the daemon-facing half of the contract.
    expect(daemon1).toContainEqual(
      expect.objectContaining({ type: 'spawn', sessionId, agentKind: 'claude-code', cwd: '/proj' }),
    )
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(sessionId))

    // A client attached from the start observes everything live.
    const witness = sink()
    const witnessId = attachTestClient(reg.clientGateway, witness.send)
    await reg.clientGateway.routeClientFrame(witnessId, {
      type: 'hello',
      clientId: witnessId,
      wireVersion: CLIENT_WIRE_VERSION,
      viewport: { cols: 80, rows: 24, dpr: 1 },
      caps: ['sync.http.v1'],
    })
    await reg.clientGateway.routeClientFrame(witnessId, { type: 'attach', sessionId })

    // Three frames before the disconnect. The daemon bridge seq (0,1,2) is
    // IGNORED: the server assigns its own monotonic seq starting at 0.
    for (const [i, data] of (['QQ==', 'Qg==', 'Qw=='] as const).entries()) {
      await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
        type: 'agentFrame',
        sessionId,
        seq: i,
        data,
      })
    }

    // Daemon connection drops: the session stays live (not exited) and reads as
    // reconnecting from the machine's link (ADR 12 D1).
    reg.gateway.detachDaemon(reg.sessionStore.hostMachine!.id)
    expect(
      (await reg.live.sessions.listSessions(undefined, 'rpc')).find(
        (s) => s.sessionId === sessionId,
      )?.status,
    ).toBe('live')
    expect(reg.live.machines.linkedHere(reg.sessionStore.hostMachine!.id)).toBe(false)

    // A new daemon connection reattaches; bind promotes the session back to live.
    const daemon2: ControlMessage[] = []
    await attachHostDaemon(reg, (m) => daemon2.push(m))
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, bind(sessionId))
    expect(
      (await reg.live.sessions.listSessions(undefined, 'rpc')).find(
        (s) => s.sessionId === sessionId,
      )?.status,
    ).toBe('live')

    // Post-reconnect frames arrive with the bridge seq RESET to 0 (that is what a
    // fresh PTY bridge does). A single-frame batch remains one server frame; a
    // multi-frame batch is byte-concatenated under one server seq (POD-1002).
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'agentFrame',
      sessionId,
      seq: 0,
      data: 'RA==',
    })
    await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
      type: 'agentFrameBatch',
      sessionId,
      frames: ['RQ=='],
    })

    // The already-attached client saw ONE unbroken monotonic stream: server seqs
    // 0..4 across the reconnect (no reset to the bridge's 0), same epoch 0
    // throughout (a daemon reconnect is not a takeover).
    const live = witness.sent.filter((m) => m.type === 'outputFrame')
    expect(live.map((f) => [f.seq, f.data])).toEqual([
      [0, 'QQ=='],
      [1, 'Qg=='],
      [2, 'Qw=='],
      [3, 'RA=='],
      [4, 'RQ=='],
    ])
    expect(new Set(live.map((f) => f.epoch))).toEqual(new Set([0]))

    // Late viewers receive live bytes from the daemon picture/tail boundary;
    // the server no longer keeps historical PTY replay buffers.
    for (const sinceSeq of [2, undefined]) {
      const late = sink()
      const lateId = attachTestClient(reg.clientGateway, late.send)
      await reg.clientGateway.routeClientFrame(lateId, {
        type: 'hello',
        clientId: lateId,
        wireVersion: CLIENT_WIRE_VERSION,
        viewport: { cols: 80, rows: 24, dpr: 1 },
        caps: ['sync.http.v1'],
      })
      await reg.clientGateway.routeClientFrame(lateId, { type: 'attach', sessionId, sinceSeq })
      expect(late.sent.find((message) => message.type === 'attached')).toMatchObject({
        sessionId,
        epoch: 0,
      })
      expect(late.sent.filter((message) => message.type === 'outputFrame')).toEqual([])
      await reg.gateway.routeDaemonFrame(reg.sessionStore.hostMachine!.id, {
        type: 'agentFrameBatch',
        sessionId,
        frames: ['Rg=='],
      })
      expect(late.sent.filter((message) => message.type === 'outputFrame')).toEqual([
        expect.objectContaining({ seq: sinceSeq === 2 ? 5 : 6, data: 'Rg==', epoch: 0 }),
      ])
    }
    await reg.dispose()
  })
})

// ---------------------------------------------------------------------------
// Contract 2 — the same issue lifecycle via all three entry points must
// converge on identical rows, events, comments, and oplog state.
// ---------------------------------------------------------------------------

/** Strip per-run randomness (uuids in ids, wall-clock ISO stamps) so payloads
 *  from independent runs are comparable byte-for-byte. */
function normalize(v: unknown): unknown {
  return JSON.parse(
    JSON.stringify(v)
      .replace(/(iss|cmt|msg)_[0-9a-fA-F-]{36}/g, '$1_X')
      .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, 'TS'),
  )
}

interface LifecycleObservation {
  wire: unknown
  events: unknown
  comments: unknown
  oplogIssues: unknown
}

/** Everything observable after the lifecycle ran on one registry. */
async function observe(reg: SessionRegistry, issueId: string): Promise<LifecycleObservation> {
  await reg.live.sessions.flushBroadcasts()
  const store = reg.sessionStore
  return {
    wire: normalize(await reg.issues.reports.get(issueId)),
    events: normalize(
      (await store.events.listEventsSince(0)).map((e) => ({
        kind: e.kind,
        subject: e.subject,
        repoPath: e.repoPath,
        payload: e.payload,
      })),
    ),
    comments: normalize(await store.issues.listIssueComments(asIssueId(issueId))),
    // Compare the FOLDED oplog state, not row counts: sync writes coalesce
    // differently than awaited ones, but the final recorded truth must match.
    oplogIssues: normalize(
      (await loggedRows(store))
        .filter((r) => r.entity === 'issueProjection')
        .map((r) => ({ op: r.op, payload: r.payload == null ? null : JSON.parse(r.payload) })),
    ),
  }
}

describe('characterization: issue lifecycle equivalence across entry points (contract 2)', () => {
  const registries: SessionRegistry[] = []
  /** ONE HOST for all three runs. The three entry points must produce byte-identical
   *  rows, and a repo path no repo row claims derives its `repo_id` from (machine,
   *  path) — so three registries each minting their own machine id (POD-318) would
   *  differ in the one field that has nothing to do with the entry point. A real
   *  install has one host; this pins that. */
  const HOST = asMachineId('machine-under-test')
  const freshRegistry = async () => {
    const reg = await SessionRegistry.create(await openTestStore(':memory:', HOST), undefined, {
      instanceId: 'default',
    })
    registries.push(reg)
    // An issue's repo resolves only through a machine that reported it (2b803efb5);
    // the one host reports it, identically in all three runs.
    await reg.sessionStore.repos.addRepo('/repo', reg.sessionStore.hostMachine!.id)
    // A delta-cap client so the broadcast pipeline runs the full oplog path in
    // all three runs identically.
    const c = sink()
    const id = attachTestClient(reg.clientGateway, c.send)
    await reg.clientGateway.routeClientFrame(id, {
      type: 'hello',
      clientId: '',
      viewport: { cols: 80, rows: 24, dpr: 1 },
      caps: ['metadataDelta'],
    })
    return reg
  }
  const operatorCaller = (reg: SessionRegistry) =>
    appRouter.createCaller({
      ...requestPartsOf(reg),
      repos: {} as never,

      capability: OPERATOR,
      principal: permissiveFixturePrincipal(SELF_HOSTED_WORKSPACE_ID, OPERATOR, {
        parentSessionOf: () => undefined,
      }),
    })

  it('create → claim → comment → close yields identical rows, events, comments, and folded oplog via IssueService, the CLI command registry, and the tRPC router', async () => {
    try {
      // (a) IssueService direct.
      const regA = await freshRegistry()
      const a = await regA.issues.crud.create(regA.issues.reports.store.serverWriter, {
        repoPath: '/repo',
        title: 'Lifecycle',
        description: 'characterize me',
        startNow: false,
      })
      await regA.issues.crud.claim(regA.issues.reports.store.serverWriter, a.id, {
        owner: firstAdminMemberId(),
        caller: firstAdminMemberId(),
      })
      await regA.issues.commentsMail.addCallerComment(
        regA.issues.reports.store.serverWriter,
        a.id,
        'progress note',
        AS_OPERATOR,
      )
      await regA.issues.crud.close(regA.issues.reports.store.serverWriter, a.id, 'done', {
        caller: await firstAdminMemberId(regA.sessionStore),
      })

      // (b) the ISSUE_COMMANDS table — the CLI/MCP path — over the command
      // registry's in-process IssueTrpc-shaped client.
      const regB = await freshRegistry()
      const cli = regB.issueCommands.asIssueTrpc(OPERATOR)
      const created = await runIssueCli(
        [
          'create',
          '--repoPath',
          '/repo',
          '--title',
          'Lifecycle',
          '--description',
          'characterize me',
        ],
        cli,
      )
      const seq = /created (?:[A-Z]{2,5}-|#)(\d+)/.exec(created)?.[1]
      if (!seq) throw new Error(`no seq in: ${created}`)
      await runIssueCli(['claim', seq, '--assignee', 'me'], cli)
      await runIssueCli(['comment', seq, '--body', 'progress note'], cli)
      await runIssueCli(['close', seq, '--reason', 'done'], cli)
      const bId = await regB.issues.reports.resolveRef(seq)

      // (c) the tRPC router directly.
      const regC = await freshRegistry()
      const trpc = operatorCaller(regC)
      const c = await trpc.issues.create({
        repoPath: '/repo',
        title: 'Lifecycle',
        description: 'characterize me',
        startNow: false,
      })
      await trpc.issues.claim({ id: c.id, assignee: 'me' })
      await trpc.issues.addComment({ id: c.id, body: 'progress note' })
      await trpc.issues.close({ id: c.id, reason: 'done' })

      const obsA = await observe(regA, a.id)
      const obsB = await observe(regB, bId)
      const obsC = await observe(regC, c.id)

      // Sanity: the run actually did the whole lifecycle (guards against three
      // identically-empty observations passing vacuously).
      expect(obsA.wire).toMatchObject({
        stage: 'done',
        closedReason: 'done',
        // The assignee is the owner (POD-6287): the operator's claim keeps it theirs.
        assignee: firstAdminMemberId(),
      })
      // Boot no longer reconciles the log (POD-6221), so it records no event.
      expect((obsA.events as { kind: string }[]).map((e) => e.kind)).toEqual([
        'issue.created',
        'issue.stage_changed',
        'issue.closed',
      ])
      expect(obsA.comments).toHaveLength(1)
      // The author is the caller's own name on every path (POD-4751) — never a
      // label the caller chose.
      const operator = await (
        regA as unknown as {
          store: { users: { get(id: string): Promise<{ displayName: string } | undefined> } }
        }
      ).store.users.get(firstAdminMemberId())
      expect(obsA.comments).toMatchObject([
        { author: operator?.displayName, body: 'progress note' },
      ])
      expect(obsA.oplogIssues).toHaveLength(1)

      // The actual contract: all three entry points converge byte-for-byte
      // (modulo uuids/timestamps).
      expect(obsB).toEqual(obsA)
      expect(obsC).toEqual(obsA)
    } finally {
      for (const r of registries.splice(0)) await r.dispose()
    }
  })
})

// ---------------------------------------------------------------------------
// Contract 2 (cont.) — the closed state after the #24 stage-machine fix.
// "Closed" remains a derived predicate (stage === 'done' || closedReason != null),
// but update() now NORMALIZES every patch so the two fields can never diverge:
// a closedReason moves stage to done, a non-done stage clears closedReason (a
// real reopen), and close/reopen events derive from actual predicate flips.
// These tests pin the NEW behavior (they replaced the pre-#24 "known-weird"
// bimodality pins).
// ---------------------------------------------------------------------------

describe('characterization: closed-state normalization (contract 2, issue #24)', () => {
  it('a bare closedReason patch moves the stage to done (#24)', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await reg.sessionStore.repos.addRepo('/r', reg.sessionStore.hostMachine!.id)
    try {
      const w = await reg.issues.crud.create(reg.issues.reports.store.serverWriter, {
        repoPath: '/r',
        title: 'bimodal',
        startNow: false,
      })
      const patched = await reg.issues.crud.update(reg.issues.reports.store.serverWriter, w.id, {
        closedReason: 'wontfix',
      })
      // #24: closing via reason IS closing — stage follows to 'done'.
      expect(patched.stage).toBe('done')
      expect(patched.closedReason).toBe('wontfix')
      expect(
        (await reg.issues.reports.search({ repoPath: '/r', status: 'closed' })).map((i) => i.id),
      ).toEqual([w.id])
      expect(await reg.issues.reports.search({ repoPath: '/r', status: 'open' })).toEqual([])
      expect(await reg.issues.reports.stats('/r')).toMatchObject({ total: 1, closed: 1, open: 0 })
      // The close EVENT fires off the derived flip, with the patched reason.
      const closed = (await reg.sessionStore.events.listEventsSince(0)).filter(
        (e) => e.kind === 'issue.closed',
      )
      expect(closed).toHaveLength(1)
      expect(closed[0]?.payload).toMatchObject({ seq: w.seq, reason: 'wontfix' })
      // A contradictory patch (non-null reason + non-done stage) is nonsensical.
      await expect(
        reg.issues.crud.update(reg.issues.reports.store.serverWriter, w.id, {
          stage: 'in_progress',
          closedReason: 'wontfix',
        }),
      ).rejects.toThrow(/closedReason/)
    } finally {
      await reg.dispose()
    }
  })

  it('reopening via a stage patch clears closedReason — a REAL reopen (#24)', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await reg.sessionStore.repos.addRepo('/r', reg.sessionStore.hostMachine!.id)
    try {
      const w = await reg.issues.crud.create(reg.issues.reports.store.serverWriter, {
        repoPath: '/r',
        title: 'reopen me',
        startNow: false,
      })
      await reg.issues.crud.close(reg.issues.reports.store.serverWriter, w.id) // stage done + closedReason 'done'
      // The obvious "reopen": drag the card back to in_progress.
      const reopened = await reg.issues.crud.update(reg.issues.reports.store.serverWriter, w.id, {
        stage: 'in_progress',
      })
      expect(reopened.stage).toBe('in_progress')
      // #24: closedReason clears with the stage move, so the reopened issue is
      // open/ready-visible again — no explicit closedReason:null needed.
      expect(reopened.closedReason).toBeUndefined()
      expect(
        (await reg.issues.reports.search({ repoPath: '/r', status: 'open' })).map((i) => i.id),
      ).toEqual([w.id])
      expect(await reg.issues.reports.stats('/r')).toMatchObject({ closed: 0, open: 1 })
      // The reopen is observable: issue.reopened fires on the true→false flip.
      const reopenedEvents = (await reg.sessionStore.events.listEventsSince(0)).filter(
        (e) => e.kind === 'issue.reopened',
      )
      expect(reopenedEvents).toHaveLength(1)
      expect(reopenedEvents[0]?.payload).toMatchObject({ seq: w.seq })
    } finally {
      await reg.dispose()
    }
  })

  it('re-closing after a stage reopen emits a SECOND issue.closed event (#24)', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await reg.sessionStore.repos.addRepo('/r', reg.sessionStore.hostMachine!.id)
    try {
      const w = await reg.issues.crud.create(reg.issues.reports.store.serverWriter, {
        repoPath: '/r',
        title: 'audible re-close',
        startNow: false,
      })
      await reg.issues.crud.close(reg.issues.reports.store.serverWriter, w.id)
      await reg.issues.crud.update(reg.issues.reports.store.serverWriter, w.id, {
        stage: 'in_progress',
      }) // real reopen: reason clears
      await reg.issues.crud.update(reg.issues.reports.store.serverWriter, w.id, { stage: 'done' }) // drag back to done
      // #24: the reopen flipped the derived predicate false, so the re-close
      // flips it true again and issue.closed fires a second time.
      const closed = (await reg.sessionStore.events.listEventsSince(0)).filter(
        (e) => e.kind === 'issue.closed',
      )
      expect(closed).toHaveLength(2)
      // The second close came from a bare stage patch — reason defaults to 'done'.
      expect(closed[1]?.payload).toMatchObject({ seq: w.seq, reason: 'done' })
      // The stage churn IS visible as stage_changed (done→in_progress only;
      // transitions INTO done never emit stage_changed).
      const stages = (await reg.sessionStore.events.listEventsSince(0))
        .filter((e) => e.kind === 'issue.stage_changed')
        .map((e) => e.payload)
      expect(stages).toEqual([{ seq: w.seq, from: 'done', to: 'in_progress' }])
    } finally {
      await reg.dispose()
    }
  })
})

// ---------------------------------------------------------------------------
// Contract 3 — change-log cursor replay: the client-healing composition.
// (Monotonic seq, exact deltas, and the compaction signal are pinned in
// ledger.test.ts / store.changes.test.ts; this composes them into the actual
// consumer behavior: a lagging client healing to the exact live state.)
// ---------------------------------------------------------------------------

describe('characterization: change-log delta client heals to identical state (contract 3)', () => {
  /** A minimal delta consumer: fold changes into an id→value map. */
  const apply = (state: Map<string, unknown>, changes: MetadataChange[]): number => {
    let cursor = 0
    for (const c of changes) {
      if (c.op === 'upsert') state.set(c.id, (c as { value: unknown }).value)
      else state.delete(c.id)
      cursor = c.seq
    }
    return cursor
  }

  it('a client that missed N deltas reconstructs the exact live state from changesSince(cursor)', async () => {
    const store = await openTestStore(':memory:')
    const ledger = new Ledger(store, {
      repo: store.sync,
      now: Date.now,
      transact: async (fn) => await store.transact(fn),
    })
    const liveState = new Map<string, unknown>()
    const lagState = new Map<string, unknown>()

    // Round 1 — both clients see it. reconcile() is the full-truth diff path
    // (the same semantics the deleted broadcast-seam oplog's record() had).
    let changes = (
      await testLedgerWriter(ledger).commit(
        ledger.rowWrite([
          { entity: 'issueProjection', id: 'a', op: 'upsert', value: { id: 'a', title: 'a1' } },
          { entity: 'issueProjection', id: 'b', op: 'upsert', value: { id: 'b', title: 'b1' } },
        ]),
      )
    ).changes
    apply(liveState, changes)
    const lagCursor = apply(lagState, changes)

    // Rounds 2-3 happen while the lagging client is offline: an edit, a removal,
    // and a brand-new entity.
    apply(
      liveState,
      (
        await testLedgerWriter(ledger).commit(
          ledger.rowWrite([
            { entity: 'issueProjection', id: 'a', op: 'upsert', value: { id: 'a', title: 'a2' } },
            { entity: 'issueProjection', id: 'b', op: 'remove' },
          ]),
        )
      ).changes,
    )
    changes = (
      await testLedgerWriter(ledger).commit(
        ledger.rowWrite([
          { entity: 'issueProjection', id: 'a', op: 'upsert', value: { id: 'a', title: 'a3' } },
          { entity: 'issueProjection', id: 'c', op: 'upsert', value: { id: 'c', title: 'c1' } },
        ]),
      )
    ).changes
    apply(liveState, changes)

    // Heal: exactly the missed range, and folding it reproduces the live state.
    const missed = await ledger.changesSince(lagCursor)
    expect(missed).not.toBeNull()
    const healedCursor = apply(lagState, missed as MetadataChange[])
    expect(lagState).toEqual(liveState)
    expect(healedCursor).toBe(await ledger.cursor())

    // Compaction past the client's cursor forces the full-resync signal (null),
    // never a silent partial delta.
    await store.sync.pruneChangeBatch(
      await store.sync.planChangePrune({ keepRows: 1, maxAgeMs: 60_000, now: Date.now() }),
      500,
    )
    expect(await ledger.changesSince(lagCursor)).toBeNull()
    await store.close()
  })
})

// ---------------------------------------------------------------------------
// Contract 5 — DB compatibility: reopening a database created by the CURRENT
// schema code with the same code is a no-op. This is the safety net for the
// Phase 1 migration conversion: after it, this same test must still pass on a
// db created by the pre-migration code path.
// ---------------------------------------------------------------------------

describe('characterization: same-version DB reopen is a no-op (contract 5)', () => {
  const schemaOf = (file: string): unknown[] => {
    const db = openDatabase(file)
    const rows = db
      .prepare(
        "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
      )
      .all()
    db.close()
    return rows
  }

  it('close + reopen preserves the full schema and every row across all table families', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'podium-char-db-')), 'podium.db')

    // Populate one row in each family through the real write paths.
    const store1 = await openTestStore(file)
    const reg1 = await SessionRegistry.create(store1, undefined, { instanceId: 'default' })
    await attachHostDaemon(reg1, () => {}, { repos: ['/repo'] })
    const { sessionId } = await reg1.live.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/proj',
    })
    const issue = await reg1.issues.crud.create(reg1.issues.reports.store.serverWriter, {
      repoPath: '/repo',
      title: 'survive',
      startNow: false,
    })
    await reg1.issues.commentsMail.addComment(
      reg1.issues.reports.store.serverWriter,
      issue.id,
      'agent:test',
      'durable note',
      AS_OPERATOR,
    )
    await reg1.issues.crud.close(reg1.issues.reports.store.serverWriter, issue.id, 'done')
    await reg1.services.mutations.once(asMutationId('mut-char-1'), 'issues.close', () => ({
      ok: true,
    }))
    await store1.sync.enqueueMessage({ id: 'qm-char-1', sessionId, text: 'queued', queuedAt: 1000 })
    await reg1.live.sessions.flushBroadcasts() // oplog `changes` rows

    // Capture the observable truth, then shut down cleanly.
    const before = {
      sessionIds: (await store1.sessions.loadSessions()).map((s) => s.id),
      issue: await store1.issues.getIssue(issue.id),
      comments: await store1.issues.listIssueComments(issue.id),
      events: await store1.events.listEventsSince(0),
      changes: await store1.sync.changesSince(0),
      maxChangeSeq: await store1.sync.maxChangeSeq(),
      applied: await store1.sync.getAppliedMutation(asMutationId('mut-char-1')),
      queued: await store1.sync.listQueuedMessages(sessionId),
    }
    // This fixture writes directly through MutationLedger, without actor scoping.
    expect(before.applied).toBeDefined()
    expect(before.sessionIds).toContain(sessionId)
    expect(before.issue).not.toBeNull()
    expect(before.changes.length).toBeGreaterThan(0)
    await reg1.dispose()
    await store1.close()

    const schemaBefore = schemaOf(file)
    expect(schemaBefore.length).toBeGreaterThan(10) // the schema actually exists

    // Reopen with the SAME code: the constructor migration pass must not fire any
    // destructive ALTER twice, drop data, or reshape the schema.
    const store2 = await openTestStore(file)
    // A test store installs its change capture when a log attaches; a
    // production boot installs it at open (POD-6920).
    await store2.attachChangeLog()
    const after = {
      sessionIds: (await store2.sessions.loadSessions()).map((s) => s.id),
      issue: await store2.issues.getIssue(issue.id),
      comments: await store2.issues.listIssueComments(issue.id),
      events: await store2.events.listEventsSince(0),
      changes: await store2.sync.changesSince(0),
      maxChangeSeq: await store2.sync.maxChangeSeq(),
      applied: await store2.sync.getAppliedMutation(asMutationId('mut-char-1')),
      queued: await store2.sync.listQueuedMessages(sessionId),
    }
    expect(after).toEqual(before)

    // The oplog seq keeps counting from where it was — a reset here would corrupt
    // every client cursor.
    const next = await store2.sync.appendChanges(
      [{ entity: 'issueProjection', entityId: issue.id, op: 'upsert', payload: '{}' }],
      2000,
    )
    expect(next).toEqual([before.maxChangeSeq + 1])
    await store2.close()

    expect(schemaOf(file)).toEqual(schemaBefore)
  })
})

// ---------------------------------------------------------------------------
// Contract 6 — authz failure MODES by tRPC error code. router.issues.test.ts
// pins the message text; these pin the CODE split (FORBIDDEN = hard role
// denial vs PRECONDITION_FAILED = scope violation, overridable) and that the
// mailClaim in-proc duplicate of the middleware check behaves identically.
// ---------------------------------------------------------------------------

describe('characterization: authz error codes + mailClaim/middleware parity (contract 6)', () => {
  const outcome = (p: Promise<unknown>): Promise<string> =>
    p.then(
      () => 'OK',
      (e) => (e as { code?: string }).code ?? `no-code:${(e as Error).message}`,
    )

  it('scope violations are PRECONDITION_FAILED, role denials are FORBIDDEN, operator passes — identically via the middleware and the in-proc mailClaim check', async () => {
    const reg = await SessionRegistry.create(undefined, undefined, { instanceId: 'default' })
    await reg.sessionStore.repos.addRepo('/r', reg.sessionStore.hostMachine!.id)
    try {
      const op = appRouter.createCaller({
        ...requestPartsOf(reg),
        repos: {} as never,

        capability: OPERATOR,
        principal: permissiveFixturePrincipal(SELF_HOSTED_WORKSPACE_ID, OPERATOR, {
          parentSessionOf: () => undefined,
        }),
      })
      const caller = (capability: Capability, overrideScope = false) =>
        appRouter.createCaller({
          ...requestPartsOf(reg),
          repos: {} as never,

          capability,
          principal: permissiveFixturePrincipal(SELF_HOSTED_WORKSPACE_ID, capability, {
            parentSessionOf: () => undefined,
          }),
          overrideScope,
        })
      const A = await op.issues.create({ repoPath: '/r', title: 'mine', startNow: false })
      const C = await op.issues.create({
        repoPath: '/r',
        title: 'visible sibling',
        startNow: false,
      })
      const otherUser = asUserId('user:other')
      const other = caller({
        workspaceId: SELF_HOSTED_WORKSPACE_ID,
        role: 'admin',
        scope: { kind: 'all' },
        actorUser: otherUser,
        onBehalfOf: otherUser,
      })
      const B = await other.issues.create({ repoPath: '/r', title: 'theirs', startNow: false })
      // Seed durable mailbox rows directly: the production send path can
      // legitimately dead-letter when these fixture issues have no recipient
      // sessions, while this contract is specifically about claim authz.
      const mailA = await seedMailboxRow(reg.sessionStore, A.id, 'operator', 'for A')
      const mailB = await seedMailboxRow(reg.sessionStore, B.id, 'operator', 'for B')
      const mailC = await seedMailboxRow(reg.sessionStore, C.id, 'operator', 'for C')

      const worker = caller({
        workspaceId: SELF_HOSTED_WORKSPACE_ID,
        role: 'worker',
        scope: { kind: 'subtree', rootId: A.id },
        actorUser: firstAdminMemberId(),
        onBehalfOf: firstAdminMemberId(),
      })
      const viewer = caller({
        workspaceId: SELF_HOSTED_WORKSPACE_ID,
        role: 'viewer',
        scope: { kind: 'all' },
        actorUser: firstAdminMemberId(),
        onBehalfOf: firstAdminMemberId(),
      })

      // Middleware path (issues.update / issues.delete).
      expect(await outcome(worker.issues.update({ id: A.id, patch: { brief: 'in' } }))).toBe('OK')
      expect(await outcome(worker.issues.update({ id: B.id, patch: { brief: 'out' } }))).toBe(
        'PRECONDITION_FAILED',
      )
      expect(await outcome(viewer.issues.update({ id: A.id, patch: { brief: 'x' } }))).toBe(
        'FORBIDDEN',
      )
      expect(await outcome(worker.issues.delete({ id: A.id }))).toBe('FORBIDDEN') // manage beats scope
      expect(await outcome(op.issues.update({ id: B.id, patch: { brief: 'op' } }))).toBe('OK')

      // mailClaim resolves the message target under the caller's visibility first.
      // Every member reads every task (design §2.2, §4.1; 6d0dc46741 retired the
      // owner-or-grant task read), so another member's task B is visible and an
      // out-of-scope claim on it is the same overridable scope violation as the
      // middleware's, not an absence.
      expect(await outcome(viewer.issues.mailClaim({ messageId: mailA.id }))).toBe('FORBIDDEN')
      expect(await outcome(worker.issues.mailClaim({ messageId: mailB.id }))).toBe(
        'PRECONDITION_FAILED',
      )
      expect(await outcome(worker.issues.mailClaim({ messageId: mailA.id }))).toBe('OK')

      // The override lever unlocks exactly the PRECONDITION_FAILED cases, on both
      // paths — and never the FORBIDDEN ones.
      const overridden = caller(
        {
          workspaceId: SELF_HOSTED_WORKSPACE_ID,
          role: 'worker',
          scope: { kind: 'subtree', rootId: A.id },
          actorUser: firstAdminMemberId(),
          onBehalfOf: firstAdminMemberId(),
        },
        true,
      )
      expect(await outcome(overridden.issues.update({ id: C.id, patch: { brief: 'o' } }))).toBe(
        'OK',
      )
      expect(await outcome(overridden.issues.mailClaim({ messageId: mailC.id }))).toBe('OK')
      // B is visible to the worker's human, who may write it (§2.2), so the
      // override lever reaches it like C.
      expect(await outcome(overridden.issues.mailClaim({ messageId: mailB.id }))).toBe('OK')
      const overriddenViewer = caller(
        {
          workspaceId: SELF_HOSTED_WORKSPACE_ID,
          role: 'viewer',
          scope: { kind: 'all' },
          actorUser: firstAdminMemberId(),
          onBehalfOf: firstAdminMemberId(),
        },
        true,
      )
      expect(
        await outcome(overriddenViewer.issues.update({ id: A.id, patch: { brief: 'x' } })),
      ).toBe('FORBIDDEN')
    } finally {
      await reg.dispose()
    }
  })
})
