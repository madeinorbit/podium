import { asUserId } from '@podium/model'
import type { OutboxStorePort } from '@podium/sync/outbox'
import {
  type CachedReading,
  CollectionLoader,
  Replica as KernelReplica,
  type MemorySignals,
  type ReplicaCacheStore,
  rowKeyOf,
  type SyncUnitOfWork,
  UnreadableRangeError,
} from '@podium/sync/replica'
import type { PodiumClientApi } from '../api'
import { platformIsOnline } from '../outbox'
import { hasDomWindow } from '../platform-globals'
import { asClientPrincipal, type ClientPrincipal } from '../principal'
import {
  createKernelReplica,
  createSideCache,
  eraseLegacyTranscriptKeys,
  FeedSink,
  inspectPrincipalNamespaces,
  parseReplicaNamespaceKey,
  preparePrincipalNamespace,
  type ReadingCache,
  type Replica,
  type StorageApi,
} from '../replica'
import {
  type CreateEngineOutbox,
  type CreateReplicaForPrincipal,
  openKernelEngineOutbox,
} from '../runtime-root'
import type { FeedSinkPort } from '../socket-transport'
import {
  createSyncTransferTelemetry,
  HttpBootstrapSource,
  HttpDeltaSource,
  type HttpSyncSourceDeps,
  SyncAuthExpiredError,
  SyncCancelledError,
  SyncNetworkError,
} from '../sync-stream'
import {
  createStoreTranscriptCache,
  createTranscriptStore,
  type StoreTranscriptCache,
  type TranscriptStore,
  type TranscriptStoreBackend,
} from '../transcript-store'
import { decideLegacyAdoption, type LegacyIdentityEvidence } from './adoption'
import { ReplicaGateError } from './failure'
import { SyncProgressStore } from './progress'

export const STORE_REFRESH_NOTICE = 'Refreshing your data after the upgrade — this happens once.'

/** Both IndexedDbSyncStore and SqliteSyncStore implement this boundary. */
export interface ReplicaDataStore {
  viewFor(principal: string): { cache: ReplicaCacheStore; outbox: OutboxStorePort }
  erasePrincipal(principal: string): Promise<void>
  readonly unitOfWork: SyncUnitOfWork
  durability(): 'durable' | 'degraded-memory' | 'unavailable'
  settled(): Promise<void>
  close(): void
}

export interface ReplicaSettings {
  readonly storage: StorageApi
  readonly basePrefix: string
  enumerateKeys(): string[]
  /** Rejects if the bridge could not persist its writes. */
  flush?(): Promise<void>
  readonly storageEventApi?: Parameters<typeof createSideCache>[0]['storageEventApi']
  /** Native cold-boot recovery; other browser owners can still be uploading. */
  readonly recoverInterruptedDraftUploads?: boolean
}

export type ReplicaDegradation = { kind: 'store-not-adopted'; reason: string }

/**
 * Chat history's own database, per signed-in user (POD-5801): IndexedDB on web and
 * desktop, an expo-sqlite file on the phone. Never the entity store.
 */
export interface TranscriptDatabases {
  open(principal: string): Promise<TranscriptStoreBackend>
  /** Delete a user's database without opening it (sign-out, eviction). */
  erase(principal: string): Promise<void>
  /** Run the age/size sweep once the app is idle after startup. Defaults to a
   *  timer followed by `requestIdleCallback` where the host has one. */
  whenIdle?(run: () => void): () => void
}

export interface OpenReplicaAssemblyOptions<T extends ReplicaDataStore> {
  /** Process-local diagnostics only. No account IDs or row contents. */
  readonly onBootPhase?: (
    phase: `${'store-open' | 'namespace' | 'outbox-open' | 'kernel-create' | 'outbox-confirm'}.${'start' | 'end'}`,
  ) => void
  readonly openStore: (onDegraded: (detail: unknown) => void) => Promise<T>
  readonly settings: ReplicaSettings
  readonly api: PodiumClientApi
  readonly principal: string
  /** Compatibility callers can explicitly name the member of a legacy namespace. */
  readonly clientPrincipal?: string
  readonly evidence?: LegacyIdentityEvidence
  readonly httpSync: Pick<HttpSyncSourceDeps, 'origin' | 'streamingFetch' | 'clientType'>
  readonly pendingPrincipalCleanups?: readonly { principal: string; complete(): Promise<void> }[]
  readonly onDegraded?: (detail: unknown) => void
  readonly onAuthExpired?: () => void
  readonly now?: () => number
  /** An app may keep its own event-to-phase mapping on the shared store. */
  readonly createProgress?: (now: () => number) => SyncProgressStore
  /** Absent: chats keep no history on the device and read the server. */
  readonly transcripts?: TranscriptDatabases
  /**
   * When memory may let go of the screens left (POD-7161): the platform's idle
   * moments, background and memory warnings. Absent, nothing leaves memory.
   */
  readonly memorySignals?: MemorySignals
}

export interface ReplicaAssembly<T extends ReplicaDataStore = ReplicaDataStore> {
  readonly principal: ClientPrincipal
  readonly replica: Replica
  readonly createReplicaFn: CreateReplicaForPrincipal
  readonly feed: FeedSinkPort
  readonly createOutboxFn: CreateEngineOutbox
  readonly store: T
  readonly progress: SyncProgressStore
  /** This user's chat history store, when the host provides one. */
  readonly transcripts?: TranscriptStore
  settled(): Promise<void>
  /**
   * Refuse every later write to this principal's device storage (POD-6908).
   * Synchronous, so the account eraser can close the namespace the moment an
   * erase is requested, before the screen that still writes there unmounts.
   */
  sealPrincipalData(): void
  erasePrincipalData(): Promise<void>
  dispose(): Promise<void>
}

export async function openReplicaAssembly<T extends ReplicaDataStore>(
  options: OpenReplicaAssemblyOptions<T>,
): Promise<ReplicaAssembly<T>> {
  const noteBootPhase = (phase: Parameters<NonNullable<typeof options.onBootPhase>>[0]): void => {
    try {
      options.onBootPhase?.(phase)
    } catch {
      /* Diagnostics cannot change admission or durability. */
    }
  }
  const identity = parseReplicaNamespaceKey(options.principal)
  const memberId = identity?.memberId ?? options.clientPrincipal
  if (!memberId || (identity && options.clientPrincipal && options.clientPrincipal !== memberId)) {
    throw new ReplicaGateError('replica requires a server-authored boundary and member', {
      kind: 'account-missing',
    })
  }
  const now = options.now ?? Date.now
  const settings = options.settings
  const flushSettings = async (): Promise<void> => {
    try {
      await settings.flush?.()
    } catch (error) {
      throw storageFailure(error)
    }
  }
  let store: T
  let unavailableCause: unknown
  try {
    noteBootPhase('store-open.start')
    store = await options.openStore((detail) => {
      const report = detail as { mode?: unknown; error?: unknown }
      if (report?.mode === 'unavailable') unavailableCause = report.error
      options.onDegraded?.(detail)
    })
    noteBootPhase('store-open.end')
  } catch (error) {
    throw storageFailure(error)
  }
  let side: ReturnType<typeof createSideCache> | undefined
  let kernel: KernelReplica | undefined
  let loader: CollectionLoader | undefined
  let transcriptStore: TranscriptStore | undefined
  let transcriptCache: StoreTranscriptCache | undefined
  try {
    const eraseTranscripts = (principal: string): Promise<void> =>
      principal === options.principal && transcriptStore
        ? transcriptStore.erase()
        : (options.transcripts?.erase(principal) ?? Promise.resolve())
    const erasePrincipal = async (
      namespace: { keyPrefix: string; erase(): void },
      principal: string,
    ): Promise<void> => {
      try {
        namespace.erase()
        await Promise.all([
          store.erasePrincipal(principal),
          eraseTranscripts(principal),
          flushSettings(),
        ])
        if (settings.enumerateKeys().some((key) => key.startsWith(`${namespace.keyPrefix}.`))) {
          throw new Error('principal settings could not be erased')
        }
      } catch (error) {
        throw storageFailure(error)
      }
    }
    // Private data requires durable storage before the engine may start.
    if (store.durability() !== 'durable')
      throw storageFailure(
        unavailableCause instanceof Error
          ? unavailableCause
          : 'private replica storage is unavailable',
      )
    noteBootPhase('namespace.start')
    for (const cleanup of options.pendingPrincipalCleanups ?? []) {
      const stale = preparePrincipalNamespace({
        ...settings,
        principal: cleanup.principal,
        now,
        policy: {
          signOut: 'erase',
          maxRetainedPrincipals: Number.MAX_SAFE_INTEGER,
          maxInactiveMs: Number.MAX_SAFE_INTEGER,
        },
      })
      await erasePrincipal(stale, cleanup.principal)
      await cleanup.complete()
    }
    // A namespace is a cache only after its durable authored-work region is
    // known clean. Failure to read another workspace must never authorize loss.
    const cleanPrincipals = new Set<string>()
    for (const principal of inspectPrincipalNamespaces(settings)) {
      if (principal === options.principal) continue
      try {
        if ((await store.viewFor(principal).outbox.read()).length === 0)
          cleanPrincipals.add(principal)
      } catch {
        // Keep unreadable work; the acting workspace can still open normally.
      }
    }
    const namespace = preparePrincipalNamespace({
      ...settings,
      principal: options.principal,
      now,
      canEvict: (principal) => cleanPrincipals.has(principal),
    })
    for (const stalePrincipal of namespace.evictedPrincipals) {
      // Never run the sign-out eraser during retention: another tab may have
      // queued work since the clean check. Cache discard preserves every outbox row.
      store.viewFor(stalePrincipal).cache.discardCache()
      await store.settled()
      await eraseTranscripts(stalePrincipal)
    }
    // Chat history left the shared key space; its old keys go, unread.
    eraseLegacyTranscriptKeys(settings.storage, safeKeys(settings))
    if (!namespace.durable) throw storageFailure('principal namespace marker is unavailable')
    await flushSettings()
    settings.storage.removeItem('podium-kernel-identity-ledger')
    const view = store.viewFor(options.principal)
    const evidence: LegacyIdentityEvidence = options.evidence ?? {
      kind: 'multi-user',
      signedInAs: options.principal,
      identitiesEverSignedIn: namespace.knownPrincipals,
    }
    const adoption = decideLegacyAdoption(evidence, {
      kind: 'principal-scoped',
      writtenUnder: [options.principal],
    })
    if (!adoption.adopt) {
      view.cache.discardCache()
      options.onDegraded?.({
        kind: 'store-not-adopted',
        reason: adoption.reason,
      } satisfies ReplicaDegradation)
    }
    noteBootPhase('namespace.end')
    noteBootPhase('outbox-open.start')
    const createOutboxFn = await openKernelEngineOutbox({
      store: view.outbox,
      principal: memberId,
      api: options.api,
      now,
      onDegraded: (detail) => options.onDegraded?.(detail),
      // Late-bound: the replica is built below, after the queue it confirms.
      confirmedThrough: () => kernel?.cursor ?? null,
    })
    noteBootPhase('outbox-open.end')
    side = createSideCache({
      ...settings,
      keyPrefix: namespace.keyPrefix,
      adoptLegacyOutbox: false,
      onDegraded: options.onDegraded,
    })
    if (options.transcripts) {
      const databases = options.transcripts
      transcriptStore = createTranscriptStore({
        backend: databases.open(options.principal),
        now,
        deleteDatabase: () => databases.erase(options.principal),
        onDegraded: (detail) => options.onDegraded?.(detail),
      })
      transcriptCache = createStoreTranscriptCache(transcriptStore)
    }
    // POD-8047: the cached saved readings, read ONCE, before the runtime and its first
    // screen exist. A cache that cannot be read is an empty cache: nothing depends on it.
    let cachedReadings: readonly CachedReading[] = []
    try {
      cachedReadings = await view.cache.readReadingCache()
    } catch {
      cachedReadings = []
    }
    const sideCache = side
    const readingCache: ReadingCache = {
      loaded: cachedReadings,
      holds: (entity, entityId) =>
        view.cache.readDiskIndex().record(rowKeyOf(entity, entityId)) !== undefined,
      // The same seal as every other writer of this person's storage: once an erase
      // began, nothing is written. A write already queued before it is deleted by the
      // erase's own transaction, or finds no record row and writes nothing.
      write: async (batch, removed) => {
        if (sideCache.isSealed()) return
        await view.cache.writeReadingCache(batch, removed)
      },
    }
    const facade = createKernelReplica({
      cache: view.cache,
      side,
      readingCache,
      exits: (entity, entityId) => kernel?.exitKind(entity, entityId),
      collections: () => kernel,
      loader: () => loader,
      ...(transcriptCache ? { transcripts: transcriptCache } : {}),
    })
    const cancelSweep = transcriptStore
      ? (options.transcripts?.whenIdle ?? whenIdleAfterStartup)(() => {
          void transcriptStore?.sweep()
        })
      : undefined
    const progress = options.createProgress?.(now) ?? new SyncProgressStore(now)
    let stopped = false
    let disposed = false
    let erased = false
    const reportFailure = (error: unknown): void => {
      if (error instanceof SyncCancelledError || stopped) return
      const kind =
        error instanceof SyncAuthExpiredError
          ? 'auth'
          : error instanceof SyncNetworkError
            ? 'network'
            : 'format'
      progress.noteError(kind, error instanceof Error ? error.message : String(error))
      if (kind !== 'network') {
        stopped = true
        kernel?.disconnect()
      }
      if (kind === 'auth') options.onAuthExpired?.()
    }
    const syncTelemetry = createSyncTransferTelemetry()
    const sourceDeps = {
      ...options.httpSync,
      onMeta: (totalRows: number | undefined) => progress.noteMeta(totalRows),
      onChunk: (rows: number, bytes: number) => progress.noteReceived(rows, bytes),
      telemetry: syncTelemetry,
    }
    const bootstraps = new HttpBootstrapSource(sourceDeps)
    const deltas = new HttpDeltaSource(sourceDeps)
    noteBootPhase('kernel-create.start')
    const replicaKernel = new KernelReplica({
      store: view.cache,
      authority: {
        async *bootstrap(signal, view) {
          progress.beginAttempt()
          try {
            for await (const chunk of bootstraps.bootstrap(signal, view)) {
              if (chunk.last) progress.noteSaving()
              yield chunk
            }
          } catch (error) {
            reportFailure(error)
            throw error
          }
        },
        // The one fetch route (POD-7085): what held records come with, a
        // resumed first download, a kind reload. A failure here is the fetch's
        // own; only a lost session or network says anything about the sync.
        async *collections(instances, signal) {
          try {
            yield* bootstraps.collections(instances, signal)
          } catch (error) {
            if (error instanceof SyncAuthExpiredError || error instanceof SyncNetworkError)
              reportFailure(error)
            throw error
          }
        },
        async changesRange(cursor, signal, onTarget) {
          progress.beginAttempt()
          // An unreadable range is no failure of the sync: the replica loads afresh (POD-9552).
          const report = (error: unknown) => {
            if (!(error instanceof UnreadableRangeError)) reportFailure(error)
          }
          try {
            const range = await deltas.changesRange(cursor, signal, onTarget)
            if ('kind' in range) return range
            return (async function* () {
              try {
                yield* range
              } catch (error) {
                report(error)
                throw error
              }
            })()
          } catch (error) {
            report(error)
            throw error
          }
        },
      },
      // WRITE CONFIRMATION (ADR 12, POD-6277). Every commit that covers an applied
      // entry — by the provenance on its rows, or a cursor reaching its receipt —
      // retires it in that same unit of work, with the rows and the cursor.
      overlay: createOutboxFn.overlay,
      unitOfWork: store.unitOfWork,
      onEvent: (event) => {
        syncTelemetry.noteReplicaEvent(event)
        progress.noteEvent(event)
        facade.onKernelEvent(event)
        loader?.onEvent(event)
        // A reply recorded while this commit was in flight was not yet applied when
        // the commit decided what it covers. Its cursor is durable now, so ask again
        // (from memory; a commit that covers nothing writes nothing).
        if (event.type === 'cursor') {
          void createOutboxFn
            .confirmThrough(event.cursor)
            .catch((error: unknown) => options.onDegraded?.(error))
        }
      },
      // One burst, one notification of each kind: the facade's rows, then the
      // loader's markers and stubs, each once per burst (POD-7165).
      batchEvents: (emitAll) =>
        loader === undefined ? facade.batch(emitAll) : loader.batch(() => facade.batch(emitAll)),
      // The one loader (POD-7087): the visible view rides in the first
      // download, and what held records come with shares its window.
      view: () => loader?.takeView() ?? [],
      request: (specs, priority) => loader?.request(specs, priority),
      ...(options.memorySignals === undefined
        ? {}
        : { memory: { signals: options.memorySignals } }),
    })
    noteBootPhase('kernel-create.end')
    kernel = replicaKernel
    const dom = hasDomWindow() ? window : undefined
    loader = new CollectionLoader({
      replica: replicaKernel,
      ...(dom === undefined
        ? {}
        : {
            connectivity: {
              isOnline: platformIsOnline,
              subscribe(onChange: () => void) {
                dom.addEventListener('online', onChange)
                dom.addEventListener('offline', onChange)
                return () => {
                  dom.removeEventListener('online', onChange)
                  dom.removeEventListener('offline', onChange)
                }
              },
            },
          }),
    })
    // AT REST: what the persisted cursor already covers retires before anything
    // paints — a receipt at or below it, and every applied entry without a receipt
    // that an older build left behind (the stranded nulldisk clear). What is ahead
    // of it keeps painting until the replica catches up.
    // A store that cannot take this write is reported, never a reason to refuse
    // the open: the entries stay, and the next commit confirms them.
    if (replicaKernel.cursor !== null) {
      noteBootPhase('outbox-confirm.start')
      try {
        await createOutboxFn.confirmThrough(replicaKernel.cursor)
      } catch (error) {
        options.onDegraded?.(error)
      }
      noteBootPhase('outbox-confirm.end')
    }
    progress.begin(replicaKernel.posture)
    const sink = new FeedSink({ replica: replicaKernel })
    progress.retry = () => {
      // An expired identity requires the app's credential gate, never another walk.
      if (disposed || erased || progress.getSnapshot().error === 'auth') return
      stopped = false
      replicaKernel.disconnect()
      replicaKernel.connect()
    }
    const feed: FeedSinkPort = {
      syncHttp: true,
      kindTokens: (tokens) => {
        if (!stopped) sink.kindTokens(tokens)
      },
      requestRebootstrap: (reason) => {
        if (!stopped) sink.requestRebootstrap(reason)
      },
      helloFields: () => sink.helloFields(),
      connected: () => {
        if (!stopped) sink.connected()
      },
      disconnected: () => sink.disconnected(),
      frame: (frame) => {
        if (!stopped) sink.frame(frame)
      },
      onAccessMoved: (listener) => sink.onAccessMoved(listener),
    }
    const settled = async (): Promise<void> => {
      transcriptCache?.flush()
      await Promise.all([store.settled(), flushSettings(), transcriptStore?.settled()])
    }
    const stop = (): void => {
      stopped = true
      replicaKernel.disconnect()
      replicaKernel.stopMemory()
      side?.dispose()
      loader?.dispose()
      cancelSweep?.()
      transcriptCache?.dispose()
    }
    return {
      principal: asClientPrincipal(asUserId(memberId), identity?.syncBoundaryId),
      replica: facade,
      createReplicaFn: (principal) => {
        if (
          principal.userId !== memberId ||
          principal.syncBoundaryId !== identity?.syncBoundaryId
        ) {
          throw new Error(
            `kernel replica assembly belongs to a different principal (opened for ${options.principal}); a new principal needs a new assembly, never this one`,
          )
        }
        return facade
      },
      feed,
      createOutboxFn,
      store,
      progress,
      ...(transcriptStore ? { transcripts: transcriptStore } : {}),
      settled,
      sealPrincipalData: () => side?.seal(),
      erasePrincipalData: async () => {
        erased = true
        // Seal first. The app that wrote here may still be mounted while this
        // runs (web sign-out starts the erase before the screen unmounts), and
        // its teardown flushes screen state and drafts. Those writes land in
        // the await below, so the emptiness check would fail; one that lands
        // after the check would leave the person's data behind (POD-6908).
        side?.seal()
        stop()
        await erasePrincipal(namespace, options.principal)
      },
      dispose: async () => {
        if (disposed) return
        disposed = true
        stop()
        try {
          await settled()
        } finally {
          store.close()
          await transcriptStore?.close()
        }
      },
    }
  } catch (error) {
    kernel?.disconnect()
    kernel?.stopMemory()
    loader?.dispose()
    side?.dispose()
    transcriptCache?.dispose()
    try {
      await transcriptStore?.close()
    } catch {
      // Preserve the boot failure and still release the entity store.
    }
    store.close()
    throw error instanceof ReplicaGateError ? error : storageFailure(error)
  }
}

function storageFailure(error: unknown): ReplicaGateError {
  return new ReplicaGateError(error instanceof Error ? error.message : String(error), {
    kind:
      (error as { name?: unknown } | null)?.name === 'IndexedDbBusyError'
        ? 'replica-busy'
        : 'replica-blocked',
  })
}

function safeKeys(settings: ReplicaSettings): string[] {
  try {
    return settings.enumerateKeys()
  } catch {
    return []
  }
}

/** First paint first: wait a few seconds, then for an idle moment where the host has one. */
const SWEEP_DELAY_MS = 5_000

function whenIdleAfterStartup(run: () => void): () => void {
  let cancelled = false
  let idle: number | undefined
  const host = globalThis as {
    requestIdleCallback?: (cb: () => void) => number
    cancelIdleCallback?: (id: number) => void
  }
  const timer = setTimeout(() => {
    if (cancelled) return
    if (typeof host.requestIdleCallback === 'function') idle = host.requestIdleCallback(run)
    else run()
  }, SWEEP_DELAY_MS)
  ;(timer as { unref?: () => void }).unref?.()
  return () => {
    cancelled = true
    clearTimeout(timer)
    if (idle !== undefined) host.cancelIdleCallback?.(idle)
  }
}
