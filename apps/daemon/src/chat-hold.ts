/**
 * WHAT A CHAT MISSED GOES FIRST (POD-9567).
 *
 * The server places a chat's messages in the order they arrive, for good. When a daemon has to
 * find out first what the server is missing of a session (`runtime/session-item-flow.ts`), the
 * newer messages of that session wait HERE, in the outbox: on disk, unsent, for at most
 * {@link ASK_MAX_MS} from the question. The agent, its driver and everything else of the session go on.
 *
 * Per link, a session whose position the server never confirmed goes through three steps:
 *
 * - `waiting`: its messages stay, until the session is picked up and asked about, or
 *   {@link PICKED_UP_MAX_MS} after the link came up when nobody picks it up;
 * - `asking`: they stay, until {@link fill} or {@link release};
 * - `filling`: the missed messages pass; the ones kept until now still wait. They are among the
 *   missed ones too (both come from the agent's one file), stored again behind the older ones:
 *   {@link filled} takes the first copies out of the outbox. So a replay after a broken link
 *   sends each message once and in order, and a fill that broke off is done again.
 *
 * On a link to a server that does not know the older-chats list nothing is held. One that knows
 * the list but not this question answers without it, and the session is released.
 */
import type { SessionId } from '@podium/model'
import type { DaemonMessage } from '@podium/protocol/daemon'

/** The longest a question may hold a session's new messages back. */
export const ASK_MAX_MS = 10_000
/** How long the messages of a session nobody has picked up yet stay: no agent speaks there. */
export const PICKED_UP_MAX_MS = 60_000

interface Held {
  step: 'waiting' | 'asking' | 'filling' | 'over'
  /** The kept events by delivery id, each with its item's key. */
  readonly kept: Map<string, string>
  /** The keys that passed while filling. */
  readonly passed: Set<string>
}

const begin = (step: Held['step']): Held => ({ step, kept: new Map(), passed: new Set() })

export class ChatHold {
  private linked = false
  private late = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private readonly held = new Map<SessionId, Held>()
  /** Sessions this daemon picked up and has nothing more to ask about, on any link. */
  private readonly settled = new Set<SessionId>()
  /** Sessions with nothing to hold on this link: checked, or released. */
  private readonly passing = new Set<SessionId>()

  constructor(
    private readonly deps: {
      /** The server confirmed where the session's chat stands (`item_positions`). */
      checked(sessionId: SessionId): boolean
      /** Messages may go that were kept: the connection calls {@link ChatHold.letGo}, and in the
       *  same turn sends what the outbox still has, so no newer one overtakes them. */
      released(): void
      /** This event was stored again behind older ones: it leaves the outbox. */
      replaced(deliveryId: string): void
    },
  ) {}

  /** A new link whose server can be asked, before anything is sent on it. Without this call
   *  nothing is held. */
  linkUp(): void {
    this.linkDown()
    this.linked = true
    this.timer = setTimeout(() => {
      this.late = true
      for (const [sessionId, { step }] of [...this.held])
        if (step === 'waiting') this.release(sessionId)
    }, PICKED_UP_MAX_MS)
    this.timer.unref?.()
  }

  linkDown(): void {
    clearTimeout(this.timer)
    this.linked = false
    this.late = false
    this.held.clear()
    this.passing.clear()
  }

  /** Whether this retained event stays in the outbox for now. */
  keeps(event: DaemonMessage & { deliveryId: string }): boolean {
    if (event.type !== 'runtimeEvent' || event.event.t !== 'item') return false
    if (event.event.item.kind !== 'complete') return false
    const { item } = event.event.item
    const key = item.id !== '' ? item.id : (item.cursor ?? '')
    const sessionId = event.sessionId as SessionId
    let held = this.held.get(sessionId)
    if (!held) {
      if (!this.linked || this.passing.has(sessionId)) return false
      if (this.late || this.settled.has(sessionId) || this.deps.checked(sessionId)) {
        this.passing.add(sessionId)
        return false
      }
      held = begin('waiting')
      this.held.set(sessionId, held)
    }
    if (held.step === 'filling' && !held.kept.has(event.deliveryId)) {
      held.passed.add(key)
      return false
    }
    held.kept.set(event.deliveryId, key)
    return true
  }

  /** The server is asked about this session: its messages stay until it answered. */
  ask(sessionId: SessionId): void {
    if (!this.linked) return
    this.passing.delete(sessionId)
    const held = this.held.get(sessionId)
    if (held) held.step = 'asking'
    else this.held.set(sessionId, begin('asking'))
  }

  /** The server answered: from now on the missed messages pass. */
  fill(sessionId: SessionId): void {
    const held = this.held.get(sessionId)
    if (held) held.step = 'filling'
  }

  /**
   * Every missed message is stored and went out. False when the link changed meanwhile: some may
   * not have gone, and the session is asked about again on the next one.
   */
  filled(sessionId: SessionId): boolean {
    const held = this.held.get(sessionId)
    if (held?.step !== 'filling') return false
    for (const [deliveryId, key] of [...held.kept]) {
      if (!held.passed.has(key)) continue
      this.deps.replaced(deliveryId)
      held.kept.delete(deliveryId)
    }
    return true
  }

  /** There is nothing to ask about this session, now or on a later link. */
  settle(sessionId: SessionId): void {
    this.settled.add(sessionId)
    this.release(sessionId)
  }

  /** Nothing stays any more for this session on this link. */
  release(sessionId: SessionId): void {
    if (!this.linked) return
    const held = this.held.get(sessionId)
    if (held && held.kept.size > 0) {
      held.step = 'over'
      this.deps.released()
      return
    }
    this.held.delete(sessionId)
    this.passing.add(sessionId)
  }

  /** The connection sends the released messages now. */
  letGo(): void {
    for (const [sessionId, { step }] of [...this.held]) {
      if (step !== 'over') continue
      this.held.delete(sessionId)
      this.passing.add(sessionId)
    }
  }
}
