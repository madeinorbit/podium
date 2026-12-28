/**
 * `opencode serve`, ONE PER SESSION, UNDER A PODIUM-HOST (`--no-pty`) OWNED BY
 * THE SESSION LAYER'S DURABLE PROCESS (POD-1761 W5; plan §1; POD-4433).
 *
 * (Moved from apps/daemon/src/runtime/opencode-server.ts in 1.5: the daemon
 * stops knowing this headless harness. The family is handed the engine
 * attachment by the session layer through the injected `engines` port and
 * never spawns, journals or kills the engine itself; argv/env compose here
 * off the adapter's sections, read through {@link OpencodeEngineFlavor}. The
 * same host drives the preview speaker with different flavor facts, no edits.)
 *
 * ---------------------------------------------------------------------------
 * WHAT THIS FILE OWNS, AND WHY IT IS THE ONLY PART IN THE DAEMON
 * ---------------------------------------------------------------------------
 *
 * The driver itself — client, SSE, receipts, interactions, events — is in
 * `./runtime.js`, testable in-process. What could not go there is everything
 * below: composing the engine's argv and env off the adapter's sections,
 * binding the session-held engine over its loopback port, and re-attaching
 * to the survivor after a restart. This is the `OpencodeRuntimeHost`
 * implementation, and it is deliberately nothing but that.
 *
 * THIS FAMILY NEVER FORKS, JOURNALS OR KILLS. Every process act — start,
 * re-attach, destroy — goes through the injected `EngineProcessOwner`, which
 * the session layer implements over its durable process; the binding journal
 * arrives as a port the session layer holds. That is what makes a supervisor
 * restart leave the server running: the child is the HOST's, not the
 * supervisor's, so the driver's `adopt()` rebinds to the survivor instead of
 * starting over. `grep child_process` in this file must stay empty; process
 * mechanics live behind the session-owned `engines` port.
 *
 * ---------------------------------------------------------------------------
 * THE SECRET (spec §6) — THREE RULES, ALL LOAD-BEARING
 * ---------------------------------------------------------------------------
 *
 *   1. IT IS MANDATORY. Not configurable, not skippable on "just loopback". A
 *      loopback port is reachable by every local process and every local user,
 *      and this one fronts an agent with a shell and the filesystem.
 *   2. IT RIDES THE ENV, NEVER ARGV. `/proc/<pid>/cmdline` is world-readable; a
 *      secret in argv is a secret everyone on the box has.
 *   3. IT IS PERSISTED 0600 AND NOWHERE ELSE. `adopt()` after a daemon restart
 *      needs it to talk to a server that is still running, so it must survive —
 *      which means the journal file's mode is part of the mechanism, not
 *      hygiene.
 *
 * ---------------------------------------------------------------------------
 * WHY THE SCOPE RECLAIM IS NOT LEFT TO THE HOST
 * ---------------------------------------------------------------------------
 *
 * `podium-host create` reclaims a stale scope squatting the label's unit name
 * itself, guarded on no live host — the liveness guard that fits a host-owned
 * child. The guard that stays HERE is the one that fits the SERVER: health-probe
 * the journalled port with the journalled secret. A unit whose server answers
 * is adopted, never reclaimed; only a server that does not answer is replaced.
 *
 * Without that distinction, the documented failure is specific and nasty: the
 * unit name is deterministic, `systemd-run` refuses "unit already exists", the
 * child SILENTLY falls back into the daemon's own cgroup, and the next redeploy's
 * `KillMode=control-group` takes the agent down with the daemon.
 */

import { randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { createLogger } from '@podium/logger'
import type { HarnessAgent, SessionId } from '@podium/model'
import { asSessionId } from '@podium/model'
import type { RuntimeHistoryPage, RuntimeHistoryRange } from '@podium/protocol/daemon'
import { opencodeTranscript } from '../../../adapters/opencode/transcript.js'
import { harnessCommand } from '../../../bound-command.js'
import type { HarnessContext, HarnessInstallation } from '../../../harness-context-types.js'
import {
  agentLaunchTerms,
  agentTermsFor,
  type LaunchFolders,
  launchPosture,
} from '../../../launch-terms.js'
import { opencodeDbPath } from '../../../opencode/db.js'
import type { PodiumGrants } from '../../../posture-types.js'
import { readOpencodePromptHistory } from '../../../store/sources/sqlite.js'
import {
  gateHarnessVersion,
  harnessVersionDiagnostic,
  OPENCODE_VERSION_POLICY,
} from '../../../version-policy.js'
import type { ScopeResources } from '../../capabilities.js'
import type { AttachmentStager } from '../../turns.js'
import { readEngineHistoryFromGrammar } from '../engine-history.js'
import type {
  EngineAttachment,
  EngineProcessOwner,
  EngineSupervisor,
  SessionEngineOwner,
} from '../engine-supervision.js'
import { bindingRecordsOf, EngineBindUnrecoverable } from '../engine-supervision.js'
import type { OpencodeClient, OpencodeClientConfig } from './client.js'
import type { OpencodeEngineFlavor } from './engine-facts.js'
import type {
  OpencodeJournalEntry,
  OpencodeRuntimeHost,
  OpencodeServerEndpoint,
} from './runtime.js'
import { gateOpencodeVersion, type OpencodeVersionDiagnostic } from './version.js'

const log = createLogger('harness:opencode-engine-host')

/** How long to wait for `opencode serve` to answer `/global/health`. Generous:
 *  the binary is ~180MB and a cold start on a loaded box is seconds, not
 *  milliseconds. */
const READY_TIMEOUT_MS = 60_000
const READY_POLL_MS = 250
/**
 * Every readiness probe is individually bounded.
 *
 * A probe with no timeout is how a readiness loop turns into a hang: a socket
 * that accepts and never answers holds the whole loop on its first iteration,
 * and the caller sees "spawn never returned" rather than "the server is not
 * ready".
 */
const PROBE_TIMEOUT_MS = 2000

/**
 * Provider credentials that MUST NOT reach the child.
 *
 * The opencode reference warns that a provider key in the environment OVERRIDES
 * the stored OAuth credential — so a daemon that happens to carry
 * `ANTHROPIC_API_KEY` would silently bill a different account than the one the
 * operator logged in as, and would do it invisibly. Stripping them makes the
 * session use exactly the credential `opencode auth login` stored.
 *
 * READ OFF THE MANIFEST since POD-2296, where the terminal spawn path needed the
 * same fact for every harness and the honest place to answer "which vars override
 * THIS CLI's login" turned out to be the CLI's own manifest. Same array, same
 * name, same importers — it just has one home now.
 */
// ---------------------------------------------------------------------------
// Ports, readiness, liveness
// ---------------------------------------------------------------------------

/**
 * A free loopback port, chosen by the KERNEL and then handed to opencode.
 *
 * `opencode serve --port 0` exists, but reading back which port it chose means
 * parsing its stdout banner — and a driver whose binding depends on scraping a
 * log line has a binding that breaks when the log line changes. Binding a
 * throwaway listener and releasing it has a race window measured in
 * milliseconds, and losing that race is a clean failure (opencode fails to bind
 * and never becomes ready) rather than a silent misbinding.
 */
async function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      if (typeof address === 'object' && address) {
        const { port } = address
        probe.close(() => resolve(port))
        return
      }
      probe.close(() => reject(new Error('could not determine a free loopback port')))
    })
  })
}

const basicAuth = (secret: string, username: string): string =>
  `Basic ${Buffer.from(`${username}:${secret}`).toString('base64')}`

/** One bounded health probe. `false` covers dead, not-yet-listening AND wrong
 *  secret — all three mean "not usable", which is the only question here.
 *  EXPORTED for the teardown reap (POD-2249): the journalled secret is the
 *  exact-identity proof that a journalled pid is still THIS session's server —
 *  the same guard the launch path documents below ("Stopping a live server
 *  here would kill a session we were about to adopt"). */
export async function probeHealth(
  baseUrl: string,
  secret: string,
  // Defaults are the stable speaker's (the only speaker flavors today pair
  // with journalled entries); the engine host always passes its flavor's own.
  username = 'podium',
  healthPath = '/global/health',
): Promise<boolean> {
  try {
    const response = await fetch(`${baseUrl}${healthPath}`, {
      headers: { authorization: basicAuth(secret, username) },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    })
    return response.ok
  } catch {
    return false
  }
}
async function waitForReady(
  health: (baseUrl: string, secret: string) => Promise<boolean>,
  baseUrl: string,
  secret: string,
  deadlineMs: number,
): Promise<boolean> {
  const deadline = Date.now() + deadlineMs
  while (Date.now() < deadline) {
    if (await health(baseUrl, secret)) return true
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, READY_POLL_MS)
      timer.unref?.()
    })
  }
  return false
}

// ---------------------------------------------------------------------------
// The version gate
// ---------------------------------------------------------------------------

/**
 * Probe `opencode --version` asynchronously and cache the verdict.
 *
 * Definitive answers live for the daemon lifetime. An inconclusive answer is
 * retained only for a short retry interval: long enough that a spawn burst pays
 * for one child, not long enough to turn load or ENOENT into a permanent refusal.
 */
/** Only a version below the policy floor prevents full-driver admission. */
export type OpencodeProbeVerdict =
  | { drivable: true; reason?: 'unprobeable'; diagnostic?: OpencodeVersionDiagnostic }
  | {
      drivable: false
      reason: 'unsupported' | 'unprobeable' | 'incompatible-api'
      diagnostic: OpencodeVersionDiagnostic
    }

/**
 * THE PURE ADMISSION EVALUATION for the stable speaker. The supervisor owns
 * the probe budget, the memo and the fork; this family owns what the output
 * MEANS. Failed probes cannot establish a floor violation, even if stderr
 * contains a version.
 */
export function evaluateOpencodeVersionProbe(output: string, ok: boolean): OpencodeProbeVerdict {
  const observed = ok ? output : ''
  const status = gateHarnessVersion(OPENCODE_VERSION_POLICY, observed)
  const refusal = gateOpencodeVersion(observed)
  if (refusal) {
    return {
      drivable: false,
      reason: status === 'too-old' ? 'unsupported' : 'incompatible-api',
      diagnostic: refusal,
    }
  }
  const diagnostic = harnessVersionDiagnostic('opencode', OPENCODE_VERSION_POLICY, observed)
  return {
    drivable: true,
    ...(status === 'unparseable' ? { reason: 'unprobeable' as const } : {}),
    ...(diagnostic ? { diagnostic } : {}),
  }
}

/** The old shape, kept for the callers that only ask "may I drive it". A probe
 *  that could not answer reads as "no" here, which is right for an availability
 *  LIST — the distinction that matters is at the spawn site, which asks the
 *  verdict directly. */

/**
 * THE PURE ADMISSION EVALUATION for the preview speaker: only the exact
 * exercised preview builds drive. Stable 1.18.x uses the v1 speaker even
 * though it also serves /api: its nested `prompt` body and admission/event
 * schema differ from these previews (POD-4864). The supervisor owns the
 * probe budget, the memo and the fork.
 */
export function evaluateOpencode2VersionProbe(output: string, ok: boolean): OpencodeProbeVerdict {
  const match = /^0\.0\.0-beta-(18743|18866)$/u.exec(output.trim())
  if (ok && match) return { drivable: true }
  const diagnostic: OpencodeVersionDiagnostic = {
    code: 'opencode-version-unsupported',
    title: 'opencode server driver needs review',
    body: ok
      ? `opencode2 ${output.trim()} is outside the preview builds exercised by this driver (beta-18743 and beta-18866).`
      : `opencode2 --version did not answer: ${output || '(no output)'}`,
    observedVersion: output.trim() || '(probe failed)',
  }
  return {
    drivable: false,
    reason: ok ? 'unsupported' : 'unprobeable',
    diagnostic,
  }
}

// ---------------------------------------------------------------------------
// The host
// ---------------------------------------------------------------------------

/**
 * The client-terminal host, as this family needs it. Structural (not the
 * daemon's concrete type): the supervisor implements it over its terminal
 * host. Absence is an answer — a supervisor built without one hosts no
 * client terminals, `attachClient` returns `undefined`, and the driver
 * refuses with "this machine cannot host a client terminal".
 */
export interface OpencodeEngineClientTerminals {
  attach(input: {
    sessionId: SessionId
    target: {
      kind: string
      driverId: string
      env?: Record<string, string>
      conversation: string
      endpoint: { address?: string; username?: string; secret?: string }
      workdir: string
    }
  }): Promise<{ streamId: string; warmTtlMs: number } | undefined>
  adopt(sessionId: SessionId, kind?: string): void
  close(sessionId: SessionId, kind?: string): Promise<void>
  relaunch(sessionId: SessionId, kind: string): Promise<void>
}

/**
 * What the opencode engine host needs from whoever owns processes and disks.
 * The flavor (stable vs preview facts) selects the speaker; engine ownership
 * arrives as the session layer's port, the scope answer as the supervisor's.
 */
export interface OpencodeEngineHostDeps {
  /** Which speaker of this protocol to drive. Same host, different facts. */
  flavor: OpencodeEngineFlavor
  /**
   * The session layer's ownership of every engine: start, re-attach and
   * destroy go through it, and it holds the binding record this family
   * reports into. This family composes argv/env and binds protocol, never
   * forks. Absent (tests that never launch) = launch/adopt/stop/kill refuse
   * loudly rather than forking a child no restart could re-adopt, and
   * nothing is recorded.
   */
  engines?: SessionEngineOwner<OpencodeJournalEntry>
  /**
   * The session's transient scope unit, where the platform has one. Only
   * `scopeUnitFor` is read here — never a process verb: spawning, attaching
   * and killing are the session owner's job, delivered through `engines`.
   */
  supervision?: Pick<EngineSupervisor, 'scopeUnitFor'>
  stageAttachment: AttachmentStager
  /** Resource truth for a session's scope — memory, tasks and the kernel's own
   *  OOM-kill counter, from the supervisor's one cgroup observer. */
  resources(input: {
    sessionId: SessionId
    label: string
    pid?: number
    scopeUnit?: string
  }): ScopeResources | undefined
  /**
   * Where `opencode attach <url>` actually runs, for `attach()` (POD-2059).
   *
   * OPTIONAL, AND ITS ABSENCE IS AN ANSWER. A supervisor built without one hosts no
   * client terminals, `attachClient` below returns `undefined`, and the driver
   * refuses with "this machine cannot host a client terminal" — a per-machine
   * fact, not a capability lie: the endpoint VARIANT the opencode capability
   * declares is still the one this family produces wherever it CAN produce one.
   */
  clientTerminals?: OpencodeEngineClientTerminals
  /**
   * Supervisor-layout env for the flavor (the preview's isolated database
   * path). Flavor flags live in the facts (`extraEnv`); paths live here.
   */
  flavorEnv?: Record<string, string>
  /** Hermetic effect seam for proving the launch boundary without a child. */
  freePort?: () => Promise<number>
  /**
   * The instance agent home (`ctx.homeDir`), overriding the child's `HOME` the
   * same way the PTY path does (POD-2247). Absent = default instance, daemon
   * env unchanged. Without it a named instance's `opencode serve` reads and
   * writes the operator's REAL `~/.local/share/opencode` state.
   */
  homeDir?: string
  /** Immutable daemon ownership stamp for orphan attribution. */
  instanceUuid?: string
  now?(): number
  /**
   * Compose the engine child's environment (stored-login precedence, instance
   * overlay, managed credentials). Owned by the supervisor — the same merge
   * every other child gets — so this family never re-derives it.
   */
  buildEnv(input: {
    sessionId: SessionId
    agentKind: HarnessAgent
    /** The session's pinned context: its environment is the child's base. */
    harnessContext: HarnessContext
    homeDir?: string
    sessionEnv?: Readonly<Record<string, string>>
    /** The launch terms' env (POD-6858): wiring. */
    harnessEnv?: Readonly<Record<string, string>>
    instanceUuid?: string
  }): Record<string, string>
  /** The context a session runs under when a launch has no spec in hand
   *  (wake): see `OpencodeRuntimeHost.harnessContextFor`. */
  harnessContextFor(sessionId: SessionId): Promise<HarnessContext>
  /** Podium's grants for a session with no spec in hand (POD-6858): see
   *  `OpencodeRuntimeHost.podiumGrantsFor`. */
  podiumGrantsFor(sessionId: SessionId): Promise<PodiumGrants>
  /** The session's launch folders (POD-6858): its runtime folder for
   *  generated config and, for a worktree, the main checkout. */
  launchFoldersFor(sessionId: SessionId, workdir: string): Promise<LaunchFolders>
  /** How long a SIGTERM stop waits for the child to wind down. Shared with
   *  the reap that has to outlast it — arrives as a value rather than living
   *  here twice. */
  gracefulExitMs: number
  /**
   * Version admission for the session's installation: a diagnostic refuses
   * the launch, null admits it. The supervisor owns the probe budget, the
   * memo and the fork; this family owns the evaluation
   * (`evaluateOpencodeVersionProbe` / `evaluateOpencode2VersionProbe`).
   * Selected per flavor by the supervisor.
   */
  checkVersion(installation: HarnessInstallation): Promise<OpencodeVersionDiagnostic | null>
  /** Test seam: point the protocol client at an in-process server. */
  makeClient?(config: OpencodeClientConfig): OpencodeClient
}

/** The writer lease held by a daemon that did not die. A new generation must
 *  refuse loudly — log line naming the session — not read along silently. */
export class OpencodeEngineLeaseRefused extends Error {
  override readonly name = 'OpencodeEngineLeaseRefused'

  constructor(sessionId: SessionId, label: string) {
    super(
      `opencode engine for ${sessionId} is still driven: another daemon holds the writer lease on '${label}'`,
    )
  }
}

/**
 * The session layer's ownership of this session's engine. Engines are never
 * terminal sessions and never follow the terminal backend; a family without
 * an owner cannot summon one at all. Loud, naming the session — a refused
 * launch beats a child no restart could re-adopt.
 */
function engineOwner(
  engines: EngineProcessOwner | undefined,
  sessionId: SessionId,
): EngineProcessOwner {
  if (!engines) {
    throw new Error(
      `opencode engine for ${sessionId} requires the session engine owner: this family never spawns its own engine`,
    )
  }
  return engines
}

/**
 * The session's transient scope unit, where the platform has one. Only the
 * scope answer is read here — never a process verb.
 */
function engineScope(
  supervision: Pick<EngineSupervisor, 'scopeUnitFor'> | undefined,
  sessionId: SessionId,
): Pick<EngineSupervisor, 'scopeUnitFor'> {
  if (!supervision) {
    throw new Error(
      `opencode engine for ${sessionId} requires the session scope port: this family never spawns its own engine`,
    )
  }
  return supervision
}

/** What the family holds for a live engine: the supervision attachment plus
 *  what the host has told us since. The EXITED frame lands in `exit` — the
 *  exit status reaches the family through the host, never inferred from a
 *  dead pipe. */
interface HeldEngine {
  session: EngineAttachment
  childPid: number | undefined
  exit: { code: number; signal: number } | undefined
  banner: string
}

/** The label a session's scope unit is named from. Same shape as the PTY
 *  side's so an operator reading `systemctl --user list-units` sees one
 *  convention: `podium-<token>-<sessionId>`, where the token is the flavor's
 *  client-terminal label token read through the facts. It contains the
 *  session id, which is also what charges the host-held engine to the session
 *  in `/proc` attribution. */
export const opencodeScopeLabel = (flavor: OpencodeEngineFlavor, sessionId: SessionId): string =>
  `podium-${flavor.scopeToken}-${sessionId}`

export function createOpencodeEngineHost(deps: OpencodeEngineHostDeps): OpencodeRuntimeHost {
  const flavor = deps.flavor
  const records = bindingRecordsOf(deps.engines)
  const driverId = flavor.driverId
  const username = flavor.username
  const healthPath = flavor.healthPath
  const scopeLabel = (sessionId: SessionId): string => opencodeScopeLabel(flavor, sessionId)
  const health = (baseUrl: string, secret: string): Promise<boolean> =>
    probeHealth(baseUrl, secret, username, healthPath)
  /** Every engine this daemon generation currently holds a host attachment for.
   *  A daemon restart empties this map without touching the engines — the next
   *  generation re-attaches by label through `attachEngine`. */
  const engines = new Map<SessionId, HeldEngine>()

  /**
   * Tap a host attachment: the merged stdout/stderr ring feeds the launch
   * banner, and the host's EXITED frame records the real status. A previous
   * attachment for the session is released first — one holder per engine, so a
   * re-attach never strands a lease. The tap stays registered for the
   * attachment's life; `engines.delete` before signalling is what keeps an
   * EXPECTED ending (stop/kill) from logging as a crash.
   */
  function tapEngine(sessionId: SessionId, session: EngineAttachment): HeldEngine {
    const prev = engines.get(sessionId)
    if (prev && prev.session !== session) prev.session.dispose()
    const held: HeldEngine = { session, childPid: undefined, exit: undefined, banner: '' }
    engines.set(sessionId, held)
    session.connection.onData((_seq, data) => {
      held.banner = `${held.banner}${data.toString('utf8')}`.slice(-2000)
    })
    session.connection.onExit((code, signal) => {
      held.exit = { code, signal }
      if (engines.get(sessionId) === held) {
        log.warn('opencode engine exited on its own', { sessionId, code, signal })
      }
    })
    return held
  }

  /**
   * Re-attach to the host holding this session's engine, as the writer.
   * `undefined` when no host answers (nothing to rebind to); THROWS when a
   * stale daemon still holds the writer lease — the new generation refuses
   * loudly rather than driving half of an engine.
   */
  async function attachEngine(
    owner: EngineProcessOwner,
    sessionId: SessionId,
    label: string,
  ): Promise<HeldEngine | undefined> {
    let session: EngineAttachment
    try {
      ;({ attachment: session } = await owner.reattachEngine({ label, fromSeq: 'tail', sessionId }))
    } catch (err) {
      log.warn('could not re-attach to the opencode engine host', { err, sessionId, label })
      return undefined
    }
    return claimEngine(sessionId, label, session)
  }

  /**
   * Take ownership of a host attachment: confirm the writer lease, then tap.
   * A lease held elsewhere is a stale daemon still driving this engine — loud
   * refusal, never silent read-along. A welcome that never arrives degrades to
   * `undefined` for adopt paths; launch turns it into a throw. A fresh spawn
   * passes through here too: adopting a live host whose lease is held is the
   * two-daemons case even on the launch path.
   */
  async function claimEngine(
    sessionId: SessionId,
    label: string,
    session: EngineAttachment,
  ): Promise<HeldEngine | undefined> {
    let welcome: Awaited<EngineAttachment['ready']>
    try {
      welcome = await session.ready
    } catch (err) {
      log.warn('opencode engine host never welcomed its attach', { err, sessionId, label })
      session.dispose()
      engines.delete(sessionId)
      return undefined
    }
    if (!welcome.lease) {
      // A REFUSED SECOND ATTACH NEVER DROPS THE FIRST (POD-4807). The
      // attachment that failed was never tapped into `engines`, so whatever
      // the map holds is the still-live first holder. Disposing the failed
      // attachment releases the second connection; the entry stays for its owner.
      session.dispose()
      log.error('refusing an opencode engine whose writer lease is held elsewhere', {
        sessionId,
        label,
      })
      throw new OpencodeEngineLeaseRefused(sessionId, label)
    }
    const held = tapEngine(sessionId, session)
    held.childPid = welcome.childPid
    return held
  }

  /** Did this engine report its own exit within the window? The host's EXITED
   *  frame, never a dead-pipe inference. */
  const engineExited = (held: HeldEngine, ms: number): Promise<boolean> =>
    new Promise((resolve) => {
      if (held.exit) {
        resolve(true)
        return
      }
      const timer = setTimeout(() => {
        off()
        resolve(false)
      }, ms)
      timer.unref?.()
      const off = held.session.connection.onExit(() => {
        clearTimeout(timer)
        resolve(true)
      })
    })

  const adapterFor = (sessionId: SessionId): EngineProcessOwner =>
    engineOwner(deps.engines, sessionId)
  const scopeFor = (sessionId: SessionId, label: string): string | undefined =>
    engineScope(deps.supervision, sessionId).scopeUnitFor(label)

  const endpointFor = (input: {
    sessionId: SessionId
    baseUrl: string
    secret: string
    pid: number | undefined
    scopeUnit: string | undefined
    held: HeldEngine | undefined
    databasePath?: string
  }): OpencodeServerEndpoint => ({
    baseUrl: input.baseUrl,
    username,
    password: input.secret,
    process: {
      /**
       * EXACT IDENTITY, and deliberately not the port.
       *
       * A port is recycled by the kernel within seconds; a binding keyed on one
       * would let `adopt()` bind to whatever process happened to inherit it —
       * "a session that reports someone else's work", which the contract calls
       * worse than not adopting. The key is the scope label, which is unique to
       * this session for the machine's lifetime.
       */
      key: scopeLabel(input.sessionId),
      ...(input.pid !== undefined ? { pid: input.pid } : {}),
      ...(input.scopeUnit ? { scopeUnit: input.scopeUnit } : {}),
    },
    stop: async () => {
      const held = input.held ?? engines.get(input.sessionId)
      engines.delete(input.sessionId)
      // SIGTERM is the graceful stop. There is no stdin-EOF equivalent under
      // the host — the host owns the child's stdin — so the signal carries the
      // grace the old EOF attempt used to spend, bounded by the shared budget.
      if (held) {
        try {
          held.session.connection.signal(15)
        } catch {
          // Already gone; the sweep below is still owed its scope.
        }
        await engineExited(held, deps.gracefulExitMs)
        held.session.dispose()
      }
      // AND THE CLIENT TERMINAL. Attachment lifecycle is strictly subordinate to
      // the session (spec §5): a client left alive against a server that just died
      // shows a frozen screen and holds its memory for the warm TTL, for a session
      // nobody can reach any more.
      await deps.clientTerminals?.close(input.sessionId, flavor.attachKind)
      // AND THE SCOPE. On an exited engine this only sweeps the lingering host
      // and the squatted unit name; on a wedged one the host escalates past
      // SIGTERM on its own. The sweep is the session owner's act.
      await adapterFor(input.sessionId).destroyEngine(scopeLabel(input.sessionId), input.sessionId)
    },
    kill: async () => {
      const held = input.held ?? engines.get(input.sessionId)
      engines.delete(input.sessionId)
      held?.session.dispose()
      await deps.clientTerminals?.close(input.sessionId, flavor.attachKind)
      await adapterFor(input.sessionId).destroyEngine(scopeLabel(input.sessionId), input.sessionId)
      records.released(input.sessionId)
    },
    resources: () =>
      deps.resources({
        sessionId: input.sessionId,
        label: scopeLabel(input.sessionId),
        ...(input.pid !== undefined ? { pid: input.pid } : {}),
        ...(input.scopeUnit ? { scopeUnit: input.scopeUnit } : {}),
      }),
    /** The host's EXITED frame, when the engine has reported its own exit. */
    engineExit: () => input.held?.exit ?? engines.get(input.sessionId)?.exit,
    ...(input.databasePath ? { databasePath: input.databasePath } : {}),
    readHistoryAfterExit: (sessionId) => {
      if (!input.databasePath || !(input.held?.exit ?? engines.get(input.sessionId)?.exit))
        return undefined
      return readOpencodePromptHistory({ sessionId, databasePath: input.databasePath })
    },
  })

  return {
    driverId,
    bindings: records,
    ...(deps.makeClient
      ? {
          makeClient: (config: OpencodeClientConfig) =>
            deps.makeClient!({
              ...config,
              ...(deps.flavorEnv?.OPENCODE_DB ? { databasePath: deps.flavorEnv.OPENCODE_DB } : {}),
            }),
        }
      : {}),
    stageAttachment: deps.stageAttachment,
    now: deps.now ?? (() => Date.now()),
    /** 32 bytes from the CSPRNG. Not a uuid, not a timestamp: this is the only
     *  thing between a local process and a credentialed agent. */
    randomSecret: () => randomBytes(32).toString('hex'),
    mintSessionId: () => asSessionId(crypto.randomUUID()),

    harnessContextFor: (sessionId) => deps.harnessContextFor(sessionId),
    podiumGrantsFor: (sessionId) => deps.podiumGrantsFor(sessionId),

    async launch(input) {
      // The session's pinned installation (POD-6546), never a bare name.
      const executable = input.harnessContext.installation.executable
      const diagnostic = await deps.checkVersion(input.harnessContext.installation)
      if (diagnostic) {
        // REFUSED, NOT DEGRADED. A driver written against shapes this binary may
        // not speak would fail somewhere deep in a mapping, and the operator
        // would read it as a Podium bug.
        throw new Error(`${diagnostic.title}: ${diagnostic.body}`)
      }

      // A client terminal from a PREVIOUS life of this session is pointed at a
      // server that is about to be replaced by one on a different port. It cannot
      // be re-used and would sit warm showing a dead connection, so it goes now
      // rather than at its TTL.
      await deps.clientTerminals?.close(input.sessionId, flavor.attachKind)

      const port = await (deps.freePort ?? freeLoopbackPort)()
      const baseUrl = `http://127.0.0.1:${port}`
      const label = scopeLabel(input.sessionId)
      const owner = adapterFor(input.sessionId)

      /**
       * A journalled server that still answers IS this session's engine.
       *
       * Before the host owned the child this guard only skipped the scope
       * reclaim; the launch then started a SECOND server and orphaned the
       * first. Now the live server is adopted in place — same port, same
       * secret, same conversation — and no second engine ever exists under one
       * label. The health probe with the journalled secret is still the exact-
       * identity proof: a recycled port answers nothing on this credential.
       */
      const previous = records.recorded(input.sessionId)
      if (previous && (await health(previous.baseUrl, previous.secret))) {
        // A lease held elsewhere throws out of here: spawning a second server
        // beside one another daemon drives would be a split brain, so the
        // refusal propagates instead of falling through to a fresh spawn.
        const held = await attachEngine(owner, input.sessionId, label)
        if (held) {
          return endpointFor({
            sessionId: input.sessionId,
            baseUrl: previous.baseUrl,
            secret: previous.secret,
            pid: held.childPid ?? previous.process.pid,
            scopeUnit: scopeFor(input.sessionId, label),
            held,
            ...(previous.databasePath ? { databasePath: previous.databasePath } : {}),
          })
        }
        // The server answers but no host holds it — a host crash orphaned it.
        // Drivable is drivable: adopt without exit reporting (said out loud)
        // rather than leak a live server beside a fresh one.
        log.warn('adopting an opencode server its host no longer holds', {
          sessionId: input.sessionId,
          baseUrl: previous.baseUrl,
        })
        return endpointFor({
          sessionId: input.sessionId,
          baseUrl: previous.baseUrl,
          secret: previous.secret,
          pid: previous.process.pid,
          scopeUnit: previous.process.scopeUnit,
          held: undefined,
          ...(previous.databasePath ? { databasePath: previous.databasePath } : {}),
        })
      }

      // LOOPBACK, NOT A SETTING. The host is fixed and not configurable.
      const serveArgv = flavor.serveArgs(executable, port)
      // The server runs on the harness's `engine` terms (POD-6858); what they
      // add to the env is wiring, under the flavor's and the server's own keys.
      const terms = agentTermsFor(
        flavor.harnessKind,
        launchPosture(
          {
            posture: input.posture,
            grants: input.grants,
            workdir: input.workdir,
            context: input.harnessContext,
          },
          await deps.launchFoldersFor(input.sessionId, input.workdir),
        ),
      )
      const [, ...args] = serveArgv
      const command = harnessCommand(
        input.harnessContext,
        { args },
        agentLaunchTerms(terms.manifest, 'engine', terms.posture),
      )

      const env: Record<string, string> = deps.buildEnv({
        ...(deps.instanceUuid ? { instanceUuid: deps.instanceUuid } : {}),
        sessionId: input.sessionId,
        agentKind: flavor.harnessKind,
        harnessContext: input.harnessContext,
        ...(deps.homeDir ? { homeDir: deps.homeDir } : {}),
        ...(input.env ? { sessionEnv: input.env } : {}),
        ...(Object.keys(command.env).length > 0 ? { harnessEnv: command.env } : {}),
      })
      Object.assign(env, flavor.extraEnv(), deps.flavorEnv)
      env.OPENCODE_SERVER_USERNAME = username
      // RULE 2: the secret is HERE. It appears in `serveArgv` nowhere, and this
      // is the assertion `opencode-server.test.ts` pins.
      env.OPENCODE_SERVER_PASSWORD = input.secret
      // `env` is the child's whole environment (harnessChildEnv over the
      // session's context), so the database the engine opens is the one these
      // keys name: never the daemon's own XDG_DATA_HOME or OPENCODE_DB.
      const dataHome = env.XDG_DATA_HOME
      const databasePath = resolve(
        input.workdir,
        env.OPENCODE_DB ??
          (dataHome
            ? join(dataHome, 'opencode', 'opencode.db')
            : opencodeDbPath(input.harnessContext.home)),
      )
      // opencode only publishes `question.asked` when its question tool is on,
      // and a driver that maps question interactions but never receives one is
      // a feature that exists only in the type system.
      env.OPENCODE_ENABLE_QUESTION_TOOL = env.OPENCODE_ENABLE_QUESTION_TOOL ?? '1'

      /**
       * THE ENGINE, UNDER THE HOST. The session owner starts `opencode serve`
       * under podium-host `--no-pty` in the session's transient scope: pipes,
       * not a pty, and the host — not this daemon — holds the child's stdin.
       * Provider keys are stripped by the host AFTER the env merge, the same
       * removal the old `delete` loop did, so the session uses exactly the
       * credential `opencode auth login` stored. This family hands the owner
       * its composed spec and binds the attachment it gets back; summoning the
       * process is the owner's job, never this family's.
       */
      let held: HeldEngine | undefined
      try {
        held = await claimEngine(
          input.sessionId,
          label,
          (
            await owner.startEngine({
              sessionId: input.sessionId,
              label,
              command,
              cwd: input.workdir,
              env,
              stripEnv: flavor.stripEnv,
            })
          ).attachment,
        )
      } catch (err) {
        engines.delete(input.sessionId)
        throw err
      }
      if (!held) {
        engines.delete(input.sessionId)
        throw new Error(`opencode engine host for ${input.sessionId} never welcomed its spawn`)
      }

      const ready = await waitForReady(health, baseUrl, input.secret, READY_TIMEOUT_MS)
      if (!ready) {
        const banner = held.banner.trim()
        // §4.8: THE ENGINE IS UP BUT THE PROTOCOL WILL NOT BIND. Our hold is
        // released (engines.delete + dispose) so a later generation can
        // adopt, but the engine is KEPT — killing it would destroy what the
        // lifecycle owner could still adopt from this error's address and
        // secret, and dropping it unjournalled would be silent orphaning.
        // (Phase 2 DaemonSession owns kept-engine journalling.)
        engines.delete(input.sessionId)
        held.session.dispose()
        log.warn('opencode engine is up but its server did not answer; keeping the engine', {
          sessionId: input.sessionId,
          baseUrl,
        })
        throw new EngineBindUnrecoverable(
          input.sessionId,
          'launch',
          baseUrl,
          `opencode serve did not answer ${healthPath} on ${baseUrl} within ${READY_TIMEOUT_MS}ms${
            banner ? `: ${banner}` : ''
          }`,
          input.secret,
        )
      }
      if (process.platform !== 'linux') {
        // DECLARED, NOT HIDDEN. Without a systemd user manager the session runs
        // in the daemon's cgroup: it still works, but per-session memory
        // accounting and OOM isolation are gone, and a redeploy's
        // KillMode=control-group reaches it.
        log.warn('opencode session is running unscoped', {
          sessionId: input.sessionId,
        })
      }
      return endpointFor({
        sessionId: input.sessionId,
        baseUrl,
        secret: input.secret,
        pid: held.childPid,
        scopeUnit: scopeFor(input.sessionId, label),
        held,
        databasePath,
      })
    },

    async adopt(binding) {
      /**
       * A SESSION THAT DID NOT SURVIVE TAKES ITS CLIENT TERMINAL WITH IT.
       *
       * Every refusal below means this binding has no live server on this
       * machine — no journal entry, a different incarnation, or nothing
       * answering. A client terminal for it is pointed at something gone, and it
       * is in its OWN scope, so nothing else on this machine would ever reap it:
       * the durable census only matches labels against session rows and never
       * kills. That is the "resident until the machine rebooted" outcome the
       * success path's `adopt` exists to prevent, arrived at through the door
       * where the client is guaranteed useless. `close()` costs nothing when
       * there is nothing there — it asks `hasMaster` before spending a signal.
       */
      const abandon = async (): Promise<undefined> => {
        await deps.clientTerminals?.relaunch(binding.sessionId, flavor.attachKind)
        return undefined
      }
      const entry = records.recorded(binding.sessionId)
      if (!entry) return abandon()
      /**
       * EXACT IDENTITY BEFORE LIVENESS. A journal entry whose process key does
       * not match the binding describes a DIFFERENT incarnation of this session,
       * and adopting it would rebind to a server that may be running someone
       * else's conversation.
       */
      if (entry.process.key !== binding.process.key) return abandon()
      // …and then: is anything still answering, with the secret we stored? A
      // port that has been recycled answers nothing on this credential, which is
      // exactly the discrimination we need.
      if (!(await health(entry.baseUrl, entry.secret))) return abandon()
      // The server survived — and because it runs under the host, the host did
      // too. Re-attach to it as the writer: the attachment carries the exit
      // reporting and the writer lease proves no stale daemon still drives it.
      // A lease held elsewhere throws out of here rather than abandoning: the
      // driver must hear the refusal loudly, not resume a server it cannot own.
      const label = scopeLabel(binding.sessionId)
      const held = await attachEngine(adapterFor(binding.sessionId), binding.sessionId, label)
      if (!held) {
        // The server answers but no host holds it — a host crash orphaned it.
        // Drivable is drivable: adopt without exit reporting (said out loud)
        // rather than strand a live conversation.
        log.warn('adopting an opencode server its host no longer holds', {
          sessionId: binding.sessionId,
          baseUrl: entry.baseUrl,
        })
      }
      // The session survived this daemon, and so may its client terminal: the
      // attachment is in its own scope precisely so a redeploy cannot reach it.
      // Nobody is holding its idle clock any more, so put it back under the
      // reaper — an unadopted one would stay resident until the machine rebooted.
      deps.clientTerminals?.adopt(binding.sessionId)
      return endpointFor({
        sessionId: binding.sessionId,
        baseUrl: entry.baseUrl,
        secret: entry.secret,
        pid: held?.childPid ?? entry.process.pid,
        scopeUnit: held ? scopeFor(binding.sessionId, label) : entry.process.scopeUnit,
        held,
        ...(entry.databasePath ? { databasePath: entry.databasePath } : {}),
      })
    },

    /**
     * THE STORE READ OVER THE SQLITE DATABASE — the host half of the injected
     * `readHistory` port the driver answers `transcript.history` through.
     *
     * ONE shared implementation (`../engine-history.js`): the sqlite database
     * named by the resume value (the `ses_…` id the driver passes), falling
     * back to the shared store when no isolated database names it. A session
     * with no messages yet reads as an empty page, never an error.
     */
    async readHistory(
      session: {
        sessionId: SessionId
        agentKind: 'opencode'
        cwd: string
        resume?: { kind: string; value: string }
        pathHint?: string
      },
      range: Omit<RuntimeHistoryRange, 'direction'> & {
        direction?: RuntimeHistoryRange['direction']
      },
    ): Promise<RuntimeHistoryPage> {
      return readEngineHistoryFromGrammar(
        opencodeTranscript,
        session,
        range,
        await deps.harnessContextFor(session.sessionId),
      )
    },

    /**
     * THE CLIENT TERMINAL: `opencode attach <url>` against THIS session's server
     * (POD-2059). The process itself, its scope and its warm window are
     * `opencode-attach.ts`'s; what belongs here is which server and which
     * conversation it must open.
     *
     * THE URL COMES FROM THE DRIVER, THE REST FROM THE JOURNAL. The driver holds
     * the live binding, so its `url` is the authoritative one; the journal is
     * where the conversation id and the credential for it were persisted, and
     * they are written together on every bind so they cannot disagree with it.
     *
     * WHICH MEANS THIS PATH NEVER CONSULTS THE SESSION ROW, and that is a
     * decision rather than an accident of where the fields live (POD-2086
     * measured a server that outlived the row that describes it: scope active,
     * `/global/health` answering 200, the row saying 'exited' — POD-2114). An
     * attach is a request to see A RUNNING SERVER, and the journal plus a live
     * credential is the only evidence on this machine of whether one is running.
     * Refusing because the server's bookkeeping has written the session off
     * would deny the operator the terminal most likely to explain WHY, at
     * exactly the moment they need it.
     *
     * `mode` IS DELIBERATELY NOT FORWARDED. Peek and take-over are the same
     * screen; who may type is the control lease's question, and the driver has
     * already settled it (it refuses a take-over the lease holds) before this is
     * called. Passing a parameter the client host would not read is how a branch
     * nobody wrote comes to look intentional.
     */
    async attachClient(input) {
      const terminals = deps.clientTerminals
      if (!terminals) return undefined
      const entry = records.recorded(input.sessionId)
      /**
       * NO CONVERSATION ID, NO ATTACH. `opencode attach` without `--session`
       * opens a DIFFERENT conversation on the same server, which is a terminal
       * the user did not ask for — and a screen showing someone else's chat is
       * worse than a refusal. A bound session always has one; this is the
       * pre-bind window, not a supported degradation.
       */
      if (!entry?.opencodeSessionId) return undefined
      try {
        return await terminals.attach({
          sessionId: input.sessionId,
          target: {
            kind: flavor.attachKind,
            driverId,
            env: { ...flavor.extraEnv(), ...deps.flavorEnv },
            conversation: entry.opencodeSessionId,
            // Loopback TCP with a mandatory per-session secret: the URL and the
            // credential travel together because the transport says they must.
            endpoint: {
              address: input.url,
              username: entry.username,
              secret: entry.secret,
            },
            workdir: entry.workdir,
          },
        })
      } catch (err) {
        // A client that would not start is a machine that cannot host one right
        // now, which is exactly what `undefined` says. The CAUSE only exists
        // here, so it is logged here rather than lost in the refusal's wording.
        log.warn('could not host a client terminal for the session', {
          err,
          sessionId: input.sessionId,
        })
        return undefined
      }
    },
  }
}
