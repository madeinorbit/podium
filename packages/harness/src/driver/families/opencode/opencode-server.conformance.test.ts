/**
 * THE opencode SERVER DRIVER UNDER THE CONFORMANCE CORPUS — ZERO EXEMPTIONS
 * BEYOND THE ONE ITS FAMILY CARRIES (POD-1761 W5; plan §5).
 *
 * ---------------------------------------------------------------------------
 * WHAT IS REAL HERE AND WHAT IS FAKE
 * ---------------------------------------------------------------------------
 *
 * REAL: every line of the driver, the client, the SSE parser, the event mapping,
 * the receipt logic, the interaction reconciliation — and the TRANSPORT. The
 * server on the other end is a real `node:http` listener on a real loopback
 * port, speaking the shapes recorded from opencode 1.18.16, enforcing the same
 * Basic-auth check. The unauthenticated-connection refusal is proved by opening
 * an actual connection with no credentials.
 *
 * FAKE: the agent. No model runs, no PTY exists, nothing waits out a timing
 * ladder. That is what makes this the epic's first driver whose conformance run
 * is deterministic end to end — the terminal driver had to virtualize a clock to
 * get here, and this one simply has no clock to virtualize.
 *
 * ---------------------------------------------------------------------------
 * THE EXEMPTION LIST IS THE HEADLINE
 * ---------------------------------------------------------------------------
 *
 * `SERVER_PERMITTED_FAILURES` is `['no-native-steer']` and nothing else. The two
 * that matter — `unverified-send` and `at-least-once-interactions` — are the
 * terminal family's, this driver claims neither, and the corpus refuses a driver
 * that claims a weakness its family does not permit AND one that exhibits a
 * weakness it did not claim. `no-native-steer` is on the row because opencode
 * has no steer verb; the argument, and the measurement behind it, are in
 * `../../permitted-failures.ts`.
 */

import type { SessionId, TranscriptItem } from '@podium/model'
import { describe, expect, it, vi } from 'vitest'
import { streamItemIdOf } from '../../../store/stream-identity.js'
import { DriverRefusalError } from '../../errors.js'
import type { RuntimeEvent } from '../../events.js'
// `assertAttachHonoursOneControlLease` is the assertion, not a copy of it: the
// refusal arm below is judged by the same corpus function the run judges its
// endpoint arm with. Imported from the module rather than the `testing/` barrel
// because the barrel is the corpus's surface to curate, and this file has no
// business widening it.
import { assertAttachHonoursOneControlLease } from '../../testing/conformance/suite.js'
import {
  testEngineTerms,
  testHarnessContext,
  testSessionTerms,
} from '../../testing/harness-context.js'
import type { ConformanceControl, ConformanceTarget } from '../../testing/index.js'
import { createMemoryDriverSlots, runConformance } from '../../testing/index.js'
import { attachmentKindFor } from '../../turns.js'
import type { EngineBindingRecords } from '../engine-supervision.js'
import { createOpencodeClient, type OpencodeClient } from './client.js'
import { partToItems } from './map.js'
import { SERVER_PERMITTED_FAILURES } from './permitted-failures.js'
import {
  createOpencodeRuntime,
  type OpencodeJournalEntry,
  type OpencodeRuntime,
  type OpencodeRuntimeHost,
  type OpencodeServerEndpoint,
} from './runtime.js'
import {
  type FakeOpencodeServer,
  type FakeOpencodeSession,
  startFakeOpencodeServer,
} from './test-support/fake-server.js'

/**
 * A server per session, started on demand and remembered.
 *
 * SYNCHRONOUS CONTROL OVER AN ASYNCHRONOUS WORLD is the only awkward part of
 * this fixture, and it is the corpus's shape rather than a defect: `askInteraction`
 * returns a `string`, not a promise. The fake's ask is therefore recorded in the
 * server's pending list SYNCHRONOUSLY (so a `GET /permission` immediately after
 * sees it) and ALSO announced on the SSE stream (so a live consumer sees it the
 * way opencode delivers it). The driver reconciles against the list before every
 * `send`/`interactions`/unknown `answer`, which is exactly why it does not
 * depend on the stream having arrived — and that reconciliation is not a test
 * affordance: it is what makes an ask raised while a socket was down, or
 * answered at an attached TUI, visible at all.
 */
interface WorldOptions {
  /**
   * WHICH ATTACH MODES THIS MACHINE CAN RUN `opencode attach <url>` FOR. A host
   * fact, not a driver fact — the capability declares `client` in every one of
   * them, and what changes is whether this box can start one.
   *
   *   `true` (default)     both, the ordinary machine;
   *   `false`              neither — nowhere to run a terminal at all;
   *   `'spectators-only'`  a stream for watchers, but no CONTROL terminal.
   *
   * The driver turns each `undefined` into the corpus's typed refusal; see
   * `attachClient`. The third is not a hypothetical shape invented for a test:
   * it is a box that can pipe a read-only stream out but has no seat to put a
   * controlling human in, and it is the ONLY host on which the corpus reaches
   * its refused-TAKEOVER assertion — see the second `describe` below.
   */
  hostsClientTerminals?: boolean | 'spectators-only'
  stageAttachment?: OpencodeRuntimeHost['stageAttachment']
  makeClient?: (config: Parameters<typeof createOpencodeClient>[0]) => OpencodeClient
}

function makeWorld(options: WorldOptions = {}): {
  target: ConformanceTarget
  prompt(sessionId: SessionId): ReturnType<FakeOpencodeServer['lastPrompt']>
  summaries(sessionId: SessionId): ReturnType<FakeOpencodeServer['summaries']>
  failTurn(sessionId: SessionId): void
  goBusy(sessionId: SessionId): void
  goIdle(sessionId: SessionId): void
  observed: Array<{ sessionId: SessionId; model: string; effort?: string }>
  /** The same channel with the error the caller names — `MessageAborted` is the
   *  one opencode sends for a cancelled turn (POD-2792). */
  emitSessionError(sessionId: SessionId, error: { name: string; message: string }): void
  /** One raw event on the session's server, under its opencode id (POD-9068). */
  emit(
    sessionId: SessionId,
    type: string,
    properties: (opencodeId: string) => Record<string, unknown>,
  ): void
} {
  const hostsClientTerminals = options.hostsClientTerminals ?? true
  let runtime: OpencodeRuntime | undefined
  let seq = 0
  const servers = new Map<SessionId, FakeOpencodeServer>()
  const opencodeIds = new Map<SessionId, string>()
  const secretRefused = new Map<SessionId, boolean>()
  const started: FakeOpencodeServer[] = []
  /** ONE conversation store for every server this world starts — opencode's
   *  shared sqlite, which outlives any single `opencode serve`. See
   *  `startFakeOpencodeServer`'s `store` for why a private map per server
   *  modelled the wrong world. */
  const store = new Map<string, FakeOpencodeSession>()
  const entries = new Map<SessionId, OpencodeJournalEntry>()
  const observed: Array<{ sessionId: SessionId; model: string; effort?: string }> = []

  const bindings: EngineBindingRecords<OpencodeJournalEntry> = {
    recorded: (sessionId) => entries.get(sessionId),
    bound: (entry) => {
      entries.set(entry.sessionId, entry)
      opencodeIds.set(entry.sessionId, entry.opencodeSessionId)
    },
    released: (sessionId) => {
      entries.delete(sessionId)
    },
  }

  const endpointFor = (
    sessionId: SessionId,
    server: FakeOpencodeServer,
  ): OpencodeServerEndpoint => ({
    baseUrl: server.baseUrl,
    username: server.username,
    password: server.password,
    // EXACT identity. The corpus's `adopt` properties turn on this being stable
    // across a supervisor restart and unusable after a kill.
    process: {
      key: `fake-opencode-${sessionId}`,
      pid: server.pid,
      scopeUnit: `podium-${sessionId}.scope`,
    },
    stop: async () => {
      server.alive = false
      await server.close()
    },
    kill: async () => {
      server.alive = false
      await server.close()
      servers.delete(sessionId)
    },
    resources: () => ({ memoryBytes: 128 * 1024 * 1024, oomKills: 0 }),
  })

  const host: OpencodeRuntimeHost = {
    ...testEngineTerms(),
    harnessContextFor: async () => testHarnessContext({ kind: 'opencode' }),
    promptRecordTimeoutMs: 100,
    reportObservedConfiguration: (input) => observed.push(input),
    stageAttachment:
      options.stageAttachment ??
      (async ({ source }) => {
        const id = 'attachment-' + ++seq
        return {
          id,
          path: '/tmp/' + id + '-' + source.filename,
          filename: source.filename,
          mediaType: source.mediaType,
          kind: attachmentKindFor(source.mediaType),
        }
      }),
    async launch(input) {
      const server = await startFakeOpencodeServer({
        username: input.username,
        password: input.secret,
        store,
      })
      started.push(server)
      servers.set(input.sessionId, server)
      // THE REFUSAL, MEASURED AT LAUNCH. A real connection with no credentials,
      // against this session's real listener; the answer is cached because the
      // corpus's control surface for it is synchronous. Nothing about it is
      // simulated.
      secretRefused.set(input.sessionId, await server.probeWithoutSecret())
      return endpointFor(input.sessionId, server)
    },

    async adopt(binding) {
      const server = servers.get(binding.sessionId)
      // A killed server is gone from the map, so `adopt` correctly refuses —
      // which is the property "refuses to adopt a binding whose process did not
      // survive" reaching the code that decides it.
      if (!server || !server.alive) return undefined
      return endpointFor(binding.sessionId, server)
    },

    async attachClient(input) {
      /**
       * `opencode attach <url>` would run here on a real host — and on a host
       * with nowhere to run one, NOTHING would (POD-2059's shape).
       *
       * This used to return an endpoint unconditionally, and the comment that
       * stood here said why honestly: the fixture only had to prove the driver
       * produced the endpoint VARIANT its capability declares, because that was
       * the only thing the corpus asked. It is what made the corpus's refusal
       * arm dormant — every landed fixture hosted a client, so no target ever
       * reached it.
       *
       * `undefined` is the host contract's "this machine hosts no terminal", and
       * it is a per-MACHINE fact rather than a per-driver one: the capability
       * still declares `client`, because the variant this family produces does
       * not change with the host. What changes is whether this box can run one,
       * and the driver turns that into the typed refusal the corpus branches on.
       *
       * AND THE ANSWER MAY DEPEND ON THE MODE, which is what makes the corpus's
       * second refusal assertion reachable at all. `input.mode` has always been
       * on the host contract — a real host needs it to decide what to spawn —
       * and a machine that can hand a watcher a read-only stream while refusing
       * to seat a controller is the one shape under which a TAKEOVER gets
       * refused after a peek has already succeeded.
       */
      if (hostsClientTerminals === false) return undefined
      if (hostsClientTerminals === 'spectators-only' && input.mode === 'takeover') return undefined
      return { streamId: `oc-attach-${input.sessionId}`, warmTtlMs: 300_000 }
    },

    async readHistory(session, range) {
      const segmentId = `history:${session.sessionId}:${session.resume?.value ?? ''}`
      if (range.from && (range.from.segmentId !== segmentId || !range.from.pathHint)) {
        throw new DriverRefusalError(
          { reason: 'invalid_value', detail: 'foreign history cursor' },
          'transcript.history',
        )
      }
      const opencodeId = session.resume?.value ?? opencodeIds.get(session.sessionId) ?? ''
      const items = opencodeId ? storeItemsFor(opencodeId) : []
      // Store cursors carry the anchor as an index string in `pathHint`.
      const anchor = range.from?.pathHint ? Number.parseInt(range.from.pathHint, 10) : undefined
      const direction = range.direction ?? 'before'
      const limit = range.limit
      let page: TranscriptItem[]
      let start: number
      let end: number
      if (direction === 'after') {
        start = anchor === undefined || Number.isNaN(anchor) ? 0 : anchor + 1
        end = Math.min(items.length, start + limit)
        page = items.slice(start, end)
      } else {
        end = anchor === undefined || Number.isNaN(anchor) ? items.length : anchor
        start = Math.max(0, end - limit)
        page = items.slice(start, end)
      }
      const cursor = (index: number) => ({ segmentId, pathHint: String(index), components: {} })
      return {
        items: page,
        ...(page.length ? { head: cursor(start), tail: cursor(end - 1) } : {}),
        hasMore: direction === 'after' ? end < items.length : start > 0,
      }
    },

    bindings,
    now: () => Date.UTC(2026, 7, 14) + seq * 1000,
    randomSecret: () => `fake-secret-${++seq}`,
    mintSessionId: () => `oc-session-${++seq}` as SessionId,
    makeClient: options.makeClient ?? ((config) => createOpencodeClient(config)),
  }

  const serverFor = (sessionId: SessionId): FakeOpencodeServer => {
    const server = servers.get(sessionId)
    if (!server) throw new Error(`no fake opencode server for ${sessionId}`)
    return server
  }
  const opencodeIdFor = (sessionId: SessionId): string => {
    const id = opencodeIds.get(sessionId)
    if (!id) throw new Error(`no opencode session id recorded for ${sessionId}`)
    return id
  }

  /**
   * THE FAKE STORE READ, through the same mapper the Store uses.
   *
   * The fake keeps per-session messages (the on-disk conversation the real
   * Store would parse from sqlite). History maps them with `partToItems` —
   * the same live-shape mapping the driver's old `client.messages()` read
   * used. What matters for the conformance property is the SOURCE: this reads
   * the store map, never the live `GET /session/{id}/message` RPC, so a driver
   * that regressed to the live call would still agree here — the armed proof
   * for this family is the production sqlite test in `engine-host.test.ts`,
   * where an empty `readHistory` turns the new assertions red.
   */
  const storeItemsFor = (opencodeSessionId: string): TranscriptItem[] => {
    const session = store.get(opencodeSessionId)
    if (!session) return []
    const items: TranscriptItem[] = []
    for (const message of session.messages) {
      for (const part of message.parts) {
        items.push(...partToItems(opencodeSessionId, message.info as never, part as never))
      }
    }
    return items
  }

  /** Distinct message/part ids per streamed reply, so two turns in one property
   *  cannot alias each other's fragments. */
  let streamSeq = 0
  /** The part `streamOpenAssistantText` writes into, per session (POD-9051). */
  const openParts = new Map<SessionId, { messageId: string; partId: string }>()

  const control: ConformanceControl = {
    askInteraction(sessionId, spec) {
      const server = serverFor(sessionId)
      const opencodeId = opencodeIdFor(sessionId)
      const ask = typeof spec === 'string' ? { kind: spec } : spec
      if (ask.kind === 'question') {
        const payload = 'payload' in ask ? ask.payload : undefined
        const prompts =
          payload && 'questions' in payload
            ? payload.questions.map((question) => ({
                question: question.question,
                header: question.header ?? 'Choice',
                options: question.options.map((option) => ({
                  label: option.label,
                  description: option.description ?? '',
                })),
              }))
            : [
                {
                  question: 'Which way?',
                  header: 'Direction',
                  options: [
                    { label: 'Left', description: 'go left' },
                    { label: 'Right', description: 'go right' },
                  ],
                },
              ]
        return server.askQuestion({ sessionID: opencodeId, questions: prompts })
      }
      /**
       * EVERY OTHER KIND ARRIVES AS A PERMISSION, AND THAT IS HONEST RATHER
       * THAN CONVENIENT.
       *
       * opencode's protocol has two ask channels — permission and question — and
       * this driver DECLARES exactly those two in its capabilities. The corpus
       * now asks in a kind the driver declares (POD-2023 changed the
       * phase-independence property to read the declaration), so a bare
       * `'permission'` and the declared-kind path both land here. A spec naming
       * a kind opencode has no channel for would be a corpus asking a driver to
       * fabricate an ask its harness cannot produce, and the fixture would
       * rather raise the nearest REAL channel than invent a fake one.
       */
      const payload = 'payload' in ask ? (ask.payload as Record<string, unknown>) : {}
      const toolName =
        typeof payload.toolName === 'string' ? payload.toolName.toLowerCase() : 'bash'
      return server.askPermission({
        sessionID: opencodeId,
        permission: toolName,
        patterns: ['echo hello'],
        metadata: { command: 'echo hello' },
        always: payload.canAlwaysAllow === true ? ['echo *'] : [],
      })
    },

    reaskInteraction(sessionId, previous) {
      // The server family does not claim `at-least-once`, so the corpus never
      // reaches this — but a duplicate ask is still what a re-ask MEANS, and
      // returning the same id would make a future property silently vacuous.
      void previous
      return control.askInteraction(sessionId, 'permission')
    },

    completeTurn(sessionId) {
      serverFor(sessionId).goIdle(opencodeIdFor(sessionId))
    },

    /**
     * THE RECORDED SHAPE, NOT A CONVENIENT ONE.
     *
     * Replayed from `__fixtures__/events-turn.json`, which is what opencode
     * 1.18.16 actually emitted for a two-token reply: the assistant message, an
     * EMPTY text part carrying `time:{start}`, the `message.part.delta` run, and
     * a closing `message.part.updated` carrying the whole text and
     * `time:{start,end}`.
     *
     * The closing time is the fixture detail that matters and the one a
     * hand-written stub would have left out. `stampOpencodeItems` puts
     * `time.end ?? time.start` in the cursor's `offset`, so the authoritative
     * item's cursor differs from every partial's — which is exactly how the
     * fragments came to carry an identity no consumer could join, and exactly
     * what this fixture makes the corpus able to see.
     */
    /** Deltas into one text part that is never closed: no final
     *  `message.part.updated`, and a second call continues the part (POD-9051). */
    async streamOpenAssistantText(sessionId, chunks) {
      const server = serverFor(sessionId)
      const opencodeId = opencodeIdFor(sessionId)
      let open = openParts.get(sessionId)
      if (!open) {
        open = { messageId: `msg_open_${streamSeq++}`, partId: `prt_open_${streamSeq++}` }
        openParts.set(sessionId, open)
        const start = Date.now()
        server.emit('message.updated', {
          sessionID: opencodeId,
          info: {
            id: open.messageId,
            role: 'assistant',
            sessionID: opencodeId,
            time: { created: start },
          },
        })
        server.emit('message.part.updated', {
          sessionID: opencodeId,
          part: {
            type: 'text',
            text: '',
            messageID: open.messageId,
            sessionID: opencodeId,
            id: open.partId,
            time: { start },
          },
          time: start,
        })
      }
      for (const chunk of chunks) {
        server.emit('message.part.delta', {
          sessionID: opencodeId,
          messageID: open.messageId,
          partID: open.partId,
          field: 'text',
          delta: chunk,
        })
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    },
    async streamAssistantText(sessionId, chunks) {
      const server = serverFor(sessionId)
      const opencodeId = opencodeIdFor(sessionId)
      const messageId = `msg_stream_${streamSeq++}`
      const partId = `prt_stream_${streamSeq++}`
      const start = Date.now()
      const requestedModel = server.lastPrompt(opencodeId)?.model
      server.emit('message.updated', {
        sessionID: opencodeId,
        info: {
          id: messageId,
          role: 'assistant',
          sessionID: opencodeId,
          time: { created: start },
          ...(requestedModel
            ? { providerID: requestedModel.providerID, modelID: requestedModel.modelID }
            : {}),
        },
      })
      const part = (text: string, time: Record<string, number>): Record<string, unknown> => ({
        type: 'text',
        text,
        messageID: messageId,
        sessionID: opencodeId,
        id: partId,
        time,
      })
      server.emit('message.part.updated', {
        sessionID: opencodeId,
        part: part('', { start }),
        time: start,
      })
      let text = ''
      for (const chunk of chunks) {
        text += chunk
        server.emit('message.part.delta', {
          sessionID: opencodeId,
          messageID: messageId,
          partID: partId,
          field: 'text',
          delta: chunk,
        })
      }
      // A field the driver must DROP, and an empty delta it must drop too —
      // both real arms of the protocol, and both silently forwarded before the
      // driver grew its filters.
      server.emit('message.part.delta', {
        sessionID: opencodeId,
        messageID: messageId,
        partID: partId,
        field: 'reasoning',
        delta: 'not text',
      })
      server.emit('message.part.delta', {
        sessionID: opencodeId,
        messageID: messageId,
        partID: partId,
        field: 'text',
        delta: '',
      })
      server.emit('message.part.updated', {
        sessionID: opencodeId,
        part: part(text, { start, end: start + 1 }),
        time: start + 1,
      })
      // The SSE hop is a real socket. Let the driver's reader drain it before
      // the corpus asks what it saw, or the assertion races the transport
      // rather than measuring the driver.
      await new Promise((resolve) => setTimeout(resolve, 20))
    },

    failTurn(sessionId) {
      serverFor(sessionId).emit('session.error', {
        sessionID: opencodeIdFor(sessionId),
        error: { name: 'ProviderError', message: 'fixture provider failure' },
      })
    },

    processEvent(sessionId, ev) {
      if (ev.ev !== 'exited') return
      const server = serverFor(sessionId)
      server.alive = false
      void server.close()
    },

    textDeliveries(sessionId) {
      // COUNTED WHERE THE WORDS ARRIVE: one accepted `prompt_async` POST is one
      // delivery of the caller's turn. That satisfies the counting rules on
      // `ConformanceControl.textDeliveries` without a change, and the reason is
      // structural rather than lucky — this driver POSTs at the DRAIN
      // (`drainQueue` → `deliver`), never at the queued `send()`, and it has no
      // native steer to miss.
      return serverFor(sessionId).promptCount(opencodeIdFor(sessionId))
    },

    failNextVerification(sessionId) {
      // The measured v1 gap: a 204 with no stored text part cannot confirm it.
      serverFor(sessionId).omitNextPromptRecord()
    },

    model: {
      // `provider/model` is the only shape this family accepts — a bare id has
      // no provider to send it to and the driver drops it. The variant is the
      // effort, and it travels beside the model rather than inside it, so a
      // wake could lose either one alone.
      policy: () => ({ model: 'anthropic/claude-sonnet-4', effort: 'thinking' }),
      // KEEPS THE `provider/model` SHAPE. A bare id here would make the
      // configure properties fail for the reason the driver refuses it, not for
      // the reason they are testing.
      alternate: () => ({ model: 'anthropic/claude-opus-4-1', effort: 'high' }),
      // READ OFF THE SERVER: the prompt body it actually received.
      requested: (sessionId) => {
        const body = serverFor(sessionId).lastPrompt(opencodeIdFor(sessionId))
        if (!body) return undefined
        return {
          ...(body.model ? { model: `${body.model.providerID}/${body.model.modelID}` } : {}),
          ...(body.variant ? { effort: body.variant } : {}),
        }
      },
    },

    restartSupervisor() {
      // Handles die; the SERVERS do not. That is a daemon restart, and it is
      // what `adopt()` then has to find.
      for (const sessionId of [...servers.keys()]) runtime?.forget(sessionId)
    },

    connectWithoutSecret(sessionId) {
      // The cached result of a REAL credential-free request made at launch, to
      // this session's REAL listener. See `host.launch`.
      return { refused: secretRefused.get(sessionId) === true }
    },

    /**
     * THE STORE'S OWN READ, straight off the fake store map — no driver, no
     * RPC. The suite compares it against `transcript.history` after a turn;
     * the two agree exactly when the driver delegates to the injected Store
     * port.
     */
    async readStoreHistory(sessionId) {
      const opencodeId = opencodeIds.get(sessionId)
      if (!opencodeId) return []
      return storeItemsFor(opencodeId)
    },
  }

  return {
    observed,
    prompt: (sessionId) => serverFor(sessionId).lastPrompt(opencodeIdFor(sessionId)),
    summaries: (sessionId) => serverFor(sessionId).summaries(opencodeIdFor(sessionId)),
    goBusy: (sessionId) => serverFor(sessionId).goBusy(opencodeIdFor(sessionId)),
    goIdle: (sessionId) => serverFor(sessionId).goIdle(opencodeIdFor(sessionId)),
    failTurn: (sessionId) =>
      serverFor(sessionId).emit('session.error', {
        sessionID: opencodeIdFor(sessionId),
        error: { name: 'ProviderError', message: 'fixture provider failure' },
      }),
    /** The same channel with the error the caller names — `MessageAborted` is
     *  the one opencode sends for a cancelled turn (POD-2792). */
    emitSessionError: (sessionId: SessionId, error: { name: string; message: string }) =>
      serverFor(sessionId).emit('session.error', {
        sessionID: opencodeIdFor(sessionId),
        error,
      }),
    emit: (sessionId, type, properties) =>
      serverFor(sessionId).emit(type, properties(opencodeIdFor(sessionId))),

    target: {
      name: 'opencode-server',
      family: 'server',
      createDriver: () => {
        runtime = createOpencodeRuntime(host, createMemoryDriverSlots())
        return { driver: runtime.driver, control }
      },
      reset: () => {
        runtime?.dispose()
        runtime = undefined
        for (const server of started.splice(0)) void server.close()
        servers.clear()
        // The store is per-WORLD, not per-server, but a property must not
        // inherit a previous property's conversations.
        store.clear()
        opencodeIds.clear()
        secretRefused.clear()
        entries.clear()
        seq = 0
      },
      spec: () => ({
        harness: 'opencode',
        ...testSessionTerms(),
        harnessContext: testHarnessContext({ kind: 'opencode' }),
        selection: { auth: 'api-key', platform: 'linux', available: ['opencode-server'] },
        workdir: '/tmp/conformance-opencode',
        model: {},
        instructions: { supported: false, reason: 'fixture' },
        mcpServers: { supported: false, reason: 'fixture' },
      }),
    },
  }
}

const { target } = makeWorld()

describe('opencode completed-turn configuration observation', () => {
  it('reports provider message fields without promoting the requested variant', async () => {
    const world = makeWorld()
    const { driver, control } = world.target.createDriver()
    try {
      const handle = await driver.create({
        ...world.target.spec(),
        model: { model: 'anthropic/claude-opus-4-1', effort: 'high' },
      })
      await handle.send(
        { text: 'use the configured pair' },
        { origin: 'human', delivery: 'when-ready' },
      )
      expect(world.observed).toEqual([])
      expect(world.prompt(handle.binding.sessionId)).toMatchObject({
        model: { providerID: 'anthropic', modelID: 'claude-opus-4-1' },
        variant: 'high',
      })

      const streamAssistantText = control.streamAssistantText
      if (!streamAssistantText) {
        throw new Error('the OpenCode conformance fixture must stream assistant text')
      }
      await streamAssistantText(handle.binding.sessionId, ['done'])
      expect(world.observed).toEqual([])

      await control.completeTurn(handle.binding.sessionId)
      await vi.waitFor(() =>
        expect(world.observed).toEqual([
          {
            sessionId: handle.binding.sessionId,
            model: 'anthropic/claude-opus-4-1',
          },
        ]),
      )
    } finally {
      world.target.reset()
    }
  })
})

describe('opencode provider failure detail', () => {
  it('carries the provider text on the normalized state event', async () => {
    const world = makeWorld()
    const { driver } = world.target.createDriver()
    try {
      const handle = await driver.create(world.target.spec())
      const events: RuntimeEvent[] = []
      const collect = (async () => {
        for await (const event of handle.events('bootstrap')) {
          events.push(event)
          if (event.t === 'state' && event.change.kind === 'turn_failed') break
        }
      })()
      await handle.send({ text: 'hello' }, { origin: 'human', delivery: 'when-ready' })
      world.failTurn(handle.binding.sessionId)
      await collect

      expect(
        events.find((event) => event.t === 'state' && event.change.kind === 'turn_failed'),
      ).toMatchObject({
        t: 'state',
        change: {
          kind: 'turn_failed',
          errorClass: 'provider-error',
          retryable: true,
          detail: expect.stringContaining('fixture provider failure'),
        },
      })
    } finally {
      world.target.reset()
    }
  })

  /**
   * ASSERT ON WHAT THE DAEMON ACTUALLY SHIPS (POD-2811).
   *
   * The test above passed throughout the bug it was written to catch. It reads
   * the EVENT, and the badge is not the event: the daemon answers every `state`
   * frame by calling `handle.state()` and sending THAT
   * (`apps/daemon/src/runtime/opencode-driver.ts` — "the driver's own folded
   * projection"). `closeTurn` emitted `turn_failed` carrying the reason and
   * opencode's own error text, then overwrote the projection with a bare
   * `{ phase: 'errored' }`.
   *
   * MEASURED ON A REAL PROVIDER, not imagined: a session on
   * `opencode/laguna-s-2.1-free`, retired from opencode's gateway, went red in
   * 10.2s and read `errorClass=(none) detail=(none)` for the next three minutes.
   * Red with nothing to say is barely better than silence.
   */
  it('leaves the badge errored, with the class and detail an operator can read', async () => {
    const world = makeWorld()
    const { driver } = world.target.createDriver()
    try {
      const handle = await driver.create(world.target.spec())
      const events: RuntimeEvent[] = []
      const collect = (async () => {
        for await (const event of handle.events('bootstrap')) {
          events.push(event)
          if (event.t === 'state' && event.change.kind === 'turn_failed') break
        }
      })()
      await handle.send({ text: 'hello' }, { origin: 'human', delivery: 'when-ready' })
      world.failTurn(handle.binding.sessionId)
      await collect

      expect(await handle.state()).toMatchObject({
        phase: 'errored',
        error: {
          class: 'provider-error',
          retryable: true,
          detail: expect.stringContaining('fixture provider failure'),
        },
      })
      // The snapshot a rebind reads agrees with the badge.
      expect((await handle.snapshot()).state).toMatchObject({
        phase: 'errored',
        error: { class: 'provider-error' },
      })
    } finally {
      world.target.reset()
    }
  })
})
describe('OpenCode provider-started turns', () => {
  it('projects working when an attached TUI starts a turn', async () => {
    const world = makeWorld()
    const { driver } = world.target.createDriver()
    try {
      const handle = await driver.create(world.target.spec())
      world.goBusy(handle.binding.sessionId)
      await vi.waitFor(async () => expect((await handle.state()).phase).toBe('working'))
      world.goIdle(handle.binding.sessionId)
      await vi.waitFor(async () => expect((await handle.state()).phase).toBe('idle'))
    } finally {
      world.target.reset()
    }
  })
})

describe('OpenCode interrupt request truthfulness', () => {
  const interruptMarks = (events: RuntimeEvent[]) =>
    events.filter(
      (event) =>
        event.t === 'item' &&
        event.item.kind === 'complete' &&
        event.item.item.event === 'interrupt',
    )

  const collect = (
    handle: { events(provenance: 'bootstrap'): AsyncIterable<RuntimeEvent> },
    events: RuntimeEvent[],
  ) => {
    void (async () => {
      try {
        for await (const event of handle.events('bootstrap')) events.push(event)
      } catch {}
    })()
  }

  const rejectingWorld = () =>
    makeWorld({
      makeClient: (config) => {
        const client = createOpencodeClient(config)
        return {
          ...client,
          abort: async () => {
            throw new Error('abort delivery rejected')
          },
        }
      },
    })

  it('clears a rejected direct interrupt before an unrelated idle', async () => {
    const world = rejectingWorld()
    const { driver } = world.target.createDriver()
    try {
      const handle = await driver.create(world.target.spec())
      const events: RuntimeEvent[] = []
      collect(handle, events)
      await handle.send({ text: 'long task' }, { origin: 'human', delivery: 'when-ready' })
      await expect(handle.interrupt()).rejects.toThrow('abort delivery rejected')
      world.goIdle(handle.binding.sessionId)
      await vi.waitFor(async () => expect((await handle.state()).phase).toBe('idle'))
      expect(interruptMarks(events)).toEqual([])
    } finally {
      world.target.reset()
    }
  })

  it('returns a typed refusal for rejected interrupt delivery without a stale mark', async () => {
    const world = rejectingWorld()
    const { driver } = world.target.createDriver()
    try {
      const handle = await driver.create(world.target.spec())
      const events: RuntimeEvent[] = []
      collect(handle, events)
      await handle.send({ text: 'long task' }, { origin: 'human', delivery: 'when-ready' })
      await expect(
        handle.send({ text: 'replacement' }, { origin: 'human', delivery: 'interrupt' }),
      ).resolves.toMatchObject({ outcome: 'refused', refusal: { reason: 'not_running' } })
      world.goIdle(handle.binding.sessionId)
      await vi.waitFor(async () => expect((await handle.state()).phase).toBe('idle'))
      expect(interruptMarks(events)).toEqual([])
    } finally {
      world.target.reset()
    }
  })

  it('shares overlapping abort callers so one success owns one confirmed mark', async () => {
    let release: (() => void) | undefined
    const accepted = new Promise<void>((resolve) => {
      release = resolve
    })
    let abortCalls = 0
    const world = makeWorld({
      makeClient: (config) => {
        const client = createOpencodeClient(config)
        return {
          ...client,
          abort: async () => {
            abortCalls += 1
            await accepted
          },
        }
      },
    })
    const { driver } = world.target.createDriver()
    try {
      const handle = await driver.create(world.target.spec())
      const events: RuntimeEvent[] = []
      collect(handle, events)
      await handle.send({ text: 'long task' }, { origin: 'human', delivery: 'when-ready' })
      const first = handle.interrupt()
      const second = handle.interrupt()
      release?.()
      await Promise.all([first, second])
      expect(abortCalls).toBe(1)
      world.goIdle(handle.binding.sessionId)
      await vi.waitFor(async () => expect((await handle.state()).phase).toBe('idle'))
      expect(interruptMarks(events)).toEqual([])
      expect(
        events.filter(
          (event) =>
            event.t === 'turn' && event.ev.ev === 'completed' && event.ev.verdict === 'interrupted',
        ),
      ).toHaveLength(1)
    } finally {
      world.target.reset()
    }
  })
})

/**
 * AN ABORTED TURN IS INTERRUPTED, NOT BROKEN (POD-2792).
 *
 * opencode signals a cancelled turn as `session.error` with `MessageAborted`,
 * and this driver classified it as `interrupted` and then closed the turn as
 * FAILED anyway — so a session the operator stopped went to `phase: errored`
 * carrying no error at all, while codex reached `idle` from the same button.
 * Nothing covered the mapping: `MessageAborted` appeared exactly once in this
 * package, in the classifier, and no test named it.
 */
describe('an aborted opencode turn', () => {
  const abortTurn = (world: ReturnType<typeof makeWorld>, sessionId: SessionId) =>
    world.emitSessionError(sessionId, {
      name: 'MessageAborted',
      message: 'the turn was aborted',
    })

  it('closes as completed with the interrupted verdict, never as a failure', async () => {
    const world = makeWorld()
    const { driver } = world.target.createDriver()
    try {
      const handle = await driver.create(world.target.spec())
      const events: RuntimeEvent[] = []
      const collect = (async () => {
        for await (const event of handle.events('bootstrap')) {
          events.push(event)
          if (event.t === 'state' && event.change.kind === 'turn_completed') break
          if (event.t === 'state' && event.change.kind === 'turn_failed') break
        }
      })()
      await handle.send({ text: 'a long task' }, { origin: 'human', delivery: 'when-ready' })
      abortTurn(world, handle.binding.sessionId)
      await collect

      // The VERDICT, from the provider's own word for what happened.
      expect(
        events.find((event) => event.t === 'state' && event.change.kind === 'turn_completed'),
      ).toMatchObject({
        t: 'state',
        change: { kind: 'turn_completed', verdict: { kind: 'interrupted' } },
      })
      // And nothing that would paint the session as errored.
      expect(
        events.filter((event) => event.t === 'state' && event.change.kind === 'turn_failed'),
      ).toEqual([])
      expect(events.filter((event) => event.t === 'turn' && event.ev.ev === 'failed')).toEqual([])
    } finally {
      world.target.reset()
    }
  })

  /** The provider SQLite transcript owns the durable marker. The runtime fence
   * owns only the verdict, or one Stop becomes two differently-keyed items. */
  it('does not synthesize a second marker when idle precedes MessageAborted', async () => {
    const world = makeWorld()
    const { driver } = world.target.createDriver()
    try {
      const handle = await driver.create(world.target.spec())
      const events: RuntimeEvent[] = []
      void (async () => {
        try {
          for await (const event of handle.events('bootstrap')) events.push(event)
        } catch {}
      })()
      await handle.send({ text: 'a long task' }, { origin: 'human', delivery: 'when-ready' })
      await handle.interrupt()
      world.goIdle(handle.binding.sessionId)
      abortTurn(world, handle.binding.sessionId)

      await vi.waitFor(() =>
        expect(
          events.filter((event) => event.t === 'turn' && event.ev.ev === 'completed'),
        ).toHaveLength(1),
      )
      expect(
        events.filter(
          (event) =>
            event.t === 'item' &&
            event.item.kind === 'complete' &&
            event.item.item.event === 'interrupt',
        ),
      ).toEqual([])
      expect(
        events.find((event) => event.t === 'turn' && event.ev.ev === 'completed'),
      ).toMatchObject({ ev: { verdict: 'interrupted' } })
    } finally {
      world.target.reset()
    }
  })

  it('leaves the session idle and takeable, not stuck at working', async () => {
    const world = makeWorld()
    const { driver } = world.target.createDriver()
    try {
      const handle = await driver.create(world.target.spec())
      await handle.send({ text: 'a long task' }, { origin: 'human', delivery: 'when-ready' })
      await vi.waitFor(async () => expect((await handle.snapshot()).state.phase).toBe('working'))

      abortTurn(world, handle.binding.sessionId)

      await vi.waitFor(async () => expect((await handle.snapshot()).state.phase).toBe('idle'))
    } finally {
      world.target.reset()
    }
  })
})
describe('attachment file-part prompts', () => {
  it('returns a raw typed staging failure', async () => {
    const world = makeWorld({
      stageAttachment: async () => {
        throw new Error('disk full')
      },
    })
    const { driver } = world.target.createDriver()
    try {
      const handle = await driver.create(world.target.spec())
      await expect(
        handle.stageAttachment({
          bytes: new TextEncoder().encode('notes'),
          filename: 'notes.txt',
          mediaType: 'text/plain',
        }),
      ).resolves.toEqual({ reason: 'staging_failed', detail: 'Error: disk full' })
    } finally {
      world.target.reset()
    }
  })

  it('sends a staged image as a file part and any other file as its path (POD-6093)', async () => {
    const world = makeWorld()
    const { driver } = world.target.createDriver()
    try {
      const handle = await driver.create(world.target.spec())
      const shot = await handle.stageAttachment({
        bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
        filename: 'shot.png',
        mediaType: 'image/png',
      })
      const bundle = await handle.stageAttachment({
        bytes: new Uint8Array([0x50, 0x4b]),
        filename: 'bundle.zip',
        mediaType: 'application/zip',
      })
      if ('reason' in shot) throw new Error(shot.detail ?? shot.reason)
      if ('reason' in bundle) throw new Error(bundle.detail ?? bundle.reason)
      await handle.send(
        { text: 'read this', attachments: [shot, bundle] },
        { origin: 'human', delivery: 'when-ready' },
      )
      const url = new URL('file:///')
      url.pathname = shot.path
      // The zip is NOT a part: opencode hands a part to the provider by its
      // media type, and an `application/zip` part fails that turn and every
      // later one on the session.
      expect(world.prompt(handle.binding.sessionId)?.parts).toEqual([
        {
          type: 'text',
          text: `${bundle.path}\nread this`,
          id: expect.stringMatching(/^prt_000000000000/),
        },
        { type: 'file', mime: 'image/png', filename: 'shot.png', url: url.href },
      ])
    } finally {
      world.target.reset()
    }
  })
})

/**
 * THE OTHER ARM OF THE SAME PROPERTY, ON A HOST THAT HOSTS NO TERMINAL.
 *
 * `assertAttachHonoursOneControlLease` classifies every answer before judging it
 * and then branches: an endpoint must be of a kind the capability DECLARES, and
 * a refusal must be TYPED — and a refused attach must not be holding the lease.
 * The run above takes the ENDPOINT branch from its first `peek` and never comes
 * back, which is correct for a machine that can host a client and is exactly why
 * the refusal branch had no landed target reaching it.
 *
 * So the refusal arm gets the world it describes rather than a flag inside the
 * other one: same real driver, same real loopback server, one host fact changed.
 * The corpus's own property does the judging — this file only supplies the
 * machine — which is what keeps the assertion shared rather than re-stated here.
 *
 * WHY NOT A SECOND FULL `runConformance`. Nothing else in the corpus reads
 * `attachClient`, so a second whole-corpus pass would re-prove ~90 properties to
 * reach one branch. The suite exports this assertion for precisely this — see
 * its own note about the teeth tests.
 *
 * WHAT THIS STILL DOES NOT REACH, SAID PLAINLY, because this file's own thesis
 * is that undocumented dormancy is what goes stale. The refusal arm has two
 * assertions and only the weaker one runs here. A refused PEEK is judged for a
 * TYPED reason and for leaving the lease alone — but no mode-guarded
 * implementation can fail the second, since a peek never touches the lease. The
 * assertion with real teeth is the refused TAKEOVER ("a refused take-over kept
 * the control lease"), and this world cannot reach it:
 * `assertAttachHonoursOneControlLease` returns at the refused peek and never
 * asks for a takeover.
 *
 * Reaching it needs a host that hosts a SPECTATOR STREAM but no control
 * terminal, so the peek succeeds and only the takeover is refused — the shape
 * `attachLease: 'refuses-after-taking'` drives in `fake.test.ts:291`. That host
 * is the `describe` below (POD-2131), and it is where this driver's refused
 * take-over is judged; this world stops at the classification.
 */
describe('opencode-server on a host with nowhere to run a terminal', () => {
  it('refuses the attach, typed, and does not walk off with the lease', async () => {
    const world = makeWorld({ hostsClientTerminals: false })
    const { driver } = world.target.createDriver()
    try {
      const handle = await driver.create(world.target.spec())

      /**
       * THE ARM IS PINNED BEFORE THE PROPERTY RUNS, because the property is
       * satisfied by EITHER arm and would go green on this world without ever
       * reaching the refusal branch — which is the exact failure that made the
       * branch dormant in the first place, reproduced one level up. These two
       * assertions are what make the test below about the refusal.
       *
       * `supported` stays TRUE: this is a declared attach being refused by a
       * particular machine, not a family that has no terminal. The two reach
       * different branches of the property — the declared-gap arm asserts the
       * family may have no attach at all, and would say nothing about a machine
       * that simply cannot host one today.
       *
       * What the pin buys, exactly: it forces the classification path — a
       * refusal must be TYPED — to run. It does NOT reach the ordering
       * invariant; see the block above this `describe` for why, and for what
       * would.
       */
      expect(driver.capabilities().attach.supported).toBe(true)
      expect(await handle.attach({ mode: 'peek', holder: 'probe' })).toMatchObject({
        reason: 'unsupported',
      })

      await assertAttachHonoursOneControlLease(handle, driver.capabilities(), world.target.family)
    } finally {
      world.target.reset()
    }
  })
})

/**
 * THE HALF WITH THE TEETH: A REFUSED TAKE-OVER IS NOT HOLDING THE LEASE
 * (POD-2131; the invariant is POD-2059's, the assertion is POD-2085's).
 *
 * ---------------------------------------------------------------------------
 * THE MACHINE
 * ---------------------------------------------------------------------------
 *
 * A box that can pipe a read-only stream to watchers and has no seat to put a
 * controlling human in. Peek succeeds, take-over is refused — and that ordering
 * is the whole point, because `assertAttachHonoursOneControlLease` RETURNS at a
 * refused peek. The world above refuses everything, so it never gets as far as
 * asking for control; every other landed fixture hosts both, so it takes the
 * endpoint branch and never refuses at all. This is the only host shape under
 * which a real driver is asked the question at all — the same shape the corpus's
 * own teeth test drives against a fake as `attachLease: 'refuses-after-taking'`.
 *
 * WHAT IT BUYS OVER THAT TEETH TEST, since the two look alike from a distance.
 * The teeth test proves the ASSERTION bites, using a fake built to fail it. It
 * says nothing about opencode. This says the invariant holds in the driver that
 * broke it: a refusal for want of a terminal host is correct, and doing it while
 * holding the lease would leave an orphaned controller on a session the caller
 * was just refused control of.
 *
 * ---------------------------------------------------------------------------
 * WHAT MAKES IT RED, MEASURED — AND A CORRECTION TO THIS ISSUE'S BRIEF
 * ---------------------------------------------------------------------------
 *
 * The brief said to verify by moving the guarded lease assignment ABOVE the
 * `attachClient` call and watching this go red. That mutation is a no-op today:
 * the code already does exactly that. `52781e293` moved the assignment ahead of
 * the await ON PURPOSE, to close a race in which two take-overs both won while
 * the first was still starting its client (`lease.test.ts`, "reserves the lease
 * before awaiting client startup"). The lease is now RESERVED before the client
 * is started and ROLLED BACK if the host produces none.
 *
 * So the ordering half of POD-2059's fix is no longer carried by the ordering.
 * It is carried by that rollback, and the rollback is what this test pins.
 * Deleting the `session.lease = previousLease` line in `attach`'s `!client`
 * branch — a driver that reserved the lease, found no terminal, and refused
 * anyway — leaves the whole rest of the package green and turns exactly this
 * test red, on `suite.ts`'s own "a refused take-over kept the control lease".
 * That mutation was run, and reverted.
 */
describe('opencode-server on a host that streams to watchers but seats no controller', () => {
  it('refuses the take-over without walking off with the lease', async () => {
    const world = makeWorld({ hostsClientTerminals: 'spectators-only' })
    const { driver } = world.target.createDriver()
    try {
      /**
       * THE ARM IS PINNED ON A SESSION OF ITS OWN, and the separate session is
       * the load-bearing part rather than tidiness.
       *
       * The pin has to establish that on this world a peek yields an ENDPOINT
       * and a take-over is REFUSED — without which the property would be
       * satisfied through the endpoint branch and prove nothing, the failure
       * that kept this arm dormant in the first place. But the pin's own
       * take-over is the very call under test, and a driver with the bug would
       * leave the lease taken behind it. Pinning on the judged session would
       * then hand the property a poisoned starting state: it reads the lease
       * BEFORE its own take-over and compares the two, so a lease already
       * wrongly held reads as "unchanged" and the bug passes. Measured, not
       * reasoned — under the mutation named above this `describe`, the
       * one-session version of this test is GREEN.
       *
       * Two fresh sessions on one host answer that: the pin is a statement about
       * the MACHINE — which the host decides per call, off `input.mode` alone —
       * and the judged session reaches the property untouched.
       */
      const probe = await driver.create(world.target.spec())
      expect(driver.capabilities().attach.supported).toBe(true)
      expect('kind' in (await probe.attach({ mode: 'peek', holder: 'probe' }))).toBe(true)
      expect(await probe.attach({ mode: 'takeover', holder: 'probe' })).toMatchObject({
        reason: 'unsupported',
      })

      const handle = await driver.create(world.target.spec())
      await assertAttachHonoursOneControlLease(handle, driver.capabilities(), world.target.family)
    } finally {
      world.target.reset()
    }
  })
})

runConformance(target.createDriver, {
  name: target.name,
  family: target.family,
  reset: target.reset,
  spec: target.spec,
  /**
   * THE CLAIM THE SUITE CHECKS BEFORE IT RUNS A SINGLE PROPERTY. It must equal
   * the server family's row exactly — so this driver fails both by claiming a
   * weakness the family does not permit and by exhibiting one it did not claim.
   */
  exemptions: SERVER_PERMITTED_FAILURES,
})

describe('opencode compaction on request (POD-7657)', () => {
  it("summarizes with the session's model, and refuses while a turn runs", async () => {
    const world = makeWorld()
    const { driver, control } = world.target.createDriver()
    try {
      const handle = await driver.create({
        ...world.target.spec(),
        model: { model: 'anthropic/claude-opus-4-1' },
      })
      await handle.send({ text: 'hello' }, { origin: 'human', delivery: 'when-ready' })
      expect(await handle.compact?.()).toEqual({ reason: 'busy' })
      await control.completeTurn(handle.binding.sessionId)
      await vi.waitFor(async () => expect(await handle.compact?.()).toEqual({ ok: true }))
      expect(world.summaries(handle.binding.sessionId)).toEqual([
        { providerID: 'anthropic', modelID: 'claude-opus-4-1' },
      ])
    } finally {
      world.target.reset()
    }
  })
})

describe('an opencode thought streams live (POD-9068)', () => {
  it('shows it from the part start, its words, never as text, and the finished part keeps the times', async () => {
    const world = makeWorld()
    const { driver } = world.target.createDriver()
    try {
      const handle = await driver.create(world.target.spec())
      const release = await handle.watch('fine')
      const events: RuntimeEvent[] = []
      const collect = (async () => {
        for await (const event of handle.events('bootstrap')) {
          events.push(event)
          if (
            event.t === 'item' &&
            event.item.kind === 'complete' &&
            event.item.item.role === 'thinking'
          )
            break
        }
      })()
      await handle.send({ text: 'why?' }, { origin: 'human', delivery: 'when-ready' })
      const sessionId = handle.binding.sessionId
      const start = Date.UTC(2026, 11, 18, 9, 0, 1)
      const end = start + 12_000
      const message = (id: string) => ({
        id: 'msg_think',
        role: 'assistant',
        sessionID: id,
        time: { created: start },
      })
      const reasoning = (id: string, text: string, time: Record<string, number>) => ({
        type: 'reasoning',
        text,
        messageID: 'msg_think',
        sessionID: id,
        id: 'prt_reason',
        time,
      })
      world.emit(sessionId, 'message.updated', (id) => ({ sessionID: id, info: message(id) }))
      world.emit(sessionId, 'message.part.updated', (id) => ({
        sessionID: id,
        part: reasoning(id, '', { start }),
        time: start,
      }))
      // A reasoning part's words, whatever field they arrive in: here 'text'.
      for (const delta of ['Look', 'ing.'])
        world.emit(sessionId, 'message.part.delta', (id) => ({
          sessionID: id,
          messageID: 'msg_think',
          partID: 'prt_reason',
          field: 'text',
          delta,
        }))
      // The answer is a part of its own in the same message.
      world.emit(sessionId, 'message.part.updated', (id) => ({
        sessionID: id,
        part: {
          type: 'text',
          text: '',
          messageID: 'msg_think',
          sessionID: id,
          id: 'prt_answer',
          time: { start: end },
        },
        time: end,
      }))
      world.emit(sessionId, 'message.part.delta', (id) => ({
        sessionID: id,
        messageID: 'msg_think',
        partID: 'prt_answer',
        field: 'text',
        delta: 'Fixed.',
      }))
      world.emit(sessionId, 'message.part.updated', (id) => ({
        sessionID: id,
        part: reasoning(id, 'Looking.', { start, end }),
        time: end,
      }))
      await collect

      const deltas = events.flatMap((event) =>
        event.t === 'item' && event.item.kind === 'delta' ? [event.item] : [],
      )
      const thought = deltas.filter((delta) => delta.thinking)
      expect(thought.map((delta) => [delta.offset, delta.textDelta])).toEqual([
        [0, ''],
        [0, 'Look'],
        [4, 'ing.'],
      ])
      expect(thought[0]?.thinking).toEqual({ startedAt: new Date(start).toISOString() })
      const answer = deltas.filter((delta) => !delta.thinking)
      expect(answer.map((delta) => delta.textDelta).join('')).toBe('Fixed.')
      expect(new Set(answer.map((delta) => delta.itemId)).has(thought[0]!.itemId)).toBe(false)

      const finished = events.flatMap((event) =>
        event.t === 'item' && event.item.kind === 'complete' && event.item.item.role === 'thinking'
          ? [event.item.item]
          : [],
      )
      expect(finished).toHaveLength(1)
      const item = finished[0]!
      expect(new Set(thought.map((delta) => delta.itemId))).toEqual(new Set([streamItemIdOf(item)]))
      expect(item.ts).toBe(new Date(start).toISOString())
      expect(item.thinking?.endTs).toBe(new Date(end).toISOString())
      release()
    } finally {
      world.target.reset()
    }
  })
})
