import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { fileKeyProvider } from './vault-key'

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

it('opens an old wrapped data key by its id while new wraps use the current outside key', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'vault-rotation-'))
  directories.push(directory)
  const path = join(directory, 'vault.key')
  const a = randomBytes(32).toString('base64')
  const b = randomBytes(32).toString('base64')
  writeFileSync(path, a, { mode: 0o600 })
  const original = await fileKeyProvider(path, { createIfMissing: false })
  const dataKey = randomBytes(32)
  const wrapped = await original.wrap(dataKey)

  writeFileSync(path, JSON.stringify({ current: b, previous: [a] }))
  const rotating = await fileKeyProvider(path, { createIfMissing: false })
  expect(rotating.keyId).not.toBe(original.keyId)
  expect(await rotating.unwrap(wrapped, original.keyId)).toEqual(dataKey)

  const rewrapped = await rotating.wrap(dataKey)
  writeFileSync(path, b)
  const currentOnly = await fileKeyProvider(path, { createIfMissing: false })
  expect(await currentOnly.unwrap(rewrapped, rotating.keyId)).toEqual(dataKey)
  await expect(currentOnly.unwrap(wrapped, original.keyId)).rejects.toThrow()
})
