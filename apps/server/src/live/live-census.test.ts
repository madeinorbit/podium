/**
 * THE LIVE CENSUS (POD-8185): its counters, its timer record, and the rule that a file under
 * `live/` arms a timer only through it.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { asWorkspaceId } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { MachineRoleRequired } from './live-bridge'
import {
  armedLiveTimers,
  clearLiveTimer,
  countLiveConstruction,
  liveCensus,
  liveConstructions,
  liveInterval,
  liveTimeout,
  machineRoleRequiredThrown,
} from './live-census'

const LIVE = fileURLToPath(new URL('./', import.meta.url))

function liveSources(): string[] {
  const files: string[] = []
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      else if (name.endsWith('.ts') && !name.includes('.test.')) files.push(path)
    }
  }
  walk(LIVE)
  return files
}

describe('the live census', () => {
  it('counts a construction under its name', () => {
    const before = liveConstructions().EffectsRunner
    countLiveConstruction('EffectsRunner')
    expect(liveConstructions().EffectsRunner).toBe(before + 1)
    expect(liveCensus().constructed.EffectsRunner).toBe(before + 1)
  })

  it('counts every MachineRoleRequired, a swallowed one included', () => {
    const before = machineRoleRequiredThrown()
    try {
      throw new MachineRoleRequired(asWorkspaceId('ws_census'))
    } catch {
      // Swallowed, as a fire-and-forget callback does.
    }
    expect(machineRoleRequiredThrown()).toBe(before + 1)
  })

  it('records a timer while it is armed: an interval until cleared, a timeout until it fires', async () => {
    const interval = liveInterval('census-test', () => {}, 60_000)
    let fired = false
    liveTimeout(
      'census-test-once',
      () => {
        fired = true
      },
      1,
    )
    expect(armedLiveTimers()).toEqual(['interval:census-test', 'timeout:census-test-once'])
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(fired).toBe(true)
    expect(armedLiveTimers()).toEqual(['interval:census-test'])
    clearLiveTimer(interval)
    clearLiveTimer(interval)
    expect(armedLiveTimers()).toEqual([])
    const cleared = liveTimeout('census-test-cleared', () => {}, 60_000)
    clearLiveTimer(cleared)
    expect(armedLiveTimers()).toEqual([])
  })

  it('is the only way a file under live/ arms a timer', () => {
    const direct = liveSources()
      .filter((file) => !file.endsWith('live-census.ts'))
      .filter((file) => /\b(setTimeout|setInterval)\s*\(/.test(readFileSync(file, 'utf8')))
      .map((file) => relative(LIVE, file))
    expect(direct).toEqual([])
  })
})
