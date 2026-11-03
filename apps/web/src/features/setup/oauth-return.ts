/**
 * An assistant's OAuth sign-in (POD-6318) sends a signed-out browser here with
 * `?returnTo=/oauth/interaction/<uid>`; after a fresh login the browser goes
 * back to that interaction on the server. Only that exact path shape is
 * honoured, so the parameter cannot redirect anywhere else.
 */
export function oauthReturnPath(search: string): string | undefined {
  const value = new URLSearchParams(search).get('returnTo')
  return value && /^\/oauth\/interaction\/[A-Za-z0-9_-]{1,128}$/.test(value) ? value : undefined
}
