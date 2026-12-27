/** Real API DataComposition and machine LiveComposition in separate processes, both engines. */
import { expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MachineCommandFileDataMessage } from '@podium/protocol/daemon'
import { bunPgTestDatabase } from './test-support/pg-test-host'

const CHUNK = 1024 * 1024
const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')

async function composition(role: 'api' | 'machine', database: string, dir: string) {
  const child = spawn(
    process.execPath,
    [
      '--conditions=@podium/source',
      join(import.meta.dir, 'test-support/command-files-process.ts'),
      role,
    ],
    {
      env: {
        ...process.env,
        PODIUM_STATE_DIR: dir,
        PODIUM_DEVELOPMENT: '1',
        COMMAND_FILE_TEST_DATABASE: database,
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    },
  )
  let log = '',
    sequence = 0
  child.stdout!.on('data', (data) => {
    log = `${log}${data}`.slice(-8000)
  })
  child.stderr!.on('data', (data) => {
    log = `${log}${data}`.slice(-8000)
  })
  const waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>()
  let ready!: () => void, failed!: (error: Error) => void
  const started = new Promise<void>((resolve, reject) => {
    ready = resolve
    failed = reject
  })
  child.on('message', (wire) => {
    const message = wire as {
      ready?: boolean
      hasLive?: boolean
      id: number
      error?: string
      value?: unknown
    }
    if (message.ready) {
      expect(message.hasLive).toBe(role === 'machine')
      ready()
      return
    }
    const pending = waiting.get(message.id)
    if (!pending) return
    waiting.delete(message.id)
    if (message.error) pending.reject(new Error(message.error))
    else pending.resolve(message.value)
  })
  child.on('exit', (code) => {
    const error = new Error(`${role} exited ${code}: ${log}`)
    failed(error)
    for (const pending of waiting.values()) pending.reject(error)
  })
  try {
    await started
  } catch (error) {
    child.kill('SIGKILL')
    throw error
  }
  const request = <T = unknown>(op: string, input: unknown): Promise<T> =>
    new Promise<unknown>((resolve, reject) => {
      const id = ++sequence
      waiting.set(id, { resolve, reject })
      child.send({ id, op, input })
    }).then((value) => value as T)
  return {
    request,
    async close() {
      try {
        if (child.exitCode === null) await request('close', {})
      } finally {
        if (child.exitCode === null) {
          child.kill('SIGKILL')
          await once(child, 'exit')
        }
      }
    },
  }
}

for (const engine of ['sqlite', 'pg'] as const)
  test(`${engine}: 20 MiB crosses API and machine compositions and shares in the report transaction`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'command-files-process-'))
    const pg = engine === 'pg' ? await bunPgTestDatabase() : undefined
    const opened: Awaited<ReturnType<typeof composition>>[] = []
    try {
      const location = pg?.url ?? join(dir, 'podium.db')
      const api = await composition('api', location, dir)
      opened.push(api)
      const machine = await composition('machine', location, dir)
      opened.push(machine)
      await api.request('create', { id: 'writer', next: 'reader' })
      await machine.request('handover', { id: 'writer' })
      const bytes = Buffer.alloc(20 * CHUNK, 37)
      const hashes: Buffer[] = []
      for (let part = 0; part < 20; part++) {
        const data = bytes.subarray(part * CHUNK, (part + 1) * CHUNK)
        const digest = sha(data)
        hashes.push(Buffer.from(digest, 'hex'))
        expect(
          await machine.request('write', {
            type: 'machineCommandFileWrite',
            requestId: `w${part}`,
            commandId: 'writer',
            name: 'bundle',
            generation: 1,
            restart: part === 0,
            part,
            dataBase64: data.toString('base64'),
            partSha256: digest,
            last: part === 19,
            fileSize: bytes.length,
          }),
        ).toMatchObject({ ok: true, generation: 1, parts: part + 1 })
      }
      expect(await api.request('file', { id: 'writer' })).toMatchObject({
        sha256: sha(Buffer.concat(hashes)),
        parts: 20,
      })
      // The later reading command is created in the API-only composition.
      await api.request('create', { id: 'reader' })
      await machine.request('end', { id: 'writer' })
      expect(await api.request('file', { id: 'writer' })).toBeUndefined()
      await machine.request('handover', { id: 'reader' })
      const read: Buffer[] = []
      for (let part = 0; part < 20; part++) {
        const frame = await machine.request<MachineCommandFileDataMessage>('read', {
          type: 'machineCommandFileRead',
          requestId: `r${part}`,
          commandId: 'reader',
          name: 'bundle',
          offset: part * CHUNK,
          length: CHUNK,
        })
        expect(frame.ok).toBe(true)
        read.push(Buffer.from(frame.dataBase64 ?? '', 'base64'))
      }
      expect(Buffer.compare(Buffer.concat(read), bytes)).toBe(0)
      await api.request('delete', { id: 'reader' })
      expect(await machine.request('file', { id: 'reader' })).toBeUndefined()
    } finally {
      for (const process of opened.reverse()) await process.close()
      await pg?.drop()
      await rm(dir, { recursive: true, force: true })
    }
  }, 180_000)
