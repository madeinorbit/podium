/** Required input samples shared by the process fixture and its private command registry. */
import type { ApiAloneFixtures } from './api-alone-inputs'

export interface ZodLike {
  readonly _def: {
    readonly typeName?: string
    readonly [key: string]: unknown
  }
  readonly shape?: Record<string, ZodLike>
}

export const OPTIONAL = Symbol('optional')

/**
 * A sample value of a zod (v3) schema: required keys only; a string key that names a fixture
 * (`sessionId`, `machineId`, `workspaceId`) gets the fixture.
 */
export function sampleOf(schema: ZodLike, fixtures: ApiAloneFixtures, key = ''): unknown {
  const def = schema._def
  const inner = (name: string) => def[name] as ZodLike
  switch (def.typeName) {
    case 'ZodObject': {
      const shape = (def.shape as () => Record<string, ZodLike>)()
      const out: Record<string, unknown> = {}
      for (const [field, value] of Object.entries(shape)) {
        const sample = sampleOf(value, fixtures, field)
        if (sample !== OPTIONAL) out[field] = sample
      }
      return out
    }
    case 'ZodOptional':
    case 'ZodDefault':
      return OPTIONAL
    case 'ZodNullable':
      return sampleOf(inner('innerType'), fixtures, key)
    case 'ZodEffects':
      return sampleOf(inner('schema'), fixtures, key)
    case 'ZodBranded':
    case 'ZodReadonly':
      return sampleOf(inner(def.typeName === 'ZodBranded' ? 'type' : 'innerType'), fixtures, key)
    case 'ZodPipeline':
      return sampleOf(inner('in'), fixtures, key)
    case 'ZodLazy':
      return sampleOf((def.getter as () => ZodLike)(), fixtures, key)
    case 'ZodString':
      if (key in fixtures) return fixtures[key as keyof ApiAloneFixtures]
      return 'x'
    case 'ZodNumber':
      return 0
    case 'ZodBoolean':
      return false
    case 'ZodLiteral':
      return def.value
    case 'ZodEnum':
      return (def.values as readonly unknown[])[0]
    case 'ZodNativeEnum':
      return Object.values(def.values as Record<string, unknown>)[0]
    case 'ZodArray':
      return []
    case 'ZodRecord':
    case 'ZodMap':
      return {}
    case 'ZodUnion':
    case 'ZodDiscriminatedUnion': {
      const options = def.options as readonly ZodLike[] | Map<unknown, ZodLike>
      const first = Array.isArray(options)
        ? options[0]
        : [...(options as Map<unknown, ZodLike>).values()][0]
      return first ? sampleOf(first, fixtures, key) : undefined
    }
    case 'ZodIntersection': {
      const left = sampleOf(inner('left'), fixtures, key)
      const right = sampleOf(inner('right'), fixtures, key)
      return { ...(left as object), ...(right as object) }
    }
    case 'ZodTuple':
      return (def.items as readonly ZodLike[]).map((item) => sampleOf(item, fixtures))
    default:
      return undefined
  }
}
