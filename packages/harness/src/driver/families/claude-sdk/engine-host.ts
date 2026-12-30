/**
 * `claude` IN STREAMING-INPUT MODE, ONE PER SESSION, UNDER A PODIUM-HOST
 * (`--no-pty`) OWNED BY THE SESSION LAYER'S DURABLE PROCESS (POD-4499).
 *
 * The family is handed the engine attachment by the session layer through the
 * injected `engines` port and never spawns, journals or kills the engine
 * itself; argv/env compose here off the handed facts, read through
 * {@link ClaudeEngineFacts}, and the stream-json wire is spoken by
 * ./protocol.js over a line transport. The protocol client lives in the
 * daemon's address space but loads no SDK — `grep child_process` in this
 * file must stay empty; process mechanics live behind the session-owned
 * `engines` port.
 *
 * ---------------------------------------------------------------------------
 * WHY STREAMING-INPUT, AND WHAT SURVIVES A RESTART
 * ---------------------------------------------------------------------------
 *
 * One `claude --input-format stream-json --output-format stream-json` child
 * per session, held open across turns: the first turn's user line goes out
 * once `initialize` is answered, later turns ride the same stdin, context
 * never leaves the child. A daemon restart re-attaches to the same pipes by
 * durable label instead of replacing the child (adopt = attach at the tail +
 * a fresh `initialize`, the SDK's own `reinitialize()` shape for transport
 * gaps, including the pending-permission redelivery), so the in-flight turn
 * completes on the adopted channel. Only when nothing survived does a fresh
 * child start with `--resume` off the journalled harness session id, whose
 * JSONL outlived the process.
 */

import { readFile } from 'node:fs/promises'
import { createLogger } from '@podium/logger'
import type { HarnessAgent, SessionId } from '@podium/model'
import type { ContextReadOptions } from '../../../context-types.js'
import { harnessRoots } from '../../../harness-context.js'
import type { HarnessContext } from '../../../harness-context-types.js'
import { agentTermsFor, type LaunchFolders, launchPosture } from '../../../launch-terms.js'
import type { PodiumGrants } from '../../../posture-types.js'
import type { ProcessIdentity } from '../../binding.js'
import { type BoundaryContextSource, createBoundaryContext } from '../../boundary-context.js'
import type { ScopeResources } from '../../capabilities.js'
import { markNeverSent } from '../../errors.js'
import { instructionsText } from '../../session-spec.js'
import { splitAttachments, type TurnInput, textWithAttachmentPaths } from '../../turns.js'
import {
  bindingRecordsOf,
  type EngineAttachment,
  type EngineBindingRecords,
  EngineBindUnrecoverable,
  type EngineChannelLoss,
  type EngineProcessOwner,
  type EngineSupervisor,
  type SessionEngineOwner,
} from '../engine-supervision.js'
import { HeadlessTurnFailure } from '../turn-error.js'
import { type ClaudeEngineFacts, claudeEngineProcessKey } from './engine-facts.js'
import {
  buildClaudeStreamInvocation,
  type ClaudeStreamClient,
  type ClaudeStreamTransport,
  type ClaudeStreamTurnSpec,
  type ClaudeUserContent,
  type ClaudeUserContentBlock,
  claudeStreamEnvOverlay,
  createClaudeStreamClient,
} from './protocol.js'
import { type RingReplay, replayRing, turnInPast } from './ring-replay.js'
import type {
  ClaudeEngineNews,
  ClaudeSdkInterruptAck,
  ClaudeSdkRejoinedTurn,
  ClaudeSdkRuntimeHost,
  ClaudeSdkStreamPosition,
  ClaudeSdkTurnHandle,
} from './runtime.js'

const log = createLogger('harness:claude-engine-host')

/**
 * The instance-owned overlay every engine child runs under (see `startTurn`):
 * the instance agent home, and that home's own `.claude` as the config root.
 */
export function claudeEngineInstanceEnv(homeDir: string): Record<string, string> {
  return { HOME: homeDir, CLAUDE_CONFIG_DIR: `${homeDir}/.claude` }
}

/**
 * The context the engine's launch terms are stated against: the session's,
 * with the instance overlay the child actually runs under. The overlay moves
 * Claude's `.claude.json` to `<home>/.claude/.claude.json` (Claude reads it
 * from `CLAUDE_CONFIG_DIR` when set), so the posture section's trust key must
 * be written there, not in `<home>/.claude.json`, or the engine never sees it.
 */
export function engineChildContext(
  context: HarnessContext,
  homeDir: string | undefined,
): HarnessContext {
  if (!homeDir) return context
  const env = { ...context.env, ...claudeEngineInstanceEnv(homeDir) }
  return {
    ...context,
    home: homeDir,
    env,
    roots: harnessRoots(context.installation.kind, homeDir, env),
  }
}

/**
 * ONE TURN'S USER LINE (POD-6093): images as base64 blocks the model sees as
 * pixels, every other attachment as its path on a line ahead of the text —
 * the form the terminal driver types. A zip, a PDF or a CSV has no block the
 * CLI passes on, and the agent opens the file with its own tools.
 *
 * The bytes are read here, on the session's machine, from the staged path the
 * daemon already checked belongs to this session. A turn with no attachments
 * stays the plain string it always was.
 */
export async function claudeUserContentFor(
  turn: Pick<TurnInput, 'text' | 'attachments'>,
  read: (path: string) => Promise<Uint8Array> = readFile,
): Promise<ClaudeUserContent> {
  if (!turn.attachments?.length) return turn.text
  const { images, files } = splitAttachments(turn.attachments)
  const text = textWithAttachmentPaths(turn.text, files)
  const blocks: ClaudeUserContentBlock[] = await Promise.all(
    images.map(async (image) => ({
      type: 'image' as const,
      source: {
        type: 'base64' as const,
        media_type: image.mediaType,
        data: Buffer.from(await read(image.path)).toString('base64'),
      },
    })),
  )
  // An empty text block is a provider 400; an image-only turn sends none.
  return text ? [...blocks, { type: 'text', text }] : blocks
}

/** The writer lease held by a daemon that did not die. A new generation must
 *  refuse loudly — log line naming the session — not read along silently. */
export class ClaudeEngineLeaseRefused extends Error {
  override readonly name = 'ClaudeEngineLeaseRefused'

  constructor(sessionId: SessionId, label: string) {
    super(
      `claude engine for ${sessionId} is still driven: another daemon holds the writer lease on '${label}'`,
    )
  }
}

export interface ClaudeEngineJournalEntry {
  sessionId: SessionId
  /** The harness-native session id (`--resume` material when no engine survived). */
  claudeSessionId: string
  workdir: string
  process: ProcessIdentity
  model?: string
  effort?: string
  /** Arguments of the surviving process, separate from the next-turn policy. */
  engineConfiguration?: { model?: string; effort?: string }
  env?: Record<string, string>
  /** What the next turn's engine spawn reads: instruction text and raw MCP
   *  config, so an adopted session's later turns keep their channel. */
  instructions?: string
  mcpConfig?: string
  bindingVersion: number
  /** Where the runtime event stream stood, so a restart continues it (POD-6280). */
  stream?: ClaudeSdkStreamPosition
}

/**
 * What the claude engine host needs from whoever owns processes and disks.
 * Facts arrive as values (handed sections, read by the family); engine
 * ownership arrives as the session layer's port, the scope answer as the
 * supervisor's.
 */
export interface ClaudeEngineHostDeps {
  facts: ClaudeEngineFacts
  /**
   * The session layer's ownership of every engine: start, re-attach and
   * destroy go through it, and it holds the binding record this family
   * reports into. This family composes argv/env and binds protocol, never
   * forks. Absent (tests that never launch) = launch/stop/kill refuse loudly
   * rather than forking a child no restart could re-adopt, and nothing is
   * recorded.
   */
  engines?: SessionEngineOwner<ClaudeEngineJournalEntry>
  /**
   * The session's transient scope unit, where the platform has one. Only
   * `scopeUnitFor` is read here — never a process verb: spawning, attaching
   * and killing are the session owner's job, delivered through `engines`.
   */
  supervision?: Pick<EngineSupervisor, 'scopeUnitFor'>
  /** Resource truth for a session's scope — reserved for the health path;
   *  the contract runtime does not read it today. */
  resources?(input: {
    sessionId: SessionId
    label: string
    pid?: number
    scopeUnit?: string
  }): ScopeResources | undefined
  /**
   * The instance agent home (`ctx.homeDir`), overriding the child's `HOME`
   * the same way the PTY path does (POD-2247). Absent = default instance,
   * daemon env unchanged. Without it a named instance's `claude` reads and
   * writes the operator's REAL `~/.claude` credentials and session stores.
   */
  homeDir?: string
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
    harnessEnv?: Readonly<Record<string, string>>
    instanceUuid?: string
  }): Record<string, string>
  /** The context an adopted session runs under: see
   *  `ClaudeEngineHost.harnessContextFor`. */
  harnessContextFor(sessionId: SessionId): Promise<HarnessContext>
  /** Podium's grants for a session with no spec in hand (POD-6858): see
   *  `ClaudeEngineHost.podiumGrantsFor`. */
  podiumGrantsFor(sessionId: SessionId): Promise<PodiumGrants>
  /**
   * The session's launch folders (POD-6858): its runtime folder for generated
   * config and, for a worktree, the main checkout. The engine states its
   * terms from these, the spec's posture and the spec's grants.
   */
  launchFoldersFor(sessionId: SessionId, workdir: string): Promise<LaunchFolders>
  /** Immutable supervisor ownership stamp for orphan attribution. */
  instanceUuid?: string
  /**
   * The session's hidden startup/compaction context (the issue prime) — the
   * same source the terminal family primes from. Present = every engine this
   * host binds registers the boundary hooks in band and answers them through
   * one boundary context per engine incarnation (POD-5814).
   */
  boundaryContextSource?(sessionId: SessionId): ReturnType<BoundaryContextSource>
  /** See `ClaudeSdkRuntimeHost.conversationGone`: asked before an engine is ended to resume its
   *  conversation in another. Absent: every conversation can be resumed. */
  conversationGone?: ClaudeSdkRuntimeHost['conversationGone']
  /** How long a SIGTERM stop waits for the child to exit. Shared with the
   *  reap that has to outlast it — arrives as a value rather than living
   *  here twice. */
  gracefulExitMs: number
}

/** What the family holds for a live engine: the supervision attachment plus
 *  the stream client over it. The EXITED frame lands in `exit` — the exit
 *  status reaches the family through the host, never inferred from a dead
 *  pipe. */
interface HeldEngine {
  attachment: EngineAttachment
  client: ClaudeStreamClient
  childPid: number | undefined
  /** Where the engine's output stood when this attachment connected. */
  seqHigh?: bigint
  /** The engine's output up to here was handled. */
  handled?: () => bigint | undefined
  exit: { code: number; signal: number } | undefined
  /** The channel is gone though the engine never said it ended (POD-9253). */
  lost?: EngineChannelLoss
  /** The end of an engine that may hold half a line; settles once it is over. */
  ending?: Promise<void>
  /** Podium ended the engine behind a lost channel; no exit status exists. */
  ended: boolean
  /** Told when `ended` turns true. */
  endedCbs: Set<() => void>
  banner: string
  configuration?: { model?: string; effort?: string }
}

type StartTurnInput = Parameters<ClaudeSdkRuntimeHost['startTurn']>[0]
type RejoinTurnInput = Parameters<NonNullable<ClaudeSdkRuntimeHost['rejoinTurn']>>[0]
type AttachEngineInput = Parameters<NonNullable<ClaudeSdkRuntimeHost['attachEngine']>>[0]
type StreamTurn = ReturnType<ClaudeStreamClient['turn']>

/** The stream turn behind a handle, once there is one. */
interface LiveTurn {
  turn: StreamTurn | undefined
  tornDown: boolean
}

const isHook = (request: string): boolean => /"subtype":\s*"hook_callback"/.test(request)

/** How long a rejoin reads the ring before it gives the turn up. */
const RING_READ_MS = 5_000

function streamCallbacks(input: RejoinTurnInput): Parameters<ClaudeStreamClient['turn']>[1] {
  return {
    onPartialText: input.onPartialText,
    ...(input.onThinking ? { onThinking: input.onThinking } : {}),
    onPermission: input.onPermission,
    ...(input.onToolSummary ? { onToolSummary: input.onToolSummary } : {}),
    ...(input.onMode ? { onMode: input.onMode } : {}),
    // Status badges (`starting`/`running`/`tool`) are dropped at the session
    // layer: only partial text travels up through `onPartialText`.
    emit: () => {},
  }
}

function turnResult(outcome: Awaited<StreamTurn['done']>): Awaited<ClaudeSdkTurnHandle['done']> {
  return {
    resumeValue: outcome.harnessSessionId,
    output: outcome.output,
    ...(outcome.textRecordUuid ? { itemId: outcome.textRecordUuid } : {}),
    ...(outcome.observedModel ? { observedModel: outcome.observedModel } : {}),
    ...(outcome.observedEffort ? { observedEffort: outcome.observedEffort } : {}),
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
      `claude engine for ${sessionId} requires the session engine owner: this family never spawns its own engine`,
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
      `claude engine for ${sessionId} requires the session scope port: this family never spawns its own engine`,
    )
  }
  return supervision
}

/**
 * The stream-json line channel over a host attachment: the merged ring IS
 * the engine's stdout (line-split here, the way a direct pipe would be),
 * stdin arrives through the connection's WRITE, and closing drops this
 * generation's channel without ending the engine — `stopEngine` owns that. A
 * daemon restart attaches a FRESH channel at the tail: pre-restart control
 * request ids died with the old client, so replaying stale responses into
 * new ones would be fabrication, and a fresh `initialize` re-establishes the
 * conversation instead.
 */
function hostLineTransport(
  sessionId: SessionId,
  attachment: EngineAttachment,
  banner: { text: string },
  endedCbs: Set<() => void>,
  replay?: RingReplay,
  /** Told how far the output was read, after each part of it was handled. */
  onHandled?: (seq: bigint) => void,
): ClaudeStreamTransport {
  const write = attachment.connection.write
  if (!write) {
    throw new Error(
      `claude engine for ${sessionId} has no host write channel: the attachment cannot drive a stdio engine`,
    )
  }
  const send = write.bind(attachment.connection)
  let buffer = ''
  let closed = false
  return {
    writeLine(line) {
      if (closed) return
      send(Buffer.from(`${line}\n`)).catch(() => {
        // A refused write is the engine or its channel being gone; `onExit`
        // or `onLost` reports it, and throwing here would say it twice.
      })
    },
    onLine(handler) {
      if (replay) return replay.onLine((line) => void (closed || handler(line)))
      return attachment.connection.onData((seq, chunk) => {
        if (closed) return
        banner.text = `${banner.text}${chunk.toString('utf8')}`.slice(-2000)
        buffer += chunk.toString('utf8')
        let boundary = buffer.indexOf('\n')
        while (boundary >= 0) {
          const line = buffer.slice(0, boundary)
          buffer = buffer.slice(boundary + 1)
          if (line.trim()) handler(line)
          boundary = buffer.indexOf('\n')
        }
        // A line that has only begun is read again whole by the next daemon.
        onHandled?.(seq + BigInt(chunk.length - Buffer.byteLength(buffer)))
      })
    },
    onExit(handler) {
      const off = attachment.connection.onExit((code, signal) =>
        handler(code, signal === 0 ? null : String(signal)),
      )
      const onEnded = (): void => handler(null, null)
      endedCbs.add(onEnded)
      return () => {
        off()
        endedCbs.delete(onEnded)
      }
    },
    onLost(handler) {
      return attachment.connection.onLost?.((loss) => handler(loss.detail)) ?? (() => {})
    },
    close() {
      if (closed) return
      closed = true
    },
  }
}

export interface ClaudeEngineHost {
  /** The session layer's binding record for this family: reported into and
   *  read back, never a store this family holds. */
  bindings: EngineBindingRecords<ClaudeEngineJournalEntry>
  startTurn(input: StartTurnInput): ClaudeSdkTurnHandle
  /** Take up the turn that outlived its daemon; see the runtime host's port.
   *  Optional so a test host without engines can omit it. */
  rejoinTurn?(input: RejoinTurnInput): Promise<ClaudeSdkRejoinedTurn | undefined>
  /** Native operations/readers never create or adopt an engine. */
  requestNative?(
    sessionId: SessionId,
    operation: unknown,
    options: ContextReadOptions,
  ): Promise<unknown>
  observeNative?(sessionId: SessionId, listener: (raw: unknown) => void): () => void
  /**
   * THE CONTEXT A SESSION RUNS UNDER WHEN NO SPEC IS IN HAND (POD-6546): a
   * session adopted from its journal, whose later turns spawn the engine. The
   * one the session was spawned with while this host holds it; after a
   * supervisor restart, one rebuilt from the current inventory (design §3.3).
   */
  harnessContextFor(sessionId: SessionId): Promise<HarnessContext>
  /** Podium's standing facts for a session with no spec in hand (POD-6858),
   *  beside {@link harnessContextFor}. */
  podiumGrantsFor(sessionId: SessionId): Promise<PodiumGrants>
  stopEngine(sessionId: SessionId, retire: boolean): Promise<void>
  releaseEngines(): void
  /** The three ports the agent state needs; see the runtime host's. */
  observeEngine?: ClaudeSdkRuntimeHost['observeEngine']
  answerRequest?: ClaudeSdkRuntimeHost['answerRequest']
  interruptEngine?: ClaudeSdkRuntimeHost['interruptEngine']
  attachEngine?: ClaudeSdkRuntimeHost['attachEngine']
  engineOutputSeq?: ClaudeSdkRuntimeHost['engineOutputSeq']
  /**
   * This session's engine identity, for the handle binding the generic
   * server-family reap measures (POD-4612): the durable label as the key
   * (the same one the journal records), the scope unit the platform would
   * run it in, and the pid only while THIS generation holds the engine —
   * never a journalled pid, which a reboot may have recycled. Optional so a
   * test host that never launches can omit it.
   */
  processFor?(sessionId: SessionId): ProcessIdentity
}

/** The conversation's file is gone; the message says so to a person. */
export class ConversationGone extends Error {
  override readonly name = 'ConversationGone'
}

export function createClaudeEngineHost(deps: ClaudeEngineHostDeps): ClaudeEngineHost {
  /** Every engine this daemon generation currently holds a host attachment
   *  for. A daemon restart empties this map without touching the engines —
   *  the next generation re-attaches by label through `ensureEngine`, which
   *  adopts a live host instead of spawning beside it. */
  const engines = new Map<SessionId, HeldEngine>()
  const nativeListeners = new Map<SessionId, Set<(raw: unknown) => void>>()
  const newsListeners = new Map<SessionId, (news: ClaudeEngineNews) => void>()
  const tell = (sessionId: SessionId, news: ClaudeEngineNews): void =>
    newsListeners.get(sessionId)?.(news)
  /** Survivors being attached with no turn to take up. A turn waits for it. */
  const attaching = new Map<SessionId, Promise<void>>()

  const records = bindingRecordsOf(deps.engines)
  const adapterFor = (sessionId: SessionId): EngineProcessOwner =>
    engineOwner(deps.engines, sessionId)

  const scopeFor = (sessionId: SessionId): Pick<EngineSupervisor, 'scopeUnitFor'> =>
    engineScope(deps.supervision, sessionId)

  /**
   * Tap a host attachment: the host's EXITED frame records the real status. A
   * previous attachment for the session is released first — one holder per
   * engine, so a re-attach never strands a lease. `engines.delete` before
   * signalling is what keeps an EXPECTED ending (stop/kill) from logging as
   * a crash.
   */
  function tapEngine(sessionId: SessionId, attachment: EngineAttachment): HeldEngine {
    const prev = engines.get(sessionId)
    if (prev && prev.attachment !== attachment) prev.attachment.dispose()
    const held: HeldEngine = {
      attachment,
      client: undefined as unknown as ClaudeStreamClient,
      childPid: undefined,
      exit: undefined,
      ended: false,
      endedCbs: new Set(),
      banner: '',
    }
    engines.set(sessionId, held)
    attachment.connection.onLost?.((loss) => {
      held.lost = loss
      if (engines.get(sessionId) === held) tell(sessionId, { kind: 'lost', detail: loss.detail })
      log.warn('lost the channel to the Claude stream engine', { sessionId, ...loss })
      if (loss.inputUncertain) held.ending = endLost(sessionId, held)
    })
    attachment.connection.onExit((code, signal) => {
      held.exit = { code, signal }
      if (engines.get(sessionId) === held) {
        log.warn('Claude stream engine exited on its own', { sessionId, code, signal })
        tell(sessionId, { kind: 'exited', how: signal ? `on ${signal}` : `with code ${code}` })
      }
    })
    return held
  }

  /**
   * END AN ENGINE THAT MAY HOLD HALF A LINE (POD-9253). It would read the next
   * message as the rest of that line, so nothing may be sent to it again. The
   * next turn resumes the conversation in a fresh engine, and an engine proven
   * gone lets the transcript settle whether the message arrived.
   */
  async function endLost(sessionId: SessionId, held: HeldEngine): Promise<void> {
    const label = claudeEngineProcessKey(deps.facts, sessionId)
    const owner = adapterFor(sessionId)
    try {
      await owner.destroyEngine(label, sessionId)
      if ((await owner.engineAlive(label)) !== false) return
    } catch (err) {
      log.warn('could not end the engine behind a lost channel', { sessionId, label, err })
      return
    }
    held.ended = true
    if (engines.get(sessionId) === held) tell(sessionId, { kind: 'none' })
    for (const cb of [...held.endedCbs]) cb()
  }

  /**
   * Take ownership of a host attachment: confirm the writer lease, then tap.
   * A lease held elsewhere is a stale daemon still driving this engine — loud
   * refusal, never silent read-along. A welcome that never arrives degrades
   * to `undefined` for adopt paths; launch turns it into a throw.
   */
  async function claimEngine(
    sessionId: SessionId,
    label: string,
    attachment: EngineAttachment,
  ): Promise<HeldEngine | undefined> {
    let welcome: Awaited<EngineAttachment['ready']>
    try {
      welcome = await attachment.ready
    } catch (err) {
      log.warn('claude engine host never welcomed its attach', { err, sessionId, label })
      attachment.dispose()
      engines.delete(sessionId)
      return undefined
    }
    if (!welcome.lease) {
      // A REFUSED SECOND ATTACH NEVER DROPS THE FIRST (POD-4807). The
      // attachment that failed was never tapped into `engines`, so whatever
      // the map holds is the still-live first holder. Disposing the failed
      // attachment releases the second connection; the entry stays for its owner.
      attachment.dispose()
      log.error('refusing a claude engine whose writer lease is held elsewhere', {
        sessionId,
        label,
      })
      throw new ClaudeEngineLeaseRefused(sessionId, label)
    }
    const held = tapEngine(sessionId, attachment)
    held.childPid = welcome.childPid
    if (welcome.seqHigh !== undefined) held.seqHigh = welcome.seqHigh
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
      const off = held.attachment.connection.onExit(() => {
        clearTimeout(timer)
        resolve(true)
      })
    })

  /**
   * End ONE engine — the one this session owns — and sweep its scope. The
   * sweep itself is the session owner's: this family signals its held
   * attachment and releases it, and the owner ends the process. The label's
   * scope is swept so MCP grandchildren die with it (the orphaned-MCP
   * pitfall the host's scope kill covers — assert it in the survival test).
   */
  async function terminate(sessionId: SessionId, retire: boolean): Promise<void> {
    if (attaching.has(sessionId)) await attaching.get(sessionId)
    const held = engines.get(sessionId)
    engines.delete(sessionId)
    if (held) {
      try {
        held.client.close()
      } catch {
        // Already gone; the sweep below is still owed its scope.
      }
      try {
        held.attachment.connection.signal(15)
      } catch {
        // Already gone; the sweep below is still owed its scope.
      }
      // A lost channel carries neither the signal nor the exit.
      if (!held.lost) await engineExited(held, deps.gracefulExitMs)
      held.attachment.dispose()
    }
    await adapterFor(sessionId).destroyEngine(
      claudeEngineProcessKey(deps.facts, sessionId),
      sessionId,
    )
    if (retire) records.released(sessionId)
  }

  function spawnSpec(
    input: Pick<StartTurnInput, 'spec' | 'turn' | 'resumeValue' | 'newConversation'>,
  ): ClaudeStreamTurnSpec {
    const instructions = instructionsText(input.spec)
    const mcpConfig =
      input.spec.mcpServers.supported && input.spec.mcpServers.value.transport === 'inline'
        ? input.spec.mcpServers.value.config
        : undefined
    const model =
      input.turn.overrides?.supported && input.turn.overrides.value.model
        ? input.turn.overrides.value.model
        : input.spec.model.model
    const effort =
      input.turn.overrides?.supported && input.turn.overrides.value.effort
        ? input.turn.overrides.value.effort
        : input.spec.model.effort
    return {
      prompt: input.turn.text,
      cwd: input.spec.workdir,
      ...(input.newConversation
        ? { sessionUuid: input.resumeValue }
        : { resumeValue: input.resumeValue }),
      structuredPermissions: true,
      ...(model && model !== 'auto' ? { model } : {}),
      ...(effort && effort !== 'auto' ? { effort } : {}),
      ...(instructions ? { systemPrompt: instructions } : {}),
      ...(mcpConfig ? { mcpConfig } : {}),
    }
  }

  function bindClient(
    sessionId: SessionId,
    held: HeldEngine,
    spec: ClaudeStreamTurnSpec,
    replay?: RingReplay,
  ): Promise<string> {
    const banner = { text: held.banner }
    let handled: bigint | undefined
    const transport = hostLineTransport(
      sessionId,
      held.attachment,
      {
        get text() {
          return banner.text
        },
        set text(value: string) {
          banner.text = value
          held.banner = value
        },
      },
      held.endedCbs,
      replay,
      (seq) => {
        handled = seq
      },
    )
    held.handled = () => replay?.handled ?? handled
    // The id this invocation named (`--session-id` fresh, `--resume` after):
    // the CLI keeps it, and reports it only once a user line arrives.
    const claudeSessionId = spec.sessionUuid ?? spec.resumeValue
    // ONE BOUNDARY CONTEXT PER INCARNATION: a fresh spawn or an adopt sends a
    // fresh `initialize`, and the context primes once more on it — the same
    // re-prime a terminal session gets after a daemon restart.
    const source = deps.boundaryContextSource
    const boundary = source ? createBoundaryContext(() => source(sessionId)) : undefined
    held.client = createClaudeStreamClient(transport, {
      ...(spec.systemPrompt ? { systemPrompt: spec.systemPrompt } : {}),
      ...(spec.contextPrompt ? { contextPrompt: spec.contextPrompt } : {}),
      ...(claudeSessionId ? { sessionId: claudeSessionId } : {}),
      ...(boundary ? { boundaryContext: boundary.respond } : {}),
      onOwnRequest: (request) => tell(sessionId, { kind: 'request', request }),
      onNativePayload: (raw) => {
        for (const listener of nativeListeners.get(sessionId) ?? []) {
          try {
            listener(raw)
          } catch {
            /* Observation must not affect delivery. */
          }
        }
      },
    })
    return held.client.ready
  }

  /** The model and effort the surviving engine was started with. */
  function recordedConfiguration(sessionId: SessionId): { model?: string; effort?: string } {
    const entry = records.recorded(sessionId)
    return (
      entry?.engineConfiguration ?? {
        ...(entry?.model && entry.model !== 'auto' ? { model: entry.model } : {}),
        ...(entry?.effort && entry.effort !== 'auto' ? { effort: entry.effort } : {}),
      }
    )
  }

  /**
   * Attach to the engine that survived its daemon, from the start of its ring, and read what it
   * said meanwhile. The agent state hears it first. `undefined`: no engine survived, or its output
   * could not be read; the next turn adopts or resumes as it always did.
   */
  async function takeUp(
    sessionId: SessionId,
  ): Promise<{ held: HeldEngine; replay: RingReplay; past: string[] } | undefined> {
    if (engines.has(sessionId)) return undefined
    const label = claudeEngineProcessKey(deps.facts, sessionId)
    const owner = adapterFor(sessionId)
    let read = false
    try {
      const alive = await owner.engineAlive(label)
      if (alive === false) {
        read = true
        tell(sessionId, { kind: 'none' })
      }
      if (alive !== true) return undefined
      const { attachment } = await owner.reattachEngine({ label, fromSeq: 0n, sessionId })
      const replay = replayRing(attachment)
      const held = await claimEngine(sessionId, label, attachment)
      if (!held) return undefined
      held.configuration = recordedConfiguration(sessionId)
      const past = await Promise.race([
        replay.past(held.seqHigh ?? 0n),
        new Promise<undefined>((resolve) => {
          attachment.connection.onLost?.(() => resolve(undefined))
          attachment.connection.onExit(() => resolve(undefined))
          setTimeout(() => resolve(undefined), RING_READ_MS).unref?.()
        }),
      ])
      if (!past) {
        log.warn('could not read what the surviving claude engine said', { sessionId, label })
        if (engines.get(sessionId) === held) engines.delete(sessionId)
        attachment.dispose()
        return undefined
      }
      read = true
      tell(sessionId, { kind: 'past', lines: past, since: (seq) => replay.since(seq) })
      answerOpenHooks(held, past)
      return { held, replay, past }
    } finally {
      if (!read) tell(sessionId, { kind: 'lost' })
    }
  }

  /**
   * Answer the hooks nobody answered, before a new handshake: on that the CLI drops the run that
   * waits for one ("The SDK host reconnected before its ...", measured on 2.1.358). A run it starts
   * itself when a command ends begins with the prompt hook. The answer adds nothing; the next
   * prompt gets the context.
   */
  function answerOpenHooks(held: HeldEngine, past: readonly string[]): void {
    for (const text of turnInPast(past, '').unanswered.filter(isHook)) {
      const response = { subtype: 'success', request_id: JSON.parse(text).request_id, response: {} }
      const line = JSON.stringify({ type: 'control_response', response })
      held.attachment.connection.write?.(Buffer.from(`${line}\n`)).catch(() => {})
    }
  }

  /** THE TURN THAT OUTLIVED ITS DAEMON (POD-9262): see in the engine's past whether it has ended
   *  meanwhile, and take it up. */
  async function rejoinTurn(input: RejoinTurnInput): Promise<ClaudeSdkRejoinedTurn | undefined> {
    const { sessionId } = input
    const survivor = await takeUp(sessionId)
    if (!survivor) return undefined
    const { held, replay, past } = survivor
    const { result, queued, unanswered } = turnInPast(past, input.userMessageUuid)
    const open = unanswered.filter((text) => !isHook(text))
    const spec = spawnSpec({ ...input, turn: { text: '' }, newConversation: false })
    // The turn does not wait for the handshake: its own `result` ends it.
    bindClient(sessionId, held, spec, replay).catch(() => {})
    const turn = held.client.rejoin(streamCallbacks(input), {
      userMessageUuid: input.userMessageUuid,
      queued,
    })
    log.info('took up the turn that outlived its daemon', {
      sessionId,
      ended: result !== undefined,
      queued: queued.length,
      unanswered: open.length,
    })
    return {
      done: turn.done.then(turnResult),
      accepted: Promise.resolve(),
      exited: turn.exited,
      ...turnControls(sessionId, { turn, tornDown: false }),
      // A request that follows our turn's end is one of a run Claude started itself.
      begin: () => replay.start(result !== undefined ? [result, ...open] : open),
    }
  }

  /**
   * Hear a surviving engine that runs no turn of ours (POD-9459): a command it waits for can end,
   * and the CLI goes on by itself. The next turn finds the engine held.
   */
  async function attachSurvivor(input: AttachEngineInput): Promise<void> {
    const { sessionId } = input
    const survivor = await takeUp(sessionId)
    if (!survivor) return
    const { held, replay, past } = survivor
    const spec = spawnSpec({ ...input, turn: { text: '' }, newConversation: false })
    bindClient(sessionId, held, spec, replay).catch((err: unknown) => {
      // Released, not ended: the next turn attaches to it anew.
      if (engines.get(sessionId) !== held || held.exit || held.lost) return
      log.warn('a surviving claude engine did not bind its protocol', { sessionId, err })
      engines.delete(sessionId)
      held.client.close()
      held.attachment.dispose()
      tell(sessionId, { kind: 'lost' })
    })
    // What a run Claude started itself still waits for.
    replay.start(turnInPast(past, '').unanswered.filter((text) => !isHook(text)))
  }

  /**
   * AN ENGINE THAT ALONE KNOWS ITS CONVERSATION IS NOT ENDED FOR A MODEL CHANGE (POD-9290). Ending
   * it to resume elsewhere needs the transcript, and Claude Code deletes one some weeks after its
   * last write. A message that names the model is refused, never sent, with the reason. Any other
   * goes on in the engine that runs, on its own model, which the turn then reports.
   */
  async function mustKeepEngine(
    sessionId: SessionId,
    workdir: string,
    spec: ClaudeStreamTurnSpec,
    modelAsked: boolean,
  ): Promise<boolean> {
    const { resumeValue } = spec
    if (!resumeValue || !deps.conversationGone) return false
    const gone = await deps
      .conversationGone({ sessionId, workdir, resumeValue })
      .catch(() => undefined)
    if (gone === undefined) return false
    if (modelAsked) throw new ConversationGone(gone)
    log.warn('keeping a claude engine on its model: its conversation is gone from the disk', {
      sessionId,
    })
    return true
  }

  /**
   * THE ENGINE, UNDER THE HOST — HELD, ADOPTED, OR SPAWNED.
   *
   * Held (same generation, later turn): reuse the client — context never left
   * the child. Adopt (a live host owns the label, i.e. the daemon-restart
   * case): attach at the tail and send a fresh `initialize`, the SDK's own
   * `reinitialize()` shape for transport gaps; the in-flight turn completes
   * on the adopted channel. Fresh: spawn under podium-host `--no-pty` in the
   * session's transient scope, `--resume` when a harness session id names a
   * conversation, `--session-id` to mint the first turn deterministically.
   */
  async function ensureEngine(
    sessionId: SessionId,
    spec: ClaudeStreamTurnSpec,
    sessionSpec: StartTurnInput['spec'],
    envFor: (wiringEnv: Readonly<Record<string, string>>) => Record<string, string>,
    /** This message itself names a model or an effort. */
    modelAsked = false,
  ): Promise<HeldEngine> {
    const workdir = sessionSpec.workdir
    const context = sessionSpec.harnessContext
    if (attaching.has(sessionId)) await attaching.get(sessionId)
    const held = engines.get(sessionId)
    if (held?.lost) {
      // The channel is gone. An engine that may hold half a line ends; any
      // other is adopted again below, once this hold on it is released.
      await held.ending
      if (held.lost.inputUncertain && !held.ended) await terminate(sessionId, false)
      held.client.close()
      held.attachment.dispose()
    } else if (held && held.exit === undefined) {
      if (held.configuration?.model === spec.model && held.configuration?.effort === spec.effort) {
        return held
      }
      if (await mustKeepEngine(sessionId, workdir, spec, modelAsked)) return held
      // Model and effort are process arguments. A later user line cannot
      // change them: resume the same conversation in a new engine at this
      // turn boundary, including when returning to the harness defaults.
      await terminate(sessionId, false)
    }
    if (held) engines.delete(sessionId)

    const label = claudeEngineProcessKey(deps.facts, sessionId)
    const owner = adapterFor(sessionId)

    // ADOPT: a live host owns this label. The child's conversation survived;
    // only the channel is new — claude adopts by label, and only a fresh
    // spawn below carries `--resume` off the journalled harness session id.
    // A host that dies between the probe and the re-attach falls through to
    // a fresh spawn below — except a lease refusal, which is a live driver
    // elsewhere and must stay loud.
    if (await owner.engineAlive(label)) {
      try {
        // What it said while its channel was lost. Its place in the output is not known here.
        const output = await owner.readEngineOutput?.(label).catch(() => undefined)
        if (output) {
          const lines = output.toString('utf8').split('\n')
          tell(sessionId, { kind: 'past', lines, since: () => undefined })
        }
        const attached = await claimEngine(
          sessionId,
          label,
          (await owner.reattachEngine({ label, fromSeq: 'tail', sessionId })).attachment,
        )
        if (attached) {
          attached.configuration = recordedConfiguration(sessionId)
          try {
            await bindClient(sessionId, attached, spec)
          } catch (err) {
            // §4.8: THE ENGINE IS UP BUT THE PROTOCOL WILL NOT BIND. Our hold
            // is released so a later generation can adopt, but the engine is
            // KEPT — the conversation may be mid-turn, and killing it would
            // destroy what adopt could still rebind. Report, keep, decide later.
            engines.delete(sessionId)
            attached.attachment.dispose()
            log.warn('claude engine is up but its protocol did not bind; keeping the engine', {
              sessionId,
              label,
            })
            throw new EngineBindUnrecoverable(sessionId, 'adopt', label, err)
          }
          if (
            attached.configuration.model === spec.model &&
            attached.configuration.effort === spec.effort
          ) {
            return attached
          }
          if (await mustKeepEngine(sessionId, workdir, spec, modelAsked)) return attached
          await terminate(sessionId, false)
        }
      } catch (err) {
        if (err instanceof ClaudeEngineLeaseRefused || err instanceof ConversationGone) throw err
        log.warn('claude engine adopt failed; falling back to a fresh engine', {
          sessionId,
          label,
          err: err instanceof Error ? err.message : String(err),
        })
      }
    }

    // FRESH: the session owner starts the streaming child under the host and
    // this family binds the attachment it gets back; summoning the process
    // is the owner's job, never this family's. The engine runs on the
    // harness's `engine` terms (POD-6858); what they add to the env is wiring.
    tell(sessionId, { kind: 'none' })
    const posture = launchPosture(
      { ...sessionSpec, context: engineChildContext(context, deps.homeDir) },
      await deps.launchFoldersFor(sessionId, workdir),
    )
    const command = buildClaudeStreamInvocation(spec, context, {
      ...agentTermsFor(deps.facts.harnessKind, posture),
      mode: 'engine',
    })
    const env = envFor(command.env)
    const spawned = await claimEngine(
      sessionId,
      label,
      (
        await owner.startEngine({
          sessionId,
          label,
          command,
          cwd: workdir,
          env,
          stripEnv: deps.facts.stripEnv,
        })
      ).attachment,
    )
    if (!spawned) {
      engines.delete(sessionId)
      throw new Error(`claude engine host for ${sessionId} never welcomed its spawn`)
    }
    spawned.configuration = { model: spec.model, effort: spec.effort }
    if (process.platform !== 'linux') {
      log.warn('Claude stream session is running unscoped', { sessionId })
    }
    try {
      await bindClient(sessionId, spawned, spec)
    } catch (err) {
      // A stillborn engine holds no conversation (initialize never answered,
      // so no session id exists to `--resume`): kill it rather than keeping a
      // process every later turn would adopt only to fail on again. Loud —
      // the scope sweep names the label — never silently orphaned.
      engines.delete(sessionId)
      try {
        spawned.attachment.dispose()
      } catch {
        // Already gone.
      }
      await owner.destroyEngine(label, sessionId).catch(() => {})
      log.warn('claude engine never bound its protocol; reaped the stillborn engine', {
        sessionId,
        label,
      })
      throw new EngineBindUnrecoverable(sessionId, 'launch', label, err)
    }
    return spawned
  }

  return {
    bindings: records,
    requestNative(sessionId, operation, options) {
      const held = engines.get(sessionId)
      if (!held || held.exit !== undefined)
        return Promise.reject(new Error('No running Claude engine owns this native read'))
      return held.client.request(operation, options)
    },
    observeNative(sessionId, listener) {
      let listeners = nativeListeners.get(sessionId)
      if (!listeners) {
        listeners = new Set()
        nativeListeners.set(sessionId, listeners)
      }
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        if (!listeners.size && nativeListeners.get(sessionId) === listeners)
          nativeListeners.delete(sessionId)
      }
    },

    harnessContextFor: (sessionId) => deps.harnessContextFor(sessionId),
    podiumGrantsFor: (sessionId) => deps.podiumGrantsFor(sessionId),

    processFor(sessionId) {
      const key = claudeEngineProcessKey(deps.facts, sessionId)
      const scopeUnit = deps.supervision?.scopeUnitFor(key)
      const pid = engines.get(sessionId)?.childPid
      return {
        key,
        ...(scopeUnit ? { scopeUnit } : {}),
        ...(pid !== undefined ? { pid } : {}),
      }
    },

    startTurn(input) {
      const sessionId = input.sessionId
      const spec = spawnSpec(input)
      /**
       * The instance-owned overlay, layered LAST so it outranks the spawn
       * frame's env. `CLAUDE_CONFIG_DIR` rides along because the CLI honours
       * it over `HOME` for its config root while the reader knows only
       * `HOME`: pinning it to this home's own `.claude` keeps a value
       * inherited from the daemon's environment from re-opening the
       * reader/child home split (POD-3057).
       */
      const instanceEnv = deps.homeDir ? claudeEngineInstanceEnv(deps.homeDir) : undefined
      const sessionEnv = { ...input.spec.env, ...instanceEnv }
      // The launch terms' env is wiring: it is known only once the engine's
      // command is built, so the child env is composed there.
      const envFor = (wiringEnv: Readonly<Record<string, string>>) => ({
        ...deps.buildEnv({
          ...(deps.instanceUuid ? { instanceUuid: deps.instanceUuid } : {}),
          sessionId,
          agentKind: deps.facts.harnessKind,
          harnessContext: input.spec.harnessContext,
          ...(deps.homeDir ? { homeDir: deps.homeDir } : {}),
          ...(Object.keys(sessionEnv).length > 0 ? { sessionEnv } : {}),
          ...(Object.keys(wiringEnv).length > 0 ? { harnessEnv: wiringEnv } : {}),
        }),
        ...claudeStreamEnvOverlay({
          isRoot: process.getuid?.() === 0,
          toolSummaries: true,
          stateEvents: true,
        }),
      })

      return startTurnAsync(sessionId, input, spec, envFor, sessionEnv)
    },

    rejoinTurn,

    observeEngine(sessionId, listener) {
      newsListeners.set(sessionId, listener)
      return () => {
        if (newsListeners.get(sessionId) === listener) newsListeners.delete(sessionId)
      }
    },

    async attachEngine(input) {
      const { sessionId } = input
      const done = attachSurvivor(input)
        .catch((err: unknown) => {
          log.warn('could not attach to a surviving claude engine', { sessionId, err })
        })
        .finally(() => attaching.delete(sessionId))
      attaching.set(sessionId, done)
      await done
    },

    answerRequest(sessionId, interactionId, answer) {
      engines.get(sessionId)?.client.answerPermission(interactionId, answer)
    },

    async interruptEngine(sessionId) {
      const held = engines.get(sessionId)
      if (!held) return { outcome: 'unconfirmed', detail: 'no Claude engine is attached' }
      return await stopOrSignal(sessionId, held.client)
    },

    engineOutputSeq: (sessionId) => engines.get(sessionId)?.handled?.(),

    async stopEngine(sessionId, retire) {
      await terminate(sessionId, retire)
    },

    releaseEngines() {
      nativeListeners.clear()
      newsListeners.clear()
      // Daemon shutdown/dispose: drop every hold WITHOUT ending the engines
      // — the host owns them now, and the journals stay so the next
      // generation adopts the survivors.
      for (const [sessionId, held] of [...engines]) {
        engines.delete(sessionId)
        try {
          held.attachment.dispose()
        } catch {
          // The connection is already gone; the master it left behind is
          // what the next generation adopts.
        }
      }
    },
  }

  function startTurnAsync(
    sessionId: SessionId,
    input: StartTurnInput,
    spec: ClaudeStreamTurnSpec,
    envFor: (wiringEnv: Readonly<Record<string, string>>) => Record<string, string>,
    sessionEnv: Record<string, string>,
  ): ClaudeSdkTurnHandle {
    let resolveDone!: (value: {
      resumeValue: string
      output: string
      itemId?: string
      observedModel?: string
      observedEffort?: string
    }) => void
    let rejectDone!: (error: Error) => void
    const done = new Promise<{
      resumeValue: string
      output: string
      itemId?: string
      observedModel?: string
      observedEffort?: string
    }>((res, rej) => {
      resolveDone = res
      rejectDone = rej
    })
    // The runtime always awaits `done`, but a turn that fails inside
    // `ensureEngine` before any owner attached must not become an unhandled
    // rejection when the owner only interrupts.
    done.catch(() => {})
    // THE CLI'S ACK OF THE USER LINE (POD-4836): the stream turn's, once there
    // is one. Every failure before that — the engine, the teardown — is a line
    // that was never written, and refuses it with the same error.
    let resolveAccepted!: () => void
    let rejectAccepted!: (error: Error) => void
    const accepted = new Promise<void>((res, rej) => {
      resolveAccepted = res
      rejectAccepted = rej
    })
    accepted.catch(() => {})
    const failBeforeLine = (error: Error): void => {
      // Never written, so a proven "no" (POD-4839).
      rejectAccepted(markNeverSent(error))
      rejectDone(error)
    }

    const live: LiveTurn = { turn: undefined, tornDown: false }
    // The engine the line rode, once there is one: its own exit (POD-4887).
    let markExited!: () => void
    const exited = new Promise<void>((resolve) => {
      markExited = resolve
    })

    void (async () => {
      // Read before the engine is touched: an attachment that cannot be read
      // fails a line that was never written (POD-6093).
      let content: ClaudeUserContent
      try {
        content = await claudeUserContentFor(input.turn)
      } catch (error) {
        failBeforeLine(error instanceof Error ? error : new Error(String(error)))
        return
      }
      let held: HeldEngine
      try {
        // argv[0] is the session's pinned installation (POD-6546).
        const asked = input.turn.overrides?.supported ? input.turn.overrides.value : undefined
        held = await ensureEngine(
          sessionId,
          spec,
          input.spec,
          envFor,
          asked?.model !== undefined || asked?.effort !== undefined,
        )
      } catch (error) {
        failBeforeLine(error instanceof Error ? error : new Error(String(error)))
        return
      }
      if (live.tornDown) {
        // Torn down while the engine was binding: the turn never started.
        // Fail it; the engine stays owned by the session.
        failBeforeLine(new HeadlessTurnFailure('turn torn down while the engine was binding'))
        return
      }
      let streamTurn: ReturnType<ClaudeStreamClient['turn']>
      try {
        streamTurn = held.client.turn(content, streamCallbacks(input), {
          userMessageUuid: input.userMessageUuid,
          onTypingStarted: input.onTypingStarted,
        })
        live.turn = streamTurn
      } catch (error) {
        failBeforeLine(error instanceof Error ? error : new Error(String(error)))
        return
      }
      void streamTurn.exited.then(markExited)
      streamTurn.accepted.then(
        (acceptance) => {
          // The session already held this message: an earlier attempt reached
          // the CLI and its receipt was lost. Worth seeing; nothing to undo.
          if (acceptance.duplicate) {
            log.info('Claude skipped a user line it already held', {
              sessionId,
              uuid: acceptance.uuid,
            })
          }
          resolveAccepted()
        },
        (error: unknown) =>
          rejectAccepted(error instanceof Error ? error : new Error(String(error))),
      )
      // The harness session id lands in the journal once the CLI names it: a
      // daemon restart between turns adopts the survivor, and a dead engine
      // falls back to `--resume` off exactly this id.
      const bound = held
      void bound.client.ready
        .then((claudeSessionId) => {
          const scopeUnit = scopeFor(sessionId).scopeUnitFor(
            claudeEngineProcessKey(deps.facts, sessionId),
          )
          // The stream position is the runtime's to write: carry it across
          // this per-turn rewrite of the engine facts.
          const stream = records.recorded(sessionId)?.stream
          records.bound({
            sessionId,
            claudeSessionId,
            workdir: input.spec.workdir,
            process: {
              key: claudeEngineProcessKey(deps.facts, sessionId),
              ...(bound.childPid !== undefined ? { pid: bound.childPid } : {}),
              ...(scopeUnit ? { scopeUnit } : {}),
            },
            ...input.spec.model,
            engineConfiguration: { model: spec.model, effort: spec.effort },
            ...(Object.keys(sessionEnv).length > 0 ? { env: sessionEnv } : {}),
            ...(spec.systemPrompt ? { instructions: spec.systemPrompt } : {}),
            ...(spec.mcpConfig ? { mcpConfig: spec.mcpConfig } : {}),
            bindingVersion: stream?.bindingVersion ?? 1,
            ...(stream ? { stream } : {}),
          })
        })
        .catch(() => {
          // Journal loss costs adopt-after-restart and nothing else — the
          // live turn is unaffected.
        })
      void streamTurn.done.then(
        (outcome) => resolveDone(turnResult(outcome)),
        (error) => {
          rejectDone(error instanceof Error ? error : new Error(String(error)))
        },
      )
    })()

    return { done, accepted, exited, ...turnControls(sessionId, live) }
  }

  async function stopOrSignal(
    sessionId: SessionId,
    running: Pick<ClaudeStreamClient, 'requestInterrupt'>,
  ): Promise<ClaudeSdkInterruptAck> {
    const ack = await running.requestInterrupt()
    if (ack.outcome === 'unconfirmed') {
      // A wedged CLI never acks (synara): SIGINT via the host is the
      // escalation, and `unconfirmed` stays the honest answer — the
      // signal was sent, not confirmed.
      try {
        engines.get(sessionId)?.attachment.connection.signal(2)
      } catch {
        // The engine is already gone; the answer stands.
      }
    }
    return ack
  }

  /** What a turn's owner does to it, over whichever stream turn runs it. */
  function turnControls(
    sessionId: SessionId,
    live: LiveTurn,
  ): Omit<ClaudeSdkTurnHandle, 'done' | 'accepted' | 'exited'> {
    return {
      steer: async ({ turn, userMessageUuid, onTypingStarted }) => {
        const open = live.turn
        if (!open || live.tornDown) {
          throw markNeverSent(new HeadlessTurnFailure('no open Claude turn to steer'))
        }
        // An attachment that cannot be read fails a line never written.
        let content: ClaudeUserContent
        try {
          content = await claudeUserContentFor(turn)
        } catch (error) {
          throw markNeverSent(error instanceof Error ? error : new Error(String(error)))
        }
        const acceptance = await open.steer(content, {
          userMessageUuid,
          ...(onTypingStarted ? { onTypingStarted } : {}),
        })
        if (acceptance.duplicate) {
          log.info('Claude skipped a steered line it already held', {
            sessionId,
            uuid: acceptance.uuid,
          })
        }
      },
      interrupt: () => {
        live.tornDown = true
        try {
          live.turn?.interrupt()
        } catch {
          // Teardown's poke is fire-and-forget by contract.
        }
      },
      requestInterrupt: async () => {
        const { turn } = live
        if (!turn) {
          return {
            outcome: 'unconfirmed' as const,
            detail: 'the Claude stream turn had not started when the interrupt arrived',
          }
        }
        return await stopOrSignal(sessionId, turn)
      },
      answerPermission(interactionId, answer) {
        engines.get(sessionId)?.client.answerPermission(interactionId, answer)
      },
      dispose: () => {
        // Per-turn teardown releases NOTHING: the engine is per-session and
        // outlives every turn. Session end goes through stopEngine.
      },
    }
  }
}
