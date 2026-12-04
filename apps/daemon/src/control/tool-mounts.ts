/**
 * A SESSION'S TOOL MOUNTS AS THE SPEC'S MCP DECLARATION (POD-7776).
 *
 * The server resolves a session's tool mounts for each process start and sends them with the
 * start material (or a first start's `spawn` frame). The daemon holds them only for that start:
 * they become the spec's `mcpServers` here, in the one MCP configuration shape every harness
 * adapter and server driver already reads (`{ mcpServers: { <name>: { type, url, headers } } }`),
 * and each adapter renders it its own way (ADR 10). Nothing here is stored: a mount's headers
 * can hold the session tool token, a secret.
 */
import type { SessionSpec } from '@podium/harness/driver/host'
import type { ToolMount } from '@podium/protocol'

/** The MCP configuration JSON of these mounts, or `undefined` for none. */
export function toolMountsMcpConfig(mounts: readonly ToolMount[] | undefined): string | undefined {
  if (!mounts?.length) return undefined
  const servers: Record<string, { type: 'http'; url: string; headers: Record<string, string> }> = {}
  for (const mount of mounts) {
    servers[mount.name] = { type: 'http', url: mount.url, headers: { ...mount.headers } }
  }
  return JSON.stringify({ mcpServers: servers })
}

/** The spec's MCP declaration for a start that carries these mounts. */
export function toolMountsSpec(
  mounts: readonly ToolMount[] | undefined,
): SessionSpec['mcpServers'] {
  const config = toolMountsMcpConfig(mounts)
  return config
    ? { supported: true, value: { transport: 'inline', config } }
    : { supported: false, reason: 'the server mounted no tools for this session' }
}
