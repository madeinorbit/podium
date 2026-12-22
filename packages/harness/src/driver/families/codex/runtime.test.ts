/**
 * THE DRIVER'S OWN BEHAVIOUR (POD-1761 W6).
 *
 * The conformance corpus proves this driver keeps the promises EVERY driver
 * makes. These are the ones only this driver can make, and the acceptance
 * checklist names three of them by hand:
 *
 *   - native steer, reported as `steer` and never as a silent substitution;
 *   - an approval round-trip: server→client request → PendingInteraction →
 *     answer → the turn continues;
 *   - the subscription-auth assertion, proven rather than assumed.
 *
 * Plus the two hazards the live protocol handed us: a handshake whose violation
 * is SILENCE, and a request id of zero.
 */

import type { SessionId, TranscriptItem } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { CODEX_PLAN_PROVIDER_ID } from '../../../adapters/codex/plan-provider.js'
import { streamItemIdOf } from '../../../store/index.js'
import type { AgentSessionHandle } from '../../driver.js'
import type { RuntimeEvent } from '../../events.js'
import {
  testEngineTerms,
  testHarnessContext,
  testSessionTerms,
} from '../../testing/harness-context.js'
import { createMemoryDriverSlots } from '../../testing/index.js'
import type { EngineBindingRecords } from '../engine-supervision.js'
import steerDropped from './__fixtures__/steer-dropped-thread-read.json' with { type: 'json' }
import { codexAppServerCapabilities } from './capabilities.js'
import { createCodexClient } from './client.js'
import { askIdOf, PLAN_TOKEN_EXPIRED_TEXT } from './map.js'
import { type CodexJournalEntry, type CodexRuntimeHost, createCodexRuntime } from './runtime.js'
import { type FakeAppServer, startFakeAppServer } from './test-support/fake-app-server.js'

/** The ask scope the test host mints: a real host mints a random one per
 *  connection, and an ask id is `<scope>:<request id>` (POD-7763). */
const ASK_SCOPE = 'codex-test'

interface World {
  handle: AgentSessionHandle
  server: FakeAppServer
  /** Children the host was asked to start, and children stopped. A fine watch
   *  costs neither now, which is what `launches: 1, stopped: 0` pins. */
  counts(): { launches: number; stopped: number; detached: number }
  /** Hold the NEXT connection open until `releaseConnect()` is called, so a test
   *  can act inside the window while a session is being built. */
  gateNextConnect(): void
  releaseConnect(): void
  attachedAddresses: string[]
  /** The engine serving the session, including after a client rejoin. */
  liveServer(): FakeAppServer
  authReports: { authMethod: string | undefined; subscription: boolean }[]
  /** Every pairing the driver reported: which history entry a send became,
   *  under Codex's own ids, and how it was matched (POD-4835). */
  entryReports: Parameters<NonNullable<CodexRuntimeHost['reportEntryPaired']>>[0][]
  /** Every `onQueueAbandoned` the driver raised, in order (POD-2297). */
  abandonments: { turnIds: (string | undefined)[]; reason: string }[]
  events(): RuntimeEvent[]
  /** Re-adopt the session from its journal, as the daemon's reattach does. */
  adopt(): Promise<AgentSessionHandle>
  recorded(): CodexJournalEntry
  liveHandle(): AgentSessionHandle | undefined
  /** Make the NEXT `onQueueAbandoned` throw, as an fsync-backed host can. */
  failNextAbandonment(): void
  dispose(): void
}

async function world(
  stageAttachment?: CodexRuntimeHost['stageAttachment'],
  options: { modelProvider?: string } = {},
): Promise<World> {
  const servers = new Map<SessionId, FakeAppServer>()
  const entries = new Map<SessionId, CodexJournalEntry>()
  /**
   * THE THREADS THIS WORLD HAS ON DISK, and world-wide ids so no two
   * incarnations mint the same one (POD-2703's argument, POD-2775's set).
   * Every server this world starts shares them, which is what lets `adopt()`
   * resume a thread an earlier incarnation started — and what makes a resume of
   * an id nobody started fail, as Codex fails it.
   */
  const threads = new Set<string>()
  let mintedThreads = 0
  const authReports: World['authReports'] = []
  const abandonments: World['abandonments'] = []
  const entryReports: World['entryReports'] = []
  let failAbandonment = false
  const attachedAddresses: string[] = []
  let seq = 0
  let launches = 0
  let stopped = 0
  let detached = 0
  let gate: Promise<void> | undefined
  let openGate: (() => void) | undefined
  const bindings: EngineBindingRecords<CodexJournalEntry> = {
    recorded: (id) => entries.get(id),
    bound: (entry) => {
      entries.set(entry.sessionId, entry)
    },
    released: (id) => {
      entries.delete(id)
    },
  }
  const host: CodexRuntimeHost = {
    ...testEngineTerms(),
    harnessContextFor: async () => testHarnessContext({ kind: 'codex' }),
    stageAttachment:
      stageAttachment ??
      (async ({ source }) => ({
        id: 'staged-1',
        path: '/tmp/staged-1-' + source.filename,
        filename: source.filename,
        mediaType: source.mediaType,
        // DERIVED THE WAY THE REAL STAGER DERIVES IT
        // (apps/daemon/src/runtime/attachment-staging.ts). A fake that always
        // said 'image' could not tell the two prompt parts apart, which is the
        // distinction these tests exist to hold.
        kind: source.mediaType.startsWith('image/') ? 'image' : 'file',
      })),
    bindings,
    now: () => Date.UTC(2026, 7, 14) + ++seq * 1000,
    mintSessionId: () => 'cx-1' as SessionId,
    mintAskScope: () => ASK_SCOPE,
    async launch(input) {
      launches += 1
      // A REAL PAUSE, where the real host does a process spawn and a handshake.
      // Without it the upgrade completes before a test can interleave anything,
      // and the property about interleaving becomes unfalsifiable.
      if (gate) {
        const waiting = gate
        gate = undefined
        await waiting
      }
      const server = startFakeAppServer({
        threadIds: [`thr-w${++mintedThreads}`],
        threads,
        ...(options.modelProvider ? { modelProvider: options.modelProvider } : {}),
      })
      const clients = [server]
      servers.set(input.sessionId, server)
      return {
        transport: server.transport,
        clientAddress: `unix:///tmp/${input.sessionId}.sock`,
        process: { key: `podium-cx-${input.sessionId}`, pid: 1000 + seq },
        stop: async () => {
          stopped += 1
          for (const client of clients) client.close()
        },
        kill: async () => {
          for (const client of clients) client.close()
        },
        resources: () => ({ memoryBytes: 1024, oomKills: 0 }),
      }
    },
    reportAuthMode: (report) =>
      void authReports.push({ authMethod: report.authMethod, subscription: report.subscription }),
    reportEntryPaired: (report) => void entryReports.push(report),
    /**
     * Rebind to the LIVE fake server — the durable-engine path (POD-4433).
     * Returns a fresh client on the SAME server, initially unsubscribed,
     * as the daemon's host does over the Unix listener, or
     * `undefined` when the engine is gone so adopt falls back to resume.
     */
    adopt: async (binding) => {
      const server = servers.get(binding.sessionId)
      if (!server || !server.alive) return undefined
      return {
        transport: server.reconnect(),
        clientAddress: `unix:///tmp/${binding.sessionId}.sock`,
        process: { key: `podium-cx-${binding.sessionId}`, pid: 1000 + seq },
        stop: async () => {
          stopped += 1
          server.close()
        },
        kill: async () => {
          server.close()
        },
        resources: () => ({ memoryBytes: 1024, oomKills: 0 }),
      }
    },
    rolloutExists: async () => false,
    readHistory: async () => ({ items: [], hasMore: false }),
    attachClient: async ({ sessionId, clientAddress }) => {
      attachedAddresses.push(clientAddress)
      return {
        streamId: `cx-attach-${sessionId}`,
        warmTtlMs: 300_000,
      }
    },
    detachClient: async () => {
      detached += 1
    },
    onQueueAbandoned: ({ turns, reason }) => {
      if (failAbandonment) {
        failAbandonment = false
        // What an fsync-backed outbox raises: ENOSPC, EDQUOT, EIO, or an
        // outright throw on a reportId collision.
        throw new Error('ENOSPC: no space left on device, write')
      }
      abandonments.push({ turnIds: turns.map((turn) => turn.input.id), reason })
    },
  }
  const runtime = createCodexRuntime(host, createMemoryDriverSlots())
  const handle = await runtime.driver.create({
    harness: 'codex',
    ...testSessionTerms(),
    harnessContext: testHarnessContext({ kind: 'codex' }),
    selection: { auth: 'subscription', platform: 'linux', available: ['codex-app-server'] },
    workdir: '/tmp/codex-test',
    model: {},
    instructions: { supported: false, reason: 'test' },
    mcpServers: { supported: false, reason: 'test' },
  })
  const collected: RuntimeEvent[] = []
  void (async () => {
    try {
      for await (const event of handle.events('bootstrap')) collected.push(event)
    } catch {
      // the stream ends with the session
    }
  })()
  const server = servers.get(handle.binding.sessionId)
  if (!server) throw new Error('no fake server')
  return {
    handle,
    server,
    counts: () => ({ launches, stopped, detached }),
    gateNextConnect: () => {
      gate = new Promise<void>((resolve) => {
        openGate = resolve
      })
    },
    releaseConnect: () => openGate?.(),
    attachedAddresses,
    authReports,
    entryReports,
    abandonments,
    liveServer: () => {
      const live = servers.get(handle.binding.sessionId)
      if (!live) throw new Error('no live fake server')
      return live
    },
    events: () => [...collected],
    adopt: () => runtime.driver.adopt(handle.binding),
    recorded: () => entries.get(handle.binding.sessionId)!,
    liveHandle: () => runtime.handleFor(handle.binding.sessionId),
    failNextAbandonment: () => {
      failAbandonment = true
    },
    dispose: () => runtime.dispose(),
  }
}

/** Let the driver's own microtasks settle. The transport delivers on the same
 *  tick, but the driver's handlers are async in places. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

describe('attachment prompt parts', () => {
  it('stages a text file rather than refusing it, and still reports staging failures', async () => {
    /**
     * THE REFUSAL THIS ASSERTED IS THE BUG (POD-2819). It pinned
     * `unsupported: Codex accepts image attachments only` — a declaration the
     * app-server contradicts, since it accepts `mention` for exactly this.
     * Pinned the other way now: a text file stages, and only a real staging
     * failure refuses.
     */
    const ordinary = await world()
    try {
      const staged = await ordinary.handle.stageAttachment({
        bytes: new TextEncoder().encode('notes'),
        filename: 'notes.txt',
        mediaType: 'text/plain',
      })
      expect(staged).not.toHaveProperty('reason')
    } finally {
      ordinary.dispose()
    }

    const failing = await world(async () => {
      throw new Error('disk full')
    })
    try {
      await expect(
        failing.handle.stageAttachment({
          bytes: new Uint8Array([1]),
          filename: 'diagram.png',
          mediaType: 'image/png',
        }),
      ).resolves.toEqual({ reason: 'staging_failed', detail: 'Error: disk full' })
    } finally {
      failing.dispose()
    }
  })

  it('sends staged images through Codex localImage input', async () => {
    const w = await world()
    try {
      const staged = await w.handle.stageAttachment({
        bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
        filename: 'diagram.png',
        mediaType: 'image/png',
      })
      if ('reason' in staged) throw new Error(staged.detail ?? staged.reason)
      await w.handle.send(
        { text: 'describe this', attachments: [staged] },
        { origin: 'human', delivery: 'when-ready' },
      )
      expect(w.server.lastTurnInput).toEqual([
        { type: 'localImage', path: staged.path },
        { type: 'text', text: 'describe this', text_elements: [] },
      ])
    } finally {
      w.dispose()
    }
  })

  it('sends staged files as their path in the prompt text', async () => {
    /**
     * THE CELL THIS ISSUE EXISTS FOR. A file rides in the TEXT, not in a
     * `mention`: the app-server accepts a mention part and never shows it to
     * the model (POD-2819, measured on the thread's rollout). Pinning the text
     * shape is what keeps a future tidy-up from "improving" this back into the
     * typed part that silently drops the attachment.
     */
    const w = await world()
    try {
      const staged = await w.handle.stageAttachment({
        bytes: new TextEncoder().encode('the secret word is halibut'),
        filename: 'notes.txt',
        mediaType: 'text/plain',
      })
      if ('reason' in staged) throw new Error(staged.detail ?? staged.reason)
      expect(staged.kind).toBe('file')
      await w.handle.send(
        { text: 'read this', attachments: [staged] },
        { origin: 'human', delivery: 'when-ready' },
      )
      expect(w.server.lastTurnInput).toEqual([
        { type: 'text', text: `${staged.path}\nread this`, text_elements: [] },
      ])
    } finally {
      w.dispose()
    }
  })

  it('carries an image and a file together, each in its own vehicle', async () => {
    const w = await world()
    try {
      const image = await w.handle.stageAttachment({
        bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
        filename: 'diagram.png',
        mediaType: 'image/png',
      })
      const file = await w.handle.stageAttachment({
        bytes: new TextEncoder().encode('notes'),
        filename: 'notes.txt',
        mediaType: 'text/plain',
      })
      if ('reason' in image || 'reason' in file) throw new Error('staging refused')
      await w.handle.send(
        { text: 'compare these', attachments: [image, file] },
        { origin: 'human', delivery: 'when-ready' },
      )
      expect(w.server.lastTurnInput).toEqual([
        { type: 'localImage', path: image.path },
        { type: 'text', text: `${file.path}\ncompare these`, text_elements: [] },
      ])
    } finally {
      w.dispose()
    }
  })
})

describe('provider failure detail', () => {
  it('carries the provider text on the normalized state event', async () => {
    const w = await world()
    try {
      await w.handle.send({ text: 'hello' }, { origin: 'human', delivery: 'when-ready' })
      w.server.completeTurn('failed')
      await settle()

      const failure = w
        .events()
        .find((event) => event.t === 'state' && event.change.kind === 'turn_failed')
      expect(failure).toMatchObject({
        t: 'state',
        change: {
          kind: 'turn_failed',
          errorClass: 'provider-error',
          retryable: true,
          detail: 'provider exploded',
        },
      })
    } finally {
      w.dispose()
    }
  })

  /**
   * ASSERT ON WHAT THE DAEMON ACTUALLY SHIPS (POD-2811).
   *
   * The test above passed throughout the bug it was written to catch. It reads
   * the EVENT, and the badge on the home board is not the event: the daemon
   * answers every `state` frame by calling `handle.state()` and sending THAT
   * (`apps/daemon/src/runtime/codex-driver.ts` — "the driver's own folded
   * projection"). `closeTurn` emitted the failure and then set the projection to
   * `{ phase: 'idle' }` unconditionally, so a turn that DIED rendered as one that
   * FINISHED — the catalogue's §6 shape, exactly.
   *
   * So this asserts the projection, which is the only reading an operator ever
   * sees. Deleting the fold and keeping the old hand-written phase turns this
   * red and leaves the event test above green, which is the whole point of
   * having both.
   */
  it('leaves the badge errored, with the class and detail an operator can read', async () => {
    const w = await world()
    try {
      await w.handle.send({ text: 'hello' }, { origin: 'human', delivery: 'when-ready' })
      w.server.completeTurn('failed')
      await settle()

      expect(await w.handle.state()).toMatchObject({
        phase: 'errored',
        error: { class: 'provider-error', retryable: true, detail: 'provider exploded' },
      })
      // And the snapshot a rebind reads agrees with the badge — two observers of
      // one driver disagreeing about a dead turn is the failure the causal
      // contract exists to prevent.
      expect((await w.handle.snapshot()).state).toMatchObject({
        phase: 'errored',
        error: { class: 'provider-error' },
      })
    } finally {
      w.dispose()
    }
  })

  /** A turn that ENDED still ends: the fold must not paint success as failure. */
  it('leaves the badge idle when the turn actually completed', async () => {
    const w = await world()
    try {
      await w.handle.send({ text: 'hello' }, { origin: 'human', delivery: 'when-ready' })
      w.server.completeTurn('completed')
      await settle()

      const state = await w.handle.state()
      expect(state.phase).toBe('idle')
      expect(state.error).toBeUndefined()
    } finally {
      w.dispose()
    }
  })
})

describe('Codex on a ChatGPT plan signed in to Podium (epic Task 15)', () => {
  const REVOKED =
    'unexpected status 401 Unauthorized: Encountered invalidated oauth token for user, failing request, url: https://api.openai.com/v1/responses, auth error: 401, auth error code: token_revoked'
  const EXPIRED =
    'unexpected status 401 Unauthorized: Provided authentication token is expired., url: https://api.openai.com/v1/responses, auth error: 401, auth error code: token_expired'
  const failures = (w: World) =>
    w.events().filter((event) => event.t === 'turn' && event.ev.ev === 'failed')

  it('introduces itself to Codex as the app registered with OpenAI', async () => {
    const w = await world()
    try {
      expect(w.server.initializeParams[0]?.clientInfo).toMatchObject({ name: 'Podium' })
    } finally {
      w.dispose()
    }
  })

  it('journals the provider the thread runs on, so an adopted survivor knows it', async () => {
    const w = await world(undefined, { modelProvider: CODEX_PLAN_PROVIDER_ID })
    try {
      expect(w.recorded().modelProvider).toBe(CODEX_PLAN_PROVIDER_ID)
    } finally {
      w.dispose()
    }
  })

  it("Codex's retries are not failed turns; the revoked grant fails once, for a person", async () => {
    const w = await world(undefined, { modelProvider: CODEX_PLAN_PROVIDER_ID })
    try {
      await w.handle.send({ text: 'hello' }, { origin: 'human', delivery: 'when-ready' })
      for (let n = 1; n <= 5; n += 1) {
        w.server.notifyError({ message: `Reconnecting... ${n}/5`, willRetry: true })
      }
      await settle()
      expect(failures(w)).toEqual([])
      w.server.completeTurn('failed', REVOKED)
      await settle()
      expect(failures(w)).toHaveLength(1)
      expect(await w.handle.state()).toMatchObject({
        phase: 'errored',
        error: { class: 'auth-expired', retryable: false },
      })
    } finally {
      w.dispose()
    }
  })

  it('a plan token that ran out under a long turn fails it readably and retryably (acceptance 4)', async () => {
    const w = await world(undefined, { modelProvider: CODEX_PLAN_PROVIDER_ID })
    try {
      await w.handle.send({ text: 'a long job' }, { origin: 'human', delivery: 'when-ready' })
      w.server.completeTurn('failed', EXPIRED)
      await settle()
      const state = await w.handle.state()
      expect(state).toMatchObject({
        phase: 'errored',
        error: { class: 'provider-error', retryable: true },
      })
      expect(state.error?.detail).toContain(PLAN_TOKEN_EXPIRED_TEXT)
    } finally {
      w.dispose()
    }
  })

  it('the same 401 on the default provider is still a sign-in ask', async () => {
    const w = await world()
    try {
      await w.handle.send({ text: 'hello' }, { origin: 'human', delivery: 'when-ready' })
      w.server.completeTurn('failed', EXPIRED)
      await settle()
      expect(await w.handle.state()).toMatchObject({
        phase: 'errored',
        error: { class: 'auth-expired' },
      })
    } finally {
      w.dispose()
    }
  })
})

describe('native steer — the thing no other driver in the fleet can do', () => {
  it('joins the OPEN turn and reports `steer`, not a downgrade', async () => {
    const w = await world()
    const first = await w.handle.send({ text: 'go' }, { origin: 'human', delivery: 'when-ready' })
    expect(first.outcome).toBe('accepted')
    if (first.outcome !== 'accepted') return

    const steered = await w.handle.send(
      { text: 'also mention bananas' },
      { origin: 'human', delivery: 'steer' },
    )
    expect(steered.outcome).toBe('accepted')
    if (steered.outcome !== 'accepted') return
    // THE ACCEPTANCE ITEM. Every other driver in the epic answers `queue` here.
    expect(steered.deliveredAs).toBe('steer')
    // THE SAME TURN, so the epoch does not move: a steer joins a turn rather
    // than opening one, and advancing the epoch would orphan every event still
    // arriving under the old number.
    expect(steered.turnEpoch).toBe(first.turnEpoch)
    // …and it really went over the wire as a steer, not as a second turn.
    expect(w.server.steers).toBe(1)
    expect(w.server.turnStarts).toBe(1)
    w.dispose()
  })

  it('WAITS for the turn to actually open before steering into it', async () => {
    /**
     * THE WINDOW, HELD STILL.
     *
     * `turn/start` answers with an `inProgress` turn BEFORE `turn/started`
     * arrives, and a steer fired in between is refused with "no active turn to
     * steer" — recorded in `./__fixtures__/steer-interrupt.json`. A driver that
     * treated the ack as the open turn would steer into that gap and silently
     * degrade to a queue on every fast caller.
     */
    const w = await world()
    w.server.deferTurnStarted()
    await w.handle.send({ text: 'go' }, { origin: 'human', delivery: 'when-ready' })

    // The turn is ACKED but not yet STEERABLE. Start the steer here…
    const steering = w.handle.send({ text: 'and bananas' }, { origin: 'human', delivery: 'steer' })
    await settle()
    expect(w.server.steers).toBe(0)

    // …and let the turn open. The steer should now land as a steer.
    w.server.releaseTurnStarted()
    const receipt = await steering
    expect(receipt.outcome).toBe('accepted')
    if (receipt.outcome !== 'accepted') return
    expect(receipt.deliveredAs).toBe('steer')
    expect(w.server.steers).toBe(1)
    w.dispose()
  })

  it('DOWNGRADES to queue, and says so, when the turn ended first', async () => {
    const w = await world()
    await w.handle.send({ text: 'go' }, { origin: 'human', delivery: 'when-ready' })
    // The turn ends between the caller deciding to steer and the steer landing —
    // a real race on a live connection, not a hypothetical.
    w.server.completeTurn('completed')
    await settle()

    const receipt = await w.handle.send({ text: 'late' }, { origin: 'human', delivery: 'steer' })
    // NOT `accepted`-with-`steer`. `deliveredAs` exists to prevent exactly this
    // substitution, so the receipt reports what actually happened.
    expect(receipt.outcome).toBe('accepted')
    if (receipt.outcome !== 'accepted') return
    expect(receipt.deliveredAs).not.toBe('steer')
    expect(w.server.steers).toBe(0)
    w.dispose()
  })

  it("steers a person's queued chat row into the running turn, not after it (POD-7707)", async () => {
    // The server queues every chat as a `steer` row; the daemon queue must hand
    // it to the open turn rather than hold it for the boundary.
    const w = await world()
    const first = await w.handle.send({ text: 'go' }, { origin: 'human', delivery: 'when-ready' })
    expect(first.outcome).toBe('accepted')

    const queued = await w.handle.send(
      { id: 'msg-chat', rowId: 'msg-chat', text: 'also mention bananas' },
      { origin: 'controller', delivery: 'steer' },
    )
    expect(queued).toMatchObject({ outcome: 'queued', deliveredAs: 'queue' })
    for (let i = 0; i < 40 && w.server.steers === 0; i++) await settle()
    // Into the OPEN turn, while it still runs.
    expect(w.server.steers).toBe(1)
    expect(w.server.turnStarts).toBe(1)
    w.dispose()
  })
})

describe('the approval inversion — server asks, Podium answers, the turn continues', () => {
  it('round-trips a command approval and unblocks the turn', async () => {
    const w = await world()
    await w.handle.send({ text: 'run something' }, { origin: 'human', delivery: 'when-ready' })
    const requestId = w.server.askCommandApproval({ command: 'rm -rf build' })
    const askId = askIdOf(ASK_SCOPE, requestId)
    await settle()

    const open = await w.handle.interactions()
    expect(open.map((i) => i.id)).toContain(askId)
    const ask = open.find((i) => i.id === askId)
    expect(ask?.kind).toBe('permission')
    expect(ask?.source).toBe('protocol')
    expect(ask?.answerable).toBe('structured')
    if (ask?.kind === 'permission') expect(ask.payload.inputSummary).toContain('rm -rf build')

    // A BLOCKED SESSION REFUSES WRITES. The ask is what the user has to answer,
    // and a turn stacked behind it would bury the question.
    const blocked = await w.handle.send({ text: 'more' }, { origin: 'human', delivery: 'queue' })
    expect(blocked.outcome).toBe('refused')
    if (blocked.outcome === 'refused') expect(blocked.refusal.reason).toBe('needs_user')

    expect(await w.handle.answer(askId, { decision: 'allow' })).toEqual({ ok: true })
    // THE ANSWER REACHED THE SERVER as the response to the blocking request.
    expect(w.server.answers.get(Number(requestId))).toEqual({ decision: 'accept' })
    expect(await w.handle.interactions()).toHaveLength(0)

    // …and the session accepts writes again.
    const after = await w.handle.send({ text: 'more' }, { origin: 'human', delivery: 'queue' })
    expect(after.outcome).not.toBe('refused')
    w.dispose()
  })

  it.each([
    'accept',
    'decline',
  ] as const)('returns a tool confirmation to Codex once (%s)', async (action) => {
    const w = await world()
    try {
      await w.handle.send({ text: 'open the file' }, { origin: 'human', delivery: 'when-ready' })
      const requestId = w.server.askElicitation('Allow Computer Use to use "Finder"?')
      const id = askIdOf(ASK_SCOPE, requestId)
      await settle()
      expect(await w.handle.interactions()).toMatchObject([
        {
          id,
          kind: 'elicitation',
          answerable: 'structured',
          payload: { requestedSchema: { type: 'object', properties: {} } },
        },
      ])
      const result = action === 'accept' ? { action, content: {} } : { action }
      expect(await w.handle.answer(id, { kind: 'elicitation', ...result })).toEqual({ ok: true })
      expect(w.server.answers.get(Number(requestId))).toEqual(result)
      expect(await w.handle.interactions()).toHaveLength(0)
      expect((await w.handle.state()).phase).toBe('working')
      expect(await w.handle.answer(id, { kind: 'elicitation', action: 'decline' })).toMatchObject({
        ok: false,
        reason: 'already-answered',
      })
      expect(w.server.answers.get(Number(requestId))).toEqual(result)
    } finally {
      w.dispose()
    }
  })

  it('round-trips Codex 0.151 permission-profile approvals with a turn-scoped grant', async () => {
    const w = await world()
    const requestId = w.server.askPermissionsApproval()
    const askId = askIdOf(ASK_SCOPE, requestId)
    await settle()

    const ask = (await w.handle.interactions()).find((candidate) => candidate.id === askId)
    expect(ask).toMatchObject({ kind: 'permission', source: 'protocol' })
    expect(await w.handle.answer(askId, { decision: 'allow' })).toEqual({ ok: true })
    expect(w.server.answers.get(Number(requestId))).toEqual({
      permissions: { network: { enabled: true } },
      scope: 'turn',
    })
    w.dispose()
  })

  it('answers the FIRST approval of a session, whose request id is zero', async () => {
    /**
     * A REGRESSION GUARD FOR A TRUTHINESS BUG. Codex numbers server→client
     * requests from 0, so `if (msg.id)` drops the first approval of every
     * session — the very first permission prompt a user ever sees. The test
     * asserts the id really is 0 so it cannot quietly stop covering the case.
     */
    const w = await world()
    const requestId = w.server.askCommandApproval()
    const askId = askIdOf(ASK_SCOPE, requestId)
    await settle()
    expect(requestId).toBe('0')
    expect(askId).toBe(`${ASK_SCOPE}:0`)
    expect((await w.handle.interactions()).map((i) => i.id)).toContain(askId)
    expect(await w.handle.answer(askId, { decision: 'allow' })).toEqual({ ok: true })
    expect(w.server.answers.get(0)).toEqual({ decision: 'accept' })
    w.dispose()
  })

  it('REFUSES an always-allow the ask never offered, and leaves it open', async () => {
    const w = await world()
    // The recorded live ask offered `accept` and `cancel` — no
    // `acceptForSession`. Sending `accept` instead would report a persistent
    // grant that was never made.
    const requestId = w.server.askCommandApproval({ canAlwaysAllow: false })
    const askId = askIdOf(ASK_SCOPE, requestId)
    await settle()

    const outcome = await w.handle.answer(askId, { decision: 'allow-always' })
    expect(outcome).toEqual({ ok: false, reason: 'not-yet-supported' })
    // THE ASK STAYS OPEN, which is the point: the session remains visibly
    // blocked rather than reporting an answer that never reached the agent.
    expect((await w.handle.interactions()).map((i) => i.id)).toContain(askId)
    expect(w.server.answers.has(Number(requestId))).toBe(false)
    w.dispose()
  })

  it('sends `acceptForSession` when the ask DID offer one', async () => {
    const w = await world()
    const requestId = w.server.askCommandApproval({ canAlwaysAllow: true })
    const askId = askIdOf(ASK_SCOPE, requestId)
    await settle()
    expect(await w.handle.answer(askId, { decision: 'allow-always' })).toEqual({ ok: true })
    expect(w.server.answers.get(Number(requestId))).toEqual({ decision: 'acceptForSession' })
    w.dispose()
  })

  it('closes an ask somebody ELSE answered, via serverRequest/resolved', async () => {
    const w = await world()
    const requestId = w.server.askCommandApproval()
    const askId = askIdOf(ASK_SCOPE, requestId)
    await settle()
    expect((await w.handle.interactions()).map((i) => i.id)).toEqual([askId])
    // A human at an attached Codex TUI answers the same request. The aggregate
    // must see it close either way, or the session reports itself blocked while
    // it works.
    w.server.transport.write(
      JSON.stringify({ id: Number(requestId), result: { decision: 'accept' } }),
    )
    await settle()
    expect(await w.handle.interactions()).toHaveLength(0)
    w.dispose()
  })
})

describe('the subscription-auth assertion', () => {
  it('asks the SERVER which credential it chose, rather than assuming', async () => {
    const w = await world()
    /**
     * Stripping API keys from the child env is the MECHANISM; this is the
     * VERIFICATION, and they are not the same thing. Codex resolves credentials
     * from several places, so an env strip proves what we did, not what Codex
     * chose — and the acceptance item asks for proof that the demonstration does
     * not ride an inherited key.
     */
    expect(w.authReports).toHaveLength(1)
    expect(w.authReports[0]?.authMethod).toBe('chatgpt')
    expect(w.authReports[0]?.subscription).toBe(true)
    w.dispose()
  })
})

describe('the watch levels, filtered rather than negotiated', () => {
  // Whether a fragment reaches a viewer is asserted in 'the fine watch, which
  // takes effect where the viewer is'. What is left here is the other side of
  // the same handshake: what muting the fragments must never take with them.

  it('never suppresses anything the coarse plane needs', async () => {
    const w = await world()
    await w.handle.send({ text: 'go' }, { origin: 'human', delivery: 'when-ready' })
    w.server.emitAgentMessage('the answer')
    w.server.completeTurn('completed')
    await settle()
    const events = w.events()
    // A fence that was opted out of is a session that never goes idle, and a
    // completed item that was opted out of is an empty chat.
    expect(events.some((e) => e.t === 'turn' && e.ev.ev === 'completed')).toBe(true)
    expect(events.some((e) => e.t === 'item' && e.item.kind === 'complete')).toBe(true)
    w.dispose()
  })

  it('emits only the COMPLETED half of an item Codex updates in place', async () => {
    const w = await world()
    await w.handle.send({ text: 'go' }, { origin: 'human', delivery: 'when-ready' })
    w.server.emitAgentMessage('the answer', 'msg_x')
    await settle()
    // `item/started` and `item/completed` carry the SAME id — the first without
    // its text. Emitting both would put the message in the transcript twice, the
    // first time empty.
    const items = w.events().filter((e) => e.t === 'item' && e.item.kind === 'complete')
    expect(items).toHaveLength(1)
    w.dispose()
  })
})

describe('the human take-over lease', () => {
  it('materializes a blank thread without a model turn before starting the stock TUI', async () => {
    const w = await world()

    const endpoint = await w.handle.attach({ holder: 'human-1', mode: 'takeover' })

    expect(endpoint).toMatchObject({ kind: 'client', placement: 'on-machine' })
    expect(w.server.threadNames).toEqual(['Podium cx-1'])
    expect(w.server.turnStarts).toBe(0)
    expect(w.attachedAddresses).toEqual(['unix:///tmp/cx-1.sock'])

    await w.handle.lease.release('human-1')
    // Native is another client of the SAME app-server. Returning to Chat drops
    // the write lease but leaves that TUI warm; the engine is neither stopped
    // nor relaunched.
    expect(w.counts()).toMatchObject({ launches: 1, stopped: 0, detached: 0 })
    w.dispose()
  })

  it('DELIVERS a turn parked behind a takeover the moment the lease is released', async () => {
    /**
     * RELEASING THE LEASE IS A DRAIN EDGE. A `queue` that arrives while a human
     * holds the take-over lease is parked rather than refused — headless drivers
     * queue rather than interleave, and W3's F6 says the nudge lands AFTER the
     * takeover ends. If the only drain edge is a turn completing, then on an
     * IDLE session that nudge waits for a turn that may never come: the human
     * releases, nothing is running, and the words sit there indefinitely.
     *
     * The same bug the opencode driver had; this one inherited it by mirroring
     * that file's structure, which is exactly why it is pinned here too.
     */
    const w = await world()
    const lease = await w.handle.lease.acquire('human-1', 'human-controller')
    expect('holder' in lease).toBe(true)

    // A steward nudge arriving mid-takeover, on an IDLE session.
    const receipt = await w.handle.send(
      { text: 'nudge while a human is driving' },
      { origin: 'mail', delivery: 'queue', principal: { kind: 'system', ref: 'steward' } },
    )
    expect(receipt.outcome).toBe('queued')
    expect(w.server.turnStarts).toBe(0)

    await w.handle.lease.release('human-1')
    await settle()
    await settle()
    // The words were handed over, without waiting for a turn edge that never
    // arrives on an idle session.
    expect(w.server.turnStarts).toBe(1)
    w.dispose()
  })
})

describe('the fine watch, which takes effect where the viewer is', () => {
  const fragments = (events: RuntimeEvent[]): RuntimeEvent[] =>
    events.filter((e) => e.t === 'item' && e.item.kind === 'delta')

  /**
   * THE BUG THIS BLOCK REPLACED A RECONNECT TO FIX (POD-2745).
   *
   * Reaching `fine` used to mean re-handshaking, because the coarse handshake
   * asked the app-server to mute the delta notifications and that mute is sent
   * once, for the connection's life. A reconnect abandons an in-flight turn and
   * any outstanding approval, so the upgrade could only be applied in an idle
   * gap — and the turn a viewer opened the chat DURING was therefore always the
   * turn that streamed nothing. On a session started with an initial prompt that
   * is the first turn there is. It is the turn people judge the feature by, and
   * an adversarial drive that watched only that turn concluded the feature
   * produced nothing at all.
   *
   * THE FAKE IS WHAT MAKES THESE ASSERTIONS ABOUT THE MECHANISM RATHER THAN
   * ABOUT A COUNTER. `emitDelta` is a no-op on a connection whose handshake
   * muted `item/agentMessage/delta`, exactly as the real server suppresses it.
   * So a fragment ARRIVING proves the notification crossed the wire, and a
   * fragment NOT arriving on an unmuted connection proves the driver dropped it
   * — two different facts that a `watchers.fine` assertion would conflate.
   */
  it('streams the turn that was ALREADY RUNNING when the viewer arrived', async () => {
    const w = await world()
    // BUSY FIRST, then the viewer. This is the ordering that produced silence,
    // and it is the normal one rather than an edge.
    await w.handle.send({ text: 'go' }, { origin: 'human', delivery: 'when-ready' })
    await settle()
    const release = await w.handle.watch('fine')
    await settle()

    // No turn boundary in between — the same turn the viewer joined mid-way.
    w.liveServer().emitDelta('msg_1', 'streaming')
    await settle()
    expect(fragments(w.events())).toHaveLength(1)

    // And the child was never remade to get here, which is the other half of
    // the fix: one launch, nothing stopped, so the in-flight turn cannot have
    // been abandoned — there was no second connection to abandon it for.
    expect(w.counts()).toMatchObject({ launches: 1, stopped: 0 })
    release()
    w.dispose()
  })

  it('streams mid-turn even with an approval outstanding', async () => {
    /**
     * THE SECOND CONDITION THE OLD UPGRADE REFUSED ON, and it deserves its own
     * test because it does not resolve on its own: a turn ends by itself, an
     * unanswered approval waits for a person. A viewer who opened the chat
     * BECAUSE something was asking them a question used to be the one guaranteed
     * to see nothing while they read it.
     */
    const w = await world()
    await w.handle.send({ text: 'run something' }, { origin: 'human', delivery: 'when-ready' })
    const requestId = w.server.askCommandApproval({ command: 'rm -rf build' })
    const askId = askIdOf(ASK_SCOPE, requestId)
    await settle()
    expect((await w.handle.interactions()).map((i) => i.id)).toContain(askId)

    const release = await w.handle.watch('fine')
    await settle()
    w.liveServer().emitDelta('msg_1', 'thinking out loud')
    await settle()
    expect(fragments(w.events())).toHaveLength(1)

    // The ask is still the user's to answer — streaming did not disturb it.
    expect((await w.handle.interactions()).map((i) => i.id)).toContain(askId)
    release()
    w.dispose()
  })

  /**
   * THE OTHER DIRECTION, AND IT IS NOW A REAL TEST RATHER THAN A RESTATEMENT OF
   * THE HANDSHAKE.
   *
   * While the server did the muting, "no viewer means no fragments" was true
   * because the notification never arrived — the driver's own guard was never
   * reached, so the test proved the fake's opt-out and nothing about the driver.
   * Now the notification DOES arrive and the driver has to drop it, so the two
   * tests below are the only thing standing between this change and an
   * always-on token stream.
   */
  it('emits NO fragment when nobody is watching, though the wire now carries one', async () => {
    const w = await world()
    await w.handle.send({ text: 'go' }, { origin: 'human', delivery: 'when-ready' })
    await settle()

    // THE PRECONDITION IS THE POINT: this connection is NOT muted, so the fake
    // really does send. Without this assertion the test below passes just as
    // well against a server that suppressed the frame.
    expect(w.liveServer().optedOutOfDeltas).toBe(false)
    w.liveServer().emitDelta('msg_1', 'nobody asked for this')
    await settle()
    expect(fragments(w.events())).toEqual([])
    w.dispose()
  })

  it('stops emitting the moment the last viewer leaves, with nothing left behind', async () => {
    const w = await world()
    const release = await w.handle.watch('fine')
    await w.handle.send({ text: 'go' }, { origin: 'human', delivery: 'when-ready' })
    await settle()
    w.liveServer().emitDelta('msg_1', 'watched')
    await settle()
    expect(fragments(w.events())).toHaveLength(1)

    /**
     * AND THIS IS WHERE THE OLD SHAPE LEAKED. The upgrade was deliberately
     * ONE-WAY — tearing the child down when a tab closed would have churned a
     * process per navigation — so a session that once had a viewer kept a `fine`
     * connection for the rest of its life. Correct, because the refcount still
     * dropped the fragments, but it meant the level and the demand disagreed
     * from here on. With nothing negotiated there is nothing to leave behind.
     */
    release()
    w.liveServer().emitDelta('msg_1', ' and then unwatched')
    await settle()
    expect(fragments(w.events())).toHaveLength(1)

    // A second viewer gets fragments again, immediately, with no boundary in
    // between — the reverse of the trip that used to be one-way.
    const second = await w.handle.watch('fine')
    w.liveServer().emitDelta('msg_1', ' and watched again')
    await settle()
    expect(fragments(w.events())).toHaveLength(2)
    second()
    w.dispose()
  })

  it('counts viewers rather than tracking a level, so one leaving does not silence another', async () => {
    const w = await world()
    const first = await w.handle.watch('fine')
    const second = await w.handle.watch('fine')
    await w.handle.send({ text: 'go' }, { origin: 'human', delivery: 'when-ready' })
    await settle()
    first()
    w.liveServer().emitDelta('msg_1', 'still one viewer')
    await settle()
    expect(fragments(w.events())).toHaveLength(1)
    second()
    w.liveServer().emitDelta('msg_1', 'now none')
    await settle()
    expect(fragments(w.events())).toHaveLength(1)
    w.dispose()
  })

  /**
   * WHAT THE HANDSHAKE STILL MUTES, PINNED BY NAME.
   *
   * `optOutNotificationMethods` takes any method string, so the failure mode of
   * a wrong entry is a lifecycle event that silently stops arriving — a session
   * that never goes idle, if `turn/completed` ever landed on it. Asserting the
   * exact list is the only check that fails loudly instead.
   *
   * The one that remains has no ingest arm at all, so receiving it would be
   * waste at every level; the assistant and reasoning ones are absent because
   * muting them is what made the level connection-scoped, and the reasoning
   * ones are the thinking the chat streams (POD-9068).
   */
  it('mutes only the fragments it never reads, and never the assistant ones', async () => {
    const w = await world()
    expect([...w.server.mutedNotificationMethods]).toEqual(['item/plan/delta'])
    expect(w.server.optedOutOfDeltas).toBe(false)
    w.dispose()
  })

  it('mutes the same list on a resumed connection, and streams on it with no upgrade', async () => {
    /**
     * A RESUME IS A NEW CHILD AND A NEW HANDSHAKE, so it is a second place the
     * mute list is chosen and a second place the old shape started at `coarse`.
     * A daemon reattach that landed a session back on a muted connection would
     * reintroduce exactly this bug for every recovered session.
     */
    const w = await world()
    const resumed = await w.adopt()
    await settle()
    const release = await resumed.watch('fine')
    await resumed.send({ text: 'go' }, { origin: 'human', delivery: 'when-ready' })
    await settle()
    expect([...w.liveServer().mutedNotificationMethods]).toEqual(['item/plan/delta'])

    const collected: RuntimeEvent[] = []
    void (async () => {
      try {
        for await (const event of resumed.events('bootstrap')) collected.push(event)
      } catch {
        // ends with the session
      }
    })()
    await settle()
    w.liveServer().emitDelta('msg_1', 'streaming after a reattach')
    await settle()
    expect(fragments(collected).length).toBeGreaterThan(0)
    release()
    w.dispose()
  })
})

describe('the pipe is the liveness signal', () => {
  it('reports a child that went away as a PROCESS exit, not a turn failure', async () => {
    const w = await world()
    // There is no port to probe and no health endpoint: the child writing EOF is
    // the child being gone.
    w.server.crash()
    await settle()
    const events = w.events()
    expect(events.some((e) => e.t === 'process' && e.ev.ev === 'exited')).toBe(true)
    // NOT a turn failure. The contract is explicit that conflating a dead
    // process with a failed turn is how ghost sessions happen.
    expect(events.some((e) => e.t === 'turn' && e.ev.ev === 'failed')).toBe(false)
    w.dispose()
  })

  it('says NOTHING when the driver itself ended the session', async () => {
    const w = await world()
    await w.handle.stop()
    await settle()
    // A stop, a kill and a hibernate are expected endings; reporting one as a
    // crash would make every ordinary shutdown look like a fault.
    expect(w.events().some((e) => e.t === 'process' && e.ev.ev === 'exited')).toBe(false)
    w.dispose()
  })
})

describe('a refusal means Codex recorded nothing (POD-4839)', () => {
  const options = { origin: 'human', delivery: 'when-ready' } as const

  it('answers a JSON-RPC error to turn/start with a refusal naming the error', async () => {
    // MEASURED (POD-4834, codex 0.155.0 S10): four kinds of JSON-RPC error
    // reply, none of them recorded. The program's own "no" is a proven one.
    const w = await world()
    w.server.failNextTurn()
    const receipt = await w.handle.send({ id: 'msg-no', text: 'refused' }, options)
    expect(receipt).toMatchObject({
      outcome: 'refused',
      refusal: { reason: 'invalid_value', detail: expect.stringContaining('-32000') },
    })
    w.dispose()
  })

  it('ends a durable row Codex refused as never typed, safe to resend', async () => {
    const w = await world()
    w.server.failNextTurn()
    await w.handle.send({ id: 'msg-row', rowId: 'msg-row', text: 'refused' }, options)
    for (let i = 0; i < 20 && !w.events().some((e) => e.t === 'delivery'); i++) await settle()
    const outcome = w.events().find((e) => e.t === 'delivery')
    expect(outcome).toMatchObject({ t: 'delivery', rowId: 'msg-row', outcome: 'failed' })
    expect(outcome).not.toHaveProperty('cause')
    w.dispose()
  })

  it('never calls a turn/start lost with the pipe a refusal: Codex may have recorded it', async () => {
    const w = await world()
    // GENUINELY IN FLIGHT: the request reached the server, then the pipe died.
    w.server.stallNextRequest()
    const pending = w.handle.send({ id: 'msg-lost', text: 'maybe' }, options)
    await settle()
    w.server.crash()
    await expect(pending).rejects.toThrow(/closed its transport/)
    w.dispose()
  })

  it('refuses a request its client never wrote, and says it never left', async () => {
    const server = startFakeAppServer()
    const client = createCodexClient({
      transport: server.transport,
      onNotification: () => {},
      onServerRequest: () => {},
    })
    await expect(client.call('thread/start', {})).rejects.toMatchObject({ requestNotSent: true })
    await client.handshake({
      clientInfo: { name: 'podium', version: '1' },
      capabilities: { experimentalApi: true, requestAttestation: false },
    })
    server.crash()
    await expect(client.call('thread/read', {})).rejects.toMatchObject({ requestNotSent: true })
  })
})

describe('the handshake, whose violation is silence', () => {
  it('refuses to send anything before `initialize` rather than hanging', async () => {
    /**
     * MEASURED ON 0.147.0: a `thread/start` before `initialize` gets NO response
     * AND poisons the connection, so the `initialize` that follows never answers
     * either. There is nothing to recover to, which is why the client refuses at
     * the call site instead of trying and timing out.
     */
    const server = startFakeAppServer()
    const client = createCodexClient({
      transport: server.transport,
      onNotification: () => {},
      onServerRequest: () => {},
    })
    await expect(client.call('thread/start', {})).rejects.toThrow(/before the initialize handshake/)
    client.close()
  })

  it('refuses a second handshake on the same connection', async () => {
    const server = startFakeAppServer()
    const client = createCodexClient({
      transport: server.transport,
      onNotification: () => {},
      onServerRequest: () => {},
    })
    const params = {
      clientInfo: { name: 'podium', version: '1' },
      capabilities: { experimentalApi: true, requestAttestation: false },
    }
    await client.handshake(params)
    await expect(client.handshake(params)).rejects.toThrow(/already performed/)
    client.close()
  })

  it('rejects every in-flight request when the pipe dies', async () => {
    // One dead pipe kills them all at once. Leaving them pending would hang
    // whichever session verb is awaiting one, forever.
    const server = startFakeAppServer()
    const client = createCodexClient({
      transport: server.transport,
      onNotification: () => {},
      onServerRequest: () => {},
    })
    await client.handshake({
      clientInfo: { name: 'podium', version: '1' },
      capabilities: { experimentalApi: true, requestAttestation: false },
    })
    // GENUINELY IN FLIGHT: the server received it and is still thinking when the
    // pipe dies. A request the fake answered immediately would prove nothing.
    server.stallNextRequest()
    const pending = client.call('thread/read', { threadId: 'nope' })
    server.crash()
    await expect(pending).rejects.toThrow(/closed its transport/)
  })
})

describe('a queue this driver loses says so — POD-2297', () => {
  it('reports the turn a failed drain dropped, instead of swallowing it', async () => {
    /**
     * THE BUG, HELD STILL.
     *
     * Before this issue `drainQueue`'s handler was `catch { return }` and a
     * commentary paragraph. The turn had already been `shift()`ed off the queue,
     * its sender was holding a `queued` receipt that POD-2291 made the ledger's
     * last word, and the driver's answer was to do nothing at all — no event, no
     * log, no row. The turn simply stopped existing.
     */
    const w = await world()
    const open = await w.handle.send({ text: 'go' }, { origin: 'human', delivery: 'when-ready' })
    expect(open.outcome).toBe('accepted')
    // Parked behind the open turn, and told so: this is the receipt that has to
    // stop being true out loud.
    const parked = await w.handle.send(
      { id: 'msg-parked', text: 'and then this' },
      { origin: 'human', delivery: 'queue' },
    )
    expect(parked.outcome).toBe('queued')

    // The turn ends, the drain runs, and the app-server refuses the send.
    w.server.failNextTurn()
    w.server.completeTurn()
    await settle()

    expect(w.abandonments).toEqual([{ turnIds: ['msg-parked'], reason: 'delivery-failed' }])
    // NOT a turn event: this turn never opened, and the contract is explicit
    // that a consumer told a turn failed believes one ran.
    expect(w.events().some((e) => e.t === 'turn' && e.ev.ev === 'failed')).toBe(false)
    w.dispose()
  })

  it('leaves the rest of the queue alone — a failed send is not a dead session', async () => {
    // Only the turn that was actually attempted is declared lost. The others are
    // still in the queue and may still drain; dead-lettering them here would
    // strand turns this driver can deliver.
    const w = await world()
    await w.handle.send({ text: 'go' }, { origin: 'human', delivery: 'when-ready' })
    await w.handle.send({ id: 'a', text: 'a' }, { origin: 'human', delivery: 'queue' })
    await w.handle.send({ id: 'b', text: 'b' }, { origin: 'human', delivery: 'queue' })

    w.server.failNextTurn()
    w.server.completeTurn()
    await settle()

    expect(w.abandonments).toEqual([{ turnIds: ['a'], reason: 'delivery-failed' }])
    // `b` is still owed, so `stop()` is what finally reports it.
    await w.handle.stop()
    expect(w.abandonments).toEqual([
      { turnIds: ['a'], reason: 'delivery-failed' },
      { turnIds: ['b'], reason: 'teardown' },
    ])
    w.dispose()
  })

  it('reports the whole queue when the session is stopped out from under it', async () => {
    const w = await world()
    await w.handle.send({ text: 'go' }, { origin: 'human', delivery: 'when-ready' })
    await w.handle.send({ id: 'x', text: 'x' }, { origin: 'human', delivery: 'queue' })
    await w.handle.send({ id: 'y', text: 'y' }, { origin: 'human', delivery: 'queue' })

    await w.handle.stop()

    // ONE report, in queue order: the consumer dedupes by turn id and corrects
    // both receipts from a single durable frame.
    expect(w.abandonments).toEqual([{ turnIds: ['x', 'y'], reason: 'teardown' }])
    w.dispose()
  })

  it('reports the queue when the child dies under the session', async () => {
    const w = await world()
    await w.handle.send({ text: 'go' }, { origin: 'human', delivery: 'when-ready' })
    await w.handle.send({ id: 'orphan', text: 'orphan' }, { origin: 'human', delivery: 'queue' })

    w.server.crash()
    await settle()

    expect(w.abandonments).toEqual([{ turnIds: ['orphan'], reason: 'teardown' }])
    w.dispose()
  })

  it('says nothing when there is nothing to say', async () => {
    // An empty queue at teardown is not an abandonment, and a report naming no
    // turns would put a frame on the daemon's durable outbox for every session
    // that ever ends.
    const w = await world()
    await w.handle.send({ text: 'go' }, { origin: 'human', delivery: 'when-ready' })
    w.server.completeTurn()
    await settle()
    await w.handle.stop()
    expect(w.abandonments).toEqual([])
    w.dispose()
  })

  it('reports a turn once — the queue does not keep its own copy', async () => {
    /**
     * THE REPORT IS THE POINT OF NO RETURN (`TerminalInjectionPorts.onDrainAbandoned`).
     * A queue that retained its turns after reporting them could deliver, on a
     * later drain, words the ledger has already recorded as never delivered —
     * the silent loss again, with a dead-letter row on top of it.
     */
    const w = await world()
    await w.handle.send({ text: 'go' }, { origin: 'human', delivery: 'when-ready' })
    await w.handle.send({ id: 'once', text: 'once' }, { origin: 'human', delivery: 'queue' })

    await w.handle.stop()
    w.dispose()

    expect(w.abandonments).toEqual([{ turnIds: ['once'], reason: 'teardown' }])
  })
})

describe('an adopted session comes back on ITS OWN conversation — POD-2775, review 2', () => {
  /**
   * THE ONE PROPERTY A REBIND EXISTS TO PRESERVE, and until this test nothing
   * at any level compared it. The corpus checked the session id, the process
   * key, the turn epoch, the observer generation and the binding version — all
   * of which a session resumed onto SOMEBODY ELSE'S THREAD satisfies exactly.
   * A mutant that replaced `journalled.threadId` with a literal passed 355
   * tests green.
   *
   * It is asserted on the RESUME REF rather than on any transcript text,
   * because the ref is what the next `thread/resume` will be handed: a check
   * that the words came back is satisfied by any conversation containing them.
   */
  it('resumes the thread the journal names, not a fresh one', async () => {
    const w = await world()
    const before = w.handle.binding.resume
    expect(before).toEqual({ kind: 'codex-thread', value: expect.any(String) })

    const adopted = await w.adopt()

    expect(adopted.binding.resume).toEqual(before)
    w.dispose()
  })
})

describe('a session adopted OVER a live one takes its queue with it — POD-2297 review, 1', () => {
  it('reports the displaced queue instead of overwriting it into the garbage collector', async () => {
    /**
     * `adopt()` never sets `disposed`, so it never reached `endSession`: it built
     * a fresh session object and `sessions.set` overwrote the live one, whose
     * queue was collected in silence. The daemon's reattach runs
     * `adoptServerDriverSession` BEFORE any live-session check and a reconnect
     * can re-send a hundred reattaches, so a browser refresh was enough.
     */
    const w = await world()
    await w.handle.lease.acquire('operator', 'human-controller')
    const parked = await w.handle.send(
      { id: 'nudge-adopted-away', text: 'land after the takeover' },
      { origin: 'steward', delivery: 'when-ready' },
    )
    expect(parked.outcome).toBe('queued')

    await w.adopt()

    expect(w.abandonments).toEqual([{ turnIds: ['nudge-adopted-away'], reason: 'teardown' }])
    w.dispose()
  })

  it('says nothing when the session it displaces had an empty queue', async () => {
    // The common reattach. A report here would put a durable frame on the
    // daemon's outbox for every reconnect in the fleet.
    const w = await world()
    await w.adopt()
    expect(w.abandonments).toEqual([])
    w.dispose()
  })
})

describe('a throwing report does not leak the child — POD-2297 review, 2', () => {
  it('still stops the endpoint when the host port throws', async () => {
    /**
     * `endSession` is the FIRST statement of `stop`/`kill`/`hibernate`, and the
     * daemon's port fsyncs a durable outbox — ENOSPC, EDQUOT, EIO and a reportId
     * collision all arrive here as exceptions. Before the guard, one of those
     * skipped `detachClient`, `client.close()`, `endpoint.stop()` and both map
     * deletes: a live `codex app-server` with nobody holding it, which is a
     * worse failure than the one being reported.
     */
    const w = await world()
    await w.handle.lease.acquire('operator', 'human-controller')
    await w.handle.send({ id: 'boom', text: 'x' }, { origin: 'steward', delivery: 'when-ready' })
    w.failNextAbandonment()

    await expect(w.handle.stop()).resolves.toBeUndefined()

    // The child was stopped and the session unregistered — the teardown ran to
    // the end despite the port throwing on its way through.
    expect(w.counts().stopped).toBe(1)
    expect(w.counts().detached).toBe(1)
    w.dispose()
  })

  it('does not retain the turns a failed report was carrying', async () => {
    // `abandonQueue` splices BEFORE calling the port, so the turns are gone
    // whether or not the report lands. A queue that kept them could deliver, on
    // a later drain, words the ledger may already have recorded as undelivered.
    const w = await world()
    await w.handle.lease.acquire('operator', 'human-controller')
    await w.handle.send({ id: 'boom', text: 'x' }, { origin: 'steward', delivery: 'when-ready' })
    w.failNextAbandonment()
    await w.handle.stop()

    // The throwing call consumed them; the dispose that follows finds nothing
    // left to report rather than reporting them a second time.
    w.dispose()
    expect(w.abandonments).toEqual([])
  })
})

/**
 * THE IN-PROGRESS TOOL CALL (POD-2293).
 *
 * Codex updates one item in place, so the durable path publishes only
 * `item/completed` — correct, and the reason a viewer sees nothing at all while
 * a two-minute command runs. The started half goes out on the live-only fine
 * plane instead. These pin both halves of that: it is there for a fine watcher,
 * it is NOT there for a coarse one, and it carries the identity that retires it
 * when the result lands.
 */
describe('in-progress tool calls on the fine plane', () => {
  const partials = (events: RuntimeEvent[]): RuntimeEvent[] =>
    events.filter((e) => e.t === 'item' && e.item.kind === 'partial')
  const completes = (events: RuntimeEvent[]): RuntimeEvent[] =>
    events.filter((e) => e.t === 'item' && e.item.kind === 'complete')

  it('publishes a started command to a fine watcher, and retires it on the result', async () => {
    const w = await world()
    const release = await w.handle.watch('fine')
    await w.handle.send({ text: 'run it' }, { origin: 'human', delivery: 'when-ready' })
    await settle()
    const run = w.liveServer().emitCommandExecution('sleep 120', 'done\n')
    await settle()

    const started = partials(w.events())
    expect(started).toHaveLength(1)
    const startedItem = started[0]
    if (startedItem?.t !== 'item' || startedItem.item.kind !== 'partial') throw new Error('shape')
    // THE CALL WITHOUT ITS RESULT — which is what `item/started` means, and what
    // makes this safe to show and unsafe to journal.
    expect(startedItem.item.item.toolName).toBe('Bash')
    expect(startedItem.item.item.toolInput).toBe('sleep 120')
    expect(startedItem.item.item.toolResult).toBeUndefined()

    run.complete()
    await settle()
    const landed = completes(w.events()).at(-1)
    if (landed?.t !== 'item' || landed.item.kind !== 'complete') throw new Error('shape')
    expect(landed.item.item.toolResult).toBe('done\n')
    // The join: the preview the partial opened is the one the result closes.
    expect(streamItemIdOf(landed.item.item)).toBe(streamItemIdOf(startedItem.item.item))
    // And no second partial was invented for the completion.
    expect(partials(w.events())).toHaveLength(1)
    release()
    w.dispose()
  })

  /**
   * THE ROW THAT WOULD SIT ABOVE THE ANSWER.
   *
   * Found by driving it, not by reading it: `item/started` fires for every arm
   * of codex's vocabulary, so before this guard an agent message opened a
   * `partial` of its own ALONGSIDE the fragments streaming the same message.
   * The two carry different identities, so the preview showed two rows for one
   * reply — and the second, having no text and no tool, rendered as a bare
   * "tool" line above the answer as it was written.
   */
  it('opens NO partial for the messages a viewer can already see', async () => {
    const w = await world()
    const release = await w.handle.watch('fine')
    await w.handle.send({ text: 'say something' }, { origin: 'human', delivery: 'when-ready' })
    await settle()
    // The user's own message. Codex announces it back with `item/started`, and
    // it is already on screen above the composer.
    w.liveServer().emitUserMessage('say something')
    await settle()
    // The agent's message. The started half carries the prefix codex has so far
    // — the shape that maps to a real assistant item, and therefore the only one
    // that could open a second row beside the fragments.
    w.liveServer().emitAgentMessage('the answer', undefined, 'the ans')
    await settle()

    // Neither opens a preview row: one is visible already, the other is being
    // streamed by the fragments on this same plane.
    expect(partials(w.events())).toEqual([])
    // And the durable half is untouched: the message still lands complete.
    const landed = completes(w.events()).at(-1)
    if (landed?.t !== 'item' || landed.item.kind !== 'complete') throw new Error('shape')
    expect(landed.item.item.text).toBe('the answer')
    release()
    w.dispose()
  })

  it('publishes NOTHING started to a coarse watcher', async () => {
    const w = await world()
    await w.handle.send({ text: 'run it' }, { origin: 'human', delivery: 'when-ready' })
    await settle()
    const run = w.liveServer().emitCommandExecution('sleep 120', 'done\n')
    await settle()
    expect(partials(w.events())).toEqual([])
    run.complete()
    await settle()
    expect(completes(w.events()).length).toBeGreaterThan(0)
    w.dispose()
  })

  it('publishes nothing started once the turn is fenced', async () => {
    const w = await world()
    const release = await w.handle.watch('fine')
    await settle()
    await settle()
    await w.handle.send({ text: 'run it' }, { origin: 'human', delivery: 'when-ready' })
    await settle()
    w.liveServer().completeTurn('completed')
    await settle()
    // A started item arriving after the fence can only revive a preview the
    // durable transcript already replaced.
    w.liveServer().emitCommandExecution('late', 'out')
    await settle()
    expect(partials(w.events())).toEqual([])
    release()
    w.dispose()
  })
})

/**
 * THE DURABLE MARK A STOPPED TURN LEAVES (POD-3090).
 *
 * A terminal session gets this free: Claude Code writes
 * "[Request interrupted by user]" into its transcript and the chat draws its
 * stop rule. Headless, nobody writes it — the turn just ends — so the fence
 * mints it from the provider's own verdict. Codex is the family that states the
 * stop outright (`turn/completed` with `status: 'interrupted'`), so nothing here
 * is inferred.
 */
describe('the mark a stopped turn leaves behind', () => {
  const interrupts = (events: RuntimeEvent[]): TranscriptItem[] =>
    events.flatMap((e) =>
      e.t === 'item' && e.item.kind === 'complete' && e.item.item.event === 'interrupt'
        ? [e.item.item]
        : [],
    )

  it('publishes exactly one interrupt item when Codex reports the turn stopped', async () => {
    const w = await world()
    await w.handle.send(
      { text: 'count to a thousand' },
      { origin: 'human', delivery: 'when-ready' },
    )
    await settle()
    w.server.completeTurn('interrupted')
    await settle()

    const items = interrupts(w.events())
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      id: `codex-interrupt-${w.handle.binding.sessionId}-1`,
      role: 'user',
      text: '[Request interrupted by user]',
      event: 'interrupt',
    })
    // The verdict is unchanged — the mark is what a HUMAN reads, the verdict is
    // what the machine reads, and neither substitutes for the other.
    expect(
      w
        .events()
        .some((e) => e.t === 'turn' && e.ev.ev === 'completed' && e.ev.verdict === 'interrupted'),
    ).toBe(true)
    w.dispose()
  })

  it('leaves nothing behind when the turn finished by itself', async () => {
    const w = await world()
    await w.handle.send({ text: 'go' }, { origin: 'human', delivery: 'when-ready' })
    w.server.emitAgentMessage('the answer')
    w.server.completeTurn('completed')
    await settle()
    expect(interrupts(w.events())).toEqual([])
    w.dispose()
  })

  it('replays one stop as one stop, and a second stop as its own', async () => {
    const w = await world()
    await w.handle.send({ text: 'first' }, { origin: 'human', delivery: 'when-ready' })
    await settle()
    w.server.completeTurn('interrupted')
    await settle()
    // A duplicate terminal notification for the same turn: the fence absorbs it,
    // and even if it did not, the id is the same one.
    w.server.completeTurn('interrupted')
    await settle()

    // The replay seam a reload goes through: a fresh subscriber reading the
    // stream from the beginning must see the stop once, not once per re-report.
    const replayed: RuntimeEvent[] = []
    void (async () => {
      try {
        for await (const event of w.handle.events('bootstrap')) replayed.push(event)
      } catch {
        // the stream ends with the session
      }
    })()
    await settle()
    await settle()
    expect(interrupts(replayed)).toHaveLength(1)
    expect(interrupts(replayed)[0]?.id).toBe(interrupts(w.events())[0]?.id)

    // A retry after the stop is a new turn, and stopping THAT is a second mark.
    await w.handle.send({ text: 'again' }, { origin: 'human', delivery: 'when-ready' })
    await settle()
    w.server.completeTurn('interrupted')
    await settle()
    const ids = interrupts(w.events()).map((item) => item.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids).toHaveLength(2)
    w.dispose()
  })
})

describe('durable inbox rows on the owning driver', () => {
  it('refuses a raced busy attempt instead of nesting a queue, then cancels a held row', async () => {
    const w = await world()
    try {
      await w.handle.send({ text: 'open turn' }, { origin: 'human', delivery: 'when-ready' })
      expect(
        await w.handle.send(
          { text: 'raced attempt' },
          { origin: 'human', delivery: 'when-ready', deliveryAttempt: true },
        ),
      ).toEqual({ outcome: 'refused', refusal: { reason: 'busy' } })
      expect(
        (
          await w.handle.send(
            { id: 'row-cancel', rowId: 'row-cancel', text: 'cancel me' },
            { origin: 'human', delivery: 'when-ready' },
          )
        ).outcome,
      ).toBe('queued')
      await w.handle.cancelDelivery!('row-cancel')
      w.server.completeTurn()
      await settle()
      expect(w.server.turnStarts).toBe(1)
      expect(w.events().filter((event) => event.t === 'delivery')).toEqual([
        expect.objectContaining({ rowId: 'row-cancel', outcome: 'dropped' }),
      ])
    } finally {
      w.dispose()
    }
  })

  it('emits delivery proof on the same runtime stream after immediate queue admission', async () => {
    const w = await world()
    try {
      expect(
        (
          await w.handle.send(
            { id: 'row-live', rowId: 'row-live', text: 'hello' },
            { origin: 'human', delivery: 'when-ready' },
          )
        ).outcome,
      ).toBe('queued')
      await settle()
      expect(w.server.turnStarts).toBe(1)
      // Delivered once Codex records it, not on its answer (POD-4849).
      w.server.emitUserMessage('hello', 'usr-live', { clientId: 'row-live' })
      await settle()
      expect(w.events().filter((event) => event.t === 'delivery')).toEqual([
        expect.objectContaining({ rowId: 'row-live', outcome: 'accepted', held: 'memory' }),
        expect.objectContaining({ rowId: 'row-live', outcome: 'delivered' }),
      ])
    } finally {
      w.dispose()
    }
  })
})

describe('boundary delivery', () => {
  it('declares support and queues until the provider closes the open turn', async () => {
    expect(codexAppServerCapabilities().send.native).toContain('at-boundary')
    const w = await world()
    try {
      await w.handle.send({ text: 'go' }, { origin: 'human', delivery: 'when-ready' })
      const receipt = await w.handle.send(
        { text: 'read issue mail' },
        { origin: 'mail', delivery: 'at-boundary' },
      )
      expect(receipt).toMatchObject({ outcome: 'queued', deliveredAs: 'at-boundary' })
      expect(w.server.turnStarts).toBe(1)
      expect(w.server.steers).toBe(0)
      w.server.completeTurn('completed')
      await settle()
      expect(w.server.turnStarts).toBe(2)
    } finally {
      w.dispose()
    }
  })
})

describe('the session title on snapshot', () => {
  it('carries the thread name the driver already folds, across adopt', async () => {
    /**
     * THE SIDE CHANNEL THIS ISSUE CLOSES (ONE DRIVER OF IT). The driver has
     * folded `thread.name` into `session.title` since the app-server move, but
     * `snapshot()` never carried it — so the declared `title` capability had
     * no verb behind it and every consumer scraped the PTY OSC title or the
     * transcript instead. Pinning the snapshot first: a rename must be
     * observable on the next snapshot, and must survive the journal round-trip
     * an adopt reads back.
     */
    const w = await world()
    try {
      expect((await w.handle.snapshot()).title).toBeUndefined()
      w.server.renameThread('user scope models')
      await settle()
      expect((await w.handle.snapshot()).title).toBe('user scope models')
      const adopted = await w.adopt()
      expect((await adopted.snapshot()).title).toBe('user scope models')
    } finally {
      w.dispose()
    }
  })
})

describe('rebind to the surviving engine (POD-4433)', () => {
  it('rejoins the journalled thread on a fresh client without launching an engine', async () => {
    const w = await world()
    try {
      const before = w.handle.binding
      const adopted = await w.adopt()
      expect(w.counts().launches).toBe(1)
      expect(w.server.resumeParams).toEqual([
        { threadId: before.resume!.value, path: w.recorded().rolloutPath, excludeTurns: true },
      ])
      expect(adopted.binding.resume).toEqual(before.resume)
      expect(adopted.binding.process.key).toBe(before.process.key)
      expect(adopted.binding.bindingVersion).toBe(before.bindingVersion + 1)
      // And the rebound session drives the survivor: a new turn runs on the
      // SAME server object, not on a successor.
      await adopted.send({ text: 'go' }, { origin: 'human', delivery: 'when-ready' })
      expect(w.server.turnStarts).toBe(1)
    } finally {
      w.dispose()
    }
  })

  it('an in-flight turn completes on the rebound session instead of being abandoned', async () => {
    const w = await world()
    try {
      const first = await w.handle.send({ text: 'go' }, { origin: 'human', delivery: 'when-ready' })
      expect(first.outcome).toBe('accepted')
      const adopted = await w.adopt()
      expect(w.counts().launches).toBe(1)
      expect(w.server.resumes).toBe(1)
      const collected: RuntimeEvent[] = []
      void (async () => {
        try {
          for await (const event of adopted.events('bootstrap')) collected.push(event)
        } catch {
          // the stream ends with the session
        }
      })()
      // The engine finishes the turn it was already running; the fence lands
      // on the rebound session rather than dying with the old connection.
      w.server.completeTurn('completed')
      await settle()
      await settle()
      expect(collected.filter((event) => event.t === 'turn')).toMatchObject([
        { t: 'turn', ev: { ev: 'completed' } },
      ])
      expect((await adopted.state()).phase).toBe('idle')
    } finally {
      w.dispose()
    }
  })

  it('rejoins an unloaded thread on the surviving engine and can send again', async () => {
    const w = await world()
    try {
      const before = w.handle.binding
      // The daemon's client disappeared; Codex later evicted its idle thread.
      w.server.transport.close()
      w.server.closeThread()
      expect(w.server.alive).toBe(true)
      const adopted = await w.adopt()
      expect(w.counts().launches).toBe(1)
      expect(adopted.binding.resume).toEqual(before.resume)
      const receipt = await adopted.send(
        { text: 'after rejoin' },
        { origin: 'human', delivery: 'when-ready' },
      )
      expect(receipt.outcome).toBe('accepted')
      expect(w.server.turnStarts).toBe(1)
    } finally {
      w.dispose()
    }
  })

  it('does not publish an adopted handle or journal until resume succeeds', async () => {
    const w = await world()
    try {
      const before = w.recorded()
      w.server.gateNextResume()
      let live = false
      const adopting = w.adopt().then((handle) => {
        live = true
        return handle
      })
      await settle()
      expect(live).toBe(false)
      expect(w.liveHandle()).toBe(w.handle)
      expect(w.recorded()).toEqual(before)
      w.server.releaseResume()
      const adopted = await adopting
      expect(w.liveHandle()).toBe(adopted)
      expect(w.recorded().bindingVersion).toBe(before.bindingVersion + 1)
    } finally {
      w.dispose()
    }
  })

  it('reports resume refusal as adopt failure and closes only the new client', async () => {
    const w = await world()
    try {
      const before = w.recorded()
      w.server.scriptNextResume({
        error: { code: -32600, message: 'no rollout found for journalled thread' },
      })
      await expect(w.adopt()).rejects.toThrow('no rollout found for journalled thread')
      expect(w.server.closedClients).toBe(1)
      expect(w.server.alive).toBe(true)
      expect(w.liveHandle()).toBe(w.handle)
      expect(w.recorded()).toEqual(before)
      expect(w.counts()).toMatchObject({ launches: 1, stopped: 0 })
      const receipt = await w.handle.send(
        { text: 'old client still works' },
        { origin: 'human', delivery: 'when-ready' },
      )
      expect(receipt.outcome).toBe('accepted')
      expect(
        w.events().filter((event) => event.t === 'process' && event.ev.ev === 'adopted'),
      ).toEqual([])
    } finally {
      w.dispose()
    }
  })

  it('refuses a resume response for a different conversation', async () => {
    const w = await world()
    try {
      const before = w.recorded()
      w.server.scriptNextResume({
        result: { thread: { id: 'someone-elses-thread', path: before.rolloutPath } },
      })
      await expect(w.adopt()).rejects.toThrow('journalled thread')
      expect(w.recorded()).toEqual(before)
      expect(w.server.alive).toBe(true)
      expect(w.server.closedClients).toBe(1)
    } finally {
      w.dispose()
    }
  })

  it('refuses a resume response with a different rollout path', async () => {
    const w = await world()
    try {
      const before = w.recorded()
      w.server.scriptNextResume({
        result: { thread: { id: before.threadId, path: '/wrong-rollout.jsonl' } },
      })
      await expect(w.adopt()).rejects.toThrow('different rollout path')
      expect(w.recorded()).toEqual(before)
      expect(w.server.closedClients).toBe(1)
    } finally {
      w.dispose()
    }
  })

  it('rejoins by id when an older journal has no rollout path', async () => {
    const w = await world()
    try {
      delete w.recorded().rolloutPath
      const adopted = await w.adopt()
      expect(w.server.resumeParams).toEqual([
        { threadId: w.recorded().threadId, excludeTurns: true },
      ])
      expect(adopted.binding.resume).toEqual(w.handle.binding.resume)
    } finally {
      w.dispose()
    }
  })

  it('falls back to fresh-start-and-resume when the engine is gone', async () => {
    const w = await world()
    try {
      const dead = w.server
      const before = w.handle.binding
      dead.crash()
      const adopted = await w.adopt()
      // A new engine, and the resume RPC went to IT — the dead one heard nothing.
      expect(w.counts().launches).toBe(2)
      expect(dead.resumes).toBe(0)
      expect(w.liveServer()).not.toBe(dead)
      expect(w.liveServer().resumes).toBe(1)
      expect(w.liveServer().resumeParams).toEqual([
        { threadId: before.resume!.value, path: w.recorded().rolloutPath, excludeTurns: true },
      ])
      expect(adopted.binding.resume).toEqual(before.resume)
    } finally {
      w.dispose()
    }
  })
})

/**
 * THE CONFIRMATION NAMES THE HISTORY ENTRY (POD-4774). Codex answers
 * `turn/start` before it records the input, then records it as the turn's
 * first `userMessage` item — under its own item id and the turn id the answer
 * carried. The driver pairs them by that turn id and names the entry: a
 * durable row is delivered by that record, naming it (POD-4849); a direct
 * send gets the outcome under its turn id. A steer's item joins an open turn
 * and is never taken for the turn's input.
 */
describe('the history entry a delivered send became', () => {
  /** The row's settlements. `accepted` (POD-4886) is not one; it is asserted
   *  where it is the subject. */
  const deliveries = (events: RuntimeEvent[]) =>
    events.flatMap((event) =>
      event.t === 'delivery' && event.outcome !== 'accepted' ? [event] : [],
    )
  const shownUserIds = (events: RuntimeEvent[]): string[] =>
    events.flatMap((event) =>
      event.t === 'item' && event.item.kind === 'complete' && event.item.item.role === 'user'
        ? [event.item.item.id]
        : [],
    )

  it("delivers a durable row by the record of the turn's input, naming it", async () => {
    const w = await world()
    await w.handle.send(
      { text: 'hello there', rowId: 'msg_row' },
      { origin: 'human', delivery: 'when-ready' },
    )
    await expect.poll(() => w.liveServer().turnStarts).toBe(1)
    await settle()
    // Codex answered; nothing records the prompt yet, so nothing is delivered.
    expect(deliveries(w.events())).toEqual([])
    w.liveServer().emitUserMessage('hello there', 'usr-codex-1')
    await expect.poll(() => deliveries(w.events())).toHaveLength(1)
    expect(deliveries(w.events())[0]).toMatchObject({
      rowId: 'msg_row',
      outcome: 'delivered',
      transcriptItem: { id: 'usr-codex-1' },
    })
    expect(shownUserIds(w.events())).toEqual(['usr-codex-1'])
    w.dispose()
  })

  it('names a direct send’s entry under its turn id', async () => {
    const w = await world()
    const receipt = await w.handle.send(
      { id: 'msg_direct', text: 'direct' },
      { origin: 'human', delivery: 'when-ready' },
    )
    expect(receipt).toMatchObject({ outcome: 'accepted', provenBy: 'protocol-ack' })
    expect(receipt).not.toHaveProperty('transcriptItem')
    w.liveServer().emitUserMessage('direct', 'usr-codex-2')
    await expect
      .poll(() => deliveries(w.events()))
      .toEqual([
        expect.objectContaining({
          rowId: 'msg_direct',
          outcome: 'delivered',
          transcriptItem: { id: 'usr-codex-2' },
        }),
      ])
    w.dispose()
  })

  it("does not take a later user item in the same turn for the turn's input", async () => {
    const w = await world()
    await w.handle.send(
      { id: 'msg_first', text: 'first' },
      { origin: 'human', delivery: 'when-ready' },
    )
    w.liveServer().emitUserMessage('first', 'usr-first')
    // A steer's message lands in the same turn.
    w.liveServer().emitUserMessage('steered in', 'usr-steer')
    await settle()
    expect(deliveries(w.events())).toEqual([
      expect.objectContaining({ rowId: 'msg_first', transcriptItem: { id: 'usr-first' } }),
    ])
    w.dispose()
  })
})

/**
 * CODEX KEEPS OUR MESSAGE ID ON ITS COPY OF THE MESSAGE (POD-4835).
 *
 * `turn/start` and `turn/steer` take `clientUserMessageId` (codex 0.136.0+),
 * and the `userMessage` item Codex records for that input carries it back as
 * `clientId`. So the send names the message it is, and the entry is paired by
 * OUR id: exact for a steer — which joins a turn it did not open, so no turn
 * id can name it — and for a turn whose input is not its first user item. The
 * turn id stays as the fallback for a binary that records `clientId: null`,
 * and every pairing says which of the two matched.
 */
describe('Codex carries our message id', () => {
  /** The row's settlements. `accepted` (POD-4886) is not one; it is asserted
   *  where it is the subject. */
  const deliveries = (events: RuntimeEvent[]) =>
    events.flatMap((event) =>
      event.t === 'delivery' && event.outcome !== 'accepted' ? [event] : [],
    )

  it('sends the message id on `turn/start` and on `turn/steer`', async () => {
    const w = await world()
    await w.handle.send(
      { id: 'msg_turn', text: 'first' },
      { origin: 'human', delivery: 'when-ready' },
    )
    await w.handle.send(
      { id: 'msg_steer', text: 'and more' },
      { origin: 'human', delivery: 'steer' },
    )
    // A send with no id names none: nothing is minted.
    w.liveServer().completeTurn()
    await w.handle.send({ text: 'anonymous' }, { origin: 'human', delivery: 'when-ready' })
    expect(w.liveServer().clientUserMessageIds).toEqual([
      { method: 'turn/start', id: 'msg_turn' },
      { method: 'turn/steer', id: 'msg_steer' },
      { method: 'turn/start', id: null },
    ])
    w.dispose()
  })

  it('sends the same id again when a queued send is delivered later', async () => {
    const w = await world()
    await w.handle.send(
      { id: 'msg_busy', text: 'busy' },
      { origin: 'human', delivery: 'when-ready' },
    )
    const queued = await w.handle.send(
      { id: 'msg_later', text: 'later' },
      { origin: 'human', delivery: 'queue' },
    )
    expect(queued.outcome).toBe('queued')
    w.liveServer().completeTurn()
    await expect.poll(() => w.liveServer().turnStarts).toBe(2)
    expect(w.liveServer().clientUserMessageIds.at(-1)).toEqual({
      method: 'turn/start',
      id: 'msg_later',
    })
    w.dispose()
  })

  it('pairs a turn’s entry by our id, not by being the turn’s first user item', async () => {
    const w = await world()
    await w.handle.send(
      { id: 'msg_mine', text: 'mine' },
      { origin: 'human', delivery: 'when-ready' },
    )
    // Another client's message recorded ahead of ours in the same turn — the
    // stock TUI attached to this thread names its own ids.
    w.liveServer().emitUserMessage('theirs', 'usr-theirs', { clientId: 'tui-1' })
    w.liveServer().emitUserMessage('mine', 'usr-mine', { clientId: 'msg_mine' })
    await expect
      .poll(() => deliveries(w.events()))
      .toEqual([expect.objectContaining({ rowId: 'msg_mine', transcriptItem: { id: 'usr-mine' } })])
    expect(w.entryReports).toEqual([
      {
        sessionId: w.handle.binding.sessionId,
        messageId: 'msg_mine',
        turnId: 'turn-1',
        itemId: 'usr-mine',
        pairedBy: 'client-id',
        deliveredAs: 'turn',
      },
    ])
    w.dispose()
  })

  it('names a steer’s entry by our id', async () => {
    const w = await world()
    await w.handle.send(
      { id: 'msg_open', text: 'open' },
      { origin: 'human', delivery: 'when-ready' },
    )
    w.liveServer().emitUserMessage('open', 'usr-open', { clientId: 'msg_open' })
    const steered = await w.handle.send(
      { id: 'msg_steer', text: 'steered in' },
      { origin: 'human', delivery: 'steer' },
    )
    expect(steered).toMatchObject({ outcome: 'accepted', deliveredAs: 'steer' })
    // Codex records a steer's input at its next model call, seconds later.
    w.liveServer().emitUserMessage('steered in', 'usr-steer', { clientId: 'msg_steer' })
    await expect
      .poll(() => deliveries(w.events()))
      .toEqual([
        expect.objectContaining({ rowId: 'msg_open', transcriptItem: { id: 'usr-open' } }),
        expect.objectContaining({ rowId: 'msg_steer', transcriptItem: { id: 'usr-steer' } }),
      ])
    expect(w.entryReports.at(-1)).toMatchObject({
      messageId: 'msg_steer',
      turnId: 'turn-1',
      itemId: 'usr-steer',
      pairedBy: 'client-id',
      deliveredAs: 'steer',
    })
    w.dispose()
  })

  it('falls back to the turn id when Codex records no client id, and says so', async () => {
    const w = await world()
    await w.handle.send({ id: 'msg_old', text: 'old' }, { origin: 'human', delivery: 'when-ready' })
    w.liveServer().emitUserMessage('old', 'usr-old', { clientId: null })
    await expect
      .poll(() => deliveries(w.events()))
      .toEqual([expect.objectContaining({ rowId: 'msg_old', transcriptItem: { id: 'usr-old' } })])
    expect(w.entryReports).toEqual([
      expect.objectContaining({ messageId: 'msg_old', itemId: 'usr-old', pairedBy: 'turn-id' }),
    ])
    w.dispose()
  })

  it('never takes an item carrying someone else’s id for our turn’s input', async () => {
    const w = await world()
    await w.handle.send(
      { id: 'msg_ours', text: 'ours' },
      { origin: 'human', delivery: 'when-ready' },
    )
    w.liveServer().emitUserMessage('theirs', 'usr-theirs', { clientId: 'tui-1' })
    await settle()
    expect(deliveries(w.events())).toEqual([])
    expect(w.entryReports).toEqual([])
    w.dispose()
  })

  it('pairs a resend under the same id with its OWN item, not the first one', async () => {
    const w = await world()
    await w.handle.send(
      { id: 'msg_again', text: 'again' },
      { origin: 'human', delivery: 'when-ready' },
    )
    w.liveServer().emitUserMessage('again', 'usr-first', { clientId: 'msg_again' })
    w.liveServer().completeTurn()
    // Codex does not dedupe the id: a resend is a second turn and a second item.
    const resent = await w.handle.send(
      { id: 'msg_again', text: 'again' },
      { origin: 'human', delivery: 'when-ready' },
    )
    expect(resent).not.toHaveProperty('transcriptItem')
    w.liveServer().emitUserMessage('again', 'usr-second', { clientId: 'msg_again' })
    await expect
      .poll(() => deliveries(w.events()))
      .toEqual([
        expect.objectContaining({ rowId: 'msg_again', transcriptItem: { id: 'usr-first' } }),
        expect.objectContaining({ rowId: 'msg_again', transcriptItem: { id: 'usr-second' } }),
      ])
    w.dispose()
  })

  it('never names an entry for a steer whose turn closed before Codex recorded it', async () => {
    const w = await world()
    await w.handle.send(
      { id: 'msg_open', text: 'open' },
      { origin: 'human', delivery: 'when-ready' },
    )
    await w.handle.send({ id: 'msg_lost', text: 'lost' }, { origin: 'human', delivery: 'steer' })
    // Measured: a steer acked, then interrupted before Codex's next model call,
    // is dropped. Nothing may pair it later.
    w.liveServer().completeTurn('interrupted')
    await w.handle.send(
      { id: 'msg_next', text: 'next' },
      { origin: 'human', delivery: 'when-ready' },
    )
    w.liveServer().emitUserMessage('lost', 'usr-late', { clientId: 'msg_lost' })
    await settle()
    expect(deliveries(w.events()).map((event) => event.rowId)).not.toContain('msg_lost')
    w.dispose()
  })

  it('pairs a queued send’s entry once it is delivered', async () => {
    const w = await world()
    await w.handle.send(
      { id: 'msg_busy', text: 'busy' },
      { origin: 'human', delivery: 'when-ready' },
    )
    await w.handle.send({ id: 'msg_later', text: 'later' }, { origin: 'human', delivery: 'queue' })
    // The running turn's own input is recorded before it ends, as on the real
    // server: a turn that ended without it would prove it not recorded (POD-4887).
    w.liveServer().emitUserMessage('busy', 'usr-busy', { clientId: 'msg_busy' })
    w.liveServer().completeTurn()
    await expect.poll(() => w.liveServer().turnStarts).toBe(2)
    w.liveServer().emitUserMessage('later', 'usr-later', { clientId: 'msg_later' })
    await expect
      .poll(() => deliveries(w.events()))
      .toEqual([
        expect.objectContaining({ rowId: 'msg_busy', transcriptItem: { id: 'usr-busy' } }),
        expect.objectContaining({ rowId: 'msg_later', transcriptItem: { id: 'usr-later' } }),
      ])
    w.dispose()
  })
})

/**
 * A MESSAGE CODEX HOLDS IN MEMORY IS NOT DELIVERED (POD-4849).
 *
 * Codex answers `turn/steer` at once and records the message only at its next
 * model call; one stopped before that call is dropped — in no item, never
 * shown to the model (`__fixtures__/client-message-id.json`,
 * `_steerDroppedByInterrupt`). A `turn/start` that lands on a running turn is
 * silently the same thing: its answer names the RUNNING turn (POD-4863, S3).
 * So a send counts as delivered only when Codex records its `userMessage`
 * with our id; a turn or a session that ends first ends it as unconfirmed.
 */
describe('a message Codex holds in memory', () => {
  /** The row's settlements. `accepted` (POD-4886) is not one; it is asserted
   *  where it is the subject. */
  const deliveries = (events: RuntimeEvent[]) =>
    events.flatMap((event) =>
      event.t === 'delivery' && event.outcome !== 'accepted' ? [event] : [],
    )
  const turnStarts = (events: RuntimeEvent[]) =>
    events.filter((event) => event.t === 'turn' && event.ev.ev === 'started')
  const row = (id: string, text: string) => ({ id, rowId: id, text })
  const whenReady = { origin: 'human', delivery: 'when-ready' } as const

  it('delivers a durable row when Codex records it, not on the `turn/start` answer', async () => {
    const w = await world()
    await w.handle.send(row('msg_row', 'hello'), whenReady)
    await expect.poll(() => w.liveServer().turnStarts).toBe(1)
    await settle()
    expect(deliveries(w.events())).toEqual([])
    // Codex has it, not its history yet: the server hears `accepted` (POD-4886).
    expect(w.events().filter((event) => event.t === 'delivery')).toEqual([
      expect.objectContaining({ rowId: 'msg_row', outcome: 'accepted', held: 'memory' }),
    ])
    w.liveServer().emitUserMessage('hello', 'usr-row', { clientId: 'msg_row' })
    await expect
      .poll(() => deliveries(w.events()))
      .toEqual([
        expect.objectContaining({
          rowId: 'msg_row',
          outcome: 'delivered',
          transcriptItem: { id: 'usr-row' },
        }),
      ])
    w.dispose()
  })

  it('says a steer is held until recorded, and names the entry once it is', async () => {
    const w = await world()
    await w.handle.send({ id: 'msg_open', text: 'open' }, whenReady)
    w.liveServer().emitUserMessage('open', 'usr-open', { clientId: 'msg_open' })
    const named: string[] = []
    const lost: string[] = []
    const steered = await w.handle.send(
      { id: 'msg_steer', text: 'steered in' },
      {
        origin: 'human',
        delivery: 'steer',
        onTranscriptItem: (item) => void named.push(item.id),
        onUnrecorded: (reason) => void lost.push(reason),
      },
    )
    expect(steered).toMatchObject({ outcome: 'accepted', deliveredAs: 'steer', held: 'memory' })
    expect(steered).not.toHaveProperty('transcriptItem')
    w.liveServer().emitUserMessage('steered in', 'usr-steer', { clientId: 'msg_steer' })
    w.liveServer().completeTurn('interrupted')
    await settle()
    expect(named).toEqual(['usr-steer'])
    expect(lost).toEqual([])
    w.dispose()
  })

  it('reports a steer dropped by an interrupt as unrecorded, never as named', async () => {
    const w = await world()
    await w.handle.send({ id: 'msg_open', text: 'open' }, whenReady)
    const named: string[] = []
    const lost: string[] = []
    await w.handle.send(
      { id: 'msg_lost', text: 'lost' },
      {
        origin: 'human',
        delivery: 'steer',
        onTranscriptItem: (item) => void named.push(item.id),
        onUnrecorded: (reason) => void lost.push(reason),
      },
    )
    w.liveServer().completeTurn('interrupted')
    await settle()
    expect(lost).toEqual([expect.stringContaining('interrupted')])
    // Nothing may pair it later, even an item carrying its id.
    await w.handle.send({ id: 'msg_next', text: 'next' }, whenReady)
    w.liveServer().emitUserMessage('lost', 'usr-late', { clientId: 'msg_lost' })
    await settle()
    expect(named).toEqual([])
    expect(lost).toHaveLength(1)
    w.dispose()
  })

  it('treats a `turn/start` answered with a running turn as a steer into it', async () => {
    const w = await world()
    // Another client's turn opens just as the row is typed: Codex holds the
    // row's message for that turn's next model call.
    w.liveServer().raceForeignTurnOnNextTurnStart()
    await w.handle.send(row('msg_race', 'raced'), whenReady)
    await expect.poll(() => w.liveServer().turnStarts).toBe(1)
    await settle()
    // The foreign turn opens one epoch. Our silently steered input opens none.
    expect(turnStarts(w.events())).toMatchObject([
      { t: 'turn', turnEpoch: 1, ev: { ev: 'started', turnEpoch: 1, origin: 'human' } },
    ])
    expect((await w.handle.snapshot()).turnEpoch).toBe(1)
    // The other client's own input is not ours, even as the turn's first item.
    w.liveServer().emitUserMessage('theirs', 'usr-theirs', { clientId: null })
    await settle()
    expect(deliveries(w.events())).toEqual([])
    w.liveServer().emitUserMessage('raced', 'usr-raced', { clientId: 'msg_race' })
    await expect
      .poll(() => deliveries(w.events()))
      .toEqual([
        expect.objectContaining({
          rowId: 'msg_race',
          outcome: 'delivered',
          transcriptItem: { id: 'usr-raced' },
        }),
      ])
    expect(w.entryReports).toEqual([
      expect.objectContaining({
        messageId: 'msg_race',
        pairedBy: 'client-id',
        deliveredAs: 'steer',
      }),
    ])
    w.dispose()
  })

  it('ends a row Codex silently steered, then dropped at an interrupt, as not recorded', async () => {
    const w = await world()
    w.liveServer().raceForeignTurnOnNextTurnStart()
    await w.handle.send(row('msg_race', 'raced'), whenReady)
    await expect.poll(() => w.liveServer().turnStarts).toBe(1)
    await settle()
    // Codex's own read after the turn: no turn open, our id in no item.
    w.liveServer().completeTurn('interrupted')
    await expect
      .poll(() => deliveries(w.events()))
      .toEqual([
        expect.objectContaining({ rowId: 'msg_race', outcome: 'failed', cause: 'not-recorded' }),
      ])
    w.dispose()
  })

  /**
   * A DROPPED STEER, PROVEN NOT RECORDED (POD-4887; POD-4819 §6.1 N3). Codex
   * keeps our id; after the turn ends, its own `thread/read` says no turn is
   * open and no item carries our id — measured on 0.155.0
   * (`__fixtures__/steer-dropped-thread-read.json`). Codex does not
   * deduplicate, so this proof, not a resend under the same id, is what makes
   * the message safe to send again. Anything short of it stays unconfirmed.
   */
  describe('a steer dropped when its turn ended', () => {
    /** The measured read after the steer was dropped, with a change applied. */
    const measuredRead = (
      change: (thread: {
        status: unknown
        turns: { status: string; items: unknown[] }[]
      }) => void = () => {},
    ) => {
      const answer = structuredClone(steerDropped.threadReadResponse) as {
        result: { thread: { status: unknown; turns: { status: string; items: unknown[] }[] } }
      }
      change(answer.result.thread)
      return { result: answer.result }
    }
    const droppedRow = async (read: Parameters<FakeAppServer['scriptThreadRead']>[0]) => {
      const w = await world()
      w.liveServer().raceForeignTurnOnNextTurnStart()
      await w.handle.send(row('msg_race', 'raced'), whenReady)
      await expect.poll(() => w.liveServer().turnStarts).toBe(1)
      await settle()
      w.liveServer().scriptThreadRead(read)
      w.liveServer().completeTurn('interrupted')
      return w
    }

    it('fails the row as not recorded when no turn is open and no item has our id', async () => {
      const w = await droppedRow(measuredRead())
      await expect
        .poll(() => deliveries(w.events()))
        .toEqual([
          expect.objectContaining({ rowId: 'msg_race', outcome: 'failed', cause: 'not-recorded' }),
        ])
      // The read that proves it asks for the turns, as the measured one did.
      expect(w.liveServer().threadReads.at(-1)).toMatchObject({ includeTurns: true })
      w.dispose()
    })

    it('stays unconfirmed while Codex says a turn is open', async () => {
      const w = await droppedRow(
        measuredRead((thread) => {
          for (const turn of thread.turns) turn.status = 'inProgress'
        }),
      )
      await expect
        .poll(() => deliveries(w.events()))
        .toEqual([
          expect.objectContaining({ rowId: 'msg_race', outcome: 'failed', cause: 'unconfirmed' }),
        ])
      w.dispose()
    })

    it('stays unconfirmed while Codex says the thread is active', async () => {
      const w = await droppedRow(
        measuredRead((thread) => {
          thread.status = { type: 'active', activeFlags: [] }
        }),
      )
      await expect
        .poll(() => deliveries(w.events()))
        .toEqual([
          expect.objectContaining({ rowId: 'msg_race', outcome: 'failed', cause: 'unconfirmed' }),
        ])
      w.dispose()
    })

    it('never says not recorded when an item carries our id: that is the record', async () => {
      const w = await droppedRow(
        measuredRead((thread) => {
          thread.turns.at(-1)?.items.push({
            type: 'userMessage',
            id: 'usr-found',
            clientId: 'msg_race',
            content: [{ type: 'text', text: 'raced', text_elements: [] }],
          })
        }),
      )
      await expect
        .poll(() => deliveries(w.events()))
        .toEqual([
          expect.objectContaining({
            rowId: 'msg_race',
            outcome: 'delivered',
            transcriptItem: { id: 'usr-found' },
          }),
        ])
      w.dispose()
    })

    it('stays unconfirmed when the read fails', async () => {
      const w = await droppedRow({ error: { code: -32603, message: 'internal error' } })
      await expect
        .poll(() => deliveries(w.events()))
        .toEqual([
          expect.objectContaining({ rowId: 'msg_race', outcome: 'failed', cause: 'unconfirmed' }),
        ])
      w.dispose()
    })

    it('tells a direct steer the proof, once', async () => {
      const w = await world()
      await w.handle.send({ id: 'msg_open', text: 'open' }, whenReady)
      const lost: [string, string | undefined][] = []
      await w.handle.send(
        { id: 'msg_lost', text: 'lost' },
        {
          origin: 'human',
          delivery: 'steer',
          onUnrecorded: (reason, proof) => void lost.push([reason, proof]),
        },
      )
      w.liveServer().scriptThreadRead(measuredRead())
      w.liveServer().completeTurn('interrupted')
      await expect
        .poll(() => lost)
        .toEqual([[expect.stringContaining('interrupted'), 'not-recorded']])
      w.liveServer().emitUserMessage('lost', 'usr-late', { clientId: 'msg_lost' })
      await settle()
      expect(lost).toHaveLength(1)
      w.dispose()
    })

    it('stays unconfirmed when the session ends before the read answers', async () => {
      const w = await world()
      await w.handle.send({ id: 'msg_open', text: 'open' }, whenReady)
      const lost: [string, string | undefined][] = []
      await w.handle.send(
        { id: 'msg_lost', text: 'lost' },
        {
          origin: 'human',
          delivery: 'steer',
          onUnrecorded: (reason, proof) => void lost.push([reason, proof]),
        },
      )
      w.liveServer().stallNextRequest()
      w.liveServer().completeTurn('interrupted')
      await settle()
      await w.handle.stop()
      await expect.poll(() => lost).toEqual([[expect.any(String), undefined]])
      w.dispose()
    })
  })

  it('ends a row waiting for its record as unconfirmed when the app-server goes away', async () => {
    const w = await world()
    await w.handle.send(row('msg_row', 'hello'), whenReady)
    await expect.poll(() => w.liveServer().turnStarts).toBe(1)
    await settle()
    w.liveServer().crash()
    await expect
      .poll(() => deliveries(w.events()))
      .toEqual([
        expect.objectContaining({ rowId: 'msg_row', outcome: 'failed', cause: 'unconfirmed' }),
      ])
    w.dispose()
  })
})

/**
 * CODEX'S OWN IDS FOR OUR MESSAGE (POD-4841): the turn its answer named (the
 * turn the message opened, or the running turn it was steered into) and our
 * id as the recorded `userMessage` echoed it back in `clientId`. They travel
 * with the receipt and with the entry, so the message can be found again.
 */
describe("Codex's own ids for our message", () => {
  /** The row's settlements. `accepted` (POD-4886) is not one; it is asserted
   *  where it is the subject. */
  const deliveries = (events: RuntimeEvent[]) =>
    events.flatMap((event) =>
      event.t === 'delivery' && event.outcome !== 'accepted' ? [event] : [],
    )
  const turn = { kind: 'codex-turn', id: 'turn-1' }

  it('names the turn on the receipt, and the turn and the echo with the entry', async () => {
    const w = await world()
    const receipt = await w.handle.send(
      { id: 'msg_direct', text: 'direct' },
      { origin: 'human', delivery: 'when-ready' },
    )
    expect(receipt).toMatchObject({ outcome: 'accepted', harnessRef: [turn] })
    w.liveServer().emitUserMessage('direct', 'usr-direct', { clientId: 'msg_direct' })
    await expect
      .poll(() => deliveries(w.events()))
      .toEqual([
        expect.objectContaining({
          rowId: 'msg_direct',
          outcome: 'delivered',
          transcriptItem: { id: 'usr-direct' },
          harnessRef: [turn, { kind: 'codex-client-message', id: 'msg_direct' }],
        }),
      ])
    w.dispose()
  })

  it("carries both on a durable row's delivered outcome", async () => {
    const w = await world()
    await w.handle.send(
      { id: 'msg_row', rowId: 'msg_row', text: 'row' },
      { origin: 'human', delivery: 'when-ready' },
    )
    await expect.poll(() => w.liveServer().turnStarts).toBe(1)
    w.liveServer().emitUserMessage('row', 'usr-row', { clientId: 'msg_row' })
    await expect
      .poll(() => deliveries(w.events()))
      .toEqual([
        expect.objectContaining({
          rowId: 'msg_row',
          outcome: 'delivered',
          harnessRef: [turn, { kind: 'codex-client-message', id: 'msg_row' }],
        }),
      ])
    w.dispose()
  })

  it('names the running turn a steer joined', async () => {
    const w = await world()
    await w.handle.send(
      { id: 'msg_open', text: 'open' },
      { origin: 'human', delivery: 'when-ready' },
    )
    w.liveServer().emitUserMessage('open', 'usr-open', { clientId: 'msg_open' })
    const steered = await w.handle.send(
      { id: 'msg_steer', text: 'steered in' },
      { origin: 'human', delivery: 'steer' },
    )
    expect(steered).toMatchObject({ outcome: 'accepted', deliveredAs: 'steer', harnessRef: [turn] })
    w.liveServer().emitUserMessage('steered in', 'usr-steer', { clientId: 'msg_steer' })
    await expect
      .poll(() => deliveries(w.events()).at(-1))
      .toMatchObject({
        rowId: 'msg_steer',
        harnessRef: [turn, { kind: 'codex-client-message', id: 'msg_steer' }],
      })
    w.dispose()
  })

  it('names no echo when Codex recorded no client id', async () => {
    const w = await world()
    await w.handle.send({ id: 'msg_old', text: 'old' }, { origin: 'human', delivery: 'when-ready' })
    w.liveServer().emitUserMessage('old', 'usr-old', { clientId: null })
    await expect
      .poll(() => deliveries(w.events()))
      .toEqual([expect.objectContaining({ rowId: 'msg_old', harnessRef: [turn] })])
    w.dispose()
  })
})

describe('a reasoning item streamed as thinking (POD-9068)', () => {
  const deltas = (events: RuntimeEvent[]) =>
    events.flatMap((event) =>
      event.t === 'item' && event.item.kind === 'delta' ? [event.item] : [],
    )
  const iso = (ms: number) => new Date(ms).toISOString()

  it('shows the thought from its start, its summary as it streams, and stamps its times', async () => {
    const w = await world()
    await w.handle.watch('fine')
    await w.handle.send({ text: 'go' }, { origin: 'human', delivery: 'when-ready' })
    await settle()
    const started = 1_786_700_080_000
    const reasoning = w.liveServer().emitReasoning({ id: 'rs_1', startedAtMs: started })
    await settle()
    reasoning.content('raw words ')
    reasoning.summary('**Checking')
    reasoning.summary(' the guard**')
    await settle()
    // The answer streams beside it, under its own identity.
    w.liveServer().emitDelta('msg_1', 'Fixed.')
    await settle()

    const thought = deltas(w.events()).filter((delta) => delta.thinking)
    expect(thought[0]).toEqual({
      kind: 'delta',
      itemId: 'rs_1',
      offset: 0,
      textDelta: '',
      thinking: { startedAt: iso(started) },
    })
    // Content shows until a summary comes; the summary then replaces it whole.
    expect(thought.map((delta) => [delta.offset, delta.textDelta])).toEqual([
      [0, ''],
      [0, 'raw words'],
      [0, '**Checking'],
      [10, ' the guard**'],
    ])
    expect(thought.every((delta) => delta.itemId === 'rs_1')).toBe(true)
    expect(deltas(w.events()).filter((delta) => !delta.thinking)).toEqual([
      { kind: 'delta', itemId: 'msg_1', offset: 0, textDelta: 'Fixed.' },
    ])

    // A reconnect mid-thought sends the thought again, whole.
    w.handle.resendInProgress?.()
    await settle()
    expect(deltas(w.events()).slice(-2)).toContainEqual({
      kind: 'delta',
      itemId: 'rs_1',
      offset: 0,
      textDelta: '**Checking the guard**',
      thinking: { startedAt: iso(started) },
    })

    reasoning.complete({
      summary: ['**Checking the guard**'],
      content: ['raw words'],
      completedAtMs: started + 12_000,
    })
    await settle()
    const finished = w
      .events()
      .flatMap((event) =>
        event.t === 'item' && event.item.kind === 'complete' && event.item.item.role === 'thinking'
          ? [event.item.item]
          : [],
      )
    expect(finished).toEqual([
      expect.objectContaining({
        id: 'rs_1',
        role: 'thinking',
        text: '**Checking the guard**',
        ts: iso(started),
        thinking: { visibility: 'summary', endTs: iso(started + 12_000) },
      }),
    ])
    const item = finished[0]!
    expect(streamItemIdOf(item)).toBe('rs_1')
    expect(Date.parse(item.thinking!.endTs!) - Date.parse(item.ts!)).toBe(12_000)
    w.dispose()
  })

  it('shows "Thinking…" for a reasoning item that never streams a summary', async () => {
    const w = await world()
    await w.handle.watch('fine')
    await w.handle.send({ text: 'go' }, { origin: 'human', delivery: 'when-ready' })
    await settle()
    const reasoning = w
      .liveServer()
      .emitReasoning({ id: 'rs_quiet', startedAtMs: 1_786_700_090_000 })
    await settle()
    expect(deltas(w.events())).toEqual([
      {
        kind: 'delta',
        itemId: 'rs_quiet',
        offset: 0,
        textDelta: '',
        thinking: { startedAt: iso(1_786_700_090_000) },
      },
    ])
    reasoning.complete({ summary: [], content: [], completedAtMs: 1_786_700_093_000 })
    await settle()
    const item = w
      .events()
      .flatMap((event) =>
        event.t === 'item' && event.item.kind === 'complete' && event.item.item.role === 'thinking'
          ? [event.item.item]
          : [],
      )[0]
    expect(item?.thinking).toEqual({ visibility: 'redacted', endTs: iso(1_786_700_093_000) })
    expect(item?.ts).toBe(iso(1_786_700_090_000))
    w.dispose()
  })
})
