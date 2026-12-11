/**
 * A SELF-HOSTED START RUNS THE RECOVERY PASS ONLY AFTER AN UNCLEAN END (POD-8124; design
 * POD-8084 section 3.3). The live load writes this process's live-holder mark and the clean
 * close deletes it, so:
 *
 * - a first start, and a start after a clean stop, run no recovery pass, and the stop leaves no
 *   mark;
 * - a start that finds the mark of a process that is gone (what a killed or crashed server
 *   leaves) deletes it, runs the pass once, and writes its own.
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

/** The live-holder mark as stored, read with the server stopped. */
async function storedMark() {
  const database = await StoreDatabase.open(storeLocation(), null, {
    bootWorkspace: SELF_HOSTED_WORKSPACE_ID,
  })
  try {
    return await (await database.workspace(SELF_HOSTED_WORKSPACE_ID)).liveHolderMark.read()
  } finally {
    await database.close()
  }
}

/** Leave the mark a killed process leaves: its holder id and a pipe nothing listens on. */
async function leaveDeadMark(stateDir: string): Promise<void> {
  const database = await StoreDatabase.open(storeLocation(), null, {
    bootWorkspace: SELF_HOSTED_WORKSPACE_ID,
  })
  try {
    const store = await database.workspace(SELF_HOSTED_WORKSPACE_ID)
    await store.liveHolderMark.write('a-killed-process', `unix:${join(stateDir, 'gone.sock')}`)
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

  const start = async () => await startServer({ skipSyncWorkerForTests: true, port: 0 })
  const live = () => {
    const composition = server?.hosts.live?.loaded(SELF_HOSTED_WORKSPACE_ID)
    if (!composition) throw new Error('the self-hosted workspace is not live')
    return composition
  }

  it('runs none at a first start or after a clean stop; the stop leaves no mark', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'podium-recovery-evidence-clean-'))
    dirs.push(stateDir)
    process.env.PODIUM_STATE_DIR = stateDir

    server = await start()
    const first = await live().data.store.liveHolderMark.read()
    expect(first?.holder).toBeDefined()
    expect(live().registry.recoveryPasses).toBe(0)
    await server.close()
    server = undefined
    expect(await storedMark()).toBeUndefined()

    server = await start()
    const second = await live().data.store.liveHolderMark.read()
    expect(second?.holder).toBeDefined()
    expect(second?.holder).not.toBe(first?.holder)
    // Owned work after the start had its chance to run.
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(live().registry.recoveryPasses).toBe(0)
  }, 60_000)

  it('runs it once after a process that ended without closing, and takes the mark over', async () => {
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
    const mark = await live().data.store.liveHolderMark.read()
    expect(mark?.holder).toBeDefined()
    expect(mark?.holder).not.toBe('a-killed-process')
  }, 60_000)
})
