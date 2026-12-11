/**
 * AN ANSWER APPLIED BY THE SESSION'S DRIVER, RUN ON THE DAEMON (POD-8064).
 *
 * The `session.answer` kind on its own: it hands the answer to the driver by the driver's own
 * id and reports one result, a refusal by its own name with the driver's words in the result.
 * Then over the real runner and daemon database: a command delivered twice applies once, and a
 * daemon restart while it runs ends it `unknown` without asking the driver again. The server's
 * half is `apps/server/src/modules/interactions/answer-command.test.ts`.
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionId } from '@podium/model'
import type { InteractionAnswerOutcome } from '@podium/protocol'
import {
  type MachineCommandMessage,
  SESSION_ANSWER_DETAIL_MAX,
  type SessionAnswerCommandBody,
} from '@podium/protocol/daemon'
import { afterEach, describe, expect, it } from 'vitest'
import { daemonDatabaseIdentity, openMachineCommandStore } from '../db'
import {
  closeTestReportStore,
  releaseTestReportStores,
  testReportStore,
} from '../fixtures/report-store'
import {
  type CommandRunContext,
  createCommandKinds,
  NO_COMMAND_LINK,
} from '../machine-commands/kinds'
import { MachineCommandRunner } from '../machine-commands/runner'
import { type SessionAnswerCommandDeps, sessionAnswerCommand } from './answer-command'

const SESSION = 'session-answer-command' as SessionId

const BODY: SessionAnswerCommandBody = {
  sessionId: SESSION,
  interactionId: 'per_1',
  rowId: 'per_1',
  answeredAt: '2026-12-11T12:00:00.000Z',
  answeredBy: 'human',
  answer: { kind: 'permission', decision: 'allow-once' },
  principal: { kind: 'user', ref: 'person' },
  attribution: { actor: { kind: 'user', id: 'person' }, onBehalfOf: 'person' } as never,
}

function context(opts: { aborted?: boolean } = {}): CommandRunContext {
  const controller = new AbortController()
  if (opts.aborted) controller.abort()
  return {
    commandId: 'answer:per_1',
    partition: `session:${SESSION}`,
    signal: controller.signal,
    repeated: false,
    ...NO_COMMAND_LINK,
  }
}

/** A driver holding the session, answering as told; every answer it was asked recorded. */
function driver(reply: () => Promise<InteractionAnswerOutcome>) {
  const asked: Array<{ id: string; answer: unknown; principal: unknown }> = []
  const deps: SessionAnswerCommandDeps = {
    handle: (sessionId) =>
      sessionId === SESSION
        ? {
            answer: async (id, answer, options) => {
              asked.push({ id, answer, principal: options?.principal })
              return await reply()
            },
          }
        : undefined,
  }
  return { asked, deps }
}

afterEach(() => {
  releaseTestReportStores()
})

describe('the session.answer kind on the daemon', () => {
  it("applies the answer through the driver by the driver's id, and succeeds", async () => {
    const d = driver(async () => ({ ok: true }))
    expect(await sessionAnswerCommand(d.deps).run(BODY, context())).toEqual({ state: 'succeeded' })
    expect(d.asked).toEqual([
      { id: 'per_1', answer: BODY.answer, principal: { kind: 'user', ref: 'person' } },
    ])
  })

  it.each([
    'delivery-failed',
    'not-yet-supported',
    'already-answered',
    'expired',
    'unknown-interaction',
    'partial-delivery',
  ] as const)('a refusal `%s` fails by its own name, the words in the result', async (reason) => {
    const d = driver(async () => ({ ok: false, reason, detail: `driver: ${reason}` }))
    expect(await sessionAnswerCommand(d.deps).run(BODY, context())).toEqual({
      state: 'failed',
      reason,
      result: { detail: `driver: ${reason}` },
    })
  })

  it("cuts the driver's words to their last part", async () => {
    const long = `${'x'.repeat(SESSION_ANSWER_DETAIL_MAX)}END`
    const d = driver(async () => ({ ok: false, reason: 'delivery-failed', detail: long }))
    const outcome = await sessionAnswerCommand(d.deps).run(BODY, context())
    const detail = (outcome as { result: { detail: string } }).result.detail
    expect(detail).toHaveLength(SESSION_ANSWER_DETAIL_MAX)
    expect(detail.endsWith('END')).toBe(true)
  })

  it('a session this daemon does not drive is `unknown-interaction`', async () => {
    const d = driver(async () => ({ ok: true }))
    expect(
      await sessionAnswerCommand(d.deps).run({ ...BODY, sessionId: 'other' }, context()),
    ).toMatchObject({ state: 'failed', reason: 'unknown-interaction' })
    expect(d.asked).toEqual([])
  })

  it('a driver that throws is `unknown-interaction`, the error in the detail', async () => {
    const d = driver(async () => {
      throw new Error('socket closed')
    })
    expect(await sessionAnswerCommand(d.deps).run(BODY, context())).toEqual({
      state: 'failed',
      reason: 'unknown-interaction',
      result: { detail: 'socket closed' },
    })
  })

  it('a cancel before the run asks the driver nothing', async () => {
    const d = driver(async () => ({ ok: true }))
    expect(await sessionAnswerCommand(d.deps).run(BODY, context({ aborted: true }))).toEqual({
      state: 'cancelled',
    })
    expect(d.asked).toEqual([])
  })

  it('declares `unknown` for a restart', () => {
    expect(sessionAnswerCommand(driver(async () => ({ ok: true })).deps).onRestart).toBe('unknown')
  })
})

describe('over the runner and the daemon database (5)', () => {
  function daemon(dir: string, deps: SessionAnswerCommandDeps) {
    const reports = testReportStore(dir)
    const store = openMachineCommandStore(reports.db, reports)
    const kinds = createCommandKinds()
    kinds.register('session.answer', sessionAnswerCommand(deps))
    const runner = new MachineCommandRunner({
      store,
      kinds,
      databaseId: daemonDatabaseIdentity(reports.db).databaseId,
      send: () => {},
      linked: () => true,
    })
    return { reports, store, runner }
  }
  const frame = (epoch: number): MachineCommandMessage => ({
    type: 'machineCommand',
    epoch,
    seq: 1,
    after: 0,
    id: 'answer:per_1',
    kind: 'session.answer',
    partition: `session:${SESSION}`,
    body: BODY,
  })
  const settle = async (runner: MachineCommandRunner) => {
    await new Promise<void>((resolve) => setImmediate(resolve))
    await runner.idle()
  }

  it('a command delivered twice applies the answer once', async () => {
    const d = driver(async () => ({ ok: true }))
    const m = daemon(mkdtempSync(join(tmpdir(), 'podium-answer-')), d.deps)
    m.runner.linkUp()
    m.runner.onCommand(frame(m.store.position().epoch))
    m.runner.onCommand(frame(m.store.position().epoch))
    await settle(m.runner)
    expect(d.asked).toHaveLength(1)
    expect(m.store.get('answer:per_1')?.state).toBe('succeeded')
    m.runner.close()
  })

  it('a daemon restart while it runs ends it `unknown`, and the driver is not asked again', async () => {
    const d = driver(async () => await new Promise<InteractionAnswerOutcome>(() => {}))
    const dir = mkdtempSync(join(tmpdir(), 'podium-answer-'))
    const first = daemon(dir, d.deps)
    first.runner.linkUp()
    first.runner.onCommand(frame(first.store.position().epoch))
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
    expect(first.store.get('answer:per_1')?.state).toBe('running')
    expect(d.asked).toHaveLength(1)
    // The process dies: the database is all that is left.
    first.runner.close()
    closeTestReportStore(first.reports)
    const second = daemon(dir, d.deps)
    second.runner.start()
    await settle(second.runner)
    expect(d.asked).toHaveLength(1)
    expect(second.store.get('answer:per_1')).toMatchObject({
      state: 'unknown',
      reason: 'interrupted-by-restart',
    })
    second.runner.close()
  })
})
