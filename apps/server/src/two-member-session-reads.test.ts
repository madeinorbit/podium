/**
 * A MEMBER READS ONLY THEIR OWN SESSIONS' ASKS AND RECORDS (POD-8700, security review API-2).
 *
 * An ask belongs to its session, and sessions are private (design §2.3, POD-6283):
 * the live feed carries a pending interaction to the session's owner alone. The two
 * tRPC reads, `interactions.list` and `interactions.forSession`, answer the same
 * rule over HTTP with each member's own login: Bob's enumeration holds none of
 * Alice's asks, and Alice's session reads as one with no asks to Bob, the same as a
 * session that does not exist. The owner still reads hers, open and resolved.
 *
 * A command record about a session (`effects.wait`, `effects.list`) is read by the session's
 * owner or the record's writer: a handoff's kind asks only that the session exists, and a
 * launch's passes while its session row is not there yet.
 *
 * On both store engines: the enumeration is a store read joined to the session's
 * owner.
 */

import { randomUUID } from 'node:crypto'
import type { SessionId, UserId } from '@podium/model'
import {
  CLIENT_WIRE_VERSION,
  type ServerMessage,
  type TopicPayload,
  topicKey,
} from '@podium/protocol'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { userCommandPrincipal } from './command-principal'
import { liveDial } from './test-support/live-dial'
import { clonePgTestDatabase, testStoreEngine } from './test-support/pg-test-database'
import {
  MEMBERS,
  type MemberName,
  startTwoMemberInstance,
  type TwoMemberInstance,
} from './test-support/two-member-instance'

let f: TwoMemberInstance
const priorDatabaseUrl = process.env.PODIUM_DATABASE_URL

/** One open question on the session, recorded the way an observed ask is. */
const askOn = async (sessionId: SessionId, id: string): Promise<void> => {
  await f.handle.registry.services.interactions.ask({
    interaction: {
      id,
      sessionId,
      kind: 'question',
      payload: {
        v: 1,
        questions: [
          { question: `secret of ${id}?`, multiSelect: false, previewLayout: false, options: [] },
        ],
      },
      source: 'protocol',
      answerable: 'structured',
      fingerprint: `fp-${id}`,
    },
  })
}

beforeAll(async () => {
  if (testStoreEngine() === 'pg')
    process.env.PODIUM_DATABASE_URL = (await clonePgTestDatabase()).url
  f = await startTwoMemberInstance()
  await askOn(f.sessions.alice, 'ixn-alice')
  await askOn(f.sessions.bob, 'ixn-bob')
}, 60_000)
afterAll(async () => {
  await f?.close()
  if (priorDatabaseUrl === undefined) delete process.env.PODIUM_DATABASE_URL
  else process.env.PODIUM_DATABASE_URL = priorDatabaseUrl
})

type Ask = { id: string; sessionId: string }

const list = async (member: MemberName, sessionId?: string): Promise<Ask[]> =>
  (await (
    await f.as(member)
  ).trpc.interactions.list.query(sessionId === undefined ? undefined : { sessionId })) as Ask[]

const forSession = async (member: MemberName, sessionId: string): Promise<Ask[]> =>
  (await (
    await f.as(member)
  ).trpc.interactions.forSession.query({
    sessionId,
    limit: 500,
  })) as Ask[]

const ids = (rows: readonly Ask[]): string[] => rows.map((row) => row.id).sort()

describe('interactions.list', () => {
  it("serves each member their own sessions' open asks and none of another member's", async () => {
    expect(ids(await list('alice'))).toEqual(['ixn-alice'])
    expect(ids(await list('bob'))).toEqual(['ixn-bob'])
  })

  it("answers another member's session as one with no asks, like a session that does not exist", async () => {
    expect(await list('bob', f.sessions.alice)).toEqual([])
    expect(await list('bob', 'no-such-session')).toEqual([])
    expect(ids(await list('alice', f.sessions.alice))).toEqual(['ixn-alice'])
  })
})

describe('interactions.forSession', () => {
  it("refuses another member's session history as empty and serves the owner hers", async () => {
    expect(await forSession('bob', f.sessions.alice)).toEqual([])
    expect(await forSession('bob', 'no-such-session')).toEqual([])
    expect(ids(await forSession('alice', f.sessions.alice))).toEqual(['ixn-alice'])
    expect(ids(await forSession('bob', f.sessions.bob))).toEqual(['ixn-bob'])
  })
})

describe('effects.wait on a record about a session', () => {
  /** A command record as its kind's route writes it, created by `writer`. */
  const recordOn = async (
    kind: 'session.handoff' | 'session.launch',
    sessionId: string,
    writer: UserId,
    input: unknown,
  ): Promise<string> => {
    const id = `eff_${randomUUID()}`
    await f.handle.registry.sessionStore.effects.insert(
      fixtureWriteScope(),
      {
        id,
        kind,
        target: { kind: 'session', id: sessionId },
        input,
        deadlineAt: undefined,
        createdBy: writer,
        actor: writer,
      },
      Date.now(),
    )
    return id
  }
  const wait = async (member: MemberName, id: string): Promise<string> => {
    try {
      const reply = (await (await f.as(member)).trpc.effects.wait.query({ id, waitMs: 0 })) as {
        record: { id: string }
      }
      return reply.record.id === id ? 'read' : 'other'
    } catch (error) {
      return (error as { data?: { code?: string } }).data?.code ?? 'error'
    }
  }

  it("refuses another member's handoff record like a missing one; its owner reads it", async () => {
    const id = await recordOn('session.handoff', f.sessions.alice, MEMBERS.alice.id, {
      machineId: f.machines.bob,
    })
    expect(await wait('bob', id)).toBe('NOT_FOUND')
    expect(await wait('bob', 'eff_missing')).toBe('NOT_FOUND')
    expect(await wait('alice', id)).toBe('read')
  })

  it('serves a launch that has no session yet to its writer and to nobody else', async () => {
    const id = await recordOn('session.launch', randomUUID(), MEMBERS.bob.id, {
      agentKind: 'claude-code',
      cwd: '/repo',
    })
    expect(await wait('alice', id)).toBe('NOT_FOUND')
    expect(await wait('bob', id)).toBe('read')
  })
})

describe('workflow views keep sessions private, including from admins', () => {
  let aliceRun: string
  let bobRun: string
  beforeAll(async () => {
    const alice = (await f.as('alice')).trpc
    await (await f.as('bob')).trpc.machines.share.mutate({
      id: f.machines.bob,
      grantee: f.members.alice.id,
      verb: 'use',
      acknowledgeSharedMachine: true,
    })
    const created = await alice.workflows.create.mutate({
      name: 'Shared workflow',
      scope: 'global',
      instructions: '',
      steps: [],
    })
    const revisionId = created.revision.id
    for (const member of ['alice', 'bob'] as const) {
      const run = await f.handle.registry.services.workflows.startRun({
        sessionId: f.sessions[member],
        cwd: '/repo',
        revisionId,
        onBehalfOf: f.members[member].id,
      })
      if (member === 'alice') aliceRun = run.id
      else bobRun = run.id
      await f.handle.registry.services.workflows.assign(
        {
          actor: { kind: 'operator', id: null },
          protectedWrite: true,
          principal: userCommandPrincipal(
            f.handle.registry.sessionStore.workspaceId,
            f.members.alice.id,
            'admin',
          ),
        },
        { targetKind: 'session', targetId: f.sessions[member], revisionId },
      )
    }
  })

  it('hides a task workflow whose scope names a foreign session, while shared issue scopes remain visible', async () => {
    const alice = (await f.as('alice')).trpc
    const foreign = await alice.workflows.create.mutate({
      name: 'Foreign session scope',
      scope: 'task',
      scopeRef: f.sessions.bob,
      instructions: '',
      steps: [],
    })
    const shared = await alice.workflows.create.mutate({
      name: 'Shared issue scope',
      scope: 'task',
      scopeRef: f.tasks.bob,
      instructions: '',
      steps: [],
    })
    expect((await alice.workflows.list.query({})).map((workflow) => workflow.id)).toContain(
      shared.workflow.id,
    )
    expect((await alice.workflows.list.query({})).map((workflow) => workflow.id)).not.toContain(
      foreign.workflow.id,
    )
    await expect(alice.workflows.get.query({ id: foreign.workflow.id })).rejects.toThrow(
      `unknown workflow: ${foreign.workflow.id}`,
    )
  })

  it('enumerates only owned coordinator sessions, in live and terminal-inclusive reads', async () => {
    const alice = (await f.as('alice')).trpc
    for (const includeTerminal of [false, true]) {
      expect((await alice.workflows.runs.query({ includeTerminal })).map((run) => run.id)).toEqual([
        aliceRun,
      ])
    }
    const own = await alice.workflows.status.query({ runId: aliceRun })
    expect(own.coordinatorSessionId).toBe(f.sessions.alice)
  })

  it('answers a foreign run exactly like a missing run', async () => {
    const alice = (await f.as('alice')).trpc
    const failure = async (id: string) => {
      try {
        await alice.workflows.status.query({ runId: id })
        return 'read'
      } catch (error) {
        return (error as Error).message
      }
    }
    expect(await failure(bobRun)).toBe(await failure('privacy-missing'))
    expect(await failure(bobRun)).not.toBe('read')
  })

  it('does not enumerate another member’s session binding', async () => {
    const bindings = await (await f.as('alice')).trpc.workflows.bindings.query({})
    expect(
      bindings
        .filter((binding) => binding.targetKind === 'session')
        .map((binding) => binding.targetId),
    ).toEqual([f.sessions.alice])
  })
})

it('filters machine.processes for a real admin socket using production session visibility', async () => {
  const { cookie } = await f.as('alice')
  const ws = new WebSocket(
    liveDial(`${f.origin.replace(/^http/, 'ws')}/client?v=${CLIENT_WIRE_VERSION}&cap=sync.http.v1`),
    {
      headers: { cookie },
    },
  )
  const frames: ServerMessage[] = []
  ws.on('message', (data) => frames.push(JSON.parse(String(data)) as ServerMessage))
  const key = topicKey('machine.processes', f.machines.alice)
  try {
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve)
      ws.once('error', reject)
    })
    ws.send(
      JSON.stringify({
        type: 'hello',
        clientId: '',
        viewport: { cols: 80, rows: 24, dpr: 1 },
        wireVersion: CLIENT_WIRE_VERSION,
        caps: ['sync.http.v1', 'metadataDelta'],
      }),
    )
    ws.send(JSON.stringify({ type: 'topicSubscribe', key }))
    await expect
      .poll(() => frames.some((frame) => frame.type === 'topicSnapshot' && frame.key === key))
      .toBe(true)
    f.handle.registry.bus.emit('machine.processesChanged', {
      id: f.machines.alice,
      value: {
        breakdown: {
          hostname: 'shared-host',
          sampledAt: '2026-12-01T00:00:00.000Z',
          supported: true,
          memory: { totalBytes: 100, availableBytes: 10, swapTotalBytes: 0, swapFreeBytes: 0 },
          agents: [
            { sessionId: f.sessions.alice, bytes: 20, processCount: 1 },
            { sessionId: f.sessions.bob, bytes: 30, processCount: 2 },
          ],
          projects: [],
          otherBytes: 40,
        },
      },
    })
    const updates = () =>
      frames.flatMap((frame) =>
        frame.type === 'topicUpdate' &&
        frame.key === key &&
        frame.payload !== undefined &&
        (frame.payload as TopicPayload<'machine.processes'>).breakdown.sampledAt ===
          '2026-12-01T00:00:00.000Z'
          ? [frame.payload as TopicPayload<'machine.processes'>]
          : [],
      )
    await expect.poll(() => updates().length).toBeGreaterThan(0)
    const received = updates().at(-1)
    expect(received?.breakdown.agents.map((agent) => agent.sessionId)).toEqual([f.sessions.alice])
    expect(received?.breakdown.otherBytes).toBe(70)
    expect(JSON.stringify(received)).not.toContain(f.sessions.bob)
  } finally {
    ws.close()
  }
})
