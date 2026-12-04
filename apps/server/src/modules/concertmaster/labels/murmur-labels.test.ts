import {
  asSessionId,
  asUserId,
  type SessionMurmurLabelLive,
  type TranscriptItem,
  type UserId,
} from '@podium/model'
import { describe, expect, it } from 'vitest'
import type { LlmMessage } from '../../../llm'
import { InferenceNotConfigured } from '../../inference/complete'
import {
  buildLabelMessages,
  callInFlight,
  cleanModelLabel,
  LABEL_FAILURE_BACKOFF_MS,
  LABEL_FAILURES_BEFORE_BACKOFF,
  LABEL_MIN_GAP_MS,
  LABEL_TIMEOUT_MS,
  LABEL_UNAVAILABLE_BACKOFF_MS,
  type LabelEntry,
  MurmurLabelTopic,
  PROMPT_MAX,
  redactSecrets,
  sanitizeForLabel,
} from './murmur-labels'

const S = asSessionId('s1')
const OWNER = asUserId('u1')

let seq = 0
const call = (over: Partial<TranscriptItem> = {}): TranscriptItem => {
  seq += 1
  return {
    id: `item-${seq}`,
    role: 'tool',
    text: '',
    toolName: 'Bash',
    toolInput: 'bun test apps/web/src/login.test.ts',
    toolUseId: `toolu_${seq}`,
    ...over,
  }
}
const result = (of: TranscriptItem): TranscriptItem => ({
  id: `${of.id}-result`,
  role: 'tool',
  text: '',
  toolResult: 'ok',
  ...(of.toolUseId ? { toolUseId: of.toolUseId } : {}),
})
const say = (text: string, role: 'assistant' | 'user' = 'assistant'): TranscriptItem => ({
  id: `say-${++seq}`,
  role,
  text,
})

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

describe('redactSecrets', () => {
  const cases: [string, string, string][] = [
    ['env assignment', 'GITHUB_TOKEN=ghx123abc bun run deploy', 'abc'],
    ['exported env', 'export OPENAI_API_KEY="sk-live-123"', 'live-123'],
    ['bearer header', 'curl -H "Authorization: Bearer abc.def.ghi" https://x.test', 'abc.def'],
    ['token flag', 'gh auth login --token s3cr3tvalue', 's3cr3tvalue'],
    ['password flag with =', 'mysql --password=hunter2 db', 'hunter2'],
    ['json key', '{"apiKey": "zzzTopSecretzzz"}', 'zzzTopSecretzzz'],
    ['key: value', 'client_secret: abcdef', 'abcdef'],
    ['url credentials', 'git clone https://me:pa55@github.com/x/y', 'pa55'],
    ['anthropic key', 'echo sk-ant-api03-AAAABBBBCCCCDDDD', 'AAAABBBB'],
    ['github token', 'ghp_0123456789abcdefghijABCDEFGHIJ', 'ghp_0123'],
    ['aws key', 'AKIAABCDEFGHIJKLMNOP', 'AKIAABCD'],
    ['jwt', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlMTIz', 'eyJzdWIi'],
    ['long opaque', 'id 3f9a1c0b8e7d6a5f4e3d2c1b0a9f8e7d6c5b4a3f', '3f9a1c0b8e7d'],
    [
      'private key',
      '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\n-----END OPENSSH PRIVATE KEY-----',
      'b3BlbnNz',
    ],
  ]
  for (const [name, input, secret] of cases) {
    it(`hides a ${name}`, () => {
      const out = redactSecrets(input)
      expect(out).not.toContain(secret)
      expect(out).toContain('[secret]')
    })
  }

  it('leaves ordinary words alone', () => {
    const text = 'Fix the login test so the session survives a reload'
    expect(redactSecrets(text)).toBe(text)
  })
})

describe('sanitizeForLabel', () => {
  it('cuts paths to their last two parts, so no home or user name goes out', () => {
    const out = sanitizeForLabel('cat /home/alice/src/acme/apps/web/src/login.ts', 200)
    expect(out).not.toContain('alice')
    expect(out).toContain('src/login.ts')
  })

  it('makes one line and caps it', () => {
    const out = sanitizeForLabel(`first\nsecond ${'x '.repeat(200)}`, 40)
    expect(out).not.toContain('\n')
    expect(out.length).toBeLessThanOrEqual(40)
  })
})

describe('buildLabelMessages', () => {
  const conversation: LabelEntry[] = [
    { kind: 'user', body: 'Why does the login test fail? My token is TOKEN=abc123secret' },
    { kind: 'ack', body: 'Looking into the login test now.' },
  ]

  it('sends the request, the recent messages and the call, redacted', () => {
    const [system, user] = buildLabelMessages({
      call: {
        toolName: 'Bash',
        toolInput: 'API_KEY=supersecretvalue bun test /home/alice/acme/web/login.test.ts',
        toolTitle: 'Run the login test',
      },
      conversation,
    }) as [LlmMessage, LlmMessage]
    expect(system.role).toBe('system')
    expect(user.content).toContain('login test fail')
    expect(user.content).toContain('Looking into the login test')
    expect(user.content).toContain('"Bash"')
    expect(user.content).toContain('Run the login test')
    expect(user.content).not.toContain('abc123secret')
    expect(user.content).not.toContain('supersecretvalue')
    expect(user.content).not.toContain('alice')
  })

  it("reads only the input's first line: a heredoc's body never goes out", () => {
    const [, user] = buildLabelMessages({
      call: { toolName: 'Bash', toolInput: "cat > notes.txt <<'EOF'\nprivate body text\nEOF" },
      conversation: [],
    }) as [LlmMessage, LlmMessage]
    expect(user.content).not.toContain('private body text')
  })

  it('names a connected tool by its server and tool, and caps the whole prompt', () => {
    const [, user] = buildLabelMessages({
      call: { toolName: 'mcp__gmail__search_threads', toolInput: 'from:boss' },
      conversation: Array.from({ length: 20 }, (_, i) => ({
        kind: i % 2 ? 'user' : 'say',
        body: 'word '.repeat(200),
      })),
    }) as [LlmMessage, LlmMessage]
    expect(user.content).toContain('"gmail search threads"')
    expect(user.content.length).toBeLessThanOrEqual(PROMPT_MAX)
  })
})

// ---------------------------------------------------------------------------
// The answer
// ---------------------------------------------------------------------------

describe('cleanModelLabel', () => {
  it('keeps a short phrase, tidied', () => {
    expect(cleanModelLabel('"checking why the login test fails."')).toBe(
      'Checking why the login test fails',
    )
    expect(cleanModelLabel('Label: Reading your notes\nextra')).toBe('Reading your notes')
  })

  it.each([
    ['a path', 'Reading src/login.ts'],
    ['a file name', 'Opening login.test.ts now'],
    ['a command', 'Running `bun test`'],
    ['a url', 'Fetching https:example'],
    ['a secret marker', 'Using [secret] here'],
    ['too many words', 'Checking why the login test fails when the session reloads'],
    ['one word', 'Thinking'],
    ['nothing', '   '],
    ['code', 'Setting x = 1'],
  ])('refuses %s', (_name, raw) => {
    expect(cleanModelLabel(raw)).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// The call in flight
// ---------------------------------------------------------------------------

describe('callInFlight', () => {
  it('is the last call without a result', () => {
    const a = call()
    const b = call()
    expect(callInFlight([a, result(a), b])).toBe(b)
  })

  it('is none once the call has its result, or the agent wrote after it', () => {
    const a = call()
    expect(callInFlight([a, result(a)])).toBeUndefined()
    expect(callInFlight([call(), say('Here is what I found')])).toBeUndefined()
  })

  it('pairs results that arrive as later items, reading the newest call as the client does', () => {
    const a = call()
    const b = call()
    expect(callInFlight([a, b, result(a)])).toBe(b)
    expect(callInFlight([a, b, result(b)])).toBeUndefined()
    expect(callInFlight([a, b, result(a), result(b)])).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// The producer
// ---------------------------------------------------------------------------

/** Timers driven by hand: `advance` fires what is due. */
function manualClock() {
  let now = 1_000_000
  let next = 0
  const due = new Map<number, { at: number; fn: () => void }>()
  return {
    now: () => now,
    timers: {
      setTimeout: (fn: () => void, ms: number) => {
        next += 1
        due.set(next, { at: now + ms, fn })
        return next
      },
      clearTimeout: (handle: unknown) => {
        due.delete(handle as number)
      },
    },
    async advance(ms: number) {
      now += ms
      for (const [id, t] of [...due].sort((a, b) => a[1].at - b[1].at)) {
        if (t.at <= now && due.has(id)) {
          due.delete(id)
          t.fn()
        }
      }
      await flush()
    },
  }
}

/** Lets every pending promise chain run (the clock's timers are manual). */
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve))
}

function world(options: { actor?: UserId | null; answer?: (n: number) => Promise<string> } = {}) {
  const clock = manualClock()
  const transcript: TranscriptItem[] = []
  const published: SessionMurmurLabelLive[] = []
  const prompts: LlmMessage[][] = []
  let calls = 0
  const topic = new MurmurLabelTopic({
    actor: async () => (options.actor === undefined ? OWNER : options.actor),
    transcript: (id) => (id === S ? transcript : undefined),
    conversation: async () => [{ kind: 'user', body: 'Why does the login test fail?' }],
    complete: async (input) => {
      calls += 1
      prompts.push(input.messages)
      expect(input.role).toBe('background')
      expect(input.actingUserId).toBe(OWNER)
      const text = await (options.answer?.(calls) ??
        Promise.resolve(`Checking failure number ${calls}`))
      return { text }
    },
    publish: (id, value) => {
      expect(id).toBe(S)
      published.push(value)
    },
    now: clock.now,
    timers: clock.timers,
  })
  return {
    topic,
    clock,
    transcript,
    published,
    prompts,
    get calls() {
      return calls
    },
    async push(item: TranscriptItem) {
      transcript.push(item)
      topic.transcriptChanged(S)
      await flush()
    },
  }
}

describe('MurmurLabelTopic', () => {
  it('labels the call in flight while the key is held, and only then', async () => {
    const w = world()
    await w.push(call())
    expect(w.calls).toBe(0) // nobody watches

    w.topic.start(S)
    await flush()
    expect(w.calls).toBe(1)
    const last = w.transcript.at(-1)!
    expect(w.published).toEqual([{ callId: last.toolUseId, label: 'Checking failure number 1' }])
    expect(w.topic.snapshot(S)).toEqual(w.published[0])

    w.topic.stop(S)
    await w.clock.advance(LABEL_MIN_GAP_MS)
    await w.push(call())
    expect(w.calls).toBe(1)
    expect(w.topic.snapshot(S)).toBeUndefined()
  })

  it('caches per (session, call): a watcher coming back costs nothing', async () => {
    const w = world()
    await w.push(call())
    w.topic.start(S)
    await flush()
    w.topic.stop(S)
    w.topic.start(S)
    await flush()
    expect(w.calls).toBe(1)
    expect(w.published.at(-1)?.label).toBe('Checking failure number 1')
  })

  it('asks at most once per gap; the newest call in flight wins', async () => {
    const w = world()
    w.topic.start(S)
    await w.push(call())
    expect(w.calls).toBe(1)
    const first = w.transcript.at(-1)!
    await w.push(result(first))
    await w.push(call())
    await w.push(result(w.transcript.at(-1)!))
    await w.push(call())
    expect(w.calls).toBe(1) // inside the gap

    await w.clock.advance(LABEL_MIN_GAP_MS)
    expect(w.calls).toBe(2)
    expect(w.published.at(-1)).toEqual({
      callId: w.transcript.at(-1)!.toolUseId,
      label: 'Checking failure number 2',
    })
  })

  it('publishes nothing on an error, a refused answer or a timeout, and backs off', async () => {
    const w = world({
      answer: async (n) => {
        if (n === 1) throw new Error('provider 500')
        if (n === 2) return 'Reading src/secret.ts'
        return await new Promise<string>(() => {}) // never answers
      },
    })
    w.topic.start(S)
    for (let i = 0; i < LABEL_FAILURES_BEFORE_BACKOFF; i++) {
      await w.push(call())
      await w.clock.advance(LABEL_TIMEOUT_MS)
      await w.clock.advance(LABEL_MIN_GAP_MS)
    }
    expect(w.calls).toBe(LABEL_FAILURES_BEFORE_BACKOFF)
    expect(w.published).toEqual([])

    // Backing off: new calls keep their fixed phrases.
    await w.push(call())
    await w.clock.advance(LABEL_MIN_GAP_MS)
    expect(w.calls).toBe(LABEL_FAILURES_BEFORE_BACKOFF)

    await w.clock.advance(LABEL_FAILURE_BACKOFF_MS)
    await w.push(call())
    expect(w.calls).toBe(LABEL_FAILURES_BEFORE_BACKOFF + 1)
  })

  it('drops an answer that arrives after the timeout', async () => {
    let answer: (text: string) => void = () => {}
    const w = world({ answer: () => new Promise<string>((resolve) => (answer = resolve)) })
    w.topic.start(S)
    await w.push(call())
    await w.clock.advance(LABEL_TIMEOUT_MS)
    answer('Checking the login flow')
    await flush()
    expect(w.published).toEqual([])
  })

  it('stays quiet when labels are off for this session', async () => {
    const w = world({ actor: null })
    w.topic.start(S)
    await w.push(call())
    expect(w.calls).toBe(0)
    await w.clock.advance(LABEL_MIN_GAP_MS)
    await w.push(call())
    expect(w.calls).toBe(0)
    expect(w.published).toEqual([])
  })

  it('backs off when no background model is configured', async () => {
    const w = world({
      answer: async () => {
        throw new InferenceNotConfigured('no credential is chosen for the background role')
      },
    })
    w.topic.start(S)
    await w.push(call())
    expect(w.calls).toBe(1)
    await w.clock.advance(LABEL_MIN_GAP_MS)
    await w.push(call())
    expect(w.calls).toBe(1)
    await w.clock.advance(LABEL_UNAVAILABLE_BACKOFF_MS)
    await w.push(call())
    expect(w.calls).toBe(2)
  })

  it('never puts a secret from the call into the prompt', async () => {
    const w = world()
    w.topic.start(S)
    await w.push(call({ toolInput: 'STRIPE_KEY=sk_live_0123456789abcdefABCDEF node pay.js' }))
    expect(JSON.stringify(w.prompts)).not.toContain('sk_live_0123456789')
  })
})
