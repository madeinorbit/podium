/**
 * WHY THE CHAT STARTS HERE (POD-9195): the one line above the oldest message shown while older
 * ones are missing. It takes the thinking note's place and look, and wraps: a phone-wide pane
 * shows the whole sentence. The words are `olderMessagesNote`'s, the same on the phone.
 */
export function OlderMessagesNote({ note }: { note: string | null | undefined }) {
  return note ? (
    <p className="thinking-note is-wrapping" data-testid="older-messages-note" role="status">
      {note}
    </p>
  ) : null
}
