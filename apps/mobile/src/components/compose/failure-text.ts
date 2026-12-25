/** What a failed request says to a person: a browser's own network words
 *  ("Load failed", "Failed to fetch") name nothing they can act on. */
export function failureText(cause: unknown): string {
  const message = (cause instanceof Error ? cause.message : String(cause)).trim()
  if (!message || /failed to fetch|load failed|network ?(error|request failed)/i.test(message))
    return 'The server did not answer. Check the connection and try again.'
  return /[.!?…]$/.test(message) ? message : `${message}.`
}
