import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { SandboxSetupBundle } from '@podium/protocol'
import type { CredentialHandlerPorts } from './credentials.js'
import {
  allowedDocument,
  type Entry,
  mergeConfig,
  type Omission,
  project,
  secret,
  setupDestination,
  setupEntries,
  unsafeDocument,
} from './sandbox-setup-policy.js'

const MAX_FILE = 128 * 1024
const MAX_BUNDLE = 2 * 1024 * 1024
const RECEIPT = '.podium-sandbox-setup.json'
type Ports = Pick<CredentialHandlerPorts, 'homeDir' | 'ownLoginDir'>
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const empty = (): SandboxSetupBundle => ({ files: [], omitted: [], servers: [] })
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT'

/** Only descend through real directories, even for an adapter's fixed prefixes. */
async function directory(home: string, relative: string, create = false) {
  let dir = home
  for (const name of relative.split('/')) {
    if (name === '.') continue
    dir = join(dir, name)
    if (create)
      await mkdir(dir, { mode: 0o700 }).catch((error) => {
        if (error.code !== 'EEXIST') throw error
      })
    if (!(await lstat(dir)).isDirectory()) throw new Error('Unsafe setup folder')
  }
  return dir
}

async function read(home: string, path: string, limit = MAX_FILE) {
  try {
    await directory(home, dirname(path))
    const file = join(home, path)
    const stat = await lstat(file)
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe setup file')
    if (stat.size > limit) return null
    const handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
    try {
      const current = await handle.stat()
      if (
        !current.isFile() ||
        current.ino !== stat.ino ||
        current.dev !== stat.dev ||
        current.nlink !== 1
      )
        throw new Error('Setup file changed')
      const data = Buffer.alloc(stat.size + 1)
      const { bytesRead } = await handle.read(data)
      if (bytesRead !== stat.size) throw new Error('Setup file changed')
      return new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, bytesRead))
    } finally {
      await handle.close()
    }
  } catch (error) {
    if (!missing(error)) throw error
  }
}

export async function exportSandboxSetup(
  ports: Ports,
  known?: string,
): Promise<{ bundle?: SandboxSetupBundle }> {
  const home = ports.homeDir ?? homedir()
  const bundle = empty()
  let bytes = 0,
    visited = 0
  const omit = (path: string, reason: Omission['reason']) => {
    if (
      bundle.omitted.length < 256 &&
      !bundle.omitted.some((row) => row.path === path && row.reason === reason)
    )
      bundle.omitted.push({ path, reason })
  }
  async function add(entry: Entry, path: string) {
    if (secret(path)) return omit(entry.path, 'secret detected')
    if (path.length > 384 || bundle.files.length >= 512 || bytes >= MAX_BUNDLE)
      return omit(entry.path, 'bundle limit')
    try {
      const raw = await read(home, path)
      if (raw === undefined) return
      if (raw === null) return omit(path, 'too large')
      const report = empty()
      const text = entry.config ? project(path, entry.config, raw, report) : raw
      for (const row of report.omitted) omit(row.path, row.reason)
      if (text === undefined) return
      if (secret(text)) return omit(path, 'secret detected')
      if (!entry.config && unsafeDocument(text)) return omit(path, 'unsafe content')
      if (Buffer.byteLength(text) > MAX_FILE) return omit(path, 'too large')
      const destination = setupDestination(entry, path, roots)
      if (!destination || bundle.files.some((file) => file.path === destination)) return
      const file = { path: destination, text }
      bytes += Buffer.byteLength(JSON.stringify(file))
      if (bytes > MAX_BUNDLE) return omit(path, 'bundle limit')
      bundle.files.push(file)
      bundle.servers.push(...report.servers.slice(0, 256 - bundle.servers.length))
    } catch {
      omit(path, 'unreadable')
    }
  }
  async function walk(entry: Entry, path: string, depth: number): Promise<void> {
    if (depth > 8 || path.length > 380) return
    try {
      const dir = await directory(home, path)
      const items = await readdir(dir, { withFileTypes: true })
      for (const item of items.sort((a, b) => (a.name < b.name ? -1 : 1))) {
        if (++visited > 8192) return omit(entry.path, 'bundle limit')
        if (
          (entry.directory === 'plugin' && item.name === 'marketplaces') ||
          item.name.startsWith('.') ||
          /^(node_modules|hooks|scripts)$/i.test(item.name)
        )
          continue
        const child = `${path}/${item.name}`
        if (item.isDirectory()) await walk(entry, child, depth + 1)
        else if (allowedDocument(entry, child)) await add(entry, child)
      }
    } catch (error) {
      if (!missing(error)) omit(entry.path, 'unreadable')
    }
  }
  const roots = setupEntries()
  for (const entry of roots) if (!entry.directory) await add(entry, entry.path)
  // Standalone files take precedence over a plugin with the same name.
  for (const entry of roots)
    if (entry.directory && entry.directory !== 'plugin') await walk(entry, entry.path, 0)
  for (const entry of roots) if (entry.directory === 'plugin') await walk(entry, entry.path, 0)
  return hash(JSON.stringify(bundle)) === known ? {} : { bundle }
}

type Receipt = { version: number; owned: Record<string, string> }
async function receipt(home: string): Promise<Receipt> {
  const raw = await read(home, RECEIPT, MAX_BUNDLE * 2)
  if (!raw) return { version: 0, owned: {} }
  const parsed = JSON.parse(raw)
  if (!Number.isSafeInteger(parsed.version) || !parsed.owned || typeof parsed.owned !== 'object')
    throw new Error('Invalid setup receipt')
  return parsed
}

async function replace(home: string, path: string, text: string) {
  const file = join(home, path)
  const temp = join(dirname(file), `.podium-${randomUUID()}`)
  await writeFile(temp, text, { mode: 0o600, flag: 'wx' })
  try {
    await rename(temp, file)
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
}

function valid(entry: Entry, path: string, text: string) {
  return (
    typeof text === 'string' &&
    !secret(path) &&
    !secret(text) &&
    Buffer.byteLength(text) <= MAX_FILE &&
    (entry.config ? project(path, entry.config, text, empty()) === text : !unsafeDocument(text))
  )
}

/** A receipt cannot authorize a path. Re-derive it locally, just as for new files.
 * Only remove an unchanged file we installed, or the exact settings we contributed. */
export async function installSandboxSetup(
  ports: Ports,
  version: number,
  bundle?: SandboxSetupBundle,
) {
  const home = ports.homeDir ?? homedir()
  const prior = await receipt(home)
  if (!bundle || prior.version >= version) return { version: prior.version }
  if (Buffer.byteLength(JSON.stringify(bundle.files)) > MAX_BUNDLE + 1024)
    throw new Error('Setup too large')
  const entries = setupEntries().filter((entry) => entry.directory !== 'plugin')
  const files = new Map(bundle.files.map((file) => [file.path, file.text]))
  const owned: Record<string, string> = Object.create(null)
  const homes = new Map<string, string | undefined>()
  // Validate a complete delivery before changing anything on disk.
  const plan = Array.from(new Set([...Object.keys(prior.owned), ...files.keys()]), (path) => {
    const entry = entries.find((root) => allowedDocument(root, path))
    const incoming = files.get(path)
    if (!entry || (incoming !== undefined && !valid(entry, path, incoming)))
      throw new Error('Invalid setup file')
    return { entry, path, incoming }
  })
  for (const { entry, path, incoming } of plan) {
    let base = home,
      name = path
    if (entry.harness && entry.managedPath && ports.ownLoginDir) {
      if (!homes.has(entry.harness))
        homes.set(entry.harness, await ports.ownLoginDir(entry.harness))
      const managed = homes.get(entry.harness)
      if (managed) {
        base = managed
        name = entry.managedPath + path.slice(entry.path.length)
      }
    }
    const previous = prior.owned[path]
    try {
      if (incoming !== undefined) await directory(base, dirname(name), true)
      const current = await read(base, name)
      if (current === null) continue
      if (entry.config && entry.directory !== 'agent') {
        if (previous !== undefined && !valid(entry, path, previous)) continue
        const next = mergeConfig(path, entry.config, current, previous, incoming)
        if (Buffer.byteLength(next.text) > MAX_FILE) continue
        if (next.text !== current && (previous || next.owned)) await replace(base, name, next.text)
        if (next.owned) owned[path] = next.owned
      } else if (current === undefined || hash(current) === previous) {
        if (incoming === undefined) {
          if (current !== undefined) await unlink(join(base, name))
        } else {
          if (incoming !== current) await replace(base, name, incoming)
          owned[path] = hash(incoming)
        }
      }
    } catch {
      // A linked folder, unreadable config or local edit must not endanger
      // the rest of a launch. Do not retry by overwriting it.
      if (previous) owned[path] = previous
    }
  }
  await replace(home, RECEIPT, JSON.stringify({ version, owned }))
  return { version }
}

/** The worker may arrive late or be unavailable. Never hold a session past
 * its budget or depend on a worker to release a durable start wait. */
export async function waitForSandboxSetup(ports: Ports, version: number, signal: AbortSignal) {
  const budgetMs = 1950
  const deadline = performance.now() + budgetMs
  const home = ports.homeDir ?? homedir()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      (async () => {
        while (!signal.aborted && performance.now() < deadline) {
          if ((await receipt(home)).version >= version) return
          await new Promise((resolve) => setTimeout(resolve, 50))
        }
      })(),
      new Promise((resolve) => {
        timer = setTimeout(resolve, budgetMs)
      }),
    ])
  } catch {
    /* A missing setup never refuses a run. */
  } finally {
    clearTimeout(timer)
  }
}
