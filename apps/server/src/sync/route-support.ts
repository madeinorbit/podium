import { createLogger } from '@podium/logger'
import {
  asAgentIdentityId,
  asCapabilityRef,
  asDelegationRef,
  asDeviceId,
  type Principal,
  SYNC_RECOVERY_ID_HEADER,
  SYNC_RECOVERY_REASON_HEADER,
  SYNC_REFUSAL_STATUS,
  type SyncRecoveryReason,
  syncRecoveryReason,
} from '@podium/protocol'
import type { AuthorityPort } from '@podium/sync'
import type { CommandPrincipal } from '../command-principal'
import type { FeedPosition } from '../gateway/feed-position'

/** One namespace for both halves of the route's story: the INFO transfer line
 *  below, and the DEBUG line `routes.ts` emits when one bootstrap supersedes
 *  another (POD-4071 — that is how a `cancelled` transfer names its successor). */
export const transferLog = createLogger('sync-http')

export interface SyncDeltaPorts {
  authority: Pick<AuthorityPort, 'captureHead' | 'changesRange'>
  /** Where the feed stands, with no socket (POD-7766): the api process's own unit. */
  serving: Pick<FeedPosition, 'identity' | 'retentionFloor' | 'accessMovedAfter'>
}

/** Shared with tRPC: transport authentication supplies identity, never query fields. */
export function syncFeedPrincipal(principal: CommandPrincipal | undefined): Principal | undefined {
  if (principal?.kind === 'user')
    return {
      kind: 'user',
      user: principal.user,
      device: asDeviceId(`trpc:${principal.user}`),
      capability: asCapabilityRef(`trpc:user:${principal.user}`),
    }
  if (principal?.kind === 'agent')
    return {
      kind: 'agent',
      agentIdentity: asAgentIdentityId(principal.agentSessionId),
      onBehalfOf: principal.onBehalfOf,
      device: asDeviceId(`trpc:${principal.agentSessionId}`),
      capability: asCapabilityRef(`trpc:agent:${principal.agentSessionId}`),
      delegation: asDelegationRef(`session:${principal.agentSessionId}`),
    }
  return undefined
}

export { negotiateContentCoding, syncResponseHeaders } from './content-coding'

/** The same refusal vocabulary is shared by both HTTP sync handlers. */
export function syncRefusal(kind: keyof typeof SYNC_REFUSAL_STATUS, reason: string): Response {
  const status = SYNC_REFUSAL_STATUS[kind]
  return Response.json(
    kind === 'bootstrapRequired' ? { kind: 'bootstrap-required', reason } : { error: reason },
    {
      status,
      headers: status === 503 ? { 'Retry-After': '5' } : undefined,
    },
  )
}

export interface SyncTransferMetrics {
  mode: 'bootstrap' | 'delta' | 'partial-reload'
  clientRecoveryId: string | null
  recoveryReason: SyncRecoveryReason
  transferId: string
  principal: string
  coding: string
  startedAt: number
  captureMs: number
  firstByteMs?: number
  bytesIn: number
  bytesOut: number
  rows: number
  records: number
  outcome: string
  /** A collection fetch: how many instances it named, and its five commonest collections. */
  instances?: number
  /** POD-7602 — the keys its keyed instances named together (each stands for one narrow instance). */
  keys?: number
  collections?: string
  /** POD-7979 — a delta's gap (`to - from`, every change of the feed in the range), on every delta. */
  gap?: number
  /** POD-7981 — the collapsed delta's scan bound, on every collapsed delta (absent under the replay fallback). */
  scanBound?: number
  /**
   * POD-7981 — on every delta the worker ran (served or refused): whether its answer was
   * collapsed. With `rows` (rows sent) and `firstByteMs`, a collapsed and a replayed answer
   * compare from the log.
   */
  collapsed?: boolean
  /** POD-7981 — a collapsed delta's names read before its first byte (every change of the range). */
  scanned?: number
  err?: unknown
}

/** `name:count` of a fetch's commonest collections; names are published ones, never client text. */
export function collectionSummary(
  instances: readonly { readonly collection: string; readonly keys?: readonly string[] }[],
): string {
  const counts = new Map<string, number>()
  // A keyed instance counts as the narrow instances it stands for (POD-7602).
  for (const { collection, keys } of instances)
    counts.set(collection, (counts.get(collection) ?? 0) + (keys?.length ?? 1))
  return [...counts]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([name, count]) => `${name}:${count}`)
    .join(',')
}

/** Client-supplied observability is bounded and never interpreted as identity.
 * Legacy/malformed headers are ignored; arbitrary text never reaches the log. */
export function syncRecoveryContext(
  request: Request,
): Pick<SyncTransferMetrics, 'clientRecoveryId' | 'recoveryReason'> {
  const candidate = request.headers.get(SYNC_RECOVERY_ID_HEADER)
  return {
    clientRecoveryId:
      candidate !== null &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(candidate)
        ? candidate
        : null,
    recoveryReason: syncRecoveryReason(
      request.headers.get(SYNC_RECOVERY_REASON_HEADER) ?? undefined,
    ),
  }
}

export function logSyncTransfer(metrics: SyncTransferMetrics): void {
  const { startedAt, ...fields } = metrics
  transferLog.info('sync transfer finished', {
    ...fields,
    firstByteMs: fields.firstByteMs ?? null,
    totalMs: performance.now() - startedAt,
  })
}

/** Zero read-ahead: observe the existing bounded pipe, never queue another page. */
export function observeSyncTransfer(
  body: ReadableStream<Uint8Array>,
  metrics: SyncTransferMetrics,
  onFinish: () => void = () => logSyncTransfer(metrics),
): ReadableStream<Uint8Array> {
  const reader = body.getReader()
  let finished = false
  // POD-7986: the HTTP server cancels the response when its client goes, which settles
  // the read this relay is waiting on. A cancelled stream takes no more writes.
  let cancelled = false
  const finish = () => {
    if (finished) return
    finished = true
    onFinish()
  }
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const next = await reader.read()
          if (cancelled) return
          if (next.done) {
            finish()
            controller.close()
            return
          }
          metrics.firstByteMs ??= performance.now() - metrics.startedAt
          metrics.bytesOut += next.value.byteLength
          controller.enqueue(next.value)
        } catch (err) {
          if (cancelled) return
          metrics.outcome = 'stream-failed'
          metrics.err = err
          finish()
          controller.error(err)
        }
      },
      async cancel(reason) {
        cancelled = true
        metrics.outcome = 'cancelled'
        try {
          await reader.cancel(reason)
        } finally {
          finish()
        }
      },
    },
    { highWaterMark: 0 },
  )
}
