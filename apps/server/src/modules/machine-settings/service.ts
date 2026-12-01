/**
 * THE MACHINE SETTINGS SERVICE (POD-7689; POD-7667 design §3; ADR 15 D1, D4).
 *
 * One way for the server to tell a daemon what should be true on its machine. A feature defines
 * its setting in the registry and, after the commit that changed the value, calls
 * {@link MachineSettingsService.changed}. The delivery, the reconnect and the bookkeeping are
 * here, once.
 *
 * TWO TRIGGERS, NO TIMER, as the session lifecycle controller:
 *  1. `changed` after a feature's commit: the whole value goes to the machine if its daemon is
 *     connected to this process and accepted `machine.settings.v1`. A failed send is not retried.
 *  2. the daemon's held list after every connect ({@link onHeld}): the server stores the acted-on
 *     revisions, confirms them, and compares the list with what every registered setting of the
 *     machine and its sessions reads now. It sends what is newer or missing and drops what no
 *     longer exists. A change made while the machine was away, and a send lost on the way, are
 *     both repaired here.
 *
 * MEMORY. Nothing about a setting. Values, revisions and acted-on revisions are read from the
 * database; which daemon is connected and what its link accepted is the machines service's live
 * runtime state. So a restarted server process, or another one, answers a held list the same way.
 */
import { createLogger } from '@podium/logger'
import type { MachineId, SessionId } from '@podium/model'
import {
  type ControlMessage,
  MACHINE_SETTINGS_CAPABILITY,
  type MachineSettingHeld,
  type MachineSettingScope,
  type MachineSettingsHeldMessage,
} from '@podium/protocol/daemon'
import type { SessionStore } from '../../store'
import {
  checkMachineSettingValue,
  type MachineSettingDefinition,
  type MachineSettingsRegistry,
  machineSettingsRegistry,
  type ObservedMachineSetting,
} from './registry'

const log = createLogger('server:machine-settings')

type SettingsFrame = Extract<
  ControlMessage,
  { type: 'machineSettingSet' | 'machineSettingDrop' | 'machineSettingsConfirm' }
>

/** The daemon link, as the machines service holds it in this process. */
export interface MachineSettingsLink {
  /** A daemon for `machineId` is connected to this process. */
  connected(machineId: MachineId): boolean
  /** That daemon's link accepted `cap`. */
  supports(machineId: MachineId, cap: string): boolean
  /** Send to that daemon now. Never queued for a later connection. */
  send(machineId: MachineId, frame: SettingsFrame): void
}

/** The nudge topic that tells the process holding a machine's socket about its settings. */
export const MACHINE_SETTINGS_NUDGE = 'machine-settings'

export interface MachineSettingsDeps {
  readonly store: SessionStore
  readonly link: MachineSettingsLink
  /**
   * Tell the process holding this machine's socket that its settings changed (POD-7688), when
   * that is not this process. That process then calls {@link MachineSettingsService.deliverCurrent}.
   */
  readonly nudge?: (machineId: MachineId) => Promise<void>
  readonly registry?: MachineSettingsRegistry
  readonly now?: () => Date
}

/** What {@link MachineSettingsService.changed} did. */
export type MachineSettingChangeResult =
  | 'sent'
  | 'dropped'
  | 'not-connected'
  | 'unsupported'
  | 'no-machine'

const idOf = (scope: MachineSettingScope, scopeId: string, key: string): string =>
  `${scope}\u0000${scopeId}\u0000${key}`

export class MachineSettingsService {
  private readonly store: SessionStore
  private readonly link: MachineSettingsLink
  private readonly registry: MachineSettingsRegistry
  private readonly now: () => Date
  private readonly nudge: ((machineId: MachineId) => Promise<void>) | undefined

  constructor(deps: MachineSettingsDeps) {
    this.store = deps.store
    this.link = deps.link
    this.nudge = deps.nudge
    this.registry = deps.registry ?? machineSettingsRegistry
    this.now = deps.now ?? (() => new Date())
  }

  /**
   * Whether the machine's daemon holds settings. The live link when its daemon is connected to
   * this process; otherwise the capabilities its daemon offered at its last connect, from the
   * machine's record. A feature keeps today's path where this is false.
   */
  async machineSupportsSettings(machineId: MachineId): Promise<boolean> {
    if (this.link.connected(machineId)) {
      return this.link.supports(machineId, MACHINE_SETTINGS_CAPABILITY)
    }
    const machine = await this.store.machines.getMachine(machineId)
    return machine?.deliveryCaps?.includes(MACHINE_SETTINGS_CAPABILITY) === true
  }

  /**
   * The value of a setting changed, or the setting is gone: call after the commit. Sends the
   * whole value (or a drop) if the machine's daemon is connected to this process and holds
   * settings. Otherwise it nudges the process that may hold the daemon's socket, which sends it
   * (POD-7688), and returns `not-connected`; with no daemon anywhere, the next connect delivers
   * it. Throws a `MachineSettingValueError` for a
   * value the registry refuses (over 64 KB, or not of the setting's shape); nothing is sent then.
   */
  async changed(
    scope: MachineSettingScope,
    scopeId: string,
    key: string,
  ): Promise<MachineSettingChangeResult> {
    const definition = this.definition(scope, key)
    const machineId = await this.machineOf(scope, scopeId)
    if (machineId === undefined) return 'no-machine'
    if (!this.link.connected(machineId)) {
      await this.nudge?.(machineId)
      return 'not-connected'
    }
    return await this.deliver(machineId, definition, scope, scopeId, key)
  }

  /**
   * A nudge reached this process (POD-7688): send the machine's daemon, connected here, every
   * setting whose current revision is newer than the one last sent, and drop the ones gone.
   */
  async deliverCurrent(machineId: MachineId): Promise<void> {
    if (!this.link.connected(machineId)) return
    if (!this.link.supports(machineId, MACHINE_SETTINGS_CAPABILITY)) return
    const settings: { definition: MachineSettingDefinition; scopeId: string }[] = []
    for (const definition of this.registry.ofScope('machine')) {
      settings.push({ definition, scopeId: machineId })
    }
    for (const definition of this.registry.ofScope('session')) {
      if (definition.scope !== 'session') continue
      for (const scopeId of await definition.scopesOn(this.store, machineId)) {
        settings.push({ definition, scopeId })
      }
    }
    for (const { definition, scopeId } of settings) {
      const id = { machineId, scope: definition.scope, scopeId, key: definition.key }
      const state = await this.store.machineSettingState.get(id)
      const current = await this.store.transact(() => definition.read(this.store, scopeId))
      if (
        current === undefined ? state === undefined : (state?.sentRevision ?? 0) >= current.revision
      )
        continue
      await this.deliver(machineId, definition, definition.scope, scopeId, definition.key)
    }
  }

  /** Send one setting's current value, or its drop, to the daemon connected here. */
  private async deliver(
    machineId: MachineId,
    definition: MachineSettingDefinition,
    scope: MachineSettingScope,
    scopeId: string,
    key: string,
  ): Promise<MachineSettingChangeResult> {
    if (!this.link.supports(machineId, MACHINE_SETTINGS_CAPABILITY)) return 'unsupported'
    const current = await this.store.transact(() => definition.read(this.store, scopeId))
    if (current === undefined) {
      await this.store.machineSettingState.drop({ machineId, scope, scopeId, key })
      this.link.send(machineId, { type: 'machineSettingDrop', scope, scopeId, key })
      return 'dropped'
    }
    const value = checkMachineSettingValue(definition, current.value)
    this.link.send(machineId, {
      type: 'machineSettingSet',
      scope,
      scopeId,
      key,
      revision: current.revision,
      value,
    })
    await this.recordSent(machineId, scope, scopeId, key, current.revision)
    return 'sent'
  }

  /**
   * A daemon's held settings: after every connect the whole list (`complete`), after an apply
   * the changed entry. Stores the acted-on revisions and confirms them; then sends what is newer
   * or missing and drops what no longer exists, all decided from the database.
   */
  async onHeld(machineId: MachineId, message: MachineSettingsHeldMessage): Promise<void> {
    if (!this.link.supports(machineId, MACHINE_SETTINGS_CAPABILITY)) return
    const at = this.now().toISOString()
    const held = new Map<string, MachineSettingHeld>()
    for (const entry of message.settings)
      held.set(idOf(entry.scope, entry.scopeId, entry.key), entry)

    const outcome = await this.store.transact(async () => {
      const confirmed: MachineSettingHeld[] = []
      for (const entry of held.values()) {
        const definition = this.registry.get(entry.key)
        if (definition === undefined || definition.scope !== entry.scope) continue
        if (entry.actedOnRevision === 0 || entry.outcome === undefined) continue
        const observed: ObservedMachineSetting = {
          machineId,
          revision: entry.actedOnRevision,
          outcome: entry.outcome,
          ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
          at,
        }
        if (definition.recordObserved) {
          await definition.recordObserved(this.store, entry.scopeId, observed)
        } else {
          await this.store.machineSettingState.recordObserved(
            { machineId, scope: entry.scope, scopeId: entry.scopeId, key: entry.key },
            observed,
            at,
          )
        }
        confirmed.push(entry)
      }
      const frames = await this.reconcile(machineId, held, message.complete)
      return { confirmed, frames }
    })

    if (outcome.confirmed.length > 0) {
      this.link.send(machineId, {
        type: 'machineSettingsConfirm',
        settings: outcome.confirmed.map(({ scope, scopeId, key, actedOnRevision }) => ({
          scope,
          scopeId,
          key,
          actedOnRevision,
        })),
      })
    }
    for (const frame of outcome.frames) {
      this.link.send(machineId, frame)
      if (frame.type === 'machineSettingSet') {
        await this.recordSent(machineId, frame.scope, frame.scopeId, frame.key, frame.revision)
      }
    }
  }

  /**
   * The frames that bring the daemon's held settings to what the database says, inside the
   * caller's transaction. A partial list (one entry after an apply) is compared entry by entry;
   * only a complete one tells what the daemon is missing.
   */
  private async reconcile(
    machineId: MachineId,
    held: ReadonlyMap<string, MachineSettingHeld>,
    complete: boolean,
  ): Promise<Extract<ControlMessage, { type: 'machineSettingSet' | 'machineSettingDrop' }>[]> {
    /** Every setting to compare: (definition, scope id). */
    const candidates = new Map<string, { definition: MachineSettingDefinition; scopeId: string }>()
    /** Held settings whose scope this machine no longer has for that key. */
    const gone: MachineSettingHeld[] = []

    for (const definition of this.registry.ofScope('machine')) {
      if (complete || held.has(idOf('machine', machineId, definition.key))) {
        candidates.set(idOf('machine', machineId, definition.key), {
          definition,
          scopeId: machineId,
        })
      }
    }
    for (const definition of this.registry.ofScope('session')) {
      if (definition.scope !== 'session') continue
      const heldOfKey = [...held.values()].filter(
        (entry) => entry.scope === 'session' && entry.key === definition.key,
      )
      if (!complete && heldOfKey.length === 0) continue
      const scopes = new Set(await definition.scopesOn(this.store, machineId))
      for (const scopeId of scopes) {
        const id = idOf('session', scopeId, definition.key)
        if (complete || held.has(id)) candidates.set(id, { definition, scopeId })
      }
      for (const entry of heldOfKey) if (!scopes.has(entry.scopeId)) gone.push(entry)
    }
    // A held machine-scoped setting of another machine's id cannot be this machine's.
    for (const entry of held.values()) {
      if (entry.scope !== 'machine' || entry.scopeId === machineId) continue
      if (this.registry.get(entry.key)?.scope === 'machine') gone.push(entry)
    }

    const frames: Extract<ControlMessage, { type: 'machineSettingSet' | 'machineSettingDrop' }>[] =
      []
    for (const entry of gone) {
      await this.store.machineSettingState.drop({ machineId, ...entry })
      frames.push({
        type: 'machineSettingDrop',
        scope: entry.scope,
        scopeId: entry.scopeId,
        key: entry.key,
      })
    }
    for (const [id, { definition, scopeId }] of candidates) {
      const entry = held.get(id)
      const current = await definition.read(this.store, scopeId)
      if (current === undefined) {
        if (entry === undefined) continue
        await this.store.machineSettingState.drop({
          machineId,
          scope: definition.scope,
          scopeId,
          key: definition.key,
        })
        frames.push({
          type: 'machineSettingDrop',
          scope: definition.scope,
          scopeId,
          key: definition.key,
        })
        continue
      }
      if (entry !== undefined && entry.revision >= current.revision) {
        if (entry.revision > current.revision) {
          // The daemon holds a revision this database never reached (a database restored from
          // an older backup). It ignores anything older, so only a newer revision repairs it.
          log.warn('a daemon holds a newer setting revision than the database', {
            machineId,
            key: definition.key,
            scopeId,
            held: entry.revision,
            stored: current.revision,
          })
        }
        continue
      }
      let value: unknown
      try {
        value = checkMachineSettingValue(definition, current.value)
      } catch (error) {
        log.error('a setting value was refused; it is not sent', {
          machineId,
          key: definition.key,
          scopeId,
          err: error,
        })
        continue
      }
      frames.push({
        type: 'machineSettingSet',
        scope: definition.scope,
        scopeId,
        key: definition.key,
        revision: current.revision,
        value,
      })
    }
    return frames
  }

  private definition(scope: MachineSettingScope, key: string): MachineSettingDefinition {
    const definition = this.registry.get(key)
    if (definition === undefined) throw new Error(`no machine setting '${key}' is defined`)
    if (definition.scope !== scope) {
      throw new Error(`the machine setting '${key}' is ${definition.scope}-scoped, not ${scope}`)
    }
    return definition
  }

  /** The machine a scope belongs to: the machine itself, or the session's machine. */
  private async machineOf(
    scope: MachineSettingScope,
    scopeId: string,
  ): Promise<MachineId | undefined> {
    if (scope === 'machine') return scopeId as MachineId
    const session = await this.store.sessions.getSession(scopeId as SessionId)
    return session?.machineId ?? undefined
  }

  private async recordSent(
    machineId: MachineId,
    scope: MachineSettingScope,
    scopeId: string,
    key: string,
    revision: number,
  ): Promise<void> {
    try {
      await this.store.machineSettingState.recordSent({ machineId, scope, scopeId, key }, revision)
    } catch (error) {
      // Bookkeeping only: the daemon's next held list says what it has.
      log.warn('could not record a sent setting revision', { machineId, key, err: error })
    }
  }
}
