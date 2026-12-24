import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MEMORY_TMP_MIN_FREE_BYTES, openMemoryTmpRoot } from './memory-tmp-root'

const TMPFS = { type: 0x01021994, bavail: MEMORY_TMP_MIN_FREE_BYTES, bsize: 1 }
const base = () => mkdtempSync(join(tmpdir(), 'podium-memory-tmp-'))

describe('openMemoryTmpRoot', () => {
  it('opens a directory of its own and removes it with its contents', () => {
    const at = base()
    const root = openMemoryTmpRoot({ base: at, statfs: () => TMPFS })
    if (!root) throw new Error('no root')
    expect(dirname(root.dir)).toBe(at)
    writeFileSync(join(root.dir, 'file'), 'x')
    root.release()
    expect(existsSync(root.dir)).toBe(false)
  })

  it('leaves the temp root alone without a memory filesystem that has room', () => {
    const at = base()
    expect(openMemoryTmpRoot({ base: at, statfs: () => ({ ...TMPFS, type: 0xef53 }) })).toBe(
      undefined,
    )
    expect(
      openMemoryTmpRoot({ base: at, statfs: () => ({ ...TMPFS, bavail: TMPFS.bavail - 1 }) }),
    ).toBe(undefined)
    expect(openMemoryTmpRoot({ base: join(at, 'absent') })).toBe(undefined)
  })

  it("removes a killed run's root, and nothing of a live run or of anyone else", () => {
    const at = base()
    for (const name of ['podium-lean-101-dead', 'podium-lean-202-live', 'other-101-x'])
      mkdirSync(join(at, name))
    const root = openMemoryTmpRoot({
      base: at,
      statfs: () => TMPFS,
      pidAlive: (pid) => pid === 202,
    })
    expect(existsSync(join(at, 'podium-lean-101-dead'))).toBe(false)
    expect(existsSync(join(at, 'podium-lean-202-live'))).toBe(true)
    expect(existsSync(join(at, 'other-101-x'))).toBe(true)
    expect(basename(root?.dir ?? '')).toMatch(new RegExp(`^podium-lean-${process.pid}-`))
  })
})
