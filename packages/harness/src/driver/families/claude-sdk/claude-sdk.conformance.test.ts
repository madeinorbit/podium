import type { SessionId, TranscriptItem } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { markNeverSent } from '../../errors.js'
import { pageHistory } from '../../history'
import { PERMITTED_FAILURES } from '../../permitted-failures.js'
import { testHarnessContext, testSessionTerms } from '../../testing/harness-context.js'
import type { ConformanceControl, ConformanceTarget } from '../../testing/index.js'
import {
  createMemoryAttachmentStager,
  createMemoryDriverSlots,
  defaultAskFor,
  runConformance,
} from '../../testing/index.js'
import {
  type ClaudeSdkRuntime,
  type ClaudeSdkRuntimeHost,
  type ClaudeSdkTurnHandle,
  createClaudeSdkRuntime,
} from './runtime.js'

interface PendingTurn {
  resumeValue: string
  itemId: string
  text: string
  interrupted: boolean
  disposed: boolean
  onPartialText(text: string, itemHint?: string): void
  resolve(value: { resumeValue: string; output: string; itemId: string }): void
  reject(error: Error): void
}

function makeWorld(): {
  target: ConformanceTarget
  children: PendingTurn[]
  starts: boolean[]
  abandonments: { sessionId: SessionId; turnIds: (string | undefined)[]; reason: string }[]
  cleanup(): void
} {
  let runtime: ClaudeSdkRuntime | undefined
  let seq = 0
  let failNextStart = false
  const pending = new Map<SessionId, PendingTurn>()
  const conversations = new Map<string, TranscriptItem[]>()
  /** Followers of each conversation's file (POD-6280): what a tail delivers. */
  const fileFeeds = new Map<string, Set<(items: readonly TranscriptItem[]) => void>>()
  const children: PendingTurn[] = []
  const starts: boolean[] = []
  const abandonments: { sessionId: SessionId; turnIds: (string | undefined)[]; reason: string }[] =
    []
  const stamp = () => new Date(Date.UTC(2026, 7, 27) + ++seq * 1000).toISOString()

  const host: ClaudeSdkRuntimeHost = {
    stageAttachment: createMemoryAttachmentStager(),
    mintSessionId: () => `claude-sdk-session-${++seq}` as SessionId,
    mintResumeValue: () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`,
    now: stamp,
    onQueueAbandoned({ sessionId, turns, reason }) {
      abandonments.push({
        sessionId,
        turnIds: turns.map((turn) => turn.input.id),
        reason,
      })
    },
    startTurn(input): ClaudeSdkTurnHandle {
      starts.push(input.newConversation)
      if (failNextStart) {
        failNextStart = false
        throw new Error('fixture refused the SDK callback')
      }
      const stored = conversations.get(input.resumeValue) ?? []
      stored.push({
        id: input.userMessageUuid,
        role: 'user',
        text: input.turn.text,
        ts: stamp(),
      })
      conversations.set(input.resumeValue, stored)
      let resolve!: PendingTurn['resolve']
      let reject!: PendingTurn['reject']
      const done = new Promise<{ resumeValue: string; output: string; itemId: string }>(
        (res, rej) => {
          resolve = res
          reject = rej
        },
      )
      const turn: PendingTurn = {
        resumeValue: input.resumeValue,
        itemId: `assistant-${input.resumeValue}-${stored.length + 1}`,
        text: '',
        interrupted: false,
        disposed: false,
        onPartialText: input.onPartialText,
        resolve,
        reject,
      }
      children.push(turn)
      pending.set(input.sessionId, turn)
      return {
        done,
        // The fixture CLI acks every line it is handed.
        accepted: Promise.resolve(),
        // A line written into the open turn joins its history at once, like
        // the CLI recording it after the running tool call (POD-7707).
        async steer({ turn: steered, userMessageUuid }) {
          if (pending.get(input.sessionId) !== turn) {
            throw markNeverSent(new Error('no open turn to steer'))
          }
          stored.push({ id: userMessageUuid, role: 'user', text: steered.text, ts: stamp() })
        },
        interrupt() {
          turn.interrupted = true
        },
        answerPermission() {},
        dispose() {
          turn.disposed = true
        },
      }
    },
    watchTranscript({ resumeValue }, onItems) {
      const feeds = fileFeeds.get(resumeValue) ?? new Set()
      feeds.add(onItems)
      fileFeeds.set(resumeValue, feeds)
      return { stop: () => void feeds.delete(onItems), look() {} }
    },
    async readTranscript({ resumeValue, range }) {
      return pageHistory(conversations.get(resumeValue) ?? [], resumeValue, range)
    },
    async readArchive({ resumeValue }) {
      const items = conversations.get(resumeValue) ?? []
      if (items.length === 0) return undefined
      return {
        path: `${resumeValue}.jsonl`,
        bytes: new TextEncoder().encode(
          items
            .map((item) =>
              JSON.stringify({
                type: item.role,
                uuid: item.id,
                sessionId: resumeValue,
                timestamp: item.ts,
                message: { role: item.role, content: item.text },
              }),
            )
            .join('\n') + '\n',
        ),
      }
    },
  }

  const control: ConformanceControl = {
    askInteraction(sessionId, spec) {
      if (!runtime) throw new Error('runtime not created')
      return runtime.testInteractionRequested(
        sessionId,
        typeof spec === 'string' ? defaultAskFor(spec) : spec,
      )
    },
    reaskInteraction(sessionId) {
      return control.askInteraction(sessionId, 'permission')
    },
    async completeTurn(sessionId) {
      const turn = pending.get(sessionId)
      if (!turn) return
      const text = turn.text || 'fixture reply'
      const item: TranscriptItem = {
        id: turn.itemId,
        role: 'assistant',
        text,
        ts: stamp(),
      }
      const stored = conversations.get(turn.resumeValue) ?? []
      stored.push(item)
      conversations.set(turn.resumeValue, stored)
      // The CLI writes the record to its session file, which the tail follows.
      for (const feed of [...(fileFeeds.get(turn.resumeValue) ?? [])]) feed([item])
      pending.delete(sessionId)
      turn.resolve({ resumeValue: turn.resumeValue, output: text, itemId: turn.itemId })
      await Promise.resolve()
    },
    async failTurn(sessionId) {
      const turn = pending.get(sessionId)
      if (!turn) return
      pending.delete(sessionId)
      turn.reject(new Error('provider-error'))
      await Promise.resolve()
    },
    async streamAssistantText(sessionId, chunks) {
      const turn = pending.get(sessionId)
      if (!turn) return
      for (const chunk of chunks) {
        turn.text += chunk
        turn.onPartialText(turn.text, turn.itemId)
      }
      await Promise.resolve()
    },
    /** The message stays open until the turn ends: its record is written by
     *  `completeTurn` (POD-9051). */
    async streamOpenAssistantText(sessionId, chunks) {
      const turn = pending.get(sessionId)
      if (!turn) return
      for (const chunk of chunks) {
        turn.text += chunk
        turn.onPartialText(turn.text, turn.itemId)
      }
      await Promise.resolve()
    },
    processEvent(sessionId, event) {
      runtime?.processEvent(sessionId, event)
    },
    failNextVerification() {
      failNextStart = true
    },
    textDeliveries(sessionId) {
      return runtime?.textDeliveries(sessionId) ?? 0
    },
    model: {
      policy: () => ({ model: 'claude-sonnet-4-5', effort: 'high' }),
      // A DIFFERENT model in the same vocabulary, for the configure properties.
      // The effort differs too, so a driver that carried one field and dropped
      // the other cannot pass by moving the half the assertion happens to read.
      alternate: () => ({ model: 'claude-opus-4-1', effort: 'medium' }),
      requested: (sessionId) => runtime?.requestedModel(sessionId),
    },
    restartSupervisor() {
      runtime?.restartSupervisor()
    },
    connectWithoutSecret() {
      // REFUSED BY THE TRANSPORT, like codex and grok: the engine's only
      // channel is its own stdio pair behind podium-host, so there is no port
      // or socket another local process could reach without the session's
      // host connection (POD-4612 — the server family's endpoint rule).
      return { refused: true }
    },
  }

  const target: ConformanceTarget = {
    name: 'claude-sdk',
    family: 'server',
    createDriver() {
      runtime = createClaudeSdkRuntime(host, createMemoryDriverSlots())
      return { driver: runtime, control }
    },
    reset() {
      runtime?.dispose()
      runtime = undefined
      for (const turn of pending.values()) turn.reject(new Error('fixture reset'))
      pending.clear()
      conversations.clear()
      fileFeeds.clear()
      children.length = 0
      starts.length = 0
      abandonments.length = 0
      failNextStart = false
      seq = 0
    },
    spec: () => ({
      harness: 'claude-code',
      ...testSessionTerms(),
      harnessContext: testHarnessContext({ kind: 'claude-code' }),
      selection: {
        auth: 'api-key',
        platform: 'linux',
        available: ['claude-sdk'],
        preference: 'claude-sdk',
      },
      workdir: '/tmp/claude-sdk-conformance',
      model: { model: 'claude-sonnet-4-5', effort: 'high' },
      instructions: { supported: false, reason: 'fixture' },
      mcpServers: { supported: false, reason: 'fixture' },
    }),
  }
  return { target, children, starts, abandonments, cleanup: target.reset }
}

const world = makeWorld()
runConformance(world.target.createDriver, {
  name: world.target.name,
  family: world.target.family,
  reset: world.target.reset,
  spec: world.target.spec,
  exemptions: PERMITTED_FAILURES.server,
})

describe('claude-sdk conversation persistence', () => {
  it('mints the first SDK session and resumes it for every later turn', async () => {
    const local = makeWorld()
    const { driver, control } = local.target.createDriver()
    const runtime = driver as ClaudeSdkRuntime
    const session = await runtime.create(local.target.spec())
    await session.send(
      { id: 'turn-first', text: 'first' },
      { origin: 'human', delivery: 'when-ready' },
    )
    await control.completeTurn(session.binding.sessionId)
    await session.send(
      { id: 'turn-second', text: 'second' },
      { origin: 'human', delivery: 'when-ready' },
    )
    await control.completeTurn(session.binding.sessionId)
    expect(local.starts).toEqual([true, false])

    const resume = session.binding.resume
    if (!resume) throw new Error('fixture did not mint a Claude resume ref')
    await session.kill()
    const resumed = await runtime.resumeWithId(
      session.binding.sessionId,
      resume,
      local.target.spec(),
    )
    expect(resumed.binding.sessionId).toBe(session.binding.sessionId)
    expect(resumed.binding.resume).toEqual(resume)
    const before = await resumed.transcript.history({ limit: 10 }).then((page) => page.items)
    expect(before.map((item) => item.text)).toEqual([
      'first',
      'fixture reply',
      'second',
      'fixture reply',
    ])
    await resumed.send(
      { id: 'turn-third', text: 'third' },
      { origin: 'human', delivery: 'when-ready' },
    )
    await control.completeTurn(resumed.binding.sessionId)
    expect(local.starts.at(-1)).toBe(false)
    const after = await resumed.transcript.history({ limit: 10 }).then((page) => page.items)
    expect(after.map((item) => item.text)).toEqual([
      'first',
      'fixture reply',
      'second',
      'fixture reply',
      'third',
      'fixture reply',
    ])
    local.cleanup()
  })
})
describe('claude-sdk queue teardown', () => {
  it('reports every accepted queued turn exactly once when teardown wins', async () => {
    const local = makeWorld()
    const { driver } = local.target.createDriver()
    const session = await driver.create(local.target.spec())
    await session.send(
      { id: 'active', text: 'active' },
      { origin: 'human', delivery: 'when-ready' },
    )
    const first = await session.send(
      { id: 'queued-one', text: 'queued one' },
      { origin: 'human', delivery: 'queue' },
    )
    const second = await session.send(
      { id: 'queued-two', text: 'queued two' },
      { origin: 'human', delivery: 'queue' },
    )
    expect(first.outcome).toBe('queued')
    expect(second.outcome).toBe('queued')
    await expect(session.hibernate()).resolves.toEqual({ ok: true })
    await session.stop()
    expect(local.abandonments).toEqual([
      {
        sessionId: session.binding.sessionId,
        turnIds: ['queued-one', 'queued-two'],
        reason: 'teardown',
      },
    ])
    local.cleanup()
  })
})
describe('claude-sdk lifecycle cleanup', () => {
  it('interrupts and disposes an in-flight process-per-turn child on kill', async () => {
    const local = makeWorld()
    const { driver } = local.target.createDriver()
    const session = await driver.create(local.target.spec())
    await session.send({ text: 'work' }, { origin: 'human', delivery: 'when-ready' })
    const child = local.children.at(-1)
    await session.kill()
    expect(await session.health()).toMatchObject({ alive: false })
    expect(child).toMatchObject({ interrupted: true, disposed: true })
    local.cleanup()
  })
})

describe('claude-sdk compaction on request (POD-7657)', () => {
  it('sends the CLI its own /compact line, never under an open turn', async () => {
    const local = makeWorld()
    const { driver, control } = local.target.createDriver()
    const runtime = driver as ClaudeSdkRuntime
    const session = await runtime.create(local.target.spec())
    await session.send(
      { id: 'turn-first', text: 'first' },
      { origin: 'human', delivery: 'when-ready' },
    )
    expect(await session.compact?.()).toMatchObject({ reason: 'busy' })
    await control.completeTurn(session.binding.sessionId)

    expect(await session.compact?.()).toEqual({ ok: true })
    await control.completeTurn(session.binding.sessionId)
    const history = await session.transcript.history({ limit: 10 }).then((page) => page.items)
    expect(history.filter((item) => item.role === 'user').map((item) => item.text)).toEqual([
      'first',
      '/compact',
    ])
    local.cleanup()
  })
})
