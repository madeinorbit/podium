/**
 * A long, realistic transcript generated from a seed (POD-9015). No operator
 * data: every word comes from the lists below. The same seed and row count give
 * the same items on every run and engine.
 *
 * Mix per turn: an operator prompt (1 to 40 lines), narration, a tool run that
 * the feed folds into a turn line, sometimes a second narration and run, an
 * answer with headings, lists, tables, highlighted code and images, and the
 * turn's duration note. One compaction note sits in the middle. Turns are
 * spread over days, so day marks appear. Rows in the oldest 40 % also carry
 * Cyrillic, Latin Extended and Vietnamese text: Geist loads those subsets only
 * when such a row is first painted, which happens while scrolling up.
 * Newer rows stay inside Geist's basic Latin subset (U+0000-00FF).
 */
import type { TranscriptItem } from '@podium/model/browser'

export interface GeneratedTranscript {
  items: TranscriptItem[]
  /** Index of the first item of each turn (its operator prompt). */
  turnStarts: number[]
  /** Items below this index may carry non-Latin text. */
  nonLatinBefore: number
  /** Feed rows the items make, counted as the feed groups them: one per prompt,
   *  narration, answer, note and run of consecutive tool items. */
  estimatedRows: number
  /** The compaction note's index. */
  compactionAt: number
  imageCount: { sized: number; unsized: number; gallery: number }
}

/** mulberry32: small, fast and fully deterministic. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const WORDS = (
  'the parser reads each frame and keeps its offset while the worker builds rows for the feed ' +
  'a cache entry holds the newest page so a reload can paint before the server answers ' +
  'every request carries a cursor and the server returns the items before it in order ' +
  'tests cover the boundary where a page ends inside a turn and the fold key changes ' +
  'the daemon writes records to disk and the client merges them by id without duplicates ' +
  'measure the height once then keep it while the row is outside the buffer ' +
  'layout runs after the commit and the observer reports which rows changed size ' +
  'migration adds a column with a default and backfills it in small batches ' +
  'the queue drains when the socket reconnects and replays the missed frames'
).split(' ')
const CYRILLIC = [
  'Проверка прокрутки истории сообщений',
  'Шрифт загружается только при первой отрисовке строки',
  'Длинная строка кириллицы для переноса текста в узкой колонке',
  'Сервер возвращает страницу до курсора',
]
const LATIN_EXT = [
  'Zażółć gęślą jaźń',
  'Čeština a slovenčina: ľudia, ťava, ňou',
  'Łódź, Kraków, Gdańsk',
]
const VIETNAMESE = ['Tiếng Việt có dấu: kiểm tra phông chữ', 'Người đọc cuộn lên để xem lịch sử']
const TOOLS = ['Bash', 'Read', 'Edit', 'Grep', 'Glob', 'Write']
const PATHS = [
  'src/feed/rows.ts',
  'src/feed/window.tsx',
  'packages/core/scroll.ts',
  'server/routes/transcript.ts',
  'test/paging.test.ts',
]
const COMMANDS = [
  'bun run test:file -- test/paging.test.ts',
  'git status --short',
  'git log --oneline -5',
  'rg -n "loadOlder" src',
  'bun run typecheck',
]

export function generateTranscript(options: {
  rows: number
  seed: number
  /** The page origin; images are served by the harness from it. */
  origin: string
  startMs?: number
  /** The last turn runs this many rows, from its prompt to the tail (POD-9198:
   *  the window then starts inside it, far below its prompt). */
  lastTurnRows?: number
}): GeneratedTranscript {
  const random = seededRandom(options.seed)
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!
  const between = (low: number, high: number) => low + Math.floor(random() * (high - low + 1))
  const chance = (p: number) => random() < p
  const sentence = (min = 6, max = 18) => {
    const words = Array.from({ length: between(min, max) }, () => pick(WORDS))
    const text = words.join(' ')
    return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`
  }
  const paragraph = (sentences = between(1, 4)) =>
    Array.from({ length: sentences }, () => sentence()).join(' ')
  // The oldest 40 % of feed rows carry non-Latin text; the item index is set once crossed.
  const nonLatinRows = Math.floor(options.rows * 0.4)
  let nonLatinBefore = -1
  let estimate = 0
  const oldRegion = () => nonLatinBefore < 0
  const items: TranscriptItem[] = []
  const turnStarts: number[] = []
  const imageCount = { sized: 0, unsized: 0, gallery: 0 }
  // About 14 days of work, oldest first.
  let at = options.startMs ?? Date.UTC(2026, 10, 1, 8, 0, 0)
  const dayEvery = Math.max(6, Math.floor(options.rows / 14 / 12))
  let turn = 0
  let compactionAt = -1
  const foreign = () => (oldRegion() ? ` ${pick([...CYRILLIC, ...LATIN_EXT, ...VIETNAMESE])}` : '')
  const push = (item: Omit<TranscriptItem, 'id' | 'cursor' | 'ts'>) => {
    const index = items.length
    if (item.role !== 'tool' || items.at(-1)?.role !== 'tool') estimate += 1
    if (nonLatinBefore < 0 && estimate > nonLatinRows) nonLatinBefore = index
    at += between(4, 40) * 1000
    items.push({
      ...item,
      id: `r-${index}`,
      cursor: `c-${index}`,
      ts: new Date(at).toISOString(),
    } as TranscriptItem)
  }
  const image = (sized: boolean) => {
    const w = pick([320, 480, 640])
    const h = pick([180, 240, 360])
    const delay = between(100, 900)
    const src = `${options.origin}/img/${w}x${h}.svg?delay=${delay}&n=${items.length}`
    if (sized) {
      imageCount.sized += 1
      return `<img src="${src}" width="${w}" height="${h}" alt="Screen ${items.length}">`
    }
    imageCount.unsized += 1
    return `![Screen ${items.length}](${src})`
  }
  const codeBlock = () => {
    const language = pick(['ts', 'bash', 'json', 'tsx'])
    const lines = Array.from({ length: between(5, 60) }, (_, n) => {
      if (language === 'json') return `  "key${n}": ${between(0, 9999)},`
      if (language === 'bash') return `${pick(COMMANDS)}${n % 7 === 0 ? ' # step' : ''}`
      const comment = oldRegion() && n % 9 === 0 ? ` // ${pick(CYRILLIC)}` : ''
      return `${'  '.repeat(n % 3)}const value${n} = await read${pick(['Page', 'Row', 'Frame'])}(${between(1, 400)})${comment}`
    })
    return `\`\`\`${language}\n${lines.join('\n')}\n\`\`\``
  }
  const table = () => {
    const columns = between(3, 5)
    const header = `| ${Array.from({ length: columns }, (_, n) => `Column ${n + 1}`).join(' | ')} |`
    const rule = `|${' --- |'.repeat(columns)}`
    const body = Array.from(
      { length: between(3, 12) },
      () => `| ${Array.from({ length: columns }, () => pick(WORDS)).join(' | ')} |`,
    )
    return [header, rule, ...body].join('\n')
  }
  const answer = () => {
    const parts = [`## ${sentence(3, 6).slice(0, -1)}`, paragraph() + foreign()]
    if (chance(0.6))
      parts.push(Array.from({ length: between(2, 8) }, () => `- ${sentence(4, 12)}`).join('\n'))
    if (chance(0.5)) parts.push(`### ${sentence(2, 4).slice(0, -1)}`, codeBlock())
    if (chance(0.25)) parts.push(table())
    if (chance(0.08)) parts.push(image(chance(0.5)))
    if (chance(0.3)) parts.push(paragraph())
    return parts.join('\n\n')
  }
  while (estimate < options.rows) {
    if (turn > 0 && turn % dayEvery === 0) at += 86_400_000 - between(0, 7200) * 1000
    turn += 1
    turnStarts.push(items.length)
    const promptLines = chance(0.6) ? 1 : between(2, 40)
    const prompt = Array.from({ length: promptLines }, (_, n) =>
      // The turn number makes each prompt's first line unique: the shelf
      // check matches prompts by it (POD-9198).
      n === 0
        ? `Turn ${turn}: ${sentence(4, 14)}${foreign()}`
        : chance(0.3)
          ? `- ${sentence(3, 10)}`
          : sentence(),
    ).join('\n')
    const gallery = chance(0.04)
    if (gallery) imageCount.gallery += 1
    push({
      role: 'user',
      promptEntry: true,
      text: prompt,
      ...(gallery ? { toolPaths: [`/synthetic/project/shots/screen-${items.length}.png`] } : {}),
    })
    if (compactionAt < 0 && estimate >= options.rows / 2) {
      compactionAt = items.length
      push({
        role: 'system',
        systemKind: 'compaction',
        text: `Summary of the work so far.\n\n${paragraph(4)}`,
        compaction: { trigger: 'auto', preTokens: 180_000, postTokens: 24_000 },
      })
    }
    const last =
      options.lastTurnRows !== undefined && estimate >= options.rows - options.lastTurnRows
    const runs = last ? Number.POSITIVE_INFINITY : chance(0.3) ? 2 : 1
    for (let run = 0; run < runs && estimate < options.rows; run += 1) {
      push({ role: 'assistant', text: paragraph(between(1, 2)) + foreign() })
      const calls = between(2, 25)
      for (let call = 0; call < calls && estimate < options.rows; call += 1) {
        const toolName = pick(TOOLS)
        const input = toolName === 'Bash' ? pick(COMMANDS) : pick(PATHS)
        push({
          role: 'tool',
          text: '',
          toolName,
          toolInput: input,
          ...(toolName === 'Bash' ? { toolTitle: sentence(3, 6).slice(0, -1) } : {}),
          toolUseId: `use-${items.length}`,
          toolResult: Array.from({ length: between(1, 12) }, () => sentence(3, 9)).join('\n'),
        })
      }
    }
    if (estimate >= options.rows) break
    push({ role: 'assistant', answer: true, text: answer() })
    if (estimate >= options.rows) break
    push({ role: 'system', systemKind: 'duration', text: '', durationMs: between(20, 900) * 1000 })
  }
  return {
    items,
    turnStarts,
    nonLatinBefore: nonLatinBefore < 0 ? items.length : nonLatinBefore,
    estimatedRows: estimate,
    compactionAt,
    imageCount,
  }
}

/**
 * Long turns above a last turn shorter than the pane (POD-9605): `steps` of one
 * line and one command per turn, then a one-line question and a two-line answer.
 * The newest page holds no other prompt, so an open draws the last turn alone.
 */
export function generateShortLastTurn(turns: number, steps: number): GeneratedTranscript {
  const items: TranscriptItem[] = []
  const turnStarts: number[] = []
  let at = Date.UTC(2026, 10, 1, 8, 0, 0)
  const push = (item: Omit<TranscriptItem, 'id' | 'cursor' | 'ts'>) => {
    const index = items.length
    at += 5000
    items.push({
      ...item,
      id: `r-${index}`,
      cursor: `c-${index}`,
      ts: new Date(at).toISOString(),
    } as TranscriptItem)
  }
  for (let turn = 1; turn <= turns; turn += 1) {
    turnStarts.push(items.length)
    push({
      role: 'user',
      promptEntry: true,
      text: `Turn ${turn}: count to ${steps}, one command per step.`,
    })
    for (let step = 1; step <= steps; step += 1) {
      push({ role: 'assistant', text: `Step ${step} of ${steps} in turn ${turn}.` })
      push({
        role: 'tool',
        text: '',
        toolName: 'Bash',
        toolInput: `echo ${step}`,
        toolUseId: `use-${items.length}`,
        toolResult: String(step),
      })
    }
  }
  turnStarts.push(items.length)
  push({ role: 'user', promptEntry: true, text: 'Which step was the last one?' })
  push({
    role: 'assistant',
    answer: true,
    text: `Step ${steps} was the last one.\n\nNothing is left to do.`,
  })
  return {
    items,
    turnStarts,
    nonLatinBefore: 0,
    estimatedRows: items.length,
    compactionAt: -1,
    imageCount: { sized: 0, unsized: 0, gallery: 0 },
  }
}
