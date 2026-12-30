/**
 * AN ANSWER THE DRIVER APPLIES IS THE MACHINE COMMAND `session.answer` (POD-8064).
 *
 * The roles are played apart, over one workspace store (the shape of
 * `session-remove-command.test.ts`):
 * - THE REQUEST: `InteractionService.answer` wired as the api role wires it (rows only: the claim
 *   and its command in one transaction, `answerMachineOf`, `orderAnswerCommand`).
 * - THE MACHINE ROLE: a machine command service with a link to the machine, which hands the
 *   command over and applies the machine's result in the report batch's transaction. A second
 *   service over the same store is another process (a server restart).
 * - THE BACKGROUND WORKER: the expiry job, run by a job runner with no machine command service.
 *
 * The last block runs two processes over one database. The daemon's half is
 * `apps/daemon/src/runtime/answer-command.test.ts`.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asMachineId, asSessionId, firstAdminMemberId, type SessionId } from '@podium/model'
import type { InteractionAnswer } from '@podium/protocol'
import type { ControlMessage, MachineCommandMessage } from '@podium/protocol/daemon'
import { fixtureWriteScope } from '@podium/sync/testing'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { composeWorkspaceLedger } from '../../ledger-composition'
import type { SessionStore } from '../../store'
import { deliveringThrough } from '../../test-support/interaction-delivery'
import { runJobNow } from '../../test-support/jobs'
import { openTestStore } from '../../test-support/open-test-store'
import { testStoreEngine } from '../../test-support/pg-test-database'
import { createJobKinds } from '../jobs/kinds'
import {
  cancelMachineCommand,
  endCommandsOfDeletedMachine,
  getMachineCommand,
  MACHINE_COMMAND_EXPIRE_JOB,
  MachineCommandService,
  machineCommandKinds,
} from '../machine-commands'
import { defineMachineCommandSweepJobs } from '../machine-commands/sweep-job-kinds'
import { MachineNudges } from '../machine-nudges'
import type { InboxPrincipalReference } from '../sessions/inbox'
import {
  answerCommandId,
  answerMachineOf,
  answerOutcomeOf,
  awaitAnswerSettled,
  MENU_ANSWER_START_MS,
  orderAnswerCommand,
  SESSION_ANSWER_COMMAND_KIND,
  settleAnswer,
} from './answer-command'
import { InteractionService } from './service'
import { storedSessionDeps } from './stored-session'

const M = asMachineId('m-8064')
const S = asSessionId('ses-8064')
const DB = 'daemon-db-8064'
const DAY = 24 * 60 * 60 * 1000

const PERSON: InboxPrincipalReference = {
  kind: 'user',
  attribution: {
    actor: { kind: 'user', id: firstAdminMemberId() },
    onBehalfOf: firstAdminMemberId(),
  },
  principalRef: firstAdminMemberId(),
  delegation: null,
}

const POLICY: InboxPrincipalReference = {
  kind: 'system',
  attribution: { actor: { kind: 'system', job: 'answer-test' }, onBehalfOf: null },
  principalRef: 'answer-test',
  delegation: null,
}

const ALLOW: InteractionAnswer = { kind: 'permission', decision: 'allow-once' }
const PICK: InteractionAnswer = { kind: 'question', selections: [{ optionIndices: [2] }] }

interface Harness {
  store: SessionStore
  clock: number
  service: MachineCommandService
  nudges: MachineNudges
  linked: boolean
  frames: ControlMessage[]
  interactions: InteractionService
}

let h: Harness

/** The api role's wiring of the service (`api-services.ts`), rows only, as the machine process calls it. */
function interactionService(store: SessionStore, clock: () => number): InteractionService {
  const service = new InteractionService({
    store: store.interactions,
    ...storedSessionDeps(store),
    now: () => new Date(clock()).toISOString(),
    readTranscript: async () => ({ items: [] }),
    policyPrincipal: () => POLICY,
    transact: async (work) => await store.transact(work),
    driverAnswers: {
      machineOf: async (sessionId) => await answerMachineOf(store, sessionId),
      order: async (input) => {
        await orderAnswerCommand(store, { ...input, now: clock() })
      },
    },
  })
  // The machine process's delivery (POD-8167): every session here runs a driver that holds its
  // menus (`hasBoundDriver`), so nothing reaches the server keystroke path.
  return deliveringThrough(service, {
    deliver: async () => {
      throw new Error('a driver answer must not reach the server keystroke path')
    },
    contractRouted: () => true,
  })
}

const newService = (): MachineCommandService => {
  h.nudges = new MachineNudges({
    store: h.store,
    connectedHere: () => (h.linked ? [M] : []),
    poll: false,
  })
  h.nudges.start()
  const service = new MachineCommandService({
    store: h.store,
    nudges: h.nudges,
    send: (machineId, message) => {
      if (!h.linked || machineId !== M) return false
      h.frames.push(message)
      return true
    },
    linkSupports: (machineId) => h.linked && machineId === M,
    mayUseMachine: async () => true,
    mayManageMachine: async () => true,
    now: () => h.clock,
  })
  service.start()
  return service
}

async function seedSession(id: SessionId = S, extra: Record<string, unknown> = {}) {
  await h.store.sessions.insertSession(fixtureWriteScope(), {
    id,
    ownerUserId: firstAdminMemberId(),
    agentKind: 'claude-code',
    cwd: '/work',
    title: 'Work',
    name: null,
    originKind: 'spawn',
    conversationId: null,
    resumeKind: null,
    resumeValue: null,
    status: 'live',
    exitCode: null,
    durableLabel: `${id}-label`,
    createdAt: '2026-12-11T00:00:00.000Z',
    finalActivityAt: '2026-12-11T00:00:00.000Z',
    lastResumedAt: null,
    machineId: M,
    archived: false,
    workState: null,
    ...extra,
  } as never)
}

/** A driver's ask: `structured` (its own protocol) or a menu the driver presses. */
async function ask(
  id: string,
  answerable: 'structured' | 'keystroke-emulated' = 'structured',
  kind: 'permission' | 'recovery' | 'question' = 'permission',
): Promise<void> {
  const payload =
    kind === 'permission'
      ? { v: 1, toolName: 'bash', inputSummary: 'ls', canAlwaysAllow: false }
      : kind === 'recovery'
        ? { v: 1, reason: 'cache-miss', prompt: 'Resume?', offered: ['full-resume'] }
        : {
            v: 1,
            questions: [
              {
                question: 'Pick',
                multiSelect: false,
                previewLayout: false,
                options: [{ label: 'One' }, { label: 'Two' }],
              },
            ],
          }
  await h.interactions.ask({
    interaction: {
      id,
      sessionId: S,
      kind,
      payload,
      source: 'protocol',
      answerable,
    } as never,
  })
}

const answer = async (id: string, value: InteractionAnswer = ALLOW) =>
  await h.interactions.answer({ id, answer: value, answeredBy: 'human', principal: PERSON })

beforeEach(async () => {
  const store = await openTestStore(':memory:')
  await store.machines.upsertMachine({
    id: M,
    name: 'build-box',
    hostname: 'build-box',
    tokenHash: 'token-build-box',
    ownerUserId: firstAdminMemberId(),
    assignment: { server: false, agentExecution: true },
  })
  await store.attachChangeLog()
  composeWorkspaceLedger(store, { now: Date.now })
  h = {
    store,
    clock: Date.parse('2026-12-11T12:00:00.000Z'),
    linked: false,
    frames: [],
    service: undefined as unknown as MachineCommandService,
    nudges: undefined as unknown as MachineNudges,
    interactions: undefined as unknown as InteractionService,
  }
  h.interactions = interactionService(store, () => h.clock)
  h.service = newService()
  await seedSession()
})

afterEach(async () => {
  await h.service.close()
  await h.nudges.close()
  await h.store.close()
})

const flush = async (): Promise<void> => {
  for (let round = 0; round < 3; round++) {
    await h.store.database.wakeUps.settled()
    await new Promise<void>((resolve) => setImmediate(resolve))
    await h.nudges.settled()
    await h.service.settled()
  }
}

/** The machine connects and states its mark: what waits is handed over. */
async function connect(): Promise<void> {
  h.linked = true
  await h.service.onCommandsReceived(M, {
    type: 'machineCommandsReceived',
    databaseId: DB,
    epoch: 0,
    mark: 0,
  })
  await flush()
}

const handed = () =>
  h.frames.filter(
    (m): m is MachineCommandMessage =>
      m.type === 'machineCommand' && m.kind === SESSION_ANSWER_COMMAND_KIND,
  )

/** The machine's result, in one report batch's transaction (the machine role). */
async function result(
  id: string,
  end: { state: 'succeeded' | 'failed' | 'unknown'; reason?: string; result?: unknown },
): Promise<void> {
  const sent = h.frames.find(
    (m): m is MachineCommandMessage => m.type === 'machineCommand' && m.id === id,
  )
  await h.store.transact(async () => {
    await h.service.reportStarted(M, { epoch: sent?.epoch ?? 0, id })
    await h.service.reportResult(M, {
      epoch: sent?.epoch ?? 0,
      id,
      state: end.state,
      ...(end.reason === undefined ? {} : { reason: end.reason }),
      ...(end.result === undefined ? {} : { result: end.result }),
    })
  })
  await flush()
}

/** The background worker's expiry job, in a process with no machine command service. */
async function workerExpiry(at: number): Promise<void> {
  const jobs = createJobKinds()
  defineMachineCommandSweepJobs(jobs, { now: () => at })
  await runJobNow(h.store.database, jobs, {
    kind: MACHINE_COMMAND_EXPIRE_JOB.kind,
    workspace: h.store.workspaceId,
  })
  await flush()
}

const row = async (id: string) => await h.store.interactions.get(id)
const command = async (id: string) => await getMachineCommand(h.store, answerCommandId(id))
const nothingParked = async () => expect(await h.store.machineReports.parkedAll(10)).toEqual([])
const answeredEvents = async () =>
  await h.store.events.listEventsSince(0, { kinds: ['session.inbox.answered'], subject: S })

describe('the claim orders one command (1, 4)', () => {
  it('a structured answer: claimed `ordered`, one command in the claim, no start limit, nothing handed yet', async () => {
    await ask('ixn-s')
    expect(await answer('ixn-s')).toEqual({ ok: true, ordered: true })
    const claimed = await row('ixn-s')
    expect(claimed).toMatchObject({ status: 'answered', deliveredVia: 'ordered' })
    expect(await command('ixn-s')).toMatchObject({
      kind: SESSION_ANSWER_COMMAND_KIND,
      machineId: M,
      partition: `session:${S}`,
      state: 'waiting',
      body: {
        sessionId: S,
        interactionId: 'ixn-s',
        rowId: 'ixn-s',
        answeredAt: claimed?.answeredAt,
        answeredBy: 'human',
        answer: ALLOW,
        principal: { kind: 'user' },
      },
    })
    expect(
      (await h.store.machineCommands.get(answerCommandId('ixn-s')))?.startBy ?? null,
    ).toBeNull()
    expect(handed()).toEqual([])
  })

  it('the kind: no status, no recheck, its body emptied at the end', () => {
    const kind = machineCommandKinds.get(SESSION_ANSWER_COMMAND_KIND)!
    expect(kind.status).toBeUndefined()
    expect(kind.recheck).toBe(false)
    expect(kind.scrubOnEnd).toBe(true)
  })

  it('a menu answer must be handed over within a minute', async () => {
    await ask('ixn-m', 'keystroke-emulated', 'question')
    expect(await answer('ixn-m', PICK)).toEqual({ ok: true, ordered: true })
    expect((await h.store.machineCommands.get(answerCommandId('ixn-m')))?.startBy).toBe(
      h.clock + MENU_ANSWER_START_MS,
    )
  })

  it('two answers to one question: one claim, one command', async () => {
    await ask('ixn-two')
    const [a, b] = await Promise.all([answer('ixn-two'), answer('ixn-two')])
    expect([a, b]).toContainEqual({ ok: true, ordered: true })
    expect([a, b]).toContainEqual({ ok: false, reason: 'already-answered' })
    const commands = await h.store.machineCommands.ofKindInPartitionWithIdPrefix(
      `session:${S}`,
      SESSION_ANSWER_COMMAND_KIND,
      'answer:',
    )
    expect(commands).toHaveLength(1)
  })

  it('a session that is not running: the claim retires `expired`, and no command is made', async () => {
    await seedSession(asSessionId('ses-gone'), { status: 'exited' })
    await h.interactions.ask({
      interaction: {
        id: 'ixn-gone',
        sessionId: asSessionId('ses-gone'),
        kind: 'permission',
        payload: { v: 1, toolName: 'bash', canAlwaysAllow: false },
        source: 'protocol',
        answerable: 'structured',
      },
    })
    expect(await answer('ixn-gone')).toEqual({ ok: false, reason: 'expired' })
    expect(await row('ixn-gone')).toMatchObject({ status: 'expired' })
    expect(await command('ixn-gone')).toBeUndefined()
  })
})

describe('the end writes the row (1, 6, 8, A)', () => {
  it('succeeded: a structured answer reads delivered `structured`, the body is emptied, the answer recorded', async () => {
    await ask('ixn-ok')
    await answer('ixn-ok')
    await connect()
    expect(handed().map((m) => m.id)).toEqual([answerCommandId('ixn-ok')])
    await result(answerCommandId('ixn-ok'), { state: 'succeeded' })
    expect(await row('ixn-ok')).toMatchObject({ status: 'answered', deliveredVia: 'structured' })
    expect((await command('ixn-ok'))?.body).toEqual({})
    expect(await answeredEvents()).toHaveLength(1)
    await nothingParked()
  })

  it('succeeded: a pressed menu reads delivered `menu`', async () => {
    await ask('ixn-menu', 'keystroke-emulated', 'question')
    await answer('ixn-menu', PICK)
    await connect()
    await result(answerCommandId('ixn-menu'), { state: 'succeeded' })
    expect(await row('ixn-menu')).toMatchObject({ status: 'answered', deliveredVia: 'menu' })
    await nothingParked()
  })

  const refusal = async (id: string, reason: string) => {
    await ask(id)
    await answer(id)
    await connect()
    await result(answerCommandId(id), {
      state: 'failed',
      reason,
      result: { detail: `the driver said ${reason}` },
    })
    await nothingParked()
    expect((await command(id))?.body).toEqual({})
    return await row(id)
  }

  it('failed `delivery-failed`: the ask is open again, for a person', async () => {
    expect(await refusal('ixn-df', 'delivery-failed')).toMatchObject({
      status: 'asked',
      answeredAt: null,
      deliveredVia: null,
    })
    expect(await h.store.interactions.listOpen(S)).toHaveLength(1)
  })

  it('failed `not-yet-supported`: the ask is open again', async () => {
    expect(await refusal('ixn-nys', 'not-yet-supported')).toMatchObject({ status: 'asked' })
  })

  it('failed `already-answered`: superseded', async () => {
    expect(await refusal('ixn-aa', 'already-answered')).toMatchObject({ status: 'superseded' })
  })

  it('failed `expired`: expired', async () => {
    expect(await refusal('ixn-exp', 'expired')).toMatchObject({ status: 'expired' })
  })

  it('failed `unknown-interaction`: answered, unverified', async () => {
    expect(await refusal('ixn-ui', 'unknown-interaction')).toMatchObject({
      status: 'answered',
      deliveredVia: 'unverified',
    })
  })

  // A restarted driver gives the menu that stands a new id: it typed nothing.
  const lostMenu = async (id: string) => {
    await ask(id, 'keystroke-emulated', 'question')
    await answer(id, PICK)
    await connect()
    return async () => {
      await result(answerCommandId(id), { state: 'failed', reason: 'unknown-interaction' })
      return await row(id)
    }
  }

  it('failed `unknown-interaction` of a terminal menu: the ask is open again', async () => {
    const end = await lostMenu('ixn-lost')
    expect(await end()).toMatchObject({ status: 'asked' })
    await nothingParked()
  })

  it('an answer to a reopened question is sent as a command of its own', async () => {
    const end = await lostMenu('ixn-twice')
    await end()
    expect(await answer('ixn-twice', PICK)).toMatchObject({ ok: true })
    await flush()
    expect(handed().map((m) => m.id)).toEqual([
      answerCommandId('ixn-twice'),
      answerCommandId('ixn-twice', 2),
    ])
    await result(answerCommandId('ixn-twice', 2), { state: 'succeeded' })
    expect(await row('ixn-twice')).toMatchObject({ status: 'answered', deliveredVia: 'menu' })
  })

  it('failed `unknown-interaction` of a menu the session is past: it stays gone', async () => {
    const end = await lostMenu('ixn-past')
    await h.store.interactions.overtake('ixn-past', new Date().toISOString())
    expect(await end()).toMatchObject({ status: 'answered', deliveredVia: 'unverified' })
  })

  it('failed `partial-delivery`: answered, unverified', async () => {
    expect(await refusal('ixn-pd', 'partial-delivery')).toMatchObject({
      status: 'answered',
      deliveredVia: 'unverified',
    })
  })

  it("a refusal's sentence and the driver's words reach the caller that waits", async () => {
    await refusal('ixn-words', 'not-yet-supported')
    const outcome = answerOutcomeOf({
      row: await row('ixn-words'),
      command: await command('ixn-words'),
    })
    expect(outcome).toMatchObject({ ok: false, reason: 'not-yet-supported' })
    expect(outcome.ok === false && outcome.detail).toContain('the driver said not-yet-supported')
  })

  it('no log line, effect record or published row holds the answer text', async () => {
    await ask('ixn-text', 'structured', 'question')
    const secret = {
      kind: 'question',
      selections: [{ optionIndices: [1], text: 'a private note' }],
    }
    await answer('ixn-text', secret as InteractionAnswer)
    await connect()
    await result(answerCommandId('ixn-text'), { state: 'succeeded' })
    expect(JSON.stringify(await command('ixn-text'))).not.toContain('a private note')
    // The question row is the answer's home; nothing else of this kind was written.
    expect(JSON.stringify(await h.store.events.listEventsSince(0, { subject: S }))).not.toContain(
      'a private note',
    )
  })
})

describe('away, restarted, twice (2, 3, 5)', () => {
  it('a server restart between the claim and the hand-over: handed once, applied once', async () => {
    await ask('ixn-r1')
    await answer('ixn-r1')
    await h.service.close()
    await h.nudges.close()
    h.service = newService()
    await connect()
    expect(handed()).toHaveLength(1)
    await result(answerCommandId('ixn-r1'), { state: 'succeeded' })
    expect(await row('ixn-r1')).toMatchObject({ deliveredVia: 'structured' })
  })

  it("a server restart between the driver's reply and its result: the result reported again ends it once", async () => {
    await ask('ixn-r2')
    await answer('ixn-r2')
    await connect()
    await result(answerCommandId('ixn-r2'), { state: 'failed', reason: 'already-answered' })
    await h.service.close()
    await h.nudges.close()
    h.service = newService()
    await result(answerCommandId('ixn-r2'), { state: 'failed', reason: 'already-answered' })
    expect(await row('ixn-r2')).toMatchObject({ status: 'superseded' })
    expect(await answeredEvents()).toHaveLength(0)
    expect(handed()).toHaveLength(1)
    await nothingParked()
  })

  it('the machine offline a day: a structured answer waits and is applied when it is back', async () => {
    await ask('ixn-off')
    await answer('ixn-off')
    await workerExpiry(h.clock + DAY)
    expect((await command('ixn-off'))?.state).toBe('waiting')
    h.clock += DAY
    await connect()
    await result(answerCommandId('ixn-off'), { state: 'succeeded' })
    expect(await row('ixn-off')).toMatchObject({ deliveredVia: 'structured' })
  })

  it('the machine offline: a menu answer expires after a minute, is never pressed, and the row reads unverified', async () => {
    await ask('ixn-moff', 'keystroke-emulated', 'question')
    await answer('ixn-moff', PICK)
    await workerExpiry(h.clock + MENU_ANSWER_START_MS + 1)
    expect((await command('ixn-moff'))?.state).toBe('expired')
    expect(await row('ixn-moff')).toMatchObject({ status: 'answered', deliveredVia: 'unverified' })
    h.clock += MENU_ANSWER_START_MS + 1
    await connect()
    expect(handed()).toEqual([])
    await nothingParked()
  })

  it('a daemon restart while it runs ends `unknown`: the row stays claimed and unverified, nothing is applied again', async () => {
    await ask('ixn-unk')
    await answer('ixn-unk')
    await connect()
    await result(answerCommandId('ixn-unk'), { state: 'unknown' })
    expect(await row('ixn-unk')).toMatchObject({ status: 'answered', deliveredVia: 'unverified' })
    // The machine connects again: nothing is handed over a second time.
    await connect()
    expect(handed()).toHaveLength(1)
    expect(await answer('ixn-unk')).toEqual({ ok: false, reason: 'already-answered' })
    await nothingParked()
  })
})

describe('a default answer (7)', () => {
  it('fails after a turn boundary closed the question: NOT reopened', async () => {
    await ask('ixn-pol', 'structured', 'recovery')
    expect(await row('ixn-pol')).toMatchObject({ answeredBy: 'policy', deliveredVia: 'ordered' })
    await h.interactions.onTurnEvent({
      sessionId: S,
      at: new Date(h.clock).toISOString(),
      ev: { ev: 'started', turnEpoch: 2, origin: 'human' },
    })
    await connect()
    await result(answerCommandId('ixn-pol'), { state: 'failed', reason: 'delivery-failed' })
    expect(await row('ixn-pol')).toMatchObject({ status: 'answered', deliveredVia: 'unverified' })
    expect(await h.store.interactions.listOpen(S)).toEqual([])
  })

  it('fails with the question still claimed: handed back to a person', async () => {
    await ask('ixn-pol2', 'structured', 'recovery')
    await connect()
    await result(answerCommandId('ixn-pol2'), { state: 'unknown' })
    expect(await row('ixn-pol2')).toMatchObject({ status: 'asked', policyVerdict: 'escalated' })
  })
})

describe('the same end by every path (B, A)', () => {
  /** A person's answer whose delivery is not proven, whichever transaction ended its command. */
  const unproven = { status: 'answered', deliveredVia: 'unverified' } as const

  it('a cancel before the hand-over', async () => {
    await ask('ixn-c')
    await answer('ixn-c')
    expect(
      await cancelMachineCommand(h.store, answerCommandId('ixn-c'), { now: h.clock }),
    ).toMatchObject({
      state: 'cancelled',
    })
    expect(await row('ixn-c')).toMatchObject(unproven)
    expect((await command('ixn-c'))?.body).toEqual({})
  })

  it("the machine's deletion", async () => {
    await ask('ixn-del')
    await answer('ixn-del')
    await h.store.transact(async () => await endCommandsOfDeletedMachine(h.store, M, h.clock))
    expect((await command('ixn-del'))?.state).toBe('failed')
    expect(await row('ixn-del')).toMatchObject(unproven)
  })

  it('the result report and the expiry at hand-over', async () => {
    await ask('ixn-rep')
    await answer('ixn-rep')
    await connect()
    await result(answerCommandId('ixn-rep'), { state: 'unknown' })
    expect(await row('ixn-rep')).toMatchObject(unproven)
    await ask('ixn-exp2', 'keystroke-emulated', 'question')
    h.linked = false
    await answer('ixn-exp2', PICK)
    h.clock += MENU_ANSWER_START_MS + 1
    await connect()
    expect((await command('ixn-exp2'))?.state).toBe('expired')
    expect(await row('ixn-exp2')).toMatchObject(unproven)
    await nothingParked()
  })

  it('an end for a row that moved on, is gone, or ended before: nothing changes, nothing thrown', async () => {
    await ask('ixn-twice')
    await answer('ixn-twice')
    const body = (await command('ixn-twice'))!.body as Record<string, unknown>
    await connect()
    await result(answerCommandId('ixn-twice'), { state: 'succeeded' })
    const ended = (await command('ixn-twice'))!
    const settled = await row('ixn-twice')
    for (const state of ['failed', 'unknown', 'cancelled', 'succeeded'] as const) {
      // Ended before: the row is no longer this claim's.
      await expect(
        settleAnswer(h.store, { ...ended, state, reason: 'delivery-failed', body }),
      ).resolves.toBeUndefined()
      // Gone: no such row.
      await expect(
        settleAnswer(h.store, { ...ended, state, body: { ...body, rowId: 'nobody' } }),
      ).resolves.toBeUndefined()
      // Another claim of the same row (answered at another time).
      await expect(
        settleAnswer(h.store, { ...ended, state, body: { ...body, answeredAt: 'earlier' } }),
      ).resolves.toBeUndefined()
      // An emptied body.
      await expect(settleAnswer(h.store, { ...ended, state, body: {} })).resolves.toBeUndefined()
    }
    expect(await row('ixn-twice')).toEqual(settled)
  })
})

describe('a caller that waits (6, 10)', () => {
  it('wakes on the end and reads the row; still ordered at its bound', async () => {
    await ask('ixn-wait')
    await answer('ixn-wait')
    await connect()
    const waiting = awaitAnswerSettled(h.store, 'ixn-wait', 10_000)
    await result(answerCommandId('ixn-wait'), { state: 'succeeded' })
    expect(answerOutcomeOf(await waiting)).toEqual({ ok: true })
    await ask('ixn-wait2')
    await answer('ixn-wait2')
    expect(answerOutcomeOf(await awaitAnswerSettled(h.store, 'ixn-wait2', 5))).toEqual({
      ok: true,
      ordered: true,
    })
  })

  it('an ordered answer is on the feed ("Answer sent"), and its end takes it off', async () => {
    await ask('ixn-feed')
    await answer('ixn-feed')
    expect((await h.store.interactions.listOnFeed()).map((r) => r.id)).toEqual(['ixn-feed'])
    await connect()
    await result(answerCommandId('ixn-feed'), { state: 'succeeded' })
    expect(await h.store.interactions.listOnFeed()).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Two processes over one database
// ---------------------------------------------------------------------------

describe('claimed in one process, applied through the other (4)', () => {
  const root = mkdtempSync(join(tmpdir(), 'session-answer-'))
  const stores: SessionStore[] = []
  let files = 0
  afterEach(async () => {
    for (const store of stores.splice(0).reverse()) await store.close()
  })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  it('the api process claims and orders; the machine process hands over and settles the row', async () => {
    const path = join(root, `podium-${++files}.db`)
    const machineStore = await openTestStore(path, M)
    stores.push(machineStore)
    await machineStore.attachChangeLog()
    const api = await openTestStore(
      path,
      null,
      testStoreEngine() === 'pg' ? {} : { secondWriter: true, migrateAtBoot: false },
    )
    stores.push(api)
    await api.attachChangeLog()
    composeWorkspaceLedger(api, { now: Date.now })
    composeWorkspaceLedger(machineStore, { now: Date.now })
    await machineStore.machines.upsertMachine({
      id: M,
      name: 'build-box',
      hostname: 'build-box',
      tokenHash: 'token-two',
      ownerUserId: firstAdminMemberId(),
      assignment: { server: false, agentExecution: true },
    })
    const saved = h.store
    h.store = machineStore
    await seedSession()
    h.store = saved

    const apiInteractions = interactionService(api, () => Date.now())
    await apiInteractions.ask({
      interaction: {
        id: 'ixn-2p',
        sessionId: S,
        kind: 'permission',
        payload: { v: 1, toolName: 'bash', canAlwaysAllow: false },
        source: 'protocol',
        answerable: 'structured',
      },
    })
    expect(
      await apiInteractions.answer({
        id: 'ixn-2p',
        answer: ALLOW,
        answeredBy: 'human',
        principal: PERSON,
      }),
    ).toEqual({ ok: true, ordered: true })

    const frames: ControlMessage[] = []
    const nudges = new MachineNudges({ store: machineStore, connectedHere: () => [M], poll: false })
    nudges.start()
    const service = new MachineCommandService({
      store: machineStore,
      nudges,
      send: (_machineId, message) => {
        frames.push(message)
        return true
      },
      linkSupports: () => true,
      mayUseMachine: async () => true,
      mayManageMachine: async () => true,
      now: () => Date.now(),
    })
    service.start()
    try {
      await service.onCommandsReceived(M, {
        type: 'machineCommandsReceived',
        databaseId: DB,
        epoch: 0,
        mark: 0,
      })
      await service.settled()
      const sent = frames.find(
        (m): m is MachineCommandMessage =>
          m.type === 'machineCommand' && m.id === answerCommandId('ixn-2p'),
      )
      expect(sent).toBeDefined()
      const waiting = awaitAnswerSettled(api, 'ixn-2p', 10_000)
      await machineStore.transact(async () => {
        await service.reportStarted(M, { epoch: sent!.epoch, id: sent!.id })
        await service.reportResult(M, { epoch: sent!.epoch, id: sent!.id, state: 'succeeded' })
      })
      expect(answerOutcomeOf(await waiting)).toEqual({ ok: true })
      expect(await api.interactions.get('ixn-2p')).toMatchObject({ deliveredVia: 'structured' })
    } finally {
      await service.close()
      await nudges.close()
    }
  })
})
