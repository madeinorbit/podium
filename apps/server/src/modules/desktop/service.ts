/**
 * A CONCERTMASTER'S DESKTOP, ON THE SERVER (POD-7526, POD-8123).
 *
 * The daemon on the session's machine runs the desktop
 * (`apps/daemon/src/desktop/`); this service decides who may act on it and
 * sends each action there as the live control kind `desktop.act`
 * (`live-control.ts`): sent at most once, answered now or `unknown`, never
 * saved. It is an api service (`api-services.ts`): every check reads rows, in
 * whichever server process the ask arrives, and the action goes over the relay
 * to the process that holds the machine's link.
 *
 *  - THE AGENT (`podium desktop …` through the relay) acts on ITS OWN session's
 *    desktop: the session behind the capability, never one named in the input.
 *    It may look, point, type and open apps; it may not take over.
 *  - THE PERSON (the Concertmaster tab, tRPC) acts on a session only they may
 *    drive (`mayReachSession`: the session's own human; anyone else, an admin
 *    included, is answered as for an unknown session). They may start and stop
 *    it, take over and hand back, and send input while they have taken over.
 *    They fetch the screen's newest picture with `desktop.frame`
 *    ({@link DesktopService.frame}): the link holder's topic keeps it, and the
 *    picture comes over HTTP, outside the socket's budget (POD-7702).
 *
 * Both need the `concertmaster` feature on and the session marked. A desktop
 * only runs for a running session (its row `starting` or `live`): it starts on
 * its machine and ends with it.
 *
 * AN ACTION WHOSE END NOBODY KNOWS (the link dropped after the send, no answer
 * in time) is answered "The action may have happened". A `start`, `stop` or
 * `open` changes state that outlives the ask, so after one of those the service
 * reads the desktop's `status` (a second action, itself sent once) and names
 * the real state in the answer.
 *
 * Nothing here is stored: the desktop's state lives on the daemon, which
 * reports it in every answer and on the `session.desktop` topic.
 *
 * SIGN-INS (POD-7732): the desktop's apps run in the session's person's own
 * desktop home on the machine, with their kept browser profile; each action
 * names that person to the daemon. How many sites they are signed in to on a
 * machine is the machine query `desktop.sign-in-summary`, and clearing them the
 * machine command `desktop.clear-sign-ins` (POD-8075, `sign-ins.ts`).
 */

import { createHash } from 'node:crypto'

import type { MachineId, SessionId, UserId } from '@podium/model'
import {
  DESKTOP_AGENT_ACTIONS,
  DESKTOP_PERSON_ACTIONS,
  type DesktopAction,
  type DesktopActionResult,
  type DesktopActRequest,
  type DesktopFramePicture,
  type DesktopState,
} from '@podium/protocol'
import { isMachineQueryRefused } from '../machine-queries/refusal'
import type { ControlOutcome } from '../machine-queries/service'

/**
 * The key of a member's desktop home on a machine (`<stateDir>/desktop/<key>/`):
 * the member id when it is a safe folder name, else a digest of it. Always
 * made here from the person's own id, never taken from a caller.
 */
export function desktopPersonKey(userId: UserId | string): string {
  return /^[A-Za-z0-9_-]{1,128}$/.test(userId)
    ? userId
    : `m-${createHash('sha256').update(userId).digest('hex').slice(0, 40)}`
}

/** A refusal in a sentence; `kind` is what the caller's transport makes of it. */
export class DesktopRefusal extends Error {
  constructor(
    readonly kind: 'unauthorized' | 'not-found' | 'invalid',
    message: string,
  ) {
    super(message)
  }
}

export interface DesktopLiveSession {
  readonly sessionId: SessionId
  readonly machineId: MachineId
  readonly cwd?: string
  /** The session's person's desktop home key ({@link desktopPersonKey}). */
  readonly person?: string
}

export interface DesktopServiceDeps {
  /** The `concertmaster` feature, read on every call. */
  enabled(): boolean | Promise<boolean>
  isConcertmaster(sessionId: SessionId): Promise<boolean>
  /** The session's row while it runs, or undefined when it is parked, ended or gone. */
  live(sessionId: SessionId): Promise<DesktopLiveSession | undefined>
  /**
   * One action as the live control kind `desktop.act`, sent at most once: the machine's answer
   * or `unknown`. Throws a machine query refusal when nothing was sent (`machine-offline`, …).
   */
  act(
    machineId: MachineId,
    request: DesktopActRequest,
  ): Promise<ControlOutcome<DesktopActionResult>>
  /**
   * The newest picture the session's machine published, while someone watches: the link
   * holder's, through `desktop.frame`. Undefined when it holds none or cannot be asked.
   */
  picture(session: DesktopLiveSession): Promise<DesktopFramePicture | undefined>
}

const AGENT = new Set<string>(DESKTOP_AGENT_ACTIONS)
const PERSON = new Set<string>(DESKTOP_PERSON_ACTIONS)

export const DESKTOP_NOT_ENABLED =
  'Desktop control is part of Concertmaster, which is not enabled on this Podium instance (Settings → Labs → Concertmaster).'
export const DESKTOP_NOT_A_CONCERTMASTER =
  'This session is not a Concertmaster, so it has no desktop. Its person makes it one from the session.'
const NOT_RUNNING = 'The session is not running, so its desktop cannot run.'
const MACHINE_OFFLINE = "The session's machine is offline."
const MACHINE_TOO_OLD = 'Update Podium on this machine to use a desktop.'

/**
 * What an action whose end nobody knows may have done (POD-8123), for the actions that change
 * state outliving the ask: after them the desktop's status is read and named.
 */
const MAY_HAVE: Partial<Record<DesktopAction['kind'], string>> = {
  start: 'The desktop may have started',
  stop: 'The desktop may have stopped',
  open: 'The app may have opened',
}

/** A machine-side failure as the caller reads it: the daemon's sentence, or a plain one. */
export const desktopFailure = (result: DesktopActionResult): string =>
  result.error ?? `The desktop is ${result.desktop.state}.`

export class DesktopService {
  constructor(private readonly deps: DesktopServiceDeps) {}

  private async gate(sessionId: SessionId): Promise<DesktopLiveSession> {
    if (!(await this.deps.enabled())) {
      throw new DesktopRefusal('unauthorized', DESKTOP_NOT_ENABLED)
    }
    if (!(await this.deps.isConcertmaster(sessionId))) {
      throw new DesktopRefusal('unauthorized', DESKTOP_NOT_A_CONCERTMASTER)
    }
    const live = await this.deps.live(sessionId)
    if (!live) throw new DesktopRefusal('not-found', NOT_RUNNING)
    return live
  }

  /**
   * ONE ACTION ON THE MACHINE (POD-8123), sent once. A refusal (nothing was sent) answers its
   * sentence; an end nobody knows answers "The action may have happened", and after a `start`,
   * `stop` or `open` the desktop's status, read with one more action.
   */
  private async run(
    session: DesktopLiveSession,
    action: DesktopAction,
  ): Promise<DesktopActionResult> {
    const outcome = await this.send(session, action)
    if (outcome.status === 'answered') return outcome.answer
    const mayHave = MAY_HAVE[action.kind]
    if (mayHave === undefined) return unknownResult(outcome.message)
    const status = await this.send(session, { kind: 'status' })
    if (status.status === 'answered' && status.answer.ok) {
      const state = status.answer.desktop
      return {
        ok: false,
        error: `${mayHave}; status: ${state.state}${state.reason ? ` (${state.reason})` : ''}.`,
        desktop: state,
      }
    }
    return unknownResult(`${mayHave}; its status could not be read either.`)
  }

  /** `desktop.act` once; a refusal is an answer with its sentence, never a throw. */
  private async send(
    session: DesktopLiveSession,
    action: DesktopAction,
  ): Promise<ControlOutcome<DesktopActionResult>> {
    try {
      return await this.deps.act(session.machineId, {
        sessionId: session.sessionId,
        ...(session.cwd ? { cwd: session.cwd } : {}),
        ...(session.person ? { person: session.person } : {}),
        action,
      })
    } catch (error) {
      if (!isMachineQueryRefused(error)) throw error
      const reason =
        error.reason === 'machine-offline'
          ? MACHINE_OFFLINE
          : error.reason === 'machine-too-old'
            ? MACHINE_TOO_OLD
            : error.message || `The machine refused the action (${error.reason}).`
      const state: DesktopState['state'] =
        error.reason === 'machine-offline' || error.reason === 'machine-too-old'
          ? 'unavailable'
          : 'failed'
      return {
        status: 'answered',
        answer: { ok: false, error: reason, desktop: { state, reason } },
      }
    }
  }

  /** Used by each HTTP/media connection and periodically for held sockets. */
  async authorizeStream(
    sessionId: SessionId,
    mayDrive: (id: SessionId) => Promise<boolean>,
  ): Promise<DesktopLiveSession> {
    if (!(await mayDrive(sessionId))) throw new DesktopRefusal('not-found', 'unknown session')
    return await this.gate(sessionId)
  }

  async stream(
    sessionId: SessionId,
    action: Extract<
      DesktopAction,
      { kind: 'stream-http' | 'stream-connect' | 'stream-disconnect' }
    >,
    mayDrive: (id: SessionId) => Promise<boolean>,
  ): Promise<DesktopActionResult> {
    return await this.run(await this.authorizeStream(sessionId, mayDrive), action)
  }

  /** The agent's action on its own session's desktop. */
  async agent(actor: SessionId, action: DesktopAction): Promise<DesktopActionResult> {
    if (!AGENT.has(action.kind)) {
      throw new DesktopRefusal(
        'unauthorized',
        `\`${action.kind}\` is for your person, not for you.`,
      )
    }
    return await this.run(await this.gate(actor), action)
  }

  /**
   * The person's action on a session. `mayDrive` is the caller's own gate
   * (`mayReachSession` for their capability): only the session's human passes.
   */
  async person(
    sessionId: SessionId,
    action: DesktopAction,
    mayDrive: (sessionId: SessionId) => Promise<boolean>,
  ): Promise<DesktopActionResult> {
    if (!PERSON.has(action.kind)) {
      throw new DesktopRefusal('unauthorized', `\`${action.kind}\` is for the agent.`)
    }
    if (!(await mayDrive(sessionId))) {
      throw new DesktopRefusal('not-found', 'unknown session')
    }
    return await this.run(await this.gate(sessionId), action)
  }

  /**
   * The newest picture of the session's screen, for its person: the one the
   * `session.desktop` topic they hold names, or a newer one. Undefined when
   * there is none yet (the desktop is not live, or nobody watches it). Read
   * from the copy the process holding the machine's link keeps (`desktop.frame`,
   * POD-8123); nothing goes to the machine.
   */
  async frame(
    sessionId: SessionId,
    mayDrive: (sessionId: SessionId) => Promise<boolean>,
  ): Promise<DesktopFramePicture | undefined> {
    if (!(await mayDrive(sessionId))) {
      throw new DesktopRefusal('not-found', 'unknown session')
    }
    return await this.deps.picture(await this.gate(sessionId))
  }

  /**
   * The mark was cleared: the session is no longer a Concertmaster, so its
   * desktop stops. Best effort; the session's end stops it anyway.
   */
  async markCleared(sessionId: SessionId): Promise<void> {
    const live = await this.deps.live(sessionId)
    if (!live) return
    await this.send(live, { kind: 'stop' })
  }
}

/** An action whose end nobody knows: its sentence, and no state to show but that. */
function unknownResult(message: string): DesktopActionResult {
  return { ok: false, error: message, desktop: { state: 'failed', reason: message } }
}
