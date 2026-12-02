import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { acceptAgentObservation } from '@podium/harness'
import { ensurePodiumCodexHooks } from '@podium/harness/adapters/codex/instrumentation'
import { testHarnessContext } from '@podium/harness/driver/testing'
import type { StatTick } from '@podium/harness/store'
import { asSessionId } from '@podium/model'
import type { DurableAttachment } from '@podium/process/durable'
import type { AgentObservation } from '@podium/protocol'
import type { DaemonMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'

// Only the OS answers are fixtures. Exercise the real owned resolver, adapter,
// the daemon's own rebind and verdicts, bootstrap fold, and transcript tail together.
const os = vi.hoisted(() => ({ paths: new Map<number, string[]>(), started: '', calls: 0 }))
vi.mock('../../../packages/harness/src/adapters/codex/owned-rollout.js', async (original) => {
  const actual =
    await original<typeof import('../../../packages/harness/src/adapters/codex/owned-rollout.js')>()
  return {
    ...actual,
    createOwnedCodexRolloutResolver: (
      input: Parameters<typeof actual.createOwnedCodexRolloutResolver>[0],
    ) =>
      actual.createOwnedCodexRolloutResolver({
        ...input,
        platform: 'darwin',
        inspect: async (command, args) => {
          os.calls++
          if (command === 'ps') return `${args[1]} 1 ${os.started}\n`
          if (command === 'pgrep') return ''
          if (command === 'lsof')
            return (
              `p${args[3]}\0\n` +
              (os.paths.get(Number(args[3])) ?? []).map((path, i) => `f${i}\0n${path}\0\n`).join('')
            )
          throw new Error('unexpected OS query')
        },
      }),
  }
})

import { createSessionObservers, type ObserverReport } from './session-observers'

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  os.paths.clear()
  os.calls = 0
  vi.useRealTimers()
})

async function setup(reattach: boolean, redirected = false, untrusted = false) {
  const home = await mkdtemp(join(tmpdir(), 'codex-recovery-flow-'))
  cleanups.push(() => rm(home, { recursive: true, force: true }))
  const nativeHome = join(home, redirected ? 'account-codex' : '.codex')
  const sessions = join(nativeHome, 'sessions')
  await mkdir(sessions, { recursive: true })
  if (untrusted) {
    const installed = await ensurePodiumCodexHooks({
      homeDir: dirname(nativeHome),
      codexHome: nativeHome,
      verifiedVersion: 'codex-cli 0.162.0',
    })
    expect(installed).toMatchObject({ installed: true, trusted: false })
  }
  const now = Math.floor(Date.now() / 1_000) * 1_000
  const originalStartedAt = reattach ? now - 60_000 : now
  const [weekday, day, month, year, time] = new Date(originalStartedAt).toUTCString().split(' ')
  os.started = `${weekday?.slice(0, 3)} ${month} ${day} ${time} ${year}`
  const watchers = new Set<() => void>()
  const statTick: StatTick = {
    subscribe(watcher) {
      watchers.add(watcher)
      return () => watchers.delete(watcher)
    },
  }
  // What the observers send, plus what they hand on in-process since POD-7682: each causal
  // observation (to the session's driver) and each provider rebound report.
  const sent: Array<DaemonMessage | ObserverReport> = []
  const observations: AgentObservation[] = []
  const observers = createSessionObservers({
    send: (message) => sent.push(message),
    onObservation: (observation) => observations.push(observation),
    reportStored: (message) => sent.push(message),
    statTick,
    ...(redirected ? {} : { homeDir: home }),
    onTranscriptDirty: vi.fn(),
    cwdTracker: { onHookCwd: vi.fn(async () => {}) },
  })
  const sessionId = asSessionId(`recovery-${randomUUID()}`)
  cleanups.push(() => observers.clearSession(sessionId))
  let exit = () => {}
  let lost = () => {}
  let pid = 101
  const session: DurableAttachment = {
    get pid() {
      return pid
    },
    holdsWriterLease: () => true,
    onFrame: () => () => {},
    onExit: (cb) => {
      exit = () => cb(0)
      return () => {}
    },
    onLeaseLost: (cb) => {
      lost = cb
      return () => {}
    },
    onTitle: () => () => {},
    write() {},
    writeBytes() {},
    resize() {},
    dispose() {},
  }
  const common = {
    sessionId,
    agentKind: 'codex' as const,
    cwd: '/same/repo',
    durableLabel: 'podium-fixture',
    observationGeneration: 1,
    observationBindingVersion: 1,
    observationProviderSessionId: null,
  }
  observers.initSessionObservers(
    reattach
      ? {
          ...common,
          type: 'reattach',
          lastKnownGeometry: { cols: 80, rows: 24 },
          createdAtMs: originalStartedAt,
        }
      : { ...common, type: 'spawn', geometry: { cols: 80, rows: 24 } },
    session,
    undefined,
    {
      seedOnFrame: false,
      ...(reattach ? {} : { startedAtMs: now }),
      // The session's pinned context names its Codex folder; a redirected
      // session's context points CODEX_HOME at the account folder.
      harnessContext: testHarnessContext({
        kind: 'codex',
        home,
        ...(redirected ? { env: { CODEX_HOME: nativeHome } } : {}),
      }),
    },
  )
  async function rollout(text: string) {
    const id = randomUUID()
    const path = join(sessions, `rollout-${id}.jsonl`)
    const records = [
      {
        type: 'session_meta',
        payload: {
          id,
          cwd: '/same/repo',
          source: 'cli',
          timestamp: new Date(originalStartedAt).toISOString(),
        },
      },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: `${id}-turn` } },
      { type: 'event_msg', payload: { type: 'user_message', message: `user ${text}` } },
      { type: 'event_msg', payload: { type: 'agent_message', message: `assistant ${text}` } },
      {
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: `assistant ${text}` }],
        },
      },
      {
        type: 'event_msg',
        payload: { type: 'task_complete', last_agent_message: `assistant ${text}` },
      },
    ]
    await writeFile(path, records.map((record) => JSON.stringify(record)).join('\n') + '\n')
    return { id, path }
  }
  const tick = () => {
    for (const watcher of [...watchers]) watcher()
  }
  // The daemon accepts its own rebind (POD-7682) and reports it; no server answer is awaited.
  const proposals = () =>
    sent.filter(
      (message): message is Extract<ObserverReport, { type: 'sessionProviderRebound' }> =>
        message.type === 'sessionProviderRebound',
    )
  const text = () =>
    JSON.stringify(
      sent
        .filter((message) => message.type === 'transcriptDelta')
        .flatMap((message) => message.items),
    )
  return {
    now,
    sent,
    sessionId,
    observers,
    rollout,
    tick,
    proposals,
    observations: () => observations,
    text,
    exit: () => exit(),
    loseLease: () => lost(),
    setPid: (value: number) => {
      pid = value
    },
  }
}

describe('hookless owned Codex transcript flow', () => {
  it.each([
    { scenario: 'fresh without hooks', reattach: false, untrusted: false },
    { scenario: 'fresh with untrusted hooks', reattach: false, untrusted: true },
    { scenario: 'surviving 0.3.0 session', reattach: true, untrusted: false },
  ])('recovers $scenario and streams after its own rebind', async ({ reattach, untrusted }) => {
    const f = await setup(reattach, false, untrusted)
    const own = await f.rollout('original history')
    os.paths.set(101, [own.path])
    // The first attempt may precede lazy creation. Drive the existing slow cadence.
    vi.spyOn(Date, 'now').mockReturnValue(f.now + 11_000)
    f.tick()
    await vi.waitFor(() => {
      f.tick()
      expect(f.proposals().length).toBeGreaterThan(0)
    })
    await vi.waitFor(() => expect(f.text()).toContain('assistant original history'))
    expect(f.text()).toContain('user original history')
    // POD-7682: the history and the resume ref used to wait for the server's rebind
    // acknowledgement. The daemon accepts its own rebind now, so both follow at once, but never
    // before the rebound, and every resume ref names the new thread.
    const rebound = f.sent.findIndex((message) => message.type === 'sessionProviderRebound')
    const refs = f.sent.flatMap((message, index) =>
      message.type === 'sessionResumeRef' ? [{ index, value: message.resume.value }] : [],
    )
    for (const ref of refs) expect(ref).toEqual({ index: expect.any(Number), value: own.id })
    expect(refs.every((ref) => ref.index > rebound)).toBe(true)
    const history = f.sent.findIndex(
      (message) =>
        message.type === 'transcriptDelta' &&
        JSON.stringify(message.items).includes('original history'),
    )
    expect(rebound).toBeGreaterThanOrEqual(0)
    expect(history).toBeGreaterThan(rebound)
    const observations = f.observations
    await vi.waitFor(() =>
      expect(observations().some((observation) => observation.providerSessionId === own.id)).toBe(
        true,
      ),
    )
    const bootstrap = observations().find(
      (observation) => observation.providerSessionId === own.id,
    )!
    expect(bootstrap).toMatchObject({ provenance: 'bootstrap', transitionKind: 'snapshot' })
    const result = acceptAgentObservation(
      null,
      { provider: 'codex', providerSessionId: own.id, observationGeneration: 2, bindingVersion: 2 },
      bootstrap,
      new Date(f.now + 11_000).toISOString(),
    )
    // The daemon's own verdict on the bootstrap is the one the server used to give.
    expect(result.kind).toBe('snapshot_applied')
    await appendFile(
      own.path,
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'user_message', message: 'second live turn' },
      }) + '\n',
    )
    await appendFile(
      own.path,
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'second live answer' }],
        },
      }) + '\n',
    )
    f.tick()
    await vi.waitFor(() => expect(f.text()).toContain('second live answer'))
    expect(f.text()).toContain('second live turn')
    expect(
      observations().filter(
        (observation) =>
          observation.provenance === 'live' && observation.transitionKind === 'turn_terminal',
      ),
    ).toEqual([])
    vi.restoreAllMocks()
  })

  it('keeps polling after first bind and follows /new through a second rebind', async () => {
    const f = await setup(false, true)
    const first = await f.rollout('first')
    os.paths.set(101, [first.path])
    vi.spyOn(Date, 'now').mockReturnValue(f.now + 11_000)
    f.tick()
    await vi.waitFor(() => {
      f.tick()
      expect(f.proposals().length).toBeGreaterThan(0)
    })
    await vi.waitFor(() => expect(f.text()).toContain('assistant first'))
    const calls = os.calls
    for (let i = 0; i < 20; i++) f.tick()
    expect(os.calls).toBe(calls)
    const next = await f.rollout('next conversation')
    os.paths.set(101, [next.path])
    vi.mocked(Date.now).mockReturnValue(f.now + 22_000)
    f.tick()
    await vi.waitFor(() =>
      expect(f.proposals().some((request) => request.nextProviderSessionId === next.id)).toBe(true),
    )
    await vi.waitFor(() => expect(f.text()).toContain('assistant next conversation'))
    vi.restoreAllMocks()
  })
})
