/**
 * Canonical identity for a git remote, so two clones of the same repo on different
 * machines compare equal. Host is lowercased (DNS is case-insensitive); the path is
 * left as-is (case-sensitive on most forges). `.git` suffix, trailing slash, scheme,
 * userinfo, and port are all stripped. Non-URL input is returned trimmed (so a
 * remote-less repo still only matches itself).
 *
 * THE canonical home (#194, POD-299): moved here from @podium/runtime/git.ts so
 * browser-safe consumers (client-core's viewmodels, shared with the mobile app)
 * can import it directly instead of hand-copying it. That file kept a re-export
 * shim for a while; POD-299 DELETED it, so this is the only definition.
 */
export function normalizeOriginUrl(raw: string | undefined): string {
  if (!raw) return ''
  let s = raw.trim()
  if (!s) return ''
  // scp-style: git@host:path  ->  host/path
  const scp = s.match(/^[^/@]+@([^:/]+):(.+)$/)
  if (scp) {
    s = `${scp[1]}/${scp[2]}`
  } else {
    const m = s.match(/^[a-z][a-z0-9+.-]*:\/\/(.+)$/i)
    if (m?.[1])
      s = m[1].replace(/^[^/@]+@/, '') // drop scheme + userinfo
    else return s.replace(/\.git$/, '').replace(/\/+$/, '') // not a recognizable URL
  }
  // s is now host[:port]/path
  s = s.replace(/\/+$/, '').replace(/\.git$/, '')
  const slash = s.indexOf('/')
  if (slash === -1) return s.toLowerCase()
  const host = s.slice(0, slash).replace(/:\d+$/, '').toLowerCase()
  const path = s.slice(slash + 1).replace(/\.git$/, '')
  return `${host}/${path}`
}

/**
 * The repository's OWN name: the last segment of its normalized origin
 * (`host/owner/repo` → `repo`). A clone's folder is not its identity — a backup
 * clone at ~/bak_podium of .../podium.git is still "podium" — so display surfaces
 * name a repo by its origin and keep the path as the disambiguator.
 *
 * Null when the origin yields no repo segment (absent, or a bare host with no
 * path): the caller falls back to the folder name, which is all we know then.
 */
export function repoNameFromOrigin(originUrl: string | undefined): string | null {
  const normalized = normalizeOriginUrl(originUrl)
  // No '/' means no path segment — a bare host, or unparseable junk returned
  // as-is. Neither names a repo.
  const slash = normalized.indexOf('/')
  if (slash === -1) return null
  return (
    normalized
      .slice(slash + 1)
      .split('/')
      .filter(Boolean)
      .pop() ?? null
  )
}

/** Whether a git address is a folder: only the computer that has the folder can reach it. */
export function isFolderOrigin(raw: string | null | undefined): boolean {
  const text = raw?.trim() ?? ''
  return /^(?:file:|[/~]|\.{1,2}(?:[\\/]|$)|[A-Za-z]:[\\/]|\\\\)/i.test(text)
}

/** Hosts that answer ssh under a name of their own; https lives at the plain one. */
const SSH_ONLY_HOSTS: Readonly<Record<string, string>> = {
  'ssh.github.com': 'github.com',
  'altssh.gitlab.com': 'gitlab.com',
  'altssh.bitbucket.org': 'bitbucket.org',
}

/**
 * The https address of a git remote (POD-9341): what a machine without an ssh key clones from.
 * `git@host:owner/name.git`, `ssh://git@host[:port]/owner/name.git` and `git://host/…` become
 * `https://host/owner/name.git`; an ssh port is not an https port, so it goes. An http(s) address
 * keeps its host and port, loses any user part and becomes https. `undefined` for an address with
 * no network host (a path, a `file:` address): there is no https form.
 */
export function httpsOriginUrl(raw: string): string | undefined {
  const text = raw.trim()
  const address = (host: string, path: string): string | undefined => {
    const clean = path.replace(/^\/+/, '')
    if (host === '' || clean === '') return undefined
    const lower = host.toLowerCase()
    return `https://${SSH_ONLY_HOSTS[lower] ?? lower}/${clean}`
  }
  const full = text.match(/^([a-z][a-z0-9+.-]*):\/\/(?:[^/@]*@)?([^/:?#]+)(:\d+)?(\/[^?#]*)?$/i)
  if (full) {
    const scheme = (full[1] ?? '').toLowerCase()
    const host = full[2] ?? ''
    const path = full[4] ?? ''
    if (scheme === 'https') return address(`${host}${full[3] ?? ''}`, path)
    if (['http', 'ssh', 'git', 'git+ssh', 'ssh+git'].includes(scheme)) return address(host, path)
    return undefined
  }
  if (text.includes('://')) return undefined
  // scp-like `[user@]host:path`. A one-letter host is a Windows drive.
  const scp = text.match(/^(?:[^@/:\s]+@)?([A-Za-z0-9][A-Za-z0-9.-]+):(?!\\)(.+)$/)
  return scp ? address(scp[1] ?? '', scp[2] ?? '') : undefined
}
