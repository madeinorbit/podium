import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer, request } from 'node:http'
import { createServer as createNetServer, type Server as NetServer } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { MachineUpdateExecutor } from './machine-update'
import type { NativeMachineUpdateAdapter } from './machine-update-native'
import { prepareUserSocketPath } from './user-socket'

interface Endpoint {
  socketPath: string
  token: string
  pid: number
}
/** A leaving parent removes the socket directory once; the rest is margin. */
const LISTEN_ATTEMPTS = 10
const endpointPath = (runtimeDir: string) => join(runtimeDir, 'machine-update-control.json')

export class MachineUpdateControlError extends Error {
  constructor(
    readonly reasonCode: 'supervisor-control-endpoint-missing' | 'supervisor-control-unavailable',
    message: string,
    cause: unknown,
  ) {
    super(message, { cause })
    this.name = 'MachineUpdateControlError'
  }
}

/** Instance-scoped local adapter boundary, private to the owning OS user. */
export async function startMachineUpdateControl(
  runtimeDir: string,
  executor: MachineUpdateExecutor,
  native?: NativeMachineUpdateAdapter,
  signal?: AbortSignal,
): Promise<{ publish(): void; close(): Promise<void> }> {
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 })
  const key = createHash('sha256').update(runtimeDir).digest('hex').slice(0, 20)
  let root = join(runtimeDir, 'updates')
  if (process.platform !== 'win32') {
    // Keep the socket out of temporary storage: a long-running parent must survive /tmp cleanup.
    // Deep state roots still need a short path (104 bytes on macOS, 108 on Linux, including NUL).
    const limit = process.platform === 'darwin' ? 104 : 108
    if (Buffer.byteLength(join(root, `${process.pid}.sock`)) >= limit)
      root = join(homedir(), '.cache', `podium-update-${key}`)
    if (Buffer.byteLength(join(root, `${process.pid}.sock`)) >= limit)
      throw new Error(`Supervisor control socket path exceeds the ${limit - 1}-byte limit: ${root}`)
    mkdirSync(root, { recursive: true, mode: 0o700 })
  }
  const endpoint: Endpoint = {
    socketPath:
      process.platform === 'win32'
        ? String.raw`\\.\pipe\podium-update-${key}-${process.pid}`
        : join(root, `${process.pid}.sock`),
    token: randomBytes(32).toString('hex'),
    pid: process.pid,
  }
  const server = createServer(async (req, res) => {
    const bearer = Buffer.from(req.headers.authorization ?? '')
    const expected = Buffer.from(`Bearer ${endpoint.token}`)
    if (bearer.length !== expected.length || !timingSafeEqual(bearer, expected)) {
      res.writeHead(401).end()
      return
    }
    res.setHeader('Content-Type', 'application/json')
    const json = (value: unknown) => {
      const body = JSON.stringify(value)
      res.setHeader('Content-Length', Buffer.byteLength(body))
      res.end(body)
    }
    try {
      if (req.method === 'GET' && req.url === '/native/work' && native) {
        json(native.next() ?? null)
        return
      }
      if (req.method === 'GET' && req.url === '/status') {
        json(executor.snapshot() ?? null)
        return
      }
      let body = ''
      for await (const chunk of req) {
        body += chunk
        if (body.length > 1024 * 1024) throw new Error('control request too large')
      }
      const parsed = JSON.parse(body)
      if (req.method === 'POST' && req.url === '/native/progress' && native) {
        json({ recorded: native.progress(parsed.id, parsed.percent) })
        return
      }
      if (req.method === 'POST' && req.url === '/native/result' && native) {
        json({ recorded: native.finish(parsed.id, parsed.error) })
        return
      }
      if (req.method === 'POST' && (req.url === '/grant' || req.url === '/prepare')) {
        // Return admission promptly; durable status is the completion contract.
        await executor.accept(parsed, false, req.url === '/prepare', { kind: 'local' })
        res.statusCode = 202
        json({ accepted: true })
        return
      }
      if (req.method === 'POST' && req.url === '/activate') {
        await executor.activate(parsed.grantId)
        json({ accepted: true })
        return
      }
      if (req.method === 'POST' && req.url === '/cancel') {
        const failure =
          typeof parsed.reason === 'string' && parsed.reason.length > 0
            ? { detail: parsed.reason, reasonCode: 'coordinator-preparation-failed' }
            : undefined
        json({ canceled: await executor.cancel(parsed.grantId, failure) })
        return
      }
      res.writeHead(404).end()
    } catch (error) {
      res.writeHead(409).end(JSON.stringify({ error: String(error) }))
    }
  })
  // Bun's node:http server cannot listen on a Windows named pipe (ENOENT, Bun 1.4.2) while a
  // node:net server can, so on Windows a net server owns the pipe and hands each connection
  // to the HTTP server.
  const listener: NetServer | typeof server =
    process.platform === 'win32'
      ? createNetServer((socket) => server.emit('connection', socket))
      : server
  if (process.platform !== 'win32') {
    // A killed parent can leave its PID-named socket behind (a container restart reuses the
    // PID). Remove it only when nothing answers; a live listener stays refused with EADDRINUSE.
    await prepareUserSocketPath(endpoint.socketPath, 'machine update control socket')
  }
  const listen = () =>
    new Promise<void>((resolve, reject) => {
      listener.once('error', reject)
      listener.listen(endpoint.socketPath, resolve)
    })
  // THE LEAVING PARENT REMOVES THIS DIRECTORY (POD-9194). In a handover it closes its own control
  // while this one starts, and removes the directory when it finds it empty: before this socket is
  // in it. Make it again and listen again. Once the socket is there, the directory is not empty.
  for (let attempt = 1; ; attempt += 1) {
    try {
      await listen()
      break
    } catch (error) {
      if (
        process.platform === 'win32' ||
        attempt === LISTEN_ATTEMPTS ||
        (error as NodeJS.ErrnoException).code !== 'ENOENT'
      )
        throw error
      mkdirSync(root, { recursive: true, mode: 0o700 })
    }
  }
  const stopListening = async () => {
    if (listener !== server) await new Promise<void>((resolve) => listener.close(() => resolve()))
    await new Promise<void>((resolve) => server.close(() => resolve()))
    rmSync(endpoint.socketPath, { force: true })
  }
  const publish = () => {
    const temporary = `${endpointPath(runtimeDir)}.${process.pid}.tmp`
    writeFileSync(temporary, JSON.stringify(endpoint), { mode: 0o600 })
    renameSync(temporary, endpointPath(runtimeDir))
  }
  try {
    if (process.platform !== 'win32') chmodSync(endpoint.socketPath, 0o600)
    if (!signal?.aborted) publish()
  } catch (error) {
    // The caller tries again, and a listener left open would refuse it the address.
    await stopListening()
    throw error
  }
  return {
    publish,
    async close() {
      await stopListening()
      try {
        if (JSON.parse(readFileSync(endpointPath(runtimeDir), 'utf8')).token === endpoint.token)
          rmSync(endpointPath(runtimeDir), { force: true })
      } catch {}
      try {
        rmdirSync(root)
      } catch {}
    },
  }
}
export async function requestMachineUpdate(
  runtimeDir: string,
  path: '/grant' | '/prepare' | '/activate' | '/cancel' | '/status',
  body?: unknown,
): Promise<unknown> {
  let endpoint: Endpoint
  try {
    endpoint = JSON.parse(readFileSync(endpointPath(runtimeDir), 'utf8')) as Endpoint
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new MachineUpdateControlError(
        'supervisor-control-endpoint-missing',
        'supervisor control endpoint missing',
        error,
      )
    }
    throw new MachineUpdateControlError(
      'supervisor-control-unavailable',
      `Cannot read the supervisor update control endpoint at ${endpointPath(runtimeDir)}`,
      error,
    )
  }
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: endpoint.socketPath,
        path,
        method: body === undefined ? 'GET' : 'POST',
        headers: { authorization: `Bearer ${endpoint.token}`, 'Content-Type': 'application/json' },
        timeout: 30_000,
      },
      (res) => {
        let data = ''
        res.on('data', (chunk) => {
          data += chunk
        })
        res.on('end', () => {
          if ((res.statusCode ?? 500) >= 400) {
            reject(new Error(data || `supervisor control HTTP ${res.statusCode}`))
            return
          }
          try {
            resolve(JSON.parse(data))
          } catch (error) {
            reject(error)
          }
        })
      },
    )
    req.on('error', (error) =>
      reject(
        new MachineUpdateControlError(
          'supervisor-control-unavailable',
          `Cannot reach the supervisor update control endpoint at ${endpoint.socketPath}`,
          error,
        ),
      ),
    )
    req.on('timeout', () => req.destroy(new Error('supervisor control timed out')))
    req.end(body === undefined ? undefined : JSON.stringify(body))
  })
}
