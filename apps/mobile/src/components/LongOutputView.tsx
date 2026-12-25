/**
 * A LONG TOOL OUTPUT ON THE PHONE (POD-9059): its first and last lines from the item, and the
 * whole text, read by range from the server only once the person asks for it.
 *
 * The full view is a scroll view of a fixed height inside the call's sheet, so opening it moves
 * nothing above it. It reads the body a chunk at a time (`LONG_OUTPUT_CHUNK_BYTES`, cut at whole
 * lines): the first when it opens, the next when the person scrolls near the end of what is
 * there. At most {@link PHONE_WINDOW_CHUNKS} chunks are held, so a long body never fills the
 * phone's memory; earlier ones are read again when scrolled back to. A body not stored yet is "on
 * its way" and asked for again while open (1, 2, 4 … 30 s). It reads from the server alone, so it
 * opens with the machine off.
 */
import {
  type BodyRead,
  chunkReadLength,
  decodeChunk,
  longOutputFacts,
  longOutputUrl,
  pendingRetryMs,
  readBody,
} from '@podium/client-core/values'
import { storedBodyBytes, type TranscriptOutputBody } from '@podium/model'
import { fetch as expoFetch } from 'expo/fetch'
import { createContext, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  View,
} from 'react-native'
import { authenticatedAssetHeaders } from '../client/authenticated-assets'
import { useHttpOrigin } from '../client/hooks'
import { useOptionalServerProfile } from '../client/server-profile-context'
import { copyTextLater } from '../lib/copy-text'
import { shareFile } from '../lib/share-file'
import { color, mono, radius, sans, space } from '../theme/theme'

/** Chunks held at once on the phone. */
export const PHONE_WINDOW_CHUNKS = 8
const NEAR_PX = 400

interface Chunk {
  readonly start: number
  readonly text: string
  readonly next: number | undefined
}

type Status = 'idle' | 'loading' | 'pending' | 'lost' | 'failed'

/** The session whose conversation is on screen: where a long output's body is read from. */
export const LongOutputSession = createContext<string | undefined>(undefined)

/** The fetch the views read bodies with: the profile's bearer, the app's transport, and the
 * request's own headers (the range). */
export function useBodyFetch(): typeof fetch {
  const bearer = useOptionalServerProfile()?.bearer ?? null
  return useMemo(() => {
    const fetchBody = Platform.OS === 'web' ? globalThis.fetch : expoFetch
    return ((input: RequestInfo | URL, init?: RequestInit) =>
      fetchBody(String(input), {
        ...(init?.signal ? { signal: init.signal } : {}),
        credentials: Platform.OS === 'web' ? 'include' : 'omit',
        headers: {
          ...(init?.headers as Record<string, string> | undefined),
          ...authenticatedAssetHeaders(bearer),
        },
      })) as unknown as typeof fetch
  }, [bearer])
}

export function LongOutputView({
  sessionId,
  body,
  head,
  tail,
  fetcher,
}: {
  sessionId: string
  body: TranscriptOutputBody
  head: string
  tail: string | undefined
  /** Tests count what is read. */
  fetcher: typeof fetch
}) {
  const origin = useHttpOrigin()
  const url = longOutputUrl(origin, sessionId, body.sha256)
  const [full, setFull] = useState(false)
  const [note, setNote] = useState<string | undefined>()
  const facts = longOutputFacts(body)
  /** The whole text, or a throw whose message says why there is none. */
  const whole = async (): Promise<string> => {
    const read = await readBody(fetcher, url)
    if (read.state === 'bytes') return new TextDecoder().decode(read.bytes)
    throw new Error(read.state === 'pending' ? 'The full output is on its way.' : 'Not available.')
  }
  // Read once: Safari can ask for a second tap before it opens the share sheet.
  const file = useRef<File | null>(null)
  const copyAll = async (): Promise<void> => {
    let why = 'Not copied. Try again.'
    const copied = await copyTextLater(() =>
      whole().catch((error: Error) => {
        why = error.message
        throw error
      }),
    )
    setNote(copied ? 'Copied.' : why)
  }
  const share = async (): Promise<void> => {
    try {
      if (Platform.OS !== 'web') {
        await shareText(await whole(), body.sha256)
        return
      }
      file.current ??= new File([await whole()], outputName(body.sha256), { type: 'text/plain' })
      const result = await shareFile(file.current)
      setNote(
        result === 'tap-again'
          ? 'Ready. Tap Share again.'
          : result === 'saved'
            ? 'Saved to your downloads.'
            : undefined,
      )
    } catch (error) {
      setNote(error instanceof Error ? error.message : 'Not available.')
    }
  }
  return (
    <View style={styles.box} testID="long-output">
      {full ? (
        <LongOutputScroll url={url} body={body} fetcher={fetcher} />
      ) : (
        <>
          <Text selectable style={styles.output}>
            {head}
          </Text>
          <Pressable
            accessibilityRole="button"
            testID="long-output-open"
            onPress={() => setFull(true)}
            style={styles.open}
          >
            <Text style={styles.openText}>
              Show full output · {facts.lines}, {facts.size}
              {facts.leftOut ? ` (${facts.leftOut})` : ''}
            </Text>
          </Pressable>
          {tail ? (
            <Text selectable style={styles.output}>
              {tail}
            </Text>
          ) : null}
        </>
      )}
      <View style={styles.actions}>
        <Pressable
          accessibilityRole="button"
          onPress={() => void copyAll()}
          style={styles.actionButton}
        >
          <Text style={styles.action}>Copy all</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          onPress={() => void share()}
          style={styles.actionButton}
        >
          <Text style={styles.action}>Share</Text>
        </Pressable>
        {note ? (
          <Text accessibilityLiveRegion="polite" style={[styles.note, styles.actionNote]}>
            {note}
          </Text>
        ) : null}
      </View>
    </View>
  )
}

const outputName = (sha256: string): string => `output-${sha256.slice(0, 12)}.txt`

/** The body as a text file, handed to the share sheet; the text itself where there are no files. */
async function shareText(text: string, sha256: string): Promise<void> {
  try {
    const { File, Paths } = require('expo-file-system') as {
      File: new (
        directory: unknown,
        name: string,
      ) => {
        uri: string
        create(options?: { overwrite?: boolean }): void
        write(text: string): void
      }
      Paths: { cache: unknown }
    }
    const file = new File(Paths.cache, outputName(sha256))
    file.create({ overwrite: true })
    file.write(text)
    await Share.share({ url: file.uri })
  } catch {
    await Share.share({ message: text }).catch(() => undefined)
  }
}

function LongOutputScroll({
  url,
  body,
  fetcher,
}: {
  url: string
  body: TranscriptOutputBody
  fetcher: typeof fetch
}) {
  const total = storedBodyBytes(body)
  const [chunks, setChunks] = useState<readonly Chunk[]>([])
  const [above, setAbove] = useState<readonly number[]>([])
  const [status, setStatus] = useState<Status>('idle')
  const [attempt, setAttempt] = useState(0)
  const busy = useRef(false)
  const alive = useRef(true)
  useEffect(
    () => () => {
      alive.current = false
    },
    [],
  )

  const read = useCallback(
    async (start: number): Promise<BodyRead & { chunk?: Chunk }> => {
      const answer = await readBody(fetcher, url, {
        offset: start,
        length: chunkReadLength(start, total),
      })
      if (answer.state !== 'bytes') return answer
      const decoded = decodeChunk(answer.bytes, start, total)
      return { ...answer, chunk: { start: decoded.from, text: decoded.text, next: decoded.next } }
    },
    [fetcher, url, total],
  )

  const load = useCallback(
    async (start: number, place: 'first' | 'below' | 'above'): Promise<void> => {
      if (busy.current) return
      busy.current = true
      setStatus('loading')
      try {
        const answer = await read(start)
        if (!alive.current) return
        if (answer.state !== 'bytes' || !answer.chunk) {
          setStatus(answer.state === 'bytes' ? 'failed' : answer.state)
          return
        }
        const chunk = answer.chunk
        setStatus('idle')
        setAttempt(0)
        if (place === 'first') setChunks([chunk])
        else if (place === 'below')
          setChunks((now) => {
            const grown = [...now, chunk]
            if (grown.length <= PHONE_WINDOW_CHUNKS) return grown
            const dropped = grown[0]
            if (dropped) setAbove((list) => [...list, dropped.start])
            return grown.slice(1)
          })
        else {
          setChunks((now) => [chunk, ...now].slice(0, PHONE_WINDOW_CHUNKS))
          setAbove((list) => list.slice(0, -1))
        }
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

  useEffect(() => {
    if (status !== 'pending') return
    const timer = setTimeout(() => {
      setAttempt((n) => n + 1)
      void load(0, 'first')
    }, pendingRetryMs(attempt))
    return () => clearTimeout(timer)
  }, [status, attempt, load])

  const onScroll = (event: NativeSyntheticEvent<NativeScrollEvent>): void => {
    if (busy.current || status !== 'idle') return
    const { contentOffset, layoutMeasurement, contentSize } = event.nativeEvent
    const last = chunks.at(-1)
    if (
      last?.next !== undefined &&
      contentOffset.y + layoutMeasurement.height >= contentSize.height - NEAR_PX
    ) {
      void load(last.next, 'below')
      return
    }
    const previous = above.at(-1)
    if (previous !== undefined && contentOffset.y <= NEAR_PX) void load(previous, 'above')
  }

  return (
    <View>
      <ScrollView
        testID="long-output-scroll"
        style={styles.scroll}
        nestedScrollEnabled
        onScroll={onScroll}
        scrollEventThrottle={100}
        maintainVisibleContentPosition={{ minIndexForVisible: 0 }}
      >
        {chunks.map((chunk) => (
          <Text key={chunk.start} selectable style={styles.output}>
            {chunk.text}
          </Text>
        ))}
        {status === 'loading' && chunks.length === 0 ? (
          <Text style={styles.note}>Loading the full output…</Text>
        ) : null}
      </ScrollView>
      {status === 'pending' ? (
        <Text style={styles.note}>The full output is on its way from the machine.</Text>
      ) : status === 'lost' ? (
        <Text style={styles.note}>
          The full output was not kept. Only its first and last lines remain.
        </Text>
      ) : status === 'failed' ? (
        <Text style={styles.note}>The full output could not be loaded.</Text>
      ) : null}
    </View>
  )
}

/** iOS keeps its line height; a finger on the web needs the full target. */
const TARGET = Platform.OS === 'web' ? ({ minHeight: 44, justifyContent: 'center' } as const) : {}

const styles = StyleSheet.create({
  box: { gap: space.sm },
  output: { ...mono(400), color: color.textDim, fontSize: 12, lineHeight: 16 },
  scroll: { height: 360, borderRadius: radius.control },
  open: { paddingVertical: space.xs, ...TARGET },
  openText: { ...sans(600), color: color.textDim, fontSize: 13, lineHeight: 18 },
  actions: { flexDirection: 'row', alignItems: 'center', gap: space.md },
  actionButton: TARGET,
  actionNote: { flex: 1, minWidth: 0 },
  action: { ...sans(600), color: color.text, fontSize: 13, lineHeight: 18 },
  note: { ...sans(400), color: color.textDim, fontSize: 12, lineHeight: 16 },
})
