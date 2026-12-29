/**
 * AGENT TEXT AS A BOT MAY READ IT (POD-9318): known secrets and folders outside the project are
 * masked, since what a bot reads goes to the company behind it. Token shapes, private keys, the
 * repository's place on the machine, the user name in a home folder.
 */

import { scrubLogText } from '@podium/logger'
import { withRepoNames } from './repo-names'

export type ShownText = (text: string) => string

const HOME_FOLDER =
  /(?<![\w.~-])(?:\/(?:home|Users)\/|[A-Za-z]:\\{1,2}Users\\{1,2})[^\s/\\:"'`<>()]+/g

/** `repoPaths`: where the workspace's repositories lie; each shows as its name. */
export const shownTextOf = (repoPaths: readonly string[]): ShownText => {
  const paths = [...new Set(repoPaths)]
  return (text) => withRepoNames(scrubLogText(text), paths).replace(HOME_FOLDER, '~')
}

export interface TextPage {
  readonly text: string
  /** Where the next page starts; null at the end. */
  readonly nextOffset: number | null
  readonly totalChars: number
}

/** One page of `text` from `offset`, ended at a line's end when the page holds one. */
export function pageOf(text: string, offset: number, max: number): TextPage {
  const start = Math.min(offset, text.length)
  let end = Math.min(text.length, start + max)
  if (end < text.length) {
    const line = text.lastIndexOf('\n', end - 1)
    if (line >= start) end = line + 1
    // Never half of a character.
    else if (/[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end -= 1
  }
  return {
    text: text.slice(start, end),
    nextOffset: end < text.length ? end : null,
    totalChars: text.length,
  }
}
