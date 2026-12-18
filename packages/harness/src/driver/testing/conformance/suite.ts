/**
 * THE DRIVER CONFORMANCE CORPUS (POD-1761 W1; spec §3).
 *
 * ---------------------------------------------------------------------------
 * WHAT MAKES THE DRIVER SWAP SAFE
 * ---------------------------------------------------------------------------
 *
 * "When codex-server lands it passes the same suite, the selection policy flips,
 * and no server module, view-model or feature changes — because none of them
 * ever knew more than this surface." That sentence is only true if ONE body of
 * properties runs against EVERY driver. This is that body.
 *
 * Two halves, and the second is the one that matters:
 *
 *   1. The PROPERTIES — send outcomes, interaction lifecycle, interrupt
 *      requests-then-fences, snapshot→adopt round-trip, causality under restart,
 *      connect-without-secret refusal.
 *   2. The PERMITTED-FAILURES TABLE — per family, what a driver is allowed to
 *      fail or decline, AND the converse: a family not permitted a weakness must
 *      not exhibit it. Without the table the suite is red on the terminal driver
 *      forever; without the converse it is vacuous on the server drivers.
 *
 * ---------------------------------------------------------------------------
 * HOW A DRIVER JOINS (W3, W5, W6)
 * ---------------------------------------------------------------------------
 *
 *   import { describeDriverConformance } from '<this file>'
 *   describeDriverConformance({
 *     name: 'claude-pty', family: 'terminal',
 *     createDriver: () => ({ driver: makeTerminalDriver(deps), control: harnessControl }),
 *     reset: () => …, spec: () => …,
 *   })
 *
 * Nothing else. If a property does not hold, the answer is either a driver fix
 * or an argued addition to the permitted-failures table — never a skip here.
 */

import type { ResumeRef } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { canonicalDriverId } from '../../../manifest.js'
import { terminalMayDeclineNativeSteer } from '../../families/terminal/steer-entitlement.js'
import {
  type AgentSessionHandle,
  type AttachmentKind,
  type AttachmentRef,
  type AttachmentSource,
  attachmentPromptFormFor,
  CORE_PRIMITIVES,
  type DriverCapabilities,
  type DriverFamily,
  type DriverId,
  isDriverRefusal,
  itemKey,
  NO_ATTACH_DRIVERS,
  NO_NATIVE_STEER_DRIVERS,
  PERMITTED_FAILURES,
  type PendingInteraction,
  permits,
  permitsNoAttach,
  permitsNoNativeSteer,
  permitsUnverifiedSend,
  type RefusalReason,
  type ResumeRefTiming,
  type RuntimeDriver,
  type RuntimeEvent,
  type SessionSpec,
  streamItemIdOf,
  type TurnReceipt,
} from '../../host.js'
import { defaultAskFor } from '../fake-driver.js'
import type { ConformanceControl, ConformanceOptions, ConformanceTarget } from './target.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Take up to `n` events, giving up after `timeoutMs` rather than waiting forever.
 *
 * THE TIMEOUT IS THE POINT. An earlier version of this helper had none, on the
 * argument that every event the corpus asks for is produced synchronously by the
 * verb before it. That is true of the in-memory fake and false of every real
 * driver: a PTY driver's events arrive when a hook fires or a file grows. Without
 * a bound, a driver that never emits HANGS the suite instead of failing it — and
 * a hung gate reads as infrastructure trouble rather than a broken driver, which
 * is the worst failure mode a conformance corpus can have.
 *
 * It returns what it got rather than throwing, so each property states its own
 * expectation about how many events it needed.
 */
async function drain(
  stream: AsyncIterable<RuntimeEvent>,
  n: number,
  timeoutMs = 2000,
): Promise<RuntimeEvent[]> {
  if (n === 0) return []
  return collectUntil(stream, (_event, taken) => taken >= n, timeoutMs)
}

/**
 * Collect events until one MATCHES, or the deadline passes.
 *
 * WHY THIS EXISTS ALONGSIDE {@link drain} (POD-2023). `drain(stream, 1)` takes
 * the first event and nothing else, which silently made one property depend on
 * the driver emitting NOTHING between the checkpoint and the event under test.
 * That held for the in-memory fake and for the terminal fixture, and it does not
 * hold for any driver whose provider publishes liveness: opencode emits a
 * `session.status: busy` heartbeat several times per turn, so the first event
 * after a checkpoint is a state change and the property failed for a reason that
 * had nothing to do with fences.
 *
 * Waiting for the MATCH rather than for a count states what the property
 * actually means — "an event of this kind arrives after provider confirmation" —
 * and it stays fast, because it stops at the match instead of waiting out a
 * quota that may never fill.
 */
export const drainUntil = (
  stream: AsyncIterable<RuntimeEvent>,
  match: (event: RuntimeEvent) => boolean,
  timeoutMs = 2000,
): Promise<RuntimeEvent[]> => collectUntil(stream, (event) => match(event), timeoutMs)

/** A token fragment, narrowed. Written as a guard rather than a filter
 *  predicate so the assertions below can read `.item.itemId` without a cast —
 *  the union arm is what every property in the fine-watch group is about. */
type DeltaEvent = RuntimeEvent & {
  t: 'item'
  item: { kind: 'delta'; itemId: string; offset: number; textDelta: string }
}
const isDeltaEvent = (event: RuntimeEvent): event is DeltaEvent =>
  event.t === 'item' && event.item.kind === 'delta'

/** Every arm the live-only fine plane carries: a fragment of an item still
 *  being written, and a whole item still being run. Neither may reach a coarse
 *  watcher, and both are retired by the `complete` that shares their stream
 *  identity — so the properties below quantify over both rather than over the
 *  one arm that happened to exist first. */
const isFineOnlyEvent = (event: RuntimeEvent): boolean =>
  event.t === 'item' && event.item.kind !== 'complete'

/** The stream identity a fine-only event claims, whichever arm it is. */
const fineOnlyStreamId = (event: RuntimeEvent): string | undefined => {
  if (event.t !== 'item') return undefined
  if (event.item.kind === 'delta') return event.item.itemId
  if (event.item.kind === 'partial') return streamItemIdOf(event.item.item)
  return undefined
}

/**
 * GIVE A FINE WATCH A BOUNDED MOMENT TO BECOME REAL.
 *
 * `watch('fine')` resolves as soon as the refcount moves, deliberately: it must
 * hand a viewer its release function immediately, and every headless family
 * filters fragments on that count, so the level is live by the time it resolves.
 *
 * THE WAIT IS STILL HERE BECAUSE IT IS NOT ABOUT THE LEVEL. Codex used to be the
 * exception — its handshake muted the delta notifications, so reaching `fine`
 * meant a reconnect, and a corpus that sent the instant `watch` resolved would
 * have been measuring that race (POD-2745 removed it). What remains is every
 * driver's own ingest being async in places, and a send that raced the wiring
 * would be just as unfalsifiable.
 *
 * A FIXED WAIT, NOT A POLL, because there is nothing to poll: the contract
 * exposes no "which level is live now", by the same argument. The consequence is
 * stated rather than hidden — a driver whose fine watch takes longer than this
 * fails these properties LOUDLY, which is correct: the daemon's watch lifecycle
 * has the same problem and needs the same budget, and a silent skip here would
 * be the corpus declining to notice.
 */
const settleWatch = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 50))

/**
 * The one read loop both drains are, with the deadline handled properly
 * (POD-2085, from POD-2023's review 4d).
 *
 * THREE THINGS THE TWO HAND-WRITTEN COPIES GOT WRONG, all invisible in the
 * corpus today and none of them invisible for long:
 *
 *   1. The deadline timer was created once at entry and never cleared, so an
 *      early match left a live timer holding a resolve nobody would read. The
 *      `unref` kept that from wedging the process, which is a mitigation, not a
 *      fix — and `unref` does not exist in every runtime the contract package
 *      claims to support.
 *   2. When the timeout won, the in-flight `iterator.next()` was ABANDONED —
 *      still pending, and now the only thing holding the generator. If it later
 *      rejects, the rejection is unhandled and lands on whichever test happens
 *      to be running when it fires.
 *   3. `await iterator.return?.()` then ran against that pending read. An async
 *      generator queues `return()` behind the read it is suspended in, so
 *      awaiting it on a driver parked waiting for an event NEVER RESOLVES — the
 *      helper hangs past the very deadline the timeout exists to enforce, which
 *      is the hung-gate failure mode {@link drain}'s own header calls the worst
 *      one a conformance corpus can have.
 *
 * So: the timer is always cleared, the abandoned read is explicitly disowned,
 * and `return()` is awaited only on the paths where nothing is in flight.
 */
async function collectUntil(
  stream: AsyncIterable<RuntimeEvent>,
  stop: (event: RuntimeEvent, taken: number) => boolean,
  timeoutMs: number,
): Promise<RuntimeEvent[]> {
  const out: RuntimeEvent[] = []
  const iterator = stream[Symbol.asyncIterator]()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs)
    // Never hold the process open on the corpus's account.
    if (typeof timer === 'object' && 'unref' in timer) timer.unref()
  })
  try {
    while (true) {
      const pending = iterator.next()
      const next = await Promise.race([pending, deadline])
      if (next === 'timeout') {
        // Disowned, not awaited: the read may never resolve, and a rejection
        // with no handler would surface inside an unrelated property.
        void pending.catch(() => {})
        void iterator.return?.().catch(() => {})
        return out
      }
      if (next.done) break
      out.push(next.value)
      if (stop(next.value, out.length)) break
    }
    // No read in flight here, so `return()` runs against a generator suspended
    // at a yield and settles immediately.
    await iterator.return?.()
    return out
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Wait for something a driver reaches ASYNCHRONOUSLY, or give up and let the
 * property state what it found.
 *
 * WHY POLLING RATHER THAN AN AWAIT. A queue drains when the PROVIDER goes idle:
 * the fake does it inside `completeTurn`, opencode does it when the SSE frame
 * announcing idle comes back over a real loopback socket, and the terminal
 * driver does it from a ready-poll that watches PTY output timing. There is no
 * promise the corpus can hold for that, and inventing a control verb for it
 * would be asking every driver to expose its own drain — the thing the contract
 * deliberately keeps private. The bound is the same 2s the drains use, for the
 * same reason: a driver that never gets there must FAIL rather than hang.
 */
async function waitUntil(condition: () => boolean, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) return false
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 5)
      if (typeof timer === 'object' && 'unref' in timer) timer.unref()
    })
  }
  return true
}

/**
 * THERE IS DELIBERATELY NO `settle(ms)` HELPER HERE (POD-2085 review, finding 2).
 *
 * One existed: a fixed wait, used by the anti-substitution property to give a
 * drain "room to happen" before asserting that nothing had. It was a bet on a
 * number — 250ms against a terminal drain whose floor is 800ms one directory
 * over — and the reviewer collected on it with a 400ms impostor that passed.
 * A corpus property that can be beaten by being slow is worse than no property,
 * because it reads as coverage. {@link waitUntil} waits for something that must
 * HAPPEN and stops the moment it does; nothing here waits out something that
 * must not, because the invariants are stated where they have definite answers
 * instead.
 */
const seqOf = (event: RuntimeEvent): number => Number(event.cursor.components.seq ?? 0)

const attachmentSourceFor = (kind: AttachmentKind): AttachmentSource =>
  kind === 'image'
    ? {
        bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
        filename: 'probe.png',
        mediaType: 'image/png',
      }
    : {
        bytes: new TextEncoder().encode('attachment probe'),
        filename: 'probe.txt',
        mediaType: 'text/plain',
      }

/**
 * A UNIQUE, GREPPABLE STRING PLANTED IN THE HARNESS'S OWN STORE (POD-2703,
 * review 1).
 *
 * ---------------------------------------------------------------------------
 * WHY THE CORPUS NEEDED THIS AND WHY IT IS NOT OPTIONAL
 * ---------------------------------------------------------------------------
 *
 * The first version of the resume and export properties asserted on the RESUME
 * REF: the resumed binding carries the ref that was asked for, the archive names
 * the same conversation. Every one of those assertions is about an IDENTIFIER,
 * and the review measured what that buys. A mutant whose `resume()` takes the
 * fresh-create path while still reporting the requested ref passed ALL FOUR
 * resume properties on all four families. An export whose payload was replaced
 * by a single garbage byte passed every export property on all four. A ref that
 * round-trips proves the plumbing and never the payload.
 *
 * What the user loses in that world is the only thing that matters: after a
 * crash or a hibernate they get a HEALTHY BLANK SESSION carrying the old ref,
 * and lost work is reported as a successful revival.
 *
 * So every property that claims a conversation survived now names a specific
 * string that was in it, and looks for that string on the far side. The witness
 * is the TURN'S OWN TEXT — no control verb was invented for it, because the
 * caller's words are exactly what a harness writes to its native store.
 *
 * IT IS UNIQUE PER PROPERTY, not per suite: two properties that planted the
 * same string could pass on a fixture that leaked one conversation's store into
 * another's, which is the neighbouring bug and not one worth being blind to.
 */
let witnessSeq = 0
const mintWitness = (targetName: string): string => `podium-witness-${targetName}-${++witnessSeq}`

/**
 * A REFUSAL, NOT MERELY A THROW (POD-2703, review 1).
 *
 * `resume()` and `export()` have no refusal arm in their return types, so the
 * corpus enforced refuse-not-degrade with `rejects.toThrow()`. That accepts ANY
 * exception: a driver that refused correctly and a driver that dereferenced
 * undefined were indistinguishable, and "typed and honest" was only half
 * enforced — the `Declared` reason was checked, the runtime answer was not.
 *
 * `DriverRefusalError` is the refusal channel for those two verbs, and this is
 * what makes a driver use it. The reason is pinned too: a caller branches on
 * `unsupported` versus `no_resume_ref` differently — one is permanent, the other
 * says "not yet" — so a refusal carrying the wrong one misroutes exactly the
 * decision the type exists to inform.
 *
 * EXPORTED, like {@link assertArchiveHonoursItsDeclaration}, so a driver-level
 * world that provokes a refusal the corpus cannot reach judges it by THIS
 * definition rather than by a hand-rolled copy that would drift into accepting a
 * bare throw again.
 */
export async function expectTypedRefusal(
  attempt: Promise<unknown>,
  reason: RefusalReason,
  what: string,
): Promise<void> {
  const outcome = await attempt.then(
    (value) => ({ refused: false as const, value }),
    (error: unknown) => ({ refused: true as const, error }),
  )
  expect(outcome.refused, `${what} RESOLVED instead of refusing`).toBe(true)
  if (!outcome.refused) return
  const { error } = outcome
  expect(
    isDriverRefusal(error),
    `${what} threw ${error instanceof Error ? `a bare ${error.name}: ${error.message}` : String(error)} rather than a typed DriverRefusalError — a caller cannot branch on that`,
  ).toBe(true)
  if (!isDriverRefusal(error)) return
  expect(error.refusal.reason, `${what} refused with the wrong reason`).toBe(reason)
}

/** One conversation the corpus planted, and how to recognise it afterwards. */
interface Conversation {
  /** `null` only for a driver declaring `resumeRefTiming: 'never'`. */
  ref: ResumeRef | null
  witness: string
}

export function describeDriverConformance(target: ConformanceTarget): void {
  describe(`driver conformance — ${target.name} (${target.family})`, () => {
    const setup = (): {
      handle: Promise<AgentSessionHandle>
      control: ConformanceControl
      driver: ReturnType<ConformanceTarget['createDriver']>['driver']
      spec: SessionSpec
    } => {
      target.reset()
      const { driver, control } = target.createDriver()
      const spec = target.spec()
      return { handle: driver.create(spec), control, driver, spec }
    }

    // -----------------------------------------------------------------------
    // Capabilities: the declaration must be honest before anything else is
    // worth checking — every later property reads it.
    // -----------------------------------------------------------------------

    describe('capabilities', () => {
      it('declares every core primitive, implemented or explicitly declined', () => {
        const { driver } = setup()
        const caps = driver.capabilities()
        // `Declared<T>` exists so a gap is stated, not silent. A capability
        // object missing an axis entirely is the failure mode the totality of
        // the type is supposed to prevent — assert it at runtime too, because
        // a driver built from a cast can still get here.
        for (const axis of [
          'send',
          'interrupt',
          'interactions',
          'observation',
          'transcript',
          'staging',
          'attach',
          'lease',
          'snapshot',
          'archive',
        ] as const) {
          expect(caps[axis], `capability axis '${axis}' is undeclared`).toBeDefined()
        }
        expect(CORE_PRIMITIVES.length).toBeGreaterThan(0)
      })

      it('claims `unverified` ONLY where the driver is entitled to it', () => {
        const { driver } = setup()
        // The check lives in an exported function so the "corpus has teeth"
        // tests can drive it with a dishonest driver and watch it refuse. An
        // assertion whose only caller is its own property cannot be shown to
        // bite.
        assertUnverifiedClaimHonest(target.family, driver.capabilities(), driver.id)
      })

      it('claims at-least-once interactions only for permitted terminal sources', () => {
        const { driver } = setup()
        assertInteractionDeliveryClaim(target.family, driver.capabilities())
      })

      it('cannot declare an ARCHIVE it has no resume ref to put in one', () => {
        const { driver } = setup()
        const caps = driver.capabilities()
        if (caps.resumeRefTiming !== 'never') return
        /**
         * TWO DECLARATIONS THAT CANNOT BOTH BE TRUE (POD-2703).
         *
         * `SessionArchive.resume` is not optional, and the archive guarantee is
         * that an archive suffices to CONTINUE the conversation on another
         * machine. A driver whose harness never mints a resume ref has nothing
         * to put in that field, so an archive it produced could only carry a
         * fabricated one — a backup that restores into a conversation that does
         * not exist. The honest declaration is `unsupported`, with the reason a
         * human reads in `podium doctor`.
         *
         * Checked here rather than left to the export properties because a
         * capability pair that contradicts itself is wrong before any verb runs,
         * and because this is the one cross-axis constraint the type system
         * cannot state: both axes are independently well-typed.
         */
        expect(
          caps.archive.supported,
          'a driver that never mints a resume ref cannot declare an archive',
        ).toBe(false)
      })

      it('ships dedicated placement, or declares that it does not', () => {
        const { driver } = setup()
        // v1 is dedicated-only: per-session MemoryMax and OOM isolation exist
        // only when session = process. Pooling is a DECLARED capability so a
        // pooled session visibly lacks the guarantee (spec §6).
        expect(['dedicated', 'pooled']).toContain(driver.capabilities().placement)
      })
    })

    // -----------------------------------------------------------------------
    // Attachment staging
    // -----------------------------------------------------------------------

    describe('attachment staging', () => {
      it('returns a staged ref matching its declaration, or a typed refusal', async () => {
        const { handle, driver } = setup()
        const session = await handle
        const declared = driver.capabilities().staging

        if (!declared.supported) {
          await expect(
            session.stageAttachment(attachmentSourceFor('image')),
          ).resolves.toMatchObject({ reason: 'unsupported' })
          return
        }

        const declaredKinds = [...declared.value.kinds]
        expect(declaredKinds.length).toBeGreaterThan(0)
        expect(new Set(declaredKinds).size).toBe(declaredKinds.length)
        for (const kind of declaredKinds) expect(['image', 'file']).toContain(kind)
        // STRUCTURAL ONLY. This prevents an invented prompt-form value and the
        // impossible local-image/file pairing; it does not prove that send()
        // presents a staged ref in the declared form. That requires a driver
        // boundary test with an observable provider prompt.
        //
        // READ PER KIND, because `promptForm` may be one form for every
        // declared kind or one form each (POD-2819: codex carries an image as a
        // typed `localImage` part and a file as text, and no single label is
        // true of both). Every declared kind must name a form, and the pairing
        // that is always a lie — a FILE delivered as a local image — is
        // refused whichever spelling was used.
        for (const kind of declaredKinds) {
          const form = attachmentPromptFormFor(declared.value, kind)
          expect(['path-text', 'local-image', 'file-part']).toContain(form)
          if (form === 'local-image') expect(kind).toBe('image')
        }
        // A form declared for a kind this driver does not stage is a
        // declaration about bytes it will never be handed.
        if (typeof declared.value.promptForm !== 'string') {
          for (const kind of Object.keys(declared.value.promptForm)) {
            expect(declaredKinds).toContain(kind)
          }
        }

        for (const kind of ['image', 'file'] as const) {
          const source = attachmentSourceFor(kind)
          if (!declaredKinds.includes(kind)) {
            await expect(session.stageAttachment(source)).resolves.toMatchObject({
              reason: 'unsupported',
            })
            continue
          }
          const staged = await session.stageAttachment(source)
          expect(staged).not.toHaveProperty('reason')
          if ('reason' in staged) continue
          expect(staged).toMatchObject({
            id: expect.any(String),
            path: expect.any(String),
            filename: source.filename,
            mediaType: source.mediaType,
            kind,
          })
          expect(staged.id.length).toBeGreaterThan(0)
          expect(staged.path.length).toBeGreaterThan(0)
        }

        await session.kill()
        await expect(
          session.stageAttachment(attachmentSourceFor(declaredKinds[0] ?? 'file')),
        ).resolves.toMatchObject({ reason: 'not_running' })
      })

      it('enforces the staging declaration when attachments reach send', async () => {
        const { handle, driver } = setup()
        const session = await handle
        const declared = driver.capabilities().staging
        const foreignRef = (kind: AttachmentKind): AttachmentRef => ({
          id: `foreign-${kind}`,
          path: `/foreign/attachment-probe.${kind === 'image' ? 'png' : 'txt'}`,
          filename: kind === 'image' ? 'probe.png' : 'probe.txt',
          mediaType: kind === 'image' ? 'image/png' : 'text/plain',
          kind,
        })
        const send = (attachment: AttachmentRef) =>
          session.send(
            { text: 'inspect this attachment', attachments: [attachment] },
            { origin: 'human', delivery: 'when-ready' },
          )

        // HAND-BUILT ON PURPOSE. Passing this through stageAttachment() would
        // prove the stager honours its declaration while leaving send() free to
        // silently accept a ref from a session that cannot stage attachments.
        if (!declared.supported) {
          await expect(send(foreignRef('image'))).resolves.toMatchObject({
            outcome: 'refused',
          })
          return
        }

        // The converse keeps a broad "refuse every attachment" guard from
        // satisfying the negative half of the contract. A ref minted by this
        // session for a declared kind must make it through send().
        const supportedKind = declared.value.kinds[0]
        expect(supportedKind).toBeDefined()
        if (!supportedKind) return
        const staged = await session.stageAttachment(attachmentSourceFor(supportedKind))
        expect(staged).not.toHaveProperty('reason')
        if ('reason' in staged) return
        await expect(send(staged)).resolves.not.toMatchObject({ outcome: 'refused' })

        // A supported driver still owns the negative half for every kind it did
        // not declare. Keep this ref foreign so the assertion reaches send()
        // directly instead of succeeding at the earlier staging boundary.
        const undeclaredKind = (['image', 'file'] as const).find(
          (kind) => !declared.value.kinds.includes(kind),
        )
        if (undeclaredKind) {
          await expect(send(foreignRef(undeclaredKind))).resolves.toMatchObject({
            outcome: 'refused',
          })
        }
      })
    })

    // -----------------------------------------------------------------------
    // Turns: the four outcomes
    // -----------------------------------------------------------------------

    describe('send — the four outcomes', () => {
      it('boundary delivery waits for completion and opens an active mail turn, or explicitly refuses support', async () => {
        const { handle, control, driver } = setup()
        const session = await handle
        const id = session.binding.sessionId
        await session.send({ text: 'work first' }, { origin: 'human', delivery: 'when-ready' })
        const before = await session.snapshot()
        const receipt = await session.send(
          { text: 'read issue mail' },
          {
            origin: 'mail',
            delivery: 'at-boundary',
            principal: { kind: 'system', ref: 'issue-mail' },
          },
        )
        if (!driver.capabilities().send.native.includes('at-boundary')) {
          expect(receipt).toMatchObject({ outcome: 'refused', refusal: { reason: 'unsupported' } })
          return
        }
        expect(receipt).toMatchObject({ outcome: 'queued', deliveredAs: 'at-boundary' })
        expect(control.textDeliveries(id)).toBe(1)
        expect((await session.snapshot()).turnEpoch).toBe(before.turnEpoch)
        await control.completeTurn(id)
        await expect.poll(() => control.textDeliveries(id)).toBe(2)
        await expect.poll(async () => (await session.state()).phase).toBe('working')
        expect((await session.snapshot()).turnEpoch).toBeGreaterThan(before.turnEpoch)
        const events = await drainUntil(
          session.events(before.cursor),
          (e) => e.t === 'turn' && e.ev.ev === 'started' && e.ev.origin === 'mail',
        )
        expect(events.some((e) => e.t === 'turn' && e.ev.ev === 'completed')).toBe(true)
      })

      it('ACCEPTED opens a turn and reports the delivery actually used', async () => {
        const { handle, control, driver } = setup()
        const session = await handle
        const receipt = await session.send(
          { text: 'hello' },
          { origin: 'human', delivery: 'when-ready' },
        )
        expect(receipt.outcome).toBe('accepted')
        if (receipt.outcome !== 'accepted') return
        expect(receipt.turnEpoch).toBeGreaterThan(0)
        expect(receipt.deliveredAs).toBe('when-ready')
        // The counter's other end: a send that DID prove itself also delivered
        // exactly once, so the `unverified` assertion below is measuring
        // restraint rather than a counter nobody increments.
        expect(control.textDeliveries(session.binding.sessionId)).toBe(1)
        // Rule 2: the guarantee is family-invariant, the MECHANISM is declared —
        // and a driver may not invent a mechanism it never claimed.
        expectDeclaredProof(driver.capabilities(), receipt)
      })

      it('QUEUED carries a durable position rather than a shrug', async () => {
        const { handle } = setup()
        const session = await handle
        await session.send({ text: 'first' }, { origin: 'human', delivery: 'when-ready' })
        const receipt = await session.send(
          { text: 'second' },
          { origin: 'human', delivery: 'queue' },
        )
        expect(receipt.outcome).toBe('queued')
        if (receipt.outcome !== 'queued') return
        expect(receipt.position).toBeGreaterThan(0)
        expect(receipt.deliveredAs).toBe('queue')
      })

      it('REFUSED is typed, and `needs_user` is what a blocking ask produces', async () => {
        const { handle, control } = setup()
        const session = await handle
        control.askInteraction(session.binding.sessionId, 'permission')
        const receipt = await session.send(
          { text: 'go on' },
          { origin: 'steward', delivery: 'when-ready' },
        )
        expect(receipt.outcome).toBe('refused')
        if (receipt.outcome !== 'refused') return
        // Typed reason, not a string a caller has to parse. This is what lets
        // the steward branch instead of retrying blind.
        expect(receipt.refusal.reason).toBe('needs_user')
      })

      it('reports a `steer` downgrade via deliveredAs — never silently', async () => {
        const { handle, driver } = setup()
        const session = await handle
        await session.send({ text: 'open a turn' }, { origin: 'human', delivery: 'when-ready' })
        const receipt = await session.send(
          { text: 'and this too' },
          { origin: 'mail', delivery: 'steer' },
        )
        const nativeSteer = driver.capabilities().send.native.includes('steer')
        if (nativeSteer) {
          expect(receipt.outcome).toBe('accepted')
          if (receipt.outcome !== 'accepted') return
          expect(receipt.deliveredAs).toBe('steer')
          // THE LIST CANNOT ROT IN THE OTHER DIRECTION EITHER (POD-2085 review,
          // finding 6). Everything else about `NO_NATIVE_STEER_DRIVERS` is
          // asserted on the branch below, which a driver with native steer never
          // reaches — so a driver that GAINS a steer verb would leave a stale
          // permission on the list with nothing to trip over it. An entitlement
          // is a record of an absence; when the absence ends, so does it.
          expect(
            targetMayDeclineNativeSteer(driver.id, driver.harness),
            `driver '${driver.id}' (${driver.harness}) has native steer AND is listed as entitled to decline it — remove it from NO_NATIVE_STEER_DRIVERS (or, for generic-pty, NO_NATIVE_STEER_TERMINAL_HARNESSES)`,
          ).toBe(false)
          return
        }
        // The permitted failure is the DOWNGRADE, never the silence. Whatever
        // the outcome, `deliveredAs` must say what really happened.
        //
        // AND THE EXEMPTION IS THIS DRIVER'S, NOT ITS FAMILY'S (POD-2085). The
        // family row alone stopped meaning anything the moment `no-native-steer`
        // went on all three of them; the driver-id pin is what makes inheriting
        // it an edit somebody has to make on purpose. See
        // `../../permitted-failures.ts`.
        assertNoNativeSteerEntitled(target.family, driver.id, driver.harness)
        expect(receipt.outcome === 'queued' || receipt.outcome === 'accepted').toBe(true)
        if (receipt.outcome === 'queued' || receipt.outcome === 'accepted') {
          expect(receipt.deliveredAs).not.toBe('steer')
          expectDeclaredDelivery(driver.capabilities(), receipt)
        }
      })

      it('never reports a delivery it did not declare native', async () => {
        /**
         * THE TEETH THAT REPLACE THE FAMILY PERMISSION (POD-2023).
         *
         * `no-native-steer` is now permitted to all three families — W5 measured
         * opencode and found steering to be a per-HARNESS protocol verb rather
         * than a family property (see `../../permitted-failures.ts`). That makes
         * `permits(family, 'no-native-steer')` above true for everyone and
         * therefore worth nothing on its own. POD-2085 put a gate back where the
         * fact lives, by pinning the DRIVER IDS entitled to the row; this
         * property is the other half, and it stayed as written.
         *
         * What is worth something is the DECLARATION: `send.native` says, per
         * driver, which deliveries are real. This property pins both directions
         * of it across every delivery mode the corpus can reach — a driver may
         * not answer with a `deliveredAs` it never claimed it could perform, and
         * a driver that claims one must actually use it when asked. That bites
         * on every family, which is exactly what the family permission stopped
         * doing.
         */
        const { handle, driver } = setup()
        const session = await handle
        const capabilities = driver.capabilities()
        const first = await session.send(
          { text: 'one' },
          { origin: 'human', delivery: 'when-ready' },
        )
        expectDeclaredDelivery(capabilities, first)
        const queued = await session.send({ text: 'two' }, { origin: 'human', delivery: 'queue' })
        expectDeclaredDelivery(capabilities, queued)
        // The requested mode, when the driver says it is native, is the mode
        // that must come back. Otherwise the declaration describes nothing.
        if (capabilities.send.native.includes('when-ready') && first.outcome !== 'refused') {
          expect(first.deliveredAs).toBe('when-ready')
        }
      })

      it('DOES what `deliveredAs: steer` says — the substitution nothing else catches', async () => {
        /**
         * DELIVERY SEMANTICS, NOT DELIVERY VOCABULARY (POD-2085).
         *
         * Everything above this line checks what a receipt SAYS.
         * `expectDeclaredDelivery` catches a driver naming a mode absent from its
         * own `send.native`, and the downgrade property catches a driver that
         * says `steer` having declared it cannot. Neither catches the case in
         * between, which is the one that costs a caller work: a driver that
         * declares `steer` native, answers a steer request with
         * `deliveredAs: 'steer'`, and QUEUES the words. Every property passes.
         * The steward believes its correction reached the running turn; the
         * agent finishes the turn without it and reads the correction afterwards
         * as a fresh instruction, which for a "stop, you're editing the wrong
         * file" is the difference between a nudge and a second wrong edit.
         *
         * THE WITNESS IS THE DELIVERY, AND IT IS READ AT RECEIPT TIME — which is
         * what makes this check race-free (POD-2085 review, finding 2). The
         * first version waited a fixed 250ms after fencing the turn and then
         * asserted no new epoch had appeared, so an impostor whose queue drained
         * a little later simply outlasted the corpus; the reviewer built one at
         * 400ms and it passed, and the terminal family's own drain cannot even
         * type sooner than `READY_FLOOR_MS` = 800ms. Racing an unknown drain
         * with a fixed sleep is not a test, it is a bet.
         *
         * There is nothing to race, because `accepted` already means the
         * provider took the words. So the question is asked at the only moment
         * with a definite answer: the instant the receipt resolves, had the
         * caller's text reached the agent? A steer says yes by definition. An
         * impostor holding the words in a queue says no, however honest its
         * receipt fields look, and it cannot make the answer true later without
         * also opening the turn its receipt swore it did not open.
         */
        const { handle, control } = setup()
        const session = await handle
        const sessionId = session.binding.sessionId
        const opened = await session.send(
          { text: 'open a turn' },
          { origin: 'human', delivery: 'when-ready' },
        )
        expect(opened.outcome).toBe('accepted')
        if (opened.outcome !== 'accepted') return
        const openEpoch = opened.turnEpoch
        const before = control.textDeliveries(sessionId)

        const receipt = await session.send(
          { text: 'and this too' },
          { origin: 'mail', delivery: 'steer' },
        )
        // A refusal delivered nothing, so there are no semantics to check. The
        // downgrade property above already pins which outcomes are legal here.
        if (receipt.outcome === 'refused' || receipt.outcome === 'unverified') return

        if (receipt.deliveredAs === 'steer') {
          const epochAfterReceipt = (await session.snapshot()).turnEpoch
          const afterReceipt = control.textDeliveries(sessionId)
          // THE FENCE IS THE SECOND QUESTION, not a second chance at the first.
          // A steer's words were already in this turn, so its ending must not
          // deliver anything — while a queue that was calling itself a steer
          // drains exactly here. See the assertion's own note for what this
          // does and does not catch.
          await control.completeTurn(sessionId)
          assertSteerJoinedOpenTurn({
            receipt,
            openEpoch,
            epochAfterReceipt,
            textDeliveries: {
              before,
              afterReceipt,
              afterFence: control.textDeliveries(sessionId),
            },
          })
          return
        }

        // THE OTHER HALF: a reported queue must be a real queue, in both
        // directions. `deliveredAs: 'queue'` promises the caller two things —
        // the words are NOT with the agent yet, and they will be — and a driver
        // that breaks either one has told them their work is somewhere it is
        // not.
        expect(receipt.deliveredAs).toBe('queue')
        expect(
          control.textDeliveries(sessionId),
          'a receipt said `queue` while the words had already gone to the agent — that is a send wearing a queue label',
        ).toBe(before)
        await control.completeTurn(sessionId)
        const delivered = await waitUntil(() => control.textDeliveries(sessionId) > before)
        expect(delivered, 'a queued turn was never delivered after the turn fenced').toBe(true)
        /**
         * WHY THE EPOCH IS NOT ASSERTED ON THIS SIDE, deliberately and after
         * measuring it (POD-2085). The mirror of the steer branch would be "a
         * queued turn MUST open a new epoch". It is true of the drivers that
         * mint their own — the fake and opencode both advance on the drained
         * delivery — and NOT observable on the terminal family, where the epoch
         * is minted by the causal observer from the harness's own signals and a
         * `snapshot()` taken between the drain and the next observation honestly
         * reports the epoch nobody has revised yet. Asserting it would fail a
         * driver for the observer's latency, which says nothing about delivery.
         *
         * The trade was worth naming rather than assuming (review round 1,
         * finding 1). What this branch proves is that the words REACHED THE
         * AGENT after the fence, which is the part a caller's work depends on.
         *
         * The separate turn-fence property now proves the premise this note once
         * assumed: a second provider terminal signal emits no second terminal
         * event and does not move the epoch. Its later provider ask is the
         * ordering witness, so that absence is not inferred from a fixed wait.
         */
      })

      it('UNVERIFIED is available exactly to the drivers permitted it', async () => {
        const { handle, control, driver } = setup()
        const session = await handle
        const permitted = permitsUnverifiedSend(target.family, driver.id)

        // THE CONVERSE IS EXERCISED, NOT RESTATED. An earlier version re-asserted
        // the capability flag here — the identical assertion made in the
        // capabilities block — so nothing went red if this property were deleted.
        // Now a family that may not return `unverified` is actually PUSHED at the
        // failure and must not produce one.
        control.failNextVerification(session.binding.sessionId)
        let receipt: TurnReceipt | undefined
        let threw = false
        try {
          receipt = await session.send(
            { text: 'did this land?' },
            { origin: 'human', delivery: 'when-ready' },
          )
        } catch {
          // A driver that declared the outcome impossible may refuse to model it
          // at all. Throwing is a legitimate answer to "produce an outcome you
          // said you cannot produce"; silently producing it is not.
          threw = true
        }

        if (!permitted) {
          expect(driver.capabilities().send.mayReturnUnverified).toBe(false)
          if (!threw) expect(receipt?.outcome).not.toBe('unverified')
          return
        }

        expect(threw).toBe(false)
        expect(receipt?.outcome).toBe('unverified')
        if (receipt?.outcome !== 'unverified') return
        // The two-generals gap made explicit: the caller is told how long we
        // already waited, so "retry or surface" is their decision with the truth
        // in hand rather than a guess.
        expect(receipt.verificationWindowMs).toBeGreaterThan(0)
        // NEVER CONVERTED, NEVER RETRIED INTO A LIE. The whole reason this
        // outcome exists is that the old code retried an unprovable submit up to
        // twice and reported success. `unverified` must reach the caller as
        // itself — not silently upgraded to `accepted`, not downgraded to
        // `refused`. OpenCode v1 can start a turn while its text part remains
        // unproven; that epoch is not receipt proof (POD-4834).
        expect(receipt.deliveredAs).toBeTruthy()
        const after = await session.snapshot()
        if (driver.id !== 'opencode-server') expect(after.turnEpoch).toBe(0)
        // DIRECTLY, not by inference. The epoch assertion above only refutes a
        // retry that OPENS A TURN; a terminal driver can re-type a prompt with
        // no epoch moving anywhere, which is precisely what the mechanism this
        // outcome replaced did — it re-submitted an unprovable send up to twice
        // and called the result success. One send, one delivery of the caller's
        // words, however many keystrokes that took.
        expect(control.textDeliveries(session.binding.sessionId)).toBe(1)
      })
    })

    // -----------------------------------------------------------------------
    // Interactions
    // -----------------------------------------------------------------------

    describe('interactions', () => {
      it('asked → answered, and the ask is enumerable while open', async () => {
        const { handle, control } = setup()
        const session = await handle
        const id = control.askInteraction(session.binding.sessionId, {
          kind: 'permission',
          payload: { v: 1, toolName: 'Bash', inputSummary: 'ls', canAlwaysAllow: false },
        })
        const open = await session.interactions()
        // "Stuck" is supposed to be impossible to hide: a blocked session is BY
        // CONSTRUCTION a session with an open interaction (spec §4).
        expect(open.map((i: PendingInteraction) => i.id)).toContain(id)
        expect(await session.answer(id, { decision: 'allow' })).toEqual({ ok: true })
        expect(await session.interactions()).toHaveLength(0)
      })

      it('an OPEN ask is visible in state(), not only on the event stream', async () => {
        /**
         * THE PROPERTY THAT WAS MISSING, AND THE ONE W5's REVIEW CAUGHT A DRIVER
         * THROUGH (POD-2023).
         *
         * The corpus pinned `needs_user` only as a REFUSAL REASON on a receipt,
         * so it never asked whether the session's own PROJECTION agrees with its
         * event stream. A driver could emit `{t:'state', change:{kind:'needs_user'}}`
         * and leave `state()` reporting `working` — which is exactly what the
         * opencode driver did for one release: the PendingInteraction row
         * appeared, the badge stayed "working" for as long as the human took to
         * answer, and every attention surface that reads the phase stayed quiet.
         *
         * Spec §4's claim is that "a blocked session is BY CONSTRUCTION a session
         * with an open interaction". That has to hold on BOTH readers of a driver
         * — `interactions()` and `state()` — or the two disagree about the one
         * thing a stuck session is defined by. This asserts them together.
         */
        const { handle, control, driver } = setup()
        const session = await handle
        const declared = driver.capabilities().interactions
        if (!declared.supported) return
        const before = (await session.state()).phase
        expect(before).not.toBe('needs_user')

        const id = control.askInteraction(session.binding.sessionId, 'permission')
        expect((await session.interactions()).map((i) => i.id)).toContain(id)
        // THE PROJECTION, not the stream. `snapshot()` carries the same value for
        // the same reason: a consumer bootstrapping mid-block must see the block.
        expect((await session.state()).phase).toBe('needs_user')
        expect((await session.snapshot()).state.phase).toBe('needs_user')

        /**
         * …AND THE ASK ITSELF CLOSES, whichever way the answer went.
         *
         * A driver is ENTITLED to refuse: the terminal family declines
         * keystroke-emulated permissions outright (POD-707 — the native menu's
         * ordinals vary per ask, so a denial can approve), and that refusal is a
         * feature. Refused means the ask stays open, which is the whole point of
         * refusing rather than degrading.
         *
         * WHAT IS DELIBERATELY *NOT* ASSERTED HERE: that the phase leaves
         * `needs_user` after a successful answer. That is not family-invariant,
         * and discovering why is what this property is worth beyond its forward
         * direction. For a SERVER driver the driver IS the observer — it saw the
         * ask arrive on its own protocol and it sees the reply land, so it owns
         * the projection and must move it. For a TERMINAL driver the phase comes
         * from an EXTERNAL observer watching the screen: answering types digits,
         * and the transition out of `needs_user` is the observer's to report when
         * the menu actually closes. A terminal driver that moved the phase itself
         * would be fabricating state it has not observed — exactly what the
         * causal contract forbids, and a worse failure than reporting it late.
         *
         * The FORWARD direction above is the invariant, and it is the one spec §4
         * rests on: a session with an open ask reports itself blocked.
         */
        const answered = await session.answer(id, { decision: 'allow' })
        const stillOpen = (await session.interactions()).map((i) => i.id)
        expect(stillOpen.includes(id)).toBe(!answered.ok)
      })

      it('answering twice is a typed error, not a double action', async () => {
        const { handle, control } = setup()
        const session = await handle
        const id = control.askInteraction(session.binding.sessionId, 'question')
        await session.answer(id, { index: 0 })
        const second = await session.answer(id, { index: 1 })
        expect(second).toEqual({ ok: false, reason: 'already-answered' })
      })

      it('answering an unknown interaction is refused, not ignored', async () => {
        const { handle } = setup()
        const session = await handle
        expect(await session.answer('no-such-interaction', {})).toEqual({
          ok: false,
          reason: 'unknown-interaction',
        })
      })

      it('may be asked in ANY phase, including before the first turn', async () => {
        const { handle, control, driver } = setup()
        const session = await handle
        const declared = driver.capabilities().interactions
        if (!declared.supported) return
        /**
         * THE PROPERTY IS ABOUT PHASE, NOT ABOUT KIND COVERAGE — and it is asked
         * in a kind THIS DRIVER DECLARES (POD-2023).
         *
         * Resume-time recovery prompts are the motivating case: they are asked
         * while the handle is still STARTING, and a driver that gated
         * interactions on a running turn would strand every background executor
         * at boot. But `recovery` is a kind only some harnesses have a channel
         * for — opencode's protocol carries `permission` and `question` and
         * nothing else — and hardcoding it here would have forced a server
         * driver to fabricate an ask its harness cannot produce in order to pass
         * a property about timing.
         *
         * So the kind comes from the capability declaration, which makes this
         * STRICTER rather than looser: a driver must now be able to produce, at
         * boot, an ask of a kind it publicly claims — and a driver that claimed
         * `recovery` still has to deliver `recovery`.
         */
        const kinds = declared.value.kinds
        const kind = kinds.includes('recovery') ? 'recovery' : kinds[0]
        if (!kind) return
        const id = control.askInteraction(session.binding.sessionId, defaultAskFor(kind))
        expect((await session.interactions()).map((i) => i.id)).toContain(id)
      })

      it('declared at-least-once asks may repeat only where permitted', async () => {
        const { handle, control, driver } = setup()
        const session = await handle
        const declared = driver.capabilities().interactions
        if (!declared.supported || !declared.value.atLeastOnce) return
        expect(permits(target.family, 'at-least-once-interactions')).toBe(true)
        const first = control.askInteraction(session.binding.sessionId, 'permission')
        const duplicate = control.reaskInteraction(session.binding.sessionId, first)
        // A re-rendered menu mints a SECOND id for the SAME logical ask. The
        // contract does not pretend otherwise; `source` makes it visible and
        // consumers must dedupe by fingerprint.
        expect(duplicate).not.toBe(first)
        const open = await session.interactions()
        expect(open.length).toBeGreaterThanOrEqual(2)
        expect(open.every((i) => i.source === declared.value.source)).toBe(true)
      })
    })

    // -----------------------------------------------------------------------
    // Interrupt
    // -----------------------------------------------------------------------

    describe('interrupt', () => {
      it('REQUESTS a fence and never manufactures one', async () => {
        const { handle, control } = setup()
        const session = await handle
        const accepted = await session.send(
          { text: 'long task' },
          { origin: 'human', delivery: 'when-ready' },
        )
        expect(accepted.outcome).toBe('accepted')
        const before = await session.snapshot()

        await session.interrupt()

        // NOTHING closed the turn yet. Fences are absorbing and state is never
        // fabricated — an interrupt that emitted its own fence would let a
        // consumer believe a turn ended that the provider is still running.
        const afterRequest = await session.snapshot()
        expect(afterRequest.turnEpoch).toBe(before.turnEpoch)

        // Provider confirmation is what fences it. Everything the driver emits
        // in between — liveness heartbeats, transcript items — is allowed; what
        // is pinned is that a TURN event arrives only now, and the assertion
        // above already proved none arrived before.
        await control.completeTurn(session.binding.sessionId)
        const events = await drainUntil(session.events(before.cursor), (e) => e.t === 'turn')
        expect(events.filter((e) => e.t === 'turn').length).toBeGreaterThan(0)
      })
    })

    // -----------------------------------------------------------------------
    // Fine watch: the token-fragment stream, and the join that makes it usable
    // (POD-2293). The corpus asserted NOTHING about `kind:'delta'` before this
    // group, which is how opencode shipped fragments that joined to no item for
    // three work items — every driver test that exercised deltas synthesized
    // them, and a synthesized fragment agrees with whatever the test invented.
    // -----------------------------------------------------------------------

    describe('transcript identity', () => {
      it('replays stable unique ids for repeated text and reuses opaque page anchors', async () => {
        const { handle, control, driver } = setup()
        const declared = driver.capabilities().transcript
        if (!declared.supported || !declared.value.history) return
        const session = await handle
        const text = 'identity witness: identical text at different positions'
        for (let turn = 0; turn < 2; turn++) {
          const before = await session.snapshot()
          const receipt = await session.send({ text }, { origin: 'human', delivery: 'when-ready' })
          expect(receipt.outcome).toBe('accepted')
          await control.completeTurn(session.binding.sessionId)
          const events = await drainUntil(
            session.events(before.cursor),
            (event) =>
              event.t === 'turn' && (event.ev.ev === 'completed' || event.ev.ev === 'failed'),
          )
          expect(events.some((event) => event.t === 'turn')).toBe(true)
        }
        const first = await session.transcript.history({ limit: 100 })
        const second = await session.transcript.history({ limit: 100 })
        const ids = first.items.map((item) => item.id)
        expect(ids.length).toBeGreaterThanOrEqual(2)
        expect(ids.every((id) => id.length > 0)).toBe(true)
        expect(second.items.map((item) => item.id)).toEqual(ids)
        expect(new Set(ids).size).toBe(ids.length)
        const repeated = first.items.filter((item) => item.role === 'user' && item.text === text)
        expect(repeated).toHaveLength(2)
        expect(new Set(repeated.map((item) => item.id)).size).toBe(2)
        expect(first.head).toBeDefined()
        expect(first.tail).toBeDefined()
        const after = await session.transcript.history({
          from: first.head,
          direction: 'after',
          limit: 100,
        })
        const before = await session.transcript.history({
          from: first.tail,
          direction: 'before',
          limit: 100,
        })
        expect(after.items.map((item) => item.id)).toEqual(ids.slice(1))
        expect(before.items.map((item) => item.id)).toEqual(ids.slice(0, -1))
      })

      it('reads history from the Store rollout, not the live process', async () => {
        /**
         * HISTORY IS AT-REST DATA (ADR 10, decision B).
         *
         * A live Driver reads history through its injected Store port over the
         * agent's on-disk store — never from a protocol call or process memory,
         * which for every measured agent returns exactly what the disk holds
         * while adding a process dependency and a second cursor namespace. The
         * target proves the delegation by exposing the Store's own read
         * (`control.readStoreHistory`); targets that have not moved yet leave
         * it absent and this property skips rather than asserting a shape they
         * never promised.
         *
         * ARMED: the codex fake's `thread/read` answers empty by design, while
         * its rollout map holds the conversation. A driver that regressed to
         * the live RPC would return no witness here while the Store holds it,
         * and the equality below goes red. (Verified by pointing the driver's
         * history back at the live call and watching this fail.)
         */
        const { handle, control, driver } = setup()
        if (!control.readStoreHistory) return
        const declared = driver.capabilities().transcript
        if (!declared.supported || !declared.value.history) return
        const session = await handle
        // A thread that has not run its first turn yet has no rollout file:
        // history is an empty page, not an error.
        const empty = await session.transcript.history({ limit: 100 })
        expect(empty.items).toEqual([])
        expect(empty.hasMore).toBe(false)
        const witness = mintWitness(`${target.name}-store`)
        const receipt = await session.send(
          { text: witness },
          { origin: 'human', delivery: 'when-ready' },
        )
        expect(receipt.outcome).toBe('accepted')
        await control.completeTurn(session.binding.sessionId)
        const history = await session.transcript.history({ limit: 100 })
        const store = await control.readStoreHistory(session.binding.sessionId)
        expect(history.items).toEqual([...store])
        expect(history.items.some((item) => item.text.includes(witness))).toBe(true)
      })
    })

    describe('fine watch — token fragments', () => {
      const CHUNKS = ['Hel', 'lo, ', 'world'] as const
      const WHOLE = CHUNKS.join('')

      it('supplies a fragment stream EXACTLY when it declares `fine`', () => {
        const { driver, control } = setup()
        const declared = driver.capabilities().observation.watchLevels.includes('fine')
        // The converse is the half that matters. A driver declaring `fine` with
        // no way to induce a fragment would make every property below vacuous,
        // and a green suite that proves nothing is worse than a red one.
        expect(
          typeof control.streamAssistantText === 'function',
          declared
            ? `driver declares watch level 'fine' but its control cannot stream a reply`
            : `driver declares no 'fine' watch level but its control streams fragments`,
        ).toBe(declared)
      })

      it('emits NO fragment while every watcher is coarse', async () => {
        const { handle, control, driver } = setup()
        if (!driver.capabilities().observation.watchLevels.includes('fine')) return
        const session = await handle
        const release = await session.watch('coarse')
        await settleWatch()
        const receipt = await session.send(
          { text: 'quiet' },
          { origin: 'human', delivery: 'when-ready' },
        )
        expect(receipt.outcome).toBe('accepted')
        const collected = drainUntil(
          session.events('bootstrap'),
          (e) => e.t === 'turn' && (e.ev.ev === 'completed' || e.ev.ev === 'failed'),
          3000,
        )
        await control.streamAssistantText?.(session.binding.sessionId, CHUNKS)
        await control.completeTurn(session.binding.sessionId)
        const events = await collected
        release()
        expect(events.filter(isFineOnlyEvent)).toEqual([])
      })

      it('streams fragments under a fine watch, and every one joins its completed item', async () => {
        const { handle, control, driver } = setup()
        if (!driver.capabilities().observation.watchLevels.includes('fine')) return
        const session = await handle
        const release = await session.watch('fine')
        await settleWatch()
        const receipt = await session.send(
          { text: 'stream it' },
          { origin: 'human', delivery: 'when-ready' },
        )
        expect(receipt.outcome).toBe('accepted')
        const collected = drainUntil(
          session.events('bootstrap'),
          (e) => e.t === 'turn' && (e.ev.ev === 'completed' || e.ev.ev === 'failed'),
          3000,
        )
        await control.streamAssistantText?.(session.binding.sessionId, CHUNKS)
        await control.completeTurn(session.binding.sessionId)
        const events = await collected
        release()

        const deltas = events.filter(isDeltaEvent)
        expect(deltas.length, 'a fine watcher saw no fragments at all').toBeGreaterThan(0)

        // THE JOIN. Every fragment must name an item the same turn completed, by
        // the contract's own identity function — which is the assertion opencode
        // could not pass before POD-2293, because its fragments carried a raw
        // part id and its items carried a stamped cursor.
        const completedIds = new Set<string>()
        for (const event of events) {
          if (event.t !== 'item' || event.item.kind !== 'complete') continue
          completedIds.add(streamItemIdOf(event.item.item))
        }
        for (const event of events.filter(isFineOnlyEvent)) {
          const claimed = fineOnlyStreamId(event)
          expect(
            claimed !== undefined && completedIds.has(claimed),
            `live-only item '${claimed}' joins no completed item in this turn ` +
              `(completed: ${[...completedIds].join(', ') || 'none'})`,
          ).toBe(true)
        }

        // THE FRAGMENTS ARE A PREFIX OF WHAT LANDED, not an independent second
        // copy of it. Stated as a prefix rather than as equality because the
        // families differ in what else the item may pick up before it closes —
        // grok flushes ONE buffered item at the fence, so a provider chunk
        // emitted between the reply and the terminal is part of the same item —
        // and because the contract lets a consumer miss any prefix of a fragment
        // stream. What a driver may NOT do is re-send the whole reply per
        // fragment, or emit text the item never contained, and both fail here.
        const completedText = new Map<string, string>()
        for (const event of events) {
          if (event.t !== 'item' || event.item.kind !== 'complete') continue
          completedText.set(streamItemIdOf(event.item.item), event.item.item.text ?? '')
        }
        // EVERY FRAGMENT SAYS WHERE IT GOES (POD-9051): a snapshot (offset 0)
        // starts the item over, and any other fragment starts exactly where
        // the text so far ends. A gap or an overlap here is a consumer splicing
        // text onto the wrong place.
        const byItem = new Map<string, string>()
        for (const delta of deltas) {
          const sofar = byItem.get(delta.item.itemId) ?? ''
          if (delta.item.offset !== 0) {
            expect(
              delta.item.offset,
              `fragment for '${delta.item.itemId}' does not start where its text ends`,
            ).toBe(sofar.length)
          }
          byItem.set(
            delta.item.itemId,
            (delta.item.offset === 0 ? '' : sofar) + delta.item.textDelta,
          )
        }
        for (const [itemId, streamed] of byItem) {
          const landed = completedText.get(itemId) ?? ''
          expect(
            landed.startsWith(streamed),
            `fragments for '${itemId}' are not a prefix of the item that landed:\n` +
              `  fragments: ${JSON.stringify(streamed)}\n  item:      ${JSON.stringify(landed)}`,
          ).toBe(true)
        }
        expect([...byItem.values()].join('')).toContain(WHOLE)
      })

      it('sends the text still being written again as one snapshot, and the next fragment continues it (POD-9051)', async () => {
        const { handle, control, driver } = setup()
        if (!driver.capabilities().observation.watchLevels.includes('fine')) return
        const streamOpen = control.streamOpenAssistantText
        expect(
          typeof streamOpen === 'function',
          `driver declares watch level 'fine' but its control cannot hold an item open`,
        ).toBe(true)
        const session = await handle
        expect(
          typeof session.resendInProgress,
          'a driver that streams fragments must be able to send them again',
        ).toBe('function')
        if (!streamOpen || !session.resendInProgress) return
        const release = await session.watch('fine')
        await settleWatch()
        const receipt = await session.send(
          { text: 'resend' },
          { origin: 'human', delivery: 'when-ready' },
        )
        expect(receipt.outcome).toBe('accepted')
        const collected = drainUntil(
          session.events('bootstrap'),
          (e) => e.t === 'turn' && (e.ev.ev === 'completed' || e.ev.ev === 'failed'),
          3000,
        )
        const before = ['Hel', 'lo, ']
        await streamOpen(session.binding.sessionId, before)
        session.resendInProgress()
        await streamOpen(session.binding.sessionId, ['world'])
        await control.completeTurn(session.binding.sessionId)
        const events = await collected
        release()

        const deltas = events.filter(isDeltaEvent).map((event) => event.item)
        expect(deltas.length, 'a fine watcher saw no fragments at all').toBeGreaterThan(0)
        const itemId = deltas[0]!.itemId
        const snapshotAt = deltas.findIndex((delta, index) => index > 0 && delta.offset === 0)
        expect(snapshotAt, `no snapshot among ${JSON.stringify(deltas)}`).toBe(before.length)
        expect(deltas[snapshotAt]).toEqual({
          kind: 'delta',
          itemId,
          offset: 0,
          textDelta: before.join(''),
        })
        expect(deltas[snapshotAt + 1]).toEqual({
          kind: 'delta',
          itemId,
          offset: before.join('').length,
          textDelta: 'world',
        })
      })

      it('stamps every fragment with the OPEN turn epoch, never a fenced one', async () => {
        const { handle, control, driver } = setup()
        if (!driver.capabilities().observation.watchLevels.includes('fine')) return
        const session = await handle
        const release = await session.watch('fine')
        await settleWatch()
        const receipt = await session.send(
          { text: 'epoch' },
          { origin: 'human', delivery: 'when-ready' },
        )
        expect(receipt.outcome).toBe('accepted')
        if (receipt.outcome !== 'accepted') return
        const collected = drainUntil(
          session.events('bootstrap'),
          (e) => e.t === 'turn' && (e.ev.ev === 'completed' || e.ev.ev === 'failed'),
          3000,
        )
        await control.streamAssistantText?.(session.binding.sessionId, CHUNKS)
        await control.completeTurn(session.binding.sessionId)
        const events = await collected
        for (const event of events.filter(isFineOnlyEvent)) {
          expect(event.turnEpoch).toBe(receipt.turnEpoch)
        }

        // AND NOTHING AFTER THE FENCE. A late fragment for a closed epoch is the
        // absorb rule stated in fragment terms: the preview it would revive was
        // already replaced by the durable item.
        const after = drainUntil(
          session.events(events.at(-1)?.cursor ?? 'bootstrap'),
          isDeltaEvent,
          400,
        )
        await control.streamAssistantText?.(session.binding.sessionId, ['late'])
        expect((await after).filter(isFineOnlyEvent)).toEqual([])
        release()
      })

      it('stops streaming once the last fine watcher releases', async () => {
        const { handle, control, driver } = setup()
        if (!driver.capabilities().observation.watchLevels.includes('fine')) return
        const session = await handle
        const release = await session.watch('fine')
        await settleWatch()
        release()
        const receipt = await session.send(
          { text: 'released' },
          { origin: 'human', delivery: 'when-ready' },
        )
        expect(receipt.outcome).toBe('accepted')
        const collected = drainUntil(
          session.events('bootstrap'),
          (e) => e.t === 'turn' && (e.ev.ev === 'completed' || e.ev.ev === 'failed'),
          3000,
        )
        await control.streamAssistantText?.(session.binding.sessionId, CHUNKS)
        await control.completeTurn(session.binding.sessionId)
        expect((await collected).filter(isFineOnlyEvent)).toEqual([])
      })
    })

    describe('turn fences', () => {
      it('absorbs a second terminal signal for an already-fenced epoch', async () => {
        const { handle, control } = setup()
        const session = await handle
        const receipt = await session.send(
          { text: 'finish once' },
          { origin: 'human', delivery: 'when-ready' },
        )
        expect(receipt.outcome).toBe('accepted')
        if (receipt.outcome !== 'accepted') return
        const open = await session.snapshot()
        await control.completeTurn(session.binding.sessionId)
        const terminal = await drainUntil(
          session.events(open.cursor),
          (event) =>
            event.t === 'turn' &&
            event.ev.ev !== 'started' &&
            event.ev.turnEpoch === receipt.turnEpoch,
        )
        expect(terminal.filter((event) => event.t === 'turn')).toHaveLength(1)
        const fenced = await session.snapshot()

        await control.completeTurn(session.binding.sessionId)
        const witness = control.askInteraction(session.binding.sessionId, 'permission')
        // The later provider ask is the ordering witness: every terminal signal
        // that preceded it has reached the fold, without betting on a timeout.
        const events = await drainUntil(
          session.events(fenced.cursor),
          (event) =>
            event.t === 'interaction' &&
            event.ev.ev === 'asked' &&
            event.ev.interaction.id === witness,
        )

        expect(events.filter((event) => event.t === 'turn')).toHaveLength(0)
        expect((await session.snapshot()).turnEpoch).toBe(fenced.turnEpoch)
      })

      it('absorbs repeated failure terminals and a later idle for the same epoch', async () => {
        const { handle, control } = setup()
        const failTurn = control.failTurn
        if (!failTurn) return
        const session = await handle
        const receipt = await session.send(
          { text: 'fail once' },
          { origin: 'human', delivery: 'when-ready' },
        )
        expect(receipt.outcome).toBe('accepted')
        if (receipt.outcome !== 'accepted') return
        const open = await session.snapshot()
        await failTurn(session.binding.sessionId, 'provider-error')
        const terminal = await drainUntil(
          session.events(open.cursor),
          (event) =>
            event.t === 'turn' &&
            event.ev.ev === 'failed' &&
            event.ev.turnEpoch === receipt.turnEpoch,
        )
        expect(terminal.filter((event) => event.t === 'turn')).toHaveLength(1)
        const fenced = await session.snapshot()

        await failTurn(session.binding.sessionId, 'provider-error')
        await control.completeTurn(session.binding.sessionId)
        const witness = control.askInteraction(session.binding.sessionId, 'permission')
        const events = await drainUntil(
          session.events(fenced.cursor),
          (event) =>
            event.t === 'interaction' &&
            event.ev.ev === 'asked' &&
            event.ev.interaction.id === witness,
        )

        expect(events.filter((event) => event.t === 'turn')).toHaveLength(0)
        expect((await session.snapshot()).turnEpoch).toBe(fenced.turnEpoch)
      })
    })

    // -----------------------------------------------------------------------
    // Snapshot → adopt round-trip, and causality under restart
    // -----------------------------------------------------------------------

    // -----------------------------------------------------------------------
    // Read on from where the machine stopped (POD-9055)
    // -----------------------------------------------------------------------

    describe('read on after a rebind', () => {
      /**
       * Two turns, then a restart. Their items are in the source; the stored position names one
       * of them. What follows it, and only that, comes on the adopted handle's stream as live
       * finished items, in source order.
       */
      const twoTurnsThenAdopt = async () => {
        const { handle, control, driver } = setup()
        const declared = driver.capabilities().transcript
        const session = await handle
        if (!declared.supported || !declared.value.history || !session.readOn) return undefined
        for (const text of ['read-on witness one', 'read-on witness two']) {
          const before = await session.snapshot()
          const receipt = await session.send({ text }, { origin: 'human', delivery: 'when-ready' })
          expect(receipt.outcome).toBe('accepted')
          await control.completeTurn(session.binding.sessionId)
          await drainUntil(
            session.events(before.cursor),
            (event) =>
              event.t === 'turn' && (event.ev.ev === 'completed' || event.ev.ev === 'failed'),
          )
        }
        const source = (await session.transcript.history({ limit: 100 })).items
        const checkpoint = await session.snapshot()
        control.restartSupervisor()
        const adopted = await driver.adopt(checkpoint.binding)
        const fence = await adopted.snapshot()
        const readOn = adopted.readOn?.bind(adopted)
        if (!readOn) return undefined
        return { adopted, readOn, source, fence }
      }
      const completeIds = (events: readonly RuntimeEvent[]): string[] =>
        events.flatMap((event) =>
          event.t === 'item' && event.item.kind === 'complete' ? [event.item.item.id] : [],
        )

      it('emits the items after the stored one, once and in source order', async () => {
        const run = await twoTurnsThenAdopt()
        if (!run) return
        const { adopted, readOn, source, fence } = run
        expect(source.length).toBeGreaterThanOrEqual(2)
        const stored = source[0]!
        const outcome = await readOn({
          kind: 'after',
          key: itemKey(stored),
          ...(stored.cursor ? { cursor: stored.cursor } : {}),
        })
        const expected = source.slice(1).map((item) => item.id)
        expect(outcome).toMatchObject({ kind: 'read', from: 'item', items: expected.length })
        const last = expected.at(-1)
        const events = await drainUntil(
          adopted.events(fence.cursor),
          (event) =>
            event.t === 'item' && event.item.kind === 'complete' && event.item.item.id === last,
        )
        expect(completeIds(events)).toEqual(expected)
        for (const event of events)
          if (event.t === 'item' && event.item.kind === 'complete')
            expect(event.provenance).toBe('live')
      })

      it('sends nothing when nothing came after the stored item', async () => {
        const run = await twoTurnsThenAdopt()
        if (!run) return
        const { adopted, readOn, source, fence } = run
        const newest = source.at(-1)!
        const outcome = await readOn({
          kind: 'after',
          key: itemKey(newest),
          ...(newest.cursor ? { cursor: newest.cursor } : {}),
        })
        expect(outcome).toMatchObject({ kind: 'read', from: 'item', items: 0 })
        const events = await drain(adopted.events(fence.cursor), 50, 200)
        expect(completeIds(events)).toEqual([])
      })

      it('never re-sends old items for a stored item the source does not hold', async () => {
        const run = await twoTurnsThenAdopt()
        if (!run) return
        const { adopted, readOn, fence } = run
        const outcome = await readOn({ kind: 'after', key: 'no-such-item' })
        expect(outcome.kind).toBe('gap')
        const events = await drain(adopted.events(fence.cursor), 50, 200)
        expect(completeIds(events)).toEqual([])
      })
    })

    describe('adopt', () => {
      it('round-trips a snapshot across a supervisor restart', async () => {
        const { handle, control, driver } = setup()
        const session = await handle
        await session.send({ text: 'work' }, { origin: 'human', delivery: 'when-ready' })
        await control.completeTurn(session.binding.sessionId)
        const before = await session.snapshot()

        control.restartSupervisor()
        const adopted = await driver.adopt(before.binding)
        const after = await adopted.snapshot()

        // Same session, same process, same conversation position.
        expect(after.binding.sessionId).toBe(before.binding.sessionId)
        expect(after.binding.process.key).toBe(before.binding.process.key)
        /**
         * AND THE SAME CONVERSATION (POD-2775, review 2).
         *
         * Every other assertion here is about the session's BOOKKEEPING — its
         * id, its process, its epoch, its generation — and all of them hold
         * perfectly for a session that came back on somebody else's thread. A
         * mutant that replaced the journalled thread id with a literal passed
         * the entire driver corpus, 355 green, because the one property a
         * rebind exists to preserve was the one nothing compared.
         *
         * The resume ref IS the conversation: `thr-…` for codex, `ses_…` for
         * opencode, the ACP session for grok. It is the same value in every
         * family and it is what a fresh bind would necessarily differ on, so it
         * is the check that transfers.
         */
        expect(after.binding.resume).toEqual(before.binding.resume)
        // The turn epoch is MONOTONIC across a rebind. Resetting it is how a
        // replayed stream looks like new work.
        expect(after.turnEpoch).toBeGreaterThanOrEqual(before.turnEpoch)
        // A rebind is a NEW observer generation; a stale one must be rejectable.
        expect(after.observerGeneration).toBeGreaterThan(before.observerGeneration)
        expect(after.binding.bindingVersion).toBeGreaterThan(before.binding.bindingVersion)
      })

      it('keeps the event stream causally fenced after a rebind', async () => {
        const { handle, control, driver } = setup()
        const session = await handle
        await session.send({ text: 'work' }, { origin: 'human', delivery: 'when-ready' })
        await control.completeTurn(session.binding.sessionId)
        const checkpoint = await session.snapshot()

        control.restartSupervisor()
        const adopted = await driver.adopt(checkpoint.binding)
        control.askInteraction(adopted.binding.sessionId, 'permission')

        const events = await drain(adopted.events(checkpoint.cursor), 1)
        expect(events.length).toBeGreaterThan(0)
        for (const event of events) {
          // Cursor-fenced: nothing at or before the checkpoint is re-delivered.
          expect(seqOf(event)).toBeGreaterThan(Number(checkpoint.cursor.components.seq ?? 0))
          // Post-checkpoint events are live; a replay must say so instead, and
          // a consumer must never apply live effects from one.
          expect(event.provenance).not.toBe('bootstrap')
        }
      })

      it('advances cursors MONOTONICALLY across a rebind', async () => {
        const { handle, control, driver } = setup()
        const session = await handle
        await session.send({ text: 'work' }, { origin: 'human', delivery: 'when-ready' })
        await control.completeTurn(session.binding.sessionId)
        const checkpoint = await session.snapshot()

        control.restartSupervisor()
        const adopted = await driver.adopt(checkpoint.binding)
        control.askInteraction(adopted.binding.sessionId, 'permission')
        control.askInteraction(adopted.binding.sessionId, 'question')

        // MORE THAN ONE EVENT, deliberately: every other property in this file
        // takes a single event, so none of them can compare two cursors. An
        // ordering guarantee that is never tested on a pair is not tested.
        const events = await drain(adopted.events(checkpoint.cursor), 3)
        expect(events.length).toBeGreaterThanOrEqual(2)
        for (let i = 1; i < events.length; i++) {
          const previous = events[i - 1]
          const current = events[i]
          if (!previous || !current) continue
          // Strictly increasing. Equal cursors on distinct events would make a
          // resume position ambiguous — the consumer could not tell whether it
          // had already applied the second one.
          expect(seqOf(current)).toBeGreaterThan(seqOf(previous))
        }
      })

      it('refuses to adopt a binding whose process did not survive', async () => {
        const { handle, driver } = setup()
        const session = await handle
        const binding = session.binding
        await session.kill()
        // EXACT identity. Adopting the wrong process is worse than not
        // adopting: it produces a session that reports someone else's work.
        await expect(driver.adopt(binding)).rejects.toThrow()
      })
    })

    // -----------------------------------------------------------------------
    // Resume — the path where the process is GONE
    // -----------------------------------------------------------------------

    /**
     * WHY THIS BLOCK EXISTS BESIDE `adopt` RATHER THAN INSIDE IT (POD-2703).
     *
     * The corpus reached the post-restart world through `adopt()` alone, and
     * `adopt()` has a PRECONDITION this path does not: a SURVIVING PROCESS TREE.
     * Its own property one screen up says so — "refuses to adopt a binding whose
     * process did not survive". `resume()` is the other half of the same story,
     * and it is the half every user-visible promise rests on: hibernate-and-wake,
     * revival after a crash, handoff to another machine. Those all begin with the
     * process GONE, which is precisely where adopt is required to refuse.
     *
     * So a green adopt block says nothing at all about resume, and until this
     * block landed `resume()` was a CORE verb with no caller and no test outside
     * a `describe.skip` behind `PODIUM_CODEX_LIVE=1`. Under this milestone's rule
     * — a primitive that is declared but has no caller and no test is NOT
     * implemented — it was not implemented on any driver.
     *
     * THE FAILURE MODE THIS GUARDS is not a stack trace. A driver whose `resume`
     * ignores the ref and starts a FRESH conversation returns a perfectly good
     * handle; every existing property passes on it. What the user sees is a
     * session that came back empty, which reads as lost work rather than as a
     * driver bug. `binding.resume` equalling the ref that was asked for is the
     * cheapest thing that separates "resumed" from "quietly started over".
     */
    /**
     * A SESSION THAT HAS ACTUALLY HAD A CONVERSATION, and its resume ref if the
     * harness ever mints one.
     *
     * BOTH HALVES ARE LOAD-BEARING and each was learned rather than designed.
     * The TURN is not decoration: an archive taken from a session that has said
     * nothing is empty for an honest reason, so an export property standing on a
     * fresh handle cannot tell a driver that ships no bytes from one that had no
     * bytes to ship. And `resumeRefTiming: 'first-turn'` is the honest answer for
     * a harness whose store is written lazily (Codex's rollout files; the
     * terminal family's floor), so a corpus that only ever looked at a
     * freshly-created session would find `null` and conclude the family cannot
     * resume at all.
     */
    const afterOneTurn = async (
      session: AgentSessionHandle,
      control: ConformanceControl,
      timing: ResumeRefTiming,
    ): Promise<Conversation> => {
      const witness = mintWitness(target.name)
      // THE TURN'S TEXT IS THE WITNESS. Nothing extra is planted and no control
      // verb is invented: the caller's own words are what a harness writes to
      // its native store, so anything that claims to carry the conversation —
      // the resumed transcript, the archive's files — must carry these bytes.
      await session.send({ text: witness }, { origin: 'human', delivery: 'when-ready' })
      await control.completeTurn(session.binding.sessionId)
      if (timing === 'never') return { ref: null, witness }
      await waitUntil(() => session.binding.resume !== null)
      return { ref: session.binding.resume, witness }
    }

    describe('resume — the path where the process is GONE', () => {
      it('mints the ref its capability promises, WHEN it promises it', async () => {
        const { handle, control, driver } = setup()
        const session = await handle
        const timing = driver.capabilities().resumeRefTiming
        if (timing === 'spawn') {
          // "Captured as EARLY as the harness allows" — for this family that is
          // before a single turn runs, and the declaration is what a caller
          // reads before deciding whether hibernation is safe.
          expect(session.binding.resume).not.toBeNull()
          return
        }
        await session.send({ text: 'work' }, { origin: 'human', delivery: 'when-ready' })
        await control.completeTurn(session.binding.sessionId)
        if (timing === 'never') {
          // A declaration that no ref is ever coming. It must stay true after a
          // turn, because a driver that quietly grows one has made `hibernate`'s
          // refusal a lie in the other direction.
          expect(await waitUntil(() => session.binding.resume !== null, 200)).toBe(false)
          return
        }
        // `first-turn`: the ref is the WHOLE content of the declaration, and
        // nothing checked it. A harness that never writes its store leaves the
        // session unresumable while the capability says otherwise.
        expect(
          await waitUntil(() => session.binding.resume !== null),
          'resumeRefTiming is `first-turn`, but no ref existed after one completed turn',
        ).toBe(true)
      })

      it('succeeds where adopt CANNOT — no survivor, same conversation', async () => {
        const { handle, control, driver, spec } = setup()
        const session = await handle
        const timing = driver.capabilities().resumeRefTiming
        const { ref } = await afterOneTurn(session, control, timing)
        if (!ref) {
          // Stated rather than skipped: the refusal is asserted below, in the
          // property that exists for exactly this driver.
          expect(timing).toBe('never')
          return
        }
        const dead = session.binding
        await session.kill()

        // THE PRECONDITION, PROVEN RATHER THAN ASSUMED. This is the same
        // assertion the adopt block makes, made here so the two paths are
        // separated by something the test can see: from this world, adopt is
        // required to refuse. Anything resume does next it does WITHOUT a
        // process tree to rebind to.
        await expect(driver.adopt(dead)).rejects.toThrow()

        const resumed = await driver.resume(ref, spec)
        // THE SAME CONVERSATION, NOT A FRESH ONE. A driver that discards the ref
        // and creates a new session passes every other property in this file.
        expect(resumed.binding.resume).toEqual(ref)
        expect(resumed.binding.driver).toBe(driver.id)
        expect(resumed.binding.family).toBe(driver.family)
        expect(resumed.binding.workdir).toBe(spec.workdir)

        // AND IT IS GENUINELY RUNNING. A handle whose process never came up
        // answers `not_running`, which is the difference between "resumed" and
        // "handed back an object shaped like a session".
        const receipt = await resumed.send(
          { text: 'still here?' },
          { origin: 'human', delivery: 'when-ready' },
        )
        if (receipt.outcome === 'refused') {
          expect(
            receipt.refusal.reason,
            `resume() returned a handle that refuses sends: ${receipt.refusal.reason}`,
          ).not.toBe('not_running')
        }
      })

      it('brings the CONVERSATION back, not just the ref', async () => {
        const { handle, control, driver, spec } = setup()
        const session = await handle
        const timing = driver.capabilities().resumeRefTiming
        const { ref, witness } = await afterOneTurn(session, control, timing)
        if (!ref) {
          expect(timing).toBe('never')
          return
        }
        await session.kill()
        const resumed = await driver.resume(ref, spec)

        /**
         * THE PROPERTY EVERY OTHER RESUME ASSERTION TURNED OUT NOT TO IMPLY
         * (POD-2703, review 1).
         *
         * Its siblings watch the REF: the resumed binding names the
         * conversation, the handle is alive, the stream is fenced. A mutant
         * whose `resume()` takes the fresh-create path while still reporting the
         * requested ref satisfies every one of them, on every family — measured,
         * not predicted. What the user sees in that world is a healthy BLANK
         * session wearing the old ref, and lost work reported as a successful
         * revival.
         *
         * `transcript.history()` is the contract's own answer to "what is in
         * this conversation", and it is what the chat above the session renders.
         * The witness went into the harness's store as the caller's turn; if it
         * is not here, the conversation did not come back, whatever the binding
         * says.
         */
        const declared = driver.capabilities().transcript
        if (!declared.supported || !declared.value.history) {
          /**
           * A PROPERTY A DRIVER CAN SWITCH OFF BY DESCRIBING ITSELF IS NOT A
           * PROPERTY (POD-2703, review 2).
           *
           * This used to `expect(false).toBe(false)` and return, on the reading
           * that a driver without history has no way to show its conversation
           * survived. Which is true, and it made the DECLARATION an off switch:
           * declaring no transcript exempted a driver from the one assertion
           * that can tell a revived session from a fresh one, and the suite ran
           * green with resume genuinely broken — measured, not predicted.
           *
           * So the declaration goes under test rather than being trusted, in
           * both directions.
           */

          // ONE: PROVE THE CLAIM. "No history" must mean the verb REFUSES, not
          // that it quietly returns an empty list — a driver whose history works
          // and whose capability says otherwise is degrading, and it is the
          // cheapest way to get exempted from everything below.
          await expectTypedRefusal(
            resumed.transcript.history({ limit: 100 }).then((page) => page.items),
            'unsupported',
            'transcript.history() on a driver that declares it has none',
          )

          // TWO: THE BURDEN MOVES, IT DOES NOT VANISH. The conversation must
          // still be provable through a channel this driver DOES declare, and
          // the archive is the other one that carries conversation content.
          const archive = driver.capabilities().archive
          expect(
            archive.supported,
            "this driver declares neither a transcript history nor an archive, so nothing in the contract can show a resumed session is the one that was killed — under this milestone's rule a resume nobody can check is not implemented, and the fix is to declare one of the two rather than to weaken this property",
          ).toBe(true)
          await assertArchiveHonoursItsDeclaration(resumed, driver, witness)
          return
        }
        const items = await resumed.transcript.history({ limit: 100 }).then((page) => page.items)
        expect(
          items.some((item) => item.text.includes(witness)),
          `resume() returned a session whose transcript does not contain the turn that was in it before the kill (${witness}) — the ref came back, the conversation did not`,
        ).toBe(true)
      })

      it('comes back as a working OBSERVATION source, not just a handle', async () => {
        const { handle, control, driver, spec } = setup()
        const session = await handle
        const timing = driver.capabilities().resumeRefTiming
        const { ref } = await afterOneTurn(session, control, timing)
        if (!ref) {
          expect(timing).toBe('never')
          return
        }
        await session.kill()
        const resumed = await driver.resume(ref, spec)

        // Exactly one snapshot opens a stream; everything after it is a
        // cursor-fenced live delta. A resumed session that cannot do that is
        // unwatchable, and the chat above it shows a session that came back
        // frozen — which is the same "lost work" the ref check guards, arriving
        // through observation instead of through identity.
        const bootstrap = await resumed.snapshot()
        expect(bootstrap.binding.resume).toEqual(ref)
        control.askInteraction(resumed.binding.sessionId, 'permission')

        const events = await drain(resumed.events(bootstrap.cursor), 1)
        expect(events.length).toBeGreaterThan(0)
        for (const event of events) {
          expect(seqOf(event)).toBeGreaterThan(Number(bootstrap.cursor.components.seq ?? 0))
          // Post-bootstrap events are LIVE. A replay must say so instead.
          expect(event.provenance).not.toBe('bootstrap')
        }
      })

      it('REFUSES when the harness has no resume at all — never a fresh session', async () => {
        const { handle, driver, spec } = setup()
        const session = await handle
        if (driver.capabilities().resumeRefTiming !== 'never') {
          // Unreachable BY CONSTRUCTION on this driver rather than by omission:
          // its harness does mint a ref, so there is no refusal to reach. Say so
          // instead of pretending to test it.
          expect(await session.hibernate()).not.toMatchObject({ reason: 'unsupported' })
          return
        }
        expect(session.binding.resume).toBeNull()
        // Hibernating a session we cannot bring back is data loss wearing a
        // lifecycle verb's name — and the same fact must reach `resume()`.
        expect(await session.hibernate()).toMatchObject({ reason: 'no_resume_ref' })
        // REFUSE, DO NOT DEGRADE. `resume()` returns a handle or nothing; there
        // is no refusal channel in its type, so the only honest answer is to
        // reject. Returning a fresh session here is the silent degradation this
        // milestone's test bar exists to catch: the caller believes the
        // conversation came back, and it did not.
        await expectTypedRefusal(
          driver.resume({ kind: 'fabricated', value: 'no-such-conversation' }, spec),
          'unsupported',
          'resume() on a driver declaring `resumeRefTiming: never`',
        )
      })
    })

    // -----------------------------------------------------------------------
    // Export — the portable archive
    // -----------------------------------------------------------------------

    // -----------------------------------------------------------------------
    // Park and come back — hibernate, then adopt the same session id
    // -----------------------------------------------------------------------

    /**
     * THE ROUND TRIP THE PRODUCT ACTUALLY SELLS, and the one the corpus reached
     * from neither side (POD-2775, review 1).
     *
     * `adopt` above starts from `restartSupervisor()` — the daemon died and the
     * SERVER LIVED — and `resume` below starts from a ref and mints a NEW
     * session id. A hibernate/resume is neither: the process is gone AND the
     * session id has to survive, because a row, a client terminal and an
     * operator's open tab all still name it. That combination had no property,
     * so a family could satisfy every green test here and still refuse to wake.
     *
     * OPENCODE DID EXACTLY THAT. Its `adopt` asked the host for a live endpoint
     * and threw when nothing answered, which is correct for the restart story
     * and fatal for this one: hibernate kills the server, so nothing ever
     * answers, and every Resume press produced the same `spawnError` forever.
     * Codex passed the same route because its `adopt` was already written as
     * resume-not-rebind. One route, three families, one of them checked.
     *
     * WHAT SEPARATES THIS FROM `kill`, and therefore why `adopt` may serve it at
     * all: THE BINDING JOURNAL. `kill()` clears it and `hibernate()` keeps it,
     * so the journal is this machine's record of "this conversation is meant to
     * come back". The refusal property one block up — adopt rejects a binding
     * whose process did not survive — stays exactly as true, because a killed
     * session has no journal entry to come back to.
     */
    describe('park and come back — hibernate, then adopt', () => {
      it('brings a HIBERNATED session back on its own conversation', async () => {
        const { handle, control, driver } = setup()
        if (driver.family !== 'server') {
          /**
           * A PTY's park is a DETACH: the podium-host outlives it and the
           * process was never gone, so this family reaches the same user-facing
           * promise by a route this property does not describe. Skipping it
           * here is a statement about the shape, not a gap in the family.
           */
          return
        }
        const session = await handle
        const timing = driver.capabilities().resumeRefTiming
        const conversation = await afterOneTurn(session, control, timing)
        if (conversation.ref === null) {
          // A family that never mints a ref cannot be parked at all, and
          // `hibernate REFUSES without a resume ref` is where that is proved.
          return
        }
        const binding = session.binding

        expect(await session.hibernate()).toEqual({ ok: true })
        const woken = await driver.adopt(binding)

        // The SAME session id — this is what makes it a wake rather than a new
        // session wearing a new name.
        expect(woken.binding.sessionId).toBe(binding.sessionId)
        // …on the SAME conversation. Everything else here is satisfied by a
        // session that came back empty; only this separates woken from restarted.
        expect(woken.binding.resume).toEqual(conversation.ref)
        // A wake is a new binding, so a stale one must be rejectable.
        expect(woken.binding.bindingVersion).toBeGreaterThan(binding.bindingVersion)
      })

      it('wakes on the SAME model and effort it was parked on', async () => {
        const { control, driver, spec } = setup()
        if (driver.family !== 'server' || !control.model) {
          // See `ConformanceControl.model` for which families have nothing to
          // preserve here and why that is a shape rather than a gap.
          return
        }
        const observe = control.model.requested
        const policy = control.model.policy()
        const session = await driver.create({ ...spec, model: policy })
        await session.send({ text: 'before' }, { origin: 'human', delivery: 'when-ready' })
        await control.completeTurn(session.binding.sessionId)
        const asked = observe(session.binding.sessionId)
        // The fixture must actually be observing something, or the comparison
        // below is two undefineds agreeing.
        expect(asked).toEqual(expect.objectContaining({ model: policy.model }))
        const binding = session.binding
        expect(await session.hibernate()).toEqual({ ok: true })

        const woken = await driver.adopt(binding)
        await woken.send({ text: 'after' }, { origin: 'human', delivery: 'when-ready' })
        await control.completeTurn(binding.sessionId)

        /**
         * A MODEL IS PART OF THE SESSION, not part of the launch (POD-2775,
         * review 3). Every driver here bound an adopted session with an empty
         * model policy and then sent it on every turn, so a session the operator
         * had put on a specific model came back on the harness default and
         * stayed there. Nothing said so: the transcript does not name the model
         * that answered, so the only symptom is worse work.
         */
        expect(observe(binding.sessionId)).toEqual(asked)
      })
    })

    /**
     * CONFIGURE — THE AXIS THAT SPENT THE EPIC BEING A DECLARATION (POD-3081).
     *
     * The capability catalogue's own correction is the reason this block exists.
     * `configure` was read as announcing that every driver could switch model and
     * effort with nothing checking the announcement; a drive read
     * `capabilities.ts` and found the opposite — every production driver refused
     * — and the lesson recorded was that "`declared` is the column to distrust,
     * because a declaration is a claim about behaviour and only a test makes it a
     * fact." Both readings were possible because there was no property here. A
     * third reading is now possible and is the one these cases exist to prevent:
     * a driver that declares the fields, returns `{ok:true}`, and changes
     * nothing.
     *
     * So every case below joins the DECLARATION to an OBSERVATION off the
     * harness. A driver is held to what it announced in both directions — a
     * declared field must really change, an undeclared one must really refuse —
     * and the sticky/one-turn split is checked from both sides, because the
     * failure the split exists to prevent is symmetric: a "just this once"
     * override that becomes permanent, and a permanent change that lasts one
     * turn.
     */
    describe('configure — sticky settings on a running session', () => {
      /** The declared capability, or undefined when this driver refuses the verb. */
      const declaredConfigure = (
        driver: ReturnType<ConformanceTarget['createDriver']>['driver'],
      ): { fields: readonly string[]; effective: string } | undefined => {
        const declared = driver.capabilities().configure
        return declared.supported ? declared.value : undefined
      }

      it('REFUSES `unsupported` when it declares the verb unsupported', async () => {
        const { handle, driver } = setup()
        if (declaredConfigure(driver)) return
        const session = await handle
        const result = await session.configure({ model: 'anything' })
        /**
         * The refusal must be `unsupported` and not something vaguer. A caller
         * reading it decides whether to STOP OFFERING THE CONTROL — which is
         * right for a TUI whose model is an argv fact, and wrong for a driver
         * that is merely not running just now.
         */
        expect(result).toEqual(expect.objectContaining({ reason: 'unsupported' }))
      })

      it('REFUSES a field it did not declare, rather than dropping it', async () => {
        const { handle, driver } = setup()
        const declared = declaredConfigure(driver)
        if (!declared) return
        const undeclared = (['model', 'effort', 'permissionMode'] as const).find(
          (field) => !declared.fields.includes(field),
        )
        // A driver that declares all three has no undeclared field to probe, and
        // that is a complete driver rather than a gap in the corpus.
        if (!undeclared) return
        const session = await handle
        const result = await session.configure({ [undeclared]: 'something' })
        /**
         * SILENTLY DROPPING IS THE FAILURE. `{ok:true}` for a field this driver
         * cannot change is the exact shape of the bug the catalogue's correction
         * warned about: the control renders as applied, the setting is what it
         * always was, and nothing anywhere says so.
         */
        expect(result).toEqual(expect.objectContaining({ reason: 'unsupported' }))
      })

      it('REFUSES a request that asks for nothing', async () => {
        const { handle, driver } = setup()
        if (!declaredConfigure(driver)) return
        const session = await handle
        // Not `{ok:true}`: an empty configure is a caller that lost its payload,
        // and answering "done" to it is how that bug reaches production wearing
        // a green result.
        expect(await session.configure({})).toEqual(
          expect.objectContaining({ reason: 'invalid_value' }),
        )
      })

      it('REFUSES a value the harness cannot take, and changes nothing', async () => {
        const { control, driver, spec } = setup()
        const declared = declaredConfigure(driver)
        if (!declared?.fields.includes('model') || !control.model) return
        const policy = control.model.policy()
        const session = await driver.create({ ...spec, model: policy })
        await session.send({ text: 'before' }, { origin: 'human', delivery: 'when-ready' })
        await control.completeTurn(session.binding.sessionId)
        const asked = control.model.requested(session.binding.sessionId)
        expect(asked).toEqual(expect.objectContaining({ model: policy.model }))

        /**
         * A MODEL NAME WITH A SPACE IN IT is the one probe every harness here
         * rejects for the same structural reason, so it is the value the corpus
         * can use without guessing at any provider's catalog. Which models
         * EXIST is a live, per-account fact the server owns; a driver checking
         * that would hold a staler copy than the picker.
         */
        const result = await session.configure({ model: 'not a model name' })
        expect(result).toEqual(expect.objectContaining({ reason: 'invalid_value' }))

        await session.send({ text: 'after' }, { origin: 'human', delivery: 'when-ready' })
        await control.completeTurn(session.binding.sessionId)
        /**
         * THE REFUSAL MUST BE TOTAL. A driver that validated after writing would
         * refuse and still have poisoned the session's policy — and the symptom
         * is not a failed configure, it is every turn from here on failing at the
         * provider against a model nobody chose.
         */
        expect(control.model.requested(session.binding.sessionId)).toEqual(asked)
      })

      it('makes a declared model change STICK across turns, not just the next one', async () => {
        const { control, driver, spec } = setup()
        const declared = declaredConfigure(driver)
        if (!declared?.fields.includes('model') || !control.model) return
        const policy = control.model.policy()
        const next = control.model.alternate()
        const session = await driver.create({ ...spec, model: policy })
        await session.send({ text: 'one' }, { origin: 'human', delivery: 'when-ready' })
        await control.completeTurn(session.binding.sessionId)
        // The launch value really is in force, or "it changed" below is a
        // comparison against a value that was never there.
        expect(control.model.requested(session.binding.sessionId)).toEqual(
          expect.objectContaining({ model: policy.model }),
        )

        expect(await session.configure({ model: next.model as string })).toEqual({ ok: true })

        await session.send({ text: 'two' }, { origin: 'human', delivery: 'when-ready' })
        await control.completeTurn(session.binding.sessionId)
        expect(control.model.requested(session.binding.sessionId)).toEqual(
          expect.objectContaining({ model: next.model }),
        )

        /**
         * THE SECOND TURN IS THE WHOLE POINT. A driver that implemented
         * `configure` by stashing a one-shot override would pass every
         * assertion above and fail here — and "sticky" versus "applies once" is
         * precisely the distinction `ConfigureRequest`'s doc comment calls a
         * spec rule rather than a convention.
         */
        await session.send({ text: 'three' }, { origin: 'human', delivery: 'when-ready' })
        await control.completeTurn(session.binding.sessionId)
        expect(control.model.requested(session.binding.sessionId)).toEqual(
          expect.objectContaining({ model: next.model }),
        )
      })

      it('leaves the OTHER fields alone — a configure is a patch, not a replacement', async () => {
        const { control, driver, spec } = setup()
        const declared = declaredConfigure(driver)
        if (!declared?.fields.includes('model') || !declared.fields.includes('effort')) return
        if (!control.model) return
        const policy = control.model.policy()
        const next = control.model.alternate()
        // Only a policy that names BOTH fields can show one surviving the other
        // being set.
        if (!policy.effort || !next.model) return
        const session = await driver.create({ ...spec, model: policy })

        expect(await session.configure({ model: next.model })).toEqual({ ok: true })
        await session.send({ text: 'after' }, { origin: 'human', delivery: 'when-ready' })
        await control.completeTurn(session.binding.sessionId)

        /**
         * The launch effort must still be there. A control that changes the model
         * and silently resets the effort to the harness default is worse than one
         * that refuses: the operator sees the field they touched do the right
         * thing and has no reason to check the one they did not.
         */
        expect(control.model.requested(session.binding.sessionId)).toEqual(
          expect.objectContaining({ model: next.model, effort: policy.effort }),
        )
      })

      it('does not let a ONE-TURN override leak into the sticky policy', async () => {
        const { control, driver, spec } = setup()
        const declared = declaredConfigure(driver)
        if (!declared?.fields.includes('model') || !control.model) return
        const policy = control.model.policy()
        const next = control.model.alternate()
        const session = await driver.create({ ...spec, model: policy })

        /**
         * BOTH FIELDS RIDE THE OVERRIDE, because a driver can carry one of them
         * and drop the other and no assertion about the model alone would see
         * it. That was not hypothetical: opencode read `input.overrides` for the
         * model and `spec.model.effort` for the effort, so a one-turn override
         * arrived half-applied — the new model at the old effort — and the
         * transcript names neither.
         */
        await session.send(
          {
            text: 'just this once',
            overrides: { supported: true, value: { model: next.model, effort: next.effort } },
          },
          { origin: 'human', delivery: 'when-ready' },
        )
        await control.completeTurn(session.binding.sessionId)
        // The override really did apply, or the next assertion proves nothing:
        // an override that never worked also "does not leak".
        expect(control.model.requested(session.binding.sessionId)).toEqual(
          expect.objectContaining({
            model: next.model,
            ...(next.effort ? { effort: next.effort } : {}),
          }),
        )

        await session.send({ text: 'and back' }, { origin: 'human', delivery: 'when-ready' })
        await control.completeTurn(session.binding.sessionId)
        /**
         * THE FAILURE `ConfigureRequest` NAMES IN ITS FIRST SENTENCE: a "just
         * this once" model change silently becoming permanent. It is invisible
         * from the outside — the transcript does not say which model answered —
         * so the only way anyone learns is that the work is different.
         */
        expect(control.model.requested(session.binding.sessionId)).toEqual(
          expect.objectContaining({
            model: policy.model,
            ...(policy.effort ? { effort: policy.effort } : {}),
          }),
        )
      })

      it('a sticky change survives the reload that a one-turn override does not', async () => {
        const { control, driver, spec } = setup()
        const declared = declaredConfigure(driver)
        if (driver.family !== 'server' || !declared?.fields.includes('model') || !control.model) {
          return
        }
        const policy = control.model.policy()
        const next = control.model.alternate()
        const session = await driver.create({ ...spec, model: policy })
        await session.send({ text: 'before' }, { origin: 'human', delivery: 'when-ready' })
        await control.completeTurn(session.binding.sessionId)
        expect(await session.configure({ model: next.model as string })).toEqual({ ok: true })

        const binding = session.binding
        const parked = await session.hibernate()
        // A family that cannot park has this property unreachable by
        // construction; `hibernate REFUSES without a resume ref` owns that case.
        if (!('ok' in parked)) return
        const woken = await driver.adopt(binding)
        await woken.send({ text: 'after' }, { origin: 'human', delivery: 'when-ready' })
        await control.completeTurn(binding.sessionId)

        /**
         * THE DURABILITY HALF OF STICKY. `wakes on the SAME model and effort it
         * was parked on` proves a LAUNCH policy survives adoption; this proves a
         * policy set at RUNTIME does — which is a different write, to the same
         * journal, and a driver could easily do one and not the other. A
         * configure that evaporates on the next daemon restart is the same
         * silent-reversion bug POD-2775 fixed, arriving through a new door.
         */
        expect(control.model.requested(binding.sessionId)).toEqual(
          expect.objectContaining({ model: next.model }),
        )
      })

      it('declaring `next-turn` means the OPEN turn keeps the model it started on', async () => {
        const { control, driver, spec } = setup()
        const declared = declaredConfigure(driver)
        if (declared?.effective !== 'next-turn') return
        if (!declared.fields.includes('model') || !control.model) return
        const policy = control.model.policy()
        const next = control.model.alternate()
        const session = await driver.create({ ...spec, model: policy })

        // A turn is OPEN and deliberately not completed before the configure.
        await session.send({ text: 'running' }, { origin: 'human', delivery: 'when-ready' })
        expect(await session.configure({ model: next.model as string })).toEqual({ ok: true })
        /**
         * THE IN-FLIGHT TURN IS UNTOUCHED, and `next-turn` is the driver saying
         * so out loud. A provider is generating against the model it was handed;
         * there is no frame that swaps it mid-stream, so a driver reporting the
         * change as live would be describing something that has not happened to
         * the work currently being done.
         */
        expect(control.model.requested(session.binding.sessionId)).toEqual(
          expect.objectContaining({ model: policy.model }),
        )
        await control.completeTurn(session.binding.sessionId)

        await session.send({ text: 'next' }, { origin: 'human', delivery: 'when-ready' })
        await control.completeTurn(session.binding.sessionId)
        // …and it is genuinely queued rather than dropped: the turn after the
        // open one carries it.
        expect(control.model.requested(session.binding.sessionId)).toEqual(
          expect.objectContaining({ model: next.model }),
        )
      })
    })

    /**
     * THE ARCHIVE GUARANTEE, PINNED AS FAR AS IT CAN BE PINNED TODAY (POD-2703).
     *
     * `export()` is core because handoff, cloud migration, disaster recovery and
     * scheduled backup all rest on it — and until this block landed the only
     * test of it anywhere drove the in-memory fake. What made that comfortable is
     * that a broken `export` looks like nothing at all: an archive with no files,
     * or with absolute paths, or naming a different conversation than the session
     * it came from, is a well-formed object that only fails on the destination
     * machine, months later, when somebody needs it.
     *
     * WHAT IS NOT PROVED HERE, stated so nobody reads more into a green run than
     * it carries: `runtime.import()` throws on the daemon (blocked on POD-2415),
     * so there is no end-to-end archive round-trip anywhere in the tree. What IS
     * provable without it is the half of the guarantee that lives on the SOURCE
     * machine — the archive is complete, self-describing, machine-independent and
     * names the right conversation — plus the export→resume join at the bottom of
     * this block, which is the handoff story minus the file transfer.
     */
    describe('export — the portable archive', () => {
      it('produces the archive its capability DECLARES, or refuses to produce one', async () => {
        const { handle, control, driver } = setup()
        const session = await handle
        const { witness } = await afterOneTurn(
          session,
          control,
          driver.capabilities().resumeRefTiming,
        )
        // The judgement lives in an exported function for the same reason
        // `assertAttachHonoursOneControlLease` does: a driver whose capability
        // varies with a HOST fact — the terminal family's `archivable` is one,
        // and it flips this property from "produce" to "refuse" — reaches only
        // one of the two arms under its own `runConformance` pass. Its fixture
        // builds the other world and is judged by this same function rather than
        // by a copy of it.
        await assertArchiveHonoursItsDeclaration(session, driver, witness)
      })

      it('REFUSES before the harness has minted a resume ref', async () => {
        const { driver, spec } = setup()
        // A FRESH session, deliberately: no turn, so a lazily-written harness
        // store does not exist yet. A driver whose ref arrives at spawn has this
        // refusal unreachable BY CONSTRUCTION rather than by omission, and the
        // judgement below says which of the two worlds it is in.
        const session = await driver.create(spec)
        if (session.binding.resume) {
          // `resumeRefTiming: 'spawn'` — the ref exists from the moment the
          // handle does, so this refusal is unreachable BY CONSTRUCTION on this
          // driver rather than by omission. Say so, and assert the thing that IS
          // true: the archive of a session that has not spoken yet still names
          // the conversation it is on. (The full judgement is deliberately not
          // run here — it requires bytes, and a session with no turn honestly
          // has none.)
          expect(driver.capabilities().resumeRefTiming).toBe('spawn')
          const declared = driver.capabilities().archive
          if (declared.supported) {
            expect((await session.export()).resume).toEqual(session.binding.resume)
          }
          return
        }
        // NO CONVERSATION EXISTS on a session that has not spoken, so there is
        // no witness to look for — and this property only ever reaches the
        // REFUSAL arms, which do not read one. The branch above is what keeps a
        // conversation-less session off the full judgement's path.
        await assertArchiveHonoursItsDeclaration(session, driver, null)
      })

      it('EXPORT → RESUME: the half of the guarantee that needs no import', async () => {
        const { handle, control, driver, spec } = setup()
        const session = await handle
        if (!driver.capabilities().archive.supported) return
        await afterOneTurn(session, control, driver.capabilities().resumeRefTiming)
        const archive = await session.export()
        await session.kill()

        /**
         * THE ROUND TRIP, AS FAR AS IT GOES TODAY. `runtime.import()` throws on
         * the daemon (POD-2415), so the FILES half of the archive cannot be
         * landed on another machine and resumed from there by anything in this
         * tree. The REF half can be, and it is the half that fails silently:
         * a driver whose export ships a ref its own `resume()` cannot address
         * produces backups that are unusable by the very driver that wrote them,
         * and no test between here and POD-2415 would have said so.
         */
        const resumed = await driver.resume(archive.resume, spec)
        expect(resumed.binding.resume).toEqual(archive.resume)
      })
    })

    // -----------------------------------------------------------------------
    // Lifecycle refusals
    // -----------------------------------------------------------------------

    describe('lifecycle', () => {
      it('hibernate REFUSES without a resume ref', async () => {
        const { handle } = setup()
        const session = await handle
        const result = await session.hibernate()
        if (session.binding.resume) {
          expect(result).toEqual({ ok: true })
          return
        }
        // Hibernating a session we cannot bring back is data loss wearing a
        // lifecycle verb's name.
        expect(result).toMatchObject({ reason: 'no_resume_ref' })
      })

      it('a human take-over lease excludes other controllers', async () => {
        const { handle } = setup()
        const session = await handle
        const declared = (await session.lease.state()) ?? null
        expect(declared === null || typeof declared.holder === 'string').toBe(true)
        const lease = await session.lease.acquire('operator', 'human-controller')
        expect(lease).toMatchObject({ holder: 'operator' })
        const receipt = await session.send(
          { text: 'nudge' },
          { origin: 'steward', delivery: 'when-ready' },
        )
        /**
         * EXACTLY ONE CONTROLLER — which is a statement about what must NOT
         * reach the agent, not about which of two honest answers a driver gives.
         *
         * This property used to demand `refused`/`lease_held`. That over-specified
         * it, and it over-specified it in the direction that loses work: the
         * contract's own `lease_held` says "headless drivers QUEUE rather than
         * interleave — exactly what `queueText` does today", and the terminal
         * plan is explicit that the terminal path has exactly two refusals
         * (not-running, and `needs_user` without a post-ESC) and that no
         * lease-based refusal may be invented. A driver that queues under a
         * human's lease has not interleaved anything: the turn lands after the
         * takeover ends, which is what a steward asking to nudge actually wants.
         *
         * So both answers pass, and what is pinned is the invariant neither may
         * break — the nudge did not get through. A driver whose family CAN
         * refuse still may; a driver that queues must report the degradation
         * through `deliveredAs`, which is not optional for anyone.
         */
        expect(receipt.outcome).not.toBe('accepted')
        expect(receipt.outcome).not.toBe('unverified')
        if (receipt.outcome === 'refused') expect(receipt.refusal.reason).toBe('lease_held')
        if (receipt.outcome === 'queued') expect(receipt.deliveredAs).toBe('queue')
      })
    })

    // -----------------------------------------------------------------------
    // Hibernate without a resume ref — the refusal path, actually reached
    // -----------------------------------------------------------------------

    describe('hibernate without a resume ref', () => {
      it('REFUSES rather than losing the session', async () => {
        const { driver, spec } = setup()
        // `resume()` with a ref the driver cannot keep is the honest way to
        // reach this: an earlier version only ever exercised `create()`, which
        // always mints a ref, so the refusal branch was asserted in a property
        // that could never reach it.
        const session = await driver.create(spec)
        if (session.binding.resume) {
          // This driver captures its ref at spawn (`resumeRefTiming: 'spawn'`),
          // so hibernation is legal and the refusal is unreachable BY
          // CONSTRUCTION rather than by omission. Say so instead of pretending
          // to test it.
          expect(await session.hibernate()).toEqual({ ok: true })
          return
        }
        // A driver whose harness mints the ref lazily (Codex rollout files)
        // legitimately has no ref yet, and must refuse.
        expect(await session.hibernate()).toMatchObject({ reason: 'no_resume_ref' })
      })
    })

    // -----------------------------------------------------------------------
    // Attach
    // -----------------------------------------------------------------------

    describe('attach', () => {
      it('produces the variant its family declares, or declines outright', async () => {
        const { handle, driver } = setup()
        const session = await handle
        const declared = driver.capabilities().attach
        const endpoint = await session.attach({ mode: 'peek', holder: 'viewer' })
        if (!declared.supported) {
          // A driver with no terminal at all says so — chat is the answer, not
          // a fabricated stream — and only a driver pinned as entitled may.
          assertNoAttachEntitled(target.family, driver.id)
          expect(endpoint).toMatchObject({ reason: 'unsupported' })
          return
        }
        // An entitlement records an absence; a driver that attaches must not
        // keep one (the same both-directions rule as NO_NATIVE_STEER_DRIVERS).
        expect(
          permitsNoAttach(driver.id),
          `driver '${driver.id}' attaches AND is listed as entitled to decline it — remove it from NO_ATTACH_DRIVERS`,
        ).toBe(false)
        expect('kind' in endpoint).toBe(true)
        if ('kind' in endpoint) expect(declared.value.kinds).toContain(endpoint.kind)
      })

      it('is ONE control lease and unlimited spectators — in both modes', async () => {
        /**
         * THE MODE WAS NEVER EXERCISED (POD-2085 review, and spec §5).
         *
         * Until this property the corpus made exactly one `attach` call, in
         * `peek` mode, and looked only at the shape that came back. `takeover`
         * — the mode with an INVARIANT attached to it — was never asked for by
         * any driver's conformance run, on any family. That is not a small gap:
         * "exactly one driver-controller or one human-controller holds it" is
         * what makes "the user attached and started typing" and "the steward
         * tried to nudge" impossible to interleave, and it is enforced in three
         * separate driver implementations that nothing compared.
         *
         * The assertions live in {@link assertAttachHonoursOneControlLease} so
         * the corpus's own teeth tests can drive them with a driver built to
         * break each one — see `fake.test.ts`. That is not a style preference:
         * this property's two refusal assertions were DORMANT on every landed
         * target when it was written, so without a construction that reaches
         * them they were the two nobody could ever show had bitten (review
         * round 2, finding 2).
         *
         * THEY ARE NO LONGER DORMANT, and the export is how they stopped being.
         * Each server-family fixture now also builds a world whose HOST refuses
         * to start a client terminal and calls this function against it
         * directly: `hostsClientTerminals: false` reaches the refused peek
         * (POD-2121), `'spectators-only'` reaches the refused take-over
         * (POD-2131 for opencode, POD-2486 for codex and grok-acp). The plain
         * `runConformance` pass below still takes the endpoint branch on every
         * target, because an ordinary machine hosts a terminal — which is why
         * those worlds are separate `describe`s in the driver files and not a
         * flag on the corpus.
         */
        const { handle, driver } = setup()
        await assertAttachHonoursOneControlLease(await handle, driver.capabilities(), target.family)
      })
    })

    // -----------------------------------------------------------------------
    // Security (spec §6): the server family's per-session endpoint
    // -----------------------------------------------------------------------

    describe('endpoint security', () => {
      it('refuses a connection without the per-session secret', async () => {
        const { handle, control, driver } = setup()
        const session = await handle
        if (driver.family !== 'server') {
          // Terminal sessions expose no network endpoint, so there is nothing
          // to authenticate. Stated rather than skipped silently.
          expect(control.connectWithoutSecret(session.binding.sessionId).refused).toBe(false)
          return
        }
        // An unauthenticated per-session HTTP server holding a credentialed
        // agent is not acceptable even on loopback: every local process and
        // user can reach it.
        expect(control.connectWithoutSecret(session.binding.sessionId).refused).toBe(true)
      })
    })
  })
}

/**
 * The receipt's proof must be one the driver DECLARED it can produce.
 *
 * Spec rule 2 in one assertion: callers stop caring which mechanism proved
 * delivery, but the driver may not invent one it never claimed. A driver
 * returning `provenBy: 'protocol-ack'` while declaring
 * `proof: ['transcript-echo']` is describing a fidelity it does not have, and
 * every consumer that branches on the declaration is then branching on a lie.
 *
 * (An earlier version of this checked `typeof receipt.provenBy === 'string'`,
 * which is a tautology on any type-checked driver — the assertion named a
 * property it did not test.)
 */
/**
 * The receipt's delivery must be one the driver DECLARED it can perform.
 *
 * The `deliveredAs` twin of {@link expectDeclaredProof}, and it exists for the
 * same reason one level down: `deliveredAs` is the field that makes a degraded
 * delivery visible instead of silent, and a driver reporting a mode absent from
 * its own `send.native` has described a mechanism it does not have. A consumer
 * branching on the declaration then branches on a lie — which is precisely what
 * the `steer` downgrade case is supposed to expose rather than commit.
 */
function expectDeclaredDelivery(capabilities: DriverCapabilities, receipt: TurnReceipt): void {
  if (receipt.outcome === 'refused') return
  expect(
    capabilities.send.native,
    `receipt claims delivery '${receipt.deliveredAs}', which this driver never declared native`,
  ).toContain(receipt.deliveredAs)
}

function expectDeclaredProof(capabilities: DriverCapabilities, receipt: TurnReceipt): void {
  if (receipt.outcome !== 'accepted') return
  expect(
    capabilities.send.proof,
    `receipt claims proof '${receipt.provenBy}', which this driver never declared`,
  ).toContain(receipt.provenBy)
}

/**
 * THE ENTRY POINT A DRIVER AUTHOR CALLS (W3, W5, W6).
 *
 *   runConformance(
 *     () => ({ driver: makeTerminalDriver(deps), control: harnessControl }),
 *     { exemptions: ['unverified-send', 'at-least-once-interactions'] },
 *   )
 *
 * `exemptions` is verified against the family's row in `PERMITTED_FAILURES`
 * before a single property runs, and a mismatch fails immediately with the
 * difference named. That ordering is deliberate: an exemption list that silently
 * disagreed with the table would let a driver skip a property it was never
 * entitled to skip, and the resulting green suite would be worse than no suite.
 */
export function runConformance(
  makeDriver: ConformanceTarget['createDriver'],
  opts: ConformanceOptions & Pick<ConformanceTarget, 'name' | 'family' | 'reset' | 'spec'>,
): void {
  describe(`declared exemptions — ${opts.name}`, () => {
    it('claims exactly what its family permits, no more and no less', () => {
      const claimed = [...(opts.exemptions ?? [])].sort()
      const permitted = [...PERMITTED_FAILURES[opts.family]].sort()
      expect(claimed).toEqual(permitted)
    })
  })
  describeDriverConformance({
    name: opts.name,
    family: opts.family,
    createDriver: makeDriver,
    reset: opts.reset,
    spec: opts.spec,
  })
}

/**
 * THE ARCHIVE, JUDGED AGAINST WHAT THE DRIVER SAID IT WOULD BE (POD-2703).
 *
 * ---------------------------------------------------------------------------
 * WHY THIS IS A FUNCTION AND NOT A PROPERTY BODY
 * ---------------------------------------------------------------------------
 *
 * `archive` is the one CORE capability whose declaration can flip on a HOST
 * fact. The terminal family's `archivable` — "this harness declares a handoff
 * transcript locator" — decides between `supported` and `unsupported`, and a
 * driver reaches exactly ONE of the two arms under its own `runConformance`
 * pass. Judging the other arm by a copy of these assertions is how the two
 * drift; judging it by this function is how they cannot. It is the same shape,
 * and the same argument, as `assertAttachHonoursOneControlLease` above.
 *
 * ---------------------------------------------------------------------------
 * WHAT A BROKEN EXPORT LOOKS LIKE, WHICH IS WHY EACH ARM IS HERE
 * ---------------------------------------------------------------------------
 *
 * Nothing. That is the whole problem. An archive with no files, or with absolute
 * paths, or carrying the source machine's pid, or naming a different
 * conversation than the session it came from, is a WELL-FORMED OBJECT. It fails
 * on the destination machine, months later, at the moment somebody needs it —
 * which is the moment with the least tolerance for a driver bug. So every arm
 * below is stated against something the source machine can check for itself.
 *
 * REFUSE, DO NOT DEGRADE. `export()` returns `Promise<SessionArchive>` with no
 * refusal channel in its type, so an honest decline has two halves and they must
 * agree: the capability carries a `Declared` reason a human can act on, and the
 * verb rejects with a `DriverRefusalError` carrying the matching typed reason. A
 * bare throw is not enough — see {@link expectTypedRefusal} — and a driver that
 * declares no archive and hands back an empty one has told a caller their backup
 * succeeded.
 */
export async function assertArchiveHonoursItsDeclaration(
  session: AgentSessionHandle,
  driver: Pick<RuntimeDriver, 'id' | 'harness' | 'family' | 'capabilities'>,
  /**
   * A string the caller put INTO this conversation, which the archive must
   * therefore carry — or `null` for a session that has not spoken, where only
   * the refusal arms are reachable and there is nothing to look for.
   *
   * NOT OPTIONAL, deliberately. An optional witness is one a caller forgets, and
   * a forgotten witness turns this function back into the metadata-only check
   * the review broke: garbage bytes and an empty file list both passed it.
   */
  witness: string | null,
): Promise<void> {
  const declared = driver.capabilities().archive
  if (!declared.supported) {
    // The declaration IS the typed refusal, and the verb must AGREE with it.
    expect(declared.reason.length).toBeGreaterThan(0)
    await expectTypedRefusal(
      session.export(),
      'unsupported',
      'export() on a driver that declares no archive',
    )
    return
  }

  /**
   * NO REF YET IS ALSO A REFUSAL, and it is the arm a driver reaches only when
   * its harness writes its store lazily. `SessionArchive.resume` is not
   * optional, and it is not decoration: an archive without it is bytes nobody
   * can resume from. Fabricating one — the session id, a path, anything to hand
   * — produces a backup that restores into a conversation that does not exist,
   * and the failure surfaces on the destination machine rather than here.
   */
  if (!session.binding.resume) {
    await expectTypedRefusal(
      session.export(),
      'no_resume_ref',
      'export() before the harness has minted a resume ref',
    )
    return
  }

  const archive = await session.export()

  // ---- it is the archive this driver said it produces -------------------
  // "Opaque-but-VERSIONED per harness: the importing side refuses a version it
  // does not speak rather than guessing at the layout." A version the capability
  // never declared is a layout nobody on the far side can refuse.
  expect(archive.formatVersion).toBe(declared.value.formatVersion)
  expect(archive.harness).toBe(driver.harness)
  expect(archive.binding.harness).toBe(driver.harness)
  expect(archive.binding.driver).toBe(driver.id)
  expect(archive.binding.family).toBe(driver.family)
  expect(archive.binding.sessionId).toBe(session.binding.sessionId)
  expect(archive.binding.workdir).toBe(session.binding.workdir)

  // ---- it names the conversation the session is ACTUALLY on -------------
  // The one field the destination machine resumes from. An archive whose ref
  // names a different conversation restores somebody else's work under this
  // session's name, and nothing downstream can detect it: both refs are
  // well-formed.
  expect(archive.resume).toEqual(session.binding.resume)
  expect(archive.binding.resume).toEqual(archive.resume)

  /**
   * ---- IT CARRIES THE CONVERSATION, NOT JUST A POINTER TO ONE -------------
   *
   * THE ASSERTION THE REVIEW ADDED, AND WHY EVERYTHING ABOVE IT WAS NOT ENOUGH
   * (POD-2703, review 1). Every check to this point is METADATA: the version,
   * the harness, the binding fields, the ref. The reviewer replaced each
   * driver's export payload with ONE GARBAGE BYTE, left the metadata and the ref
   * intact, and the export properties stayed green on all four families. A
   * backup can therefore report success carrying nothing that resembles the
   * session, and the defect surfaces only when somebody tries to import it —
   * months later, at the moment with the least tolerance for a driver bug.
   *
   * AT LEAST ONE FILE, FOR EVERY SUPPORTED ARCHIVE. This used to be conditional
   * on `byteFaithful`, which let opencode return `files: []` and stay green on
   * all three export properties for want of the one assertion it bypassed. The
   * condition was wrong on its own terms: `byteFaithful` is a claim about
   * FIDELITY — whether these are the harness's own bytes — and an archive with
   * no files at all fails a more basic promise than fidelity. A resume ref
   * without files is a pointer into a store the destination machine does not
   * have.
   *
   * AND WHAT `byteFaithful: true` ADDS, stated plainly rather than dressed up:
   * no extra runtime check here. Whether a payload is the harness's own bytes
   * or a faithful-looking re-serialization cannot be decided by the machine that
   * wrote it; it is decided by an importer, and `runtime.import()` throws on the
   * daemon today (POD-2415). Claiming to test fidelity here would be the same
   * shape of overclaim this whole review was about.
   */
  expect(
    archive.files.length,
    'a supported archive with no files cannot continue a conversation anywhere',
  ).toBeGreaterThan(0)
  for (const file of archive.files) {
    expect(file.bytes.byteLength, `archive file ${file.path} is empty`).toBeGreaterThan(0)
  }
  if (witness !== null) {
    const payload = archive.files.map((file) => new TextDecoder().decode(file.bytes)).join('\n')
    expect(
      payload.includes(witness),
      `the archive's ${archive.files.length} file(s) do not contain the turn that is in this conversation (${witness}) — the metadata is right and the payload is not`,
    ).toBe(true)
  }

  // ---- it is MACHINE-INDEPENDENT ----------------------------------------
  for (const file of archive.files) {
    expect(file.path.length).toBeGreaterThan(0)
    // "Never absolute: an absolute path is a promise about the DESTINATION
    // machine that the source machine cannot make." Three drivers carry that
    // sentence as a comment and nothing checked it.
    expect(file.path.startsWith('/'), `${file.path} is absolute`).toBe(false)
    expect(file.path.startsWith('\\'), `${file.path} is absolute`).toBe(false)
    expect(/^[a-zA-Z]:[\\/]/.test(file.path), `${file.path} is absolute`).toBe(false)
    // An escape from the archive root is the same broken promise wearing a
    // relative path, and it writes outside the extraction directory.
    expect(file.path.split(/[\\/]/), `${file.path} escapes the archive root`).not.toContain('..')
  }

  /**
   * PROCESS IDENTITY IS PER-MACHINE, and the archive's type says so by omitting
   * it. The type alone does not enforce it: `Omit<>` rejects an excess property
   * in an object LITERAL, but a SPREAD of the live binding satisfies the
   * compiler while carrying the pid, the cgroup scope and the binding version
   * onto the destination machine — where they name a process that has never
   * existed there. Every driver builds this field by field today; this is what
   * keeps the cheaper spread from arriving later without anyone noticing.
   */
  expect(Object.hasOwn(archive.binding, 'process')).toBe(false)
  expect(Object.hasOwn(archive.binding, 'bindingVersion')).toBe(false)
}

/**
 * EXACTLY ONE CONTROL LEASE, AND UNLIMITED SPECTATORS (spec §5).
 *
 * Every step reads the lease back, because "refused" and "refused without
 * moving the lease" are different claims and only the second is the invariant:
 * a refusal that displaced the holder anyway would satisfy a check that looked
 * only at the return value.
 *
 * WHY THIS IS A FUNCTION AND NOT A PROPERTY BODY. It had already broken once,
 * in a driver, in the direction the type system cannot see: POD-2059 found
 * opencode's `attach` taking the lease UNCONDITIONALLY after starting a client,
 * so a second take-over silently displaced the first — while `lease.acquire()`,
 * one screen down in the same file, refused that exact case with `lease_held`.
 * One verb handing out for free what its sibling refuses is worse than neither
 * enforcing it, because callers read the refusal and believe it. Exported so
 * the teeth tests can build that driver and watch this refuse it — and so the
 * driver fixtures can reach the refusal assertions below on a host that has no
 * terminal to give, which their own `runConformance` pass never does.
 *
 * BOTH BRANCHES OF EVERY ANSWER ARE ASSERTED. A driver that DECLARES attach can
 * still refuse a particular call — the machine may have no terminal host to
 * spawn a client into — and the corpus said nothing about that: it assumed an
 * endpoint and would have died on `'kind' in endpoint` being false, which reads
 * in a run log as a broken test rather than as the branch it is. The refusal
 * side carries POD-2023's second invariant, expressed in something every target
 * can already observe: A REFUSED ATTACH MUST NOT BE HOLDING THE LEASE. Their old
 * code spawned the TUI and only then took it, so a refusal would have left an
 * orphaned terminal attached to a session it had just been refused control of.
 *
 * THE DRIVERS NO LONGER FIX THAT BY ORDERING, so neither does the failure text.
 * All three now RESERVE the lease before awaiting the host's client and ROLL IT
 * BACK when no client comes — deliberately, to close a race in which two
 * take-overs both won while the first was still starting (opencode's
 * `52781e293`, mirrored in the other two). "The refusal landed after the client
 * started" therefore names a sequence none of them still has; what this
 * assertion catches now is a reservation that was never rolled back, which is
 * the same orphaned controller by a different route.
 *
 * THAT ARM WAS DORMANT ON THE TARGETS THIS WAS WRITTEN AGAINST, and that was
 * sequencing rather than oversight: every fixture hosted a client, so no target
 * reached it, and the fixtures could only be changed once this property existed
 * to change them against. All three server-family fixtures have since been
 * given a host that refuses — opencode in POD-2121/POD-2131, codex-app-server
 * and grok-acp in POD-2486 — so both refusal assertions are now reached by a
 * REAL driver on every target that has one, and not only by the fake below.
 *
 * WHAT THE FAKE STILL BUYS, since the two now look alike from a distance: it
 * proves the ASSERTIONS bite, using a driver built to fail them. The driver
 * worlds prove the INVARIANT holds in the implementations that broke it.
 */
export async function assertAttachHonoursOneControlLease(
  session: AgentSessionHandle,
  capabilities: DriverCapabilities,
  family: DriverFamily,
): Promise<void> {
  const declared = capabilities.attach
  if (!declared.supported) {
    // THE DECLARED-GAP ARM, ASKED IN THE MODE THAT MATTERS. A family with no
    // terminal declines every mode, not just the one the older property happened
    // to ask for — an `attach` that refused `peek` and then handed out a
    // take-over endpoint would be a fabricated stream with a lease attached.
    assertNoAttachEntitled(family, session.binding.driver)
    expect(await session.attach({ mode: 'takeover', holder: 'operator' })).toMatchObject({
      reason: 'unsupported',
    })
    return
  }

  const answered = async (
    answer: Awaited<ReturnType<typeof session.attach>>,
  ): Promise<'endpoint' | 'refused'> => {
    if ('kind' in answer) {
      expect(declared.value.kinds).toContain(answer.kind)
      return 'endpoint'
    }
    /**
     * A TYPED refusal, never a bare shrug — the caller has to be able to branch
     * on why they did not get a terminal. The list is narrower than
     * `RefusalReason` because the type only proves the string is a MEMBER, and
     * the reasons a failed attach can honestly mean are a subset of the reasons
     * a failed SEND can.
     *
     * `busy` AND `needs_user` ARE ON IT DELIBERATELY (POD-2486). The list used
     * to stop at the three above, which made the codex driver's own refusals
     * illegal: it hands Codex's single writer to the native TUI only while the
     * session is IDLE, so a take-over during an open turn is `busy` and one
     * with an unanswered ask is `needs_user` (`drivers/codex/runtime.ts`). The
     * alternative was to normalize both to `unsupported` at the driver, and
     * that would be a lie in the direction that costs the caller most: they
     * mean "ask again in a moment" and "answer the prompt first", while
     * `unsupported` means "this will never work on this machine". Collapsing
     * them would defeat the very thing this line exists to assert, which is
     * that the caller can BRANCH on why.
     *
     * The two left off are left off on purpose: `no_resume_ref` is
     * `hibernate`'s alone, and `session_ended` is not an attach answer any
     * driver gives — a session that ended has no endpoint and no lease, and a
     * driver reaching for it should have to come here and say why.
     */
    expect(['unsupported', 'not_running', 'lease_held', 'busy', 'needs_user']).toContain(
      answer.reason,
    )
    return 'refused'
  }

  // A SPECTATOR TAKES NOTHING. There is no spectator arm in `lease` at all —
  // that is the design — so the observable is that the lease is exactly as it
  // was.
  const before = await session.lease.state()
  const peeked = await answered(await session.attach({ mode: 'peek', holder: 'viewer' }))
  expect(await session.lease.state(), 'a peek took the control lease').toEqual(before)
  if (peeked === 'refused') {
    // This machine cannot host a terminal for this session. Nothing below is
    // reachable, and pretending otherwise would test the fixture, not the driver.
    return
  }

  // A CONTROLLER TAKES IT, and the lease says who by. Reading it through
  // `lease.state()` rather than trusting the endpoint is the point: the two
  // verbs must agree, and this is where they are compared.
  const took = await answered(await session.attach({ mode: 'takeover', holder: 'operator' }))
  if (took === 'refused') {
    expect(
      await session.lease.state(),
      'a refused take-over kept the control lease — the reservation was never rolled back',
    ).toEqual(before)
    return
  }
  /**
   * THE KIND, NOT ONLY THE HOLDER, because the kind is what `send` branches on.
   *
   * This read used to check `holder` alone, and a driver-level test in the
   * opencode family was the only thing pinning that `attach({mode:'takeover'})`
   * produces a HUMAN-controller lease. When POD-2121 removed that test as
   * duplicated, the kind went unpinned for every family — mutation-proven: flip
   * the attach path to `'driver-controller'` and the whole suite stays green,
   * while a steward's nudge then reaches the agent with a human at the TUI.
   * That is the §5 interleaving POD-2059 existed to stop.
   *
   * `lease.acquire` is NOT a substitute: the steward-exclusion property above
   * establishes its lease through `acquire`, so the ATTACH path's kind is only
   * ever observed here.
   */
  expect(await session.lease.state()).toMatchObject({
    holder: 'operator',
    kind: 'human-controller',
  })

  // A SECOND CONTROLLER IS REFUSED — and the lease DOES NOT MOVE.
  expect(await session.attach({ mode: 'takeover', holder: 'intruder' })).toMatchObject({
    reason: 'lease_held',
  })
  expect(
    await session.lease.state(),
    'a refused take-over displaced the holder anyway',
  ).toMatchObject({ holder: 'operator' })

  // THE HOLDER MAY COME BACK. A dropped TUI reconnecting is the ordinary case,
  // and a driver that locked the holder out with its own lease would strand the
  // one person entitled to be there — which is why the guard is "a DIFFERENT
  // holder", not "a lease exists".
  expect('kind' in (await session.attach({ mode: 'takeover', holder: 'operator' }))).toBe(true)
  expect(await session.lease.state()).toMatchObject({ holder: 'operator' })

  // AND SPECTATORS ARE STILL UNLIMITED while somebody holds control: the
  // exclusion is on the control lease, never on watching.
  expect('kind' in (await session.attach({ mode: 'peek', holder: 'second-viewer' }))).toBe(true)
  expect(await session.lease.state()).toMatchObject({ holder: 'operator' })
}

/**
 * What a `deliveredAs: 'steer'` receipt has to be TRUE about.
 *
 * THREE READINGS AT RECEIPT TIME, and one after the turn fences:
 *
 *   1. the receipt names the OPEN turn — it joined a turn, it did not open one;
 *   2. the session is still on that turn — nothing was opened during the send
 *      behind an honest-looking epoch in the receipt;
 *   3. EXACTLY ONE more delivery of the caller's text has reached the agent.
 *      Words in a queue have not reached anybody, and `textDeliveries` counts at
 *      the drain (see `./target.ts`), so a driver that queued while reporting a
 *      steer reads as zero here;
 *   4. and after the fence, THE COUNT DOES NOT RISE AGAIN.
 *
 * WHY 4 IS NOT REDUNDANT, and the honest limit of 3 (POD-2085 review round 2,
 * finding 1). Reading 3's guarantee holds only for a target that follows rule 3
 * of the counting contract, and nothing here can check that a target counts
 * where it says it does. The reviewer built the gap: a fake made devious on the
 * steer branch — queue the words AND increment — satisfies all three readings
 * and passes, because the count moved at the wrong MOMENT rather than by the
 * wrong AMOUNT. Fencing the turn is what separates the two: a steer's words were
 * already in that turn, so nothing may be delivered on its way out, while the
 * devious construction's queue drains there and reads `before + 2`.
 *
 * The earlier comment claimed reading 3 was something "an impostor cannot fake
 * while queueing" and that a queue "reads as zero no matter how fast it drains
 * afterwards". Both were overclaims, on the one property whose entire job is to
 * be stronger than its comment.
 *
 * WHAT 4 DOES NOT CATCH, stated rather than implied: a target whose second
 * delivery lands later than this reading. That is a timing gap and it is the
 * price of not reintroducing a sleep — reading 3 is the race-free half, and
 * everything above is what a driver can be held to without one.
 *
 * EQUALITY, NOT `<=`, on the epochs (review round 1, finding 4). An epoch that
 * went BACKWARDS after a fence is a different contract violation, and a bound
 * that licenses it is not stating the invariant it claims to.
 *
 * Exported so the corpus's own teeth test can drive it with
 * `createFakeServerDriver({ steerImpostor: true })` and watch it refuse — the
 * same reason {@link assertUnverifiedClaimHonest} is exported, and the gap
 * review finding 3 named: an assertion whose only caller is its own property
 * cannot be shown to bite.
 */
export function assertSteerJoinedOpenTurn(observed: {
  receipt: TurnReceipt
  openEpoch: number
  epochAfterReceipt: number
  textDeliveries: { before: number; afterReceipt: number; afterFence: number }
}): void {
  const { receipt, openEpoch, epochAfterReceipt, textDeliveries } = observed
  expect(receipt.outcome).toBe('accepted')
  if (receipt.outcome !== 'accepted') return
  expect(receipt.turnEpoch, 'a steer receipt names a turn it did not join').toBe(openEpoch)
  expect(
    epochAfterReceipt,
    'a steer opened a turn of its own — that is a new turn wearing the steer label',
  ).toBe(openEpoch)
  expect(
    textDeliveries.afterReceipt,
    'the receipt says the words joined the open turn, but nothing reached the agent — they are sitting in a queue',
  ).toBe(textDeliveries.before + 1)
  expect(
    textDeliveries.afterFence,
    'a steer was delivered a SECOND time when the turn fenced — its words were queued behind the turn they claimed to join',
  ).toBe(textDeliveries.before + 1)
}

/**
 * A driver may decline `attach` only if its family permits it AND it is on the
 * pinned list (POD-4612). The family gate alone admits every server driver
 * since the Claude stream engine joined that family; the pin in
 * `NO_ATTACH_DRIVERS` is what keeps a codex, opencode or grok driver that
 * stopped producing its client terminal from passing. Exported so the corpus's
 * own negative tests can watch it refuse.
 */
export function assertNoAttachEntitled(
  family: DriverFamily,
  driverId: DriverId | (string & {}),
): void {
  expect(
    permits(family, 'no-attach'),
    `family '${family}' is not permitted to decline attach`,
  ).toBe(true)
  expect(
    permitsNoAttach(driverId as DriverId),
    `driver '${driverId}' declined attach without being on the entitled list (${NO_ATTACH_DRIVERS.join(', ')}) — a client terminal is a per-harness fact, so add it there WITH the reason or declare attach`,
  ).toBe(true)
}

/** Terminal measurement belongs to this host-only corpus, never the server contract. */
function targetMayDeclineNativeSteer(
  driverId: DriverId | (string & {}),
  harness?: string,
): boolean {
  const id = canonicalDriverId(driverId as DriverId)
  return (
    permitsNoNativeSteer(id) &&
    (id !== 'generic-pty' || harness === undefined || terminalMayDeclineNativeSteer(harness))
  )
}

/**
 * A driver may decline native `steer` only if it is on the pinned list.
 *
 * BOTH GATES, AND THE SECOND IS THE ONE WITH TEETH. The family row is checked
 * first because a family that was never granted the weakness must not exhibit it
 * at all — but that row is now on all three families, so on its own it is a
 * tautology. The pin in `NO_NATIVE_STEER_DRIVERS` is what a new driver has to
 * pass through: steering is a per-HARNESS protocol verb, so "does this harness
 * have one?" has exactly one honest answer per driver and somebody has to have
 * looked. A codex-server that quietly omitted `steer` from `send.native` fails
 * here, which is the whole point — its app-server HAS `turn/steer`.
 *
 * Exported so the corpus's own negative tests can drive it with an unlisted
 * driver id and watch it refuse: an assertion nobody has watched fail is a
 * comment.
 */
export function assertNoNativeSteerEntitled(
  family: DriverFamily,
  driverId: DriverId | (string & {}),
  harness?: string,
): void {
  expect(
    permits(family, 'no-native-steer'),
    `family '${family}' is not permitted to decline native steer`,
  ).toBe(true)
  expect(
    // The helper deliberately accepts an unlisted string for negative tests;
    // the runtime membership check remains the closed DriverId list.
    targetMayDeclineNativeSteer(driverId, harness),
    `driver '${driverId}' declined native steer without being on the entitled list (${NO_NATIVE_STEER_DRIVERS.join(', ')}) — steering is a per-harness protocol verb, so add it there WITH the measurement or declare 'steer' native`,
  ).toBe(true)
}

/**
 * A driver may claim `unverified` sends only where its family permits them.
 *
 * BOTH DIRECTIONS, and the second is the one that matters. Forbidding an
 * unpermitted claim is obvious; requiring a permitted family to actually declare
 * it is what stops a terminal driver from quietly asserting protocol-grade
 * fidelity it cannot deliver. `unverified` exists because the old code retried an
 * unprovable submit and reported success — a driver that hides the possibility is
 * back in that world.
 *
 * Exported so the corpus's own negative tests can call it with a deliberately
 * dishonest driver: an assertion that has never been watched to fail is a
 * comment.
 */
export function assertUnverifiedClaimHonest(
  family: DriverFamily,
  capabilities: DriverCapabilities,
  driverId?: DriverId,
): void {
  const permitted = permitsUnverifiedSend(family, driverId)
  expect(
    capabilities.send.mayReturnUnverified,
    `driver '${driverId ?? family}' ${permitted ? 'permits' : 'does not permit'} unverified sends`,
  ).toBe(permitted)
}

/** Hook provenance does not prove stable request identity (POD-3979).
 * Terminal hooks may report phase transitions rather than provider ask IDs.
 * Consumers must tolerate duplicates when the driver declares this exemption.
 * Exported to exercise rejected claims as well as the corpus's valid targets. */
export function assertInteractionDeliveryClaim(
  family: DriverFamily,
  capabilities: DriverCapabilities,
): void {
  const declared = capabilities.interactions
  if (!declared.supported) return
  const { atLeastOnce, source } = declared.value
  if (atLeastOnce) {
    expect(['hook', 'screen-classifier']).toContain(source)
    expect(permits(family, 'at-least-once-interactions')).toBe(true)
  }
  // Classifiers cannot promise stable identity. Hooks may do so only when
  // their driver actually supplies it; the exemption is permission, not a duty.
  if (source === 'screen-classifier') expect(atLeastOnce).toBe(true)
}
