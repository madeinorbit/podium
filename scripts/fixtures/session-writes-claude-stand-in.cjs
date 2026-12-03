// A stand-in for the `claude` terminal program, for scripts/measure-session-writes.ts.
// It speaks only what the daemon's Claude observer reads: the HTTP hooks named in the
// per-session `--settings` file, and the conversation's JSONL transcript. No model,
// no network beyond the daemon's loopback hook endpoint.
//
// STAND_IN_MODE=turn: after STAND_IN_GO_FILE exists, one turn of STAND_IN_TOOLS tool
// calls, STAND_IN_GAP_MS apart, then a closing reply; idle afterwards.
// STAND_IN_MODE=idle: starts, reports SessionStart, and does nothing more.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { randomUUID } = require('node:crypto')

if (process.argv.includes('--version')) {
  process.stdout.write('2.1.311 (Claude Code)\n')
  process.exit(0)
}
// The daemon's inventory probes it as well (`claude auth status`); a probe is not a session.
const probeArgs = process.argv.slice(2)
if (probeArgs[0] === 'auth' && probeArgs[1] === 'status') {
  process.stdout.write(`${JSON.stringify({ loggedIn: true, email: 'stand-in@example.com' })}\n`)
  process.exit(0)
}
if (!process.env.STAND_IN_MODE) process.exit(0)

const mode = process.env.STAND_IN_MODE || 'idle'
const tools = Number(process.env.STAND_IN_TOOLS || 30)
const gapMs = Number(process.env.STAND_IN_GAP_MS || 9000)
const goFile = process.env.STAND_IN_GO_FILE || ''
const logFile = process.env.STAND_IN_LOG || ''
const log = (line) => {
  if (logFile) fs.appendFileSync(logFile, `${new Date().toISOString()} ${process.pid} ${line}\n`)
}
log(`argv ${JSON.stringify(process.argv.slice(2))} session ${process.env.PODIUM_SESSION_ID || ''}`)

function settingsText() {
  const at = process.argv.indexOf('--settings')
  if (at >= 0) {
    const value = process.argv[at + 1] || ''
    return value.trim().startsWith('{') ? value : fs.readFileSync(value, 'utf8')
  }
  const dir = process.env.STAND_IN_SETTINGS_DIR
  const id = process.env.PODIUM_SESSION_ID
  if (dir && id && fs.existsSync(path.join(dir, `${id}.json`))) {
    return fs.readFileSync(path.join(dir, `${id}.json`), 'utf8')
  }
  return ''
}

let hookUrl = ''
try {
  const text = settingsText()
  if (text) hookUrl = JSON.parse(text).hooks.SessionStart[0].hooks[0].url
} catch (err) {
  log(`settings unreadable: ${err}`)
}
log(`hook url ${hookUrl || '(none)'}`)

const cwd = process.cwd()
const sid = randomUUID()
const home = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')
const transcript = path.join(home, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${sid}.jsonl`)
fs.mkdirSync(path.dirname(transcript), { recursive: true })
fs.writeFileSync(transcript, '')

let parent = null
function record(type, message, extra) {
  const uuid = randomUUID()
  const line = {
    parentUuid: parent,
    isSidechain: false,
    type,
    message,
    uuid,
    timestamp: new Date().toISOString(),
    userType: 'external',
    entrypoint: 'cli',
    cwd,
    sessionId: sid,
    version: '2.1.311',
    gitBranch: 'HEAD',
    ...extra,
  }
  parent = uuid
  fs.appendFileSync(transcript, `${JSON.stringify(line)}\n`)
}

async function hook(event, extra) {
  if (!hookUrl) return
  try {
    await fetch(hookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        hook_event_name: event,
        session_id: sid,
        transcript_path: transcript,
        cwd,
        permission_mode: 'default',
        ...extra,
      }),
    })
  } catch (err) {
    log(`hook ${event} failed: ${err}`)
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const usage = {
  input_tokens: 10,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  output_tokens: 5,
}
let messageNo = 0
const assistant = (content, stop) => ({
  id: `msg_stand_in_${process.pid}_${++messageNo}`,
  type: 'message',
  role: 'assistant',
  model: 'claude-opus-5-5',
  content,
  stop_reason: stop,
  usage,
})

async function turn() {
  const prompt = 'Run the measurement turn.'
  record('user', { role: 'user', content: prompt }, { promptId: randomUUID() })
  await hook('UserPromptSubmit', { prompt })
  process.stdout.write(`> ${prompt}\r\n`)
  for (let i = 1; i <= tools; i++) {
    const id = `toolu_stand_in_${process.pid}_${i}`
    const input = { command: `echo step ${i}`, description: `Step ${i}` }
    record('assistant', assistant([{ type: 'tool_use', id, name: 'Bash', input }], 'tool_use'))
    await hook('PreToolUse', { tool_name: 'Bash', tool_input: input, tool_use_id: id })
    process.stdout.write(`● Bash(echo step ${i})\r\n`)
    await sleep(gapMs)
    const output = `step ${i}`
    record(
      'user',
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: id, content: output, is_error: false }],
      },
      { toolUseResult: { stdout: output, stderr: '', interrupted: false, isImage: false } },
    )
    await hook('PostToolUse', {
      tool_name: 'Bash',
      tool_input: input,
      tool_use_id: id,
      tool_response: { stdout: output, stderr: '', interrupted: false, isImage: false },
    })
    process.stdout.write(`  ⎿ ${output}\r\n`)
  }
  const reply = `Done: ${tools} steps.`
  record('assistant', assistant([{ type: 'text', text: reply }], 'end_turn'))
  await hook('Stop', { stop_hook_active: false, last_assistant_message: reply })
  process.stdout.write(`${reply}\r\n> `)
  log('turn ended')
}

async function main() {
  await hook('SessionStart', { source: 'startup' })
  process.stdout.write('stand-in claude\r\n> ')
  if (mode === 'turn') {
    while (goFile && !fs.existsSync(goFile)) await sleep(200)
    await turn()
  }
}

process.stdin.on('data', () => {})
setInterval(() => {}, 60_000)
main().catch((err) => log(`failed: ${err && err.stack}`))
