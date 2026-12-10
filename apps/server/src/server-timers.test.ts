import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { SERVER_TIMER_ALLOWLIST } from './modules/jobs/timer-allowlist'
import { serverTimers } from './test-support/server-timers'

const root = fileURLToPath(new URL('.', import.meta.url))
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    const name = relative(root, path).replaceAll('\\', '/')
    if (name.startsWith('test-support/') || name.startsWith('store/spike/')) return []
    return entry.isDirectory()
      ? sources(path)
      : /\.tsx?$/.test(entry.name) && !/\.test\./.test(entry.name)
        ? [path]
        : []
  })
}

it('permits only named, reasoned server timers, with no stale exceptions', () => {
  const sites = sources(root).flatMap((path) =>
    serverTimers(relative(root, path), readFileSync(path, 'utf8')),
  )
  const key = (t: { file: string; name: string }) => `${t.file} ${t.name}`
  const allowed = new Set(SERVER_TIMER_ALLOWLIST.map(key))
  expect(sites.filter((site) => site.repeating && !allowed.has(key(site)))).toEqual([])
  const actual = new Set(sites.map(key))
  expect(SERVER_TIMER_ALLOWLIST.filter((site) => !actual.has(key(site)))).toEqual([])
  expect(allowed.size).toBe(SERVER_TIMER_ALLOWLIST.length)
  for (const row of SERVER_TIMER_ALLOWLIST) expect(row.reason.length).toBeGreaterThan(10)
})

it('rejects new intervals and directly or indirectly re-arming timeouts after line moves', () => {
  for (const source of [
    'function loop(){ setInterval(() => work(), 100) }',
    'function loop(){ setTimeout(loop, 100) }',
    'function loop(){ setTimeout(() => again(), 100) } function again(){ loop() }',
    'class Loop { tick(){ this.timer = setTimeout(() => this.tick(), 10) } }',
    'class Loop { arm(){ this.timer = runOutsideLogContext(() => setInterval(() => work(), 10)) } }',
  ]) {
    expect(serverTimers('new.ts', source).some((site) => site.repeating)).toBe(true)
    expect(serverTimers('new.ts', `\n\n${source}`).map((site) => site.name)).toEqual(
      serverTimers('new.ts', source).map((site) => site.name),
    )
  }
  // A timer created outside the log context is still named by the handle it is stored in.
  expect(
    serverTimers(
      'outside.ts',
      'class Loop { arm(){ this.timer = runOutsideLogContext(() => setInterval(() => work(), 10)) } }',
    ).map((site) => site.name),
  ).toEqual(['Loop.arm:this.timer'])
  expect(
    serverTimers('request.ts', 'function request(){ setTimeout(() => reject(), 100) }').some(
      (site) => site.repeating,
    ),
  ).toBe(false)
})
