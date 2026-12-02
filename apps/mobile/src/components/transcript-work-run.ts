export interface ExpandedWorkRun {
  key: string
  index: number
  ids: readonly string[]
}

export interface WorkRunChild {
  kind: 'work-run-child'
  key: string
  id: string
  runKey: string
  sourceIndex: number
  ordinal: number
  first: boolean
  last: boolean
}

const childPrefix = 'work-run-child:'
export const workRunChildKey = (id: string) => `${childPrefix}${id}`
export const workRunChildId = (key: string) =>
  key.startsWith(childPrefix) ? key.slice(childPrefix.length) : undefined

export function isWorkRunChild(entry: unknown): entry is WorkRunChild {
  return typeof entry === 'object' && entry !== null && 'runKey' in entry
}

/** Disclosure changes the viewport's slots, never source rows or Find order.
 * Only IDs are projected. The viewport alone decides which children to shape
 * and mount, using its existing variable-height cells and scroll authority. */
export function projectWorkRunRows<Row>(
  rows: readonly Row[],
  expanded: readonly ExpandedWorkRun[],
) {
  const runs = [...expanded].filter((run) => run.ids.length > 0).sort((a, b) => a.index - b.index)
  const sourcePositions = new Map<number, number>()
  const childPositions = new Map<string, number>()
  const childKeyPositions = new Map<string, number>()
  const expandedKeys = new Set(runs.map((run) => run.key))
  const data: (Row | WorkRunChild)[] = []
  let start = 0
  for (const run of runs) {
    for (let at = start; at <= run.index; at++) data.push(rows[at]!)
    sourcePositions.set(run.index, data.length - 1)
    for (let ordinal = 0; ordinal < run.ids.length; ordinal++) {
      const id = run.ids[ordinal]!
      childPositions.set(id, data.length)
      childKeyPositions.set(workRunChildKey(id), data.length)
      data.push({
        kind: 'work-run-child',
        key: workRunChildKey(id),
        id,
        runKey: run.key,
        sourceIndex: run.index,
        ordinal,
        first: ordinal === 0,
        last: ordinal === run.ids.length - 1,
      })
    }
    start = run.index + 1
  }
  if (runs.length) for (let at = start; at < rows.length; at++) data.push(rows[at]!)
  const viewIndex = (sourceIndex: number): number => {
    let offset = 0
    for (const run of runs) {
      if (run.index >= sourceIndex) break
      offset += run.ids.length
    }
    return sourceIndex + offset
  }
  const sourceIndex = (viewIndex: number): number => {
    let offset = 0
    for (const run of runs) {
      const header = sourcePositions.get(run.index)!
      if (viewIndex <= header) break
      if (viewIndex <= header + run.ids.length) return run.index
      offset += run.ids.length
    }
    return viewIndex - offset
  }
  return {
    data: runs.length ? data : rows,
    expandedKeys,
    viewIndex,
    sourceIndex,
    childIndex: (id: string) => childPositions.get(id),
    childKeyIndex: (key: string) => childKeyPositions.get(key),
  }
}
