/**
 * The covered surface of the golden wire fixtures (POD-360).
 *
 * Families are the protocol's module split PLUS @podium/model's barrel,
 *
 * The `ids` family is GONE as of POD-361, and that is a relocation, not a
 * coverage loss: the brands and the two composite-key helpers moved to
 * @podium/model, so every schema `ids.json` pinned now appears in the `model`
 * family — asserted case-by-case in the POD-361 handoff before the golden was
 * regenerated (docs/rearch-branded-id-flip.md §9), because a regeneration is
 * exactly what would otherwise let a deletion pass as a move.
 *
 * so "every message family" is a mechanical fact rather than a list someone has to
 * remember to extend: each module contributes EVERY zod schema it exports.
 *
 * The `model` family exists because POD-300 moved 67 entity schemas out of protocol
 * into @podium/model. This registry REFLECTS over export surfaces, so without them
 * the relocation would have silently dropped those schemas' byte pin and the suite
 * would have gone green on reduced coverage — a relocation read as a deletion,
 * which is the exact failure class the deletion audit exists to catch. Coverage
 * follows the schemas to their new home instead. protocol -> model is a legal
 * dependency direction after POD-300. Add a message type, and its
 * fixture appears the next time the golden is regenerated — and CI fails until
 * someone regenerates it and looks at the diff. That is the point.
 */

import * as model from '@podium/model'
import { z } from 'zod'
import * as binaryEnvelope from '../binary-envelope'
import * as housekeeping from '../housekeeping'
import * as approvals from '../messages/approvals'
import * as browserOpen from '../messages/browser-open'
import * as chatHistory from '../messages/chat-history'
import * as client from '../messages/client'
import * as codex from '../messages/codex'
import * as control from '../messages/control'
import * as conversation from '../messages/conversation'
import * as credentials from '../messages/credentials'
import * as daemon from '../messages/daemon'
import * as daemonHandshake from '../messages/daemon-handshake'
import * as desktop from '../messages/desktop'
import * as discovery from '../messages/discovery'
import * as dispatch from '../messages/dispatch'
import * as feed from '../messages/feed'
import * as files from '../messages/files'
import * as fleetLogs from '../messages/fleet-logs'
import * as gitCredential from '../messages/git-credential'
import * as gitWatch from '../messages/git-watch'
import * as github from '../messages/github'
import * as handoff from '../messages/handoff'
import * as harness from '../messages/harness'
import * as hibernation from '../messages/hibernation'
import * as homes from '../messages/homes'
import * as host from '../messages/host'
import * as installs from '../messages/installs'
import * as inventory from '../messages/inventory'
import * as issues from '../messages/issues'
import * as localLink from '../messages/local-link'
import * as logs from '../messages/logs'
import * as machineCommandFiles from '../messages/machine-command-files'
import * as machineCommands from '../messages/machine-commands'
import * as machineQueries from '../messages/machine-queries'
import * as machineReports from '../messages/machine-reports'
import * as machineSessionsHeld from '../messages/machine-sessions-held'
import * as machineSettings from '../messages/machine-settings'
import * as messageClass from '../messages/message-class'
import * as oauthLoopback from '../messages/oauth-loopback'
import * as posture from '../messages/posture'
import * as runtime from '../messages/runtime'
import * as runtimeState from '../messages/runtime-state'
import * as search from '../messages/search'
import * as server from '../messages/server'
import * as serverTransfer from '../messages/server-transfer'
import * as sessionAccess from '../messages/session-access'
import * as sessionActivity from '../messages/session-activity'
import * as sessionAgentState from '../messages/session-agent-state'
import * as sessionAuth from '../messages/session-auth'
import * as sessionCwd from '../messages/session-cwd'
import * as sessionFacts from '../messages/session-facts'
import * as sessionRun from '../messages/session-run'
import * as sessionTitle from '../messages/session-title'
import * as sync from '../messages/sync'
import * as terminal from '../messages/terminal'
import * as transcript from '../messages/transcript'
import * as transcriptCopies from '../messages/transcript-copies'
import * as uninstall from '../messages/uninstall'
import * as update from '../messages/update'
import * as workflows from '../messages/workflows'
import * as workspace from '../messages/workspace'
import * as perf from '../perf'
import * as activityFeed from '../planes/activity-feed'
import * as presenceRooms from '../planes/presence-rooms'
import * as topics from '../planes/topics'
import * as terminalInput from '../terminal-input'

/** One fixture family == one protocol module. The name is the golden filename. */
const MODULES: ReadonlyArray<readonly [family: string, module: Record<string, unknown>]> = [
  // The activity feed of running sessions (POD-8049): its frames and entry.
  ['activity-feed', activityFeed],
  ['approvals', approvals],
  ['model', model],
  ['binary-envelope', binaryEnvelope],
  ['terminal-input', terminalInput],
  ['browser-open', browserOpen],
  ['desktop', desktop],
  ['client', client],
  ['chat-history', chatHistory],
  ['codex', codex],
  ['control', control],
  ['credentials', credentials],
  ['daemon', daemon],
  ['daemon-handshake', daemonHandshake],
  ['discovery', discovery],
  ['dispatch', dispatch],
  ['feed', feed],
  ['files', files],
  ['fleet-logs', fleetLogs],
  // Git in a cloud sandbox (POD-9341): the two server calls, their answers and the setting.
  ['git-credential', gitCredential],
  ['github', github],
  // Git watching on the daemon (POD-7677): the setting value, the tip report and the probe query.
  ['git-watch', gitWatch],
  // Hibernation decided on the daemon (POD-7681): the two setting values and the park reasons.
  ['hibernation', hibernation],
  // Whether a machine copies chats up (POD-9520): the setting value.
  ['transcript-copies', transcriptCopies],
  ['handoff', handoff],
  ['harness', harness],
  ['homes', homes],
  ['installs', installs],
  ['conversation', conversation],
  ['host', host],
  ['inventory', inventory],
  ['issues', issues],
  ['local-link', localLink],
  ['logs', logs],
  // Settings held by the daemon (POD-7689): arms of ControlMessage and DaemonMessage.
  ['machine-settings', machineSettings],
  // Machine commands (POD-7688): arms of ControlMessage and DaemonMessage.
  ['machine-commands', machineCommands],
  ['machine-command-files', machineCommandFiles],
  // Machine queries (POD-8022): the two generic frames of every kind, and the kinds' shapes.
  ['machine-queries', machineQueries],
  // Machine reports (POD-7725): arms of ControlMessage and DaemonMessage, and the report bodies.
  ['machine-reports', machineReports],
  ['machine-sessions-held', machineSessionsHeld],
  ['housekeeping', housekeeping],
  ['message-class', messageClass],
  ['oauth-loopback', oauthLoopback],
  ['perf', perf],
  // Session posture (POD-6858): wire data only until a frame carries it.
  ['posture', posture],
  ['presence-rooms', presenceRooms],
  // The Agent Runtime contract's wire family (POD-1761 W1), registered by
  // POD-2021 — the item that folded its frames into the peer unions, which is
  // what made an uncovered arm a failure rather than a declaration.
  ['runtime', runtime],
  ['runtime-state', runtimeState],
  // The agent state the daemon owns (POD-7682): arms of DaemonMessage.
  ['session-agent-state', sessionAgentState],
  // The terminal activity the daemon keeps (POD-7679): a machine report body.
  ['session-activity', sessionActivity],
  ['session-title', sessionTitle],
  // A session's model, mode and colour (POD-8002): machine report bodies.
  ['session-facts', sessionFacts],
  ['search', search],
  ['server', server],
  ['server-transfer', serverTransfer],
  ['session-access', sessionAccess],
  ['session-auth', sessionAuth],
  // The folder a session works in (POD-8004): a machine report body.
  ['session-cwd', sessionCwd],
  ['session-run', sessionRun],
  ['sync', sync],
  ['terminal', terminal],
  // Topics on the stream plane (ADR 7 Am.2 D23, POD-5800): their frames are arms of
  // ClientMessage, ServerMessage, DaemonMessage and ControlMessage.
  ['topics', topics],
  ['transcript', transcript],
  // Uninstalling Podium from a machine (managed installs §12 item 14).
  ['uninstall', uninstall],
  ['update', update],
  ['workflows', workflows],
  ['workspace', workspace],
]

/**
 * The aggregate transport unions. Every arm of each is a schema exported in its
 * own right, so sampling the union by arm index would duplicate 40+ large cases
 * to cover 8 of them. Instead they are excluded here and the fixture test
 * asserts, arm by arm, that each member IS covered — which is a stronger
 * completeness claim than sampling would have been.
 */
export const AGGREGATE_UNIONS: ReadonlyArray<readonly [name: string, schema: z.ZodTypeAny]> = [
  ['ClientMessage', client.ClientMessage],
  ['ServerMessage', server.ServerMessage],
  ['DaemonMessage', daemon.DaemonMessage],
  ['ControlMessage', control.ControlMessage],
  ['DaemonHandshake', daemonHandshake.DaemonHandshake],
  ['DaemonHandshakeReply', daemonHandshake.DaemonHandshakeReply],
]

const AGGREGATE_NAMES = new Set(AGGREGATE_UNIONS.map(([name]) => name))

export interface CoveredSchema {
  family: string
  name: string
  schema: z.ZodTypeAny
}

const isSchema = (value: unknown): value is z.ZodTypeAny => value instanceof z.ZodType

/**
 * Every zod schema the protocol package exports, grouped by module.
 *
 * A schema re-exported under a second name in the same module (zod's
 * `export const X` + `export type X` pattern produces one value) is listed
 * once per NAME it is exported as; that is deliberate — the name is part of
 * the wire contract's public surface.
 */
export const coveredSchemas = (): CoveredSchema[] => {
  const out: CoveredSchema[] = []
  for (const [family, module] of MODULES) {
    for (const [name, value] of Object.entries(module)) {
      if (!isSchema(value)) continue
      if (AGGREGATE_NAMES.has(name)) continue
      out.push({ family, name, schema: value })
    }
  }
  // Stable order: golden files must not reshuffle because a bundler changed
  // export enumeration order.
  return out.sort((a, b) => a.family.localeCompare(b.family) || a.name.localeCompare(b.name))
}

/** Families in golden-file order. */
export const families = (): string[] => [...new Set(coveredSchemas().map((s) => s.family))].sort()
