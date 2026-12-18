import type { Fields, LogRecord } from './record'

const REDACTED = '[redacted]'

// Match before encoding: a PEM can span lines, and a cookie can contain spaces
// and several semicolon-separated values. A truncated private key is still private.
const PRIVATE_KEY =
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g
const HEADER = /(\b(?:authorization|cookie)["']?[ \t]*:[ \t]*)[^\r\n]+/gi
const HEADER_FIELD = /^(?:authorization|(?:set-)?cookie)$/i
const BEARER = /\bbearer\s+[^\s,;"']+/gi
const URL_PASSWORD = /(\/\/[^\s/:@]+:)[^\s@/]+@/g
const API_KEY =
  /\b(?:sk-(?:ant-)?|xai-|gh[pousr]_|github_pat_|glpat-|xox[bp]-|AKIA|AIza|lin_api_)[A-Za-z0-9_-]+/g
const JWT = /\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g
const LONG_SECRET =
  /((?:key|token|secret|password)["']?(?:\s*[:=]\s*|\s+)["']?)[A-Za-z0-9+/_-]{41,}={0,2}/gi
const SECRET_FIELD = /(?:key|token|secret|password)$/i
// A live dial's connect token in its URL's query `t` (POD-9106): never kept in a log.
const CONNECT_TOKEN_QUERY = /([?&]t=)v1(?:\.|%2E)[A-Za-z0-9_%-]+(?:\.|%2E)[A-Za-z0-9_%-]+/gi
const LONG_VALUE = /[A-Za-z0-9+/_-]{41,}={0,2}/g
const CONTENT_FIELD = /^(?:prompt|text|body|content|transcript|items|stdout)$/i

/** Shared by structured records and the emergency warnings emitted without a sink. */
export function scrubLogText(text: string): string {
  return text
    .replace(PRIVATE_KEY, REDACTED)
    .replace(HEADER, '$1[redacted]')
    .replace(BEARER, REDACTED)
    .replace(URL_PASSWORD, '$1[redacted]@')
    .replace(API_KEY, REDACTED)
    .replace(JWT, REDACTED)
    .replace(LONG_SECRET, '$1[redacted]')
    .replace(CONNECT_TOKEN_QUERY, '$1[redacted]')
}

// Sinks belong to the process. A server may share them with another server in
// tests or during an embedded restart. Keep the stricter policy until both close.
let hostedUsers = 0

export function useHostedLogging(): () => void {
  hostedUsers++
  let released = false
  return () => {
    if (!released) hostedUsers--
    released = true
  }
}

export function hostedLogging(): boolean {
  return hostedUsers > 0
}

/** Project before queueing: even fields added by a forwarding client are untrusted. */
export function forwardedLogFields(record: LogRecord): LogRecord {
  if (!hostedLogging()) return record
  const { ts, level, ns, msg } = record
  return { ts, level, ns, msg }
}

function scrubValue(key: string, value: unknown, depth: number, parents: Set<object>): unknown {
  if (HEADER_FIELD.test(key)) return REDACTED
  if (hostedLogging() && CONTENT_FIELD.test(key)) {
    // For a transcript page/array, count its JSON representation. Never fall
    // back to the original value on a cycle or a throwing serializer.
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    return `[${text?.length ?? 0} chars]`
  }
  if (typeof value === 'string') {
    const clean = scrubLogText(value)
    return SECRET_FIELD.test(key) ? clean.replace(LONG_VALUE, REDACTED) : clean
  }
  if (typeof value === 'function' || typeof value === 'symbol') return REDACTED
  if (value === null || typeof value !== 'object') return value
  if (depth >= 32 || parents.has(value)) return REDACTED
  if (value instanceof Date) return Date.prototype.toISOString.call(value)
  parents.add(value)
  try {
    if (Array.isArray(value)) {
      return Array.from(value, (item) => scrubValue(key, item, depth + 1, parents))
    }
    // Snapshot nested objects as data. A later mutation or custom toJSON must
    // not put a secret back when a buffer is finally serialized.
    const clean: Fields = Object.create(null)
    for (const [field, child] of Object.entries(value)) {
      clean[scrubLogText(field)] = scrubValue(field, child, depth + 1, parents)
    }
    return clean
  } finally {
    parents.delete(value)
  }
}

/** Scrub without mutating caller data, including frozen records and nested error causes. */
export function scrubLogFields(fields: Fields): Fields {
  const clean: Fields = Object.create(null)
  const parents = new Set<object>()
  let changed = false
  for (const [field, value] of Object.entries(fields)) {
    const name = scrubLogText(field)
    try {
      clean[name] = scrubValue(field, value, 0, parents)
    } catch {
      clean[name] = REDACTED
    }
    if (name !== field || clean[name] !== value) changed = true
  }
  if (!Object.isFrozen(fields)) return clean
  // Keep the logger's shared object for unchanged frozen data records. Even a
  // frozen accessor can return different text when the sink reads it again.
  if (
    !changed &&
    !('toJSON' in fields) &&
    Object.keys(fields).every((key) => !Object.getOwnPropertyDescriptor(fields, key)?.get)
  )
    return fields
  return Object.freeze(clean)
}

export function scrubLogRecord(record: LogRecord): LogRecord {
  try {
    return scrubLogFields(record) as LogRecord
  } catch {
    // A throwing getter cannot make logging throw or retry with the unsafe record.
    return { ts: new Date().toISOString(), level: 'warn', ns: 'logger', msg: REDACTED }
  }
}
