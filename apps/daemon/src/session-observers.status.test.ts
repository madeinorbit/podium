/**
 * AN AGENT THAT REPORTS ITS OWN STATE (POD-9458): the recorded terminal runs of Claude Code, played
 * through the real observers into the real agent state owner on a real daemon database. The old
 * Claude observer runs beside it, on the same hooks, as in the daemon. What must hold:
 * - from the first status on, the session's state is the reducer's, and the old detection changes
 *   only the old form, which the daemon's own readers go on reading;
 * - a session that never reports keeps the old detection;
 * - a new daemon on the same database reads the same state again from the host's picture, in the
 *   middle of a turn, with a command running and with a request open, and until the picture is
 *   there nothing overwrites it.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agentStateProviderFor } from '@podium/harness'
import { stateEventForObservation, turnEventForObservation } from '@podium/harness/driver/host'
import { type AgentState, agentStateFromRuntime, asSessionId } from '@podium/model'
import {
  createStatusScanner,
  type DurableAttachment,
  type StatusRecord,
} from '@podium/process/screen'
import { topicKey } from '@podium/protocol'
import type { RuntimeEvent } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAgentStateOwner } from './agent-state'
import { AgentDetails } from './agent-state/detail'
import { openGate } from './agent-state/testing'
import {
  type AgentStateReportBody,
  openAgentStateStore,
  openObservationCheckpointStore,
} from './db'
import {
  closeTestReportStore,
  releaseTestReportStores,
  testReportStore,
} from './fixtures/report-store'
import { createSessionObservers } from './session-observers'
import { TopicWatchRegistry } from './topics/watch-registry'

const SESSION = asSessionId('podium-status')
const FIXTURES = new URL(
  '../../../packages/harness/src/adapters/claude-code/__fixtures__/status/',
  import.meta.url,
)

type Entry =
  | { at: number; from: 'osc'; raw: string }
  | { at: number; from: 'hook'; payload: Record<string, unknown> }

function recording(name: string): Entry[] {
  const { entries } = JSON.parse(readFileSync(new URL(`${name}.json`, FIXTURES), 'utf8')) as {
    entries: (Entry | { from: 'key' })[]
  }
  return entries.filter((entry): entry is Entry => entry.from !== 'key')
}

const dirs: string[] = []
afterEach(() => {
  releaseTestReportStores()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** The terminal host: it outlives a daemon and keeps the last record of each id. */
function terminalHost() {
  const scan = createStatusScanner()
  const records = new Map<string, StatusRecord>()
  const listeners = new Set<(record: StatusRecord) => void>()
  return {
    report(raw: string) {
      for (const record of scan.push(`\x1b]7501;${raw}\x07`)) {
        if (record.state === 'clear') records.delete(record.id)
        else records.set(record.id, record)
        for (const listener of listeners) listener(record)
      }
    },
    /** A new daemon connects. It knows no record before the host's picture arrives. */
    attach() {
      listeners.clear()
      let known = false
      const attachment = {
        onFrame: () => () => {},
        onStatus(listener: (record: StatusRecord) => void) {
          const heard = (record: StatusRecord) => {
            if (known) listener(record)
          }
          listeners.add(heard)
          return () => listeners.delete(heard)
        },
      }
      return {
        attachment: attachment as unknown as DurableAttachment,
        picture() {
          known = true
          for (const record of [...records.values()].sort((a, b) => a.id.length - b.id.length)) {
            for (const listener of listeners) listener(record)
          }
        },
      }
    },
  }
}

/** A daemon over the database in `dir`. A second call on the same `dir` is a restart. */
function daemonAt(dir: string, generation: number) {
  const store = testReportStore(dir)
  const reports: AgentStateReportBody[] = []
  const states = openAgentStateStore(store.db, store)
  const owner = createAgentStateOwner({
    gate: openGate,
    store: {
      ...states,
      report: (...args) => {
        const body = states.report(...args)
        if (body) reports.push(body)
        return body
      },
    },
  })
  let seq = 0
  const event = (body: object, at: string, turnEpoch: number, provenance = 'live') =>
    owner.observe(SESSION, {
      ...body,
      at,
      provenance,
      turnEpoch,
      observerGeneration: generation,
      cursor: { segmentId: 'driver', components: { seq: ++seq } },
    } as unknown as RuntimeEvent)
  const agentDetails = new AgentDetails()
  const observers = createSessionObservers({
    agentDetails,
    send: vi.fn(),
    homeDir: dir,
    onTranscriptDirty: vi.fn(),
    cwdTracker: { onHookCwd: vi.fn(async () => {}) },
    checkpoints: openObservationCheckpointStore(store.db, store),
    agentState: owner,
    // What the terminal driver publishes of an observation.
    onObservation: (observation) => {
      const { receivedAt, turnEpoch, provenance } = observation
      const turn = turnEventForObservation(observation)
      if (turn?.t === 'turn' && turn.ev.ev === 'started') event(turn, receivedAt, turnEpoch)
      const change = stateEventForObservation(observation)
      event({ t: 'state', change }, change.at ?? receivedAt, turnEpoch, provenance)
      if (turn?.t === 'turn' && turn.ev.ev !== 'started') event(turn, receivedAt, turnEpoch)
    },
    onState: ({ state }) =>
      event({ t: 'state', change: { kind: 'state_snapshot', state } }, state.since, 0),
  })
  const settle = async () => {
    for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 2))
  }
  return {
    owner,
    agentDetails,
    observers,
    reports,
    settle,
    start(attachment: DurableAttachment, type: 'spawn' | 'reattach') {
      const frame = {
        sessionId: SESSION,
        durableLabel: `podium-${SESSION}`,
        agentKind: 'claude-code' as const,
        cwd: dir,
        observationGeneration: generation,
        observationBindingVersion: 1,
        observationProviderSessionId: type === 'spawn' ? null : 'id-1',
      }
      const geometry = { cols: 80, rows: 24 }
      if (type === 'spawn') owner.onSpawn(SESSION, undefined)
      else owner.onReattach(SESSION, undefined)
      observers.initSessionObservers(
        type === 'spawn'
          ? { ...frame, type, geometry }
          : {
              ...frame,
              type,
              lastKnownGeometry: geometry,
              resume: { kind: 'claude-session', value: 'id-1' },
            },
        attachment,
        agentStateProviderFor('claude-code'),
        { seedOnFrame: type === 'spawn' },
      )
    },
    async stop() {
      observers.clearSession(SESSION)
      observers.stopAllTails()
      observers.disposeObservers()
      await settle()
      closeTestReportStore(store)
    },
  }
}

type Daemon = ReturnType<typeof daemonAt>
type Host = ReturnType<typeof terminalHost>

async function play(daemon: Daemon, host: Host, entries: Entry[]) {
  for (const entry of entries) {
    if (entry.from === 'osc') host.report(entry.raw)
    else daemon.observers.onHookPayload(SESSION, entry.payload)
    await daemon.settle()
  }
}

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'podium-status-wiring-'))
  dirs.push(dir)
  return dir
}

async function started(dir = tempDir()) {
  const host = terminalHost()
  const daemon = daemonAt(dir, 1)
  const link = host.attach()
  daemon.start(link.attachment, 'spawn')
  link.picture()
  return { dir, host, daemon }
}

const word = ({ state, need, outcome, waitingOn }: AgentState) =>
  [
    state,
    need?.kind,
    outcome,
    waitingOn && `${waitingOn.agents} agents, ${waitingOn.commands} commands`,
  ]
    .filter(Boolean)
    .join(' ')

const expected = {
  'trust-dialog': ['blocked permission', 'idle'],
  'plain-turn': ['working', 'idle done'],
  'background-command': ['working', 'idle done 0 agents, 1 commands', 'working', 'idle done'],
  'background-subagent': ['working', 'idle done 1 agents, 0 commands', 'working', 'idle done'],
  'cancelled-subagent': ['working', 'idle done'],
  escape: ['working', 'idle interrupted'],
  // Without its content first: the send gate, open here, waits for it in the daemon.
  permission: ['working', 'blocked permission', 'blocked permission', 'working', 'idle done'],
  question: ['working', 'blocked question', 'working', 'idle done'],
  plan: ['working', 'blocked plan'],
  compaction: ['working', 'idle done', 'working', 'idle'],
  rename: ['working', 'idle done', 'working', 'idle'],
  'message-waiting': [
    'working',
    'idle done 0 agents, 1 commands',
    'working',
    'idle done 0 agents, 1 commands',
    'working',
    'idle done',
  ],
}

describe('a Claude terminal that reports itself', () => {
  for (const [name, words] of Object.entries(expected)) {
    it(`${name}: reports the agent's own states and no other`, async () => {
      const { daemon, host } = await started()
      await play(daemon, host, recording(name))
      expect(daemon.reports.map((report) => word(report.state))).toEqual(words)
      // The old form in each report says the same.
      for (const { state, runtime } of daemon.reports) {
        const back = agentStateFromRuntime(runtime!)
        const plan = state.need?.kind === 'plan'
        expect(back.state).toBe(state.state)
        expect(back.need?.kind).toBe(plan ? 'permission' : state.need?.kind)
        expect(back.waitingOn?.agents).toBe(state.waitingOn?.agents || undefined)
      }
      await daemon.stop()
    })
  }

  it("leaves the turn's end to the old observer for the daemon's own readers", async () => {
    const { daemon, host } = await started()
    const entries = recording('background-command')
    const stop = entries.findIndex(
      (entry) => entry.from === 'hook' && entry.payload.hook_event_name === 'Stop',
    )
    await play(daemon, host, entries.slice(0, stop + 1))
    // Delivery may type now, although the agent waits for its command.
    expect(daemon.owner.current(SESSION)?.phase).toBe('idle')
    expect(daemon.owner.readAgent(SESSION)?.waitingOn?.commands).toBe(1)
    await daemon.stop()
  })
})

it('session.agentDetail follows terminal hook arguments and OSC child titles separately from state', async () => {
  const { host, daemon } = await started()
  const registry = new TopicWatchRegistry()
  const sent: unknown[] = []
  daemon.agentDetails.register(registry, ({ payload }) => sent.push(payload))
  const key = topicKey('session.agentDetail', SESSION)
  try {
    host.report('state=working:app=claude-code')
    daemon.observers.onHookPayload(SESSION, {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'sleep 17' },
    })
    registry.apply(key, true)
    expect(sent).toEqual([{ line: 'Bash sleep 17', tasks: [] }])
    registry.reset()
    daemon.observers.onHookPayload(SESSION, { hook_event_name: 'PostToolUse' })
    host.report('state=working:id=job:title=' + Buffer.from('Run checks').toString('base64'))
    registry.apply(key, true)
    expect(sent.at(-1)).toEqual({
      line: null,
      tasks: [{ id: 'job', kind: 'command', title: 'Run checks' }],
    })
    await daemon.settle()
    expect(JSON.stringify(daemon.reports)).not.toMatch(/sleep 17|Run checks/)
  } finally {
    registry.reset()
    await daemon.stop()
  }
})

it('a session that never reports keeps the old detection', async () => {
  const { daemon, host } = await started()
  const hooks = recording('permission').filter((entry) => entry.from === 'hook')
  await play(daemon, host, hooks)
  const words = daemon.reports.map((report) => word(report.state))
  expect(words).toContain('blocked permission')
  expect(words.at(-1)).toBe('idle done')
  const { runtime, state } = daemon.reports.at(-1)!
  expect(runtime?.phase).toBe('idle')
  expect(state.since).toBe(runtime?.since)
  await daemon.stop()
})

describe('a daemon restart', () => {
  const upTo = (entries: Entry[], last: (entry: Entry) => boolean) =>
    entries.slice(0, entries.findIndex(last) + 1)
  const hook = (name: string) => (entry: Entry) =>
    entry.from === 'hook' && entry.payload.hook_event_name === name
  const cases = [
    ['in the middle of a turn', 'plain-turn', hook('UserPromptSubmit'), 'working'],
    [
      'while a command runs in the background',
      'background-command',
      hook('Stop'),
      'idle done 0 agents, 1 commands',
    ],
    [
      'after a second turn, while the command of the first still runs',
      'message-waiting',
      (entry: Entry) => entry.from === 'osc' && entry.raw.startsWith('state=done'),
      'idle done 0 agents, 1 commands',
    ],
    ['while a permission is open', 'permission', hook('PermissionRequest'), 'blocked permission'],
    ['while a question is open', 'question', hook('PermissionRequest'), 'blocked question'],
  ] as const

  for (const [when, name, last, now] of cases) {
    it(`${when} reads the same state again, and goes on from it`, async () => {
      const { daemon, dir, host } = await started()
      const entries = recording(name)
      const before = upTo(entries, last)
      await play(daemon, host, before)
      const state = daemon.owner.readAgent(SESSION)!
      expect(word(state)).toBe(now)
      await daemon.stop()

      const next = daemonAt(dir, 2)
      const link = host.attach()
      next.start(link.attachment, 'reattach')
      await next.settle()
      // The old observer has started over from its transcript. It sets nothing.
      expect(next.owner.readAgent(SESSION)).toEqual(state)
      link.picture()
      await next.settle()
      expect(next.owner.readAgent(SESSION)).toEqual(state)
      expect(next.reports).toEqual([])

      await play(next, host, entries.slice(before.length))
      expect(word(next.owner.readAgent(SESSION)!)).toBe('idle done')
      await next.stop()
    })
  }

  it('drops a command that ended while the daemon was down', async () => {
    const { daemon, dir, host } = await started()
    await play(daemon, host, upTo(recording('background-command'), hook('Stop')))
    await daemon.stop()
    host.report('state=clear:id=id-4')

    const next = daemonAt(dir, 2)
    const link = host.attach()
    next.start(link.attachment, 'reattach')
    link.picture()
    await next.settle()
    expect(next.reports.map((report) => word(report.state))).toEqual(['working'])
    await next.stop()
  })

  it('a new process of the session starts with the old detection again', async () => {
    const { daemon, host } = await started()
    await play(daemon, host, recording('plain-turn'))
    daemon.owner.onSpawn(SESSION, undefined)
    expect(daemon.owner.readAgent(SESSION)?.state).toBe('unknown')
    await daemon.stop()
  })
})
