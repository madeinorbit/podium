/**
 * Browser/common wire messages, split by domain (issue #194). The daemon-plane
 * unions and shipping effects are exported only by `@podium/protocol/daemon`
 * so their runtime schemas never enter the browser graph through this barrel.
 */

export * from './approvals'
export * from './browser-open'
export * from './client'
export * from './codec'
export * from './codex'
export * from './conversation'
export * from './credentials'
export * from './daemon-handshake'
export * from './desktop'
export * from './discovery'
export * from './dispatch'
export * from './feed'
export * from './files'
export * from './github'
export * from './handoff'
export * from './harness'
export * from './headless'
export * from './homes'
export * from './host'
export * from './installs'
export {
  interactionLabelForWire,
  interactionsForWire,
  interactionWireReplacer,
} from './interaction-label'
export * from './inventory'
export * from './issues'
export * from './local-link'
export * from './logs'
export * from './machine-queries'
export * from './message-class'
export * from './oauth-loopback'
export * from './posture'
export * from './runtime-interactions'
export * from './runtime-state'
export * from './search'
export * from './server'
export * from './server-transfer'
export * from './session-access'
export * from './sync'
export * from './sync-submit'
export * from './sync-submit-client'
export * from './terminal'
export * from './transcript'
export * from './uninstall'
export * from './update'
export * from './workflows'
export * from './workspace'
