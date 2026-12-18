/**
 * SYNTHETIC CONVERSATIONS for the conversation latency check (POD-9062).
 *
 * A conversation is a run of turns of five finished items each: the person's prompt, the
 * agent's narration, two tool calls with their results, and the agent's answer. Sizes and
 * shapes are fixed by the session's index and the item's number, so every run of the seed
 * writes the same bytes, and the fake daemon (`scripts/conversation-latency/fake-daemon.ts`)
 * emits live items of the same shape.
 *
 * Every text item carries a MARKER, `lbmark-<tag>-<n>`, that a browser can find in the page
 * without knowing how the client app lays rows out: the newest item of a seeded session, a
 * live item, the last item emitted while a client app was away.
 */
import { createHash } from 'node:crypto'
import type { TranscriptItem } from '@podium/model'

/** Items per turn: prompt, narration, two tool calls, answer. */
export const ITEMS_PER_TURN = 5

/** The marker of item `n` of the conversation tagged `tag`. */
export function chatMarker(tag: string, n: number): string {
  return `lbmark-${tag}-${n}`
}

const WORDS = [
  'module',
  'reader',
  'store',
  'follow',
  'page',
  'cursor',
  'session',
  'socket',
  'window',
  'render',
  'commit',
  'branch',
  'schema',
  'index',
  'query',
  'worker',
  'client',
  'server',
  'packing',
  'history',
  'latency',
  'frame',
  'layout',
  'scroll',
  'catch-up',
  'machine',
] as const

/** Deterministic 32-bit value for (tag, n, salt). */
function hash32(tag: string, n: number, salt: string): number {
  return createHash('sha1').update(`${tag}:${n}:${salt}`).digest().readUInt32BE(0)
}

/** About `length` characters of plain sentences, the same for the same arguments. */
function prose(tag: string, n: number, salt: string, length: number): string {
  let out = ''
  let k = 0
  while (out.length < length) {
    const h = hash32(tag, n, `${salt}:${k++}`)
    const words = Array.from(
      { length: 6 + (h % 9) },
      (_, i) => WORDS[(h >>> (i * 3)) % WORDS.length],
    )
    out += `${words.join(' ')}. `
  }
  return out.trim()
}

function sized(tag: string, n: number, salt: string, min: number, max: number): number {
  return min + (hash32(tag, n, `${salt}:size`) % (max - min + 1))
}

/**
 * Item `n` (0-based) of conversation `tag`, recorded at `ts`. The answer of a turn (n % 5 === 4)
 * is the final, user-facing item; prompts and answers carry the marker in their text, and so
 * does the narration.
 */
export function chatItem(tag: string, n: number, ts: string): TranscriptItem {
  const id = `lb-${tag}-${n}`
  const marker = chatMarker(tag, n)
  const turn = Math.floor(n / ITEMS_PER_TURN)
  switch (n % ITEMS_PER_TURN) {
    case 0:
      return {
        id,
        cursor: `bench:${id}`,
        role: 'user',
        promptEntry: true,
        ts,
        text: `Turn ${turn} (${marker}): ${prose(tag, n, 'prompt', sized(tag, n, 'p', 80, 320))}`,
      }
    case 1:
      return {
        id,
        cursor: `bench:${id}`,
        role: 'assistant',
        ts,
        text: `${marker} ${prose(tag, n, 'narration', sized(tag, n, 'n', 120, 480))}`,
      }
    case 2:
    case 3: {
      const tool = n % 2 === 0 ? 'Read' : 'Bash'
      const target = `src/${WORDS[hash32(tag, n, 'file') % WORDS.length]}/${turn % 97}.ts`
      return {
        id,
        cursor: `bench:${id}`,
        role: 'tool',
        ts,
        text: '',
        toolName: tool,
        toolUseId: `toolu-${tag}-${n}`,
        toolInput: tool === 'Read' ? target : `rg -n "${WORDS[turn % WORDS.length]}" ${target}`,
        toolResult: prose(tag, n, 'result', sized(tag, n, 'r', 200, 2400)),
      }
    }
    default:
      return {
        id,
        cursor: `bench:${id}`,
        role: 'assistant',
        answer: true,
        ts,
        text: `**Done** (${marker}). ${prose(tag, n, 'answer', sized(tag, n, 'a', 240, 900))}`,
      }
  }
}

/** The newest item number of a conversation of `count` items that carries a marker: an answer. */
export function newestMarked(count: number): number {
  return count - 1
}
