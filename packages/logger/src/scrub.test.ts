import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  addSink,
  createConsoleSink,
  createLogger,
  createRingBufferSink,
  type LogRecord,
  resetLogging,
  scrubLogRecord,
  scrubLogText,
  setProcessContext,
  useHostedLogging,
} from './index'

const record = (fields: Record<string, unknown> = {}): LogRecord => ({
  ts: '2026-12-01T10:00:00.000Z',
  level: 'warn',
  ns: 'test',
  msg: 'test record',
  ...fields,
})

afterEach(() => {
  resetLogging()
  vi.restoreAllMocks()
})

describe('secret shapes on every edition', () => {
  it.each([
    ['OpenAI', 'sk-proj-ABC_def-123'],
    ['Anthropic', 'sk-ant-api03-AbCd-123_456'],
    ['xAI', 'xai-AbCd0123456789'],
    ['GitHub personal', 'ghp_AbCd0123456789'],
    ['GitHub OAuth', 'gho_AbCd0123456789'],
    ['GitHub fine-grained', 'github_pat_0123_AbCd456'],
    ['GitHub App installation', `ghs_${'A'.repeat(36)}`],
    ['GitHub App user', 'ghu_AbCd0123456789'],
    ['GitHub refresh', 'ghr_AbCd0123456789'],
    ['GitLab personal', 'glpat-AbCd0123456789'],
    ['Slack bot', 'xoxb-1234567890-1234567890-AbCd0123456789'],
    ['Slack user', 'xoxp-1234567890-1234567890-AbCd0123456789'],
    ['AWS access key', `AKIA${'A'.repeat(16)}`],
    ['Google API key', `AIza${'A'.repeat(35)}`],
    ['Linear API key', 'lin_api_AbCd0123456789'],
    ['Bearer', 'bEaReR abc-123.456+/=='],
    ['JWT', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMiJ9.signed_value'],
    ['PKCS8', '-----BEGIN PRIVATE KEY-----\nabc\ndef\n-----END PRIVATE KEY-----'],
    ['RSA', '-----BEGIN RSA PRIVATE KEY-----\r\nabc\r\n-----END RSA PRIVATE KEY-----'],
    ['OpenSSH', '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----'],
  ])('removes %s from text and structured records', (_, value) => {
    expect(scrubLogText(`before ${value} after ${value}`)).toBe(
      'before [redacted] after [redacted]',
    )
    expect(
      scrubLogRecord(record({ msg: value, detail: value, nested: [{ value }] })),
    ).toMatchObject({
      msg: '[redacted]',
      detail: '[redacted]',
      nested: [{ value: '[redacted]' }],
    })
  })

  it.each([
    [
      'https://x-access-token:short-password@git.example.com/repo.git',
      'https://x-access-token:[redacted]@git.example.com/repo.git',
    ],
    [
      'http://person:p%40ss%3Aword@example.com:8080/path?view=full#section',
      'http://person:[redacted]@example.com:8080/path?view=full#section',
    ],
    [
      'ssh://git:short:password@git.example.com/repo.git',
      'ssh://git:[redacted]@git.example.com/repo.git',
    ],
    ['//person:short-password@example.com/path', '//person:[redacted]@example.com/path'],
    [
      'https://x-access-token:ghs_AbCd0123456789@git.example.com/repo.git',
      'https://x-access-token:[redacted]@git.example.com/repo.git',
    ],
  ])('removes the password from URL %s', (url, clean) => {
    const message = `failed ${url} again ${url}`
    expect(scrubLogText(message)).toBe(`failed ${clean} again ${clean}`)
    expect(scrubLogText(clean)).toBe(clean)
    expect(scrubLogRecord(record({ msg: message, nested: [{ url }] }))).toMatchObject({
      msg: `failed ${clean} again ${clean}`,
      nested: [{ url: clean }],
    })
  })

  it('keeps URLs without passwords and does not match across URL paths or lines', () => {
    const safe = [
      'https://example.com:443/path',
      'https://person@example.com/path',
      'https://example.com/path:value@example.com',
      'https://example.com:443/path@revision',
      '//person:line\nbreak@example.com/path',
    ].join(' ')
    expect(scrubLogText(safe)).toBe(safe)
  })

  it.each([
    ['Authorization', 'Basic dXNlcjpwYXNz'],
    ['cookie', 'session=one; second=two'],
  ])('removes the entire %s header and the structured equivalent', (name, value) => {
    expect(scrubLogText(`${name}: ${value}\r\nnext`)).toBe(`${name}: [redacted]\r\nnext`)
    expect(scrubLogRecord(record({ headers: { [name]: value } })).headers).toEqual({
      [name]: '[redacted]',
    })
  })

  it.each([
    ['key', 'a'.repeat(41)],
    ['accessToken', 'a0'.repeat(32)],
    ['secret', `${'a/+A'.repeat(12)}==`],
    ['PASSWORD', 'B_A-'.repeat(12)],
  ])('removes long hex or base64 after %s in text and fields', (key, value) => {
    expect(scrubLogText(`${key}=${value}`)).toBe(`${key}=[redacted]`)
    expect(scrubLogText(`"${key}": "${value}"`)).toBe(`"${key}": "[redacted]"`)
    expect(scrubLogRecord(record({ [key]: value }))[key]).toBe('[redacted]')
  })

  it('masks private keys even if the message ends mid-block', () => {
    expect(scrubLogText('failed -----BEGIN EC PRIVATE KEY-----\nsecret')).toBe('failed [redacted]')
  })

  it("masks a live dial's connect token in a URL's query, plain or encoded (POD-9106)", () => {
    expect(
      scrubLogText(
        'dial wss://host/live/m1/client?workspace=ws_1&t=v1.eyJ3Ijoid3MifQ.abc-_123&v=9',
      ),
    ).toBe('dial wss://host/live/m1/client?workspace=ws_1&t=[redacted]&v=9')
    expect(scrubLogText('/client?t=v1%2Epayload%2Emac')).toBe('/client?t=[redacted]')
  })

  it('keeps digests and ordinary words without a credential marker', () => {
    const safe = `task-start disk-space key=${'a'.repeat(40)} digest=${'b'.repeat(64)}`
    expect(scrubLogText(safe)).toBe(safe)
  })

  it('covers bound fields, process context, messages, nested arrays, stacks and causes before fan-out', () => {
    const ring = createRingBufferSink()
    const seen: LogRecord[] = []
    addSink(ring)
    addSink({
      name: 'custom',
      write: (r) => {
        seen.push(r)
      },
    })
    setProcessContext({ instance: 'sk-instance' })
    const original = Object.freeze({ detail: 'sk-in-array' })
    const cause = new Error('sk-cause')
    const err = new Error('sk-message', { cause })
    err.stack = 'sk-stack'
    createLogger('test')
      .child({ child: 'sk-child' })
      .warn('sk-top', { list: [original], err })
    expect(seen).toHaveLength(1)
    expect(ring.snapshot()[0]).toBe(seen[0])
    expect(JSON.stringify(seen)).not.toContain('sk-')
    expect(seen[0]).toMatchObject({
      msg: '[redacted]',
      list: [{ detail: '[redacted]' }],
      instance: '[redacted]',
      child: '[redacted]',
      err: { message: '[redacted]', stack: '[redacted]', cause: { message: '[redacted]' } },
    })
    expect(original.detail).toBe('sk-in-array')
    expect(err.message).toBe('sk-message')
  })

  it('scrubs direct console writes and sink failure diagnostics', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (const pretty of [true, false]) {
      createConsoleSink({ pretty }).write(record({ msg: 'sk-console' }))
    }
    addSink({
      name: 'broken',
      write: () => {
        throw new Error('sk-failed')
      },
    })
    createLogger('test').warn('failed')
    expect(warn).toHaveBeenCalledTimes(3)
    for (const [line] of warn.mock.calls) {
      expect(line).toContain('[redacted]')
      expect(line).not.toContain('sk-')
    }
  })

  it('snapshots an accessor even if the original record is frozen', () => {
    let value = 'safe'
    const ring = createRingBufferSink()
    ring.write(
      Object.freeze({
        ...record(),
        get detail() {
          return value
        },
      }),
    )
    value = 'sk-later'
    expect(ring.snapshot()[0]?.detail).toBe('safe')
  })

  it('does not reintroduce secrets through a getter, cycle, mutable object or custom serializer', () => {
    const nested = { value: 'initial', toJSON: () => 'sk-later' }
    const cyclic: Record<string, unknown> = { secret: 'sk-cycle' }
    cyclic.self = cyclic
    const safe = scrubLogRecord(
      record({
        nested,
        cyclic,
        broken: {
          get value() {
            throw new Error('sk-getter')
          },
        },
      }),
    )
    nested.value = 'sk-mutated'
    expect(JSON.stringify(safe)).not.toContain('sk-')
    expect(safe.broken).toBe('[redacted]')
  })
})

describe('log content by edition', () => {
  it('keeps self-hosted transcript text while masking credentials, even on a direct write', () => {
    const ring = createRingBufferSink()
    ring.write(record({ transcript: 'hello world', msg: 'failed sk-abc123' }))
    expect(ring.snapshot()[0]).toMatchObject({
      transcript: 'hello world',
      msg: 'failed [redacted]',
    })
  })

  it('hides hosted content by field name at every depth, once across all sinks', () => {
    const release = useHostedLogging()
    const other = useHostedLogging()
    try {
      release()
      release()
      const ring = createRingBufferSink()
      addSink(ring)
      const items = [{ text: 'private' }]
      createLogger('test').warn('answer', {
        prompt: 'abc',
        text: 'abc',
        body: 'abc',
        content: 'abc',
        transcript: 'abc',
        stdout: 'abc',
        items,
        metadata: [{ Text: 'abc', count: 3 }],
      })
      expect(ring.snapshot()[0]).toMatchObject({
        prompt: '[3 chars]',
        text: '[3 chars]',
        body: '[3 chars]',
        content: '[3 chars]',
        transcript: '[3 chars]',
        stdout: '[3 chars]',
        items: `[${JSON.stringify(items).length} chars]`,
        metadata: [{ Text: '[3 chars]', count: 3 }],
      })
    } finally {
      other()
      release()
    }
    expect(scrubLogRecord(record({ text: 'abc' })).text).toBe('abc')
  })
})
