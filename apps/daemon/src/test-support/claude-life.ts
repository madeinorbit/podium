/**
 * One daemon life of a stream Claude session, over the real podium-host: what a
 * test starts, stops in order as an update does, and starts again (POD-9262).
 * The state dir outlives the lives; everything else is new in each.
 */
import { join } from 'node:path'
import { type HarnessContext, manifestFor } from '@podium/harness'
import {
  type ClaudeEngineJournalEntry,
  claudeEngineFacts,
  claudeEngineProcessKey,
  createClaudeEngineHost,
  createClaudeSdkSessionRuntime,
  type RuntimeEvent,
} from '@podium/harness/driver/host'
import { testEngineTerms } from '@podium/harness/driver/testing'
import type { SessionId } from '@podium/model'
import { createDurableProcess } from '@podium/process/durable'
import { openSessionRecordStore } from '../db'
import { closeTestReportStore, testReportStore } from '../fixtures/report-store'
import { stageRuntimeAttachment } from '../runtime/attachment-staging'
import { engineEnvBuilder } from '../runtime/host'
import { SERVER_GRACEFUL_EXIT_MS } from '../runtime/server-teardown-budget'
import { driverSlotsOver } from '../session/driver-slots'
import { createSessionEngineScope } from '../session/engines'
import { SessionRegistry } from '../session/registry'
import { testSessions } from '../session/testing'

const facts = claudeEngineFacts(manifestFor('claude-code')!)

export const claudeLabel = (sessionId: SessionId): string =>
  claudeEngineProcessKey(facts, sessionId)

export function claudeLife(stateDir: string, context: HarnessContext) {
  const store = testReportStore(join(stateDir, 'runtime'))
  const engines = createSessionEngineScope(createDurableProcess(), {
    sessions: new SessionRegistry(),
    records: openSessionRecordStore(store.db),
  })
  const engine = createClaudeEngineHost({
    facts,
    engines: engines.ownerFor<ClaudeEngineJournalEntry>(facts.journalNamespace),
    supervision: engines,
    buildEnv: engineEnvBuilder(() => ({})),
    gracefulExitMs: SERVER_GRACEFUL_EXIT_MS,
    ...testEngineTerms(),
    harnessContextFor: async () => context,
    // Registers the boundary hooks, so the CLI asks this daemon at each prompt.
    boundaryContextSource: async () => ({ ok: false }),
  })
  const runtime = createClaudeSdkSessionRuntime({
    stageAttachment: stageRuntimeAttachment,
    driverSlots: driverSlotsOver(testSessions()),
    send: () => {},
    emitBind: () => {},
    sessionReady: () => {},
    traceRuntimeEvent: () => {},
    startMailContinuation: () => () => {},
    facts,
    engine,
    transcript: {
      readHistory: async () => ({ items: [], hasMore: false }),
      archiveTranscript: async () => {
        throw new Error('no archive in this rig')
      },
      expectedPath: () => '/nonexistent/session.jsonl',
      readFileBytes: async () => new Uint8Array(),
    },
  })
  return {
    runtime,
    /** Everything the session reports in this life. */
    collect(handle: { events(from: 'bootstrap'): AsyncIterable<RuntimeEvent> }): RuntimeEvent[] {
      const events: RuntimeEvent[] = []
      void (async () => {
        try {
          for await (const event of handle.events('bootstrap')) events.push(event)
        } catch {
          // The stream ends with the session.
        }
      })()
      return events
    },
    /** The daemon stops in order, as it does for every update. */
    stop(): void {
      runtime.dispose()
      closeTestReportStore(store)
    },
  }
}
