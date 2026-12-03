import type { EventName } from '../modules/bus'

/**
 * Operational contract for one semantically asynchronous application reaction.
 *
 * This is deliberately data, not prose hidden beside a subscriber. New reactions
 * must choose every reliability and identity property before they can be added to
 * the registry. `assertReactionRegistryTotal` repeats the check at runtime so
 * generated/JSON definitions cannot bypass TypeScript's totality.
 */
export type ReactionPrincipal =
  | {
      class: 'system'
      actor: 'system'
      /** System work inherits the visibility of the entity it maintains. */
      writeScope: 'acted-on-entity'
    }
  | {
      class: 'delegated'
      /** Persist and resolve this reference; never persist an effective capability. */
      delegation: 'live-reference'
      reauthorizeAtApply: true
    }

export type ReactionReplay =
  | { mode: 'none'; reason: string }
  | {
      mode: 'startup-reconcile'
      sourceOfTruth: string
      /** Durable replay must resolve the principal/delegation again at apply time. */
      reauthorizeAtApply: true
    }

export interface ReactionDefinition {
  id: string
  description: string
  trigger: EventName | 'startup' | 'janitor.tick' | 'daemon.discovery' | 'mirror.bytes'
  durability: 'in-memory' | 'durable'
  replay: ReactionReplay
  idempotency: {
    key: string
    duplicatePolicy: 'coalesce' | 'deduplicate' | 'safe-repeat' | 'best-effort-repeat'
  }
  ordering: string
  retry: string
  failureOwner: string
  observability: {
    registry: true
    events: readonly string[]
    metrics: readonly string[]
  }
  principal: ReactionPrincipal
  /** Extra privacy/routing invariant where the generic principal declaration is insufficient. */
  scopeInvariant: string
}

const system = (): ReactionPrincipal => ({
  class: 'system',
  actor: 'system',
  writeScope: 'acted-on-entity',
})

const delegated = (): ReactionPrincipal => ({
  class: 'delegated',
  delegation: 'live-reference',
  reauthorizeAtApply: true,
})

/**
 * The ledger-visible registry. Entries describe independently observable
 * reactions, even when several share one EventBus subscription in the runtime.
 */
export const REACTIONS = [
  {
    id: 'machines.processes-topic',
    description: 'Publish a demanded process sample to its authenticated topic holders.',
    trigger: 'machine.processesChanged',
    durability: 'in-memory',
    replay: { mode: 'none', reason: 'A subscription starts a new process sample.' },
    idempotency: { key: 'machine id + live sample', duplicatePolicy: 'safe-repeat' },
    ordering: 'EventBus order after the process producer records its newest sample.',
    retry: 'No replay; reconnect or focus requests a fresh sample.',
    failureOwner: 'machine process topic routing',
    observability: { registry: true, events: ['machine.processesChanged'], metrics: [] },
    principal: system(),
    scopeInvariant:
      'Publishes only this workspace machine sample through existing subscriber authorization; no durable write.',
  },
  {
    id: 'machines.condition-topic',
    description: 'Publish a changed live machine condition to its authenticated topic holders.',
    trigger: 'machine.conditionChanged',
    durability: 'in-memory',
    replay: {
      mode: 'none',
      reason: 'A subscriber reads the current live snapshot when subscribing.',
    },
    idempotency: { key: 'machine id + live condition', duplicatePolicy: 'safe-repeat' },
    ordering: 'EventBus order after the condition producer records its newest facts.',
    retry: 'No replay; the next condition change or subscription snapshot refreshes the reader.',
    failureOwner: 'machine condition topic routing',
    observability: { registry: true, events: ['machine.conditionChanged'], metrics: [] },
    principal: system(),
    scopeInvariant:
      'Publishes only this workspace machine condition through existing subscriber authorization; no durable write.',
  },
  {
    id: 'settings.feature-cache',
    description: 'Refresh the process-local feature snapshot after settings change.',
    trigger: 'settings.changed',
    durability: 'in-memory',
    replay: { mode: 'none', reason: 'Startup reads the current durable settings row.' },
    idempotency: { key: 'settings revision', duplicatePolicy: 'safe-repeat' },
    ordering: 'EventBus listener order within one process.',
    retry: 'No retry; the next settings event or process restart refreshes the snapshot.',
    failureOwner: 'settings module',
    observability: { registry: true, events: ['settings.changed'], metrics: [] },
    principal: system(),
    scopeInvariant: 'Read-only derived cache; it performs no attributed write.',
  },
  {
    id: 'machines.daemon-link-kind',
    description:
      'Republish the condition of each connected machine whose link kind moved after the trusted networks changed.',
    trigger: 'settings.changed',
    durability: 'in-memory',
    replay: {
      mode: 'none',
      reason: 'Link kinds are worked out on read from live connections and the current settings.',
    },
    idempotency: { key: 'machineId + link kind', duplicatePolicy: 'coalesce' },
    ordering: 'After the process settings snapshot listener, in EventBus listener order.',
    retry: 'No retry; a subscriber re-reads the condition snapshot on its next subscribe.',
    failureOwner: 'gateway daemon links',
    observability: { registry: true, events: ['settings.changed'], metrics: [] },
    principal: system(),
    scopeInvariant: 'Publishes connection state only; it performs no attributed write.',
  },
  {
    id: 'issues.git-watch-landing-base',
    description:
      "Bring every machine's watched refs up to date after the instance default base branch moved (POD-7677).",
    trigger: 'settings.changed',
    durability: 'in-memory',
    replay: {
      mode: 'none',
      reason:
        'The list is worked out from the database again on the next connect of each daemon (its setting read).',
    },
    idempotency: { key: 'machineId + list revision', duplicatePolicy: 'safe-repeat' },
    ordering: 'EventBus listener order within one process.',
    retry: 'No retry; the next daemon connect or watched issue write sends the current list.',
    failureOwner: 'issues git ref watch',
    observability: { registry: true, events: ['settings.changed'], metrics: [] },
    principal: system(),
    scopeInvariant: "Writes only the machines' watch lists and tips of this workspace.",
  },
  // `issues.session-derived-projection` IS GONE (POD-1574). It declared a durable
  // reaction reconciling issue projections after session-list changes; its
  // trigger `session.listChanged` was emitted behind a generation gate that no
  // writer ever advanced, so it fired at most once per process. It was deleted
  // rather than repaired because there is no session-derived issue field left for
  // it to reconcile — `IssueProjection` is a pure function of the issue's own row
  // by construction, and POD-797 removed `sessions`/`sessionSummary`/`unread`
  // from the legacy `IssueProjection`.
  {
    id: 'sessions.auto-continue-settings',
    description: 'Re-arm retryable sessions when their owner enables auto-continue.',
    trigger: 'settings.changed',
    durability: 'in-memory',
    replay: {
      mode: 'none',
      reason: 'Live session state is re-seeded and settings are read at boot.',
    },
    idempotency: { key: 'owner + sessionId + settings revision', duplicatePolicy: 'coalesce' },
    ordering: 'Settings events are processed synchronously in emission order.',
    retry: 'No independent retry; the auto-continue controller owns later turn retries.',
    failureOwner: 'sessions auto-continue controller',
    observability: { registry: true, events: ['settings.changed'], metrics: [] },
    principal: delegated(),
    scopeInvariant: 'The session delegation is resolved live and remains bounded by its owner.',
  },
  {
    id: 'issues.session-derived-maintenance',
    description: 'Maintain issue fields from committed or live session facts.',
    trigger: 'issue.sessionDerived',
    durability: 'in-memory',
    replay: {
      mode: 'none',
      reason:
        'Boot rebuilds row-derived projections; live-only daemon facts retry on the next event.',
    },
    idempotency: {
      key: 'event kind + issue/session id + derived payload hash',
      duplicatePolicy: 'safe-repeat',
    },
    ordering: 'Synchronous EventBus emission order per session; issue writes retain funnel order.',
    retry: 'The next session event or boot projection reconciliation is the retry backstop.',
    failureOwner: 'issue derived-field maintainer',
    observability: {
      registry: true,
      events: ['issue.sessionDerived', 'oplog.appended'],
      metrics: [],
    },
    principal: system(),
    scopeInvariant: 'Writes inherit the acted-on issue scope and stamp no human actor.',
  },
  {
    id: 'issues.runtime-board-projection',
    description: 'Project durable coarse runtime events into issue board fields.',
    trigger: 'issue.runtimeDerived',
    durability: 'durable',
    replay: {
      mode: 'startup-reconcile',
      sourceOfTruth: 'coarse runtime event oplog and its board projector cursor',
      reauthorizeAtApply: true,
    },
    idempotency: {
      key: 'runtime event id + issue/session id + derived payload hash',
      duplicatePolicy: 'safe-repeat',
    },
    ordering: 'Strict runtime event-log id order.',
    retry:
      'The projector awaits each effect, leaves its cursor before a failed or interrupted effect, and retries at boot or the next event.',
    failureOwner: 'runtime board projector',
    observability: {
      registry: true,
      events: ['issue.runtimeDerived', 'session.runtime'],
      metrics: [],
    },
    principal: system(),
    scopeInvariant: 'Writes inherit the acted-on issue scope and stamp no human actor.',
  },
  {
    id: 'sessions.delegated-wake-on-queue',
    description:
      'Wake a parked session after delegated input is durably queued: the wake is saved as a session.run machine command.',
    trigger: 'session.wakeRequested',
    durability: 'in-memory',
    replay: {
      mode: 'none',
      reason:
        'Only the hop from the queued row to the saved wake is in memory: once created, the session.run command survives a restart and waits for an offline machine (POD-7680). A wake lost in that hop is retried by a later resume or send.',
    },
    idempotency: { key: 'session id + queued principal reference', duplicatePolicy: 'coalesce' },
    ordering: 'After durable enqueue; before the inbox attempts ordered FIFO delivery.',
    retry:
      'A wake that ends without a start marks the queued rows as needing attention; they stay pending for an explicit later resume.',
    failureOwner: 'session inbox delivery',
    observability: {
      registry: true,
      events: ['session.wakeRequested'],
      metrics: ['message delivery attempts'],
    },
    principal: delegated(),
    scopeInvariant:
      'Resolve the queued delegation live at apply; revocation prevents process wake and delivery.',
  },
  {
    id: 'sessions.system-wake-on-queue',
    description:
      'Wake a parked session after system-attributed input is durably queued: the wake is saved as a session.run machine command.',
    trigger: 'session.wakeRequested',
    durability: 'in-memory',
    replay: {
      mode: 'none',
      reason:
        'Only the hop from the queued row to the saved wake is in memory: once created, the session.run command survives a restart and waits for an offline machine (POD-7680). A wake lost in that hop is retried by a later system action.',
    },
    idempotency: { key: 'session id + system job reference', duplicatePolicy: 'coalesce' },
    ordering: 'After durable enqueue; before the inbox attempts ordered FIFO delivery.',
    retry:
      'A wake that ends without a start marks the queued rows as needing attention; they stay pending for an explicit later resume.',
    failureOwner: 'session inbox delivery',
    observability: {
      registry: true,
      events: ['session.wakeRequested'],
      metrics: ['message delivery attempts'],
    },
    principal: system(),
    scopeInvariant:
      'Acts only on the existing session binding and never stamps or impersonates a human.',
  },
  {
    id: 'messages.eligibility',
    description: 'Re-evaluate durable queued deliveries after session or issue metadata commits.',
    trigger: 'oplog.appended',
    durability: 'durable',
    replay: {
      mode: 'startup-reconcile',
      sourceOfTruth: 'messages outbox plus current session/issue rows',
      reauthorizeAtApply: true,
    },
    idempotency: { key: 'message id + delivery attempt state', duplicatePolicy: 'deduplicate' },
    ordering: 'Ledger sequence, then per-target message FIFO.',
    retry: 'Delivery sweep retries; permanent refusal dead-letters to the sender.',
    failureOwner: 'message delivery service',
    observability: {
      registry: true,
      events: ['oplog.appended'],
      metrics: ['message delivery attempts'],
    },
    principal: delegated(),
    scopeInvariant: 'Apply-time authorization resolves the stored delegation reference live.',
  },
  {
    id: 'messages.turn-boundary-drain',
    description: 'Drain queued messages when a target session becomes idle.',
    trigger: 'session.stateChanged',
    durability: 'durable',
    replay: {
      mode: 'startup-reconcile',
      sourceOfTruth: 'messages outbox plus restored session state',
      reauthorizeAtApply: true,
    },
    idempotency: { key: 'message id', duplicatePolicy: 'deduplicate' },
    ordering: 'Per-session FIFO after the observed state transition.',
    retry: 'Delivery sweep is the retry backstop; dead letters belong to messaging.',
    failureOwner: 'message delivery service',
    observability: {
      registry: true,
      events: ['session.stateChanged'],
      metrics: ['message delivery attempts'],
    },
    principal: delegated(),
    scopeInvariant: 'Every queued sender is re-authorized before injection.',
  },
  {
    id: 'messages.transcript-confirmation',
    description: 'Confirm delivery when the durable message frame appears in the transcript.',
    trigger: 'transcript.delta',
    durability: 'durable',
    replay: {
      mode: 'startup-reconcile',
      sourceOfTruth: 'message ledger and durable transcript tail',
      reauthorizeAtApply: true,
    },
    idempotency: { key: 'message id + transcript frame', duplicatePolicy: 'deduplicate' },
    ordering: 'Transcript item order for one session.',
    retry: 'The next transcript delta or delivery sweep retries reconciliation.',
    failureOwner: 'message delivery service',
    observability: {
      registry: true,
      events: ['transcript.delta'],
      metrics: ['message confirmations'],
    },
    principal: delegated(),
    scopeInvariant: 'Confirmation changes status only; it does not widen message visibility.',
  },
  {
    id: 'locks.session-exit-release',
    description: 'Release session-held advisory locks after the session exits.',
    trigger: 'session.exited',
    durability: 'durable',
    replay: {
      mode: 'startup-reconcile',
      sourceOfTruth: 'lock leases and restored live-session set',
      reauthorizeAtApply: true,
    },
    idempotency: {
      key: 'lock name + holder session id + lease generation',
      duplicatePolicy: 'safe-repeat',
    },
    ordering: 'Per-lock repository transaction order.',
    retry: 'Lease expiry/janitor sweep is the backstop.',
    failureOwner: 'lock service',
    observability: { registry: true, events: ['session.exited'], metrics: ['lock expiry/release'] },
    principal: system(),
    scopeInvariant: 'System cleanup changes only the lease it acted on and stamps no human.',
  },
  {
    id: 'conversations.discovery-index',
    description: 'Persist discovered conversations and their derived searchable transcript index.',
    trigger: 'daemon.discovery',
    durability: 'durable',
    replay: {
      mode: 'startup-reconcile',
      sourceOfTruth: 'conversation registry, transcript lake, and mirror checkpoints',
      reauthorizeAtApply: true,
    },
    idempotency: {
      key: 'machineId + native conversation id + source revision',
      duplicatePolicy: 'deduplicate',
    },
    ordering: 'Per-machine discovery order; ledger assigns global publication order.',
    retry: 'Mirror/index checkpoints retry on the next sweep; diagnostics remain visible.',
    failureOwner: 'conversation memory service',
    observability: {
      registry: true,
      events: ['conversations.changed'],
      metrics: ['mirror/index diagnostics'],
    },
    principal: system(),
    scopeInvariant: 'The derived row inherits the indexed conversation scope and never widens it.',
  },
  {
    id: 'publisher.ordered-fanout',
    description: 'Fan committed entity changes to scoped feed subscribers.',
    trigger: 'oplog.appended',
    durability: 'durable',
    replay: {
      mode: 'startup-reconcile',
      sourceOfTruth: 'durable change ledger and subscriber cursor',
      reauthorizeAtApply: true,
    },
    idempotency: { key: 'feed epoch + sequence + subscriber id', duplicatePolicy: 'deduplicate' },
    ordering: 'Strict global ledger sequence with per-subscriber watermarks.',
    retry: 'Reconnect/bootstrap heals gaps; serving edge owns slow-consumer failure.',
    failureOwner: 'feed serving edge',
    observability: { registry: true, events: ['oplog.appended'], metrics: ['feed cursor and lag'] },
    principal: system(),
    scopeInvariant: 'Visibility is evaluated for each authenticated subscriber before delivery.',
  },
  {
    id: 'messaging.telegram-attention',
    description: 'Route notification policy decisions to the owning user Telegram binding.',
    trigger: 'notification.telegramRequested',
    durability: 'in-memory',
    replay: {
      mode: 'none',
      reason: 'Attention pushes are best-effort and are never replayed after restart.',
    },
    idempotency: {
      key: 'owner user + session or notification fact + attention transition',
      duplicatePolicy: 'deduplicate',
    },
    ordering: 'Per-owner EventBus request order; topic routing is resolved at send time.',
    retry: 'Best-effort drop; the durable phase or steward breadcrumb remains observable.',
    failureOwner: 'Telegram messaging bridge',
    observability: {
      registry: true,
      events: ['notification.telegramRequested', 'session.phase', 'steward.notify'],
      metrics: ['Telegram send failures'],
    },
    principal: delegated(),
    scopeInvariant:
      'Route comes from the owner of the triggering session/subscriber; unknown or ambiguous chats fail closed.',
  },
  {
    id: 'messaging.telegram-outbound',
    description: 'Relay completed superagent turns to the owning user’s bound Telegram route.',
    trigger: 'superagent.turnEnded',
    durability: 'in-memory',
    replay: {
      mode: 'none',
      reason: 'Completed turns are not replayed to external chat after restart.',
    },
    idempotency: {
      key: 'owner user + thread id + completed turn id',
      duplicatePolicy: 'deduplicate',
    },
    ordering: 'Per-user, per-conversation completion order.',
    retry: 'Adapter-local bounded retry; final failure is owned by the messaging bridge.',
    failureOwner: 'Telegram messaging bridge',
    observability: {
      registry: true,
      events: ['superagent.turnEnded'],
      metrics: ['Telegram send failures'],
    },
    principal: delegated(),
    scopeInvariant:
      'Outbound route is resolved from the thread owner; inbound identity depends on POD-1080 and unknown chats fail closed.',
  },
  {
    id: 'messaging.telegram-configure',
    description: 'Reconfigure per-user Telegram adapters after settings or binding changes.',
    trigger: 'settings.changed',
    durability: 'in-memory',
    replay: {
      mode: 'none',
      reason: 'Startup configures adapters from current settings and binding rows.',
    },
    idempotency: {
      key: 'user + bot-token fingerprint + route revision',
      duplicatePolicy: 'safe-repeat',
    },
    ordering: 'Settings event order; the latest configuration replaces the prior adapter.',
    retry: 'The next settings/binding change or restart retries configuration.',
    failureOwner: 'Telegram messaging bridge',
    observability: {
      registry: true,
      events: ['settings.changed'],
      metrics: ['Telegram configuration failures'],
    },
    principal: system(),
    scopeInvariant:
      'Configuration may read server secrets but never exposes them or invents a user binding.',
  },
  {
    id: 'messaging.ambient-typing',
    description: 'Maintain a transient refcounted typing lease while an owned session is working.',
    trigger: 'session.stateChanged',
    durability: 'in-memory',
    replay: {
      mode: 'none',
      reason: 'Typing presence is transient and is cleared on process restart.',
    },
    idempotency: { key: 'owner user + conversation + lease owner', duplicatePolicy: 'coalesce' },
    ordering: 'Latest session phase wins per owner/conversation lease.',
    retry: 'Best-effort drop; the next state transition refreshes or clears presence.',
    failureOwner: 'Telegram messaging bridge',
    observability: {
      registry: true,
      events: ['session.stateChanged', 'session.exited'],
      metrics: ['typing send failures'],
    },
    principal: delegated(),
    scopeInvariant: 'Lease key is per-conversation-per-user; no cross-user refcounting.',
  },
  {
    id: 'messaging.topic-entry-recap',
    description: 'Post a bounded recap when a user re-enters their bound issue topic.',
    trigger: 'superagent.turnEnded',
    durability: 'in-memory',
    replay: { mode: 'none', reason: 'Topic-entry recaps are never replayed after restart.' },
    idempotency: { key: 'owner user + chat binding + topic entry', duplicatePolicy: 'deduplicate' },
    ordering: 'At-least-once in per-user topic-entry order.',
    retry: 'Best-effort send; the bridge owns failures and suppresses duplicate re-entry spam.',
    failureOwner: 'Telegram messaging bridge',
    observability: {
      registry: true,
      events: ['superagent.turnEnded'],
      metrics: ['Telegram recap failures'],
    },
    principal: delegated(),
    scopeInvariant: 'Transcript source and destination must have the same owner user.',
  },
  {
    id: 'automations.scheduled-runs',
    description:
      'Materialize due durable automation occurrences as delegated sessions and run rows.',
    trigger: 'janitor.tick',
    durability: 'durable',
    replay: {
      mode: 'startup-reconcile',
      sourceOfTruth: 'automation definitions, occurrence ids, and durable run rows',
      reauthorizeAtApply: true,
    },
    idempotency: { key: 'automation id + scheduled occurrence', duplicatePolicy: 'deduplicate' },
    ordering:
      'Chronological occurrence order per automation; ledger orders resulting rows globally.',
    retry:
      'Janitor retries unmaterialized occurrences; terminal failures are recorded as run outcomes.',
    failureOwner: 'automation scheduler/service',
    observability: {
      registry: true,
      events: ['automation run rows'],
      metrics: ['automation outcomes'],
    },
    principal: delegated(),
    scopeInvariant:
      'Creator delegation is resolved live on every fire/replay; revoked creators cannot run.',
  },
  {
    id: 'maintenance.steward',
    description: 'Reconcile durable attention facts and queue steward nudges.',
    trigger: 'janitor.tick',
    durability: 'durable',
    replay: {
      mode: 'startup-reconcile',
      sourceOfTruth: 'event log, notification facts, messages, issues, and sessions',
      reauthorizeAtApply: true,
    },
    idempotency: { key: 'notification fact + target session', duplicatePolicy: 'deduplicate' },
    ordering: 'Event-log cursor order; deliveries commit before cursor advance.',
    retry: 'Janitor owns retry and leaves the cursor before a failed fact.',
    failureOwner: 'steward janitor job',
    observability: {
      registry: true,
      events: ['steward event cursor'],
      metrics: ['steward delivery failures'],
    },
    principal: system(),
    scopeInvariant: 'Writes are system-attributed and remain in the target fact/session scope.',
  },
  {
    id: 'maintenance.expiry',
    description: 'Expire retained events, advisory leases, and auto-archive candidates.',
    trigger: 'janitor.tick',
    durability: 'durable',
    replay: {
      mode: 'startup-reconcile',
      sourceOfTruth: 'durable expiry timestamps and current entity state',
      reauthorizeAtApply: true,
    },
    idempotency: { key: 'entity id + expiry boundary', duplicatePolicy: 'safe-repeat' },
    ordering: 'Per repository transaction; ledger orders visible entity changes.',
    retry: 'The next fenced janitor tick retries.',
    failureOwner: 'maintenance janitor',
    observability: {
      registry: true,
      events: ['maintenance run records'],
      metrics: ['prune/expiry duration'],
    },
    principal: system(),
    scopeInvariant: 'System expiry never changes ownership or attributes a human actor.',
  },
  {
    id: 'startup.boot-reconcile',
    description:
      'Reconcile durable issues, sessions, messages, conversations, and derived fields at boot.',
    trigger: 'startup',
    durability: 'durable',
    replay: {
      mode: 'startup-reconcile',
      sourceOfTruth: 'authoritative repositories and durable outboxes',
      reauthorizeAtApply: true,
    },
    idempotency: {
      key: 'entity kind + entity id + durable revision',
      duplicatePolicy: 'safe-repeat',
    },
    ordering: 'Dependency order declared by the composition graph, then ledger sequence.',
    retry: 'Component-specific sweep/janitor backstops; boot logs retain failures.',
    failureOwner: 'server composition root',
    observability: {
      registry: true,
      events: ['boot diagnostics'],
      metrics: ['reconcile duration/failures'],
    },
    principal: system(),
    scopeInvariant:
      'Boot writes are system-attributed, preserve entity scope, and never stamp a human.',
  },
] as const satisfies readonly ReactionDefinition[]

const REQUIRED_KEYS = [
  'id',
  'description',
  'trigger',
  'durability',
  'replay',
  'idempotency',
  'ordering',
  'retry',
  'failureOwner',
  'observability',
  'principal',
  'scopeInvariant',
] as const

/** Runtime totality check used by tests and documentation generation. */
export function assertReactionRegistryTotal(
  definitions: readonly unknown[],
): asserts definitions is readonly ReactionDefinition[] {
  const ids = new Set<string>()
  for (const [index, candidate] of definitions.entries()) {
    if (candidate === null || typeof candidate !== 'object') {
      throw new Error(`reaction[${index}] must be an object`)
    }
    const row = candidate as Record<string, unknown>
    for (const key of REQUIRED_KEYS) {
      if (!(key in row) || row[key] === undefined || row[key] === '') {
        throw new Error(`reaction[${index}] is missing ${key}`)
      }
    }
    const id = row.id
    if (typeof id !== 'string' || !id.trim()) throw new Error(`reaction[${index}] has invalid id`)
    if (ids.has(id)) throw new Error(`duplicate reaction id: ${id}`)
    ids.add(id)

    const replay = row.replay as Record<string, unknown>
    if (replay.mode !== 'none' && replay.mode !== 'startup-reconcile') {
      throw new Error(`${id}: replay.mode must be declared`)
    }
    if (replay.mode === 'startup-reconcile' && replay.reauthorizeAtApply !== true) {
      throw new Error(`${id}: durable replay must reauthorize at apply time`)
    }
    if ((row.idempotency as Record<string, unknown>).key === undefined) {
      throw new Error(`${id}: idempotency key must be declared`)
    }
    const principal = row.principal as Record<string, unknown>
    if (principal.class === 'system') {
      // The two halves throw SEPARATELY on purpose (POD-1470): while they shared one
      // message, a fixture violating both could not say WHICH clause refused it, and
      // the no-widening half went unenforced without any test noticing.
      if (principal.actor !== 'system') {
        throw new Error(`${id}: system reactions must preserve system attribution`)
      }
      if (principal.writeScope !== 'acted-on-entity') {
        throw new Error(
          `${id}: system reactions must not widen write scope beyond the acted-on entity`,
        )
      }
    } else if (principal.class === 'delegated') {
      if (principal.delegation !== 'live-reference' || principal.reauthorizeAtApply !== true) {
        throw new Error(`${id}: delegated reactions must resolve a live delegation at apply time`)
      }
    } else {
      throw new Error(`${id}: principal class must be system or delegated`)
    }
    const observability = row.observability as Record<string, unknown>
    if (observability.registry !== true || !Array.isArray(observability.events)) {
      throw new Error(`${id}: observability must name registry events`)
    }
  }
}

/**
 * What the composition root installs on the module seam (POD-1470).
 *
 * The registry literal is checked once at import, which says nothing about the
 * assembled system: before this, a reaction reaching `modules.reactions` was never
 * re-checked, so the principal invariants held only for definitions declared in
 * this file. Every reaction the running server publishes now passes the totality
 * check — a system reaction declaring a widened `writeScope` is refused at boot.
 */
export function composeReactions(
  definitions: readonly unknown[] = REACTIONS,
): readonly ReactionDefinition[] {
  assertReactionRegistryTotal(definitions)
  return definitions
}

assertReactionRegistryTotal(REACTIONS)
