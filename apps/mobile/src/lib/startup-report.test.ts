import { expect, it } from 'vitest'
import { summarizeStartup } from './startup-report'

const row = (prefix: string, value: object, processID = 10) =>
  JSON.stringify({ processID, eventMessage: `[podium-startup${prefix}] ${JSON.stringify(value)}` })
const native = (name: string, uptimeMs: number, mainThread = true) =>
  row('-native', { name, uptimeMs, mainThread })
const js = (value: object) => row('', { runtimeEntryMs: 200, ...value })
const fixture = [
  native('native.image-load', 1000),
  native('native.application.start', 1100),
  native('native.application.end', 1300),
  native('expo.module-registration.start', 1400, false),
  native('expo.module-registration.end', 1800, false),
  row('-clock', { jsBeforeMs: 300, jsAfterMs: 304, nativeUptimeMs: 1902 }),
  js({ kind: 'mark', name: 'js.entry', atMs: 0 }),
  js({ kind: 'context', context: { runtime: 'process-cold', cache: 'restored' } }),
  js({ kind: 'mark', name: 'replica.entity-store.start', atMs: 200 }),
  js({ kind: 'mark', name: 'replica.entity-store.end', atMs: 300 }),
  js({ kind: 'mark', name: 'launch.first-frame', atMs: 400 }),
  js({ kind: 'mark', name: 'launch.first-usable', atMs: 500 }),
  js({ kind: 'usable', screen: 'work', atMs: 500 }),
]

it('aligns native and JS phases without adding overlapping spans or calling registration I/O', () => {
  const report = summarizeStartup(fixture.join('\n'))
  expect(report).toMatchObject({
    complete: true,
    clockAlignmentUncertaintyMs: 2,
    firstFrameMs: 1200,
    firstUsableMs: 1300,
    firstUsableScreen: 'work',
    context: { runtime: 'process-cold', cache: 'restored' },
  })
  expect(report.spansMs).toEqual({
    'native.application': 200,
    'expo.module-registration': 400,
    'replica.entity-store': 100,
  })
  expect(report.nativeThreads['expo.module-registration.start']).toBe('other')
})

it('reads the log-show array format and filters an explicitly selected process', () => {
  const input = JSON.stringify([
    ...fixture.map((line) => JSON.parse(line)),
    JSON.parse(row('-native', { name: 'other', uptimeMs: 50 }, 20)),
  ])
  expect(summarizeStartup(input, 10).complete).toBe(true)
  expect(() => summarizeStartup(input)).toThrow(/multiple processes/)
})

it('keeps failed or truncated launches visibly incomplete and excludes unrelated payloads', () => {
  const report = summarizeStartup(
    `${fixture.slice(0, 9).join('\n')}\n[podium-startup] {broken\nsecret unrelated log`,
  )
  expect(report.complete).toBe(false)
  expect(report.missing).toContain('first usable screen')
  expect(report.malformed).toBe(1)
  expect(JSON.stringify(report)).not.toContain('secret')
})

it('requires the selected boot tail even when first usable is already complete', () => {
  const required = ['pool.commands.end', 'pool.session-context.end']
  const partial = summarizeStartup(fixture.join('\n'), 10, required)
  expect(partial.complete).toBe(false)
  expect(partial.firstUsableMs).toBe(1300)
  expect(partial.missing).toEqual(required.map((name) => `required mark: ${name}`))
  const complete = summarizeStartup(
    [
      ...fixture,
      js({ kind: 'mark', name: 'pool.commands.start', atMs: 600 }),
      js({ kind: 'mark', name: 'pool.session-context.start', atMs: 610 }),
      js({ kind: 'mark', name: 'pool.commands.end', atMs: 660 }),
      js({ kind: 'mark', name: 'pool.session-context.end', atMs: 680 }),
    ].join('\n'),
    10,
    required,
  )
  expect(complete.complete).toBe(true)
  expect(complete.firstUsableMs).toBe(partial.firstUsableMs)
  expect(complete.spansMs['pool.commands']).toBe(60)
  expect(summarizeStartup(fixture.join('\n'), 10, ['constructor']).missing).toContain(
    'required mark: constructor',
  )
})

it('refuses to merge a JS reload into a process-cold trace', () => {
  expect(() =>
    summarizeStartup([...fixture, js({ kind: 'mark', name: 'js.entry', atMs: 0 })].join('\n')),
  ).toThrow(/multiple JS traces/)
})

it('rejects an overlapping boot tail from another trace even without its entry record', () => {
  expect(() =>
    summarizeStartup(
      [
        ...fixture,
        js({ runtimeEntryMs: 900, kind: 'mark', name: 'pool.commands.end', atMs: 20 }),
      ].join('\n'),
    ),
  ).toThrow(/multiple JS traces/)
})

it('compares a same-process warm resume without inventing another Expo registration', () => {
  const report = summarizeStartup(
    [
      native('native.scene-foreground', 2000),
      native('native.scene-active', 2010),
      row('-clock', { jsBeforeMs: 200, jsAfterMs: 204, nativeUptimeMs: 2002 }),
      js({ kind: 'mark', name: 'resume.active', atMs: 0 }),
      js({ kind: 'context', context: { runtime: 'warm-resume', cache: 'restored' } }),
      js({ kind: 'mark', name: 'launch.first-frame', atMs: 32 }),
      js({ kind: 'mark', name: 'launch.first-usable', atMs: 32 }),
      js({ kind: 'usable', screen: 'work', atMs: 32 }),
    ].join('\n'),
  )
  expect(report).toMatchObject({
    complete: true,
    timeOrigin: 'native.scene-foreground',
    firstUsableMs: 32,
    context: { runtime: 'warm-resume', cache: 'restored' },
  })
  expect(report.spansMs).not.toHaveProperty('expo.module-registration')
})
