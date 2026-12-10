/**
 * One OS process of the local adapter's two-process tests (local-processes.test.ts).
 *
 * Run as `bun local-race-child.ts '<json ChildTask>'`. Each round waits at a
 * two-party barrier (a file per process and round), runs
 * this process's part of the scenario and records the outcome; the outcomes are
 * written as JSON to `<sync>/result-<id>.json` at the end. Some scenarios end
 * the process with SIGKILL at a named write step instead. Round writes are not
 * durable: the fsyncs would only slow the rounds, and the race does not depend on them.
 */

import { access, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { asWorkspaceId } from '@podium/model'
import { blobKey } from '../key'
import { LocalBlobStorage, type LocalWriteStep } from '../local'
import { BlobBusy, BlobConditionFailed, type BlobStore } from '../types'

export type RaceScenario =
  | 'ifAbsent'
  | 'ifMatch'
  | 'matchVsDelete'
  | 'matchVsPut'
  | 'putVsDirDelete'
  | 'killHoldingLock'
  | 'killAfterLink'
  | 'pauseAfterTemp'
  | 'unconditional'

export interface ChildTask {
  scenario: RaceScenario
  /** 0 or 1: which side of the scenario this process plays. */
  id: number
  rounds: number
  stateDir: string
  /** Barrier files, the etag file and the result files live here. */
  sync: string
  /** Concurrent writers in this process (ifMatch). */
  writers?: number
  hardLinks?: boolean
  lockStaleMs?: number
}

/** 'ok', a refused condition's name, 'busy', or 'error: <message>'. */
export type Outcome = string

const task = JSON.parse(process.argv[2] ?? '{}') as ChildTask
const encoder = new TextEncoder()

async function waitForFile(path: string): Promise<string> {
  for (;;) {
    try {
      return await readFile(path, 'utf8')
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
  }
}

/**
 * Both processes leave round `round` together. Each round is a new file per
 * process, written once and never replaced: on NTFS a rename over a file the
 * other process has open for reading fails.
 */
async function barrier(round: number): Promise<void> {
  await writeFile(join(task.sync, `at-${task.id}-${round}`), '')
  const other = join(task.sync, `at-${1 - task.id}-${round}`)
  for (;;) {
    try {
      await access(other)
      return
    } catch {}
    await new Promise((resolve) => setImmediate(resolve))
  }
}

async function outcome(work: Promise<unknown>): Promise<Outcome> {
  try {
    await work
    return 'ok'
  } catch (error) {
    if (error instanceof BlobConditionFailed) return error.condition
    if (error instanceof BlobBusy) return 'busy'
    return `error: ${error instanceof Error ? error.message : String(error)}`
  }
}

function kill(): never {
  process.kill(process.pid, 'SIGKILL')
  throw new Error('unreachable')
}

function store(onStep?: (step: LocalWriteStep) => void | Promise<void>): BlobStore {
  return new LocalBlobStorage({
    stateDir: task.stateDir,
    ...(task.hardLinks !== undefined ? { hardLinks: task.hardLinks } : {}),
    ...(task.lockStaleMs !== undefined ? { lockStaleMs: task.lockStaleMs } : {}),
    ...(onStep ? { onStep } : {}),
  }).forWorkspace(asWorkspaceId('local'))
}

const text = (value: string) => encoder.encode(value)

async function main(): Promise<void> {
  const results: Outcome[][] = []
  switch (task.scenario) {
    case 'killHoldingLock': {
      const killing = store((step) => (step === 'locked' ? kill() : undefined))
      await killing.put(blobKey('transcripts/crash/locked'), text('never'))
      return
    }
    case 'killAfterLink': {
      const killing = store((step) => (step === 'linked' ? kill() : undefined))
      await killing.put(blobKey('transcripts/crash/linked'), text('complete bytes'), {
        ifAbsent: true,
      })
      return
    }
    case 'pauseAfterTemp': {
      const pausing = store(async (step) => {
        if (step !== 'temp-written') return
        await writeFile(join(task.sync, 'paused'), '1')
        await waitForFile(join(task.sync, 'go'))
      })
      results.push([
        await outcome(pausing.put(blobKey('transcripts/slow/part'), text('slow bytes'))),
      ])
      break
    }
    case 'unconditional': {
      results.push([await outcome(store().put(blobKey('transcripts/held/x'), text('new bytes')))])
      break
    }
    default: {
      const blobs = store()
      const etags =
        task.scenario === 'ifMatch' ||
        task.scenario === 'matchVsDelete' ||
        task.scenario === 'matchVsPut'
          ? (JSON.parse(await waitForFile(join(task.sync, 'etags.json'))) as string[])
          : []
      for (let round = 0; round < task.rounds; round += 1) {
        await barrier(round)
        results.push(await runRound(blobs, round, etags[round] ?? ''))
      }
    }
  }
  await writeFile(join(task.sync, `result-${task.id}.json`), JSON.stringify(results))
}

async function runRound(blobs: BlobStore, round: number, etag: string): Promise<Outcome[]> {
  const key = blobKey(`transcripts/race/k${round}`)
  const mine = text(`p${task.id}-r${round}`)
  switch (task.scenario) {
    case 'ifAbsent':
      return [await outcome(blobs.put(key, mine, { ifAbsent: true, durable: false }))]
    case 'ifMatch': {
      const writers = Array.from({ length: task.writers ?? 1 }, (_, w) =>
        outcome(
          blobs.put(key, text(`p${task.id}-w${w}-r${round}`), { ifMatch: etag, durable: false }),
        ),
      )
      return await Promise.all(writers)
    }
    case 'matchVsDelete':
      return [
        await outcome(
          task.id === 0
            ? blobs.put(key, mine, { ifMatch: etag, durable: false })
            : blobs.delete(key, { durable: false }),
        ),
      ]
    case 'matchVsPut':
      return [
        await outcome(
          task.id === 0
            ? blobs.put(key, mine, { ifMatch: etag, durable: false })
            : blobs.put(key, mine, { durable: false }),
        ),
      ]
    case 'putVsDirDelete': {
      const dir = `transcripts/d${round}/x`
      return [
        await outcome(
          task.id === 0
            ? blobs.delete(blobKey(`${dir}/a`), { durable: false })
            : blobs.put(blobKey(`${dir}/b`), mine, { ifAbsent: true, durable: false }),
        ),
      ]
    }
    default:
      throw new Error(`no rounds in scenario ${task.scenario}`)
  }
}

await main()
