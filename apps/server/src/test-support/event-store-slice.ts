import { randomUUID } from 'node:crypto'
import { asWorkspaceId } from '@podium/model'
import type { SQL } from 'drizzle-orm'
import { AutomationsRepository } from '../store/automations'
import { provisionWorkspaceFeed } from '../store/database'
import { EffectsRepository } from '../store/effects'
import { EventsRepository } from '../store/events'
import type { QueryClient } from '../store/executor/driver'
import { createStoreExecutor, type RootStoreExecutor } from '../store/executor/executor'
import { attachLaneIntentAudit } from '../store/executor/lane-intent-audit'
import { createPgStoreDriver } from '../store/executor/pg-driver'
import { pgQueryLayer } from '../store/executor/pg-drizzle'
import { instrumentDriver, statementProbeHubFor } from '../store/executor/statement-probe'
import { type GlobalQueries, legacyWorkspaceQueries } from '../store/executor/sync-drizzle'
import { InteractionsRepository } from '../store/interactions'
import { LocksRepository } from '../store/locks'
import { MaintenanceRepository } from '../store/maintenance'
import { ObservationCheckpointsRepository } from '../store/observation-checkpoints'
import { SessionsRepository } from '../store/sessions'

import { TranscriptCostsRepository } from '../store/transcript-costs'
import { WorkflowsRepository } from '../store/workflows'
import { drainedRepository, drainedWrite } from './drained-repository'
import { openMigratedTestDatabase } from './migrated-database'
import { openSliceStore, PG_SLICE_TABLES, type SliceStore } from './pg-slice-tables'
import { clonePgTestDatabase, type TestStoreEngine, testStoreEngine } from './pg-test-database'
import { stageASeam } from './stage-a-seam'

/** The group's repositories on one store of the run's engine. */
export interface EventStoreSlice {
  readonly engine: TestStoreEngine
  readonly events: EventsRepository
  readonly effects: EffectsRepository
  readonly workflows: WorkflowsRepository
  readonly automations: AutomationsRepository
  readonly interactions: InteractionsRepository

  readonly observationCheckpoints: ObservationCheckpointsRepository
  readonly transcriptCosts: TranscriptCostsRepository
  readonly maintenance: MaintenanceRepository
  readonly locks: LocksRepository
  /** What `countStatements` attaches to: the store's driver, on either engine. */
  readonly probeTarget: { readonly db: object }
  /**
   * Runs one raw write in the workspace's transaction. Written with drizzle's `sql`
   * template, so its values render as each engine's placeholders.
   */
  run(statement: SQL): Promise<void>
  /** Reads rows with one raw statement, as {@link run} writes. */
  all<T>(statement: SQL): Promise<T[]>
  close(): Promise<void>
}

/** The group's repositories over one workspace's slice, each drained on Postgres. */
function sliceOver(slice: SliceStore): EventStoreSlice {
  const { queries } = slice
  const drained = <R extends object>(repository: R): R => drainedRepository(slice, repository)
  return {
    engine: slice.engine,
    events: drained(new EventsRepository(queries)),
    effects: drained(new EffectsRepository(queries)),
    workflows: drained(new WorkflowsRepository(queries)),
    automations: drained(new AutomationsRepository(queries)),
    interactions: drained(new InteractionsRepository(queries)),

    observationCheckpoints: drained(new ObservationCheckpointsRepository(queries)),
    transcriptCosts: drained(new TranscriptCostsRepository(queries)),
    maintenance: drained(new MaintenanceRepository(queries)),
    locks: drained(new LocksRepository(queries)),
    probeTarget: slice.probeTarget,
    run: async (statement: SQL): Promise<void> => {
      await drainedWrite(slice, async () => {
        await queries.createOrJoinTransaction(async () => {
          await queries.rootDb.run(statement)
        })
      })
    },
    all: async <T>(statement: SQL): Promise<T[]> =>
      (await queries.createOrJoinTransaction(
        async () => await queries.rootDb.all(statement),
      )) as T[],
    close: async () => await slice.close(),
  }
}

/** The group's repositories on a fresh store of the test run's engine. */
export async function openEventStoreSlice(): Promise<EventStoreSlice> {
  return sliceOver(await openSliceStore())
}

/** One workspace's repositories in a database that several workspaces share. */
export interface WorkspaceEventSlice extends EventStoreSlice {
  readonly workspaceId: string
  /** The sessions repository, for the session rows the group's reads join. */
  readonly sessions: SessionsRepository
}

/**
 * The group's repositories for each of `ids`, in that order, over ONE fresh database
 * of the run's engine, every workspace provisioned as `StoreDatabase.provisionWorkspace`
 * provisions it. Closing any of them closes the database for all.
 */
export async function openEventStoreSlices<const Ids extends readonly [string, ...string[]]>(
  ids: Ids,
): Promise<{ readonly [K in keyof Ids]: WorkspaceEventSlice }> {
  let engine: TestStoreEngine
  let base: GlobalQueries
  let probeTarget: { readonly db: object }
  let close: () => Promise<void>
  if (testStoreEngine() !== 'pg') {
    const database = openMigratedTestDatabase()
    engine = 'sqlite'
    base = stageASeam(database)
    probeTarget = { db: database }
    close = async () => database.close()
  } else {
    const { url } = await clonePgTestDatabase()
    const connection = {}
    const hub = statementProbeHubFor(connection)
    attachLaneIntentAudit(hub)
    const executor: RootStoreExecutor<QueryClient> = createStoreExecutor<QueryClient>({
      driver: instrumentDriver(createPgStoreDriver({ url, poolSize: 2 }), hub),
      queryLayer: pgQueryLayer(PG_SLICE_TABLES),
      startOpen: true,
    })
    engine = 'pg'
    base = executor.queries
    probeTarget = { db: connection }
    close = async () => await executor.close()
  }
  try {
    await base.createOrJoinTransaction(async () => {
      for (const id of ids) {
        await provisionWorkspaceFeed(base.db).run({
          workspaceId: id,
          feedId: randomUUID(),
          epoch: randomUUID(),
          mintedAt: Date.now(),
        })
      }
    })
    const slices = ids.map((id) => {
      const queries = legacyWorkspaceQueries(base, asWorkspaceId(id))
      const slice: SliceStore = { engine, queries, probeTarget, close }
      return {
        ...sliceOver(slice),
        workspaceId: id,
        sessions: drainedRepository(slice, new SessionsRepository(queries)),
      }
    })
    return slices as unknown as { readonly [K in keyof Ids]: WorkspaceEventSlice }
  } catch (error) {
    await close()
    throw error
  }
}
