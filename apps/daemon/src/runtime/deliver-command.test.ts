/**
 * A QUEUED MESSAGE REACHES ITS SESSION AS A MACHINE COMMAND, ON THE DAEMON (POD-8062).
 *
 * The kind's `run` with a stub driver handle and stub command files: what it reads, what it hands
 * the delivery queue (`sendRuntimeTurn`), and how each answer ends the command. The runner's own
 * restart rules are tested in `machine-commands/runner.test.ts`; the delivery queue's dedup by row
 * id in `packages/harness/src/driver/delivery-queue.test.ts`.
 */
import type { SessionId } from '@podium/model'
import type {
  SessionDeliverCommandBody,
  SessionRetractCommandBody,
  TurnReceipt,
} from '@podium/protocol/daemon'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CommandRunContext } from '../machine-commands/kinds'
import {
  SESSION_DELIVER_WAIT_MS,
  type SessionDeliverCommandDeps,
  sessionCustodyCommand,
  sessionDeliverCommand,
  sessionRetractCommand,
} from './deliver-command'
import type { RuntimeTurnRequest } from './handlers'

const SESSION = 'session-deliver-command' as SessionId
const QUEUED: TurnReceipt = {
  outcome: 'queued',
  position: 1,
  deliveredAs: 'queue',
  at: '2026-12-10T10:00:00.000Z',
}

const body = (over: Partial<SessionDeliverCommandBody> = {}): SessionDeliverCommandBody => ({
  sessionId: SESSION,
  rowId: 'row-1',
  origin: 'human',
  delivery: 'when-ready',
  ...over,
})

function context(
  files: Record<string, Uint8Array | Error>,
  signal: AbortSignal = new AbortController().signal,
): CommandRunContext & { reads: string[] } {
  const reads: string[] = []
  return {
    commandId: 'deliver:row-1:1',
    partition: `session:${SESSION}`,
    signal,
    repeated: false,
    progress: () => {},
    reads,
    readFile: async (name) => {
      reads.push(name)
      const file = files[name]
      if (file === undefined) throw new Error(`no-such-file ${name}`)
      if (file instanceof Error) throw file
      return file
    },
    // A delivery writes no files back.
    writeFile: async () => {
      throw new Error('unused')
    },
    writtenFile: async () => undefined,
    readFileTo: async () => {
      throw new Error('unused')
    },
  }
}

const text = (s: string) => new TextEncoder().encode(s)

interface Fixture {
  readonly deps: SessionDeliverCommandDeps
  readonly sent: RuntimeTurnRequest[]
  readonly landed: { id: string; filename: string; bytes: string }[]
  holding: boolean
  notify(): void
}

function fixture(
  opts: { receipt?: TurnReceipt; landFails?: boolean; holding?: boolean } = {},
): Fixture {
  const listeners = new Set<(id: SessionId) => void>()
  const f: Fixture = {
    sent: [],
    landed: [],
    holding: opts.holding ?? true,
    notify: () => {
      for (const listener of listeners) listener(SESSION)
    },
    deps: {
      handle: () => (f.holding ? {} : undefined),
      onStateChange: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      landUpload: async ({ source }) => {
        if (opts.landFails) throw new Error('disk full')
        f.landed.push({
          id: source.id,
          filename: source.filename,
          bytes: new TextDecoder().decode(source.bytes),
        })
        return {
          id: source.id,
          path: `/state/uploads/${source.id}-${source.filename}`,
          filename: source.filename,
          mediaType: source.mediaType,
          kind: 'image',
        } as never
      },
      send: async (turn) => {
        f.sent.push(turn)
        return opts.receipt ?? QUEUED
      },
    },
  }
  return f
}

describe('session.deliver on the daemon', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('reads the text file and hands the row to the delivery queue under its row id', async () => {
    const f = fixture()
    const kind = sessionDeliverCommand(f.deps)
    const ctx = context({ text: text('hello agent') })
    const outcome = await kind.run(
      body({
        recovery: true,
        deliveryJournal: 'journal-a',
        initialPrompt: true,
        setupNotice: 'Setup failed. See setup.log.',
      }),
      ctx,
    )
    expect(outcome).toEqual({ state: 'succeeded', result: { receipt: QUEUED } })
    expect(ctx.reads).toEqual(['text'])
    expect(f.sent).toEqual([
      expect.objectContaining({
        sessionId: SESSION,
        turnId: 'row-1',
        rowId: 'row-1',
        text: 'Setup failed. See setup.log.\nhello agent',
        origin: 'human',
        delivery: 'when-ready',
        deliveryRecovery: true,
        deliveryJournal: 'journal-a',
        initialPrompt: true,
      }),
    ])
    // The repeat rule: the delivery queue dedups by row id and keeps a journal.
    expect(kind.onRestart).toBe('repeat')
  })

  it('types exactly continue + CR stamped auto_continue into a driverless shell', async () => {
    const f = fixture({ holding: false })
    const typed: { data: string; origin: string }[] = []
    f.deps.shell = async () => ({
      write: (bytes, origin) => typed.push({ data: new TextDecoder().decode(bytes), origin }),
      waitingForAnswer: () => false,
    })
    const outcome = await sessionDeliverCommand(f.deps).run(
      body({ origin: 'auto_continue' }),
      context({ text: text('continue') }),
    )
    expect(outcome).toEqual({ state: 'succeeded', result: { shellInput: 'typed' } })
    expect(typed).toEqual([{ data: 'continue\r', origin: 'auto_continue' }])
    expect(f.sent).toEqual([])
  })

  it.each([
    'restart',
    'recovery',
  ] as const)('does not retype an ambiguous shell retry after %s', async (repeat) => {
    const f = fixture({ holding: false })
    const write = vi.fn()
    f.deps.shell = async () => ({ write, waitingForAnswer: () => false })
    const ctx = { ...context({ text: text('continue') }), repeated: repeat === 'restart' }
    expect(
      await sessionDeliverCommand(f.deps).run(
        body({ origin: 'auto_continue', recovery: repeat === 'recovery' }),
        ctx,
      ),
    ).toEqual({ state: 'failed', reason: 'unverified' })
    expect(write).not.toHaveBeenCalled()
  })

  it('refuses a shell retry with no live terminal without waiting for a driver', async () => {
    const f = fixture({ holding: false })
    f.deps.shell = async () => null
    expect(
      await sessionDeliverCommand(f.deps).run(
        body({ origin: 'auto_continue' }),
        context({ text: text('continue') }),
      ),
    ).toEqual({ state: 'failed', reason: 'not_running' })
    expect(f.sent).toEqual([])
  })

  it.each([
    ['single-line', 'ls\x1b[201~ -la', '\x1b[200~ls[201~ -la\x1b[201~'],
    ['multi-line', 'a\nb', '\x1b[200~a\nb\x1b[201~'],
  ])('types %s chat text into a shell as a paste, then Enter', async (_kind, message, paste) => {
    const f = fixture({ holding: false })
    const typed: { data: string; origin: string }[] = []
    f.deps.shell = async () => ({
      write: (bytes, origin) => typed.push({ data: new TextDecoder().decode(bytes), origin }),
      waitingForAnswer: () => false,
    })
    const outcome = await sessionDeliverCommand(f.deps).run(
      body({ origin: 'mail' }),
      context({ text: text(message) }),
    )
    expect(outcome).toEqual({ state: 'succeeded', result: { shellInput: 'typed' } })
    // The control character that could close the envelope is gone (the paste boundary).
    expect(typed).toEqual([
      { data: paste, origin: 'mail' },
      { data: '\r', origin: 'mail' },
    ])
    expect(f.sent).toEqual([])
  })

  it("presses the shell's interrupt key before an interrupt delivery", async () => {
    const f = fixture({ holding: false })
    const typed: string[] = []
    f.deps.shell = async () => ({
      write: (bytes) => typed.push(new TextDecoder().decode(bytes)),
      waitingForAnswer: () => false,
    })
    await sessionDeliverCommand(f.deps).run(
      body({ origin: 'mail', delivery: 'interrupt' }),
      context({ text: text('stop') }),
    )
    expect(typed).toEqual(['\x03', '\x1b[200~stop\x1b[201~', '\r'])
  })

  it('types nothing into a shell a menu holds, and answers needs_user', async () => {
    const f = fixture({ holding: false })
    const write = vi.fn()
    f.deps.shell = async () => ({ write, waitingForAnswer: () => true })
    expect(
      await sessionDeliverCommand(f.deps).run(
        body({ origin: 'human' }),
        context({ text: text('y') }),
      ),
    ).toEqual({ state: 'failed', reason: 'needs_user' })
    expect(write).not.toHaveBeenCalled()
  })

  it('types no attachment into a shell', async () => {
    const f = fixture({ holding: false })
    const write = vi.fn()
    f.deps.shell = async () => ({ write, waitingForAnswer: () => false })
    expect(
      await sessionDeliverCommand(f.deps).run(
        body({
          origin: 'human',
          attachments: [{ id: 'up-1', filename: 'a.png', mediaType: 'image/png', kind: 'image' }],
        }),
        context({ text: text('look') }),
      ),
    ).toEqual({ state: 'failed', reason: 'unsupported' })
    expect(write).not.toHaveBeenCalled()
  })

  it('lands a held upload under its own id before the turn, and passes a present path as is', async () => {
    const f = fixture()
    const ctx = context({ text: text('look'), 'upload-1': text('PNGBYTES') })
    const outcome = await sessionDeliverCommand(f.deps).run(
      body({
        attachments: [
          {
            id: 'a0',
            path: '/repo/a.txt',
            filename: 'a.txt',
            mediaType: 'text/plain',
            kind: 'file',
          },
          {
            id: '6f1f4a5e-1b1c-4c55-9a40-6d0f6e7b1a11',
            filename: 'shot.png',
            mediaType: 'image/png',
            kind: 'image',
          },
        ],
      }),
      ctx,
    )
    expect(outcome.state).toBe('succeeded')
    expect(ctx.reads).toEqual(['text', 'upload-1'])
    expect(f.landed).toEqual([
      { id: '6f1f4a5e-1b1c-4c55-9a40-6d0f6e7b1a11', filename: 'shot.png', bytes: 'PNGBYTES' },
    ])
    expect(f.sent[0]?.attachments).toEqual([
      expect.objectContaining({ id: 'a0', path: '/repo/a.txt' }),
      expect.objectContaining({
        id: '6f1f4a5e-1b1c-4c55-9a40-6d0f6e7b1a11',
        path: '/state/uploads/6f1f4a5e-1b1c-4c55-9a40-6d0f6e7b1a11-shot.png',
      }),
    ])
  })

  it('a text the server no longer gives ends it file-gone, and nothing is typed', async () => {
    const f = fixture()
    const outcome = await sessionDeliverCommand(f.deps).run(body(), context({}))
    expect(outcome).toEqual({ state: 'failed', reason: 'file-gone' })
    expect(f.sent).toEqual([])
  })

  it('an upload the server no longer gives ends it file-gone, and nothing is typed', async () => {
    const f = fixture()
    const outcome = await sessionDeliverCommand(f.deps).run(
      body({
        attachments: [{ id: 'u', filename: 'x.png', mediaType: 'image/png', kind: 'image' }],
      }),
      context({ text: text('x'), 'upload-0': new Error('no-such-file') }),
    )
    expect(outcome).toEqual({ state: 'failed', reason: 'file-gone' })
    expect(f.sent).toEqual([])
  })

  it('an upload that cannot be landed ends it staging_failed, and nothing is typed', async () => {
    const f = fixture({ landFails: true })
    const outcome = await sessionDeliverCommand(f.deps).run(
      body({
        attachments: [{ id: 'u', filename: 'x.png', mediaType: 'image/png', kind: 'image' }],
      }),
      context({ text: text('x'), 'upload-0': text('b') }),
    )
    expect(outcome).toMatchObject({ state: 'failed', reason: 'staging_failed' })
    expect(f.sent).toEqual([])
  })

  it('a refused receipt ends it failed with the refusal reason; an unproven one unverified', async () => {
    const refused: TurnReceipt = {
      outcome: 'refused',
      refusal: { reason: 'needs_user', detail: 'sign in' },
    }
    expect(
      await sessionDeliverCommand(fixture({ receipt: refused }).deps).run(
        body(),
        context({ text: text('x') }),
      ),
    ).toEqual({ state: 'failed', reason: 'needs_user', result: { receipt: refused } })
    const unverified: TurnReceipt = {
      outcome: 'unverified',
      deliveredAs: 'when-ready',
      verificationWindowMs: 10,
      at: '2026-12-10T10:00:00.000Z',
    }
    expect(
      await sessionDeliverCommand(fixture({ receipt: unverified }).deps).run(
        body(),
        context({ text: text('x') }),
      ),
    ).toEqual({ state: 'failed', reason: 'unverified', result: { receipt: unverified } })
  })

  describe('a session this daemon does not drive yet', () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })

    it('waits for its driver and delivers once the driver is there (just inside the limit)', async () => {
      const f = fixture({ holding: false })
      const done = sessionDeliverCommand(f.deps).run(body(), context({ text: text('late') }))
      await vi.advanceTimersByTimeAsync(SESSION_DELIVER_WAIT_MS - 1)
      expect(f.sent).toEqual([])
      f.holding = true
      f.notify()
      expect(await done).toMatchObject({ state: 'succeeded' })
      expect(f.sent.map((turn) => turn.text)).toEqual(['late'])
    })

    it('ends it not_running at the limit, and nothing is read or typed', async () => {
      const f = fixture({ holding: false })
      const ctx = context({ text: text('never') })
      const done = sessionDeliverCommand(f.deps).run(body(), ctx)
      await vi.advanceTimersByTimeAsync(SESSION_DELIVER_WAIT_MS)
      expect(await done).toEqual({ state: 'failed', reason: 'not_running' })
      expect(ctx.reads).toEqual([])
      expect(f.sent).toEqual([])
      // Too late: a driver after the limit changes nothing.
      f.holding = true
      f.notify()
      expect(f.sent).toEqual([])
    })

    it('finds a driver at its periodic look even with no state change heard', async () => {
      const f = fixture({ holding: false })
      const done = sessionDeliverCommand({ ...f.deps, onStateChange: undefined }).run(
        body(),
        context({ text: text('looked') }),
      )
      await vi.advanceTimersByTimeAsync(100)
      f.holding = true
      await vi.advanceTimersByTimeAsync(1_000)
      expect(await done).toMatchObject({ state: 'succeeded' })
    })

    it('a cancel while waiting ends it cancelled, and nothing is typed', async () => {
      const f = fixture({ holding: false })
      const abort = new AbortController()
      const done = sessionDeliverCommand(f.deps).run(
        body(),
        context({ text: text('x') }, abort.signal),
      )
      await vi.advanceTimersByTimeAsync(1_000)
      abort.abort()
      expect(await done).toEqual({ state: 'cancelled' })
      expect(f.sent).toEqual([])
    })
  })
})

describe('session.retract on the daemon', () => {
  const retract: SessionRetractCommandBody = { sessionId: SESSION, rowId: 'row-1' }
  const kindWith = (answer: unknown) =>
    sessionRetractCommand({
      handle: () => ({ cancelDelivery: vi.fn(async () => answer as never) }),
    })

  it('a row pulled back before typing is withdrawn', async () => {
    expect(await kindWith({ ok: true }).run(retract, context({}))).toEqual({
      state: 'succeeded',
      result: { withdrawn: true },
    })
  })

  it('a row already typing is not withdrawn, and says how far it got', async () => {
    expect(
      await kindWith({ reason: 'busy', detail: 'typing', tooLate: 'typing' }).run(
        retract,
        context({}),
      ),
    ).toEqual({ state: 'succeeded', result: { withdrawn: false, tooLate: 'typing' } })
  })

  it('no driver ends it not_running', async () => {
    expect(
      await sessionRetractCommand({ handle: () => undefined }).run(retract, context({})),
    ).toEqual({ state: 'failed', reason: 'not_running' })
  })

  it('a refusal without a stage ends it failed with the reason', async () => {
    expect(await kindWith({ reason: 'busy', detail: 'no' }).run(retract, context({}))).toEqual({
      state: 'failed',
      reason: 'busy',
    })
  })
})

/**
 * WHICH ROWS THIS MACHINE HOLDS (POD-9031). A check answers the live queue's rows and the named
 * rows whose outcome is journaled; a release answers which named rows typing started for, takes
 * a row a still-running queue holds out silently, and forgets the journal records only once its
 * answer is saved.
 */
describe('session.custody on the daemon', () => {
  type Record = { typingStarted: boolean; outcome?: { outcome: string } }
  const journalOf = (records: { [rowId: string]: Record }) => {
    const forgotten: string[] = []
    return {
      forgotten,
      journal: {
        read: (rowId: string) => records[rowId] as never,
        forget: (rowId: string) => {
          forgotten.push(rowId)
        },
      },
    }
  }

  it('a check answers the rows the queue holds and the named rows it settled a moment ago', async () => {
    const { journal } = journalOf({
      'row-settled': { typingStarted: true, outcome: { outcome: 'delivered' } },
      'row-lost': { typingStarted: false },
    })
    const kind = sessionCustodyCommand({
      handle: () => ({ heldDeliveries: () => ['row-held'] }),
      journal: () => journal,
    })
    const end = await kind.run(
      { sessionId: SESSION, rowIds: ['row-held', 'row-settled', 'row-lost'] },
      context({}),
    )
    expect(end).toEqual({ state: 'succeeded', result: { held: ['row-held', 'row-settled'] } })
  })

  it('a check with no driver ends not_running, after waiting for one', async () => {
    const kind = sessionCustodyCommand({ handle: () => undefined, waitMs: 20, checkMs: 5 })
    expect(await kind.run({ sessionId: SESSION, rowIds: ['row-1'] }, context({}))).toEqual({
      state: 'failed',
      reason: 'not_running',
    })
  })

  it('a release says which rows typing started for, and forgets them once its answer is saved', async () => {
    const { journal, forgotten } = journalOf({
      'row-started': { typingStarted: true },
      'row-stored': { typingStarted: false },
    })
    const kind = sessionCustodyCommand({ handle: () => undefined, journal: () => journal })
    const release = {
      sessionId: SESSION,
      release: true,
      rowIds: ['row-started', 'row-stored', 'row-unknown'],
    }
    expect(await kind.run(release, context({}))).toEqual({
      state: 'succeeded',
      result: { held: [], started: ['row-started'] },
    })
    // A release a restart interrupted runs again on the same records.
    expect(forgotten).toEqual([])
    await kind.resultSaved?.(release, context({}))
    expect(forgotten).toEqual(['row-started', 'row-stored', 'row-unknown'])
  })

  it('a release takes a row out of a still-running queue, and leaves one being typed', async () => {
    const { journal, forgotten } = journalOf({ 'row-waiting': { typingStarted: false } })
    const queue = new Set(['row-waiting', 'row-typing'])
    const kind = sessionCustodyCommand({
      handle: () => ({
        heldDeliveries: () => [...queue],
        releaseDelivery: (rowId: string) => {
          if (rowId === 'row-typing') return 'typing'
          queue.delete(rowId)
          return 'released'
        },
      }),
      journal: () => journal,
    })
    const release = { sessionId: SESSION, release: true, rowIds: ['row-waiting', 'row-typing'] }
    expect(await kind.run(release, context({}))).toEqual({
      state: 'succeeded',
      result: { held: ['row-typing'], started: [] },
    })
    await kind.resultSaved?.(release, context({}))
    expect(forgotten).toEqual(['row-waiting'])
  })
})
