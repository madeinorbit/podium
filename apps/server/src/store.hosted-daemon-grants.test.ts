import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { asMachineId } from '@podium/model'
import type { UpdateGrantMessage } from '@podium/protocol'
import { describe, expect, it } from 'vitest'
import { openTestStore, testStoreLocation } from './test-support/open-test-store'

const source = 'abcdef0'.padEnd(40, '1')
const machine = asMachineId('hosted-machine')
const candidate = (grantId: string, version = '0.4.1'): UpdateGrantMessage => ({
  type: 'updateGrant',
  grantId,
  issuedAt: 1000,
  target: {
    version,
    critical: true,
    trust: 'instance',
    artifacts: { headless: { delivery: 'feed', platforms: {} } },
  },
})

function writer(location: string, grant: UpdateGrantMessage) {
  const child = spawn(
    process.execPath,
    [
      '--conditions=@podium/source',
      fileURLToPath(new URL('./test-support/hosted-grant-writer.ts', import.meta.url)),
    ],
    {
      env: {
        ...process.env,
        PODIUM_HOSTED_GRANT_TEST_INPUT: JSON.stringify({ location, source, machine, grant }),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  )
  let output = ''
  let errors = ''
  const ready = new Promise<void>((resolve, reject) => {
    child.stdout.on('data', (data) => {
      output += String(data)
      if (output.split('\n').includes('ready')) resolve()
    })
    child.once('error', reject)
    child.once('close', (code) => {
      if (!output.split('\n').includes('ready'))
        reject(new Error(`grant writer exited ${code}: ${errors}`))
    })
  })
  child.stderr.on('data', (data) => {
    errors += String(data)
  })
  const result = new Promise<{ grant: UpdateGrantMessage; created: boolean }>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code) => {
      const line = output.split('\n').find((line) => line.startsWith('claim:'))
      if (code !== 0 || !line) reject(new Error(`grant writer exited ${code}: ${errors}`))
      else resolve(JSON.parse(line.slice('claim:'.length)))
    })
  })
  // Readiness errors are reported by the awaited ready promise; also observe result early.
  void result.catch(() => undefined)
  return { ready, result, go: () => child.stdin.end('go\n'), stop: () => child.kill() }
}

describe('hosted daemon grant persistence', () => {
  it('joins simultaneous grants from two OS processes on the same database', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'podium-hosted-grant-processes-'))
    const location = join(directory, 'store.db')
    const seed = await openTestStore(location, null)
    const actualLocation = await testStoreLocation(location)
    const first = writer(actualLocation, candidate('process-one'))
    const second = writer(actualLocation, candidate('process-two'))
    try {
      await Promise.all([first.ready, second.ready])
      first.go()
      second.go()
      const claims = await Promise.all([first.result, second.result])
      expect(claims.filter((claim) => claim.created)).toHaveLength(1)
      expect(claims[0]?.grant).toEqual(claims[1]?.grant)
      // Both writers have exited; a new request recovers the committed frame.
      expect(await seed.updateRecovery.hostedGrant(machine, source, candidate('recovery'))).toEqual(
        { created: false, grant: claims[0]?.grant },
      )
    } finally {
      first.stop()
      second.stop()
      await seed.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('chooses one grant across independent writers and recovers it after the writer exits', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'podium-hosted-grants-'))
    const location = join(directory, 'store.db')
    const first = await openTestStore(location, null)
    const second = await openTestStore(location, null)
    let canonical: UpdateGrantMessage | undefined
    try {
      // Independent store executors/connections: no scheduler or in-memory queue is shared.
      // The store lane runs this same race against SQLite and real Postgres.
      const claims = await Promise.all([
        first.updateRecovery.hostedGrant(machine, source, candidate('first')),
        second.updateRecovery.hostedGrant(machine, source, candidate('second')),
      ])
      expect(claims.filter((claim) => claim.created)).toHaveLength(1)
      canonical = claims[0]?.grant
      expect(claims[1]?.grant).toEqual(canonical)
    } finally {
      await first.close()
      await second.close()
    }
    const restarted = await openTestStore(location, null)
    try {
      // A commit followed by a crash before dispatch retains the complete frame.
      expect(
        await restarted.updateRecovery.hostedGrant(machine, source, candidate('after-crash')),
      ).toEqual({ created: false, grant: canonical })
      expect(
        await restarted.updateRecovery.hostedGrant(
          asMachineId('another-machine'),
          source,
          candidate('another'),
        ),
      ).toEqual({ created: true, grant: candidate('another') })
      expect(
        await restarted.updateRecovery.hostedGrant(
          machine,
          source,
          candidate('next-build', '0.4.2'),
        ),
      ).toEqual({ created: true, grant: candidate('next-build', '0.4.2') })
    } finally {
      await restarted.close()
      await rm(directory, { recursive: true, force: true })
    }
  })
})
