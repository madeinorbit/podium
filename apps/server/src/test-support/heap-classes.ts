/**
 * INSTANCES IN THIS PROCESS'S HEAP, BY CONSTRUCTOR NAME (POD-8169, design B of "API without
 * session objects": an api process holds no `Session`, `SessionRegistry`, `DaemonMux` or
 * `ClientMux`).
 *
 * A full collection first, so an object nothing holds any more is not counted; then a heap
 * snapshot in the V8 format, whose object nodes are named by their constructor. Only names and
 * counts are read: no size, no memory figure (operator, 2026-12-09: do not measure memory).
 *
 * Bun before the V8 format answered only its own (JSC) format: there a class's instances are
 * named in `nodeClassNames`, and a name absent from that table has no instance. That fallback
 * answers 1 for a name it finds (an instance, uncounted) and says which format it read.
 */

export interface HeapClasses {
  readonly format: 'v8' | 'jsc'
  /** Instances per name asked; `jsc`: 1 when the name is in the class table at all. */
  readonly instances: Readonly<Record<string, number>>
}

interface V8Snapshot {
  readonly snapshot: {
    readonly meta: {
      readonly node_fields: readonly string[]
      readonly node_types: readonly unknown[]
    }
  }
  readonly nodes: readonly number[]
  readonly strings: readonly string[]
}

interface JscSnapshot {
  readonly nodeClassNames: readonly string[]
}

type HeapRuntime = {
  gc(force: boolean): void
  generateHeapSnapshot(format?: 'v8' | 'jsc'): unknown
}

export function heapClasses(names: readonly string[]): HeapClasses {
  const bun = (globalThis as unknown as { Bun?: HeapRuntime }).Bun
  if (bun === undefined) throw new Error('the heap search needs Bun')
  bun.gc(true)
  const instances = Object.fromEntries(names.map((name) => [name, 0])) as Record<string, number>
  let v8: unknown
  try {
    v8 = bun.generateHeapSnapshot('v8')
  } catch {
    v8 = undefined
  }
  if (typeof v8 === 'string') {
    const snapshot = JSON.parse(v8) as V8Snapshot
    const fields = snapshot.snapshot.meta.node_fields
    const types = snapshot.snapshot.meta.node_types[0] as readonly string[]
    const width = fields.length
    const typeAt = fields.indexOf('type')
    const nameAt = fields.indexOf('name')
    const wanted = new Set(names)
    for (let at = 0; at < snapshot.nodes.length; at += width) {
      if (types[snapshot.nodes[at + typeAt] as number] !== 'object') continue
      const name = snapshot.strings[snapshot.nodes[at + nameAt] as number] as string
      if (wanted.has(name)) instances[name] = (instances[name] ?? 0) + 1
    }
    return { format: 'v8', instances }
  }
  const jsc = bun.generateHeapSnapshot() as JscSnapshot
  const present = new Set(jsc.nodeClassNames)
  for (const name of names) instances[name] = present.has(name) ? 1 : 0
  return { format: 'jsc', instances }
}
