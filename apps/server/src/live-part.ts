/**
 * THE BRAND OF A LIVE PART (POD-8167; design "API without session objects", POD-8105, task 15 D).
 *
 * A live part is an object only a process with the `machine` role holds for a workspace: a
 * resident session, a daemon link, a gateway, the bus (`live/live-services.ts`). Every member of
 * `LiveServices` carries this brand, and every member of `ApiServices` refuses it (`NotLive`), so
 * handing a live object to the api services is a compile error, not a review finding.
 *
 * Declared outside `live/`: the api services name the brand to refuse it, and a file a request
 * reaches may not import `live/` (`scripts/api-boundary.ts`). The symbol exists only in types.
 */
import type { ConcertmasterService } from './modules/concertmaster/service'
import type { ChatgptPlanService } from './modules/credentials/chatgpt-plan/service'
import type { CredentialHealth } from './modules/credentials/health'
import type { NativeLoginService } from './modules/credentials/native-login'
import type { MachineQueryService } from './modules/machine-queries'
import type { LoginPropagationService } from './modules/machines/login-propagation'
import type { MachinesService } from './modules/machines/service'
import type { OperationsModule } from './modules/operations'
import type { SessionLifecycle } from './modules/sessions/lifecycle'
import type { UpdatesService } from './modules/updates/service'

declare const LIVE_PART: unique symbol

/** Carried by every live part. */
export interface LivePart {
  readonly [LIVE_PART]: true
}

/** A type that refuses a live part: what every api service member is. */
export type NotLive<T> = T & { readonly [LIVE_PART]?: never }

/**
 * THE LIVE SERVICES MACHINE-PROCESS CODE OUTSIDE `live/` NAMES (POD-8190): a kind on the job
 * lane `machine-link` (`jobs/kinds.ts`, until the tasks named in `MACHINE_LINK_ALLOWLIST` take
 * their flags off) and a plugin's machine hook (`plugins.ts`). Both run only in the process that
 * holds the workspace's live composition, which hands them its live services; no request reaches
 * them. The machine process's `LiveServices` (`live/live-services.ts`) extends it.
 */
export interface LivePartServices {
  /** The fleet's update state, as the daemons report it. */
  readonly updates: UpdatesService
  /** Durable long-running operations (POD-2097): the engine, its timers and its kinds. */
  readonly operations: OperationsModule
  /** The machines' links half: who is linked here, what each daemon supports, the frames. */
  readonly machines: MachinesService
  /** Asking a machine over this process's links (POD-8022). */
  readonly machineQueries: MachineQueryService
  /** The resident sessions, their terminals and their daemon lifecycle. */
  readonly sessions: SessionLifecycle
  /** What a rejected, expiring, renewed or removed credential does to its live sessions. */
  readonly credentialHealth: CredentialHealth
  /** Sign in with ChatGPT and the keeper of those sign-ins (§11). */
  readonly chatgptPlan: ChatgptPlanService
  /** The native logins of each machine's agents, as their daemons report them. */
  readonly nativeLogin: NativeLoginService
  /** A login copied to the machines that hold it, over their links. */
  readonly loginPropagation: LoginPropagationService
  /** Concertmaster sessions as their resident sessions drive them (POD-7211). */
  readonly concertmaster: ConcertmasterService
}
