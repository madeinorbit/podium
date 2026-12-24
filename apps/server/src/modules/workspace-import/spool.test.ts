import { type BlobStore, blobKey } from '@podium/blob-store'
import { MemoryBlobStorage } from '@podium/blob-store/memory'
import { asWorkspaceId } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { removeFiles } from '../workspace-package/remove-files'
import { ImportSpool } from './spool'

/** `store`, each call of `name` taking a turn of the clock; the most that ran at once. */
function counted(store: BlobStore, name: 'list' | 'delete') {
  const seen = { running: 0, most: 0, calls: 0 }
  const enter = async () => {
    seen.calls++
    seen.most = Math.max(seen.most, ++seen.running)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  const files = new Proxy(store, {
    get(target, key) {
      const value = Reflect.get(target, key)
      if (typeof value !== 'function') return value
      if (key !== name) return value.bind(target)
      if (name === 'delete')
        return async (...args: Parameters<BlobStore['delete']>) => {
          await enter()
          await target.delete(...args)
          seen.running--
        }
      return async function* (...args: Parameters<BlobStore['list']>) {
        await enter()
        seen.running--
        yield* target.list(...args)
      }
    },
  })
  return { files, seen }
}

const fresh = () => new MemoryBlobStorage().forWorkspace(asWorkspaceId('ws_spool'))

describe('ImportSpool.heldParts', () => {
  it('finds exactly the parts there, over several ranges listed at once', async () => {
    const { files, seen } = counted(fresh(), 'list')
    const spool = new ImportSpool(files)
    const held = [0, 1, 998, 999, 1000, 1001, 2500, 4999, 5000, 5400]
    for (const index of held) await spool.putPart(index, new Uint8Array([index % 251]))
    expect([...(await spool.heldParts(5_401))].sort((a, b) => a - b)).toEqual(held)
    expect(seen.calls).toBe(6)
    expect(seen.most).toBeGreaterThan(1)
    // A count never reaches past the package.
    expect([...(await spool.heldParts(1_000))].sort((a, b) => a - b)).toEqual([0, 1, 998, 999])
    expect((await spool.heldParts(0)).size).toBe(0)
  })

  it('finds every part of full ranges', async () => {
    const spool = new ImportSpool(fresh())
    for (let index = 0; index < 2_100; index++) await spool.putPart(index, new Uint8Array([1]))
    expect((await spool.heldParts(2_100)).size).toBe(2_100)
  })
})

describe('removeFiles', () => {
  it('deletes what is under the prefix, several at a time, and nothing else', async () => {
    const { files, seen } = counted(fresh(), 'delete')
    for (let i = 0; i < 1_050; i++) await files.put(blobKey(`gone/${i}`), new Uint8Array([1]))
    await files.put(blobKey('kept/one'), new Uint8Array([1]))
    await removeFiles(files, blobKey('gone'))
    const left: string[] = []
    for await (const entry of files.list()) left.push(entry.key)
    expect(left).toEqual(['kept/one'])
    expect(seen.calls).toBe(1_050)
    expect(seen.most).toBeGreaterThan(1)
    expect(seen.most).toBeLessThanOrEqual(32)
    await removeFiles(files)
    for await (const entry of files.list()) throw new Error(`left ${entry.key}`)
  })
})
