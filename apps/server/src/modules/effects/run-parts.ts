/**
 * WHAT AN EFFECT KIND'S RUN HALF READS (POD-8167; design "API without session objects", POD-8105).
 *
 * A kind's executor runs only in the process with the `machine` role (`live/effect-executors.ts`,
 * POD-8161). It reads the workspace's api services, as any process does, and a few of the live
 * parts of the process that runs it: the bus, the links, the resident sessions, the runner. The
 * machine process hands it its `LiveServices` (`live/live-services.ts`), which provide these.
 *
 * Declared here, outside `live/`: a kind's file holds its request half too (the target check of
 * `effects.create`, `kind-table.ts`), which every process reads, and a file a request reaches may
 * not import `live/` (`scripts/api-boundary.ts`). Only the run half reads {@link EffectRun.live}.
 */
import type { WorkspaceId } from '@podium/model'
import type { ApiServices } from '../../api-services'
import type { EventBus } from '../bus'
import type { LiveAnswers } from '../interactions/live-answers'
import type { IssueSessionLifecycle } from '../issue-session-lifecycle'
import type { ModelCall } from '../issues/service/assistant'
import type { MachineQueryService } from '../machine-queries/service'
import type { MachinesService } from '../machines/service'
import type { ServerTransferService } from '../server-transfer/service'
import type { SessionLifecycle } from '../sessions/lifecycle'
import type { UpdatesService } from '../updates/service'
import type { EffectExecutorRegistry } from './registry'

/** The live parts a run half reads. */
export interface EffectRunLive {
  readonly workspaceId: WorkspaceId
  readonly bus: EventBus
  readonly machines: MachinesService
  readonly sessions: SessionLifecycle
  readonly issueSessionLifecycle: IssueSessionLifecycle
  readonly machineQueries: MachineQueryService
  readonly updates: UpdatesService
  readonly serverTransfer?: ServerTransferService
  /** An answer typed into a resident session: the `session.answer` run's. */
  readonly answers: LiveAnswers
  /** Podium's own model call through this process's keeper: the `issue.assistant` run's. */
  readonly modelCall: ModelCall
  readonly effects: {
    readonly executors: EffectExecutorRegistry
    /** The runner that claims records: asked to look again, or to run one record now. */
    readonly runner: {
      poke(kind: string): Promise<void>
      runNow(id: string): Promise<void>
    }
  }
}

/** A run half's services: the api services, and the live part read per call. */
export interface EffectRun {
  readonly services: ApiServices
  /** The machine process's live part: registered before it is complete, so read per call. */
  live(): EffectRunLive
}
