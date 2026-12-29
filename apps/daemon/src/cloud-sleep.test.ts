import { addSink, type LogRecord } from '@podium/logger'
import type { AgentState } from '@podium/model'
import type { MachineReportBody } from '@podium/protocol/daemon'
import { expect, it } from 'vitest'
import { createCloudSleep } from './cloud-sleep'
import { createCommandKinds, NO_COMMAND_LINK } from './machine-commands/kinds'

function guest() {
  const commands = createCommandKinds()
  const reports: MachineReportBody<'idleSleepDue'>[] = []
  const events: string[] = []
  let now = 0
  const control = {
    minutes: 0,
    busy: '',
    commandRevision: 0,
    saveFails: false,
    waitingOn: undefined as AgentState['waitingOn'],
  }
  const judgment = createCloudSleep({
    machineId: 'mch_guest',
    commands,
    settings: {
      currentSetting: () => ({ revision: 2, actedOnRevision: 2, value: control.minutes }),
      registerSettingHandler: () => () => {},
    },
    rows: () =>
      ['ses_a', 'ses_b'].map((sessionId) => ({
        sessionId,
        state: 'running',
        agentKind: 'claude-code',
      })),
    state: (id) => ({
      state: id === 'ses_b' && control.busy === 'agent' ? 'working' : 'idle',
      since: new Date(now).toISOString(),
      waitingOn: id === 'ses_b' ? control.waitingOn : undefined,
    }),
    workBeyondTurn: async (id) => id === 'ses_a' && control.busy === 'harness',
    backgroundWork: () =>
      control.busy === 'build' ? [{ sessionId: 'ses_a', program: 'make' }] : [],
    terminals: () => (control.busy === 'terminal' ? ['ses_a'] : []),
    viewer: () => control.busy === 'viewer',
    commandRunning: () => control.busy === 'command',
    commandRevision: () => control.commandRevision,
    report: (idle) => reports.push(idle),
    save: async (_request, _context, before) => {
      events.push(before ? 'save again' : 'save')
      if (control.saveFails) throw new Error('the storage is away')
      return { work: [], conversations: [] }
    },
    stop: async () => {
      events.push('stop')
      return true
    },
    now: () => now,
  })
  const interval = 5 * 60_000
  async function advance(ms: number, activity = '') {
    control.busy = activity
    now += ms
    await judgment.sample()
  }
  const sleep = commands.get('cloud.prepareSleep')
  if (!sleep) throw new Error('cloud.prepareSleep was not registered')
  const prepare = async () =>
    await sleep.run(
      {
        generation: 1,
        idle: reports.at(-1),
        save: { repos: [], conversations: [], known: [] },
      },
      {
        ...NO_COMMAND_LINK,
        commandId: 'c',
        partition: 'cloud',
        signal: new AbortController().signal,
        repeated: false,
      },
    )
  return { control, reports, events, judgment, interval, advance, prepare, now: () => now }
}

it('one idle clock for the whole guest, with a final check before parking', async () => {
  const { control, reports, events, judgment, interval, advance, prepare, now } = guest()
  const blockers: LogRecord[] = []
  const dispose = addSink({
    name: 'sleep-test',
    minLevel: 'info',
    write(record) {
      if (record.ns === 'daemon:cloud-sleep' && record.reason === 'background') {
        blockers.push(record)
      }
    },
  })
  try {
    await advance(0)
    await advance(10 * interval)
    expect(reports).toEqual([])
    control.minutes = 5
    for (const activity of ['agent', 'harness', 'terminal', 'build', 'viewer', 'command']) {
      await advance(0)
      await advance(interval, activity)
      await advance(0, activity)
      const result = await judgment.check()
      expect(result.terminalOpen).toBe(activity === 'terminal')
      expect(result.working).toBe(['agent', 'harness', 'build'].includes(activity))
      if (activity === 'agent') expect(result.workingSessionIds).toEqual(['ses_b'])
      if (activity === 'build') expect(result.workingSessionIds).toEqual(['ses_a'])
    }
    expect(blockers).toMatchObject([{ sessionId: 'ses_a', program: 'make' }])
    await advance(0)
    await advance(interval - 1)
    expect(reports).toEqual([])
    await advance(1)
    await advance(interval)
    expect(reports).toEqual([
      { idleSince: new Date(now() - interval * 2).toISOString(), settingRevision: 2 },
    ])
    // Even a command that came and went between checks invalidates a report.
    control.commandRevision++
    expect((await prepare()).state).toBe('skipped')
    expect(events).toEqual([])
    await advance(0)
    await advance(interval)
    expect(reports).toHaveLength(2)
    // A background job started after the report, before the final check.
    control.busy = 'build'
    expect((await prepare()).state).toBe('skipped')
    expect(blockers).toHaveLength(2)
    expect(events).toEqual([])
    await advance(0)
    await advance(interval)
    // A failed save stops nobody.
    control.saveFails = true
    expect(await prepare()).toEqual({ state: 'failed', reason: 'save' })
    expect(events.splice(0)).toEqual(['save'])
    control.saveFails = false
    await advance(0)
    await advance(interval)
    expect((await prepare()).state).toBe('succeeded')
    expect(events).toEqual(['save', 'stop', 'save again'])
  } finally {
    dispose()
    judgment.close()
  }
})

it.each([
  'commands',
  'agents',
  'timers',
] as const)('work left in another session (%s) keeps the sandbox awake and cancels a pending sleep', async (kind) => {
  const { control, reports, events, judgment, interval, advance, prepare } = guest()
  const waitingOn = { commands: 0, agents: 0, timers: 0, [kind]: 1 }
  const blockers: LogRecord[] = []
  const dispose = addSink({
    name: 'sleep-session-test',
    minLevel: 'info',
    write(record) {
      if (record.ns === 'daemon:cloud-sleep' && record.reason) blockers.push(record)
    },
  })
  try {
    control.minutes = 5
    control.waitingOn = waitingOn
    await advance(0)
    await advance(interval)
    expect(reports).toEqual([])
    expect(blockers).toMatchObject([{ reason: 'session', sessionId: 'ses_b' }])
    expect(await judgment.check()).toMatchObject({ working: true, workingSessionIds: ['ses_b'] })

    control.waitingOn = undefined
    await advance(0)
    await advance(interval)
    expect(reports).toHaveLength(1)
    control.waitingOn = waitingOn
    expect(await prepare()).toEqual({ state: 'skipped', reason: 'no-longer-idle' })
    expect(events).toEqual([])
  } finally {
    dispose()
    judgment.close()
  }
})
