/**
 * THE API-ALONE HARNESS'S OPERATIONS INSIDE A CORE (POD-8185; `api-alone.ts`).
 *
 * - `settle`: wait until the workspace's after-commit work has run (`store.effectsSettled()`),
 *   so what a fire-and-forget callback builds is counted before the harness reads the live
 *   census. In a process with a live part (M, C), also until its effects
 *   runner has run every record it can run now (POD-8364): a sweep dispatches each pending
 *   record, whichever process wrote it, and `idle` waits for the runs. A start that answers
 *   before its record ran is then compared after the run, in both worlds. With `receiptsFor`,
 *   also wait for that machine's offered commands to be received (POD-8382), waking on the
 *   receipt handler's completion rather than a timer.
 * - `snapshot`: every table of the database, each row as sorted JSON, and the change log's head.
 * - `changes`: the change-log rows after a position, in order.
 * - `resident`: the name this process's resident copy of a session holds (a machine process),
 *   or that it holds none: what the session follower installed (POD-8186).
 * - `planted`: the harness's own planted entry points, which prove it can say no (acceptance 5
 *   and 5a of POD-8185). They are fixture code, never served: `notRunning` answers from a
 *   process-local session object as a live closure of a service does (design 3.1, review 2 F1),
 *   `rowRead` answers the same from the session's row, `noop` answers and writes nothing.
 * - `agent`: a call of the agent of a session, through this process's api services as its relay
 *   call reaches them (POD-8187): a lock command (`LockCommandDispatcher.dispatch`) or a synced
 *   write (`sync.submit` on the relay). The agent's principal is resolved from the session's row.
 */
import { createHash } from 'node:crypto'
import {
  actorUser,
  asAutomationId,
  asCredentialId,
  asIssueId,
  asMachineId,
  asMutationId,
  asSessionId,
  asUserId,
  INSTANCE_PREFERENCES_ROW_ID,
  SESSION_INTERRUPT_KIND,
} from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
import { sql } from 'drizzle-orm'
import type { ApiServices } from '../api-services'
import { userCommandPrincipal } from '../command-principal'
import { type LiveCensus, liveCensus } from '../live/live-census'
import type { LiveComposition } from '../live/live-composition'
import { withSecret } from '../modules/credentials/vault'
import type { EffectExecutorRegistry } from '../modules/effects/registry'
import type { SessionStore } from '../store'
import { storeEngineFor } from '../store-database'
import type { ApiAloneFixtures } from './api-alone-inputs'
import { OPTIONAL, sampleOf } from './api-alone-schema'
import { seedStoredSurfaceRecords } from './api-process-proof/seed-records'
import { heapClasses } from './heap-classes'
import { storeSql } from './store-sql'

export type CoreApiAloneOp =
  | { op: 'liveCensus' }
  | { op: 'settle'; receiptsFor?: string }
  | { op: 'snapshot' }
  | { op: 'changes'; after: number }
  | {
      op: 'planted'
      name: 'notRunning' | 'rowRead' | 'noop'
      sessionId: string
    }
  /** This process's resident copy of a session, if it holds one (POD-8186). */
  | { op: 'resident'; sessionId: string }
  /** The agent of `sessionId` calls a lock command or a synced write (POD-8187). */
  | { op: 'agent'; sessionId: string; call: AgentCall }
  /** Seed an issue of the repository `repoPath` and answer its id (POD-8156). */
  | {
      op: 'issue'
      repoPath: string
      machineId: string
      title: string
      stage?: 'proposed' | 'backlog'
      parentId?: string
      suggestedStage?: 'backlog' | 'planning' | 'in_progress' | 'review' | 'done'
      suggestedReason?: string
    }
  /** Give a member an "assigned to you by" row on a seeded issue (POD-8328). */
  | { op: 'issueAssigned'; issueId: string; userId: string; assignedBy: string }
  /** Submit one issue command as a seeded member (POD-8328). */
  | { op: 'issueWrite'; userId: string; command: string; mutationId: string; input: unknown }
  /** Delete an issue with its sessions, as a person does: a restore's fixture (POD-8156). */
  | { op: 'deleteIssue'; issueId: string }
  /** Seed an agent's offer on a session, stamped `createdAt` (POD-8156). */
  | { op: 'offer'; sessionId: string; createdAt: string }
  /** The effect kinds this process holds an executor for; null without a data composition (POD-8161). */
  | { op: 'executorKinds' }
  /** Instances in this process's heap by constructor name, after a full collection (POD-8169). */
  | { op: 'heapClasses'; names: readonly string[] }
  /** An effect record as the database holds it, or null (POD-8161). */
  | { op: 'effect'; effectId: string }
  /** Mark a pending effect record `running`, as a run the machine process stopped in leaves it. */
  | { op: 'claimEffect'; effectId: string }
  /**
   * Seed the record of a person's stop of a session's turn (`session.interrupt`, a machine command
   * kind) on the machine, pending or already ended `succeeded` (POD-8164: `effects.wait`). The
   * harness's daemon holds no machine commands, so nothing runs a pending one.
   */
  | { op: 'commandRecord'; effectId: string; machineId: string; sessionId: string; ended: boolean }
  /** End a pending record `succeeded`, as its machine's report does (POD-8164). */
  | { op: 'endEffect'; effectId: string }
  /**
   * Seed a one-off automation of the administrator in `repoPath`, armed for `runAt`, fresh
   * sessions (POD-8400). Its job is not run: the harness fires it with `automationFire`.
   */
  | { op: 'automation'; repoPath: string; runAt: string }
  /**
   * Fire the automation's due occurrence through this process's own api services, as its
   * housekeeping job does, at a moment just after it is due.
   */
  | { op: 'automationFire'; automationId: string }
  /**
   * A message of the session's person to `sessionId`, queued for it through the api services
   * (POD-8408); `held`: its row then reserved by the machine's daemon, as a hand-over leaves it.
   * Answers the message id.
   */
  | { op: 'queuedMessage'; sessionId: string; body: string; held: boolean }
  /**
   * Turn the Concertmaster feature on and mark `sessionId` a Concertmaster, as its person does
   * (POD-8408): the instance preference and `concertmaster.assign`, each a sync write.
   */
  | { op: 'concertmaster'; sessionId: string }
  /** Start a workflow through its write funnel for a surface fixture's existing session. */
  | { op: 'workflowRun'; sessionId: string; revisionId: string }
  /** Verify synthetic fixture bytes without exposing plaintext from the process. */
  | { op: 'credentialDigest'; credentialId: string }
  /** Check a fresh pairing code against its stored, unexpired grant without redeeming it. */
  | { op: 'pairingCheck'; code: string }
  /** Verify the actual stored hash, expiry and unused state of a generated fixture link. */
  | { op: 'linkTokenCheck'; recordId: string; token: string; kind: 'invitation' | 'password-reset' }
  /** Sample declared inputs from this process's actual composed sync registry. */
  | { op: 'surfaceInputs'; fixtures: ApiAloneFixtures }
  /** Existing stored conversation, question, approval and mailbox targets for the proof. */
  | {
      op: 'surfaceRecords'
      sessionId: string
      concertmasterId: string
      machineId: string
      targetMachineId: string
    }

/** An agent's call through the api services, as its relay call reaches them. */
export type AgentCall =
  | { kind: 'lock'; proc: string; input: unknown }
  | { kind: 'sync'; command: string; mutationId: string; input: unknown }

/** A database as the harness compares it: each table's rows as sorted JSON, and the log's head. */
export interface CoreSnapshot {
  readonly tables: Readonly<Record<string, readonly string[]>>
  readonly head: number
}

/** One change-log row, as stored. */
export type CoreChangeRow = Readonly<Record<string, unknown>>

/** JSON with sorted keys; bytes and big integers as text. */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) => {
    if (typeof inner === 'bigint') return String(inner)
    if (inner instanceof Uint8Array) return Buffer.from(inner).toString('base64')
    if (inner !== null && typeof inner === 'object' && !Array.isArray(inner)) {
      return Object.fromEntries(
        Object.entries(inner as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)),
      )
    }
    return inner
  })
}

export function coreTestApiAlone(deps: {
  readonly store: SessionStore
  readonly live: LiveComposition | undefined
  /** The data composition's services; absent in a core without one (worker only). */
  readonly services: ApiServices | undefined
  /** The data composition's effect executors: filled by the live part only (POD-8161). */
  readonly executors: EffectExecutorRegistry | undefined
  readonly countLiveCompositions: () => number
}) {
  const { store, live, services, executors } = deps
  const commands = live?.registry.machineCommands
  const nextReceipt = () => {
    let resolve!: () => void
    const promise = new Promise<void>((yes) => {
      resolve = yes
    })
    return { promise, resolve }
  }
  let receipt = nextReceipt()
  if (commands !== undefined) {
    const receive = commands.onCommandsReceived.bind(commands)
    commands.onCommandsReceived = (machineId, message) => {
      const saved = receive(machineId, message)
      const notify = () => {
        const previous = receipt
        receipt = nextReceipt()
        previous.resolve()
      }
      void saved.then(notify, notify)
      return saved
    }
  }

  /**
   * Observe the receipt before reading its heads, so a commit during the read cannot be lost.
   * `settled` alone cannot cover a receipt still travelling from the fake daemon's socket.
   * The caller's existing IPC deadline bounds a missing receipt; no polling or extra timer.
   */
  async function receiptsSettled(id: string): Promise<void> {
    if (commands === undefined) throw new Error('this core holds no machine command service')
    const machineId = asMachineId(id)
    for (;;) {
      const changed = receipt.promise
      await commands.settled()
      const heads = await store.machineCommands.heads(machineId, Date.now())
      if (heads.received === heads.offered) return
      await changed
    }
  }

  /** A pending record claimed and ended `succeeded`, in two commits as a run's end is. */
  async function endEffect(effectId: string) {
    await store.effects.claim(fixtureWriteScope(), effectId, Date.now())
    return await store.effects.settle(fixtureWriteScope(), effectId, 'succeeded', {}, Date.now())
  }

  /** The agent's call: its answer, or the error it met (the same words in every process). */
  async function asAgent(id: string, call: AgentCall): Promise<unknown> {
    if (services === undefined) throw new Error('this core holds no data composition')
    const sessionId = asSessionId(id)
    try {
      const capability = await services.sessionPrincipals.capabilityForSession(sessionId)
      const principal = async () => await services.sessionPrincipals.principalFor(capability)
      if (call.kind === 'lock') {
        return {
          ok: await services.lockCommands.dispatch(
            { capability },
            call.proc,
            call.input,
            principal,
          ),
        }
      }
      return {
        ok: await services.syncWrite.submit(
          {
            mutationId: asMutationId(call.mutationId),
            command: call.command,
            version: 1,
            input: call.input,
          },
          await principal(),
          'relay',
        ),
      }
    } catch (error) {
      return {
        error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      }
    }
  }
  /** An issue as a person creates it, from the services; deleted after when asked. */
  async function seedAutomation(op: Extract<CoreApiAloneOp, { op: 'automation' }>) {
    if (services === undefined) throw new Error('this core holds no data composition')
    const owner = await store.users.earliestAdmin()
    if (!owner) throw new Error('the core has no administrator')
    const created = await services.automations.create(
      services.issues.reports.store.serverWriter,
      {
        name: 'api-alone fresh run',
        scheduleKind: 'once',
        runAt: op.runAt,
        agentKind: 'claude-code',
        prompt: 'api-alone automation prompt',
        enabled: true,
        repoPath: op.repoPath,
        sessionMode: 'fresh',
      },
      userCommandPrincipal(store.workspaceId, asUserId(owner.id), 'admin'),
    )
    return created.id
  }

  async function fireAutomation(automationId: string) {
    if (services === undefined) throw new Error('this core holds no data composition')
    const automation = await store.automations.get(automationId)
    if (!automation?.nextRunAt) throw new Error('the fixture automation is not armed')
    const applied = await services.automations.applyObservedOccurrence({
      automationId: asAutomationId(automationId),
      enabled: true,
      nextRunAt: automation.nextRunAt,
      now: new Date(Date.parse(automation.nextRunAt) + 1_000),
    })
    return { applied, runs: await store.automations.listRuns(asAutomationId(automationId)) }
  }

  async function seedQueuedMessage(
    op: Extract<CoreApiAloneOp, { op: 'queuedMessage' }>,
  ): Promise<string> {
    if (services === undefined) throw new Error('this core holds no data composition')
    const owner = (await store.sessions.getSession(asSessionId(op.sessionId)))?.ownerUserId
    if (!owner) throw new Error('the session has no person')
    const person = asUserId(owner)
    const sent = await services.messages.send(
      services.issues.reports.store.serverWriter,
      { kind: 'operator', attribution: { actor: actorUser(person), onBehalfOf: person } },
      { to: { kind: 'session', id: op.sessionId }, body: op.body },
    )
    // The queued row carries the message's id.
    if (op.held) await store.sync.reserveQueuedDelivery(sent.message.id, 'journal-api-alone')
    return sent.message.id
  }

  async function markConcertmaster(id: string): Promise<null> {
    if (services === undefined) throw new Error('this core holds no data composition')
    const owner = (await store.sessions.getSession(asSessionId(id)))?.ownerUserId
    if (!owner) throw new Error(`session ${id} has no owner`)
    const person = userCommandPrincipal(store.workspaceId, asUserId(owner), 'admin')
    const writes: [string, unknown][] = [
      [
        'records.instancePreferences.edit',
        { id: INSTANCE_PREFERENCES_ROW_ID, patch: { experimental: { concertmaster: true } } },
      ],
      ['concertmaster.assign', { sessionId: id, on: true }],
    ]
    for (const [command, input] of writes) {
      const reply = await services.syncWrite.submit(
        {
          mutationId: asMutationId(`mut_api_alone_${command}_${id}`),
          command,
          version: 1,
          input,
        },
        person,
        'trpc',
      )
      if (reply.outcome !== 'applied') throw new Error(`${command}: ${JSON.stringify(reply)}`)
    }
    return null
  }
  async function seedIssue(op: Extract<CoreApiAloneOp, { op: 'issue' }>): Promise<string> {
    if (services === undefined) throw new Error('this core holds no data composition')
    const writer = services.issues.reports.store.serverWriter
    const owner = await store.users.earliestAdmin()
    if (!owner) throw new Error('the core has no administrator')
    const created = await services.issues.crud.create(writer, {
      repoPath: op.repoPath,
      machineId: asMachineId(op.machineId),
      title: op.title,
      startNow: false,
      ownerUserId: asUserId(owner.id),
      ...(op.stage ? { stage: op.stage } : {}),
      ...(op.parentId ? { parentId: asIssueId(op.parentId) } : {}),
    })
    if (op.suggestedStage !== undefined || op.suggestedReason !== undefined) {
      const row = await store.issues.getIssue(created.id)
      if (!row) throw new Error(`seeded issue ${created.id} disappeared`)
      await writer.commit({
        write: async (scope) =>
          await store.issues.upsertIssue(scope, {
            ...row,
            suggestedStage: op.suggestedStage ?? null,
            suggestedReason: op.suggestedReason ?? null,
          }),
      })
    }
    return created.id
  }

  async function seedIssueAssigned(
    op: Extract<CoreApiAloneOp, { op: 'issueAssigned' }>,
  ): Promise<null> {
    if (services === undefined) throw new Error('this core holds no data composition')
    const writer = services.issues.reports.store.serverWriter
    await writer.commit({
      write: async (scope) => {
        const current = await store.issues.getIssueUserState(
          asUserId(op.userId),
          asIssueId(op.issueId),
        )
        await store.issues.setIssueUserState(
          scope,
          asUserId(op.userId),
          asIssueId(op.issueId),
          {
            assignedAt: '2026-12-01T00:00:00.000Z',
            assignedBy: asUserId(op.assignedBy),
          },
          current ?? null,
        )
      },
    })
    return null
  }

  async function seedIssueWrite(
    op: Extract<CoreApiAloneOp, { op: 'issueWrite' }>,
  ): Promise<unknown> {
    if (services === undefined) throw new Error('this core holds no data composition')
    const principal = userCommandPrincipal(store.workspaceId, asUserId(op.userId), 'member')
    const reply = await services.syncWrite.submit(
      {
        mutationId: asMutationId(op.mutationId),
        command: op.command,
        version: 1,
        input: op.input,
      },
      principal,
      'trpc',
    )
    if (reply.outcome !== 'applied')
      throw new Error(`api-alone seed ${op.command}: ${JSON.stringify(reply)}`)
    return reply.result
  }

  const engine = storeEngineFor(process.env.PODIUM_DATABASE_URL ?? '')
  const raw = storeSql(store, engine)
  const pg = engine === 'pg'

  async function tableNames(): Promise<string[]> {
    const rows = await raw.all<{ name: string }>(
      pg
        ? sql`SELECT table_name AS name FROM information_schema.tables
              WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'`
        : sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
    )
    return rows.map((row) => row.name).sort()
  }

  async function snapshot(): Promise<CoreSnapshot> {
    // Keep every table, column and original driver value. The existing read batch
    // sends PG's independent reads together without a nested frame per table, and
    // the complete row set and change-log head stay behind one workspace write fence.
    const names = (await tableNames()).filter((name) => name !== 'changes')
    const rows = await raw.readBatch<Record<string, unknown>>([
      ...names.map((name) => sql`SELECT * FROM ${sql.identifier(name)}`),
      sql`SELECT MAX(seq) AS head FROM changes`,
    ])
    const headRow = rows[names.length]?.[0]
    if (rows.length !== names.length + 1 || !headRow || !('head' in headRow))
      throw new Error('the complete snapshot batch omitted its change-log head')
    return {
      tables: Object.fromEntries(
        names.map((name, index) => {
          const table = rows[index]
          if (!table) throw new Error(`the complete snapshot batch omitted ${name}`)
          return [name, table.map(stableJson).sort()]
        }),
      ),
      head: Number(headRow.head ?? 0),
    }
  }

  async function planted(name: Extract<CoreApiAloneOp, { op: 'planted' }>['name'], id: string) {
    const sessionId = asSessionId(id)
    switch (name) {
      case 'noop':
        return 'ok'
      case 'notRunning':
        // WRONG ON PURPOSE: a service closure over this process's resident sessions answers
        // "not running" in a process that holds none, instead of failing.
        return live?.registry.live.sessions.sessions.has(sessionId) ? 'running' : 'not running'
      case 'rowRead': {
        // The same answer from the row: the same in every process.
        const row = await store.sessions.getSession(sessionId)
        return row?.status === 'live' || row?.status === 'starting' ? 'running' : 'not running'
      }
    }
  }

  return async (op: CoreApiAloneOp): Promise<unknown> => {
    switch (op.op) {
      case 'liveCensus':
        return {
          ...liveCensus(),
          loadedLiveCompositions: deps.countLiveCompositions(),
        } satisfies LiveCensus & { loadedLiveCompositions: number }
      case 'settle': {
        await store.effectsSettled()
        const runner = live?.registry.live.effects?.runner
        if (runner !== undefined) {
          await runner.sweep()
          await runner.idle()
          await store.effectsSettled()
        }
        if (op.receiptsFor !== undefined) await receiptsSettled(op.receiptsFor)
        return null
      }
      case 'snapshot':
        return await snapshot()
      case 'changes':
        // As JSON: a Postgres big integer does not cross the IPC channel.
        return (
          await raw.all<CoreChangeRow>(
            sql`SELECT * FROM changes WHERE seq > ${op.after} ORDER BY seq`,
          )
        ).map((row) => JSON.parse(stableJson(row)) as CoreChangeRow)
      case 'planted':
        return await planted(op.name, op.sessionId)
      case 'agent':
        return await asAgent(op.sessionId, op.call)
      case 'pairingCheck': {
        const grant = await services?.machines.pairing?.peek?.(op.code)
        const owner = await store.users.earliestAdmin()
        return {
          valid: grant !== undefined,
          ownerIsFixtureAdmin: owner !== undefined && grant?.ownerUserId === owner.id,
          podiumManaged: grant?.podiumManaged === true,
        }
      }
      case 'linkTokenCheck': {
        const table = op.kind === 'invitation' ? 'identity_invitation' : 'identity_one_time_code'
        const hash = op.kind === 'invitation' ? 'token_hash' : 'code_hash'
        const row = await raw.get<{
          hash: string
          expires_at: string | number
          consumed_at: unknown
        }>(
          sql`SELECT ${sql.identifier(hash)} AS hash, expires_at, consumed_at
              FROM ${sql.identifier(table)} WHERE id = ${op.recordId}`,
        )
        const expires =
          typeof row?.expires_at === 'number' || /^\d+$/.test(String(row?.expires_at))
            ? Number(row?.expires_at)
            : Date.parse(String(row?.expires_at))
        return {
          valid:
            row?.hash === createHash('sha256').update(op.token).digest('hex') &&
            expires > Date.now() &&
            row.consumed_at === null,
        }
      }
      case 'surfaceRecords':
        if (!services) throw new Error('this core holds no data composition')
        return await seedStoredSurfaceRecords(store, services, op, asAgent)
      case 'surfaceInputs': {
        if (!services) throw new Error('this core holds no data composition')
        return Object.fromEntries(
          services.syncWrite.registry.names().map((name) => {
            const command = services.syncWrite.registry.lookup(name)
            if (!command) throw new Error(`no composed command ${name}`)
            const known = {
              ...op.fixtures,
              ...(name.startsWith('issues.') ? { id: op.fixtures.issueId } : {}),
              credentialId: op.fixtures.surface?.credentialId ?? op.fixtures.sharedCredentialId,
            }
            const sample = sampleOf(
              command.input as unknown as Parameters<typeof sampleOf>[0],
              known,
            )
            return [name, sample === OPTIONAL ? undefined : sample]
          }),
        )
      }
      case 'credentialDigest':
        return await withSecret(store, asCredentialId(op.credentialId), async (secret) =>
          createHash('sha256').update(secret).digest('hex'),
        )
      case 'workflowRun': {
        if (!services) throw new Error('this core holds no data composition')
        const owner = await store.users.earliestAdmin()
        if (!owner) throw new Error('the surface fixture has no owner')
        return await services.workflows.startRun({
          sessionId: asSessionId(op.sessionId),
          cwd: '/srv/repo',
          revisionId: op.revisionId,
          onBehalfOf: owner.id,
        })
      }
      case 'issue':
        return await seedIssue(op)
      case 'issueAssigned':
        return await seedIssueAssigned(op)
      case 'issueWrite':
        return await seedIssueWrite(op)
      case 'deleteIssue': {
        if (services === undefined) throw new Error('this core holds no data composition')
        await services.issueSessions.deleteIssue(
          services.issues.reports.store.serverWriter,
          op.issueId,
        )
        return null
      }
      case 'offer': {
        if (services === undefined) throw new Error('this core holds no data composition')
        await services.sessionColumns.setOffer(
          services.issues.reports.store.serverWriter,
          asSessionId(op.sessionId),
          { message: 'Ready to review', actions: [], createdAt: op.createdAt },
        )
        return null
      }
      case 'heapClasses':
        return heapClasses(op.names)
      case 'executorKinds':
        return executors === undefined ? null : executors.kinds().sort()
      case 'effect':
        return (await store.effects.get(op.effectId)) ?? null
      case 'claimEffect':
        return await store.effects.claim(fixtureWriteScope(), op.effectId, Date.now())
      case 'commandRecord': {
        const owner = await store.users.earliestAdmin()
        if (!owner) throw new Error('the fixture has no administrator')
        await store.effects.insert(
          fixtureWriteScope(),
          {
            id: op.effectId,
            kind: SESSION_INTERRUPT_KIND,
            target: { kind: 'session', id: op.sessionId },
            input: { sessionId: op.sessionId, waitMs: 60_000 },
            deadlineAt: undefined,
            createdBy: asUserId(owner.id),
            machineId: asMachineId(op.machineId),
          },
          Date.now(),
        )
        if (op.ended) await endEffect(op.effectId)
        return (await store.effects.get(op.effectId)) ?? null
      }
      case 'endEffect':
        return (await endEffect(op.effectId)) ?? null
      case 'automation':
        return await seedAutomation(op)
      case 'automationFire':
        return await fireAutomation(op.automationId)
      case 'queuedMessage':
        return await seedQueuedMessage(op)
      case 'concertmaster':
        return await markConcertmaster(op.sessionId)
      case 'resident': {
        const session = live?.registry.live.sessions.sessions.get(asSessionId(op.sessionId))
        return session === undefined
          ? { resident: false }
          : { resident: true, name: session.name ?? null, nameSource: session.nameSource ?? null }
      }
    }
  }
}
