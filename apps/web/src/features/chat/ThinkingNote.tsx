import { noThinkingNote } from '@podium/client-core/agent-models'

/**
 * ONE QUIET NOTE AT THE START OF THE CONVERSATION (POD-9063) for a harness
 * whose capability says it records none of the agent's thinking: "Cursor does
 * not record its thinking." It is not a transcript row: it takes no place in
 * the paged list, find never matches it, and it shows only once the reader is
 * at the very start.
 */
export function ThinkingNote({ agentKind }: { agentKind: string | null | undefined }) {
  const note = noThinkingNote(agentKind)
  return note ? (
    <p className="thinking-note" data-testid="thinking-note">
      {note}
    </p>
  ) : null
}
