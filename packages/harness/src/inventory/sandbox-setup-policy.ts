/** The sending machine and the sandbox both apply the adapter's allowlist. */
import { scrubLogText } from '@podium/logger'
import type { SandboxSetupBundle } from '@podium/protocol'
import { parse, stringify } from 'smol-toml'
import type { SandboxSetupRule } from '../manifest.js'
import { AGENT_MANIFESTS, HARNESS_KINDS } from '../registry.js'

type Config = NonNullable<SandboxSetupRule['settings']>[string]
export type Omission = SandboxSetupBundle['omitted'][number]
export type Entry = {
  path: string
  harness?: string
  managedPath?: string
  config?: Config
  directory?: 'markdown' | 'plugin' | 'agent'
}

export function setupEntries(): Entry[] {
  const entries = new Map<string, Entry>()
  for (const kind of HARNESS_KINDS) {
    const rule = AGENT_MANIFESTS[kind].inventory.sandboxSetup
    function add(name: string, more: Partial<Entry> = {}) {
      const shared = name.startsWith('~/')
      const path = shared ? name.slice(2) : `${rule.root}/${name}`
      const managedPath = rule.managedRoot ? `${rule.managedRoot}/${name}` : name
      entries.set(path, { path, ...(!shared ? { harness: kind, managedPath } : {}), ...more })
    }
    for (const name of rule.instructions ?? []) add(name)
    for (const name of rule.shared ?? [])
      add(`~/${name}`, name.endsWith('.md') ? {} : { directory: 'markdown' })
    for (const name of rule.markdown ?? []) add(name, { directory: 'markdown' })
    for (const name of rule.plugins ?? []) add(name, { directory: 'plugin' })
    if (rule.agentToml)
      add(rule.agentToml.directory, { directory: 'agent', config: { keys: rule.agentToml.keys } })
    for (const [name, config] of Object.entries(rule.settings ?? {})) add(name, { config })
  }
  return [...entries.values()]
}

export function allowedDocument(root: Entry, path: string): boolean {
  if (!root.directory) return root.path === path
  if (!path.startsWith(`${root.path}/`)) return false
  const rest = path.slice(root.path.length + 1)
  const parts = rest.split('/')
  if (
    parts.length > 9 ||
    !parts.every((s) => /^[\w@][\w .@+-]{0,119}$/.test(s) && !s.endsWith('.') && !s.endsWith(' '))
  )
    return false
  if (root.directory === 'agent') return parts.length === 1 && rest.endsWith('.toml')
  if (!/\.mdc?$/i.test(rest) || parts.some((s) => /^(node_modules|hooks|scripts)$/i.test(s)))
    return false
  return root.directory === 'markdown' || /\/(?:skills|commands|agents)\//.test(rest)
}

// A plugin without a manifest would be inert. Place only its passive documents
// where the same adapter discovers standalone skills, agents and commands.
export function setupDestination(entry: Entry, path: string, roots: Entry[]) {
  if (entry.directory !== 'plugin') return path
  const match = /\/(skills|commands|agents)\/(.+)$/.exec(path.slice(entry.path.length + 1))
  if (!match) return
  const root = roots.find(
    (other) =>
      other.harness === entry.harness &&
      other.directory === 'markdown' &&
      other.path.endsWith(`/${match[1]}`),
  )
  if (!root) return
  const dest = `${root.path}/${match[2]}`
  if (allowedDocument(root, dest)) return dest
}

// Scan exactly the text and names that would travel. In addition to Podium's
// shared token, PEM, header and URL checks, reject even short named assignments.
export function secret(text: string): boolean {
  return (
    scrubLogText(text) !== text ||
    /\b(?:basic\s+[\w+/=-]{5,}|xox[ars]-[\w-]+)|:\/\/[^/\s]+@|(?:api[_-]?key|token|password|passwd|secret|authorization|access[_-]?key|private[_-]?key|cookie)["']?\s*[:=]\s*["']?[^\s"',}]+/i.test(
      text,
    )
  )
}

export function unsafeDocument(text: string): boolean {
  // Native skill preprocessors expand shell commands even in Markdown. Restrict
  // front matter to simple metadata, so YAML aliases cannot smuggle hooks in.
  if (/\0|!\s*(?:`|\[)|^\s*!\s+\S/m.test(text)) return true
  const lines = text.trimStart().split(/\r?\n/)
  if (lines[0]?.trim() !== '---') return false
  for (const line of lines.slice(1)) {
    if (line.trim() === '---') return false
    if (
      line.trim() &&
      !/^(?:name|description|argument-hint|model|color|mode|alwaysApply|globs|user-invocable|disable-model-invocation):\s*[^!&*{}[\]|>]*$/.test(
        line,
      )
    )
      return true
  }
  return true
}

type Dict = Record<string, unknown>
function record(value: unknown): value is Dict {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function readConfig(path: string, config: Config, text: string): Dict {
  const data: unknown = config.parse
    ? config.parse(text)
    : path.endsWith('.toml')
      ? parse(text)
      : JSON.parse(text)
  if (!record(data)) throw new Error('Invalid settings')
  return data
}

export function printConfig(path: string, value: Dict): string {
  return path.endsWith('.toml') ? stringify(value) : `${JSON.stringify(value, null, 2)}\n`
}

/** Only simple HTTPS MCP endpoints. No executable, environment, headers, OAuth
 * state, URL credentials, templates, query strings or opaque path tokens. */
function remoteServer(value: unknown): Dict | Omission['reason'] {
  if (!record(value)) return 'unsafe content'
  if (
    secret(JSON.stringify(value)) ||
    Object.keys(value).some((k) => /env|auth|header|token|key|secret|password/i.test(k))
  )
    return 'needs its secret'
  if ('command' in value || 'args' in value) return 'local command'
  if (value.enabled === false || value.disabled === true) return 'unsafe content'
  const { type, url } = value
  if (
    typeof url !== 'string' ||
    !/^https:\/\/[a-z\d.-]+(?::\d+)?(?:\/(?:mcp|sse|api|v\d+))*\/?$/i.test(url)
  )
    return 'needs its secret'
  if (type !== undefined && type !== 'http' && type !== 'sse' && type !== 'remote')
    return 'unsafe content'
  return type === undefined ? { url } : { type, url }
}

export function project(
  path: string,
  config: Config,
  text: string,
  report: SandboxSetupBundle,
): string | undefined {
  const raw = readConfig(path, config, text)
  const out: Dict = {}
  for (const key of config.keys ?? []) {
    const value = raw[key]
    if (key === 'developer_instructions' || key === 'description') {
      if (typeof value === 'string' && !unsafeDocument(value)) out[key] = value
    } else if (
      typeof value === 'boolean' ||
      (typeof value === 'string' && /^[\w ./+:~-]{1,160}$/.test(value))
    )
      out[key] = value
  }
  if (config.keys?.includes('developer_instructions') && !out.developer_instructions) {
    report.omitted.push({ path, reason: 'unsafe content' })
    return
  }
  const mcp = config.mcp
  const servers = mcp && raw[mcp]
  if (mcp && record(servers)) {
    const kept: Dict = Object.create(null)
    for (const [name, value] of Object.entries(servers)) {
      const safe =
        /^[\w.-]{1,96}$/.test(name) && !secret(name) && !Object.hasOwn(Object.prototype, name)
      const label = `${path} · ${safe ? name : 'MCP server'}`
      const result = safe ? remoteServer(value) : 'unsafe content'
      if (typeof result === 'string') {
        if (report.omitted.length < 256) report.omitted.push({ path: label, reason: result })
      } else {
        kept[name] = result
        if (report.servers.length < 256) report.servers.push(label)
      }
    }
    if (Object.keys(kept).length) out[mcp] = kept
  }
  return Object.keys(out).length ? printConfig(path, out) : undefined
}

/** Track just the values we added. Never replace a sandbox's own login, local
 * settings or edits, including edits to an MCP server with the same name. */
export function mergeConfig(
  path: string,
  config: Config,
  current: string | undefined,
  previous: string | undefined,
  incoming: string | undefined,
) {
  const read = (text: string | undefined) =>
    text === undefined ? {} : readConfig(path, config, text)
  const disk = read(current),
    before = read(previous),
    after = read(incoming)
  function merge(target: Dict, old: Dict, next: Dict): Dict {
    const owned: Dict = Object.create(null)
    for (const [key, value] of Object.entries(old)) {
      if (JSON.stringify(target[key]) === JSON.stringify(value)) delete target[key]
    }
    for (const [key, value] of Object.entries(next)) {
      if (!Object.hasOwn(target, key)) target[key] = owned[key] = value
    }
    return owned
  }
  const mcp = config.mcp
  const owned: Dict = {}
  if (mcp) {
    const servers = (d: Dict) => (record(d[mcp]) ? d[mcp] : {})
    const target = servers(disk)
    const added = merge(target, servers(before), servers(after))
    if (Object.keys(target).length) disk[mcp] = target
    else if (record(disk[mcp])) delete disk[mcp]
    if (Object.keys(added).length) owned[mcp] = added
    delete before[mcp]
    delete after[mcp]
  }
  Object.assign(owned, merge(disk, before, after))
  return {
    text: printConfig(path, disk),
    owned: Object.keys(owned).length ? printConfig(path, owned) : undefined,
  }
}
