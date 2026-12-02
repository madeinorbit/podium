/** Offline reducer for public startup records. Accepts `log show --style json`,
 * `log stream --style ndjson`, or console text; emits no unrelated log payload. */
interface RecordValue {
  [key: string]: unknown
}
interface ParsedRecord {
  source: 'js' | 'native' | 'clock'
  pid: number | undefined
  value: RecordValue
}

function object(value: unknown): value is RecordValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function number(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}
const round = (value: number) => Math.round(value * 10) / 10

export function summarizeStartup(
  input: string,
  processId?: number,
  requiredMarks: readonly string[] = [],
) {
  const parsed: ParsedRecord[] = []
  let malformed = 0
  const add = (message: string, pid?: number) => {
    const match = /\[podium-startup(-native|-clock)?\] (.*)/.exec(message)
    if (!match || (processId !== undefined && pid !== undefined && pid !== processId)) return
    try {
      const value: unknown = JSON.parse(match[2])
      if (!object(value)) throw new Error('not a record')
      parsed.push({
        source: match[1] === '-native' ? 'native' : match[1] === '-clock' ? 'clock' : 'js',
        pid,
        value,
      })
    } catch {
      malformed += 1
    }
  }
  const addValue = (value: unknown) => {
    if (object(value) && typeof value.eventMessage === 'string')
      add(value.eventMessage, number(value.processID))
  }
  try {
    const value: unknown = JSON.parse(input)
    if (Array.isArray(value)) value.forEach(addValue)
    else addValue(value)
  } catch {
    for (const line of input.split('\n')) {
      try {
        addValue(JSON.parse(line))
      } catch {
        add(line)
      }
    }
  }
  const pids = [
    ...new Set(parsed.flatMap((record) => (record.pid === undefined ? [] : [record.pid]))),
  ]
  if (pids.length > 1)
    throw new Error('Capture contains multiple processes; select --pid before comparing launches.')
  const entries = parsed.filter(
    (record) =>
      record.source === 'js' &&
      (record.value.name === 'js.entry' || record.value.name === 'resume.active'),
  )
  const traces = new Set(
    parsed.flatMap((record) => {
      const entry = record.source === 'js' ? number(record.value.runtimeEntryMs) : undefined
      return entry === undefined ? [] : [entry]
    }),
  )
  if (entries.length > 1 || traces.size > 1)
    throw new Error('Capture contains multiple JS traces; capture one launch or resume at a time.')
  const clock = parsed.find((record) => record.source === 'clock')?.value
  const before = number(clock?.jsBeforeMs)
  const after = number(clock?.jsAfterMs)
  const uptime = number(clock?.nativeUptimeMs)
  const offset =
    before !== undefined && after !== undefined && uptime !== undefined
      ? uptime - (before + after) / 2
      : undefined
  const nativeMarks = parsed.filter(
    (record) =>
      record.source === 'native' &&
      typeof record.value.name === 'string' &&
      number(record.value.uptimeMs) !== undefined,
  )
  const warm = parsed.some(
    (record) =>
      record.source === 'js' &&
      object(record.value.context) &&
      record.value.context.runtime === 'warm-resume',
  )
  const origin = warm
    ? nativeMarks.find((record) => record.value.name === 'native.scene-foreground')
    : (nativeMarks.find((record) => record.value.name === 'native.image-load') ??
      nativeMarks.find((record) => record.value.name === 'native.app-delegate.init'))
  const originMs = number(origin?.value.uptimeMs)
  const entryMs = number(entries[0]?.value.runtimeEntryMs)
  const marks: Record<string, number> = {}
  const nativeThreads: Record<string, 'main' | 'other'> = {}
  for (const { source, value } of parsed) {
    if (typeof value.name !== 'string') continue
    if (source === 'native' && originMs !== undefined) {
      const at = number(value.uptimeMs)
      if (at !== undefined) marks[value.name] = round(at - originMs)
      nativeThreads[value.name] = value.mainThread === true ? 'main' : 'other'
    } else if (source === 'js') {
      const at = number(value.atMs)
      if (at !== undefined)
        marks[value.name] = round(
          at +
            (offset !== undefined && originMs !== undefined && entryMs !== undefined
              ? entryMs + offset - originMs
              : 0),
        )
    }
  }
  const contexts = parsed.filter(
    (record) => record.source === 'js' && record.value.kind === 'context',
  )
  const context: RecordValue = Object.assign(
    {},
    ...contexts.map((record) => (object(record.value.context) ? record.value.context : {})),
  )
  const usable = parsed.find(
    (record) => record.source === 'js' && record.value.kind === 'usable',
  )?.value
  const spans: Record<string, number> = {}
  for (const [name, at] of Object.entries(marks)) {
    if (!name.endsWith('.end')) continue
    const base = name.slice(0, -4)
    const start = marks[`${base}.start`]
    if (start !== undefined) spans[base] = round(at - start)
  }
  const missing = [
    ...(!origin ? ['native origin'] : []),
    ...(offset === undefined ? ['clock alignment'] : []),
    ...(!entries.length ? ['JS entry'] : []),
    ...(!warm && !('expo.module-registration' in spans) ? ['Expo registration span'] : []),
    ...(!('launch.first-frame' in marks) ? ['first frame'] : []),
    ...(!usable ? ['first usable screen'] : []),
    ...requiredMarks
      .filter((name) => !Object.hasOwn(marks, name))
      .map((name) => `required mark: ${name}`),
  ]
  return {
    version: 1,
    complete: missing.length === 0 && malformed === 0,
    missing,
    requiredMarks,
    malformed,
    processId: processId ?? pids[0] ?? null,
    timeOrigin: origin?.value.name ?? 'js.entry',
    clockAlignmentUncertaintyMs:
      before !== undefined && after !== undefined ? round((after - before) / 2) : null,
    context,
    firstFrameMs: marks['launch.first-frame'] ?? null,
    firstUsableMs: marks['launch.first-usable'] ?? null,
    firstUsableScreen: usable?.screen ?? null,
    spansMs: spans,
    marksMs: marks,
    nativeThreads,
  }
}
