import { describe, expect, it } from 'vitest'
import { buildRecord, describeError, RESERVED_KEYS, serializeError, toNdjson } from './record'
import { useHostedLogging } from './scrub'

describe('serializeError', () => {
  it.each([
    'error',
    'forwarded',
    'string',
  ] as const)('drops bound parameters from a hosted %s and its stack', (shape) => {
    const marker = 'private-logger-body-marker'
    const message = `Failed query: insert into messages values ($1)\nparams: ${marker}\nmore content`
    const error = new Error(message, { cause: new Error('unique constraint failed') })
    const value =
      shape === 'error'
        ? error
        : shape === 'string'
          ? message
          : { name: 'Error', message, stack: error.stack, cause: error.cause }
    const release = useHostedLogging()
    try {
      expect(JSON.stringify(serializeError(value))).not.toContain(marker)
      expect(describeError(new Error('job failed', { cause: value }))).not.toContain(marker)
      if (shape !== 'string') {
        expect(serializeError(value).cause?.message).toBe('unique constraint failed')
      }
    } finally {
      release()
    }
  })

  it('keeps name, message and stack of a real Error', () => {
    const err = new TypeError('bad shape')
    const serialized = serializeError(err)
    expect(serialized.name).toBe('TypeError')
    expect(serialized.message).toBe('bad shape')
    expect(serialized.stack).toContain('bad shape')
  })

  it('keeps query diagnostics in self-hosted logging', () => {
    const error = new Error('Failed query: select $1\nparams: local-diagnostic')
    const serialized = serializeError(error)
    expect(serialized.message).toBe(error.message)
    expect(serialized.stack).toBe(error.stack)
  })

  it('drops a forwarded parameter dump present only in its hosted stack', () => {
    const release = useHostedLogging()
    try {
      const serialized = serializeError({
        name: 'Error',
        message: 'query failed',
        stack: 'Error: query failed\nparams: private-stack-marker',
      })
      expect(serialized.stack).toBeUndefined()
      expect(JSON.stringify(serialized)).not.toContain('private-stack-marker')
    } finally {
      release()
    }
  })

  it('serializes a nested cause', () => {
    const serialized = serializeError(new Error('outer', { cause: new Error('inner') }))
    expect(serialized.cause?.message).toBe('inner')
  })

  it('stops recursing on a self-referential cause', () => {
    const err = new Error('loop') as Error & { cause?: unknown }
    err.cause = err
    expect(() => serializeError(err)).not.toThrow()
  })

  it('describes a thrown non-Error without losing its value', () => {
    const serialized = serializeError('just a string')
    expect(serialized.name).toBe('NonError')
    expect(serialized.message).toBe('just a string')
    expect(serialized.stack).toBeUndefined()
  })

  it('passes an ALREADY-SERIALIZED error through instead of re-wrapping it', () => {
    // The shape a forwarded browser crash arrives in: it crossed a JSON
    // boundary, so it is a plain object and not an Error. Treated as a
    // NonError, it became `{name:'NonError', message:'{"name":"TypeError",…}'}`
    // — the stack stops being a stack, and a server relogging a client's `err`
    // double-wraps it.
    const forwarded = { name: 'TypeError', message: 'x is not a function', stack: 'at foo:1:1' }
    const serialized = serializeError(forwarded)
    expect(serialized).toEqual(forwarded)
  })

  it('recurses into the cause of an already-serialized error', () => {
    const serialized = serializeError({
      name: 'FetchError',
      message: 'upload failed',
      cause: { name: 'TypeError', message: 'body is null' },
    })
    expect(serialized.cause).toEqual({ name: 'TypeError', message: 'body is null' })
  })

  it('still calls a look-alike without a string name and message a NonError', () => {
    const serialized = serializeError({ name: 404, message: 'not found' })
    expect(serialized.name).toBe('NonError')
  })
})

describe('buildRecord', () => {
  const base = { level: 'warn' as const, ns: 'daemon:pty', msg: 'resize dropped' }

  it('will not let the process context forge ns, ts, level or msg', () => {
    // ProcessContext has an index signature, so the type system does not stop
    // this. It is worse than the same trick from a call site: the context is
    // set once at boot, so a forged `ns` would silently misattribute EVERY
    // record the process goes on to emit, and `ns` is the column every query
    // groups by.
    const record = buildRecord({
      ...base,
      fields: {},
      context: { ns: 'SPOOFED', ts: 'bogus', level: 'trace', msg: 'hijacked', role: 'daemon' },
    })
    expect(record.ns).toBe('daemon:pty')
    expect(record.msg).toBe('resize dropped')
    expect(record.level).toBe('warn')
    expect(record.ts).not.toBe('bogus')
    // role and v are the context's own to set — that is what it is for.
    expect(record.role).toBe('daemon')
  })

  it('freezes records under the ambient test env, with nothing opting in', () => {
    // Deliberately does NOT call setRecordFreezing: this asserts the ENV
    // DETECTION, not the override. Without it the whole no-mutation guard
    // would be inert everywhere except the one test that forces it on, which
    // is the failure mode of every dev-only check.
    expect(Object.isFrozen(buildRecord({ ...base, fields: {}, context: {} }))).toBe(true)
  })

  it('stamps an ISO-8601 timestamp with millisecond precision', () => {
    const record = buildRecord({ ...base, fields: {}, context: {} })
    expect(record.ts).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  })

  it('carries free-form fields alongside the process context', () => {
    const record = buildRecord({
      ...base,
      fields: { sessionId: 's1', attempt: 2 },
      context: { role: 'daemon', v: '0.1.3' },
    })
    expect(record).toMatchObject({
      level: 'warn',
      ns: 'daemon:pty',
      msg: 'resize dropped',
      sessionId: 's1',
      attempt: 2,
      role: 'daemon',
      v: '0.1.3',
    })
  })

  it('serializes an Error passed as the err field', () => {
    const record = buildRecord({ ...base, fields: { err: new Error('boom') }, context: {} })
    expect(record.err).toEqual(expect.objectContaining({ name: 'Error', message: 'boom' }))
  })

  it('refuses to let a caller field overwrite a reserved key', () => {
    const record = buildRecord({
      ...base,
      fields: { ns: 'spoofed', level: 'error', ts: 'nope', msg: 'nope' },
      context: {},
    })
    expect(record.ns).toBe('daemon:pty')
    expect(record.level).toBe('warn')
    expect(record.msg).toBe('resize dropped')
    expect(record.ts).not.toBe('nope')
  })

  it('names the reserved keys the spec reserves', () => {
    expect([...RESERVED_KEYS].sort()).toEqual(['err', 'level', 'msg', 'ns', 'role', 'ts', 'v'])
  })
})

describe('toNdjson', () => {
  it('emits one newline-terminated JSON object leading with ts, level, ns, msg', () => {
    const line = toNdjson(
      buildRecord({
        level: 'warn',
        ns: 'daemon:pty',
        msg: 'resize dropped',
        fields: { sessionId: 's1' },
        context: { role: 'daemon', v: '0.1.3' },
      }),
    )
    expect(line.endsWith('\n')).toBe(true)
    expect(Object.keys(JSON.parse(line)).slice(0, 4)).toEqual(['ts', 'level', 'ns', 'msg'])
  })

  it('survives a circular field rather than throwing at the call site', () => {
    const circular: Record<string, unknown> = {}
    circular.self = circular
    const line = toNdjson(
      buildRecord({ level: 'info', ns: 'x', msg: 'm', fields: { circular }, context: {} }),
    )
    expect(() => JSON.parse(line)).not.toThrow()
    expect(JSON.parse(line).msg).toBe('m')
  })
})

describe('describeError', () => {
  it('renders a lone error as its own message', () => {
    expect(describeError(new Error('the feed manifest was not published'))).toBe(
      'the feed manifest was not published',
    )
  })

  it('renders the cause chain oldest-last, which is the sentence an operator needs', () => {
    // The POD-3802 shape: Drizzle's generic wrapper over the executor's refusal.
    // The wrapper alone is what the update panel showed for a day.
    const refusal = new Error('transaction 4 has an open nested scope (5)')
    refusal.name = 'ParallelNestedTransactionError'
    const thrown = new Error('Failed query: insert into "locks"', { cause: refusal })
    expect(describeError(thrown)).toBe(
      'Failed query: insert into "locks" ← ParallelNestedTransactionError: transaction 4 has an ' +
        'open nested scope (5)',
    )
  })

  it('names a plain Error by its message alone, and any other class by class and message', () => {
    expect(describeError(new TypeError('x is not a function'))).toBe(
      'TypeError: x is not a function',
    )
  })

  it('stops at the same depth the serializer does, and says that it stopped', () => {
    let deepest = new Error('root')
    for (let level = 6; level > 0; level--) {
      deepest = new Error(`level ${level}`, { cause: deepest })
    }
    const described = describeError(deepest)
    expect(described.startsWith('level 1 ← level 2 ← level 3 ← level 4 ← level 5 ← level 6')).toBe(
      true,
    )
    expect(described).not.toContain('root')
    expect(described.endsWith(' ← …')).toBe(true)
  })

  it('terminates on a self-referential cause', () => {
    const err = new Error('loop') as Error & { cause?: unknown }
    err.cause = err
    // One link, then the marker: a chain that only repeats itself has nothing
    // more to say, and the marker is still honest that the walk stopped early.
    expect(describeError(err)).toBe('loop ← …')
  })

  it('describes a thrown non-Error without losing its value', () => {
    expect(describeError('just a string')).toBe('just a string')
    expect(describeError({ code: 17 })).toBe('{"code":17}')
    expect(describeError(undefined)).toBe('undefined')
  })

  it('walks the cause of an already-serialized error from across a process boundary', () => {
    expect(
      describeError({
        name: 'FetchError',
        message: 'upload failed',
        cause: { name: 'TypeError', message: 'body is null' },
      }),
    ).toBe('FetchError: upload failed ← TypeError: body is null')
  })

  it('skips a cause that only repeats its own wrapper message', () => {
    // Drizzle wraps with `Failed query: <sql>` and some drivers rewrap the same
    // text. A chain that says one thing twice reads as two failures.
    const inner = new Error('database is locked')
    const outer = new Error('database is locked', { cause: inner })
    expect(describeError(outer)).toBe('database is locked')
  })
})

describe('a schema error (POD-8679)', () => {
  // A ZodError's message formats every issue: one per failing element of a hostile
  // frame. Shaped like one here, with a message that must never be read.
  const schemaError = (count: number) => {
    const err = new Error('unused')
    err.name = 'ZodError'
    Object.defineProperty(err, 'message', {
      get() {
        throw new Error('the formatted message was read')
      },
    })
    Object.assign(err, {
      issues: Array.from({ length: count }, (_, i) => ({
        code: 'invalid_type',
        path: ['bindingSessionIds', i],
        message: 'Expected string, received number',
      })),
    })
    return err
  }

  it('is serialized by its issue count and first issues, never its message', () => {
    const serialized = serializeError(schemaError(500_000))
    expect(serialized.name).toBe('ZodError')
    expect(serialized.stack).toBeUndefined()
    expect(serialized.message).toBe(
      '500000 schema issue(s): invalid_type at bindingSessionIds.0: Expected string, received number; ' +
        'invalid_type at bindingSessionIds.1: Expected string, received number; ' +
        'invalid_type at bindingSessionIds.2: Expected string, received number; +499997 more',
    )
    expect(toNdjson(buildRecordFor(schemaError(500_000))).length).toBeLessThan(2_000)
  })
})

function buildRecordFor(err: Error) {
  return buildRecord({
    level: 'warn',
    ns: 'server:gateway',
    msg: 'dropped a malformed frame',
    fields: { kind: 'daemon', err },
    context: {},
  })
}
