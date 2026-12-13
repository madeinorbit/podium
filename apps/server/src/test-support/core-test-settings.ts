/**
 * The workspace's deployment settings in one Core process (POD-8387): a write through this
 * process's settings repository, as a Settings save does, and the values its readers resolve.
 * A test writes through one process and reads through another, so a value held between
 * operations would show as the old answer.
 */
import type { PodiumSettings } from '@podium/runtime'
import type { SessionStore } from '../store'

export type CoreSettingsOp =
  /** Write deployment values through this process's settings repository. */
  | { op: 'write'; deployment: Partial<PodiumSettings['deployment']> }
  /** The values this process's readers resolve now, with the layer that answered. */
  | { op: 'read' }

export interface CoreSettingsRead {
  readonly updateChannel: { value: unknown; source: string }
  readonly authOpenMode: { value: unknown; source: string }
}

export function coreTestSettings(store: SessionStore) {
  return async (command: CoreSettingsOp): Promise<CoreSettingsRead | null> => {
    if (command.op === 'write') {
      await store.settings.updateDeployment(command.deployment)
      return null
    }
    const answer = async (key: 'updateChannel' | 'authOpenMode') => {
      const { value, source } = await store.settings.resolve(key)
      return { value, source }
    }
    return {
      updateChannel: await answer('updateChannel'),
      authOpenMode: await answer('authOpenMode'),
    }
  }
}
