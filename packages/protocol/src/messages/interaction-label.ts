/** Compatibility at serialization boundaries; domain attribution uses `agent`. */
// LEGACY(remove-after: 2027-03): emits the pre-removal answeredBy label so older daemons/servers parse it; switch emission to agent once every supported daemon accepts it.
export function interactionLabelForWire(value: 'policy' | 'agent' | 'human'): string {
  return value === 'agent' ? 'superagent' : value
}

/** Shared by browser and daemon JSON encoders. */
export function interactionWireReplacer(this: unknown, key: string, value: unknown): unknown {
  if (key !== 'answeredBy' || value !== 'agent' || !this || typeof this !== 'object') return value
  const parent = this as Record<string, unknown>
  const answerEvent =
    parent.ev === 'answered' && typeof parent.id === 'string' && typeof parent.at === 'string'
  const interaction =
    typeof parent.askedAt === 'string' &&
    typeof parent.sessionId === 'string' &&
    typeof parent.kind === 'string'
  return answerEvent || interaction ? interactionLabelForWire(value) : value
}

/** Use only at a JSON response boundary; callers continue to use parsed domain types. */
export function interactionsForWire<T>(value: T): T {
  return JSON.parse(JSON.stringify(value, interactionWireReplacer)) as T
}
