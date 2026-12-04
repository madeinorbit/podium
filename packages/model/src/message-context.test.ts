import { describe, expect, it } from 'vitest'
import {
  containsMessageContextMarker,
  MESSAGE_CONTEXT_CLOSE,
  MESSAGE_CONTEXT_OPEN,
  splitMessageContext,
  wrapWithMessageContext,
} from './message-context'

describe('message context markers (POD-7777)', () => {
  it('wraps as marker, context, marker, blank line, typed text, and reads it back', () => {
    const typed = wrapWithMessageContext('line one\nline two', 'the body\n  indented')
    expect(typed).toBe(
      `${MESSAGE_CONTEXT_OPEN}\nline one\nline two\n${MESSAGE_CONTEXT_CLOSE}\n\nthe body\n  indented`,
    )
    expect(splitMessageContext(typed)).toEqual({
      context: 'line one\nline two',
      body: 'the body\n  indented',
    })
  })

  it('tolerates CRLF and a missing or doubled blank line, as a harness may record them', () => {
    expect(
      splitMessageContext(`${MESSAGE_CONTEXT_OPEN}\r\nctx\r\n${MESSAGE_CONTEXT_CLOSE}\r\nbody`),
    ).toEqual({ context: 'ctx', body: 'body' })
    expect(
      splitMessageContext(`${MESSAGE_CONTEXT_OPEN}\nctx\n${MESSAGE_CONTEXT_CLOSE}\n\n\nbody`),
    ).toEqual({ context: 'ctx', body: 'body' })
  })

  it('reads no block from text that does not open with one, or never closes it', () => {
    expect(splitMessageContext('hello')).toBeNull()
    expect(
      splitMessageContext(`hello\n${MESSAGE_CONTEXT_OPEN}\nx\n${MESSAGE_CONTEXT_CLOSE}`),
    ).toBeNull()
    expect(splitMessageContext(`${MESSAGE_CONTEXT_OPEN}\nnever closed`)).toBeNull()
    expect(
      splitMessageContext(`${MESSAGE_CONTEXT_OPEN} same line\n${MESSAGE_CONTEXT_CLOSE}`),
    ).toBeNull()
  })

  it('finds a marker line anywhere in a text, surrounding blanks ignored', () => {
    expect(containsMessageContextMarker(`a\n  ${MESSAGE_CONTEXT_CLOSE}  \nb`)).toBe(true)
    expect(containsMessageContextMarker(`a ${MESSAGE_CONTEXT_OPEN} b`)).toBe(false)
  })
})
