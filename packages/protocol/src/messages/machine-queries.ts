/**
 * MACHINE QUERIES ON THE WIRE (POD-8022; design POD-8009 sections 3 and 4).
 *
 * A machine query asks a machine something and changes nothing on it. It is never saved: not the
 * request, not the answer, not a marker that one is in flight. A lost one is asked again by its
 * caller; the transport never retries.
 *
 * A kind is declared once, here, with {@link machineQueryKind}: its name, the shape of its request
 * and of its answer, the largest answer, the time limit, who may ask and whether it may carry a
 * secret. The server (`apps/server/src/modules/machine-queries/`), the daemon
 * (`apps/daemon/src/machine-queries/`) and the client apps (`@podium/client-core`) take their types
 * from that declaration. Two generic frames carry every kind, so a new kind touches no transport
 * file: no union, no message class, no routing entry, no golden fixture.
 *
 * Server to daemon:
 * - `machineQuery`: one query, with the time limit the daemon stops its handler at.
 * - `machineQueryCancel`: the asker went away; stop the handler, answer nothing.
 *
 * Daemon to server:
 * - `machineQueryAnswer`: `ok: true` with the answer, or `ok: false` with a reason from
 *   {@link MACHINE_QUERY_REASONS} and, for `failed`, a sentence for a person.
 *
 * Both sides use these only once the other accepted {@link CAP_MACHINE_QUERIES_V1}. There is no
 * second path: a link without it is refused with `machine-too-old`.
 *
 * LIVE CONTROL (POD-8123). A kind declared with {@link machineControlKind} CHANGES the machine and
 * wants its answer now: a click, a key, a screenshot on a session's desktop. It travels on the same
 * frames and the same relay as a query, with three differences the transport enforces, not the
 * caller: it is sent AT MOST ONCE (no retry on a time-out, a reconnect or by the relay); any doubt
 * after the send (the link dropped, no answer in time) is answered `unknown`, "The action may have
 * happened"; and it is refused at once when no server process holds the machine's link
 * (`machine-offline`), never queued. The server process that holds the link numbers every control
 * frame it sends on it (`seq`), and the daemon runs them in arrival order. The list of live control
 * kinds is closed (docs/adr/0015-server-and-daemon-work-split.md): terminal input, `desktop.act`.
 */
import {
  AgentKind,
  boundedArray,
  DirectoryListingWire,
  GitDiscoveryDiagnosticWire,
  GitRepositoryWire,
  IssueGitState,
  ResumeRef,
  SessionIdField,
  TranscriptItem,
  UsageBucketWire,
  UsageSourceWire,
  WIRE_ANSWER_LIST_MAX,
  WIRE_FRAME_LIST_MAX,
} from '@podium/model'
import { z } from 'zod'
import { ChatHistoryJoin } from './chat-history'
import { CodexTurnAnswer, CodexTurnRequest } from './codex'
import { ContextReadResult, SessionContextReadInput } from './context-read'
import {
  LoginExportAnswer,
  LoginExportRequest,
  LoginInstallAnswer,
  LoginInstallRequest,
  SandboxLoginExportAnswer,
  SandboxLoginExportRequest,
  SandboxLoginInstallAnswer,
  SandboxLoginInstallRequest,
} from './credentials'
import {
  DesktopActionResult,
  DesktopActRequest,
  DesktopBrowserSummary,
  DesktopPerson,
} from './desktop'
import { GitReadOp } from './discovery'
import { canonicalAssetType, DirListAnswer, FileReadAnswer } from './files'
import { GitCredentialAsk, GitCredentialExportAnswer, GitIdentityAnswer } from './git-credential'
import { GitProbeTargetWire } from './git-probe'
import { GitHubCliStatusWire, GitHubRepositoryWire } from './github'
import { HostMemoryBreakdown, ReclaimDiskEstimate } from './host'
import { HarnessActionResult, InstallHarness } from './installs'
import { jsonByteLength } from './json-bytes'
import { Refusal } from './refusal'
import { SessionSnapshot } from './session-snapshot'

/** The daemon answers machine queries: handshake capability and build-report capability. */
export const CAP_MACHINE_QUERIES_V1 = 'machine.queries.v1' as const

/** The largest answer of a kind that names none, in bytes of its JSON text. */
export const MACHINE_QUERY_DEFAULT_ANSWER_BYTES = 64 * 1024
/** The largest answer any kind may declare. Anything larger is a file transfer, not a query. */
export const MACHINE_QUERY_MAX_ANSWER_BYTES = 4 * 1024 * 1024
/** The longest time limit any kind may declare. */
export const MACHINE_QUERY_MAX_TIMEOUT_MS = 130_000
/** Queries in flight to one machine, counted by the server process that holds its link. */
export const MACHINE_QUERY_IN_FLIGHT_PER_MACHINE = 32
/** Queries a daemon runs at once; over this it answers `busy`. */
export const MACHINE_QUERY_IN_FLIGHT_ON_DAEMON = 64
/** The longest sentence a refusal carries. */
export const MACHINE_QUERY_MESSAGE_MAX = 2000
/** The longest kind name. */
export const MACHINE_QUERY_KIND_MAX = 128

/**
 * EVERY REASON A QUERY CAN BE REFUSED FOR, one closed list (design POD-8009 section 3). Each names
 * what the mechanism itself refused; an outcome of the question ("no such folder") is a `failed`
 * with its sentence, or part of the kind's answer.
 *
 * - `machine-offline`: no server process holds a link to the machine.
 * - `machine-too-old`: the link did not accept machine queries.
 * - `unsafe-link`: a secret kind, and the link may not carry secrets.
 * - `forbidden`: the asker may not ask this of this machine.
 * - `busy`: too many queries in flight.
 * - `workspace-rate-limited`: the workspace asked more queries a second than the server process
 *   allows (POD-8459); try again shortly. An asker that does not know it reads it as `failed`.
 * - `timeout`: no answer within the time limit.
 * - `link-lost`: the link closed while the query waited.
 * - `cancelled`: the caller went away.
 * - `unknown-kind`: the daemon, or the server, does not know the kind.
 * - `invalid`: the request or the answer does not fit the kind's shape.
 * - `result-too-large`: the answer is over the kind's largest size.
 * - `failed`: the handler on the machine failed; `message` is written for a person.
 */
export const MACHINE_QUERY_REASONS = [
  'machine-offline',
  'machine-too-old',
  'unsafe-link',
  'forbidden',
  'busy',
  'workspace-rate-limited',
  'timeout',
  'link-lost',
  'cancelled',
  'unknown-kind',
  'invalid',
  'result-too-large',
  'failed',
] as const
export type MachineQueryReason = (typeof MACHINE_QUERY_REASONS)[number]
export const MachineQueryReason = z.enum(MACHINE_QUERY_REASONS)

/** Who may ask a kind: a person through a client app, or server code. */
export type MachineQueryAsker = 'member' | 'server'

/** One declared kind. Read its types with {@link QueryRequest} and {@link QueryAnswer}. */
export interface MachineQueryKind<
  K extends string = string,
  Req extends z.ZodTypeAny = z.ZodTypeAny,
  Ans extends z.ZodTypeAny = z.ZodTypeAny,
> {
  /** Plain text on the wire, so a daemon that does not know it answers `unknown-kind`. */
  readonly kind: K
  readonly request: Req
  readonly answer: Ans
  /** The largest answer, in bytes of its JSON text. */
  readonly maxAnswerBytes: number
  /** No answer within this: `timeout`. The daemon stops its handler at the same limit. */
  readonly timeoutMs: number
  readonly askedBy: readonly MachineQueryAsker[]
  /** The request or the answer may hold a secret: never asked by a member, never logged. */
  readonly secret: boolean
  /**
   * LIVE CONTROL (POD-8123): the kind changes the machine. Sent at most once, `unknown` on any
   * doubt after the send, refused at once without a link. Declared with
   * {@link machineControlKind}; a query is `false`.
   */
  readonly control: boolean
}

export type AnyMachineQueryKind = MachineQueryKind<string, z.ZodTypeAny, z.ZodTypeAny>
/** What a caller sends for a kind. */
export type QueryRequest<Q extends AnyMachineQueryKind> = z.input<Q['request']>
/** The request as a handler gets it: parsed with the kind's shape, defaults filled. */
export type QueryParsedRequest<Q extends AnyMachineQueryKind> = z.output<Q['request']>
/** What a caller gets back for a kind. */
export type QueryAnswer<Q extends AnyMachineQueryKind> = z.output<Q['answer']>

/**
 * Declare a kind. Throws on a declaration the mechanism cannot honour: a name outside 1 to 128
 * characters, an answer bound above 4 MiB, a time limit above 130 s, nobody who may ask, or a
 * secret kind a member may ask.
 */
export function machineQueryKind<
  K extends string,
  Req extends z.ZodTypeAny,
  Ans extends z.ZodTypeAny,
>(declaration: {
  readonly kind: K
  readonly request: Req
  readonly answer: Ans
  readonly maxAnswerBytes?: number
  readonly timeoutMs: number
  readonly askedBy: readonly MachineQueryAsker[]
  readonly secret?: boolean
}): MachineQueryKind<K, Req, Ans> {
  const { kind, timeoutMs, askedBy } = declaration
  const maxAnswerBytes = declaration.maxAnswerBytes ?? MACHINE_QUERY_DEFAULT_ANSWER_BYTES
  const secret = declaration.secret ?? false
  if (kind.length < 1 || kind.length > MACHINE_QUERY_KIND_MAX) {
    throw new Error(
      `machine query kind '${kind}' must be 1 to ${MACHINE_QUERY_KIND_MAX} characters`,
    )
  }
  if (!Number.isInteger(maxAnswerBytes) || maxAnswerBytes < 1) {
    throw new Error(`machine query kind '${kind}': maxAnswerBytes must be a positive integer`)
  }
  if (maxAnswerBytes > MACHINE_QUERY_MAX_ANSWER_BYTES) {
    throw new Error(`machine query kind '${kind}': maxAnswerBytes is over 4 MiB`)
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MACHINE_QUERY_MAX_TIMEOUT_MS) {
    throw new Error(`machine query kind '${kind}': timeoutMs must be 1 to 130000`)
  }
  if (askedBy.length === 0) {
    throw new Error(`machine query kind '${kind}': askedBy names nobody`)
  }
  if (secret && askedBy.includes('member')) {
    throw new Error(`machine query kind '${kind}' carries a secret, so a member may not ask it`)
  }
  return {
    kind,
    request: declaration.request,
    answer: declaration.answer,
    maxAnswerBytes,
    timeoutMs,
    askedBy: [...askedBy],
    secret,
    control: false,
  }
}

/**
 * Declare a LIVE CONTROL kind (POD-8123): the same limits as a query, asked by server code only
 * (the asking feature checks the person itself), never a secret. The list is closed: adding one
 * needs the reason a machine command does not fit (docs/adr/0015-server-and-daemon-work-split.md).
 */
export function machineControlKind<
  K extends string,
  Req extends z.ZodTypeAny,
  Ans extends z.ZodTypeAny,
>(declaration: {
  readonly kind: K
  readonly request: Req
  readonly answer: Ans
  readonly maxAnswerBytes?: number
  readonly timeoutMs: number
}): MachineQueryKind<K, Req, Ans> {
  return { ...machineQueryKind({ ...declaration, askedBy: ['server'] }), control: true }
}

/** Git output includes JSON escaping; 4 MiB also covers the largest measured recent diff. */
export const GIT_READ_ANSWER_BYTES = 4 * 1024 * 1024
export const GIT_READ_TOO_LARGE = 'The git output is too large to show. Choose a smaller diff.'

const GitRoot = {
  cwd: z.string().min(1).max(4096),
  /** Derived from registered repositories by the server, never trusted from a member. */
  repoRoot: z.string().max(4096).optional(),
  worktreeRoot: z.string().max(4096).optional(),
}

/** Every read has the existing cwd and optional operation arguments. */
export const GitReadRequest = z.object({
  ...GitRoot,
  op: GitReadOp,
  args: z.record(z.string().max(128), z.string().max(4096)).optional(),
})
export const GitReadAnswer = z.object({ ok: z.boolean(), output: z.string() })
export type GitReadAnswer = z.infer<typeof GitReadAnswer>

/**
 * THE LARGEST SLICE ONE `file.asset` ANSWER CARRIES (POD-8194): 3 MiB less 4 KiB, 3,141,632 bytes.
 * Its base64 is 4,188,844 bytes, which leaves 5,460 bytes of the 4 MiB answer limit
 * ({@link MACHINE_QUERY_MAX_ANSWER_BYTES}) for the rest of the answer's JSON (`size`,
 * `contentType`, the quotes and keys). A full 3 MiB would be 4,194,304 bytes of base64 alone,
 * exactly the limit, with no room for the envelope.
 */
export const ASSET_SLICE_BYTES = 3 * 1024 * 1024 - 4 * 1024

/** One slice of a file's bytes; the server fills the sandbox (`cwd`, `knownPath`, `repoRoot`). */
const FileAssetSlice = {
  path: z.string().max(4096),
  offset: z.number().int().nonnegative(),
  length: z.number().int().positive().max(ASSET_SLICE_BYTES),
  cwd: z.string().max(4096).optional(),
  knownPath: z.boolean().optional(),
  repoRoot: z.string().max(4096).optional(),
}

/**
 * WHERE A SESSION'S TRANSCRIPT IS ON ITS MACHINE (POD-8163): filled by the server from the
 * session's row (`serverFields`), never taken from a caller. `agentKind` selects the harness's
 * transcript source, `cwd` the per-folder bucket, `resume` the file or database session, and
 * `pathHint` the absolute path discovery last recorded, which the daemon tries first.
 */
const TranscriptAddress = {
  sessionId: SessionIdField,
  agentKind: AgentKind.optional(),
  cwd: z.string().max(4096).optional(),
  resume: ResumeRef.optional(),
  pathHint: z.string().max(4096).optional(),
}

/** Setup travels only over the same private links as a login. A file is UTF-8 text. */
const SetupPath = z.string().min(1).max(384)
const SetupBundle = z.object({
  files: boundedArray(z.object({ path: SetupPath, text: z.string().max(128 * 1024) }), 512),
  omitted: boundedArray(
    z.object({
      path: SetupPath,
      reason: z.enum([
        'secret detected',
        'needs its secret',
        'local command',
        'unsafe content',
        'too large',
        'unreadable',
        'bundle limit',
      ]),
    }),
    256,
  ),
  servers: boundedArray(SetupPath, 256),
})
export type SandboxSetupBundle = z.infer<typeof SetupBundle>

/**
 * THE KINDS, a fixed list; new kinds are added here and nowhere else in the transport.
 *
 * - `dir.browse`: one folder's sub-folders on the machine's disk, for the repository picker
 *   (POD-814). `path` absent lists the home folder; `~` and `~/…` are read from it. A path that
 *   cannot be opened is a `failed` with the daemon's sentence.
 * - `login.export` and `login.install` (POD-8027): the two steps of copying a person's ticked
 *   login to another of their machines, asked only by the server's login copy job. They are
 *   SECRET: the export's answer and the install's request hold the login file, so they cross only
 *   a daemon link judged safe and a private pipe between server processes, are never logged and
 *   never saved. The install is the one query that changes the machine: it may not be a machine
 *   command, because a command is saved and the login file must never be. Its daemon side is
 *   guarded by the login's identity, so a repeat installs the same account or keeps a different
 *   one, never a third.
 * - `login.sandbox-export` and `login.sandbox-install` (POD-9336): the same two steps for the
 *   person's own cloud sandbox, under the same rules, with a copy that holds no refresh token.
 */
export const MACHINE_QUERY_KINDS = {
  cloudSleepCheck: machineQueryKind({
    kind: 'cloud.sleepCheck',
    request: z.object({}),
    answer: z.object({
      working: z.boolean(),
      terminalOpen: z.boolean(),
      workingSessionIds: boundedArray(z.string().max(512), WIRE_ANSWER_LIST_MAX),
      terminalSessionIds: boundedArray(z.string().max(512), WIRE_ANSWER_LIST_MAX),
    }),
    timeoutMs: 10_000,
    askedBy: ['member', 'server'],
  }),
  /** What a sandbox holds that no origin has (POD-9333), for the person about to delete it. */
  cloudUnsavedWork: machineQueryKind({
    kind: 'cloud.unsavedWork',
    request: z.object({ repos: z.array(z.string().min(1).max(4096)).max(60) }),
    answer: z.object({
      work: boundedArray(
        z.object({
          repoPath: z.string().max(4096),
          worktreePath: z.string().max(4096).optional(),
          branch: z.string().max(512).optional(),
          commits: z.number().int().nonnegative(),
          files: z.number().int().nonnegative(),
          stashes: z.number().int().nonnegative(),
        }),
        WIRE_ANSWER_LIST_MAX,
      ),
    }),
    timeoutMs: 20_000,
    askedBy: ['server'],
  }),
  loginExport: machineQueryKind({
    kind: 'login.export',
    request: LoginExportRequest,
    answer: LoginExportAnswer,
    maxAnswerBytes: MACHINE_QUERY_MAX_ANSWER_BYTES,
    timeoutMs: 15_000,
    askedBy: ['server'],
    secret: true,
  }),
  loginInstall: machineQueryKind({
    kind: 'login.install',
    request: LoginInstallRequest,
    answer: LoginInstallAnswer,
    maxAnswerBytes: 4 * 1024,
    timeoutMs: 15_000,
    askedBy: ['server'],
    secret: true,
  }),
  sandboxSetupExport: machineQueryKind({
    kind: 'setup.sandbox-export',
    request: z.object({ known: z.string().max(64).optional() }),
    answer: z.object({ bundle: SetupBundle.optional() }),
    maxAnswerBytes: MACHINE_QUERY_MAX_ANSWER_BYTES,
    timeoutMs: 15_000,
    askedBy: ['server'],
    secret: true,
  }),
  sandboxSetupInstall: machineQueryKind({
    kind: 'setup.sandbox-install',
    request: z.object({ version: z.number().int().positive(), bundle: SetupBundle.optional() }),
    answer: z.object({ version: z.number().int().nonnegative() }),
    timeoutMs: 15_000,
    askedBy: ['server'],
    secret: true,
  }),
  sandboxLoginExport: machineQueryKind({
    kind: 'login.sandbox-export',
    request: SandboxLoginExportRequest,
    answer: SandboxLoginExportAnswer,
    maxAnswerBytes: MACHINE_QUERY_MAX_ANSWER_BYTES,
    timeoutMs: 15_000,
    askedBy: ['server'],
    secret: true,
  }),
  sandboxLoginInstall: machineQueryKind({
    kind: 'login.sandbox-install',
    request: SandboxLoginInstallRequest,
    answer: SandboxLoginInstallAnswer,
    maxAnswerBytes: 4 * 1024,
    timeoutMs: 15_000,
    askedBy: ['server'],
    secret: true,
  }),
  /** A member's own git login on this machine, for their cloud sandbox (POD-9341). Asked only by
   *  the server, only of a machine in the member's custody, only when they allowed it. */
  gitCredentialExport: machineQueryKind({
    kind: 'git.credential.export',
    request: GitCredentialAsk,
    answer: GitCredentialExportAnswer,
    timeoutMs: 15_000,
    askedBy: ['server'],
    secret: true,
  }),
  /** This machine's global git identity, for the commits of its member's cloud sandboxes. */
  gitIdentity: machineQueryKind({
    kind: 'git.identity',
    request: z.object({}),
    answer: GitIdentityAnswer,
    maxAnswerBytes: 4 * 1024,
    timeoutMs: 5_000,
    askedBy: ['server'],
  }),
  codexComplete: machineQueryKind({
    kind: 'codex.complete',
    request: CodexTurnRequest,
    answer: CodexTurnAnswer,
    maxAnswerBytes: 1024 * 1024,
    timeoutMs: 125_000,
    askedBy: ['server'],
  }),
  sessionSnapshot: machineQueryKind({
    kind: 'session.snapshot',
    request: z.object({ sessionId: z.string().min(1).pipe(SessionIdField) }),
    answer: z.object({
      sessionId: z.string().min(1).pipe(SessionIdField),
      result: z.union([z.object({ snapshot: SessionSnapshot }), Refusal]),
    }),
    timeoutMs: 10_000,
    askedBy: ['server'],
  }),
  checkoutScan: machineQueryKind({
    kind: 'checkout.scan',
    request: z.object({
      roots: z.array(z.string()),
      includeHome: z.boolean().optional(),
      maxDepth: z.number().int().nonnegative().optional(),
    }),
    answer: z.object({
      repositories: boundedArray(GitRepositoryWire, WIRE_ANSWER_LIST_MAX),
      diagnostics: boundedArray(GitDiscoveryDiagnosticWire, WIRE_ANSWER_LIST_MAX),
    }),
    maxAnswerBytes: MACHINE_QUERY_MAX_ANSWER_BYTES,
    timeoutMs: 10_000,
    askedBy: ['server'],
  }),
  machineRefresh: machineQueryKind({
    kind: 'machine.refresh',
    request: z.object({
      what: z
        .array(z.enum(['inventory', 'models', 'quota', 'checkouts']))
        .max(4096)
        .min(1),
    }),
    answer: z.object({ changed: z.boolean() }),
    maxAnswerBytes: 64,
    timeoutMs: 130_000,
    askedBy: ['member', 'server'],
  }),
  gitRead: machineQueryKind({
    kind: 'git.read',
    request: GitReadRequest,
    answer: GitReadAnswer,
    maxAnswerBytes: GIT_READ_ANSWER_BYTES,
    timeoutMs: 35_000,
    askedBy: ['member', 'server'],
  }),
  gitState: machineQueryKind({
    kind: 'git.state',
    request: z.object({ target: GitProbeTargetWire, now: z.string() }),
    answer: z.object({
      ok: z.boolean(),
      state: IssueGitState.optional(),
      error: z.string().optional(),
    }),
    maxAnswerBytes: 1024 * 1024,
    timeoutMs: 60_000,
    askedBy: ['server'],
  }),
  fileSearch: machineQueryKind({
    kind: 'file.search',
    request: z.object({
      ...GitRoot,
      query: z.string().max(256).default(''),
      limit: z.number().int().positive().max(50).default(10),
    }),
    answer: z.object({ paths: boundedArray(z.string(), WIRE_ANSWER_LIST_MAX) }),
    maxAnswerBytes: 512 * 1024,
    timeoutMs: 35_000,
    askedBy: ['member', 'server'],
  }),

  fileList: machineQueryKind({
    kind: 'file.list',
    request: z.object({
      root: z.string().max(4096),
      path: z.string().max(4096).optional(),
      repoRoot: z.string().max(4096).optional(),
    }),
    answer: DirListAnswer,
    maxAnswerBytes: 512 * 1024,
    timeoutMs: 10_000,
    askedBy: ['member', 'server'],
  }),
  fileRead: machineQueryKind({
    kind: 'file.read',
    request: z.union([
      z.object({
        sessionId: SessionIdField,
        path: z.string().max(4096),
        cwd: z.string().max(4096).optional(),
        knownPath: z.boolean().optional(),
        repoRoot: z.string().max(4096).optional(),
      }),
      z.object({
        root: z.string().max(4096),
        path: z.string().max(4096),
        cwd: z.string().max(4096).optional(),
        knownPath: z.boolean().optional(),
        repoRoot: z.string().max(4096).optional(),
      }),
    ]),
    answer: FileReadAnswer,
    maxAnswerBytes: MACHINE_QUERY_MAX_ANSWER_BYTES,
    timeoutMs: 10_000,
    askedBy: ['member', 'server'],
  }),
  /**
   * `file.asset`: a slice of a file's bytes, for the file asset route (a picture, a PDF, a download
   * in a client app) and for an issue artifact pulled from a machine (POD-8194). `size` is the
   * whole file's. A file that cannot be read is a `failed` with the daemon's word for it; one
   * outside its sandbox is `forbidden`. Asked by server code only: the asset route checks the
   * person first.
   */
  fileAsset: machineQueryKind({
    kind: 'file.asset',
    request: z.union([
      z.object({ sessionId: SessionIdField, ...FileAssetSlice }),
      z.object({ root: z.string().max(4096), ...FileAssetSlice }),
    ]),
    answer: z.object({
      size: z.number().int().nonnegative(),
      contentType: z
        .string()
        .max(128)
        .transform((value, ctx) => {
          const type = canonicalAssetType(value)
          if (type) return type
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Unsupported asset content type' })
          return z.NEVER
        }),
      dataBase64: z.string(),
    }),
    maxAnswerBytes: MACHINE_QUERY_MAX_ANSWER_BYTES,
    timeoutMs: 10_000,
    askedBy: ['server'],
  }),
  githubStatus: machineQueryKind({
    kind: 'github.status',
    request: z.object({}),
    answer: z.object({ status: GitHubCliStatusWire }),
    timeoutMs: 35_000,
    askedBy: ['member', 'server'],
  }),
  githubList: machineQueryKind({
    kind: 'github.list',
    request: z.object({}),
    answer: z.object({
      status: GitHubCliStatusWire,
      repositories: boundedArray(GitHubRepositoryWire, WIRE_ANSWER_LIST_MAX).optional(),
      error: z.string().optional(),
    }),
    maxAnswerBytes: 512 * 1024,
    timeoutMs: 35_000,
    askedBy: ['member', 'server'],
  }),
  hostMemoryBreakdown: machineQueryKind({
    kind: 'host.memory-breakdown',
    request: z.object({ roots: z.array(z.string().max(4096)).max(4096).default([]) }),
    answer: HostMemoryBreakdown,
    maxAnswerBytes: 512 * 1024,
    timeoutMs: 10_000,
    askedBy: ['member', 'server'],
  }),
  hostDiskReclaimEstimate: machineQueryKind({
    kind: 'host.disk-reclaim-estimate',
    request: z.object({ roots: z.array(z.string()), reclaimRoots: z.array(z.string()) }),
    answer: ReclaimDiskEstimate,
    timeoutMs: 130_000,
    askedBy: ['server'],
  }),
  harnessHomeInfo: machineQueryKind({
    kind: 'harness.home-info',
    request: z.object({ harness: InstallHarness }),
    answer: HarnessActionResult,
    timeoutMs: 120_000,
    askedBy: ['member', 'server'],
  }),
  harnessChanges: machineQueryKind({
    kind: 'harness.changes',
    request: z.object({ harness: InstallHarness }),
    answer: HarnessActionResult,
    maxAnswerBytes: 512 * 1024,
    timeoutMs: 120_000,
    askedBy: ['member', 'server'],
  }),
  /**
   * `transcript.mirror-read` (POD-8163): a byte range of a native transcript file for the
   * server's transcript lake (docs/spec/transcript-mirror.md). `path` comes from recorded
   * discovery evidence and the daemon refuses one outside its discovery roots, so this is never
   * a reader of any file. `data` is base64; `error` is a refusal or a failed read, which the
   * mirror backs off on.
   */
  transcriptMirrorRead: machineQueryKind({
    kind: 'transcript.mirror-read',
    request: z.object({
      path: z.string().max(4096),
      offset: z.number().int().nonnegative(),
      maxBytes: z
        .number()
        .int()
        .positive()
        .max(1024 * 1024),
    }),
    answer: z.object({
      data: z.string(),
      fileSize: z.number().int().nonnegative(),
      eof: z.boolean(),
      device: z.string().optional(),
      inode: z.string().optional(),
      error: z.string().optional(),
    }),
    // A 1 MiB range is 1.4 MiB of base64.
    maxAnswerBytes: 2 * 1024 * 1024,
    timeoutMs: 10_000,
    askedBy: ['server'],
  }),
  /**
   * `transcript.context` (POD-8163; POD-7657): the last context measurement in the transcript
   * of a session nothing runs, read through the harness's own context strategy. Nothing is
   * started. Answered `observation` (always stale) or a refusal when the file holds none.
   */
  transcriptContext: machineQueryKind({
    kind: 'transcript.context',
    request: z.object(TranscriptAddress),
    answer: z.object({ result: ContextReadResult }),
    maxAnswerBytes: 512 * 1024,
    timeoutMs: 5_000,
    askedBy: ['server'],
  }),
  /**
   * `transcript.older` (POD-9520): a page of the messages from before a session's stored ones,
   * read on its machine and stored nowhere. Asked only while copies of transcripts are off. They
   * are numbered as the history backfill numbers them (`chat-history.ts`): down from just below
   * `join`, the session's lowest stored item (from 0 when it has none). `before` is the seq the
   * page ends below; absent, it is the newest page. `lost`: the machine cannot find the join in
   * its source; `unreadable`: it cannot read the source.
   */
  transcriptOlder: machineQueryKind({
    kind: 'transcript.older',
    request: z.object({
      ...TranscriptAddress,
      join: ChatHistoryJoin.optional(),
      before: z.number().int().optional(),
      limit: z.number().int().positive().max(2_000),
    }),
    answer: z.object({
      state: z.enum(['read', 'lost', 'unreadable']),
      /** Oldest first. */
      items: boundedArray(
        z.object({ seq: z.number().int(), item: TranscriptItem }),
        WIRE_ANSWER_LIST_MAX,
      ),
      hasMore: z.boolean(),
    }),
    maxAnswerBytes: MACHINE_QUERY_MAX_ANSWER_BYTES,
    // The newest page reads back past everything the server stores first.
    timeoutMs: 30_000,
    askedBy: ['server'],
  }),
  /**
   * `session.context-read` (POD-8163): a live session's context, from its bound driver: the
   * summary, or the breakdown of one sample. The caller's `read.timeoutMs` is its time limit.
   * The daemon refuses a driver that is not bound, that changed binding, or that cannot read.
   */
  sessionContextRead: machineQueryKind({
    kind: 'session.context-read',
    request: SessionContextReadInput,
    answer: z.object({ sessionId: SessionIdField, result: ContextReadResult }),
    maxAnswerBytes: 512 * 1024,
    timeoutMs: 60_000,
    askedBy: ['server'],
  }),
  /**
   * `usage.read` (POD-8163): the machine's token usage harvested from its harness transcripts,
   * hour by model since `sinceMs`. `withSources` adds the per-file breakdown the server's cost
   * fold reads; `sourcesSinceMs` is the window that breakdown covers.
   */
  usageRead: machineQueryKind({
    kind: 'usage.read',
    request: z.object({
      sinceMs: z.number().optional(),
      withSources: z.boolean().optional(),
    }),
    answer: z.object({
      hostname: z.string(),
      sampledAt: z.string().optional(),
      buckets: boundedArray(UsageBucketWire, WIRE_ANSWER_LIST_MAX),
      sources: boundedArray(UsageSourceWire, WIRE_FRAME_LIST_MAX).optional(),
      sourcesSinceMs: z.number().optional(),
    }),
    maxAnswerBytes: MACHINE_QUERY_MAX_ANSWER_BYTES,
    timeoutMs: 20_000,
    askedBy: ['server'],
  }),
  transcriptPaths: machineQueryKind({
    kind: 'transcript.paths',
    request: z.object({ paths: z.array(z.string()) }),
    answer: z.object({ missingPaths: boundedArray(z.string(), WIRE_ANSWER_LIST_MAX) }),
    timeoutMs: 1_000,
    askedBy: ['server'],
  }),
  /**
   * `desktop.sign-in-summary` (POD-8075; POD-7732): how many sites the asking person is signed in
   * to in their own desktop browser on the machine, for the Browser row of its settings. `person`
   * is the server's: the key of the asker's own desktop home, made from their member id, never
   * taken from a caller. The answer is a count, never a site's name.
   */
  desktopSignInSummary: machineQueryKind({
    kind: 'desktop.sign-in-summary',
    request: z.object({ person: DesktopPerson.optional() }),
    answer: DesktopBrowserSummary,
    maxAnswerBytes: 4 * 1024,
    timeoutMs: 60_000,
    askedBy: ['member'],
  }),
  /**
   * `desktop.act` (POD-8123; POD-7526): one action on a Concertmaster session's desktop, LIVE
   * CONTROL: sent at most once and answered now or `unknown`. The asking server process checked
   * who may act (the session's agent, or its person) and filled `person` and `cwd` from the
   * session's row. The largest answer is a stream resource (3 MiB of `stream.body`), under the
   * mechanism's 4 MiB; a screenshot answers its file's path on the machine. Starting the desktop
   * waits up to 10 s and typing a long text a few, so 25 s.
   */
  desktopAct: machineControlKind({
    kind: 'desktop.act',
    request: DesktopActRequest,
    answer: DesktopActionResult,
    maxAnswerBytes: MACHINE_QUERY_MAX_ANSWER_BYTES,
    timeoutMs: 25_000,
  }),
  dirBrowse: machineQueryKind({
    kind: 'dir.browse',
    request: z.object({
      path: z.string().max(4096).optional(),
      includeHidden: z.boolean().optional(),
    }),
    answer: DirectoryListingWire,
    maxAnswerBytes: 512 * 1024,
    timeoutMs: 20_000,
    askedBy: ['member', 'server'],
  }),
} as const

/** Every declared kind by its wire name. */
export const MACHINE_QUERY_KINDS_BY_NAME: ReadonlyMap<string, AnyMachineQueryKind> = new Map(
  Object.values(MACHINE_QUERY_KINDS).map((spec) => [spec.kind, spec] as const),
)

/**
 * THE KIND THE TESTS REGISTER ON BOTH SIDES, as `test.probe` is for machine commands. Declared here
 * so its shape is shared, and kept out of {@link MACHINE_QUERY_KINDS}: production defines and
 * registers it nowhere. `wait` holds the handler that long, `fail` makes it a `failed`, `bytes`
 * pads the answer.
 */
export const TEST_ECHO_QUERY = machineQueryKind({
  kind: 'test.echo',
  request: z.object({
    text: z.string().max(4096),
    wait: z.number().int().nonnegative().max(60_000).optional(),
    fail: z.string().max(MACHINE_QUERY_MESSAGE_MAX).optional(),
    bytes: z.number().int().nonnegative().max(MACHINE_QUERY_MAX_ANSWER_BYTES).optional(),
    serverText: z.string().optional(),
  }),
  answer: z.object({ text: z.string(), padding: z.string().optional() }),
  maxAnswerBytes: 1024,
  timeoutMs: 5_000,
  askedBy: ['member', 'server'],
})

/**
 * THE LIVE CONTROL KIND THE TESTS REGISTER ON BOTH SIDES (POD-8123), kept out of
 * {@link MACHINE_QUERY_KINDS} as {@link TEST_ECHO_QUERY} is. `wait` holds the handler that long.
 */
export const TEST_CONTROL = machineControlKind({
  kind: 'test.control',
  request: z.object({
    text: z.string().max(4096),
    wait: z.number().int().nonnegative().max(60_000).optional(),
  }),
  answer: z.object({ text: z.string(), seq: z.number().int().optional() }),
  maxAnswerBytes: 1024,
  timeoutMs: 5_000,
})

/** The size the mechanism measures an answer with: bytes of its JSON text. */
export const machineQueryAnswerBytes: (answer: unknown) => number = jsonByteLength

const QueryId = z.string().uuid()

/** server → daemon: one query. `id` is a random UUID. */
export const MachineQueryMessage = z.object({
  type: z.literal('machineQuery'),
  id: QueryId,
  kind: z.string().min(1).max(MACHINE_QUERY_KIND_MAX),
  request: z.unknown(),
  timeoutMs: z.number().int().positive().max(MACHINE_QUERY_MAX_TIMEOUT_MS),
  /**
   * A live control frame's number (POD-8123): given by the server process that holds the link,
   * when it sends on it, one higher for every control frame on that link. All askers' sends meet
   * there, so it orders them. Absent on a query.
   */
  seq: z.number().int().positive().optional(),
})
export type MachineQueryMessage = z.infer<typeof MachineQueryMessage>

/** server → daemon: the asker went away. Best effort; nothing answers it. */
export const MachineQueryCancelMessage = z.object({
  type: z.literal('machineQueryCancel'),
  id: QueryId,
})
export type MachineQueryCancelMessage = z.infer<typeof MachineQueryCancelMessage>

/**
 * daemon → server: the one answer to a query. On the wire one object, because the daemon union is
 * discriminated by `type`; read it as `{ ok: true, answer }` or `{ ok: false, reason, message? }`.
 * A refusal without a reason is read as `invalid`.
 */
export const MachineQueryAnswerMessage = z.object({
  type: z.literal('machineQueryAnswer'),
  id: QueryId,
  ok: z.boolean(),
  answer: z.unknown().optional(),
  reason: MachineQueryReason.optional(),
  message: z.string().max(MACHINE_QUERY_MESSAGE_MAX).optional(),
})
export type MachineQueryAnswerMessage = z.infer<typeof MachineQueryAnswerMessage>

/** The server-to-daemon frame types of machine queries: sent only on a live link, never queued. */
export const MACHINE_QUERY_CONTROL_TYPES: ReadonlySet<string> = new Set([
  'machineQuery',
  'machineQueryCancel',
])

/** A sentence cut to {@link MACHINE_QUERY_MESSAGE_MAX}. */
export function machineQueryMessage(text: string): string {
  return text.length <= MACHINE_QUERY_MESSAGE_MAX
    ? text
    : `${text.slice(0, MACHINE_QUERY_MESSAGE_MAX - 1)}…`
}
