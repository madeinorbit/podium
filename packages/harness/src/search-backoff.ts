/**
 * WHEN A MISSING SESSION FILE IS SEARCHED FOR IN EVERY FOLDER (POD-9290).
 *
 * A harness files a session under the folder it was started in, and a session can move, so a file
 * that is not where the session's folder puts it is searched for in all of them: one or more file
 * operations for each folder there is, hundreds on a machine in use. A file can also be gone for
 * good (Claude Code deletes one after 30 days). A caller that looks on a clock therefore checks
 * the expected place at every look and searches only at some: after 0, 1, 2, 4, 8 and 16 looks
 * without a file, then every 32.
 */
export function searchIsDue(looks: number): boolean {
  return looks % 32 === 0 || (looks < 32 && (looks & (looks - 1)) === 0)
}
