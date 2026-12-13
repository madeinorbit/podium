import { UI_STATE_KEYS } from '@podium/client-core/ui-state'

/** A bounded position cursor, never a saved row or status. The principal's
 * existing UI persistence owns it and erases it with the rest of that namespace. */
export interface WorklistViewport {
  readonly version: 1
  readonly sections: readonly {
    readonly key: string
    readonly ids: readonly string[]
  }[]
}
const MAX_ROWS = 40
const MAX_BYTES = 16384

export interface ViewportPreferences {
  getDevicePref(key: string): string | null
  setDevicePref(key: string, value: string | null): void
}

export function worklistViewport(
  sections: WorklistViewport['sections'],
): WorklistViewport | undefined {
  const seen = new Set<string>()
  const result: { key: string; ids: string[] }[] = []
  for (const section of sections) {
    if (result.length === MAX_ROWS || seen.size === MAX_ROWS) break
    if (typeof section.key !== 'string' || section.key.length > 4096) return undefined
    const ids: string[] = []
    for (const id of section.ids) {
      if (typeof id !== 'string' || !id || id.length > 256) return undefined
      if (seen.has(id)) continue
      seen.add(id)
      ids.push(id)
      if (seen.size === MAX_ROWS) break
    }
    if (ids.length) result.push({ key: section.key, ids })
  }
  return seen.size ? { version: 1, sections: result } : undefined
}

export function readWorklistViewport(ui: ViewportPreferences): WorklistViewport | undefined {
  const raw = ui.getDevicePref(UI_STATE_KEYS.worklistViewport)
  if (!raw || raw.length > MAX_BYTES) return undefined
  try {
    const value = JSON.parse(raw)
    if (value?.version !== 1 || !Array.isArray(value.sections) || value.sections.length > MAX_ROWS)
      return undefined
    if (!value.sections.every((section: { ids?: unknown }) => Array.isArray(section?.ids)))
      return undefined
    return worklistViewport(value.sections)
  } catch {
    return undefined
  }
}

export function saveWorklistViewport(
  ui: ViewportPreferences,
  sections: WorklistViewport['sections'],
): void {
  const value = worklistViewport(sections)
  const encoded = value ? JSON.stringify(value) : null
  const raw = encoded && encoded.length <= MAX_BYTES ? encoded : null
  if (ui.getDevicePref(UI_STATE_KEYS.worklistViewport) !== raw)
    ui.setDevicePref(UI_STATE_KEYS.worklistViewport, raw)
}
