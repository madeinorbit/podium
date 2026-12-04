/**
 * THE PERSON'S MEMORY PREFERENCE, AS THE SERVER READS IT (POD-7747, person memory
 * design §7.1, §8.3): the one switch and the prompt section's budget.
 *
 * Off: no memory goes into any prompt (`prompt.ts`) and an agent's write is
 * refused (`podium memory write`, POD-7746). Read from the person's composed
 * settings (their own preference rows over the instance's): a preference row is
 * keyed by its LEAF (`memory.enabled`, `memory.budgetTokens`), so the object is
 * read whole from the composed settings, never as one `memory` key. Anything it
 * does not hold (or holds out of range) reads as the default: on, 800 tokens.
 */

import { MemoryPreferences, type UserId } from '@podium/model'

/** What the memory surfaces need of the person's preference. */
export interface MemorySettings {
  readonly enabled: boolean
  readonly budgetTokens: number
}

/** The memory preference as stored, with the defaults filled in. */
export function memorySettingsFrom(stored: unknown): MemorySettings {
  const value = (typeof stored === 'object' && stored !== null ? stored : {}) as Record<
    string,
    unknown
  >
  const fallback = MemoryPreferences.parse({})
  // Field by field, so one bad value never turns a switched-off memory back on.
  const enabled = MemoryPreferences.shape.enabled.safeParse(value.enabled)
  const budget = MemoryPreferences.shape.budgetTokens.safeParse(value.budgetTokens)
  return {
    enabled: enabled.success ? enabled.data : value.enabled !== false && fallback.enabled,
    budgetTokens: budget.success ? budget.data : fallback.budgetTokens,
  }
}

/** Where the preference is read: the store's settings (`store.settings`). */
export interface MemorySettingsSource {
  getSettingsFor(userId: UserId): Promise<{ readonly memory?: unknown }>
}

/** The person's memory switch and budget, from their composed settings. */
export async function memorySettingsOf(
  settings: MemorySettingsSource,
  owner: UserId,
): Promise<MemorySettings> {
  return memorySettingsFrom((await settings.getSettingsFor(owner)).memory)
}
