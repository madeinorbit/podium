/**
 * THE CONCERTMASTER'S MURMUR (POD-7527): what a Concertmaster is doing right
 * now, as a few plain words in its own voice.
 *
 * A Concertmaster's chat hides how the agent works (POD-7211): no tool rows, no
 * commands, no paths. What is left at the end of the chat is a murmur, a short
 * phrase such as "Reading the code" or "Running the tests", beside the bot's
 * mark. This module is the pure half: runtime state plus the call in flight in,
 * a phrase and the mark's gesture out.
 *
 * NOTHING RAW GETS THROUGH. A phrase is always one of the fixed phrases below.
 * Commands, paths, file names, descriptions and tool names are read only to
 * choose among them and are never copied into one, so a token in a command
 * line or a private path cannot reach the screen. The one way to put other
 * words in is the override hook, which a later labeller (a lightweight model)
 * uses to supply its own label; that label is cleaned and capped here.
 */

/** What the agent is doing, as the murmur distinguishes it. */
export type MurmurState =
  /** Nothing to report: the murmur is absent. */
  | 'idle'
  /** The person's message is on its way to the agent. */
  | 'sending'
  /** A parked agent is being woken for a message. */
  | 'waking'
  /** Computing, with nothing more precise known (no transcript yet). */
  | 'working'
  /** Computing between tool calls. */
  | 'thinking'
  /** The agent is compacting its context. */
  | 'compacting'
  /** The turn is over but helpers it started are still working. */
  | 'awaiting-helpers'
  /** Waiting for the person to answer a question. */
  | 'needs-answer'
  /** Waiting for the person to approve something (a permission, a plan). */
  | 'needs-approval'
  /** Waiting for the person, for any other reason (a decision, an open ask). */
  | 'needs-you'
  /** Parked; the next message wakes it. */
  | 'hibernated'
  /** Its machine cannot be reached. */
  | 'offline'
  /** Stopped with an error. */
  | 'error'
  /** Stopped by the person. */
  | 'interrupted'

/** The call in flight, as the transcript records it. Every field is optional:
 *  harnesses differ in what they capture. */
export interface MurmurTool {
  /** The call's id (the harness's tool-use id, else the transcript item's):
   *  what a labeller's label names, so it is shown only for its own call. */
  id?: string | undefined
  /** The harness's tool name (`Bash`, `Read`, `exec_command`, `mcp__x__y`…). */
  name?: string | undefined
  /** The one-line input preview: a shell command, a path, a query. */
  input?: string | undefined
  /** The agent's own one-line description of the call, when it gave one. */
  title?: string | undefined
  /** File paths the call touches. */
  paths?: readonly string[] | undefined
}

/** How the murmur sits in the chat: live work, a wait on the person, rest, or a stop. */
export type MurmurTone = 'live' | 'waiting' | 'resting' | 'stopped'

/**
 * What the bot's mark does while the phrase stands. Only the live gestures
 * move; the others are poses held still.
 */
export type MurmurGesture =
  | 'think'
  | 'read'
  | 'search'
  | 'write'
  | 'run'
  | 'talk'
  | 'delegate'
  | 'wake'
  | 'wait'
  | 'rest'
  | 'stop'

/** The phrase table's keys: one stable name per thing the murmur can say. */
export type MurmurActivity = keyof typeof PHRASES

export interface Murmur {
  /** The words shown, in the bot's voice. */
  phrase: string
  /** The fixed activity the phrase was chosen for; stable across overrides,
   *  so a labeller can key its cache on it. */
  activity: MurmurActivity
  tone: MurmurTone
  gesture: MurmurGesture
}

/** What an override sees: the inputs, and the murmur this module chose. */
export interface MurmurContext {
  state: MurmurState
  tool: MurmurTool | undefined
  murmur: Murmur
}

/**
 * Replaces the chosen phrase. Return a label to show it instead, or nothing to
 * keep the fixed phrase. The label is cleaned to one line and capped at
 * {@link MURMUR_OVERRIDE_MAX} characters.
 */
export type MurmurOverride = (context: MurmurContext) => string | null | undefined

export interface MurmurOptions {
  override?: MurmurOverride | undefined
}

/** The longest phrase an override may put on screen. */
export const MURMUR_OVERRIDE_MAX = 48

const PHRASES = {
  // The agent's own states.
  sending: ['Getting your message', 'talk'],
  waking: ['Waking up', 'wake'],
  working: ['Working on it', 'think'],
  thinking: ['Thinking it over', 'think'],
  compacting: ['Tidying up my notes', 'think'],
  'awaiting-helpers': ['Waiting on my helpers', 'delegate'],
  'needs-answer': ['Waiting for your answer', 'wait'],
  'needs-approval': ['Waiting for your go-ahead', 'wait'],
  'needs-you': ['Waiting for you', 'wait'],
  hibernated: ['Resting until you write', 'rest'],
  offline: ['Out of reach for now', 'rest'],
  error: ['Stuck on an error', 'stop'],
  interrupted: ['Stopped, as you asked', 'stop'],

  // Files.
  'read.code': ['Reading the code', 'read'],
  'read.tests': ['Reading the tests', 'read'],
  'read.docs': ['Reading the notes', 'read'],
  'read.config': ['Checking the settings', 'read'],
  'read.logs': ['Reading the logs', 'read'],
  'read.data': ['Looking over the data', 'read'],
  'read.image': ['Looking at an image', 'read'],
  'edit.code': ['Editing the code', 'write'],
  'edit.tests': ['Updating the tests', 'write'],
  'edit.docs': ['Editing the notes', 'write'],
  'edit.config': ['Adjusting the settings', 'write'],
  'edit.data': ['Editing the data', 'write'],
  'write.code': ['Writing new code', 'write'],
  'write.tests': ['Writing tests', 'write'],
  'write.docs': ['Writing it up', 'write'],
  'write.config': ['Adjusting the settings', 'write'],
  'write.data': ['Saving some data', 'write'],
  'edit.notebook': ['Editing a notebook', 'write'],
  'search.code': ['Searching the code', 'search'],
  'search.files': ['Looking through the files', 'search'],
  'files.arrange': ['Moving files around', 'write'],
  'files.clean': ['Cleaning up files', 'write'],

  // Commands.
  'shell.tests': ['Running the tests', 'run'],
  'shell.check': ['Checking the code', 'run'],
  'shell.tidy': ['Tidying the code', 'run'],
  'shell.build': ['Building it', 'run'],
  'shell.install': ['Installing what it needs', 'run'],
  'shell.app': ['Starting the app', 'run'],
  'shell.app-check': ['Trying the app', 'run'],
  'shell.script': ['Running a script', 'run'],
  'shell.containers': ['Working with containers', 'run'],
  'shell.remote': ['Working on another machine', 'run'],
  'shell.screenshot': ['Taking a screenshot', 'read'],
  'shell.wait': ['Waiting a moment', 'think'],
  'shell.watch': ['Watching a command run', 'run'],
  shell: ['Running a command', 'run'],
  'git.look': ['Looking over the changes', 'read'],
  'git.stage': ['Staging the changes', 'write'],
  'git.commit': ['Saving the work', 'write'],
  'git.push': ['Sharing the work', 'run'],
  'git.pull': ['Catching up on the latest', 'run'],
  'git.branch': ['Switching branches', 'run'],
  'git.merge': ['Merging the changes', 'run'],
  'git.stash': ['Setting changes aside', 'write'],
  'git.undo': ['Undoing some changes', 'write'],
  'git.clone': ['Fetching a project', 'run'],
  git: ['Working with the history', 'run'],
  'review.pr': ['Working on the pull request', 'run'],
  'review.ci': ['Checking the build server', 'search'],
  'review.tracker': ['Checking the issue tracker', 'search'],

  // The web.
  'web.search': ['Looking something up online', 'search'],
  'web.fetch': ['Reading a page online', 'read'],
  'web.browser': ['Using the browser', 'read'],

  // Its team, its person, its desk.
  'team.delegate': ['Briefing a helper', 'delegate'],
  'team.helper': ['Working with a helper', 'delegate'],
  'team.wait': ['Waiting on a helper', 'delegate'],
  'team.mail': ['Writing to a helper', 'talk'],
  'team.inbox': ['Reading my mail', 'read'],
  'team.check': ['Checking on the team', 'search'],
  'board.look': ['Checking the task board', 'search'],
  'board.update': ['Updating the task board', 'write'],
  'board.file': ['Filing a task', 'write'],
  'board.share': ['Sharing what I made', 'write'],
  'board.land': ['Landing the work', 'run'],
  'board.lock': ['Waiting my turn', 'think'],
  coordinate: ['Coordinating the work', 'delegate'],
  'talk.say': ['Writing to you', 'talk'],
  'talk.ask': ['Asking you something', 'talk'],
  plan: ['Planning the next steps', 'think'],
  'plan.ready': ['Laying out a plan', 'write'],
  skill: ['Looking up how it is done', 'read'],
  desktop: ['Using the desktop', 'run'],
  'app.email': ['Going through email', 'read'],
  'app.calendar': ['Checking the calendar', 'read'],
  'app.docs': ['Working in documents', 'write'],
  'app.chat': ['Checking messages', 'read'],
  'app.analytics': ['Checking the dashboards', 'read'],
  'app.other': ['Using a connected app', 'run'],
  tool: ['Using a tool', 'run'],
} as const satisfies Record<string, readonly [string, MurmurGesture]>

const STATE_TONE: Record<MurmurState, MurmurTone | null> = {
  idle: null,
  sending: 'live',
  waking: 'live',
  working: 'live',
  thinking: 'live',
  compacting: 'live',
  'awaiting-helpers': 'live',
  'needs-answer': 'waiting',
  'needs-approval': 'waiting',
  'needs-you': 'waiting',
  hibernated: 'resting',
  offline: 'resting',
  error: 'stopped',
  interrupted: 'stopped',
}

/**
 * The murmur for a state and the call in flight, or null when there is
 * nothing to say (idle). A tool call refines only the computing states
 * (`working`, `thinking`); every other state speaks for itself.
 */
export function murmurOf(
  state: MurmurState,
  tool?: MurmurTool | undefined,
  options?: MurmurOptions,
): Murmur | null {
  const tone = STATE_TONE[state]
  if (tone === null || state === 'idle') return null
  const activity: MurmurActivity =
    tool !== undefined && (state === 'working' || state === 'thinking') ? toolActivity(tool) : state
  const [phrase, gesture] = PHRASES[activity]
  const murmur: Murmur = { phrase, activity, tone, gesture }
  const override = options?.override?.({ state, tool, murmur })
  const label = override == null ? '' : cleanLabel(override)
  return label ? { ...murmur, phrase: label } : murmur
}

/** The fixed phrase for an activity, for callers that need it outside a murmur. */
export function murmurPhrase(activity: MurmurActivity): string {
  return PHRASES[activity][0]
}

/** Every activity the murmur knows, in table order. */
export const MURMUR_ACTIVITIES = Object.keys(PHRASES) as MurmurActivity[]

/**
 * The override for a labeller's label (POD-7528): its words while the call it
 * was written for is the one in flight, nothing otherwise (another call, no
 * call, no label yet), so the fixed phrase shows until the label arrives.
 */
export function murmurLabelOverride(
  label: { readonly callId: string; readonly label: string } | null | undefined,
): MurmurOverride | undefined {
  if (!label) return undefined
  return ({ tool }) =>
    tool?.id !== undefined && tool.id === label.callId ? label.label : undefined
}

function cleanLabel(raw: string): string {
  const line = raw.replace(/\s+/g, ' ').trim()
  if (line.length <= MURMUR_OVERRIDE_MAX) return line
  return `${line.slice(0, MURMUR_OVERRIDE_MAX - 1).trimEnd()}…`
}

// ---------------------------------------------------------------------------
// Runtime facts → state
// ---------------------------------------------------------------------------

/** The facts a client has about the agent, already read off its session. */
export interface MurmurFacts {
  /** The chat's activity (`chatActivityState`), or null when nothing runs. */
  activity: { label: string; tone: string; transient?: 'just-sent' } | null
  /** The session's lifecycle status (`live`, `hibernated`, `exited`…). */
  status?: string | undefined
  /** The agent's phase, when the harness reports one. */
  phase?: string | undefined
  /** The turn ended with helpers still running. */
  awaitingHelpers?: boolean | undefined
  /** The agent's machine cannot be reached. */
  offline?: boolean | undefined
  /** A tool call is in flight. */
  toolInFlight?: boolean | undefined
  /** The transcript is read, so "no call in flight" means between calls. */
  transcriptKnown?: boolean | undefined
  /** Asks of this Concertmaster still waiting on the person. */
  openAsks?: number | undefined
}

const ATTENTION_STATE: Record<string, MurmurState> = {
  'needs answer': 'needs-answer',
  'needs permission': 'needs-approval',
  'plan ready': 'needs-approval',
}

/**
 * Which murmur state the facts describe. The activity leads, because it already
 * ranks the session's signals the way every other chat surface does; the rest
 * fills in what it leaves unsaid.
 */
export function murmurStateOf(facts: MurmurFacts): MurmurState {
  const { activity } = facts
  // An unreachable machine reports nothing new, so whatever it last said is
  // stale; the one true thing is that it is out of reach.
  if (facts.offline) return 'offline'
  if (activity?.transient === 'just-sent') return 'sending'
  if (activity?.tone === 'working') {
    if (/^waking/i.test(activity.label)) return 'waking'
    if (/^compacting/i.test(activity.label) || facts.phase === 'compacting') return 'compacting'
    if (facts.toolInFlight) return 'working'
    if (facts.awaitingHelpers) return 'awaiting-helpers'
    return facts.transcriptKnown ? 'thinking' : 'working'
  }
  if (activity?.tone === 'attention') return ATTENTION_STATE[activity.label] ?? 'needs-you'
  if (activity?.tone === 'error') return 'error'
  if (activity?.label === 'interrupted') return 'interrupted'
  if ((facts.openAsks ?? 0) > 0) return 'needs-you'
  if (facts.awaitingHelpers) return 'awaiting-helpers'
  if (facts.status === 'hibernated') return 'hibernated'
  return 'idle'
}

// ---------------------------------------------------------------------------
// Tool call → activity
// ---------------------------------------------------------------------------

type FileClass = 'code' | 'tests' | 'docs' | 'config' | 'logs' | 'data' | 'image'

const TOOL_KIND: Record<string, 'read' | 'write' | 'edit' | 'shell' | MurmurActivity> = {
  read: 'read',
  read_file: 'read',
  readfile: 'read',
  view: 'read',
  open_file: 'read',
  notebookread: 'read',
  write: 'write',
  write_file: 'write',
  create_file: 'write',
  create: 'write',
  edit: 'edit',
  multiedit: 'edit',
  edit_file: 'edit',
  str_replace: 'edit',
  str_replace_editor: 'edit',
  str_replace_based_edit_tool: 'edit',
  replace: 'edit',
  apply_patch: 'edit',
  patch: 'edit',
  notebookedit: 'edit.notebook',
  grep: 'search.code',
  search: 'search.code',
  search_files: 'search.code',
  codebase_search: 'search.code',
  ripgrep: 'search.code',
  glob: 'search.files',
  find: 'search.files',
  file_search: 'search.files',
  ls: 'search.files',
  list: 'search.files',
  list_dir: 'search.files',
  list_directory: 'search.files',
  list_files: 'search.files',
  bash: 'shell',
  shell: 'shell',
  shell_command: 'shell',
  exec_command: 'shell',
  exec: 'shell',
  unified_exec: 'shell',
  local_shell: 'shell',
  run_command: 'shell',
  run_terminal_cmd: 'shell',
  terminal: 'shell',
  write_stdin: 'shell.watch',
  bashoutput: 'shell.watch',
  killshell: 'shell',
  websearch: 'web.search',
  web_search: 'web.search',
  web_search_preview: 'web.search',
  search_web: 'web.search',
  google_search: 'web.search',
  webfetch: 'web.fetch',
  web_fetch: 'web.fetch',
  fetch: 'web.fetch',
  fetch_url: 'web.fetch',
  read_url: 'web.fetch',
  task: 'team.helper',
  agent: 'team.helper',
  spawn_agent: 'team.delegate',
  subagent: 'team.delegate',
  dispatch_agent: 'team.delegate',
  send_input: 'team.delegate',
  wait_agent: 'team.wait',
  agent_await: 'team.wait',
  todowrite: 'plan',
  todoread: 'plan',
  write_todos: 'plan',
  update_plan: 'plan',
  exitplanmode: 'plan.ready',
  askuserquestion: 'talk.ask',
  ask_user: 'talk.ask',
  request_user_input: 'talk.ask',
  skill: 'skill',
  view_image: 'read.image',
  computer: 'desktop',
  computer_use: 'desktop',
}

/** Which fixed activity a call is. Reads the call; copies nothing out of it. */
export function toolActivity(tool: MurmurTool): MurmurActivity {
  const raw = tool.name?.trim() ?? ''
  const mcp = /^mcp__(.+?)__(.+)$/.exec(raw)
  if (mcp) return connectedApp(mcp[1]!, mcp[2]!)
  const name = (raw.split(/[.:/]/).at(-1) ?? '').toLowerCase()
  const kind = TOOL_KIND[name]
  if (kind === 'read' || kind === 'write' || kind === 'edit') {
    const fileClass = classifyFile(tool.paths?.[0] ?? tool.input)
    return fileActivity(kind, fileClass)
  }
  if (kind === 'shell') {
    const command = tool.input?.trim()
    if (command) return shellActivity(command)
    // No command captured: the agent's description may still say which kind
    // of command it is. Classified, never shown.
    return tool.title ? describedActivity(tool.title) : 'shell'
  }
  if (kind) return kind
  if (/desktop|computer|screen/.test(name)) return 'desktop'
  return 'tool'
}

function fileActivity(kind: 'read' | 'write' | 'edit', fileClass: FileClass): MurmurActivity {
  if (kind === 'read') return `read.${fileClass}`
  if (fileClass === 'image' || fileClass === 'logs') return `${kind}.code`
  return `${kind}.${fileClass}`
}

const DOC_EXT = new Set(['md', 'mdx', 'markdown', 'txt', 'rst', 'adoc', 'org'])
const CONFIG_EXT = new Set([
  'json',
  'jsonc',
  'json5',
  'yaml',
  'yml',
  'toml',
  'ini',
  'cfg',
  'conf',
  'env',
  'lock',
  'plist',
  'properties',
])
const DATA_EXT = new Set(['csv', 'tsv', 'sql', 'parquet', 'jsonl', 'ndjson', 'db', 'sqlite'])
const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico', 'heic'])

/** A file's class from its name alone: the path is read, never shown. */
export function classifyFile(path: string | undefined): FileClass {
  const trimmed = path?.trim().split(/\s/, 1)[0] ?? ''
  if (!trimmed) return 'code'
  const base = trimmed.split(/[\\/]/).at(-1)?.toLowerCase() ?? ''
  if (
    /(^|[._-])(test|tests|spec|e2e)([._-]|$)/.test(base.replace(/\.[^.]+$/, '')) ||
    /(^|[\\/])(__tests__|tests?|spec)[\\/]/i.test(trimmed)
  ) {
    return 'tests'
  }
  if (base.startsWith('.env') || /^(dockerfile|makefile|\.\w+rc)$/.test(base)) return 'config'
  const ext = base.includes('.') ? (base.split('.').at(-1) ?? '') : ''
  if (ext === 'log' || /(^|[\\/])logs?[\\/]/i.test(trimmed)) return 'logs'
  if (DOC_EXT.has(ext) || /^(readme|changelog|license)$/.test(base)) return 'docs'
  if (CONFIG_EXT.has(ext)) return 'config'
  if (DATA_EXT.has(ext)) return 'data'
  if (IMAGE_EXT.has(ext)) return 'image'
  return 'code'
}

const CONNECTED_APPS: readonly [RegExp, MurmurActivity][] = [
  [/computer|desktop|screen|mouse|keyboard/, 'desktop'],
  [/browser|playwright|chrome|puppeteer|selenium/, 'web.browser'],
  [/gmail|mail|outlook/, 'app.email'],
  [/calendar/, 'app.calendar'],
  [/drive|docs|notion|confluence|sheets/, 'app.docs'],
  [/slack|discord|teams|telegram/, 'app.chat'],
  [/github|gitlab|linear|jira/, 'review.tracker'],
  [/posthog|sentry|datadog|grafana|analytics/, 'app.analytics'],
  [/podium/, 'coordinate'],
]

function connectedApp(server: string, tool: string): MurmurActivity {
  const s = server.toLowerCase()
  for (const [pattern, activity] of CONNECTED_APPS) if (pattern.test(s)) return activity
  const t = tool.toLowerCase()
  if (/search/.test(t)) return 'web.search'
  return 'app.other'
}

// ---------------------------------------------------------------------------
// Shell commands
// ---------------------------------------------------------------------------

/**
 * How much a segment's activity says about the whole command line. `cd x &&
 * bun test 2>&1 | tail -20` is the tests, not the tail; `git add . && git
 * commit` is the commit. The highest rank among the segments wins.
 */
const RANK: Partial<Record<MurmurActivity, number>> = {
  shell: 0,
  'shell.wait': 1,
  'read.code': 2,
  'read.logs': 2,
  'read.docs': 2,
  'read.config': 2,
  'read.data': 2,
  'read.tests': 2,
  'read.image': 2,
  'search.files': 3,
  'search.code': 3,
  'files.arrange': 4,
  'files.clean': 4,
  'git.stage': 4,
  'shell.remote': 4,
}
const DEFAULT_RANK = 6

/** Wrappers that change how a command runs, not what it is. */
const WRAPPERS = new Set([
  'sudo',
  'time',
  'nice',
  'nohup',
  'exec',
  'command',
  'env',
  'stdbuf',
  'unbuffer',
  'xargs',
  'caffeinate',
  'setsid',
])

/** Which activity a shell command line is. */
export function shellActivity(command: string): MurmurActivity {
  // A heredoc's body or a script's later lines are data, not the command.
  const line = command.split('\n', 1)[0] ?? ''
  let best: MurmurActivity = 'shell'
  let bestRank = -1
  for (const segment of splitSegments(line)) {
    const activity = segmentActivity(tokenize(segment))
    const rank = RANK[activity] ?? DEFAULT_RANK
    if (rank > bestRank) {
      best = activity
      bestRank = rank
    }
  }
  return best
}

function splitSegments(line: string): string[] {
  // Quoted text cannot split a command, so blank it out before splitting.
  // A redirect (`2>&1`, `&>`) is not a separator either.
  const masked = line
    .replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, (q) => q.replace(/[;&|]/g, ' '))
    .replace(/\d*>&\d*-?|&>>?/g, (r) => ' '.repeat(r.length))
  const out: string[] = []
  let start = 0
  const re = /&&|\|\||[;&|]/g
  for (let m = re.exec(masked); m; m = re.exec(masked)) {
    out.push(line.slice(start, m.index))
    start = m.index + m[0].length
  }
  out.push(line.slice(start))
  return out.map((s) => s.trim()).filter(Boolean)
}

function tokenize(segment: string): string[] {
  const tokens = segment.match(/'[^']*'|"(?:[^"\\]|\\.)*"|\S+/g) ?? []
  return tokens.map((t) => t.replace(/^['"]|['"]$/g, ''))
}

/** Drops env assignments, wrappers and their options from the front. */
function stripPrefix(tokens: string[]): string[] {
  let i = 0
  while (i < tokens.length) {
    const t = tokens[i]!
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t) || t === '(' || t === '{' || t === '!') {
      i++
      continue
    }
    const name = base(t)
    if (WRAPPERS.has(name)) {
      i++
      while (i < tokens.length && tokens[i]!.startsWith('-')) i++
      continue
    }
    if (name === 'timeout') {
      i++
      while (i < tokens.length && (tokens[i]!.startsWith('-') || /^\d/.test(tokens[i]!))) i++
      continue
    }
    break
  }
  return tokens.slice(i)
}

function base(token: string): string {
  return (token.split('/').at(-1) ?? token).toLowerCase()
}

/** The non-option words after the command, in order. */
function words(tokens: string[]): string[] {
  return tokens.filter((t) => !t.startsWith('-'))
}

const TEST_RUNNERS = new Set([
  'vitest',
  'jest',
  'pytest',
  'py.test',
  'mocha',
  'rspec',
  'phpunit',
  'ava',
  'tap',
  'karma',
  'ctest',
  'tox',
  'nox',
  'cypress',
])
const CHECKERS = new Set([
  'tsc',
  'eslint',
  'oxlint',
  'ruff',
  'mypy',
  'pyright',
  'flake8',
  'pylint',
  'shellcheck',
  'stylelint',
  'golangci-lint',
  'tsgo',
  'vue-tsc',
])
const TIDIERS = new Set(['prettier', 'black', 'gofmt', 'rustfmt', 'isort', 'dprint'])
const BUILDERS = new Set([
  'make',
  'cmake',
  'ninja',
  'webpack',
  'esbuild',
  'tsup',
  'rollup',
  'xcodebuild',
  'bazel',
])
const PACKAGE_MANAGERS = new Set(['npm', 'yarn', 'pnpm', 'bun', 'deno'])
const SYSTEM_INSTALLERS = new Set([
  'brew',
  'apt',
  'apt-get',
  'dnf',
  'yum',
  'pacman',
  'apk',
  'snap',
  'port',
])
const READERS = new Set([
  'cat',
  'head',
  'tail',
  'less',
  'more',
  'bat',
  'nl',
  'wc',
  'jq',
  'yq',
  'awk',
  'xxd',
  'od',
  'file',
  'stat',
  'diff',
  'cmp',
  'strings',
])
const CODE_SEARCH = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'git-grep'])
const FILE_SEARCH = new Set(['find', 'fd', 'ls', 'tree', 'locate', 'du', 'which', 'realpath'])
const ARRANGERS = new Set(['mv', 'cp', 'mkdir', 'touch', 'ln', 'chmod', 'chown', 'rsync-local'])
const CLEANERS = new Set(['rm', 'rmdir', 'trash', 'unlink'])
const FETCHERS = new Set(['curl', 'wget', 'http', 'https', 'xh', 'httpie'])
const SCRIPT_RUNNERS = new Set([
  'node',
  'python',
  'python3',
  'ruby',
  'perl',
  'php',
  'tsx',
  'ts-node',
  'bash',
  'sh',
  'zsh',
  'pwsh',
  'osascript',
])
const DESKTOP = new Set([
  'xdotool',
  'ydotool',
  'wmctrl',
  'cliclick',
  'screencapture',
  'scrot',
  'grim',
])
const REMOTE = new Set(['ssh', 'mosh', 'scp', 'rsync', 'remote-lane'])
const CONTAINERS = new Set(['docker', 'podman', 'kubectl', 'helm', 'incus', 'lxc', 'nerdctl'])
const NOISE = new Set([
  'echo',
  'printf',
  'true',
  'false',
  'export',
  'set',
  'source',
  '.',
  'cd',
  'pwd',
  'test',
  '[',
  'tee',
  'sort',
  'uniq',
  'cut',
  'tr',
  'date',
  'clear',
])

function segmentActivity(raw: string[]): MurmurActivity {
  const tokens = stripPrefix(raw)
  const head = tokens[0]
  if (!head) return 'shell'
  const cmd = base(head)
  const rest = tokens.slice(1)
  const args = words(rest)

  if (cmd === 'git') return gitActivity(rest)
  if (cmd === 'gh') return ghActivity(args)
  if (cmd === 'podium') return podiumActivity(rest)
  if (cmd === 'remote-lane') {
    // remote-lane <host> <issue> run <command…>: the command is what it is.
    const run = rest.indexOf('run')
    if (run >= 0 && run + 1 < rest.length) {
      const inner = segmentActivity(rest.slice(run + 1))
      return inner === 'shell' ? 'shell.remote' : inner
    }
    return 'shell.remote'
  }
  if (REMOTE.has(cmd)) {
    if (cmd === 'ssh') {
      // ssh [opts] host 'command': classify the command, say "remote" otherwise.
      const inner = sshCommand(rest)
      if (inner) {
        const activity = shellActivity(inner)
        if (activity !== 'shell') return activity
      }
    }
    return 'shell.remote'
  }
  if (cmd === 'npx' || cmd === 'bunx' || cmd === 'pnpx' || cmd === 'uvx' || cmd === 'dlx') {
    const first = rest.findIndex((t) => !t.startsWith('-'))
    return first < 0 ? 'shell' : segmentActivity(rest.slice(first))
  }
  if ((cmd === 'uv' || cmd === 'poetry' || cmd === 'pipx') && args[0] === 'run') {
    return segmentActivity(rest.slice(rest.indexOf('run') + 1))
  }
  if ((cmd === 'python' || cmd === 'python3') && rest[0] === '-m' && rest[1]) {
    if (rest[1] === 'pip') return pipActivity(rest.slice(2))
    return segmentActivity(rest.slice(1))
  }
  if (PACKAGE_MANAGERS.has(cmd)) return packageManagerActivity(cmd, rest)
  if (cmd === 'pip' || cmd === 'pip3') return pipActivity(rest)
  if (cmd === 'uv') {
    if (args[0] === 'pip') return pipActivity(rest.slice(rest.indexOf('pip') + 1))
    if (args[0] === 'sync' || args[0] === 'add') return 'shell.install'
    return 'shell'
  }
  if (cmd === 'poetry')
    return args[0] === 'install' || args[0] === 'add' ? 'shell.install' : 'shell'
  if (cmd === 'cargo') return cargoActivity(args)
  if (cmd === 'go') return goActivity(args)
  if (cmd === 'mix' || cmd === 'dotnet' || cmd === 'swift' || cmd === 'gradle' || cmd === 'mvn') {
    return scriptActivity(args[0] ?? '') ?? 'shell'
  }
  if (cmd === 'just' || cmd === 'task' || cmd === 'turbo' || cmd === 'nx') {
    return scriptActivity(args.find((a) => a !== 'run') ?? '') ?? 'shell'
  }
  if (cmd === 'make') return scriptActivity(args[0] ?? '') ?? 'shell.build'
  if (TEST_RUNNERS.has(cmd)) return 'shell.tests'
  if (cmd === 'playwright') {
    if (args[0] === 'test') return 'shell.tests'
    if (args[0] === 'screenshot') return 'shell.screenshot'
    return 'web.browser'
  }
  if (CHECKERS.has(cmd)) return 'shell.check'
  if (cmd === 'biome') return args[0] === 'format' ? 'shell.tidy' : 'shell.check'
  if (TIDIERS.has(cmd)) return 'shell.tidy'
  if (cmd === 'vite' || cmd === 'next' || cmd === 'astro' || cmd === 'nuxt') {
    return args[0] === 'build' ? 'shell.build' : args[0] === 'test' ? 'shell.tests' : 'shell.app'
  }
  if (BUILDERS.has(cmd)) return 'shell.build'
  if (SYSTEM_INSTALLERS.has(cmd)) {
    return args.some((a) => /^(install|add|upgrade|update|reinstall)$/.test(a))
      ? 'shell.install'
      : 'shell'
  }
  if (cmd === 'gem' || cmd === 'composer' || cmd === 'bundle' || cmd === 'mise') {
    return args.some((a) => /^(install|add|require|use)$/.test(a)) ? 'shell.install' : 'shell'
  }
  if (CONTAINERS.has(cmd)) {
    if (args.includes('build')) return 'shell.build'
    return 'shell.containers'
  }
  if (cmd === 'sed' || cmd === 'perl') {
    return rest.some((a) => /^-[a-z]*i/.test(a)) ? 'edit.code' : 'read.code'
  }
  if (READERS.has(cmd)) {
    if (cmd === 'tail' && rest.some((a) => a === '-f' || a === '-F')) return 'shell.watch'
    return fileActivity('read', classifyFile(args.at(-1)))
  }
  if (CODE_SEARCH.has(cmd)) return 'search.code'
  if (FILE_SEARCH.has(cmd)) return 'search.files'
  if (cmd === 'patch' || cmd === 'apply_patch') return 'edit.code'
  if (ARRANGERS.has(cmd)) return 'files.arrange'
  if (CLEANERS.has(cmd)) return 'files.clean'
  if (FETCHERS.has(cmd)) {
    return rest.some((a) => /\b(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])\b/.test(a))
      ? 'shell.app-check'
      : 'web.fetch'
  }
  if (DESKTOP.has(cmd))
    return cmd === 'screencapture' || cmd === 'scrot' ? 'shell.screenshot' : 'desktop'
  if (/^(chromium|chromium-browser|google-chrome|chrome|firefox)$/.test(cmd)) {
    return rest.some((a) => a.startsWith('--screenshot')) ? 'shell.screenshot' : 'web.browser'
  }
  if (cmd === 'sleep' || cmd === 'wait') return 'shell.wait'
  if (SCRIPT_RUNNERS.has(cmd)) return args.length > 0 ? 'shell.script' : 'shell'
  if (NOISE.has(cmd)) return 'shell'
  if (/^\.{0,2}\//.test(head) || /\.(sh|py|ts|js|mjs|rb)$/.test(head)) return 'shell.script'
  return 'shell'
}

function sshCommand(rest: string[]): string | undefined {
  let i = 0
  while (i < rest.length && rest[i]!.startsWith('-')) {
    // Options that take a value.
    i += /^-[bcDEeFIiJLlmOopQRSWw]$/.test(rest[i]!) ? 2 : 1
  }
  const command = rest.slice(i + 1).join(' ')
  return command || undefined
}

/** A package-script or task name: what kind of command it runs. */
function scriptActivity(name: string): MurmurActivity | undefined {
  const n = name.toLowerCase()
  if (!n) return undefined
  if (/(^|[:_-])(test|tests|spec|e2e|vitest|jest|pytest|oracle)([:_-]|$)/.test(n)) {
    return 'shell.tests'
  }
  if (/(^|[:_-])(typecheck|tsc|lint|check|clippy|vet|audit)([:_-]|$)/.test(n)) return 'shell.check'
  if (/(^|[:_-])(format|fmt|prettier)([:_-]|$)/.test(n)) return 'shell.tidy'
  if (/(^|[:_-])(build|compile|bundle|dist|package|release)([:_-]|$)/.test(n)) return 'shell.build'
  if (/(^|[:_-])(dev|start|serve|preview|watch)([:_-]|$)/.test(n)) return 'shell.app'
  if (/(^|[:_-])(install|setup|bootstrap|deps)([:_-]|$)/.test(n)) return 'shell.install'
  return undefined
}

function packageManagerActivity(cmd: string, rest: string[]): MurmurActivity {
  const args = words(rest)
  const sub = args[0]
  if (!sub) return cmd === 'yarn' || cmd === 'bun' ? 'shell.install' : 'shell'
  if (/^(install|i|add|ci|remove|rm|uninstall|update|upgrade|link)$/.test(sub)) {
    return 'shell.install'
  }
  if (sub === 'test' || sub === 't') return 'shell.tests'
  if (sub === 'run' || sub === 'run-script' || sub === 'task') {
    return scriptActivity(args[1] ?? '') ?? 'shell.script'
  }
  if (sub === 'x' || sub === 'exec' || sub === 'dlx') {
    return segmentActivity(rest.slice(rest.indexOf(sub) + 1))
  }
  if (sub === 'build') return 'shell.build'
  if (/\.(m?[jt]sx?|cjs)$/.test(sub)) return 'shell.script'
  // `yarn lint`, `pnpm typecheck`: a script named directly.
  return scriptActivity(sub) ?? 'shell'
}

function pipActivity(rest: string[]): MurmurActivity {
  const sub = words(rest)[0]
  return sub === 'install' || sub === 'uninstall' ? 'shell.install' : 'shell'
}

function cargoActivity(args: string[]): MurmurActivity {
  switch (args[0]) {
    case 'test':
    case 'nextest':
      return 'shell.tests'
    case 'build':
      return 'shell.build'
    case 'check':
    case 'clippy':
      return 'shell.check'
    case 'fmt':
      return 'shell.tidy'
    case 'add':
    case 'install':
    case 'fetch':
      return 'shell.install'
    case 'run':
      return 'shell.app'
    default:
      return 'shell'
  }
}

function goActivity(args: string[]): MurmurActivity {
  switch (args[0]) {
    case 'test':
      return 'shell.tests'
    case 'build':
      return 'shell.build'
    case 'vet':
      return 'shell.check'
    case 'fmt':
      return 'shell.tidy'
    case 'get':
    case 'install':
    case 'mod':
      return 'shell.install'
    case 'run':
      return 'shell.app'
    default:
      return 'shell'
  }
}

/** Git options that take a value before the subcommand (`-C dir`, `-c k=v`). */
function gitSubcommand(rest: string[]): { sub: string | undefined; after: string[] } {
  let i = 0
  while (i < rest.length && rest[i]!.startsWith('-')) {
    i += rest[i] === '-C' || rest[i] === '-c' || rest[i] === '--git-dir' ? 2 : 1
  }
  return { sub: rest[i], after: rest.slice(i + 1) }
}

function gitActivity(rest: string[]): MurmurActivity {
  const { sub, after } = gitSubcommand(rest)
  switch (sub) {
    case 'status':
    case 'diff':
    case 'log':
    case 'show':
    case 'blame':
    case 'shortlog':
    case 'reflog':
    case 'describe':
    case 'rev-parse':
    case 'rev-list':
    case 'ls-files':
    case 'merge-base':
    case 'cat-file':
    case 'range-diff':
      return 'git.look'
    case 'grep':
      return 'search.code'
    case 'add':
    case 'rm':
    case 'mv':
      return 'git.stage'
    case 'commit':
    case 'tag':
      return 'git.commit'
    case 'push':
      return 'git.push'
    case 'pull':
    case 'fetch':
      return 'git.pull'
    case 'checkout':
    case 'switch':
    case 'branch':
    case 'worktree':
      return 'git.branch'
    case 'merge':
    case 'rebase':
    case 'cherry-pick':
    case 'am':
      return 'git.merge'
    case 'stash':
      return 'git.stash'
    case 'reset':
    case 'revert':
    case 'restore':
    case 'clean':
      return after.includes('--staged') ? 'git.stage' : 'git.undo'
    case 'clone':
      return 'git.clone'
    default:
      return 'git'
  }
}

function ghActivity(args: string[]): MurmurActivity {
  switch (args[0]) {
    case 'pr':
      return 'review.pr'
    case 'run':
    case 'workflow':
      return 'review.ci'
    case 'issue':
      return 'review.tracker'
    case 'search':
      return 'search.code'
    default:
      return 'review.tracker'
  }
}

function podiumActivity(rest: string[]): MurmurActivity {
  const args = words(rest)
  const [area, verb, third] = args
  switch (area) {
    case 'concertmaster':
      if (verb === 'ask') return 'talk.ask'
      if (verb === 'say') return 'talk.say'
      return 'coordinate'
    case 'offer':
      return 'talk.say'
    case 'agent':
      return verb === 'spawn' ? 'team.delegate' : 'team.check'
    case 'session':
    case 'sessions':
      return 'team.check'
    case 'mail':
      return mailActivity(verb)
    case 'merge-lock':
      return 'board.land'
    case 'lock':
      return 'board.lock'
    case 'merge':
      return 'board.land'
    case 'desktop':
    case 'computer':
    case 'screen':
      return 'desktop'
    case 'issue':
      return podiumIssueActivity(verb, third, rest)
    default:
      return 'coordinate'
  }
}

function mailActivity(verb: string | undefined): MurmurActivity {
  if (verb === 'send' || verb === 'reply') return 'team.mail'
  return 'team.inbox'
}

function podiumIssueActivity(
  verb: string | undefined,
  third: string | undefined,
  rest: string[],
): MurmurActivity {
  switch (verb) {
    case 'create':
    case 'attach':
      return 'board.file'
    case 'start':
      return 'team.delegate'
    case 'mail':
      return mailActivity(third)
    case 'artifact':
      return rest.includes('--add') ? 'board.share' : 'board.look'
    case 'action': {
      const kind = rest[rest.indexOf('--kind') + 1]
      return kind === 'merge' ? 'board.land' : 'board.update'
    }
    case 'show':
    case 'deck':
    case 'prime':
    case 'list':
    case 'ready':
    case 'seat':
    case 'search':
    case 'tree':
    case 'view':
      return 'board.look'
    case undefined:
      return 'board.look'
    default:
      return 'board.update'
  }
}

/** A described command with no command captured: the kind it names, if any. */
function describedActivity(title: string): MurmurActivity {
  const t = title.toLowerCase()
  if (/\btests?\b|\bspecs?\b/.test(t)) return 'shell.tests'
  if (/\btype ?check|\blint/.test(t)) return 'shell.check'
  if (/\bformat/.test(t)) return 'shell.tidy'
  if (/\bbuild|\bcompile/.test(t)) return 'shell.build'
  if (/\binstall|\bdependenc/.test(t)) return 'shell.install'
  if (/\bcommit\b/.test(t)) return 'git.commit'
  if (/\bpush\b/.test(t)) return 'git.push'
  if (/\bscreenshot/.test(t)) return 'shell.screenshot'
  if (/\bsearch|\bfind\b|\blist\b/.test(t)) return 'search.files'
  if (/\bread|\bshow\b|\bview\b|\binspect/.test(t)) return 'read.code'
  return 'shell'
}
