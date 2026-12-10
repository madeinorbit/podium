/**
 * AN APPROVED OPERATION ON THIS MACHINE (POD-8076): the four kinds over a real daemon database
 * and the real runner, with a fake podium binary (a shell script that logs its arguments and
 * exits as told). The server is played by the test: it hands the command in; the result waits in
 * the daemon database, as it does until the server saves it.
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MACHINE_OPERATION_OUTPUT_MAX, type MachineCommandMessage } from '@podium/protocol/daemon'
import { afterEach, describe, expect, it } from 'vitest'
import { daemonDatabaseIdentity, type MachineCommandStore, openMachineCommandStore } from '../db'
import { releaseTestReportStores, testReportStore } from '../fixtures/report-store'
import { createCommandKinds } from './kinds'
import {
  type MachineOperationDeps,
  outputTail,
  registerMachineOperationKinds,
  STOP_START_DELAY_S,
} from './machine-operations'
import { MachineCommandRunner } from './runner'

afterEach(() => {
  releaseTestReportStores()
})

/** A podium binary that appends its arguments to `calls` and answers as the case says. */
function fakePodium(dir: string, opts: { updateExit?: number; sleepS?: number } = {}): string {
  const variant =
    opts.updateExit === undefined && opts.sleepS === undefined
      ? ''
      : `-u${opts.updateExit ?? 0}-s${opts.sleepS ?? 0}`
  const bin = join(dir, `podium${variant}`)
  writeFileSync(
    bin,
    [
      '#!/bin/sh',
      `echo "$@" >> "${join(dir, 'calls')}"`,
      ...(opts.sleepS ? [`sleep ${opts.sleepS}`] : []),
      'case "$1" in',
      `  update) echo "podium update: done"; exit ${opts.updateExit ?? 0} ;;`,
      '  channel) echo "podium update channel: $2"; exit 0 ;;',
      '  set-server) echo "podium server URL set to $2"; exit 0 ;;',
      '  bad) exit 3 ;;',
      'esac',
      'exit 1',
      '',
    ].join('\n'),
  )
  chmodSync(bin, 0o755)
  return bin
}

const callsOf = (dir: string): string[] =>
  existsSync(join(dir, 'calls'))
    ? readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').filter(Boolean)
    : []

interface Daemon {
  readonly dir: string
  readonly store: MachineCommandStore
  runner: MachineCommandRunner
  /** A daemon start over the same database: a new runner whose kinds have `deps`. */
  restart(deps?: Partial<MachineOperationDeps>): Promise<void>
}

async function daemon(deps: Partial<MachineOperationDeps> = {}, dir?: string): Promise<Daemon> {
  const at = dir ?? mkdtempSync(join(tmpdir(), 'podium-machine-ops-'))
  const reports = testReportStore(at)
  const store = openMachineCommandStore(reports.db, reports)
  const runnerWith = (more: Partial<MachineOperationDeps>) => {
    const kinds = createCommandKinds()
    registerMachineOperationKinds(kinds, {
      appVersion: '1.0.0',
      bin: fakePodium(at),
      configuredChannel: () => 'stable',
      configuredServerUrl: () => 'wss://old.example',
      serverUrlOf: (target) => target,
      launchDetached: () => undefined,
      ...deps,
      ...more,
    })
    return new MachineCommandRunner({
      store,
      kinds,
      databaseId: daemonDatabaseIdentity(reports.db).databaseId,
      send: () => undefined,
      linked: () => false,
    })
  }
  const d: Daemon = {
    dir: at,
    store,
    runner: runnerWith({}),
    restart: async (more = {}) => {
      d.runner.close()
      d.runner = runnerWith(more)
      d.runner.start()
      await d.runner.idle()
    },
  }
  return d
}

const frame = (
  d: Daemon,
  seq: number,
  kind: MachineCommandMessage['kind'],
  body: unknown,
): MachineCommandMessage => ({
  type: 'machineCommand',
  epoch: d.store.position().epoch,
  seq,
  after: seq - 1,
  id: `approval:apr_${seq}`,
  kind,
  partition: 'machine:m1',
  body,
})

async function run(d: Daemon, message: MachineCommandMessage) {
  d.runner.onCommand(message)
  await new Promise<void>((resolve) => setImmediate(resolve))
  await d.runner.idle()
  return d.store.get(message.id)
}

/** The command is held `running`, as a daemon that died in the middle of it leaves it. */
function heldRunning(d: Daemon, message: MachineCommandMessage): void {
  expect(
    d.store.receive({
      seq: message.seq,
      after: message.after,
      id: message.id,
      kind: message.kind,
      partition: message.partition,
      body: message.body,
    }),
  ).toBe('stored')
  expect(d.store.start(message.id)).toBe(true)
}

describe('machine.update', () => {
  it('exit 0: succeeded, not updated, with the output', async () => {
    const d = await daemon()
    const ended = await run(d, frame(d, 1, 'machine.update', { fromVersion: '1.0.0' }))
    expect(ended).toMatchObject({
      state: 'succeeded',
      result: { output: 'podium update: done', exitCode: 0, updated: false },
    })
    expect(callsOf(d.dir)).toEqual(['update'])
  })

  it('exit 10: succeeded, updated', async () => {
    const d = await daemon()
    await d.restart({ bin: fakePodium(d.dir, { updateExit: 10 }) })
    const ended = await run(d, frame(d, 1, 'machine.update', { fromVersion: '1.0.0' }))
    expect(ended).toMatchObject({ state: 'succeeded', result: { exitCode: 10, updated: true } })
  })

  it('exit 10, then the daemon restarts before it reports: a new version is succeeded, updated', async () => {
    const d = await daemon()
    const message = frame(d, 1, 'machine.update', { fromVersion: '1.0.0' })
    heldRunning(d, message)
    await d.restart({ appVersion: '1.1.0' })
    expect(d.store.get(message.id)).toMatchObject({
      state: 'succeeded',
      result: { updated: true },
    })
    // The check did not run it again.
    expect(callsOf(d.dir)).toEqual([])
  })

  it('a restart on the same version: unknown, not updated (it may not have run)', async () => {
    const d = await daemon()
    const message = frame(d, 1, 'machine.update', { fromVersion: '1.0.0' })
    heldRunning(d, message)
    await d.restart({ appVersion: '1.0.0' })
    expect(d.store.get(message.id)).toMatchObject({ state: 'unknown', reason: 'not-updated' })
    expect(callsOf(d.dir)).toEqual([])
  })

  it('a non-zero exit other than 10 fails with its output and exit code', async () => {
    const d = await daemon()
    await d.restart({ bin: fakePodium(d.dir, { updateExit: 2 }) })
    const ended = await run(d, frame(d, 1, 'machine.update', {}))
    expect(ended).toMatchObject({
      state: 'failed',
      reason: 'exit-nonzero',
      result: { exitCode: 2, output: 'podium update: done' },
    })
  })

  it('past its own limit after the start: failed timed-out', async () => {
    const d = await daemon()
    await d.restart({ bin: fakePodium(d.dir, { sleepS: 5 }), limitMs: 200 })
    const ended = await run(d, frame(d, 1, 'machine.update', {}))
    expect(ended).toMatchObject({
      state: 'failed',
      reason: 'timed-out',
      result: { exitCode: null },
    })
  })
})

describe('machine.channel', () => {
  it('runs `podium channel <target>`', async () => {
    const d = await daemon()
    const ended = await run(d, frame(d, 1, 'machine.channel', { target: 'edge' }))
    expect(ended).toMatchObject({
      state: 'succeeded',
      result: { output: 'podium update channel: edge' },
    })
    expect(callsOf(d.dir)).toEqual(['channel edge'])
  })

  it('restart check: the configured channel is the target → succeeded; else unknown', async () => {
    const d = await daemon()
    const one = frame(d, 1, 'machine.channel', { target: 'edge' })
    heldRunning(d, one)
    await d.restart({ configuredChannel: () => 'edge' })
    expect(d.store.get(one.id)).toMatchObject({ state: 'succeeded' })
    const two = frame(d, 2, 'machine.channel', { target: 'dev' })
    heldRunning(d, two)
    await d.restart({ configuredChannel: () => 'edge' })
    expect(d.store.get(two.id)).toMatchObject({ state: 'unknown', reason: 'not-switched' })
    expect(callsOf(d.dir)).toEqual([])
  })
})

describe('machine.stop', () => {
  it('answers succeeded, scheduled, and starts the stop detached a few seconds later', async () => {
    const launched: Array<{ command: string; args: readonly string[]; delayS: number }> = []
    const d = await daemon({
      launchDetached: (command, args, delayS) => {
        launched.push({ command, args, delayS })
      },
    })
    const ended = await run(d, frame(d, 1, 'machine.stop', {}))
    expect(ended).toMatchObject({ state: 'succeeded', result: { scheduled: true, exitCode: null } })
    expect(launched).toEqual([
      { command: join(d.dir, 'podium'), args: ['stop'], delayS: STOP_START_DELAY_S },
    ])
  })

  it('a daemon that starts again with the stop running was stopped: succeeded, nothing runs again', async () => {
    let launches = 0
    const d = await daemon({ launchDetached: () => void launches++ })
    const message = frame(d, 1, 'machine.stop', {})
    heldRunning(d, message)
    await d.restart({ launchDetached: () => void launches++ })
    expect(d.store.get(message.id)).toMatchObject({
      state: 'succeeded',
      result: { scheduled: true },
    })
    expect(launches).toBe(0)
  })

  it('a stop that cannot be started fails launch-failed', async () => {
    const d = await daemon({
      launchDetached: () => {
        throw new Error('systemd-run refused it')
      },
    })
    const ended = await run(d, frame(d, 1, 'machine.stop', {}))
    expect(ended).toMatchObject({ state: 'failed', reason: 'launch-failed' })
  })
})

describe('machine.set-server', () => {
  it('runs `podium set-server <target>` and reports first: the switch is at the next start', async () => {
    const d = await daemon()
    const ended = await run(d, frame(d, 1, 'machine.set-server', { target: 'wss://next.example' }))
    expect(ended).toMatchObject({
      state: 'succeeded',
      result: { output: 'podium server URL set to wss://next.example', exitCode: 0 },
    })
    expect(callsOf(d.dir)).toEqual(['set-server wss://next.example'])
  })

  it('restart check: the configured server is the target → succeeded; else unknown', async () => {
    const d = await daemon()
    const one = frame(d, 1, 'machine.set-server', { target: 'wss://next.example' })
    heldRunning(d, one)
    await d.restart({ configuredServerUrl: () => 'wss://next.example' })
    expect(d.store.get(one.id)).toMatchObject({ state: 'succeeded' })
    const two = frame(d, 2, 'machine.set-server', { target: 'wss://other.example' })
    heldRunning(d, two)
    await d.restart({ configuredServerUrl: () => 'wss://next.example' })
    expect(d.store.get(two.id)).toMatchObject({ state: 'unknown', reason: 'not-switched' })
    expect(callsOf(d.dir)).toEqual([])
  })
})

describe('run once', () => {
  it('the same command delivered twice runs the operation once', async () => {
    const d = await daemon()
    const message = frame(d, 1, 'machine.channel', { target: 'edge' })
    d.runner.onCommand(message)
    d.runner.onCommand(message)
    await new Promise<void>((resolve) => setImmediate(resolve))
    await d.runner.idle()
    await run(d, message)
    expect(callsOf(d.dir)).toEqual(['channel edge'])
  })
})

describe('the output', () => {
  it('keeps the last characters and says the start was cut', () => {
    const long = `${'a'.repeat(100)}${'b'.repeat(MACHINE_OPERATION_OUTPUT_MAX)}`
    expect(outputTail(long)).toEqual({
      output: 'b'.repeat(MACHINE_OPERATION_OUTPUT_MAX),
      truncated: true,
    })
    expect(outputTail(' short \n')).toEqual({ output: 'short' })
  })
})
