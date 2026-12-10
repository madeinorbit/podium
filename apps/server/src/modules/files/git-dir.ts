/** The `.git` rule of a root-addressed save, judged on the server before the command is stored. */
import { machinePathSegments, machinePathSeparator, resolveMachinePath } from '@podium/model'

/** What a root-addressed save into a `.git` folder answers, here and on the daemon. */
export const GIT_DIR_WRITE = 'refusing to write inside .git'

/**
 * A ROOT-ADDRESSED SAVE INTO A `.git` FOLDER (POD-7505), judged on the text.
 *
 * Git takes instructions from there: `.git/config` (`core.fsmonitor` runs a
 * program on the next `git status`, `core.worktree` moves the working tree),
 * `.git/hooks`, and a `.git` file in a subfolder points git at another
 * repository. A save from the app has no business there. The daemon judges the
 * resolved path again (a symlink can hide the segment from this text); this
 * refusal only keeps the request from leaving. Compared as Windows compares
 * names: case-insensitively, cut at an NTFS stream suffix, without trailing
 * dots and spaces, and with the 8.3 short name `GIT~1` on a Windows root.
 */
export function writesIntoGitDir(root: string, path: string): boolean {
  // Every segment, the root's too: a root may itself name `<repo>/.git`. No
  // repository is registered under a folder named `.git`.
  const windows = machinePathSeparator(root) === '\\'
  return machinePathSegments(resolveMachinePath(root, path), root).some((segment) => {
    // A Windows name ends at its first `:` (an NTFS stream: `.git::$DATA` is
    // `.git`, as git's `is_ntfs_dotgit` reads it).
    const cut = windows ? (segment.split(':')[0] ?? '') : segment
    const name = cut.toLowerCase().replace(/[. ]+$/u, '')
    return name === '.git' || (windows && /^git~\d+$/u.test(name))
  })
}
