/** The production report definition, replay, and saved records across a server restart. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { SessionRegistry } from '../../live/relay'
import { reportToServer } from '../../test-support/machine-reports'
import { openTestStore } from '../../test-support/open-test-store'

const registries: SessionRegistry[] = []
const dirs: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const reg of registries.splice(0)) {
    await reg.dispose()
    await reg.sessionStore.close()
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function world(path = ':memory:') {
  const store = await openTestStore(path)
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  registries.push(reg)
  const machine = store.hostMachine!.id
  await reg.services.issues.reports.store.commitRepoWrite(
    reg.services.issues.reports.store.serverWriter,
    async () => await store.repos.addRepo('/repo', machine, 'https://example.test/first.git'),
  )
  return { store, reg, machine }
}
const value = {
  path: '/repo',
  kind: 'repository' as const,
  branch: 'main',
  originUrl: 'https://example.test/moved.git',
  worktrees: [{ path: '/tree', branch: 'feature' }],
}

it('the origin and checkout rows are saved in the batch; replay writes no rows or feed changes', async () => {
  const w = await world()
  await reportToServer(w.reg, w.machine, 'repositoryCheckouts', value)
  expect((await w.store.repos.listRepos(w.machine))[0]?.originUrl).toBe(value.originUrl)
  expect((await w.store.checkouts.ofMachine(w.machine)).map((row) => row.path).sort()).toEqual([
    '/repo',
    '/tree',
  ])
  const head = await w.store.sync.maxChangeSeq()
  const apply = vi.spyOn(w.store.checkouts, 'apply')
  const origin = vi.spyOn(w.store.repos, 'updateRepoOrigin')
  const heads = await w.store.machineReports.heads(w.machine, Date.now())
  await w.reg.machineReports.onBatch(w.machine, {
    type: 'machineReports',
    epoch: heads.epoch,
    items: [{ seq: heads.savedThrough, kind: 'repositoryCheckouts', body: value }],
  })
  await reportToServer(w.reg, w.machine, 'repositoryCheckouts', value)
  expect(apply).not.toHaveBeenCalled()
  expect(origin).not.toHaveBeenCalled()
  expect(await w.store.sync.maxChangeSeq()).toBe(head)
})

it('a restarted server serves saved checkout rows before a machine connects and asks nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'checkout-server-restart-'))
  dirs.push(dir)
  const path = join(dir, 'server.db')
  const before = await world(path)
  await reportToServer(before.reg, before.machine, 'repositoryCheckouts', value)
  await before.reg.dispose()
  await before.store.close()
  registries.splice(registries.indexOf(before.reg), 1)
  const store = await openTestStore(path)
  const reg = await SessionRegistry.create(store, undefined, { instanceId: 'default' })
  registries.push(reg)
  const query = vi.spyOn(reg.live.machineQueries, 'ask')
  expect((await reg.live.checkouts.allRows()).map((row) => row.value.path).sort()).toEqual([
    '/repo',
    '/tree',
  ])
  expect(query).not.toHaveBeenCalled()
})
