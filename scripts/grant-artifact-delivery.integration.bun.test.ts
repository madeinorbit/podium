import { expect, it } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { UpdateGrantMessage, UpdateStatusMessage } from '@podium/protocol'
import { Hono } from 'hono'
import { registerDevFeedRoutes } from '../apps/server/src/modules/updates/artifact-route'
import { MachineUpdateExecutor } from '../packages/runtime/src/machine-update'
import {
  requestMachineUpdate,
  startMachineUpdateControl,
} from '../packages/runtime/src/machine-update-control'
import { createHeadlessMachineUpdateAdapter } from '../packages/runtime/src/machine-update-headless'

it('a direct grant verifies and stages a 100 MiB native feed artifact', async () => {
  const root = mkdtempSync(join(tmpdir(), 'podium-grant-feed-'))
  const installDir = join(root, 'payload')
  const runtimeDir = join(root, 'runtime')
  const packed = join(root, 'pack', 'headless')
  mkdirSync(installDir)
  mkdirSync(packed, { recursive: true })
  writeFileSync(join(installDir, 'VERSION'), '1.0.0\n')
  writeFileSync(join(packed, 'VERSION'), '2.0.0\n')
  // Incompressible blocks keep the HTTP body representative of a built bundle.
  const block = randomBytes(1024 * 1024)
  const fd = openSync(join(packed, 'podium'), 'w', 0o700)
  try {
    for (let index = 0; index < 100; index++) writeSync(fd, block)
  } finally {
    closeSync(fd)
  }
  const archive = join(root, 'bundle.tar.gz')
  execFileSync('tar', ['-czf', archive, '-C', join(root, 'pack'), 'headless'])
  const bytes = readFileSync(archive)
  expect(bytes.byteLength).toBeGreaterThan(100 * 1024 * 1024)
  const key = generateKeyPairSync('ed25519')
  const pubkey = key.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  const digest = `sha256-${createHash('sha256').update(bytes).digest('base64')}`
  const signature = sign(null, bytes, key.privateKey).toString('base64')
  const app = new Hono()
  let downloads = 0
  registerDevFeedRoutes(app, {
    manifestPath: () => undefined,
    authenticate: (request) => request.headers.get('authorization') === 'Bearer fixture',
    publishedArtifact: () => {
      downloads++
      return {
        path: archive,
        platform: 'linux-x86_64',
        version: '2.0.0',
        size: bytes.byteLength,
        digest,
        signature,
      }
    },
  })
  const feed = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch })
  const statuses: UpdateStatusMessage[] = []
  const executor = new MachineUpdateExecutor({
    runtimeDir,
    adapter: createHeadlessMachineUpdateAdapter({
      installDir,
      runningVersion: '1.0.0',
      platform: 'linux-x86_64',
      caps: ['update.delivery.feed'],
      pinnedPubkey: () => pubkey,
      readApplied: () => [],
      readDaemonApplied: () => [],
      fetch: ((input, init) =>
        fetch(input, {
          ...init,
          headers: { authorization: 'Bearer fixture' },
        })) as typeof fetch,
      restart: async () => 'handover-pending',
    }),
    report: (status) => statuses.push(status),
  })
  const control = await startMachineUpdateControl(runtimeDir, executor)
  const grant: UpdateGrantMessage = {
    type: 'updateGrant',
    grantId: 'large-feed',
    issuedAt: 1,
    target: {
      version: '2.0.0',
      critical: false,
      trust: 'instance',
      schema: { migrations: [] },
      artifacts: {
        headless: {
          delivery: 'feed',
          platforms: {
            'linux-x86_64': {
              url: `http://127.0.0.1:${feed.port}/updates/feed/dev/artifact/2.0.0/linux-x86_64`,
              digest,
              signature,
            },
          },
        },
      },
    },
  }
  try {
    expect(await requestMachineUpdate(runtimeDir, '/grant', grant)).toEqual({ accepted: true })
    // Joins the execution admitted by /grant; it cannot start another download.
    await executor.confirmBoot(true)
    const journal = executor.snapshot()
    console.info(
      'large feed grant',
      JSON.stringify({
        bytes: bytes.byteLength,
        phase: journal?.phase,
        detail: journal?.detail,
        percent: journal?.percent,
        rss: process.memoryUsage().rss,
      }),
    )
    expect(journal?.detail).toBeUndefined()
    expect(journal?.phase).toBe('restarting')
    expect(journal?.prepared?.digest).toBe(digest)
    expect(downloads).toBe(1)
    expect(statuses.some((status) => status.percent === 100)).toBe(true)
    expect(readFileSync(join(installDir, 'VERSION'), 'utf8')).toBe('2.0.0\n')
    expect(readFileSync(join(installDir, 'ARTIFACT.sha256'), 'utf8').trim()).toBe(digest)
  } finally {
    await executor.cancel(grant.grantId)
    await control.close()
    await feed.stop(true)
    rmSync(root, { recursive: true, force: true })
  }
}, 60_000)
