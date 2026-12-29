/**
 * A CLAUDE-SHAPED AGENT THAT WRITES DOWN EVERY PROMPT IT WAS GIVEN (POD-4779).
 *
 * The delivery chain ends at one irreversible act: bytes typed into an agent's
 * terminal and submitted. Whether a message was typed once, twice or never is a
 * fact only the agent can report, so this double is the oracle's ground truth.
 * It is deliberately NOT a mock of the daemon's expectations: it behaves the way
 * Claude Code behaves at the boundary the daemon sees, and nothing more.
 *
 *  - A raw TTY that draws Claude's input box, with what is in the composer, and
 *    is quiet otherwise: the driver types only once the box is up, and reads it
 *    to see whether a message left it.
 *  - Bracketed paste is content; a CR outside a paste submits the composer; an
 *    empty submit is ignored, exactly like the real TUI — so the driver's
 *    submit-verification CR nudges never manufacture a prompt.
 *  - Each submit is one turn: `UserPromptSubmit` hook, a user entry in the
 *    transcript, `turnMs` of "work", an assistant entry, then `Stop`. Turns run
 *    one at a time, in submit order.
 *  - Hooks go to the daemon's fixed hook port and are NOT retried: a hook fired
 *    while the daemon is dead is lost, as it is for the real CLI.
 *  - The transcript is at Claude's own layout,
 *    `<home>/.claude/projects/<slug(cwd)>/<nativeId>.jsonl`.
 *
 * Every submit is appended to `<recordDir>/<podiumSessionId>.jsonl` BEFORE the
 * hook fires, fsynced, so a crash anywhere later cannot hide a typed prompt.
 *
 * Environment (the daemon passes its own environment through to the agent):
 *   PODIUM_SESSION_ID              set by the daemon for every agent process
 *   PODIUM_TEST_DELIVERY_DIR       where records and per-session controls live
 *   PODIUM_TEST_DELIVERY_HOOK_PORT the daemon's fixed hook ingest port
 *   PODIUM_TEST_DELIVERY_HOME      the throwaway home holding `.claude/`
 *   PODIUM_TEST_DELIVERY_PROBE_MCP set to 1: at start, list the tools of every server in its
 *                                  `--mcp-config` (the session's tool mounts) once and record
 *                                  each answer's status and tool count (never a header)
 *
 * A prompt starting `rig-long-output` also makes a Bash tool call whose output is 64 KiB of
 * lines derived from the prompt, so the daemon uploads it as a chat body (POD-9059).
 *
 * Two per-session timing controls, each a bare number re-read at every submit:
 *  - `<recordDir>/<podiumSessionId>.turn-ms` — how long each turn "works", so a
 *    lane can keep an agent busy while messages queue behind it;
 *  - `<recordDir>/<podiumSessionId>.hook-delay-ms` — how long after the submit
 *    the agent shows ANY sign of having taken it (hook and transcript entry
 *    alike). That gap is the one window in which nobody but the agent knows the
 *    prompt was typed: a daemon killed inside it is the ambiguous case.
 * A third control, `<recordDir>/<podiumSessionId>.hold-proof`, holds hooks and
 * transcript entries while the file exists, so setup can release proof after
 * a fault without depending on a timer beating work in other processes.
 */
export const FAKE_TERMINAL_SOURCE = String.raw`
if (process.stdin.isTTY) process.stdin.setRawMode(true)
draw('')
process.stdin.resume()

const PASTE_START = '\x1b[200~'
const PASTE_END = '\x1b[201~'
let pending = ''
let composer = ''
let inPaste = false
let drawn = ''
process.stdin.on('data', (buf) => {
  take(buf)
  if (composer !== drawn) draw(drawn = composer)
})
function take(buf) {
  const chunk = Buffer.from(buf).toString('utf8')
  if (chunk === '\x03') process.exit(0)
  pending += chunk
  for (;;) {
    if (inPaste) {
      const end = pending.indexOf(PASTE_END)
      if (end < 0) {
        composer += pending
        pending = ''
        return
      }
      composer += pending.slice(0, end)
      pending = pending.slice(end + PASTE_END.length)
      inPaste = false
      continue
    }
    if (pending.startsWith(PASTE_START)) {
      pending = pending.slice(PASTE_START.length)
      inPaste = true
      continue
    }
    if (pending.length === 0) return
    // A partial paste marker at the tail: wait for the rest of it.
    if (PASTE_START.startsWith(pending)) return
    const ch = pending[0]
    if (ch === '\x1b') {
      // Any other escape sequence (Esc, CSI keys) is a key press, not text.
      const csi = /^\x1b\[[0-9;?]*[ -\/]*[@-~]/.exec(pending)
      pending = pending.slice(csi ? csi[0].length : 1)
      continue
    }
    pending = pending.slice(1)
    if (ch === '\r' || ch === '\n') {
      const text = composer
      composer = ''
      submit(text)
    } else if (ch === '\x15') {
      composer = ''
    } else if (ch === '\x7f') {
      composer = composer.slice(0, -1)
    } else {
      composer += ch
    }
  }
}
`

/** The screen of a terminal agent whose input box nobody reads. */
export const PLAIN_SCREEN_SOURCE = String.raw`
function draw(text) {
  if (text === '') process.stdout.write('\x1b[2J\x1b[H> ')
}
`

/** Claude's input box: the "❯" row between two rules, a long paste as its token. */
const CLAUDE_SCREEN_SOURCE = String.raw`
function draw(text) {
  const lines = text.split('\n')
  const shown = lines.length > 8 ? ['[Pasted text #1 +' + (lines.length - 1) + ' lines]'] : lines
  const rule = '─'.repeat(40)
  process.stdout.write('\x1b[2J\x1b[H' + rule + '\r\n❯ ' + shown.join('\r\n  ') + '\r\n' + rule)
}
`

export const FAKE_CLAUDE_SOURCE = String.raw`
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const dir = process.env.PODIUM_TEST_DELIVERY_DIR
const hookPort = process.env.PODIUM_TEST_DELIVERY_HOOK_PORT
const home = process.env.PODIUM_TEST_DELIVERY_HOME
const podiumSessionId = process.env.PODIUM_SESSION_ID || 'unknown-session'
if (!dir || !hookPort || !home) {
  process.stderr.write('fake-claude: PODIUM_TEST_DELIVERY_{DIR,HOOK_PORT,HOME} are required\n')
  process.exit(2)
}

const argv = process.argv.slice(2)
if (argv[0] === '--version') {
  process.stdout.write('2.1.999 (Claude Code)\n')
  process.exit(0)
}
if (argv[0] === 'auth' && argv[1] === 'status') {
  process.exit(1)
}
const resumeAt = argv.indexOf('--resume')
const nativeId = resumeAt >= 0 && argv[resumeAt + 1] ? argv[resumeAt + 1] : crypto.randomUUID()
const cwd = process.cwd()
const projectDir = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'))
fs.mkdirSync(projectDir, { recursive: true })
const transcriptPath = path.join(projectDir, nativeId + '.jsonl')
const recordPath = path.join(dir, podiumSessionId + '.jsonl')
const turnMsPath = path.join(dir, podiumSessionId + '.turn-ms')
const hookDelayPath = path.join(dir, podiumSessionId + '.hook-delay-ms')
const holdProofPath = path.join(dir, podiumSessionId + '.hold-proof')

function durableAppend(file, line) {
  const fd = fs.openSync(file, 'a')
  try {
    fs.writeSync(fd, line + '\n')
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

function record(entry) {
  durableAppend(recordPath, JSON.stringify({ ...entry, pid: process.pid, nativeId, at: Date.now() }))
}

function control(file, fallback) {
  try {
    const n = Number(fs.readFileSync(file, 'utf8').trim())
    return Number.isFinite(n) && n >= 0 ? n : fallback
  } catch {
    return fallback
  }
}

function hook(event, extra) {
  const body = JSON.stringify({
    session_id: nativeId,
    transcript_path: transcriptPath,
    cwd,
    hook_event_name: event,
    ...extra,
  })
  return fetch('http://127.0.0.1:' + hookPort + '/hooks/' + podiumSessionId, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
    signal: AbortSignal.timeout(5000),
  }).then(
    (res) => record({ t: 'hook', event, status: res.status }),
    (err) => record({ t: 'hook', event, lost: String(err && err.message ? err.message : err) }),
  )
}

let turnSeq = 0
function transcriptEntry(role, text) {
  turnSeq += 1
  const at = new Date().toISOString()
  const uuid = crypto.randomUUID()
  const message = role === 'user'
    ? { role: 'user', content: text }
    : { role: 'assistant', content: [{ type: 'text', text }] }
  durableAppend(transcriptPath, JSON.stringify({ type: role, uuid, sessionId: nativeId, timestamp: at, cwd, message }))
}

// One Bash call and its long result, as Claude records them.
function longOutput(prompt) {
  const lines = []
  for (let i = 0; lines.join('\n').length < 64 * 1024; i++) lines.push(prompt + ' line ' + i)
  const toolUseId = 'toolu_' + crypto.randomUUID().replace(/-/g, '')
  const base = { sessionId: nativeId, cwd }
  durableAppend(transcriptPath, JSON.stringify({ ...base, type: 'assistant', uuid: crypto.randomUUID(), timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'tool_use', id: toolUseId, name: 'Bash', input: { command: 'cat long.txt' } }] } }))
  durableAppend(transcriptPath, JSON.stringify({ ...base, type: 'user', uuid: crypto.randomUUID(), timestamp: new Date().toISOString(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: lines.join('\n') }] } }))
}

// The session's tool mounts, asked once with the headers they were given (the session tool token).
async function probeMcp() {
  const at = argv.indexOf('--mcp-config')
  if (process.env.PODIUM_TEST_DELIVERY_PROBE_MCP !== '1' || at < 0 || !argv[at + 1]) return
  let servers = {}
  try {
    servers = JSON.parse(fs.readFileSync(argv[at + 1], 'utf8')).mcpServers || {}
  } catch (err) {
    record({ t: 'mcp', error: 'unreadable config: ' + String(err && err.message ? err.message : err) })
    return
  }
  for (const [name, server] of Object.entries(servers)) {
    if (!server || !server.url) continue
    try {
      const res = await fetch(server.url, {
        method: 'POST',
        headers: { ...(server.headers || {}), 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      })
      const body = await res.json().catch(() => ({}))
      const tools = body && body.result && Array.isArray(body.result.tools) ? body.result.tools.length : null
      record({ t: 'mcp', server: name, status: res.status, tools })
    } catch (err) {
      record({ t: 'mcp', server: name, error: String(err && err.message ? err.message : err) })
    }
  }
}

const turns = []
let working = false
async function runTurns() {
  if (working) return
  working = true
  while (turns.length > 0) {
    const prompt = turns.shift()
    while (fs.existsSync(holdProofPath)) {
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    const hookDelay = control(hookDelayPath, 0)
    if (hookDelay > 0) await new Promise((resolve) => setTimeout(resolve, hookDelay))
    await hook('UserPromptSubmit', { prompt })
    transcriptEntry('user', prompt)
    await new Promise((resolve) => setTimeout(resolve, control(turnMsPath, 200)))
    if (prompt.startsWith('rig-long-output')) longOutput(prompt)
    transcriptEntry('assistant', 'ok')
    await hook('Stop', {})
  }
  working = false
}

function submit(text) {
  const prompt = text.trim()
  if (!prompt) return
  record({ t: 'submit', prompt })
  turns.push(prompt)
  void runTurns()
}

// The Claude token a session was given, as a digest only (never the token): on Linux it comes
// through a pipe, elsewhere in the environment (the claude-code adapter's delivery).
function credentialDigest() {
  let token = process.env.CLAUDE_CODE_OAUTH_TOKEN || ''
  const fdVar = process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR
  if (fdVar) {
    try {
      token = fs.readFileSync(Number(fdVar), 'utf8')
    } catch {}
  }
  token = token.trim()
  return token ? crypto.createHash('sha256').update(token).digest('hex') : null
}
record({ t: 'boot', argv, cwd, transcriptPath, credential: credentialDigest() })
void probeMcp()
${CLAUDE_SCREEN_SOURCE}
${FAKE_TERMINAL_SOURCE}
`
