/**
 * THE SESSION LAYER'S ENGINE OWNERSHIP (spec §4.8 steps 2–4 and 6).
 *
 * The driver families compose argv/env and bind protocol; they never summon,
 * re-attach, probe or reap a process. Every process act — `spawnHeadless`,
 * `attachHeadless`, `has`, `kill` on the engine's durable process — happens
 * HERE, behind the `EngineProcessOwner` port the migrated families consume.
 *
 * THE ADDRESS AND THE JOURNAL ARE HERE TOO (POD-4611, layers §1b: the Driver
 * "uses the engine address it was given" and "must never … journal"). An
 * engine that listens on a Unix socket gets its address minted here: the
 * socket root is prepared, a stale file cleared, the path handed to the
 * family, and the file removed when the engine is destroyed. The binding
 * record is kept on the session's entry (`DaemonSession.engine`) with a
 * durable copy per family namespace; a family reports `bound` / `released`
 * through its owner VIEW ({@link SessionEngineScope.ownerFor}) and reads back
 * what was recorded. It never holds the store and never touches the socket
 * file.
 *
 * This scope IS the session layer's arm: one instance per daemon over the
 * daemon's engine durable, constructed by the composition root and handed to
 * the long-lived family singletons (one family serves many sessions;
 * per-session identity travels as the label/sessionId value in each call).
 * The per-session entry (`DaemonSession`) owns the per-session policy —
 * `bindFailed`, the kept-engine record, turn invalidation — not the process
 * acts. A forwarding delegate on the entry would add a hop and no decision,
 * so there is none: the entry holds no scope and exposes no engine verb.
 *
 * Refusal wording below is byte-identical to the supervision wiring's
 * (`runtime/host.ts`): a daemon without a host adapter cannot own an engine
 * at all, and a refused launch beats a child no restart could re-adopt.
 */

import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { type AppliedTerms, withTrailingArgs } from '@podium/harness'
import type {
  EngineAttachment,
  EngineBindingRecord,
  EngineHold,
  EngineProcessOwner,
  EngineSpawnRequest,
  SessionEngineOwner,
} from '@podium/harness/driver/host'
import { createLogger } from '@podium/logger'
import type { SessionId } from '@podium/model'
import {
  type DurableAdapter,
  type DurableProcess,
  type HostDurableAttachment,
  scopeUnitName,
} from '@podium/process/durable'
import { SUN_PATH_MAX, unixSocketPathBytes, unixSocketPathFits } from '@podium/runtime/unix-socket'
import {
  assertDeliveryPrerequisites,
  deliveryOverlay,
  isPodiumHomeId,
  type SessionAccessStore,
  withLeadingArgs,
} from '../control/access'
import type { SessionRecordStore } from '../db'
import { noDurableBackendRefusal } from '../durable-backend'
import type { SessionInstallRecords } from '../session-installs'
import { nodePrepareLaunchPorts, type PrepareLaunchPorts, prepareLaunch } from '../session-posture'
import { linkEngine } from './engine-link.js'
import { createEngineJournal, inMemorySessionRecords } from './journal.js'
import type { SessionRegistry } from './registry.js'

const log = createLogger('daemon:session-engines')

/** The session layer's durable binding store, one per family namespace. */
export interface EngineJournal<TEntry extends { sessionId: SessionId }> {
  read(sessionId: SessionId): TEntry | undefined
  write(entry: TEntry): void
  clear(sessionId: SessionId): void
}

const UNIX_SCHEME = 'unix://'

/**
 * An engine listener's path under the instance-private socket root. A short
 * basename preserves room under Unix's sockaddr limit: a session hash plus a
 * random incarnation suffix, so a stale pathname is never reused across two
 * engines of one session.
 */
export function engineSocketPath(
  socketRoot: string,
  key: string,
  nonce: string = randomUUID(),
): string {
  const session = createHash('sha256').update(key).digest('hex').slice(0, 12)
  const incarnation = nonce.replaceAll('-', '').slice(0, 12)
  const path = join(socketRoot, `${session}-${incarnation}.sock`)
  if (!unixSocketPathFits(path)) {
    throw new Error(
      `engine socket path is ${unixSocketPathBytes(path)} bytes; ` +
        `Unix socket paths must be shorter than ${SUN_PATH_MAX} bytes: ${path}`,
    )
  }
  return path
}

/** The filesystem path behind a minted `unix://` address, or undefined for
 *  any other address (the session layer only owns files it minted). */
export function engineSocketFile(address: string | undefined): string | undefined {
  return address?.startsWith(UNIX_SCHEME) ? address.slice(UNIX_SCHEME.length) : undefined
}

/** Where the session layer keeps engine listeners and binding records. */
export interface SessionEngineScopeOptions {
  /** The daemon's one session registry: engine bindings live on its entries. */
  sessions: SessionRegistry
  /** The instance-private socket root (0700) listeners are minted under.
   *  Absent = this scope cannot mint an address, and a request for one
   *  refuses loudly. */
  socketRoot?: () => string
  /** The daemon database's session records (POD-7709), where each family's
   *  binding records live. Absent: records kept in this scope's memory only
   *  (tests; nothing survives the process). */
  records?: SessionRecordStore
  /** The durable store per family namespace. Defaults to the journal on
   *  {@link records}; tests hand their own. */
  journalFor?: (namespace: string) => EngineJournal<{ sessionId: SessionId }>
  /** Can this machine run podium-host? False = refuse every start with the
   *  one no-durable-host sentence terminal spawns use (POD-4617). Absent =
   *  assumed available. */
  hostAvailable?: () => boolean
  /** Where a start writes its launch files and applies its home edits
   *  (POD-6858). Defaults to the real filesystem; tests hand a fake. */
  prepareLaunchPorts?: (context: Record<string, unknown>) => PrepareLaunchPorts
  /** The daemon's session rows in the install ledger (managed installs §6.2):
   *  the real filesystem's launch ports record each start's installation
   *  here. Absent: nothing is recorded. */
  sessionInstalls?: Pick<SessionInstallRecords, 'record'>
  /** Where a session engine's applied terms go once they are known, before
   *  the process starts (POD-6858 Task 11): the server, with the session's
   *  driver decision. A one-shot turn serves no session and reports none. */
  onLaunchTerms?: (sessionId: SessionId, applied: AppliedTerms) => void
  /**
   * Each session's credential, held in memory (credential management §8). An
   * engine started for a session gets it here, at the one place every engine
   * starts, so no family has to carry it, journal it or remember to apply it.
   * Absent: engines get none (tests of engines that serve no credential).
   */
  access?: Pick<SessionAccessStore, 'awaitAccess' | 'agentKindOf'>
}

/**
 * Pick the host adapter out of the daemon's durable object. A daemon without
 * one cannot own an engine at all. Loud — a refused launch beats a child no
 * restart could re-adopt.
 */
function engineAdapter(durable: DurableProcess | undefined, what: string): DurableAdapter {
  if (!durable) {
    throw new Error(
      `engine supervision for '${what}' requires the podium-host backend: this daemon runs with no durable backend`,
    )
  }
  return durable.primary
}

/** The attachment a family holds: `session`, dialled again when it drops. */
function toEngineAttachment(
  adapter: DurableAdapter,
  label: string,
  session: HostDurableAttachment,
  fromSeq: bigint | 'tail',
): EngineAttachment {
  return linkEngine({
    label,
    session,
    fromSeq,
    reattach: (seq) => adapter.attachHeadless({ label, fromSeq: seq }),
  })
}

/**
 * The session layer's hold on the engine durable: the `EngineProcessOwner`
 * the families drive, plus the journal store. One per daemon, constructed by
 * the composition root over the daemon's engine durable and handed to the
 * families directly.
 */
export class SessionEngineScope implements EngineProcessOwner {
  private readonly journals = new Map<string, EngineJournal<{ sessionId: SessionId }>>()
  private memoryRecords: SessionRecordStore | undefined

  constructor(
    private readonly durable: DurableProcess | undefined,
    private readonly options: SessionEngineScopeOptions,
  ) {}

  /** Create-or-adopt the engine's process (spec §4.8 step 2). A request that
   *  asks for a listener gets its address minted here and recorded on the
   *  session's entry before the engine starts. With no podium-host every
   *  start refuses first, before any address is minted (POD-4617). */
  async startEngine(req: EngineSpawnRequest): Promise<EngineHold> {
    if (!(this.options.hostAvailable?.() ?? true)) throw new Error(noDurableBackendRefusal())
    const adapter = engineAdapter(this.durable, req.label)
    const { retention, listen, sessionId, turnFor, command, ...spawn } = req
    // THE LAUNCH'S TERMS (POD-6858), once, before the process exists: its
    // files, its home edits, and what could not be met, reported for the
    // session it serves. A failed home edit does not stop the start. The
    // installation is recorded for the session the process runs for: the
    // session's engine, or a one-shot turn of it (managed installs §6.2).
    const servedSession = sessionId ?? turnFor
    const applied = await prepareLaunch(
      command,
      (
        this.options.prepareLaunchPorts ??
        ((context) => nodePrepareLaunchPorts(context, this.options.sessionInstalls))
      )({
        label: req.label,
        launch: 'engine',
        ...(servedSession !== undefined ? { sessionId: servedSession } : {}),
      }),
      servedSession !== undefined
        ? { session: servedSession }
        : { noSession: 'an engine that serves no session' },
    )
    if (sessionId !== undefined) this.options.onLaunchTerms?.(sessionId, applied)
    // THE SESSION'S CREDENTIAL (credential management §8), from memory. A
    // daemon that restarted waits here for the server's refresh and refuses
    // the start after a bounded wait: an engine never starts on the
    // machine's own login in its place. The delivered variable is taken off
    // the family's strip list, which names every inherited credential.
    //
    // A ONE-SHOT TURN (`turnFor`) gets its variable from the turn's own env
    // (`TurnInput.env`); only a secret that goes in on a pipe is applied here
    // (POD-7378), because only the process layer can hand one over, and every
    // turn's process gets a pipe of its own.
    const accessSession = sessionId ?? turnFor
    const agentKind =
      accessSession !== undefined ? this.options.access?.agentKindOf(accessSession) : undefined
    const access =
      accessSession !== undefined
        ? await this.options.access?.awaitAccess(accessSession)
        : undefined
    const overlay =
      accessSession !== undefined && this.options.access
        ? deliveryOverlay(agentKind, access, {
            podiumHome: isPodiumHomeId(command.harnessHomeId),
          })
        : undefined
    // A turn's command is the turn wrapper, which takes no leading arguments.
    const delivered =
      sessionId !== undefined ? overlay : overlay?.pipe ? { ...overlay, args: [] } : undefined
    // A hide switch the harness cannot run here refuses the start before the
    // process exists (POD-7375), looked up on the PATH the engine gets.
    if (delivered) {
      const env: Record<string, string | undefined> = {
        ...process.env,
        ...spawn.env,
        ...delivered.env,
      }
      for (const key of [...spawn.stripEnv, ...delivered.strip]) {
        if (!delivered.keep.includes(key)) delete env[key]
      }
      assertDeliveryPrerequisites(agentKind, access, env)
    }
    const address = listen ? this.mintAddress(req.label, sessionId) : undefined
    if (sessionId !== undefined) {
      // A fresh engine: whatever address an earlier one had is not this one's.
      const { address: _previous, ...engine } = this.options.sessions.ensure(sessionId).engine ?? {}
      this.options.sessions.ensure(sessionId).engine = {
        ...engine,
        label: req.label,
        ...(address !== undefined ? { address } : {}),
      }
    }
    const hidden = delivered ? withLeadingArgs(command, delivered.args) : command
    const bound =
      listen && address !== undefined ? withTrailingArgs(hidden, listen.argv(address)) : hidden
    const session = await adapter.spawnHeadless({
      ...spawn,
      ...(delivered
        ? {
            env: { ...spawn.env, ...delivered.env },
            stripEnv: [...new Set([...spawn.stripEnv, ...delivered.strip])].filter(
              (key) => !delivered.keep.includes(key),
            ),
            ...(delivered.pipe ? { pipe: delivered.pipe } : {}),
          }
        : {}),
      cmd: bound.cmd,
      args: [...bound.args],
      ...retention,
    })
    const attachment = toEngineAttachment(
      adapter,
      req.label,
      session,
      session.attachedAtTail ? 'tail' : 0n,
    )
    return { attachment, ...(address !== undefined ? { address } : {}) }
  }

  /** Re-attach to the surviving engine as the writer (`'tail'`), or replay a
   *  one-shot turn's ring from a seq. */
  async reattachEngine(input: {
    label: string
    fromSeq: 'tail' | bigint
    sessionId?: SessionId
  }): Promise<EngineHold> {
    const adapter = engineAdapter(this.durable, input.label)
    const attachment = toEngineAttachment(
      adapter,
      input.label,
      await adapter.attachHeadless({ label: input.label, fromSeq: input.fromSeq }),
      input.fromSeq,
    )
    const address =
      input.sessionId !== undefined ? this.liveAddress(input.sessionId, input.label) : undefined
    return { attachment, ...(address !== undefined ? { address } : {}) }
  }

  /** A live host owns the label AND its program is still running. */
  async engineAlive(label: string): Promise<boolean> {
    return engineAdapter(this.durable, label).has(label)
  }

  /** What the engine wrote, read without an attachment. */
  async readEngineOutput(label: string): Promise<Buffer | undefined> {
    return await engineAdapter(this.durable, label).readOutput?.(label)
  }

  /** Detach-or-terminate the engine's process (spec §4.8 step 6), then remove
   *  the listener this layer minted for it. */
  async destroyEngine(label: string, sessionId?: SessionId): Promise<void> {
    const address = sessionId !== undefined ? this.liveAddress(sessionId, label) : undefined
    await this.destroyAt(label, address)
  }

  /** Kill the engine, then remove the listener file at `address` — read
   *  BEFORE the kill, because a daemon close empties the entries while its
   *  engine reaps are still in flight. */
  async destroyAt(label: string, address: string | undefined): Promise<void> {
    await engineAdapter(this.durable, label).kill(label)
    const file = engineSocketFile(address)
    if (file) removeSocketFile(file)
  }

  /**
   * One family's owner VIEW: the process verbs plus that family's binding
   * records, in its own namespace. The family reports `bound` / `released`
   * and reads `recorded`; the store and the address stay here.
   */
  ownerFor<TFacts extends { sessionId: SessionId }>(namespace: string): SessionEngineOwner<TFacts> {
    const journal = this.journalIn(namespace)
    const sessions = this.options.sessions
    const scope = this
    const recorded = (sessionId: SessionId): EngineBindingRecord<TFacts> | undefined => {
      const engine = sessions.get(sessionId)?.engine
      if (engine?.namespace === namespace && engine.facts) {
        return {
          ...(engine.facts as TFacts),
          ...(engine.address !== undefined ? { address: engine.address } : {}),
        }
      }
      return journal.read(sessionId) as EngineBindingRecord<TFacts> | undefined
    }
    return {
      startEngine: (req) => scope.startEngine(req),
      readEngineOutput: (label) => scope.readEngineOutput(label),
      async reattachEngine(input) {
        const hold = await scope.reattachEngine(input)
        if (input.sessionId === undefined) return hold
        // After a restart the entry is new: the label is the one re-attached,
        // so the session's engine can be found running (managed installs
        // §6.2), and the address is the recorded one.
        const address = hold.address ?? recorded(input.sessionId)?.address
        const entry =
          address !== undefined ? sessions.ensure(input.sessionId) : sessions.get(input.sessionId)
        if (!entry) return hold
        entry.engine = {
          ...entry.engine,
          label: input.label,
          ...(address !== undefined ? { address } : {}),
        }
        return address !== undefined ? { ...hold, address } : hold
      },
      engineAlive: (label) => scope.engineAlive(label),
      destroyEngine: (label, sessionId) =>
        scope.destroyAt(
          label,
          sessionId !== undefined
            ? (scope.liveAddress(sessionId, label) ?? recorded(sessionId)?.address)
            : undefined,
        ),
      bound(facts) {
        const entry = sessions.ensure(facts.sessionId)
        const address = entry.engine?.address ?? recorded(facts.sessionId)?.address
        entry.engine = {
          ...entry.engine,
          ...(address !== undefined ? { address } : {}),
          namespace,
          facts,
        }
        journal.write({ ...facts, ...(address !== undefined ? { address } : {}) })
      },
      released(sessionId) {
        const entry = sessions.get(sessionId)
        // Another family's record on the same entry is not this view's to drop.
        if (entry?.engine && (entry.engine.namespace ?? namespace) === namespace) {
          entry.engine = undefined
        }
        journal.clear(sessionId)
      },
      recorded,
    }
  }

  /** The address minted for this session's engine, while its entry holds it. */
  liveAddress(sessionId: SessionId, label: string): string | undefined {
    const engine = this.options.sessions.get(sessionId)?.engine
    return engine?.label === label ? engine.address : undefined
  }

  /**
   * Mint a private Unix listener address: prepare the 0700 root, clear any
   * stale file at the path, hand back `unix://<path>`. The random incarnation
   * suffix means the path is never a live engine's; the clear is for a crashed
   * incarnation that happened to collide.
   */
  private mintAddress(label: string, sessionId: SessionId | undefined): string {
    const rootOf = this.options.socketRoot
    if (!rootOf) {
      throw new Error(
        `engine '${label}' asked for a listener address, but this session layer has no socket root`,
      )
    }
    const root = rootOf()
    const path = engineSocketPath(root, sessionId ?? label)
    mkdirSync(root, { recursive: true, mode: 0o700 })
    chmodSync(root, 0o700)
    removeSocketFile(path)
    return `${UNIX_SCHEME}${path}`
  }

  /**
   * Dial an engine by the address this layer handed its family, and seal the
   * socket file to its owner (0600) once the listener answers — before the
   * endpoint is exposed to anything else. The socket library stays the
   * caller's; this layer owns the file.
   */
  dialerFor<TSocket extends { once(event: 'open', cb: () => void): void }>(
    dial: (path: string) => Promise<TSocket>,
  ): (address: string) => Promise<TSocket> {
    return async (address) => {
      const file = engineSocketFile(address)
      if (!file) throw new Error(`not an engine listener address this layer minted: ${address}`)
      const socket = await dial(file)
      socket.once('open', () => {
        try {
          chmodSync(file, 0o600)
        } catch (err) {
          log.warn('could not seal an engine listener to its owner', { err, path: file })
        }
      })
      return socket
    }
  }

  /**
   * The session's transient scope unit, where the platform has one. Absent on
   * macOS, honestly so: there is no transient scope there, and a fabricated
   * unit name would make health report a cgroup nothing owns.
   */
  scopeUnitFor(label: string): string | undefined {
    return process.platform === 'linux' ? scopeUnitName(label) : undefined
  }

  /**
   * The durable store for one family namespace, created and held here and
   * never handed to a family: families report through {@link ownerFor}.
   */
  private journalIn(namespace: string): EngineJournal<{ sessionId: SessionId }> {
    const existing = this.journals.get(namespace)
    if (existing) return existing
    const journal =
      this.options.journalFor?.(namespace) ??
      readingLegacyAddress(
        createEngineJournal<{ sessionId: SessionId }>({ namespace, records: this.records() }),
      )
    this.journals.set(namespace, journal)
    return journal
  }

  /** The daemon database's session records, or this scope's memory when none was given. */
  private records(): SessionRecordStore {
    if (this.options.records) return this.options.records
    this.memoryRecords ??= inMemorySessionRecords()
    return this.memoryRecords
  }
}

/**
 * Records written before the session layer minted addresses carry the
 * listener as the family's own `clientAddress`. Normalised here, where the
 * value enters from the store (such a record may arrive through the import of
 * the old record files, POD-7709), so a daemon upgraded under a live engine still
 * finds the address it adopts by.
 */
function readingLegacyAddress(
  journal: EngineJournal<{ sessionId: SessionId }>,
): EngineJournal<{ sessionId: SessionId }> {
  return {
    ...journal,
    read(sessionId) {
      const entry = journal.read(sessionId) as
        | { sessionId: SessionId; address?: unknown; clientAddress?: unknown }
        | undefined
      if (!entry || entry.address !== undefined || typeof entry.clientAddress !== 'string') {
        return entry
      }
      return { ...entry, address: entry.clientAddress }
    },
  }
}

function removeSocketFile(path: string): void {
  try {
    rmSync(path, { force: true })
  } catch (err) {
    log.warn('could not remove an engine listener file', { err, path })
  }
}

/** Build the session layer's engine hold over the daemon's engine durable.
 *  `durable` undefined (never bound) = every verb refuses loudly rather than
 *  forking a child no restart could re-adopt. */
export function createSessionEngineScope(
  durable: DurableProcess | undefined,
  options: SessionEngineScopeOptions,
): SessionEngineScope {
  return new SessionEngineScope(durable, options)
}
