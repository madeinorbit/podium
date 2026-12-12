/**
 * A SELF-HOSTED START RUNS THE RECOVERY PASS ONLY AFTER AN UNCLEAN END (POD-8124; design
 * POD-8084 section 3.3). The live load takes the workspace on its lock row (`sync_feed.live_holder`,
 * POD-8469) and the clean close clears it, so:
 *
 * - a first start, and a start after a clean stop, run no recovery pass, and the stop leaves no
 *   holder named;
 * - a start that finds a holder that is gone (what a killed or crashed server leaves) takes
 *   it over, runs the pass once, and names itself, at the next owner number.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SELF_HOSTED_WORKSPACE_ID } from './self-hosted-workspace'
import { startServer } from './server'
import { StoreDatabase, storeLocation } from './store'

const priorStateDir = process.env.PODIUM_STATE_DIR

async function until(check: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** The live holder as stored, read with the server stopped. */
async function storedMark() {
  const database = await StoreDatabase.open(storeLocation(), null, {
    bootWorkspace: SELF_HOSTED_WORKSPACE_ID,
  })
  try {
    return await (await database.workspace(SELF_HOSTED_WORKSPACE_ID)).liveHolder.read()
  } finally {
    await database.close()
  }
}

/** Leave what a killed process leaves: its holder id and a pipe nothing listens on. */
async function leaveDeadMark(stateDir: string): Promise<void> {
  const database = await StoreDatabase.open(storeLocation(), null, {
    bootWorkspace: SELF_HOSTED_WORKSPACE_ID,
  })
  try {
    const store = await database.workspace(SELF_HOSTED_WORKSPACE_ID)
    const taken = await store.liveHolder.take(
      'a-killed-process',
      `unix:${join(stateDir, 'gone.sock')}`,
      null,
    )
    if (taken === undefined) throw new Error('a holder was still named after a clean stop')
  } finally {
    await database.close()
  }
}

describe('the recovery pass at a self-hosted start', () => {
  const dirs: string[] = []
  let server: Awaited<ReturnType<typeof startServer>> | undefined

  afterEach(async () => {
    await server?.close()
    server = undefined
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
    process.env.PODIUM_STATE_DIR = priorStateDir
  })

  const start = async () =>
    await startServer({
      apiAndMachineInOneProcessForTests: true,
      skipSyncWorkerForTests: true,
      port: 0,
    })
  const live = () => {
    const composition = server?.hosts.live?.loaded(SELF_HOSTED_WORKSPACE_ID)
    if (!composition) throw new Error('the self-hosted workspace is not live')
    return composition
  }

  it('runs none at a first start or after a clean stop; the stop leaves no holder', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'podium-recovery-evidence-clean-'))
    dirs.push(stateDir)
    process.env.PODIUM_STATE_DIR = stateDir

    server = await start()
    const first = await live().data.store.liveHolder.read()
    expect(first?.holder).toEqual(expect.any(String))
    expect(live().data.store.liveOwnership.epoch).toBe(first?.epoch)
    expect(live().registry.recoveryPasses).toBe(0)
    await server.close()
    server = undefined
    expect(await storedMark()).toEqual({ holder: null, address: null, epoch: first?.epoch })

    server = await start()
    const second = await live().data.store.liveHolder.read()
    expect(second?.holder).toEqual(expect.any(String))
    expect(second?.holder).not.toBe(first?.holder)
    expect(second?.epoch).toBe((first?.epoch ?? 0) + 1)
    // Owned work after the start had its chance to run.
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(live().registry.recoveryPasses).toBe(0)
  }, 60_000)

  it('runs it once after a process that ended without closing, and takes its holder over', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'podium-recovery-evidence-killed-'))
    dirs.push(stateDir)
    process.env.PODIUM_STATE_DIR = stateDir

    server = await start()
    await server.close()
    server = undefined
    await leaveDeadMark(stateDir)

    server = await start()
    await until(() => live().registry.recoveryPasses >= 1, 'the recovery pass runs')
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(live().registry.recoveryPasses).toBe(1)
    const mark = await live().data.store.liveHolder.read()
    expect(mark?.holder).toEqual(expect.any(String))
    expect(mark?.holder).not.toBe('a-killed-process')
  }, 60_000)
})
