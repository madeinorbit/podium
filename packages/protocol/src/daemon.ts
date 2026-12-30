/**
 * Daemon-only wire surface.
 *
 * The browser speaks ClientMessage and ServerMessage. ControlMessage
 * and DaemonMessage live on the server-to-daemon socket and
 * must not enter the common protocol barrel: their eager Zod schemas otherwise
 * become part of every browser bundle that imports @podium/protocol.
 */

export * from './messages/chat-history'
export * from './messages/control'
export * from './messages/daemon'
export {
  encodeDaemonMessage,
  parseControlMessage,
  parseDaemonMessage,
} from './messages/daemon-codec'
export * from './messages/fleet-logs'
export * from './messages/git-credential'
export * from './messages/git-watch'
export * from './messages/hibernation'
export * from './messages/machine-command-files'
export * from './messages/machine-commands'
export * from './messages/machine-report-bodies'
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
export * from './messages/transcript-copies'
