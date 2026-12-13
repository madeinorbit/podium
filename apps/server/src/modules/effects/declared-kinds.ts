/**
 * EFFECT KINDS DECLARED OUTSIDE THE STATIC TABLE (POD-8161): a test's own kind.
 *
 * The server's kinds are the static table (`kind-table.ts`); production declares none here. A
 * test that drives the effect machinery with a kind of its own declares it once, at module load,
 * and every process of the test (the api services' create, the feed, the runner) finds it next
 * to the table. Standalone on purpose: the data composition reads the publication without
 * importing every kind's module.
 */
import type { EffectKind } from './kinds'
import type { EffectPublication } from './published-input'

const declared = new Map<string, EffectKind>()

/** Declare a kind of a test's own. One call per kind; a name declared twice throws. */
export function declareEffectKind<In>(kind: EffectKind<In>): void {
  if (declared.has(kind.kind)) throw new Error(`effect kind '${kind.kind}' is declared twice`)
  declared.set(kind.kind, kind as unknown as EffectKind)
}

/** A declared kind by name. */
export function declaredEffectKind(kind: string): EffectKind | undefined {
  return declared.get(kind)
}

/**
 * What the feed publishes of a record's input: the served kinds' rules, then a declared kind's
 * own `publish` (its input whole without one). With nothing declared, the served rules alone.
 */
export function withDeclaredPublication(served: EffectPublication): EffectPublication {
  return {
    get: (kind) => {
      const rule = served.get(kind)
      if (rule !== undefined) return rule
      const own = declared.get(kind)
      if (own === undefined) return undefined
      return own.publish === undefined ? { kind } : { kind, publish: own.publish }
    },
  }
}
