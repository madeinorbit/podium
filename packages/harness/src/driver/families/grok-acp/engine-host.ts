/**
 * Session-owned process host for the Grok ACP driver.
 *
 * (Moved from apps/daemon/src/runtime/grok-acp-server.ts in 1.5: the daemon
 * stops knowing this headless harness. The family is handed the engine
 * attachment by the session layer through the injected `engines` port and
 * never spawns, journals or kills the engine itself; argv/env compose here
 * off the adapter's sections, read through {@link GrokEngineFacts}.)
 *
 * THE ENGINE RUNS UNDER PODIUM-HOST (`--no-pty`), OWNED BY THE SESSION
 * LAYER'S DURABLE PROCESS (POD-4433). The host's pipe mode carries the ACP
 * stdio: the merged ring IS the child's stdout, stdin arrives via WRITE, and
 * a supervisor restart re-attaches to the same pipes instead of replacing the
 * child. The driver then `session/load`s the native session named by the
 * binding journal over a FRESH stdio channel to the SURVIVING engine —
 * durable, not faked.
 * `grep child_process` in this file must stay empty; process mechanics live
 * behind the session-owned `engines` port.
 */

import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs'
import { createLogger } from '@podium/logger'
import type { HarnessAgent, SessionId } from '@podium/model'
import { asSessionId } from '@podium/model'
import type { RuntimeHistoryPage, RuntimeHistoryRange } from '@podium/protocol/daemon'
import { grokSessionPaths } from '../../../adapters/grok/instrumentation.js'
import { grokTranscript } from '../../../adapters/grok/transcript.js'
import { harnessCommand } from '../../../bound-command.js'
import type { HarnessContext, HarnessInstallation } from '../../../harness-context-types.js'
import {
  agentLaunchTerms,
  agentTermsFor,
  type LaunchFolders,
  launchPosture,
} from '../../../launch-terms.js'
import type { PodiumGrants } from '../../../posture-types.js'
import {
  GROK_ACP_VERSION_POLICY,
  gateHarnessVersion,
  harnessVersionDiagnostic,
} from '../../../version-policy.js'
import type { ScopeResources } from '../../capabilities.js'
import { readEngineHistoryFromGrammar } from '../engine-history.js'
import type {
  EngineAttachment,
  EngineProcessOwner,
  EngineSupervisor,
  SessionEngineOwner,
} from '../engine-supervision.js'
import { bindingRecordsOf } from '../engine-supervision.js'
import type { GrokAcpTransport } from './client.js'
import type { GrokEngineFacts } from './engine-facts.js'
import type { GrokAcpEndpoint, GrokAcpJournalEntry, GrokAcpRuntimeHost } from './runtime.js'
import type { GrokVersionDiagnostic } from './version.js'

const log = createLogger('harness:grok-acp-engine-host')

/** Only a version below the policy floor prevents full-driver admission. */
export type GrokAcpProbeVerdict =
  | { drivable: true; reason?: 'unprobeable'; diagnostic?: GrokVersionDiagnostic }
  | { drivable: false; reason: 'unsupported'; diagnostic: GrokVersionDiagnostic }

/**
 * THE PURE ADMISSION EVALUATION. The supervisor owns the probe budget, the
 * memo and the fork; this family owns what the output MEANS. Failed probes
 * cannot establish a floor violation, even if stderr contains a version.
 */
export function evaluateGrokAcpVersionProbe(output: string, ok: boolean): GrokAcpProbeVerdict {
  const observed = ok ? output : ''
  const status = gateHarnessVersion(GROK_ACP_VERSION_POLICY, observed)
  const diagnostic = harnessVersionDiagnostic('grok', GROK_ACP_VERSION_POLICY, observed)
  if (status === 'too-old' && diagnostic) {
    return { drivable: false, reason: 'unsupported', diagnostic }
  }
  return {
    drivable: true,
    ...(status === 'unparseable' ? { reason: 'unprobeable' as const } : {}),
    ...(diagnostic ? { diagnostic } : {}),
  }
}

/**
 * What the grok engine host needs from whoever owns processes and disks.
 * Facts arrive as values (adapter sections, read by the family); engine
 * ownership arrives as the session layer's port, the scope answer as the
 * supervisor's.
 */
export interface GrokEngineHostDeps {
  facts: GrokEngineFacts
  /**
   * The session layer's ownership of every engine: start, re-attach and
   * destroy go through it, and it holds the binding record this family
   * reports into. This family composes argv/env and binds protocol, never
   * forks. Absent (tests that never launch) = launch/stop/kill refuse loudly
   * rather than forking a child no restart could re-adopt, and nothing is
   * recorded.
   */
  engines?: SessionEngineOwner<GrokAcpJournalEntry>
  /**
   * The session's transient scope unit, where the platform has one. Only
   * `scopeUnitFor` is read here — never a process verb: spawning, attaching
   * and killing are the session owner's job, delivered through `engines`.
   */
  supervision?: Pick<EngineSupervisor, 'scopeUnitFor'>
  /** Resource truth for a session's scope — memory, tasks and the kernel's own
   *  OOM-kill counter, from the supervisor's one cgroup observer. */
  resources(input: {
    sessionId: SessionId
    label: string
    pid?: number
    scopeUnit?: string
  }): ScopeResources | undefined
  /** Start Grok's original TUI against the native session for `attach()`. */
  attachClient?(input: {
    sessionId: SessionId
    grokSessionId: string
    workdir: string
    mode: 'takeover' | 'peek'
  }): Promise<{ streamId: string; warmTtlMs: number } | undefined>
  /**
   * The instance agent home (`ctx.homeDir`), overriding the child's `HOME` the
   * same way the PTY path does (POD-2247). Absent = default instance, daemon
   * env unchanged. Without it a named instance's `grok agent stdio` reads and
   * writes the operator's REAL `~/.grok` credentials and session stores — the
   * live find that filed this issue.
   */
  homeDir?: string
  /** Log every inbound ACP frame (the daemon's `PODIUM_GROK_ACP_TRACE=1`).
   *  A Podium debug switch the supervisor reads, never the engine's env. */
  traceFrames?: boolean
  now?: () => number
  /** Immutable supervisor ownership stamp for orphan attribution. */
  instanceUuid?: string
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
   *  (adopt): see `GrokAcpRuntimeHost.harnessContextFor`. */
  harnessContextFor(sessionId: SessionId): Promise<HarnessContext>
  /** Podium's grants for a session with no spec in hand (POD-6858): see
   *  `GrokAcpRuntimeHost.podiumGrantsFor`. */
  podiumGrantsFor(sessionId: SessionId): Promise<PodiumGrants>
  /** The session's launch folders (POD-6858): its runtime folder for
   *  generated config and, for a worktree, the main checkout. */
  launchFoldersFor(sessionId: SessionId, workdir: string): Promise<LaunchFolders>
  /** How long a SIGTERM stop waits for the child to take its stdin EOF. Shared
   *  with the reap that has to outlast it — arrives as a value rather than
   *  living here twice. */
  gracefulExitMs: number
  /** Version admission for the session's installation: only the floor can
   *  refuse a launch. The supervisor owns the probe budget, the memo and the
   *  fork; this family owns the evaluation (see `evaluateGrokAcpVersionProbe`). */
  checkVersion(installation: HarnessInstallation): Promise<GrokAcpProbeVerdict>
}

/**
 * Stable process identity for the logical Grok session.
 *
 * Adoption derives this from the Podium session id instead of trusting the
 * binding journal. That gives the journal's recorded process key an
 * independent identity to match before a fresh stdio channel is allowed to
 * load the native session it names. It contains the session id, which is also
 * what charges the host-held engine to the session in `/proc` attribution.
 */
export const grokAcpProcessKey = (facts: GrokEngineFacts, sessionId: SessionId): string =>
  `podium-${facts.scopeToken}-${String(sessionId)
    .replace(/[^a-zA-Z0-9_.-]/g, '-')
    .slice(-48)}`

/** The writer lease held by a daemon that did not die. A new generation must
 *  refuse loudly — log line naming the session — not read along silently. */
export class GrokEngineLeaseRefused extends Error {
  override readonly name = 'GrokEngineLeaseRefused'

  constructor(sessionId: SessionId, label: string) {
    super(
      `grok engine for ${sessionId} is still driven: another daemon holds the writer lease on '${label}'`,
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
      `grok engine for ${sessionId} requires the session engine owner: this family never spawns its own engine`,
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
      `grok engine for ${sessionId} requires the session scope port: this family never spawns its own engine`,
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
  /** The channel is gone though the engine never said it ended (POD-9253). */
  lost?: boolean
  banner: string
}

export function createGrokEngineHost(
  deps: GrokEngineHostDeps,
): Omit<GrokAcpRuntimeHost, 'stageAttachment'> {
  /** Every engine this daemon generation currently holds a host attachment for.
   *  A daemon restart empties this map without touching the engines — the next
   *  generation re-attaches by label through `launch` itself, which adopts a
   *  live host instead of spawning beside it. */
  const engines = new Map<SessionId, HeldEngine>()
  const records = bindingRecordsOf(deps.engines)

  const adapterFor = (sessionId: SessionId): EngineProcessOwner =>
    engineOwner(deps.engines, sessionId)

  const scopeFor = (sessionId: SessionId): Pick<EngineSupervisor, 'scopeUnitFor'> =>
    engineScope(deps.supervision, sessionId)

  /**
   * Tap a host attachment: the merged stdout/stderr ring feeds the launch
   * banner, and the host's EXITED frame records the real status. A previous
   * attachment for the session is released first — one holder per engine, so a
   * re-attach never strands a lease. `engines.delete` before signalling is
   * what keeps an EXPECTED ending (stop/kill) from logging as a crash.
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
        log.warn('Grok ACP engine exited on its own', { sessionId, code, signal })
      }
    })
    return held
  }

  /**
   * Take ownership of a host attachment: confirm the writer lease, then tap.
   * A lease held elsewhere is a stale daemon still driving this engine — loud
   * refusal, never silent read-along. A welcome that never arrives degrades to
   * `undefined` for adopt paths; launch turns it into a throw.
   */
  async function claimEngine(
    sessionId: SessionId,
    label: string,
    session: EngineAttachment,
  ): Promise<HeldEngine | undefined> {
    let welcome
    try {
      welcome = await session.ready
    } catch (err) {
      log.warn('grok engine host never welcomed its attach', { err, sessionId, label })
      session.dispose()
      engines.delete(sessionId)
      return undefined
    }
    if (!welcome.lease) {
      // A REFUSED SECOND ATTACH NEVER DROPS THE FIRST (POD-4807). The
      // attachment that failed was never tapped into `engines`, so whatever
      // the map holds is the still-live first holder — this daemon's own
      // engine on a link-blip reattach. Disposing the failed attachment
      // releases the second connection; the entry stays for its owner.
      session.dispose()
      log.error('refusing a grok engine whose writer lease is held elsewhere', {
        sessionId,
        label,
      })
      throw new GrokEngineLeaseRefused(sessionId, label)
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

  /**
   * End ONE engine — the one this endpoint owns — and sweep its scope. There
   * is no stdin-EOF graceful stop any more: the host owns the child's stdin,
   * so SIGTERM carries the grace, bounded by the shared budget. The sweep
   * itself is the session owner's: this family signals its held attachment
   * and releases it, and the owner ends the process.
   */
  async function terminate(
    sessionId: SessionId,
    signal: 'SIGTERM' | 'SIGKILL',
    held: HeldEngine | undefined,
  ): Promise<void> {
    engines.delete(sessionId)
    if (held) {
      if (signal === 'SIGTERM') {
        try {
          held.session.connection.signal(15)
        } catch {
          // Already gone; the sweep below is still owed its scope.
        }
        if (!held.lost) await engineExited(held, deps.gracefulExitMs)
      }
      held.session.dispose()
    }
    await adapterFor(sessionId).destroyEngine(grokAcpProcessKey(deps.facts, sessionId), sessionId)
  }

  return {
    bindings: records,
    now: deps.now ?? (() => Date.now()),
    mintSessionId: () => asSessionId(crypto.randomUUID()),
    onRawFrame:
      deps.traceFrames === true
        ? (sessionId, frame) => {
            log.info('Grok ACP inbound frame', { sessionId, frame })
          }
        : undefined,

    harnessContextFor: (sessionId) => deps.harnessContextFor(sessionId),
    podiumGrantsFor: (sessionId) => deps.podiumGrantsFor(sessionId),

    async launch(input) {
      const verdict = await deps.checkVersion(input.harnessContext.installation)
      if (!verdict.drivable) {
        throw new Error(`${verdict.diagnostic.title}: ${verdict.diagnostic.body}`)
      }

      const label = grokAcpProcessKey(deps.facts, input.sessionId)
      const owner = adapterFor(input.sessionId)
      // The ACP server receives cwd in session/new and session/load. A native
      // --worktree would create a second nested worktree; no SessionSpec sandbox
      // field exists, so GROK_SANDBOX/config remains authoritative.
      // argv[0] is the session's pinned installation (POD-6546), never the
      // adapter's bare command name. The engine runs on the harness's `engine`
      // terms (POD-6858); what they add to the env is wiring.
      const terms = agentTermsFor(
        deps.facts.harnessKind,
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
      const command = harnessCommand(
        input.harnessContext,
        { args: [...deps.facts.serverArgs] },
        agentLaunchTerms(terms.manifest, 'engine', terms.posture),
      )
      const env = deps.buildEnv({
        ...(deps.instanceUuid ? { instanceUuid: deps.instanceUuid } : {}),
        sessionId: input.sessionId,
        agentKind: deps.facts.harnessKind,
        harnessContext: input.harnessContext,
        ...(deps.homeDir ? { homeDir: deps.homeDir } : {}),
        ...(input.env ? { sessionEnv: input.env } : {}),
        ...(Object.keys(command.env).length > 0 ? { harnessEnv: command.env } : {}),
      })

      /**
       * THE ENGINE, UNDER THE HOST — ADOPTED WHEN IT IS ALREADY THERE.
       * The session owner starts `grok agent stdio` under podium-host
       * `--no-pty` in the session's transient scope, and adopts the live host
       * when this label already owns one — which is exactly the daemon-restart
       * case, so the driver's adopt (which loads the journalled native session
       * over the fresh transport below) rebinds to the survivor instead of
       * replacing it. An inherited API key is stripped by the host after the
       * merge: it would silently replace the user's subscription either way.
       * This family hands the owner its composed spec and binds the attachment
       * it gets back; summoning the process is the owner's job, never this
       * family's.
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
              stripEnv: deps.facts.stripEnv,
            })
          ).attachment,
        )
      } catch (err) {
        engines.delete(input.sessionId)
        throw err
      }
      if (!held) {
        engines.delete(input.sessionId)
        throw new Error(`grok engine host for ${input.sessionId} never welcomed its spawn`)
      }
      if (process.platform !== 'linux') {
        log.warn('Grok ACP session is running unscoped', { sessionId: input.sessionId })
      }

      const scopeUnit = scopeFor(input.sessionId).scopeUnitFor(label)
      const endpoint: GrokAcpEndpoint = {
        transport: hostTransport(input.sessionId, held, () =>
          owner.destroyEngine(label, input.sessionId),
        ),
        process: {
          key: label,
          ...(held.childPid !== undefined ? { pid: held.childPid } : {}),
          ...(scopeUnit ? { scopeUnit } : {}),
        },
        stop: () => terminate(input.sessionId, 'SIGTERM', held),
        kill: async () => {
          await terminate(input.sessionId, 'SIGKILL', held)
          records.released(input.sessionId)
        },
        resources: () =>
          deps.resources({
            sessionId: input.sessionId,
            label,
            ...(held.childPid !== undefined ? { pid: held.childPid } : {}),
            ...(scopeUnit ? { scopeUnit } : {}),
          }),
        alive: () => held.exit === undefined && !held.lost,
        /** The host's EXITED frame, when the engine has reported its own exit. */
        engineExit: () => held.exit ?? engines.get(input.sessionId)?.exit,
        // `grok agent stdio` takes no mode flag: the runtime sets the
        // session's initial mode from what the terms asked for (POD-6858).
        requestedMode: command.terms.requestedMode,
      }
      return endpoint
    },

    async readNativeUpdates(input) {
      const path = grokSessionPaths({
        cwd: input.workdir,
        sessionId: input.grokSessionId,
        // The session's account (POD-6536), the folders its engine writes.
        homeDir: (await deps.harnessContextFor(input.sessionId)).home,
      }).updatesPath
      let descriptor: number | undefined
      try {
        descriptor = openSync(path, 'r')
        const size = fstatSync(descriptor).size
        const offset = size < input.offset ? 0 : input.offset
        const bytes = Buffer.allocUnsafe(Math.max(0, size - offset))
        let read = 0
        while (read < bytes.length) {
          const count = readSync(descriptor, bytes, read, bytes.length - read, offset + read)
          if (count === 0) break
          read += count
        }
        return { offset, bytes: bytes.subarray(0, read) }
      } catch {
        return undefined
      } finally {
        if (descriptor !== undefined) closeSync(descriptor)
      }
    },
    async readArchive(input) {
      const paths = grokSessionPaths({
        cwd: input.workdir,
        sessionId: input.grokSessionId,
        // The session's account (POD-6536), the folders its engine writes.
        homeDir: (await deps.harnessContextFor(input.sessionId)).home,
      })
      const candidates = [
        ['updates.jsonl', paths.updatesPath],
        ['chat_history.jsonl', paths.chatHistoryPath],
        ['summary.json', paths.summaryPath],
      ] as const
      const files = []
      for (const [path, absolute] of candidates) {
        try {
          files.push({ path, bytes: new Uint8Array(readFileSync(absolute)) })
        } catch {
          // Some sessions have not materialized all three files yet.
        }
      }
      return files.length > 0 ? files : undefined
    },

    async attachClient(input) {
      const entry = records.recorded(input.sessionId)
      if (!entry) return undefined
      return deps.attachClient?.({
        sessionId: input.sessionId,
        grokSessionId: input.grokSessionId,
        workdir: entry.workdir,
        mode: input.mode,
      })
    },

    /**
     * THE STORE READ OVER GROK'S HISTORY FILE — the host half of the
     * injected `readHistory` port the driver answers `transcript.history`
     * through.
     *
     * ONE shared implementation (`../engine-history.js`): the
     * `updates.jsonl` under `~/.grok/sessions/<cwd>/<id>/` (the file Grok
     * only appends to, POD-4875), located
     * from the workdir and the native session id (the resume value), with
     * the bucket sweep covering a cwd that moved since creation. A session
     * that has not run its first turn yet has no file, which reads as an
     * empty page, never an error.
     */
    async readHistory(
      session: {
        sessionId: SessionId
        agentKind: 'grok'
        cwd: string
        resume?: { kind: string; value: string }
        pathHint?: string
      },
      range: Omit<RuntimeHistoryRange, 'direction'> & {
        direction?: RuntimeHistoryRange['direction']
      },
    ): Promise<RuntimeHistoryPage> {
      return readEngineHistoryFromGrammar(
        grokTranscript,
        session,
        range,
        await deps.harnessContextFor(session.sessionId),
      )
    },
  }
}

/**
 * The ACP stdio channel over a host attachment (POD-4433): the merged ring IS
 * the engine's stdout (line-split here, the way the direct pipe was), stdin
 * arrives through the connection's WRITE, and closing drops this generation's
 * channel without ending the engine — `stop()`/`kill()` own that. A daemon
 * restart attaches a FRESH channel at the tail: pre-restart correlation ids
 * died with the old driver, so replaying stale responses into new ones would
 * be fabrication, and `session/load` re-establishes the conversation instead.
 */
function hostTransport(
  sessionId: SessionId,
  held: HeldEngine,
  endEngine: () => Promise<void>,
): GrokAcpTransport {
  let buffer = ''
  let closed = false
  return {
    write(line) {
      if (closed) return
      held.session.connection.write?.(Buffer.from(line))?.catch(() => {
        // A refused write is the engine or its channel being gone; the close
        // path below reports it, and throwing here would surface the fact twice.
      })
    },
    onLine(handler) {
      held.session.connection.onData((_seq, chunk) => {
        if (closed) return
        buffer += chunk.toString('utf8')
        let boundary = buffer.indexOf('\n')
        while (boundary >= 0) {
          const line = buffer.slice(0, boundary)
          buffer = buffer.slice(boundary + 1)
          if (line.trim()) handler.line(line)
          boundary = buffer.indexOf('\n')
        }
      })
      const ended = (): void => {
        if (closed) return
        closed = true
        if (held.banner.trim()) {
          log.warn('Grok ACP engine ended', { sessionId, stderr: held.banner.slice(-500) })
        }
        handler.closed()
      }
      held.session.connection.onExit(ended)
      held.session.connection.onLost?.((loss) => {
        held.lost = true
        log.warn('lost the channel to the Grok ACP engine', { sessionId, ...loss })
        // An engine that may hold half a line would read the next one as its
        // rest (POD-9253): end it, so the session resumes in a fresh one.
        if (!loss.inputUncertain) ended()
        else
          void endEngine()
            .catch((err: unknown) => {
              log.warn('could not end the engine behind a lost channel', { sessionId, err })
            })
            .finally(ended)
      })
    },
    close() {
      if (closed) return
      closed = true
    },
  }
}
