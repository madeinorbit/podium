/**
 * A long tool output on the web (POD-9059): nothing is fetched until the person opens it; the
 * first screen of a 5 MB output costs under 100 kB, and more is read only on scroll. A body not
 * stored yet says "on its way" and is asked for again.
 */

import type { TranscriptOutputBody } from '@podium/model'
import { CHAT_BODY_TOTAL_HEADER } from '@podium/protocol'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LongOutputBody } from './LongOutput'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const URL_OF_BODY = 'https://podium.test/files/chat-body/s1/abc'

function output(bytes: number): Uint8Array {
  const out = new Uint8Array(bytes)
  const encoder = new TextEncoder()
  for (let at = 0, n = 0; at < bytes; n++) {
    const line = encoder.encode(`${n}: some command output\n`)
    out.set(line.subarray(0, Math.min(line.byteLength, bytes - at)), at)
    at += line.byteLength
  }
  return out
}

/** Serves a body by range and counts what it sent. */
function server(body: Uint8Array, pendingFirst = 0) {
  const sent = { bytes: 0, requests: 0 }
  let pending = pendingFirst
  const fetcher = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    sent.requests += 1
    if (pending > 0) {
      pending -= 1
      return Response.json({ state: 'pending' }, { status: 404 })
    }
    const range = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init?.headers).get('range') ?? '')
    const from = range ? Number(range[1]) : 0
    const to = range ? Math.min(body.byteLength - 1, Number(range[2])) : body.byteLength - 1
    const slice = body.subarray(from, to + 1)
    sent.bytes += slice.byteLength
    return new Response(slice.slice(), {
      status: range ? 206 : 200,
      headers: { [CHAT_BODY_TOTAL_HEADER]: String(body.byteLength) },
    })
  }) as typeof fetch
  return { sent, fetcher }
}

const reference = (bytes: number): TranscriptOutputBody => ({
  sha256: 'a'.repeat(64),
  bytes,
  mediaType: 'text/plain; charset=utf-8',
  lines: 200_000,
})

let container: HTMLDivElement
let root: Root
beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.useRealTimers()
})

async function settle(): Promise<void> {
  for (let n = 0; n < 5; n++) await act(async () => await Promise.resolve())
}

function open(): void {
  const button = container.querySelector<HTMLButtonElement>('.long-output-open')
  if (!button) throw new Error('no open button')
  act(() => button.click())
}

describe('LongOutputBody', () => {
  it('fetches nothing before it is opened, under 100 kB for the first screen, more on scroll', async () => {
    const body = output(5 * 1024 * 1024)
    const { sent, fetcher } = server(body)
    act(() =>
      root.render(
        <LongOutputBody
          url={URL_OF_BODY}
          body={reference(body.byteLength)}
          head="0: some command output"
          tail="last line"
          id="out"
          fetcher={fetcher}
        />,
      ),
    )
    await settle()
    expect(sent.requests).toBe(0)
    expect(container.textContent).toContain('Show full output')

    open()
    await settle()
    expect(sent.bytes).toBeGreaterThan(0)
    expect(sent.bytes).toBeLessThan(100_000)
    const region = container.querySelector<HTMLElement>('.long-output-region')
    expect(region?.textContent?.startsWith('0: some command output\n1: ')).toBe(true)
    const firstScreen = sent.bytes

    // Nothing more while the person does not scroll.
    await settle()
    expect(sent.bytes).toBe(firstScreen)

    // A scroll near the end of what is shown reads the next chunk, which follows on exactly.
    act(() => region?.dispatchEvent(new Event('scroll')))
    await settle()
    expect(sent.bytes).toBeGreaterThan(firstScreen)
    expect(sent.bytes).toBeLessThan(200_000)
    const text = region?.textContent ?? ''
    const decoded = new TextDecoder().decode(
      body.subarray(0, new TextEncoder().encode(text).byteLength),
    )
    expect(text).toBe(decoded)
  })

  it('says on its way, asks again, then shows the body', async () => {
    vi.useFakeTimers()
    const body = output(50_000)
    const { sent, fetcher } = server(body, 2)
    act(() =>
      root.render(
        <LongOutputBody
          url={URL_OF_BODY}
          body={reference(body.byteLength)}
          head="0: some command output"
          tail={undefined}
          id="out"
          fetcher={fetcher}
        />,
      ),
    )
    open()
    await settle()
    expect(container.textContent).toContain('on its way')
    // 1 s, then 2 s.
    await act(async () => await vi.advanceTimersByTimeAsync(1000))
    await settle()
    expect(sent.requests).toBe(2)
    expect(container.textContent).toContain('on its way')
    await act(async () => await vi.advanceTimersByTimeAsync(2000))
    await settle()
    expect(sent.requests).toBe(3)
    expect(container.textContent).not.toContain('on its way')
    expect(container.querySelector('.long-output-region')?.textContent).toContain(
      '1: some command output',
    )
  })
})
