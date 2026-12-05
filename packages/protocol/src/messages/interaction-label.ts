/** Compatibility at serialization boundaries; domain attribution uses `agent`. */
// LEGACY(remove-after: 2027-03): emits the pre-removal answeredBy label so older daemons/servers parse it; switch emission to agent once every supported daemon accepts it.
export function interactionLabelForWire(value: 'policy' | 'agent' | 'human'): string {
  return value === 'agent' ? 'superagent' : value
}

/** Shared by browser and daemon JSON encoders. */
export function interactionWireReplacer(key: string, value: unknown): unknown {
  return key === 'answeredBy' && value === 'agent' ? interactionLabelForWire(value) : value
}
