import { expect, it } from 'vitest'
import { createSessionWorkMonitor, type SessionProcess } from './session-work'

const agent = {
  sessionId: 'ses_agent',
  terminal: 11,
  engine: undefined,
  harness: { executable: '/managed/opencode/1/opencode', home: '/homes/opencode' },
}
const shell = { sessionId: 'ses_shell', terminal: 21, engine: undefined, harness: undefined }
const quietLimit = 2 * 60 * 60_000

function child(pid: number, parent: number, executable: string, channels?: string): SessionProcess {
  return {
    sessionId: agent.sessionId,
    pid,
    parent,
    executable,
    channels,
    start: '1',
    activity: '0',
  }
}

it('leaves the OpenCode server, PTY and stdio helpers up without hiding jobs beneath them', () => {
  const processes = [
    child(10, 1, '/bin/host'),
    child(11, 10, agent.harness.executable),
    child(12, 11, agent.harness.executable, 'stdio'),
    child(13, 12, '/homes/opencode/cache/opencode/bin/opencode-pty'),
    child(14, 12, '/bin/python', 'mcp'),
    child(18, 14, '/opt/driver', 'mcp-backend'),
    child(15, 11, '/bin/node', 'lsp'),
    child(16, 15, '/bin/sh', 'lsp'),
    child(17, 16, '/bin/node', 'lsp'),
    { ...child(21, 1, '/bin/bash'), sessionId: shell.sessionId },
  ]
  const work = createSessionWorkMonitor('instance', '/managed', () => processes)
  expect(work([agent, shell])).toEqual([])
  processes.push(
    child(31, 13, '/bin/sleep'),
    child(32, 12, '/bin/bash'),
    child(33, 32, '/bin/node', 'pipeline'),
    child(34, 1, '/bin/make'),
    child(35, 99, '/bin/python'),
    { ...child(36, 21, '/bin/node', 'other'), sessionId: shell.sessionId },
    child(37, 13, '/bin/test-runner', 'pipes'),
    child(38, 14, '/bin/render'),
    child(39, 18, '/bin/bash', 'pipes-too'),
  )
  expect(work([agent, shell])).toEqual([
    { sessionId: agent.sessionId, program: 'sleep' },
    { sessionId: agent.sessionId, program: 'bash' },
    { sessionId: agent.sessionId, program: 'node' },
    { sessionId: agent.sessionId, program: 'make' },
    { sessionId: agent.sessionId, program: 'python' },
    { sessionId: shell.sessionId, program: 'node' },
    { sessionId: agent.sessionId, program: 'test-runner' },
    { sessionId: agent.sessionId, program: 'render' },
    { sessionId: agent.sessionId, program: 'bash' },
  ])
})

it('bounds uncertainty per process since the last CPU tick or write, even across PID reuse', () => {
  let now = 0
  const unknown = child(42, 1, '/bin/unknown')
  const processes = [
    unknown,
    child(43, 1, '/bin/sleep'),
    { ...child(44, 21, '/bin/make'), sessionId: shell.sessionId },
  ]
  const work = createSessionWorkMonitor(
    'instance',
    '/managed',
    () => processes,
    () => now,
  )
  const programs = () => work([agent, shell]).map((job) => job.program)
  expect(programs()).toContain('unknown')
  now += quietLimit - 1
  unknown.activity = '1:0:0'
  expect(programs()).toContain('unknown')
  now += quietLimit - 1
  expect(programs()).toContain('unknown')
  now++
  expect(programs()).toEqual(['sleep', 'make'])
  unknown.activity = '1:0:1'
  expect(programs()).toContain('unknown')
  now += quietLimit
  expect(programs()).not.toContain('unknown')
  unknown.start = '2'
  expect(programs()).toContain('unknown')
})
