import { randomUUID } from 'node:crypto'
import type { WorkspaceId } from '@podium/model'
import {
  CLIENT_TYPE_HEADER,
  ClientType,
  CollectionFetchRequest,
  CollectionInstance,
  type Principal,
  parseSyncBootstrapSince,
  parseSyncDeltaQuery,
  principalRoutingId,
  SYNC_ACCESS_MOVED_HEADER,
  SYNC_WIRE_VERSION_HEADER,
  SyncBootstrapRequiredReason,
  syncRecoveryReason,
  syncRequestWireVersion,
} from '@podium/protocol'
import type { Hono } from 'hono'
import { z } from 'zod'
import { type SyncWorkerClient, SyncWorkerError } from '../sync-worker/worker-client'
import { type CatchUp, COLLAPSED_CATCH_UP } from './catch-up'
import { CollectionRequestError, resolveInstance } from './collection-fetch'
import { UnavailableCollectionError } from './collection-shapes'
import {
  collectionSummary,
  logSyncTransfer,
  negotiateContentCoding,
  observeSyncTransfer,
  type SyncDeltaPorts,
  type SyncTransferMetrics,
  syncRecoveryContext,
  syncRefusal,
  syncResponseHeaders,
  transferLog,
} from './route-support'

export interface SyncRouteDeps extends Partial<SyncDeltaPorts> {
  /**
   * THE FEED POSITION OF THE REQUEST'S WORKSPACE (POD-8102): its data composition's
   * `syncServing`. Absent: the one `serving` (a route assembled for one workspace).
   */
  servingOf?(request: Request): SyncDeltaPorts['serving']
  principal(request: Request): Promise<Principal | undefined>
  /**
   * The workspace the request is bound to (workspace-edge.ts `boundWorkspaceOf`),
   * never one the request names (POD-7118, POD-7309).
   */
  workspaceOf(request: Request): WorkspaceId
  pageRows?: number
  /**
   * How a delta catches up (`sync/catch-up.ts`), chosen at startup: collapsed, bounded by the
   * scan bound read from config.json per delta. Absent: {@link COLLAPSED_CATCH_UP}.
   */
  catchUp?: CatchUp
  worker?: () =>
    | (Pick<SyncWorkerClient, 'bootstrap'> &
        Partial<Pick<SyncWorkerClient, 'delta' | 'collections'>>)
    | undefined
}

/**
 * The client wire version a request states (POD-7979): the version its answer is written in.
 * Undefined is a version this server does not serve, answered 426.
 */
function wireVersionOf(request: Request): number | undefined {
  return syncRequestWireVersion(request.headers.get(SYNC_WIRE_VERSION_HEADER))
}

/** The most instances a first download's visible view may name. */
const VIEW_MAX_INSTANCES = 50

/** The client type a request names, if any; an unknown one is refused. */
function clientTypeOf(request: Request): { ok: true; value?: ClientType } | { ok: false } {
  const named = request.headers.get(CLIENT_TYPE_HEADER)
  if (named === null) return { ok: true }
  const parsed = ClientType.safeParse(named)
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false }
}

type ParsedInstances = { ok: true; value: CollectionInstance[] } | { ok: false; error: string }

/** How many of a request's malformed entries its log line names. */
const LOGGED_MALFORMED = 5

/**
 * The entries that can be answered. A retired rule, or an entry that does not fit its rule
 * (POD-9397: a lookup without its id), has no answer or completion marker, which the client reads
 * as refused. The other entries still run: one bad entry must not fail what was asked with it.
 */
function publishedInstances(
  instances: readonly CollectionInstance[],
  request: Request,
): ParsedInstances {
  const malformed: string[] = []
  const value: CollectionInstance[] = []
  for (const instance of instances) {
    try {
      resolveInstance(instance)
      value.push(instance)
    } catch (error) {
      if (error instanceof UnavailableCollectionError) continue
      if (!(error instanceof CollectionRequestError)) throw error
      malformed.push(error.message)
    }
  }
  if (malformed.length > 0)
    transferLog.warn('sync request names malformed instances', {
      path: new URL(request.url).pathname,
      clientType: request.headers.get(CLIENT_TYPE_HEADER)?.slice(0, 20) ?? null,
      malformed: malformed.length,
      instances: instances.length,
      errors: malformed.slice(0, LOGGED_MALFORMED).map((message) => message.slice(0, 200)),
    })
  return { ok: true, value }
}

/** The first download's `view` parameter: the visible view's instances, as JSON. */
function parseView(url: URL, request: Request): ParsedInstances {
  const values = url.searchParams.getAll('view')
  if (values.length === 0) return { ok: true, value: [] }
  if (values.length > 1) return { ok: false, error: 'view given twice' }
  let raw: unknown
  try {
    raw = JSON.parse(values[0]!)
  } catch {
    return { ok: false, error: 'view is not JSON' }
  }
  const parsed = z.array(CollectionInstance).max(VIEW_MAX_INSTANCES).safeParse(raw)
  if (!parsed.success) return { ok: false, error: 'invalid view instances' }
  // The view names narrow instances only; a keyed one goes over the fetch route (POD-7602).
  if (parsed.data.some((instance) => instance.keys !== undefined))
    return { ok: false, error: 'a view names no keyed instance' }
  // A first download replaces what the device holds (POD-7609).
  if (parsed.data.some((instance) => instance.rowsHeld !== undefined))
    return { ok: false, error: 'a view names no held rows' }
  return publishedInstances(parsed.data, request)
}

/** HTTP admission and opaque byte relay; both producers run in the sync worker. */
export function registerSyncRoutes(app: Hono, deps: SyncRouteDeps): void {
  // The transfer id rides alongside the controller so a supersede can NAME both
  // sides of itself. Without it the cancelled transfer's INFO line says only that
  // it ended with zero bytes, and the request that killed it is unidentifiable
  // among every other bootstrap in the log (POD-4071).
  const bootstraps = new Map<string, { abort: AbortController; transferId: string }>()
  const catchUp = deps.catchUp ?? COLLAPSED_CATCH_UP
  const servingOf = (request: Request): SyncDeltaPorts['serving'] => {
    const serving = deps.servingOf?.(request) ?? deps.serving
    if (!serving) throw new Error('the sync routes were assembled with no feed position')
    return serving
  }
  app.get('/sync/bootstrap', async (c) => {
    const principal = await deps.principal(c.req.raw)
    if (!principal) return syncRefusal('noFeedPrincipal', 'authenticated feed principal required')
    const clientType = clientTypeOf(c.req.raw)
    if (!clientType.ok) return c.json({ error: 'unknown client type' }, 400)
    const wireVersion = wireVersionOf(c.req.raw)
    if (wireVersion === undefined)
      return syncRefusal('unsupportedWireVersion', 'unsupported wire version')
    const url = new URL(c.req.url)
    const view = parseView(url, c.req.raw)
    if (!view.ok) return c.json({ error: view.error }, 400)
    const since = parseSyncBootstrapSince(url.searchParams)
    const coding = negotiateContentCoding(c.req.raw.headers.get('accept-encoding'))
    if (coding === 'not-acceptable') return c.body(null, 406)
    const routingId = String(principalRoutingId(principal))
    const transferId = randomUUID()
    // Supersede only within ONE client (its replica's id, kept across its own
    // retries). Keyed by user alone, every tab and device of a user cancelled the
    // others' bootstraps; when they all started cold together (after an update
    // added record kinds) none ever completed. A request without the id (older
    // clients, the CLI) supersedes nothing; its own disconnect still aborts it.
    const clientId = c.req.raw.headers.get('podium-sync-client')?.slice(0, 64) || undefined
    const reservationKey = clientId ? `${routingId} ${clientId}` : transferId
    const metrics: SyncTransferMetrics = {
      transferId,
      principal: routingId,
      coding,
      startedAt: performance.now(),
      mode: 'bootstrap',
      ...syncRecoveryContext(c.req.raw),
      captureMs: 0,
      bytesIn: 0,
      bytesOut: 0,
      rows: 0,
      records: 0,
      outcome: 'running',
    }
    const abort = new AbortController()
    // Reserve before awaiting identity, so concurrent retries cannot overtake
    // one another and resurrect an older snapshot after the new request starts.
    const superseded = bootstraps.get(reservationKey)
    if (superseded) {
      // DEBUG, not info: `logSyncTransfer` already reports the outcome at info.
      // This says only who did it, which is the one fact that line cannot carry.
      transferLog.debug('sync bootstrap superseded', {
        principal: routingId,
        supersededTransferId: superseded.transferId,
        transferId,
      })
      superseded.abort.abort(new SyncWorkerError('cancelled'))
    }
    bootstraps.set(reservationKey, { abort, transferId })
    const signal = AbortSignal.any([c.req.raw.signal, abort.signal])
    const release = () => {
      if (bootstraps.get(reservationKey)?.abort === abort) bootstraps.delete(reservationKey)
    }
    let completionOwnsLog = false
    try {
      const worker = deps.worker?.()
      if (!worker) throw new SyncWorkerError('unavailable')
      const { feedId, epoch } = await servingOf(c.req.raw).identity()
      if (signal.aborted) throw new SyncWorkerError('cancelled')
      // POD-7552: the device reloads over what it held at `since`. When the viewer's
      // access moved after it, the device must drop what it shows at once. Read
      // before the transfer starts, so nothing here can strand a running transfer;
      // a failed read answers as moved (FeedServing.accessMovedAfter).
      const accessMoved =
        since !== undefined &&
        since.feedId === feedId &&
        since.epoch === epoch &&
        (await servingOf(c.req.raw).accessMovedAfter(principal, since.seq))
      if (signal.aborted) throw new SyncWorkerError('cancelled')
      const transfer = worker.bootstrap(
        {
          transferId,
          principal,
          feedId,
          epoch,
          encoding: coding,
          workspaceId: deps.workspaceOf(c.req.raw),
          wireVersion,
          ...(clientType.value && { clientType: clientType.value }),
          ...(view.value.length > 0 && { view: view.value }),
        },
        signal,
      )
      completionOwnsLog = true
      // Completion arrives independently of body demand, including queue refusal,
      // disconnected readers, shutdown, and a dead worker. Never parse relay bytes.
      void transfer.completed.then(({ metrics: captured, reason, error }) => {
        if (captured) {
          metrics.bytesIn = captured.bytesBefore
          metrics.rows = captured.rows
          metrics.records = captured.records
          metrics.captureMs = captured.phases.capture?.ms ?? metrics.captureMs
        }
        metrics.outcome = reason ?? captured?.outcome ?? 'complete'
        // POD-7986: a job the client ended itself names its original failure.
        if (error) metrics.err = error
        release()
        logSyncTransfer(metrics)
      })
      await transfer.meta // Worker acknowledgement precedes HTTP 200.
      const headers = syncResponseHeaders(coding)
      headers.set('Podium-Transfer-Id', transferId)
      if (accessMoved) headers.set(SYNC_ACCESS_MOVED_HEADER, '1')
      return new Response(
        observeSyncTransfer(transfer.body, metrics, () => {}),
        { headers },
      )
    } catch (error) {
      release()
      if (!completionOwnsLog) {
        metrics.outcome = error instanceof SyncWorkerError ? error.reason : 'admission-failed'
        metrics.err = error
        logSyncTransfer(metrics)
      }
      if (error instanceof SyncWorkerError) return syncRefusal('admissionFull', error.reason)
      throw error
    }
  })
  let active = 0
  app.get('/sync/delta', async (c) => {
    const principal = await deps.principal(c.req.raw)
    if (!principal) return syncRefusal('noFeedPrincipal', 'authenticated feed principal required')
    const clientType = clientTypeOf(c.req.raw)
    if (!clientType.ok) return c.json({ error: 'unknown client type' }, 400)
    const wireVersion = wireVersionOf(c.req.raw)
    if (wireVersion === undefined)
      return syncRefusal('unsupportedWireVersion', 'unsupported wire version')
    const query = parseSyncDeltaQuery(new URL(c.req.url).searchParams)
    if (!query.success) return c.json({ error: 'invalid delta range' }, 400)
    const coding = negotiateContentCoding(c.req.raw.headers.get('accept-encoding'))
    if (coding === 'not-acceptable') return c.body(null, 406)
    if (active >= 4) return syncRefusal('admissionFull', 'delta capacity exhausted')
    active++
    let released = false
    const release = () => {
      if (!released) {
        released = true
        active--
      }
    }
    const transferId = randomUUID()
    const metrics: SyncTransferMetrics = {
      transferId,
      principal: String(principalRoutingId(principal)),
      coding,
      startedAt: performance.now(),
      mode: 'delta',
      ...syncRecoveryContext(c.req.raw),
      captureMs: 0,
      bytesIn: 0,
      bytesOut: 0,
      rows: 0,
      records: 0,
      outcome: 'running',
    }
    let completionOwnsLog = false
    try {
      const { feedId, epoch } = await servingOf(c.req.raw).identity()
      if (query.data.feedId !== feedId || query.data.epoch !== epoch) {
        release()
        metrics.outcome = 'bootstrap-required'
        metrics.recoveryReason = 'feed-identity'
        logSyncTransfer(metrics)
        return syncRefusal('bootstrapRequired', 'feed-identity-mismatch')
      }
      const worker = deps.worker?.()
      if (!worker?.delta) throw new SyncWorkerError('unavailable')
      // POD-7981: the scan bound, read from the cached config once per delta, off the
      // per-row path, and handed to the job, which must not read config.
      // LEGACY(remove-after: 2027-04): the replay fallback sends no collapse; removing it drops the uncollapsed replay path and the `sync.deltaCatchUp` setting.
      const collapse = catchUp.replay ? undefined : { scanBound: catchUp.scanBound() }
      if (collapse !== undefined) metrics.scanBound = collapse.scanBound
      const transfer = worker.delta(
        {
          mode: 'delta',
          transferId,
          principal,
          feedId,
          epoch,
          encoding: coding,
          workspaceId: deps.workspaceOf(c.req.raw),
          from: query.data.from,
          to: query.data.to,
          pageRows: deps.pageRows ?? 500,
          wireVersion,
          ...(collapse !== undefined && { collapse }),
          ...(clientType.value && { clientType: clientType.value }),
        },
        c.req.raw.signal,
      )
      completionOwnsLog = true
      void transfer.completed.then(({ metrics: captured, reason, error }) => {
        if (captured) {
          metrics.bytesIn = captured.bytesBefore
          metrics.rows = captured.rows
          metrics.records = captured.records
          metrics.captureMs = captured.phases.capture?.ms ?? 0
          if (captured.gap !== undefined) metrics.gap = captured.gap
          if (captured.collapsed !== undefined) metrics.collapsed = captured.collapsed
          if (captured.scanned !== undefined) metrics.scanned = captured.scanned
        }
        metrics.outcome = reason ?? captured?.outcome ?? 'complete'
        // POD-7986: a job the client ended itself names its original failure.
        if (error) metrics.err = error
        if (SyncBootstrapRequiredReason.safeParse(reason).success)
          metrics.recoveryReason = syncRecoveryReason(reason)
        release()
        logSyncTransfer(metrics)
      })
      await transfer.meta
      const headers = syncResponseHeaders(coding)
      headers.set('Podium-Transfer-Id', transferId)
      return new Response(
        observeSyncTransfer(transfer.body, metrics, () => {}),
        { headers },
      )
    } catch (error) {
      release()
      if (!completionOwnsLog) {
        metrics.outcome = error instanceof SyncWorkerError ? error.reason : 'admission-failed'
        if (
          error instanceof SyncWorkerError &&
          SyncBootstrapRequiredReason.safeParse(error.reason).success
        )
          metrics.recoveryReason = syncRecoveryReason(error.reason)
        logSyncTransfer(metrics)
      }
      if (error instanceof SyncWorkerError) {
        const refusal = SyncBootstrapRequiredReason.safeParse(error.reason)
        if (!refusal.success) return syncRefusal('admissionFull', error.reason)
        // POD-7552: the rows that show an access move in the gap are pruned.
        // When the viewer's access moved after the cursor, the reload is a rescope.
        // POD-7979: a gap past the cutoff is not read either, so it is asked the same.
        if (
          (refusal.data === 'compacted-or-unknown' || refusal.data === 'gap-too-large') &&
          (await servingOf(c.req.raw).accessMovedAfter(principal, query.data.from))
        )
          return syncRefusal('bootstrapRequired', 'rescope')
        return syncRefusal('bootstrapRequired', refusal.data)
      }
      throw error
    }
  })
  app.post('/sync/collections', async (c) => {
    const principal = await deps.principal(c.req.raw)
    if (!principal) return syncRefusal('noFeedPrincipal', 'authenticated feed principal required')
    const clientType = clientTypeOf(c.req.raw)
    if (!clientType.ok) return c.json({ error: 'unknown client type' }, 400)
    const wireVersion = wireVersionOf(c.req.raw)
    if (wireVersion === undefined)
      return syncRefusal('unsupportedWireVersion', 'unsupported wire version')
    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return c.json({ error: 'body is not JSON' }, 400)
    }
    const request = CollectionFetchRequest.safeParse(body)
    if (!request.success) {
      transferLog.warn('sync request is not a collection request', {
        clientType: clientType.value ?? null,
        issues: request.error.issues
          .slice(0, LOGGED_MALFORMED)
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`.slice(0, 200)),
      })
      return c.json({ error: 'invalid collection request' }, 400)
    }
    const instances = publishedInstances(request.data.instances, c.req.raw)
    if (!instances.ok) return c.json({ error: instances.error }, 400)
    const coding = negotiateContentCoding(c.req.raw.headers.get('accept-encoding'))
    if (coding === 'not-acceptable') return c.body(null, 406)
    // POD-7609: rows a device held from before the viewer's access moved may
    // no longer be what it may see; such an answer sends every member.
    const heldSince = Math.min(
      ...instances.value.flatMap((instance) =>
        instance.rowsHeld === undefined ? [] : [instance.rowsHeld.seq],
      ),
    )
    if (
      Number.isFinite(heldSince) &&
      (await servingOf(c.req.raw).accessMovedAfter(principal, heldSince))
    )
      instances.value = instances.value.map(({ rowsHeld: _held, ...instance }) => instance)
    const transferId = randomUUID()
    const metrics: SyncTransferMetrics = {
      transferId,
      principal: String(principalRoutingId(principal)),
      coding,
      startedAt: performance.now(),
      mode: 'partial-reload',
      ...syncRecoveryContext(c.req.raw),
      captureMs: 0,
      bytesIn: 0,
      bytesOut: 0,
      rows: 0,
      records: 0,
      outcome: 'running',
      instances: instances.value.length,
      keys: instances.value.reduce((sum, instance) => sum + (instance.keys?.length ?? 0), 0),
      collections: collectionSummary(instances.value),
    }
    let completionOwnsLog = false
    try {
      const worker = deps.worker?.()
      if (!worker?.collections) throw new SyncWorkerError('unavailable')
      const { feedId, epoch } = await servingOf(c.req.raw).identity()
      const transfer = worker.collections(
        {
          mode: 'collections',
          transferId,
          principal,
          feedId,
          epoch,
          encoding: coding,
          // The workspace the request is bound to, never one the body names
          // (POD-7118): the worker's reads are all that workspace's.
          workspaceId: deps.workspaceOf(c.req.raw),
          wireVersion,
          instances: instances.value,
          ...(clientType.value && { clientType: clientType.value }),
        },
        c.req.raw.signal,
      )
      completionOwnsLog = true
      void transfer.completed.then(({ metrics: captured, reason, error }) => {
        if (captured) {
          metrics.bytesIn = captured.bytesBefore
          metrics.rows = captured.rows
          metrics.records = captured.records
          metrics.captureMs = captured.phases.capture?.ms ?? 0
        }
        metrics.outcome = reason ?? captured?.outcome ?? 'complete'
        // POD-7986: a job the client ended itself names its original failure.
        if (error) metrics.err = error
        logSyncTransfer(metrics)
      })
      await transfer.meta
      const headers = syncResponseHeaders(coding)
      headers.set('Podium-Transfer-Id', transferId)
      return new Response(
        observeSyncTransfer(transfer.body, metrics, () => {}),
        { headers },
      )
    } catch (error) {
      if (!completionOwnsLog) {
        metrics.outcome = error instanceof SyncWorkerError ? error.reason : 'admission-failed'
        logSyncTransfer(metrics)
      }
      if (error instanceof SyncWorkerError) return syncRefusal('admissionFull', error.reason)
      throw error
    }
  })
}
