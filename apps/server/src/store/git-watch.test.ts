/**
 * THE WATCHED REFS AND THEIR TIPS AS ROWS (POD-7677), on the store of the lane: SQLite by
 * default, Postgres in `server-store-pg`.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { asMachineId } from '@podium/model'
import { afterEach, expect, it } from 'vitest'
import type { SessionStore } from '../store'
import { openTestStore } from '../test-support/open-test-store'

const A = asMachineId('00000000-0000-4000-8000-00000000000a')
const B = asMachineId('00000000-0000-4000-8000-00000000000b')
const opened: SessionStore[] = []
afterEach(async () => {
  for (const store of opened.splice(0)) await store.close().catch(() => {})
})

async function open(path = ':memory:'): Promise<SessionStore> {
  const store = await openTestStore(path)
  opened.push(store)
  return store
}

it('stores one list per machine and replaces it', async () => {
  const store = await open()
  expect(await store.gitWatch.list(A)).toBeUndefined()
  expect(await store.gitWatch.listedMachines()).toEqual([])

  await store.transact(async () => {
    await store.gitWatch.writeList(A, 1, '[{"repoPath":"/r","ref":"main"}]', 10)
    await store.gitWatch.writeList(B, 1, '[]', 10)
  })
  await store.transact(async () => await store.gitWatch.writeList(A, 2, '[]', 20))

  expect(await store.gitWatch.list(A)).toEqual({ machineId: A, revision: 2, refs: '[]' })
  expect(await store.gitWatch.listedMachines()).toEqual([A, B])
})

it('stores one tip per machine, repository and ref, replaces it, and deletes it', async () => {
  const store = await open()
  await store.transact(async () => {
    await store.gitWatch.writeTip(A, '/r', 'main', 'tip-1', 10)
    await store.gitWatch.writeTip(A, '/r', 'dev', 'tip-d', 10)
    await store.gitWatch.writeTip(B, '/r', 'main', 'tip-b', 10)
  })
  await store.transact(async () => await store.gitWatch.writeTip(A, '/r', 'main', 'tip-2', 20))

  expect(await store.gitWatch.tip(A, '/r', 'main')).toBe('tip-2')
  expect(await store.gitWatch.tip(B, '/r', 'main')).toBe('tip-b')
  expect(await store.gitWatch.tip(A, '/other', 'main')).toBeUndefined()
  expect(await store.gitWatch.tips(A)).toEqual([
    { repoPath: '/r', ref: 'dev', tip: 'tip-d' },
    { repoPath: '/r', ref: 'main', tip: 'tip-2' },
  ])

  await store.transact(async () => await store.gitWatch.deleteTip(A, '/r', 'dev'))
  expect(await store.gitWatch.tips(A)).toEqual([{ repoPath: '/r', ref: 'main', tip: 'tip-2' }])
  expect(await store.gitWatch.tips(B)).toEqual([{ repoPath: '/r', ref: 'main', tip: 'tip-b' }])
})

it('keeps the lists and tips over a restart (4)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'podium-git-watch-store-'))
  const path = join(dir, 'podium.sqlite')
  try {
    const first = await open(path)
    await first.transact(async () => {
      await first.gitWatch.writeList(A, 3, '[{"repoPath":"/r","ref":"main"}]', 10)
      await first.gitWatch.writeTip(A, '/r', 'main', 'tip-1', 10)
    })
    await first.close()

    const again = await open(path)
    expect(await again.gitWatch.list(A)).toMatchObject({ revision: 3 })
    expect(await again.gitWatch.tip(A, '/r', 'main')).toBe('tip-1')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
