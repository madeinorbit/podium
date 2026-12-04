/** The workspace stays in every relative asset/socket URL inside the iframe. */
export function desktopVideoUrl(socketUrl: string, sessionId: string): string {
  const url = new URL(socketUrl)
  const workspace = url.searchParams.get('workspace')
  url.protocol = url.protocol === 'wss:' || url.protocol === 'https:' ? 'https:' : 'http:'
  url.pathname = `/desktop-stream/${workspace ? `workspace/${encodeURIComponent(workspace)}/` : ''}session/${encodeURIComponent(sessionId)}/`
  url.search = ''
  url.hash = ''
  url.username = ''
  url.password = ''
  return url.toString()
}
