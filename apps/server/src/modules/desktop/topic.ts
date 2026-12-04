/**
 * THE `session.desktop` TOPIC'S PRODUCER (POD-7526).
 *
 * Who may watch is the topic's `session` visibility: the session's own person.
 * While anyone watches, the live session's machine samples its desktop and
 * publishes state and frames; this producer turns the subscriber count into
 * `topicWatch on|off` to that machine, and keeps the newest value while held,
 * so a second viewer starts from the current screen instead of a blank one.
 *
 * Only live readings, only while held: dropped on the last unsubscribe.
 *
 * THE PICTURE STAYS HERE (POD-7702). The daemon publishes the screen as a PNG;
 * viewers get the state and the picture's number only, a few hundred bytes that
 * always fit the socket's lossy budget, and fetch the picture with
 * `desktop.frame` ({@link DesktopTopic.frame}), one at a time. A real screen is
 * several times that budget, and when the picture rode the topic every value was
 * refused: the screen froze and the topic was closed after its retries.
 */

import type { MachineId } from '@podium/model'
import {
  type DesktopFramePicture,
  type DesktopTopicPayload,
  type DesktopTopicPublish,
  type TopicWatchMessage,
  topicKey,
} from '@podium/protocol'
import type { TopicProducer } from '../../gateway/topic-routing'

export interface DesktopTopicDeps {
  /** The live session's machine; undefined when it is parked or gone. */
  machineOf(sessionId: string): MachineId | undefined
  /** Whether that machine's daemon is connected. */
  online(machineId: MachineId): boolean
  /** Whether that machine's daemon runs desktops. */
  supports(machineId: MachineId): boolean
  send(machineId: MachineId, frame: TopicWatchMessage): void
  publish(sessionId: string, value: DesktopTopicPayload): void
}

interface Held {
  machineId?: MachineId
  value?: DesktopTopicPayload
  /** The newest picture, while the desktop is live. */
  picture?: DesktopFramePicture
}

/** A publish as viewers get it: the picture's number, never the picture. */
export function viewerValue(value: DesktopTopicPublish): DesktopTopicPayload {
  if (!value.frame) return value
  const { png: _png, ...frame } = value.frame
  return { ...value, frame }
}

export const DESKTOP_NOT_RUNNING: DesktopTopicPayload = {
  state: 'unavailable',
  reason: 'The session is not running, so its desktop cannot run.',
}
export const DESKTOP_MACHINE_OFFLINE: DesktopTopicPayload = {
  state: 'unavailable',
  reason: "The session's machine is offline.",
}
export const DESKTOP_NEEDS_UPDATE: DesktopTopicPayload = {
  state: 'unavailable',
  reason: 'Update Podium on this machine to use a desktop.',
}

export class DesktopTopic implements TopicProducer {
  private readonly held = new Map<string, Held>()

  constructor(private readonly deps: DesktopTopicDeps) {}

  machineOf(id: string): MachineId | undefined {
    return this.held.get(id)?.machineId ?? this.deps.machineOf(id)
  }

  start(id: string): void {
    const machineId = this.deps.machineOf(id)
    if (machineId === undefined) {
      this.held.set(id, { value: DESKTOP_NOT_RUNNING })
      this.deps.publish(id, DESKTOP_NOT_RUNNING)
      return
    }
    if (!this.deps.online(machineId) || !this.deps.supports(machineId)) {
      // Held with its machine, so the machine's return re-starts it.
      const value = this.deps.online(machineId) ? DESKTOP_NEEDS_UPDATE : DESKTOP_MACHINE_OFFLINE
      this.held.set(id, { machineId, value })
      this.deps.publish(id, value)
      return
    }
    // A reattach re-starts a held key: keep the value the viewers already have.
    const previous = this.held.get(id)
    this.held.set(id, {
      machineId,
      ...(previous?.value ? { value: previous.value } : {}),
      ...(previous?.picture ? { picture: previous.picture } : {}),
    })
    this.deps.send(machineId, {
      type: 'topicWatch',
      key: topicKey('session.desktop', id),
      on: true,
    })
  }

  stop(id: string): void {
    const held = this.held.get(id)
    this.held.delete(id)
    if (held?.machineId && this.deps.supports(held.machineId)) {
      this.deps.send(held.machineId, {
        type: 'topicWatch',
        key: topicKey('session.desktop', id),
        on: false,
      })
    }
  }

  snapshot(id: string): DesktopTopicPayload | undefined {
    return this.held.get(id)?.value
  }

  /**
   * The newest picture of a watched desktop, for `desktop.frame`; undefined
   * when nobody watches it or it shows none. Only a held key has one, and the
   * viewer that asks holds it.
   */
  frame(id: string): DesktopFramePicture | undefined {
    return this.held.get(id)?.picture
  }

  /** The machine's publish, already checked against the key's machine by the ingress. */
  receive(id: string, value: DesktopTopicPublish): void {
    const held = this.held.get(id)
    if (!held) return
    if (value.frame) held.picture = value.frame
    else delete held.picture
    held.value = viewerValue(value)
    this.deps.publish(id, held.value)
  }
}
