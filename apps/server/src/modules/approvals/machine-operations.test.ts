/**
 * AN APPROVED OPERATION ON A MACHINE IS A MACHINE COMMAND (POD-8076), on both engines.
 *
 * The roles are played apart, over one workspace store:
 * - THE API ROLE: the store with its data composition's ledger (`composeWorkspaceLedger`, what
 *   `composeData` composes) and the approval service over rows: no registry, no session object,
 *   no machine link, no effect runner. It decides, withdraws and answers the command line's poll.
 * - THE MACHINE ROLE: a machine command service with a link to the machine, which hands the
 *   command over and applies the machine's result in the report batch's transaction.
 * - THE BACKGROUND WORKER: the expiry job, run by a job runner with no machine command service.
 */
import { APPROVAL_EFFECT_KIND, asMachineId, firstAdminMemberId, type UserId } from '@podium/model'
import type { ApprovalEffectInput, ApprovalOp } from '@podium/protocol'
import type { ControlMessage, MachineCommandMessage } from '@podium/protocol/daemon'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { userCommandPrincipal } from '../../command-principal'
import { composeWorkspaceLedger, type LedgerComposition } from '../../ledger-composition'
import type { SessionStore } from '../../store'
import type { EffectRow } from '../../store/effects'
import { saveSystemIssueNotice } from '../../system-notices'
import { runJobNow } from '../../test-support/jobs'
import { openTestStore } from '../../test-support/open-test-store'
import { createJobKinds } from '../jobs/kinds'
import {
  commandEndedContext,
  createMachineCommand,
  getMachineCommand,
  MACHINE_COMMAND_EXPIRE_JOB,
  MachineCommandService,
  machineCommandKinds,
  viewOfRow,
} from '../machine-commands'
import { defineMachineCommandSweepJobs } from '../machine-commands/sweep-job-kinds'
import { MachineNudges } from '../machine-nudges'
import { SyncWriteRefused } from '../sync-write/entry'
import {
  APPROVAL_MAIL_SENDER,
  approvalCommandId,
  MACHINE_OPERATION_START_BY_MS,
  POLL_NOTE,
  settleMachineOperation,
} from './machine-operations'
import { ApprovalService } from './service'

const M = asMachineId('m-8076')
const ISSUE = 'iss_8076'
const DB = 'daemon-db-8076'

interface Harness {
  store: SessionStore
  ledger: LedgerComposition
  api: ApprovalService
  admin: UserId
  clock: number
  /** The machine role. */
  service: MachineCommandService
  nudges: MachineNudges
  linked: boolean
  mayUse: boolean
  frames: ControlMessage[]
}

let h: Harness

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
    mayUseMachine: async () => h.mayUse,
    mayManageMachine: async () => h.mayUse,
    now: () => h.clock,
  })
  service.start()
  return service
}

beforeEach(async () => {
  const store = await openTestStore(':memory:')
  const admin = firstAdminMemberId()
  await store.machines.upsertMachine({
    id: M,
    name: 'build-box',
    hostname: 'build-box',
    tokenHash: 'token-8076',
    ownerUserId: admin,
    assignment: { server: false, agentExecution: true },
  })
  // What `composeData` composes for an api process, and the job runner for the worker.
  await store.attachChangeLog()
  const { ledger } = composeWorkspaceLedger(store, { now: Date.now })
  h = {
    store,
    ledger,
    admin,
    clock: Date.now(),
    linked: false,
    mayUse: true,
    frames: [],
    service: undefined as unknown as MachineCommandService,
    nudges: undefined as unknown as MachineNudges,
    api: undefined as unknown as ApprovalService,
  }
  h.api = new ApprovalService({
    effects: store.effects,
    store,
    nowMs: () => h.clock,
    sessionIssueId: () => ISSUE as never,
    issueInfo: () => null,
    machineName: async (id) => (await store.machines.getMachine(id))?.name,
    logEvent: async (kind, issueId, payload) => {
      await store.events.appendEvent({
        ts: new Date().toISOString(),
        kind,
        subject: issueId ?? 'approvals',
        payload,
      })
    },
    notifyIssue: async (issueId, body, writer) => {
      await saveSystemIssueNotice(
        store,
        writer ?? ledger.writes.system('messages.server'),
        APPROVAL_MAIL_SENDER,
        issueId,
        body,
      )
    },
  })
  h.service = newService()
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

let asked = 0

/** An agent's request, as `approvals.request` writes it. */
async function ask(op: ApprovalOp): Promise<EffectRow> {
  const id = `apr_8076_${++asked}`
  const input: ApprovalEffectInput = {
    op,
    machineId: M,
    sessionId: 'ses_8076' as never,
    issueId: ISSUE as never,
  }
  return (
    await h.ledger.writes.system('effects.system').commit({
      write: async (scope) =>
        await h.store.effects.insert(
          scope,
          {
            id,
            kind: APPROVAL_EFFECT_KIND,
            target: { kind: 'issue', id: ISSUE },
            input,
            deadlineAt: undefined,
            createdBy: h.admin,
            actor: 'session:ses_8076',
            gated: true,
            stage: 'awaiting-approval',
            deciders: [h.admin],
          },
          h.clock,
        ),
    })
  ).result
}

const person = () => userCommandPrincipal(h.store.workspaceId, h.admin, 'admin')

/** The person's decision, served by the api role: rows only. */
async function decide(row: EffectRow, decision: 'approve' | 'deny' = 'approve') {
  return await h.store.transact(
    async () =>
      await h.api.decide(
        { ledger: h.ledger.writes.system('effects.system'), principal: person() },
        row,
        decision,
        row.revision,
      ),
  )
}

const record = async (id: string) => (await h.store.effects.get(id)) as EffectRow
const mails = async () =>
  (await h.store.messages.listMessagesFor({ kind: 'issue', id: ISSUE }))
    .filter((row) => row.fromName === APPROVAL_MAIL_SENDER)
    .map((row) => row.body)
const events = async (id: string) =>
  (await h.store.events.listEventsSince(0))
    .filter((event) => (event.payload as { approvalId?: string } | undefined)?.approvalId === id)
    .map((event) => event.kind)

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

const handed = (id: string) =>
  h.frames.filter(
    (m): m is MachineCommandMessage =>
      m.type === 'machineCommand' && m.id === approvalCommandId(id),
  )

/** The machine's result, in one report batch's transaction (the machine role). */
async function result(
  id: string,
  end: { state: 'succeeded' | 'failed' | 'unknown'; reason?: string; result?: unknown },
): Promise<void> {
  const [sent] = handed(id)
  await h.store.transact(async () => {
    await h.service.reportStarted(M, { epoch: sent?.epoch ?? 0, id: approvalCommandId(id) })
    await h.service.reportResult(M, {
      epoch: sent?.epoch ?? 0,
      id: approvalCommandId(id),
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

describe('the decision (api role, rows only)', () => {
  it('starts the record, stores who decided, and stores the command in the same transaction', async () => {
    const asked = await ask({ kind: 'set-server', target: 'wss://next.example' })
    const decided = await decide(asked)
    expect(decided).toMatchObject({
      status: 'running',
      decision: 'approve',
      decidedBy: h.admin,
      stage: 'executing',
    })
    const command = await h.store.machineCommands.get(approvalCommandId(asked.id))
    expect(command).toMatchObject({
      kind: 'machine.set-server',
      partition: `machine:${M}`,
      onBehalfOf: h.admin,
      startBy: h.clock + MACHINE_OPERATION_START_BY_MS,
      state: 'waiting',
    })
    expect(JSON.parse(command!.bodyJson)).toEqual({ target: 'wss://next.example' })
    expect(await events(asked.id)).toEqual(['issue.approval_approved'])
  })

  it('a second decision is refused by the record; the command stays one', async () => {
    const asked = await ask({ kind: 'update' })
    await decide(asked)
    await expect(decide(asked)).rejects.toBeInstanceOf(SyncWriteRefused)
    await expect(decide(asked, 'deny')).rejects.toBeInstanceOf(SyncWriteRefused)
    expect(await h.store.machineCommands.openOfKind(M, 'machine.update')).toHaveLength(1)
  })

  it('a command refused for a full partition ends the record failed, named, and mails it', async () => {
    for (let i = 0; i < 16; i++) {
      await createMachineCommand(h.store, {
        id: `filler-${i}`,
        machineId: M,
        kind: 'machine.channel',
        partition: `machine:${M}`,
        body: { target: 'edge' },
      })
    }
    const asked = await ask({ kind: 'stop' })
    const decided = await decide(asked)
    expect(decided).toMatchObject({
      status: 'failed',
      decidedBy: h.admin,
      error: { code: 'partition-backlog-full' },
    })
    expect(await h.store.machineCommands.get(approvalCommandId(asked.id))).toBeUndefined()
    expect((await mails()).at(-1)).toMatch(/too many operations waiting/)
  })

  it('a command refused for a removed machine ends the record failed, named', async () => {
    const asked = await ask({ kind: 'channel', target: 'edge' })
    await h.store.machines.revokeMachine(M)
    const decided = await decide(asked)
    expect(decided).toMatchObject({ status: 'failed', error: { code: 'machine-unknown' } })
    expect((await mails()).at(-1)).toContain(POLL_NOTE)
  })
})

describe('the machine takes it (machine role) and its end settles the record', () => {
  it('1: a set-server on a connected machine: one command, the record settles, the issue gets mail', async () => {
    const asked = await ask({ kind: 'set-server', target: 'wss://next.example' })
    await decide(asked)
    await connect()
    expect(handed(asked.id)).toHaveLength(1)
    expect(handed(asked.id)[0]).toMatchObject({
      kind: 'machine.set-server',
      body: { target: 'wss://next.example' },
    })
    await result(asked.id, {
      state: 'succeeded',
      result: { output: 'podium server URL set to wss://next.example', exitCode: 0 },
    })
    expect(await record(asked.id)).toMatchObject({
      status: 'succeeded',
      result: { resultText: 'podium server URL set to wss://next.example' },
    })
    expect(await mails()).toEqual([
      `approval ${asked.id} ("repoint the daemon at server wss://next.example"): succeeded — podium server URL set to wss://next.example\n${POLL_NOTE}`,
    ])
    expect(await events(asked.id)).toEqual(['issue.approval_approved', 'issue.approval_succeeded'])
    // 11: the command line's poll ends with the outcome.
    expect(await h.api.get({ id: asked.id })).toMatchObject({
      status: 'succeeded',
      resultText: 'podium server URL set to wss://next.example',
    })
  })

  it('2: an update carries the reported version; updated, and already current', async () => {
    await h.store.machines.setMachineBuild(
      M,
      { appVersion: '1.0.0' } as never,
      [],
      new Date(h.clock).toISOString(),
    )
    const updated = await ask({ kind: 'update' })
    await decide(updated)
    await connect()
    // The version the machine reported, added at the hand-over (`prepare`).
    expect(handed(updated.id)[0]?.body).toEqual({ fromVersion: '1.0.0' })
    await result(updated.id, {
      state: 'succeeded',
      result: { output: '', exitCode: null, updated: true },
    })
    expect((await h.api.get({ id: updated.id })).resultText).toMatch(/updated; it restarts/)
    const current = await ask({ kind: 'update' })
    await decide(current)
    await flush()
    await result(current.id, {
      state: 'succeeded',
      result: { output: '', exitCode: 0, updated: false },
    })
    expect((await h.api.get({ id: current.id })).resultText).toMatch(/already on the current/)
  })

  it('3: a stop ends succeeded from its result although the daemon is gone after it', async () => {
    const asked = await ask({ kind: 'stop' })
    await decide(asked)
    await connect()
    await result(asked.id, {
      state: 'succeeded',
      result: { output: '', exitCode: null, scheduled: true },
    })
    h.linked = false
    h.service.onDisconnected(M)
    expect(await record(asked.id)).toMatchObject({ status: 'succeeded' })
  })

  it('8: an approver who may no longer use the machine ends it access-ended, unsent', async () => {
    const asked = await ask({ kind: 'channel', target: 'dev' })
    await decide(asked)
    h.mayUse = false
    await connect()
    expect(handed(asked.id)).toEqual([])
    expect(await record(asked.id)).toMatchObject({
      status: 'failed',
      error: { code: 'access-ended' },
    })
    expect((await mails()).at(-1)).toMatch(/may no longer use machine 'build-box'/)
  })
})

describe('time limits on both sides of the hand-over (C)', () => {
  it('4: not handed over: the worker expires it at its first pass after the minute; the offline sentence', async () => {
    const asked = await ask({ kind: 'update' })
    await decide(asked)
    const startBy = h.clock + MACHINE_OPERATION_START_BY_MS
    await workerExpiry(startBy - 1)
    expect((await record(asked.id)).status).toBe('running')
    await workerExpiry(startBy + 30_000)
    expect(await record(asked.id)).toMatchObject({
      status: 'failed',
      error: {
        code: 'machine-offline',
        message:
          "machine 'build-box' is offline: the operation was not sent and did not run. Ask again once it is back.",
      },
    })
    expect((await getMachineCommand(h.store, approvalCommandId(asked.id)))?.state).toBe('expired')
    // Nothing runs when the machine comes back.
    await connect()
    expect(handed(asked.id)).toEqual([])
  })

  it('5: handed over and lost: no expiry and no timer ends it; "sent, not confirmed"', async () => {
    const asked = await ask({ kind: 'channel', target: 'edge' })
    await decide(asked)
    await connect()
    h.linked = false
    h.service.onDisconnected(M)
    await workerExpiry(h.clock + 7 * 24 * 60 * 60_000)
    expect((await record(asked.id)).status).toBe('running')
    expect(await h.api.get({ id: asked.id })).toMatchObject({
      status: 'executing',
      resultText: "sent to machine 'build-box', not confirmed",
    })
    // The daemon's next start ends it by its check.
    await connect()
    await result(asked.id, { state: 'succeeded', result: { output: '', exitCode: null } })
    expect((await record(asked.id)).status).toBe('succeeded')
  })

  it('9: a set-server whose result is lost names the server the machine may now report to', async () => {
    const asked = await ask({ kind: 'set-server', target: 'wss://next.example' })
    await decide(asked)
    await connect()
    expect((await h.api.get({ id: asked.id })).resultText).toBe(
      "sent to machine 'build-box'; the machine may now report to wss://next.example; not confirmed",
    )
    expect(handed(asked.id)).toHaveLength(1)
  })

  it('9: after the switch the daemon reports to the target, which refuses the old epoch; nothing runs twice', async () => {
    const asked = await ask({ kind: 'set-server', target: 'wss://next.example' })
    await decide(asked)
    await connect()
    const [sent] = handed(asked.id)
    // The machine restarts toward the target: this server loses its link.
    h.linked = false
    h.service.onDisconnected(M)
    // The target: another server, which never had the command.
    const target = await openTestStore(':memory:')
    await target.machines.upsertMachine({
      id: M,
      name: 'build-box',
      hostname: 'build-box',
      tokenHash: 'token-8076',
      ownerUserId: h.admin,
      assignment: { server: false, agentExecution: true },
    })
    await target.attachChangeLog()
    composeWorkspaceLedger(target, { now: Date.now })
    const frames: ControlMessage[] = []
    const nudges = new MachineNudges({ store: target, connectedHere: () => [M], poll: false })
    nudges.start()
    const service = new MachineCommandService({
      store: target,
      nudges,
      send: (_machine, message) => {
        frames.push(message)
        return true
      },
      linkSupports: () => true,
      mayUseMachine: async () => true,
      mayManageMachine: async () => true,
    })
    service.start()
    try {
      // The daemon states the mark of this server's history: an epoch and a number the target
      // never gave out. The target starts a new epoch; the daemon drops what it had not ended.
      await service.onCommandsReceived(M, {
        type: 'machineCommandsReceived',
        databaseId: DB,
        epoch: sent?.epoch ?? 0,
        mark: sent?.seq ?? 1,
      })
      await service.settled()
      expect(frames.filter((frame) => frame.type === 'machineCommandsResume')).toHaveLength(1)
      // Its result report of the old epoch is refused there and changes nothing.
      await target.transact(async () => {
        await service.reportResult(M, {
          epoch: sent?.epoch ?? 0,
          id: approvalCommandId(asked.id),
          state: 'succeeded',
          result: { output: 'podium server URL set to wss://next.example', exitCode: 0 },
        })
      })
      expect(await target.machineCommands.get(approvalCommandId(asked.id))).toBeUndefined()
      expect(frames.filter((frame) => frame.type === 'machineCommand')).toEqual([])
    } finally {
      await service.close()
      await nudges.close()
      await target.close()
    }
    // This server: sent, the machine may now report to the target, not confirmed.
    expect((await record(asked.id)).status).toBe('running')
    expect((await h.api.get({ id: asked.id })).resultText).toBe(
      "sent to machine 'build-box'; the machine may now report to wss://next.example; not confirmed",
    )
  })

  it('waiting: the poll says it waits for the machine and until when', async () => {
    const asked = await ask({ kind: 'stop' })
    await decide(asked)
    expect((await h.api.get({ id: asked.id })).resultText).toMatch(
      /^approved; waiting for machine 'build-box' to take it by .*, or it will not run$/,
    )
  })
})

describe('10: withdrawing', () => {
  it('while the command waits: cancelled, and the record says so', async () => {
    const asked = await ask({ kind: 'update' })
    const decided = await decide(asked)
    const withdrawn = await h.store.transact(async () => await h.api.withdraw(decided))
    expect(withdrawn).toMatchObject({ status: 'cancelled', error: { code: 'withdrawn' } })
    expect((await h.api.get({ id: asked.id })).resultText).toMatch(/withdrawn before it was sent/)
    await connect()
    expect(handed(asked.id)).toEqual([])
  })

  it('after the hand-over: refused, already sent', async () => {
    const asked = await ask({ kind: 'update' })
    const decided = await decide(asked)
    await connect()
    const refused = await h.store
      .transact(async () => await h.api.withdraw(decided))
      .then(
        () => undefined,
        (error: unknown) => error,
      )
    expect(refused).toBeInstanceOf(SyncWriteRefused)
    expect((refused as SyncWriteRefused).refusal).toMatchObject({
      kind: 'conflict',
      message: "already sent to machine 'build-box': it can no longer be withdrawn.",
    })
    expect((await record(asked.id)).status).toBe('running')
  })
})

describe('the end handler never throws for what it can expect (B)', () => {
  it('the record it serves is missing: nothing happens', async () => {
    await createMachineCommand(h.store, {
      id: approvalCommandId('apr_gone'),
      machineId: M,
      kind: 'machine.stop',
      partition: `machine:${M}`,
      body: {},
    })
    await connect()
    await expect(
      result('apr_gone', { state: 'succeeded', result: { output: '', exitCode: null } }),
    ).resolves.toBeUndefined()
    expect(await mails()).toEqual([])
  })

  it('the same end twice: settled and mailed once', async () => {
    const asked = await ask({ kind: 'channel', target: 'edge' })
    await decide(asked)
    await connect()
    await result(asked.id, {
      state: 'failed',
      reason: 'exit-nonzero',
      result: { output: 'no', exitCode: 1 },
    })
    const command = await getMachineCommand(h.store, approvalCommandId(asked.id))
    await h.store.transact(
      async () => await settleMachineOperation(command!, commandEndedContext(h.store)),
    )
    expect(await mails()).toHaveLength(1)
    expect((await record(asked.id)).status).toBe('failed')
  })

  it('the end reached by the worker expiry, in a worker with no machine command service', async () => {
    await h.service.close()
    await h.nudges.close()
    const asked = await ask({ kind: 'channel', target: 'edge' })
    await decide(asked)
    await workerExpiry(h.clock + MACHINE_OPERATION_START_BY_MS + 1)
    expect(await record(asked.id)).toMatchObject({
      status: 'failed',
      error: { code: 'machine-offline' },
    })
    expect(await mails()).toHaveLength(1)
    h.service = newService()
  })

  it('every end state reads with a named reason', async () => {
    const asked = await ask({ kind: 'update' })
    await decide(asked)
    await connect()
    await result(asked.id, { state: 'unknown', reason: 'not-updated' })
    expect(await record(asked.id)).toMatchObject({
      status: 'unknown',
      error: { code: 'not-updated', message: expect.stringMatching(/may not have run/) },
    })
    const view = viewOfRow((await h.store.machineCommands.get(approvalCommandId(asked.id)))!)
    expect(view.state).toBe('unknown')
  })
})

describe('every role knows the kinds (A)', () => {
  it('the kinds and their end handlers are defined by the module every role loads', () => {
    for (const kind of [
      'machine.update',
      'machine.channel',
      'machine.stop',
      'machine.set-server',
    ]) {
      expect(machineCommandKinds.get(kind)?.recheck).toBe('use')
      expect(machineCommandKinds.endedHandlers(kind)).toContain(settleMachineOperation)
    }
  })
})
