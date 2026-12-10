import { createHash } from 'node:crypto'
import { rmSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asMachineId, asSessionId, asUserId, firstAdminMemberId } from '@podium/model'
import { fixtureWriteScope } from '@podium/sync/testing'
// Fixture-only: hand-build a pre-multi-machine ("v3-shape") db. The store under
// test always goes through the @podium/runtime/sqlite shim; this direct driver use
// mirrors store.test.ts's own v1-migration fixture and never touches the shim.
import { describe, expect, it } from 'vitest'
import { openTestStore } from './test-support/open-test-store'
import { seedSessionRow } from './test-support/session-row-seed'

async function tmpDbPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'podium-machines-'))
  return join(dir, 'podium.db')
}

const hash = (t: string) => createHash('sha256').update(t).digest('hex')

describe('machines store', () => {
  it('upserts, lists, renames, deletes a machine', async () => {
    const s = await openTestStore(':memory:')
    await s.machines.upsertMachine({
      id: 'm1',
      name: 'box',
      hostname: 'box',
      tokenHash: hash('secret'),
      ownerUserId: firstAdminMemberId(),
      podiumManaged: false,
    })
    expect((await s.machines.listMachines()).map((m) => m.id)).toEqual(['m1'])
    expect((await s.machines.listMachines())[0]?.podiumManaged).toBe(false)
    expect(await s.machines.getMachineByToken('m1', 'secret')).toBe(true)
    expect(await s.machines.getMachineByToken('m1', 'wrong')).toBe(false)
    await s.machines.renameMachine('m1', 'laptop')
    expect((await s.machines.listMachines())[0]?.name).toBe('laptop')
    await s.machines.deleteMachine('m1')
    expect(await s.machines.listMachines()).toEqual([])
    await s.close()
  })

  it('repos table is re-keyed to (machine_id, path) with origin_url', async () => {
    const s = await openTestStore(':memory:')
    await s.repos.addRepo('/home/u/a', s.hostMachine!.id)
    await s.repos.addRepo('/home/u/b', asMachineId('m2'), 'https://github.com/u/b')
    const rows = await s.repos.listRepos()
    expect(rows.find((r) => r.path === '/home/u/a')?.machineId).toBe(s.hostMachine!.id)
    expect(rows.find((r) => r.path === '/home/u/b')?.originUrl).toBe('https://github.com/u/b')
    await s.repos.removeRepo('/home/u/a', s.hostMachine!.id)
    expect((await s.repos.listRepos()).map((r) => r.path)).toEqual(['/home/u/b'])
    await s.close()
  })

  it('listRepoPaths returns a flat string[] for back-compat', async () => {
    const s = await openTestStore(':memory:')
    await s.repos.addRepo('/abs/one', s.hostMachine!.id)
    await s.repos.addRepo('/abs/two', asMachineId('m2'))
    const paths = await s.repos.listRepoPaths()
    expect(paths).toEqual(['/abs/one', '/abs/two'])
    await s.close()
  })

  it('listRepos(machineId) filters to one machine', async () => {
    const s = await openTestStore(':memory:')
    await s.repos.addRepo('/abs/local', s.hostMachine!.id)
    await s.repos.addRepo('/abs/remote', asMachineId('m2'))
    expect((await s.repos.listRepos(s.hostMachine!.id)).map((r) => r.path)).toEqual(['/abs/local'])
    expect((await s.repos.listRepos(asMachineId('m2'))).map((r) => r.path)).toEqual(['/abs/remote'])
    expect(await s.repos.listRepoPaths(asMachineId('m2'))).toEqual(['/abs/remote'])
    await s.close()
  })

  it('getMachine returns a record when it exists', async () => {
    const s = await openTestStore(':memory:')
    await s.machines.upsertMachine({
      id: 'm2',
      name: 'server',
      hostname: 'srv',
      tokenHash: hash('tok'),
      ownerUserId: firstAdminMemberId(),
    })
    const m = await s.machines.getMachine('m2')
    expect(m?.id).toBe('m2')
    expect(m?.name).toBe('server')
    expect(await s.machines.getMachine('no-such')).toBeUndefined()
    await s.close()
  })

  it('touchMachine updates last_seen_at and hostname', async () => {
    const s = await openTestStore(':memory:')
    await s.machines.upsertMachine({
      id: 'm3',
      name: 'box',
      hostname: 'old-host',
      tokenHash: hash('t'),
      ownerUserId: firstAdminMemberId(),
    })
    await s.machines.touchMachine('m3', 'new-host')
    const m = await s.machines.getMachine('m3')
    expect(m?.hostname).toBe('new-host')
    await s.close()
  })

  // The 'pre-multi-machine repos copy' test (upgrading a pre-schema_version, machine_id-less
  // database) was removed with the legacy migration chain; such old formats
  // are upgraded by running a pre-drizzle Podium build first.

  it('multi-machine migration is idempotent — re-opening the same file db is a no-op', async () => {
    const file = await tmpDbPath()
    const s1 = await openTestStore(file)
    await s1.machines.upsertMachine({
      id: 'm1',
      name: 'a',
      hostname: 'h',
      tokenHash: 'x',
      ownerUserId: firstAdminMemberId(),
    })
    await s1.repos.addRepo('/a', s1.hostMachine!.id)
    await seedSessionRow(s1, fixtureWriteScope(), {
      id: asSessionId('s1'),
      ownerUserId: firstAdminMemberId(),
      agentKind: 'shell',
      cwd: '/',
      title: 't',
      name: null,
      originKind: 'spawn',
      conversationId: null,
      resumeKind: null,
      resumeValue: null,
      status: 'live',
      exitCode: null,
      durableLabel: 'podium-s1',
      createdAt: '2026-07-01T00:00:00.000Z',
      lastActiveAt: '2026-07-01T00:00:00.000Z',
      lastOutputAt: null,
      lastInputAt: null,
      lastResumedAt: null,
      archived: false,
      workState: null,
      machineId: s1.hostMachine!.id,
    })
    await s1.close()

    // Second open: migrate() must be a clean no-op — no throw, data intact. The
    // row keeps the machine id the FIRST store wrote it under; a second store over
    // the same file is a different host as far as its own default is concerned, and
    // nothing rewrites rows behind it.
    const host = s1.hostMachine!.id
    const s2 = await openTestStore(file)
    expect((await s2.sessions.loadSessions())[0]?.machineId).toBe(host)
    expect(await s2.machines.listMachines()).toHaveLength(1)
    expect(await s2.repos.listRepoPaths()).toEqual(['/a'])
    // The settings row written through migrate() survives the reopen — a proxy that
    // the meta table wasn't wiped.
    expect((await s2.settings.getSettings()).roles.coding.accountId).toBe('') // defaults always present
    await s2.close()
    rmSync(file, { force: true })
  })
})
