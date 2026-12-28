/**
 * Generation-1 daemon for the POD-4433 restart test.
 *
 * Launches one engine per server family under the real podium-host, drives
 * each to a live session (codex holds an OPEN turn), prints one READY line per
 * engine, then idles until it is SIGKILLed — the REAL daemon restart the issue
 * demands, not an in-process re-creation. Sockets close with the process, so
 * the writer lease frees exactly the way production frees it.
 *
 * Run by `server-host-survival.integration.test.ts` as
 * `<bun> --conditions=@podium/source <this file>` with GEN1_* env set.
 */
import {
  claudeEngineFacts,
  codexEngineFacts,
  createClaudeEngineHost,
  createClaudeSdkSessionRuntime,
  createCodexEngineHost,
  createCodexRuntime,
  createGrokAcpRuntime,
  createGrokEngineHost,
  createOpencodeEngineHost,
  createOpencodeRuntime,
  grokEngineFacts,
  opencodeFlavor,
  type ClaudeEngineJournalEntry,
  type CodexJournalEntry,
  type GrokAcpJournalEntry,
  type OpencodeJournalEntry,
} from '@podium/harness/driver/host'
import { createDurableProcess } from '@podium/process/durable'
import { manifestFor } from '@podium/harness'
import type { SessionId } from '@podium/model'
import { serverFamilyLaunch, testEngineTerms, testSessionTerms } from '@podium/harness/driver/testing'
import { stageRuntimeAttachment } from '../runtime/attachment-staging.js'
import {
  engineEnvBuilder,
  dialEngineSocket,
  engineSocketRoot,
} from '../runtime/host.js'
import { testSessionRecords } from '../fixtures/report-store.js'
import { createSessionEngineScope } from '../session/engines.js'
import { SERVER_GRACEFUL_EXIT_MS } from '../runtime/server-teardown-budget.js'
import {
  codexAppServerVersionProbe,
  grokAcpVersionProbe,
  opencodeVersionProbe,
} from '../runtime/version-probe.js'
import { rigCommandEnv, stubHarnessContext } from './stub-harness-context.js'
import { driverSlotsOver } from '../session/driver-slots.js'
import { testSessions } from '../session/testing.js'
import { SessionRegistry } from '../session/registry.js'

const root = process.env.GEN1_ROOT as string
const workdir = `${root}/work`
const noResources = () => undefined
const durable = createDurableProcess()
// Gen1 launches through the session layer's engine hold, exactly as the
// daemon wires it.
// The engine bindings go to the daemon database under the state folder, where generation 2
// opens it again (POD-7709).
const sessionEngines = createSessionEngineScope(durable, {
  sessions: new SessionRegistry(),
  socketRoot: engineSocketRoot,
  records: testSessionRecords(`${root}/state/runtime`),
})

const ready = (engine: string, binding: unknown): void => {
  process.stdout.write(`READY ${engine} ${JSON.stringify(binding)}\n`)
}

// Each session's pinned installation is the rig's stub (POD-6546): engines
// launch the context's executable, never a name looked up on PATH.
const contexts = {
  codex: stubHarnessContext('codex', `${root}/bin/codex`),
  opencode: stubHarnessContext('opencode', `${root}/bin/opencode`),
  grok: stubHarnessContext('grok', `${root}/bin/grok`),
  'claude-code': stubHarnessContext('claude-code', `${root}/bin/claude`),
}

const codexFacts = codexEngineFacts(manifestFor('codex')!)
const grokFacts = grokEngineFacts(manifestFor('grok')!)
const claudeFacts = claudeEngineFacts(manifestFor('claude-code')!)
const flavor = opencodeFlavor(manifestFor('opencode')!)

const codexHost = createCodexEngineHost({
  facts: codexFacts,
  engines: sessionEngines.ownerFor<CodexJournalEntry>(codexFacts.journalNamespace),
  supervision: sessionEngines,
  stageAttachment: stageRuntimeAttachment,
  resources: noResources,
  buildEnv: engineEnvBuilder(() => ({})),
  gracefulExitMs: SERVER_GRACEFUL_EXIT_MS,
  checkVersion: (installation) =>
    codexAppServerVersionProbe(installation, { env: rigCommandEnv() }),
  ...testEngineTerms(),
  harnessContextFor: async () => contexts.codex,
  dialSocket: sessionEngines.dialerFor(dialEngineSocket),
})
const codexRuntime = createCodexRuntime(codexHost, driverSlotsOver(testSessions()))
const codexHandle = await codexRuntime.driver.create({
  harness: 'codex',
  ...testSessionTerms(),
  harnessContext: contexts.codex,
  selection: {
    auth: 'subscription',
    platform: 'linux',
    available: ['codex-app-server'],
    preference: 'codex-app-server',
  },
  workdir,
  model: {},
  instructions: { supported: false, reason: 'survival probe' },
  mcpServers: { supported: false, reason: 'survival probe' },
})
// The in-flight turn: accepted by the stub engine, held open until generation
// 2 drops the COMPLETE file. Abandoning it is what the old code did.
await codexHandle.send({ text: 'survive this' }, { origin: 'human', delivery: 'when-ready' })
ready('codex', codexHandle.binding)

const opencodeHost = createOpencodeEngineHost({
  flavor,
  engines: sessionEngines.ownerFor<OpencodeJournalEntry>(flavor.journalNamespace),
  supervision: sessionEngines,
  stageAttachment: stageRuntimeAttachment,
  resources: noResources,
  buildEnv: engineEnvBuilder(() => ({})),
  gracefulExitMs: SERVER_GRACEFUL_EXIT_MS,
  checkVersion: (installation) =>
    opencodeVersionProbe(installation, { env: rigCommandEnv() }).then((v) =>
      v.drivable ? null : v.diagnostic,
    ),
  ...testEngineTerms(),
  harnessContextFor: async () => contexts.opencode,
})
const opencodeRuntime = createOpencodeRuntime(opencodeHost, driverSlotsOver(testSessions()))
const opencodeHandle = await opencodeRuntime.driver.create({
  harness: 'opencode',
  ...testSessionTerms(),
  harnessContext: contexts.opencode,
  selection: {
    auth: 'api-key',
    platform: 'linux',
    available: ['opencode-server'],
    preference: 'opencode-server',
  },
  workdir,
  model: {},
  instructions: { supported: false, reason: 'survival probe' },
  mcpServers: { supported: false, reason: 'survival probe' },
})
ready('opencode', opencodeHandle.binding)

const grokHost = createGrokEngineHost({
  facts: grokFacts,
  engines: sessionEngines.ownerFor<GrokAcpJournalEntry>(grokFacts.journalNamespace),
  supervision: sessionEngines,
  resources: noResources,
  buildEnv: engineEnvBuilder(() => ({})),
  gracefulExitMs: SERVER_GRACEFUL_EXIT_MS,
  checkVersion: (installation) => grokAcpVersionProbe(installation, { env: rigCommandEnv() }),
  ...testEngineTerms(),
  harnessContextFor: async () => contexts.grok,
})
const grokRuntime = createGrokAcpRuntime({ ...grokHost, stageAttachment: stageRuntimeAttachment }, driverSlotsOver(testSessions()))
const grokHandle = await grokRuntime.driver.create({
  harness: 'grok',
  ...testSessionTerms(),
  harnessContext: contexts.grok,
  selection: {
    auth: 'subscription',
    platform: 'linux',
    available: ['grok-acp'],
    preference: 'grok-acp',
  },
  workdir,
  model: {},
  instructions: { supported: false, reason: 'survival probe' },
  mcpServers: { supported: false, reason: 'survival probe' },
})
ready('grok', grokHandle.binding)

// CLAUDE: one stream engine under the host, holding an OPEN turn until
// generation 2 drops the COMPLETE file. The launch returns once the turn is
// accepted; the journal entry (engine bound, pid known) is what READY waits
// for, so generation 2 never adopts a label with nothing behind it.
const claudeEngine = createClaudeEngineHost({
  facts: claudeFacts,
  engines: sessionEngines.ownerFor<ClaudeEngineJournalEntry>(claudeFacts.journalNamespace),
  supervision: sessionEngines,
  buildEnv: engineEnvBuilder(() => ({})),
  gracefulExitMs: SERVER_GRACEFUL_EXIT_MS,
  ...testEngineTerms(),
  harnessContextFor: async () => contexts['claude-code'],
})
const claudeRuntime = createClaudeSdkSessionRuntime({ stageAttachment: stageRuntimeAttachment, driverSlots: driverSlotsOver(testSessions()),
  send: () => {},
  emitBind: () => {},
  sessionReady: () => {},
  traceRuntimeEvent: () => {},
  startMailContinuation: () => () => {},
  facts: claudeFacts,
  engine: claudeEngine,
  transcript: {
    readHistory: async () => ({ items: [], hasMore: false }),
    archiveTranscript: async () => {
      throw new Error('no archive in the survival probe')
    },
    expectedPath: () => '/nonexistent/session.jsonl',
    readFileBytes: async () => new Uint8Array(),
  },
})
const claudeHandle = await claudeRuntime.launch(
  serverFamilyLaunch({
    harness: 'claude-code',
    harnessContext: contexts['claude-code'],
    sessionId: 'claude-surv-1' as SessionId,
    cwd: workdir,
    initialPrompt: 'survive this',
  }),
)
const claudeReadySince = Date.now()
let claudeEntry = claudeEngine.bindings.recorded('claude-surv-1' as SessionId)
while (!claudeEntry?.process.pid) {
  if (Date.now() - claudeReadySince > 60_000) throw new Error('claude engine never bound')
  await new Promise<void>((resolve) => setTimeout(resolve, 100))
  claudeEntry = claudeEngine.bindings.recorded('claude-surv-1' as SessionId)
}
// The READY line carries the ENGINE identity (journal process key + pid,
// written once the engine binds): generation 2 adopts by journal and must
// prove the SAME child serves it.
ready('claude', { ...claudeHandle.binding, process: claudeEntry.process })

// Idle until the test kills us. The engines belong to podium-host, not to us.
await new Promise(() => {})
