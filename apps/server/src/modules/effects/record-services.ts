import type { ApiEffects } from '../../api-services'
import type { SyncWriteEntry } from '../sync-write/entry'

/**
 * What a route that asks for an effect record as its caller writes and waits through (POD-8161):
 * the sync entry point, and the record read back from its row. The api services in any process,
 * or the same members of the machine process's modules.
 */
export interface RecordServices {
  readonly syncWrite: Pick<SyncWriteEntry, 'submitDetailed'>
  readonly effects: Pick<ApiEffects, 'awaitSettled'>
}
