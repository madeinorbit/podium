/**
 * HOW A SESSION STOOD WHEN IT STOPPED (POD-9451), on the run's engine: SQLite on the store lane,
 * Postgres on `server-store-pg`. The machine's reports go through the server's real report path.
 *
 * - Every way to stop leaves the record with the session's last activity, its last finished turn and,
 *   when its agent was blocked or had failed, that state; and it is one change of the record.
 * - A report that arrives after the stop moves them forward and never back.
 * - A start says whether its run command carries a prompt.
 *
 * Numbers in parentheses are the points of the acceptance list.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import {
  type AgentState,
  agentStateAtStop,
  asIssueId,
  asMachineId,
  messageWaiting,
  type SessionId,
  type SessionMeta,
  sessionStanding,
} from '@podium/model'
import type { WriteScope } from '@podium/sync'
import { fixtureWriteScope } from '@podium/sync/testing'
import { sql } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionRegistry } from '../live/relay'
import { parkRunning } from '../modules/cloud/return'
import { sessionUpdateStatements } from '../modules/sessions/session-columns'
import { attachHostDaemon } from '../test-support/host-daemon'
import { reportToServer } from '../test-support/machine-reports'
import { openTestStore } from '../test-support/open-test-store'
import { seedSessionRow } from '../test-support/session-row-seed'
import { runEnded } from '../test-support/session-run'
import { countStatements } from '../test-support/statement-count'
import { storeSql } from '../test-support/store-sql'

const closers: Array<() => unknown> = []
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
})

const T0 = Date.now() + 60_000
const at = (second: number) => new Date(T0 + second * 1000).toISOString()

const blocked: AgentState = {
  state: 'blocked',
  since: at(50),
  turnStartedAt: at(45),
  turnFinishedAt: at(30),
  need: { kind: 'permission', summary: 'Run the tests?', ask: { toolName: 'Bash' } },
}
const failed: AgentState = {
  state: 'error',
  since: at(50),
  turnStartedAt: at(45),
  turnFinishedAt: at(50),
  error: { class: 'rate_limit', retryable: false, detail: 'Usage limit reached' },
}
const idle: AgentState = {
  state: 'idle',
  since: at(50),
  outcome: 'done',
  turnStartedAt: at(45),
  turnFinishedAt: at(50),
}
/** What a report of the end of the process itself says: no turn finished, nothing asked. */
const ended = (turnFinishedAt: string): AgentState => ({
  state: 'idle',
  since: at(70),
  turnFinishedAt,
})

async function server() {
  const store = await openTestStore(':memory:')
  closers.push(() => store.close())
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  closers.push(() => reg.dispose())
  const machineId = store.hostMachine!.id
  await attachHostDaemon(reg, () => {})

  const bind = (sessionId: SessionId) =>
    reg.gateway.routeDaemonFrame(machineId, {
      type: 'bind',
      sessionId,
      cmd: 'claude',
      cwd: '/w',
      agentKind: 'claude-code',
      geometry: { cols: 80, rows: 24 },
    })
  const create = async (initialPrompt?: string) => {
    const { sessionId } = await reg.live.sessions.createSession({
      agentKind: 'claude-code',
      cwd: '/w',
      ...(initialPrompt ? { initialPrompt } : {}),
    })
    return sessionId as SessionId
  }
  /** A session that runs, with nothing of its start left to happen. */
  const live = async (initialPrompt?: string) => {
    const id = await create(initialPrompt)
    await bind(id)
    await runEnded(reg, id)
    return id
  }
  const activity = (sessionId: SessionId, activityAt: string, observedAt = activityAt) =>
    reportToServer(reg, machineId, 'sessionActivity', {
      sessionId,
      lastInputAt: null,
      lastHumanInputAt: null,
      lastOutputAt: null,
      submittedAt: null,
      personSubmittedAt: null,
      active: true,
      busy: false,
      activityAt,
      observedAt,
    })
  const state = (sessionId: SessionId, value: AgentState, observedAt: string) =>
    reportToServer(reg, machineId, 'sessionAgentState', { sessionId, state: value, observedAt })
  const end = async (
    sessionId: SessionId,
    how: Parameters<typeof reportToServer<'sessionEnded'>>[3]['end'],
  ) => {
    await reportToServer(reg, machineId, 'sessionEnded', { sessionId, end: how })
    await reg.machineReports.settled()
  }
  const position = async () => (await store.sync.changesSince(0, 100_000)).at(-1)?.seq ?? 0
  /** The record's changes since `from`, as every client app gets them. */
  const changes = async (sessionId: SessionId, from: number) =>
    (await store.sync.changesSince(from, 100_000))
      .filter((change) => change.entity === 'session' && change.entityId === sessionId)
      .map((change) => JSON.parse(change.payload ?? 'null') as SessionMeta | null)
  /** A write of the store that is no session column write, in a commit of its own. */
  const commit = async (write: (scope: WriteScope) => Promise<unknown>) => {
    await reg.live.sessions.serverWriter.commit({ write })
  }
  const row = async (sessionId: SessionId) => (await store.sessions.getSession(sessionId))!
  const final = async (sessionId: SessionId) => {
    const { finalActivityAt, finalTurnFinishedAt, finalState } = await row(sessionId)
    return { finalActivityAt, finalTurnFinishedAt, finalState }
  }
  return {
    store,
    reg,
    machineId,
    create,
    live,
    activity,
    state,
    end,
    position,
    changes,
    commit,
    row,
    final,
  }
}
type Server = Awaited<ReturnType<typeof server>>

const asksUser = async (s: Server, id: SessionId): Promise<boolean> => {
  const found = await storeSql(s.store).get<{ asks: number }>(
    sql`SELECT CAST(asks_user AS INTEGER) AS asks FROM sessions WHERE workspace_id = ${s.store.workspaceId} AND id = ${id}`,
  )
  return found?.asks === 1
}

/** Every way a session stops (1). */
const STOPS: Readonly<Record<string, (s: Server, id: SessionId) => Promise<unknown>>> = {
  'the machine parks it': (s, id) => s.end(id, { kind: 'parked', because: 'memory' }),
  'its process exits': (s, id) => s.end(id, { kind: 'exited', code: 0 }),
  'its process crashes': (s, id) => s.end(id, { kind: 'exited', code: 1 }),
  'nothing is left to attach to': (s, id) =>
    s.end(id, { kind: 'recovery-failed', reason: 'the durable host is gone' }),
  'a person stops it': (s, id) => s.reg.live.issueSessionLifecycle.stopSession({ sessionId: id }),
  'a person archives it': (s, id) =>
    s.reg.services.sessionColumns.setArchived(s.reg.live.sessions.serverWriter, id, true),
  'it ends on the way to another machine': async (s, id) => {
    await s.store.sessions.updateColumns(fixtureWriteScope(), id, {
      handoffTargetMachineId: asMachineId('m-target'),
    })
    await s.end(id, { kind: 'exited', code: 0 })
  },
  'its start on the machine it moved to fails': async (s, id) => {
    const target = { machineId: asMachineId('m-target') }
    await s.store.sessions.updateColumns(fixtureWriteScope(), id, target)
    await s.store.sessions.updateColumns(
      fixtureWriteScope(),
      id,
      { status: 'hibernated', adoptMoveId: 'move-1' },
      target,
    )
  },
  'its sandbox is gone': async (s, id) => parkRunning(s.store, s.machineId, [await s.row(id)], T0),
}

describe('a stop', () => {
  for (const [name, stop] of Object.entries(STOPS)) {
    it(`leaves the final values when ${name} (1)`, async () => {
      const s = await server()
      const id = await s.live()
      await s.activity(id, at(40))
      await s.state(id, blocked, at(51))
      const from = await s.position()
      await stop(s, id)
      expect(await s.final(id)).toEqual({
        finalActivityAt: at(40),
        finalTurnFinishedAt: at(30),
        finalState: { state: 'blocked', since: at(50), need: blocked.need },
      })
      // One change of the record says that it stopped, and it says the rest too (3).
      const stopped = (await s.changes(id, from)).filter(
        (record) => record?.status === 'hibernated' || record?.status === 'exited',
      )
      expect(stopped).toHaveLength(1)
      expect(stopped[0]).toMatchObject({
        finalActivityAt: at(40),
        finalTurnFinishedAt: at(30),
        finalState: { state: 'blocked' },
      })
    })
  }

  it('by a delete is there again after the restore (1)', async () => {
    const s = await server()
    const id = await s.live()
    await s.activity(id, at(40))
    await s.state(id, failed, at(51))
    const issue = asIssueId('iss-gone')
    expect(
      await s.store.sessions.softDeleteForIssue(fixtureWriteScope(), [id], issue, at(60)),
    ).toEqual([id])
    await s.commit((scope) => s.store.sessions.restoreDeletedForIssue(scope, issue))
    expect(await s.row(id)).toMatchObject({ status: 'exited', stopReason: 'forced' })
    expect(await s.final(id)).toEqual({
      finalActivityAt: at(40),
      finalTurnFinishedAt: at(50),
      finalState: { state: 'error', since: at(50), error: failed.error },
    })
  })

  it('is not made by the delete of a session on the move', async () => {
    const s = await server()
    const id = await s.live()
    await s.store.sessions.updateColumns(fixtureWriteScope(), id, {
      handoffTargetMachineId: asMachineId('m-target'),
    })
    expect(
      await s.store.sessions.softDeleteSessions(fixtureWriteScope(), [id], at(60), 'standalone'),
    ).toEqual([])
    expect((await s.row(id)).status).toBe('live')
  })

  it('after ten turns is the first time they reach the record (3)', async () => {
    const s = await server()
    const id = await s.live()
    const from = await s.position()
    for (let turn = 0; turn < 10; turn++) {
      await s.state(id, { state: 'working', since: at(turn * 4) }, at(turn * 4))
      await s.activity(id, at(turn * 4 + 1))
      const done = { ...idle, since: at(turn * 4 + 2), turnFinishedAt: at(turn * 4 + 2) }
      await s.state(id, done, at(turn * 4 + 2))
    }
    expect(await s.changes(id, from)).toEqual([])
    await s.end(id, { kind: 'parked', because: 'memory' })
    expect(await s.changes(id, from)).toHaveLength(1)
    expect(await s.final(id)).toEqual({
      finalActivityAt: at(37),
      finalTurnFinishedAt: at(38),
      finalState: null,
    })
  })

  it('keeps a state only for blocked and error, with its content, and asks_user follows (5)', async () => {
    const s = await server()
    for (const [value, finalState] of [
      [blocked, { state: 'blocked', since: at(50), need: blocked.need }],
      [failed, { state: 'error', since: at(50), error: failed.error }],
      [idle, null],
      [{ state: 'working', since: at(50) }, null],
      [{ ...idle, waitingOn: { agents: 0, commands: 1, timers: 0 } }, null],
      [{ state: 'unknown', since: at(50) }, null],
    ] as const) {
      const id = await s.live()
      await s.state(id, value as AgentState, at(51))
      expect((await s.row(id)).finalState).toBeNull()
      expect(await asksUser(s, id)).toBe(false)
      await s.end(id, { kind: 'parked', because: 'memory' })
      expect((await s.final(id)).finalState).toEqual(finalState)
      expect(await asksUser(s, id)).toBe(finalState !== null)
    }
    const offered = await s.live()
    const offer = { message: 'Ready', actions: [], createdAt: at(1) }
    await s.commit((scope) => s.store.sessions.setOffer(scope, offered, offer))
    expect(await asksUser(s, offered)).toBe(true)
  })

  it('reads what it writes in one statement', async () => {
    const s = await server()
    const live = await s.row(await s.live())
    const store = await openTestStore(':memory:')
    closers.push(() => store.close())
    const { issueId: _, refIssueId: __, refLetter: ___, ...row } = live
    await seedSessionRow(store, fixtureWriteScope(), row)
    const { statements } = await countStatements(store, () =>
      store.sessions.updateColumns(fixtureWriteScope(), row.id, { status: 'exited' }),
    )
    expect(statements).toBe(2)
  })

  it('a second one changes nothing', async () => {
    const s = await server()
    const id = await s.live()
    await s.state(id, blocked, at(51))
    await s.end(id, { kind: 'parked', because: 'memory' })
    const before = await s.final(id)
    await s.store.sessions.updateColumns(fixtureWriteScope(), id, { status: 'exited' })
    expect(await s.final(id)).toEqual(before)
  })
})

describe("an assistant's task list", () => {
  it('puts the task of a blocked or failed agent first, while it runs and after its stop', async () => {
    const s = await server()
    await s.store.repos.addRepo('/r', s.machineId)
    const issue = await s.reg.services.issues.crud.create(s.reg.live.sessions.serverWriter, {
      repoPath: '/r',
      title: 'Task',
      startNow: false,
    })
    const id = await s.live()
    await s.store.sessions.updateColumns(fixtureWriteScope(), id, { issueId: issue.id })
    const { ownerUserId, machineId } = await s.row(id)
    const { repoId } = (await s.store.issues.getIssue(issue.id))!
    const rank = async () =>
      (
        await s.store.issues.listTasksOf({
          repoIds: [repoId!],
          member: ownerUserId!,
          closed: false,
          limit: 10,
        })
      ).find(({ row }) => row.id === issue.id)?.after.rank
    expect(await rank()).toBe(1)
    await s.state(id, blocked, at(51))
    expect(await rank()).toBe(0)
    await s.state(id, { state: 'working', since: at(52) }, at(52))
    expect(await rank()).toBe(1)
    await s.state(id, failed, at(53))
    expect(await rank()).toBe(0)
    // What the machine it left reported is not what it does now.
    const elsewhere = asMachineId('m-target')
    await s.store.sessions.updateColumns(fixtureWriteScope(), id, { machineId: elsewhere })
    expect(await rank()).toBe(1)
    await s.store.sessions.updateColumns(fixtureWriteScope(), id, { machineId })
    await s.end(id, { kind: 'parked', because: 'memory' })
    expect(await rank()).toBe(0)
  })
})

describe('a report that arrives after the stop', () => {
  it('moves the final values forward and never back (4)', async () => {
    const s = await server()
    const id = await s.live()
    await s.activity(id, at(20))
    await s.state(id, { ...idle, since: at(20), turnFinishedAt: at(20) }, at(20))
    await s.reg.live.issueSessionLifecycle.stopSession({ sessionId: id })
    expect(await s.final(id)).toMatchObject({ finalActivityAt: at(20), finalState: null })

    const from = await s.position()
    await s.activity(id, at(48))
    await s.state(id, failed, at(51))
    const last = {
      finalActivityAt: at(48),
      finalTurnFinishedAt: at(50),
      finalState: { state: 'error', since: at(50), error: failed.error },
    }
    expect(await s.final(id)).toEqual(last)
    // One change each, and the session stays stopped.
    const changes = await s.changes(id, from)
    expect(changes).toHaveLength(2)
    expect(changes.at(-1)).toMatchObject({ ...last, status: (await s.row(id)).status })

    await s.activity(id, at(30), at(60))
    await s.state(id, { ...idle, since: at(10), turnFinishedAt: at(10) }, at(9))
    expect(await s.final(id)).toEqual(last)
  })

  it('does not take the end of the process for an answer (4)', async () => {
    const s = await server()
    const id = await s.live()
    await s.state(id, blocked, at(51))
    await s.end(id, { kind: 'parked', because: 'memory' })
    const asked = await s.final(id)
    await s.state(id, ended(at(30)), at(70))
    expect(await s.final(id)).toEqual(asked)
    // A turn that finished since says that the request was answered.
    await s.state(id, ended(at(65)), at(71))
    expect(await s.final(id)).toMatchObject({ finalTurnFinishedAt: at(65), finalState: null })
  })

  it('leaves a session that runs again alone', async () => {
    const s = await server()
    const id = await s.live()
    await s.store.sessions.moveFinalValues(fixtureWriteScope(), id, { activityAt: at(99) })
    expect((await s.final(id)).finalActivityAt).toBe((await s.row(id)).createdAt)
  })
})

describe('a wake', () => {
  it('that never ran leaves the session as it stopped; one that ran ends that state', async () => {
    const s = await server()
    const id = await s.live()
    await s.activity(id, at(40))
    await s.state(id, failed, at(51))
    await s.end(id, { kind: 'parked', because: 'memory' })
    const stopped = await s.final(id)
    const write = (status: 'starting' | 'live' | 'hibernated') =>
      s.store.sessions.updateColumns(fixtureWriteScope(), id, { status })
    await write('starting')
    await write('hibernated')
    expect(await s.final(id)).toEqual(stopped)
    await write('starting')
    await write('live')
    expect(await s.final(id)).toEqual({ ...stopped, finalState: null })
  })

  const word = async (s: Server, id: SessionId) => {
    const record = (await s.changes(id, 0)).at(-1)!
    return sessionStanding({
      status: record.status,
      messageWaiting: messageWaiting(record),
      agentState: agentStateAtStop(record),
    }).word
  }

  it('reads Working with a prompt in its command, else Idle, also after one with a prompt (8)', async () => {
    const s = await server()
    const from = await s.position()
    const silent = await s.create()
    const silentStart = await s.changes(silent, from)
    const prompted = await s.live('Fix the login screen')
    const starting = (await s.changes(prompted, from)).filter((r) => r?.status === 'starting')
    expect(starting).toHaveLength(silentStart.length)
    expect(starting.at(-1)).toMatchObject({ startsWithPrompt: true })
    expect(await word(s, silent)).toBe('idle')
    expect(
      sessionStanding({ status: 'starting', messageWaiting: messageWaiting(starting.at(-1)!) })
        .word,
    ).toBe('working')

    await s.end(prompted, { kind: 'parked', because: 'memory' })
    const parked = await s.position()
    await s.store.sessions.updateColumns(fixtureWriteScope(), prompted, { status: 'starting' })
    expect(await s.changes(prompted, parked)).toHaveLength(1)
    expect(await word(s, prompted)).toBe('idle')
  })
})

/** Production sources of the server, without migrations and test support. */
function sources(): { file: string; text: string }[] {
  const root = join(import.meta.dirname, '..')
  return readdirSync(root, { recursive: true, withFileTypes: true }).flatMap((entry) => {
    const path = join(entry.parentPath, entry.name)
    const file = relative(root, path)
    if (!entry.isFile() || !file.endsWith('.ts') || /\.test\.ts$|\.type-test\.ts$/.test(file))
      return []
    if (/^(migrations|test-support)\//.test(file)) return []
    return [{ file, text: readFileSync(path, 'utf8') }]
  })
}

/** The statements of `text` that can set `sessions.status`: through the builder, or as SQL text. */
function statusWrites(text: string): string[] {
  const built = sessionUpdateStatements(
    text.replaceAll(/\.update\(\s*sessions\s*\)/g, '.update(t.sessions)'),
  )
    .filter(({ columns }) => columns.some((c) => c === 'status' || c === '<computed>'))
    .map(({ name }) => name)
  const raw = [
    ...text.matchAll(
      /UPDATE\s+["`]?sessions["`]?\s(?:(?!WHERE)[\s\S]){0,2000}?SET([\s\S]{0,2000}?)WHERE/gi,
    ),
  ]
    .filter(([, set]) => /(^|[\s,"`])status["`]?\s*=/.test(set!))
    .map(() => '<sql>')
  return [...built, ...raw]
}

describe('no other statement stops a session (2)', () => {
  it('in the server sources', () => {
    const found = sources().flatMap(({ file, text }) =>
      statusWrites(text).map((name) => `${file}: ${name}`),
    )
    // `updateSessionColumns` is the statement of `updateColumns`. The restore writes `exited` on rows
    // the delete already stopped.
    expect(found.sort()).toEqual([
      'store/sessions.ts: restoreSessionsOfIssue',
      'store/sessions.ts: updateSessionColumns',
    ])
    const store = sources().find(({ file }) => file === 'store/sessions.ts')!.text
    // Run in one place, which only the stop rule's three callers reach.
    expect(store.match(/updateSessionColumns\(/g)).toHaveLength(1)
    expect(store.match(/this\.writeColumns\(/g)).toHaveLength(3)
  })

  it('and the scan sees one that is planted', () => {
    expect(
      statusWrites(
        "const stop = prepared((db, t) => db.update(t.sessions).set({ status: 'exited' }))",
      ),
    ).toEqual(['stop'])
    expect(statusWrites("sql`UPDATE sessions SET status = 'exited' WHERE id = ${id}`")).toEqual([
      '<sql>',
    ])
    expect(statusWrites('sql`UPDATE "sessions" SET "status" = \'exited\' WHERE id = 1`')).toEqual([
      '<sql>',
    ])
  })
})
