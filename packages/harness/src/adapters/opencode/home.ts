/**
 * OPENCODE IN A PODIUM-MADE HOME (managed installs §4.3 to §4.7, POD-7511).
 *
 * No single variable moves OpenCode's state. It keeps it under the four XDG
 * base directories: config (`opencode.json`, agents, commands, plugins) under
 * `XDG_CONFIG_HOME/opencode`, data (`auth.json`, `opencode.db`, snapshots,
 * logs) under `XDG_DATA_HOME/opencode`, state (`model.json`, `kv.json`, the
 * prompt history, project locks) under `XDG_STATE_HOME/opencode` and the
 * models.dev and package cache under `XDG_CACHE_HOME/opencode`. Measured on
 * 1.19.6 (section 9): with all four pointed elsewhere, OpenCode writes none
 * of the person's folders. One write remains outside them: it creates
 * `~/.opencode/.gitignore` from `HOME`.
 *
 * The Podium home is `<state>/homes/podium/opencode/` with `config/`, `data/`,
 * `state/` and `cache/` inside it, one per variable.
 *
 * XDG variables are read by every program, not only OpenCode: `gh` keeps its
 * login under `XDG_CONFIG_HOME/gh`, git reads `XDG_CONFIG_HOME/git/config`.
 * So the home carries the person's own value of each variable as
 * `PODIUM_PERSON_<variable>`, and a plugin Podium writes into the home's
 * config folder ({@link OPENCODE_HOME_PLUGIN}) sets them back for every
 * command the agent runs (OpenCode's shell hook). The MCP and LSP servers
 * OpenCode starts itself still see the
 * home's folders.
 *
 * Conversations are not in either folder: a Podium session's conversation is
 * its own store, `~/.local/share/podium-opencode/<hash>.db` (`paths.ts`), and
 * the server driver's is in the daemon's state folder. A resume in either
 * home finds it where it is, so a conversation moves between them without a
 * copy. Snapshots (what `/undo` restores) stay in the home they were taken in.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { HarnessHomeFolders } from '../../manifest.js'

/** The prefix of the variables that carry the person's own XDG folders. */
export const OPENCODE_PERSON_ENV_PREFIX = 'PODIUM_PERSON_'

/** OpenCode's Podium home: each XDG base directory in its own folder. */
export const opencodeHomeFolders: HarnessHomeFolders = {
  variables: {
    XDG_CONFIG_HOME: { dir: 'config', personDefault: '.config' },
    XDG_DATA_HOME: { dir: 'data', personDefault: join('.local', 'share') },
    XDG_STATE_HOME: { dir: 'state', personDefault: join('.local', 'state') },
    XDG_CACHE_HOME: { dir: 'cache', personDefault: '.cache' },
  },
  personEnvPrefix: OPENCODE_PERSON_ENV_PREFIX,
  // A launch that seeds a model's effort points the TUI's state at a folder
  // of its own session (`index.ts`), in a Podium home as in the person's.
  sessionMayMove: ['XDG_STATE_HOME'],
}

/** The home's OpenCode config folder, where the fill copies to. */
export const OPENCODE_HOME_CONFIG = join('config', 'opencode')

/**
 * What a sign-in folder would share with its source folder. OpenCode has no
 * sign-in folders (no login credential type; its `accepts` passes API keys
 * in), so only the Podium home exists. The list is declared because every
 * home harness declares one, and it is empty: the home's config folder is
 * two levels down, and nothing links into it.
 */
export const opencodeHomeSharing = ['opencode', []] as const

/**
 * What filling the Podium home copies from the person's OpenCode config
 * folder (managed installs §4.5), into the home's `config/opencode/`:
 *
 * - the global rules (`AGENTS.md`), and the agents, commands, modes, plugins,
 *   tools, skills and themes folders, each under both names OpenCode reads
 *   (`agent/` and `agents/`, and so on);
 * - `package.json`, which names the packages the person's plugins need
 *   (OpenCode installs them into the folder at its start);
 * - `tui.json`, the terminal's theme and keys;
 * - `opencode.json` and `opencode.jsonc`, without the keys
 *   {@link OPENCODE_CONFIG_DROPPED} names.
 *
 * Never copied: anything of the data folder (`auth.json`, the login;
 * `opencode.db`, the conversations), the state and cache folders,
 * `node_modules` and the lock files (OpenCode installs them again), and
 * `.gitignore`.
 */
export const opencodePodiumHomeFill = [
  'opencode',
  {
    entries: [
      'AGENTS.md',
      'agent',
      'agents',
      'command',
      'commands',
      'mode',
      'modes',
      'plugin',
      'plugins',
      'tool',
      'tools',
      'skill',
      'skills',
      'themes',
      'package.json',
      'tui.json',
    ],
    configFiles: ['opencode.json', 'opencode.jsonc'],
    homeConfigDir: OPENCODE_HOME_CONFIG,
  },
] as const

/**
 * Keys of the person's `opencode.json` the fill leaves out:
 *
 * - `permission`, at the top and in each agent and mode: posture supplies
 *   permissions at launch;
 * - `autoupdate`: Podium updates its own copy;
 * - of each provider's `options`, `apiKey` and `headers`: a provider key, or
 *   an `Authorization` header, is the person's credential. A credential
 *   reaches Podium's copy only passed in (§4.3).
 *
 * The rest (providers, models, MCP servers, instructions, plugins, agents,
 * formatters, LSP settings) is copied as it is.
 */
export const OPENCODE_CONFIG_DROPPED = {
  topLevel: ['permission', 'autoupdate'],
  perAgent: ['permission'],
  providerOptions: ['apiKey', 'headers'],
} as const

/** The person's `opencode.json`, as the Podium home may hold it. */
export function opencodeHomeConfig(config: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = { ...config }
  for (const key of OPENCODE_CONFIG_DROPPED.topLevel) delete next[key]
  for (const section of ['agent', 'mode']) {
    const entries = asObject(next[section])
    if (!entries) continue
    next[section] = Object.fromEntries(
      Object.entries(entries).map(([name, value]) => {
        const entry = asObject(value)
        if (!entry) return [name, value]
        const kept = { ...entry }
        for (const key of OPENCODE_CONFIG_DROPPED.perAgent) delete kept[key]
        return [name, kept]
      }),
    )
  }
  const providers = asObject(next.provider)
  if (providers) {
    next.provider = Object.fromEntries(
      Object.entries(providers).map(([id, value]) => {
        const provider = asObject(value)
        const options = asObject(provider?.options)
        if (!provider || !options) return [id, value]
        const kept = { ...options }
        for (const key of OPENCODE_CONFIG_DROPPED.providerOptions) delete kept[key]
        return [id, { ...provider, options: kept }]
      }),
    )
  }
  return next
}

/**
 * JSONC as OpenCode reads it (comments and trailing commas), as a JSON value;
 * undefined when it is not that.
 */
export function parseJsonc(text: string): unknown {
  let out = ''
  let i = 0
  while (i < text.length) {
    const char = text[i] as string
    if (char === '"') {
      const start = i
      i += 1
      while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1
      i += 1
      out += text.slice(start, i)
    } else if (char === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1
    } else if (char === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      i = end === -1 ? text.length : end + 2
    } else {
      // A trailing comma before a closing bracket: the text so far ends in
      // it, outside any string, once its whitespace is set aside.
      if (char === '}' || char === ']') out = out.replace(/,\s*$/, '')
      out += char
      i += 1
    }
  }
  try {
    return JSON.parse(out)
  } catch {
    return undefined
  }
}

/**
 * The plugin Podium writes into the home's config folder: the person's own
 * XDG folders back for every command the agent runs. The same default export
 * serves 2.x (setup, one mutable invocation) and 1.x (server, output.env).
 */
export const OPENCODE_HOME_PLUGIN = {
  path: join(OPENCODE_HOME_CONFIG, 'plugins', 'podium-person-folders.js'),
  contents: `// Written by Podium. This OpenCode runs in a Podium home, so its XDG folders
// point inside that home. The commands the agent runs get the person's own
// folders back, so git, gh and every other tool read their usual settings.
const NAMES = ${JSON.stringify(Object.keys(opencodeHomeFolders.variables))}
function restore({ env }) {
  for (const name of NAMES) {
    const value = process.env[${JSON.stringify(OPENCODE_PERSON_ENV_PREFIX)} + name]
    if (value) env[name] = value
  }
}
export default {
  id: 'podium.person-folders',
  async setup({ shell }) {
    await shell.hook('create.before', restore)
  },
  server: async () => ({ 'shell.env': async (_input, output) => restore(output) }),
}
`,
} as const

/**
 * Everything an OpenCode home needs right before a session starts in it: the
 * plugin above, written only when it is missing or different.
 */
export function prepareOpencodeHomeLaunch(home: { harness: string; dir: string }): void {
  if (home.harness !== 'opencode') return
  const path = join(home.dir, OPENCODE_HOME_PLUGIN.path)
  if (existsSync(path) && readFileSync(path, 'utf8') === OPENCODE_HOME_PLUGIN.contents) return
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.podium-${process.pid}`
  writeFileSync(temporary, OPENCODE_HOME_PLUGIN.contents, { mode: 0o600 })
  renameSync(temporary, path)
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}
