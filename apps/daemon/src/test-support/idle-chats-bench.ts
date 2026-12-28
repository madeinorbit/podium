/**
 * WHAT IDLE CLAUDE SESSIONS COST THE DAEMON'S LOOP (POD-9290).
 *
 * Adopts chats the way a restarted daemon does, over the real Claude driver, the real transcript
 * locator and a real `projects` folder, and measures with the daemon's own loop accounting. The
 * defaults are the shape of the machine the bug was found on: 456 project folders, 29 chats with
 * their file, 25 whose file Claude Code deleted after its 30 days, 4 chats being written to.
 *
 *   bun --conditions=@podium/source apps/daemon/src/test-support/idle-chats-bench.ts \
 *     [--terminals 3] [--missing 25] [--present 29] [--busy 4] [--folders 456] [--seconds 40]
 *
 * `--terminals`: terminal sessions of Claude whose transcript is gone, held through two daemon
 * restarts by the real session observers over a real daemon database.
 *
 * Prints one JSON line. Compare two builds on the same quiet machine; the numbers of one run on
 * its own say little.
 */
import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { agentStateProviderFor, claudeProjectSlug, claudeTranscriptSegmentId } from '@podium/harness'
import { createClaudeSdkSessionRuntime } from '@podium/harness/driver/host'
import {
  createMemoryAttachmentStager,
  createMemoryDriverSlots,
  testEngineTerms,
  testHarnessContext,
} from '@podium/harness/driver/testing'
import type { SessionId } from '@podium/model'
import type { SessionObservationCheckpointV1 } from '@podium/protocol'
import { startLoopAccounting } from '@podium/runtime/loop-accounting'
import { openObservationCheckpointStore } from '../db'
import { closeTestReportStore, testReportStore } from '../fixtures/report-store'
import { transcriptExpectedAt, transcriptForExport } from '../handoff-package'
import { createSessionObservers } from '../session-observers'

const { values } = parseArgs({
  options: {
    terminals: { type: 'string', default: '3' },
    missing: { type: 'string', default: '25' },
    present: { type: 'string', default: '29' },
    busy: { type: 'string', default: '4' },
    folders: { type: 'string', default: '456' },
    seconds: { type: 'string', default: '40' },
  },
})
const count = (name: keyof typeof values): number => Number(values[name])
/** Adoption itself, and the few looks a new watch makes, are not what is measured. */
const WARM_UP_MS = 15_000

const home = mkdtempSync(join(tmpdir(), 'idle-chats-bench-'))
const workdir = '/work/project-0'
const projects = join(home, '.claude', 'projects')
for (let folder = 0; folder < count('folders'); folder++)
  mkdirSync(join(projects, claudeProjectSlug(`/work/project-${folder}`)), { recursive: true })

const line = (): string =>
  `${JSON.stringify({
    type: 'assistant',
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
    message: { id: randomUUID(), role: 'assistant', content: [{ type: 'text', text: 'word '.repeat(80) }] },
  })}\n`

const chats = new Map<SessionId, string>()
const files: string[] = []
for (let at = 0; at < count('present') + count('missing'); at++) {
  const native = randomUUID()
  chats.set(randomUUID() as SessionId, native)
  if (at >= count('present')) continue
  const file = join(projects, claudeProjectSlug(workdir), `${native}.jsonl`)
  writeFileSync(file, line().repeat(200))
  files.push(file)
}

let located = 0
let events = 0
const terms = testEngineTerms()
const runtime = createClaudeSdkSessionRuntime({
  stageAttachment: createMemoryAttachmentStager(),
  driverSlots: createMemoryDriverSlots(),
  send: () => {
    events += 1
  },
  sessionFacts: { model: () => {}, mode: () => {}, title: () => {} },
  emitBind: () => {},
  sessionReady: () => {},
  traceRuntimeEvent: () => {},
  startMailContinuation: () => () => {},
  facts: {
    harnessKind: 'claude-code',
    command: 'claude',
    stripEnv: [],
    scopeToken: 'cl',
    journalNamespace: 'claude-engines',
    attachKind: 'claude-code',
  },
  engine: {
    ...terms,
    harnessContextFor: async () => testHarnessContext({ kind: 'claude-code' }),
    bindings: {
      recorded: (sessionId: SessionId) => {
        const native = chats.get(sessionId)
        return native
          ? {
              sessionId,
              claudeSessionId: native,
              workdir,
              process: { key: `podium-cl-${sessionId}` },
              bindingVersion: 1,
            }
          : undefined
      },
      bound: () => {},
      released: () => {},
    },
    startTurn: () => {
      throw new Error('the bench starts no turn')
    },
    stopEngine: async () => {},
    releaseEngines: () => {},
  },
  transcript: {
    readHistory: async () => ({ items: [], hasMore: false }),
    archiveTranscript: (input) => {
      located += 1
      return transcriptForExport({ ...input, home })
    },
    expectedPath: (input) => transcriptExpectedAt({ ...input, home }),
    readFileBytes: async (path) => new Uint8Array(await readFile(path)),
  },
} as Parameters<typeof createClaudeSdkSessionRuntime>[0])

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
/** How often the main thread was put on a CPU: once per wake-up of the loop. */
const loopRuns = (): number =>
  Number(readFileSync(`/proc/self/task/${process.pid}/schedstat`, 'utf8').trim().split(/\s+/)[2])

for (const sessionId of chats.keys()) await runtime.adoptFromJournal(sessionId)

const storeDir = mkdtempSync(join(tmpdir(), 'idle-chats-bench-store-'))
const reports = testReportStore(storeDir)
const checkpoints = openObservationCheckpointStore(reports.db, reports)
const terminals = Array.from({ length: count('terminals') }, () => ({
  sessionId: randomUUID() as SessionId,
  native: randomUUID() as string,
}))
/** What the daemon stored while the transcript was there: a turn that ended long ago. */
function storedState({ sessionId, native }: (typeof terminals)[number]) {
  const at = '2026-11-20T00:00:00.000Z'
  const path = join(projects, claudeProjectSlug(workdir), `${native}.jsonl`)
  const cursor = {
    segmentId: claudeTranscriptSegmentId(native, { path, device: '2049', inode: '1' }),
    components: { transcript: 5_000, hook: 40 },
  }
  return {
    schemaVersion: 1,
    podiumSessionId: sessionId,
    provider: 'claude-code',
    providerSessionId: native,
    bindingVersion: 1,
    lifecycleObservationGeneration: 1,
    providerCursor: cursor,
    bootstrapCursor: null,
    lastAcceptedLiveCursor: cursor,
    turnEpoch: 3,
    providerTurnId: null,
    providerPromptId: null,
    turnState: {
      phase: 'idle',
      since: at,
      workingMsTotal: 0,
      nativeSubagentCount: 0,
      idle: { kind: 'done' },
    },
    terminalFence: { turnEpoch: 3, transitionId: 'last', verdict: 'done', providerCursor: cursor },
    providerAt: null,
    acceptedAt: at,
    lastLiveReceiptAt: at,
    lastTransitionId: 'last',
    acceptedTransitionIds: ['last'],
  } as unknown as SessionObservationCheckpointV1
}
let observations = 0
/** One daemon life over the stored state: it takes the terminal sessions up again. */
function daemonLife(generation: number) {
  const observers = createSessionObservers({
    checkpoints,
    send: () => {},
    onObservation: () => {
      observations += 1
    },
    onTranscriptDirty: () => {},
    cwdTracker: { onHookCwd: async () => {} },
    homeDir: home,
  } as unknown as Parameters<typeof createSessionObservers>[0])
  for (const { sessionId, native } of terminals)
    observers.initSessionObservers(
      {
        type: 'reattach',
        sessionId,
        durableLabel: `podium-${sessionId}`,
        agentKind: 'claude-code',
        cwd: workdir,
        lastKnownGeometry: { cols: 80, rows: 24 },
        resume: { kind: 'claude-session', value: native },
        observationGeneration: generation,
        observationBindingVersion: 1,
      },
      { onFrame: () => () => {} } as never,
      agentStateProviderFor('claude-code')!,
      { seedOnFrame: false },
    )
  return observers
}
for (const terminal of terminals) {
  const checkpoint = storedState(terminal)
  checkpoints.fence({
    sessionId: terminal.sessionId,
    provider: 'claude-code',
    providerSessionId: terminal.native,
    bindingVersion: 1,
    observerGeneration: 1,
    checkpoint,
  })
}
const first = daemonLife(2)
// A first hook, as a session gets one sooner or later.
for (const { sessionId, native } of terminals)
  first.onHookPayload(sessionId, {
    hook_event_name: 'SessionStart',
    session_id: native,
    transcript_path: join(projects, claudeProjectSlug(workdir), `${native}.jsonl`),
    cwd: workdir,
  })
await new Promise((resolve) => setTimeout(resolve, 2_000))
for (const { sessionId } of terminals) first.clearSession(sessionId)
const second = daemonLife(3)
for (const { sessionId, native } of terminals)
  second.onHookPayload(sessionId, {
    hook_event_name: 'SessionStart',
    session_id: native,
    transcript_path: join(projects, claudeProjectSlug(workdir), `${native}.jsonl`),
    cwd: workdir,
  })
const writer = setInterval(() => {
  for (const file of files.slice(0, count('busy'))) appendFileSync(file, line())
}, 100)
await sleep(WARM_UP_MS)

const accounting = startLoopAccounting({ component: 'daemon', level: 'accounting' })
const before = { runs: loopRuns(), cpu: process.cpuUsage(), at: performance.now(), located, events, observations }
await sleep(count('seconds') * 1000 + 100)
const seconds = (performance.now() - before.at) / 1000
const cpu = process.cpuUsage(before.cpu)
const { windows } = accounting.snapshot()
const per = (sum: number, unit = seconds): number => Math.round((sum / unit) * 10) / 10
console.log(
  JSON.stringify({
    chats: { present: count('present'), missing: count('missing'), busy: count('busy') },
    terminals: terminals.length,
    folders: count('folders'),
    seconds: Math.round(seconds),
    utilizationPct: per(
      windows.reduce((sum, window) => sum + (window.utilizationPct ?? 0), 0),
      windows.length,
    ),
    processCpuPct: per((cpu.user + cpu.system) / 1e4),
    loopRunsPerSec: per(loopRuns() - before.runs),
    looksPerSec: per(located - before.located),
    startOversPerSec: per(observations - before.observations),
    eventsPerSec: per(events - before.events),
    stallsPerMin: per(windows.reduce((sum, window) => sum + window.stalls, 0) * 60),
    loopDelayMs: accounting.delaySnapshot(),
  }),
)
clearInterval(writer)
accounting.stop()
runtime.dispose()
for (const { sessionId } of terminals) second.clearSession(sessionId)
closeTestReportStore(reports)
rmSync(storeDir, { recursive: true, force: true })
rmSync(home, { recursive: true, force: true })
process.exit(0)
