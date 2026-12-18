/**
 * WHAT THE MANY-WORKSPACE SCRIPTS PRINT AND READ (POD-8183, POD-8096; design POD-8084, tasks 8a
 * and 8b).
 *
 * The output both `run.ts` and `proof.ts` write: `PASS <scenario>: …` / `FAIL <scenario>: …`
 * lines, `NUMBER <name> <json>` lines, and at the end `<out>/result.json`. And the figures they
 * read from a server process: its operator diagnostics and its operator route (POD-8104), and the
 * `recovery pass` lines of its log.
 */
import { writeFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { OperatorWorkspaceFigures } from '../../operator-routes'
import type { LoopDelay } from '../../workspace-activity'
import type { HarnessProcess, ProcessStop } from './cluster'
import { operatorFetch } from './operator-fetch'

// ---- output --------------------------------------------------------------------------------

export interface Check {
  readonly scenario: string
  readonly pass: boolean
  readonly detail: string
}

export const checks: Check[] = []
export const numbers: Record<string, unknown> = {}

export function check(scenario: string, pass: boolean, detail: string): boolean {
  checks.push({ scenario, pass, detail })
  console.log(`${pass ? 'PASS' : 'FAIL'} ${scenario}: ${detail}`)
  return pass
}

export function number(name: string, value: unknown): void {
  numbers[name] = value
  console.log(`NUMBER ${name} ${JSON.stringify(value)}`)
}

/** Keep every exit in result.json, and require a clean stop except for named scenario kills. */
export function checkShutdown(
  scenario: string,
  stops: readonly ProcessStop[],
  leftovers: readonly number[],
): boolean {
  const unexpected = stops.filter((stop) => !stop.clean && stop.intentionalKill === undefined)
  number('shutdown', { stops, leftovers })
  return check(
    scenario,
    leftovers.length === 0 && unexpected.length === 0,
    `stopped: ${stops.filter((stop) => stop.clean).length}/${stops.length} exited 0 on SIGTERM; ` +
      `intentional kills: ${stops.filter((stop) => stop.intentionalKill !== undefined).length}; ` +
      `processes left: ${leftovers.length}` +
      (unexpected.length ? `; unexpected exits: ${JSON.stringify(unexpected)}` : ''),
  )
}

/** Write `<out>/result.json`; answers whether every check passed. */
export function writeResult(out: string, mode: string): boolean {
  writeFileSync(join(out, 'result.json'), JSON.stringify({ mode, checks, numbers }, null, 2))
  return checks.every((entry) => entry.pass)
}

export const round = (value: number) => Math.round(value * 10) / 10

export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return Number.NaN
  const sorted = [...values].sort((a, b) => a - b)
  const at = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
  return sorted[Math.max(0, at)] as number
}

export const spread = (values: readonly number[]) => ({
  n: values.length,
  median: round(percentile(values, 50)),
  p95: round(percentile(values, 95)),
  max: values.length === 0 ? Number.NaN : round(values.reduce((a, b) => (b > a ? b : a))),
})

/** Run `work` over `items`, at most `limit` at a time. */
export async function inBatches<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const at = next++
        results[at] = await work(items[at] as T)
      }
    }),
  )
  return results
}

export async function waitUntil(
  test: () => Promise<boolean> | boolean,
  what: string,
  timeoutMs: number,
  everyMs = 500,
): Promise<number> {
  const started = Date.now()
  while (!(await test())) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting until ${what}`)
    await delay(everyMs)
  }
  return Date.now() - started
}

export function hardware(): Record<string, unknown> {
  const list = cpus()
  return { cpus: list.length, model: list[0]?.model ?? 'unknown', platform: process.platform }
}

// ---- process figures -----------------------------------------------------------------------

export interface HostTotals {
  loaded: number
  loading: number
  loadsRunning: number
  loadsQueued: number
  loads: number
  drops: number
  refusals: Record<string, number>
}

export interface VersionTotals {
  process: {
    holderId: string
    dataHost: HostTotals
    liveHost: HostTotals | null
    registriesConstructed: number
    limits?: { loadConcurrency: number; maxLoaded: number; clientSockets: number }
    refusals?: Record<string, number>
    /** The traffic rates and what each refused since start (POD-8459). */
    rates?: Record<string, number>
    rateRefusals?: Record<string, number>
  }
}

export async function versionOf(process: HarnessProcess): Promise<VersionTotals> {
  const response = await process.diagnostics()
  if (!response.ok) throw new Error(`${process.name} diagnostics: HTTP ${response.status}`)
  return (await response.json()) as VersionTotals
}

export interface OperatorView {
  process: {
    holderId: string
    loopDelayMs: LoopDelay | null
    /** The ten workspaces with the most loop time in the last minute (POD-8459). */
    topLoopTime?: { workspaceId: string; loopMs: number }[]
  }
  workspaces: OperatorWorkspaceFigures[]
}

export async function operatorOf(process: HarnessProcess, token: string): Promise<OperatorView> {
  const response = await operatorFetch(`${process.url}/operator/workspaces`, {
    headers: { authorization: `Bearer ${token}` },
  })
  if (response.status !== 200) {
    throw new Error(`${process.name} operator route: ${response.status} ${await response.text()}`)
  }
  return (await response.json()) as OperatorView
}

/** `recovery pass` lines in the machine processes' logs, for the given workspaces. */
export function recoveryPasses(
  processes: readonly HarnessProcess[],
  ids: ReadonlySet<string>,
): number {
  let passes = 0
  for (const count of recoveryPassesBy(processes, ids).values()) passes += count
  return passes
}

/** `recovery pass` lines per workspace, for the given workspaces. */
export function recoveryPassesBy(
  processes: readonly HarnessProcess[],
  ids: ReadonlySet<string>,
): Map<string, number> {
  const passes = new Map<string, number>()
  for (const process of processes) {
    for (const record of process.records()) {
      const id = String(record.workspaceId)
      if (record.msg === 'recovery pass' && ids.has(id)) passes.set(id, (passes.get(id) ?? 0) + 1)
    }
  }
  return passes
}

/** The `loop minute` records of a process whose minute touches [from, to). */
export function loopMinutes(
  process: HarnessProcess,
  from: number,
  to: number,
): { at: unknown; utilizationPct: number; stallP99Ms: unknown; stallMaxMs: unknown }[] {
  return process
    .records()
    .filter(
      (record) =>
        record.msg === 'loop minute' &&
        Date.parse(String(record.at)) >= from - 60_000 &&
        Date.parse(String(record.at)) < to,
    )
    .map((record) => ({
      at: record.at,
      utilizationPct: round(Number(record.utilizationPct)),
      stallP99Ms: record.stallP99Ms,
      stallMaxMs: record.stallMaxMs,
    }))
}
