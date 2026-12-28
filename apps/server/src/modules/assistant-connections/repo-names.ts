/**
 * How an assistant connection names a repository: by its name, never by its
 * absolute path (POD-6348). The path carries the home directory and the user
 * name, and what an assistant reads goes to its vendor; the name alone
 * identifies the repo among the ones registered in Podium.
 *
 * A repo's name is its directory name. When two registered repos share one,
 * each is named by the shortest run of trailing path segments no other repo
 * ends with ("work/tempconv", "trial/tempconv"), so every name stays unique
 * and none is absolute.
 */

const segmentsOf = (path: string): string[] =>
  path.split(/[/\\]+/).filter((segment) => segment !== '')

/** The repo's directory name: the last segment of its path. */
export const repoBaseName = (path: string): string => segmentsOf(path).pop() || path

/** Every path's name among `paths` (the repos registered in Podium). */
export function repoNames(paths: readonly string[]): Map<string, string> {
  const split = [...new Set(paths)].map((path) => ({ path, segments: segmentsOf(path) }))
  const suffix = (segments: string[], k: number) => segments.slice(-k).join('/')
  const names = new Map<string, string>()
  for (const { path, segments } of split) {
    let k = 1
    while (
      k < segments.length &&
      split.some(
        (other) => other.path !== path && suffix(other.segments, k) === suffix(segments, k),
      )
    ) {
      k += 1
    }
    names.set(path, suffix(segments, k) || path)
  }
  return names
}

/** One path's name among `paths`; its directory name when it is not among them. */
export const repoNameAmong = (path: string, paths: readonly string[]): string =>
  repoNames(paths.includes(path) ? paths : [...paths, path]).get(path) ?? repoBaseName(path)

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * `text` with every registered repo path replaced by its name, longest path
 * first so a repo nested in another keeps its own name. Only a whole path
 * counts: not one inside a longer word or URL, and a path inside the repo (a
 * worktree under it) keeps its rest ("tempconv/.worktrees/x"). A backstop for
 * error text that Podium's services write for people and echo a path in.
 */
export function withRepoNames(text: string, paths: readonly string[]): string {
  const names = repoNames(paths)
  let out = text
  for (const path of [...names.keys()].sort((a, b) => b.length - a.length)) {
    const bare = path.replace(/[/\\]+$/, '')
    if (bare === '') continue
    const whole = new RegExp(`(?<![\\w.~/\\\\-])${escaped(bare)}(?![\\w.~-])`, 'g')
    out = out.replace(whole, () => names.get(path) ?? repoBaseName(path))
  }
  return out
}
