import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  acceptAgentObservation,
  agentStateProviderFor,
  captureClaudeTranscript,
  claudePromptHookFingerprint,
  claudeTranscriptSegmentId,
  type ObservedAgentState,
} from '@podium/harness'
import { asSessionId } from '@podium/model'
import type { AgentObservation, SessionObservationCheckpointV1 } from '@podium/protocol'
import { describe, expect, it, vi } from 'vitest'
import { openObservationCheckpointStore } from './db'
import { closeTestReportStore, testReportStore } from './fixtures/report-store'
import { createSessionObservers } from './session-observers'

const at = '2026-10-30T14:30:56.211Z'
/** A checkpoint's turn state as the machine stores it: with its observation (POD-8052). */
const observedTurnState = (state: ObservedAgentState): ObservedAgentState => state
const record = (value: unknown) => `${JSON.stringify(value)}\n`
const prompt = (content: string, promptId?: string) =>
  record({
    type: 'user',
    timestamp: at,
    ...(promptId ? { promptId } : {}),
    message: { role: 'user', content },
  })
const command = record({
  type: 'assistant',
  timestamp: at,
  message: {
    role: 'assistant',
    stop_reason: 'tool_use',
    content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'sleep 100' } }],
  },
})
const finished = record({
  type: 'assistant',
  timestamp: at,
  message: {
    role: 'assistant',
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: 'Done.' }],
  },
})

const SCENARIOS = [
  'idle',
  'working',
  'waiting',
  'compacting_working',
  'compacting_waiting',
  'late_prompt_compacting',
  'tool_use',
  'tool_result',
  'question',
  'error',
  'lost_stop',
  'interrupt',
  'next_prompt',
  'waiting_tool_use',
  'late_prompt_tool_use',
  'next_prompt_tool_use',
  'resumed_tool_use',
] as const
/** What Claude can have written while no daemon looked, without a compaction. */
const WITHOUT_SUMMARY = [
  'tool_use',
  'tool_result',
  'question',
  'error',
  'lost_stop',
  'interrupt',
  'waiting_tool_use',
  'late_prompt_tool_use',
  'next_prompt_tool_use',
  'resumed_tool_use',
]

describe('Claude rebuild after a restart [POD-2275, POD-9469]', () => {
  for (const summaryBytes of [0, 200, 150_000]) {
    it.each(
      SCENARIOS.filter((scenario) =>
        summaryBytes === 0
          ? WITHOUT_SUMMARY.includes(scenario)
          : scenario !== 'waiting_tool_use' && scenario !== 'resumed_tool_use',
      ),
    )(`rebuilds %s across a ${summaryBytes}-byte compaction summary`, async (scenario) => {
      const dir = await mkdtemp(join(tmpdir(), 'podium-compaction-rebuild-'))
      const path = join(dir, 'claude-1.jsonl')
      const sessionId = asSessionId('compaction-session')
      const sent: AgentObservation[] = []
      // The daemon's own checkpoint store: the restart below continues from its row (POD-7757).
      const reports = testReportStore(dir)
      const checkpoints = openObservationCheckpointStore(reports.db, reports)
      const observers = createSessionObservers({
        checkpoints,
        send: vi.fn(),
        // Each causal observation, as the daemon hands it to the session's driver (POD-7682).
        onObservation: (observation) => sent.push(observation),
        onTranscriptDirty: vi.fn(),
        cwdTracker: { onHookCwd: vi.fn(async () => {}) },
      })
      try {
        const waiting =
          scenario === 'waiting' ||
          scenario === 'compacting_waiting' ||
          scenario === 'waiting_tool_use'
        const compacting =
          scenario === 'compacting_working' ||
          scenario === 'compacting_waiting' ||
          scenario === 'late_prompt_compacting'
        const need = { kind: 'question' as const, summary: 'Which option?' }
        const accepted =
          scenario === 'late_prompt_compacting' || scenario === 'late_prompt_tool_use'
            ? ''
            : prompt('finish the task') + (scenario === 'idle' ? finished : '')
        await writeFile(path, accepted)
        const identity = await captureClaudeTranscript(path)
        const cursor = {
          segmentId: claudeTranscriptSegmentId('claude-1', identity),
          components: { transcript: Buffer.byteLength(accepted), hook: 9 },
        }
        const checkpoint: SessionObservationCheckpointV1 = {
          schemaVersion: 1,
          podiumSessionId: sessionId,
          provider: 'claude-code',
          providerSessionId: 'claude-1',
          bindingVersion: 2,
          lifecycleObservationGeneration: 7,
          providerCursor: cursor,
          bootstrapCursor: cursor,
          lastAcceptedLiveCursor: cursor,
          turnEpoch: 5,
          providerTurnId: null,
          providerPromptId:
            scenario === 'late_prompt_compacting'
              ? `fingerprint:${claudePromptHookFingerprint({ prompt: 'finish the task' })}`
              : 'prompt-5',
          // The checkpoint keeps the state as this machine observed it (POD-8052).
          turnState: observedTurnState({
            phase: compacting
              ? 'compacting'
              : waiting
                ? 'needs_user'
                : scenario === 'idle'
                  ? 'idle'
                  : 'working',
            ...(scenario === 'idle' ? { idle: { kind: 'done' as const } } : {}),
            ...(waiting && !compacting ? { need } : {}),
            ...(compacting
              ? {
                  compactingFrom: {
                    phase: waiting ? ('needs_user' as const) : ('working' as const),
                    ...(waiting ? { need } : {}),
                  },
                }
              : {}),
            since: at,
            workingMsTotal: 920_171,
            nativeSubagentCount: 0,
            stateSource: 'hook',
            stateConfidence: 1,
            stateObservedAt: new Date().toISOString(),
          }),
          terminalFence:
            scenario === 'idle'
              ? { turnEpoch: 5, providerCursor: cursor, verdict: 'done', transitionId: 'stop-5' }
              : null,
          providerAt: at,
          acceptedAt: at,
          lastLiveReceiptAt: at,
          lastTransitionId: scenario === 'idle' ? 'stop-5' : 'working-5',
        }
        const summary =
          summaryBytes === 0
            ? ''
            : record({
                type: 'user',
                timestamp: '2026-10-30T15:25:42.345Z',
                isCompactSummary: true,
                message: {
                  role: 'user',
                  content: 'Summary of earlier work. '.repeat(Math.ceil(summaryBytes / 25)),
                },
              })
        const beforeSummary =
          scenario === 'late_prompt_compacting'
            ? prompt('finish the task')
            : scenario === 'lost_stop'
              ? finished
              : scenario === 'interrupt'
                ? prompt('[Request interrupted by user]')
                : scenario === 'tool_use' ||
                    scenario === 'resumed_tool_use' ||
                    scenario === 'question' ||
                    scenario === 'waiting_tool_use'
                  ? record({
                      type: 'assistant',
                      timestamp: at,
                      message: {
                        role: 'assistant',
                        content: [
                          {
                            type: 'tool_use',
                            id: 'tool-1',
                            name: scenario === 'question' ? 'AskUserQuestion' : 'Bash',
                            input:
                              scenario === 'question'
                                ? {
                                    questions: [
                                      { question: 'Which option?', options: [{ label: 'A' }] },
                                    ],
                                  }
                                : { command: 'true' },
                          },
                        ],
                      },
                    })
                  : scenario === 'tool_result'
                    ? record({
                        type: 'user',
                        timestamp: at,
                        message: {
                          role: 'user',
                          content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' }],
                        },
                      })
                    : scenario === 'error'
                      ? record({
                          type: 'assistant',
                          timestamp: at,
                          message: {
                            role: 'assistant',
                            content: [{ type: 'text', text: 'API Error: 503 service unavailable' }],
                          },
                        })
                      : ''
        await appendFile(
          path,
          (scenario === 'late_prompt_tool_use'
            ? prompt('finish the task', 'prompt-5') + command
            : scenario === 'next_prompt_tool_use'
              ? prompt('do the next task', 'prompt-6') + command
              : beforeSummary) +
            summary +
            (scenario === 'next_prompt' ? prompt('do the next task') : ''),
        )

        const provider = agentStateProviderFor('claude-code')
        if (!provider) throw new Error('Claude provider missing')
        checkpoints.fence({
          sessionId,
          provider: 'claude-code',
          providerSessionId: 'claude-1',
          bindingVersion: 2,
          observerGeneration: 7,
          checkpoint,
        })
        observers.initSessionObservers(
          {
            // A new process that resumes the conversation, or the same one after a daemon restart.
            ...(scenario === 'resumed_tool_use'
              ? { type: 'spawn' as const, geometry: { cols: 80, rows: 24 } }
              : {
                  type: 'reattach' as const,
                  lastKnownGeometry: { cols: 80, rows: 24 },
                  pathHint: path,
                }),
            sessionId,
            durableLabel: 'podium-compaction-session',
            agentKind: 'claude-code',
            cwd: dir,
            resume: { kind: 'claude-session', value: 'claude-1' },
            observationGeneration: 8,
            observationBindingVersion: 2,
          },
          { onFrame: () => () => {} } as never,
          provider,
          { seedOnFrame: false },
        )
        const hook = { session_id: 'claude-1', transcript_path: path, cwd: dir }
        observers.onHookPayload(sessionId, { ...hook, hook_event_name: 'SessionStart' })
        await vi.waitFor(() => expect(sent).toHaveLength(1))
        const bootstrap = sent[0]
        if (!bootstrap) throw new Error('Missing bootstrap observation')
        const working = [
          'working',
          'compacting_working',
          'late_prompt_compacting',
          'tool_use',
          'tool_result',
          'next_prompt',
          'late_prompt_tool_use',
          'next_prompt_tool_use',
        ].includes(scenario)
        const next = scenario === 'next_prompt' || scenario === 'next_prompt_tool_use'
        const expectedPhase = working
          ? 'working'
          : waiting || scenario === 'question'
            ? 'needs_user'
            : scenario === 'error'
              ? 'errored'
              : 'idle'
        expect(bootstrap).toMatchObject({
          provenance: 'bootstrap',
          turnEpoch: next ? 6 : 5,
          providerPromptId: next ? null : checkpoint.providerPromptId,
          nextPhase: expectedPhase,
        })
        expect(bootstrap.state.workingMsTotal).toBeGreaterThanOrEqual(920_171)
        if (!compacting) expect(bootstrap.state.workingMsTotal).toBe(920_171)
        if (expectedPhase === 'needs_user') expect(bootstrap.state.need?.kind).toBe('question')
        if (expectedPhase === 'idle' && scenario !== 'resumed_tool_use') {
          expect(bootstrap.state.idle?.kind).toBe(scenario === 'interrupt' ? 'interrupted' : 'done')
          expect(bootstrap.state.since).toBe(at)
        }
        const lease = {
          provider: 'claude-code' as const,
          providerSessionId: 'claude-1',
          bindingVersion: 2,
          observationGeneration: 8,
        }
        const result = acceptAgentObservation(checkpoint, lease, bootstrap, at)
        if (result.kind === 'rejected') throw new Error(result.rejectionReason)
        if (expectedPhase !== 'errored' && scenario !== 'resumed_tool_use') {
          expect(result.checkpoint.terminalFence?.turnEpoch).toBe(
            expectedPhase === 'idle' ? 5 : undefined,
          )
        }
        // The daemon's own verdict, the same check, reaches the observer by microtask.
        for (let i = 0; i < 4; i += 1) await Promise.resolve()
        if (working) {
          await appendFile(path, finished)
          observers.onHookPayload(sessionId, {
            ...hook,
            hook_event_name: 'Stop',
            ...(scenario === 'working' ? { prompt_id: 'prompt-5' } : {}),
          })
          await vi.waitFor(() => expect(sent).toHaveLength(2))
          const terminal = sent[1]
          if (!terminal) throw new Error('Missing terminal observation')
          expect(terminal).toMatchObject({
            transitionKind: 'turn_terminal',
            priorPhase: 'working',
            nextPhase: 'idle',
          })
          expect(acceptAgentObservation(result.checkpoint, lease, terminal, at).kind).toBe(
            'live_transition_accepted',
          )
        }
      } finally {
        observers.clearSession(sessionId)
        closeTestReportStore(reports)
        await rm(dir, { recursive: true, force: true })
      }
    })
  }
})
