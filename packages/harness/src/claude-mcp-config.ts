import { join } from 'node:path'
import type { LaunchFile } from './manifest.js'

/** The file each Claude launch reads its servers from, one per kind of process, so a session's
 *  terminal, engine and one-shot turns never write over each other's. */
export const CLAUDE_MCP_CONFIG_FILE = {
  terminal: 'claude-tool-mounts.json',
  engine: 'claude-engine-tool-mounts.json',
  turn: 'claude-turn-tool-mounts.json',
} as const

export type ClaudeMcpLaunch = keyof typeof CLAUDE_MCP_CONFIG_FILE

/** One HTTP server of a Claude-shaped MCP configuration, as Claude reads it. */
interface McpHttpServer {
  type: 'http'
  url: string
  headers?: Record<string, string>
}

type McpServerInput = { type?: string; url?: string; headers?: Record<string, string> }

/**
 * The servers Claude actually mounts, as an `--mcp-config` file's contents: every server with a
 * `url`, as an HTTP server with its real header values. Servers without a `url` are dropped; a
 * configuration that parses to nothing mounts nothing. Throws `refusal` on malformed JSON, so a
 * launch that asked for tools never starts without them.
 */
export function claudeMcpConfigContents(mcpConfig: string, refusal: string): string {
  let servers: Record<string, McpServerInput>
  try {
    servers = (JSON.parse(mcpConfig) as { mcpServers?: typeof servers }).mcpServers ?? {}
  } catch {
    throw new Error(refusal)
  }
  const out: Record<string, McpHttpServer> = {}
  for (const [name, srv] of Object.entries(servers)) {
    if (!srv.url) continue
    const headers = srv.headers ?? {}
    out[name] = {
      type: 'http',
      url: srv.url,
      ...(Object.keys(headers).length > 0 ? { headers: { ...headers } } : {}),
    }
  }
  return JSON.stringify({ mcpServers: out })
}

/** The `--mcp-config` file of one Claude launch in `runtimeDir`, and the launch file that
 *  writes it. */
export function claudeMcpConfigFile(
  runtimeDir: string,
  launch: ClaudeMcpLaunch,
  contents: string,
): { path: string; file: LaunchFile } {
  const path = join(runtimeDir, CLAUDE_MCP_CONFIG_FILE[launch])
  return { path, file: { path, contents } }
}
