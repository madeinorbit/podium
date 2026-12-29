import { addSink, type LogRecord } from '@podium/logger'
import type { MachineReportBody } from '@podium/protocol/daemon'
import { expect, it } from 'vitest'
import { createCloudSleep } from './cloud-sleep'
import { createCommandKinds, NO_COMMAND_LINK } from './machine-commands/kinds'

it('one idle clock for the whole guest, with a final check before parking', async () => {
  const commands = createCommandKinds()
  const reports: MachineReportBody<'idleSleepDue'>[] = []
  const events: string[] = []
  let now = 0
  let value = 0
  let busy = ''
  let commandRevision = 0
  let saveFails = false
  const judgment = createCloudSleep({
    machineId: 'mch_guest',
    commands,
    settings: {
      currentSetting: () => ({ revision: 2, actedOnRevision: 2, value }),
      registerSettingHandler: () => () => {},
    },
    rows: () =>
      ['ses_a', 'ses_b'].map((sessionId) => ({
        sessionId,
        state: 'running',
        agentKind: 'claude-code',
      })),
    state: (id) => ({
      phase: id === 'ses_b' && busy === 'agent' ? 'working' : 'idle',
      since: new Date(now).toISOString(),
      nativeSubagentCount: 0,
    }),
    workBeyondTurn: async (id) => id === 'ses_a' && busy === 'harness',
    backgroundWork: () => (busy === 'build' ? [{ sessionId: 'ses_a', program: 'make' }] : []),
    terminals: () => (busy === 'terminal' ? ['ses_a'] : []),
    viewer: () => busy === 'viewer',
    commandRunning: () => busy === 'command',
    commandRevision: () => commandRevision,
    report: (idle) => reports.push(idle),
    save: async (_request, _context, before) => {
      events.push(before ? 'save again' : 'save')
      if (saveFails) throw new Error('the storage is away')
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
    busy = activity
    now += ms
    await judgment.sample()
  }
  const prepare = async () =>
    await commands.get('cloud.prepareSleep')!.run(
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
    value = 5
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
      { idleSince: new Date(now - interval * 2).toISOString(), settingRevision: 2 },
    ])
    // Even a command that came and went between checks invalidates a report.
    commandRevision++
    expect((await prepare()).state).toBe('skipped')
    expect(events).toEqual([])
    await advance(0)
    await advance(interval)
    expect(reports).toHaveLength(2)
    // A background job started after the report, before the final check.
    busy = 'build'
    expect((await prepare()).state).toBe('skipped')
    expect(blockers).toHaveLength(2)
    expect(events).toEqual([])
    await advance(0)
    await advance(interval)
    // A failed save stops nobody.
    saveFails = true
    expect(await prepare()).toEqual({ state: 'failed', reason: 'save' })
    expect(events.splice(0)).toEqual(['save'])
    saveFails = false
    await advance(0)
    await advance(interval)
    expect((await prepare()).state).toBe('succeeded')
    expect(events).toEqual(['save', 'stop', 'save again'])
  } finally {
    dispose()
    judgment.close()
  }
})
