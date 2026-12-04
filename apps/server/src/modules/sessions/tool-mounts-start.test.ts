/**
 * TOOL MOUNTS AT EVERY START AND RESUME (POD-7776, criteria 2, 3, 4 and 5 on the server).
 *
 * A provider registered on the session's modules contributes a mount to every start of a
 * harness that takes MCP servers. Every start is a `session.run` command (POD-7758): the start
 * material the daemon asks for at the process start carries the mount, built again for that start
 * (first start and resume alike), and neither the command body nor its result holds it. A harness whose manifest says
 * `mcp: 'none'` starts without one, and the provider is not asked.
 */
import type { SessionId } from '@podium/model'
import type {
  ControlMessage,
  MachineCommandMessage,
  SessionRunCommandBody,
} from '@podium/protocol/daemon'
import { Hono } from 'hono'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type McpCaller, registerMcpRoute } from '../../mcp-route'
import { reportToServer } from '../../test-support/machine-reports'
import { completeRun, nextRunCommand } from '../../test-support/session-run'
import { disposeOracles, makeOracle, type Oracle } from './oracle-support'
import type { SessionToolMountContext } from './tool-mounts'

afterEach(() => disposeOracles())

const RESUME = { kind: 'claude-session', value: 'native-1' } as const
const SERVER_TOKEN = 'server-wide-token'

/** A test provider mounting a fake MCP server, sending the session tool token. */
function registerTestProvider(o: Oracle) {
  const seen: SessionToolMountContext[] = []
  const mount = vi.fn(async (context: SessionToolMountContext) => {
    seen.push(context)
    return {
      url: 'http://127.0.0.1:4100/mcp',
      headers: {
        'x-podium-mcp-token': SERVER_TOKEN,
        'x-podium-mcp-session': await context.sessionToolToken(),
      },
    }
  })
  o.reg.modules.sessionToolMounts.register({
    source: 'test:tools',
    mountName: 'test-tools',
    mount,
  })
  return { mount, seen }
}

const spawnOf = (frames: readonly ControlMessage[], sessionId: SessionId) =>
  frames.find(
    (frame): frame is Extract<ControlMessage, { type: 'spawn' }> =>
      frame.type === 'spawn' && frame.sessionId === sessionId,
  )

async function park(o: Oracle, sessionId: SessionId, cwd = '/p'): Promise<void> {
  await o.reg.gateway.routeDaemonFrame(o.machineId, {
    type: 'bind',
    sessionId,
    cmd: 'claude',
    cwd,
    agentKind: 'claude-code',
    geometry: { cols: 80, rows: 24 },
  })
  await o.reg.gateway.routeDaemonFrame(o.machineId, {
    type: 'sessionResumeRef',
    sessionId,
    resume: RESUME,
    confidence: 'exact',
  })
  await reportToServer(o.reg, o.machineId, 'sessionAgentState', {
    sessionId,
    state: { phase: 'idle', since: new Date().toISOString(), nativeSubagentCount: 0 },
  })
  expect(await o.call.sessions.hibernate({ sessionId })).toEqual({ ok: true })
  o.daemon.length = 0
}

/** A first start, carried out by the test's daemon: its run command and what it got. */
async function firstStart(o: Oracle, agentKind: 'claude-code' | 'cursor' = 'claude-code') {
  const { sessionId } = await o.call.sessions.create({ agentKind, cwd: '/p' })
  const command = await nextRunCommand(o.daemon, sessionId)
  const run = await completeRun(o.reg, o.machineId, o.daemon, command)
  expect(run.material.ok).toBe(true)
  return { sessionId, command, run }
}

/** Nothing about a mount is in a machine command: not in its body, not in its result. */
async function expectNoMountIn(o: Oracle, command: MachineCommandMessage, token?: string) {
  const row = await o.store.machineCommands.get(command.id)
  for (const text of [row?.bodyJson ?? '', row?.resultJson ?? '']) {
    expect(text).not.toMatch(/toolMounts|test-tools|x-podium-mcp-session/)
    if (token) expect(text).not.toContain(token)
  }
  expect((command.body as SessionRunCommandBody).setup?.spawn).not.toHaveProperty('toolMounts')
}

describe('tool mounts at a session start', () => {
  it('a first start’s start material carries the provider’s mount, with the session’s token', async () => {
    const o = await makeOracle({ runSessionRuns: false })
    const { mount, seen } = registerTestProvider(o)
    const { sessionId, command, run } = await firstStart(o)
    expect(run.material.toolMounts).toEqual([
      {
        name: 'test-tools',
        url: 'http://127.0.0.1:4100/mcp',
        headers: { 'x-podium-mcp-token': SERVER_TOKEN, 'x-podium-mcp-session': expect.any(String) },
      },
    ])
    const token = run.material.toolMounts?.[0]?.headers['x-podium-mcp-session'] ?? ''
    // The route knows the calling session from the token alone.
    expect(await o.reg.modules.sessionToolTokens.sessionOf(token)).toBe(sessionId)
    // The provider got the instruction context plus the owner, once.
    expect(mount).toHaveBeenCalledTimes(1)
    expect(seen[0]).toMatchObject({ sessionId, cwd: '/p', agentKind: 'claude-code' })
    expect(seen[0]?.existingOnly).toBeFalsy()
    expect(seen[0]?.ownerUserId).toBeTruthy()
    await expectNoMountIn(o, command, token)
    // No frame other than the start material carries it.
    expect(spawnOf(o.daemon, sessionId)).toBeUndefined()
  })

  it('a fake MCP server driven by the mount as the agent gets it knows the calling session', async () => {
    const o = await makeOracle({ runSessionRuns: false })
    registerTestProvider(o)
    const { sessionId, run } = await firstStart(o)
    const [mounted] = run.material.toolMounts ?? []
    if (!mounted) throw new Error('no mount')
    // The fake server: the server's own `/mcp` route over this server's tokens, one fake tool.
    const callers: McpCaller[] = []
    const app = new Hono()
    registerMcpRoute(
      app,
      {
        mcpToolSpecs: () => [
          { name: 'echo', description: 'echo', inputSchema: { type: 'object' } },
        ],
        callMcpTool: async (name, _args, caller) => {
          callers.push(caller)
          return name
        },
      },
      SERVER_TOKEN,
      { resolveSession: (token) => o.reg.modules.sessionToolTokens.sessionOf(token) },
    )
    // The agent calls the mount's URL with the mount's headers, nothing else.
    const call = (headers: Record<string, string>) =>
      app.request(new URL(mounted.url).pathname, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'echo', arguments: {} },
        }),
      })
    expect((await call(mounted.headers)).status).toBe(200)
    expect(callers).toEqual([{ sessionId }])
    // Without the session header, the same call is refused.
    const { 'x-podium-mcp-session': _session, ...bare } = mounted.headers
    expect((await call(bare)).status).toBe(401)
    expect(callers).toHaveLength(1)
  })

  it('a resume resolves the providers again: a fresh mount in the start material, none in the command', async () => {
    const o = await makeOracle({ runSessionRuns: false })
    const { mount } = registerTestProvider(o)
    const { sessionId, run: first } = await firstStart(o)
    const firstToken = first.material.toolMounts?.[0]?.headers['x-podium-mcp-session']
    expect(firstToken).toBeTruthy()
    await park(o, sessionId)
    expect(mount).toHaveBeenCalledTimes(1)

    await o.reg.modules.issueSessionLifecycle.resurrectSession({ sessionId })
    const command = await nextRunCommand(o.daemon, sessionId)
    const run = await completeRun(o.reg, o.machineId, o.daemon, command)
    expect(run.material.ok).toBe(true)
    // Built again for this process start: the provider ran a second time.
    expect(mount).toHaveBeenCalledTimes(2)
    expect(mount.mock.calls[1]?.[0]).toMatchObject({ sessionId, existingOnly: true })
    expect(run.material.toolMounts).toEqual([
      {
        name: 'test-tools',
        url: 'http://127.0.0.1:4100/mcp',
        headers: { 'x-podium-mcp-token': SERVER_TOKEN, 'x-podium-mcp-session': firstToken },
      },
    ])
    await expectNoMountIn(o, command, firstToken)
  })

  it('a harness that takes no MCP servers starts without a mount, and no provider is asked', async () => {
    const o = await makeOracle({ runSessionRuns: false })
    const { mount } = registerTestProvider(o)
    const { run } = await firstStart(o, 'cursor')
    expect(run.material).not.toHaveProperty('toolMounts')
    expect(mount).not.toHaveBeenCalled()
  })
})
