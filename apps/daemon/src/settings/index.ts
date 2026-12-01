/**
 * SETTINGS HELD BY THE DAEMON (POD-7689; POD-7667 design §3; ADR 15 D1, D4).
 *
 * A setting is configuration for this machine, such as "hibernate after 30 idle minutes": one
 * whole value for one scope (the machine, or one session on it) and one key (the feature), at a
 * revision the server raises on every change. This module stores what the server sends, acts on
 * it through the feature's handler, and reports what it acted on. It works the same with the
 * link down: the daemon database is the truth, and at start every setting whose revision is
 * ahead of its acted-on revision is applied again.
 *
 * WHAT A FEATURE USES. Two calls, nothing else:
 *   - `registerSettingHandler(key, { schema, apply })`: `apply(value, context)` makes the value
 *     true and answers `done` or a refusal with a reason. It may take long.
 *   - `currentSetting(scope, scopeId, key)`: the stored value, for code that only reads it.
 * The feature never builds or reads a settings frame.
 *
 * THE RULES IT KEEPS.
 *   - A value is stored in one transaction before its handler is called; a revision that is not
 *     newer than the stored one is ignored.
 *   - One apply at a time per scope and key. A revision that arrives while one runs is applied
 *     next; one in between may be skipped. A handler is never called with an older revision
 *     after a newer one, because every apply reads the newest stored row.
 *   - The outcome (acted-on revision, `done` or `refused`, reason) is stored in one transaction
 *     when the handler returns, then that one entry is reported.
 *   - A key with no handler is stored and refused with `unknown-key`.
 *   - After every connect the whole list is reported. There is no queue of reports: what the
 *     server has not stored reaches it with the next list.
 *
 * MEMORY. Only the applies in flight (live runtime state). Every fact is read from the database.
 */
import { createLogger } from '@podium/logger'
import {
  type ControlMessage,
  type DaemonMessage,
  MACHINE_SETTING_UNKNOWN_KEY,
  type MachineSettingHeld,
  type MachineSettingScope,
} from '@podium/protocol/daemon'
import {
  confirmDaemonSettings,
  type DaemonDatabase,
  type DaemonSettingId,
  type DaemonSettingRow,
  dropDaemonSetting,
  listDaemonSettings,
  pendingDaemonSettings,
  readDaemonSetting,
  recordDaemonSettingOutcome,
  storeDaemonSetting,
} from '../db'

const log = createLogger('daemon:settings')

/** The longest reason the wire carries; a longer one is cut. */
const MAX_REASON_CHARS = 1000

/** What a handler answers. */
export type SettingApplyResult =
  | { readonly outcome: 'done' }
  | { readonly outcome: 'refused'; readonly reason: string }

/** What a handler is told about the revision it applies. */
export interface SettingApplyContext {
  readonly scope: MachineSettingScope
  readonly scopeId: string
  readonly key: string
  readonly revision: number
  /** True once a newer revision is stored (or the setting is dropped): a long apply may stop
   *  early, and the newer one is applied next. */
  superseded(): boolean
}

/** Any schema with zod's `safeParse` (the daemon takes no direct zod dependency). */
export interface SettingSchema<T> {
  safeParse(
    value: unknown,
  ): { success: true; data: T } | { success: false; error: { message: string } }
}

/** One feature's handler for its key. */
export interface SettingHandler<T> {
  readonly schema: SettingSchema<T>
  apply(value: T, context: SettingApplyContext): SettingApplyResult | Promise<SettingApplyResult>
  /** Optional: the server dropped the setting because its scope no longer exists. */
  dropped?(id: { scope: MachineSettingScope; scopeId: string; key: string }): void | Promise<void>
}

/** A stored value, as {@link DaemonSettings.currentSetting} returns it. */
export interface CurrentSetting {
  readonly revision: number
  readonly value: unknown
  /** The newest revision acted on, and what came of it. */
  readonly actedOnRevision: number
  readonly outcome?: 'done' | 'refused'
}

type SettingsControlMessage = Extract<
  ControlMessage,
  { type: 'machineSettingSet' | 'machineSettingDrop' | 'machineSettingsConfirm' }
>

export interface DaemonSettings {
  /** Register the handler for `key`. Register before {@link start}; a handler registered later
   *  applies what is pending for its key, and what was refused as `unknown-key`. Returns an
   *  unregister function. */
  registerSettingHandler<T>(key: string, handler: SettingHandler<T>): () => void
  /** The stored value of one setting, or `undefined` when none is stored. */
  currentSetting(
    scope: MachineSettingScope,
    scopeId: string,
    key: string,
  ): CurrentSetting | undefined
  /** Apply every stored setting whose revision is ahead of its acted-on revision. Link or no
   *  link: settings say what should be true. */
  start(): void
  /** A settings frame from the server. */
  receive(message: SettingsControlMessage): void
  /** The link is up: report every held setting. */
  linkUp(): void
  /** Resolves once no apply is running (tests and shutdown). */
  idle(): Promise<void>
  /** Stop: running applies finish, but nothing more is written or sent. */
  close(): void
}

export interface DaemonSettingsDeps {
  readonly database: DaemonDatabase
  /** Send a frame to the server; called only while {@link canSend} is true. */
  readonly send: (message: Extract<DaemonMessage, { type: 'machineSettingsHeld' }>) => void
  /** True while a link is up whose server accepted `machine.settings.v1`. */
  readonly canSend: () => boolean
  readonly now?: () => number
}

const idKey = (id: DaemonSettingId): string => `${id.scope}\u0000${id.scopeId}\u0000${id.key}`

const toHeld = (row: DaemonSettingRow): MachineSettingHeld => ({
  scope: row.scope as MachineSettingScope,
  scopeId: row.scopeId,
  key: row.key,
  revision: row.revision,
  actedOnRevision: row.actedOnRevision,
  ...(row.actedOnRevision > 0 && row.outcome ? { outcome: row.outcome } : {}),
  ...(row.reason !== null ? { reason: row.reason.slice(0, MAX_REASON_CHARS) } : {}),
})

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

export function createDaemonSettings(deps: DaemonSettingsDeps): DaemonSettings {
  const now = deps.now ?? Date.now
  const handlers = new Map<string, SettingHandler<unknown>>()
  /** The apply in flight per setting, and the settings asked for again while it ran. */
  const running = new Map<string, Promise<void>>()
  const again = new Map<string, { id: DaemonSettingId; force: boolean }>()
  let started = false
  let closed = false

  const report = (rows: readonly DaemonSettingRow[], complete: boolean): void => {
    if (closed || !deps.canSend()) return
    deps.send({ type: 'machineSettingsHeld', complete, settings: rows.map(toHeld) })
  }

  /** Apply the newest stored revision of one setting until it is acted on. `force` applies the
   *  acted-on revision once more (a handler that arrived after an `unknown-key` refusal). */
  const run = async (id: DaemonSettingId, force: boolean): Promise<void> => {
    let forceOnce = force
    while (!closed) {
      const row = readDaemonSetting(deps.database, id)
      if (!row) return
      const pending = row.revision > row.actedOnRevision
      if (!pending && !forceOnce) return
      forceOnce = false
      const result = await applyRow(row)
      if (closed) return
      const written = recordDaemonSettingOutcome(
        deps.database,
        id,
        {
          revision: row.revision,
          outcome: result.outcome,
          ...(result.outcome === 'refused' ? { reason: result.reason } : {}),
        },
        now(),
      )
      if (written) report([written], false)
    }
  }

  const applyRow = async (row: DaemonSettingRow): Promise<SettingApplyResult> => {
    const handler = handlers.get(row.key)
    if (!handler) return { outcome: 'refused', reason: MACHINE_SETTING_UNKNOWN_KEY }
    let raw: unknown
    try {
      raw = JSON.parse(row.value)
    } catch (error) {
      return { outcome: 'refused', reason: `invalid-value: ${messageOf(error)}` }
    }
    const parsed = handler.schema.safeParse(raw)
    if (!parsed.success) {
      return { outcome: 'refused', reason: `invalid-value: ${parsed.error.message}` }
    }
    const context: SettingApplyContext = {
      scope: row.scope as MachineSettingScope,
      scopeId: row.scopeId,
      key: row.key,
      revision: row.revision,
      superseded: () => {
        if (closed) return true
        const current = readDaemonSetting(deps.database, row)
        return current === undefined || current.revision > row.revision
      },
    }
    try {
      const result = await handler.apply(parsed.data, context)
      if (result.outcome === 'refused') {
        return { outcome: 'refused', reason: result.reason.slice(0, MAX_REASON_CHARS) }
      }
      return { outcome: 'done' }
    } catch (error) {
      // A throw is reported as a refusal, so the server sees it. The next revision, or the
      // next start with this one still pending, tries again.
      log.warn('a setting handler threw', { key: row.key, revision: row.revision, err: error })
      return {
        outcome: 'refused',
        reason: `apply-failed: ${messageOf(error)}`.slice(0, MAX_REASON_CHARS),
      }
    }
  }

  const kick = (id: DaemonSettingId, force = false): void => {
    if (!started || closed) return
    const k = idKey(id)
    if (running.has(k)) {
      const queued = again.get(k)
      again.set(k, { id, force: force || (queued?.force ?? false) })
      return
    }
    const apply = run(id, force)
      .catch((error) => log.error('applying a setting failed', { key: id.key, err: error }))
      .finally(() => {
        running.delete(k)
        const next = again.get(k)
        again.delete(k)
        if (next) kick(next.id, next.force)
      })
    running.set(k, apply)
  }

  return {
    registerSettingHandler<T>(key: string, handler: SettingHandler<T>) {
      if (handlers.has(key)) throw new Error(`a setting handler for '${key}' is already registered`)
      handlers.set(key, handler as SettingHandler<unknown>)
      if (started) {
        for (const row of listDaemonSettings(deps.database)) {
          if (row.key !== key) continue
          const unknownBefore =
            row.outcome === 'refused' && row.reason === MACHINE_SETTING_UNKNOWN_KEY
          kick(row, unknownBefore && row.revision === row.actedOnRevision)
        }
      }
      return () => {
        if (handlers.get(key) === handler) handlers.delete(key)
      }
    },

    currentSetting(scope, scopeId, key) {
      const row = readDaemonSetting(deps.database, { scope, scopeId, key })
      if (!row) return undefined
      return {
        revision: row.revision,
        value: JSON.parse(row.value) as unknown,
        actedOnRevision: row.actedOnRevision,
        ...(row.actedOnRevision > 0 && row.outcome ? { outcome: row.outcome } : {}),
      }
    },

    start() {
      if (started || closed) return
      started = true
      for (const row of pendingDaemonSettings(deps.database)) kick(row)
    },

    receive(message) {
      if (closed) return
      switch (message.type) {
        case 'machineSettingSet': {
          const id = { scope: message.scope, scopeId: message.scopeId, key: message.key }
          const value = JSON.stringify(message.value ?? null)
          const stored = storeDaemonSetting(
            deps.database,
            { ...id, revision: message.revision, value },
            now(),
          )
          if (stored) kick(id)
          return
        }
        case 'machineSettingDrop': {
          const id = { scope: message.scope, scopeId: message.scopeId, key: message.key }
          if (!dropDaemonSetting(deps.database, id)) return
          const handler = handlers.get(message.key)
          if (handler?.dropped) {
            void Promise.resolve()
              .then(() => handler.dropped?.(id))
              .catch((error) =>
                log.warn('a setting drop handler failed', { key: id.key, err: error }),
              )
          }
          return
        }
        case 'machineSettingsConfirm':
          confirmDaemonSettings(deps.database, message.settings, now())
          return
      }
    },

    linkUp() {
      report(listDaemonSettings(deps.database), true)
    },

    async idle() {
      while (running.size > 0) await Promise.all([...running.values()])
    },

    close() {
      closed = true
    },
  }
}
