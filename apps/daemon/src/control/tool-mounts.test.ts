/**
 * A spawn's tool mounts become the session spec's MCP declaration (POD-7776): the one
 * configuration every adapter and server driver reads, and the grants that name each mounted
 * server so the posture section allows its tools. Nothing of it is stored.
 */
import { testHarnessContext } from '@podium/harness/driver/testing'
import { asSessionId } from '@podium/model'
import type { ToolMount } from '@podium/protocol'
import { describe, expect, it } from 'vitest'
import type { SpawnControl } from '../session-observers'
import { sessionSpecForSpawn } from './session'
import { toolMountsMcpConfig, toolMountsSpec } from './tool-mounts'

const MOUNT: ToolMount = {
  name: 'test-tools',
  url: 'http://127.0.0.1:4100/mcp',
  headers: { 'x-podium-mcp-session': 'session-token-s1' },
}

const spawn = (toolMounts?: ToolMount[]): SpawnControl => ({
  type: 'spawn',
  sessionId: asSessionId('s1'),
  agentKind: 'claude-code',
  cwd: '/work',
  geometry: { cols: 80, rows: 24 },
  ...(toolMounts ? { toolMounts } : {}),
})

describe('tool mounts on the daemon', () => {
  it('renders mounts as the MCP configuration every adapter reads', () => {
    expect(JSON.parse(toolMountsMcpConfig([MOUNT]) ?? '')).toEqual({
      mcpServers: {
        'test-tools': {
          type: 'http',
          url: 'http://127.0.0.1:4100/mcp',
          headers: { 'x-podium-mcp-session': 'session-token-s1' },
        },
      },
    })
    expect(toolMountsMcpConfig([])).toBeUndefined()
    expect(toolMountsSpec(undefined).supported).toBe(false)
  })

  it('a spawn with mounts gives the spec an inline declaration and grants naming the server', () => {
    const context = testHarnessContext({ kind: 'claude-code' })
    const spec = sessionSpecForSpawn(
      spawn([MOUNT]),
      { auth: 'unknown', role: 'interactive' },
      context,
      '/tmp/podium-test-state',
    )
    expect(spec.mcpServers).toEqual({
      supported: true,
      value: { transport: 'inline', config: toolMountsMcpConfig([MOUNT]) },
    })
    expect(spec.grants.mcpServers).toEqual(['test-tools'])
  })

  it('a spawn without mounts declares none and grants none', () => {
    const context = testHarnessContext({ kind: 'claude-code' })
    const spec = sessionSpecForSpawn(
      spawn(),
      { auth: 'unknown', role: 'interactive' },
      context,
      '/tmp/podium-test-state',
    )
    expect(spec.mcpServers.supported).toBe(false)
    expect(spec.grants.mcpServers).toEqual([])
  })
})
