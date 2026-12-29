import { type ChildProcess, spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { on, once } from 'node:events'
import { cp, lstat, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  type AgentKind,
  type AgentRuntimeState,
  type AgentState,
  asMachineId,
  type MachineId,
} from '@podium/model'
import {
  CAP_METADATA_DELTA,
  CAP_SYNC_HTTP_V1,
  CLIENT_WIRE_VERSION,
  createHandshakeDialer,
  type DialerDeps,
  type FeedResumeMessage,
  MachineChallenge,
  machineHelloTranscript,
  TRPC_REQUEST_HEADERS,
} from '@podium/protocol'
import { machinePublicKeyWire, signWithMachine } from '@podium/runtime/machine-credential'
import { mintSigningKeyPair, type SigningKeyPair } from '@podium/runtime/signing'
import { createTRPCClient, httpBatchLink, type TRPCClient } from '@trpc/client'
import WebSocket from 'ws'
import type { AppRouter } from '../router'
import { WORKSPACE_ID_HEADER } from '../workspace-edge'
import type { CoreApiAloneOp } from './core-test-api-alone'
import type { CoreAttentionPushOp } from './core-test-attention-push'
import type { CoreDeliveryOp } from './core-test-delivery'
import type { CoreEffectOp } from './core-test-effects'
import type { CoreGitWatchOp } from './core-test-git-watch'
import type { CoreMachineQueriesOp } from './core-test-machine-queries'
import type { CoreMachineReportsOp } from './core-test-machine-reports'
import type { CoreMemoryRefreshOp } from './core-test-memory-refresh'
import { type CoreWorkspaceOp, ON_DEMAND_WORKSPACES_ENV } from './core-test-on-demand'
import type { CoreQueuedInputOp } from './core-test-queued-input'
import type { CoreRecurringTimerOp } from './core-test-recurring-timers'
import type { CoreSavedReadingsOp } from './core-test-saved-readings'
import type { CoreSettingsOp } from './core-test-settings'
import { liveDial } from './live-dial'
import type { MailMove } from './mail-move'
import type { TestStoreEngine } from './pg-test-database'
import type { CoreSessionFollowUpOp } from './session-follow-ups'
import { SYNC_WIRE_HEADERS } from './sync-wire-header'

/** Test-only setup and observation of real waiting-mail attempts (POD-7848). */
export type CoreMailMoveOp =
  | { op: 'seed'; machineId: string; inferred?: boolean }
  | { op: 'move'; move: MailMove }
  | { op: 'attempts' }
  /** Run every `messages.deliver` row once in this process (POD-7917). */
  | { op: 'deliver' }
  | { op: 'state' }

/** One step of a guard's effect-once scenario inside a Core (POD-7911, `effect-once-scenarios.ts`). */
export type CoreEffectOnceOp =
  | { op: 'seed'; scenario: string; machineId: string }
  | { op: 'trigger'; scenario: string }
  | { op: 'count'; scenario: string }

export interface CoreMailMoveAttempt {
  readonly messageId: string
  readonly pid: number
  readonly at: number
  /** The reaction or job kind whose run attempted it (`messages.deliver`), or null. */
  readonly reaction: string | null
}

/** A machine-command operation a test runs inside a Core (POD-7688); see `core-test-process.ts`. */
export type CoreMachineCommandOp =
  | {
      op: 'create'
      command: {
        id: string
        machineId: string
        partition: string
        body: unknown
        startBy?: number
      }
    }
  | { op: 'get'; commandId: string }
  | { op: 'cancel'; commandId: string }

/**
 * A background-job operation inside a Core (POD-7291): schedule a test kind in the Core's
 * workspace, read a job row, list the test jobs' run markers (`<key>|<pid>|<attempt>`), or read
 * the Core's runners and background worker child (`ServerHandle.jobs`).
 */
export type CoreJobOp =
  | { op: 'recurringTimer'; input: CoreRecurringTimerOp }
  | { op: 'attentionPush'; input: CoreAttentionPushOp }
  | { op: 'quotaHistory'; action: 'record' | 'count'; resetsAtMs?: number }
  | {
      op: 'housekeeping'
      action:
        | 'seed-events'
        | 'remaining'
        | 'seed-message'
        | 'message'
        | 'seed-automation'
        | 'seed-automation-machine'
        | 'steward-event'
        | 'hold-job-finish'
        | 'automation-runs'
      rows?: number
      kind?: string
      key?: string
      sessionId?: string
      due?: number
    }
  | {
      op: 'schedule'
      kind: string
      key: string
      payload: unknown
      delayMs?: number
      install?: boolean
    }
  | { op: 'row'; kind: string; key: string }
  | { op: 'marks' }
  | { op: 'diagnostics' }

/** What `jobDiagnostics` reads: the Core's runners and its child. */
export interface CoreJobDiagnostics {
  readonly runners: readonly {
    readonly holder: string
    readonly lane: string
    readonly kinds: Readonly<
      Record<
        string,
        {
          runs: number
          failed: number
          lastError?: string
        }
      >
    >
    readonly notTakenHere: readonly { kind: string; reason: string }[]
  }[]
  readonly backgroundWorker?: {
    readonly name: string
    readonly state: string
    readonly pid?: number
    readonly restarts: number
  }
}

/** A session-row operation a test runs inside a Core (POD-7684); see `core-test-process.ts`. */
/**
 * A member, through one Core's identity (POD-7288): `add` invites and accepts a new member and
 * signs them in (the reply carries their cookie); `setRole`, `disable` and `remove` act as the
 * first administrator; `connections` reports that Core's sockets of the member; `rechecks` how
 * many times a member-access signal made that Core recheck a member's sockets.
 */
export type CoreMemberOp =
  | { op: 'add'; role: 'admin' | 'member'; name: string }
  | { op: 'setRole'; memberId: string; role: 'admin' | 'member' }
  | { op: 'disable'; memberId: string }
  | { op: 'enable'; memberId: string }
  | { op: 'remove'; memberId: string }
  /** Seed and read a sealed test credential belonging to this member (POD-7850). */
  | { op: 'credential'; memberId: string }
  | { op: 'credentialState'; credentialId: string }
  | { op: 'vaultStatus' }
  /**
   * The sealed secrets this process opens, as digests: the workspace's tool token key (minted
   * sealed on first use) and the installation key; and whether no row is left plain (POD-8454).
   */
  | { op: 'sealedSecretDigests' }
  /** Seal the install secrets still in plain text in this process, as the job does (POD-8454). */
  | { op: 'sealInstallSecrets' }
  | { op: 'useMachine'; memberId: string; machineId: string }
  /** Give a member a verb on a credential, as its owner (POD-8188). */
  | { op: 'shareCredential'; credentialId: string; memberId: string; verb: 'use' | 'manage' }
  | { op: 'connections'; memberId: string }
  /**
   * The identity catch-up's write of a membership the platform ended (POD-8449): what lane
   * `identity` applies in the background worker, through `applyMembership`, at a version above
   * every one the workspace has applied. Run in any process; the membership itself is not changed.
   */
  | { op: 'catchUpRemoved'; memberId: string }
  | { op: 'rechecks' }
  /** POD-7766: how many visibility re-checks the member follower ran (signal or poll heal). */
  | { op: 'visibilityRechecks' }

/** One Core's socket of a member, as `member({ op: 'connections' })` reports it. */
export interface CoreMemberConnection {
  readonly id: string
  readonly role: string
  /** The member's authorization generation the socket holds; null until first read. */
  readonly authzGeneration: number | null
}

export type CoreSessionRowOp =
  | CoreSessionFollowUpOp
  | {
      op: 'seed'
      row: {
        sessionId: string
        machineId: string
        status: 'live' | 'starting' | 'exited' | 'hibernated'
        agentKind?: AgentKind
        agentState?: AgentRuntimeState
        ownerUserId?: string
        /** A parked agent's conversation (POD-7680). */
        resume?: { kind: string; value: string }
        /** The issue the session works on (POD-8004). */
        issueId?: string
        /** The sign-in it runs on (POD-8188). */
        credentialId?: string
        /** The driver it asks for (POD-8361: Codex on a ChatGPT plan runs `codex-app-server`). */
        requestedDriverId?: string
      }
    }
  | { op: 'read'; sessionId: string }
  /** What the session does now, saved and signalled as its machine's report is, with no reaction.
   *  Answers how many entries that added to the change log. */
  | { op: 'agentState'; sessionId: string; state: AgentState }

/**
 * A session operation a test runs inside a Core (POD-7682): create a session on a machine, read
 * what the Core's database holds for it (its agent state and its observer lease copy), or read an
 * effect record (POD-7675).
 */
export type CoreSessionOp =
  /** Queue through the real inbox; optionally stop in its first post-commit callback. */
  | { op: 'queuedWake'; action: 'queue' | 'state'; holdAfterCommit?: boolean }
  /** The queued input retry (POD-7916): see `core-test-queued-input.ts`. */
  | { op: 'queuedInput'; input: CoreQueuedInputOp }
  /** The message delivery job (POD-7917): see `core-test-delivery.ts`. */
  | { op: 'delivery'; input: CoreDeliveryOp }
  /** Lock-mail atomicity and recovery through the production services (POD-7852). */
  | {
      op: 'lockMail'
      action: 'prepare' | 'grant' | 'rows' | 'deliver'
      issueId: string
      name: string
      holdAfterCommit?: boolean
    }
  | {
      op: 'create'
      machineId: string
      agentKind: string
      issueId?: string
      ownerUserId?: string
      credentialId?: null
    }
  | { op: 'read'; sessionId: string }
  /**
   * The session's open asks as this process reads them from the database, and how many agent
   * state changes this process's interaction service handled (POD-8108).
   */
  | { op: 'interactions'; sessionId: string }
  /** This process's machine report counters (POD-7725). */
  | { op: 'reportCounters' }
  /** A fixture code minted directly by the machine process for the first administrator. */
  | { op: 'pairingCode' }
  /** A repository row of `machineId`, written through the workspace's ledger (POD-8102). */
  | { op: 'addRepo'; machineId: string; path: string }
  /**
   * Freeze this process with SIGSTOP right after the next `sessionCwd` report's transaction
   * commits, before anything that runs after the commit (POD-8004). Kill it to crash it there.
   */
  | { op: 'stopAfterCwdCommit' }
  /** An effect record as the Core's database holds it (POD-7675), or null. */
  | { op: 'effect'; effectId: string }
  /**
   * An issue with its own worktree on `machineId`, in a repository of that machine, closed when
   * `close` is set (POD-8015): the close asks for the worktree's removal.
   */
  | { op: 'worktreeIssue'; machineId: string; slug: string; close: boolean }
  /**
   * Change the workspace's hibernation policy through the settings service, as a person's save
   * does (POD-7681); answers the policy revision after the commit.
   */
  | { op: 'setHibernation'; patch: Record<string, unknown> }
  /** Hibernate the session through this Core (POD-7756): its answer, and its park commands. */
  | { op: 'hibernate'; sessionId: string }
  /** One pass of the session's lifecycle controller in this process (POD-7680). */
  | { op: 'reconcile'; sessionId: string }
  /** The session's newest `session.run` command as the Core's database holds it, or null. */
  | { op: 'newestRun'; sessionId: string }
  /** Ask this Core for a restart of a live session (POD-7759): the resume answer. */
  | { op: 'restart'; sessionId: string }
  /** The session's message ledger rows and queued rows, for a test's diagnostics. */
  | { op: 'messages'; sessionId: string }
  /**
   * The session ids this process's message delivery re-checked after a saved session change,
   * since it started (POD-7843: the local refresh, whichever process saved it).
   */
  | { op: 'eligibilityChecked' }
  /**
   * What this process's local refresh told a `session` listener registered after boot: each
   * pass's ids, or `all` when the feed lost track (POD-7944).
   */
  | { op: 'localRefreshTold' }
  /**
   * The conversation's server-side readers in this process (POD-9056): `append` stores items
   * in `chat_items` as a machine's report does; `tail` is the credential switch's hand-off
   * tail; `questionStored` is the synthesis that runs once a question item is stored; `answer`
   * is a typed answer's delivery (its options, then the menu).
   */
  | {
      op: 'conversation'
      sessionId: string
      action: 'append'
      items: readonly {
        id: string
        cursor?: string
        role: string
        text: string
        toolName?: string
        toolInputJson?: string
      }[]
    }
  | { op: 'conversation'; sessionId: string; action: 'tail'; limit: number }
  | { op: 'conversation'; sessionId: string; action: 'questionStored' }
  | { op: 'conversation'; sessionId: string; action: 'answer'; answer: string }
  /** The session's tool token in clear text, made in this process on first use (POD-7776). */
  | { op: 'toolToken'; sessionId: string }
  /** The session this process resolves a tool token to, as its `/mcp` route does, or null. */
  | { op: 'toolTokenSession'; token: string }

export type CoreTestCommand =
  | ({ type: 'mailMove'; id: number } & CoreMailMoveOp)
  | ({ type: 'effectOnce'; id: number } & CoreEffectOnceOp)
  | { type: 'setWakeUpsDropped'; id: number; dropped: boolean }
  /** The serving edge's log tail of the Core's workspace, and its wake-up subscriptions (POD-7288). */
  | { type: 'feedTail'; id: number }
  | ({ type: 'session'; id: number } & CoreSessionOp)
  | { type: 'watchWakeUps'; id: number }
  /** Write the test-only machine setting (POD-7689) and tell the settings service it changed. */
  | {
      type: 'changeTestSetting'
      id: number
      machineId: string
      entry: { revision: number; value: unknown } | null
    }
  /** Read one machine setting's delivery state row (POD-7689). */
  | { type: 'readTestSettingState'; id: number; machineId: string }
  | ({ type: 'machineCommand'; id: number } & CoreMachineCommandOp)
  /** Write a session row of a machine, or read one (POD-7684): the store, as any process sees it. */
  | ({ type: 'sessionRow'; id: number } & CoreSessionRowOp)
  | ({ type: 'member'; id: number } & CoreMemberOp)
  | ({ type: 'job'; id: number } & CoreJobOp)
  | ({ type: 'effect'; id: number } & CoreEffectOp)
  | ({ type: 'gitWatch'; id: number } & CoreGitWatchOp)
  /** A Sync process's executed statements (POD-7766), keyed by their SQL; `reset` starts over. */
  | { type: 'syncStatements'; id: number; reset: boolean }
  /** A write through a Sync process's own store connection, which must fail (POD-7766). */
  | { type: 'syncWrite'; id: number }
  /** Delete the change log at and below `thresholdSeq` on a writing process (POD-7766). */
  | { type: 'pruneLog'; id: number; thresholdSeq: number }
  /** The Sync child's state on the Core's `/version`, and the child's own `/version` (POD-7767). */
  | { type: 'syncChild'; id: number }
  /** Watch this Core's event loop (`start`), or stop and answer its longest block (`stop`). */
  | { type: 'loopLag'; id: number; op: 'start' | 'stop' }
  | ({ type: 'memoryRefresh'; id: number } & CoreMemoryRefreshOp)
  /** A machine report handshake or batch of the test kind `test.item`, or its rows (POD-8012). */
  | ({ type: 'machineReports'; id: number } & CoreMachineReportsOp)
  /** Machine queries and `machine_links` in one process (POD-8030). */
  | ({ type: 'machineQueries'; id: number } & CoreMachineQueriesOp)
  /** One named workspace of a Core that loads its workspaces on demand (POD-8102). */
  | ({ type: 'workspace'; id: number } & CoreWorkspaceOp)
  | ({ type: 'savedReadings'; id: number } & CoreSavedReadingsOp)
  /** The workspace's deployment settings in one process (POD-8387): a write, or its readers. */
  | ({ type: 'settings'; id: number } & CoreSettingsOp)
  /** The api-alone harness's operations (POD-8185): see `core-test-api-alone.ts`. */
  | ({ type: 'apiAlone'; id: number } & CoreApiAloneOp)
export type CoreTestReply =
  | { type: 'mailMoveDone'; id: number; value?: unknown; error?: string }
  | { type: 'effectOnceDone'; id: number; value?: unknown; error?: string }
  | { type: 'ready'; port: number; workspaceId: string; cookie?: string }
  | { type: 'wakeUpsDropped'; id: number; count: number }
  | { type: 'feedTailState'; id: number; state: CoreFeedTailState }
  | { type: 'watchingWakeUps'; id: number }
  | { type: 'wakeUp'; workspaceId: string }
  | { type: 'testSettingChanged'; id: number; result: string }
  | { type: 'testSettingState'; id: number; state: unknown }
  | { type: 'machineCommandDone'; id: number; value?: unknown; error?: string }
  | { type: 'sessionDone'; id: number; value?: unknown; error?: string }
  | { type: 'sessionRowDone'; id: number; value?: unknown; error?: string }
  | { type: 'memberDone'; id: number; value?: unknown; error?: string }
  | { type: 'jobDone'; id: number; value?: unknown; error?: string }
  | { type: 'effectDone'; id: number; value?: unknown; error?: string }
  | { type: 'gitWatchDone'; id: number; value?: unknown; error?: string }
  | { type: 'syncStatementsDone'; id: number; value: string[] }
  | { type: 'syncWriteDone'; id: number; error?: string }
  | { type: 'pruneLogDone'; id: number; deleted: number }
  | { type: 'syncChildDone'; id: number; value?: CoreSyncChild; error?: string }
  | { type: 'loopLagDone'; id: number; maxMs: number }
  | { type: 'memoryRefreshDone'; id: number; value?: unknown; error?: string }
  | { type: 'machineReportsDone'; id: number; value?: unknown; error?: string }
  | { type: 'machineQueriesDone'; id: number; value?: unknown; error?: string }
  | { type: 'workspaceDone'; id: number; value?: unknown; error?: string }
  | { type: 'savedReadingsDone'; id: number; value?: unknown; error?: string }
  | { type: 'settingsDone'; id: number; value?: unknown; error?: string }
  | { type: 'apiAloneDone'; id: number; value?: unknown; error?: string }

/** A Core's Sync child (POD-7767): its supervisor's view, and the child's own `/version`. */
export interface CoreSyncChild {
  readonly component: {
    state: string
    ready: boolean
    restarts: number
    sockets: number
    pid?: number
    reason?: string
  }
  /** Where the child listens while it is ready. */
  readonly address?: { unix?: string; port?: number }
  /** The child's `/version` over its private listener; null while it is not ready. */
  readonly version: {
    role: string
    sockets: number
    compositions: number
    started: string[]
  } | null
}

/** A Core's log tail of its workspace (POD-7288), as `feedTail` reports it. */
export interface CoreFeedTailState {
  /** Whether the Core follows the workspace's log: while a socket of it is held there. */
  readonly following: boolean
  /** Log reads the tail issued since the Core started. */
  readonly reads: number
  /** The last sequence the tail handed on, while following. */
  readonly position: number | null
  /** The serving edge's live subscriptions to the workspace's wake-up. */
  readonly wakeUpSubscriptions: number
}

/** How a Core runs its background jobs (POD-7291); see `startCoreTestCluster`. */
interface CoreJobOptions {
  readonly backgroundWorker?: 'child' | 'inline' | 'off'
  /** Start the Sync child and relay `/feed` to it, as a self-hosted server does (POD-7767). */
  readonly syncChild?: boolean
  readonly pollMs?: number
  readonly stallMs?: number
  readonly reactions?: boolean
}

/** A Core's wake-ups for its workspace, as a test watches them (`watchWakeUps`). */
export interface CoreWakeUpWatch {
  /** Wake-ups received since the watch began. */
  count(): number
  /** Resolve once `count()` has reached `count`; reject after `timeoutMs`. */
  reach(count: number, timeoutMs?: number): Promise<void>
}

const CORE_TEST_OPERATOR_TOKEN = 'core-test-diagnostics-token-with-32-characters'

export interface CoreTestRoute {
  readonly pid: number
  readonly httpUrl: string
  /** Operator diagnostics on hosted processes; ordinary version on self-hosted fixtures. */
  readonly diagnosticsUrl?: string
  readonly clientSocketUrl: string
  /** The Sync process's saved-data socket (POD-7766); a 404 on every other process. */
  readonly feedSocketUrl: string
  readonly daemonSocketUrl: string
  /** The workspace the Core loaded; every request and socket names it, as a hosted deployment does. */
  readonly workspaceId: string
  /** A signed-in browser arriving through the fixture's trusted proxy hop. */
  readonly clientHeaders: Readonly<Record<string, string>>
}

/** Read this fixture's process figures with its operator credential, never a member cookie. */
export async function fetchCoreDiagnostics(route: CoreTestRoute): Promise<Response> {
  const response = await fetch(route.diagnosticsUrl ?? `${route.httpUrl}/version`, {
    headers: { authorization: `Bearer ${CORE_TEST_OPERATOR_TOKEN}` },
  })
  if (!response.ok) throw new Error(`process diagnostics: HTTP ${response.status}`)
  return response
}

export interface CoreTestDaemon {
  readonly machineId: MachineId
  readonly key: SigningKeyPair
}

const proxyHeaders = { 'x-forwarded-proto': 'https' }

/**
 * The headers of a request reaching the hosted Core through the fixture's trusted proxy hop. A
 * hosted server refuses a request that names no workspace (`workspace_required`, since
 * c23d430b86), so the hop names the one the Core loaded, as a hosted deployment does.
 */
function routedHeaders(workspaceId: string): Record<string, string> {
  return { ...proxyHeaders, [WORKSPACE_ID_HEADER]: workspaceId }
}

async function openDaemonSocket(
  route: CoreTestRoute,
  options: DialerDeps,
  key?: SigningKeyPair,
  headers?: Record<string, string>,
) {
  const dialer = createHandshakeDialer({ ...options, peerRole: 'machine' })
  const hello = dialer.hello()
  const socket = new WebSocket(liveDial(route.daemonSocketUrl), {
    headers: { ...routedHeaders(route.workspaceId), ...headers },
  })
  socket.once('open', () => socket.send(JSON.stringify(hello)))
  // How the server closed it, for a test that reads the close code (POD-8180).
  let closedWith = ''
  socket.once('close', (code, reason) => {
    closedWith = ` (${code} ${reason.toString()})`
  })
  try {
    const frames = on(socket, 'message', { signal: AbortSignal.timeout(5000), close: ['close'] })
    for await (const [raw] of frames) {
      const frame = raw.toString()
      const challenge = MachineChallenge.safeParse(JSON.parse(frame))
      if (challenge.success) {
        const { nonce, installationId, connectionId, machineId } = challenge.data
        if (
          !key ||
          hello.credential.kind !== 'machineKey' ||
          machineId !== hello.credential.machineHint
        ) {
          throw new Error('Unexpected daemon key challenge')
        }
        socket.send(
          JSON.stringify({
            ...hello,
            credential: {
              ...hello.credential,
              proof: {
                nonce,
                installationId,
                connectionId,
                signature: signWithMachine(key, machineHelloTranscript(challenge.data)),
              },
            },
          }),
        )
        continue
      }
      const reply = dialer.receive(frame)
      if (reply.action === 'established') return { socket, reply }
      throw new Error(`Daemon handshake ${JSON.stringify(reply)}`)
    }
    throw new Error(`Daemon socket closed during handshake${closedWith}`)
  } catch (cause) {
    if (socket.readyState === WebSocket.CONNECTING) socket.once('error', () => {})
    socket.terminate()
    // The handshake's answer is part of the message: a test asserts the refusal's reason.
    const why = cause instanceof Error ? `: ${cause.message}` : ''
    throw new Error(`Could not connect daemon to Core ${route.daemonSocketUrl}${why}`, { cause })
  }
}

function waitForReply<Reply extends CoreTestReply>(
  child: ChildProcess,
  matches: (reply: CoreTestReply) => reply is Reply,
  describe: () => string,
  timeoutMs: number,
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer)
      child.off('message', onMessage)
      child.off('close', onClose)
    }
    const fail = (reason: string) => {
      finish()
      reject(new Error(`${reason}: ${describe()}`))
    }
    const onMessage = (message: unknown) => {
      const reply = message as CoreTestReply
      if (!matches(reply)) return
      finish()
      resolve(reply)
    }
    const onClose = (code: number | null, signal: NodeJS.Signals | null) =>
      fail(`Core exited (${signal ?? code})`)
    const timer = setTimeout(() => fail('Timed out waiting for Core'), timeoutMs)
    child.on('message', onMessage)
    child.once('close', onClose)
  })
}

type CoreOutput = (index: number, stream: 'stdout' | 'stderr', chunk: Buffer) => void

function spawnCore(
  index: number,
  root: string,
  /** The Postgres URL; on SQLite every Core opens the first Core's state directory's file. */
  databaseUrl: string | undefined,
  signIn: { cookie?: string },
  wakeUpPollMs: number | undefined,
  machineSettings = false,
  roles: string | undefined = undefined,
  jobs: CoreJobOptions = {},
  effectMode?: 'execute' | 'observe',
  /** More environment for this process, set last (POD-7901: a deployment's own settings). */
  extraEnv: Readonly<Record<string, string>> = {},
  sharedStateDirectory = false,
  onOutput?: CoreOutput,
) {
  // SQLITE: ONE FILE, SEVERAL WRITERS (POD-7704). Every Core shares the first one's state
  // directory, so its database file and its local wake-up socket; the first boots the file and
  // serves the socket, every other opens it as a second writer. On Postgres each Core keeps a
  // state directory of its own, and the database is the URL's.
  const sqlite = databaseUrl === undefined
  const stateDir = join(root, sqlite || sharedStateDirectory ? '0' : String(index))
  // Keep the test runtime's live-state guard and replace the deployment settings.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('PODIUM_')),
  )
  const child = spawn(
    process.execPath,
    [
      '--no-env-file',
      '--conditions=@podium/source',
      // The Sync process is a program of its own (POD-7766).
      fileURLToPath(
        new URL(
          roles === 'sync' ? './core-test-sync-process.ts' : './core-test-process.ts',
          import.meta.url,
        ),
      ),
    ],
    {
      env: {
        ...env,
        PODIUM_DEVELOPMENT: '1',
        PODIUM_OPERATOR_TOKENS: JSON.stringify({ test_operator: CORE_TEST_OPERATOR_TOKEN }),
        PODIUM_TEST_RUNTIME: process.env.PODIUM_TEST_RUNTIME,
        PODIUM_LIVE_STATE_DIR: process.env.PODIUM_LIVE_STATE_DIR,
        // The connect key the test's dials mint their tokens with (test-support/live-dial.ts).
        PODIUM_LIVE_CONNECT_KEY: process.env.PODIUM_LIVE_CONNECT_KEY,
        PODIUM_STATE_DIR: stateDir,
        PODIUM_VAULT_KEY_FILE: join(root, 'vault.key'),
        PODIUM_DATABASE_URL: databaseUrl,
        PODIUM_CORE_TEST_EFFECTS: effectMode,
        PODIUM_CORE_TEST_SIGN_IN: signIn.cookie === undefined ? '1' : '0',
        // The cluster's one sign-in, for a request a process sends to its own route.
        ...(signIn.cookie === undefined ? {} : { PODIUM_CORE_TEST_COOKIE: signIn.cookie }),
        PODIUM_MODE: 'all-in-one',
        PODIUM_HOST: '127.0.0.1',
        PODIUM_NO_RELAY: '1',
        PODIUM_CONNECT: 'off',
        PODIUM_TELEMETRY: 'off',
        PODIUM_UPDATE_FEED_POLLING: 'off',
        ...(wakeUpPollMs === undefined ? {} : { PODIUM_WAKE_UP_POLL_MS: String(wakeUpPollMs) }),
        ...(sqlite && index > 0 ? { PODIUM_STORE_SECOND_WRITER: '1' } : {}),
        ...(machineSettings ? { PODIUM_CORE_TEST_MACHINE_SETTINGS: '1' } : {}),
        ...(roles === undefined ? {} : { PODIUM_SERVER_ROLES: roles }),
        ...(jobs.backgroundWorker === undefined
          ? {}
          : { PODIUM_CORE_TEST_BACKGROUND_WORKER: jobs.backgroundWorker }),
        ...(jobs.syncChild ? { PODIUM_CORE_TEST_SYNC_CHILD: '1' } : {}),
        ...(jobs.pollMs === undefined ? {} : { PODIUM_JOB_POLL_MS: String(jobs.pollMs) }),
        // `CORE_TEST_REACTIONS_ENV` of core-test-job-kinds.ts, which this file does not load.
        ...(jobs.reactions === true ? { PODIUM_CORE_TEST_REACTIONS: '1' } : {}),
        ...(jobs.stallMs === undefined
          ? {}
          : {
              PODIUM_CORE_TEST_WORKER_STALL_MS: String(jobs.stallMs),
              PODIUM_BACKGROUND_WORKER_HEARTBEAT_MS: String(Math.max(50, jobs.stallMs / 6)),
            }),
        // Short stop graces (POD-8483): a cluster stops its processes often. A test of the stop
        // itself sets the ones it measures (`env`).
        PODIUM_API_STOP_GRACE_MS: '1000',
        PODIUM_WORKER_STOP_GRACE_MS: '1000',
        PODIUM_SYNC_STOP_WINDOW_MS: '500',
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    },
  )
  let output = ''
  const capture = (data: Buffer | Error) => {
    output = (output + data.toString()).slice(-8000)
  }
  child.stdout?.on('data', capture)
  child.stderr?.on('data', capture)
  child.on('error', capture)
  if (onOutput) {
    child.stdout?.on('data', (chunk: Buffer) => onOutput(index, 'stdout', chunk))
    child.stderr?.on('data', (chunk: Buffer) => onOutput(index, 'stderr', chunk))
  }
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('close', (code, signal) => resolve({ code, signal }))
  })
  const describe = (waitingFor: string) => `process ${index}, ${waitingFor}\n${output}`
  let requestedExit: 'SIGKILL' | 'SIGTERM' | undefined
  const isRunning = () => child.exitCode === null && child.signalCode === null && !requestedExit
  const requestExit = (signal: 'SIGKILL' | 'SIGTERM') => {
    if (isRunning() && child.kill(signal)) requestedExit = signal
  }
  const checkExit = async () => {
    const { code, signal } = await exited
    if (!requestedExit) {
      throw new Error(`Core exited unexpectedly (${signal ?? code}): ${describe('checking exit')}`)
    }
    const expected =
      requestedExit === 'SIGTERM' ? code === 0 && signal === null : signal === 'SIGKILL'
    if (!expected) {
      throw new Error(`Core shutdown failed (${signal ?? code}): ${describe('closing')}`)
    }
  }

  let route: CoreTestRoute | undefined
  const ready = waitForReply(
    child,
    (reply) => reply.type === 'ready',
    () => describe('starting the server and workers'),
    30_000,
  ).then(({ port, workspaceId, cookie }) => {
    if (child.pid === undefined) throw new Error('Core reported ready without a process ID')
    signIn.cookie ??= cookie
    // A process without the `api` role holds no identity to sign in with (POD-8102): the first
    // process that has it signs in, and a cluster of workers alone has no browser sign-in.
    // A Core that loads its workspaces on demand holds none at start, so it signs nobody in.
    const signsIn =
      (roles === undefined || roles.split(',').includes('api')) &&
      extraEnv[ON_DEMAND_WORKSPACES_ENV] === undefined
    if (!signIn.cookie && signsIn)
      throw new Error('Core fixture did not establish its browser sign-in')
    const address = `127.0.0.1:${port}`
    route = {
      pid: child.pid,
      httpUrl: `http://${address}`,
      diagnosticsUrl: `http://${address}${extraEnv.PODIUM_CORE_TEST_SELF_HOSTED === '1' ? '/version' : '/operator/version'}`,
      clientSocketUrl: `ws://${address}/client?cap=${CAP_SYNC_HTTP_V1}`,
      feedSocketUrl: `ws://${address}/feed?cap=${CAP_SYNC_HTTP_V1}`,
      daemonSocketUrl: `ws://${address}/daemon`,
      workspaceId,
      clientHeaders: {
        ...TRPC_REQUEST_HEADERS,
        ...SYNC_WIRE_HEADERS,
        ...routedHeaders(workspaceId),
        ...(signIn.cookie === undefined ? {} : { cookie: signIn.cookie }),
      },
    }
    return route
  })

  let requestId = 0
  return {
    ready,
    isRunning,
    output: () => output,
    route: () => (isRunning() ? route : undefined),
    async kill() {
      requestExit('SIGKILL')
      await checkExit()
    },
    async close() {
      requestExit('SIGTERM')
      // More than a pool process's default stop grace (20 s, POD-8483) and the server's wait for
      // its worker child (`backgroundWorkerStopBoundMs`) with 3 s to close after it: a run that
      // uses the whole bound still exits in order (POD-8106).
      const timeout =
        requestedExit === 'SIGTERM' ? setTimeout(() => child.kill('SIGKILL'), 30_000) : undefined
      try {
        await checkExit()
      } finally {
        clearTimeout(timeout)
      }
    },
    async setWakeUpsDropped(dropped: boolean) {
      const id = ++requestId
      const reply = waitForReply(
        child,
        (reply): reply is Extract<CoreTestReply, { type: 'wakeUpsDropped' }> =>
          reply.type === 'wakeUpsDropped' && reply.id === id,
        () => describe('setting wake-up delivery'),
        5000,
      )
      child.send({ type: 'setWakeUpsDropped', id, dropped } satisfies CoreTestCommand)
      return (await reply).count
    },
    async syncStatements(reset: boolean): Promise<string[]> {
      const id = ++requestId
      const reply = waitForReply(
        child,
        (reply): reply is Extract<CoreTestReply, { type: 'syncStatementsDone' }> =>
          reply.type === 'syncStatementsDone' && reply.id === id,
        () => describe('reading the Sync process statements'),
        5000,
      )
      child.send({ type: 'syncStatements', id, reset } satisfies CoreTestCommand)
      return (await reply).value
    },
    async pruneLog(thresholdSeq: number): Promise<number> {
      const id = ++requestId
      const reply = waitForReply(
        child,
        (reply): reply is Extract<CoreTestReply, { type: 'pruneLogDone' }> =>
          reply.type === 'pruneLogDone' && reply.id === id,
        () => describe('pruning the change log'),
        10_000,
      )
      child.send({ type: 'pruneLog', id, thresholdSeq } satisfies CoreTestCommand)
      return (await reply).deleted
    },
    async loopLag(op: 'start' | 'stop'): Promise<number> {
      const id = ++requestId
      const reply = waitForReply(
        child,
        (reply): reply is Extract<CoreTestReply, { type: 'loopLagDone' }> =>
          reply.type === 'loopLagDone' && reply.id === id,
        () => describe('watching the event loop'),
        5000,
      )
      child.send({ type: 'loopLag', id, op } satisfies CoreTestCommand)
      return (await reply).maxMs
    },
    async syncChild(): Promise<CoreSyncChild> {
      const id = ++requestId
      const reply = waitForReply(
        child,
        (reply): reply is Extract<CoreTestReply, { type: 'syncChildDone' }> =>
          reply.type === 'syncChildDone' && reply.id === id,
        () => describe('reading the Sync child'),
        5000,
      )
      child.send({ type: 'syncChild', id } satisfies CoreTestCommand)
      const { value, error } = await reply
      if (error !== undefined || value === undefined) throw new Error(error ?? 'no Sync child')
      return value
    },
    async syncWrite(): Promise<string | undefined> {
      const id = ++requestId
      const reply = waitForReply(
        child,
        (reply): reply is Extract<CoreTestReply, { type: 'syncWriteDone' }> =>
          reply.type === 'syncWriteDone' && reply.id === id,
        () => describe('writing through the Sync process store'),
        5000,
      )
      child.send({ type: 'syncWrite', id } satisfies CoreTestCommand)
      return (await reply).error
    },
    async feedTail(): Promise<CoreFeedTailState> {
      const id = ++requestId
      const reply = waitForReply(
        child,
        (reply): reply is Extract<CoreTestReply, { type: 'feedTailState' }> =>
          reply.type === 'feedTailState' && reply.id === id,
        () => describe('reading the log tail'),
        5000,
      )
      child.send({ type: 'feedTail', id } satisfies CoreTestCommand)
      return (await reply).state
    },
    async changeTestSetting(
      machineId: string,
      entry: { revision: number; value: unknown } | null,
    ): Promise<string> {
      const id = ++requestId
      const reply = waitForReply(
        child,
        (reply): reply is Extract<CoreTestReply, { type: 'testSettingChanged' }> =>
          reply.type === 'testSettingChanged' && reply.id === id,
        () => describe('changing the test setting'),
        5000,
      )
      child.send({ type: 'changeTestSetting', id, machineId, entry } satisfies CoreTestCommand)
      return (await reply).result
    },
    async readTestSettingState(machineId: string): Promise<unknown> {
      const id = ++requestId
      const reply = waitForReply(
        child,
        (reply): reply is Extract<CoreTestReply, { type: 'testSettingState' }> =>
          reply.type === 'testSettingState' && reply.id === id,
        () => describe('reading the test setting state'),
        5000,
      )
      child.send({ type: 'readTestSettingState', id, machineId } satisfies CoreTestCommand)
      return (await reply).state
    },
    async workspace(op: CoreWorkspaceOp): Promise<unknown> {
      const id = ++requestId
      const reply = waitForReply(
        child,
        (reply): reply is Extract<CoreTestReply, { type: 'workspaceDone' }> =>
          reply.type === 'workspaceDone' && reply.id === id,
        () => describe('running a workspace operation'),
        20_000,
      )
      child.send({ type: 'workspace', id, ...op } satisfies CoreTestCommand)
      const done = await reply
      if (done.error !== undefined) throw new Error(done.error)
      return done.value
    },
    async session(op: CoreSessionOp): Promise<unknown> {
      const id = ++requestId
      const reply = waitForReply(
        child,
        (reply): reply is Extract<CoreTestReply, { type: 'sessionDone' }> =>
          reply.type === 'sessionDone' && reply.id === id,
        () => describe('running a session operation'),
        10_000,
      )
      child.send({ type: 'session', id, ...op } satisfies CoreTestCommand)
      const done = await reply
      if (done.error !== undefined) throw new Error(done.error)
      return done.value
    },
    async machineCommand(op: CoreMachineCommandOp): Promise<unknown> {
      const id = ++requestId
      const reply = waitForReply(
        child,
        (reply): reply is Extract<CoreTestReply, { type: 'machineCommandDone' }> =>
          reply.type === 'machineCommandDone' && reply.id === id,
        () => describe('running a machine-command operation'),
        10_000,
      )
      child.send({ type: 'machineCommand', id, ...op } satisfies CoreTestCommand)
      const done = await reply
      if (done.error !== undefined) throw new Error(done.error)
      return done.value
    },
    async member(op: CoreMemberOp): Promise<unknown> {
      const id = ++requestId
      const reply = waitForReply(
        child,
        (reply): reply is Extract<CoreTestReply, { type: 'memberDone' }> =>
          reply.type === 'memberDone' && reply.id === id,
        () => describe('running a member operation'),
        10_000,
      )
      child.send({ type: 'member', id, ...op } satisfies CoreTestCommand)
      const done = await reply
      if (done.error !== undefined) throw new Error(done.error)
      return done.value
    },
    async effect(op: CoreEffectOp): Promise<unknown> {
      const id = ++requestId
      const reply = waitForReply(
        child,
        (reply): reply is Extract<CoreTestReply, { type: 'effectDone' }> =>
          reply.type === 'effectDone' && reply.id === id,
        () => describe('running an effect operation'),
        20_000,
      )
      child.send({ type: 'effect', id, ...op } satisfies CoreTestCommand)
      const done = await reply
      if (done.error !== undefined) throw new Error(done.error)
      return done.value
    },
    async gitWatch(op: CoreGitWatchOp): Promise<unknown> {
      const id = ++requestId
      const reply = waitForReply(
        child,
        (reply): reply is Extract<CoreTestReply, { type: 'gitWatchDone' }> =>
          reply.type === 'gitWatchDone' && reply.id === id,
        () => describe('running a git watch operation'),
        20_000,
      )
      child.send({ type: 'gitWatch', id, ...op } satisfies CoreTestCommand)
      const done = await reply
      if (done.error !== undefined) throw new Error(done.error)
      return done.value
    },
    async mailMove(op: CoreMailMoveOp): Promise<unknown> {
      const id = ++requestId
      const reply = waitForReply(
        child,
        (reply): reply is Extract<CoreTestReply, { type: 'mailMoveDone' }> =>
          reply.type === 'mailMoveDone' && reply.id === id,
        () => describe('running a waiting-mail move operation'),
        10_000,
      )
      child.send({ type: 'mailMove', id, ...op } satisfies CoreTestCommand)
      const done = await reply
      if (done.error !== undefined) throw new Error(done.error)
      return done.value
    },
    async effectOnce(op: CoreEffectOnceOp): Promise<unknown> {
      const id = ++requestId
      const reply = waitForReply(
        child,
        (reply): reply is Extract<CoreTestReply, { type: 'effectOnceDone' }> =>
          reply.type === 'effectOnceDone' && reply.id === id,
        () => describe(`running effect-once step ${op.op} of ${op.scenario}`),
        // A trigger may wait out a bounded wait of its own (the ChatGPT renewal's 20 s).
        40_000,
      )
      child.send({ type: 'effectOnce', id, ...op } satisfies CoreTestCommand)
      const done = await reply
      if (done.error !== undefined) throw new Error(done.error)
      return done.value
    },
    async job(op: CoreJobOp): Promise<unknown> {
      const id = ++requestId
      const reply = waitForReply(
        child,
        (reply): reply is Extract<CoreTestReply, { type: 'jobDone' }> =>
          reply.type === 'jobDone' && reply.id === id,
        () => describe('running a job operation'),
        10_000,
      )
      child.send({ type: 'job', id, ...op } satisfies CoreTestCommand)
      const done = await reply
      if (done.error !== undefined) throw new Error(done.error)
      return done.value
    },
    async machineReports(op: CoreMachineReportsOp): Promise<unknown> {
      const id = ++requestId
      const reply = waitForReply(
        child,
        (reply): reply is Extract<CoreTestReply, { type: 'machineReportsDone' }> =>
          reply.type === 'machineReportsDone' && reply.id === id,
        () => describe('running a machine reports operation'),
        10_000,
      )
      child.send({ type: 'machineReports', id, ...op } satisfies CoreTestCommand)
      const done = await reply
      if (done.error !== undefined) throw new Error(done.error)
      return done.value
    },
    async apiAlone(op: CoreApiAloneOp): Promise<unknown> {
      const id = ++requestId
      const reply = waitForReply(
        child,
        (reply): reply is Extract<CoreTestReply, { type: 'apiAloneDone' }> =>
          reply.type === 'apiAloneDone' && reply.id === id,
        () => describe('running an api-alone operation'),
        30_000,
      )
      child.send({ type: 'apiAlone', id, ...op } satisfies CoreTestCommand)
      const done = await reply
      if (done.error !== undefined) throw new Error(done.error)
      return done.value
    },
    async machineQueries(op: CoreMachineQueriesOp): Promise<unknown> {
      const id = ++requestId
      const reply = waitForReply(
        child,
        (reply): reply is Extract<CoreTestReply, { type: 'machineQueriesDone' }> =>
          reply.type === 'machineQueriesDone' && reply.id === id,
        () => describe('running a machine queries operation'),
        30_000,
      )
      child.send({ type: 'machineQueries', id, ...op } satisfies CoreTestCommand)
      const done = await reply
      if (done.error !== undefined) throw new Error(done.error)
      return done.value
    },
    async savedReadings(op: CoreSavedReadingsOp): Promise<unknown> {
      const id = ++requestId
      const reply = waitForReply(
        child,
        (reply): reply is Extract<CoreTestReply, { type: 'savedReadingsDone' }> =>
          reply.type === 'savedReadingsDone' && reply.id === id,
        () => describe('running a saved readings operation'),
        10_000,
      )
      child.send({ type: 'savedReadings', id, ...op } satisfies CoreTestCommand)
      const done = await reply
      if (done.error !== undefined) throw new Error(done.error)
      return done.value
    },
    async settings(op: CoreSettingsOp): Promise<unknown> {
      const id = ++requestId
      const reply = waitForReply(
        child,
        (reply): reply is Extract<CoreTestReply, { type: 'settingsDone' }> =>
          reply.type === 'settingsDone' && reply.id === id,
        () => describe('running a settings operation'),
        10_000,
      )
      child.send({ type: 'settings', id, ...op } satisfies CoreTestCommand)
      const done = await reply
      if (done.error !== undefined) throw new Error(done.error)
      return done.value
    },
    async memoryRefresh(op: CoreMemoryRefreshOp): Promise<unknown> {
      const id = ++requestId
      const reply = waitForReply(
        child,
        (reply): reply is Extract<CoreTestReply, { type: 'memoryRefreshDone' }> =>
          reply.type === 'memoryRefreshDone' && reply.id === id,
        () => describe('running a memory refresh operation'),
        10_000,
      )
      child.send({ type: 'memoryRefresh', id, ...op } satisfies CoreTestCommand)
      const done = await reply
      if (done.error !== undefined) throw new Error(done.error)
      return done.value
    },
    async sessionRow(op: CoreSessionRowOp): Promise<unknown> {
      const id = ++requestId
      const reply = waitForReply(
        child,
        (reply): reply is Extract<CoreTestReply, { type: 'sessionRowDone' }> =>
          reply.type === 'sessionRowDone' && reply.id === id,
        () => describe('running a session-row operation'),
        10_000,
      )
      child.send({ type: 'sessionRow', id, ...op } satisfies CoreTestCommand)
      const done = await reply
      if (done.error !== undefined) throw new Error(done.error)
      return done.value
    },
    async watchWakeUps(): Promise<CoreWakeUpWatch> {
      const id = ++requestId
      let count = 0
      const waiters = new Set<() => void>()
      child.on('message', (message: CoreTestReply) => {
        if (message.type !== 'wakeUp') return
        count++
        for (const wake of [...waiters]) wake()
      })
      const reply = waitForReply(
        child,
        (reply): reply is Extract<CoreTestReply, { type: 'watchingWakeUps' }> =>
          reply.type === 'watchingWakeUps' && reply.id === id,
        () => describe('watching wake-ups'),
        5000,
      )
      child.send({ type: 'watchWakeUps', id } satisfies CoreTestCommand)
      await reply
      return {
        count: () => count,
        reach: (target, timeoutMs = 5000) =>
          new Promise<void>((resolve, reject) => {
            if (count >= target) return resolve()
            const timer = setTimeout(() => {
              waiters.delete(wake)
              reject(
                new Error(
                  `${count} of ${target} wake-ups within ${timeoutMs} ms: ${describe('wake-ups')}`,
                ),
              )
            }, timeoutMs)
            const wake = () => {
              if (count < target) return
              clearTimeout(timer)
              waiters.delete(wake)
              resolve()
            }
            waiters.add(wake)
          }),
      }
    },
  }
}

/**
 * Boot independent Core processes on one database: a Postgres database, or one SQLite file whose
 * first Core boots it and whose others open it as second writers (POD-7704). Two by default on
 * both engines.
 */
export async function startCoreTestCluster(
  engine: TestStoreEngine,
  {
    postgresProcesses = 2,
    sqliteProcesses = 2,
    wakeUpPollMs,
    machineSettings = false,
    effectExecutors,
    roles = {},
    backgroundWorker = {},
    jobPollMs,
    workerStallMs,
    reactions = false,
    syncChild = {},
    env = {},
    sharedStateDirectory = false,
    copyOf,
    selfHosted = false,
    onOutput,
  }: {
    /** Full, separate stdout and stderr, including boot and shutdown. output() keeps only a tail. */
    onOutput?: CoreOutput
    /**
     * Start on a COPY of another cluster's state (POD-8185, the api-alone harness's reference
     * process): its first process's state folder and vault key are copied into this cluster's
     * before the first start (sockets left out), and on Postgres `databaseUrl` names the copy of
     * its database (dropped with the other cluster's run). The cookie is that cluster's sign-in.
     */
    copyOf?: { readonly root: string; readonly databaseUrl?: string; readonly cookie: string }
    postgresProcesses?: number
    /** Use the self-hosted installation and its Sync child; hosted is the default. */
    selfHosted?: boolean
    /** Share local user files on Postgres too, for one deployment with separate server roles. */
    sharedStateDirectory?: boolean
    /** Core processes on the SQLite file: the first boots it, every other is a second writer. */
    sqliteProcesses?: number
    /**
     * The server roles of a process, by index (`PODIUM_SERVER_ROLES`); every role otherwise.
     * Process 0 signs the fixture's browser in, so it keeps the `api` role.
     */
    roles?: Readonly<Record<number, string>>
    /** Define the test-only machine settings (POD-7689) in every Core. */
    machineSettings?: boolean
    /** Enable the controlled test effect runner, on only these Core process indices. */
    effectExecutors?: readonly number[]
    /** Each Core's wake-up poll period (`PODIUM_WAKE_UP_POLL_MS`); the server default otherwise. */
    wakeUpPollMs?: number
    /**
     * Where a Core runs lane `worker` of the background jobs (POD-7291), by index: `child`, a
     * supervised background worker child, as a self-hosted server does; `inline`; `off`.
     * Unset: a worker-only Core runs them itself, every other runs none.
     */
    backgroundWorker?: Readonly<Record<number, 'child' | 'inline' | 'off'>>
    /** Each Core's job poll (`PODIUM_JOB_POLL_MS`); the runner's default otherwise. */
    jobPollMs?: number
    /** A background worker child that sends no heartbeat this long is restarted. */
    workerStallMs?: number
    /** Define the test reaction `test.session-saved` (POD-7842) in every Core and worker child. */
    reactions?: boolean
    /**
     * The Cores, by index, that start their Sync child and relay `/feed` to it (POD-7767), as a
     * self-hosted server does. On SQLite only one of them may: the child's socket is the file's.
     */
    syncChild?: Readonly<Record<number, boolean>>
    /** More environment of a process, by index, e.g. a deployment setting (POD-7901). */
    env?: Readonly<Record<number, Readonly<Record<string, string>>>>
  } = {},
) {
  const size = engine === 'pg' ? postgresProcesses : sqliteProcesses
  if (!Number.isSafeInteger(size) || size < 1) throw new Error('Invalid Core process count')

  const root = await mkdtemp(join(tmpdir(), 'podium-core-'))
  let database: { url: string; drop(): Promise<void> } | undefined
  const cores = new Map<number, ReturnType<typeof spawnCore>>()
  const signIn: { cookie?: string } = copyOf ? { cookie: copyOf.cookie } : {}
  let closing: Promise<void> | undefined

  function checkIndex(index: number): void {
    if (!Number.isInteger(index) || index < 0 || index >= size) {
      throw new Error(`No Core process at index ${index}`)
    }
  }

  function coreAt(index: number): ReturnType<typeof spawnCore> {
    checkIndex(index)
    const core = cores.get(index)
    if (!core?.route()) throw new Error(`Core process ${index} is not running`)
    return core
  }

  function route(index: number): CoreTestRoute {
    checkIndex(index)
    const endpoint = cores.get(index)?.route()
    if (!endpoint) throw new Error(`Core process ${index} is not running`)
    return endpoint
  }

  async function kill(index: number): Promise<void> {
    checkIndex(index)
    const core = cores.get(index)
    if (!core) return
    await core.kill()
    if (cores.get(index) === core) cores.delete(index)
  }

  /** Stop process `index` with SIGTERM, its ordered shutdown, which must end in exit code 0. */
  async function stop(index: number): Promise<void> {
    checkIndex(index)
    const core = cores.get(index)
    if (!core) return
    await core.close()
    if (cores.get(index) === core) cores.delete(index)
  }

  async function start(index: number): Promise<CoreTestRoute> {
    checkIndex(index)
    const previous = cores.get(index)
    if (previous && !previous.isRunning()) await kill(index)
    if (closing) throw new Error('Core test cluster is closed')
    const core =
      cores.get(index) ??
      spawnCore(
        index,
        root,
        database?.url,
        signIn,
        wakeUpPollMs,
        machineSettings,
        roles[index],
        {
          ...(backgroundWorker[index] === undefined
            ? {}
            : { backgroundWorker: backgroundWorker[index] }),
          ...(jobPollMs === undefined ? {} : { pollMs: jobPollMs }),
          ...(workerStallMs === undefined ? {} : { stallMs: workerStallMs }),
          ...(reactions ? { reactions } : {}),
          ...(syncChild[index] ? { syncChild: true } : {}),
        },
        effectExecutors === undefined
          ? undefined
          : effectExecutors.includes(index)
            ? 'execute'
            : 'observe',
        {
          ...(selfHosted ? { PODIUM_CORE_TEST_SELF_HOSTED: '1' } : {}),
          ...env[index],
        },
        sharedStateDirectory,
        onOutput,
      )
    cores.set(index, core)
    try {
      return await core.ready
    } catch (error) {
      if (core.isRunning() && cores.get(index) === core) await kill(index)
      throw error
    }
  }

  function close(): Promise<void> {
    closing ??= (async () => {
      const stopped = await Promise.allSettled([...cores.values()].map((core) => core.close()))
      const cleaned = await Promise.allSettled([
        database?.drop(),
        rm(root, { recursive: true, force: true }),
      ])
      const errors = [...stopped, ...cleaned].flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : [],
      )
      if (errors.length === 1) throw errors[0]
      if (errors.length > 1) throw new AggregateError(errors, errors.map(String).join('\n'))
    })()
    return closing
  }

  function client(index: number): TRPCClient<AppRouter> {
    const { httpUrl, clientHeaders } = route(index)
    return createTRPCClient<AppRouter>({
      links: [httpBatchLink({ url: `${httpUrl}/trpc`, headers: clientHeaders })],
    })
  }

  async function enrollDaemon(index = 0): Promise<CoreTestDaemon> {
    const { code } = await client(index).machines.pairingCode.mutate({ podiumManaged: false })
    return await pairDaemon(index, code)
  }

  /**
   * A new daemon pairs with `code` through process `index` (POD-7998): the code may have been
   * minted by any process. Throws when the handshake is refused; the error names the reason.
   */
  async function pairDaemon(
    index: number,
    code: string,
    workspaceId?: string,
    /** The machine's id: one machine paired in two workspaces names the same (POD-8102). */
    reuse?: CoreTestDaemon,
  ): Promise<CoreTestDaemon> {
    const machineId = reuse?.machineId ?? asMachineId(randomUUID())
    const key = reuse?.key ?? mintSigningKeyPair()
    const publicKey = machinePublicKeyWire(key)
    const at = route(index)
    const { socket, reply } = await openDaemonSocket(workspaceId ? { ...at, workspaceId } : at, {
      credential: { kind: 'pairCode', code, publicKey },
      claims: { machineId, hostname: 'core-test-daemon' },
    })
    try {
      if (reply.enrolledPublicKey !== publicKey)
        throw new Error('Core did not enroll the daemon key')
      if (socket.readyState !== WebSocket.CLOSED) {
        const closed = once(socket, 'close', { signal: AbortSignal.timeout(5000) })
        socket.close()
        await closed
      }
    } finally {
      socket.terminate()
    }
    return { machineId, key }
  }

  try {
    if (!copyOf && !selfHosted) {
      await writeFile(join(root, 'vault.key'), `${randomBytes(32).toString('base64')}\n`, {
        flag: 'wx',
        mode: 0o600,
      })
    }
    if (copyOf) {
      await cp(join(copyOf.root, 'vault.key'), join(root, 'vault.key')).catch(() => undefined)
      await cp(join(copyOf.root, '0'), join(root, '0'), {
        recursive: true,
        filter: async (source) => !(await lstat(source)).isSocket(),
      })
    }
    if (engine === 'pg' && copyOf?.databaseUrl !== undefined) {
      database = { url: copyOf.databaseUrl, drop: async () => {} }
    } else if (engine === 'pg') {
      const { bunPgTestDatabase } = await import('./pg-test-host')
      database = await bunPgTestDatabase()
    }
    // Keep first-boot initialization and peak startup memory bounded. Once
    // started, every worker and request listener runs independently.
    for (let index = 0; index < size; index++) await start(index)
  } catch (error) {
    try {
      await close()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Core test cluster failed to start')
    }
    throw error
  }

  return {
    size,
    /** The cluster's folder: each process's state folder (`<index>/`) and the vault key. */
    root,
    databaseLocation: database?.url ?? join(root, '0', 'podium.db'),
    route,
    client,
    enrollDaemon,
    pairDaemon,
    async connectDaemon(
      index: number,
      daemon: CoreTestDaemon,
      caps: readonly string[] = [],
      headers?: Record<string, string>,
    ) {
      const { socket } = await openDaemonSocket(
        route(index),
        {
          credential: { kind: 'machineKey', machineHint: daemon.machineId },
          caps,
        },
        daemon.key,
        headers,
      )
      return socket
    },
    start,
    stop,
    kill,
    /**
     * Drop the wake-up signals a process receives (the local socket on SQLite, the
     * notifications on Postgres), or stop dropping them, and return the number dropped
     * since the last toggle. Its poll still wakes its subscribers.
     */
    async setWakeUpsDropped(index: number, dropped: boolean): Promise<number> {
      checkIndex(index)
      const core = cores.get(index)
      if (!core?.route()) throw new Error(`Core process ${index} is not running`)
      return await core.setWakeUpsDropped(dropped)
    },
    /**
     * The statements Sync process `index` executed since the last reset, by SQL (POD-7766).
     * `reset` starts a new window.
     */
    async syncStatements(index: number, reset = false): Promise<string[]> {
      return await coreAt(index).syncStatements(reset)
    },
    /** The last output of process `index` (its log), for a failure message. */
    output(index: number): string {
      return cores.get(index)?.output() ?? ''
    },
    /** Delete the change log at and below `thresholdSeq` through writing process `index`. */
    async pruneLog(index: number, thresholdSeq: number): Promise<number> {
      return await coreAt(index).pruneLog(thresholdSeq)
    },
    /** A write through Sync process `index`'s own store connection; the error it failed with. */
    async syncWrite(index: number): Promise<string | undefined> {
      return await coreAt(index).syncWrite()
    },
    /** Core `index`'s Sync child (POD-7767): its `/version` component and its own `/version`. */
    async syncChild(index: number): Promise<CoreSyncChild> {
      return await coreAt(index).syncChild()
    },
    /** Watch Core `index`'s event loop, or stop and get its longest block in ms. */
    async loopLag(index: number, op: 'start' | 'stop'): Promise<number> {
      return await coreAt(index).loopLag(op)
    },
    /** Kill Core `index`'s Sync child with SIGKILL; its supervisor restarts it. */
    async killSyncChild(index: number): Promise<number> {
      const { component } = await coreAt(index).syncChild()
      if (component.pid === undefined) throw new Error('the Sync child has no process')
      process.kill(component.pid, 'SIGKILL')
      return component.pid
    },
    /** Sync process `index`'s `/version`: its role, sockets and compositions (POD-7766). */
    async syncStatus(index: number): Promise<{
      role: string
      sockets: number
      compositions: number
      started: string[]
      tails: Record<string, { position: number | null; reads: number }>
    }> {
      const response = await fetchCoreDiagnostics(route(index))
      return (await response.json()) as {
        role: string
        sockets: number
        compositions: number
        started: string[]
        tails: Record<string, { position: number | null; reads: number }>
      }
    },
    /** Process `index`'s log tail of its workspace and its wake-up subscriptions (POD-7288). */
    async feedTail(index: number): Promise<CoreFeedTailState> {
      checkIndex(index)
      const core = cores.get(index)
      if (!core?.route()) throw new Error(`Core process ${index} is not running`)
      return await core.feedTail()
    },
    /** Write the test-only machine setting on process `index` and call `changed` there. */
    async changeTestSetting(
      index: number,
      machineId: string,
      entry: { revision: number; value: unknown } | null,
    ): Promise<string> {
      checkIndex(index)
      const core = cores.get(index)
      if (!core?.route()) throw new Error(`Core process ${index} is not running`)
      return await core.changeTestSetting(machineId, entry)
    },
    /** The test setting's `machine_setting_state` row, read by process `index`. */
    async readTestSettingState(index: number, machineId: string): Promise<unknown> {
      checkIndex(index)
      const core = cores.get(index)
      if (!core?.route()) throw new Error(`Core process ${index} is not running`)
      return await core.readTestSettingState(machineId)
    },
    /** Add a member and sign them in, through process `index` (POD-7288). */
    async addMember(
      index: number,
      member: { role: 'admin' | 'member'; name: string },
    ): Promise<{ memberId: string; cookie: string }> {
      checkIndex(index)
      const core = cores.get(index)
      if (!core?.route()) throw new Error(`Core process ${index} is not running`)
      return (await core.member({ op: 'add', ...member })) as { memberId: string; cookie: string }
    },
    /** Change a member's access through process `index`, as the first administrator. */
    async changeMember(
      index: number,
      op: Extract<CoreMemberOp, { op: 'setRole' | 'disable' | 'enable' | 'remove' }>,
    ): Promise<void> {
      checkIndex(index)
      const core = cores.get(index)
      if (!core?.route()) throw new Error(`Core process ${index} is not running`)
      await core.member(op)
    },
    /** A sealed test credential owned by this member, written inside process `index`. */
    async memberCredential(index: number, memberId: string): Promise<{ credentialId: string }> {
      return (await coreAt(index).member({ op: 'credential', memberId })) as {
        credentialId: string
      }
    },
    /** Give this member a verb on a credential, as its owner, inside process `index`. */
    async shareCredential(
      index: number,
      credentialId: string,
      memberId: string,
      verb: 'use' | 'manage',
    ): Promise<void> {
      await coreAt(index).member({ op: 'shareCredential', credentialId, memberId, verb })
    },
    /** Give this member execution consent on the enrolled machine, without changing custody. */
    async giveMachineUse(index: number, memberId: string, machineId: string): Promise<void> {
      await coreAt(index).member({ op: 'useMachine', memberId, machineId })
    },
    async vaultState(index: number) {
      return await coreAt(index).member({ op: 'vaultStatus' })
    },
    /** What process `index` opens of the sealed secrets, as digests, never the values (POD-8454). */
    async sealedSecretDigests(index: number) {
      return (await coreAt(index).member({ op: 'sealedSecretDigests' })) as {
        toolTokenKey: string
        installationKey: string
        /** No row of the workspace's, or of the install's, sealed secrets is in plain text. */
        sealed: { workspace: boolean; install: boolean }
      }
    },
    /** Seal the install secrets still in plain text inside process `index`; how many it sealed. */
    async sealInstallSecrets(index: number): Promise<number> {
      return (await coreAt(index).member({ op: 'sealInstallSecrets' })) as number
    },
    /** Read and verify the test credential without passing its secret between processes. */
    async memberCredentialState(index: number, credentialId: string) {
      return (await coreAt(index).member({ op: 'credentialState', credentialId })) as {
        record: { status: string }
        hasSecret: boolean
        keyId?: string
        opens: boolean
      }
    },
    /** The identity catch-up's removal of a member, applied inside process `index` (POD-8449). */
    async catchUpRemoved(index: number, memberId: string): Promise<void> {
      await coreAt(index).member({ op: 'catchUpRemoved', memberId })
    },
    /** Process `index`'s sockets of a member (POD-7288). */
    async memberConnections(index: number, memberId: string): Promise<CoreMemberConnection[]> {
      checkIndex(index)
      const core = cores.get(index)
      if (!core?.route()) throw new Error(`Core process ${index} is not running`)
      return (await core.member({ op: 'connections', memberId })) as CoreMemberConnection[]
    },
    /** How many times a member-access signal made process `index` recheck a member's sockets. */
    async memberRechecks(index: number): Promise<number> {
      checkIndex(index)
      const core = cores.get(index)
      if (!core?.route()) throw new Error(`Core process ${index} is not running`)
      return (await core.member({ op: 'rechecks' })) as number
    },
    async visibilityRechecks(index: number): Promise<number> {
      checkIndex(index)
      const core = cores.get(index)
      if (!core?.route()) throw new Error(`Core process ${index} is not running`)
      return (await core.member({ op: 'visibilityRechecks' })) as number
    },
    /** Write or read a session row inside process `index` (POD-7684). */
    async sessionRow(index: number, op: CoreSessionRowOp): Promise<unknown> {
      checkIndex(index)
      const core = cores.get(index)
      if (!core?.route()) throw new Error(`Core process ${index} is not running`)
      return await core.sessionRow(op)
    },
    /** An operation on one named workspace of process `index`, which loads them on demand. */
    async workspace(index: number, op: CoreWorkspaceOp): Promise<unknown> {
      checkIndex(index)
      const core = cores.get(index)
      if (!core?.route()) throw new Error(`Core process ${index} is not running`)
      return await core.workspace(op)
    },
    /**
     * Process `index`'s route for workspace `workspaceId` (POD-8102): its requests and sockets
     * name that workspace, with the given sign-in, or none.
     */
    routeIn(index: number, workspaceId: string, cookie?: string): CoreTestRoute {
      return {
        ...route(index),
        workspaceId,
        clientHeaders: {
          ...TRPC_REQUEST_HEADERS,
          ...SYNC_WIRE_HEADERS,
          ...routedHeaders(workspaceId),
          ...(cookie === undefined ? {} : { cookie }),
        },
      }
    },
    /** A tRPC client of workspace `workspaceId` on process `index`, signed in with `cookie`. */
    clientIn(index: number, workspaceId: string, cookie: string): TRPCClient<AppRouter> {
      return createTRPCClient<AppRouter>({
        links: [
          httpBatchLink({
            url: `${route(index).httpUrl}/trpc`,
            headers: { ...TRPC_REQUEST_HEADERS, ...routedHeaders(workspaceId), cookie },
          }),
        ],
      })
    },
    /** Create a session on a machine, or read what the database holds for one, in process `index`. */
    async session(index: number, op: CoreSessionOp): Promise<unknown> {
      checkIndex(index)
      const core = cores.get(index)
      if (!core?.route()) throw new Error(`Core process ${index} is not running`)
      return await core.session(op)
    },
    /** Create, read or cancel a machine command inside process `index` (POD-7688). */
    async machineCommand(index: number, op: CoreMachineCommandOp): Promise<unknown> {
      checkIndex(index)
      const core = cores.get(index)
      if (!core?.route()) throw new Error(`Core process ${index} is not running`)
      return await core.machineCommand(op)
    },
    /** Create, cancel, finish or await a test effect in one real Core process. */
    async effect(index: number, op: CoreEffectOp): Promise<unknown> {
      return await coreAt(index).effect(op)
    },
    async gitWatch(index: number, op: CoreGitWatchOp): Promise<unknown> {
      return await coreAt(index).gitWatch(op)
    },
    /** Real mail fixture and move writes, without announcing any routing event (POD-7848). */
    async mailMove(index: number, op: CoreMailMoveOp): Promise<unknown> {
      return await coreAt(index).mailMove(op)
    },
    /** One step of a guard's effect-once scenario in process `index` (POD-7911). */
    async effectOnce(index: number, op: CoreEffectOnceOp): Promise<unknown> {
      return await coreAt(index).effectOnce(op)
    },
    /** The test report kind `test.item` through process `index`'s report mechanism (POD-8012). */
    async machineReports(index: number, op: CoreMachineReportsOp): Promise<unknown> {
      return await coreAt(index).machineReports(op)
    },
    /** Machine queries and `machine_links` through process `index` (POD-8030). */
    async machineQueries(index: number, op: CoreMachineQueriesOp): Promise<unknown> {
      return await coreAt(index).machineQueries(op)
    },
    /** The saved reading `session.activity` through process `index`'s module (POD-8050). */
    async savedReadings(index: number, op: CoreSavedReadingsOp): Promise<unknown> {
      return await coreAt(index).savedReadings(op)
    },
    /** The workspace's deployment settings through process `index` (POD-8387). */
    async settings(index: number, op: CoreSettingsOp): Promise<unknown> {
      return await coreAt(index).settings(op)
    },
    /** The api-alone harness's operations in process `index` (POD-8185). */
    async apiAlone(index: number, op: CoreApiAloneOp): Promise<unknown> {
      return await coreAt(index).apiAlone(op)
    },
    /** Observe settings, fencing and git attribution in one real server process. */
    async memoryRefresh(index: number, op: CoreMemoryRefreshOp): Promise<unknown> {
      return await coreAt(index).memoryRefresh(op)
    },
    /** Schedule a test job kind in process `index`'s workspace (POD-7291); its due time. */
    async housekeeping(
      index: number,
      op: Omit<Extract<CoreJobOp, { op: 'housekeeping' }>, 'op'>,
    ): Promise<unknown> {
      return await coreAt(index).job({ op: 'housekeeping', ...op })
    },
    async recurringTimer(index: number, input: CoreRecurringTimerOp): Promise<boolean> {
      return (await coreAt(index).job({ op: 'recurringTimer', input })) as boolean
    },
    /** Save or count quota history through a real Core's workspace store. */
    async quotaHistory(
      index: number,
      op: Omit<Extract<CoreJobOp, { op: 'quotaHistory' }>, 'op'>,
    ): Promise<number> {
      return (await coreAt(index).job({ op: 'quotaHistory', ...op })) as number
    },
    async scheduleTestJob(
      index: number,
      job: {
        kind?: string
        key: string
        payload?: unknown
        delayMs?: number
        install?: boolean
        noPayload?: boolean
      },
    ): Promise<number | null> {
      return (await coreAt(index).job({
        op: 'schedule',
        kind: job.kind ?? 'test.job',
        key: job.key,
        payload:
          job.noPayload || job.kind?.startsWith('housekeeping.') ? undefined : (job.payload ?? {}),
        ...(job.install ? { install: true } : {}),
        ...(job.delayMs === undefined ? {} : { delayMs: job.delayMs }),
      })) as number | null
    },
    /** A job row of process `index`'s workspace, as stored; null when there is none. */
    async jobRow(
      index: number,
      kind: string,
      key: string,
    ): Promise<{ holder: string | null; attempt: number; dueAt: number | null } | null> {
      return (await coreAt(index).job({ op: 'row', kind, key })) as {
        holder: string | null
        attempt: number
        dueAt: number | null
      } | null
    },
    /** Every run of a test job so far, as `{ key, pid, attempt }`, read through process `index`. */
    async attentionPush(index: number, input: CoreAttentionPushOp): Promise<unknown> {
      return await coreAt(index).job({ op: 'attentionPush', input })
    },

    async jobRuns(index: number): Promise<{ key: string; pid: number; attempt: number }[]> {
      const marks = (await coreAt(index).job({ op: 'marks' })) as string[]
      return marks.map((mark) => {
        const [key = '', pid = '0', attempt = '0'] = mark.split('|')
        return { key, pid: Number(pid), attempt: Number(attempt) }
      })
    },
    /** Process `index`'s job runners and background worker child. */
    async jobDiagnostics(index: number): Promise<CoreJobDiagnostics> {
      return (await coreAt(index).job({ op: 'diagnostics' })) as CoreJobDiagnostics
    },
    /** Subscribe process `index` to its workspace's wake-ups and count them. */
    async watchWakeUps(index: number): Promise<CoreWakeUpWatch> {
      checkIndex(index)
      const core = cores.get(index)
      if (!core?.route()) throw new Error(`Core process ${index} is not running`)
      return await core.watchWakeUps()
    },
    close,
  }
}

/** What a test client of `/feed` or `/client` received (POD-7766, design 14). */
export interface FeedTestClient {
  readonly socket: WebSocket
  /** Every frame received, parsed, in order. */
  readonly frames: readonly { type: string; [key: string]: unknown }[]
  /** The highest log number a `feedDelta` or `feedResume` brought; 0 before any. */
  seq(): number
  /** Every change received in `feedDelta` frames, with the frame's `seq`. */
  changes(): { seq: number; entity: string; id?: unknown; [key: string]: unknown }[]
  /** Resolve once a frame of `type` arrived (or `match` holds for one). */
  frame(type: 'feedResume', timeoutMs?: number): Promise<FeedResumeMessage>
  frame(type: string, timeoutMs?: number): Promise<{ type: string; [key: string]: unknown }>
  /** Resolve once this socket has received log number `seq` (replaces in-process flushing). */
  reached(seq: number, timeoutMs?: number): Promise<void>
  /** The close code and reason, once the socket closed. */
  closedWith(): { code: number; reason: string } | undefined
  /** Resolve with the close code once the server ends the socket. */
  closed(timeoutMs?: number): Promise<{ code: number; at: number }>
  close(): Promise<void>
}

/**
 * Open a client app's saved-data socket (`/feed` on a Sync process) or request socket
 * (`/client`), and say hello as a client app does, with an optional cursor.
 */
export async function openFeedClient(
  url: string,
  headers: Readonly<Record<string, string>>,
  options: {
    cursor?: { feedId: string; epoch: string; seq: number }
    wireVersion?: number
    /** More capabilities to say hello with, such as `topics.v1` on `/client`. */
    caps?: readonly string[]
  } = {},
): Promise<FeedTestClient> {
  const socket = new WebSocket(liveDial(url), { headers: { ...headers } })
  const frames: { type: string; [key: string]: unknown }[] = []
  const waiters = new Set<() => void>()
  let closedWith: { code: number; at: number; reason: string } | undefined
  socket.on('message', (raw) => {
    frames.push(JSON.parse(raw.toString()) as { type: string })
    for (const wake of [...waiters]) wake()
  })
  socket.on('close', (code, reason) => {
    closedWith = { code, at: Date.now(), reason: reason.toString() }
    for (const wake of [...waiters]) wake()
  })
  socket.on('error', () => {})
  await once(socket, 'open', { signal: AbortSignal.timeout(10_000) })
  socket.send(
    JSON.stringify({
      type: 'hello',
      clientId: '',
      viewport: { cols: 80, rows: 24, dpr: 1 },
      caps: [CAP_SYNC_HTTP_V1, CAP_METADATA_DELTA, ...(options.caps ?? [])],
      wireVersion: options.wireVersion ?? CLIENT_WIRE_VERSION,
      ...(options.cursor ? { feedCursor: options.cursor } : {}),
    }),
  )
  const seq = (): number =>
    frames.reduce((top, frame) => {
      if (frame.type === 'feedDelta' || frame.type === 'feedResume') {
        return Math.max(top, Number(frame.seq))
      }
      return top
    }, 0)
  const until = (done: () => boolean, what: string, timeoutMs: number): Promise<void> =>
    new Promise((resolve, reject) => {
      if (done()) return resolve()
      const timer = setTimeout(() => {
        waiters.delete(wake)
        reject(new Error(`timed out after ${timeoutMs} ms waiting for ${what}`))
      }, timeoutMs)
      const wake = () => {
        if (!done()) return
        clearTimeout(timer)
        waiters.delete(wake)
        resolve()
      }
      waiters.add(wake)
    })
  return {
    socket,
    frames,
    seq,
    changes: () =>
      frames
        .filter((frame) => frame.type === 'feedDelta')
        .flatMap((frame) =>
          (frame.changes as { entity: string }[]).map((change) => ({
            ...change,
            seq: Number(frame.seq),
          })),
        ),
    async frame(type: string, timeoutMs = 10_000) {
      await until(() => frames.some((frame) => frame.type === type), `a ${type} frame`, timeoutMs)
      // The overloads name the shape of the frame asked for.
      return frames.find((frame) => frame.type === type) as never
    },
    closedWith: () =>
      closedWith === undefined ? undefined : { code: closedWith.code, reason: closedWith.reason },
    reached: (target, timeoutMs = 10_000) =>
      until(() => seq() >= target, `log number ${target} (at ${seq()})`, timeoutMs),
    async closed(timeoutMs = 10_000) {
      await until(() => closedWith !== undefined, 'the socket to close', timeoutMs)
      return closedWith as { code: number; at: number }
    },
    async close() {
      if (socket.readyState === WebSocket.CLOSED) return
      const closed = once(socket, 'close')
      socket.close()
      await closed
    },
  }
}
