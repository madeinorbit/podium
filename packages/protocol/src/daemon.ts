/**
 * Daemon-only wire surface.
 *
 * The browser speaks ClientMessage and ServerMessage. ControlMessage,
 * DaemonMessage, and shipping effects live on the server-to-daemon socket and
 * must not enter the common protocol barrel: their eager Zod schemas otherwise
 * become part of every browser bundle that imports @podium/protocol.
 */

import type { ClientMessage } from './messages/client'
import { ControlMessage } from './messages/control'
import { DaemonMessage } from './messages/daemon'
import type { DaemonHandshake, DaemonHandshakeReply } from './messages/daemon-handshake'
import { interactionWireReplacer } from './messages/interaction-label'
import type { ServerMessage } from './messages/server'

export * from './messages/control'
export * from './messages/daemon'
export * from './messages/fleet-logs'
export * from './messages/git-watch'
export * from './messages/hibernation'
export {
  equalMachineQuota,
  MACHINE_DIAGNOSTIC_REPORT_MAX_BYTES,
  MACHINE_QUOTA_MIN_GAP_MS,
  MachineDiagnosticReport,
  MachineHarnessVersionReport,
  MachineQuotaHistoryReport,
  MachineQuotaReport,
  machineDiagnosticKey,
} from './messages/host'
export * from './messages/machine-command-files'
export * from './messages/machine-commands'
export * from './messages/machine-reports'
export * from './messages/machine-sessions-held'
export * from './messages/machine-settings'
export * from './messages/repository-checkouts'
export * from './messages/runtime'
export * from './messages/session-activity'
export * from './messages/session-agent-state'
export * from './messages/session-auth'
export * from './messages/session-cwd'
export * from './messages/session-facts'
export * from './messages/session-run'
export * from './messages/session-title'
export * from './messages/shipping'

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
