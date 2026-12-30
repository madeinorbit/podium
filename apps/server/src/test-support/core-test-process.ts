import { createHash } from 'node:crypto'
import { coreTestRecurringTimer } from './core-test-recurring-timers'
import { seedSessionRow } from './session-row-seed'
/** Bun child of the Core test cluster. The listener and server workers use production wiring. */
import './core-test-openai-api'
import { AsyncLocalStorage } from 'node:async_hooks'
import { setTimeout } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { applyMembership } from '@podium/identity'
import { addSink, createConsoleSink } from '@podium/logger'
import {
  asAutomationId,
  asCredentialId,
  asIssueId,
  asMachineId,
  asSessionId,
  asUserId,
  type SessionId,
  type TranscriptItem,
} from '@podium/model'
import { loadConfig } from '@podium/runtime/config'
import { fixtureWriteScope } from '@podium/sync/testing'
import { z } from 'zod'
import { backgroundWorkerCommand } from '../background-worker'
import type { CommandPrincipal } from '../command-principal'
import { composedLedgerOf } from '../ledger-composition'
import type { SessionRegistry } from '../live/relay'
import { insertCredentialWithSecret, withSecret } from '../modules/credentials/vault'
import { jobKinds } from '../modules/jobs/kinds'
import { JobRunner } from '../modules/jobs/runner'
import { scheduleJob } from '../modules/jobs/schedule'
import { localRefreshOf } from '../modules/local-refresh'
import {
  cancelMachineCommand,
  createMachineCommand,
  defineCommandKind,
  getMachineCommand,
} from '../modules/machine-commands'
import { machineQueriesWithoutLinks } from '../modules/machine-queries/without-links'
import { machineSettingsRegistry } from '../modules/machine-settings'
import { MESSAGE_DELIVERY_JOB } from '../modules/messages/delivery-job-schedule'
import { MessageDeliveryService } from '../modules/messages/service'
import { currentReaction } from '../modules/reactions/depth'
import { SessionFactsReader } from '../modules/sessions/facts'
import { inboxPrincipalFromCommand } from '../modules/sessions/inbox'
import { SessionRecords } from '../modules/sessions/records'
import { savedReadingName } from '../saved-reading-name'
import { SELF_HOSTED_WORKSPACE_ID } from '../self-hosted-workspace'
import { startServer } from '../server'
import {
  type MessageRow,
  StoreDatabase,
  storeIsSecondWriter,
  storeLocation,
  storeMigratesAtBoot,
  storeWakeUpOptions,
} from '../store'
import { newCredentialId } from '../store/credentials'
import { afterCommit } from '../store/executor/executor'
import { syncChildCommand } from '../sync-child'
import { WORKSPACE_ID_HEADER } from '../workspace-edge'
import { agentStateNow, saveAgentState } from './agent-state-body'
import { storeChatItems } from './chat-items'
import { coreTestApiAlone } from './core-test-api-alone'
import { assistantsPlugin } from './core-test-assistants'
import { coreTestAttentionPush } from './core-test-attention-push'
import type {
  CoreMailMoveAttempt,
  CoreMemberConnection,
  CoreSessionOp,
  CoreSyncChild,
  CoreTestCommand,
  CoreTestReply,
} from './core-test-cluster'
import { coreDeliveryRuns, coreTestDelivery } from './core-test-delivery'
import { coreTestEffects } from './core-test-effects'
import { coreTestGitWatch, coreTestGitWatchOnStore } from './core-test-git-watch'
import { defineCoreTestJobKinds, TEST_MARK } from './core-test-job-kinds'
import { keepCoreLogRecords } from './core-test-log-records'
import { coreTestMachineQueries, defineCoreTestQueryKinds } from './core-test-machine-queries'
import { coreTestMachineReports } from './core-test-machine-reports'
import { coreTestMemoryRefresh } from './core-test-memory-refresh'
import {
  CORE_SHARED_IDENTITY_ENV,
  CORE_TEST_LOG_RECORDS_ENV,
  ON_DEMAND_DRAIN_WAIT_MS_ENV,
  ON_DEMAND_FAILED_LOAD_BACKOFF_MS_ENV,
  ON_DEMAND_HYDRATE_FAILS_ENV,
  ON_DEMAND_IDLE_DROP_MS_ENV,
  ON_DEMAND_LOOP_STALL_ENV,
  ON_DEMAND_RECHECK_LIMIT_MS_ENV,
  ON_DEMAND_SEQUENCE_FILE_ENV,
  onDemandWorkspaces,
} from './core-test-on-demand'
import { CORE_TEST_PLUGIN_ENV, corePlugin } from './core-test-plugin'
import { coreTestQueuedInput } from './core-test-queued-input'
import { coreTestSavedReadings } from './core-test-saved-readings'
import { coreTestSettings } from './core-test-settings'
import { openCoreTestSharedIdentity } from './core-test-shared-identity'
import {
  bindSlowWriteDatabase,
  CORE_TEST_SLOW_WRITE_ENV,
  slowWritePlugin,
} from './core-test-slow-write'
import {
  countIntervals,
  failHydrate,
  measureLoopStalls,
  runWorkspaceOp,
  watchHostDrops,
} from './core-test-workspaces'
import { EFFECT_ONCE_SCENARIOS, type EffectOnceDataContext } from './effect-once-scenarios'
import {
  housekeepingRemaining,
  seedAutomationMachine,
  seedHousekeepingAutomation,
  seedHousekeepingBacklog,
  seedHousekeepingMessage,
  seedStewardEvent,
} from './housekeeping'
import {
  defineTestSettings,
  TEST_MACHINE_SETTING,
  writeTestSetting,
} from './machine-setting-test-keys'
import {
  applyMailMove,
  MAIL_MOVE_A,
  MAIL_MOVE_MESSAGE,
  MAIL_MOVE_SESSION,
  seedMailMove,
} from './mail-move'
import { runRegistryDeliveryJobs } from './message-delivery-jobs'
import { QUEUED_WAKE_ROW, queuedWakeState, queueWake } from './queued-wake'
import { quotaSample } from './quota-history'
import { testRecordWritingStores } from './record-writing-stores'
import { coreSessionFollowUp } from './session-follow-ups'
import { cookieOf } from './test-identity'

if (!process.send) throw new Error('Core test process requires an IPC parent')
process.once('disconnect', () => process.exit(1))
addSink(createConsoleSink({ minLevel: 'info' }))

// The test-only machine settings (POD-7689), defined before the server boots as a feature would.
if (process.env.PODIUM_CORE_TEST_MACHINE_SETTINGS === '1')
  defineTestSettings(machineSettingsRegistry)

// The tests' background job kinds (POD-7291), as a feature defines its own before the boot.
defineCoreTestJobKinds()

// Test-only observation of the real per-message attempt, including delivery job and reaction
// runs. The original method still resolves current members and applies the production mail
// policy. A run of the delivery job (POD-7917) is marked by its own async scope.
const mailMoveAttempts: CoreMailMoveAttempt[] = []
const deliveryJobRun = new AsyncLocalStorage<string>()
const deliveryPrototype = MessageDeliveryService.prototype as unknown as {
  attemptDelivery(writer: unknown, message: MessageRow, options?: unknown): Promise<unknown>
  deliverTarget(target: unknown, options?: unknown): Promise<unknown>
}
const deliverTarget = deliveryPrototype.deliverTarget
// The runs and attempts going on now, and the stop's stage and closing runners, named in the
// log when a stop outlasts 3 s.
const deliveryInFlight = new Map<object, string>()
let stopStage = 'not stopping'
const runnerClose = JobRunner.prototype.close
JobRunner.prototype.close = function (this: JobRunner, boundMs?: number) {
  const mark = {}
  const active = [
    ...((this as unknown as { active: Set<{ hold: { kind: string; key: string } }> }).active ?? []),
  ]
  deliveryInFlight.set(
    mark,
    `closing runner ${this.holder} with ${active.map((run) => `${run.hold.kind}/${run.hold.key}`).join(', ') || 'no runs'}`,
  )
  return runnerClose.call(this, boundMs).finally(() => deliveryInFlight.delete(mark))
}
deliveryPrototype.deliverTarget = async function (target, options) {
  const start = Date.now()
  const mark = {}
  deliveryInFlight.set(
    mark,
    `run ${(target as { kind: string }).kind}:${(target as { id: string }).id} since ${start}`,
  )
  try {
    return await deliveryJobRun.run(MESSAGE_DELIVERY_JOB.kind, () =>
      deliverTarget.call(this, target, options),
    )
  } finally {
    const { kind, id } = target as { kind: string; id: string }
    coreDeliveryRuns.push({ key: `${kind}:${id}`, pid: process.pid, start, end: Date.now() })
    deliveryInFlight.delete(mark)
  }
}
// A delivery job run that stalls for good after this many attempts (POD-8471): the test kills
// the process in the middle of its walk, after those hand-ons committed.
const stallAfter = Number(process.env.PODIUM_CORE_TEST_DELIVERY_STALL_AFTER)
let deliveryJobAttempts = 0
const attemptDelivery = deliveryPrototype.attemptDelivery
deliveryPrototype.attemptDelivery = async function (writer, message, options) {
  // The delivery job's own mark first, then the reaction whose run made the attempt.
  const reaction = deliveryJobRun.getStore() ?? currentReaction()?.reaction ?? null
  const mark = {}
  deliveryInFlight.set(
    mark,
    `attempt ${message.id} to ${message.toKind}:${message.toId} (${message.deliveryStatus}) since ${Date.now()}`,
  )
  const result = await attemptDelivery
    .call(this, writer, message, options)
    .finally(() => deliveryInFlight.delete(mark))
  if (message.id === MAIL_MOVE_MESSAGE) {
    mailMoveAttempts.push({ messageId: message.id, pid: process.pid, at: Date.now(), reaction })
  }
  if (
    reaction === MESSAGE_DELIVERY_JOB.kind &&
    Number.isFinite(stallAfter) &&
    ++deliveryJobAttempts >= stallAfter
  )
    await new Promise<never>(() => undefined)
  return result
}

// Where this Core runs lane `worker` of the background jobs (POD-7291). Unset: a worker-only
// Core runs them itself and any other runs none, so a test that asks for no worker gets none.
const backgroundWorkerMode = process.env.PODIUM_CORE_TEST_BACKGROUND_WORKER
const stallMs = Number(process.env.PODIUM_CORE_TEST_WORKER_STALL_MS)
const backgroundWorker =
  backgroundWorkerMode === 'child'
    ? {
        // The production command, with this test's entry, which defines the test kinds first.
        command: () => {
          const command = backgroundWorkerCommand({
            // Only its engine matters here: the child reads its store's location from the
            // environment it inherits, as the parent did.
            location: process.env.PODIUM_DATABASE_URL ?? 'podium.db',
            hostMachine: null,
          })
          return {
            ...command,
            args: [
              '--no-env-file',
              '--conditions=@podium/source',
              fileURLToPath(new URL('./core-test-worker-child.ts', import.meta.url)),
            ],
          }
        },
        ...(Number.isFinite(stallMs) && stallMs > 0 ? { stallMs } : {}),
      }
    : backgroundWorkerMode === 'inline' || backgroundWorkerMode === 'off'
      ? backgroundWorkerMode
      : process.env.PODIUM_SERVER_ROLES === undefined
        ? ('off' as const)
        : undefined

// The Sync child (POD-7767): the production command, with this test's entry.
const syncChild =
  process.env.PODIUM_CORE_TEST_SYNC_CHILD === '1'
    ? {
        command: () => ({
          ...syncChildCommand(),
          args: [
            '--no-env-file',
            '--conditions=@podium/source',
            fileURLToPath(new URL('./core-test-sync-child.ts', import.meta.url)),
          ],
        }),
      }
    : undefined

// The machine query kinds of the tests (POD-8030), as a feature defines its own before the boot.
defineCoreTestQueryKinds()

// The one machine-command kind, in tests only (POD-7688): no production kind exists yet.
defineCommandKind({ kind: 'test.probe', schema: z.object({ n: z.number() }).passthrough() })

// PROVISIONED BEFORE THE START (POD-8102): a hosted server names no workspace at start, so the
// fixture boots the one its tests use, as the first start of a database did. A further writer
// of the same SQLite file finds it booted.
const storeAt = storeLocation(process.env, loadConfig())
// WORKSPACES LOADED ON DEMAND (POD-8102): a test's own workspaces, provisioned here and never
// held, so this Core loads each on first use as a hosted process does.
const onDemand = onDemandWorkspaces(process.env)
if (!storeIsSecondWriter(storeAt)) {
  const booting = await StoreDatabase.open(storeAt, null, {
    bootWorkspace: SELF_HOSTED_WORKSPACE_ID,
    migrateAtBoot: storeMigratesAtBoot(),
    wakeUp: storeWakeUpOptions(),
  })
  for (const id of onDemand ?? []) await booting.provisionWorkspace(id)
  // The hosted start cannot read the legacy install secrets until they are sealed.
  if (process.env.PODIUM_CORE_TEST_SELF_HOSTED !== '1') await booting.sealInstallSecrets()
  await booting.close()
}
const idleDropMs = Number(process.env[ON_DEMAND_IDLE_DROP_MS_ENV])
const failedLoadBackoffMs = Number(process.env[ON_DEMAND_FAILED_LOAD_BACKOFF_MS_ENV])
const drainWaitMs = Number(process.env[ON_DEMAND_DRAIN_WAIT_MS_ENV])
const recheckLimitMs = Number(process.env[ON_DEMAND_RECHECK_LIMIT_MS_ENV])
if (onDemand !== undefined) countIntervals()
if (process.env[ON_DEMAND_LOOP_STALL_ENV] === '1') measureLoopStalls()
// THE RECORDS THIS CORE WRITES, for a test that asks whose workspace each names (POD-8104).
if (process.env[CORE_TEST_LOG_RECORDS_ENV] === '1') keepCoreLogRecords()
const hydrateFails = process.env[ON_DEMAND_HYDRATE_FAILS_ENV]?.split(':')
if (hydrateFails?.[0]) failHydrate(hydrateFails[0], Number(hydrateFails[1] ?? 1))

// Exercise authentication on loopback using the normal trusted proxy path. A hosted
// server names no workspace (POD-8102): the fixture holds the one its tests use for the whole
// run (`holdForTests`, refused outside NODE_ENV=test); any other loads on demand. Sync-child
// tests use the self-hosted installation, the supported shape with unnamed full roles.
const selfHosted = process.env.PODIUM_CORE_TEST_SELF_HOSTED === '1'
const sharedAccounts = process.env[CORE_SHARED_IDENTITY_ENV] === '1'
if (sharedAccounts && (selfHosted || onDemand === undefined))
  throw new Error('shared identity requires a hosted on-demand Core fixture')
const sharedIdentity = sharedAccounts ? await openCoreTestSharedIdentity(storeAt) : undefined
const startingServer = startServer({
  // Only unnamed fixtures need both roles. Adding either to an explicit
  // worker disables its inline runner and defeats process isolation.
  ...(process.env.PODIUM_SERVER_ROLES === undefined
    ? { apiAndMachineInOneProcessForTests: true as const }
    : {}),
  port: 0,
  mode: selfHosted ? 'self-hosted' : 'hosted',
  // The Core runs the self-built identity core in every workspace it loads (POD-8454).
  ...(selfHosted || sharedIdentity ? {} : { identityWithoutSeamForTests: true as const }),
  ...(sharedIdentity ? { workspaces: sharedIdentity.workspaces } : {}),
  trustedProxyHops: 1,
  // Permanent test clusters deliberately run several Core writers for one workspace. Keep
  // that explicit test hold in self-hosted mode too; on-demand clusters exercise real holds.
  ...(onDemand === undefined ? { holdForTests: [SELF_HOSTED_WORKSPACE_ID] } : {}),
  ...(Number.isFinite(idleDropMs) && idleDropMs >= 0 ? { idleDropMs } : {}),
  ...(Number.isFinite(failedLoadBackoffMs) && failedLoadBackoffMs >= 0
    ? { failedLoadBackoffMs }
    : {}),
  ...(Number.isFinite(drainWaitMs) && drainWaitMs >= 0 ? { drainWaitMs } : {}),
  ...(process.env[ON_DEMAND_RECHECK_LIMIT_MS_ENV] !== undefined &&
  Number.isFinite(recheckLimitMs) &&
  recheckLimitMs >= 0
    ? { ownershipRecheckLimitMs: recheckLimitMs }
    : {}),
  // The fixture's own effect runner replaces the server's (core-test-effects.ts).
  ...(process.env.PODIUM_CORE_TEST_EFFECTS === undefined ? {} : { effectsRunnerOffForTests: true }),
  ...(backgroundWorker === undefined ? {} : { backgroundWorker }),
  ...(syncChild === undefined ? {} : { syncChild }),
  plugins: [
    // The test plugin with both per-workspace hooks (POD-8184).
    ...(process.env[CORE_TEST_PLUGIN_ENV] === '1' ? [corePlugin] : []),
    // A slow write to stop an api process under (POD-8483).
    ...(process.env[CORE_TEST_SLOW_WRITE_ENV] === '1' ? [slowWritePlugin] : []),
    // The assistant endpoint's address, issuer and keys (POD-9276).
    ...assistantsPlugin(process.env),
  ],
})
// Every drop and drain, with its reason, for the on-demand tests (POD-8102).
void startingServer.then(
  (server) => watchHostDrops(server, process.env[ON_DEMAND_SEQUENCE_FILE_ENV]),
  () => undefined,
)
// Install before the boot's first worker scan can deliver a persisted push.
const attentionPush =
  process.env.PODIUM_CORE_TEST_ATTENTION_PUSH === '1'
    ? coreTestAttentionPush(
        startingServer.then(async (server) => ({
          store:
            server.permanent?.data.store ??
            (await server.database.workspace(SELF_HOSTED_WORKSPACE_ID)),
          registry: server.permanent?.live?.registry,
        })),
      )
    : undefined
const server = await startingServer
bindSlowWriteDatabase(server.database)
// THE PERMANENT LIVE COMPOSITION, in a core with the `machine` role (POD-8102). A core without
// it holds no registry: a helper built on one throws when a test asks it for something.
const live = server.permanent?.live
const onLive = <T extends object>(make: (registry: SessionRegistry) => T): T => {
  if (live) return make(live.registry)
  // A helper asked for here answers with an error, as a call or as a method, and never throws
  // inside a message handler (that would end the core).
  const absent = async (): Promise<never> => {
    throw new Error(`this core (${[...server.roles].join(',')}) holds no live composition`)
  }
  return new Proxy(absent, {
    apply: () => absent(),
    get: (_target, property) => (property === 'then' ? undefined : () => absent()),
  }) as unknown as T
}
// A worker-only core holds no composition at all: it reads the workspace's store directly.
// A core without a composition (worker only) writes as its background jobs do: through a store
// whose ledger is composed for it (`recordWritingStores`, the background worker's job store).
const store =
  server.permanent?.data.store ??
  (await testRecordWritingStores(server.database).store(SELF_HOSTED_WORKSPACE_ID))
// How many agent state changes this process's interaction service handled (POD-8108): the
// handler runs only where a state report is stored, in a process with the `machine` role.
let interactionStatesHandled = 0
const interactionService = server.permanent?.data.services.interactions
if (interactionService) {
  const handle = interactionService.onStateChanged.bind(interactionService)
  interactionService.onStateChanged = async (input) => {
    interactionStatesHandled++
    await handle(input)
  }
}
/**
 * THE CONVERSATION'S SERVER READERS (POD-9056), each as the server runs it: none asks the
 * machine, so each answers with the machine off and with it revoked.
 */
async function coreConversation(
  command: Extract<CoreSessionOp, { op: 'conversation' }>,
): Promise<unknown> {
  const sessionId = asSessionId(command.sessionId)
  if (command.action === 'append') {
    return await storeChatItems(store, sessionId, command.items as TranscriptItem[])
  }
  if (command.action === 'questionStored') {
    if (!interactionService) throw new Error('this process stores no state reports')
    await interactionService.onQuestionItemStored(sessionId, server.registry.live.answers)
    return await store.interactions.listOpen(sessionId)
  }
  if (command.action === 'tail') {
    // The switcher's own port: its hand-off reads this tail before it starts the new session.
    const switcher = server.registry.live.credentialSwitch as unknown as {
      deps: { sessions: { transcriptTail(id: SessionId, limit: number): Promise<unknown> } }
    }
    return await switcher.deps.sessions.transcriptTail(sessionId, command.limit)
  }
  return await server.registry.live.answers.deliver({
    sessionId,
    answer: command.answer,
    principal: inboxPrincipalFromCommand({ kind: 'system', job: 'core-test' } as CommandPrincipal),
  })
}
const queuedInput = onLive(coreTestQueuedInput)
// On the store, so a worker-only core answers too (POD-8471: delivery runs on lane `worker`).
const delivery = coreTestDelivery(store)
// THE SERVER'S OWN TOOL MOUNT, as a feature mounts it (POD-7901): the deployment's `/mcp` URL
// with the session's tool token, nothing when this process knows no URL.
if (process.env.PODIUM_CORE_TEST_SERVER_MOUNT === '1' && live) {
  server.registry.live.sessionToolMounts.register({
    source: 'test:server-mcp',
    mountName: 'podium',
    mount: async (context) =>
      context.serverMcpUrl
        ? {
            url: context.serverMcpUrl,
            headers: { authorization: `Bearer ${await context.sessionToolToken()}` },
          }
        : null,
  })
}
const gitWatch = live ? coreTestGitWatch(live.registry) : coreTestGitWatchOnStore(store)
let memoryRefresh: ReturnType<typeof coreTestMemoryRefresh> | undefined
const effectMode = process.env.PODIUM_CORE_TEST_EFFECTS
const effects =
  effectMode === undefined || !live
    ? undefined
    : await coreTestEffects(live.registry, effectMode === 'execute')
let dropWakeUps = false
let dropped = 0
// Gate the cross-process workspace wake-up SIGNALS (POD-7292): the local socket notice on
// SQLite, the NOTIFY on Postgres. The poll's wake-ups do not pass through `receive`, so a
// dropped signal still reaches a subscriber at the next poll (design 4.13).
const wakeUps = store.database.wakeUps
const receive = wakeUps.receive.bind(wakeUps)
wakeUps.receive = (workspaceId, signal) => {
  if (dropWakeUps) dropped++
  else receive(workspaceId, signal)
}
let stopWatching: (() => void) | undefined
// Which sessions message delivery re-checked (POD-7843). The relay's local refresh calls the
// service's method at call time, so wrapping the instance's method records every call.
const eligibilityChecked: string[] = []
const messagesService = live?.registry.services.messages
if (messagesService) {
  const onSessionsEligibilityChanged =
    messagesService.onSessionsEligibilityChanged.bind(messagesService)
  messagesService.onSessionsEligibilityChanged = async (changed) => {
    for (const { sessionId } of changed) eligibilityChecked.push(sessionId)
    await onSessionsEligibilityChanged(changed)
  }
}
// What this process's local refresh told a session listener since the test registered it: the
// ids, or `all` when the feed lost track (POD-7944).
const localRefreshTold: Array<readonly string[] | 'all'> = []
localRefreshOf(store).on(['session'], (change) => {
  localRefreshTold.push('all' in change ? 'all' : change.ids)
})

// The event loop's longest block while a test watches it (POD-7767's cost table).
let loopWatch: { timer: ReturnType<typeof setInterval>; maxMs: number } | undefined
process.on('message', (command: CoreTestCommand) => {
  if (command.type !== 'loopLag') return
  if (command.op === 'start') {
    if (loopWatch) clearInterval(loopWatch.timer)
    const watch = { maxMs: 0, timer: undefined as unknown as ReturnType<typeof setInterval> }
    let last = performance.now()
    watch.timer = setInterval(() => {
      const now = performance.now()
      watch.maxMs = Math.max(watch.maxMs, now - last - 5)
      last = now
    }, 5)
    loopWatch = watch
  }
  const maxMs = loopWatch?.maxMs ?? 0
  if (command.op === 'stop' && loopWatch) {
    clearInterval(loopWatch.timer)
    loopWatch = undefined
  }
  process.send?.({ type: 'loopLagDone', id: command.id, maxMs } satisfies CoreTestReply)
})

process.on('message', (command: CoreTestCommand) => {
  if (command.type !== 'syncChild') return
  const run = async (): Promise<CoreSyncChild> => {
    const child = server.syncChild
    if (child === undefined) throw new Error('this Core runs no Sync child')
    const component = child.status()
    if (!component.ready) return { component, version: null }
    const version = (await (await child.fetch('/version')).json()) as CoreSyncChild['version']
    const address = child.address()
    return { component, version, ...(address && 'unix' in address ? { address } : {}) }
  }
  void run().then(
    (value) =>
      process.send?.({ type: 'syncChildDone', id: command.id, value } satisfies CoreTestReply),
    (error: unknown) =>
      process.send?.({
        type: 'syncChildDone',
        id: command.id,
        error: String(error),
      } satisfies CoreTestReply),
  )
})

process.on('message', (command: CoreTestCommand) => {
  if (command.type === 'setWakeUpsDropped') {
    dropWakeUps = command.dropped
    process.send?.({
      type: 'wakeUpsDropped',
      id: command.id,
      count: dropped,
    } satisfies CoreTestReply)
    dropped = 0
  }
  if (command.type === 'machineCommand') {
    const run = async (): Promise<unknown> => {
      if (command.op === 'create') {
        const { command: input } = command
        return (
          await createMachineCommand(store, {
            id: input.id,
            machineId: asMachineId(input.machineId),
            kind: 'test.probe',
            partition: input.partition,
            body: input.body,
            ...(input.startBy !== undefined ? { startBy: input.startBy } : {}),
          })
        ).command
      }
      if (command.op === 'get') return await getMachineCommand(store, command.commandId)
      return await cancelMachineCommand(store, command.commandId)
    }
    void run().then(
      (value) =>
        process.send?.({
          type: 'machineCommandDone',
          id: command.id,
          value,
        } satisfies CoreTestReply),
      (error: unknown) =>
        process.send?.({
          type: 'machineCommandDone',
          id: command.id,
          error: error instanceof Error ? error.message : String(error),
        } satisfies CoreTestReply),
    )
  }
  if (command.type === 'session') {
    const run = async (): Promise<unknown> => {
      if (command.op === 'interactions') {
        return {
          open: await store.interactions.listOpen(asSessionId(command.sessionId)),
          handled: interactionStatesHandled,
        }
      }
      if (command.op === 'queuedWake') {
        if (command.action === 'state') return await queuedWakeState(server.registry)
        if (command.holdAfterCommit) {
          const enqueue = store.sync.enqueueMessage.bind(store.sync)
          store.sync.enqueueMessage = async (row) => {
            const inserted = await enqueue(row)
            if (row.id === QUEUED_WAKE_ROW) {
              // At the base this runs immediately after the insert's commit,
              // before its in-memory wake event. With the saved-wake port it
              // follows the OUTER commit, including the session.run command.
              afterCommit(() => {
                process.send?.({
                  type: 'sessionDone',
                  id: command.id,
                  value: 'committed',
                } satisfies CoreTestReply)
                process.kill(process.pid, 'SIGSTOP')
              }, 'test-queued-wake-committed')
            }
            return inserted
          }
        }
        await queueWake(server.registry)
        return null
      }
      if (command.op === 'queuedInput') return await queuedInput(command.input)
      if (command.op === 'delivery') return await delivery(command.input)
      if (command.op === 'lockMail') {
        const locks = server.registry.services.locks
        const input = { repoPath: '/core-test', name: command.name }
        const holder = {
          sessionId: asSessionId('system:core-lock-holder'),
          issueId: null,
          label: 'Core holder',
          workspace: null,
        }
        if (command.action === 'prepare') {
          const issue = await store.issues.getIssue(asIssueId(command.issueId))
          if (!issue?.machineId) throw new Error('lock mail fixture needs an issue machine')
          await store.repos.addRepo(input.repoPath, issue.machineId)
          await locks.acquire(holder, input)
          return await locks.acquire(
            {
              sessionId: asSessionId('system:core-lock-waiter'),
              issueId: asIssueId(command.issueId),
              label: 'Core waiter',
              workspace: null,
            },
            input,
          )
        }
        if (command.action === 'grant') {
          if (command.holdAfterCommit) {
            // Hold the first external effect after the real COMMIT. The parent
            // kills this process here, before any mail delivery can run.
            return await new Promise<never>((_resolve, reject) => {
              void store
                .transact(async () => {
                  afterCommit(async () => {
                    process.send?.({
                      type: 'sessionDone',
                      id: command.id,
                      value: 'committed',
                    } satisfies CoreTestReply)
                    // Stop synchronously: external effects are dispatched independently.
                    process.kill(process.pid, 'SIGSTOP')
                  }, 'test-lock-committed')
                  await locks.release(holder, input)
                })
                .catch(reject)
            })
          }
          return await locks.release(holder, input)
        }
        if (command.action === 'deliver') await runRegistryDeliveryJobs(server.registry, 'all')
        const issue = await store.issues.getIssue(asIssueId(command.issueId))
        const repoId = await store.repos.resolveRepoIdForPath(input.repoPath, issue?.machineId)
        return {
          lock: await store.locks.getLock(repoId, command.name),
          mails: await store.messages.listMessagesFor({ kind: 'issue', id: command.issueId }),
        }
      }
      if (command.op === 'create') {
        const { sessionId } = await server.registry.live.sessions.createSession({
          agentKind: command.agentKind as never,
          ...(command.issueId ? { issueId: asIssueId(command.issueId) } : {}),
          cwd: '/proj',
          machineId: asMachineId(command.machineId),
          ...(command.ownerUserId ? { ownerUserId: asUserId(command.ownerUserId) } : {}),
          ...(command.credentialId === null ? { credentialId: null } : {}),
        })
        return { sessionId }
      }
      if (command.op === 'reportCounters') return server.registry.machineReports.counters()
      if (command.op === 'pairingCode') {
        const owner = await store.users.earliestAdmin()
        if (!owner) throw new Error('the pairing fixture needs its administrator')
        const machines = server.registry.live.machines
        const ownerUserId = asUserId(owner.id)
        const generation = await machines.ownerAuthzGeneration(ownerUserId)
        return {
          code: await machines.mintPairingCode({
            ownerUserId,
            ...(generation === undefined ? {} : { ownerAuthzGeneration: generation }),
            podiumManaged: false,
          }),
        }
      }
      if (command.op === 'addRepo') {
        const composition = composedLedgerOf(store)
        if (!composition) throw new Error('the repository fixture needs the writing composition')
        await composition.writes.system('boot.reconcile').commit({
          write: async () =>
            await store.repos.addRepo(command.path, asMachineId(command.machineId)),
        })
        return null
      }
      if (command.op === 'stopAfterCwdCommit') {
        const reports = server.registry.live.sessions.machineReports as {
          cwd: typeof server.registry.live.sessions.machineReports.cwd
        }
        const cwd = reports.cwd.bind(reports)
        reports.cwd = async (machineId, body) => {
          const after = await cwd(machineId, body)
          afterCommit(() => {
            process.kill(process.pid, 'SIGSTOP')
          }, 'test-cwd-report-committed')
          return after
        }
        return null
      }
      if (command.op === 'eligibilityChecked') return [...eligibilityChecked]
      if (command.op === 'localRefreshTold') return [...localRefreshTold]
      if (command.op === 'conversation') return await coreConversation(command)
      if (command.op === 'toolToken') {
        return await server.registry.live.sessionToolTokens.tokenFor(asSessionId(command.sessionId))
      }
      if (command.op === 'toolTokenSession') {
        return (await server.registry.live.sessionToolTokens.sessionOf(command.token)) ?? null
      }
      if (command.op === 'effect') return (await store.effects.get(command.effectId)) ?? null
      if (command.op === 'worktreeIssue') {
        const machineId = asMachineId(command.machineId)
        const repoPath = `/repo-${command.slug}`
        await store.repos.addRepo(repoPath, machineId, `git@example.com:test/${command.slug}.git`)
        const { crud, reports } = server.registry.services.issues
        const writer = reports.store.serverWriter
        const issue = await crud.create(writer, {
          repoPath,
          title: `Worktree ${command.slug}`,
          startNow: false,
          machineId,
        })
        await crud.update(writer, issue.id, {
          worktreePath: `${repoPath}/.worktrees/issue-${command.slug}`,
          branch: `issue/${command.slug}`,
        })
        if (command.close) await crud.update(writer, issue.id, { stage: 'done' })
        return { issueId: issue.id }
      }
      if (command.op === 'setHibernation') {
        const owner = await store.users.earliestAdmin()
        if (!owner) throw new Error('Core fixture has no administrator')
        const settings = server.registry.services.settings
        const current = await settings.getSettings()
        await settings.setSettingsFor(asUserId(owner.id), {
          ...current,
          hibernation: { ...current.hibernation, ...command.patch },
        } as typeof current)
        return { revision: await store.settings.hibernationRevision() }
      }
      if (command.op === 'hibernate') {
        const sessionId = asSessionId(command.sessionId)
        const answer = await server.registry.live.sessions.hibernateSession({ sessionId })
        const machineId = (await store.sessions.getSession(sessionId))?.machineId
        const parks = machineId
          ? (await store.machineCommands.openOfKind(asMachineId(machineId), 'session.park'))
              .filter((open) => open.partition === `session:${sessionId}`)
              .map((open) => open.id)
          : []
        return { answer, parks }
      }
      if (command.op === 'messages') {
        const sessionId = command.sessionId as SessionId
        return {
          resident: server.registry.live.sessions.sessionById
            ? ((await server.registry.live.sessions.sessionById(sessionId))?.status ?? null)
            : null,
          ledger: (await store.messages.listLedger({ sessionId, limit: 20 })).map((row) => {
            const { body: _body, ...rest } = row as unknown as Record<string, unknown>
            return rest
          }),
          queued: (await store.sync.listQueuedMessages(sessionId)).length,
        }
      }
      if (command.op === 'newestRun') {
        return (
          (await store.machineCommands.newestOfKindInPartition(
            `session:${command.sessionId}`,
            'session.run',
          )) ?? null
        )
      }
      if (command.op === 'restart') {
        return await server.registry.live.issueSessionLifecycle.resurrectSession({
          sessionId: asSessionId(command.sessionId),
          replace: true,
        })
      }
      if (command.op === 'reconcile') {
        return await server.registry.live.sessionLifecycleController.reconcile(
          command.sessionId as SessionId,
        )
      }
      const sessionId = command.sessionId as SessionId
      const session = await server.registry.live.sessions.sessionById(sessionId)
      const lease = await store.observationCheckpoints.get(sessionId)
      const agentState = await agentStateNow(store, sessionId)
      return {
        status: session?.status,
        agentState: agentState ?? null,
        workingMsTotal: agentState?.workingMsTotal ?? null,
        lease: lease ?? null,
        // What a device's record reads (POD-7757): bound once the lease names its thread.
        conversationBound: (await store.observationCheckpoints.boundOf([sessionId])).has(sessionId),
        // The record's own word for it: absent once the conversation is bound.
        neverBound: session?.neverBound === true,
      }
    }
    void run().then(
      (value) =>
        process.send?.({ type: 'sessionDone', id: command.id, value } satisfies CoreTestReply),
      (error: unknown) =>
        process.send?.({
          type: 'sessionDone',
          id: command.id,
          error: error instanceof Error ? error.message : String(error),
        } satisfies CoreTestReply),
    )
  }
  if (command.type === 'workspace') {
    void runWorkspaceOp(server, command).then(
      (value) =>
        process.send?.({ type: 'workspaceDone', id: command.id, value } satisfies CoreTestReply),
      (error: unknown) =>
        process.send?.({
          type: 'workspaceDone',
          id: command.id,
          error: error instanceof Error ? error.message : String(error),
        } satisfies CoreTestReply),
    )
  }
  if (command.type === 'watchWakeUps') {
    stopWatching?.()
    stopWatching = wakeUps.subscribe(store.workspaceId, () =>
      process.send?.({ type: 'wakeUp', workspaceId: store.workspaceId } satisfies CoreTestReply),
    )
    process.send?.({ type: 'watchingWakeUps', id: command.id } satisfies CoreTestReply)
  }
})
process.on('message', (command: CoreTestCommand) => {
  if (command.type === 'changeTestSetting') {
    void (async () => {
      let result: string
      try {
        await writeTestSetting(store, TEST_MACHINE_SETTING, command.machineId, command.entry)
        const settings = server.registry.live.machineSettings
        if (!settings) throw new Error('the server has no machine settings service')
        result = await settings.changed('machine', command.machineId, TEST_MACHINE_SETTING)
      } catch (error) {
        result = `error: ${error instanceof Error ? error.message : String(error)}`
      }
      process.send?.({ type: 'testSettingChanged', id: command.id, result } satisfies CoreTestReply)
    })()
  }
  if (command.type === 'readTestSettingState') {
    void (async () => {
      const state = await store.machineSettingState.get({
        machineId: command.machineId as never,
        scope: 'machine',
        scopeId: command.machineId,
        key: TEST_MACHINE_SETTING,
      })
      process.send?.({
        type: 'testSettingState',
        id: command.id,
        state: state ?? null,
      } satisfies CoreTestReply)
    })()
  }
})
// Trim the change log below a seq (POD-7766: a cursor older than the kept log).
process.on('message', (command: CoreTestCommand) => {
  if (command.type !== 'pruneLog') return
  void (async () => {
    let deleted = 0
    for (;;) {
      const batch = await store.sync.pruneChangeBatch({ thresholdSeq: command.thresholdSeq }, 500)
      deleted += batch
      if (batch < 500) break
    }
    return deleted
  })().then(
    (deleted) =>
      process.send?.({ type: 'pruneLogDone', id: command.id, deleted } satisfies CoreTestReply),
    () =>
      process.send?.({ type: 'pruneLogDone', id: command.id, deleted: -1 } satisfies CoreTestReply),
  )
})

process.on('message', (command: CoreTestCommand) => {
  if (command.type !== 'sessionRow') return
  const run = async (): Promise<unknown> => {
    if (command.op === 'agentState') {
      const id = asSessionId(command.sessionId)
      const before = await store.sync.maxChangeSeq()
      await saveAgentState(store, id, command.state)
      store.database.wakeUps.publishSavedReadings(store.workspaceId, [
        savedReadingName('session.agentState', id),
      ])
      return (await store.sync.maxChangeSeq()) - before
    }
    if (command.op !== 'seed' && command.op !== 'read')
      return await coreSessionFollowUp(store, command)
    if (command.op === 'read') {
      const id = asSessionId(command.sessionId)
      const row = await store.sessions.getSession(id)
      return row ? { ...row, agentState: await agentStateNow(store, id) } : null
    }
    const owner = await store.users.earliestAdmin()
    if (!owner) throw new Error('Core fixture has no administrator')
    const { sessionId, machineId, status } = command.row
    await seedSessionRow(store, fixtureWriteScope(), {
      id: asSessionId(sessionId),
      ownerUserId: asUserId(command.row.ownerUserId ?? owner.id),
      agentKind: command.row.agentKind ?? 'claude-code',
      cwd: '/core-test',
      title: 'Core test session',
      name: null,
      originKind: 'spawn',
      conversationId: null,
      resumeKind: command.row.resume?.kind ?? null,
      resumeValue: command.row.resume?.value ?? null,
      status,
      exitCode: null,
      durableLabel: `podium-${sessionId}`,
      createdAt: '2026-12-01T00:00:00.000Z',
      finalActivityAt: '2026-12-01T00:00:00.000Z',
      lastResumedAt: null,
      archived: false,
      workState: null,
      machineId: asMachineId(machineId),
      ...(command.row.issueId ? { issueId: asIssueId(command.row.issueId) } : {}),
      ...(command.row.credentialId
        ? { credentialId: asCredentialId(command.row.credentialId) }
        : {}),
      ...(command.row.requestedDriverId
        ? { requestedDriverId: command.row.requestedDriverId }
        : {}),
    })
    if (command.row.agentState)
      await saveAgentState(store, asSessionId(sessionId), command.row.agentState)
    return null
  }
  void run().then(
    (value) =>
      process.send?.({ type: 'sessionRowDone', id: command.id, value } satisfies CoreTestReply),
    (error: unknown) =>
      process.send?.({
        type: 'sessionRowDone',
        id: command.id,
        error: error instanceof Error ? error.message : String(error),
      } satisfies CoreTestReply),
  )
})
process.on('message', (command: CoreTestCommand) => {
  if (command.type !== 'member') return
  const run = async (): Promise<unknown> => {
    if (command.op === 'rechecks') return server.registry.memberAccess.rechecks
    if (command.op === 'visibilityRechecks') return server.registry.memberAccess.visibilityRechecks
    if (command.op === 'vaultStatus') return (await store.vault.status()).state
    if (command.op === 'sealInstallSecrets') return await server.database.sealInstallSecrets()
    if (command.op === 'sealedSecretDigests') {
      const digest = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')
      const toolTokenKey = await store.secrets.sessionToolTokenKey()
      const identity = await server.database.installationIdentity()
      return {
        toolTokenKey: digest(toolTokenKey),
        installationKey: digest(identity.privateKey),
        sealed: {
          workspace: !(await store.secrets.hasPlaintext()),
          install: !(await server.database.installSecrets.hasPlaintext()),
        },
      }
    }
    if (command.op === 'credential') {
      const credential = await insertCredentialWithSecret(
        store,
        {
          id: newCredentialId(),
          ownerUserId: asUserId(command.memberId),
          label: 'Test credential',
          type: 'anthropic-api-key',
        },
        'FAKE-core-test-credential',
      )
      return { credentialId: credential.id }
    }
    if (command.op === 'credentialState') {
      const id = asCredentialId(command.credentialId)
      const latest = await store.credentials.latestSecret(id)
      return {
        record: await store.credentials.get(id),
        hasSecret: latest !== null,
        keyId: latest?.sealed.keyId,
        opens:
          latest !== null &&
          (await withSecret(store, id, async (value) =>
            value.equals(Buffer.from('FAKE-core-test-credential')),
          )),
      }
    }
    if (command.op === 'catchUpRemoved') {
      // POD-8449: the version is above any the fixture's identity has written, below the column's
      // integer bound, so the write applies once and a replay changes nothing.
      await applyMembership(store.users.memberRows, {
        memberId: command.memberId,
        version: 2_000_000_000,
        status: 'removed',
        role: 'member',
        accountId: null,
        profile: null,
        actor: { system: 'organisation' },
      })
      return null
    }
    if (command.op === 'connections') {
      return [...server.registry.clientGateway.registry.values()]
        .filter((conn) => conn.principal.user === command.memberId)
        .map(
          (conn) =>
            ({
              id: conn.id,
              role: conn.principal.role,
              authzGeneration: conn.authzGeneration ?? null,
            }) satisfies CoreMemberConnection,
        )
    }
    const admin = await store.users.earliestAdmin()
    if (!admin) throw new Error('Core fixture has no administrator')
    const actor = { memberId: admin.id }
    const { memberships } = server.identity
    if (command.op === 'shareCredential') {
      const id = asCredentialId(command.credentialId)
      const record = await store.credentials.get(id)
      if (!record) throw new Error('Core fixture credential is not there')
      await store.grants.upsert({
        resourceKind: 'credential',
        resourceId: id,
        grantee: command.memberId,
        verb: command.verb,
        owner: record.ownerUserId,
        visibility: 'secret',
        createdAt: new Date().toISOString(),
        actorKind: 'user',
        actorId: record.ownerUserId,
        onBehalfOf: record.ownerUserId,
      })
      return null
    }
    if (command.op === 'useMachine') {
      const owner = await store.machines.custodian(command.machineId)
      if (!owner) throw new Error('Core fixture machine has no custodian')
      await store.grants.upsert({
        resourceKind: 'machine',
        resourceId: command.machineId,
        grantee: command.memberId,
        verb: 'use',
        custody: false,
        owner,
        visibility: 'owned-compute',
        createdAt: new Date().toISOString(),
        actorKind: 'user',
        actorId: admin.id,
        onBehalfOf: admin.id,
      })
      return null
    }
    if (command.op === 'add') {
      // A placeholder address on the reserved example domain; nothing is mailed in a test.
      const email = `${command.name}@example.com`
      const { invitation } = await memberships.invite({ actor, role: command.role, email })
      const accepted = await memberships.accept({
        token: invitation.token,
        account: { kind: 'new', name: command.name, email, password: 'core-test-password' },
      })
      const cookie = cookieOf(
        await server.identity.core.deviceSignIns.create(
          accepted.accountId,
          { kind: 'browser' },
          'cookie',
          { scheme: 'https', sameMachine: false, clientAddress: '127.0.0.1' },
        ),
      )
      return { memberId: accepted.memberId, cookie }
    }
    if (command.op === 'setRole') {
      await memberships.setRole({ actor, memberId: command.memberId, role: command.role })
    } else if (command.op === 'disable') {
      await memberships.disable({ actor, memberId: command.memberId })
    } else if (command.op === 'enable') {
      await memberships.enable({ actor, memberId: command.memberId })
    } else {
      await memberships.remove({ actor, memberId: command.memberId })
    }
    return null
  }
  void run().then(
    (value) =>
      process.send?.({ type: 'memberDone', id: command.id, value } satisfies CoreTestReply),
    (error: unknown) =>
      process.send?.({
        type: 'memberDone',
        id: command.id,
        error: error instanceof Error ? error.message : String(error),
      } satisfies CoreTestReply),
  )
})
process.on('message', (command: CoreTestCommand) => {
  if (command.type !== 'mailMove') return
  const run = async (): Promise<unknown> => {
    if (command.op === 'seed') {
      const composition = composedLedgerOf(store)
      if (!composition) throw new Error('mail fixture needs the writing composition')
      await composition.writes.system('boot.reconcile').commit({
        write: async () =>
          await seedMailMove(store, asMachineId(command.machineId), command.inferred),
      })
      return null
    }
    if (command.op === 'move') {
      await applyMailMove(store, command.move)
      return null
    }
    if (command.op === 'deliver') {
      await runRegistryDeliveryJobs(server.registry, 'all')
      return null
    }
    if (command.op === 'attempts') return mailMoveAttempts
    const issue = await store.issues.getIssueLive(MAIL_MOVE_A)
    return {
      session: await store.sessions.getSession(MAIL_MOVE_SESSION),
      issue,
      // From the database, as the registry reads them: a worker core holds no registry.
      members: (
        await new SessionFactsReader(
          new Map(),
          new SessionRecords({ store, sessions: new Map() }),
        ).readByIssue(issue?.worktreePath ?? null, MAIL_MOVE_A)
      ).map((row) => row.sessionId),
      message: await store.messages.getMessage(MAIL_MOVE_MESSAGE),
    }
  }
  void run().then(
    (value) =>
      process.send?.({ type: 'mailMoveDone', id: command.id, value } satisfies CoreTestReply),
    (error: unknown) =>
      process.send?.({
        type: 'mailMoveDone',
        id: command.id,
        error: error instanceof Error ? error.message : String(error),
      } satisfies CoreTestReply),
  )
})

/** A data step's reach in this core: its request services and its own signed-in route. */
function effectOnceDataContext(): EffectOnceDataContext {
  const services = server.permanent?.data.services
  return {
    ...(services ? { services } : {}),
    ...(server.roles.has('api')
      ? {
          request: {
            url: `http://127.0.0.1:${server.port}`,
            headers: {
              'x-forwarded-proto': 'https',
              [WORKSPACE_ID_HEADER]: store.workspaceId,
              ...(cookie ? { cookie } : {}),
            },
          },
        }
      : {}),
  }
}

process.on('message', (command: CoreTestCommand) => {
  if (command.type !== 'effectOnce') return
  const run = async (): Promise<unknown> => {
    const scenario = EFFECT_ONCE_SCENARIOS[command.scenario]
    if (!scenario) throw new Error(`no effect-once scenario '${command.scenario}'`)
    if (scenario.data) {
      const context = effectOnceDataContext()
      if (command.op === 'seed') {
        await scenario.data.seed(store, { machineId: asMachineId(command.machineId) }, context)
        return null
      }
      if (command.op === 'trigger') return (await scenario.data.trigger(store, context)) ?? null
      return await scenario.data.count(store, context)
    }
    if (command.op === 'seed') {
      await scenario.seed(server.registry, { machineId: asMachineId(command.machineId) })
      return null
    }
    if (command.op === 'trigger') return (await scenario.trigger(server.registry)) ?? null
    return await scenario.count(server.registry)
  }
  void run().then(
    (value) =>
      process.send?.({ type: 'effectOnceDone', id: command.id, value } satisfies CoreTestReply),
    (error: unknown) =>
      process.send?.({
        type: 'effectOnceDone',
        id: command.id,
        error: error instanceof Error ? error.message : String(error),
      } satisfies CoreTestReply),
  )
})

process.on('message', (command: CoreTestCommand) => {
  if (command.type !== 'job') return
  const run = async (): Promise<unknown> => {
    if (command.op === 'recurringTimer') return await coreTestRecurringTimer(store, command.input)
    if (command.op === 'attentionPush') {
      if (!attentionPush) throw new Error('attention push observation is not enabled')
      return await attentionPush(command.input)
    }
    if (command.op === 'quotaHistory') {
      if (command.action === 'record') {
        const reset = command.resetsAtMs ?? Date.now()
        await store.quotaHistory.record(quotaSample(reset, { windowKey: String(reset) }), 900_000)
      }
      return await store.quotaHistory.countAll()
    }
    if (command.op === 'housekeeping') {
      if (command.action === 'seed-events')
        return await seedHousekeepingBacklog(store, command.rows ?? 1)
      if (command.action === 'remaining') return await housekeepingRemaining(store)
      if (command.action === 'seed-message')
        return await seedHousekeepingMessage(store, command.key ?? 'expiry', command.sessionId)
      if (command.action === 'seed-automation-machine') return await seedAutomationMachine(store)
      if (command.action === 'steward-event')
        return await seedStewardEvent(store, command.sessionId!)
      if (command.action === 'hold-job-finish') {
        // Keep this claim visible until the test kills the worker. A ctx.commit
        // transaction rolls back on the kill, while earlier commits survive.
        const jobs = store.database.jobs
        const finish = jobs.finish.bind(jobs)
        jobs.finish = async (hold, how) => {
          if (hold.kind === command.kind && hold.key === command.key)
            await new Promise<never>(() => {})
          return await finish(hold, how)
        }
        return
      }
      if (command.action === 'seed-automation')
        return await seedHousekeepingAutomation(
          store,
          command.key ?? 'due',
          command.due ?? Date.now(),
          command.sessionId,
        )
      if (command.action === 'automation-runs')
        return await store.automations.listRuns(asAutomationId(command.key ?? 'due'))
      return (await store.messages.getMessage(command.key ?? 'expiry'))?.deliveryStatus
    }
    if (command.op === 'schedule') {
      // A test may schedule by name through a serving process, which starts no runner.
      if (!jobKinds.get(command.kind)) {
        const { loadServerJobKinds } = await import('../modules/jobs/server-kinds')
        await loadServerJobKinds()
      }
      const kind = jobKinds.get(command.kind)
      if (!kind) throw new Error(`unknown job kind ${command.kind}`)
      return await scheduleJob(store.database, kind, {
        ...(command.install ? {} : { workspaceId: store.workspaceId }),
        key: command.key,
        payload: command.payload,
        ...(command.delayMs === undefined ? {} : { due: { delayMs: command.delayMs } }),
      })
    }
    if (command.op === 'row') {
      return (await store.database.jobs.get(store.workspaceId, command.kind, command.key)) ?? null
    }
    if (command.op === 'marks') {
      return (await store.database.jobs.ofKind('', TEST_MARK)).map((row) => row.key)
    }
    return server.jobs()
  }
  void run().then(
    (value) => process.send?.({ type: 'jobDone', id: command.id, value } satisfies CoreTestReply),
    (error: unknown) =>
      process.send?.({
        type: 'jobDone',
        id: command.id,
        error: error instanceof Error ? error.message : String(error),
      } satisfies CoreTestReply),
  )
})
process.on('message', (command: CoreTestCommand) => {
  if (command.type !== 'effect') return
  const run = async () => {
    if (effects === undefined) throw new Error('test effect support was not enabled')
    return await effects.run(command)
  }
  void run().then(
    (value) =>
      process.send?.({ type: 'effectDone', id: command.id, value } satisfies CoreTestReply),
    (error: unknown) =>
      process.send?.({
        type: 'effectDone',
        id: command.id,
        error: error instanceof Error ? error.message : String(error),
      } satisfies CoreTestReply),
  )
})
/** A core without a live composition answers no memory refresh op. */
const storeOnlyMemoryRefresh = {
  async run(op: CoreTestCommand & { type: 'memoryRefresh' }): Promise<unknown> {
    throw new Error(
      `memory refresh ${op.op} needs a live composition, which this core does not hold`,
    )
  },
} as unknown as Awaited<ReturnType<typeof coreTestMemoryRefresh>>
process.on('message', (command: CoreTestCommand) => {
  if (command.type !== 'memoryRefresh') return
  // A core without a live composition (worker only) answers the store reads alone (POD-8102).
  memoryRefresh ??= live
    ? coreTestMemoryRefresh(live.registry)
    : Promise.resolve(storeOnlyMemoryRefresh)
  void memoryRefresh
    .then(async (controls) => await controls.run(command))
    .then(
      (value) =>
        process.send?.({
          type: 'memoryRefreshDone',
          id: command.id,
          value,
        } satisfies CoreTestReply),
      (error: unknown) =>
        process.send?.({
          type: 'memoryRefreshDone',
          id: command.id,
          error: error instanceof Error ? error.message : String(error),
        } satisfies CoreTestReply),
    )
})
// The api-alone harness (POD-8185): settle, snapshots, the change log, its planted entry points.
const apiAlone = coreTestApiAlone({
  store,
  live,
  services: server.permanent?.data.services,
  executors: server.permanent?.data.effectExecutors,
  countLiveCompositions: () => server.hosts.live?.counts().loaded ?? 0,
})
process.on('message', (command: CoreTestCommand) => {
  if (command.type !== 'apiAlone') return
  void apiAlone(command).then(
    (value) =>
      process.send?.({ type: 'apiAloneDone', id: command.id, value } satisfies CoreTestReply),
    (error: unknown) =>
      process.send?.({
        type: 'apiAloneDone',
        id: command.id,
        error: error instanceof Error ? error.message : String(error),
      } satisfies CoreTestReply),
  )
})

let machineQueries: ReturnType<typeof coreTestMachineQueries> | undefined
process.on('message', (command: CoreTestCommand) => {
  if (command.type !== 'machineQueries') return
  // A core without the `machine` role asks through a service that holds no link (POD-8102).
  machineQueries ??= coreTestMachineQueries({
    store,
    registry: live?.registry,
    services: server.permanent?.data.services,
    queries:
      live?.registry.live.machineQueries ??
      machineQueriesWithoutLinks(store, server.machineQueryPipe),
  })
  void machineQueries(command).then(
    (value) =>
      process.send?.({ type: 'machineQueriesDone', id: command.id, value } satisfies CoreTestReply),
    (error: unknown) =>
      process.send?.({
        type: 'machineQueriesDone',
        id: command.id,
        error: error instanceof Error ? error.message : String(error),
      } satisfies CoreTestReply),
  )
})
let savedReadings: ReturnType<typeof coreTestSavedReadings> | undefined
process.on('message', (command: CoreTestCommand) => {
  if (command.type !== 'savedReadings') return
  savedReadings ??= coreTestSavedReadings(
    store,
    (id) => live?.registry.live.machines.linkedHere(id) ?? false,
  )
  void savedReadings(command).then(
    (value) =>
      process.send?.({ type: 'savedReadingsDone', id: command.id, value } satisfies CoreTestReply),
    (error: unknown) =>
      process.send?.({
        type: 'savedReadingsDone',
        id: command.id,
        error: error instanceof Error ? error.message : String(error),
      } satisfies CoreTestReply),
  )
})
process.on('message', (command: CoreTestCommand) => {
  if (command.type !== 'settings') return
  void coreTestSettings(store)(command).then(
    (value) =>
      process.send?.({ type: 'settingsDone', id: command.id, value } satisfies CoreTestReply),
    (error: unknown) =>
      process.send?.({
        type: 'settingsDone',
        id: command.id,
        error: error instanceof Error ? error.message : String(error),
      } satisfies CoreTestReply),
  )
})
let machineReports: ReturnType<typeof coreTestMachineReports> | undefined
process.on('message', (command: CoreTestCommand) => {
  if (command.type !== 'machineReports') return
  machineReports ??= live
    ? coreTestMachineReports(live.registry)
    : async () => {
        throw new Error('machine reports need a live composition, which this core does not hold')
      }
  void machineReports(command).then(
    (value) =>
      process.send?.({ type: 'machineReportsDone', id: command.id, value } satisfies CoreTestReply),
    (error: unknown) =>
      process.send?.({
        type: 'machineReportsDone',
        id: command.id,
        error: error instanceof Error ? error.message : String(error),
      } satisfies CoreTestReply),
  )
})
process.once('SIGTERM', () => {
  globalThis
    .setTimeout(() => {
      console.error(
        `delivery still going 3 s into the stop (${stopStage}): ${[...deliveryInFlight.values()].join('; ')}`,
      )
    }, 3_000)
    .unref()
  void (async () => {
    stopStage = 'effects'
    await effects?.close()
    stopStage = 'memory refresh'
    ;(await memoryRefresh)?.close()
    stopStage = 'server'
    await server.close()
    await sharedIdentity?.close()
  })().then(
    () => process.exit(0),
    (error: unknown) => {
      console.error(error)
      process.exit(1)
    },
  )
})

// The cluster's sign-in when an earlier core made it; this core then makes none of its own.
let cookie: string | undefined = process.env.PODIUM_CORE_TEST_COOKIE || undefined
// Only a core with the `api` role holds an identity to sign in with (POD-8102).
if (process.env.PODIUM_CORE_TEST_SIGN_IN === '1' && server.permanent?.data !== undefined) {
  const firstAdmin = await store.users.earliestAdmin()
  if (!firstAdmin?.accountId) throw new Error('Core fixture administrator has no account')
  cookie = cookieOf(
    await server.identity.core.deviceSignIns.create(
      firstAdmin.accountId,
      { kind: 'browser' },
      'cookie',
      { scheme: 'https', sameMachine: false, clientAddress: '127.0.0.1' },
    ),
  )
}

// Server boot schedules its real threads off the listen path. Expose the route
// only after both workers are running so tests can immediately exercise them. A process
// without the `api` role (POD-7288: a `worker`-only writer) runs neither the sync worker
// nor the routes that report them.
const servesApi = server.roles.has('api')
while (servesApi && server.syncWorker()?.state() !== 'running') await setTimeout(25)
process.send({
  type: 'ready',
  port: server.port,
  workspaceId: store.workspaceId,
  ...(cookie ? { cookie } : {}),
} satisfies CoreTestReply)

process.on('message', (command: CoreTestCommand) => {
  if (command.type !== 'gitWatch') return
  void gitWatch(command).then(
    (value) =>
      process.send?.({ type: 'gitWatchDone', id: command.id, value } satisfies CoreTestReply),
    (error: unknown) =>
      process.send?.({
        type: 'gitWatchDone',
        id: command.id,
        error: error instanceof Error ? error.message : String(error),
      } satisfies CoreTestReply),
  )
})
