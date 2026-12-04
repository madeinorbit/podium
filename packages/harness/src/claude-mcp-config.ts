/**
 * CLAUDE'S MCP SERVERS RIDE AN OWNER-ONLY FILE, NEVER ITS ARGV OR ITS ENV (POD-7896).
 *
 * A mounted server's headers carry secrets: the server-wide token, a session's tool token, the
 * superagent's thread token. The argv is readable by every user on the machine (POD-7887). The
 * env is inherited by every command Claude's Bash tool runs, and Claude has no setting that keeps
 * a named variable out of them (checked on 2.1.336). So every Claude launch names a file with
 * `--mcp-config`: the real values sit in it, in the session's runtime folder. The daemon writes
 * launch files there owner-only (folder 0700, file 0600, created exclusive) before the process
 * starts, and removes the folder when the session ends.
 *
 * This keeps the token out of the agent's commands by accident; it is not a barrier against an
 * agent that goes looking, which runs as the same user and can read the file.
 */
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
