/** Program Status Protocol, OSC 7501 revision 0.4. Keep in step with status.rs. */
export interface StatusRecord {
  /** The empty string is the root record. Other ids are slash-separated paths. */
  id: string
  state: 'idle' | 'working' | 'done' | 'blocked' | 'error' | 'clear'
  kind?: 'permission' | 'question' | 'auth'
  app?: string
  msg?: string
  title?: string
}

const MAX_SEQUENCE = 4096
const MAX_RECORDS = 256
const segment = /^[A-Za-z0-9_.+-]{1,32}$/
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function text(value: string, limit: number): string | undefined {
  if (value.length > Math.ceil(limit / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return
  // Buffer accepts malformed input, URL-safe variants and partial padding.
  // Require the standard encoding, with either all padding or none.
  const bytes = Buffer.from(value, 'base64')
  if (bytes.length > limit) return
  const encoded = bytes.toString('base64')
  if (value !== encoded && value !== encoded.replace(/=+$/, '')) return
  try {
    const decoded = utf8.decode(bytes)
    if (!/\p{Cc}/u.test(decoded)) return decoded
  } catch {
    // Invalid UTF-8 rejects the entire report.
  }
}

// Match Rust's trim_ascii even on arbitrary bytes. JS trim also strips 0xa0.
function trimAscii(value: string): string {
  let start = 0
  let end = value.length
  while (start < end && /[ \t\n\r\f]/.test(value.charAt(start))) start++
  while (end > start && /[ \t\n\r\f]/.test(value.charAt(end - 1))) end--
  return value.slice(start, end)
}

function report(body: string): StatusRecord | undefined {
  let state = ''
  let id = ''
  let kind: string | undefined
  let app: string | undefined
  let msg: string | undefined
  let title: string | undefined
  for (const pair of body.split(':')) {
    const eq = pair.indexOf('=')
    if (eq < 0) continue
    const key = trimAscii(pair.slice(0, eq))
    const value = trimAscii(pair.slice(eq + 1))
    if (key.length > 16) return
    if (key === 'id') {
      if (value.length > 128) return
      const path = value.split('/')
      if (path.length > 8 || !path.every((part) => segment.test(part))) return
      id = value
    } else if (key === 'msg' || key === 'title') {
      const decoded = text(value, key === 'msg' ? 2048 : 192)
      if (decoded === undefined) return
      if (key === 'msg') msg = decoded
      else title = decoded
    } else {
      if (key === 'app' && value.length > 32) return
      if (!/^[A-Za-z0-9_.,+/=-]*$/.test(value)) continue
      if (key === 'state') state = value
      if (key === 'kind') kind = value
      if (key === 'app') app = segment.test(value) ? value : undefined
    }
  }
  switch (state) {
    case 'working':
    case 'blocked':
    case 'idle':
    case 'done':
    case 'error':
    case 'clear': {
      const record: StatusRecord = { id, state }
      if (
        state === 'blocked' &&
        (kind === 'permission' || kind === 'question' || kind === 'auth')
      ) {
        record.kind = kind
      }
      if (app !== undefined) record.app = app
      if (msg !== undefined) record.msg = msg
      if (title !== undefined) record.title = title
      return record
    }
    default:
      return
  }
}

type Event = StatusRecord | 'reset' | 'prompt'

/** One code unit per byte. Only ASCII can form a valid key or value. */
function parser() {
  let state: 'ground' | 'esc' | 'osc' | 'end' = 'ground'
  let body = ''
  return (chunk: string, accept: (event: Event) => void): void => {
    for (let i = 0; i < chunk.length; i++) {
      if (state === 'ground') {
        i = chunk.indexOf('\x1b', i)
        if (i < 0) return
        state = 'esc'
        continue
      }
      const ch = chunk.charAt(i)
      if ((state === 'end' && ch === '\\') || (state === 'osc' && ch === '\x07')) {
        const size = 2 + body.length + (state === 'end' ? 2 : 1)
        if (body === '133;A' || body.startsWith('133;A;')) accept('prompt')
        if (size <= MAX_SEQUENCE && body.startsWith('7501;')) {
          const record = report(body.slice(5))
          if (record) accept(record)
        }
        state = 'ground'
        body = ''
      } else if (state === 'osc' && ch === '\x1b') {
        state = 'end'
      } else if (
        state === 'osc' &&
        ch !== '\x18' &&
        ch !== '\x1a' &&
        body.length < MAX_SEQUENCE - 3
      ) {
        body += ch
      } else {
        // An ESC interrupting a string can begin a new OSC or RIS.
        if (state !== 'osc' && ch === 'c') accept('reset')
        state = ch === '\x1b' ? 'esc' : state !== 'osc' && ch === ']' ? 'osc' : 'ground'
        body = ''
      }
    }
  }
}

/** Return every complete, validated report in stream order, including clear. */
export function createStatusScanner(): { push(chunk: string): StatusRecord[] } {
  const scan = parser()
  return {
    push(chunk) {
      const out: StatusRecord[] = []
      scan(Buffer.from(chunk).toString('latin1'), (event) => {
        if (typeof event !== 'string') out.push(event)
      })
      return out
    },
  }
}

function same(a: StatusRecord | undefined, b: StatusRecord): boolean {
  return (
    a?.state === b.state &&
    a.kind === b.kind &&
    a.app === b.app &&
    a.msg === b.msg &&
    a.title === b.title
  )
}

/** One per host attachment. WELCOME, DATA and even a picture can all arrive
 * before the daemon subscribes. Retain the same bounded set as the host. */
export function createStatusObserver() {
  let scan = parser()
  let records = new Map<string, StatusRecord>()
  const listeners = new Set<(record: StatusRecord) => void>()

  function inherited(record: StatusRecord): StatusRecord {
    if (record.app) return record
    let id = record.id
    while (id) {
      id = id.slice(0, Math.max(0, id.lastIndexOf('/')))
      const app = records.get(id)?.app
      if (app) return { ...record, app }
    }
    return record
  }

  function emit(record: StatusRecord): void {
    for (const cb of [...listeners]) cb(record)
  }

  function announceClears(ids: string[]): void {
    // Every descendant has a longer path. A parent clear may remove its
    // whole subtree in the consumer, so report the descendants first.
    for (const id of ids.sort((a, b) => b.length - a.length)) emit({ id, state: 'clear' })
  }

  function remove(matches: (record: StatusRecord) => boolean, notify: boolean): void {
    const removed: string[] = []
    for (const [id, record] of records) {
      if (!matches(record)) continue
      records.delete(id)
      if (notify) removed.push(id)
    }
    if (notify) announceClears(removed)
  }

  function transient(record: StatusRecord): boolean {
    return record.state === 'working' || record.state === 'blocked'
  }

  function current(): StatusRecord[] {
    return [...records.values()].sort((a, b) => a.id.length - b.id.length)
  }

  function feed(bytes: Buffer, picture: boolean): void {
    // A picture starts with RIS and can end mid-OSC. Replace the parser, too,
    // so the next DATA completes exactly that tail. Compare against the old
    // set to avoid re-announcing current records on every cut or resize.
    const previous = records
    if (picture) {
      scan = parser()
      records = new Map()
    }
    scan(bytes.toString('latin1'), (event) => {
      if (event === 'reset') return remove(() => true, !picture)
      if (event === 'prompt') return remove(transient, !picture)
      const { id } = event
      if (event.state === 'clear') {
        records.delete(id) // The explicit report covers this id.
        remove((r) => !id || r.id.startsWith(`${id}/`), !picture)
        if (!picture) emit(event)
        return
      }
      const before = records.get(id)
      records.delete(id)
      if (records.size === MAX_RECORDS) {
        const oldest = records.keys().next().value as string
        records.delete(oldest)
        if (!picture) emit({ id: oldest, state: 'clear' })
      }
      records.set(id, event)
      if (!picture && !same(before, event)) emit(inherited(event))
    })
    if (!picture) return

    // Only the final set counts. In particular the picture's leading RIS
    // must not announce a clear for records the same picture restores.
    announceClears([...previous.keys()].filter((id) => !records.has(id)))
    for (const record of current()) {
      if (!same(previous.get(record.id), record)) emit(inherited(record))
    }
  }

  return {
    feed,
    exit() {
      remove(transient, false)
    },
    gap() {
      // Bytes on opposite sides of a ring gap cannot form one report.
      scan = parser()
    },
    subscribe(cb: (record: StatusRecord) => void) {
      listeners.add(cb)
      for (const record of current()) cb(inherited(record))
      return () => listeners.delete(cb)
    },
    dispose() {
      records.clear()
      listeners.clear()
    },
  }
}
