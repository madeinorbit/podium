import { expect, it } from 'vitest'
import { createStartupTiming } from './startup-timing'

const records = (lines: string[]) =>
  lines.map((line) => JSON.parse(line.slice('[podium-startup] '.length)))

it('streams complete short records before readiness, without losing early buffered phases', () => {
  let now = 100
  const lines: string[] = []
  const trace = createStartupTiming(() => now)
  now = 200
  trace.mark('profile.restore.start')
  trace.installWriter((line) => lines.push(line))
  for (let i = 0; i < 80; i++) trace.mark(`long-startup-stage-${i}-with-a-substantial-name`)
  expect(records(lines).slice(0, 2)).toMatchObject([
    { version: 2, sequence: 0, name: 'js.entry', atMs: 0 },
    { sequence: 1, name: 'profile.restore.start', atMs: 100 },
  ])
  expect(lines.every((line) => new TextEncoder().encode(line).length < 960)).toBe(true)
  expect(trace.snapshot().finished).toBe(false)
})

it.each([
  true,
  false,
])('joins a usable route and overlay removal once, route first: %s', (routeFirst) => {
  let now = 100
  const lines: string[] = []
  const trace = createStartupTiming(
    () => now,
    (line) => lines.push(line),
  )
  trace.context({ platform: 'ios', runtime: 'process-cold', cache: 'restored' })
  now = 200
  if (routeFirst) trace.usable('work')
  else trace.mark('launch.overlay-hidden')
  expect(records(lines).filter((record) => record.kind === 'usable')).toHaveLength(0)
  now = 250
  if (routeFirst) trace.mark('launch.overlay-hidden')
  else trace.usable('work')
  expect(records(lines).filter((record) => record.kind === 'usable')).toEqual([
    expect.objectContaining({
      screen: 'work',
      atMs: 150,
      context: { platform: 'ios', runtime: 'process-cold', cache: 'restored' },
    }),
  ])
  trace.mark('reconnect')
  trace.usable('work')
  expect(records(lines).filter((record) => record.kind === 'usable')).toHaveLength(1)
})

it('does not equate native list appearance or first route layout with a usable Work list', () => {
  const trace = createStartupTiming(() => 0)
  trace.mark('work.native-list-appear')
  trace.mark('launch.route-layout')
  trace.mark('launch.overlay-hidden')
  expect(trace.snapshot().marks).toHaveProperty('launch.first-frame')
  expect(trace.snapshot().finished).toBe(false)
  trace.usable('work')
  expect(trace.snapshot().finished).toBe(true)
})

it('retains the initial pool boot tail after first usable without moving that checkpoint', () => {
  let now = 0
  const lines: string[] = []
  const trace = createStartupTiming(
    () => now,
    (line) => lines.push(line),
  )
  trace.mark('pool.attach.start')
  now = 10
  trace.usable('work')
  trace.mark('launch.overlay-hidden')
  expect(trace.snapshot().finished).toBe(true)
  now = 20
  trace.mark('pool.commands.start')
  trace.mark('pool.shell.deferred-start')
  now = 40
  trace.mark('pool.commands.end')
  trace.mark('pool.session-context.end')
  trace.mark('work.render')
  trace.usable('work')
  expect(trace.snapshot().marks).toMatchObject({
    'launch.first-usable': 10,
    'pool.commands.start': 20,
    'pool.shell.deferred-start': 20,
    'pool.commands.end': 40,
    'pool.session-context.end': 40,
  })
  expect(trace.snapshot().marks).not.toHaveProperty('work.render')
  expect(records(lines).filter((record) => record.kind === 'usable')).toHaveLength(1)

  const signIn = createStartupTiming(() => now)
  signIn.usable('sign-in')
  signIn.mark('launch.overlay-hidden')
  signIn.mark('pool.attach.start')
  expect(signIn.snapshot().marks).not.toHaveProperty('pool.attach.start')
})

it.each([
  'sign-in',
  'server-setup',
  'server-unavailable',
  'boot-trouble',
  'agent-setup',
] as const)('reports a usable %s without mounting Work', (screen) => {
  const lines: string[] = []
  const trace = createStartupTiming(
    () => 0,
    (line) => lines.push(line),
  )
  trace.usable(screen)
  trace.mark('launch.overlay-hidden')
  expect(records(lines).find((record) => record.kind === 'usable')?.screen).toBe(screen)
})

it('keeps failed and retried phases distinct and preserves results without logging payloads', async () => {
  let now = 0
  const lines: string[] = []
  const trace = createStartupTiming(
    () => now,
    (line) => lines.push(line),
  )
  const error = new Error('must not log either')
  await expect(
    trace.measure('restore', async () => {
      now = 20
      throw error
    }),
  ).rejects.toBe(error)
  const result = { secret: 'must not log' }
  expect(
    await trace.measure('restore', async () => {
      now = 30
      return result
    }),
  ).toBe(result)
  expect(trace.snapshot().marks).toMatchObject({
    'restore.start': 0,
    'restore.error': 20,
    'restore.2.start': 20,
    'restore.2.end': 30,
  })
  expect(lines.join('\n')).not.toContain('must not log')
})

it('keeps completion space when bounded diagnostics are full and ignores duplicate marks', () => {
  const trace = createStartupTiming(() => 0)
  for (let i = 0; i < 200; i++) trace.mark(`stage.${i}`)
  trace.mark('stage.0')
  trace.usable('work')
  trace.mark('launch.overlay-hidden')
  for (let i = 0; i < 200; i++) trace.mark(`pool.deferred.${i}`)
  expect(trace.snapshot().finished).toBe(true)
  expect(Object.keys(trace.snapshot().marks).length).toBeLessThan(170)
})

it('cannot make application work fail when the diagnostic sink throws', async () => {
  const trace = createStartupTiming(
    () => 0,
    () => {
      throw new Error('logger failure')
    },
  )
  trace.installWriter(() => {
    throw new Error('native sink failure')
  })
  await expect(trace.measure('restore', async () => 'ok')).resolves.toBe('ok')
  expect(() => {
    trace.usable('work')
    trace.mark('launch.overlay-hidden')
  }).not.toThrow()
})

it('separates same-process resumes and waits for a frame plus the current Work readiness', () => {
  let now = 0
  let frame: (() => void) | undefined
  const trace = createStartupTiming(() => now)
  expect(trace.resume(() => {})).toBeUndefined()
  trace.usable('work')
  trace.mark('launch.overlay-hidden')
  trace.workReady(false)
  now = 1000
  const warm = trace.resume((run) => {
    frame = run
  })
  expect(warm?.snapshot().context.runtime).toBe('warm-resume')
  expect(warm?.snapshot().marks).toHaveProperty('resume.active', 0)
  now = 1020
  frame?.()
  expect(warm?.snapshot().finished).toBe(false)
  now = 1100
  trace.workReady(true)
  expect(warm?.snapshot().finished).toBe(true)
  expect(warm?.snapshot().marks['launch.first-usable']).toBe(100)
  expect(trace.snapshot().marks['launch.first-usable']).toBe(0)
})

it('retracts a Work readiness signal if the native list leaves before reveal', () => {
  const lines: string[] = []
  const trace = createStartupTiming(
    () => 0,
    (line) => lines.push(line),
  )
  trace.workReady(true)
  trace.usable('work')
  trace.workReady(false)
  trace.mark('launch.overlay-hidden')
  expect(trace.snapshot().finished).toBe(false)
  trace.usable('sign-in')
  expect(records(lines).find((record) => record.kind === 'usable')?.screen).toBe('sign-in')
})

it('retracts a pending warm Work signal before the resume frame arrives', () => {
  let frame: (() => void) | undefined
  const trace = createStartupTiming(() => 0)
  trace.usable('work')
  trace.mark('launch.overlay-hidden')
  trace.workReady(true)
  const warm = trace.resume((run) => {
    frame = run
  })
  trace.workReady(true)
  trace.workReady(false)
  frame?.()
  expect(warm?.snapshot().finished).toBe(false)
})
