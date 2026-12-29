/** What every assistant tool refuses with, and how it quotes a value it does not trust. */

import { CLIENT_REFUSAL, type RefusalCode } from '../../client-refusal'
import { oneLine } from './text'

/** A tool's own refusal. Its words are for the caller, so the endpoint passes them on. */
export class ToolRefusal extends Error {
  get [CLIENT_REFUSAL](): RefusalCode {
    return 'BAD_REQUEST'
  }
}

/**
 * An untrusted value (a repo path, a branch, an id the caller passed) as one
 * JSON string literal that decodes back to exactly the value: a quote cannot
 * close it early, and every control or line-breaking character is escaped, so
 * it can never start a line of its own (POD-6334).
 */
export const literal = (text: string): string => oneLine(JSON.stringify(text))
