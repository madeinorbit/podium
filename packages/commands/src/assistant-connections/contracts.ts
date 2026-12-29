/**
 * ASSISTANT CONNECTIONS: `assistantConnections.update · revoke` (POD-9275), and
 * `setAlerts · testAlerts` (POD-9406): where Podium tells the assistant about its tasks.
 *
 * A connection is one member's link to one outside assistant (ChatGPT, Claude,
 * Grok): ADR 9's delegation record, matrix row `delegation-record`. The member
 * manages it from Settings → Assistants: which repos its tasks may be filed in,
 * whether it sees the member's
 * tasks or only its own, which agent profile its tasks start with, what it remembers to run them
 * with (POD-9405), the pause and the kill switch.
 *
 * The rows are the member's OWN. The input names a connection id and never a
 * member: the handler asks the service as the authenticated caller, and the
 * service refuses another member's connection exactly as it refuses an unknown
 * id, so an outsider learns nothing from the error.
 *
 * PEOPLE ONLY. An agent session acting for the member is refused, like the
 * agent-profile writes (POD-6107 D4): widening what an assistant may reach is
 * the person's decision, never something an agent does on their behalf.
 *
 * The read (`list`) is a query table on the server, not a contract: a
 * visibility class describes what a command WRITES.
 */

import { AssistantConnectionIdField, RepoIdField } from '@podium/model'
import { z } from 'zod'
import type {
  AttributionPolicy,
  CommandContract,
  CreationOwnership,
  DeliveryPolicy,
  ErrorConsistency,
  RedactionPolicy,
  TransportTag,
} from '../contract'

const SERVED_ON: readonly TransportTag[] = ['trpc']

/** A connection id, bounded before its shape is checked. */
const ConnectionId = z.string().max(64).pipe(AssistantConnectionIdField)

/** One remembered choice: an id the `choices` query lists, or its name; `null` forgets it. */
const Remembered = z.string().trim().min(1).max(200).nullable().optional()

export const assistantConnectionUpdateInput = z.object({
  id: ConnectionId,
  /**
   * What the person calls it, shown wherever the assistant is named; `null` or blank = the name
   * it registered with. Omit to keep it.
   */
  name: z.string().max(100).nullable().optional(),
  /**
   * The repo allowlist, by repository id; `null` = every repo of the workspace. Omit to keep
   * it. Ids and not paths: one repository has a different path on each machine.
   */
  repos: z.array(RepoIdField).max(500).nullable().optional(),
  /** An agent profile id or name; `null` = the member's default. Omit to keep it. */
  agentProfile: z.string().trim().min(1).max(100).nullable().optional(),
  /**
   * What its tasks run with unless something else is named, each choice by itself: `null` forgets
   * it, an absent one is kept. `null` for the whole = forget everything. Omit to keep it.
   */
  defaults: z
    .object({ machine: Remembered, agent: Remembered, model: Remembered, effort: Remembered })
    .nullable()
    .optional(),
  /** Whether it sees and steers all its person's tasks, or only those it started. Omit to keep it. */
  allTasks: z.boolean().optional(),
  /** Paused, the assistant is refused until it is resumed; its sign-in stays. Omit to keep it. */
  paused: z.boolean().optional(),
})

export const assistantConnectionRevokeInput = z.object({ id: ConnectionId })

export const assistantConnectionSetAlertsInput = z.object({
  id: ConnectionId,
  /** Where alerts are POSTed (`https`); `null` = forget the address and the key. Omit to keep it. */
  url: z.string().max(2_000).nullable().optional(),
  /** The key sent with them, write-only; `null` = none. Omit to keep it. */
  key: z.string().max(5_000).nullable().optional(),
  on: z.boolean().optional(),
})

export const assistantConnectionTestAlertsInput = z.object({ id: ConnectionId })

const POLICY_RATIONALE =
  'A member edits their OWN connection. `resource: "none"`: the row is keyed by its member, the ' +
  'service compares that member with the caller and refuses anything else as unknown, so there is ' +
  'no shared entity to gate and nothing to grant (the matrix row says a delegation record is not ' +
  'grantable). Role floor `member`: every member may connect an assistant. No machineVerb: changing ' +
  'the policy places no work on a machine; a task the assistant starts is checked when it spawns. ' +
  'People only: an agent session is refused, so an agent cannot widen an assistant’s reach.'

const CONFLICT_RULE =
  'ROW.delegationRecord declared rule; one member edits their own connection online, and the later Authority commit wins outright'

const DELIVERY: DeliveryPolicy = {
  class: 'online-only',
  outboxReconciliation:
    'NEVER queued. The policy is read live on every assistant call, so a queued edit would leave ' +
    'the person believing a repo was removed, or a connection revoked, while the assistant kept ' +
    'working. Offline, the screen says so and the person runs it again.',
  applyTimeReauthorization:
    'Applied inline on an authenticated call: the connection is read and its member compared with ' +
    'the caller at that moment, and there is no enqueue/drain gap to re-authorize across.',
}

const REDACTION: RedactionPolicy = {
  reviewed: true,
  inputPaths: [],
  outputPaths: [],
  note:
    'Nothing redacted. The input is a connection id, a name, repository ids, a profile name, the remembered machine, agent, model and effort, and two flags; the output is ' +
    'the connection row (names, policy, dates). No token or credential is stored on ' +
    'the row, so none can be returned.',
}

const KEY_REDACTION: RedactionPolicy = {
  reviewed: true,
  inputPaths: ['key'],
  outputPaths: [],
  note:
    '`key` is the credential of the assistant’s webhook and is redacted from every log and audit ' +
    'record. The result says only that a key is stored.',
}

const OWNERSHIP: CreationOwnership = {
  creates: [],
  note:
    'Mints nothing. The connection is created at consent (the service’s `connect`); these commands ' +
    'change the policy of an existing one or end it. A revoke keeps the row and the tasks, and the ' +
    'next consent makes a new connection.',
}

const ATTRIBUTION: AttributionPolicy = {
  actor: 'from-capability',
  onBehalfOf: 'from-delegation',
  wirePlacement: 'separate-field',
  reservedWireKeys: ['actor', 'onBehalfOf'],
  rationale:
    'Both halves from the transport principal, never from the payload. The input has no member ' +
    'field, so naming someone else’s connection is a lookup the service refuses, not a field to check.',
}

const ERRORS: ErrorConsistency = {
  callerSuppliedTargetId: true,
  invisibleFailsAs: 'nonexistent',
  distinguishesUnauthorizedFromUnreachable: false,
  note:
    'Another member’s connection fails exactly as an unknown id ("unknown assistant connection"), ' +
    'so the error cannot tell an outsider that the id exists.',
}

export const assistantConnectionUpdateContract = {
  name: 'assistantConnections.update',
  version: 1,
  visibility: 'personal',
  input: assistantConnectionUpdateInput,
  policy: {
    action: 'write',
    roleFloor: 'member',
    resource: 'none',
    confirmation: 'none',
    rationale: POLICY_RATIONALE,
  },
  exposure: SERVED_ON,
  delivery: DELIVERY,
  redaction: REDACTION,
  ownership: OWNERSHIP,
  attribution: ATTRIBUTION,
  errorConsistency: ERRORS,
  conflict: 'cmd',
  conflictRule: CONFLICT_RULE,
} as const satisfies CommandContract<typeof assistantConnectionUpdateInput>

export const assistantConnectionRevokeContract = {
  name: 'assistantConnections.revoke',
  version: 1,
  visibility: 'personal',
  input: assistantConnectionRevokeInput,
  policy: {
    action: 'manage',
    roleFloor: 'member',
    resource: 'none',
    confirmation: 'confirm',
    rationale:
      `${POLICY_RATIONALE} A revoke is \`manage\` and confirmed: the assistant is refused from its ` +
      'next call and cannot be resumed; connecting again makes a new connection.',
  },
  exposure: SERVED_ON,
  delivery: DELIVERY,
  redaction: REDACTION,
  ownership: OWNERSHIP,
  attribution: ATTRIBUTION,
  errorConsistency: ERRORS,
  conflict: 'cmd',
  conflictRule: CONFLICT_RULE,
} as const satisfies CommandContract<typeof assistantConnectionRevokeInput>

export const assistantConnectionSetAlertsContract = {
  ...assistantConnectionUpdateContract,
  name: 'assistantConnections.setAlerts',
  input: assistantConnectionSetAlertsInput,
  redaction: KEY_REDACTION,
} as const satisfies CommandContract<typeof assistantConnectionSetAlertsInput>

export const assistantConnectionTestAlertsContract = {
  ...assistantConnectionUpdateContract,
  name: 'assistantConnections.testAlerts',
  input: assistantConnectionTestAlertsInput,
} as const satisfies CommandContract<typeof assistantConnectionTestAlertsInput>

export const ASSISTANT_CONNECTION_CONTRACTS = {
  update: assistantConnectionUpdateContract,
  revoke: assistantConnectionRevokeContract,
  setAlerts: assistantConnectionSetAlertsContract,
  testAlerts: assistantConnectionTestAlertsContract,
} as const

export type AssistantConnectionContractName = keyof typeof ASSISTANT_CONNECTION_CONTRACTS

export const ASSISTANT_CONNECTION_CONTRACT_NAMES = Object.keys(
  ASSISTANT_CONNECTION_CONTRACTS,
).sort() as AssistantConnectionContractName[]
