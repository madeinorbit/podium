/**
 * QUESTION OPEN AND CLOSE ORDER (POD-8108): the rows of a session's asks come out right whichever
 * service instance handles "asks", "works again" and "exited", in whatever order. Two
 * `InteractionService` instances over one database stand for a machine link's move from one
 * machine process to the next (never two machine-role processes for one workspace); one instance
 * whose reads run at different speeds stands for one process without the per-session chain. A
 * state is stored on the session row before its handler runs, as `agentStateReactions` runs
 * after the state's commit. The engine is the lane's (`openTestStore`).
 */

import {
  type AgentRuntimeState,
  asMachineId,
  asSessionId,
  asUserId,
  type SessionId,
  type UserId,
} from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SELF_HOSTED_WORKSPACE_ID } from '../../self-hosted-workspace'
import type { SessionStore } from '../../store'
import {
  type EffectOnceCase,
  expectEffectOnce,
  type TransactionFault,
} from '../../test-support/effect-once'
import { deliveringThrough } from '../../test-support/interaction-delivery'
import { openTestStore } from '../../test-support/open-test-store'
import { seedLiveSession } from '../../test-support/session-follow-ups'
import { seedSessionRow } from '../../test-support/session-row-seed'
import { openWorkspaceStores } from '../../test-support/workspace-stores'
import type { InboxPrincipalReference } from '../sessions/inbox'
import { InteractionService, type InteractionServiceDeps } from './service'
import { closeInteractionsOfSession } from './session-ended'
import { storedSessionDeps } from './stored-session'

const SESSION = asSessionId('ses_order')
const MACHINE = asMachineId('machine-order')

const PRINCIPAL: InboxPrincipalReference = {
  kind: 'system',
  attribution: { actor: { kind: 'system', job: 'interaction-order' }, onBehalfOf: null },
  principalRef: 'interaction-order',
  delegation: null,
}

const base = { nativeSubagentCount: 0, stateSource: 'classifier' } as const

/** The state's own interview names two options; the transcript names two others. */
const asks = (since: string): AgentRuntimeState => ({
  ...base,
  phase: 'needs_user',
  since,
  need: {
    kind: 'question',
    summary: 'Which database?',
    interview: {
      questions: [
        { question: 'Which database?', options: [{ label: 'Postgres' }, { label: 'SQLite' }] },
      ],
    },
  },
})
const works = (since: string): AgentRuntimeState => ({ ...base, phase: 'working', since })

const TRANSCRIPT_QUESTION = {
  role: 'tool',
  toolName: 'AskUserQuestion',
  toolInputJson: JSON.stringify({
    questions: [
      {
        question: 'Which store?',
        multiSelect: false,
        options: [{ label: 'Rows' }, { label: 'Files' }],
      },
    ],
  }),
}

/** A read the test holds open: `reached` once it started, `release` lets it finish. */
function held() {
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let entered: () => void = () => {}
  const reached = new Promise<void>((resolve) => {
    entered = resolve
  })
  return {
    reached,
    release,
    async wait(): Promise<void> {
      entered()
      await gate
    },
  }
}

/** One service instance over `store`: what one server process builds (`api-services.ts`). */
function instance(
  store: SessionStore,
  options: {
    published?: unknown[]
    readTranscript?: InteractionServiceDeps['readTranscript']
    driverFamilyForSession?: InteractionServiceDeps['driverFamilyForSession']
    sessionWrite?: InteractionServiceDeps['sessionWrite']
  } = {},
): InteractionService {
  const stored = storedSessionDeps(store)
  return deliveringThrough(
    new InteractionService({
      store: store.interactions,
      ...stored,
      ...(options.sessionWrite ? { sessionWrite: options.sessionWrite } : {}),
      now: () => new Date().toISOString(),
      publish: async (row) => {
        options.published?.push(row)
      },
      readTranscript: options.readTranscript ?? (async () => ({ items: [TRANSCRIPT_QUESTION] })),
      policyPrincipal: () => PRINCIPAL,
      transact: async (work) => await store.transact(work),
      ...(options.driverFamilyForSession
        ? { driverFamilyForSession: options.driverFamilyForSession }
        : {}),
    }),
    { deliver: async () => ({ ok: false, message: 'no delivery in this test' }) },
  )
}

async function seedSession(store: SessionStore, owner?: UserId): Promise<void> {
  await seedLiveSession(store, SESSION, MACHINE, owner)
}

/** What a state report stores on the session row (`storeAgentState`), before any handler. */
async function storeState(
  store: SessionStore,
  agentState: AgentRuntimeState,
  sessionId: SessionId = SESSION,
): Promise<void> {
  const row = await store.sessions.getSession(sessionId)
  if (row === undefined) throw new Error('test session missing')
  await seedSessionRow(store, fixtureWriteScope(), { ...row, agentState, agentStateLive: true })
}

/** A state report: stored, then its one handler call. */
async function report(
  store: SessionStore,
  service: InteractionService,
  next: AgentRuntimeState,
): Promise<void> {
  await storeState(store, next)
  await service.onStateChanged({ sessionId: SESSION, prev: undefined, next })
}

/** The session ends: its row says exited, and the exit reaction's close runs. */
async function exit(store: SessionStore): Promise<void> {
  const row = await store.sessions.getSession(SESSION)
  if (row === undefined) throw new Error('test session missing')
  await seedSessionRow(store, fixtureWriteScope(), { ...row, status: 'exited' })
  await store.transact(async () => await closeInteractionsOfSession(store, SESSION))
}

const open = async (store: SessionStore) => await store.interactions.listOpen(SESSION)

describe('question open and close order (POD-8108)', () => {
  let store: SessionStore
  beforeEach(async () => {
    store = await openTestStore(':memory:')
    await seedSession(store)
  })
  afterEach(async () => {
    await store.close()
  })

  it('a slow "asks" on one instance and "works again" on the other in between: no row, no card', async () => {
    const read = held()
    const published: unknown[] = []
    const slow = instance(store, {
      published,
      readTranscript: async () => {
        await read.wait()
        return { items: [TRANSCRIPT_QUESTION] }
      },
    })
    const other = instance(store, { published })
    await storeState(store, asks('2026-12-01T00:00:01.000Z'))
    const asking = slow.onStateChanged({
      sessionId: SESSION,
      prev: undefined,
      next: asks('2026-12-01T00:00:01.000Z'),
    })
    await read.reached
    await report(store, other, works('2026-12-01T00:00:02.000Z'))
    read.release()
    await asking
    expect(await open(store)).toEqual([])
    expect(await store.interactions.listForSession(SESSION)).toEqual([])
    expect(published).toEqual([])
  })

  it('one instance: a slow "works again" cannot close the row of an "asks again" handled in between', async () => {
    const routing = held()
    let first = true
    const published: unknown[] = []
    const service = instance(store, {
      published,
      // The first handler's routing read waits; every later one answers at once.
      driverFamilyForSession: async () => {
        if (first) {
          first = false
          await routing.wait()
        }
        return undefined
      },
    })
    await storeState(store, works('2026-12-01T00:00:01.000Z'))
    const working = service.onStateChanged({
      sessionId: SESSION,
      prev: undefined,
      next: works('2026-12-01T00:00:01.000Z'),
    })
    await routing.reached
    await report(store, service, asks('2026-12-01T00:00:02.000Z'))
    routing.release()
    await working
    expect(await open(store)).toMatchObject([{ kind: 'question', status: 'asked' }])
    expect(published).toMatchObject([{ kind: 'question', status: 'asked' }])
  })

  it('a question with transcript options gets its row and card; a later "works again" closes it', async () => {
    const published: unknown[] = []
    const service = instance(store, { published })
    await report(store, service, asks('2026-12-01T00:00:01.000Z'))
    const [row] = await open(store)
    // The transcript's options, not the state's interview: a fingerprint recomputed from the
    // stored state alone would differ, which is why the transaction compares states.
    expect(
      (row?.payload as { questions?: Array<{ options?: unknown }> } | undefined)?.questions?.[0]
        ?.options,
    ).toEqual([{ label: 'Rows' }, { label: 'Files' }])
    expect(published).toHaveLength(1)
    await report(store, instance(store, { published }), works('2026-12-01T00:00:02.000Z'))
    expect(await open(store)).toEqual([])
    expect(await store.interactions.get(String(row?.id))).toMatchObject({ status: 'superseded' })
  })

  it('"asks" then "exited", the exit handled first while the ask reads: no row', async () => {
    const read = held()
    const slow = instance(store, {
      readTranscript: async () => {
        await read.wait()
        return { items: [TRANSCRIPT_QUESTION] }
      },
    })
    await storeState(store, asks('2026-12-01T00:00:01.000Z'))
    const asking = slow.onStateChanged({
      sessionId: SESSION,
      prev: undefined,
      next: asks('2026-12-01T00:00:01.000Z'),
    })
    await read.reached
    await exit(store)
    read.release()
    await asking
    expect(await open(store)).toEqual([])
    expect(await store.interactions.listForSession(SESSION)).toEqual([])
  })

  it('"asks" then "exited", the ask handled first: the exit expires the row', async () => {
    await report(store, instance(store), asks('2026-12-01T00:00:01.000Z'))
    expect(await open(store)).toHaveLength(1)
    await exit(store)
    expect(await open(store)).toEqual([])
    expect(await store.interactions.listForSession(SESSION)).toMatchObject([{ status: 'expired' }])
  })

  it('the same ask handled by both instances at once: one open row, both calls return', async () => {
    const next = asks('2026-12-01T00:00:01.000Z')
    await storeState(store, next)
    const published: unknown[] = []
    const both = [instance(store, { published }), instance(store, { published })]
    const settled = await Promise.allSettled(
      both.map(async (service) => {
        await service.onStateChanged({ sessionId: SESSION, prev: undefined, next })
      }),
    )
    expect(settled.map((outcome) => outcome.status)).toEqual(['fulfilled', 'fulfilled'])
    expect(await open(store)).toHaveLength(1)
    expect(await store.interactions.listForSession(SESSION)).toHaveLength(1)
    expect(published).toHaveLength(1)
  })
})

describe('a crash in the insert transaction (POD-8108)', () => {
  const next = asks('2026-12-01T00:00:01.000Z')

  it('leaves no row and no publication; the next report of the same state inserts once', async () => {
    const stores: SessionStore[] = []
    try {
      await expectEffectOnce(async () => {
        const store = await openTestStore(':memory:')
        stores.push(store)
        await seedSession(store)
        await storeState(store, next)
        const published: unknown[] = []
        const target: EffectOnceCase<InteractionService> = {
          open: async (fault: TransactionFault) => {
            // The fault breaks the insert's own transaction: the session write joins the
            // transaction the fault opens, so the throw after its body rolls both back.
            const stored = storedSessionDeps(store)
            const transact = fault.wrap(async (work) => await store.transact(work))
            return instance(store, {
              published,
              sessionWrite: async (sessionId, write) =>
                await transact(async () => await stored.sessionWrite(sessionId, write)),
            })
          },
          trigger: async (service) => {
            await service.onStateChanged({ sessionId: SESSION, prev: undefined, next })
          },
          count: async () => {
            const rows = await store.interactions.listForSession(SESSION)
            // A publication is only ever of a committed row.
            expect(published).toHaveLength(rows.length)
            return rows.length
          },
        }
        return target
      })
    } finally {
      for (const store of stores) await store.close()
    }
  })
})

describe('two workspaces in one process (POD-8108)', () => {
  it("one workspace's slow handler does not hold the other's", async () => {
    // The self-hosted workspace boots the database and has its people; its administrator
    // owns the session of both workspaces.
    const [first, second] = await openWorkspaceStores([SELF_HOSTED_WORKSPACE_ID, 'ws_order_b'])
    try {
      const owner = (await first.users.earliestAdmin())?.id
      if (owner === undefined) throw new Error('the self-hosted workspace has no administrator')
      await seedSession(first, asUserId(owner))
      await seedSession(second, asUserId(owner))
      const read = held()
      const slow = instance(first, {
        readTranscript: async () => {
          await read.wait()
          return { items: [TRANSCRIPT_QUESTION] }
        },
      })
      await storeState(first, asks('2026-12-01T00:00:01.000Z'))
      const asking = slow.onStateChanged({
        sessionId: SESSION,
        prev: undefined,
        next: asks('2026-12-01T00:00:01.000Z'),
      })
      await read.reached
      // The same session id in the other workspace, its handler run to its end meanwhile.
      await report(second, instance(second), asks('2026-12-01T00:00:01.000Z'))
      expect(await open(second)).toHaveLength(1)
      expect(await open(first)).toEqual([])
      read.release()
      await asking
      expect(await open(first)).toHaveLength(1)
    } finally {
      await first.close()
    }
  })
})
