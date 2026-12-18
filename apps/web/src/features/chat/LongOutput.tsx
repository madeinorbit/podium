// biome-ignore-all lint/a11y/noNoninteractiveTabindex: independent scroll regions need focus for arrow and page scrolling.
/**
 * A LONG TOOL OUTPUT (POD-9059): its first and last lines from the item, and the whole text,
 * read by range from the server only once the person asks for it.
 *
 * The full view is a scroll region of a fixed height, so opening it moves nothing around it and
 * the reading place in the chat stays where it was. It reads the body a chunk at a time
 * (`LONG_OUTPUT_CHUNK_BYTES`, cut at whole lines): the first chunk when it opens, the next when
 * the person scrolls near the end of what is there. At most {@link WINDOW_CHUNKS} chunks are in
 * the page; earlier ones leave a spacer of their height and are read again when scrolled back to.
 * A body not stored yet is "on its way" and asked for again while the view is open (1, 2, 4 …
 * 30 s); it answers from the server alone, so it opens with the machine off.
 */
import { useHttpOrigin } from '@podium/client-core/react'
import {
  type BodyRead,
  chunkReadLength,
  decodeChunk,
  LONG_OUTPUT_CHUNK_BYTES,
  longOutputFacts,
  longOutputUrl,
  pendingRetryMs,
  readBody,
} from '@podium/client-core/values'
import { storedBodyBytes, type TranscriptOutputBody } from '@podium/model/browser'
import { ArrowDownToLine, ChevronRight, Download, Info } from 'lucide-react'
import type { JSX } from 'react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { workspaceFetch } from '@/lib/workspace-request'
import { ExecutionCopyButtonAsync } from './LongOutputCopy'

/** Chunks kept in the page at once. */
export const WINDOW_CHUNKS = 24
/** How close to the end of what is shown a scroll reads the next chunk, in pixels. */
const NEAR_PX = 600

interface Chunk {
  readonly start: number
  readonly text: string
  readonly next: number | undefined
}

type Status = 'idle' | 'loading' | 'pending' | 'lost' | 'failed'

export function LongOutput({
  sessionId,
  ...rest
}: {
  sessionId: string
  body: TranscriptOutputBody
  head: string
  tail: string | undefined
  id: string
}): JSX.Element {
  const httpOrigin = useHttpOrigin()
  const origin = httpOrigin || (typeof window === 'undefined' ? '' : window.location.origin)
  return (
    <LongOutputBody
      url={longOutputUrl(origin, sessionId, rest.body.sha256)}
      fetcher={workspaceFetch}
      {...rest}
    />
  )
}

/** The view, given where its body is read from and how (tests count what is read). */
export function LongOutputBody({
  url,
  body,
  head,
  tail,
  id,
  fetcher,
}: {
  url: string
  body: TranscriptOutputBody
  head: string
  tail: string | undefined
  id: string
  fetcher: typeof fetch
}): JSX.Element {
  const [full, setFull] = useState(false)
  const facts = longOutputFacts(body)
  const name = `output-${body.sha256.slice(0, 12)}.txt`
  const wholeText = useCallback(async (): Promise<string> => {
    const read = await readBody(fetcher, url)
    if (read.state !== 'bytes') throw new Error(read.state)
    return new TextDecoder().decode(read.bytes)
  }, [fetcher, url])
  const download = async (): Promise<void> => {
    const read = await readBody(fetcher, url)
    if (read.state !== 'bytes') return
    const blob = new Blob([read.bytes], { type: body.mediaType })
    const href = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = href
    anchor.download = name
    anchor.click()
    setTimeout(() => URL.revokeObjectURL(href), 60_000)
  }
  return (
    <div className="long-output" data-long-output={body.sha256}>
      {full ? (
        <LongOutputScroller url={url} body={body} id={id} fetcher={fetcher} />
      ) : (
        <div className="long-output-preview" id={id} tabIndex={0}>
          <pre className="execution-output-text tool-result-full long-output-head">{head}</pre>
          <button
            type="button"
            data-pressable
            className="execution-more long-output-open"
            aria-controls={id}
            onClick={() => setFull(true)}
          >
            <span>
              {facts.lines}, {facts.size}
              {facts.leftOut ? ` (${facts.leftOut})` : ''}
            </span>
            <span>
              Show full output
              <ChevronRight size={11} aria-hidden="true" />
            </span>
          </button>
          {tail ? (
            <pre className="execution-output-text tool-result-full long-output-tail">{tail}</pre>
          ) : null}
        </div>
      )}
      <div className="long-output-actions">
        <ExecutionCopyButtonAsync read={wholeText} label="Copy all output" />
        <button
          type="button"
          data-pressable
          className="execution-action"
          aria-label="Download output"
          title="Download output"
          onClick={() => {
            void download()
          }}
        >
          <Download size={12} aria-hidden="true" />
          <span>Download</span>
        </button>
      </div>
    </div>
  )
}

/** The full text, read a chunk at a time as the person scrolls. */
export function LongOutputScroller({
  url,
  body,
  id,
  fetcher,
}: {
  url: string
  body: TranscriptOutputBody
  id: string
  fetcher: typeof fetch
}): JSX.Element {
  const total = storedBodyBytes(body)
  const [chunks, setChunks] = useState<readonly Chunk[]>([])
  /** Starts of the chunks above the window, nearest last, with their heights. */
  const [above, setAbove] = useState<readonly { start: number; height: number }[]>([])
  const [status, setStatus] = useState<Status>('idle')
  const [attempt, setAttempt] = useState(0)
  const region = useRef<HTMLDivElement>(null)
  const busy = useRef(false)
  const alive = useRef(true)
  useEffect(
    () => () => {
      alive.current = false
    },
    [],
  )

  const read = useCallback(
    async (start: number, aligned: boolean): Promise<BodyRead & { chunk?: Chunk }> => {
      const length = chunkReadLength(start, total, { aligned })
      const answer = await readBody(fetcher, url, { offset: start, length })
      if (answer.state !== 'bytes') return answer
      const decoded = decodeChunk(answer.bytes, start, total, { aligned })
      return {
        ...answer,
        chunk: { start: decoded.from, text: decoded.text, next: decoded.next },
      }
    },
    [fetcher, url, total],
  )

  /** Read one chunk and place it; the rest of the view follows from the chunks. */
  const load = useCallback(
    async (start: number, place: 'first' | 'below' | 'above' | 'end'): Promise<void> => {
      if (busy.current) return
      busy.current = true
      setStatus('loading')
      try {
        const answer = await read(start, place !== 'end')
        if (!alive.current) return
        if (answer.state === 'pending') {
          setStatus('pending')
          return
        }
        if (answer.state === 'lost' || answer.state === 'failed') {
          setStatus(answer.state)
          return
        }
        const chunk = answer.chunk
        if (!chunk) return
        setStatus('idle')
        setAttempt(0)
        if (place === 'first' || place === 'end') {
          setChunks([chunk])
          setAbove(place === 'end' && chunk.start > 0 ? [{ start: 0, height: 0 }] : [])
          return
        }
        if (place === 'below') {
          setChunks((now) => {
            const grown = [...now, chunk]
            if (grown.length <= WINDOW_CHUNKS) return grown
            const [dropped] = grown
            const height =
              region.current?.querySelector<HTMLElement>(`[data-chunk="${dropped?.start}"]`)
                ?.offsetHeight ?? 0
            if (dropped) setAbove((list) => [...list, { start: dropped.start, height }])
            return grown.slice(1)
          })
          return
        }
        setChunks((now) => [chunk, ...now].slice(0, WINDOW_CHUNKS))
        setAbove((list) => list.slice(0, -1))
      } catch {
        if (alive.current) setStatus('failed')
      } finally {
        busy.current = false
      }
    },
    [read],
  )

  useEffect(() => {
    void load(0, 'first')
  }, [load])

  // On its way: ask again while the view is open, waiting longer each time.
  useEffect(() => {
    if (status !== 'pending') return
    const timer = setTimeout(() => {
      setAttempt((n) => n + 1)
      void load(0, 'first')
    }, pendingRetryMs(attempt))
    return () => clearTimeout(timer)
  }, [status, attempt, load])

  // A chunk read back above the window must not move what the person is reading.
  const anchor = useRef<{ start: number; top: number } | undefined>(undefined)
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs after each change of the chunks shown.
  useLayoutEffect(() => {
    const held = anchor.current
    const el = region.current
    if (!held || !el) return
    const node = el.querySelector<HTMLElement>(`[data-chunk="${held.start}"]`)
    if (node) el.scrollTop += node.offsetTop - held.top
    anchor.current = undefined
  }, [chunks])

  const onScroll = (): void => {
    const el = region.current
    if (!el || busy.current || status !== 'idle') return
    const last = chunks.at(-1)
    if (last?.next !== undefined && el.scrollTop + el.clientHeight >= el.scrollHeight - NEAR_PX) {
      void load(last.next, 'below')
      return
    }
    const previous = above.at(-1)
    const first = chunks[0]
    const spacer = above.reduce((sum, entry) => sum + entry.height, 0)
    if (previous && first && el.scrollTop <= spacer + NEAR_PX) {
      anchor.current = {
        start: first.start,
        top: el.querySelector<HTMLElement>(`[data-chunk="${first.start}"]`)?.offsetTop ?? 0,
      }
      void load(previous.start, previous.height === 0 && previous.start === 0 ? 'first' : 'above')
    }
  }

  const spacer = above.reduce((sum, entry) => sum + entry.height, 0)
  const atEnd = chunks.at(-1)?.next === undefined && chunks.length > 0
  return (
    <div className="long-output-full">
      <div
        ref={region}
        id={id}
        className="long-output-region execution-output-text"
        tabIndex={0}
        onScroll={onScroll}
        data-chunks={chunks.length}
      >
        {spacer > 0 && <div aria-hidden="true" style={{ height: spacer }} />}
        {chunks.map((chunk) => (
          <pre key={chunk.start} className="long-output-chunk" data-chunk={chunk.start}>
            {chunk.text}
          </pre>
        ))}
        {status === 'loading' && chunks.length === 0 && (
          <p className="execution-empty-output">Loading the full output…</p>
        )}
      </div>
      {status === 'pending' && (
        <p className="execution-note" role="status">
          <Info size={12} aria-hidden="true" />
          <span>The full output is on its way from the machine.</span>
        </p>
      )}
      {status === 'lost' && (
        <p className="execution-note" role="status">
          <Info size={12} aria-hidden="true" />
          <span>The full output was not kept. Only its first and last lines remain.</span>
        </p>
      )}
      {status === 'failed' && (
        <p className="execution-note" role="status">
          <Info size={12} aria-hidden="true" />
          <span>The full output could not be loaded.</span>
        </p>
      )}
      {!atEnd && total > LONG_OUTPUT_CHUNK_BYTES * 2 && status === 'idle' && (
        <button
          type="button"
          data-pressable
          className="execution-more"
          onClick={() => {
            void load(Math.max(0, total - LONG_OUTPUT_CHUNK_BYTES), 'end')
          }}
        >
          <span>Jump to the end</span>
          <span>
            <ArrowDownToLine size={11} aria-hidden="true" />
          </span>
        </button>
      )}
    </div>
  )
}
