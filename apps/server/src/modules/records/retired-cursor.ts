import { z } from 'zod'
import { NO_TARGET, type SyncWriteRegistry } from '../sync-write/registry'

// LEGACY(remove-after: 2027-03): acknowledges queued pre-removal cursor edits without storing them; removing this drops old-client outbox draining.
export function registerRetiredCursor(registry: SyncWriteRegistry): void {
  registry.register({
    name: 'records.userReadPosition.edit',
    def: {
      input: z.object({
        id: z.string().max(4096),
        patch: z.record(z.string().max(4096), z.unknown()),
      }),
      action: 'write',
      exposure: ['trpc'],
      conflict: 'n/a',
      visibility: 'personal',
      decision:
        'The stream was removed; acknowledge its old outbox entry without reading or writing a record.',
    },
    target: () => NO_TARGET,
    handle: async () => ({ ok: true }),
  })
}
