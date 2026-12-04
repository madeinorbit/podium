/**
 * A SESSION'S TOOL MOUNTS IN THE TERMINAL LAUNCH (POD-7776, criteria 2 and 6).
 *
 * The daemon hands every interactive launch the session's tool mounts as one MCP configuration
 * (`mcpConfig`) and its grants name the mounted servers. Each adapter whose manifest takes MCP
 * servers renders the mount its own way (ADR 10) and its posture section allows the mounted
 * server's tools under the default posture, so they run without a question. A harness whose
 * manifest says `mcp: 'none'` never gets one: the server sends none (tool-mounts.test.ts in the
 * server), and nothing here renders one.
 */
import { join } from 'node:path'
import type { AgentKind } from '@podium/model'
import { describe, expect, it } from 'vitest'
import { testHarnessContext, testLaunchPosture } from './driver/testing/harness-context.js'
import { agentLaunchCommand, type LaunchSpec } from './launch'
import { harnessHideFromCommands, harnessSupportsMcp } from './registry.js'

const RUNTIME_DIR = '/run/podium-test/session'
const SESSION_TOKEN = 'session-token-s1'
const MOUNT = {
  mcpServers: {
    'test-tools': {
      type: 'http',
      url: 'http://127.0.0.1:4100/mcp',
      headers: { 'x-podium-mcp-token': 'server-token', 'x-podium-mcp-session': SESSION_TOKEN },
    },
  },
}
const MCP_CONFIG = JSON.stringify(MOUNT)
const VERSIONS: Partial<Record<AgentKind, string>> = { codex: '0.169.0' }

/** A terminal launch of `kind` with the mount, under the default posture, its grants naming
 *  the mounted server as the daemon's `podiumGrantsFor` does. */
function launchWithMount(
  kind: Exclude<AgentKind, 'shell'>,
  mcpConfig: string | null = MCP_CONFIG,
): LaunchSpec {
  const version = VERSIONS[kind]
  const harnessContext = testHarnessContext({ kind, ...(version ? { version } : {}) })
  const { context: _context, ...posture } = testLaunchPosture(harnessContext)
  return agentLaunchCommand(kind, {
    cwd: '/work/podium-test',
    harnessContext,
    runtimeDir: RUNTIME_DIR,
    ...(mcpConfig ? { mcpConfig } : {}),
    posture: {
      ...posture,
      grants: { ...posture.grants, mcpServers: mcpConfig ? ['test-tools'] : [] },
    },
  })
}

const argsOf = (spec: LaunchSpec): string[] => spec.args
const filesOf = (spec: LaunchSpec) => ('files' in spec ? (spec.files ?? []) : [])
const envOf = (spec: LaunchSpec): Record<string, string> =>
  ('env' in spec ? spec.env : undefined) ?? {}

const EXCLUDE = 'shell_environment_policy.exclude='

/**
 * What Codex keeps out of the commands the agent runs, as `args` set it: the LAST
 * `shell_environment_policy.exclude`, since a later `-c` of a key replaces an earlier one.
 * Each entry is a case-insensitive glob.
 */
function codexCommandExclude(args: readonly string[]): RegExp[] {
  const last = args.filter((arg) => arg.startsWith(EXCLUDE)).at(-1)
  const patterns: string[] = last ? JSON.parse(last.slice(EXCLUDE.length)) : []
  return patterns.map(
    (pattern) =>
      new RegExp(
        `^${pattern
          .split('*')
          .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
          .join('.*')}$`,
        'i',
      ),
  )
}

describe('tool mounts in the terminal launch', () => {
  it('claude-code: --mcp-config names an owner-only file in the runtime dir, the server is allowed', () => {
    const spec = launchWithMount('claude-code')
    const args = argsOf(spec)
    const path = join(RUNTIME_DIR, 'claude-tool-mounts.json')
    expect(args.slice(args.indexOf('--mcp-config'), args.indexOf('--mcp-config') + 2)).toEqual([
      '--mcp-config',
      path,
    ])
    expect(filesOf(spec)).toContainEqual({ path, contents: MCP_CONFIG })
    // The secret stays out of the argv.
    expect(args.join(' ')).not.toContain(SESSION_TOKEN)
    // The posture section allows every tool of the mounted server, by name.
    const allowed = args.slice(args.indexOf('--allowedTools') + 1)
    expect(allowed).toContain('--allowedTools=mcp__test-tools')
    // Before the prompt boundary, so a variadic flag cannot swallow the prompt.
    const boundary = args.indexOf('--')
    if (boundary >= 0) expect(args.indexOf('--mcp-config')).toBeLessThan(boundary)
  })

  it('codex: -c mcp_servers overrides, the session header and the bearer via env, tools approved', () => {
    const spec = launchWithMount('codex')
    const args = argsOf(spec)
    expect(args).toContain('mcp_servers.test-tools.url="http://127.0.0.1:4100/mcp"')
    // The session tool token rides an env variable `env_http_headers` names (POD-7887).
    expect(args).toContain(
      'mcp_servers.test-tools.env_http_headers={"x-podium-mcp-session"="PODIUM_MCP_HEADER_TEST_TOOLS__X_PODIUM_MCP_SESSION"}',
    )
    expect(envOf(spec).PODIUM_MCP_HEADER_TEST_TOOLS__X_PODIUM_MCP_SESSION).toBe(SESSION_TOKEN)
    expect(args.join(' ')).not.toContain(SESSION_TOKEN)
    // The server-wide token rides an env variable the server entry names.
    const envVar = args
      .find((arg) => arg.startsWith('mcp_servers.test-tools.bearer_token_env_var='))
      ?.split('=')[1]
    expect(envVar).toBeDefined()
    expect(envOf(spec)[JSON.parse(envVar ?? '""') as string]).toBe('server-token')
    expect(args.join(' ')).not.toContain('server-token')
    // The posture section approves the mounted server's tools: no question under the default.
    expect(args).toContain('mcp_servers.test-tools.default_tools_approval_mode="approve"')
  })

  it('codex: an authorization header rides an env variable, not the argv', () => {
    const config = JSON.stringify({
      mcpServers: {
        'test-tools': {
          type: 'http',
          url: 'http://127.0.0.1:4100/mcp',
          headers: { authorization: 'Bearer server-token' },
        },
      },
    })
    const spec = launchWithMount('codex', config)
    expect(argsOf(spec).join(' ')).not.toContain('server-token')
    expect(Object.values(envOf(spec))).toContain('server-token')
  })

  it('codex: the server name is a bare key, and a name codex would skip is refused (POD-7893)', () => {
    // A quoted key keeps its quotes in codex's server name, and codex then mounts none of
    // its tools without a word: no quoted key anywhere in the launch.
    expect(argsOf(launchWithMount('codex')).join(' ')).not.toContain('mcp_servers."')
    for (const name of ['test tools', 'test.tools', '"test-tools"']) {
      const config = JSON.stringify({ mcpServers: { [name]: MOUNT.mcpServers['test-tools'] } })
      expect(() => launchWithMount('codex', config), name).toThrow(/not one codex mounts/)
    }
  })

  it('codex: the commands the agent runs inherit no variable a header value rides in (POD-7893)', () => {
    const spec = launchWithMount('codex')
    const args = argsOf(spec)
    const secretVariables = Object.entries(envOf(spec))
      .filter(([, value]) => value === SESSION_TOKEN || value === 'server-token')
      .map(([name]) => name)
    // The server-wide token and the session's tool token, each in its own variable.
    expect(secretVariables).toHaveLength(2)
    const exclude = codexCommandExclude(args)
    for (const name of secretVariables) {
      expect(
        exclude.some((pattern) => pattern.test(name)),
        name,
      ).toBe(true)
    }
    // Every exclude a launch can carry is the one full list, so a credential overlay's exclude
    // and the mount's agree whichever comes last.
    const settings = args.filter((arg) => arg.startsWith(EXCLUDE))
    expect(settings.length).toBeGreaterThan(0)
    for (const setting of settings)
      expect(setting).toBe(harnessHideFromCommands('codex')?.args?.[1])
    // The variables an agent relies on stay.
    expect(exclude.some((pattern) => pattern.test('GH_TOKEN'))).toBe(false)
  })

  it('claude-code and antigravity: no header value rides the launch env (POD-7893)', () => {
    // Neither has a switch that keeps a named variable out of the commands it runs; with a
    // runtime dir their values sit in an owner-only file instead, so there is nothing to keep out.
    for (const kind of ['claude-code', 'antigravity'] as const) {
      const values = Object.values(envOf(launchWithMount(kind)))
      expect(values, kind).not.toContain(SESSION_TOKEN)
      expect(values, kind).not.toContain('server-token')
    }
  })

  it('antigravity: the mount goes into the session-only workspace it adds', () => {
    const spec = launchWithMount('antigravity')
    const root = join(RUNTIME_DIR, 'antigravity-context')
    expect(argsOf(spec)).toEqual(expect.arrayContaining(['--add-dir', root]))
    expect(filesOf(spec)).toContainEqual({
      path: join(root, '.agents', 'mcp_config.json'),
      contents: MCP_CONFIG,
    })
    // The default posture runs Antigravity in its auto mode.
    expect(argsOf(spec)).toEqual(expect.arrayContaining(['--mode', 'auto']))
  })

  it('no harness puts a header value in the argv, where any user could read it (POD-7887)', () => {
    for (const kind of ['claude-code', 'codex', 'antigravity'] as const) {
      const args = argsOf(launchWithMount(kind)).join(' ')
      expect(args, kind).not.toContain(SESSION_TOKEN)
      expect(args, kind).not.toContain('server-token')
    }
  })

  it('claude-code without a runtime dir: inline config of placeholders, the values in the env', () => {
    const harnessContext = testHarnessContext({ kind: 'claude-code' })
    const { context: _context, ...posture } = testLaunchPosture(harnessContext)
    const spec = agentLaunchCommand('claude-code', {
      cwd: '/work/podium-test',
      harnessContext,
      mcpConfig: MCP_CONFIG,
      posture: { ...posture, grants: { ...posture.grants, mcpServers: ['test-tools'] } },
    })
    const args = argsOf(spec)
    expect(args.join(' ')).not.toMatch(/session-token-s1|server-token/)
    const inline = JSON.parse(args[args.indexOf('--mcp-config') + 1] ?? '{}')
    const headers: Record<string, string> = inline.mcpServers['test-tools'].headers
    const filled = Object.fromEntries(
      Object.entries(headers).map(([header, placeholder]) => [
        header,
        envOf(spec)[/^\$\{(\w+)\}$/.exec(placeholder)?.[1] ?? ''],
      ]),
    )
    expect(filled).toEqual(MOUNT.mcpServers['test-tools'].headers)
  })

  it('a launch with no mount carries no MCP configuration', () => {
    for (const kind of ['claude-code', 'codex', 'antigravity'] as const) {
      const spec = launchWithMount(kind, null)
      expect(argsOf(spec).join(' ')).not.toMatch(/mcp-config|mcp_servers/)
      expect(filesOf(spec).some((file) => file.path.includes('mcp'))).toBe(false)
    }
  })

  it('takes mounts on exactly the harnesses whose manifest says so', () => {
    expect(
      (['claude-code', 'codex', 'antigravity', 'cursor', 'grok', 'opencode', 'pi'] as const).filter(
        harnessSupportsMcp,
      ),
    ).toEqual(['claude-code', 'codex', 'antigravity'])
  })
})
