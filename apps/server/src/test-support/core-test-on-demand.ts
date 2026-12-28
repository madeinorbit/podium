/**
 * WORKSPACES LOADED ON DEMAND IN A CORE TEST PROCESS (POD-8102): the settings and the operations
 * of `core-test-workspaces.ts`, without its imports, for the cluster in the test runner.
 */

import { asWorkspaceId, type WorkspaceId } from '@podium/model'
import type { WorkspaceHostCounts } from '../workspace-host'
import type { CoreAssistantOp } from './core-test-assistants'

/** The workspaces a Core provisions and loads on demand, from its environment; none: unset. */
export const ON_DEMAND_WORKSPACES_ENV = 'PODIUM_CORE_TEST_WORKSPACES'
/** Use shared, verified accounts through the hosted identity seam (POD-8266). */
export const CORE_SHARED_IDENTITY_ENV = 'PODIUM_CORE_TEST_SHARED_IDENTITY'
/** How long a loaded workspace with no hold stays loaded in such a Core. */
export const ON_DEMAND_IDLE_DROP_MS_ENV = 'PODIUM_CORE_TEST_IDLE_DROP_MS'
/** How long a failed load is refused before the next try, in ms (default the server's). */
export const ON_DEMAND_FAILED_LOAD_BACKOFF_MS_ENV = 'PODIUM_CORE_TEST_FAILED_LOAD_BACKOFF_MS'
/** `<workspace id>:<count>`: the live load of that workspace fails at the end of `hydrate`. */
export const ON_DEMAND_HYDRATE_FAILS_ENV = 'PODIUM_CORE_TEST_HYDRATE_FAILS'
/** How long a drain waits for work holds, in ms (default the server's). */
export const ON_DEMAND_DRAIN_WAIT_MS_ENV = 'PODIUM_CORE_TEST_DRAIN_WAIT_MS'
/**
 * A file the process appends its live compositions' load and close steps to, one line each:
 * `<ms> <step> <workspace id> [<recovery passes>]`, step `load`, `close-start`, `close-end` or
 * `end-sockets` (POD-8102 acceptance 12, POD-8180). `close-start` and `close-end` carry the
 * recovery passes the composition ran.
 */
export const ON_DEMAND_SEQUENCE_FILE_ENV = 'PODIUM_CORE_TEST_SEQUENCE_FILE'
/** How long a frame may take before the ownership re-check runs, in ms (POD-8469; default the server's). */
export const ON_DEMAND_RECHECK_LIMIT_MS_ENV = 'PODIUM_CORE_TEST_RECHECK_LIMIT_MS'
/** `1`: the process measures its longest event-loop stall, reported by the `hosts` op (POD-8180). */
export const ON_DEMAND_LOOP_STALL_ENV = 'PODIUM_CORE_TEST_LOOP_STALL'
/**
 * Set to `1`: the Core keeps the log records it writes from its start (the most recent 20 000),
 * for the `logRecords` op (POD-8104).
 */
export const CORE_TEST_LOG_RECORDS_ENV = 'PODIUM_CORE_TEST_LOG_RECORDS'
/** With {@link CORE_TEST_LOG_RECORDS_ENV}, the Core's background worker child writes its records here, in its log folder. */
export const CORE_TEST_WORKER_RECORDS_FILE = 'core-test-worker-records.ndjson'

/** A record the Core wrote, as the `logRecords` op answers it: its fields, `err` as text. */
export type CoreLogRecord = Readonly<Record<string, unknown>> & {
  readonly msg: string
  readonly ns: string
  readonly workspaceId?: string
}

export function onDemandWorkspaces(env: NodeJS.ProcessEnv): readonly WorkspaceId[] | undefined {
  const named = env[ON_DEMAND_WORKSPACES_ENV]
  if (named === undefined || named === '') return undefined
  return named.split(',').map((id) => asWorkspaceId(id))
}

export type CoreWorkspaceOp =
  | CoreAssistantOp
  /** A sign-in due for renewal, through the real identity operations. */
  | { op: 'renewalSignIn'; workspaceId: string; accountId: string }
  /** Data-level login events observed by the test listener in this process. */
  | { op: 'authLogins' }
  /** What the test plugin recorded in this process (`core-test-plugin.ts`, POD-8184). */
  | { op: 'pluginTrace' }
  /** The current principal of each client connection in the workspace. */
  | { op: 'clientRoles'; workspaceId: string }
  /**
   * A member of the workspace, invited by the host and accepted. A new account (no `accountId`)
   * also gets a browser sign-in: its cookie.
   */
  | {
      op: 'member'
      workspaceId: string
      name: string
      role: 'admin' | 'member'
      accountId?: string
      /** Adopt the workspace's first admin with this id (for a collision across workspaces). */
      memberId?: string
    }
  /**
   * End a device sign-in through the workspace's identity, as a sign-out does: its sockets close
   * here at once, and every other process learns it from the member-access wake-ups.
   */
  | { op: 'signOut'; workspaceId: string; signInId: string }
  /** Disable a member of the workspace, as its administrator does. */
  | { op: 'disableMember'; workspaceId: string; memberId: string }
  /** Remove a membership; shared accounts and their other memberships outlive it. */
  | { op: 'removeMember'; workspaceId: string; memberId: string }
  /**
   * A command of the test kind `test.probe` for `machineId`, created through this process's data
   * composition: its write raises the machine's nudge, as any process's write does.
   */
  | {
      op: 'createMachineCommand'
      workspaceId: string
      machineId: string
      commandId: string
      body: Record<string, unknown>
    }
  | { op: 'getMachineCommand'; workspaceId: string; commandId: string }
  /** A pending `machine.scan` effect record on `machineId`, written through this process. */
  | { op: 'createScanEffect'; workspaceId: string; machineId: string; effectId: string }
  | { op: 'getEffect'; workspaceId: string; effectId: string }
  /** The workspace's live holder (`sync_feed`, POD-8469): holder, address and owner number. */
  | { op: 'liveHolder'; workspaceId: string }
  /**
   * Take the workspace live for `holder` from whoever holds it now, as another process's load
   * does (POD-8469): one compare-and-set. Answers the new owner number.
   */
  | { op: 'takeLive'; workspaceId: string; holder: string; address: string }
  /** The machine's `machine_links` row in the workspace, or null. */
  | { op: 'linkRow'; workspaceId: string; machineId: string }
  /** The machine's stored availability in the workspace (`epoch`, `daemon`, …), or null. */
  | { op: 'availability'; workspaceId: string; machineId: string }
  /**
   * A detach write of machine availability as a registry with `epoch` makes it (POD-8180):
   * `daemon: false`, applied only where the stored record carries `epoch`.
   */
  | { op: 'replayDetach'; workspaceId: string; machineId: string; epoch: string }
  /** A pairing code of the workspace's first administrator, minted by its live registry here. */
  | { op: 'pairingCode'; workspaceId: string }
  /** A shell session of the workspace on `machineId`, created by its live registry here. */
  | { op: 'createSession'; workspaceId: string; machineId: string }
  /**
   * Seed a session row through the data composition, including in an api-only process. Its owner
   * is `ownerUserId`, or the workspace's earliest administrator.
   */
  | {
      op: 'seedSession'
      workspaceId: string
      sessionId: string
      machineId: string
      title: string
      ownerUserId?: string
    }
  /** One artifact member written straight to the workspace's files (POD-8091). */
  | {
      op: 'seedArtifact'
      workspaceId: string
      issueId: string
      artifactId: string
      path: string
      text: string
    }
  /** The session's MCP tool token in the workspace, made on first use (POD-8091). */
  | { op: 'toolToken'; workspaceId: string; sessionId: string }
  /**
   * A commit of the workspace whose application throws, in this process: the store marks the
   * workspace unhealthy (design point 17).
   */
  | { op: 'failCommit'; workspaceId: string }
  /**
   * Open a transaction of the workspace here, write one row in it, and keep it open for `ms`
   * (acceptance 10): answers once the row is written, while the transaction still holds.
   */
  | { op: 'holdWrite'; workspaceId: string; ms: number }
  /**
   * A transaction of the workspace whose after-commit effect waits `ms` and then reads the
   * store; the op's request hold ends when the transaction returns (acceptance 7). Answers what
   * the late read found: `read`, or the error it threw.
   */
  | { op: 'slowAfterCommit'; workspaceId: string; ms: number }
  /** Whether the workspace's pairing code row for `code` is still there (read only). */
  | { op: 'peekPairingCode'; workspaceId: string; code: string }
  /** Seal a secret in the workspace's vault, which stores its data key wrapped by this process's key. */
  | { op: 'sealSecret'; workspaceId: string }
  /** The workspace's job row, as stored; null when there is none. */
  | { op: 'jobRow'; workspaceId: string; kind: string; key: string }
  /** Drain the workspace in this process, live host first, with reason `moved` (POD-8092). */
  | { op: 'drain'; workspaceId: string }
  /** What this process holds now. */
  | { op: 'hosts' }
  /** The records this Core wrote whose message is one of `msgs` (POD-8104). */
  | { op: 'logRecords'; msgs: readonly string[] }
  /** This Core's log folder (POD-8104). */
  | { op: 'logDir' }
  /**
   * A job row of the workspace, due now: of a defined kind through `scheduleJob`, or, with
   * `unknown`, a raw row of a kind no process defines (its scan says so).
   */
  | {
      op: 'scheduleJob'
      workspaceId: string
      kind: string
      key: string
      payload?: unknown
      unknown?: boolean
    }

export interface CoreWorkspaceHosts {
  readonly data: WorkspaceHostCounts & { readonly ids: readonly string[] }
  readonly live: (WorkspaceHostCounts & { readonly ids: readonly string[] }) | null
  /** `SessionRegistry` objects this process has built since it started. */
  readonly registriesConstructed: number
  /** Recovery passes run by each live composition, by workspace. */
  readonly recoveryPasses: Readonly<Record<string, number>>
  /** `StoreDatabase` stores open in this process. */
  readonly stores: number
  /** Wake-up listeners of each on-demand workspace in this process's hub. */
  readonly wakeUpSubscribers: Readonly<Record<string, number>>
  /** Intervals running in this process (set and not cleared), counted from its start. */
  readonly intervals: number
  /** Loads whose `hydrate` the test made throw, so far. */
  readonly hydrateFaults: number
  /** The longest event-loop stall measured, in ms; null when not measured. */
  readonly loopStallMs: number | null
  /** Every drop and drain of this process so far, in order: which host, which workspace, why. */
  readonly dropped: readonly {
    readonly host: 'data' | 'live'
    readonly id: string
    readonly reason: string
  }[]
}
