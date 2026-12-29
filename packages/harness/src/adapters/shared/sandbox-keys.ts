/**
 * THE API KEYS OF A LOGIN FILE THAT HOLDS SEVERAL PROVIDERS (POD-9336), for the harnesses whose
 * `auth.json` maps a provider to one credential (OpenCode, Pi). A key is not renewed, so a second
 * copy cannot break the first; an OAuth entry can, so it never leaves the machine.
 *
 * Names no harness: which entries are keys is the adapter's.
 */
import type { SandboxCopyDeclaration } from '../../manifest.js'

type Entries = Record<string, unknown>

function entriesOf(contents: string): Entries | undefined {
  try {
    const value: unknown = JSON.parse(contents)
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Entries)
      : undefined
  } catch {
    return undefined
  }
}

export function keysOnlyCopy(
  kind: SandboxCopyDeclaration['kind'],
  /** The entry with only the fields a key needs, or `undefined` when it is no key. */
  keyOf: (entry: Record<string, unknown>) => Record<string, unknown> | undefined,
): SandboxCopyDeclaration {
  const key = (entry: unknown) =>
    entry && typeof entry === 'object' && !Array.isArray(entry)
      ? keyOf(entry as Record<string, unknown>)
      : undefined
  return {
    kind,
    project: (contents) => {
      const keys: Entries = {}
      for (const [provider, entry] of Object.entries(entriesOf(contents) ?? {})) {
        const copy = key(entry)
        if (copy) keys[provider] = copy
      }
      return Object.keys(keys).length > 0 ? { contents: JSON.stringify(keys) } : undefined
    },
    isCopy: (contents) => {
      const entries = Object.values(entriesOf(contents) ?? {})
      return entries.length > 0 && entries.every((entry) => key(entry) !== undefined)
    },
    // What was signed in to in the sandbox stays: only a provider's key is replaced by its newer one.
    merge: (current, copy) => {
      const merged: Entries = { ...entriesOf(current) }
      for (const [provider, entry] of Object.entries(entriesOf(copy) ?? {})) {
        if (merged[provider] === undefined || key(merged[provider])) merged[provider] = entry
      }
      return JSON.stringify(merged)
    },
  }
}
