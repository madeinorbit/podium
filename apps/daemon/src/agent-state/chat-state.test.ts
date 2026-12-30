/**
 * What the server gets of a chat with Claude (POD-9459): the recorded messages of a real Claude,
 * at their recorded times, through the driver, the owner of the state and its send gate.
 */
import { readFileSync } from 'node:fs'
import { type ClaudeSdkRuntimeHost, createClaudeSdkRuntime } from '@podium/harness/driver/host'
import {
  createMemoryAttachmentStager,
  createMemoryDriverSlots,
  serverFamilyLaunch,
  testHarnessContext,
} from '@podium/harness/driver/testing'
import { asSessionId } from '@podium/model'
import { afterEach, expect, it, vi } from 'vitest'
import { createSendGate } from './send-gate'
import { memoryAgentStateOwner } from './testing'

const id = asSessionId('chat')
const fixtures = new URL(
  '../../../../packages/harness/src/adapters/claude-code/__fixtures__/status/',
  import.meta.url,
)
afterEach(() => vi.useRealTimers())

async function reported(name: string) {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const start = Date.now()
  const { owner, reports } = memoryAgentStateOwner({ gate: createSendGate })
  let hear: (line: unknown) => void = () => {}
  const unused = async () => {
    throw new Error('not used')
  }
  const host: ClaudeSdkRuntimeHost = {
    stageAttachment: createMemoryAttachmentStager(),
    mintSessionId: () => id,
    mintResumeValue: () => 'conversation',
    now: () => new Date().toISOString(),
    startTurn: () => {
      throw new Error('not used')
    },
    readTranscript: unused,
    readArchive: async () => undefined,
    agentState: { read: owner.readAgent, report: owner.report },
    observeNative: (_, listener) => {
      hear = listener
      return () => {}
    },
  }
  const runtime = createClaudeSdkRuntime(host, createMemoryDriverSlots())
  const { spec } = serverFamilyLaunch({
    harness: 'claude-code',
    driverId: 'claude-sdk',
    harnessContext: testHarnessContext({ kind: 'claude-code' }),
    sessionId: id,
    cwd: '/project',
  })
  await runtime.createWithId(id, spec)
  const { entries } = JSON.parse(readFileSync(new URL(`${name}.json`, fixtures), 'utf8')) as {
    entries: { at: number; from: string; line: Record<string, unknown> }[]
  }
  for (const { at, from, line } of entries) {
    if (from !== 'stream') continue
    vi.advanceTimersByTime(start + at - Date.now())
    // The recording's own clock is not this test's.
    hear({ ...line, written_at: undefined })
    if (line.type === 'control_request') {
      const { tool_name, input } = line.request as { tool_name: string; input: unknown }
      runtime.permissionRequested(id, { id: 'ask', toolName: tool_name, input })
    }
  }
  vi.advanceTimersByTime(1_000)
  runtime.dispose()
  return reports.map(({ state: { state, outcome, waitingOn, need } }) => ({
    state,
    ...(outcome && { outcome }),
    ...(waitingOn && { waitingOn }),
    ...(need && { need: need.summary }),
  }))
}

const working = { state: 'working' }
const done = { state: 'idle', outcome: 'done' }

it('waits while its command runs, then works, then rests, with no idle in between', async () => {
  expect(await reported('sdk-background-command')).toEqual([
    working,
    { ...done, waitingOn: { agents: 0, commands: 1, timers: 0 } },
    working,
    done,
  ])
})

it('asks once, with the request a person has to answer', async () => {
  expect(await reported('sdk-permission')).toEqual([
    working,
    { state: 'blocked', need: 'Bash' },
    working,
    done,
  ])
})

it('a stopped turn is not an error', async () => {
  expect(await reported('sdk-interrupt')).toEqual([
    working,
    { state: 'idle', outcome: 'interrupted' },
  ])
})
