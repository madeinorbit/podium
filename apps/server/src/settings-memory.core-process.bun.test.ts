/** Saved changes reach the Core holding the matching memory, on both database engines. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { startCoreTestCluster } from './test-support/core-test-cluster'
import type { CoreMemoryRefreshState } from './test-support/core-test-memory-refresh'

const plainLink = { 'x-forwarded-proto': 'http', 'x-forwarded-for': '198.51.100.8' }
const roles = { 0: 'api,machine', 1: 'api,machine' }

async function until<T>(
  read: () => Promise<T>,
  matches: (value: T) => boolean,
  withinMs = 2_000,
): Promise<T> {
  const started = Date.now()
  let value = await read()
  while (!matches(value)) {
    if (Date.now() - started >= withinMs)
      throw new Error(`refresh missed ${withinMs} ms: ${JSON.stringify(value)}`)
    await delay(20)
    value = await read()
  }
  return value
}

for (const engine of ['sqlite', 'pg'] as const) {
  describe(`${engine}: held settings, machine and session refreshes`, () => {
    let cluster: Awaited<ReturnType<typeof startCoreTestCluster>>
    let machineId: string
    let alice: string
    let bob: string
    const read = async () =>
      (await cluster.memoryRefresh(1, { op: 'diagnostics' })) as CoreMemoryRefreshState
    const unrelated = async () => {
      const before = await read()
      await cluster.memoryRefresh(0, { op: 'unrelatedSettings' })
      await until(
        read,
        (now) =>
          (now.refreshes.instancePreferences ?? 0) > (before.refreshes.instancePreferences ?? 0),
      )
      return { before, after: await read() }
    }

    beforeAll(async () => {
      // A 30-second poll means the two-second assertions must use the cross-process signal.
      cluster = await startCoreTestCluster(engine, { wakeUpPollMs: 30_000, roles })
      machineId = (await cluster.enrollDaemon()).machineId
      alice = (await cluster.addMember(0, { name: 'refresh-alice', role: 'member' })).memberId
      bob = (await cluster.addMember(0, { name: 'refresh-bob', role: 'member' })).memberId
      await cluster.memoryRefresh(0, { op: 'diagnostics' })
      await read()
    }, 120_000)
    afterAll(async () => await cluster?.close(), 30_000)

    test('trusted networks saved on A republish the machine link kind on B', async () => {
      const daemon = await cluster.enrollDaemon()
      const socket = await cluster.connectDaemon(1, daemon, [], plainLink)
      try {
        expect(
          await cluster.memoryRefresh(1, { op: 'linkKind', machineId: daemon.machineId }),
        ).toBe('plain')
        const before = await read()
        await cluster.memoryRefresh(0, { op: 'networks', ranges: ['198.51.100.0/24'] })
        await until(
          read,
          (now) =>
            now.networksChanged > before.networksChanged &&
            now.conditions.slice(before.conditions.length).includes(daemon.machineId),
        )
        expect(
          await cluster.memoryRefresh(1, { op: 'linkKind', machineId: daemon.machineId }),
        ).toBe('trusted')
      } finally {
        socket.terminate()
      }
    }, 20_000)

    test('an unrelated setting does not republish link kinds', async () => {
      const { before, after } = await unrelated()
      expect(after.networksChanged).toBe(before.networksChanged)
    })

    test('Telegram routing saved on A reconfigures B', async () => {
      await cluster.memoryRefresh(0, { op: 'secret', token: '123:initial-test-token' })
      const before = await read()
      await cluster.memoryRefresh(0, { op: 'telegramRoute', memberId: alice, chatId: '12345' })
      const after = await until(read, (now) => now.adapterStarts > before.adapterStarts)
      expect(after.configured).toBeGreaterThan(before.configured)
    })

    test('a server-only bot-token change reconfigures B without a client log row', async () => {
      const before = await read()
      const heads = (await cluster.memoryRefresh(0, {
        op: 'secret',
        token: '123:rotated-test-token',
      })) as { before: number; after: number }
      expect(heads.after).toBe(heads.before)
      await until(
        read,
        (now) => now.configured > before.configured && now.adapterStarts > before.adapterStarts,
      )
    })

    test('an unrelated setting does not configure Telegram', async () => {
      const { before, after } = await unrelated()
      expect(after.configured).toBe(before.configured)
    })

    test('enabling one member on A re-arms only that member on B', async () => {
      for (const [member, sessionId] of [
        [alice, 'ses_refresh_alice'],
        [alice, 'ses_refresh_alice_other'],
        [bob, 'ses_refresh_bob'],
      ] as const) {
        await cluster.sessionRow(0, {
          op: 'seed',
          row: { sessionId, machineId, ownerUserId: member, status: 'live' },
        })
        await cluster.memoryRefresh(1, { op: 'holdRetryable', sessionId })
      }
      const before = await read()
      // One session may read the new switch before the refresh handles it.
      // That decision must not swallow the re-arm owed to its sibling.
      await cluster.setWakeUpsDropped(1, true)
      try {
        await cluster.memoryRefresh(0, { op: 'autoContinue', memberId: alice, enabled: true })
        await cluster.memoryRefresh(1, { op: 'holdRetryable', sessionId: 'ses_refresh_alice' })
      } finally {
        await cluster.setWakeUpsDropped(1, false)
      }
      await cluster.memoryRefresh(0, { op: 'unrelatedSettings' })
      const after = await until(read, (now) => now.continued.includes('ses_refresh_alice_other'))
      expect(after.continued).toContain('ses_refresh_alice')
      expect(after.continued).not.toContain('ses_refresh_bob')
      expect(after.rearmed.slice(before.rearmed.length)).toEqual([
        {
          enabled: true,
          ids: ['ses_refresh_alice', 'ses_refresh_alice_other'],
          only: ['ses_refresh_alice', 'ses_refresh_alice_other'],
        },
      ])
    }, 20_000)

    test('an unrelated setting does not re-arm retryable sessions', async () => {
      const { before, after } = await unrelated()
      expect(after.rearmed).toEqual(before.rearmed)
      expect(after.continued).toEqual(before.continued)
    })

    test('a machine revoked on A fences its live connection on B', async () => {
      const daemon = await cluster.enrollDaemon()
      const socket = await cluster.connectDaemon(1, daemon)
      try {
        const closed = once(socket, 'close', { signal: AbortSignal.timeout(2_000) })
        await cluster.memoryRefresh(0, { op: 'revoke', machineId: daemon.machineId })
        await closed
      } finally {
        socket.terminate()
      }
    }, 20_000)

    test('a session archived on A loses its git attribution on B', async () => {
      const sessionId = 'ses_refresh_git'
      await cluster.sessionRow(0, { op: 'seed', row: { sessionId, machineId, status: 'exited' } })
      await cluster.memoryRefresh(1, { op: 'holdGit', sessionId })
      expect((await read()).gitSessions).toContain(sessionId)
      await cluster.memoryRefresh(0, { op: 'archive', sessionId })
      await until(read, (now) => !now.gitSessions.includes(sessionId))
    })

    test('five and two hundred unheld session changes run zero git activity statements', async () => {
      for (const size of [5, 200]) {
        expect(await cluster.memoryRefresh(1, { op: 'unheldStatements', size })).toBe(0)
      }
    })

    test('the held repository list follows another process', async () => {
      const path = '/refresh-registry'
      expect(await cluster.memoryRefresh(1, { op: 'repos' })).not.toContain(path)
      await cluster.memoryRefresh(0, { op: 'addRepo', machineId, path })
      await until(
        async () => (await cluster.memoryRefresh(1, { op: 'repos' })) as string[],
        (paths) => paths.includes(path),
      )
    })

    test('restarting B loads trusted networks saved while it was down', async () => {
      const daemon = await cluster.enrollDaemon()
      await cluster.stop(1)
      await cluster.memoryRefresh(0, { op: 'networks', ranges: ['198.51.100.0/25'] })
      await cluster.start(1)
      const socket = await cluster.connectDaemon(1, daemon, [], plainLink)
      try {
        expect(
          await cluster.memoryRefresh(1, { op: 'linkKind', machineId: daemon.machineId }),
        ).toBe('trusted')
        expect((await read()).networksChanged).toBe(0)
      } finally {
        socket.terminate()
      }
    }, 60_000)

    test('restarting B refuses a machine revoked while it was down', async () => {
      const daemon = await cluster.enrollDaemon()
      await cluster.stop(1)
      await cluster.memoryRefresh(0, { op: 'revoke', machineId: daemon.machineId })
      await cluster.start(1)
      await expect(cluster.connectDaemon(1, daemon)).rejects.toThrow()
    }, 60_000)
  })

  test(`${engine}: the existing poll heals dropped network and notification-config signals`, async () => {
    const pollMs = 250
    const cluster = await startCoreTestCluster(engine, { wakeUpPollMs: pollMs, roles })
    try {
      const read = async () =>
        (await cluster.memoryRefresh(1, { op: 'diagnostics' })) as CoreMemoryRefreshState
      await cluster.memoryRefresh(0, { op: 'diagnostics' })
      const before = await read()
      await cluster.setWakeUpsDropped(1, true)
      await cluster.memoryRefresh(0, { op: 'networks', ranges: ['203.0.113.0/24'] })
      await until(read, (now) => now.networksChanged > before.networksChanged, pollMs + 1_000)
      const configured = (await read()).configured
      const heads = (await cluster.memoryRefresh(0, {
        op: 'secret',
        token: '123:polled-test-token',
      })) as { before: number; after: number }
      expect(heads.after).toBe(heads.before)
      await until(read, (now) => now.configured > configured, pollMs + 1_000)
      expect(await cluster.setWakeUpsDropped(1, false)).toBeGreaterThan(0)
    } finally {
      await cluster.close()
    }
  }, 120_000)

  test(`${engine}: two Cores racing their first seals adopt the same data key`, async () => {
    const cluster = await startCoreTestCluster(engine, { roles })
    try {
      await cluster.memoryRefresh(0, { op: 'diagnostics' })
      await cluster.memoryRefresh(1, { op: 'diagnostics' })
      const sealed = (await Promise.all([
        cluster.memoryRefresh(0, { op: 'seal', value: 'FAKE-first-seal-a' }),
        cluster.memoryRefresh(1, { op: 'seal', value: 'FAKE-first-seal-b' }),
      ])) as { keyId: string; opened: string }[]
      expect(sealed[0]?.keyId).toBe(sealed[1]?.keyId)
      expect(sealed.map((entry) => entry.opened)).toEqual([
        'FAKE-first-seal-a',
        'FAKE-first-seal-b',
      ])
    } finally {
      await cluster.close()
    }
  }, 120_000)
}
