import type { ClientMessage } from './client'
import { ControlMessage } from './control'
import { DaemonMessage } from './daemon'
import type { DaemonHandshake, DaemonHandshakeReply } from './daemon-handshake'
import { interactionWireReplacer } from './interaction-label'
import type { ServerMessage } from './server'

type DaemonWireMessage =
  | ClientMessage
  | ServerMessage
  | ControlMessage
  | DaemonMessage
  | DaemonHandshake
  | DaemonHandshakeReply

/** Serialize a daemon-plane frame without routing its schemas through the
 * browser/common codec. */
export function encodeDaemonMessage(message: DaemonWireMessage): string {
  return JSON.stringify(message, interactionWireReplacer)
}

export function parseDaemonMessage(raw: string): DaemonMessage {
  return DaemonMessage.parse(JSON.parse(raw))
}

export function parseControlMessage(raw: string): ControlMessage {
  return ControlMessage.parse(JSON.parse(raw))
}
