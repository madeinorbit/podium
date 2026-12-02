/**
 * A CONCERTMASTER'S DESKTOP, ON THE SERVER (POD-7526).
 *
 * The daemon on the session's machine runs the desktop
 * (`apps/daemon/src/desktop/`); this service decides who may act on it and
 * routes each action there.
 *
 *  - THE AGENT (`podium desktop …` through the relay) acts on ITS OWN session's
 *    desktop: the session behind the capability, never one named in the input.
 *    It may look, point, type and open apps; it may not take over.
 *  - THE PERSON (the Concertmaster tab, tRPC) acts on a session only they may
 *    drive (`mayReachSession`: the session's own human; anyone else, an admin
 *    included, is answered as for an unknown session). They may start and stop
 *    it, take over and hand back, and send input while they have taken over.
 *    They fetch the screen's newest picture with `desktop.frame`
 *    ({@link DesktopService.frame}): the topic says which picture is newest,
 *    and the picture comes over HTTP, outside the socket's budget (POD-7702).
 *
 * Both need the `concertmaster` feature on and the session marked. A desktop
 * only runs for a live session: it starts on its machine and ends with it.
 *
 * Nothing here is stored: the desktop's state lives on the daemon, which
 * reports it in every answer and on the `session.desktop` topic.
 */

import type { MachineId, SessionId } from '@podium/model'
import {
  DESKTOP_AGENT_ACTIONS,
  DESKTOP_PERSON_ACTIONS,
  type DesktopAction,
  type DesktopActionResult,
  type DesktopFramePicture,
} from '@podium/protocol'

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
}

export interface DesktopServiceDeps {
  /** The `concertmaster` feature, read on every call. */
  enabled(): boolean | Promise<boolean>
  isConcertmaster(sessionId: SessionId): Promise<boolean>
  /** The running session, or undefined when it is parked or gone. */
  live(sessionId: SessionId): DesktopLiveSession | undefined
  /** The routed action (DaemonRpcService.desktop). */
  run(session: DesktopLiveSession, action: DesktopAction): Promise<DesktopActionResult>
  /** Whether the machine's daemon runs desktops. */
  supports(machineId: MachineId): boolean
  supportsStream?(machineId: MachineId): boolean
  /** The newest picture the session's machine published, while someone watches. */
  picture(sessionId: SessionId): DesktopFramePicture | undefined
}

const AGENT = new Set<string>(DESKTOP_AGENT_ACTIONS)
const PERSON = new Set<string>(DESKTOP_PERSON_ACTIONS)

export const DESKTOP_NOT_ENABLED =
  'Desktop control is part of Concertmaster, which is not enabled on this Podium instance (Settings → Labs → Concertmaster).'
export const DESKTOP_NOT_A_CONCERTMASTER =
  'This session is not a Concertmaster, so it has no desktop. Its person makes it one from the session.'
const NOT_RUNNING = 'The session is not running, so its desktop cannot run.'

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
    const live = this.deps.live(sessionId)
    if (!live) throw new DesktopRefusal('not-found', NOT_RUNNING)
    return live
  }

  /** Used by each HTTP/media connection and periodically for held sockets. */
  async authorizeStream(
    sessionId: SessionId,
    mayDrive: (id: SessionId) => Promise<boolean>,
  ): Promise<DesktopLiveSession> {
    if (!(await mayDrive(sessionId))) throw new DesktopRefusal('not-found', 'unknown session')
    const session = await this.gate(sessionId)
    if (!this.deps.supportsStream?.(session.machineId))
      throw new DesktopRefusal('invalid', 'Update this machine to use enhanced streaming.')
    return session
  }

  async stream(
    sessionId: SessionId,
    action: Extract<
      DesktopAction,
      { kind: 'stream-http' | 'stream-connect' | 'stream-disconnect' }
    >,
    mayDrive: (id: SessionId) => Promise<boolean>,
  ): Promise<DesktopActionResult> {
    return await this.deps.run(await this.authorizeStream(sessionId, mayDrive), action)
  }

  /** The agent's action on its own session's desktop. */
  async agent(actor: SessionId, action: DesktopAction): Promise<DesktopActionResult> {
    if (!AGENT.has(action.kind)) {
      throw new DesktopRefusal(
        'unauthorized',
        `\`${action.kind}\` is for your person, not for you.`,
      )
    }
    return await this.deps.run(await this.gate(actor), action)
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
    return await this.deps.run(await this.gate(sessionId), action)
  }

  /**
   * The newest picture of the session's screen, for its person: the one the
   * `session.desktop` topic they hold names, or a newer one. Undefined when
   * there is none yet (the desktop is not live, or nobody watches it). Read
   * from the server's copy; nothing goes to the machine.
   */
  async frame(
    sessionId: SessionId,
    mayDrive: (sessionId: SessionId) => Promise<boolean>,
  ): Promise<DesktopFramePicture | undefined> {
    if (!(await mayDrive(sessionId))) {
      throw new DesktopRefusal('not-found', 'unknown session')
    }
    await this.gate(sessionId)
    return this.deps.picture(sessionId)
  }

  /**
   * The mark was cleared: the session is no longer a Concertmaster, so its
   * desktop stops. Best effort; the session's end stops it anyway.
   */
  async markCleared(sessionId: SessionId): Promise<void> {
    const live = this.deps.live(sessionId)
    if (!live || !this.deps.supports(live.machineId)) return
    await this.deps.run(live, { kind: 'stop' })
  }
}
