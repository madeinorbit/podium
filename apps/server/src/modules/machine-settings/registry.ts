/**
 * THE MACHINE SETTINGS REGISTRY (POD-7689; POD-7667 design §3).
 *
 * A feature defines its setting once, with {@link defineMachineSetting}: its key, its scope, the
 * schema of its whole value, and how to read the value and its revision from the record the
 * feature already owns. The registry holds definitions (code), never values: every value and
 * revision is read from the database when it is needed.
 */
import type { MachineId } from '@podium/model'
import {
  MACHINE_SETTING_KEY_FORM,
  MACHINE_SETTING_MAX_VALUE_BYTES,
  MachineSettingKey,
  type MachineSettingScope,
} from '@podium/protocol/daemon'
import type { z } from 'zod'
import type { SessionStore } from '../../store'

/** The current value of a setting and its revision, as the feature's record holds them. */
export interface MachineSettingValue<T> {
  /** Raised by the feature on every change of the value; 1 or more. */
  readonly revision: number
  readonly value: T
}

/** What a daemon reported for one setting. */
export interface ObservedMachineSetting {
  readonly machineId: MachineId
  readonly revision: number
  readonly outcome: 'done' | 'refused'
  readonly reason?: string
  /** When the report was stored (ISO). */
  readonly at: string
}

interface DefinitionBase<T> {
  /** Names the feature, for example `hibernation`. */
  readonly key: string
  /** The whole value. A setting carries no secret: it names what is needed. */
  readonly schema: z.ZodType<T, z.ZodTypeDef, unknown>
  /**
   * The current revision and value of the setting for `scopeId`, read in the caller's
   * transaction (`tx`), or `undefined` when the setting does not exist for that scope.
   */
  read(tx: SessionStore, scopeId: string): Promise<MachineSettingValue<T> | undefined>
  /**
   * Store the acted-on revision on the feature's own record. Absent: the shared table
   * `machine_setting_state` keeps it.
   */
  recordObserved?(
    tx: SessionStore,
    scopeId: string,
    observed: ObservedMachineSetting,
  ): Promise<void>
}

/** A setting for a whole machine: its scope id is the machine id. */
export interface MachineScopedSetting<T> extends DefinitionBase<T> {
  readonly scope: 'machine'
}

/** A setting for one session on a machine: its scope id is the session id. */
export interface SessionScopedSetting<T> extends DefinitionBase<T> {
  readonly scope: 'session'
  /**
   * The sessions on `machineId` this setting exists for, read in `tx`. A connecting daemon is
   * sent these and told to drop any other it holds.
   */
  scopesOn(tx: SessionStore, machineId: MachineId): Promise<readonly string[]>
}

export type MachineSettingDefinition<T = unknown> =
  | MachineScopedSetting<T>
  | SessionScopedSetting<T>

/** A value the registry refuses: too large, or not of the setting's shape. */
export class MachineSettingValueError extends Error {
  constructor(
    readonly key: string,
    message: string,
  ) {
    super(`setting '${key}': ${message}`)
    this.name = 'MachineSettingValueError'
  }
}

const encoder = new TextEncoder()

/**
 * The value as it goes on the wire, or a {@link MachineSettingValueError}: not of the setting's
 * schema, or more than {@link MACHINE_SETTING_MAX_VALUE_BYTES} bytes of JSON.
 */
export function checkMachineSettingValue<T>(
  definition: MachineSettingDefinition<T>,
  value: unknown,
): T {
  const parsed = definition.schema.safeParse(value)
  if (!parsed.success) {
    throw new MachineSettingValueError(
      definition.key,
      `the value does not match its schema: ${parsed.error.message}`,
    )
  }
  const text = JSON.stringify(parsed.data ?? null)
  const bytes = encoder.encode(text).byteLength
  if (bytes > MACHINE_SETTING_MAX_VALUE_BYTES) {
    throw new MachineSettingValueError(
      definition.key,
      `the value is ${bytes} bytes of JSON; a setting holds at most ` +
        `${MACHINE_SETTING_MAX_VALUE_BYTES} bytes. Send what the daemon needs to find the rest, ` +
        'not the rest itself.',
    )
  }
  return parsed.data
}

/** The definitions one server knows. */
export class MachineSettingsRegistry {
  private readonly definitions = new Map<string, MachineSettingDefinition>()

  /** Add a definition. Refuses a malformed key and a key defined twice. */
  define<T>(definition: MachineSettingDefinition<T>): MachineSettingDefinition<T> {
    if (
      !MachineSettingKey.safeParse(definition.key).success ||
      !MACHINE_SETTING_KEY_FORM.test(definition.key)
    ) {
      throw new Error(
        `a setting key needs a lower-case name and optional dotted fields, up to 64 characters; '${definition.key}' is not`,
      )
    }
    if (this.definitions.has(definition.key)) {
      throw new Error(`the setting '${definition.key}' is already defined`)
    }
    this.definitions.set(definition.key, definition as MachineSettingDefinition)
    return definition
  }

  /** Remove a definition (tests). */
  forget(key: string): void {
    this.definitions.delete(key)
  }

  get(key: string): MachineSettingDefinition | undefined {
    return this.definitions.get(key)
  }

  /** Every definition of `scope`. */
  ofScope(scope: MachineSettingScope): MachineSettingDefinition[] {
    return [...this.definitions.values()].filter((definition) => definition.scope === scope)
  }
}

/** The registry the server's machine settings service reads. Features define into it. */
export const machineSettingsRegistry = new MachineSettingsRegistry()

/**
 * Define a feature's setting. Call once, at module load of the feature. The value lives on the
 * record the feature owns; after its commit the feature calls `machineSettings.changed`.
 */
export function defineMachineSetting<T>(
  definition: MachineSettingDefinition<T>,
): MachineSettingDefinition<T> {
  return machineSettingsRegistry.define(definition)
}
