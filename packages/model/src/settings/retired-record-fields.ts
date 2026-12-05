import { z } from 'zod'
import { Roles } from './preferences'

// LEGACY(remove-after: 2027-02): drop gitWorkflow.mergeStyle and sidebar.groupByRepo from pre-redesign cached/server records; removing this rejects those records.
export function withoutRetiredSettingsFields<S extends z.AnyZodObject>(schema: S) {
  return z.preprocess((value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    const next = { ...value } as Record<string, unknown>
    delete next['gitWorkflow.mergeStyle']
    delete next['sidebar.groupByRepo']
    // LEGACY(remove-after: 2027-03): ignore cached leaves of removed harness roles; removing this rejects older preference records.
    for (const key of Object.keys(next)) {
      const role = /^roles\.([^.]+)\./.exec(key)?.[1]
      if (role !== undefined && !Object.hasOwn(Roles.shape, role)) delete next[key]
    }
    return next
  }, schema)
}
