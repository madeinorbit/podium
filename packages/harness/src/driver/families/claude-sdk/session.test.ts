/**
 * THE CLAUDE SDK SESSION ADAPTER (POD-4499): launch/resume/transcript/turn
 * translation at the session layer, over the stream engine host.
 *
 * The engine (one long-lived `claude` child per session under podium-host)
 * arrives as an injected port; this file pins that the adapter starts turns
 * through it, publishes the bind once, reads the same conversation witness,
 * and adopts from the journal after a restart.
 */

import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentRuntimeState, ResumeRef, SessionId, TranscriptItem } from '@podium/model'
import type { DaemonMessage } from '@podium/protocol/daemon'
import { describe, expect, it, vi } from 'vitest'
import type { AgentStateEvent } from '../../../agent-state/types.js'
import { initialAgentState, reduceAgentState } from '../../../observer.js'
import { pageHistory } from '../../history.js'
import {
  createMemoryAttachmentStager,
  createMemoryDriverSlots,
  serverFamilyLaunch,
  testEngineTerms,
  testHarnessContext,
} from '../../testing/index.js'

/** A Claude launch from the facts a test names; `resume` rides beside the spec. */
function launchOf({
  resume,
  ...facts
}: Omit<Parameters<typeof serverFamilyLaunch>[0], 'harness' | 'driverId' | 'harnessContext'> & {
  resume?: ResumeRef
}): ClaudeSdkSessionLaunch {
  return {
    ...serverFamilyLaunch({
      harness: 'claude-code',
      driverId: 'claude-sdk',
      harnessContext: testHarnessContext({ kind: 'claude-code' }),
      ...facts,
    }),
    ...(resume ? { resume } : {}),
  }
}

import type { EngineAttachment } from '../engine-supervision.js'
import {
  type ClaudeEngineHost,
  type ClaudeEngineJournalEntry,
  createClaudeEngineHost,
} from './engine-host.js'
import type { ClaudeSdkTurnHandle } from './runtime.js'
import {
  type ClaudeSdkSessionDeps,
  type ClaudeSdkSessionLaunch,
  createClaudeSdkSessionRuntime,
} from './session.js'

const SESSION_ID = 'claude-adapter-session' as SessionId
const RESUME: ResumeRef = { kind: 'claude-session', value: 'claude-native-thread' }

const WITNESS: TranscriptItem[] = [
  {
    id: 'witness-user',
    role: 'user',
    text: 'before the daemon restart',
    ts: '2026-08-27T00:00:00.000Z',
  },
  {
    id: 'witness-assistant',
    role: 'assistant',
    text: 'the earlier answer',
    ts: '2026-08-27T00:00:01.000Z',
  },
]

function transcript(reads: Array<{ resumeValue: string; limit: number }>) {
  return {
    readHistory: async (session: { resume?: { value?: string } }, range: { limit: number }) => {
      reads.push({ resumeValue: session.resume?.value ?? '', limit: range.limit })
      return pageHistory(WITNESS, session.resume?.value ?? '', range)
    },
    // Never a shared path: the file watch tails whatever this names (POD-6280).
    archiveTranscript: async () => ({
      path: join(tmpdir(), `claude-sdk-test-${randomUUID()}.jsonl`),
    }),
    expectedPath: (): string => {
      throw new Error('no expected path in this world')
    },
    readFileBytes: async () => new Uint8Array(),
  }
}

type StartTurnInput = Parameters<ClaudeEngineHost['startTurn']>[0]

/** A turn the CLI took and that then failed: rejected, and handled, since the
 *  runtime subscribes only once the line is acked. */
function failedTurn(error: Error): Promise<never> {
  const done = Promise.reject(error)
  done.catch(() => {})
  return done
}

function fakeEngine(
  impl: (input: StartTurnInput) => ClaudeSdkTurnHandle = () => ({
    done: Promise.resolve({
      resumeValue: RESUME.value,
      output: 'the next answer',
      observedModel: 'claude-opus-5',
      observedEffort: 'max',
    }),
    accepted: Promise.resolve(),
    interrupt: vi.fn(),
    requestInterrupt: vi.fn(async () => ({ outcome: 'accepted' as const })),
    answerPermission: vi.fn(),
    dispose: vi.fn(),
  }),
): ClaudeEngineHost & { startTurn: ReturnType<typeof vi.fn> } {
  return {
    ...testEngineTerms(),
    harnessContextFor: async () => testHarnessContext({ kind: 'claude-code' }),
    bindings: { recorded: () => undefined, bound: vi.fn(), released: vi.fn() },
    startTurn: vi.fn(impl),
    stopEngine: vi.fn(async () => {}),
    releaseEngines: vi.fn(),
  }
}

/** What the driver handed its host's facts port (POD-8002), per test's `sent` list. */
type FactCall = { fact: 'model' | 'mode' | 'title'; sessionId: string; [field: string]: unknown }
const factCalls = new WeakMap<DaemonMessage[], FactCall[]>()
const factsOf = (sent: DaemonMessage[]): FactCall[] => {
  let calls = factCalls.get(sent)
  if (!calls) {
    calls = []
    factCalls.set(sent, calls)
  }
  return calls
}

function sessionWorld(
  sent: DaemonMessage[],
  reads: Array<{ resumeValue: string; limit: number }>,
  engine: ClaudeEngineHost,
  extra: Partial<ClaudeSdkSessionDeps> = {},
) {
  return createClaudeSdkSessionRuntime({
    stageAttachment: createMemoryAttachmentStager(),
    driverSlots: createMemoryDriverSlots(),
    send: (message) => sent.push(message),
    sessionFacts: {
      model: (sessionId, model, effort) =>
        factsOf(sent).push({ fact: 'model', sessionId, model, ...(effort ? { effort } : {}) }),
      mode: (sessionId, mode) => factsOf(sent).push({ fact: 'mode', sessionId, mode }),
      title: (sessionId, _agentKind, title) =>
        factsOf(sent).push({ fact: 'title', sessionId, title }),
    },
    emitBind: (bind) => {
      sent.push({ type: 'bind', ...bind })
    },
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
    engine,
    transcript: {
      ...transcript(reads),
      readFileBytes: async () => {
        const calls = vi.isMockFunction(engine.startTurn)
          ? vi.mocked(engine.startTurn).mock.calls
          : []
        return new TextEncoder().encode(
          calls
            .map((call) => {
              const input = call[0]
              return JSON.stringify({
                type: 'user',
                uuid: input.userMessageUuid,
                sessionId: input.resumeValue,
                message: { role: 'user', content: input.turn.text },
              })
            })
            .join('\n') + '\n',
        )
      },
    },
    ...extra,
  })
}

/**
 * The states the daemon's agent state owner folds from what this runtime sent (POD-7682): every
 * `runtimeEvent` state change, through the one named reducer, as the owner applies them.
 */
function foldedStates(sent: readonly DaemonMessage[]): AgentRuntimeState[] {
  let state = initialAgentState(new Date(0).toISOString())
  const out: AgentRuntimeState[] = []
  for (const message of sent) {
    if (message.type !== 'runtimeEvent' || message.event.t !== 'state') continue
    state = reduceAgentState(
      state,
      message.event.change as AgentStateEvent,
      message.event.at ?? new Date().toISOString(),
    )
    out.push(state)
  }
  return out
}

/** The finished items the session sent: runtime events, the one item path (POD-9055). */
function finishedItems(sent: readonly DaemonMessage[], sessionId?: string) {
  return sent.flatMap((message) =>
    message.type === 'runtimeEvent' &&
    (sessionId === undefined || message.sessionId === sessionId) &&
    message.event.t === 'item' &&
    message.event.item.kind === 'complete'
      ? [message.event.item.item]
      : [],
  )
}

describe('Claude SDK daemon host adapter', () => {
  it('resumes under the exact Podium id and reads the same conversation witness', async () => {
    const sent: DaemonMessage[] = []
    const reads: Array<{ resumeValue: string; limit: number }> = []
    const turnInputs: StartTurnInput[] = []
    const engine = fakeEngine((input) => {
      turnInputs.push(input)
      return {
        done: Promise.resolve({
          resumeValue: input.resumeValue,
          output: 'the next answer',
          observedModel: 'claude-opus-5',
          observedEffort: 'max',
        }),
        accepted: Promise.resolve(),
        interrupt: vi.fn(),
        requestInterrupt: vi.fn(async () => ({ outcome: 'accepted' as const })),
        answerPermission: vi.fn(),
        dispose: vi.fn(),
      }
    })

    const runtime = sessionWorld(sent, reads, engine)
    const handle = await runtime.launch(
      launchOf({
        sessionId: SESSION_ID,
        cwd: '/project',
        resume: RESUME,
        model: 'claude-opus-5',
        effort: 'max',
      }),
    )

    expect(handle.binding).toMatchObject({
      sessionId: SESSION_ID,
      driver: 'claude-sdk',
      resume: RESUME,
    })
    expect(sent).toContainEqual(
      expect.objectContaining({
        type: 'bind',
        sessionId: SESSION_ID,
        driverId: 'claude-sdk',
      }),
    )
    expect(sent).toContainEqual({
      type: 'sessionResumeRef',
      sessionId: SESSION_ID,
      resume: RESUME,
      confidence: 'exact',
    })
    await expect(
      handle.transcript.history({ limit: 10 }).then((page) => page.items),
    ).resolves.toEqual(WITNESS)
    expect(reads).toEqual([{ resumeValue: RESUME.value, limit: 10 }])

    const receipt = await handle.send(
      { id: 'follow-up', text: 'continue the existing conversation' },
      { origin: 'human', delivery: 'when-ready' },
    )
    expect(receipt.outcome).toBe('accepted')
    expect(turnInputs).toHaveLength(1)
    // The resumed conversation continues on its harness session id — never a
    // minted one — and the turn carries the session's model policy.
    expect(turnInputs[0]?.resumeValue).toBe(RESUME.value)
    expect(turnInputs[0]?.newConversation).toBe(false)
    expect(turnInputs[0]?.spec.workdir).toBe('/project')
    // The observed model goes to the host's facts port, not out as a frame (POD-8002).
    await vi.waitFor(() =>
      expect(factsOf(sent)).toContainEqual({
        fact: 'model',
        sessionId: SESSION_ID,
        model: 'claude-opus-5',
        effort: 'max',
      }),
    )
    await handle.stop()
    runtime.dispose()
  })

  it('forwards queued teardown loss once through the durable daemon contract', async () => {
    const sent: DaemonMessage[] = []
    const engine = fakeEngine(
      () =>
        ({
          done: new Promise(() => {}),
          accepted: Promise.resolve(),
          interrupt: vi.fn(),
          requestInterrupt: vi.fn(async () => ({ outcome: 'accepted' as const })),
          answerPermission: vi.fn(),
          dispose: vi.fn(),
        }) satisfies ClaudeSdkTurnHandle,
    )

    const runtime = sessionWorld(sent, [], engine)
    const handle = await runtime.launch(
      launchOf({ sessionId: SESSION_ID, cwd: '/project', resume: RESUME }),
    )
    await handle.send({ id: 'active', text: 'active' }, { origin: 'human', delivery: 'when-ready' })
    await handle.send(
      { id: 'queued-one', text: 'queued one' },
      { origin: 'human', delivery: 'queue' },
    )
    await handle.send(
      { id: 'queued-two', text: 'queued two' },
      { origin: 'human', delivery: 'queue' },
    )

    await expect(handle.hibernate()).resolves.toEqual({ ok: true })
    await handle.stop()
    runtime.dispose()

    expect(sent.filter((message) => message.type === 'runtimeQueueDrainAbandoned')).toEqual([
      expect.objectContaining({
        sessionId: SESSION_ID,
        turnIds: ['queued-one', 'queued-two'],
        reason: 'teardown',
        reportId: expect.any(String),
      }),
    ])
  })

  it('publishes classified turn failures onto agentState and the transcript before closing the epoch', async () => {
    const sent: DaemonMessage[] = []
    const engine = fakeEngine(
      () =>
        ({
          done: failedTurn(new Error('not logged in — run /login')),
          accepted: Promise.resolve(),
          interrupt: vi.fn(),
          requestInterrupt: vi.fn(async () => ({ outcome: 'accepted' as const })),
          answerPermission: vi.fn(),
          dispose: vi.fn(),
        }) satisfies ClaudeSdkTurnHandle,
    )

    const runtime = sessionWorld(sent, [], engine)
    const handle = await runtime.launch(launchOf({ sessionId: SESSION_ID, cwd: '/project' }))
    await handle.send({ id: 'prompt', text: 'hello' }, { origin: 'human', delivery: 'when-ready' })

    await vi.waitFor(() => {
      expect(
        foldedStates(sent).some(
          (state) => state.phase === 'errored' && state.error?.class === 'authentication',
        ),
      ).toBe(true)
    })

    const items = finishedItems(sent)
    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: 'user', text: 'hello' }),
        expect.objectContaining({
          role: 'system',
          text: expect.stringMatching(/Provider authentication failed/i),
        }),
      ]),
    )

    const order: string[] = []
    for (const message of sent) {
      if (message.type !== 'runtimeEvent') continue
      const event = message.event
      if (event.t === 'turn' && event.ev.ev === 'failed') order.push('turn:failed')
      else if (event.t === 'state' && event.change.kind === 'turn_failed') {
        order.push('state:turn_failed')
      } else if (event.t === 'item' && event.item.kind === 'complete') {
        order.push(`item:${event.item.item.role}`)
      }
    }
    // The native prompt is read asynchronously; error state and its system
    // note still have to precede the turn fence.
    expect(order.filter((item) => item !== 'item:user')).toEqual([
      'state:turn_failed',
      'item:system',
      'turn:failed',
    ])
    expect(order.filter((item) => item === 'item:user')).toHaveLength(1)

    await handle.stop()
    runtime.dispose()
  })

  it('publishes engine death as its own class, not auth or quota', async () => {
    const sent: DaemonMessage[] = []
    const engine = fakeEngine(
      () =>
        ({
          done: failedTurn(
            new Error('the Claude model host process exited with code 1 before the turn finished'),
          ),
          accepted: Promise.resolve(),
          interrupt: vi.fn(),
          requestInterrupt: vi.fn(async () => ({ outcome: 'accepted' as const })),
          answerPermission: vi.fn(),
          dispose: vi.fn(),
        }) satisfies ClaudeSdkTurnHandle,
    )

    const runtime = sessionWorld(sent, [], engine)
    const handle = await runtime.launch(launchOf({ sessionId: SESSION_ID, cwd: '/project' }))
    await handle.send({ id: 'prompt', text: 'hello' }, { origin: 'human', delivery: 'when-ready' })

    await vi.waitFor(() => {
      expect(
        foldedStates(sent).some(
          (state) => state.phase === 'errored' && state.error?.class === 'host_death',
        ),
      ).toBe(true)
    })
    expect(
      finishedItems(sent).some(
        (item) => item.role === 'system' && /Model host process died/i.test(item.text),
      ),
    ).toBe(true)

    await handle.stop()
    runtime.dispose()
  })

  /**
   * POD-3057, KEPT AT THE SESSION LAYER AS ENV PLUMBING. The reader resolves
   * the session's JSONL under the daemon's agent home; the engine child must
   * run under the same HOME. The overlay itself is the engine host's job
   * (pinned in engine-host.test.ts); what stays here is that the spawn
   * frame's env reaches the engine untouched — including against a spawn
   * frame that names the machine home.
   */
  it('hands the spawn frame env to the engine over the session spec', async () => {
    const turnInputs: StartTurnInput[] = []
    const engine = fakeEngine((input) => {
      turnInputs.push(input)
      return {
        done: Promise.resolve({ resumeValue: 'sdk-thread', output: 'answered' }),
        accepted: Promise.resolve(),
        interrupt: vi.fn(),
        requestInterrupt: vi.fn(async () => ({ outcome: 'accepted' as const })),
        answerPermission: vi.fn(),
        dispose: vi.fn(),
      }
    })

    const runtime = sessionWorld([], [], engine)
    const handle = await runtime.launch(
      launchOf({
        sessionId: SESSION_ID,
        cwd: '/project',
        env: { HOME: '/home/operator', PODIUM_SESSION_ID: SESSION_ID },
      }),
    )
    await handle.send({ id: 'first', text: 'hello' }, { origin: 'human', delivery: 'when-ready' })

    expect(turnInputs).toHaveLength(1)
    expect(turnInputs[0]?.spec.env).toMatchObject({
      HOME: '/home/operator',
      PODIUM_SESSION_ID: SESSION_ID,
    })
    await handle.stop()
    runtime.dispose()
  })

  it('ends the engine when the session stops, and detaches it on dispose', async () => {
    const engine = fakeEngine()
    const runtime = sessionWorld([], [], engine)
    const handle = await runtime.launch(launchOf({ sessionId: SESSION_ID, cwd: '/project' }))
    await handle.stop()
    expect(engine.stopEngine).toHaveBeenCalledWith(SESSION_ID, true)
    runtime.dispose()
    expect(engine.releaseEngines).toHaveBeenCalled()
  })

  it('hibernates the engine without retiring the journal', async () => {
    const engine = fakeEngine()
    const runtime = sessionWorld([], [], engine)
    const handle = await runtime.launch(
      launchOf({ sessionId: SESSION_ID, cwd: '/project', resume: RESUME }),
    )
    await expect(handle.hibernate()).resolves.toEqual({ ok: true })
    expect(engine.stopEngine).toHaveBeenCalledWith(SESSION_ID, false)
    runtime.dispose()
  })

  describe('adoptFromJournal', () => {
    it('resumes the journalled conversation under the exact Podium id', async () => {
      const sent: DaemonMessage[] = []
      const engine = fakeEngine()
      const journal = {
        recorded: () => ({
          sessionId: SESSION_ID,
          claudeSessionId: 'claude-native-9',
          workdir: '/project',
          process: { key: 'podium-cl-claude-adapter-session' },
          model: 'claude-opus-5',
          bindingVersion: 1,
        }),
        bound: vi.fn(),
        released: vi.fn(),
      }
      const runtime = sessionWorld(sent, [], { ...engine, bindings: journal })
      const handle = await runtime.adoptFromJournal(SESSION_ID)
      expect(handle?.binding).toMatchObject({
        sessionId: SESSION_ID,
        driver: 'claude-sdk',
        resume: { kind: 'claude-session', value: 'claude-native-9' },
      })
      // No fresh bind: the session was bound at launch, and adopt only
      // re-arms the contract core (pump) and re-reports the resume ref —
      // the same shape the codex/grok adopts keep.
      expect(sent.filter((message) => message.type === 'bind')).toEqual([])
      expect(sent).toContainEqual({
        type: 'sessionResumeRef',
        sessionId: SESSION_ID,
        resume: { kind: 'claude-session', value: 'claude-native-9' },
        confidence: 'exact',
      })
      runtime.dispose()
    })

    it('journals a model pick before the next turn while retaining the actual engine settings', async () => {
      let entry: ClaudeEngineJournalEntry = {
        sessionId: SESSION_ID,
        claudeSessionId: RESUME.value,
        workdir: '/project',
        process: { key: 'podium-cl-claude-adapter-session' },
        model: 'opus',
        effort: 'high',
        bindingVersion: 1,
      }
      const journal = {
        recorded: () => entry,
        bound: (next: ClaudeEngineJournalEntry) => {
          entry = next
        },
        released: () => {},
      }
      const runtime = sessionWorld([], [], { ...fakeEngine(), bindings: journal })
      try {
        const handle = await runtime.adoptFromJournal(SESSION_ID)
        expect(await handle!.configure({ model: 'sonnet', effort: 'low' })).toEqual({ ok: true })
        expect(entry).toMatchObject({
          model: 'sonnet',
          effort: 'low',
          engineConfiguration: { model: 'opus', effort: 'high' },
        })
      } finally {
        runtime.dispose()
      }
    })

    it('refuses a model change when the conversation is gone, and changes nothing (POD-9290)', async () => {
      const bound = vi.fn()
      const journal = {
        recorded: (): ClaudeEngineJournalEntry => ({
          sessionId: SESSION_ID,
          claudeSessionId: RESUME.value,
          workdir: '/project',
          process: { key: 'podium-cl-claude-adapter-session' },
          model: 'opus',
          effort: 'high',
          bindingVersion: 1,
        }),
        bound,
        released: () => {},
      }
      const runtime = sessionWorld(
        [],
        [],
        { ...fakeEngine(), bindings: journal },
        { conversationGone: async () => 'The file of this chat is gone.' },
      )
      try {
        const handle = (await runtime.adoptFromJournal(SESSION_ID))!
        bound.mockClear()
        expect(await handle.configure({ model: 'sonnet' })).toEqual({
          reason: 'unsupported',
          detail: 'The file of this chat is gone.',
        })
        expect(bound).not.toHaveBeenCalled()
        // What already holds needs no new engine.
        expect(await handle.configure({ model: 'opus' })).toEqual({ ok: true })
      } finally {
        runtime.dispose()
      }
    })

    /** A restarted daemon's session whose file is not there: Claude deletes one after 30 days. */
    async function adoptedWithoutFile(
      engine: ClaudeEngineHost = fakeEngine(),
      stream?: ClaudeEngineJournalEntry['stream'],
    ) {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      const sent: DaemonMessage[] = []
      let file: string | undefined
      const archiveTranscript = vi.fn(async () => {
        if (!file) throw new Error('Claude transcript not found')
        return { path: file }
      })
      const runtime = sessionWorld(
        sent,
        [],
        {
          ...engine,
          bindings: {
            recorded: () => ({
              sessionId: SESSION_ID,
              claudeSessionId: RESUME.value,
              workdir: '/project',
              process: { key: 'podium-cl-claude-adapter-session' },
              bindingVersion: 1,
              ...(stream ? { stream } : {}),
            }),
            bound: vi.fn(),
            released: vi.fn(),
          },
        },
        { transcript: { ...transcript([]), archiveTranscript } },
      )
      const handle = (await runtime.adoptFromJournal(SESSION_ID))!
      return {
        sent,
        runtime,
        handle,
        archiveTranscript,
        writeFile: (...texts: string[]) => {
          file = join(mkdtempSync(join(tmpdir(), 'claude-sdk-late-file-')), 'session.jsonl')
          const records = texts.map((text, at) => ({
            type: 'assistant',
            uuid: `late-record-${at}`,
            sessionId: RESUME.value,
            timestamp: `2026-08-27T00:01:0${at}.000Z`,
            message: { id: `m${at}`, role: 'assistant', content: [{ type: 'text', text }] },
          }))
          writeFileSync(file, records.map((record) => `${JSON.stringify(record)}\n`).join(''))
        },
      }
    }

    it('stops looking for a missing session file while the session is idle (POD-9290)', async () => {
      // Every look lists and stats all of Claude's project folders. 25 idle chats that looked
      // four times a second for ever took half of the daemon's main thread.
      const w = await adoptedWithoutFile()
      try {
        await vi.advanceTimersByTimeAsync(60_000)
        const looks = w.archiveTranscript.mock.calls.length
        expect(looks).toBeGreaterThan(0)
        expect(looks).toBeLessThanOrEqual(5)
        await vi.advanceTimersByTimeAsync(60 * 60_000)
        expect(w.archiveTranscript).toHaveBeenCalledTimes(looks)
      } finally {
        w.runtime.dispose()
        vi.useRealTimers()
      }
    })

    it('looks again when a turn starts, and as long as it runs', async () => {
      const engine = fakeEngine(() => ({
        done: new Promise(() => {}),
        accepted: Promise.resolve(),
        interrupt: vi.fn(),
        requestInterrupt: vi.fn(async () => ({ outcome: 'accepted' as const })),
        answerPermission: vi.fn(),
        dispose: vi.fn(),
      }))
      const w = await adoptedWithoutFile(engine)
      try {
        await vi.advanceTimersByTimeAsync(60_000)
        const idle = w.archiveTranscript.mock.calls.length
        await w.handle.send({ id: 't1', text: 'go' }, { origin: 'human', delivery: 'when-ready' })
        await vi.advanceTimersByTimeAsync(0)
        expect(w.archiveTranscript.mock.calls.length).toBeGreaterThan(idle)
        // The delivery receipt reads the file as well, for a few minutes at most.
        await vi.advanceTimersByTimeAsync(10 * 60_000)
        const settled = w.archiveTranscript.mock.calls.length
        await vi.advanceTimersByTimeAsync(5 * 60_000)
        const later = w.archiveTranscript.mock.calls.length
        expect(later).toBeGreaterThan(settled)
        expect(later - settled).toBeLessThan(15)
        // Late, and with records already in it when it is found: they were written since the look
        // that found nothing, so they are this turn's, and none of them is skipped.
        w.writeFile('the prompt', 'the reply')
        await vi.advanceTimersByTimeAsync(40_000)
        await vi.waitFor(
          () =>
            expect(finishedItems(w.sent, SESSION_ID).map((item) => item.text)).toEqual([
              'the prompt',
              'the reply',
            ]),
          { timeout: 5_000 },
        )
        const found = w.archiveTranscript.mock.calls.length
        await vi.advanceTimersByTimeAsync(60_000)
        expect(w.archiveTranscript).toHaveBeenCalledTimes(found)
      } finally {
        w.runtime.dispose()
        vi.useRealTimers()
      }
    })

    it('keeps looking during a turn that outlived the previous daemon', async () => {
      const begin = vi.fn()
      const engine: ClaudeEngineHost = {
        ...fakeEngine(),
        rejoinTurn: async () => ({
          done: new Promise(() => {}),
          accepted: Promise.resolve(),
          interrupt: vi.fn(),
          requestInterrupt: vi.fn(async () => ({ outcome: 'accepted' as const })),
          answerPermission: vi.fn(),
          dispose: vi.fn(),
          begin,
        }),
      }
      const w = await adoptedWithoutFile(engine, {
        seq: 5,
        turnEpoch: 1,
        observerGeneration: 1,
        bindingVersion: 1,
        openTurn: { line: '00000000-0000-4000-8000-0000000000cc' },
      })
      try {
        await vi.waitFor(() => expect(begin).toHaveBeenCalled())
        // Long after an idle chat has stopped looking.
        await vi.advanceTimersByTimeAsync(5 * 60_000)
        w.writeFile('written after the restart')
        await vi.advanceTimersByTimeAsync(40_000)
        await vi.waitFor(
          () =>
            expect(finishedItems(w.sent, SESSION_ID).map((item) => item.text)).toEqual([
              'written after the restart',
            ]),
          { timeout: 5_000 },
        )
      } finally {
        w.runtime.dispose()
        vi.useRealTimers()
      }
    })

    it('stops looking when the session ends', async () => {
      const w = await adoptedWithoutFile()
      try {
        await w.handle.stop()
        const looks = w.archiveTranscript.mock.calls.length
        await vi.advanceTimersByTimeAsync(60_000)
        expect(w.archiveTranscript).toHaveBeenCalledTimes(looks)
      } finally {
        w.runtime.dispose()
        vi.useRealTimers()
      }
    })

    it('re-adopts a session this daemon still holds instead of resuming a second core', async () => {
      // A server reconnect re-sends reattach for live sessions, including one
      // that has not run a turn — so nothing is journalled yet (POD-4612).
      const sent: DaemonMessage[] = []
      const engine = {
        ...fakeEngine(),
        processFor: (sessionId: SessionId) => ({
          key: `podium-cl-${sessionId}`,
          scopeUnit: `podium-scope-${sessionId}.scope`,
        }),
      }
      const runtime = sessionWorld(sent, [], engine)
      const launched = await runtime.launch(launchOf({ sessionId: SESSION_ID, cwd: '/project' }))
      // The handle's binding carries the ENGINE's identity — what the generic
      // server reap measures — not an in-memory placeholder.
      expect(launched.binding.process).toEqual({
        key: 'podium-cl-claude-adapter-session',
        scopeUnit: 'podium-scope-claude-adapter-session.scope',
      })
      expect(launched.binding.family).toBe('server')
      // Held but unjournalled: the family still answers "mine" to the generic arm.
      expect(runtime.journalEntry(SESSION_ID)).toEqual({
        workdir: '/project',
        process: launched.binding.process,
        bindingVersion: 1,
        resume: launched.binding.resume,
      })

      const adopted = await runtime.adoptFromJournal(SESSION_ID)
      expect(adopted?.binding).toMatchObject({
        sessionId: SESSION_ID,
        resume: launched.binding.resume,
        bindingVersion: 2,
      })
      expect(runtime.handleFor(SESSION_ID)).toBe(adopted)
      expect(runtime.bindings()).toHaveLength(1)
      runtime.dispose()
    })

    it('answers undefined when no journal names the session', async () => {
      const runtime = sessionWorld([], [], fakeEngine())
      await expect(runtime.adoptFromJournal(SESSION_ID)).resolves.toBeUndefined()
      runtime.dispose()
    })

    it('refuses a journal entry for another process key', async () => {
      const engine = fakeEngine()
      const journal = {
        recorded: () => ({
          sessionId: SESSION_ID,
          claudeSessionId: 'claude-native-9',
          workdir: '/project',
          process: { key: 'podium-cx-something-else' },
          bindingVersion: 1,
        }),
        bound: vi.fn(),
        released: vi.fn(),
      }
      const runtime = sessionWorld([], [], { ...engine, bindings: journal })
      await expect(runtime.adoptFromJournal(SESSION_ID)).resolves.toBeUndefined()
      runtime.dispose()
    })

    it('exposes the journal projection and clears it on demand', async () => {
      const engine = fakeEngine()
      const stored = {
        sessionId: SESSION_ID,
        claudeSessionId: 'claude-native-9',
        workdir: '/work',
        process: { key: 'podium-cl-claude-adapter-session', pid: 4242 },
        bindingVersion: 1,
      }
      const journal = {
        recorded: (sessionId: SessionId) => (sessionId === SESSION_ID ? stored : undefined),
        bound: vi.fn(),
        released: vi.fn(),
      }
      const runtime = sessionWorld([], [], { ...engine, bindings: journal })
      expect(runtime.journalEntry(SESSION_ID)).toEqual({
        workdir: '/work',
        process: { key: 'podium-cl-claude-adapter-session', pid: 4242 },
        bindingVersion: 1,
        // The conversation, so the generic reattach arm can refuse a row that
        // names a different one (POD-4612).
        resume: { kind: 'claude-session', value: 'claude-native-9' },
      })
      expect(runtime.journalEntry('no-such-session' as SessionId)).toBeUndefined()
      runtime.clearJournal(SESSION_ID)
      expect(journal.released).toHaveBeenCalledWith(SESSION_ID)
      runtime.dispose()
    })
  })

  /**
   * THE INITIAL PROMPT, END TO END THROUGH THE REAL ENGINE HOST (POD-4636).
   *
   * The CLI fake answers the way claude-code 2.1.280 really does in
   * streaming-input mode: `initialize` gets its control_response and nothing
   * else — `system/init` is written only once a user line arrives. A client
   * that holds the first user line until it has seen `system/init` waits on a
   * message the user line itself is what triggers.
   */
  it('delivers the initial prompt as a stream-json user line and opens a live turn', async () => {
    const sessionFile = join(mkdtempSync(join(tmpdir(), 'claude-sdk-session-')), 'session.jsonl')
    const sent: DaemonMessage[] = []
    const writes: string[] = []
    const dataCbs = new Set<(seq: bigint, data: Buffer) => void>()
    let claudeSessionId = ''
    const stdout = (value: unknown): void => {
      for (const cb of [...dataCbs]) cb(0n, Buffer.from(`${JSON.stringify(value)}\n`))
    }
    const attachment = {
      ready: Promise.resolve({ lease: true, childPid: 4242 }),
      connection: {
        onData: (cb: (seq: bigint, data: Buffer) => void) => {
          dataCbs.add(cb)
          return () => dataCbs.delete(cb)
        },
        onExit: () => () => {},
        signal: () => {},
        write: async (data: Uint8Array) => {
          for (const line of Buffer.from(data).toString('utf8').split('\n')) {
            if (!line.trim()) continue
            writes.push(line)
            const msg = JSON.parse(line)
            if (msg.type === 'control_request' && msg.request?.subtype === 'initialize') {
              queueMicrotask(() =>
                stdout({
                  type: 'control_response',
                  response: { subtype: 'success', request_id: msg.request_id, response: {} },
                }),
              )
            } else if (msg.type === 'user') {
              queueMicrotask(() => {
                // The CLI acks the line by its uuid before anything else
                // (claude 2.1.284, POD-4836).
                stdout({ type: 'command_lifecycle', command_uuid: msg.uuid, state: 'queued' })
                stdout({
                  type: 'system',
                  subtype: 'init',
                  session_id: claudeSessionId,
                  permissionMode: 'default',
                })
                // The stream's assistant line carries the uuid its file record
                // gets; the record itself is what the session file holds.
                const message = {
                  id: 'msg_fake1',
                  role: 'assistant',
                  content: [{ type: 'text', text: 'fifty-six MANGO' }],
                }
                stdout({
                  type: 'assistant',
                  uuid: 'reply-record',
                  session_id: claudeSessionId,
                  message,
                })
                appendFileSync(
                  sessionFile,
                  `${JSON.stringify({ type: 'assistant', uuid: 'reply-record', sessionId: claudeSessionId, timestamp: new Date().toISOString(), message: { ...message, stop_reason: 'end_turn' } })}\n`,
                )
                stdout({ type: 'result', subtype: 'success', result: 'fifty-six MANGO' })
              })
            }
          }
          return data.byteLength
        },
      },
      dispose: () => {},
    } as unknown as EngineAttachment
    const bound = vi.fn()
    const engine = createClaudeEngineHost({
      facts: {
        harnessKind: 'claude-code',
        command: 'claude',
        stripEnv: [],
        scopeToken: 'cl',
        journalNamespace: 'claude-engines',
        attachKind: 'claude-code',
      },
      supervision: { scopeUnitFor: () => undefined },
      engines: {
        startEngine: async (req) => {
          const { args } = req.command
          const at = args.indexOf('--session-id')
          claudeSessionId = at >= 0 ? (args[at + 1] ?? '') : ''
          return { attachment }
        },
        reattachEngine: async () => {
          throw new Error('unexpected reattach')
        },
        engineAlive: async () => false,
        destroyEngine: async () => {},
        bound,
        released: vi.fn(),
        recorded: () => undefined,
      },
      buildEnv: ({ sessionEnv }) => ({ ...(sessionEnv ?? {}) }),
      gracefulExitMs: 50,
      ...testEngineTerms(),
      harnessContextFor: async () => testHarnessContext({ kind: 'claude-code' }),
    })

    const runtime = sessionWorld(sent, [], engine, {
      transcript: { ...transcript([]), archiveTranscript: async () => ({ path: sessionFile }) },
    })
    await runtime.launch(
      launchOf({
        sessionId: SESSION_ID,
        cwd: '/project',
        initialPrompt: 'What is 7 times 8? Answer with MANGO.',
      }),
    )

    // The prompt reaches the engine's stdin as a stream-json user line.
    await vi.waitFor(
      () => {
        const user = writes.map((line) => JSON.parse(line)).find((msg) => msg.type === 'user')
        expect(user?.message?.content).toEqual([
          { type: 'text', text: 'What is 7 times 8? Answer with MANGO.' },
        ])
      },
      { timeout: 2000 },
    )
    // The turn it opened is reported LIVE. A turn start relabelled as
    // bootstrap lies behind the checkpoint `session_started` already set, so
    // the server's event gate refuses it and every later event of that turn.
    await vi.waitFor(() => {
      const turnStarted = sent
        .flatMap((message) => (message.type === 'runtimeEvent' ? [message.event] : []))
        .find((event) => event.t === 'turn' && event.ev.ev === 'started')
      expect(turnStarted).toMatchObject({ provenance: 'live', turnEpoch: 1 })
    })
    // And the answer comes back, as the session file's record: its uuid, its
    // answer mark, once (POD-6280). Never a second copy built from the stream.
    await vi.waitFor(
      () =>
        expect(finishedItems(sent, SESSION_ID)).toContainEqual(
          expect.objectContaining({
            id: 'reply-record',
            role: 'assistant',
            text: 'fifty-six MANGO',
            answer: true,
          }),
        ),
      { timeout: 3000 },
    )
    const replies = finishedItems(sent).filter((item) => item.role === 'assistant')
    expect(replies.map((item) => item.id)).toEqual(['reply-record'])
    // The mode the CLI's init names is the session's observed mode (POD-6858
    // §4.8): the chat view's chip shows it, not only the mode Podium asked for.
    // It goes to the host's facts port, not out as a frame (POD-8002).
    expect(factsOf(sent)).toContainEqual({ fact: 'mode', sessionId: SESSION_ID, mode: 'default' })
    // The journal names the conversation the invocation minted.
    expect(bound).toHaveBeenCalledWith(expect.objectContaining({ claudeSessionId }))
    runtime.dispose()
  })
})
