/**
 * Machine queries on the daemon (POD-8022): the runner with the test kind `test.echo`, and the
 * daemon's registry against the declared kinds. The server is played by the test: it hands
 * frames in and reads the answers that go out.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asSessionId } from '@podium/model'
import {
  ASSET_SLICE_BYTES,
  FILE_READ_MAX_BYTES,
  MACHINE_QUERY_IN_FLIGHT_ON_DAEMON,
  MACHINE_QUERY_KINDS,
  type MachineQueryAnswerMessage,
  TEST_ECHO_QUERY,
} from '@podium/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DesktopManager } from '../desktop/manager'
import '../control/codex'
import '../control/credentials'
import '../control/desktop'
import '../control/desktop-sign-ins'
import '../control/discovery'
import '../control/files'
import '../control/git-queries'
import '../control/inventory'
import '../control/exec'
import '../control/transcripts'
import '../installs/control'
import '../runtime/context-reads'
import '../runtime/handlers'
import '../sandbox-git/donor'
import { createQueryKinds, machineQueryKinds, QueryFailure } from './kinds'
import { MachineQueryRunner } from './runner'

function harness() {
  const kinds = createQueryKinds()
  const signals: AbortSignal[] = []
  kinds.register(TEST_ECHO_QUERY, async (request, ctx) => {
    signals.push(ctx.signal)
    if (request.wait !== undefined) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, request.wait)
        ctx.signal.addEventListener('abort', () => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
    if (request.fail !== undefined) throw new QueryFailure(request.fail)
    return {
      text: request.text,
      ...(request.bytes === undefined ? {} : { padding: 'x'.repeat(request.bytes) }),
    }
  })
  const sent: MachineQueryAnswerMessage[] = []
  const runner = new MachineQueryRunner({
    kinds,
    send: (message) => {
      if (message.type === 'machineQueryAnswer') sent.push(message)
    },
    context: () => ({ homeDir: undefined, sessions: {} as never, workerClient: {} as never }),
  })
  const ask = (request: unknown, options: { kind?: string; timeoutMs?: number } = {}) => {
    const id = randomUUID()
    runner.onQuery({
      type: 'machineQuery',
      id,
      kind: options.kind ?? TEST_ECHO_QUERY.kind,
      request,
      timeoutMs: options.timeoutMs ?? 5_000,
    })
    return id
  }
  const answerTo = async (id: string) => {
    await vi.waitFor(() => expect(sent.some((m) => m.id === id)).toBe(true))
    return sent.find((m) => m.id === id)
  }
  return { runner, sent, signals, ask, answerTo }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('the machine query runner', () => {
  it('file.read and file.list preserve the sandbox and refuse oversized text', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'file-query-'))
    const sent: MachineQueryAnswerMessage[] = []
    const runner = new MachineQueryRunner({
      kinds: machineQueryKinds,
      send: (frame) => {
        if (frame.type === 'machineQueryAnswer') sent.push(frame)
      },
      context: () => ({ homeDir: undefined, sessions: {} as never, workerClient: {} as never }),
    })
    const root = join(dir, 'repo')
    const outside = join(dir, 'outside.txt')
    const query = async (kind: string, request: unknown) => {
      const id = randomUUID()
      runner.onQuery({ type: 'machineQuery', id, kind, request, timeoutMs: 10_000 })
      await vi.waitFor(() => expect(sent.some((frame) => frame.id === id)).toBe(true))
      expect(runner.inFlight).toBe(0)
      return sent.find((frame) => frame.id === id)!
    }
    try {
      await mkdir(root)
      await writeFile(join(root, 'a.txt'), 'hello')
      await writeFile(outside, 'outside')
      await symlink(outside, join(root, 'escape'))
      const read = { root, cwd: root, path: join(root, 'a.txt'), knownPath: false, repoRoot: root }
      expect(await query('file.read', read)).toMatchObject({
        ok: true,
        answer: { ok: true, content: 'hello' },
      })
      expect(await query('file.list', { root, repoRoot: root })).toMatchObject({
        ok: true,
        answer: { ok: true, entries: expect.arrayContaining([{ name: 'a.txt', isDir: false }]) },
      })
      for (const path of [outside, join(root, 'escape')]) {
        // A repository read never gains the session's transcript exception.
        expect(await query('file.read', { ...read, path, knownPath: true })).toMatchObject({
          ok: false,
          reason: 'forbidden',
        })
      }
      expect(
        await query('file.read', {
          sessionId: 'session',
          cwd: root,
          path: outside,
          knownPath: false,
        }),
      ).toMatchObject({ ok: false, reason: 'forbidden' })
      expect(
        await query('file.read', {
          sessionId: 'session',
          cwd: root,
          path: outside,
          knownPath: true,
        }),
      ).toMatchObject({ ok: true, answer: { content: 'outside' } })
      expect(await query('file.read', { root, path: outside })).toMatchObject({
        ok: false,
        reason: 'forbidden',
      })
      expect(await query('file.list', { root, path: dir, repoRoot: root })).toMatchObject({
        ok: false,
        reason: 'forbidden',
      })
      await writeFile(join(root, 'large.txt'), Buffer.alloc(FILE_READ_MAX_BYTES + 1, 'a'))
      const large = await query('file.read', { ...read, path: join(root, 'large.txt') })
      expect(large).toMatchObject({
        ok: false,
        reason: 'result-too-large',
        message: expect.stringContaining('too large to show'),
      })
      expect(large).not.toHaveProperty('answer')
      // JSON expansion can exceed the kind cap even below the disk byte limit.
      await writeFile(join(root, 'escaped.txt'), '\\'.repeat(FILE_READ_MAX_BYTES))
      const expanded = await query('file.read', { ...read, path: join(root, 'escaped.txt') })
      expect(expanded).toMatchObject({ ok: false, reason: 'result-too-large' })
      expect(expanded).not.toHaveProperty('answer')
    } finally {
      runner.linkDown()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('file.asset answers a slice of the bytes within the answer limit and keeps the sandbox', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asset-query-'))
    const sent: MachineQueryAnswerMessage[] = []
    const runner = new MachineQueryRunner({
      kinds: machineQueryKinds,
      send: (frame) => {
        if (frame.type === 'machineQueryAnswer') sent.push(frame)
      },
      context: () => ({ homeDir: undefined, sessions: {} as never, workerClient: {} as never }),
    })
    const query = async (request: unknown) => {
      const id = randomUUID()
      runner.onQuery({ type: 'machineQuery', id, kind: 'file.asset', request, timeoutMs: 10_000 })
      await vi.waitFor(() => expect(sent.some((frame) => frame.id === id)).toBe(true))
      return sent.find((frame) => frame.id === id)!
    }
    try {
      const root = join(dir, 'repo')
      await mkdir(root)
      // Random bytes: base64 of the largest slice must fit the kind's 4 MiB answer.
      const bytes = Buffer.alloc(ASSET_SLICE_BYTES + 1000)
      for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 7919 + 13) & 0xff
      await writeFile(join(root, 'pic.png'), bytes)
      await writeFile(join(dir, 'outside.png'), 'x')
      const slice = { root, cwd: root, knownPath: false, repoRoot: root }
      const full = await query({
        ...slice,
        path: join(root, 'pic.png'),
        offset: 0,
        length: ASSET_SLICE_BYTES,
      })
      expect(full).toMatchObject({
        ok: true,
        answer: { size: bytes.length, contentType: 'image/png' },
      })
      const answer = full.answer as { dataBase64: string }
      expect(
        Buffer.from(answer.dataBase64, 'base64').equals(bytes.subarray(0, ASSET_SLICE_BYTES)),
      ).toBe(true)
      const tail = await query({
        ...slice,
        path: join(root, 'pic.png'),
        offset: ASSET_SLICE_BYTES,
        length: ASSET_SLICE_BYTES,
      })
      expect(
        Buffer.from((tail.answer as { dataBase64: string }).dataBase64, 'base64').equals(
          bytes.subarray(ASSET_SLICE_BYTES),
        ),
      ).toBe(true)
      // A slice over the kind's limit does not fit the request.
      expect(
        await query({
          ...slice,
          path: join(root, 'pic.png'),
          offset: 0,
          length: ASSET_SLICE_BYTES + 1,
        }),
      ).toMatchObject({ ok: false, reason: 'invalid' })
      expect(
        await query({ ...slice, path: join(dir, 'outside.png'), offset: 0, length: 10 }),
      ).toMatchObject({ ok: false, reason: 'forbidden' })
      expect(
        await query({ ...slice, path: join(root, 'missing.png'), offset: 0, length: 10 }),
      ).toMatchObject({ ok: false, reason: 'failed', message: 'not found' })
      // Without the server's sandbox the daemon reads nothing.
      expect(
        await query({ root, path: join(root, 'pic.png'), offset: 0, length: 10 }),
      ).toMatchObject({ ok: false, reason: 'forbidden' })
    } finally {
      runner.linkDown()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('answers with the handler result', async () => {
    const { runner, ask, answerTo } = harness()
    const id = ask({ text: 'hello' })
    expect(await answerTo(id)).toEqual({
      type: 'machineQueryAnswer',
      id,
      ok: true,
      answer: { text: 'hello' },
    })
    expect(runner.inFlight).toBe(0)
  })

  it('refuses a kind it does not register', async () => {
    const { ask, answerTo } = harness()
    const id = ask({}, { kind: 'no.such' })
    expect(await answerTo(id)).toMatchObject({ ok: false, reason: 'unknown-kind' })
  })

  it('refuses a request that does not fit the shared shape', async () => {
    const { ask, answerTo, signals } = harness()
    const id = ask({ text: 42 })
    expect(await answerTo(id)).toMatchObject({ ok: false, reason: 'invalid' })
    expect(signals).toHaveLength(0)
  })

  it("answers a QueryFailure as failed, with the handler's message", async () => {
    const { ask, answerTo } = harness()
    const id = ask({ text: 'x', fail: 'No such folder' })
    expect(await answerTo(id)).toMatchObject({
      ok: false,
      reason: 'failed',
      message: 'No such folder',
    })
  })

  it('measures the answer against the kind bound', async () => {
    const { ask, answerTo } = harness()
    const id = ask({ text: 'x', bytes: 2_000 })
    const answer = await answerTo(id)
    expect(answer).toMatchObject({ ok: false, reason: 'result-too-large' })
    expect(answer && 'answer' in answer ? answer.answer : undefined).toBeUndefined()
  })

  it("answers timeout at the frame's limit and raises the handler's signal", async () => {
    const { ask, answerTo, signals } = harness()
    const id = ask({ text: 'x', wait: 60_000 }, { timeoutMs: 20 })
    expect(await answerTo(id)).toMatchObject({ ok: false, reason: 'timeout' })
    expect(signals[0]?.aborted).toBe(true)
  })

  it('a cancel stops the handler and answers nothing', async () => {
    const { runner, ask, sent, signals } = harness()
    const id = ask({ text: 'x', wait: 60_000 })
    await vi.waitFor(() => expect(signals).toHaveLength(1))
    runner.onCancel({ type: 'machineQueryCancel', id })
    expect(signals[0]?.aborted).toBe(true)
    expect(runner.inFlight).toBe(0)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(sent).toHaveLength(0)
  })

  it('the end of the link stops every query and answers none', async () => {
    const { runner, ask, sent, signals } = harness()
    ask({ text: 'a', wait: 60_000 })
    ask({ text: 'b', wait: 60_000 })
    await vi.waitFor(() => expect(signals).toHaveLength(2))
    runner.linkDown()
    expect(signals.every((signal) => signal.aborted)).toBe(true)
    expect(runner.inFlight).toBe(0)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(sent).toHaveLength(0)
  })

  it(`answers busy over ${MACHINE_QUERY_IN_FLIGHT_ON_DAEMON} running queries`, async () => {
    const { runner, ask, answerTo } = harness()
    for (let i = 0; i < MACHINE_QUERY_IN_FLIGHT_ON_DAEMON; i++) ask({ text: 'x', wait: 60_000 })
    expect(runner.inFlight).toBe(MACHINE_QUERY_IN_FLIGHT_ON_DAEMON)
    const id = ask({ text: 'one too many' })
    expect(await answerTo(id)).toMatchObject({ ok: false, reason: 'busy' })
    runner.linkDown()
  })

  it('answers a repeated id once', async () => {
    const { runner, sent } = harness()
    const id = randomUUID()
    const frame = {
      type: 'machineQuery' as const,
      id,
      kind: TEST_ECHO_QUERY.kind,
      request: { text: 'x', wait: 5 },
      timeoutMs: 5_000,
    }
    runner.onQuery(frame)
    runner.onQuery(frame)
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(sent).toHaveLength(1)
  })
})

describe('an idle runner', () => {
  it('holds no timer after its queries are answered, for 5 s', async () => {
    vi.useFakeTimers()
    try {
      const { runner, ask, answerTo } = harness()
      await answerTo(ask({ text: 'hi' }))
      // One that runs out its limit, which raises the handler's signal and clears its timer.
      const late = ask({ text: 'late', wait: 60_000 }, { timeoutMs: 1_000 })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(await answerTo(late)).toMatchObject({ reason: 'timeout' })
      await vi.advanceTimersByTimeAsync(5_000)
      expect(vi.getTimerCount()).toBe(0)
      expect(runner.inFlight).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('the login copy on the daemon (POD-8027)', () => {
  it('login.export reads the ticked account and login.install writes it, through the runner', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'login-query-'))
    const donorHome = join(dir, 'donor')
    const targetHome = join(dir, 'target')
    const fingerprint = createHash('sha256').update('acct-alice').digest('hex')
    const auth = JSON.stringify({
      tokens: {
        account_id: 'acct-alice',
        access_token: 'FAKE-access',
        refresh_token: 'FAKE-refresh',
        expires_at: 500,
      },
    })
    const runnerFor = (home: string | undefined) => {
      const sent: MachineQueryAnswerMessage[] = []
      const runner = new MachineQueryRunner({
        kinds: machineQueryKinds,
        send: (frame) => {
          if (frame.type === 'machineQueryAnswer') sent.push(frame)
        },
        context: () => ({
          homeDir: undefined,
          sessions: {} as never,
          workerClient: {} as never,
          ...(home === undefined
            ? {}
            : {
                credentials: () => ({
                  homeDir: home,
                  snapshotRuntime: async () => undefined,
                  reportInventory: () => {},
                }),
              }),
        }),
      })
      return async (kind: string, request: unknown) => {
        const id = randomUUID()
        runner.onQuery({ type: 'machineQuery', id, kind, request, timeoutMs: 10_000 })
        await vi.waitFor(() => expect(sent.some((frame) => frame.id === id)).toBe(true))
        return sent.find((frame) => frame.id === id)!
      }
    }
    const previousCodexHome = process.env.CODEX_HOME
    delete process.env.CODEX_HOME
    try {
      await mkdir(join(donorHome, '.codex'), { recursive: true })
      await mkdir(targetHome, { recursive: true })
      await writeFile(join(donorHome, '.codex', 'auth.json'), auth)
      const donor = runnerFor(donorHome)
      const exported = await donor('login.export', {
        kinds: ['codex'],
        expectedFingerprint: fingerprint,
      })
      expect(exported).toMatchObject({ ok: true, answer: { unavailable: [] } })
      const bundles = (exported.answer as { bundles: unknown[] }).bundles
      expect(bundles).toHaveLength(1)
      // Another account is not exported.
      expect(
        await donor('login.export', { kinds: ['codex'], expectedFingerprint: 'someone-else' }),
      ).toMatchObject({ ok: true, answer: { bundles: [], unavailable: ['codex'] } })

      const target = runnerFor(targetHome)
      expect(
        await target('login.install', { bundles, expectedFingerprint: fingerprint }),
      ).toMatchObject({ ok: true, answer: { installed: ['codex'], failed: [] } })
      expect(await readFile(join(targetHome, '.codex', 'auth.json'), 'utf8')).toContain(
        'FAKE-refresh',
      )
      // A daemon whose composition gives the handlers no ports answers `failed`.
      expect(await runnerFor(undefined)('login.export', { kinds: ['codex'] })).toMatchObject({
        ok: false,
        reason: 'failed',
        message: 'This daemon cannot reach its logins.',
      })
    } finally {
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME
      else process.env.CODEX_HOME = previousCodexHome
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe("the daemon's kinds", () => {
  it('registers every declared kind', () => {
    for (const kind of Object.values(MACHINE_QUERY_KINDS)) {
      expect(machineQueryKinds.get(kind.kind)?.spec, kind.kind).toBe(kind)
    }
  })

  it('refuses a kind registered twice', () => {
    const kinds = createQueryKinds()
    kinds.register(TEST_ECHO_QUERY, () => ({ text: '' }))
    expect(() => kinds.register(TEST_ECHO_QUERY, () => ({ text: '' }))).toThrow(/twice/)
  })

  it('dir.browse answers a folder that is not there as failed, with the reason', async () => {
    const sent: MachineQueryAnswerMessage[] = []
    const runner = new MachineQueryRunner({
      kinds: machineQueryKinds,
      send: (message) => {
        if (message.type === 'machineQueryAnswer') sent.push(message)
      },
      context: () => ({ homeDir: undefined, sessions: {} as never, workerClient: {} as never }),
    })
    const id = randomUUID()
    runner.onQuery({
      type: 'machineQuery',
      id,
      kind: MACHINE_QUERY_KINDS.dirBrowse.kind,
      request: { path: `/no/such/folder/${id}` },
      timeoutMs: 5_000,
    })
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    expect(sent[0]).toMatchObject({ id, ok: false, reason: 'failed' })
    expect(sent[0]?.ok === false && (sent[0].message ?? '').length > 0).toBe(true)
  })
})

describe('small queries use their daemon context', () => {
  it('disk estimation uses the worker supplied by this daemon', async () => {
    const runJob = vi.fn(async () => ({
      recoverableBytes: 123,
      measuredAt: '2026-12-09T00:00:00.000Z',
    }))
    const registered = machineQueryKinds.get(MACHINE_QUERY_KINDS.hostDiskReclaimEstimate.kind)!
    const answer = await registered.handler(
      { roots: ['/repo'], reclaimRoots: ['/repo/tree'] },
      {
        signal: new AbortController().signal,
        homeDir: '/home/fixture',
        sessions: {} as never,
        workerClient: { runJob } as never,
      },
    )
    expect(answer).toEqual({ recoverableBytes: 123, measuredAt: '2026-12-09T00:00:00.000Z' })
    expect(runJob).toHaveBeenCalledExactlyOnceWith(
      'reclaimDiskEstimate',
      { roots: ['/repo'], reclaimRoots: ['/repo/tree'] },
      130_000,
      false,
    )
  })
})

describe('session.snapshot on the daemon', () => {
  it.each([
    'snapshot',
    'missing',
    'failed',
  ] as const)('reads the live driver or answers no snapshot (%s)', async (mode) => {
    const sessionId = asSessionId('snapshot-session')
    const snapshot = {
      binding: {
        sessionId,
        driver: 'generic-pty',
        family: 'terminal',
        harness: 'codex',
        workdir: '/project',
        resume: null,
        process: { key: 'snapshot-process' },
        bindingVersion: 1,
      },
      state: { phase: 'working' },
      cursor: { segmentId: 'snapshot-process', components: {} },
      observerGeneration: 1,
      turnEpoch: 1,
      interactions: [],
      at: '2026-01-02T03:04:05.000Z',
    }
    const read = vi.fn(async () => {
      if (mode === 'failed') throw new Error('driver stopped')
      return snapshot
    })
    const handleFor = vi.fn(() => (mode === 'missing' ? undefined : { snapshot: read }))
    const sent: MachineQueryAnswerMessage[] = []
    const runner = new MachineQueryRunner({
      kinds: machineQueryKinds,
      send: (frame) => {
        if (frame.type === 'machineQueryAnswer') sent.push(frame)
      },
      context: () => ({
        homeDir: undefined,
        sessions: {} as never,
        workerClient: {} as never,
        agentRuntime: { handleFor } as never,
      }),
    })
    runner.onQuery({
      type: 'machineQuery',
      id: 'snapshot-query',
      kind: 'session.snapshot',
      request: { sessionId },
      timeoutMs: 10_000,
    })
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    expect(handleFor).toHaveBeenCalledWith(sessionId)
    expect(sent[0]).toEqual({
      type: 'machineQueryAnswer',
      id: 'snapshot-query',
      ok: true,
      answer: { sessionId, result: mode === 'snapshot' ? { snapshot } : { reason: 'not_running' } },
    })
    if (mode === 'missing') expect(read).not.toHaveBeenCalled()
    else expect(read).toHaveBeenCalledTimes(1)
    expect(runner.inFlight).toBe(0)
  })
})

describe('desktop.act, live control (POD-8123)', () => {
  /** The real kinds with a desktop manager whose actions the test holds and lets go. */
  function desktopRunner() {
    const desktops = new DesktopManager({
      send: () => {},
      env: () => ({}),
      platform: 'linux',
      root: join(mkdtempSync(join(tmpdir(), 'podium-desktop-act-')), 'root'),
      findXvfb: () => '/usr/bin/Xvfb',
    })
    const started: string[] = []
    const releases: (() => void)[] = []
    vi.spyOn(desktops, 'handle').mockImplementation(async (_sessionId, action) => {
      started.push(action.kind)
      await new Promise<void>((resolve) => releases.push(resolve))
      return { ok: true, desktop: { state: 'live' } }
    })
    const sent: MachineQueryAnswerMessage[] = []
    const runner = new MachineQueryRunner({
      kinds: machineQueryKinds,
      send: (message) => {
        if (message.type === 'machineQueryAnswer') sent.push(message)
      },
      context: () => ({
        homeDir: undefined,
        sessions: {} as never,
        workerClient: {} as never,
        desktops,
      }),
    })
    const act = (sessionId: string, action: unknown, seq: number) => {
      const id = randomUUID()
      runner.onQuery({
        type: 'machineQuery',
        id,
        kind: MACHINE_QUERY_KINDS.desktopAct.kind,
        request: { sessionId, action },
        timeoutMs: 5_000,
        seq,
      })
      return id
    }
    return { runner, sent, started, releases, act }
  }

  it("runs one session's actions one after another in arrival order, and drops none", async () => {
    const { sent, started, releases, act } = desktopRunner()
    const ids = [
      act('s-1', { kind: 'click', x: 1, y: 1 }, 1),
      act('s-1', { kind: 'type', text: 'hi' }, 2),
      // A number out of line is logged and run all the same.
      act('s-1', { kind: 'screenshot' }, 9),
    ]
    await vi.waitFor(() => expect(started).toEqual(['click']))
    releases.shift()?.()
    await vi.waitFor(() => expect(started).toEqual(['click', 'type']))
    releases.shift()?.()
    await vi.waitFor(() => expect(started).toEqual(['click', 'type', 'screenshot']))
    releases.shift()?.()
    await vi.waitFor(() => expect(sent).toHaveLength(3))
    expect(sent.map((m) => m.id)).toEqual(ids)
    expect(sent.every((m) => m.ok)).toBe(true)
  })

  it("another session's desktop does not wait in the line", async () => {
    const { started, releases, act } = desktopRunner()
    act('s-1', { kind: 'click', x: 1, y: 1 }, 1)
    act('s-2', { kind: 'status' }, 2)
    await vi.waitFor(() => expect(started).toEqual(['click', 'status']))
    for (const release of releases) release()
  })

  it('a daemon that runs no desktops says so, never waiting for the time limit', async () => {
    const sent: MachineQueryAnswerMessage[] = []
    const runner = new MachineQueryRunner({
      kinds: machineQueryKinds,
      send: (message) => {
        if (message.type === 'machineQueryAnswer') sent.push(message)
      },
      context: () => ({ homeDir: undefined, sessions: {} as never, workerClient: {} as never }),
    })
    runner.onQuery({
      type: 'machineQuery',
      id: randomUUID(),
      kind: MACHINE_QUERY_KINDS.desktopAct.kind,
      request: { sessionId: 's-1', action: { kind: 'status' } },
      timeoutMs: 5_000,
      seq: 1,
    })
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    expect(sent[0]).toMatchObject({
      ok: true,
      answer: { ok: false, desktop: { state: 'unavailable' } },
    })
  })
})
