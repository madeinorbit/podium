/**
 * SETTINGS HELD BY THE DAEMON (POD-7689; POD-7667 design section 3; ADR 15 D1, D4).
 *
 * A setting is configuration for a machine, such as "hibernate after 30 idle minutes": one
 * whole value for one scope (the machine, or one session on it) and one key (the feature).
 * The server raises its revision on every change and sends the whole value; the daemon stores
 * it in its own database before it acts, acts on it with the link up or down, and reports the
 * revision it has acted on. Only the newest revision counts. A setting carries no secret.
 *
 * Feature code never builds these frames. The server calls `machineSettings.changed` after its
 * commit; the daemon's feature registers a handler for its key or reads the current value.
 *
 *   server                                     daemon
 *   machineSettingSet (whole value)     ──►    stored, then applied
 *   machineSettingDrop                  ──►    the scope is gone: row removed
 *                                       ◄──    machineSettingsHeld (full list after every
 *                                              connect; the changed entry after every apply)
 *   machineSettingsConfirm              ──►    what the server has stored
 *
 * There is no queue on either side: the daemon's table is the truth, and the full list it sends
 * after every connect is how the server finds what it has to send again.
 */

import { boundedArray, WIRE_FRAME_LIST_MAX } from '@podium/model'
import { z } from 'zod'

/** A daemon that offers this stores settings and reports them. The server sends settings
 *  frames only to a daemon whose link accepted it. */
export const MACHINE_SETTINGS_CAPABILITY = 'machine.settings.v1' as const

/** The largest value, in bytes of its JSON text, the server registry accepts. */
export const MACHINE_SETTING_MAX_VALUE_BYTES = 64 * 1024

/** The daemon's reason for a key it has no handler for. */
export const MACHINE_SETTING_UNKNOWN_KEY = 'unknown-key' as const

/** A machine, or one session on a machine. */
export const MachineSettingScope = z.enum(['machine', 'session'])
export type MachineSettingScope = z.infer<typeof MachineSettingScope>

/** The form of a key the server registry accepts: a lower-case name or a namespaced setting. The wire
 *  itself takes any short key, so a daemon can refuse one it does not know as `unknown-key`. */
export const MACHINE_SETTING_KEY_FORM = /^[a-z][a-z0-9-]*(?:\.[a-z][a-zA-Z0-9]*)*$/

/** The feature a setting belongs to, for example `hibernation`. */
export const MachineSettingKey = z.string().min(1).max(64)
export type MachineSettingKey = z.infer<typeof MachineSettingKey>

/** A revision the server raised; the first revision of a value is 1 or more. */
const Revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
/** An acted-on revision; 0 while the daemon has acted on none. */
const ActedOnRevision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)

/** What the daemon made of a revision: done, or refused with a reason. */
export const MachineSettingOutcome = z.enum(['done', 'refused'])
export type MachineSettingOutcome = z.infer<typeof MachineSettingOutcome>

/** Server → daemon: the whole value of one setting at one revision. */
export const MachineSettingSetMessage = z.object({
  type: z.literal('machineSettingSet'),
  scope: MachineSettingScope,
  /** The machine id, or the session id. */
  scopeId: z.string().min(1),
  key: MachineSettingKey,
  revision: Revision,
  /** The whole value, as the feature defines it. Never merged with an earlier one. */
  value: z.unknown(),
})
export type MachineSettingSetMessage = z.infer<typeof MachineSettingSetMessage>

/** Server → daemon: this setting no longer exists (its scope is gone). */
export const MachineSettingDropMessage = z.object({
  type: z.literal('machineSettingDrop'),
  scope: MachineSettingScope,
  scopeId: z.string().min(1),
  key: MachineSettingKey,
})
export type MachineSettingDropMessage = z.infer<typeof MachineSettingDropMessage>

/** One setting's acted-on revision, as the server has stored it. */
export const MachineSettingConfirmation = z.object({
  scope: MachineSettingScope,
  scopeId: z.string().min(1),
  key: MachineSettingKey,
  actedOnRevision: ActedOnRevision,
})
export type MachineSettingConfirmation = z.infer<typeof MachineSettingConfirmation>

/** Server → daemon: the acted-on revisions the server has stored, in answer to a held list. */
export const MachineSettingsConfirmMessage = z.object({
  type: z.literal('machineSettingsConfirm'),
  settings: boundedArray(MachineSettingConfirmation, WIRE_FRAME_LIST_MAX),
})
export type MachineSettingsConfirmMessage = z.infer<typeof MachineSettingsConfirmMessage>

/** One setting the daemon holds. */
export const MachineSettingHeld = z.object({
  scope: MachineSettingScope,
  scopeId: z.string().min(1),
  key: MachineSettingKey,
  /** The newest revision the daemon has stored. */
  revision: Revision,
  /** The newest revision the daemon has finished acting on; 0 when none. */
  actedOnRevision: ActedOnRevision,
  /** The outcome of `actedOnRevision`; absent while it is 0. */
  outcome: MachineSettingOutcome.optional(),
  /** Why it was refused. */
  reason: z.string().max(1000).optional(),
})
export type MachineSettingHeld = z.infer<typeof MachineSettingHeld>

/**
 * Daemon → server: settings the daemon holds. `complete` is true for the full list it sends
 * after every connect, which is the one the server compares against its own (what is missing
 * from a complete list is sent again); false for the one changed entry it sends after an
 * apply.
 */
export const MachineSettingsHeldMessage = z.object({
  type: z.literal('machineSettingsHeld'),
  complete: z.boolean(),
  settings: boundedArray(MachineSettingHeld, WIRE_FRAME_LIST_MAX),
})
export type MachineSettingsHeldMessage = z.infer<typeof MachineSettingsHeldMessage>
