#!/usr/bin/env node
/**
 * A Claude-shaped agent with a LONG synthetic history, for the chat scroll click
 * test (POD-9025). Put it first on the daemon's PATH as `claude`.
 *
 * Built on tests/e2e/delivery/fake-claude.ts (POD-4779): a raw TTY with a quiet
 * `> ` screen, hooks to the daemon's hook port, the transcript at Claude's own
 * layout `$HOME/.claude/projects/<slug(cwd)>/<nativeId>.jsonl`.
 *
 * On a fresh start it writes CLICK_TEST_TURNS (default 1200) synthetic turns:
 * prompts, answers with paragraphs, lists, code, tables, and tool calls with
 * results. That is about 5000 feed rows. Every submitted prompt then runs one
 * streaming turn of about CLICK_TEST_TURN_MS (default 8000) ms: narration, two
 * tool calls and a markdown answer, appended entry by entry, then `Stop`.
 *
 * Content is synthetic and seeded (CLICK_TEST_SEED, default 9025): nothing from
 * a real session. The hook port comes from PODIUM_HOOK_PORT, else 45777 (the
 * default instance's).
 */
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const argv = process.argv.slice(2)
if (argv[0] === '--version') {
  process.stdout.write('2.1.999 (Claude Code)\n')
  process.exit(0)
}
const home = process.env.HOME
const hookPort = process.env.PODIUM_HOOK_PORT || '45777'
const podiumSessionId = process.env.PODIUM_SESSION_ID || 'unknown-session'
const turnsWanted = Number(process.env.CLICK_TEST_TURNS || 1200)
const turnMs = Number(process.env.CLICK_TEST_TURN_MS || 8000)
let seed = Number(process.env.CLICK_TEST_SEED || 9025) >>> 0

const resumeAt = argv.indexOf('--resume')
const resumed = resumeAt >= 0 && argv[resumeAt + 1]
const nativeId = resumed ? argv[resumeAt + 1] : crypto.randomUUID()
const cwd = process.cwd()
const projectDir = path.join(home, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'))
fs.mkdirSync(projectDir, { recursive: true })
const transcriptPath = path.join(projectDir, `${nativeId}.jsonl`)
// Trust this folder the way Claude records it, so nothing waits on the question.
try {
  const configPath = path.join(home, '.claude.json')
  const config = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, 'utf8')) : {}
  config.projects = config.projects ?? {}
  config.projects[cwd] = { ...(config.projects[cwd] ?? {}), hasTrustDialogAccepted: true }
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`)
} catch {}

// --- seeded synthetic text -------------------------------------------------
function random() {
  seed = (seed + 0x6d2b79f5) >>> 0
  let t = seed
  t = Math.imul(t ^ (t >>> 15), t | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const between = (a, b) => a + Math.floor(random() * (b - a + 1))
const pick = (list) => list[Math.floor(random() * list.length)]
const WORDS = (
  'window row anchor scroll page history reader frame layout height offset tail ' +
  'preview stream turn message prompt answer render mount shell measure image table ' +
  'list code fixture budget controller browser engine input wheel touch fling key ' +
  'commit paint resize observer font wrap width viewport cursor index range cache'
).split(' ')
const sentence = () => {
  const words = Array.from({ length: between(6, 16) }, () => pick(WORDS)).join(' ')
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}.`
}
const paragraph = () => Array.from({ length: between(1, 4) }, sentence).join(' ')
const markdown = () => {
  const blocks = [paragraph()]
  const extra = between(0, 3)
  for (let n = 0; n < extra; n += 1) {
    const kind = pick(['list', 'code', 'table', 'paragraph', 'quote'])
    if (kind === 'list')
      blocks.push(Array.from({ length: between(2, 5) }, () => `- ${sentence()}`).join('\n'))
    else if (kind === 'code')
      blocks.push(
        `\`\`\`ts\n${Array.from({ length: between(2, 8) }, () => `const ${pick(WORDS)} = ${between(1, 999)}`).join('\n')}\n\`\`\``,
      )
    else if (kind === 'table')
      blocks.push(
        `| ${pick(WORDS)} | ${pick(WORDS)} | ${pick(WORDS)} |\n| --- | --- | --- |\n${Array.from(
          { length: between(2, 5) },
          () => `| ${between(1, 99)} | ${pick(WORDS)} | ${sentence()} |`,
        ).join('\n')}`,
      )
    else if (kind === 'quote') blocks.push(`> ${sentence()}`)
    else blocks.push(paragraph())
  }
  return blocks.join('\n\n')
}

// --- transcript ------------------------------------------------------------
let parent = null
let clock = Date.now() - turnsWanted * 90_000
function entry(type, message, at) {
  const uuid = crypto.randomUUID()
  const line = {
    type,
    uuid,
    parentUuid: parent,
    sessionId: nativeId,
    timestamp: new Date(at ?? Date.now()).toISOString(),
    cwd,
    message,
  }
  parent = uuid
  return JSON.stringify(line)
}
const user = (text, at) => entry('user', { role: 'user', content: text }, at)
const assistant = (text, at) =>
  entry('assistant', { role: 'assistant', content: [{ type: 'text', text }] }, at)
function tool(at) {
  const id = `toolu_${crypto.randomBytes(8).toString('hex')}`
  const name = pick(['Read', 'Bash', 'Grep', 'Edit'])
  const input =
    name === 'Bash'
      ? { command: `ls ${pick(WORDS)}/${pick(WORDS)}`, description: sentence() }
      : name === 'Grep'
        ? { pattern: pick(WORDS), path: `src/${pick(WORDS)}` }
        : { file_path: `/work/src/${pick(WORDS)}/${pick(WORDS)}.ts` }
  const call = entry(
    'assistant',
    { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
    at,
  )
  const result = entry(
    'user',
    {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: id,
          content: Array.from({ length: between(1, 6) }, sentence).join('\n'),
        },
      ],
    },
    at + 500,
  )
  return [call, result]
}

if (!resumed || !fs.existsSync(transcriptPath)) {
  const lines = []
  for (let turn = 0; turn < turnsWanted; turn += 1) {
    clock += between(30, 150) * 1000
    // "Turn N." lets the click test read how far back paging got.
    lines.push(user(`Turn ${turn + 1}. ${between(0, 4) === 0 ? markdown() : sentence()}`, clock))
    const steps = between(0, 4)
    for (let step = 0; step < steps; step += 1) {
      clock += 2000
      if (random() < 0.5) lines.push(assistant(sentence(), clock))
      clock += 3000
      lines.push(...tool(clock))
    }
    clock += 4000
    lines.push(assistant(markdown(), clock))
  }
  fs.writeFileSync(transcriptPath, `${lines.join('\n')}\n`)
} else {
  const last = fs.readFileSync(transcriptPath, 'utf8').trim().split('\n').at(-1)
  try {
    parent = JSON.parse(last).uuid ?? null
  } catch {}
}

const append = (line) => fs.appendFileSync(transcriptPath, `${line}\n`)
/** What the agent saw, for the click test's evidence: $HOME/click-agent.log. */
const trace = (what) =>
  fs.appendFileSync(path.join(home, 'click-agent.log'), `${new Date().toISOString()} ${what}\n`)
trace(`boot session=${podiumSessionId} hookPort=${hookPort} cwd=${cwd} resumed=${Boolean(resumed)}`)
function hook(event, extra) {
  return fetch(`http://127.0.0.1:${hookPort}/hooks/${podiumSessionId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session_id: nativeId,
      transcript_path: transcriptPath,
      cwd,
      hook_event_name: event,
      ...extra,
    }),
    signal: AbortSignal.timeout(5000),
  }).then(
    (response) => trace(`hook ${event} ${response.status}`),
    (error) => trace(`hook ${event} lost ${error?.message ?? error}`),
  )
}

// --- one streaming turn per submitted prompt --------------------------------
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const queue = []
let working = false
async function runTurns() {
  if (working) return
  working = true
  while (queue.length > 0) {
    const prompt = queue.shift()
    await hook('UserPromptSubmit', { prompt })
    append(user(prompt))
    const step = turnMs / 6
    await sleep(step)
    append(assistant(sentence()))
    for (let n = 0; n < 2; n += 1) {
      await sleep(step)
      const [call, result] = tool(Date.now())
      append(call)
      await sleep(step / 2)
      append(result)
    }
    await sleep(step)
    append(assistant(markdown()))
    await hook('Stop', {})
  }
  working = false
}

// The click test can start a turn without typing: it writes a prompt into
// $HOME/click-turn, which this agent takes as if it had been submitted.
const trigger = path.join(home, 'click-turn')
setInterval(() => {
  if (!fs.existsSync(trigger)) return
  const text = fs.readFileSync(trigger, 'utf8').trim() || 'Click test turn'
  fs.rmSync(trigger, { force: true })
  trace(`trigger ${JSON.stringify(text)}`)
  queue.push(text)
  void runTurns()
}, 200)

process.stdout.write('\x1b[2J\x1b[H> ')
if (process.stdin.isTTY) process.stdin.setRawMode(true)
process.stdin.resume()
void hook('SessionStart', { source: resumed ? 'resume' : 'startup' })

const PASTE_START = '\x1b[200~'
const PASTE_END = '\x1b[201~'
let pending = ''
let composer = ''
let inPaste = false
process.stdin.on('data', (buf) => {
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
    if (pending.length === 0 || PASTE_START.startsWith(pending)) return
    const ch = pending[0]
    if (ch === '\x1b') {
      // biome-ignore lint/suspicious/noControlCharactersInRegex: a terminal escape sequence
      const csi = /^\x1b\[[0-9;?]*[ -/]*[@-~]/.exec(pending)
      pending = pending.slice(csi ? csi[0].length : 1)
      continue
    }
    pending = pending.slice(1)
    if (ch === '\r' || ch === '\n') {
      const text = composer.trim()
      composer = ''
      trace(`submit ${JSON.stringify(text)}`)
      if (text) {
        queue.push(text)
        void runTurns()
      }
    } else if (ch === '\x15') composer = ''
    else if (ch === '\x7f') composer = composer.slice(0, -1)
    else composer += ch
  }
})
