import { DriverRefusalError } from '@podium/harness/driver/host'
/**
 * THE DAEMON, AS THE TERMINAL DRIVER'S HOST (POD-1761 W3, moved to harness in
 * POD-4785).
 *
 * `TerminalHostPorts` names what the driver needs; this file is where each one
 * is satisfied by the daemon facility that already does it. It is deliberately
 * nothing but wiring — every line below should read as "the driver asks for X,
 * and X is over there". If a body here grows logic, that logic belongs in the
 * facility it is standing in front of.
 *
 * Reading it top to bottom is the fastest way to see that the driver adds no
 * mechanism: the handed Terminal, observers, the transcript source layer, the
 * handoff transcript locator, the memory breakdown, the survival table's
 * teardown and the spawn path. All of it predates this epic.
 */

import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import type { AcceptedDriverId, HarnessContext } from '@podium/harness'
import { discoveryRoots, harnessChildEnv, resolveWithinRoots } from '@podium/harness'
import type {
  AttachmentStager,
  CodexRawSocket,
  OpencodeEngineClientTerminals,
  TerminalHostPorts,
} from '@podium/harness/driver/host'
import { installTerminalInstrumentation } from '@podium/harness/driver/host'
import type { AgentKind, SessionId } from '@podium/model'
import { scopeUnitName } from '@podium/process/durable'
import { resolveInstanceId } from '@podium/runtime/instance'
import { instanceRuntimeSocketRoot } from '@podium/runtime/unix-socket'
import WebSocket from 'ws'
import type { DaemonContext } from '../control/context'
import {
  launchTerminalProcess,
  recoverTerminalProcess,
  stopSessionProcess,
} from '../control/session'
import { sourceForRead } from '../control/transcripts'
import { transcriptForExport } from '../handoff-package'
import { reportHarnessProbe } from '../harness-version-reporting'
import { recordInstrumentationHookFile } from '../home-edit-service'
import { conversationHomes } from '../homes/conversation'
import { sessionRuntimeDir } from '../session-posture'
import { stageRuntimeAttachment } from './attachment-staging'
import { driverTiming } from './driver-timing'
import type { ClientTerminalKind, OpencodeClientTerminals } from './opencode-attach'
import { terminalInstrumentationSectionsFor } from './registry'

/**
 * Adapt one daemon context into the driver's host port.
 *
 * `send` is passed in rather than taken from the context on purpose: the
 * composition root wraps the outbound sink so the driver's own `runtimeEvent`
 * frames do not re-enter its observation tap, and doing that wrapping HERE would
 * put the loop-breaking in the same file as the loop.
 */
export function daemonRuntimeHost(
  ctx: DaemonContext,
  send: TerminalHostPorts['send'],
  stageAttachment: AttachmentStager = stageRuntimeAttachment,
): TerminalHostPorts {
  const archivePath = async (path: string) => {
    const real = await resolveWithinRoots(path, [
      ...discoveryRoots(ctx.homeDir ?? homedir()),
      ...(ctx.homes?.list().map((home) => home.dir) ?? []),
    ])
    if (!real) {
      throw new DriverRefusalError(
        { reason: 'invalid_value', detail: 'archive path outside transcript roots' },
        'transcript.export',
      )
    }
    return real
  }
  return {
    send,
    reportDiagnostic: (diagnostic) => ctx.machineDiagnosticReport?.set(diagnostic),
    stageAttachment,
    trackedState: (sessionId) => ctx.observers.trackedState(sessionId),
    readInput: (sessionId) => ctx.observers.readInput(sessionId),
    dialogOpen: (sessionId) => ctx.observers.dialogOpen(sessionId),
    drawsInputBox: (sessionId) => ctx.observers.drawsInputBox(sessionId),
    foreignWrites: {
      count: (sessionId) => ctx.sessions.foreignWrites(sessionId),
      orderTrustworthy: (sessionId) => ctx.sessions.orderTrustworthy(sessionId),
      markTyping: (sessionId, turnId) =>
        ctx.sessions.get(sessionId)?.foreignWrites.markTyping(turnId),
      typingMark: (sessionId, turnId) =>
        ctx.sessions.get(sessionId)?.foreignWrites.typingMark(turnId),
    },
    proofWatches: {
      load: (sessionId) => ctx.bindingStore.terminalProofWatches(sessionId),
      save: (sessionId, watch) => ctx.bindingStore.saveTerminalProofWatch(sessionId, watch),
      remove: (sessionId, turnId) => ctx.bindingStore.removeTerminalProofWatch(sessionId, turnId),
    },
    // The lease rides the server's spawn or reattach order; a session the
    // contract drives directly has none.
    observationLease: (sessionId) => {
      const frame = ctx.sessions.get(sessionId)?.order?.frame
      if (!frame) return undefined
      const checkpoint = ctx.observers.observationCheckpoint?.(sessionId)
      const restored =
        checkpoint &&
        (frame.observationGeneration === undefined ||
          checkpoint.lifecycleObservationGeneration <= frame.observationGeneration) &&
        (frame.observationBindingVersion === undefined ||
          checkpoint.bindingVersion <= frame.observationBindingVersion)
          ? checkpoint
          : undefined
      return {
        ...(frame.observationGeneration !== undefined
          ? { observerGeneration: frame.observationGeneration }
          : {}),
        ...(frame.observationBindingVersion !== undefined
          ? { bindingVersion: frame.observationBindingVersion }
          : {}),
        ...(restored?.providerCursor ? { providerCursor: restored.providerCursor } : {}),
        ...(restored ? { turnEpoch: restored.turnEpoch } : {}),
        ...(restored?.terminalFence ? { closedTurnEpoch: restored.terminalFence.turnEpoch } : {}),
      }
    },
    recover: (input) => recoverTerminalProcess(ctx, input),
    stopSession: ({ sessionId }) => {
      const label = ctx.sessions.get(sessionId)?.label ?? ctx.durableLabelFor(sessionId)
      return stopSessionProcess(ctx, { sessionId, durableLabel: label })
    },
    // Instrumentation and launch are separate driver calls over ONE spec, and
    // both read the session's pinned context off it (POD-6533): the hooks gate
    // on the version of the executable the launch binds, in the folders the
    // observer reads. Neither asks the inventory, so a refresh between them
    // changes nothing for this session.
    installInstrumentation: async (sessionId, spec) => {
      const installed = await installTerminalInstrumentation({
        sessionId,
        harness: spec.harness,
        spec,
        sections: terminalInstrumentationSectionsFor(spec.harness),
        settingsDir: sessionRuntimeDir(ctx.settingsDir, sessionId),
        reportVersionProbe: (harness, output) => reportHarnessProbe(harness, output),
        // Hooks at launch in a Podium home need Codex's trust (§10).
        ...(ctx.codexHookTrust
          ? { launchHookTrust: ctx.codexHookTrust.trustFor.bind(ctx.codexHookTrust) }
          : {}),
      })
      // A hook file in the person's own folder is a home change (POD-7388).
      await recordInstrumentationHookFile(spec.harness, spec.harnessContext, installed.hookFile)
      return installed
    },
    launch: (input) => launchTerminalProcess(ctx, input),
    readHistory: async (session, range) => {
      const segmentId = `history:${session.sessionId}:${session.resume?.value ?? ''}`
      if (range.from && (range.from.segmentId !== segmentId || !range.from.pathHint)) {
        throw new DriverRefusalError(
          { reason: 'invalid_value', detail: 'foreign history cursor' },
          'transcript.history',
        )
      }
      const source = await sourceForRead(ctx, session)
      const slice = await source.readSlice({
        ...(range.from ? { anchor: range.from.pathHint } : {}),
        direction: range.direction ?? 'before',
        limit: range.limit,
      })
      const cursor = (anchor: string) => ({ segmentId, pathHint: anchor, components: {} })
      return {
        items: slice.items,
        ...(slice.head ? { head: cursor(slice.head) } : {}),
        ...(slice.tail ? { tail: cursor(slice.tail) } : {}),
        hasMore: slice.hasMore,
      }
    },
    archiveTranscript: async (input) => {
      // The newest copy may belong to a copied sandbox login or a previous credential.
      // Ask the same locator as sleep, while the adapter still owns the archive layout.
      const found = await conversationHomes(ctx).locate(input)
      const path = found?.paths[0]
      const located = await transcriptForExport({
        ...input,
        home: ctx.homeDir ?? homedir(),
        ...(found && path ? { located: { stateDir: found.stateDir, path } } : {}),
      })
      // A parked export copies the file directly, without calling readArchiveBytes.
      const real = await archivePath(located.path)
      return { ...located, path: real }
    },
    readArchiveBytes: async (path) => {
      // CONFINED, for real (POD-4414 review): resolve against the same
      // discovery roots the transcript-mirror guard uses
      // (control/transcripts.ts), and refuse anything outside with a typed
      // error. The driver passes only the path the locator just returned, but
      // the guard is what makes that a fact rather than a promise.
      const real = await archivePath(path)
      return new Uint8Array(await readFile(real))
    },
    resources: (sessionId) => {
      const entry = ctx.sessions.get(sessionId)
      const label = entry?.label ?? ctx.durableLabelFor(sessionId)
      // Absent on macOS, and honestly so: there is no transient scope there, and a
      // fabricated unit name would make `health()` report a cgroup nothing owns.
      const scopeUnit = process.platform === 'linux' ? scopeUnitName(label) : undefined
      const pid = entry?.terminal?.pid
      // THE MACHINE'S ONE CGROUP OBSERVER (POD-2413), which already falls back
      // to the `/proc` attribution the `host.memory-breakdown` query answers
      // with when a session has no scope to read. A daemon composed without one
      // reports nothing rather than a zero: "we never looked" and "this session
      // uses no memory and was never OOM-killed" are different statements.
      return ctx.scopeMonitor?.resources({
        sessionId,
        label,
        ...(pid !== undefined ? { pid } : {}),
        ...(scopeUnit ? { scopeUnit } : {}),
      })
    },
    now: () => Date.now(),
    setTimer: (fn, delayMs) => {
      const handle = setTimeout(fn, delayMs)
      // Unref'd: a pending verification tick must never hold the daemon up on
      // shutdown, exactly as every timer in the ported mechanics is.
      handle.unref?.()
      return handle
    },
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    traceRuntimeEvent: (binding, event) => driverTiming.runtimeEvent(binding, event),
    // Abandonment is the daemon's own frame, sent by daemon wiring on the
    // daemon's full send — never cast through the driver's narrowed port.
    onDrainAbandoned: ({ sessionId, turns, reason }) =>
      ctx.send({
        type: 'runtimeQueueDrainAbandoned',
        reportId: randomUUID(),
        sessionId,
        turnIds: turns.map((turn) => turn.id),
        reason,
      }),
  }
}

// ---------------------------------------------------------------------------
// Engine binding journals (1.5, spec §4.8).
//
// The driver families never spawn, journal or kill their engines: process
// acts go through the session layer's `EngineProcessOwner`, and the binding
// journals are created and held there too (`apps/daemon/src/session/`
// `engines.ts`, store in `session/journal.ts`). This re-export keeps the
// existing `./host` import path working for callers outside `session/`.
// ---------------------------------------------------------------------------

export { createEngineJournal } from '../session/journal.js'

/** The supervisor's instance-private socket root (0700): families shape
 *  basenames under it, never locations. */
export function engineSocketRoot(): string {
  return instanceRuntimeSocketRoot(resolveInstanceId())
}

/**
 * Open one WebSocket-over-Unix client to an engine's listener. The supervisor
 * owns the socket library (no compression — Codex's tungstenite acceptor
 * offers plain text frames only — and a large payload ceiling); the retry
 * loop and the transport adapter are the codex family's protocol edge.
 */
export function dialEngineSocket(path: string): Promise<CodexRawSocket> {
  const socket = new WebSocket(`ws+unix://${path}:/rpc`, {
    maxPayload: 128 << 20,
    perMessageDeflate: false,
  })
  // Listener startup is polled by opening real connections. `ws` can emit
  // another error after the first failed attempt is terminated; keep one
  // durable listener so that expected retry cleanup cannot become an
  // unhandled EventEmitter `error` under Bun.
  socket.on('error', () => undefined)
  // The port's surface is narrower than `ws`'s overloads; one honest cast at
  // the boundary rather than a parallel socket type. `unknown[]` rest params
  // accept every listener shape in both directions, which `never[]` does not.
  const narrow = socket as unknown as {
    send(payload: string, cb?: (err?: Error) => void): void
    on(event: string, cb: (...args: unknown[]) => void): void
    once(event: string, cb: (...args: unknown[]) => void): void
    off(event: string, cb: (...args: unknown[]) => void): void
    terminate(): void
  }
  return Promise.resolve({
    send: (payload, cb) => narrow.send(payload, cb),
    on: (event, cb) => narrow.on(event, cb as (...args: unknown[]) => void),
    once: (event, cb) => narrow.once(event, cb as (...args: unknown[]) => void),
    off: (event, cb) => narrow.off(event, cb as (...args: unknown[]) => void),
    terminate: () => {
      try {
        narrow.terminate()
      } catch {
        // Already closed; that is the state we wanted.
      }
    },
  })
}

/**
 * The Podium-owned half of a session child's env — the relay pair its `podium`
 * CLI speaks through and the browser-open shim. The daemon's `sessionProcessEnv`
 * (control/session.ts) is the one implementation; tests pass a stand-in.
 */
export type SessionProcessEnv = (
  sessionId: SessionId,
  agentKind: AgentKind,
) => Readonly<Record<string, string>>

/**
 * The engine families' `buildEnv`: an engine child's whole environment, from
 * the one recipe every harness child gets (`harnessChildEnv`, POD-6535) PLUS
 * the session's Podium env — owned here so no family re-derives either, and
 * built from a {@link SessionProcessEnv} so no wiring can hand a family a
 * builder that leaves the relay out. The harness identity arrives as a value
 * the families read off their own adapter sections; no literal here.
 *
 * The base is the session's pinned context (POD-6546): the recovered command
 * environment for this account, never a GUI-launched daemon's own
 * `process.env`. HOME is the context's account home.
 */
export function engineEnvBuilder(podium: SessionProcessEnv) {
  return (input: {
    sessionId: SessionId
    agentKind: AgentKind
    /** The session's pinned harness context (POD-6546). */
    harnessContext: HarnessContext
    /** The spawn frame's env (`spec.env`): the only explicitly chosen keys. */
    sessionEnv?: Readonly<Record<string, string>>
    /** Driver-composed config env (e.g. codex MCP config): wiring. */
    harnessEnv?: Readonly<Record<string, string>>
    instanceUuid?: string
  }): Record<string, string> =>
    harnessChildEnv(input.harnessContext, {
      ...(input.sessionEnv ? { sessionEnv: input.sessionEnv } : {}),
      ...(input.harnessEnv ? { wiringEnv: input.harnessEnv } : {}),
      podiumEnv: {
        ...podium(input.sessionId, input.agentKind),
        // Immutable daemon ownership stamp for orphan attribution, and the
        // exact Podium session this child serves.
        ...(input.instanceUuid ? { PODIUM_INSTANCE_UUID: input.instanceUuid } : {}),
        PODIUM_SESSION_ID: input.sessionId,
      },
    }).env
}

/**
 * Adapt the daemon's client-terminal host to the engine family's narrow port.
 *
 * The attach kind arrives as the family's own token value; the closed union
 * it is asserted into lives here, beside the type that declares it — the
 * family stays generic over the mechanism, and the one place that knows the
 * closed set keeps knowing it.
 */
export function engineClientTerminals(
  terminals: OpencodeClientTerminals,
): OpencodeEngineClientTerminals {
  return {
    attach: (input) =>
      terminals.attach({
        sessionId: input.sessionId,
        target: {
          ...input.target,
          kind: input.target.kind as ClientTerminalKind,
          driverId: input.target.driverId as AcceptedDriverId,
        },
      }),
    adopt: (sessionId, kind) => terminals.adopt(sessionId, kind as ClientTerminalKind | undefined),
    close: (sessionId, kind) => terminals.close(sessionId, kind as ClientTerminalKind | undefined),
    relaunch: (sessionId, kind) => terminals.relaunch(sessionId, kind as ClientTerminalKind),
  }
}

/** The terminal family's constructor and port type, re-exported for the
 *  cross-app contract tests that already drive daemon internals from the
 *  server's test tree (apps/server/src/store/terminal-answer-contract.test.ts).
 *  The server package may not import `@podium/harness/driver/host` itself;
 *  the daemon, which owns this wiring, can hand it over (POD-4785 fallout). */
export { createTerminalRuntime, type TerminalHostPorts } from '@podium/harness/driver/host'
